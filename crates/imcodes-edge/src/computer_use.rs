use crate::enrollment::ControlledNodeCredential;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
#[cfg(windows)]
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
use tokio::sync::{mpsc, oneshot, watch, Mutex, Semaphore};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

pub const COMPUTER_USE_MSG: &str = "computer.use";
pub const COMPUTER_USE_RESULT_MSG: &str = "computer.use_result";

pub const COMPUTER_USE_DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const COMPUTER_USE_MIN_TIMEOUT_MS: u64 = 1_000;
pub const COMPUTER_USE_MAX_TIMEOUT_MS: u64 = 120_000;
pub const COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS: u64 = 1_800_000;
pub const COMPUTER_USE_SHELL_MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const COMPUTER_USE_SHELL_CONCURRENCY_LIMIT: usize = 8;
pub const COMPUTER_USE_MAX_ARGUMENT_BYTES: usize = 64 * 1024;
pub const COMPUTER_USE_MAX_TEXT_BYTES: usize = 256 * 1024;
pub const COMPUTER_USE_MAX_IMAGE_BASE64_BYTES: usize = 2 * 1024 * 1024;
pub const COMPUTER_USE_MAX_ERROR_BYTES: usize = 8 * 1024;
pub const SHELL_SESSION1_OUTPUT_MAX_BYTES: usize = 96 * 1024;
pub const COMPUTER_USE_DRAG_DURATION_MIN_MS: i64 = 100;
pub const COMPUTER_USE_DRAG_DURATION_MAX_MS: i64 = 20_000;
const COMPUTER_USE_STATE_DEFAULT_MAX_NODES: i64 = 200;
const COMPUTER_USE_STATE_MAX_NODES: i64 = 500;
const COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH: i64 = 20;
const COMPUTER_USE_STATE_MAX_DEPTH: i64 = 100;
const MAX_BROWSER_OWNERS: usize = 8;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_APP_NAME: &str = "aiDesk.to by IM.codes.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_APP_NAME: &str = "Open Computer Use.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_EXECUTABLE: &str = "aidesk-agent";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_EXECUTABLE: &str = "OpenComputerUse";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_LEGACY_EXECUTABLE: &str = "OpenComputerUseLegacy";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_SONOMA_DARWIN_MAJOR: u32 = 23;

pub const COMPUTER_USE_TOOLS: &[&str] = &[
    "list_apps",
    "get_app_state",
    "accessibility_tree",
    "click",
    "perform_secondary_action",
    "scroll",
    "drag",
    "type_text",
    "press_key",
    "set_value",
    "shell_session1",
    "browser_open",
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_fill",
    "browser_press",
    "browser_evaluate",
    "browser_close",
];

fn is_computer_use_tool(tool: &str) -> bool {
    COMPUTER_USE_TOOLS.contains(&tool)
}

fn is_browser_tool(tool: &str) -> bool {
    matches!(
        tool,
        "browser_open"
            | "browser_navigate"
            | "browser_snapshot"
            | "browser_click"
            | "browser_fill"
            | "browser_press"
            | "browser_evaluate"
            | "browser_close"
    )
}

fn is_action_tool(tool: &str) -> bool {
    matches!(
        tool,
        "click"
            | "perform_secondary_action"
            | "scroll"
            | "drag"
            | "type_text"
            | "press_key"
            | "set_value"
    )
}

fn default_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS
    } else {
        COMPUTER_USE_DEFAULT_TIMEOUT_MS
    }
}

fn max_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_MAX_TIMEOUT_MS
    } else {
        COMPUTER_USE_MAX_TIMEOUT_MS
    }
}

fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> (String, bool) {
    if value.len() <= max_bytes {
        return (value.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    (value[..end].to_string(), true)
}

fn clamp_i64(value: Option<&Value>, fallback: i64, min: i64, max: i64) -> i64 {
    value
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| (n.round() as i64).clamp(min, max))
        .unwrap_or(fallback)
}

fn optional_nonempty_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn owner_key_from_frame(resource_owner: Option<&Value>) -> String {
    let Some(obj) = resource_owner.and_then(|v| v.as_object()) else {
        return "global".to_string();
    };
    let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if kind.is_empty() || id.is_empty() {
        "global".to_string()
    } else {
        format!("{kind}:{id}")
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedComputerUseRequest {
    pub correlation_id: String,
    pub tool: String,
    pub arguments: Map<String, Value>,
    pub timeout_ms: u64,
    pub owner_key: String,
}

#[derive(Debug, Clone)]
pub struct ComputerUseResultPayload {
    pub ok: bool,
    pub content: Vec<Value>,
    pub error: Option<String>,
    pub timed_out: bool,
    pub truncated: bool,
}

impl ComputerUseResultPayload {
    fn success(content: Vec<Value>, truncated: bool) -> Self {
        Self {
            ok: true,
            content,
            error: None,
            timed_out: false,
            truncated,
        }
    }

    fn failure(error: impl Into<String>, timed_out: bool) -> Self {
        let raw = error.into();
        let trimmed = raw.trim();
        let msg = if trimmed.is_empty() {
            "computer use tool failed"
        } else {
            trimmed
        };
        let (cut, truncated) = truncate_utf8_bytes(msg, COMPUTER_USE_MAX_ERROR_BYTES);
        Self {
            ok: false,
            content: Vec::new(),
            error: Some(if cut.is_empty() {
                "computer use tool failed".to_string()
            } else {
                cut
            }),
            timed_out,
            truncated,
        }
    }

    fn into_frame(self, correlation_id: &str, tool: &str, duration_ms: u64) -> Value {
        let mut obj = Map::new();
        obj.insert("type".to_string(), json!(COMPUTER_USE_RESULT_MSG));
        obj.insert("correlationId".to_string(), json!(correlation_id));
        obj.insert("ok".to_string(), json!(self.ok));
        obj.insert("tool".to_string(), json!(tool));
        obj.insert("content".to_string(), Value::Array(self.content));
        obj.insert("durationMs".to_string(), json!(duration_ms));
        if !self.ok {
            let err = self
                .error
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "computer use tool failed".to_string());
            obj.insert("error".to_string(), json!(err));
        }
        if self.timed_out {
            obj.insert("timedOut".to_string(), json!(true));
        }
        if self.truncated {
            obj.insert("truncated".to_string(), json!(true));
        }
        Value::Object(obj)
    }
}

pub fn validate_computer_use_frame(
    raw: &Value,
) -> Result<ValidatedComputerUseRequest, (Option<String>, String, &'static str)> {
    let Some(obj) = raw.as_object() else {
        return Err((None, String::new(), "not_object"));
    };
    let cid = obj
        .get("correlationId")
        .and_then(|v| v.as_str())
        .filter(|s| (8..=128).contains(&s.len()))
        .map(ToString::to_string);
    let raw_tool = obj
        .get("tool")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "type" | "correlationId" | "tool" | "arguments" | "timeoutMs" | "resourceOwner"
        ) {
            return Err((cid, raw_tool, "unknown_field"));
        }
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(COMPUTER_USE_MSG) {
        return Err((cid, raw_tool, "invalid_type"));
    }
    let Some(correlation_id) = cid.clone() else {
        return Err((None, raw_tool, "invalid_correlationId"));
    };
    if !is_computer_use_tool(&raw_tool) {
        return Err((Some(correlation_id), raw_tool, "invalid_tool"));
    }

    let arguments = match obj.get("arguments") {
        None => Map::new(),
        Some(Value::Object(map)) => {
            let serialized = serde_json::to_string(map).unwrap_or_default();
            if serialized.len() > COMPUTER_USE_MAX_ARGUMENT_BYTES {
                return Err((Some(correlation_id), raw_tool, "arguments_too_large"));
            }
            map.clone()
        }
        Some(_) => return Err((Some(correlation_id), raw_tool, "invalid_arguments")),
    };

    let max_t = max_timeout_ms_for(&raw_tool);
    let timeout_ms = match obj.get("timeoutMs") {
        None => default_timeout_ms_for(&raw_tool),
        Some(v) => {
            let Some(n) = v.as_u64() else {
                return Err((Some(correlation_id), raw_tool, "invalid_timeoutMs"));
            };
            if n < COMPUTER_USE_MIN_TIMEOUT_MS || n > max_t {
                return Err((Some(correlation_id), raw_tool, "invalid_timeoutMs"));
            }
            n
        }
    };

    let owner_key = owner_key_from_frame(obj.get("resourceOwner"));

    Ok(ValidatedComputerUseRequest {
        correlation_id,
        tool: raw_tool,
        arguments,
        timeout_ms,
        owner_key,
    })
}

pub struct ComputerUseManager {
    shell_sem: Arc<Semaphore>,
    cancel_tx: watch::Sender<u64>,
    browsers: Arc<Mutex<HashMap<String, Arc<Mutex<BrowserController>>>>>,
    browser_order: Arc<Mutex<Vec<String>>>,
    ocu_client: Arc<Mutex<Option<OcuMcpClient>>>,
    ocu_provision_lock: Arc<Mutex<()>>,
    state_dir: Option<PathBuf>,
    cred_shared: Option<Arc<Mutex<ControlledNodeCredential>>>,
}

impl Default for ComputerUseManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ComputerUseManager {
    pub fn new() -> Self {
        let (cancel_tx, _) = watch::channel(0u64);
        Self {
            shell_sem: Arc::new(Semaphore::new(COMPUTER_USE_SHELL_CONCURRENCY_LIMIT)),
            cancel_tx,
            browsers: Arc::new(Mutex::new(HashMap::new())),
            browser_order: Arc::new(Mutex::new(Vec::new())),
            ocu_client: Arc::new(Mutex::new(None)),
            ocu_provision_lock: Arc::new(Mutex::new(())),
            state_dir: None,
            cred_shared: None,
        }
    }

    pub fn with_provisioning(
        state_dir: PathBuf,
        cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    ) -> Self {
        let mut mgr = Self::new();
        mgr.state_dir = Some(state_dir);
        mgr.cred_shared = Some(cred_shared);
        mgr
    }

    pub async fn dispatch(
        self: &Arc<Self>,
        frame: Value,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let req = match validate_computer_use_frame(&frame) {
            Ok(req) => req,
            Err((Some(cid), raw_tool, err_code)) => {
                let tool = if is_computer_use_tool(&raw_tool) {
                    raw_tool
                } else if raw_tool.is_empty() {
                    "shell_session1".to_string()
                } else {
                    raw_tool
                };
                if *auth_rx.borrow() {
                    let reply = ComputerUseResultPayload::failure(err_code, false)
                        .into_frame(&cid, &tool, 0);
                    let _ = out_tx.send(reply);
                }
                return;
            }
            Err((None, _, _)) => return,
        };

        let mgr = Arc::clone(self);
        let cancel_rx = self.cancel_tx.subscribe();
        tokio::spawn(async move {
            let started = Instant::now();
            let cid = req.correlation_id.clone();
            let tool = req.tool.clone();
            let payload = mgr.execute(req, cancel_rx).await;
            let duration_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            if *auth_rx.borrow() {
                let _ = out_tx.send(payload.into_frame(&cid, &tool, duration_ms));
            }
        });
    }

    pub async fn cancel_all(&self) {
        let next = self.cancel_tx.borrow().wrapping_add(1);
        let _ = self.cancel_tx.send(next);

        let all_browsers: Vec<Arc<Mutex<BrowserController>>> = {
            let mut map = self.browsers.lock().await;
            let mut order = self.browser_order.lock().await;
            order.clear();
            map.drain().map(|(_, v)| v).collect()
        };
        for ctrl in all_browsers {
            let mut guard = ctrl.lock().await;
            guard.close().await;
        }
        let mut ocu = self.ocu_client.lock().await;
        if let Some(mut client) = ocu.take() {
            client.close().await;
        }
    }

    async fn execute(
        self: &Arc<Self>,
        req: ValidatedComputerUseRequest,
        cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        if req.tool == "shell_session1" {
            return run_shell_session1(
                &req.arguments,
                req.timeout_ms,
                Arc::clone(&self.shell_sem),
                cancel_rx,
            )
            .await;
        }
        if is_browser_tool(&req.tool) {
            if req.tool == "browser_close" {
                let maybe = {
                    let mut map = self.browsers.lock().await;
                    let mut order = self.browser_order.lock().await;
                    order.retain(|k| k != &req.owner_key);
                    map.remove(&req.owner_key)
                };
                if let Some(ctrl) = maybe {
                    let mut guard = ctrl.lock().await;
                    guard.close().await;
                }
                return ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser closed" })],
                    false,
                );
            }
            let ctrl = self.get_or_create_browser(&req.owner_key).await;
            let mut guard = ctrl.lock().await;
            return guard
                .run(&req.tool, &req.arguments, req.timeout_ms, cancel_rx)
                .await;
        }
        return self
            .run_ocu_tool(&req.tool, &req.arguments, req.timeout_ms, cancel_rx)
            .await;
    }

    async fn run_ocu_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        timeout_ms: u64,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        if tool == "drag" {
            if let Some(dur) = args.get("duration_ms") {
                if !cfg!(windows) {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_unsupported_platform",
                        false,
                    );
                }
                let Some(d) = dur.as_i64() else {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                };
                if !(COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS)
                    .contains(&d)
                {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                }
                if d + 2_000 > timeout_ms as i64 {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_exceeds_timeout",
                        false,
                    );
                }
            }
        }

        let state_dir = self.state_dir.as_deref();
        let binary = match resolve_open_computer_use_binary(state_dir) {
            Ok(b) => b,
            Err(code) => {
                let explicit_set = std::env::var("IMCODES_COMPUTER_USE_EXE")
                    .ok()
                    .is_some_and(|s| !s.trim().is_empty());
                if !explicit_set {
                    if let (Some(sd), Some(cs)) = (state_dir, self.cred_shared.as_ref()) {
                        let _prov_guard = self.ocu_provision_lock.lock().await;
                        if let Ok(b) = resolve_open_computer_use_binary(Some(sd)) {
                            b
                        } else {
                            let cred = cs.lock().await.clone();
                            let _ = tokio::time::timeout(
                                Duration::from_millis(timeout_ms.min(60_000)),
                                ensure_computer_use_helper_installed(sd, &cred),
                            )
                            .await;
                            match resolve_open_computer_use_binary(Some(sd)) {
                                Ok(b) => b,
                                Err(c) => return ComputerUseResultPayload::failure(c, false),
                            }
                        }
                    } else {
                        return ComputerUseResultPayload::failure(code, false);
                    }
                } else {
                    return ComputerUseResultPayload::failure(code, false);
                }
            }
        };

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut guard = self.ocu_client.lock().await;
        if guard
            .as_mut()
            .is_some_and(|c| c.binary != binary || !c.process.is_alive())
        {
            if let Some(mut old) = guard.take() {
                old.close().await;
            }
        }
        if guard.is_none() {
            let start_res = tokio::select! {
                res = OcuMcpClient::start(binary.clone()) => res,
                _ = wait_cancel_changed(&mut cancel_rx) => Err("authority_revoked".to_string()),
            };
            match start_res {
                Ok(client) => *guard = Some(client),
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            }
        }

        let client = guard.as_mut().unwrap();
        let helper_tool = helper_tool_name(tool);
        let forwarded = forwarded_ocu_args(tool, args);
        let call_fut = async {
            let mut res = client
                .request(
                    "tools/call",
                    json!({ "name": helper_tool, "arguments": forwarded }),
                    remaining_until(deadline),
                )
                .await?;
            if is_action_tool(tool) && is_no_app_state_error(&res) {
                if let Some(app_name) = optional_nonempty_str(args, "app") {
                    let _ = client
                        .request(
                            "tools/call",
                            json!({
                                "name": "get_app_state",
                                "arguments": {
                                    "app": app_name,
                                    "text_limit": 1_000,
                                    "max_tree_nodes": 1_500,
                                    "max_tree_depth": 80,
                                }
                            }),
                            remaining_until(deadline),
                        )
                        .await;
                    res = client
                        .request(
                            "tools/call",
                            json!({ "name": helper_tool, "arguments": forwarded_ocu_args(tool, args) }),
                            remaining_until(deadline),
                        )
                        .await?;
                }
            }
            Ok::<Value, String>(res)
        };

        let outcome = tokio::select! {
            res = call_fut => res,
            _ = wait_cancel_changed(&mut cancel_rx) => Err("authority_revoked".to_string()),
        };

        match outcome {
            Ok(raw) => normalize_ocu_result(tool, args, &raw),
            Err(e) => {
                if let Some(mut broken) = guard.take() {
                    broken.close().await;
                }
                let timed_out = e.contains("timeout");
                ComputerUseResultPayload::failure(e, timed_out)
            }
        }
    }

    async fn get_or_create_browser(&self, owner_key: &str) -> Arc<Mutex<BrowserController>> {
        let evicted: Option<Arc<Mutex<BrowserController>>>;
        let ctrl = {
            let mut map = self.browsers.lock().await;
            let mut order = self.browser_order.lock().await;
            if let Some(existing) = map.get(owner_key) {
                evicted = None;
                Arc::clone(existing)
            } else {
                evicted = if map.len() >= MAX_BROWSER_OWNERS {
                    if let Some(oldest_key) = (!order.is_empty()).then(|| order.remove(0)) {
                        map.remove(&oldest_key)
                    } else {
                        None
                    }
                } else {
                    None
                };
                let created = Arc::new(Mutex::new(BrowserController::default()));
                map.insert(owner_key.to_string(), Arc::clone(&created));
                order.push(owner_key.to_string());
                created
            }
        };
        if let Some(old) = evicted {
            let mut guard = old.lock().await;
            guard.close().await;
        }
        ctrl
    }
}

async fn wait_cancel_changed(rx: &mut watch::Receiver<u64>) {
    let _ = rx.changed().await;
}

// ---------------------------------------------------------------------------
// Active Desktop User & Graphical Session Context (Linux / macOS / Windows)
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
#[derive(Debug, Clone)]
struct LinuxDesktopContext {
    user: Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    env: HashMap<String, String>,
    has_graphical_display: bool,
}

#[cfg(target_os = "linux")]
fn resolve_active_linux_desktop_user() -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile> {
    use crate::remote_desktop::ipc::{list_x11_display_numbers, X11_SOCKET_DIR};
    use crate::remote_desktop::linux_desktop::{
        pick_linux_desktop_user_profile, LinuxDesktopUserProfile,
    };
    use std::os::unix::fs::MetadataExt;

    let current_uid = unsafe { libc::geteuid() };
    if current_uid > 0 {
        if let Some(info) = crate::user_context::lookup_unix_user_by_uid(current_uid) {
            return Some(LinuxDesktopUserProfile {
                name: info.username,
                uid: info.uid,
                gid: info.gid,
                home: info.home_dir,
            });
        }
        let username = std::env::var("USER")
            .or_else(|_| std::env::var("LOGNAME"))
            .unwrap_or_else(|_| "user".to_string());
        let home = std::env::var("HOME").unwrap_or_else(|_| format!("/home/{username}"));
        return Some(LinuxDesktopUserProfile {
            name: username,
            uid: current_uid,
            gid: unsafe { libc::getegid() },
            home,
        });
    }

    let socket_dir = Path::new(X11_SOCKET_DIR);
    for num in list_x11_display_numbers(socket_dir) {
        if let Ok(meta) = std::fs::metadata(socket_dir.join(format!("X{num}"))) {
            let uid = meta.uid();
            if uid > 0 {
                if let Some(info) = crate::user_context::lookup_unix_user_by_uid(uid) {
                    return Some(LinuxDesktopUserProfile {
                        name: info.username,
                        uid: info.uid,
                        gid: info.gid,
                        home: info.home_dir,
                    });
                }
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir("/run/user") {
        let mut uids: Vec<u32> = entries
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
            .filter(|&uid| uid >= 1000)
            .collect();
        uids.sort_unstable();
        for uid in uids {
            if Path::new(&format!("/run/user/{uid}/bus")).exists() {
                if let Some(info) = crate::user_context::lookup_unix_user_by_uid(uid) {
                    return Some(LinuxDesktopUserProfile {
                        name: info.username,
                        uid: info.uid,
                        gid: info.gid,
                        home: info.home_dir,
                    });
                }
            }
        }
    }

    std::fs::read_to_string("/etc/passwd")
        .ok()
        .and_then(|passwd| pick_linux_desktop_user_profile(&passwd))
}

#[cfg(target_os = "linux")]
async fn resolve_linux_desktop_context() -> LinuxDesktopContext {
    use crate::local_panel_window::detect_wayland_socket_in_dir;
    use crate::remote_desktop::ipc::{
        accessible_x11_display_numbers, list_x11_display_numbers,
        resolve_linux_worker_display_env_with, X11_SOCKET_DIR,
    };

    let is_root = crate::config::is_effective_root();
    let user = resolve_active_linux_desktop_user();
    let mut env: HashMap<String, String> = std::env::vars().collect();
    if is_root {
        if let Some(ref u) = user {
            env.insert("USER".to_string(), u.name.clone());
            env.insert("LOGNAME".to_string(), u.name.clone());
            env.insert("HOME".to_string(), u.home.clone());
            env.remove("XAUTHORITY");
            env.remove("XDG_RUNTIME_DIR");
            env.remove("DBUS_SESSION_BUS_ADDRESS");
        }
    }

    let x11_dir = Path::new(X11_SOCKET_DIR);
    let existing_x11 = list_x11_display_numbers(x11_dir);
    let has_env_display = env.get("DISPLAY").is_some_and(|s| !s.trim().is_empty());
    if !has_env_display && !existing_x11.is_empty() {
        let accessible = accessible_x11_display_numbers(x11_dir).await;
        let effective_acc = if accessible.is_empty() && is_root && user.is_some() {
            existing_x11.clone()
        } else {
            accessible
        };
        env = resolve_linux_worker_display_env_with(&env, x11_dir, Some(&effective_acc), None);
    }

    if let Some(ref u) = user {
        let runtime_dir = format!("/run/user/{}", u.uid);
        if env.get("XDG_RUNTIME_DIR").is_none_or(|s| s.trim().is_empty())
            && Path::new(&runtime_dir).is_dir()
        {
            env.insert("XDG_RUNTIME_DIR".to_string(), runtime_dir.clone());
        }
        if env
            .get("DBUS_SESSION_BUS_ADDRESS")
            .is_none_or(|s| s.trim().is_empty())
        {
            if let Some(xdg) = env.get("XDG_RUNTIME_DIR") {
                let bus = Path::new(xdg).join("bus");
                if bus.exists() {
                    env.insert(
                        "DBUS_SESSION_BUS_ADDRESS".to_string(),
                        format!("unix:path={}", bus.display()),
                    );
                }
            }
        }
        if env
            .get("WAYLAND_DISPLAY")
            .is_none_or(|s| s.trim().is_empty())
        {
            if let Some(xdg) = env.get("XDG_RUNTIME_DIR") {
                if let Some(w) = detect_wayland_socket_in_dir(Path::new(xdg)) {
                    env.insert("WAYLAND_DISPLAY".to_string(), w);
                }
            }
        }
        if env.get("XAUTHORITY").is_none_or(|s| s.trim().is_empty()) {
            let home_xauth = Path::new(&u.home).join(".Xauthority");
            if home_xauth.is_file() {
                env.insert("XAUTHORITY".to_string(), home_xauth.to_string_lossy().into_owned());
            } else if let Some(xdg) = env.get("XDG_RUNTIME_DIR") {
                let rt_xauth = Path::new(xdg).join("Xauthority");
                if rt_xauth.is_file() {
                    env.insert("XAUTHORITY".to_string(), rt_xauth.to_string_lossy().into_owned());
                }
            }
        }
    }

    if env.get("PATH").is_none_or(|s| s.trim().is_empty()) {
        env.insert(
            "PATH".to_string(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string(),
        );
    }

    let has_graphical_display = env.get("DISPLAY").is_some_and(|s| !s.trim().is_empty())
        || env
            .get("WAYLAND_DISPLAY")
            .is_some_and(|s| !s.trim().is_empty());

    LinuxDesktopContext {
        user,
        env,
        has_graphical_display,
    }
}

#[cfg(target_os = "macos")]
async fn resolve_macos_root_aqua_user() -> Option<crate::remote_desktop::ipc::MacosAquaUserSession> {
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    if !crate::config::is_effective_root() {
        return None;
    }
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    let runner = RealMacosSystemCommandRunner;
    resolve_macos_aqua_user_session_with(console_uid, &runner)
        .await
        .ok()
}

#[cfg(unix)]
fn apply_unix_pgid_and_drop(
    cmd: &mut tokio::process::Command,
    drop_user: Option<(u32, u32)>,
) {
    unsafe {
        cmd.pre_exec(move || {
            let _ = libc::setsid();
            if let Some((uid, gid)) = drop_user {
                let cur_uid = libc::geteuid();
                if cur_uid == 0 && uid != 0 {
                    let gids = [gid as libc::gid_t];
                    if libc::setgroups(gids.len() as _, gids.as_ptr()) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setgid(gid as libc::gid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setuid(uid as libc::uid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
            }
            Ok(())
        });
    }
}

#[cfg(unix)]
fn kill_unix_process_group(pid: u32) {
    if pid > 0 {
        unsafe {
            let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
fn chown_unix_path(path: &Path, uid: u32, gid: u32) {
    if let Ok(c_path) = std::ffi::CString::new(path.as_os_str().to_string_lossy().as_bytes()) {
        unsafe {
            let _ = libc::chown(c_path.as_ptr(), uid as libc::uid_t, gid as libc::gid_t);
        }
    }
}

// ---------------------------------------------------------------------------
// shell_session1
// ---------------------------------------------------------------------------

async fn read_bounded_async_pipe<R: AsyncRead + Unpin>(mut reader: R, limit: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(n);
                    out.extend_from_slice(&buf[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }
    (out, truncated)
}

#[cfg(windows)]
fn read_bounded_std_file(mut file: std::fs::File, limit: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    loop {
        match file.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(n);
                    out.extend_from_slice(&buf[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }
    (out, truncated)
}

async fn run_shell_session1(
    args: &Map<String, Value>,
    timeout_ms: u64,
    shell_sem: Arc<Semaphore>,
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
        res = tokio::time::timeout(Duration::from_millis(timeout_ms), shell_sem.acquire_owned()) => {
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

    let res = execute_shell_in_active_desktop(command, shell, cwd.as_deref(), timeout_ms, cancel_rx).await;
    drop(permit);
    res
}

async fn execute_shell_in_active_desktop(
    command: &str,
    shell: Option<&str>,
    cwd: Option<&Path>,
    timeout_ms: u64,
    #[cfg_attr(not(windows), allow(unused_mut))] mut cancel_rx: watch::Receiver<u64>,
) -> ComputerUseResultPayload {
    #[cfg(windows)]
    {
        use crate::remote_desktop::windows_session;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let (exe_path, cmd_line, extra_env_owned): (PathBuf, String, Vec<(String, String)>) =
            if shell == Some("cmd") {
                let exe = PathBuf::from(crate::user_context::trusted_windows_cmd_path());
                let raw = crate::exec::build_windows_cmd_bootstrap_raw_arg();
                let line = format!(
                    "{} /d /v:on /s /c {}",
                    windows_session::quote_windows_arg(&exe.to_string_lossy()),
                    raw
                );
                (
                    exe,
                    line,
                    vec![(
                        crate::exec::WINDOWS_CMD_BOOTSTRAP_ENV.to_string(),
                        command.to_string(),
                    )],
                )
            } else {
                let exe = PathBuf::from(crate::user_context::trusted_windows_powershell_path());
                let cmd_args = vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-ExecutionPolicy".to_string(),
                    "Bypass".to_string(),
                    "-Command".to_string(),
                    command.to_string(),
                ];
                let line = windows_session::build_windows_command_line(&exe, &cmd_args);
                (exe, line, Vec::new())
            };

        if windows_session::is_service_process()
            && windows_session::resolve_active_desktop_user_session_id().is_some()
        {
            let cwd_buf = cwd.map(Path::to_path_buf);
            let extra_refs: Vec<(&str, &str)> = extra_env_owned
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            let spawned = windows_session::spawn_piped_in_active_user_session(
                &exe_path,
                &cmd_line,
                cwd_buf.as_deref(),
                true,
                false,
                &extra_refs,
            );
            match spawned {
                Ok(proc_info) => {
                    let proc_handle = Arc::new(proc_info.process);
                    let stdout_file = proc_info.stdout;
                    let stderr_file = proc_info.stderr;
                    let out_task = tokio::task::spawn_blocking(move || {
                        read_bounded_std_file(stdout_file, SHELL_SESSION1_OUTPUT_MAX_BYTES)
                    });
                    let err_task = tokio::task::spawn_blocking(move || {
                        read_bounded_std_file(stderr_file, SHELL_SESSION1_OUTPUT_MAX_BYTES)
                    });
                    let wait_handle = Arc::clone(&proc_handle);
                    let mut wait_task =
                        tokio::task::spawn_blocking(move || wait_handle.wait_exit());

                    let mut timed_out = false;
                    let mut cancelled = false;
                    let exit_code = tokio::select! {
                        res = &mut wait_task => res.ok().flatten(),
                        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                            timed_out = true;
                            proc_handle.terminate();
                            let _ = wait_task.await;
                            None
                        }
                        _ = wait_cancel_changed(&mut cancel_rx) => {
                            cancelled = true;
                            proc_handle.terminate();
                            let _ = wait_task.await;
                            None
                        }
                    };
                    let (out_bytes, out_trunc) = out_task.await.unwrap_or_default();
                    let (err_bytes, err_trunc) = err_task.await.unwrap_or_default();
                    let truncated = out_trunc || err_trunc;
                    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
                    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
                    let err_str = if cancelled {
                        Some("authority_revoked")
                    } else if timed_out {
                        Some("shell_session1_timeout")
                    } else {
                        None
                    };
                    return format_shell_result(exit_code, stdout, stderr, timed_out, truncated, err_str);
                }
                Err(err) => {
                    return format_shell_result(None, String::new(), String::new(), false, false, Some(&err));
                }
            }
        }

        let mut cmd = if shell == Some("cmd") {
            let mut c = tokio::process::Command::new(crate::user_context::trusted_windows_cmd_path());
            c.args(["/d", "/v:on", "/s", "/c"]);
            c.raw_arg(crate::exec::build_windows_cmd_bootstrap_raw_arg());
            c.env(crate::exec::WINDOWS_CMD_BOOTSTRAP_ENV, command);
            c
        } else {
            let mut c = tokio::process::Command::new(crate::user_context::trusted_windows_powershell_path());
            c.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                command,
            ]);
            c
        };
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
        return spawn_and_collect_tokio_shell(cmd, timeout_ms, cancel_rx).await;
    }

    #[cfg(not(windows))]
    {
        let shell_bin = if shell == Some("bash") { "bash" } else { "sh" };
        #[cfg(target_os = "macos")]
        let cmd = {
            if let Some(aqua) = resolve_macos_root_aqua_user().await {
                use crate::remote_desktop::ipc::{MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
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
            } else {
                let mut c = tokio::process::Command::new(shell_bin);
                c.args(["-lc", command]);
                if let Some(dir) = cwd {
                    c.current_dir(dir);
                }
                apply_unix_pgid_and_drop(&mut c, None);
                c
            }
        };

        #[cfg(target_os = "linux")]
        let cmd = {
            let ctx = resolve_linux_desktop_context().await;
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

        spawn_and_collect_tokio_shell(cmd, timeout_ms, cancel_rx).await
    }
}

async fn spawn_and_collect_tokio_shell(
    mut cmd: tokio::process::Command,
    timeout_ms: u64,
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
    #[cfg(unix)]
    let pid = child.id().unwrap_or(0);
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(p) => read_bounded_async_pipe(p, SHELL_SESSION1_OUTPUT_MAX_BYTES).await,
            None => (Vec::new(), false),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(p) => read_bounded_async_pipe(p, SHELL_SESSION1_OUTPUT_MAX_BYTES).await,
            None => (Vec::new(), false),
        }
    });

    let mut timed_out = false;
    let mut cancelled = false;
    let status = tokio::select! {
        res = child.wait() => res.ok(),
        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
            timed_out = true;
            #[cfg(unix)]
            kill_unix_process_group(pid);
            let _ = child.start_kill();
            let _ = child.wait().await;
            None
        }
        _ = wait_cancel_changed(&mut cancel_rx) => {
            cancelled = true;
            #[cfg(unix)]
            kill_unix_process_group(pid);
            let _ = child.start_kill();
            let _ = child.wait().await;
            None
        }
    };
    let (out_bytes, out_trunc) = out_task.await.unwrap_or_default();
    let (err_bytes, err_trunc) = err_task.await.unwrap_or_default();
    let truncated = out_trunc || err_trunc;
    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
    let exit_code = status.and_then(|s| s.code());
    let err_str = if cancelled {
        Some("authority_revoked")
    } else if timed_out {
        Some("shell_session1_timeout")
    } else {
        None
    };
    format_shell_result(exit_code, stdout, stderr, timed_out, truncated, err_str)
}

fn format_shell_result(
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    truncated: bool,
    error: Option<&str>,
) -> ComputerUseResultPayload {
    let mut payload = json!({
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "timedOut": timed_out,
        "truncated": truncated,
    });
    if let Some(err) = error {
        payload["error"] = json!(err);
    }
    let ok = error.is_none() && !timed_out;
    let (text, text_trunc) = truncate_utf8_bytes(&payload.to_string(), COMPUTER_USE_MAX_TEXT_BYTES);
    let any_trunc = truncated || text_trunc;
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

fn browser_executable_candidates(args: &Map<String, Value>) -> Vec<String> {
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
                "/snap/bin/chromium".to_string(),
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

fn is_executable_file(path: &Path) -> bool {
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

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn first_existing_browser(args: &Map<String, Value>) -> Result<PathBuf, &'static str> {
    for candidate in browser_executable_candidates(args) {
        let has_sep = candidate.contains('/') || candidate.contains('\\');
        if has_sep {
            let p = PathBuf::from(&candidate);
            if is_executable_file(&p) {
                return Ok(p);
            }
        } else if let Some(found) = find_in_path(&candidate) {
            return Ok(found);
        }
    }
    Err("browser_executable_not_found")
}

fn reserve_free_port() -> Result<u16, &'static str> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|_| "browser_debug_port_unavailable")?;
    let port = listener
        .local_addr()
        .map_err(|_| "browser_debug_port_unavailable")?
        .port();
    drop(listener);
    if port == 0 {
        return Err("browser_debug_port_unavailable");
    }
    Ok(port)
}

enum SpawnedBrowserHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser(crate::remote_desktop::windows_session::OwnedHandle),
}

impl SpawnedBrowserHandle {
    fn kill(&mut self) {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, pid } => {
                kill_unix_process_group(*pid);
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::ActiveUser(handle) => {
                handle.terminate();
            }
        }
    }
}

struct CdpClient {
    cmd_tx: mpsc::UnboundedSender<CdpCommand>,
    reader_task: tokio::task::JoinHandle<()>,
}

enum CdpCommand {
    Call {
        method: String,
        params: Value,
        resp_tx: oneshot::Sender<Result<Value, String>>,
    },
    WaitEvent {
        method: String,
        waiter_tx: oneshot::Sender<()>,
    },
}

impl CdpClient {
    async fn connect(ws_url: &str, timeout_dur: Duration) -> Result<Self, String> {
        let (ws_stream, _) = tokio::time::timeout(
            timeout_dur,
            tokio_tungstenite::connect_async(ws_url),
        )
        .await
        .map_err(|_| "browser_cdp_connect_timeout".to_string())?
        .map_err(|e| format!("browser_cdp_connect_failed:{e}"))?;

        let (mut write, mut read) = ws_stream.split();
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<CdpCommand>();

        let reader_task = tokio::spawn(async move {
            let mut next_id: u64 = 1;
            let mut pending: HashMap<u64, oneshot::Sender<Result<Value, String>>> = HashMap::new();
            let mut waiters: Vec<(String, oneshot::Sender<()>)> = Vec::new();
            loop {
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        let Some(cmd) = cmd else {
                            break;
                        };
                        match cmd {
                            CdpCommand::Call { method, params, resp_tx } => {
                                let id = next_id;
                                next_id += 1;
                                let frame = json!({
                                    "id": id,
                                    "method": method,
                                    "params": params,
                                });
                                pending.insert(id, resp_tx);
                                if write.send(Message::Text(frame.to_string().into())).await.is_err() {
                                    if let Some(tx) = pending.remove(&id) {
                                        let _ = tx.send(Err("browser_cdp_closed".to_string()));
                                    }
                                    break;
                                }
                            }
                            CdpCommand::WaitEvent { method, waiter_tx } => {
                                waiters.push((method, waiter_tx));
                            }
                        }
                    }
                    inbound = read.next() => {
                        match inbound {
                            Some(Ok(Message::Text(txt))) => {
                                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                                    continue;
                                };
                                if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
                                    if let Some(tx) = pending.remove(&id) {
                                        if let Some(err) = val.get("error") {
                                            let msg = err
                                                .get("message")
                                                .and_then(|v| v.as_str())
                                                .map(ToString::to_string)
                                                .unwrap_or_else(|| err.to_string());
                                            let _ = tx.send(Err(msg));
                                        } else {
                                            let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                                        }
                                    }
                                } else if let Some(method) = val.get("method").and_then(|v| v.as_str()) {
                                    let mut remaining = Vec::with_capacity(waiters.len());
                                    for (w_method, tx) in waiters.drain(..) {
                                        if w_method == method {
                                            let _ = tx.send(());
                                        } else {
                                            remaining.push((w_method, tx));
                                        }
                                    }
                                    waiters = remaining;
                                }
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        }
                    }
                }
            }
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("browser_cdp_closed".to_string()));
            }
        });

        Ok(Self {
            cmd_tx,
            reader_task,
        })
    }

    async fn call(&self, method: &str, params: Value, timeout_dur: Duration) -> Result<Value, String> {
        let (resp_tx, resp_rx) = oneshot::channel();
        self.cmd_tx
            .send(CdpCommand::Call {
                method: method.to_string(),
                params,
                resp_tx,
            })
            .map_err(|_| "browser_cdp_not_connected".to_string())?;
        tokio::time::timeout(timeout_dur, resp_rx)
            .await
            .map_err(|_| format!("browser_cdp_timeout:{method}"))?
            .map_err(|_| "browser_cdp_closed".to_string())?
    }

    fn subscribe_event(&self, method: &str) -> oneshot::Receiver<()> {
        let (waiter_tx, waiter_rx) = oneshot::channel();
        let _ = self.cmd_tx.send(CdpCommand::WaitEvent {
            method: method.to_string(),
            waiter_tx,
        });
        waiter_rx
    }

    fn close(self) {
        self.reader_task.abort();
    }
}

#[derive(Default)]
struct BrowserController {
    child: Option<SpawnedBrowserHandle>,
    user_data_dir: Option<PathBuf>,
    client: Option<CdpClient>,
    cdp_http_endpoint: Option<String>,
}

impl BrowserController {
    async fn close(&mut self) {
        if let Some(client) = self.client.take() {
            let _ = tokio::time::timeout(
                Duration::from_millis(800),
                client.call("Browser.close", json!({}), Duration::from_millis(800)),
            )
            .await;
            client.close();
        }
        self.cdp_http_endpoint = None;
        if let Some(mut handle) = self.child.take() {
            handle.kill();
        }
        if let Some(dir) = self.user_data_dir.take() {
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
    }

    async fn run(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        timeout_ms: u64,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let fut = self.run_inner(tool, args, deadline);
        tokio::select! {
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), fut) => {
                match res {
                    Ok(Ok(payload)) => payload,
                    Ok(Err((err, is_timeout))) => ComputerUseResultPayload::failure(err, is_timeout),
                    Err(_) => {
                        if self.client.is_none() || matches!(tool, "browser_open" | "browser_navigate") {
                            self.close().await;
                        }
                        ComputerUseResultPayload::failure("browser_timeout", true)
                    }
                }
            }
            _ = wait_cancel_changed(&mut cancel_rx) => {
                self.close().await;
                ComputerUseResultPayload::failure("authority_revoked", false)
            }
        }
    }

    async fn run_inner(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<ComputerUseResultPayload, (String, bool)> {
        if self.client.is_none() {
            self.start_or_attach(args, deadline)
                .await
                .map_err(|e| {
                    let timed_out = e.contains("timeout");
                    (e, timed_out)
                })?;
        }

        match tool {
            "browser_open" | "browser_navigate" => {
                let url = optional_nonempty_str(args, "url");
                if tool == "browser_navigate" && url.is_none() {
                    return Err(("url_required".to_string(), false));
                }
                if let Some(target_url) = url {
                    self.navigate(target_url, deadline).await?;
                }
                self.snapshot(args, deadline).await.map_err(|e| (e, false))
            }
            "browser_snapshot" => self.snapshot(args, deadline).await.map_err(|e| (e, false)),
            "browser_click" => {
                let script = browser_selector_script(args, "click");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                Ok(ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_click completed" })],
                    false,
                ))
            }
            "browser_fill" => {
                if args.get("value").and_then(|v| v.as_str()).is_none() {
                    return Err(("value_required".to_string(), false));
                }
                let script = browser_selector_script(args, "fill");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                Ok(ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_fill completed" })],
                    false,
                ))
            }
            "browser_press" => {
                let Some(key) = optional_nonempty_str(args, "key") else {
                    return Err(("key_required".to_string(), false));
                };
                if optional_nonempty_str(args, "selector").is_some()
                    || optional_nonempty_str(args, "text").is_some()
                {
                    let script = browser_selector_script(args, "focus");
                    self.eval_in_page(&script, deadline)
                        .await
                        .map_err(|e| (e, false))?;
                }
                let rem = remaining_until(deadline).min(Duration::from_secs(30));
                let client = self
                    .client
                    .as_ref()
                    .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyDown", "key": key }),
                        rem,
                    )
                    .await
                    .map_err(|e| (e, false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyUp", "key": key }),
                        remaining_until(deadline).min(Duration::from_secs(30)),
                    )
                    .await
                    .map_err(|e| (e, false))?;
                Ok(ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_press completed" })],
                    false,
                ))
            }
            "browser_evaluate" => {
                let Some(script) = optional_nonempty_str(args, "script") else {
                    return Err(("script_required".to_string(), false));
                };
                let val = self
                    .eval_in_page(script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let json_str = serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string());
                let (text, truncated) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
                Ok(ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": text })],
                    truncated,
                ))
            }
            _ => Err((format!("unsupported_browser_tool:{tool}"), false)),
        }
    }

    async fn start_or_attach(
        &mut self,
        args: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<(), String> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| format!("browser_http_client_failed:{e}"))?;

        if let Some(cdp_endpoint) = optional_nonempty_str(args, "cdpEndpoint") {
            let parsed = url::Url::parse(cdp_endpoint)
                .map_err(|_| "browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string())?;
            let scheme = parsed.scheme();
            if !matches!(scheme, "http" | "https" | "ws" | "wss") {
                return Err("browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string());
            }
            let base_scheme = if scheme == "https" || scheme == "wss" {
                "https"
            } else {
                "http"
            };
            let host = parsed
                .host_str()
                .ok_or_else(|| "browser_cdp_endpoint_invalid".to_string())?;
            let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            let base = format!("{base_scheme}://{host}{port_part}");
            let version_ua = wait_for_cdp(&http, &base, deadline.min(Instant::now() + Duration::from_secs(10)))
                .await
                .unwrap_or_default();
            let needs_page_target =
                matches!(scheme, "http" | "https") || parsed.path().contains("/devtools/browser/");
            let ws_url = if needs_page_target {
                let target_url = optional_nonempty_str(args, "url").unwrap_or("about:blank");
                new_page_target(&http, &base, target_url).await?
            } else {
                cdp_endpoint.to_string()
            };
            let client = connect_and_configure_page(&ws_url, args, &version_ua, deadline).await?;
            self.cdp_http_endpoint = Some(base);
            self.client = Some(client);
            return Ok(());
        }

        let browser_exe = first_existing_browser(args).map_err(ToString::to_string)?;
        let temp_dir = std::env::temp_dir().join(format!("imcodes-browser-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("browser_profile_dir_failed:{e}"))?;
        let port = reserve_free_port().map_err(ToString::to_string)?;

        let spawned = match spawn_browser_process(&browser_exe, &temp_dir, args, port).await {
            Ok(h) => h,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        };
        self.child = Some(spawned);
        self.user_data_dir = Some(temp_dir);

        let base = format!("http://127.0.0.1:{port}");
        let setup_res = async {
            let version_ua = wait_for_cdp(&http, &base, deadline).await?;
            let target_url = optional_nonempty_str(args, "url").unwrap_or("about:blank");
            let ws_url = new_page_target(&http, &base, target_url).await?;
            let client = connect_and_configure_page(&ws_url, args, &version_ua, deadline).await?;
            Ok::<CdpClient, String>(client)
        }
        .await;

        match setup_res {
            Ok(client) => {
                self.cdp_http_endpoint = Some(base);
                self.client = Some(client);
                Ok(())
            }
            Err(e) => {
                self.close().await;
                Err(e)
            }
        }
    }

    async fn navigate(&self, url: &str, deadline: Instant) -> Result<(), (String, bool)> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
        let load_rx = client.subscribe_event("Page.loadEventFired");
        let call_rem = remaining_until(deadline).min(Duration::from_secs(30));
        let nav_res = client
            .call("Page.navigate", json!({ "url": url }), call_rem)
            .await
            .map_err(|e| {
                let to = e.contains("timeout");
                (e, to)
            })?;
        if let Some(err_text) = nav_res
            .get("errorText")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Err((format!("browser_navigation_failed:{err_text}"), false));
        }
        let wait_rem = remaining_until(deadline);
        if wait_rem.is_zero() {
            return Err(("browser_timeout".to_string(), true));
        }
        if tokio::time::timeout(wait_rem, load_rx).await.is_err() {
            return Err(("browser_timeout".to_string(), true));
        }
        Ok(())
    }

    async fn eval_in_page(&self, expression: &str, deadline: Instant) -> Result<Value, String> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| "browser_cdp_not_connected".to_string())?;
        let rem = remaining_until(deadline).min(Duration::from_secs(30));
        eval_in_cdp_client(client, expression, rem).await
    }

    async fn snapshot(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<ComputerUseResultPayload, String> {
        let text_limit = clamp_i64(
            args.get("textLimit"),
            32_000,
            1_000,
            COMPUTER_USE_MAX_TEXT_BYTES as i64,
        );
        let expr = format!(
            "(() => {{
                const elements = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=\"button\"],[role=\"link\"]')).slice(0, 80).map((el) => ({{
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || el.textContent || '').trim().slice(0, 160),
                    aria: el.getAttribute('aria-label') || '',
                    role: el.getAttribute('role') || '',
                    placeholder: el.getAttribute('placeholder') || '',
                    type: el.getAttribute('type') || '',
                    id: el.id || '',
                    name: el.getAttribute('name') || '',
                    href: el.href || ''
                }}));
                return {{ url: location.href, title: document.title, visibleText: (document.body?.innerText || '').slice(0, {text_limit}), elements }};
            }})()"
        );
        let page_val = self.eval_in_page(&expr, deadline).await?;
        let mut combined = match page_val {
            Value::Object(m) => m,
            other => {
                let mut m = Map::new();
                m.insert("page".to_string(), other);
                m
            }
        };
        if let Some(ref ep) = self.cdp_http_endpoint {
            if let Ok(u) = url::Url::parse(ep) {
                if let (Some(h), Some(p)) = (u.host_str(), u.port()) {
                    combined.insert(
                        "automation".to_string(),
                        json!({
                            "cdpEndpoint": format!("{}://{}:{}", u.scheme(), h, p),
                            "cdpHost": h,
                            "cdpPort": p,
                        }),
                    );
                }
            }
        }
        let json_str = serde_json::to_string(&Value::Object(combined)).unwrap_or_else(|_| "{}".to_string());
        let (text, text_trunc) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
        let mut items = vec![json!({ "type": "text", "text": text })];
        let mut img_trunc = false;
        if args.get("includeImage").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(client) = self.client.as_ref() {
                let (maybe_img, t) = capture_browser_screenshot(client, args, deadline).await?;
                img_trunc = t;
                if let Some(img_item) = maybe_img {
                    items.push(img_item);
                }
            }
        }
        Ok(ComputerUseResultPayload::success(
            items,
            text_trunc || img_trunc,
        ))
    }
}

fn remaining_until(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

async fn wait_for_cdp(
    http: &reqwest::Client,
    base: &str,
    deadline: Instant,
) -> Result<String, String> {
    let url = format!("{base}/json/version");
    while Instant::now() < deadline {
        let req_timeout = remaining_until(deadline).min(Duration::from_secs(2));
        if let Ok(resp) = http.get(&url).timeout(req_timeout).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let ua = val
                        .get("User-Agent")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    return Ok(ua);
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("browser_debug_port_unavailable".to_string())
}

async fn new_page_target(http: &reqwest::Client, base: &str, page_url: &str) -> Result<String, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(page_url.as_bytes()).collect();
    let endpoint = format!("{base}/json/new?{encoded}");
    let mut resp = http
        .put(&endpoint)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("browser_target_failed:{e}"))?;
    if resp.status().as_u16() == 405 {
        resp = http
            .get(&endpoint)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("browser_target_failed:{e}"))?;
    }
    if !resp.status().is_success() {
        return Err(format!("browser_target_failed:{}", resp.status().as_u16()));
    }
    let val = resp
        .json::<Value>()
        .await
        .map_err(|_| "browser_target_missing_ws".to_string())?;
    val.get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .ok_or_else(|| "browser_target_missing_ws".to_string())
}

async fn connect_and_configure_page(
    ws_url: &str,
    args: &Map<String, Value>,
    version_ua: &str,
    deadline: Instant,
) -> Result<CdpClient, String> {
    let client = CdpClient::connect(ws_url, remaining_until(deadline).min(Duration::from_secs(30))).await?;
    let _ = client
        .call(
            "Page.enable",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(30)),
        )
        .await;
    let _ = client
        .call(
            "Runtime.enable",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(30)),
        )
        .await;

    let explicit_ua = optional_nonempty_str(args, "userAgent").map(ToString::to_string);
    let source_ua = match explicit_ua {
        Some(u) => u,
        None if !version_ua.is_empty() => version_ua.to_string(),
        None => eval_in_cdp_client(
            &client,
            "navigator.userAgent",
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok()
        .and_then(|v| v.as_str().map(ToString::to_string))
        .unwrap_or_default(),
    };
    let ua = normalize_browser_user_agent(&source_ua);
    if !ua.is_empty() {
        let override_res = client
            .call(
                "Emulation.setUserAgentOverride",
                json!({ "userAgent": ua }),
                remaining_until(deadline).min(Duration::from_secs(15)),
            )
            .await;
        if override_res.is_err() {
            let _ = client
                .call(
                    "Network.setUserAgentOverride",
                    json!({ "userAgent": ua }),
                    remaining_until(deadline).min(Duration::from_secs(15)),
                )
                .await;
        }
    }
    Ok(client)
}

async fn eval_in_cdp_client(
    client: &CdpClient,
    expression: &str,
    timeout_dur: Duration,
) -> Result<Value, String> {
    let ms = timeout_dur.as_millis().min(30_000) as u64;
    let res = client
        .call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "awaitPromise": true,
                "returnByValue": true,
                "timeout": ms,
            }),
            timeout_dur.min(Duration::from_secs(30)),
        )
        .await?;
    if let Some(ex) = res.get("exceptionDetails") {
        let text = ex
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(|v| v.as_str())
            .or_else(|| ex.get("text").and_then(|v| v.as_str()))
            .unwrap_or("browser_evaluate_failed");
        return Err(text.to_string());
    }
    if let Some(result) = res.get("result") {
        if let Some(val) = result.get("value") {
            return Ok(val.clone());
        }
        if let Some(desc) = result.get("description") {
            return Ok(desc.clone());
        }
    }
    Ok(Value::Null)
}

async fn capture_browser_screenshot(
    client: &CdpClient,
    args: &Map<String, Value>,
    deadline: Instant,
) -> Result<(Option<Value>, bool), String> {
    let format = match optional_nonempty_str(args, "imageFormat") {
        Some("png") => "png",
        Some("webp") => "webp",
        _ => "jpeg",
    };
    let quality = clamp_i64(args.get("imageQuality"), 60, 1, 100);
    let max_width = clamp_i64(args.get("imageMaxWidth"), 1280, 320, 3840) as f64;
    let metrics = client
        .call(
            "Page.getLayoutMetrics",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok();
    let clip = metrics
        .as_ref()
        .and_then(|m| m.get("cssVisualViewport"))
        .and_then(|vp| {
            let w = vp.get("clientWidth").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let h = vp.get("clientHeight").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let x = vp.get("pageX").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let y = vp.get("pageY").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let scale = (max_width / w).min(1.0);
            Some(json!({ "x": x, "y": y, "width": w, "height": h, "scale": scale }))
        });
    let attempts: Vec<(&str, Option<i64>)> = if format == "png" {
        vec![("png", None), ("jpeg", Some(45))]
    } else {
        vec![(format, Some(quality)), (format, Some(40)), ("jpeg", Some(25))]
    };

    let mut used_fallback = false;
    for (fmt, q) in attempts {
        let mut params = Map::new();
        params.insert("format".to_string(), json!(fmt));
        params.insert("fromSurface".to_string(), json!(true));
        params.insert("captureBeyondViewport".to_string(), json!(false));
        if let Some(qv) = q {
            params.insert("quality".to_string(), json!(qv));
        }
        if let Some(ref c) = clip {
            params.insert("clip".to_string(), c.clone());
        }
        let raw = client
            .call(
                "Page.captureScreenshot",
                Value::Object(params),
                remaining_until(deadline).min(Duration::from_secs(30)),
            )
            .await?;
        let data = raw
            .get("data")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "browser_screenshot_missing_data".to_string())?;
        if data.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
            return Ok((
                Some(json!({
                    "type": "image",
                    "data": data,
                    "mimeType": format!("image/{fmt}"),
                })),
                used_fallback,
            ));
        }
        used_fallback = true;
    }
    Ok((None, true))
}

fn browser_selector_script(args: &Map<String, Value>, action: &str) -> String {
    let selector = serde_json::to_string(&optional_nonempty_str(args, "selector")).unwrap_or_else(|_| "null".into());
    let text = serde_json::to_string(&optional_nonempty_str(args, "text")).unwrap_or_else(|_| "null".into());
    let value = serde_json::to_string(args.get("value").and_then(|v| v.as_str()).unwrap_or(""))
        .unwrap_or_else(|_| "\"\"".into());
    let exact = args.get("exact").and_then(|v| v.as_bool()) == Some(true);
    let action_json = serde_json::to_string(action).unwrap_or_else(|_| "\"click\"".into());
    format!(
        r#"(() => {{
            const selector = {selector};
            const explicitText = {text};
            const exact = {exact};
            const value = {value};
            function visible(el) {{ const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }}
            function byVisibleText(wanted) {{
                if (!wanted) return null;
                const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex]'));
                const all = interactive.length > 0 ? interactive : Array.from(document.querySelectorAll('*'));
                const matches = all.map((candidate) => {{
                    const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
                    return {{ candidate, t }};
                }}).filter(({{ candidate, t }}) => visible(candidate) && (exact ? t === wanted : t.includes(wanted)));
                const exactMatch = matches.find(({{ t }}) => t === wanted);
                if (exactMatch) return exactMatch.candidate;
                matches.sort((a, b) => a.t.length - b.t.length);
                return matches[0]?.candidate || null;
            }}
            let el = null;
            let selectorError = null;
            let selectorText = selector;
            if (selector) {{
                if (selector.startsWith('text=')) {{
                    selectorText = selector.slice('text='.length).trim();
                }} else {{
                    try {{ el = document.querySelector(selector); }}
                    catch (error) {{ selectorError = error instanceof Error ? error.message : String(error); }}
                }}
                if (!el) el = byVisibleText(selectorText);
            }}
            if (!el) el = byVisibleText(explicitText);
            if (!el && selectorError) throw new Error('invalid_selector: ' + selectorError);
            if (!el) throw new Error('element_not_found: ' + (selector || explicitText || 'selector_or_text_required'));
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            el.focus?.();
            if ({action_json} === 'click') {{ el.click(); return true; }}
            if ({action_json} === 'fill') {{
                el.value = value;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return true;
            }}
            return true;
        }})()"#
    )
}

async fn spawn_browser_process(
    browser_exe: &Path,
    user_data_dir: &Path,
    args: &Map<String, Value>,
    port: u16,
) -> Result<SpawnedBrowserHandle, String> {
    #[cfg(target_os = "linux")]
    {
        let ctx = resolve_linux_desktop_context().await;
        if let Some(ref u) = ctx.user {
            chown_unix_path(user_data_dir, u.uid, u.gid);
        }
        let launch_args = build_browser_launch_args_for_display(
            user_data_dir,
            args,
            true,
            ctx.has_graphical_display,
            port,
        );
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (k, v) in &ctx.env {
            cmd.env(k, v);
        }
        apply_unix_pgid_and_drop(&mut cmd, ctx.user.as_ref().map(|u| (u.uid, u.gid)));
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        Ok(SpawnedBrowserHandle::TokioChild { child, pid })
    }

    #[cfg(target_os = "macos")]
    {
        let launch_args = build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        if let Some(aqua) = resolve_macos_root_aqua_user().await {
            use crate::remote_desktop::ipc::{MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
            chown_unix_path(user_data_dir, aqua.uid, aqua.gid);
            let mut cmd = tokio::process::Command::new(MACOS_LAUNCHCTL_PATH);
            cmd.args([
                "asuser",
                &aqua.uid.to_string(),
                MACOS_SUDO_PATH,
                "-n",
                "-u",
                &aqua.name,
                MACOS_ENV_PATH,
                &format!("HOME={}", aqua.home),
                &format!("TMPDIR={}", aqua.temp_dir),
                &browser_exe.to_string_lossy(),
            ]);
            cmd.args(&launch_args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            apply_unix_pgid_and_drop(&mut cmd, None);
            let child = cmd
                .spawn()
                .map_err(|e| format!("browser_spawn_failed:{e}"))?;
            let pid = child.id().unwrap_or(0);
            return Ok(SpawnedBrowserHandle::TokioChild { child, pid });
        }
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_unix_pgid_and_drop(&mut cmd, None);
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        Ok(SpawnedBrowserHandle::TokioChild { child, pid })
    }

    #[cfg(windows)]
    {
        use crate::remote_desktop::windows_session;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
        if windows_session::is_service_process() {
            if let Ok(sid) = windows_session::active_desktop_user_sid() {
                let _ = windows_session::grant_path_access_to_user_sid(user_data_dir, &sid);
                let launch_args =
                    build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
                let hidden = explicit_headless == Some(true);
                let cmd_line = windows_session::build_windows_command_line(browser_exe, &launch_args);
                let (proc_handle, _) =
                    windows_session::spawn_in_active_user_session(browser_exe, &cmd_line, hidden)?;
                return Ok(SpawnedBrowserHandle::ActiveUser(proc_handle));
            }
            if explicit_headless == Some(false) {
                return Err("no_active_windows_user_session".to_string());
            }
            let mut forced_args = args.clone();
            forced_args.insert("headless".to_string(), json!(true));
            let launch_args =
                build_browser_launch_args_for_display(user_data_dir, &forced_args, false, false, port);
            let mut cmd = tokio::process::Command::new(browser_exe);
            cmd.args(&launch_args)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = cmd
                .spawn()
                .map_err(|e| format!("browser_spawn_failed:{e}"))?;
            return Ok(SpawnedBrowserHandle::TokioChild(child));
        }

        let launch_args =
            build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        let hidden = explicit_headless == Some(true);
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .creation_flags(if hidden { CREATE_NO_WINDOW } else { 0 })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        return Ok(SpawnedBrowserHandle::TokioChild(child));
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (browser_exe, user_data_dir, args, port);
        Err("unsupported_platform".to_string())
    }
}

// ---------------------------------------------------------------------------
// OCU Desktop GUI Helper Resolution + MCP Stdio Execution
// ---------------------------------------------------------------------------

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_darwin_major_version(darwin_release: &str) -> Option<u32> {
    let trimmed = darwin_release.trim();
    let first = trimmed.split('.').next()?;
    if first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    first.parse::<u32>().ok()
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_required_helper_name(darwin_release: Option<&str>) -> &'static str {
    if darwin_release
        .and_then(parse_darwin_major_version)
        .is_some_and(|major| major < MACOS_SONOMA_DARWIN_MAJOR)
    {
        MACOS_COMPUTER_USE_LEGACY_EXECUTABLE
    } else {
        MACOS_COMPUTER_USE_EXECUTABLE
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_aidesk_bundle_has_required_helper(
    app_bundle: &Path,
    darwin_release: Option<&str>,
) -> bool {
    let required = macos_required_helper_name(darwin_release);
    if required == MACOS_COMPUTER_USE_LEGACY_EXECUTABLE {
        return app_bundle
            .join("Contents")
            .join("Helpers")
            .join(MACOS_COMPUTER_USE_LEGACY_EXECUTABLE)
            .is_file();
    }
    true
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_open_computer_use_candidates(
    exe_dir: Option<&Path>,
    helper_dir_override: Option<&str>,
    explicit_override: Option<&str>,
) -> Vec<PathBuf> {
    let push_bundle_candidates = |out: &mut Vec<PathBuf>, root: &Path| {
        out.push(
            root.join(MACOS_AIDESK_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
        out.push(
            root.join(MACOS_COMPUTER_USE_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    };

    let mut out = Vec::new();
    if let Some(explicit) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(PathBuf::from(explicit));
        return out;
    }
    if let Some(hdir) = helper_dir_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(hdir);
        push_bundle_candidates(&mut out, p);
        out.push(p.join("open-computer-use"));
    }
    if let Some(dir) = exe_dir {
        let helper_base = dir.join("computer-use-helper");
        let darwin_uni = helper_base.join("darwin-universal");
        push_bundle_candidates(&mut out, &darwin_uni);
        out.push(darwin_uni.join("open-computer-use"));
        push_bundle_candidates(&mut out, &helper_base);
        out.push(helper_base.join("open-computer-use"));
    }
    // 1. Packaged aidesk responsible .app bundle (TCC owner: to.aidesk.app)
    out.push(
        Path::new("/Library/Application Support/aidesk")
            .join(MACOS_AIDESK_APP_NAME)
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE),
    );
    // 2. imcodes-node-computer-use runtime root
    push_bundle_candidates(
        &mut out,
        Path::new("/Library/Application Support/imcodes-node-computer-use"),
    );
    // 3. imcodes-node computer-use-helper dir
    let imcodes_node_helper =
        Path::new("/Library/Application Support/imcodes-node/computer-use-helper");
    push_bundle_candidates(&mut out, imcodes_node_helper);
    out.push(imcodes_node_helper.join("darwin-universal").join("open-computer-use"));
    out.push(imcodes_node_helper.join("open-computer-use"));

    let mut seen = HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

#[cfg(target_os = "macos")]
fn current_darwin_release() -> Option<String> {
    use std::ffi::CStr;
    let mut info: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut info) } != 0 {
        return None;
    }
    unsafe { CStr::from_ptr(info.release.as_ptr()) }
        .to_str()
        .ok()
        .map(ToString::to_string)
}

#[cfg(target_os = "macos")]
fn verify_macos_candidate(candidate: &Path, darwin_release: Option<&str>) -> Option<PathBuf> {
    use crate::remote_desktop::ipc::{
        verify_macos_responsible_app_identity_with, MacosResponsibleAppVerifier,
        RealMacosResponsibleAppVerifier,
    };
    let app_bundle = candidate.parent()?.parent()?.parent()?;
    let app_name = app_bundle.file_name().and_then(|n| n.to_str());
    let file_name = candidate.file_name().and_then(|n| n.to_str());
    if app_name == Some(MACOS_AIDESK_APP_NAME) && file_name == Some(MACOS_AIDESK_EXECUTABLE) {
        let verified_app =
            verify_macos_responsible_app_identity_with(app_bundle, &RealMacosResponsibleAppVerifier)
                .ok()?;
        if !macos_aidesk_bundle_has_required_helper(&verified_app, darwin_release) {
            return None;
        }
        return Some(
            verified_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
    }
    if app_name == Some(MACOS_COMPUTER_USE_APP_NAME)
        && file_name == Some(MACOS_COMPUTER_USE_EXECUTABLE)
    {
        if !is_executable_file(candidate) {
            return None;
        }
        let canonical_app = std::fs::canonicalize(app_bundle).ok()?;
        let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
            "com.ifuryst.opencomputeruse",
            "J9P29FA5BX",
        );
        RealMacosResponsibleAppVerifier
            .verify_app(
                &canonical_app,
                "com.ifuryst.opencomputeruse",
                "J9P29FA5BX",
                &expected_req,
            )
            .ok()?;
        return Some(
            canonical_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    }
    if is_executable_file(candidate) {
        Some(candidate.to_path_buf())
    } else {
        None
    }
}

pub const OCU_SOURCE_DIGEST_FILENAME: &str = ".open-computer-use-source.sha256";
#[cfg_attr(not(windows), allow(dead_code))]
pub const WINDOWS_DEFAULT_OCU_DIR: &str = r"C:\ProgramData\imcodes-node\computer-use-helper";

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn validate_macos_archive_entries(entries: &[&str]) -> Result<&'static str, &'static str> {
    if entries.is_empty() {
        return Err("computer_use_app_archive_empty");
    }
    let mut detected_root: Option<&'static str> = None;
    for raw_entry in entries {
        let entry = raw_entry.strip_suffix('/').unwrap_or(raw_entry);
        if entry.is_empty() || entry.starts_with('/') || entry.contains('\\') {
            return Err("computer_use_app_archive_unsafe");
        }
        let mut parts = entry.split('/');
        let first = parts.next().unwrap_or("");
        let root_name = if first == MACOS_AIDESK_APP_NAME {
            MACOS_AIDESK_APP_NAME
        } else if first == MACOS_COMPUTER_USE_APP_NAME {
            MACOS_COMPUTER_USE_APP_NAME
        } else {
            return Err("computer_use_app_archive_unsafe");
        };
        if let Some(prev) = detected_root {
            if prev != root_name {
                return Err("computer_use_app_archive_unsafe");
            }
        } else {
            detected_root = Some(root_name);
        }
        for comp in parts {
            if comp.is_empty() || comp == "." || comp == ".." {
                return Err("computer_use_app_archive_unsafe");
            }
        }
    }
    detected_root.ok_or("computer_use_app_archive_empty")
}

pub fn read_sha256_marker(marker_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(marker_path).ok()?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

pub fn write_sha256_marker(marker_path: &Path, sha256: &str) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("ocu_marker_dir:{e}"))?;
    }
    let tmp = marker_path.with_file_name(format!(".sha256.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, format!("{}\n", sha256.trim().to_ascii_lowercase()))
        .map_err(|e| format!("ocu_marker_write:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp, marker_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("ocu_marker_rename:{e}")
    })
}

#[cfg(target_os = "macos")]
fn validate_extracted_app_tree(path: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
    let ft = meta.file_type();
    if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
        return Err("computer_use_app_archive_unsafe".to_string());
    }
    if ft.is_dir() {
        for entry in std::fs::read_dir(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())? {
            let entry = entry.map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
            validate_extracted_app_tree(&entry.path())?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn install_macos_aidesk_app_from_archive(
    archive_path: &Path,
    archive_sha256: &str,
    install_root: &Path,
) -> Result<PathBuf, String> {
    let rel = current_darwin_release();
    let digest_path = install_root.join(OCU_SOURCE_DIGEST_FILENAME);
    if read_sha256_marker(&digest_path).is_some_and(|s| s.eq_ignore_ascii_case(archive_sha256)) {
        for cand_name in [MACOS_AIDESK_APP_NAME, MACOS_COMPUTER_USE_APP_NAME] {
            let existing = install_root.join(cand_name);
            let exe = existing.join("Contents").join("MacOS").join(if cand_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
            if verify_macos_candidate(&exe, rel.as_deref()).is_some() {
                return Ok(existing);
            }
        }
    }

    std::fs::create_dir_all(install_root)
        .map_err(|e| format!("computer_use_runtime_root_mkdir:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(install_root, std::fs::Permissions::from_mode(0o755));
        if crate::config::is_effective_root() {
            chown_unix_path(install_root, 0, 0);
        }
    }

    let list_out = tokio::process::Command::new("/usr/bin/unzip")
        .args(["-Z1", &archive_path.to_string_lossy()])
        .output()
        .await
        .map_err(|e| format!("computer_use_unzip_failed:{e}"))?;
    if !list_out.status.success() {
        return Err("computer_use_app_archive_invalid".to_string());
    }
    let list_text = String::from_utf8_lossy(&list_out.stdout).into_owned();
    let entries: Vec<&str> = list_text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let app_name = validate_macos_archive_entries(&entries)?;

    let extract_root = install_root.join(format!(".open-computer-use-extract-{}", Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&extract_root);
    std::fs::create_dir_all(&extract_root)
        .map_err(|e| format!("computer_use_extract_dir:{e}"))?;

    let publish_res = async {
        let ditto_out = tokio::process::Command::new("/usr/bin/ditto")
            .args([
                "-x",
                "-k",
                &archive_path.to_string_lossy(),
                &extract_root.to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| format!("computer_use_ditto_failed:{e}"))?;
        if !ditto_out.status.success() {
            return Err("computer_use_ditto_failed".to_string());
        }
        let extracted_app = extract_root.join(app_name);
        if !extracted_app.is_dir() {
            return Err("computer_use_app_archive_unsafe".to_string());
        }
        validate_extracted_app_tree(&extracted_app)?;
        if crate::config::is_effective_root() {
            let chown_out = tokio::process::Command::new("/usr/sbin/chown")
                .args(["-R", "root:wheel", &extract_root.to_string_lossy()])
                .output()
                .await
                .map_err(|e| format!("computer_use_chown_failed:{e}"))?;
            if !chown_out.status.success() {
                return Err("computer_use_chown_failed".to_string());
            }
        }
        let extracted_exe = extracted_app
            .join("Contents")
            .join("MacOS")
            .join(if app_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
        if verify_macos_candidate(&extracted_exe, rel.as_deref()).is_none() {
            return Err("computer_use_app_untrusted_signature".to_string());
        }

        let dest_app = install_root.join(app_name);
        let backup_app = install_root.join(format!("{app_name}.{}.old", Uuid::new_v4()));
        let mut moved_existing = false;
        if std::fs::symlink_metadata(&dest_app).is_ok() {
            std::fs::rename(&dest_app, &backup_app)
                .map_err(|e| format!("computer_use_backup_rename:{e}"))?;
            moved_existing = true;
        }
        if let Err(e) = std::fs::rename(&extracted_app, &dest_app) {
            if moved_existing {
                let _ = std::fs::rename(&backup_app, &dest_app);
            }
            return Err(format!("computer_use_publish_rename:{e}"));
        }
        let dest_exe = dest_app
            .join("Contents")
            .join("MacOS")
            .join(if app_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
        if verify_macos_candidate(&dest_exe, rel.as_deref()).is_none() {
            let _ = std::fs::remove_dir_all(&dest_app);
            if moved_existing {
                let _ = std::fs::rename(&backup_app, &dest_app);
            }
            return Err("computer_use_app_untrusted_signature".to_string());
        }
        let _ = std::fs::remove_dir_all(&backup_app);
        write_sha256_marker(&digest_path, archive_sha256)?;
        Ok(dest_app)
    }
    .await;

    let _ = std::fs::remove_dir_all(&extract_root);
    publish_res
}

#[cfg(windows)]
fn apply_windows_computer_use_helper_acls(dir: &Path) {
    let sys_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
    let dir_str = dir.to_string_lossy().into_owned();
    let cmds: &[&[&str]] = &[
        &[&dir_str, "/reset"],
        &[&dir_str, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-11:(OI)(CI)RX"],
        &[&dir_str, "/inheritance:r"],
        &[&dir_str, "/setowner", "*S-1-5-18", "/T"],
    ];
    for args in cmds {
        let _ = std::process::Command::new(&icacls)
            .args(*args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

pub async fn ensure_computer_use_helper_installed(
    #[cfg_attr(windows, allow(unused_variables))] state_dir: &Path,
    cred: &ControlledNodeCredential,
) -> Result<PathBuf, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("ocu_http_client:{e}"))?;

    let os = crate::config::runtime_os();
    let arch = if os == "mac" {
        "universal"
    } else if os == "win" {
        "x64"
    } else {
        crate::config::runtime_arch()
    };
    let expected_name = if os == "mac" {
        "open-computer-use.app.zip"
    } else if os == "win" {
        "open-computer-use.exe"
    } else {
        "open-computer-use"
    };

    let downloaded = crate::remote_desktop::artifact::download_rd_artifact(
        &client,
        cred,
        os,
        arch,
        "computer-use-helper",
        Some(expected_name),
    )
    .await?;

    #[cfg(target_os = "macos")]
    {
        let helper_dir = state_dir.join("computer-use-helper").join("darwin-universal");
        std::fs::create_dir_all(&helper_dir).map_err(|e| format!("ocu_helper_dir:{e}"))?;
        let archive_path = helper_dir.join("open-computer-use.app.zip");
        let tmp = helper_dir.join(format!(".open-computer-use.app.zip.{}.tmp", Uuid::new_v4()));
        std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_archive_write:{e}"))?;
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
        }
        std::fs::rename(&tmp, &archive_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("ocu_archive_rename:{e}")
        })?;
        let install_root = Path::new(crate::remote_desktop::ipc::MACOS_AIDESK_RESPONSIBLE_APP_PATH)
            .parent()
            .unwrap_or_else(|| Path::new("/Library/Application Support/aidesk"));
        let installed_app =
            install_macos_aidesk_app_from_archive(&archive_path, &downloaded.sha256, install_root)
                .await?;
        let exe = installed_app.join("Contents").join("MacOS").join(
            if installed_app.file_name().and_then(|n| n.to_str()) == Some(MACOS_AIDESK_APP_NAME) {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            },
        );
        return Ok(exe);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let (dest_dir, binary_name) = {
            #[cfg(windows)]
            {
                (PathBuf::from(WINDOWS_DEFAULT_OCU_DIR), "open-computer-use.exe")
            }
            #[cfg(not(windows))]
            {
                let key = if os == "linux" {
                    format!("linux-{arch}")
                } else {
                    format!("{os}-{arch}")
                };
                (state_dir.join("computer-use-helper").join(key), "open-computer-use")
            }
        };
        std::fs::create_dir_all(&dest_dir).map_err(|e| format!("ocu_dest_dir:{e}"))?;
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(state_dir, std::fs::Permissions::from_mode(0o755));
            let _ = std::fs::set_permissions(
                state_dir.join("computer-use-helper"),
                std::fs::Permissions::from_mode(0o755),
            );
            let _ = std::fs::set_permissions(&dest_dir, std::fs::Permissions::from_mode(0o755));
        }
        let target_bin = dest_dir.join(binary_name);
        let digest_path = dest_dir.join(OCU_SOURCE_DIGEST_FILENAME);
        if read_sha256_marker(&digest_path)
            .is_some_and(|s| s.eq_ignore_ascii_case(&downloaded.sha256))
            && is_executable_file(&target_bin)
        {
            #[cfg(windows)]
            if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
                if crate::upgrade::verify_windows_authenticode_trust(&target_bin, pin).is_ok() {
                    return Ok(target_bin);
                }
            } else {
                return Ok(target_bin);
            }
            #[cfg(not(windows))]
            return Ok(target_bin);
        }

        let tmp = dest_dir.join(format!(".{binary_name}.{}.tmp", Uuid::new_v4()));
        std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_bin_write:{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("ocu_bin_chmod:{e}"))?;
        }
        #[cfg(windows)]
        if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
            if let Err(err) = crate::upgrade::verify_windows_authenticode_trust(&tmp, pin) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("signed_open_computer_use_helper_unavailable:{err}"));
            }
        }
        std::fs::rename(&tmp, &target_bin).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("ocu_bin_rename:{e}")
        })?;
        #[cfg(windows)]
        if crate::remote_desktop::windows_session::is_service_process() {
            apply_windows_computer_use_helper_acls(&dest_dir);
        }
        write_sha256_marker(&digest_path, &downloaded.sha256)?;
        Ok(target_bin)
    }
}

fn resolve_open_computer_use_binary(state_dir: Option<&Path>) -> Result<PathBuf, &'static str> {
    let explicit = std::env::var("IMCODES_COMPUTER_USE_EXE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let helper_dir = std::env::var("IMCODES_COMPUTER_USE_HELPER_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(target_os = "macos")]
    {
        let rel = current_darwin_release();
        if let Some(exp) = explicit {
            let p = PathBuf::from(exp);
            if is_executable_file(&p) {
                return Ok(p);
            }
            return Err("open_computer_use_helper_unavailable");
        }
        let candidates = macos_open_computer_use_candidates(
            exe_dir.as_deref(),
            helper_dir.as_deref(),
            None,
        );
        for candidate in candidates {
            if let Some(verified) = verify_macos_candidate(&candidate, rel.as_deref()) {
                return Ok(verified);
            }
        }
        if let Some(found) = find_in_path("open-computer-use") {
            return Ok(found);
        }
        return Err("open_computer_use_helper_unavailable");
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(exp) = explicit {
            let p = PathBuf::from(exp);
            if is_executable_file(&p) {
                return Ok(p);
            }
            return Err("open_computer_use_helper_unavailable");
        }
        let binary = if cfg!(windows) {
            "open-computer-use.exe"
        } else {
            "open-computer-use"
        };
        let arch_key = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("linux", "x86_64") => "linux-x64",
            ("linux", "aarch64") => "linux-arm64",
            ("windows", "x86_64") => "win32-x64",
            ("windows", "aarch64") => "win32-arm64",
            _ => "unknown",
        };
        let mut candidates = Vec::new();
        if let Some(ref hdir) = helper_dir {
            candidates.push(Path::new(hdir).join(binary));
            candidates.push(Path::new(hdir).join(arch_key).join(binary));
        }
        if let Some(sd) = state_dir {
            candidates.push(sd.join("computer-use-helper").join(binary));
            candidates.push(sd.join("computer-use-helper").join(arch_key).join(binary));
        }
        if let Some(ref dir) = exe_dir {
            candidates.push(dir.join("computer-use-helper").join(binary));
            candidates.push(dir.join("computer-use-helper").join(arch_key).join(binary));
        }
        #[cfg(target_os = "linux")]
        {
            candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{binary}")));
            candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{arch_key}/{binary}")));
            candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{binary}")));
            candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{arch_key}/{binary}")));
            candidates.push(PathBuf::from(format!(
                "/usr/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
            )));
            candidates.push(PathBuf::from(format!(
                "/usr/local/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
            )));
        }
        #[cfg(windows)]
        {
            candidates.push(PathBuf::from(format!(r"{WINDOWS_DEFAULT_OCU_DIR}\open-computer-use.exe")));
        }
        for c in candidates {
            if is_executable_file(&c) {
                return Ok(c);
            }
        }
        if let Some(found) = find_in_path(binary) {
            return Ok(found);
        }
        Err("open_computer_use_helper_unavailable")
    }
}

enum OcuStdin {
    Tokio(tokio::process::ChildStdin),
    #[cfg(windows)]
    Blocking(std::sync::Arc<std::sync::Mutex<std::fs::File>>),
}

enum OcuProcessHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser(crate::remote_desktop::windows_session::OwnedHandle),
}

impl OcuProcessHandle {
    fn is_alive(&mut self) -> bool {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => matches!(child.try_wait(), Ok(None)),
            #[cfg(windows)]
            Self::TokioChild(child) => matches!(child.try_wait(), Ok(None)),
            #[cfg(windows)]
            Self::ActiveUser(h) => h.try_wait_exit().is_none(),
        }
    }

    fn kill(&mut self) {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, pid } => {
                kill_unix_process_group(*pid);
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::ActiveUser(h) => {
                h.terminate();
            }
        }
    }
}

struct OcuMcpClient {
    binary: PathBuf,
    process: OcuProcessHandle,
    stdin: OcuStdin,
    line_rx: mpsc::UnboundedReceiver<String>,
    next_id: u64,
    _reader_task: tokio::task::JoinHandle<()>,
}

impl OcuMcpClient {
    async fn start(binary: PathBuf) -> Result<Self, String> {
        let mut client = Self::spawn(binary).await?;
        let init_res = client
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "imcodes-controlled-node",
                        "version": crate::config::DAEMON_VERSION
                    }
                }),
                Duration::from_secs(10),
            )
            .await;
        if let Err(e) = init_res {
            client.close().await;
            return Err(e);
        }
        client
            .notify(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await;
        Ok(client)
    }

    async fn spawn(binary: PathBuf) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use crate::remote_desktop::windows_session;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            if windows_session::is_service_process() {
                let cmd_line = windows_session::build_windows_command_line(
                    &binary,
                    &["mcp".to_string()],
                );
                let spawned = windows_session::spawn_piped_in_active_user_session(
                    &binary,
                    &cmd_line,
                    None,
                    true,
                    true,
                    &[("OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK", "1")],
                )?;
                let (line_tx, line_rx) = mpsc::unbounded_channel();
                let stdout_file = spawned.stdout;
                let reader_task = tokio::task::spawn_blocking(move || {
                    let mut br = BufReader::new(stdout_file);
                    let mut line = String::new();
                    loop {
                        line.clear();
                        match br.read_line(&mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let trimmed = line.trim().to_string();
                                if !trimmed.is_empty() && line_tx.send(trimmed).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
                let stdin_file = spawned
                    .stdin
                    .ok_or_else(|| "open_computer_use_mcp_stdin_missing".to_string())?;
                return Ok(Self {
                    binary,
                    process: OcuProcessHandle::ActiveUser(spawned.process),
                    stdin: OcuStdin::Blocking(Arc::new(std::sync::Mutex::new(stdin_file))),
                    line_rx,
                    next_id: 1,
                    _reader_task: reader_task,
                });
            }

            let mut cmd = tokio::process::Command::new(&binary);
            cmd.arg("mcp")
                .env("OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK", "1")
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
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
                binary,
                process: OcuProcessHandle::TokioChild(child),
                stdin: OcuStdin::Tokio(stdin),
                line_rx,
                next_id: 1,
                _reader_task: reader_task,
            });
        }

        #[cfg(not(windows))]
        {
            #[cfg(target_os = "linux")]
            let mut cmd = {
                let ctx = resolve_linux_desktop_context().await;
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
                apply_unix_pgid_and_drop(&mut c, ctx.user.as_ref().map(|u| (u.uid, u.gid)));
                c
            };

            #[cfg(target_os = "macos")]
            let mut cmd = {
                if let Some(aqua) = resolve_macos_root_aqua_user().await {
                    use crate::remote_desktop::ipc::{MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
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
                        &binary.to_string_lossy(),
                        "mcp",
                    ]);
                    apply_unix_pgid_and_drop(&mut c, None);
                    c
                } else {
                    let mut c = tokio::process::Command::new(&binary);
                    c.arg("mcp");
                    apply_unix_pgid_and_drop(&mut c, None);
                    c
                }
            };

            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            let mut cmd = {
                let mut c = tokio::process::Command::new(&binary);
                c.arg("mcp");
                apply_unix_pgid_and_drop(&mut c, None);
                c
            };

            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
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
                binary,
                process: OcuProcessHandle::TokioChild { child, pid },
                stdin: OcuStdin::Tokio(stdin),
                line_rx,
                next_id: 1,
                _reader_task: reader_task,
            })
        }
    }

    async fn write_line(&mut self, value: &Value) -> Result<(), String> {
        let mut line = value.to_string();
        line.push('\n');
        match &mut self.stdin {
            OcuStdin::Tokio(s) => {
                s.write_all(line.as_bytes())
                    .await
                    .map_err(|_| "open_computer_use_mcp_not_running".to_string())?;
                let _ = s.flush().await;
                Ok(())
            }
            #[cfg(windows)]
            OcuStdin::Blocking(file_arc) => {
                let f = Arc::clone(file_arc);
                tokio::task::spawn_blocking(move || {
                    let mut guard = f.lock().unwrap();
                    guard.write_all(line.as_bytes())?;
                    guard.flush()
                })
                .await
                .map_err(|_| "open_computer_use_mcp_not_running".to_string())?
                .map_err(|_| "open_computer_use_mcp_not_running".to_string())
            }
        }
    }

    async fn notify(&mut self, value: Value) {
        let _ = self.write_line(&value).await;
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout_dur: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.write_line(&payload).await?;

        let deadline = tokio::time::Instant::now() + timeout_dur;
        loop {
            let line = tokio::time::timeout_at(deadline, self.line_rx.recv())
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

    async fn close(&mut self) {
        self._reader_task.abort();
        self.process.kill();
    }
}

fn forwarded_ocu_args(tool: &str, args: &Map<String, Value>) -> Map<String, Value> {
    let mut next = Map::new();
    for (k, v) in args {
        if matches!(
            k.as_str(),
            "includeImage"
                | "includeState"
                | "imageFormat"
                | "imageQuality"
                | "imageMaxWidth"
                | "duration_ms"
                | "maxNodes"
                | "maxDepth"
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

fn helper_tool_name(tool: &str) -> &str {
    if tool == "accessibility_tree" {
        "get_app_state"
    } else {
        tool
    }
}

fn is_no_app_state_error(raw: &Value) -> bool {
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

fn normalize_ocu_result(
    tool: &str,
    args: &Map<String, Value>,
    raw: &Value,
) -> ComputerUseResultPayload {
    let include_image = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true);
    let include_state = args.get("includeState").and_then(|v| v.as_bool()) == Some(true)
        || !is_action_tool(tool);
    let is_error = raw.get("isError").and_then(|v| v.as_bool()) == Some(true);
    let items = raw
        .get("content")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut content = Vec::new();
    let mut truncated = false;
    for item in items {
        let Some(kind) = item.get("type").and_then(|v| v.as_str()) else {
            continue;
        };
        if kind == "text" {
            if !include_state && !is_error {
                continue;
            }
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                let (cut, t_trunc) = truncate_utf8_bytes(t, COMPUTER_USE_MAX_TEXT_BYTES);
                truncated |= t_trunc;
                content.push(json!({ "type": "text", "text": cut }));
            }
        } else if kind == "image" && include_image {
            let Some(data) = item.get("data").and_then(|v| v.as_str()) else {
                continue;
            };
            let mime = item
                .get("mimeType")
                .and_then(|v| v.as_str())
                .filter(|m| matches!(*m, "image/png" | "image/jpeg" | "image/webp"))
                .unwrap_or("image/png");
            if data.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
                && BASE64_STANDARD.decode(data).is_ok()
            {
                content.push(json!({ "type": "image", "data": data, "mimeType": mime }));
            } else {
                truncated = true;
            }
        }
    }

    if is_error {
        let err_text = content
            .iter()
            .find_map(|item| {
                (item.get("type").and_then(|v| v.as_str()) == Some("text"))
                    .then(|| item.get("text").and_then(|v| v.as_str()))
                    .flatten()
            })
            .unwrap_or("computer use tool failed")
            .to_string();
        let mut res = ComputerUseResultPayload::failure(err_text, false);
        res.content = content;
        res.truncated |= truncated;
        return res;
    }

    if is_action_tool(tool) && !include_state {
        let mut out = vec![json!({ "type": "text", "text": format!("{tool} completed") })];
        out.extend(content);
        return ComputerUseResultPayload::success(out, truncated);
    }

    ComputerUseResultPayload::success(content, truncated)
}

// Free-function `run_ocu_tool` moved into `impl ComputerUseManager` above.

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn validates_computer_use_frames_and_rejects_bad_tool_args_and_timeouts() {
        // 1. Unknown tool with valid correlationId returns structured error metadata
        let bad_tool = json!({
            "type": "computer.use",
            "correlationId": "corr_bad_tool_01",
            "tool": "drop_table",
            "arguments": {},
        });
        let err = validate_computer_use_frame(&bad_tool).unwrap_err();
        assert_eq!(err.0.as_deref(), Some("corr_bad_tool_01"));
        assert_eq!(err.2, "invalid_tool");

        // 2. Oversized arguments > 64 KiB
        let big = "x".repeat(COMPUTER_USE_MAX_ARGUMENT_BYTES + 100);
        let big_args = json!({
            "type": "computer.use",
            "correlationId": "corr_big_args_01",
            "tool": "shell_session1",
            "arguments": { "command": big },
        });
        let err = validate_computer_use_frame(&big_args).unwrap_err();
        assert_eq!(err.0.as_deref(), Some("corr_big_args_01"));
        assert_eq!(err.2, "arguments_too_large");

        // 3. Timeout below min or above max for GUI tool vs shell_session1
        let low_t = json!({
            "type": "computer.use",
            "correlationId": "corr_low_time_01",
            "tool": "browser_open",
            "timeoutMs": 500,
        });
        assert_eq!(validate_computer_use_frame(&low_t).unwrap_err().2, "invalid_timeoutMs");

        let high_gui_t = json!({
            "type": "computer.use",
            "correlationId": "corr_high_gui_01",
            "tool": "browser_open",
            "timeoutMs": COMPUTER_USE_MAX_TIMEOUT_MS + 1,
        });
        assert_eq!(validate_computer_use_frame(&high_gui_t).unwrap_err().2, "invalid_timeoutMs");

        let valid_shell_t = json!({
            "type": "computer.use",
            "correlationId": "corr_shell_long_01",
            "tool": "shell_session1",
            "arguments": { "command": "echo hi" },
            "timeoutMs": 300_000,
        });
        let parsed = validate_computer_use_frame(&valid_shell_t).unwrap();
        assert_eq!(parsed.timeout_ms, 300_000);
        assert_eq!(parsed.tool, "shell_session1");
    }

    #[test]
    fn linux_display_detection_avoids_headless_when_gui_display_is_available() {
        let dir = Path::new("/tmp/test-browser-profile");
        let empty = Map::new();

        let with_display = build_browser_launch_args_for_display(dir, &empty, true, true, 9222);
        assert!(
            !with_display.iter().any(|a| a == "--headless=new"),
            "GUI display must NOT pass --headless=new: {with_display:?}"
        );
        assert!(with_display.iter().any(|a| a == "--no-sandbox"));
        assert!(with_display.iter().any(|a| a == "--remote-debugging-port=9222"));

        let no_display = build_browser_launch_args_for_display(dir, &empty, true, false, 9223);
        assert!(
            no_display.iter().any(|a| a == "--headless=new"),
            "missing GUI display on Linux must fall back to --headless=new: {no_display:?}"
        );

        let mut explicit_headless = Map::new();
        explicit_headless.insert("headless".to_string(), json!(true));
        let forced = build_browser_launch_args_for_display(dir, &explicit_headless, true, true, 9224);
        assert!(forced.iter().any(|a| a == "--headless=new"));
    }

    #[test]
    fn macos_responsible_app_keeps_aidesk_agent_entry_and_validates_legacy_helper_for_darwin_21_22() {
        assert_eq!(parse_darwin_major_version("21.6.0"), Some(21));
        assert_eq!(parse_darwin_major_version("22.5.0"), Some(22));
        assert_eq!(parse_darwin_major_version("23.0.0"), Some(23));
        assert_eq!(parse_darwin_major_version("24.1.0"), Some(24));
        assert_eq!(parse_darwin_major_version("invalid"), None);

        assert_eq!(macos_required_helper_name(Some("21.6.0")), "OpenComputerUseLegacy");
        assert_eq!(macos_required_helper_name(Some("22.4.0")), "OpenComputerUseLegacy");
        assert_eq!(macos_required_helper_name(Some("23.0.0")), "OpenComputerUse");
        assert_eq!(macos_required_helper_name(Some("24.1.0")), "OpenComputerUse");

        let cands = macos_open_computer_use_candidates(None, None, None);
        let cand_strs: Vec<String> = cands.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        // Always launch Contents/MacOS/aidesk-agent (TCC responsible process) — never Contents/Helpers/* directly!
        assert_eq!(
            cand_strs[0],
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
        );
        assert!(cand_strs.iter().any(|p| p.ends_with(
            "/Library/Application Support/imcodes-node-computer-use/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
        )));
        assert!(cand_strs.iter().any(|p| p.ends_with(
            "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse"
        )));
        assert!(
            !cand_strs.iter().any(|p| p.contains("Contents/Helpers/")),
            "must never bypass responsible .app by launching Contents/Helpers/* directly: {cand_strs:?}"
        );

        let dir = std::env::temp_dir().join(format!("imcodes_macos_bundle_test_{}", Uuid::new_v4()));
        let helpers = dir.join("Contents").join("Helpers");
        std::fs::create_dir_all(&helpers).unwrap();
        assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
        assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("23.2.0")));
        std::fs::write(helpers.join("OpenComputerUseLegacy"), b"stub").unwrap();
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_handles_shell_bad_tool_and_missing_ocu_helper_fast() {
        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Validation failure always returns computer.use_result promptly
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_bad_01",
                "tool": "nonexistent_tool",
                "arguments": {},
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let bad_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bad_reply["type"], COMPUTER_USE_RESULT_MSG);
        assert_eq!(bad_reply["correlationId"], "corr_test_bad_01");
        assert_eq!(bad_reply["ok"], false);
        assert_eq!(bad_reply["error"], "invalid_tool");

        // 2. shell_session1 executes and returns structured exitCode & stdout
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_shell_01",
                "tool": "shell_session1",
                "arguments": { "command": "echo cu_ok_123" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let sh_reply = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sh_reply["type"], COMPUTER_USE_RESULT_MSG);
        assert_eq!(sh_reply["correlationId"], "corr_test_shell_01");
        assert_eq!(sh_reply["ok"], true, "{sh_reply}");
        let body: Value = serde_json::from_str(sh_reply["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["exitCode"], 0);
        assert!(body["stdout"].as_str().unwrap().contains("cu_ok_123"));

        // 3. shell_session1 timeout enforces deadline and sets timedOut = true
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_shell_to",
                "tool": "shell_session1",
                "arguments": { "command": "sleep 5" },
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let to_reply = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(to_reply["ok"], false);
        assert_eq!(to_reply["timedOut"], true);

        // 4. Missing open-computer-use helper fails fast with open_computer_use_helper_unavailable
        let prev_override = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", "/nonexistent/open-computer-use-missing");
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_ocu_miss",
                "tool": "list_apps",
                "arguments": {},
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let ocu_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if let Some(prev) = prev_override {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", prev);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        assert_eq!(ocu_reply["ok"], false);
        assert_eq!(ocu_reply["error"], "open_computer_use_helper_unavailable");
    }

    #[tokio::test]
    async fn browser_cdp_tools_open_navigate_snapshot_click_evaluate_close_and_timeout_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p1", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let ws_endpoint_c = ws_endpoint.clone();
        let hang_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hang_mode_c = Arc::clone(&hang_mode);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_endpoint_c.clone();
                let hang = Arc::clone(&hang_mode_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" && hang.load(std::sync::atomic::Ordering::SeqCst) {
                                // Simulate hanging URL: acknowledge Page.navigate, never emit Page.loadEventFired
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Page.enable" | "Runtime.enable" | "Emulation.setUserAgentOverride" => json!({}),
                                "Page.navigate" => {
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("document.querySelectorAll") {
                                        json!({
                                            "result": {
                                                "value": {
                                                    "url": "https://example.test/",
                                                    "title": "Example",
                                                    "visibleText": "Hello Mock",
                                                    "elements": []
                                                }
                                            }
                                        })
                                    } else if expr.contains("'click'") {
                                        json!({ "result": { "value": true } })
                                    } else {
                                        json!({ "result": { "value": 42 } })
                                    }
                                }
                                "Browser.close" => json!({}),
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. browser_open + navigate + snapshot
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_open_01",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://example.test/" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_res["ok"], true, "{open_res}");
        let snap: Value = serde_json::from_str(open_res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(snap["title"], "Example");
        assert_eq!(snap["automation"]["cdpPort"], addr.port());

        // 2. browser_click
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_click_01",
                "tool": "browser_click",
                "arguments": { "selector": "button#go" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let click_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(click_res["ok"], true, "{click_res}");

        // 3. browser_evaluate
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_eval_01",
                "tool": "browser_evaluate",
                "arguments": { "script": "21 * 2" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let eval_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(eval_res["ok"], true, "{eval_res}");
        assert_eq!(eval_res["content"][0]["text"], "42");

        // 4. browser_close
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_close_01",
                "tool": "browser_close",
                "arguments": {},
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_res["ok"], true);

        // 5. Hanging URL strictly times out within timeoutMs with computer.use_result
        hang_mode.store(true, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_hang_01",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://hanging.test/" },
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let hang_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hang_res["ok"], false, "{hang_res}");
        assert_eq!(hang_res["timedOut"], true, "{hang_res}");

        srv.abort();
    }

    #[test]
    fn macos_archive_entries_reject_traversal_and_accept_aidesk_bundle() {
        assert_eq!(validate_macos_archive_entries(&[]).unwrap_err(), "computer_use_app_archive_empty");
        assert_eq!(
            validate_macos_archive_entries(&["aiDesk.to by IM.codes.app/../evil"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&["/etc/passwd"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&["aiDesk.to by IM.codes.app\\Contents"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&[
                "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "Open Computer Use.app/Contents/MacOS/OpenComputerUse",
            ])
            .unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&[
                "aiDesk.to by IM.codes.app/",
                "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUseLegacy",
            ])
            .unwrap(),
            MACOS_AIDESK_APP_NAME
        );
    }

    #[test]
    fn sha256_marker_roundtrip_and_helper_reuse_check() {
        let dir = std::env::temp_dir().join(format!("imcodes_ocu_sha_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(OCU_SOURCE_DIGEST_FILENAME);
        assert_eq!(read_sha256_marker(&marker), None);

        std::fs::write(&marker, "not-a-sha\n").unwrap();
        assert_eq!(read_sha256_marker(&marker), None);

        let digest = "a".repeat(64);
        write_sha256_marker(&marker, &digest.to_ascii_uppercase()).unwrap();
        assert_eq!(read_sha256_marker(&marker).as_deref(), Some(digest.as_str()));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
