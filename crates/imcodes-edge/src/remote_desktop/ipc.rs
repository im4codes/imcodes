use crate::remote_desktop::{
    add_traffic_bytes, constant_time_eq, is_valid_rd_capability, is_valid_rd_id,
    sanitize_allowlisted_terminal_detail, sanitize_diag_text, validate_daemon_command,
    validate_daemon_message, validate_worker_traffic, LocalPanelConnection, LocalTrafficBytes,
    LocalTrafficHistory, LocalTrafficRecord, REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_CANCEL,
    REMOTE_DESKTOP_MSG_LEASE, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
    REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_STATUS, REMOTE_DESKTOP_MSG_STOP,
    REMOTE_DESKTOP_MSG_TERMINAL, REMOTE_DESKTOP_TERMINAL_PROTOCOL_ERROR,
    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED, REMOTE_DESKTOP_TRAFFIC_HISTORY_LIMIT,
    REMOTE_DESKTOP_TRAFFIC_WORKER_MSG, REMOTE_DESKTOP_WORKER_CRASH_TYPE,
    REMOTE_DESKTOP_WORKER_DIAG_TYPE, REMOTE_DESKTOP_WORKER_HELLO_TYPE,
    REMOTE_DESKTOP_WORKER_IPC_VERSION,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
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
pub const DEFAULT_PREPARE_READY_TIMEOUT_MS: u64 = 115_000;
pub const DEFAULT_OFFER_ANSWER_TIMEOUT_MS: u64 = 110_000;
pub const DEFAULT_DISCONNECT_GRACE_MS: u64 = 5 * 60_000;
// Bounds initial cold-start (queue + launch/handshake + PREPARE + initial OFFER/ANSWER)
// below server/browser NEGOTIATION_TIMEOUT_MS (120_000ms) with slack for 200ms ticks and WS round-trips.
pub const DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS: u64 = 118_000;
#[allow(dead_code)]
pub const DEFAULT_HELLO_TIMEOUT_MS: u64 = 2_000;
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 60_000;
// Bounded so macOS UDS connect (60s) + HELLO (30s) remains within NEGOTIATION_TIMEOUT_MS (120s).
#[allow(dead_code)]
pub const DEFAULT_MACOS_HELLO_TIMEOUT_MS: u64 = 30_000;
#[cfg(unix)]
pub const MACOS_UNIX_SOCKET_PATH_MAX_BYTES: usize = 103;

pub const MACOS_IPC_MSG_HELLO: &str = "remote_desktop.macos_ipc.hello";
pub const MACOS_IPC_MSG_AUTHENTICATED: &str = "remote_desktop.macos_ipc.authenticated";
pub const MACOS_IPC_MSG_GRAPHICAL_READINESS: &str =
    "remote_desktop.macos_ipc.graphical_readiness";
pub const MACOS_IPC_MSG_HOST_COMMAND: &str = "remote_desktop.macos_ipc.host_command";
pub const MACOS_IPC_MSG_WORKER_MESSAGE: &str = "remote_desktop.macos_ipc.worker_message";
pub const MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST: &str =
    "remote_desktop.macos_ipc.virtual_display_request";
pub const MACOS_IPC_MSG_VIRTUAL_DISPLAY_REPLY: &str =
    "remote_desktop.macos_ipc.virtual_display_reply";
pub const MACOS_IPC_MSG_UNLOCK_REQUEST: &str = "remote_desktop.macos_ipc.unlock_request";
pub const MACOS_IPC_MSG_UNLOCK_REPLY: &str = "remote_desktop.macos_ipc.unlock_reply";
pub const LINUX_IPC_MSG_UNLOCK_REQUEST: &str = "worker.unlock_secret.request";
pub const LINUX_IPC_MSG_UNLOCK_REPLY: &str = "worker.unlock_secret.reply";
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
pub const MACOS_RD_ENV_RUNTIME_DIR: &str = "IMCODES_REMOTE_DESKTOP_RUNTIME_DIR";
#[allow(dead_code)]
pub const MACOS_RD_SESSION_TYPE_AQUA: &str = "Aqua";
#[allow(dead_code)]
pub const MACOS_RD_SESSION_TYPE_LOGIN_WINDOW: &str = "LoginWindow";
pub const MACOS_UNLOCK_SECRET_DIR: &str = "remote-desktop-unlock";
pub const MACOS_UNLOCK_SECRET_FILE: &str = "sign-in-secret";
pub const MACOS_UNLOCK_SECRET_MAX_BYTES: usize = 1024;
#[allow(dead_code)]
pub const MACOS_IPC_MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
#[allow(dead_code)]
pub const MACOS_BOOTSTRAP_VERSION: u64 = 1;
#[allow(dead_code)]
pub const MACOS_BOOTSTRAP_MSG_HELLO: &str = "remote_desktop.macos_bootstrap.hello";
#[allow(dead_code)]
pub const MACOS_BOOTSTRAP_MSG_GRANT: &str = "remote_desktop.macos_bootstrap.grant";
#[allow(dead_code)]
pub const MACOS_RD_BOOTSTRAP_SOCKET_PATH: &str =
    "/private/var/run/imcodes-node/remote-desktop-bootstrap.sock";
#[allow(dead_code)]
pub const MACOS_RD_GRAPHICAL_RUNTIME_ROOT: &str =
    "/private/var/run/imcodes-node/graphical-sessions";
#[allow(dead_code)]
pub const MACOS_RD_USER_RUNTIME_ROOT: &str =
    "/private/var/run/imcodes-node/user-sessions";
#[allow(dead_code)]
pub const MACOS_RD_USER_RUNTIME_LEAF: &str = "remote-desktop";
#[allow(dead_code)]
pub const MACOS_RD_CONTROL_SOCKET_NAME: &str = "remote-desktop-control.sock";
#[allow(dead_code)]
pub const MACOS_RD_SOCKET_NAME: &str = "remote-desktop-agent.sock";
#[allow(dead_code)]
pub const MACOS_RD_GLOBAL_LAUNCH_AGENT_PLIST_PATH: &str =
    "/Library/LaunchAgents/cc.imcodes.node.remote-desktop-agent.plist";
#[allow(dead_code)]
pub const MACOS_RD_LAUNCH_AGENT_BUNDLE_ID: &str = "cc.imcodes.node.remote-desktop-agent";
#[allow(dead_code)]
pub const MACOS_RD_WORKER_BUNDLE_ID: &str = "cc.imcodes.node.remote-desktop-worker";
#[allow(dead_code)]
pub const MACOS_AIDESK_RESPONSIBLE_APP_PATH: &str =
    "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app";
#[allow(dead_code)]
pub const MACOS_AIDESK_COMPONENT_DIR_ARG_PREFIX: &str = "--aidesk-component-dir=";
#[allow(dead_code)]
pub const MACOS_AIDESK_BUNDLE_ID: &str = "to.aidesk.app";
#[allow(dead_code)]
pub const MACOS_AIDESK_EXECUTABLE: &str = "aidesk-agent";
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) const MACOS_OPEN_PATH: &str = "/usr/bin/open";
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) const MACOS_LAUNCHCTL_PATH: &str = "/bin/launchctl";
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) const MACOS_ENV_PATH: &str = "/usr/bin/env";
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) const MACOS_SUDO_PATH: &str = "/usr/bin/sudo";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_STAT_PATH: &str = "/usr/bin/stat";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_ID_PATH: &str = "/usr/bin/id";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_DSCL_PATH: &str = "/usr/bin/dscl";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_GETCONF_PATH: &str = "/usr/bin/getconf";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_CODESIGN_PATH: &str = "/usr/bin/codesign";
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) const MACOS_PGREP_PATH: &str = "/usr/bin/pgrep";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_WHO_PATH: &str = "/usr/bin/who";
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosGraphicalSessionType {
    Aqua,
    LoginWindow,
}

impl MacosGraphicalSessionType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Aqua => MACOS_RD_SESSION_TYPE_AQUA,
            Self::LoginWindow => MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
        }
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn parse_launchctl_session_info(
    output: &str,
    expected_session: &str,
) -> Result<u32, String> {
    let mut saw_expected = false;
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
            saw_expected = val == expected_session;
        } else if key == "asid" {
            if let Ok(parsed) = val.parse::<u32>() {
                if parsed > 0 {
                    asid = Some(parsed);
                }
            }
        }
    }
    if !saw_expected {
        return Err(if expected_session == MACOS_RD_SESSION_TYPE_AQUA {
            "macos_no_active_aqua_user".to_string()
        } else {
            "macos_no_active_loginwindow_session".to_string()
        });
    }
    asid.ok_or_else(|| "macos_invalid_audit_session_id:0".to_string())
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn parse_launchctl_aqua_asid(output: &str) -> Result<u32, String> {
    parse_launchctl_session_info(output, MACOS_RD_SESSION_TYPE_AQUA)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn is_eligible_macos_user_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !value.starts_with('-')
        && !matches!(value, "root" | "loginwindow" | "_mbsetupuser")
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn parse_macos_user_id(value: &str) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value
        .parse::<u32>()
        .ok()
        .filter(|&id| id > 0 && id <= 0xffff_fffe)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn is_absolute_bounded_macos_field(value: &str) -> bool {
    value.starts_with('/')
        && !value.contains('\0')
        && !value.contains('\n')
        && !value.contains('\r')
        && value.len() <= 4096
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct MacosAquaUserSession {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: String,
    pub temp_dir: String,
    pub audit_session_id: u32,
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) enum MacosLaunchSessionContext {
    NonRoot {
        uid: u32,
        audit_session_id: u32,
    },
    RootAquaUser(MacosAquaUserSession),
    /// Non-root graphical principal authenticated over `remote-desktop-bootstrap.sock`.
    GlobalBootstrap {
        uid: u32,
        audit_session_id: u32,
        pid_version: u32,
        session_type: MacosGraphicalSessionType,
    },
}

#[cfg(unix)]
impl MacosLaunchSessionContext {
    #[allow(dead_code)]
    pub(crate) fn target_uid(&self) -> u32 {
        match self {
            Self::NonRoot { uid, .. } => *uid,
            Self::RootAquaUser(u) => u.uid,
            Self::GlobalBootstrap { uid, .. } => *uid,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn audit_session_id(&self) -> u32 {
        match self {
            Self::NonRoot {
                audit_session_id, ..
            } => *audit_session_id,
            Self::RootAquaUser(u) => u.audit_session_id,
            Self::GlobalBootstrap {
                audit_session_id, ..
            } => *audit_session_id,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn session_type(&self) -> MacosGraphicalSessionType {
        match self {
            Self::NonRoot { .. } | Self::RootAquaUser(_) => MacosGraphicalSessionType::Aqua,
            Self::GlobalBootstrap { session_type, .. } => *session_type,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn is_root_daemon(&self) -> bool {
        matches!(
            self,
            Self::RootAquaUser(_) | Self::GlobalBootstrap { .. }
        )
    }

    #[allow(dead_code)]
    pub(crate) fn is_valid_non_root_principal(&self) -> bool {
        self.target_uid() > 0
            && self.target_uid() <= 0xffff_fffe
            && self.audit_session_id() > 0
    }
}

#[cfg(unix)]
pub(crate) trait MacosSystemCommandRunner: Send + Sync {
    fn run(&self, program: &str, args: &[&str]) -> BoxFuture<'static, Result<String, String>>;
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) struct RealMacosSystemCommandRunner;

#[cfg(unix)]
impl MacosSystemCommandRunner for RealMacosSystemCommandRunner {
    fn run(&self, program: &str, args: &[&str]) -> BoxFuture<'static, Result<String, String>> {
        let program = program.to_string();
        let args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        Box::pin(async move {
            let output = tokio::time::timeout(
                Duration::from_secs(5),
                tokio::process::Command::new(&program)
                    .args(&args)
                    .stdin(Stdio::null())
                    .output(),
            )
            .await
            .map_err(|_| format!("macos_cmd_timeout:{program}"))?
            .map_err(|e| format!("macos_cmd_exec:{program}:{e}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    format!("macos_cmd_status:{program}:{}", output.status)
                } else {
                    format!("macos_cmd_failed:{program}:{stderr}")
                });
            }
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        })
    }
}

#[cfg(unix)]
async fn build_macos_aqua_user_session_for_verified_user_with(
    name: String,
    uid: u32,
    preverified_asid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<MacosAquaUserSession, String> {
    if !is_eligible_macos_user_name(&name) || uid == 0 || uid > 0xffff_fffe {
        return Err("macos_no_active_aqua_user".to_string());
    }
    let gid_str = runner
        .run(MACOS_ID_PATH, &["-g", &name])
        .await
        .map_err(|_| "macos_invalid_console_user".to_string())?;
    let gid = parse_macos_user_id(gid_str.trim())
        .ok_or_else(|| "macos_invalid_console_user".to_string())?;

    let user_rec = format!("/Users/{name}");
    let dscl_out = runner
        .run(MACOS_DSCL_PATH, &[".", "-read", &user_rec, "NFSHomeDirectory"])
        .await
        .map_err(|_| "macos_invalid_console_user_home".to_string())?;
    let home = dscl_out
        .trim()
        .strip_prefix("NFSHomeDirectory:")
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_absolute_bounded_macos_field(&home) {
        return Err("macos_invalid_console_user_home".to_string());
    }

    let temp_dir = runner
        .run(
            MACOS_SUDO_PATH,
            &["-n", "-u", &name, MACOS_GETCONF_PATH, "DARWIN_USER_TEMP_DIR"],
        )
        .await
        .map_err(|_| "macos_invalid_console_user_temp".to_string())?
        .trim()
        .to_string();
    if !is_absolute_bounded_macos_field(&temp_dir) {
        return Err("macos_invalid_console_user_temp".to_string());
    }

    let audit_session_id = match preverified_asid {
        Some(asid) if asid > 0 => asid,
        _ => {
            let domain = format!("gui/{uid}");
            let print_out = runner
                .run(MACOS_LAUNCHCTL_PATH, &["print", &domain])
                .await
                .map_err(|_| "macos_no_active_aqua_user".to_string())?;
            parse_launchctl_aqua_asid(&print_out)?
        }
    };

    Ok(MacosAquaUserSession {
        name,
        uid,
        gid,
        home,
        temp_dir,
        audit_session_id,
    })
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_macos_aqua_user_session_with(
    console_dev_uid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<MacosAquaUserSession, String> {
    let raw_name = runner
        .run(MACOS_STAT_PATH, &["-f", "%Su", "/dev/console"])
        .await
        .map_err(|_| "macos_no_active_aqua_user".to_string())?;
    let name = raw_name.trim().to_string();
    if !is_eligible_macos_user_name(&name) {
        return Err("macos_no_active_aqua_user".to_string());
    }
    let uid_str = runner
        .run(MACOS_ID_PATH, &["-u", &name])
        .await
        .map_err(|_| "macos_invalid_console_user".to_string())?;
    let uid = parse_macos_user_id(uid_str.trim())
        .ok_or_else(|| "macos_invalid_console_user".to_string())?;
    match console_dev_uid {
        Some(c_uid) if c_uid > 0 && c_uid == uid => {}
        _ => return Err("macos_no_active_aqua_user".to_string()),
    }
    build_macos_aqua_user_session_for_verified_user_with(name, uid, None, runner).await
}

#[cfg(unix)]
const MACOS_UI_OR_PROBE_AQUA_RESOLUTION_BUDGET: Duration = Duration::from_secs(6);

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_macos_aqua_user_session_for_ui_or_probe_with(
    console_dev_uid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<MacosAquaUserSession, String> {
    resolve_macos_aqua_user_session_for_ui_or_probe_with_budget(
        console_dev_uid,
        runner,
        MACOS_UI_OR_PROBE_AQUA_RESOLUTION_BUDGET,
    )
    .await
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_macos_aqua_user_session_for_ui_or_probe_with_budget(
    console_dev_uid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
    total_budget: Duration,
) -> Result<MacosAquaUserSession, String> {
    tokio::time::timeout(total_budget, async {
        if let Ok(session) = resolve_macos_aqua_user_session_with(console_dev_uid, runner).await {
            return Ok(session);
        }
        // Never bypass an explicit non-root /dev/console mismatch; only fall back
        // when /dev/console is root (uid=0) or unavailable (e.g. Tart / virtual display).
        if matches!(console_dev_uid, Some(uid) if uid > 0) {
            return Err("macos_no_active_aqua_user".to_string());
        }

        const MAX_CONSOLE_ATTEMPTS: usize = 8;
        const MAX_ID_LOOKUP_ATTEMPTS: usize = 16;
        const MAX_LAUNCHCTL_PROBE_ATTEMPTS: usize = 16;

        let mut console_names: Vec<String> = Vec::new();
        let mut other_who_names: Vec<String> = Vec::new();

        if let Ok(who_out) = runner.run(MACOS_WHO_PATH, &[]).await {
            for line in who_out.lines() {
                let mut parts = line.split_whitespace();
                let Some(user) = parts.next() else {
                    continue;
                };
                let tty = parts.next().unwrap_or("");
                if !is_eligible_macos_user_name(user) {
                    continue;
                }
                if tty == "console" {
                    if !console_names.iter().any(|existing| existing == user) {
                        console_names.push(user.to_string());
                    }
                } else if !other_who_names.iter().any(|existing| existing == user) {
                    other_who_names.push(user.to_string());
                }
            }
        }

        // Tier 1: Verify `who` `console` attribution directly before scanning tty/dscl users.
        // If console entries exceed the verification cap, we cannot rule out another active
        // console session among truncated entries -> fail closed immediately.
        if !console_names.is_empty() {
            if console_names.len() > MAX_CONSOLE_ATTEMPTS {
                return Err("macos_no_active_aqua_user".to_string());
            }
            let mut console_candidates: Vec<(String, u32)> = Vec::new();
            let mut console_active: Vec<(String, u32, u32)> = Vec::new();
            for name in console_names {
                let Ok(uid_str) = runner.run(MACOS_ID_PATH, &["-u", &name]).await else {
                    continue;
                };
                let Some(uid) = parse_macos_user_id(uid_str.trim()).filter(|&id| id >= 500) else {
                    continue;
                };
                if console_candidates
                    .iter()
                    .any(|(_, existing_uid)| *existing_uid == uid)
                {
                    continue;
                }
                console_candidates.push((name.clone(), uid));
                let domain = format!("gui/{uid}");
                let Ok(print_out) = runner.run(MACOS_LAUNCHCTL_PATH, &["print", &domain]).await
                else {
                    continue;
                };
                if let Ok(asid) = parse_launchctl_aqua_asid(&print_out) {
                    console_active.push((name, uid, asid));
                }
            }
            if console_active.len() == 1 {
                let chosen = console_active.remove(0);
                return build_macos_aqua_user_session_for_verified_user_with(
                    chosen.0,
                    chosen.1,
                    Some(chosen.2),
                    runner,
                )
                .await;
            }
            if console_active.len() > 1 {
                return Err("macos_no_active_aqua_user".to_string());
            }
        }

        // Tier 2: No active `who console` attribution. Ordinary `ttys*` logins are only candidate
        // hints alongside `dscl` local accounts, never an attribution priority signal.
        let mut candidates: Vec<(String, u32)> = Vec::new();
        let mut seen_names: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut tier2_truncated = false;

        if let Ok(dscl_users) = runner
            .run(MACOS_DSCL_PATH, &[".", "-list", "/Users", "UniqueID"])
            .await
        {
            let mut dscl_pairs: Vec<(String, u32)> = Vec::new();
            for line in dscl_users.lines() {
                let mut parts = line.split_whitespace();
                let (Some(name), Some(uid_raw)) = (parts.next(), parts.next()) else {
                    continue;
                };
                if !is_eligible_macos_user_name(name) {
                    continue;
                }
                if let Some(uid) = parse_macos_user_id(uid_raw).filter(|&id| id >= 500) {
                    dscl_pairs.push((name.to_string(), uid));
                }
            }
            dscl_pairs.sort_by_key(|(_, uid)| *uid);
            for (name, uid) in dscl_pairs {
                seen_names.insert(name.clone());
                if candidates
                    .iter()
                    .any(|(_, existing_uid)| *existing_uid == uid)
                {
                    continue;
                }
                if candidates.len() >= MAX_LAUNCHCTL_PROBE_ATTEMPTS {
                    tier2_truncated = true;
                    break;
                }
                candidates.push((name, uid));
            }
        }

        let mut id_lookup_attempts: usize = 0;
        if !tier2_truncated {
            for name in other_who_names {
                if seen_names.contains(&name) {
                    continue;
                }
                if id_lookup_attempts >= MAX_ID_LOOKUP_ATTEMPTS
                    || candidates.len() >= MAX_LAUNCHCTL_PROBE_ATTEMPTS
                {
                    tier2_truncated = true;
                    break;
                }
                id_lookup_attempts += 1;
                seen_names.insert(name.clone());
                let Ok(uid_str) = runner.run(MACOS_ID_PATH, &["-u", &name]).await else {
                    continue;
                };
                let Some(uid) = parse_macos_user_id(uid_str.trim()).filter(|&id| id >= 500) else {
                    continue;
                };
                if !candidates
                    .iter()
                    .any(|(_, existing_uid)| *existing_uid == uid)
                {
                    candidates.push((name, uid));
                }
            }
        }

        // If any distinct eligible candidate had to be truncated by attempt caps, we cannot prove
        // uniqueness from partial candidates (e.g., UID #17 could also be an active Aqua user).
        if tier2_truncated {
            return Err("macos_no_active_aqua_user".to_string());
        }

        let mut active_aqua: Vec<(String, u32, u32)> = Vec::new();
        let mut launchctl_attempts: usize = 0;
        for (name, uid) in candidates {
            if launchctl_attempts >= MAX_LAUNCHCTL_PROBE_ATTEMPTS {
                return Err("macos_no_active_aqua_user".to_string());
            }
            launchctl_attempts += 1;
            let domain = format!("gui/{uid}");
            let Ok(print_out) = runner.run(MACOS_LAUNCHCTL_PATH, &["print", &domain]).await else {
                continue;
            };
            if let Ok(asid) = parse_launchctl_aqua_asid(&print_out) {
                active_aqua.push((name, uid, asid));
            }
        }

        if active_aqua.is_empty() {
            return Err("macos_no_active_aqua_user".to_string());
        }

        let chosen = if active_aqua.len() == 1 {
            active_aqua.remove(0)
        } else {
            // Multiple concurrent active Aqua users without `/dev/console` or `who console`:
            // only accept if strictly one active Aqua user owns an active Finder foreground GUI.
            let mut finder_matches: Vec<usize> = Vec::new();
            for (idx, (_, uid, _)) in active_aqua.iter().enumerate() {
                let uid_str = uid.to_string();
                if runner
                    .run(MACOS_PGREP_PATH, &["-u", &uid_str, "-x", "Finder"])
                    .await
                    .is_ok()
                {
                    finder_matches.push(idx);
                }
            }
            if finder_matches.len() != 1 {
                return Err("macos_no_active_aqua_user".to_string());
            }
            active_aqua.remove(finder_matches[0])
        };

        build_macos_aqua_user_session_for_verified_user_with(
            chosen.0,
            chosen.1,
            Some(chosen.2),
            runner,
        )
        .await
    })
    .await
    .unwrap_or_else(|_| Err("macos_no_active_aqua_user".to_string()))
}

#[cfg(unix)]
pub(crate) trait MacosResponsibleAppVerifier: Send + Sync {
    fn verify_app(
        &self,
        canonical_app_path: &Path,
        expected_bundle_id: &str,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String>;
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) struct RealMacosResponsibleAppVerifier;

#[cfg(unix)]
impl MacosResponsibleAppVerifier for RealMacosResponsibleAppVerifier {
    fn verify_app(
        &self,
        canonical_app_path: &Path,
        _expected_bundle_id: &str,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        use crate::remote_desktop::artifact::MacosCodeSignVerifier;
        crate::remote_desktop::artifact::RealMacosCodeSignVerifier
            .verify_component(
                canonical_app_path,
                expected_team_id,
                expected_designated_requirement,
            )
            .map_err(|err| match err.as_str() {
                "macos_codesign_requires_macos" => err,
                "codesign_team_id_mismatch" => {
                    "macos_remote_desktop_responsible_app_team_mismatch".to_string()
                }
                _ => "macos_remote_desktop_responsible_app_identity_mismatch".to_string(),
            })
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn verify_macos_responsible_app_identity_with(
    app_path: &Path,
    verifier: &dyn MacosResponsibleAppVerifier,
) -> Result<PathBuf, String> {
    let meta = match std::fs::symlink_metadata(app_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("macos_remote_desktop_responsible_app_unavailable".to_string());
        }
        Err(_) => {
            return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
    }
    let canonical_app = std::fs::canonicalize(app_path)
        .map_err(|_| "macos_remote_desktop_responsible_app_unavailable".to_string())?;
    let exec_rel = Path::new("Contents")
        .join("MacOS")
        .join(MACOS_AIDESK_EXECUTABLE);
    let exec_path = canonical_app.join(&exec_rel);
    let exec_meta = std::fs::symlink_metadata(&exec_path)
        .map_err(|_| "macos_remote_desktop_responsible_app_unavailable".to_string())?;
    if exec_meta.file_type().is_symlink() || !exec_meta.file_type().is_file() {
        return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
    }
    let resolved_exec = std::fs::canonicalize(&exec_path)
        .map_err(|_| "macos_remote_desktop_responsible_app_untrusted".to_string())?;
    if !resolved_exec.starts_with(canonical_app.join("Contents").join("MacOS"))
        || resolved_exec != exec_path
    {
        return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
    }

    let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
        MACOS_AIDESK_BUNDLE_ID,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
    );
    verifier.verify_app(
        &canonical_app,
        MACOS_AIDESK_BUNDLE_ID,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
        &expected_req,
    )?;
    Ok(canonical_app)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_responsible_app_for_launch(
    exe: &Path,
    app_path: &Path,
    responsible_verifier: Arc<dyn MacosResponsibleAppVerifier>,
) -> Result<(Option<PathBuf>, Result<PathBuf, String>), String> {
    let exe_for_blocking = exe.to_path_buf();
    let app_for_blocking = app_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let canon_component_dir = std::fs::canonicalize(&exe_for_blocking)
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .filter(|dir| is_sealed_root_component_dir(dir));
        let responsible_app_res = verify_macos_responsible_app_identity_with(
            &app_for_blocking,
            responsible_verifier.as_ref(),
        );
        (canon_component_dir, responsible_app_res)
    })
    .await
    .map_err(|_| "macos_remote_desktop_responsible_app_verification_task_failed".to_string())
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
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct MacosWorkerLaunchSpec {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub pass_env_to_command: bool,
    pub wrapper_mode: bool,
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn plan_macos_worker_launch(
    exe: &Path,
    session: &MacosLaunchSessionContext,
    sealed_component_dir: Option<&Path>,
    responsible_app_res: Result<PathBuf, String>,
    env_vars: &[(&str, &OsStr)],
) -> Result<MacosWorkerLaunchSpec, String> {
    let valid_sealed_dir = sealed_component_dir.filter(|dir| is_sealed_root_component_dir(dir));
    match session {
        MacosLaunchSessionContext::RootAquaUser(user) => {
            let Some(canon_dir) = valid_sealed_dir else {
                return Err("macos_root_requires_sealed_component_dir".to_string());
            };
            let canonical_app = responsible_app_res?;
            let mut open_env_vars: Vec<(&str, &OsStr)> = Vec::with_capacity(2 + env_vars.len());
            open_env_vars.push(("HOME", OsStr::new(&user.home)));
            open_env_vars.push(("TMPDIR", OsStr::new(&user.temp_dir)));
            open_env_vars.extend_from_slice(env_vars);

            let mut args = vec![
                OsString::from("asuser"),
                OsString::from(user.uid.to_string()),
                OsString::from(MACOS_SUDO_PATH),
                OsString::from("-n"),
                OsString::from("-u"),
                OsString::from(&user.name),
                OsString::from(MACOS_ENV_PATH),
                OsString::from(format!("HOME={}", user.home)),
                OsString::from(format!("TMPDIR={}", user.temp_dir)),
                OsString::from(MACOS_OPEN_PATH),
            ];
            args.extend(build_macos_open_responsible_args(
                &canonical_app,
                canon_dir,
                &open_env_vars,
            ));
            Ok(MacosWorkerLaunchSpec {
                program: OsString::from(MACOS_LAUNCHCTL_PATH),
                args,
                pass_env_to_command: false,
                wrapper_mode: true,
            })
        }
        MacosLaunchSessionContext::GlobalBootstrap { .. } => {
            Err("macos_global_bootstrap_uses_launch_agent".to_string())
        }
        MacosLaunchSessionContext::NonRoot { .. } => {
            match (valid_sealed_dir, responsible_app_res) {
                (Some(canon_dir), Ok(canonical_app)) => Ok(MacosWorkerLaunchSpec {
                    program: OsString::from(MACOS_OPEN_PATH),
                    args: build_macos_open_responsible_args(&canonical_app, canon_dir, env_vars),
                    pass_env_to_command: false,
                    wrapper_mode: true,
                }),
                (Some(_), Err(e)) if e != "macos_remote_desktop_responsible_app_unavailable" => {
                    Err(e)
                }
                _ => Ok(MacosWorkerLaunchSpec {
                    program: exe.as_os_str().to_os_string(),
                    args: vec![OsString::from(MACOS_RD_LAUNCH_AGENT_ARG)],
                    pass_env_to_command: true,
                    wrapper_mode: false,
                }),
            }
        }
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_macos_loginwindow_asid_with(
    runner: &dyn MacosSystemCommandRunner,
) -> Result<u32, String> {
    let pgrep_out = runner
        .run(MACOS_PGREP_PATH, &["-x", "loginwindow"])
        .await
        .map_err(|_| "macos_no_active_loginwindow_session".to_string())?;
    let pid = pgrep_out
        .lines()
        .find_map(|line| line.trim().parse::<u32>().ok().filter(|&p| p > 0))
        .ok_or_else(|| "macos_no_active_loginwindow_session".to_string())?;
    let domain = format!("pid/{pid}");
    let print_out = runner
        .run(MACOS_LAUNCHCTL_PATH, &["print", &domain])
        .await
        .map_err(|_| "macos_no_active_loginwindow_session".to_string())?;
    parse_launchctl_session_info(&print_out, MACOS_RD_SESSION_TYPE_LOGIN_WINDOW)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn resolve_macos_root_session_with(
    console_dev_uid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<MacosLaunchSessionContext, String> {
    resolve_macos_aqua_user_session_with(console_dev_uid, runner)
        .await
        .map(MacosLaunchSessionContext::RootAquaUser)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn build_macos_one_shot_command(
    exe: &Path,
    arg: &str,
    session: &MacosLaunchSessionContext,
) -> Result<(OsString, Vec<OsString>), String> {
    match session {
        MacosLaunchSessionContext::NonRoot { .. } => {
            Ok((exe.as_os_str().to_os_string(), vec![OsString::from(arg)]))
        }
        MacosLaunchSessionContext::RootAquaUser(user) => Ok((
            OsString::from(MACOS_LAUNCHCTL_PATH),
            vec![
                OsString::from("asuser"),
                OsString::from(user.uid.to_string()),
                OsString::from(MACOS_SUDO_PATH),
                OsString::from("-n"),
                OsString::from("-u"),
                OsString::from(&user.name),
                OsString::from(MACOS_ENV_PATH),
                OsString::from(format!("HOME={}", user.home)),
                OsString::from(format!("TMPDIR={}", user.temp_dir)),
                exe.as_os_str().to_os_string(),
                OsString::from(arg),
            ],
        )),
        MacosLaunchSessionContext::GlobalBootstrap { .. } => {
            Err("auto_unlock_session_inactive".to_string())
        }
    }
}

pub(crate) struct ZeroizingSecretBytes {
    bytes: Vec<u8>,
    #[cfg(test)]
    zeroize_observer: Option<std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>>>,
}

#[allow(dead_code)]
impl ZeroizingSecretBytes {
    pub(crate) fn new(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            #[cfg(test)]
            zeroize_observer: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn set_zeroize_observer(
        &mut self,
        observer: std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>>,
    ) {
        self.zeroize_observer = Some(observer);
    }

    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for ZeroizingSecretBytes {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.bytes);
        #[cfg(test)]
        if let Some(observer) = self.zeroize_observer.take() {
            *observer.lock().unwrap() = Some(self.bytes.clone());
        }
    }
}

#[cfg(unix)]
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MacosOneShotOutput {
    pub status_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[cfg(unix)]
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UnixOneShotError {
    NotLaunched(String),
    CancelledAfterLaunch,
    TimedOutAfterLaunch,
    FailedAfterLaunch(String),
}

#[cfg(unix)]
#[allow(dead_code)]
async fn wait_one_shot_cancel_changed(cancel_rx: &mut watch::Receiver<u64>) {
    if cancel_rx.has_changed().unwrap_or(false) {
        return;
    }
    if cancel_rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) struct UnixOneShotRunResult {
    pub output: Result<MacosOneShotOutput, UnixOneShotError>,
    pub reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg(unix)]
#[allow(dead_code)]
async fn reap_unix_child_or_handoff(
    mut child: tokio::process::Child,
    reap_grace: Duration,
) -> Option<tokio::task::JoinHandle<()>> {
    let _ = child.start_kill();
    if !reap_grace.is_zero() {
        if let Ok(Ok(_)) = tokio::time::timeout(reap_grace, child.wait()).await {
            return None;
        }
    }
    Some(tokio::spawn(async move {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }))
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn run_unix_one_shot_command(
    program: &OsStr,
    args: &[OsString],
    stdin_secret: Option<ZeroizingSecretBytes>,
    deadline: std::time::Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<MacosOneShotOutput, UnixOneShotError> {
    run_unix_one_shot_command_tracked(
        program,
        args,
        stdin_secret,
        deadline,
        cancel_rx,
        Duration::from_secs(3),
    )
    .await
    .output
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn run_unix_one_shot_command_tracked(
    program: &OsStr,
    args: &[OsString],
    mut stdin_secret: Option<ZeroizingSecretBytes>,
    deadline: std::time::Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    reap_grace: Duration,
) -> UnixOneShotRunResult {
    use tokio::io::AsyncReadExt;

    if cancel_rx.has_changed().unwrap_or(false) {
        drop(stdin_secret.take());
        return UnixOneShotRunResult {
            output: Err(UnixOneShotError::NotLaunched("authority_revoked".to_string())),
            reaper: None,
        };
    }
    if std::time::Instant::now() >= deadline {
        drop(stdin_secret.take());
        return UnixOneShotRunResult {
            output: Err(UnixOneShotError::NotLaunched("unlock_timeout".to_string())),
            reaper: None,
        };
    }

    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if stdin_secret.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            drop(stdin_secret.take());
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::NotLaunched(format!(
                    "macos_one_shot_spawn_failed:{e}"
                ))),
                reaper: None,
            };
        }
    };

    if let Some(secret_bytes) = stdin_secret.take() {
        if let Some(mut stdin) = child.stdin.take() {
            let write_fut = async {
                stdin.write_all(secret_bytes.as_bytes()).await?;
                stdin.shutdown().await
            };
            let tokio_deadline = Instant::from_std(deadline);
            let outcome = tokio::select! {
                _ = wait_one_shot_cancel_changed(cancel_rx) => {
                    drop(secret_bytes);
                    drop(stdin);
                    let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
                    return UnixOneShotRunResult {
                        output: Err(UnixOneShotError::CancelledAfterLaunch),
                        reaper,
                    };
                }
                _ = tokio::time::sleep_until(tokio_deadline) => {
                    drop(secret_bytes);
                    drop(stdin);
                    let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
                    return UnixOneShotRunResult {
                        output: Err(UnixOneShotError::TimedOutAfterLaunch),
                        reaper,
                    };
                }
                res = write_fut => res,
            };
            drop(secret_bytes);
            drop(stdin);
            if let Err(e) = outcome {
                let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
                return UnixOneShotRunResult {
                    output: Err(UnixOneShotError::FailedAfterLaunch(format!(
                        "macos_one_shot_stdin_failed:{e}"
                    ))),
                    reaper,
                };
            }
        } else {
            drop(secret_bytes);
            let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::FailedAfterLaunch(
                    "macos_one_shot_stdin_missing".to_string(),
                )),
                reaper,
            };
        }
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(out) = stdout_pipe {
            let _ = out.take(64 * 1024).read_to_end(&mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(err) = stderr_pipe {
            let _ = err.take(64 * 1024).read_to_end(&mut buf).await;
        }
        buf
    });

    let status = tokio::select! {
        _ = wait_one_shot_cancel_changed(cancel_rx) => {
            stdout_task.abort();
            stderr_task.abort();
            let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::CancelledAfterLaunch),
                reaper,
            };
        }
        _ = tokio::time::sleep_until(Instant::from_std(deadline)) => {
            stdout_task.abort();
            stderr_task.abort();
            let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::TimedOutAfterLaunch),
                reaper,
            };
        }
        res = child.wait() => match res {
            Ok(s) => s,
            Err(e) => {
                stdout_task.abort();
                stderr_task.abort();
                let reaper = reap_unix_child_or_handoff(child, reap_grace).await;
                return UnixOneShotRunResult {
                    output: Err(UnixOneShotError::FailedAfterLaunch(format!("macos_one_shot_wait_failed:{e}"))),
                    reaper,
                };
            }
        }
    };
    let stdout_bytes = stdout_task.await.unwrap_or_default();
    let stderr_bytes = stderr_task.await.unwrap_or_default();
    UnixOneShotRunResult {
        output: Ok(MacosOneShotOutput {
            status_code: status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&stdout_bytes).trim().to_string(),
            stderr: String::from_utf8_lossy(&stderr_bytes).trim().to_string(),
        }),
        reaper: None,
    }
}

#[cfg(target_os = "macos")]
pub(crate) async fn run_macos_worker_one_shot(
    exe: &Path,
    arg: &str,
    stdin_secret: Option<ZeroizingSecretBytes>,
    deadline: std::time::Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> UnixOneShotRunResult {
    if cancel_rx.has_changed().unwrap_or(false) {
        drop(stdin_secret);
        return UnixOneShotRunResult {
            output: Err(UnixOneShotError::NotLaunched("authority_revoked".to_string())),
            reaper: None,
        };
    }
    if std::time::Instant::now() >= deadline {
        drop(stdin_secret);
        return UnixOneShotRunResult {
            output: Err(UnixOneShotError::NotLaunched("unlock_timeout".to_string())),
            reaper: None,
        };
    }
    let session = tokio::select! {
        _ = wait_one_shot_cancel_changed(cancel_rx) => {
            drop(stdin_secret);
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::NotLaunched("authority_revoked".to_string())),
                reaper: None,
            };
        }
        _ = tokio::time::sleep_until(Instant::from_std(deadline)) => {
            drop(stdin_secret);
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::NotLaunched("unlock_timeout".to_string())),
                reaper: None,
            };
        }
        res = resolve_macos_launch_session_context() => match res {
            Ok(s) => s,
            Err(e) => {
                drop(stdin_secret);
                return UnixOneShotRunResult {
                    output: Err(UnixOneShotError::NotLaunched(e)),
                    reaper: None,
                };
            }
        }
    };
    let (program, args) = match build_macos_one_shot_command(exe, arg, &session) {
        Ok(pair) => pair,
        Err(e) => {
            drop(stdin_secret);
            return UnixOneShotRunResult {
                output: Err(UnixOneShotError::NotLaunched(e)),
                reaper: None,
            };
        }
    };
    run_unix_one_shot_command_tracked(
        &program,
        &args,
        stdin_secret,
        deadline,
        cancel_rx,
        Duration::from_secs(3),
    )
    .await
}

#[cfg(target_os = "macos")]
async fn resolve_macos_launch_session_context() -> Result<MacosLaunchSessionContext, String> {
    use std::os::unix::fs::MetadataExt;
    let euid = unsafe { libc::geteuid() };
    if euid > 0 {
        let audit_session_id = current_macos_audit_session_id()?;
        return Ok(MacosLaunchSessionContext::NonRoot {
            uid: euid,
            audit_session_id,
        });
    }
    let console_dev_uid = std::fs::metadata(MACOS_DEV_CONSOLE_PATH)
        .ok()
        .map(|m| m.uid());
    let runner = RealMacosSystemCommandRunner;
    resolve_macos_root_session_with(console_dev_uid, &runner).await
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct MacosBootstrapVerifiedPeer {
    pub uid: u32,
    pub audit_session_id: u32,
    pub pid_version: u32,
    pub session_type: MacosGraphicalSessionType,
    pub bundle_identifier: String,
    pub team_id: String,
    pub designated_requirement: String,
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct MacosBootstrapHello {
    pub uid: u32,
    pub audit_session_id: u32,
    pub session_type: MacosGraphicalSessionType,
    pub instance_nonce: String,
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct MacosBootstrapGrant {
    #[serde(rename = "type")]
    pub msg_type: &'static str,
    pub bootstrap_version: u64,
    pub uid: u32,
    pub audit_session_id: u32,
    pub session_type: &'static str,
    pub instance_nonce: String,
    pub worker_generation: u64,
    pub challenge: String,
    pub socket_path: String,
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn is_valid_b64url_secret_43(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn macos_graphical_session_paths(
    uid: u32,
    audit_session_id: u32,
    runtime_root: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    if uid == 0 || uid > 0xffff_fffe || audit_session_id == 0 {
        return Err("macos_remote_desktop_invalid_graphical_session".to_string());
    }
    let root_str = runtime_root
        .to_str()
        .ok_or_else(|| "macos_remote_desktop_invalid_runtime_root".to_string())?;
    if !root_str.starts_with('/')
        || root_str.contains('\0')
        || root_str.contains('\n')
        || root_str.contains('\r')
    {
        return Err("macos_remote_desktop_invalid_runtime_root".to_string());
    }
    let runtime_dir = runtime_root
        .join(uid.to_string())
        .join(audit_session_id.to_string());
    let socket_path = runtime_dir.join(MACOS_RD_SOCKET_NAME);
    if socket_path.to_string_lossy().len() > MACOS_UNIX_SOCKET_PATH_MAX_BYTES {
        return Err("macos_remote_desktop_socket_path_too_long".to_string());
    }
    Ok((runtime_dir, socket_path))
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn parse_macos_bootstrap_hello(line: &str) -> Result<MacosBootstrapHello, String> {
    if line.is_empty()
        || line.len() > 16 * 1024
        || line.bytes().any(|b| b == b'\0' || b == b'\n' || b == b'\r')
    {
        return Err("macos_remote_desktop_bootstrap_invalid_hello".to_string());
    }
    let v: Value = serde_json::from_str(line)
        .map_err(|_| "macos_remote_desktop_bootstrap_invalid_hello".to_string())?;
    let obj = v
        .as_object()
        .ok_or_else(|| "macos_remote_desktop_bootstrap_invalid_hello".to_string())?;
    if !has_exact_json_keys(
        obj,
        &[
            "type",
            "bootstrapVersion",
            "uid",
            "auditSessionId",
            "sessionType",
            "instanceNonce",
        ],
    ) {
        return Err("macos_remote_desktop_bootstrap_invalid_hello".to_string());
    }
    if obj["type"].as_str() != Some(MACOS_BOOTSTRAP_MSG_HELLO)
        || obj["bootstrapVersion"].as_u64() != Some(MACOS_BOOTSTRAP_VERSION)
    {
        return Err("macos_remote_desktop_bootstrap_invalid_hello".to_string());
    }
    let uid = obj["uid"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&u| u > 0 && u <= 0xffff_fffe)
        .ok_or_else(|| "macos_remote_desktop_bootstrap_invalid_hello".to_string())?;
    let audit_session_id = obj["auditSessionId"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&a| a > 0)
        .ok_or_else(|| "macos_remote_desktop_bootstrap_invalid_hello".to_string())?;
    let session_type = match obj["sessionType"].as_str() {
        Some(MACOS_RD_SESSION_TYPE_AQUA) => MacosGraphicalSessionType::Aqua,
        Some(MACOS_RD_SESSION_TYPE_LOGIN_WINDOW) => MacosGraphicalSessionType::LoginWindow,
        _ => return Err("macos_remote_desktop_bootstrap_invalid_hello".to_string()),
    };
    let instance_nonce = obj["instanceNonce"]
        .as_str()
        .filter(|s| is_valid_b64url_secret_43(s))
        .ok_or_else(|| "macos_remote_desktop_bootstrap_invalid_hello".to_string())?
        .to_string();
    Ok(MacosBootstrapHello {
        uid,
        audit_session_id,
        session_type,
        instance_nonce,
    })
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) struct MacosBootstrapLedger {
    runtime_root: PathBuf,
    consumed_nonces: std::collections::HashSet<String>,
    last_worker_generation: u64,
}

#[cfg(unix)]
#[allow(dead_code)]
impl MacosBootstrapLedger {
    pub fn new(runtime_root: PathBuf) -> Self {
        Self {
            runtime_root,
            consumed_nonces: std::collections::HashSet::new(),
            last_worker_generation: 0,
        }
    }

    pub fn issue_grant(
        &mut self,
        peer: &MacosBootstrapVerifiedPeer,
        hello: &MacosBootstrapHello,
        authoritative_session_type: MacosGraphicalSessionType,
        worker_generation: u64,
        challenge: &str,
    ) -> Result<MacosBootstrapGrant, String> {
        let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
            MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
            crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
        );
        if peer.uid == 0
            || peer.uid > 0xffff_fffe
            || peer.audit_session_id == 0
            || peer.pid_version == 0
            || peer.bundle_identifier != MACOS_RD_LAUNCH_AGENT_BUNDLE_ID
            || peer.team_id != crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
            || peer.designated_requirement != expected_req
        {
            return Err("macos_remote_desktop_bootstrap_invalid_peer".to_string());
        }
        if peer.uid != hello.uid
            || peer.audit_session_id != hello.audit_session_id
            || peer.session_type != authoritative_session_type
        {
            return Err("macos_remote_desktop_bootstrap_identity_mismatch".to_string());
        }
        if !is_valid_b64url_secret_43(&hello.instance_nonce) {
            return Err("macos_remote_desktop_bootstrap_invalid_hello".to_string());
        }
        let nonce_key = format!(
            "{}/{}/{}/{}",
            peer.uid, peer.audit_session_id, peer.pid_version, hello.instance_nonce
        );
        if self.consumed_nonces.contains(&nonce_key) {
            return Err("macos_remote_desktop_bootstrap_replay".to_string());
        }
        if worker_generation == 0
            || worker_generation > MACOS_IPC_MAX_SAFE_INT
            || worker_generation <= self.last_worker_generation
        {
            return Err("macos_remote_desktop_bootstrap_stale_generation".to_string());
        }
        if !is_valid_b64url_secret_43(challenge) {
            return Err("macos_remote_desktop_bootstrap_invalid_launch".to_string());
        }
        let (_runtime_dir, socket_path) =
            macos_graphical_session_paths(peer.uid, peer.audit_session_id, &self.runtime_root)?;
        self.last_worker_generation = worker_generation;
        self.consumed_nonces.insert(nonce_key);
        Ok(MacosBootstrapGrant {
            msg_type: MACOS_BOOTSTRAP_MSG_GRANT,
            bootstrap_version: MACOS_BOOTSTRAP_VERSION,
            uid: peer.uid,
            audit_session_id: peer.audit_session_id,
            session_type: authoritative_session_type.as_str(),
            instance_nonce: hello.instance_nonce.clone(),
            worker_generation,
            challenge: challenge.to_string(),
            socket_path: socket_path.to_string_lossy().into_owned(),
        })
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) trait MacosBootstrapPeerVerifier: Send + Sync {
    fn verify_bootstrap_peer<'a>(
        &'a self,
        stream: &'a tokio::net::UnixStream,
        hello: &'a MacosBootstrapHello,
    ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>;
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) trait MacosWorkerPeerVerifier: Send + Sync {
    fn verify_worker_peer<'a>(
        &'a self,
        stream: &'a tokio::net::UnixStream,
        expected_uid: u32,
        expected_asid: Option<u32>,
        expected_session_type: MacosGraphicalSessionType,
    ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>>;
}

#[cfg(all(unix, target_os = "macos"))]
#[allow(dead_code)]
async fn verify_macos_uds_peer_identity(
    stream: &tokio::net::UnixStream,
    expected_uid: u32,
    expected_asid: Option<u32>,
    expected_session_type: MacosGraphicalSessionType,
    expected_bundle_id: &str,
) -> Result<(VerifiedUnixProcessIdentity, MacosGraphicalSessionType, String), String> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::AsRawFd;

    let cred = stream
        .peer_cred()
        .map_err(|_| "macos_remote_desktop_peer_verification_failed".to_string())?;
    let actual_uid = cred.uid();
    if actual_uid == 0 || actual_uid != expected_uid {
        return Err("macos_remote_desktop_peer_uid_mismatch".to_string());
    }
    let proc_id = read_verified_unix_peer_identity(stream, actual_uid)?;
    let audit_session_id = proc_id
        .audit_session_id
        .filter(|&a| a > 0 && expected_asid.is_none_or(|exp| a == exp))
        .ok_or_else(|| "macos_remote_desktop_peer_audit_session_mismatch".to_string())?;
    let _pid_version = proc_id
        .pid_version
        .filter(|&pv| pv > 0)
        .ok_or_else(|| "macos_remote_desktop_peer_pid_version_unavailable".to_string())?;

    let mut path_buf = vec![0u8; 4096];
    let path_len = unsafe {
        libc::proc_pidpath(
            proc_id.pid as libc::c_int,
            path_buf.as_mut_ptr() as *mut libc::c_void,
            path_buf.len() as u32,
        )
    };
    if path_len <= 0 {
        return Err("macos_remote_desktop_peer_path_unavailable".to_string());
    }
    path_buf.truncate(path_len as usize);
    let peer_exe = PathBuf::from(OsStr::from_bytes(&path_buf));
    let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
        expected_bundle_id,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
    );
    RealMacosResponsibleAppVerifier.verify_app(
        &peer_exe,
        expected_bundle_id,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
        &expected_req,
    )?;
    let _ = fd_is_open(stream.as_raw_fd());

    let observed_session_type = match expected_session_type {
        MacosGraphicalSessionType::Aqua => {
            let runner = RealMacosSystemCommandRunner;
            let console_uid = std::fs::metadata(MACOS_DEV_CONSOLE_PATH)
                .ok()
                .map(|m| m.uid());
            let aqua = resolve_macos_aqua_user_session_with(console_uid, &runner).await?;
            if aqua.uid != actual_uid || aqua.audit_session_id != audit_session_id {
                return Err("macos_remote_desktop_peer_session_mismatch".to_string());
            }
            MacosGraphicalSessionType::Aqua
        }
        MacosGraphicalSessionType::LoginWindow => {
            let runner = RealMacosSystemCommandRunner;
            let lw_asid = resolve_macos_loginwindow_asid_with(&runner).await?;
            if lw_asid != audit_session_id {
                return Err("macos_remote_desktop_peer_session_mismatch".to_string());
            }
            MacosGraphicalSessionType::LoginWindow
        }
    };

    Ok((proc_id, observed_session_type, expected_req))
}

#[cfg(all(unix, target_os = "macos"))]
#[allow(dead_code)]
struct RealMacosBootstrapPeerVerifier;

#[cfg(all(unix, target_os = "macos"))]
impl MacosBootstrapPeerVerifier for RealMacosBootstrapPeerVerifier {
    fn verify_bootstrap_peer<'a>(
        &'a self,
        stream: &'a tokio::net::UnixStream,
        hello: &'a MacosBootstrapHello,
    ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>
    {
        Box::pin(async move {
            let (proc_id, verified_session_type, expected_req) =
                verify_macos_uds_peer_identity(
                    stream,
                    hello.uid,
                    Some(hello.audit_session_id),
                    hello.session_type,
                    MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
                )
                .await?;
            Ok((
                MacosBootstrapVerifiedPeer {
                    uid: proc_id.uid,
                    audit_session_id: proc_id.audit_session_id.unwrap_or(0),
                    pid_version: proc_id.pid_version.unwrap_or(0),
                    session_type: verified_session_type,
                    bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                    team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                        .to_string(),
                    designated_requirement: expected_req,
                },
                proc_id,
            ))
        })
    }
}

#[cfg(all(unix, target_os = "macos"))]
#[allow(dead_code)]
struct RealMacosWorkerPeerVerifier;

#[cfg(all(unix, target_os = "macos"))]
impl MacosWorkerPeerVerifier for RealMacosWorkerPeerVerifier {
    fn verify_worker_peer<'a>(
        &'a self,
        stream: &'a tokio::net::UnixStream,
        expected_uid: u32,
        expected_asid: Option<u32>,
        expected_session_type: MacosGraphicalSessionType,
    ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>> {
        Box::pin(async move {
            let (proc_id, _, _) = verify_macos_uds_peer_identity(
                stream,
                expected_uid,
                expected_asid,
                expected_session_type,
                MACOS_RD_WORKER_BUNDLE_ID,
            )
            .await?;
            Ok(proc_id)
        })
    }
}

#[cfg(all(unix, target_os = "macos"))]
fn fd_is_open(fd: std::os::unix::io::RawFd) -> bool {
    fd >= 0
}

#[cfg(unix)]
#[allow(dead_code)]
fn ensure_owned_dir_nofollow(
    dir: &Path,
    allowed_owner_uids: &[u32],
    chmod_mode: u32,
    chown_to: Option<u32>,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::DirBuilderExt;

    match std::fs::DirBuilder::new().mode(chmod_mode).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("macos_remote_desktop_user_runtime_mkdir:{e}")),
    }

    let c_dir = CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| "macos_remote_desktop_invalid_user_runtime_root".to_string())?;
    let fd = unsafe {
        libc::open(
            c_dir.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )
    };
    if fd < 0 {
        return Err(format!(
            "macos_remote_desktop_user_runtime_open:{}",
            std::io::Error::last_os_error()
        ));
    }
    let dir_fd = UnixFdGuard(fd);
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(dir_fd.0, &mut st) } != 0 {
        return Err(format!(
            "macos_remote_desktop_user_runtime_fstat:{}",
            std::io::Error::last_os_error()
        ));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err("macos_remote_desktop_user_runtime_not_dir".to_string());
    }
    let actual_uid = st.st_uid as u32;
    if !allowed_owner_uids.contains(&actual_uid) {
        return Err(format!(
            "macos_remote_desktop_user_runtime_wrong_owner:actual={actual_uid}"
        ));
    }
    if unsafe { libc::fchmod(dir_fd.0, chmod_mode as libc::mode_t) } != 0 {
        return Err(format!(
            "macos_remote_desktop_user_runtime_fchmod:{}",
            std::io::Error::last_os_error()
        ));
    }
    if let Some(target_uid) = chown_to {
        if actual_uid != target_uid {
            if unsafe {
                libc::fchown(
                    dir_fd.0,
                    target_uid as libc::uid_t,
                    (-1i32) as libc::gid_t,
                )
            } != 0
            {
                return Err(format!(
                    "macos_remote_desktop_user_runtime_fchown:{}",
                    std::io::Error::last_os_error()
                ));
            }
        }
    }
    Ok(())
}

/// Securely and idempotently ensures `<user_runtime_root>/<uid>/remote-desktop`
/// exists with `0o755` parents and a `0o700` leaf owned by `leaf_owner_uid.unwrap_or(euid)`,
/// refusing symlinks (`O_NOFOLLOW`), non-directories, foreign owners, `uid == 0`,
/// and Unix socket paths exceeding `MACOS_UNIX_SOCKET_PATH_MAX_BYTES`.
/// Never deletes or unlinks existing sockets or logs inside the leaf directory.
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn ensure_macos_user_control_runtime_dir(
    user_runtime_root: &Path,
    uid: u32,
    leaf_owner_uid: Option<u32>,
) -> Result<PathBuf, String> {
    use std::os::unix::ffi::OsStrExt;
    use std::path::Component;

    if uid == 0 {
        return Err("macos_remote_desktop_invalid_user_uid".to_string());
    }
    if !user_runtime_root.is_absolute() {
        return Err("macos_remote_desktop_invalid_user_runtime_root".to_string());
    }
    let mut has_normal = false;
    for comp in user_runtime_root.components() {
        match comp {
            Component::RootDir => {}
            Component::Normal(seg) if !seg.is_empty() => has_normal = true,
            Component::ParentDir | Component::CurDir | Component::Prefix(_) | Component::Normal(_) => {
                return Err("macos_remote_desktop_invalid_user_runtime_root".to_string());
            }
        }
    }
    if !has_normal {
        return Err("macos_remote_desktop_invalid_user_runtime_root".to_string());
    }

    let uid_dir = user_runtime_root.join(uid.to_string());
    let leaf_dir = uid_dir.join(MACOS_RD_USER_RUNTIME_LEAF);
    let control_sock = leaf_dir.join(MACOS_RD_CONTROL_SOCKET_NAME);
    if control_sock.as_os_str().as_bytes().len() > MACOS_UNIX_SOCKET_PATH_MAX_BYTES {
        return Err("macos_remote_desktop_control_socket_path_too_long".to_string());
    }

    let euid = unsafe { libc::geteuid() };
    if let Some(parent) = user_runtime_root.parent() {
        if parent.file_name() == Some(OsStr::new("imcodes-node")) {
            ensure_owned_dir_nofollow(parent, &[euid], 0o755, None)?;
        }
    }
    ensure_owned_dir_nofollow(user_runtime_root, &[euid], 0o755, None)?;
    ensure_owned_dir_nofollow(&uid_dir, &[euid], 0o755, None)?;

    let expected_leaf_owner = leaf_owner_uid.unwrap_or(euid);
    let allowed_leaf_owners = [euid, expected_leaf_owner];
    ensure_owned_dir_nofollow(
        &leaf_dir,
        &allowed_leaf_owners,
        0o700,
        Some(expected_leaf_owner),
    )?;
    Ok(leaf_dir)
}

#[cfg(unix)]
#[allow(dead_code)]
fn ensure_bootstrap_parent_dir(dir: &Path, expected_owner: Option<u32>, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("macos_remote_desktop_bootstrap_unsafe_dir".to_string());
        }
    } else {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("macos_remote_desktop_bootstrap_mkdir:{e}"))?;
    }
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("macos_remote_desktop_bootstrap_stat:{e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("macos_remote_desktop_bootstrap_unsafe_dir".to_string());
    }
    if let Some(owner) = expected_owner {
        if meta.uid() != owner {
            return Err("macos_remote_desktop_bootstrap_dir_owner".to_string());
        }
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode))
        .map_err(|e| format!("macos_remote_desktop_bootstrap_chmod:{e}"))?;
    Ok(())
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn create_macos_graphical_session_listener(
    graphical_runtime_root: &Path,
    uid: u32,
    audit_session_id: u32,
    owner_uid: Option<u32>,
) -> Result<(UdsCleanupGuard, PathBuf, tokio::net::UnixListener), String> {
    let (runtime_dir, _sock_path) =
        macos_graphical_session_paths(uid, audit_session_id, graphical_runtime_root)?;
    let euid = unsafe { libc::geteuid() };
    let uid_dir = graphical_runtime_root.join(uid.to_string());
    ensure_bootstrap_parent_dir(graphical_runtime_root, Some(euid), 0o755)?;
    ensure_bootstrap_parent_dir(&uid_dir, Some(euid), 0o755)?;
    // If an inactive stale session dir remains from an earlier died instance of this uid/asid,
    // remove the stale socket and directory before calling `create_exclusive_uds_listener`.
    if let Ok(meta) = std::fs::symlink_metadata(&runtime_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("macos_remote_desktop_bootstrap_unsafe_session_dir".to_string());
        }
        let existing_sock = runtime_dir.join(MACOS_RD_SOCKET_NAME);
        if let Ok(sock_meta) = std::fs::symlink_metadata(&existing_sock) {
            if sock_meta.file_type().is_symlink() {
                return Err("macos_remote_desktop_bootstrap_unsafe_socket".to_string());
            }
            let _ = std::fs::remove_file(&existing_sock);
        }
        let _ = std::fs::remove_dir(&runtime_dir);
    }
    create_exclusive_uds_listener(&runtime_dir, MACOS_RD_SOCKET_NAME, owner_uid)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn bind_macos_bootstrap_listener(
    bootstrap_socket_path: &Path,
    socket_mode: u32,
) -> Result<tokio::net::UnixListener, String> {
    use std::os::unix::fs::PermissionsExt;
    let parent = bootstrap_socket_path
        .parent()
        .ok_or_else(|| "macos_remote_desktop_bootstrap_invalid_socket_path".to_string())?;
    let euid = unsafe { libc::geteuid() };
    ensure_bootstrap_parent_dir(parent, Some(euid), 0o755)?;
    if let Ok(existing) = std::fs::symlink_metadata(bootstrap_socket_path) {
        if existing.file_type().is_symlink() {
            return Err("macos_remote_desktop_bootstrap_symlink_socket".to_string());
        }
        let _ = std::fs::remove_file(bootstrap_socket_path);
    }
    let listener = tokio::net::UnixListener::bind(bootstrap_socket_path)
        .map_err(|e| format!("macos_remote_desktop_bootstrap_bind:{e}"))?;
    std::fs::set_permissions(bootstrap_socket_path, std::fs::Permissions::from_mode(socket_mode))
        .map_err(|e| format!("macos_remote_desktop_bootstrap_socket_chmod:{e}"))?;
    Ok(listener)
}

#[cfg(unix)]
fn xml_escape_plist(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn build_macos_global_launch_agent_plist(launch_agent_exe: &Path) -> Result<String, String> {
    let exe_str = launch_agent_exe
        .to_str()
        .ok_or_else(|| "macos_remote_desktop_launch_agent_invalid_path".to_string())?;
    if !is_absolute_bounded_macos_field(exe_str) {
        return Err("macos_remote_desktop_launch_agent_invalid_path".to_string());
    }
    let team = crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID;
    let label = MACOS_RD_LAUNCH_AGENT_BUNDLE_ID;
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{label}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{exe}</string>\n\
    <string>{arg}</string>\n\
  </array>\n\
  <key>EnvironmentVariables</key>\n\
  <dict>\n\
    <key>IMCODES_REMOTE_DESKTOP_LAUNCH_AGENT_LABEL</key>\n\
    <string>{label}</string>\n\
    <key>IMCODES_REMOTE_DESKTOP_BUNDLE_IDENTIFIER</key>\n\
    <string>{label}</string>\n\
    <key>IMCODES_REMOTE_DESKTOP_TEAM_ID</key>\n\
    <string>{team}</string>\n\
    <key>IMCODES_REMOTE_DESKTOP_BOOTSTRAP_SOCKET</key>\n\
    <string>{bs_sock}</string>\n\
  </dict>\n\
  <key>WorkingDirectory</key>\n\
  <string>/var/empty</string>\n\
  <key>LimitLoadToSessionType</key>\n\
  <array>\n\
    <string>Aqua</string>\n\
    <string>LoginWindow</string>\n\
  </array>\n\
  <key>ProcessType</key>\n\
  <string>Interactive</string>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <true/>\n\
  <key>StandardOutPath</key>\n\
  <string>/dev/null</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>/dev/null</string>\n\
</dict>\n\
</plist>\n",
        label = xml_escape_plist(label),
        exe = xml_escape_plist(exe_str),
        arg = xml_escape_plist(MACOS_RD_LAUNCH_AGENT_ARG),
        team = xml_escape_plist(team),
        bs_sock = xml_escape_plist(MACOS_RD_BOOTSTRAP_SOCKET_PATH),
    ))
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn ensure_macos_global_launch_agent_plist_with(
    plist_path: &Path,
    launch_agent_exe: &Path,
    app_verifier: &dyn MacosResponsibleAppVerifier,
) -> Result<bool, String> {
    use std::os::unix::fs::MetadataExt;
    let canon_agent = std::fs::canonicalize(launch_agent_exe)
        .map_err(|_| "macos_remote_desktop_launch_agent_unavailable".to_string())?;
    let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
        MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
    );
    app_verifier.verify_app(
        &canon_agent,
        MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
        &expected_req,
    )?;
    let plist_body = build_macos_global_launch_agent_plist(&canon_agent)?;
    let dir = plist_path
        .parent()
        .ok_or_else(|| "macos_remote_desktop_launch_agent_invalid_plist_path".to_string())?;
    let dir_meta = std::fs::symlink_metadata(dir)
        .map_err(|_| "macos_remote_desktop_launch_agent_invalid_plist_path".to_string())?;
    let euid = unsafe { libc::geteuid() };
    if dir_meta.file_type().is_symlink()
        || !dir_meta.is_dir()
        || (euid == 0 && (dir_meta.uid() != 0 || dir_meta.gid() != 0))
        || (dir_meta.uid() != euid)
        || (dir_meta.mode() & 0o022) != 0
    {
        return Err("macos_remote_desktop_launch_agent_invalid_plist_path".to_string());
    }
    if let Ok(file_meta) = std::fs::symlink_metadata(plist_path) {
        if file_meta.file_type().is_symlink() || !file_meta.is_file() {
            return Err("macos_remote_desktop_launch_agent_invalid_plist_path".to_string());
        }
        if file_meta.uid() == euid
            && (file_meta.mode() & 0o777) == 0o644
            && std::fs::read_to_string(plist_path).ok().as_deref() == Some(plist_body.as_str())
        {
            return Ok(false);
        }
    }
    crate::enrollment::atomic_write_bytes_with_mode(plist_path, plist_body.as_bytes(), 0o644)
        .map_err(|e| format!("macos_remote_desktop_launch_agent_write:{e}"))?;
    Ok(true)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) struct BootstrapSocketCleanupGuard {
    path: PathBuf,
}

#[cfg(unix)]
#[allow(dead_code)]
impl BootstrapSocketCleanupGuard {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

#[cfg(unix)]
impl Drop for BootstrapSocketCleanupGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(unix)]
#[derive(Debug, Default)]
#[allow(dead_code)]
pub(crate) struct MacosGlobalLaunchAgentTracker {
    verified_loaded: StdMutex<bool>,
}

#[cfg(unix)]
#[allow(dead_code)]
impl MacosGlobalLaunchAgentTracker {
    pub fn new() -> Self {
        Self {
            verified_loaded: StdMutex::new(false),
        }
    }

    pub fn is_verified(&self) -> bool {
        *self.verified_loaded.lock().unwrap()
    }

    pub fn mark_verified(&self) {
        *self.verified_loaded.lock().unwrap() = true;
    }

    pub fn mark_unverified(&self) {
        *self.verified_loaded.lock().unwrap() = false;
    }
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn ensure_macos_global_launch_agent_loaded_in_aqua_with(
    plist_path: &Path,
    plist_changed: bool,
    aqua_uid: u32,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<(), String> {
    if aqua_uid == 0 {
        return Err("macos_remote_desktop_invalid_graphical_session".to_string());
    }
    let plist_str = plist_path
        .to_str()
        .ok_or_else(|| "macos_remote_desktop_launch_agent_invalid_plist_path".to_string())?;
    let domain_target = format!("gui/{aqua_uid}");
    let service_target = format!("{domain_target}/{MACOS_RD_LAUNCH_AGENT_BUNDLE_ID}");
    if !plist_changed
        && runner
            .run(MACOS_LAUNCHCTL_PATH, &["print", &service_target])
            .await
            .is_ok()
    {
        return Ok(());
    }
    let _ = runner
        .run(MACOS_LAUNCHCTL_PATH, &["bootout", &service_target])
        .await;
    runner
        .run(MACOS_LAUNCHCTL_PATH, &["bootstrap", &domain_target, plist_str])
        .await
        .map_err(|e| format!("macos_remote_desktop_launch_agent_load_failed:{e}"))?;
    if let Err(e) = runner
        .run(MACOS_LAUNCHCTL_PATH, &["kickstart", "-k", &service_target])
        .await
    {
        let _ = runner
            .run(MACOS_LAUNCHCTL_PATH, &["bootout", &service_target])
            .await;
        return Err(format!("macos_remote_desktop_launch_agent_load_failed:{e}"));
    }
    Ok(())
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) async fn retire_macos_global_launch_agent_with(
    plist_path: &Path,
    bootstrap_socket_path: &Path,
    active_aqua_uid: Option<u32>,
    runner: &dyn MacosSystemCommandRunner,
) -> Result<bool, String> {
    let existed = match std::fs::symlink_metadata(plist_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("macos_remote_desktop_launch_agent_invalid_plist_path".to_string());
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("macos_remote_desktop_launch_agent_stat:{e}")),
    };
    if !existed {
        let _ = std::fs::remove_file(bootstrap_socket_path);
        return Ok(false);
    }
    if let Some(uid) = active_aqua_uid.filter(|&u| u > 0) {
        let gui_target = format!("gui/{uid}/{MACOS_RD_LAUNCH_AGENT_BUNDLE_ID}");
        let _ = runner
            .run(MACOS_LAUNCHCTL_PATH, &["bootout", &gui_target])
            .await;
    }
    if let Some(plist_str) = plist_path.to_str() {
        // Legacy LoginWindow jobs are unloaded via `-S LoginWindow`; launchctl has no
        // modern `loginwindow/<label>` domain-target.
        let _ = runner
            .run(MACOS_LAUNCHCTL_PATH, &["unload", "-S", "LoginWindow", plist_str])
            .await;
    }
    if let Err(e) = std::fs::remove_file(plist_path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("macos_remote_desktop_launch_agent_retire:{e}"));
        }
    }
    let _ = std::fs::remove_file(bootstrap_socket_path);
    Ok(true)
}

#[cfg(unix)]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn exchange_macos_bootstrap_stream_with(
    stream: tokio::net::UnixStream,
    graphical_runtime_root: &Path,
    user_runtime_root: Option<&Path>,
    worker_generation: u64,
    challenge: &str,
    owner_uid_override: Option<u32>,
    handshake_timeout: Duration,
    verifier: &dyn MacosBootstrapPeerVerifier,
    ledger: &mut MacosBootstrapLedger,
) -> Result<
    (
        MacosBootstrapVerifiedPeer,
        MacosBootstrapGrant,
        UdsCleanupGuard,
        tokio::net::UnixListener,
    ),
    String,
> {
    let (reader, writer) = stream.into_split();
    let mut buf_reader = BufReader::new(reader);
    let line = tokio::time::timeout(
        handshake_timeout,
        read_bounded_jsonl_line(&mut buf_reader, 16 * 1024),
    )
    .await
    .map_err(|_| "macos_remote_desktop_bootstrap_handshake_timeout".to_string())?
    .map_err(|e| format!("macos_bootstrap_read:{e}"))?
    .ok_or_else(|| "macos_remote_desktop_bootstrap_eof".to_string())?;
    let hello = parse_macos_bootstrap_hello(&line)?;
    let inner_stream = buf_reader.into_inner().reunite(writer).map_err(|_| {
        "macos_remote_desktop_bootstrap_stream_reunite_failed".to_string()
    })?;
    let (peer, _peer_id) = verifier.verify_bootstrap_peer(&inner_stream, &hello).await?;
    let target_owner = owner_uid_override.or(Some(peer.uid));
    if let Some(user_root) = user_runtime_root {
        ensure_macos_user_control_runtime_dir(user_root, peer.uid, target_owner)?;
    }
    let (uds_guard, sock_path, worker_listener) = create_macos_graphical_session_listener(
        graphical_runtime_root,
        peer.uid,
        peer.audit_session_id,
        target_owner,
    )?;
    let grant = ledger.issue_grant(
        &peer,
        &hello,
        peer.session_type,
        worker_generation,
        challenge,
    )?;
    if grant.socket_path != sock_path.to_string_lossy() {
        return Err("macos_remote_desktop_bootstrap_invalid_launch".to_string());
    }
    let grant_bytes = frame_jsonl_serializable(&grant, 16 * 1024)?;
    let (_r, mut grant_writer) = inner_stream.into_split();
    grant_writer
        .write_all(&grant_bytes)
        .await
        .map_err(|e| format!("macos_bootstrap_write_grant:{e}"))?;
    grant_writer
        .flush()
        .await
        .map_err(|e| format!("macos_bootstrap_flush_grant:{e}"))?;
    Ok((peer, grant, uds_guard, worker_listener))
}

#[cfg(unix)]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn exchange_macos_bootstrap_once_with(
    bootstrap_listener: tokio::net::UnixListener,
    graphical_runtime_root: &Path,
    user_runtime_root: Option<&Path>,
    worker_generation: u64,
    challenge: &str,
    owner_uid_override: Option<u32>,
    handshake_timeout: Duration,
    verifier: &dyn MacosBootstrapPeerVerifier,
    ledger: &mut MacosBootstrapLedger,
) -> Result<
    (
        MacosBootstrapVerifiedPeer,
        MacosBootstrapGrant,
        UdsCleanupGuard,
        tokio::net::UnixListener,
    ),
    String,
> {
    let (stream, _) = tokio::time::timeout(handshake_timeout, bootstrap_listener.accept())
        .await
        .map_err(|_| "macos_remote_desktop_bootstrap_handshake_timeout".to_string())?
        .map_err(|e| format!("macos_bootstrap_accept:{e}"))?;
    exchange_macos_bootstrap_stream_with(
        stream,
        graphical_runtime_root,
        user_runtime_root,
        worker_generation,
        challenge,
        owner_uid_override,
        handshake_timeout,
        verifier,
        ledger,
    )
    .await
}

#[cfg(unix)]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reconcile_macos_global_launch_agent_and_bootstrap_with(
    plist_path: &Path,
    plist_changed: bool,
    active_aqua_uid: Option<u32>,
    tracker: &MacosGlobalLaunchAgentTracker,
    runner: &dyn MacosSystemCommandRunner,
    bootstrap_listener: tokio::net::UnixListener,
    graphical_runtime_root: &Path,
    user_runtime_root: Option<&Path>,
    worker_generation: u64,
    challenge: &str,
    owner_uid_override: Option<u32>,
    resident_probe_timeout: Duration,
    handshake_timeout: Duration,
    verifier: &dyn MacosBootstrapPeerVerifier,
    ledger: &mut MacosBootstrapLedger,
) -> Result<
    (
        MacosBootstrapVerifiedPeer,
        MacosBootstrapGrant,
        UdsCleanupGuard,
        tokio::net::UnixListener,
    ),
    String,
> {
    if plist_changed {
        tracker.mark_unverified();
    }

    if let Some(aqua_uid) = active_aqua_uid.filter(|&u| u > 0) {
        if let Err(e) = ensure_macos_global_launch_agent_loaded_in_aqua_with(
            plist_path,
            plist_changed,
            aqua_uid,
            runner,
        )
        .await
        {
            tracker.mark_unverified();
            return Err(e);
        }
        let res = exchange_macos_bootstrap_once_with(
            bootstrap_listener,
            graphical_runtime_root,
            user_runtime_root,
            worker_generation,
            challenge,
            owner_uid_override,
            handshake_timeout,
            verifier,
            ledger,
        )
        .await;
        match res {
            Ok(ok) => {
                tracker.mark_verified();
                return Ok(ok);
            }
            Err(e) => {
                tracker.mark_unverified();
                return Err(e);
            }
        }
    }

    let plist_str = plist_path
        .to_str()
        .ok_or_else(|| "macos_remote_desktop_launch_agent_invalid_plist_path".to_string())?;

    if !plist_changed && tracker.is_verified() {
        let res = exchange_macos_bootstrap_once_with(
            bootstrap_listener,
            graphical_runtime_root,
            user_runtime_root,
            worker_generation,
            challenge,
            owner_uid_override,
            handshake_timeout,
            verifier,
            ledger,
        )
        .await;
        match res {
            Ok(ok) => return Ok(ok),
            Err(e) => {
                tracker.mark_unverified();
                return Err(e);
            }
        }
    }

    if !plist_changed && resident_probe_timeout > Duration::ZERO {
        match tokio::time::timeout(resident_probe_timeout, bootstrap_listener.accept()).await {
            Ok(Ok((stream, _))) => {
                let res = exchange_macos_bootstrap_stream_with(
                    stream,
                    graphical_runtime_root,
                    user_runtime_root,
                    worker_generation,
                    challenge,
                    owner_uid_override,
                    handshake_timeout,
                    verifier,
                    ledger,
                )
                .await;
                match res {
                    Ok(ok) => {
                        tracker.mark_verified();
                        return Ok(ok);
                    }
                    Err(e) => {
                        tracker.mark_unverified();
                        return Err(e);
                    }
                }
            }
            Ok(Err(e)) => {
                tracker.mark_unverified();
                return Err(format!("macos_bootstrap_accept:{e}"));
            }
            Err(_) => {
                // No already-loaded resident agent connected within the probe window.
            }
        }
    }

    if plist_changed {
        let _ = runner
            .run(MACOS_LAUNCHCTL_PATH, &["unload", "-S", "LoginWindow", plist_str])
            .await;
    }
    if let Err(e) = runner
        .run(MACOS_LAUNCHCTL_PATH, &["load", "-S", "LoginWindow", plist_str])
        .await
    {
        tracker.mark_unverified();
        return Err(format!("macos_remote_desktop_launch_agent_load_failed:{e}"));
    }

    // Legacy `launchctl load -S LoginWindow` can exit 0 on internal failures, so only the
    // authenticated bootstrap rendezvous establishes that the agent is actually loaded.
    let res = exchange_macos_bootstrap_once_with(
        bootstrap_listener,
        graphical_runtime_root,
        user_runtime_root,
        worker_generation,
        challenge,
        owner_uid_override,
        handshake_timeout,
        verifier,
        ledger,
    )
    .await;
    match res {
        Ok(ok) => {
            tracker.mark_verified();
            Ok(ok)
        }
        Err(e) => {
            tracker.mark_unverified();
            Err(e)
        }
    }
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
    frame_jsonl_serializable_impl(value, max_bytes, false)
}

fn frame_jsonl_serializable_zeroizing<T: Serialize + ?Sized>(
    value: &T,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    frame_jsonl_serializable_impl(value, max_bytes, true)
}

fn frame_jsonl_serializable_impl<T: Serialize + ?Sized>(
    value: &T,
    max_bytes: usize,
    zeroize_intermediate: bool,
) -> Result<Vec<u8>, String> {
    let mut serialized = serde_json::to_string(value).map_err(|e| format!("json_encode:{e}"))?;
    let res = {
        let bytes = serialized.as_bytes();
        if bytes.iter().any(|&b| b == b'\n' || b == b'\r' || b == b'\0') {
            Err("jsonl_control_char_forbidden".to_string())
        } else if bytes.len() + 1 > max_bytes {
            Err("jsonl_frame_too_large".to_string())
        } else {
            let mut out = Vec::with_capacity(bytes.len() + 1);
            out.extend_from_slice(bytes);
            out.push(b'\n');
            Ok(out)
        }
    };
    if zeroize_intermediate {
        // Safety: overwrites UTF-8 serialized buffer bytes with zeros in-place
        // before freeing; length stays unchanged so UTF-8 invariant holds.
        unsafe {
            zeroize_bytes(serialized.as_bytes_mut());
        }
    }
    res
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
    StoppingAfterTerminal,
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
    pub terminal_emitted: bool,
    pub initial_negotiation_deadline: Option<Instant>,
    pub initial_negotiation_completed: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct WorkerCrashInfo {
    pub pid: u32,
    pub exception_code: u64,
    pub module: String,
    pub module_offset: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct WorkerDiagInfo {
    pub event: String,
    pub session_id: Option<String>,
    pub detail: Option<String>,
    pub fields: Value,
}

#[derive(Debug, Clone)]
pub enum WorkerInboundOutcome {
    Forward(Value),
    SilentCleanup,
    Crash(WorkerCrashInfo),
    Diag(WorkerDiagInfo),
    Ignore,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct WatchdogExpired {
    pub session_id: String,
    pub worker_pid: Option<u32>,
    pub connection_generation: u64,
    pub suppress_terminal: bool,
    pub terminal: Value,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct GraceExpired {
    pub session_id: String,
    pub connection_generation: u64,
    pub terminal: Value,
}

#[derive(Debug, Clone)]
struct ConnectedLocalSession {
    public_id: String,
    label: String,
    connected_at: u64,
    mode: String,
    peer_connected: bool,
    transport_counters: HashMap<String, (u64, u64)>,
}

#[derive(Debug, Default)]
struct LocalConnectionTracker {
    connected: HashMap<String, ConnectedLocalSession>,
    rows: Vec<LocalTrafficRecord>,
    total_sent: u64,
    total_received: u64,
    next_anonymous_connection: u64,
}

impl LocalConnectionTracker {
    fn observe_status(&mut self, session_id: &str, mode: &str, peer_connected: bool) {
        if let Some(existing) = self.connected.get_mut(session_id) {
            existing.mode = mode.to_string();
            existing.peer_connected = peer_connected;
            return;
        }
        if !peer_connected {
            return;
        }
        self.next_anonymous_connection += 1;
        let mut raw_id = [0u8; 18];
        rand::thread_rng().fill_bytes(&mut raw_id);
        let public_id = URL_SAFE_NO_PAD.encode(raw_id);
        let label = format!("#{}", self.next_anonymous_connection);
        let connected_at = crate::config::now_epoch_ms();
        self.rows.insert(
            0,
            LocalTrafficRecord {
                id: public_id.clone(),
                label: label.clone(),
                connected_at,
                ended_at: None,
                bytes_sent: 0,
                bytes_received: 0,
                measured: false,
            },
        );
        while self.rows.len() > REMOTE_DESKTOP_TRAFFIC_HISTORY_LIMIT {
            if let Some(idx) = self.rows.iter().rposition(|row| row.ended_at.is_some()) {
                self.rows.remove(idx);
            } else {
                break;
            }
        }
        self.connected.insert(
            session_id.to_string(),
            ConnectedLocalSession {
                public_id,
                label,
                connected_at,
                mode: mode.to_string(),
                peer_connected: true,
                transport_counters: HashMap::new(),
            },
        );
    }

    fn observe_traffic(
        &mut self,
        session_id: &str,
        transport_id: &str,
        bytes_sent: u64,
        bytes_received: u64,
    ) {
        let Some(entry) = self.connected.get_mut(session_id) else {
            return;
        };
        let (delta_sent, delta_received) = match entry.transport_counters.get(transport_id) {
            Some(&(prev_sent, prev_received)) => (
                if bytes_sent >= prev_sent {
                    bytes_sent - prev_sent
                } else {
                    bytes_sent
                },
                if bytes_received >= prev_received {
                    bytes_received - prev_received
                } else {
                    bytes_received
                },
            ),
            None => (bytes_sent, bytes_received),
        };
        entry
            .transport_counters
            .insert(transport_id.to_string(), (bytes_sent, bytes_received));
        self.total_sent = add_traffic_bytes(self.total_sent, delta_sent);
        self.total_received = add_traffic_bytes(self.total_received, delta_received);
        if let Some(row) = self.rows.iter_mut().find(|r| r.id == entry.public_id) {
            row.bytes_sent = add_traffic_bytes(row.bytes_sent, delta_sent);
            row.bytes_received = add_traffic_bytes(row.bytes_received, delta_received);
            row.measured = true;
        }
    }

    fn end_session(&mut self, session_id: &str) {
        let Some(removed) = self.connected.remove(session_id) else {
            return;
        };
        let ended_at = crate::config::now_epoch_ms();
        if let Some(row) = self
            .rows
            .iter_mut()
            .find(|r| r.id == removed.public_id && r.ended_at.is_none())
        {
            row.ended_at = Some(ended_at);
        }
    }

    fn session_id_for_public_id(&self, public_id: &str) -> Option<String> {
        self.connected.iter().find_map(|(sid, entry)| {
            (entry.public_id == public_id).then(|| sid.clone())
        })
    }

    fn active_connections_snapshot(&self) -> Vec<LocalPanelConnection> {
        let mut active: Vec<&ConnectedLocalSession> = self
            .connected
            .values()
            .filter(|entry| entry.peer_connected)
            .collect();
        active.sort_by(|left, right| {
            left.connected_at
                .cmp(&right.connected_at)
                .then_with(|| left.label.cmp(&right.label))
        });
        active
            .into_iter()
            .map(|entry| {
                let traffic = self
                    .rows
                    .iter()
                    .find(|row| row.id == entry.public_id && row.measured)
                    .map(|row| LocalTrafficBytes {
                        bytes_sent: row.bytes_sent,
                        bytes_received: row.bytes_received,
                    });
                LocalPanelConnection {
                    id: entry.public_id.clone(),
                    label: entry.label.clone(),
                    connected_at: entry.connected_at,
                    mode: entry.mode.clone(),
                    traffic,
                }
            })
            .collect()
    }

    fn traffic_snapshot(&self) -> LocalTrafficHistory {
        LocalTrafficHistory {
            total: LocalTrafficBytes {
                bytes_sent: self.total_sent,
                bytes_received: self.total_received,
            },
            connections: self.rows.clone(),
            persistence_error: None,
        }
    }
}

const MAX_EMITTED_TERMINAL_SIDS: usize = 512;

pub struct RemoteDesktopWorkerCore {
    sessions: HashMap<String, TrackedSession>,
    emitted_terminal_sids: HashSet<String>,
    emitted_terminal_order: VecDeque<String>,
    local_tracker: LocalConnectionTracker,
    local_generation_seq: u64,
    prepare_ready_timeout: Duration,
    offer_answer_timeout: Duration,
    initial_negotiation_budget: Duration,
    disconnect_grace_timeout: Duration,
    disconnect_grace_deadline: Option<Instant>,
}

impl RemoteDesktopWorkerCore {
    pub fn new(
        prepare_ready_timeout: Duration,
        offer_answer_timeout: Duration,
        disconnect_grace_timeout: Duration,
    ) -> Self {
        let initial_negotiation_budget = if prepare_ready_timeout
            == Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS)
            && offer_answer_timeout == Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS)
        {
            Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS)
        } else {
            prepare_ready_timeout.saturating_add(offer_answer_timeout)
        };
        Self::new_with_initial_budget(
            prepare_ready_timeout,
            offer_answer_timeout,
            disconnect_grace_timeout,
            initial_negotiation_budget,
        )
    }

    pub fn new_with_initial_budget(
        prepare_ready_timeout: Duration,
        offer_answer_timeout: Duration,
        disconnect_grace_timeout: Duration,
        initial_negotiation_budget: Duration,
    ) -> Self {
        Self {
            sessions: HashMap::new(),
            emitted_terminal_sids: HashSet::new(),
            emitted_terminal_order: VecDeque::new(),
            local_tracker: LocalConnectionTracker::default(),
            local_generation_seq: 0,
            prepare_ready_timeout,
            offer_answer_timeout,
            initial_negotiation_budget,
            disconnect_grace_timeout,
            disconnect_grace_deadline: None,
        }
    }

    pub fn record_emitted_terminal_session(&mut self, session_id: &str) {
        if session_id.is_empty() || self.emitted_terminal_sids.contains(session_id) {
            return;
        }
        while self.emitted_terminal_order.len() >= MAX_EMITTED_TERMINAL_SIDS {
            if let Some(oldest) = self.emitted_terminal_order.pop_front() {
                self.emitted_terminal_sids.remove(&oldest);
            }
        }
        self.emitted_terminal_sids.insert(session_id.to_string());
        self.emitted_terminal_order.push_back(session_id.to_string());
    }

    pub fn is_terminal_emitted_session(&self, session_id: &str) -> bool {
        self.emitted_terminal_sids.contains(session_id)
    }

    pub fn clear_emitted_terminal_session(&mut self, session_id: &str) {
        if self.emitted_terminal_sids.remove(session_id) {
            self.emitted_terminal_order.retain(|s| s != session_id);
        }
    }

    #[cfg(test)]
    pub fn set_initial_negotiation_budget_for_test(&mut self, budget: Duration) {
        self.initial_negotiation_budget = budget;
    }

    pub fn active_connections_snapshot(&self) -> Vec<LocalPanelConnection> {
        self.local_tracker.active_connections_snapshot()
    }

    pub fn traffic_snapshot(&self) -> LocalTrafficHistory {
        self.local_tracker.traffic_snapshot()
    }

    pub fn find_stop_command_for_public_id(&self, public_id: &str) -> Option<(String, Value)> {
        let sid = self.local_tracker.session_id_for_public_id(public_id)?;
        let cmd = self.build_stop_command_for_session(&sid)?;
        Some((sid, cmd))
    }

    pub fn build_stop_command_for_session(&self, session_id: &str) -> Option<Value> {
        let tracked = self.sessions.get(session_id)?;
        Some(json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": tracked.request_id,
            "sessionId": tracked.session_id,
            "capability": tracked.capability,
        }))
    }

    pub fn all_stop_commands(&self) -> Vec<(String, Value)> {
        self.sessions
            .values()
            .map(|tracked| {
                (
                    tracked.session_id.clone(),
                    json!({
                        "type": REMOTE_DESKTOP_MSG_STOP,
                        "requestId": tracked.request_id,
                        "sessionId": tracked.session_id,
                        "capability": tracked.capability,
                    }),
                )
            })
            .collect()
    }

    pub fn force_remove_session(&mut self, session_id: &str) -> Option<Value> {
        self.local_tracker.end_session(session_id);
        let removed = self.sessions.remove(session_id)?;
        if self.sessions.is_empty() {
            self.disconnect_grace_deadline = None;
        }
        Some(make_terminal_message(
            &removed.request_id,
            &removed.session_id,
            &removed.capability,
            crate::remote_desktop::REMOTE_DESKTOP_TERMINAL_STOPPED_BY_CONTROLLER,
            None,
        ))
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
        self.track_command_with_received_at(cmd, connection_generation, worker_pid, now, None)
    }

    pub fn track_command_with_received_at(
        &mut self,
        cmd: &Value,
        connection_generation: u64,
        worker_pid: Option<u32>,
        now: Instant,
        prepare_received_at: Option<Instant>,
    ) -> Result<Value, &'static str> {
        validate_daemon_command(cmd)?;
        let msg_type = cmd["type"].as_str().unwrap_or("");
        let session_id = cmd["sessionId"].as_str().unwrap_or("").to_string();
        let request_id = cmd["requestId"].as_str().unwrap_or("").to_string();
        let capability = cmd["capability"].as_str().unwrap_or("").to_string();

        fn stopping_error(tracked: &TrackedSession) -> &'static str {
            if tracked.terminal_emitted {
                "session_stopping_terminal_emitted"
            } else {
                "session_stopping"
            }
        }

        match msg_type {
            REMOTE_DESKTOP_MSG_PREPARE => {
                self.clear_emitted_terminal_session(&session_id);
                let recv_at = prepare_received_at.unwrap_or(now);
                let initial_deadline = recv_at + self.initial_negotiation_budget;
                if now >= initial_deadline {
                    self.record_emitted_terminal_session(&session_id);
                    return Err("initial_negotiation_budget_exceeded");
                }
                let stage_deadline = (now + self.prepare_ready_timeout).min(initial_deadline);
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
                    stage_deadline: Some(stage_deadline),
                    worker_pid,
                    connection_generation,
                    stopping: false,
                    terminal_emitted: false,
                    initial_negotiation_deadline: Some(initial_deadline),
                    initial_negotiation_completed: false,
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
                        return Err(stopping_error(tracked));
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
                } else if self.is_terminal_emitted_session(&session_id) {
                    Err("session_stopping_terminal_emitted")
                } else {
                    Err("unknown_session")
                }
            }
            REMOTE_DESKTOP_MSG_OFFER => {
                let cap_ok_and_not_stopping = if let Some(tracked) = self.sessions.get(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    if tracked.stopping {
                        return Err(stopping_error(tracked));
                    }
                    true
                } else {
                    false
                };
                if !cap_ok_and_not_stopping {
                    return if self.is_terminal_emitted_session(&session_id) {
                        Err("session_stopping_terminal_emitted")
                    } else {
                        Err("unknown_session")
                    };
                }
                let budget_exhausted = {
                    let stop_ack_timeout = self.offer_answer_timeout.min(Duration::from_secs(2));
                    let tracked = self.sessions.get_mut(&session_id).expect("checked Some");
                    if !tracked.initial_negotiation_completed {
                        if let Some(initial_dl) = tracked.initial_negotiation_deadline {
                            if now >= initial_dl {
                                // Keep tracking the prepared session as stopping with a bounded
                                // stop-ack deadline so the bridge can send targeted STOP and the
                                // watchdog can escalate to generation cleanup if the worker stalls.
                                tracked.stopping = true;
                                tracked.terminal_emitted = true;
                                tracked.stage = WatchdogStage::StoppingAfterTerminal;
                                tracked.stage_deadline = Some(now + stop_ack_timeout);
                                true
                            } else {
                                tracked.stage = WatchdogStage::OfferPending;
                                tracked.stage_deadline =
                                    Some((now + self.offer_answer_timeout).min(initial_dl));
                                false
                            }
                        } else {
                            tracked.stage = WatchdogStage::OfferPending;
                            tracked.stage_deadline = Some(now + self.offer_answer_timeout);
                            false
                        }
                    } else {
                        tracked.stage = WatchdogStage::OfferPending;
                        tracked.stage_deadline = Some(now + self.offer_answer_timeout);
                        false
                    }
                };
                if budget_exhausted {
                    self.local_tracker.end_session(&session_id);
                    self.record_emitted_terminal_session(&session_id);
                    return Err("initial_negotiation_budget_exceeded");
                }
                Ok(cmd.clone())
            }
            REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL => {
                if let Some(tracked) = self.sessions.get_mut(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    if tracked.terminal_emitted {
                        return Err("session_stopping_terminal_emitted");
                    }
                    // Retain session tracking until the worker confirms cleanup via TERMINAL
                    // or disconnects/exits so TERMINAL replies remain authenticated and the
                    // commit fence cannot clear on enqueue alone.
                    tracked.stopping = true;
                    Ok(cmd.clone())
                } else if self.is_terminal_emitted_session(&session_id) {
                    Err("session_stopping_terminal_emitted")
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
                        return Err(stopping_error(tracked));
                    }
                    Ok(cmd.clone())
                } else if self.is_terminal_emitted_session(&session_id) {
                    Err("session_stopping_terminal_emitted")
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

        if msg_type == REMOTE_DESKTOP_WORKER_DIAG_TYPE {
            if let Some(expected) = expected_nonce {
                let Some(actual) = val.get("nonce").and_then(|v| v.as_str()) else {
                    return WorkerInboundOutcome::Ignore;
                };
                if !constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
                    return WorkerInboundOutcome::Ignore;
                }
            }
            let event = val
                .get("event")
                .and_then(|v| v.as_str())
                .map(|s| sanitize_diag_text(s, 64))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "unknown".to_string());
            let session_id = val
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_rd_id(s))
                .map(str::to_string);
            let detail = val
                .get("detail")
                .and_then(|v| v.as_str())
                .and_then(sanitize_allowlisted_terminal_detail);
            let mut safe_fields = serde_json::Map::new();
            for key in [
                "subReason",
                "wireReason",
                "source",
                "peerState",
                "iceState",
                "iceGatheringState",
                "channel",
                "state",
                "path",
                "preset",
                "desktop",
                "action",
                "fallbackState",
            ] {
                if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
                    let clean = sanitize_diag_text(s, 128);
                    if !clean.is_empty() {
                        safe_fields.insert(key.to_string(), Value::String(clean));
                    }
                }
            }
            for key in ["wasHardware", "fallbackRequested", "switchedToSoftware"] {
                if let Some(b) = val.get(key).and_then(|v| v.as_bool()) {
                    safe_fields.insert(key.to_string(), json!(b));
                }
            }
            for key in ["stallMs", "sourceFrames", "outboundBytes", "cohortEpoch"] {
                if let Some(n) = val.get(key).and_then(|v| v.as_u64()) {
                    safe_fields.insert(key.to_string(), json!(n));
                }
            }
            return WorkerInboundOutcome::Diag(WorkerDiagInfo {
                event,
                session_id,
                detail,
                fields: Value::Object(safe_fields),
            });
        }

        if msg_type == REMOTE_DESKTOP_TRAFFIC_WORKER_MSG {
            if let Ok(traffic) = validate_worker_traffic(&val) {
                if let Some(tracked) = self.sessions.get(&traffic.session_id) {
                    let gen_ok = expected_generation
                        .is_none_or(|gen_id| tracked.connection_generation == gen_id);
                    if gen_ok
                        && !tracked.terminal_emitted
                        && constant_time_eq(
                            tracked.capability.as_bytes(),
                            traffic.capability.as_bytes(),
                        )
                        && constant_time_eq(
                            tracked.request_id.as_bytes(),
                            traffic.request_id.as_bytes(),
                        )
                    {
                        self.local_tracker.observe_traffic(
                            &traffic.session_id,
                            &traffic.transport_id,
                            traffic.bytes_sent,
                            traffic.bytes_received,
                        );
                    }
                }
            }
            return WorkerInboundOutcome::Ignore;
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
        if tracked.terminal_emitted {
            if msg_type == REMOTE_DESKTOP_MSG_TERMINAL {
                self.sessions.remove(sid);
                self.local_tracker.end_session(sid);
                if self.sessions.is_empty() {
                    self.disconnect_grace_deadline = None;
                }
                return WorkerInboundOutcome::SilentCleanup;
            }
            return WorkerInboundOutcome::Ignore;
        }

        match msg_type {
            REMOTE_DESKTOP_MSG_STATUS => {
                let mode = val.get("mode").and_then(|v| v.as_str()).unwrap_or("view");
                let peer_connected = val
                    .get("peerConnected")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                self.local_tracker.observe_status(sid, mode, peer_connected);
            }
            REMOTE_DESKTOP_MSG_MODE_STATE => {
                if tracked.stage == WatchdogStage::Preparing {
                    tracked.stage = WatchdogStage::Connected;
                    tracked.stage_deadline = None;
                }
            }
            REMOTE_DESKTOP_MSG_ANSWER => {
                tracked.stage = WatchdogStage::Connected;
                tracked.stage_deadline = None;
                tracked.initial_negotiation_completed = true;
                tracked.initial_negotiation_deadline = None;
            }
            REMOTE_DESKTOP_MSG_TERMINAL => {
                let removed = self.sessions.remove(sid);
                self.local_tracker.end_session(sid);
                if self.sessions.is_empty() {
                    self.disconnect_grace_deadline = None;
                }
                if removed.is_some_and(|t| t.terminal_emitted) {
                    return WorkerInboundOutcome::SilentCleanup;
                }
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
                self.local_tracker.end_session(&sid);
                out.push(WatchdogExpired {
                    session_id: t.session_id.clone(),
                    worker_pid: t.worker_pid,
                    connection_generation: t.connection_generation,
                    suppress_terminal: t.terminal_emitted,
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

    pub fn collect_expired_disconnect_grace(&mut self, now: Instant) -> Vec<GraceExpired> {
        let Some(dl) = self.disconnect_grace_deadline else {
            return Vec::new();
        };
        if now < dl {
            return Vec::new();
        }
        self.disconnect_grace_deadline = None;
        let drained: Vec<TrackedSession> = self.sessions.drain().map(|(_, v)| v).collect();
        for t in &drained {
            self.local_tracker.end_session(&t.session_id);
        }
        drained
            .into_iter()
            .filter(|t| !t.terminal_emitted)
            .map(|t| GraceExpired {
                session_id: t.session_id.clone(),
                connection_generation: t.connection_generation,
                terminal: make_terminal_message(
                    &t.request_id,
                    &t.session_id,
                    &t.capability,
                    crate::remote_desktop::REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED,
                    None,
                ),
            })
            .collect()
    }

    #[allow(dead_code)]
    pub fn check_disconnect_grace_expired(&mut self, now: Instant) -> Vec<Value> {
        self.collect_expired_disconnect_grace(now)
            .into_iter()
            .map(|g| g.terminal)
            .collect()
    }

    pub fn fail_all_sessions(&mut self, reason: &str) -> Vec<Value> {
        let drained: Vec<TrackedSession> = self.sessions.drain().map(|(_, v)| v).collect();
        for t in &drained {
            self.local_tracker.end_session(&t.session_id);
        }
        self.disconnect_grace_deadline = None;
        drained
            .into_iter()
            .filter(|t| !t.terminal_emitted)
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
                self.local_tracker.end_session(&sid);
                if !t.terminal_emitted {
                    out.push(make_terminal_message(
                        &t.request_id,
                        &t.session_id,
                        &t.capability,
                        reason,
                        None,
                    ));
                }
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
fn lchown_unix_path(path: &Path, uid: u32) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "uds_chown_invalid_path".to_string())?;
    let rc = unsafe { libc::lchown(c_path.as_ptr(), uid as libc::uid_t, (-1i32) as libc::gid_t) };
    if rc != 0 {
        return Err(format!("uds_lchown_failed:{}", std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(unix)]
struct UnixFdGuard(libc::c_int);

#[cfg(unix)]
impl Drop for UnixFdGuard {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

#[cfg(unix)]
pub(crate) struct UdsCleanupGuard {
    runtime_dir: PathBuf,
    socket_name: Option<String>,
    dir_dev_ino: Option<(u64, u64)>,
    remove_dir: bool,
    active: bool,
}

#[cfg(unix)]
impl UdsCleanupGuard {
    fn for_shared_socket(sock_path: PathBuf) -> Self {
        let runtime_dir = sock_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        let socket_name = sock_path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned());
        Self {
            runtime_dir,
            socket_name,
            dir_dev_ino: None,
            remove_dir: false,
            active: true,
        }
    }

    fn for_exclusive_dir(runtime_dir: PathBuf, dir_dev: u64, dir_ino: u64) -> Self {
        Self {
            runtime_dir,
            socket_name: None,
            dir_dev_ino: Some((dir_dev, dir_ino)),
            remove_dir: true,
            active: true,
        }
    }

    fn set_socket_name(&mut self, name: String) {
        self.socket_name = Some(name);
    }

    pub(crate) fn cleanup_now(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let Some((expected_dev, expected_ino)) = self.dir_dev_ino else {
            if let Some(ref sock_name) = self.socket_name {
                let sock_path = self.runtime_dir.join(sock_name);
                if let Ok(meta) = std::fs::symlink_metadata(&sock_path) {
                    if !meta.file_type().is_symlink() {
                        let _ = std::fs::remove_file(&sock_path);
                    }
                }
            }
            return;
        };

        let Ok(c_dir) = CString::new(self.runtime_dir.as_os_str().as_bytes()) else {
            return;
        };
        let fd = unsafe {
            libc::open(
                c_dir.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return;
        }
        let dir_fd = UnixFdGuard(fd);
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(dir_fd.0, &mut st) } != 0 {
            return;
        }
        if (st.st_dev as u64, st.st_ino as u64) != (expected_dev, expected_ino) {
            return;
        }
        if let Some(ref sock_name) = self.socket_name {
            if let Ok(c_sock) = CString::new(sock_name.as_bytes()) {
                unsafe {
                    libc::unlinkat(dir_fd.0, c_sock.as_ptr(), 0);
                }
            }
        }
        drop(dir_fd);

        if self.remove_dir {
            if let (Some(parent), Some(base_name)) =
                (self.runtime_dir.parent(), self.runtime_dir.file_name())
            {
                if let (Ok(c_parent), Ok(c_base)) = (
                    CString::new(parent.as_os_str().as_bytes()),
                    CString::new(base_name.as_bytes()),
                ) {
                    let pfd = unsafe {
                        libc::open(
                            c_parent.as_ptr(),
                            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                        )
                    };
                    if pfd >= 0 {
                        let parent_fd = UnixFdGuard(pfd);
                        let mut child_st: libc::stat = unsafe { std::mem::zeroed() };
                        if unsafe {
                            libc::fstatat(
                                parent_fd.0,
                                c_base.as_ptr(),
                                &mut child_st,
                                libc::AT_SYMLINK_NOFOLLOW,
                            )
                        } == 0
                            && (child_st.st_dev as u64, child_st.st_ino as u64)
                                == (expected_dev, expected_ino)
                        {
                            unsafe {
                                libc::unlinkat(
                                    parent_fd.0,
                                    c_base.as_ptr(),
                                    libc::AT_REMOVEDIR,
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(unix)]
impl Drop for UdsCleanupGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

#[cfg(unix)]
fn validate_uds_name_and_bound(runtime_dir: &Path, socket_name: &str) -> Result<PathBuf, String> {
    if runtime_dir.as_os_str().is_empty()
        || socket_name.is_empty()
        || socket_name.contains('/')
        || socket_name.contains('\0')
    {
        return Err("invalid_uds_path".to_string());
    }
    let sock_path = runtime_dir.join(socket_name);
    if sock_path.to_string_lossy().len() > MACOS_UNIX_SOCKET_PATH_MAX_BYTES {
        return Err("uds_socket_path_too_long".to_string());
    }
    Ok(sock_path)
}

#[cfg(unix)]
fn bind_and_secure_uds_socket(
    sock_path: &Path,
    lchown_uid: Option<u32>,
) -> Result<tokio::net::UnixListener, String> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    let listener =
        tokio::net::UnixListener::bind(sock_path).map_err(|e| format!("uds_bind:{e}"))?;
    let meta = std::fs::symlink_metadata(sock_path).map_err(|e| format!("uds_stat_sock:{e}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
        return Err("uds_socket_symlink_refused".to_string());
    }
    std::fs::set_permissions(sock_path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("uds_chmod_sock:{e}"))?;
    if let Some(target_uid) = lchown_uid {
        lchown_unix_path(sock_path, target_uid)?;
    }
    Ok(listener)
}

#[cfg(unix)]
pub fn create_secure_uds_listener(
    runtime_dir: &Path,
    socket_name: &str,
) -> Result<(PathBuf, tokio::net::UnixListener), String> {
    use std::os::unix::fs::PermissionsExt;

    let sock_path = validate_uds_name_and_bound(runtime_dir, socket_name)?;
    if crate::remote_desktop::is_symlink_path(runtime_dir) {
        return Err("uds_runtime_dir_symlink_refused".to_string());
    }
    if let Some(parent) = runtime_dir.parent() {
        if crate::remote_desktop::has_symlink_component_from(parent, runtime_dir) {
            return Err("uds_parent_symlink_refused".to_string());
        }
    }
    std::fs::create_dir_all(runtime_dir).map_err(|e| format!("uds_mkdir:{e}"))?;
    if crate::remote_desktop::is_symlink_path(runtime_dir) {
        return Err("uds_runtime_dir_symlink_refused".to_string());
    }
    std::fs::set_permissions(runtime_dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("uds_chmod_dir:{e}"))?;

    if let Ok(meta) = std::fs::symlink_metadata(&sock_path) {
        if meta.file_type().is_symlink() {
            return Err("uds_socket_symlink_refused".to_string());
        }
        std::fs::remove_file(&sock_path).map_err(|e| format!("uds_remove_stale:{e}"))?;
    }

    let listener = bind_and_secure_uds_socket(&sock_path, None)?;
    Ok((sock_path, listener))
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn create_exclusive_uds_listener(
    runtime_dir: &Path,
    socket_name: &str,
    owner_uid: Option<u32>,
) -> Result<(UdsCleanupGuard, PathBuf, tokio::net::UnixListener), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::DirBuilderExt;

    let sock_path = validate_uds_name_and_bound(runtime_dir, socket_name)?;
    if crate::remote_desktop::is_symlink_path(runtime_dir) {
        return Err("uds_runtime_dir_symlink_refused".to_string());
    }
    if let Some(parent) = runtime_dir.parent() {
        if crate::remote_desktop::is_symlink_path(parent)
            || crate::remote_desktop::has_symlink_component_from(parent, runtime_dir)
        {
            return Err("uds_parent_symlink_refused".to_string());
        }
    }
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(runtime_dir)
        .map_err(|e| format!("uds_mkdir_exclusive:{e}"))?;

    let c_dir = CString::new(runtime_dir.as_os_str().as_bytes())
        .map_err(|_| "invalid_uds_path".to_string())?;
    let fd = unsafe {
        libc::open(
            c_dir.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )
    };
    if fd < 0 {
        let _ = std::fs::remove_dir(runtime_dir);
        return Err(format!("uds_open_dir:{}", std::io::Error::last_os_error()));
    }
    let dir_fd = UnixFdGuard(fd);
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(dir_fd.0, &mut st) } != 0 {
        let _ = std::fs::remove_dir(runtime_dir);
        return Err(format!("uds_fstat_dir:{}", std::io::Error::last_os_error()));
    }
    let euid = unsafe { libc::geteuid() };
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR || st.st_uid != euid {
        let _ = std::fs::remove_dir(runtime_dir);
        return Err("uds_runtime_dir_wrong_owner".to_string());
    }
    let mut guard =
        UdsCleanupGuard::for_exclusive_dir(runtime_dir.to_path_buf(), st.st_dev as u64, st.st_ino as u64);

    if unsafe { libc::fchmod(dir_fd.0, 0o700) } != 0 {
        return Err(format!("uds_fchmod_dir:{}", std::io::Error::last_os_error()));
    }

    let lchown_uid = owner_uid.filter(|&uid| uid != euid);
    // Bind, chmod, and lchown the socket while `runtime_dir` is still exclusively
    // `euid`-owned (`0o700`), then transfer directory ownership via `fchown` last.
    guard.set_socket_name(socket_name.to_string());
    let listener = bind_and_secure_uds_socket(&sock_path, lchown_uid)?;
    if let Some(target_uid) = lchown_uid {
        if unsafe {
            libc::fchown(
                dir_fd.0,
                target_uid as libc::uid_t,
                (-1i32) as libc::gid_t,
            )
        } != 0
        {
            return Err(format!(
                "uds_fchown_dir:{}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok((guard, sock_path, listener))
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
        audit_session_id: Option<u32>,
        pid_version: Option<u32>,
        session_type: MacosGraphicalSessionType,
        expected_generation: Option<u64>,
        expected_challenge: Option<String>,
        send_authenticated: bool,
        require_graphical_readiness: bool,
        unlock_dir: Option<PathBuf>,
    },
}

type RuntimeSessionCheckFn = Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>;
type RuntimeRevokeFn = Arc<dyn Fn() + Send + Sync>;

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedUnixProcessIdentity {
    pub pid: u32,
    pub uid: u32,
    #[cfg(target_os = "macos")]
    pub start_tvsec: u64,
    #[cfg(target_os = "macos")]
    pub start_tvusec: u64,
    #[cfg(target_os = "macos")]
    pub audit_session_id: Option<u32>,
    #[cfg(target_os = "macos")]
    pub pid_version: Option<u32>,
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessProbeState {
    AliveSameIdentity,
    GoneOrIdentityChanged,
    Unverifiable,
}

pub type WorkerTerminateFn = Arc<dyn Fn(bool) + Send + Sync>;
#[cfg(test)]
pub type WorkerAsyncTerminateFn = Arc<dyn Fn(bool) -> BoxFuture<'static, ()> + Send + Sync>;

#[derive(Clone)]
pub struct WorkerSessionHandle {
    outbound_tx: Arc<StdMutex<Option<mpsc::UnboundedSender<Value>>>>,
    pub worker_pid: Option<u32>,
    #[cfg(unix)]
    pub worker_identity: Option<VerifiedUnixProcessIdentity>,
    pub connection_generation: u64,
    closed: Arc<StdMutex<bool>>,
    closed_rx: watch::Receiver<bool>,
    exit_rx: Option<watch::Receiver<bool>>,
    session_check: Option<RuntimeSessionCheckFn>,
    revoke_action: Option<RuntimeRevokeFn>,
    terminate_action: Option<WorkerTerminateFn>,
    #[cfg(test)]
    async_terminate_action: Option<WorkerAsyncTerminateFn>,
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

    pub fn terminate_action(&self) -> Option<WorkerTerminateFn> {
        self.terminate_action.clone()
    }

    #[cfg(test)]
    pub fn async_terminate_action(&self) -> Option<WorkerAsyncTerminateFn> {
        self.async_terminate_action.clone()
    }

    #[cfg(test)]
    pub fn set_terminate_action_for_test(&mut self, action: WorkerTerminateFn) {
        self.terminate_action = Some(action);
    }

    #[cfg(test)]
    pub fn set_async_terminate_action_for_test(&mut self, action: WorkerAsyncTerminateFn) {
        self.async_terminate_action = Some(action);
    }

    pub fn from_in_process(
        outbound_tx: mpsc::UnboundedSender<Value>,
        connection_generation: u64,
        closed: Arc<StdMutex<bool>>,
        closed_rx: watch::Receiver<bool>,
        exit_rx: Option<watch::Receiver<bool>>,
        terminate_action: Option<WorkerTerminateFn>,
    ) -> Self {
        Self {
            outbound_tx: Arc::new(StdMutex::new(Some(outbound_tx))),
            worker_pid: None,
            #[cfg(unix)]
            worker_identity: None,
            connection_generation,
            closed,
            closed_rx,
            exit_rx,
            session_check: None,
            revoke_action: None,
            terminate_action,
            #[cfg(test)]
            async_terminate_action: None,
        }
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
            #[cfg(unix)]
            worker_identity: None,
            connection_generation,
            closed,
            closed_rx,
            exit_rx,
            session_check: None,
            revoke_action: None,
            terminate_action: None,
            async_terminate_action: None,
        }
    }
}

#[derive(Debug)]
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
    secret: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinuxUnlockReplyEnvelope {
    #[serde(rename = "type")]
    msg_type: &'static str,
    request_id: u64,
    configured: bool,
    secret: String,
}

fn validate_linux_unlock_request(env: &Value) -> Result<(u64, bool), &'static str> {
    let obj = env.as_object().ok_or("invalid_unlock_request")?;
    if !has_exact_json_keys(obj, &["type", "requestId", "reveal"]) {
        return Err("invalid_unlock_keys");
    }
    if obj["type"].as_str() != Some(LINUX_IPC_MSG_UNLOCK_REQUEST) {
        return Err("invalid_unlock_type");
    }
    let rid = is_valid_ipc_safe_int(&obj["requestId"]).ok_or("invalid_unlock_request_id")?;
    let reveal = obj["reveal"].as_bool().ok_or("invalid_unlock_reveal")?;
    Ok((rid, reveal))
}

pub(crate) fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

pub fn is_acceptable_macos_unlock_secret(secret: &str) -> bool {
    !secret.is_empty() && !secret.contains('\0') && secret.len() <= MACOS_UNLOCK_SECRET_MAX_BYTES
}

#[cfg(unix)]
fn open_trusted_unlock_dir(unlock_dir: &Path, expected_uid: u32) -> Option<UnixFdGuard> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    let meta = std::fs::symlink_metadata(unlock_dir).ok()?;
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != expected_uid
        || (meta.mode() & 0o077) != 0
    {
        return None;
    }
    let c_dir = CString::new(unlock_dir.as_os_str().as_bytes()).ok()?;
    let dir_fd = unsafe {
        libc::open(
            c_dir.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )
    };
    if dir_fd < 0 {
        return None;
    }
    let guard = UnixFdGuard(dir_fd);
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(guard.0, &mut st) } != 0 {
        return None;
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR
        || st.st_uid != expected_uid
        || (st.st_mode & 0o077) != 0
    {
        return None;
    }
    Some(guard)
}

#[cfg(unix)]
pub(crate) fn read_macos_unlock_secret_bytes(unlock_dir: &Path) -> Option<ZeroizingSecretBytes> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::FromRawFd;

    let euid = unsafe { libc::geteuid() };
    let dir_fd = open_trusted_unlock_dir(unlock_dir, euid)?;
    let secret_path = unlock_dir.join(MACOS_UNLOCK_SECRET_FILE);
    let f_meta = std::fs::symlink_metadata(&secret_path).ok()?;
    if f_meta.file_type().is_symlink()
        || !f_meta.is_file()
        || f_meta.uid() != euid
        || (f_meta.mode() & 0o077) != 0
    {
        return None;
    }
    let c_name = CString::new(MACOS_UNLOCK_SECRET_FILE).ok()?;
    let file_fd = unsafe {
        libc::openat(
            dir_fd.0,
            c_name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW,
        )
    };
    if file_fd < 0 {
        return None;
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(file_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(file_fd, &mut st) } != 0 {
        return None;
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || st.st_uid != euid
        || (st.st_mode & 0o077) != 0
        || st.st_size <= 0
        || st.st_size > MACOS_UNLOCK_SECRET_MAX_BYTES as libc::off_t
    {
        return None;
    }
    let mut raw = Vec::with_capacity((st.st_size as usize).min(MACOS_UNLOCK_SECRET_MAX_BYTES) + 1);
    if (&mut file)
        .take((MACOS_UNLOCK_SECRET_MAX_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        zeroize_bytes(&mut raw);
        return None;
    }
    if raw.is_empty() || raw.len() > MACOS_UNLOCK_SECRET_MAX_BYTES {
        zeroize_bytes(&mut raw);
        return None;
    }
    let valid = std::str::from_utf8(&raw)
        .ok()
        .is_some_and(is_acceptable_macos_unlock_secret);
    if !valid {
        zeroize_bytes(&mut raw);
        return None;
    }
    Some(ZeroizingSecretBytes::new(raw))
}

#[cfg(unix)]
pub fn read_macos_unlock_secret(unlock_dir: &Path, reveal: bool) -> (bool, String) {
    let Some(raw) = read_macos_unlock_secret_bytes(unlock_dir) else {
        return (false, String::new());
    };
    if reveal {
        (true, URL_SAFE_NO_PAD.encode(raw.as_bytes()))
    } else {
        (true, String::new())
    }
}

#[cfg(not(unix))]
pub fn read_macos_unlock_secret(_unlock_dir: &Path, _reveal: bool) -> (bool, String) {
    (false, String::new())
}

#[cfg(unix)]
pub fn store_macos_unlock_secret(unlock_dir: &Path, secret: &str) -> bool {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    if !is_acceptable_macos_unlock_secret(secret) {
        return false;
    }
    if let Ok(meta) = std::fs::symlink_metadata(unlock_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return false;
        }
    }
    if std::fs::create_dir_all(unlock_dir).is_err() {
        return false;
    }
    if std::fs::set_permissions(unlock_dir, std::fs::Permissions::from_mode(0o700)).is_err() {
        return false;
    }
    let euid = unsafe { libc::geteuid() };
    if open_trusted_unlock_dir(unlock_dir, euid).is_none() {
        return false;
    }
    let secret_path = unlock_dir.join(MACOS_UNLOCK_SECRET_FILE);
    if let Ok(meta) = std::fs::symlink_metadata(&secret_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return false;
        }
    }
    let tmp_name = format!(
        "{MACOS_UNLOCK_SECRET_FILE}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = unlock_dir.join(tmp_name);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW);
    let write_res = (|| -> Result<(), ()> {
        let mut f = opts.open(&tmp_path).map_err(|_| ())?;
        f.write_all(secret.as_bytes()).map_err(|_| ())?;
        f.sync_all().map_err(|_| ())?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    if std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600)).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    if std::fs::rename(&tmp_path, &secret_path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    read_macos_unlock_secret(unlock_dir, false).0
}

#[cfg(not(unix))]
pub fn store_macos_unlock_secret(_unlock_dir: &Path, _secret: &str) -> bool {
    false
}

#[cfg(unix)]
pub fn clear_macos_unlock_secret(unlock_dir: &Path) -> bool {
    let secret_path = unlock_dir.join(MACOS_UNLOCK_SECRET_FILE);
    match std::fs::remove_file(&secret_path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

#[cfg(not(unix))]
pub fn clear_macos_unlock_secret(_unlock_dir: &Path) -> bool {
    false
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

fn is_valid_ipc_safe_int(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|&n| n >= 1 && n <= MACOS_IPC_MAX_SAFE_INT)
}

fn has_exact_json_keys(obj: &serde_json::Map<String, Value>, expected: &[&str]) -> bool {
    obj.len() == expected.len() && expected.iter().all(|k| obj.contains_key(*k))
}

fn validate_macos_worker_message_envelope<'a>(
    env: &'a Value,
    expected_gen: u64,
) -> Result<&'a Value, &'static str> {
    let obj = env.as_object().ok_or("invalid_worker_message")?;
    if !has_exact_json_keys(obj, &["type", "ipcVersion", "workerGeneration", "message"]) {
        return Err("invalid_worker_message_keys");
    }
    if obj["type"].as_str() != Some(MACOS_IPC_MSG_WORKER_MESSAGE)
        || obj["ipcVersion"].as_u64() != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        || is_valid_ipc_safe_int(&obj["workerGeneration"]) != Some(expected_gen)
    {
        return Err("invalid_worker_message_header");
    }
    let inner = &obj["message"];
    if !inner.is_object() {
        return Err("invalid_worker_message_payload");
    }
    Ok(inner)
}

fn validate_macos_virtual_display_request(
    env: &Value,
    expected_gen: u64,
) -> Result<u64, &'static str> {
    let obj = env.as_object().ok_or("invalid_virtual_display_request")?;
    if !has_exact_json_keys(
        obj,
        &["type", "ipcVersion", "workerGeneration", "requestId", "request"],
    ) {
        return Err("invalid_virtual_display_keys");
    }
    if obj["type"].as_str() != Some(MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST)
        || obj["ipcVersion"].as_u64() != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        || is_valid_ipc_safe_int(&obj["workerGeneration"]) != Some(expected_gen)
    {
        return Err("invalid_virtual_display_header");
    }
    let rid = is_valid_ipc_safe_int(&obj["requestId"]).ok_or("invalid_virtual_display_rid")?;
    if !obj["request"].is_object() {
        return Err("invalid_virtual_display_body");
    }
    Ok(rid)
}

pub fn validate_macos_unlock_request(
    env: &Value,
    expected_gen: u64,
) -> Result<(u64, bool), &'static str> {
    let obj = env.as_object().ok_or("invalid_unlock_request")?;
    if !has_exact_json_keys(
        obj,
        &["type", "ipcVersion", "workerGeneration", "requestId", "reveal"],
    ) {
        return Err("invalid_unlock_keys");
    }
    if obj["type"].as_str() != Some(MACOS_IPC_MSG_UNLOCK_REQUEST)
        || obj["ipcVersion"].as_u64() != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        || is_valid_ipc_safe_int(&obj["workerGeneration"]) != Some(expected_gen)
    {
        return Err("invalid_unlock_header");
    }
    let rid = is_valid_ipc_safe_int(&obj["requestId"]).ok_or("invalid_unlock_request_id")?;
    let reveal = obj["reveal"].as_bool().ok_or("invalid_unlock_reveal")?;
    Ok((rid, reveal))
}

fn validate_macos_privacy_request(
    env: &Value,
    expected_gen: u64,
) -> Result<(u64, bool), &'static str> {
    let obj = env.as_object().ok_or("invalid_privacy_request")?;
    if !has_exact_json_keys(
        obj,
        &["type", "ipcVersion", "workerGeneration", "requestId", "shield"],
    ) {
        return Err("invalid_privacy_keys");
    }
    if obj["type"].as_str() != Some(MACOS_IPC_MSG_PRIVACY_REQUEST)
        || obj["ipcVersion"].as_u64() != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        || is_valid_ipc_safe_int(&obj["workerGeneration"]) != Some(expected_gen)
    {
        return Err("invalid_privacy_header");
    }
    let rid = is_valid_ipc_safe_int(&obj["requestId"]).ok_or("invalid_privacy_request_id")?;
    let shield = obj["shield"].as_bool().ok_or("invalid_privacy_shield")?;
    Ok((rid, shield))
}

#[allow(dead_code)]
fn validate_macos_graphical_readiness_frame(
    line: &str,
    expected_gen: u64,
    expected_uid: u32,
    expected_asid: u32,
    expected_pid_version: u32,
    expected_session_type: MacosGraphicalSessionType,
    expected_challenge: &str,
) -> Result<(), String> {
    let v: Value = serde_json::from_str(line)
        .map_err(|_| "macos_graphical_readiness_invalid_json".to_string())?;
    let obj = v
        .as_object()
        .ok_or_else(|| "macos_graphical_readiness_bad_frame".to_string())?;
    if obj.get("type").and_then(|x| x.as_str()) != Some(MACOS_IPC_MSG_GRAPHICAL_READINESS)
        || obj.get("ipcVersion").and_then(|x| x.as_u64()) != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        || obj.get("workerGeneration").and_then(|x| x.as_u64()) != Some(expected_gen)
        || obj.get("uid").and_then(|x| x.as_u64()) != Some(u64::from(expected_uid))
        || obj.get("auditSessionId").and_then(|x| x.as_u64()) != Some(u64::from(expected_asid))
        || obj.get("pidVersion").and_then(|x| x.as_u64()) != Some(u64::from(expected_pid_version))
        || obj.get("sessionType").and_then(|x| x.as_str()) != Some(expected_session_type.as_str())
    {
        return Err("macos_graphical_readiness_binding_mismatch".to_string());
    }
    let chal = obj
        .get("launchChallenge")
        .and_then(|x| x.as_str())
        .ok_or_else(|| "macos_graphical_readiness_binding_mismatch".to_string())?;
    if !constant_time_eq(chal.as_bytes(), expected_challenge.as_bytes()) {
        return Err("macos_graphical_readiness_binding_mismatch".to_string());
    }
    if obj.get("capture").and_then(|x| x.as_bool()) != Some(true)
        || obj.get("encoder").and_then(|x| x.as_bool()) != Some(true)
        || obj.get("input").and_then(|x| x.as_bool()) != Some(true)
        || obj.get("clipboard").and_then(|x| x.as_bool()) != Some(false)
        || obj.get("disclosure").and_then(|x| x.as_bool()) != Some(true)
        || obj.get("graphicalSession").and_then(|x| x.as_bool()) != Some(true)
        || !obj.get("display").is_some_and(|x| x.is_boolean())
        || !obj.get("cleanupReachable").is_some_and(|x| x.is_boolean())
    {
        return Err("macos_graphical_readiness_incomplete_profile".to_string());
    }
    Ok(())
}

struct MacosHandshakeResult {
    pid: Option<u32>,
    worker_generation: u64,
    uid: u32,
    audit_session_id: Option<u32>,
    pid_version: Option<u32>,
    session_type: MacosGraphicalSessionType,
    challenge: String,
    require_graphical_readiness: bool,
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
async fn pump_framed_stream<R, W>(
    reader: R,
    mut writer: W,
    mode: IpcMode,
    peer_asid: Option<u32>,
    peer_pid_version: Option<u32>,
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

    let handshake_res: Result<MacosHandshakeResult, String> = match &mode {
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
                        Ok(pid) => Ok(MacosHandshakeResult {
                            pid: Some(pid),
                            worker_generation: 0,
                            uid: 0,
                            audit_session_id: None,
                            pid_version: None,
                            session_type: MacosGraphicalSessionType::Aqua,
                            challenge: String::new(),
                            require_graphical_readiness: false,
                        }),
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
            audit_session_id,
            pid_version,
            session_type,
            expected_generation,
            ref expected_challenge,
            send_authenticated,
            require_graphical_readiness,
            ..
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
                            let hello_uid_ok = v
                                .get("uid")
                                .is_none_or(|x| x.as_u64() == Some(u64::from(*uid)));
                            let hello_session_ok = v
                                .get("sessionType")
                                .is_none_or(|x| x.as_str() == Some(session_type.as_str()));
                            let expected_asid_for_hello = peer_asid.or(*audit_session_id);
                            let hello_asid_ok = v.get("auditSessionId").is_none_or(|x| {
                                expected_asid_for_hello.is_some_and(|exp| x.as_u64() == Some(u64::from(exp)))
                            });
                            match (worker_gen, challenge) {
                                (Some(gen_id), Some(chal))
                                    if hello_uid_ok
                                        && hello_session_ok
                                        && hello_asid_ok
                                        && expected_generation.is_none_or(|exp| exp == gen_id)
                                        && expected_challenge
                                            .as_deref()
                                            .is_none_or(|exp| {
                                                constant_time_eq(exp.as_bytes(), chal.as_bytes())
                                            }) =>
                                {
                                    if !send_authenticated {
                                        Ok(MacosHandshakeResult {
                                            pid: None,
                                            worker_generation: gen_id,
                                            uid: *uid,
                                            audit_session_id: peer_asid.or(*audit_session_id),
                                            pid_version: peer_pid_version.or(*pid_version),
                                            session_type: *session_type,
                                            challenge: chal.to_string(),
                                            require_graphical_readiness: false,
                                        })
                                    } else {
                                        #[cfg(target_os = "macos")]
                                        let resolved_asid_opt = peer_asid
                                            .filter(|&v| v > 0)
                                            .or_else(|| audit_session_id.filter(|&v| v > 0));
                                        #[cfg(not(target_os = "macos"))]
                                        let resolved_asid_opt =
                                            peer_asid.or(*audit_session_id).or(Some(1)).filter(|&v| v > 0);

                                        #[cfg(target_os = "macos")]
                                        let resolved_pv_opt = peer_pid_version
                                            .filter(|&v| v > 0)
                                            .or_else(|| pid_version.filter(|&v| v > 0));
                                        #[cfg(not(target_os = "macos"))]
                                        let resolved_pv_opt =
                                            peer_pid_version.or(*pid_version).or(Some(1)).filter(|&v| v > 0);

                                        match (resolved_asid_opt, resolved_pv_opt) {
                                            (None, _) => {
                                                Err("macos_peer_audit_session_unavailable".to_string())
                                            }
                                            (_, None) => {
                                                Err("macos_peer_pid_version_unavailable".to_string())
                                            }
                                            (Some(resolved_asid), Some(resolved_pid_version)) => {
                                                let auth = MacosAuthenticatedEnvelope {
                                                    msg_type: MACOS_IPC_MSG_AUTHENTICATED,
                                                    ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                                    worker_generation: gen_id,
                                                    uid: *uid,
                                                    audit_session_id: resolved_asid,
                                                    pid_version: resolved_pid_version,
                                                    session_type: session_type.as_str(),
                                                    launch_challenge: chal,
                                                };
                                                match frame_jsonl_serializable(&auth, max_frame_bytes) {
                                                    Ok(bytes) => {
                                                        if writer.write_all(&bytes).await.is_err()
                                                            || writer.flush().await.is_err()
                                                        {
                                                            Err("macos_auth_write_failed".to_string())
                                                        } else {
                                                            // Return handle immediately so bridge can send first PREPARE;
                                                            // native LoginWindow emits graphical_readiness during PREPARE.
                                                            Ok(MacosHandshakeResult {
                                                                pid: None,
                                                                worker_generation: gen_id,
                                                                uid: *uid,
                                                                audit_session_id: Some(resolved_asid),
                                                                pid_version: Some(resolved_pid_version),
                                                                session_type: *session_type,
                                                                challenge: chal.to_string(),
                                                                require_graphical_readiness:
                                                                    *require_graphical_readiness,
                                                            })
                                                        }
                                                    }
                                                    Err(e) => Err(e),
                                                }
                                            }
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

    let hs = match handshake_res {
        Ok(state) => {
            let _ = on_ready.send(Ok(state.pid));
            state
        }
        Err(err) => {
            *closed_flag.lock().unwrap() = true;
            let _ = closed_tx.send(true);
            let _ = on_ready.send(Err(err.clone()));
            let _ = event_tx.send(WorkerEvent::Disconnected(err));
            return;
        }
    };
    let macos_gen = hs.worker_generation;
    let mut graphical_readiness_accepted = !hs.require_graphical_readiness;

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
                                    *closed_flag.lock().unwrap() = true;
                                    let _ = closed_tx.send(true);
                                    let _ = event_tx.send(WorkerEvent::Disconnected(
                                        "ipc_invalid_frame".to_string(),
                                    ));
                                    break;
                                };
                                let t = env.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                if t == MACOS_IPC_MSG_GRAPHICAL_READINESS {
                                    if !hs.require_graphical_readiness {
                                        *closed_flag.lock().unwrap() = true;
                                        let _ = closed_tx.send(true);
                                        let _ = event_tx.send(WorkerEvent::Disconnected(
                                            "ipc_invalid_frame".to_string(),
                                        ));
                                        break;
                                    }
                                    let (Some(exp_asid), Some(exp_pv)) =
                                        (hs.audit_session_id, hs.pid_version)
                                    else {
                                        *closed_flag.lock().unwrap() = true;
                                        let _ = closed_tx.send(true);
                                        let _ = event_tx.send(WorkerEvent::Disconnected(
                                            "ipc_invalid_frame".to_string(),
                                        ));
                                        break;
                                    };
                                    if validate_macos_graphical_readiness_frame(
                                        &line,
                                        macos_gen,
                                        hs.uid,
                                        exp_asid,
                                        exp_pv,
                                        hs.session_type,
                                        &hs.challenge,
                                    )
                                    .is_err()
                                    {
                                        *closed_flag.lock().unwrap() = true;
                                        let _ = closed_tx.send(true);
                                        let _ = event_tx.send(WorkerEvent::Disconnected(
                                            "ipc_invalid_frame".to_string(),
                                        ));
                                        break;
                                    }
                                    graphical_readiness_accepted = true;
                                    continue;
                                }
                                if !graphical_readiness_accepted {
                                    *closed_flag.lock().unwrap() = true;
                                    let _ = closed_tx.send(true);
                                    let _ = event_tx.send(WorkerEvent::Disconnected(
                                        "ipc_invalid_frame".to_string(),
                                    ));
                                    break;
                                }
                                match t {
                                    MACOS_IPC_MSG_WORKER_MESSAGE => {
                                        let Ok(inner) =
                                            validate_macos_worker_message_envelope(&env, macos_gen)
                                        else {
                                            *closed_flag.lock().unwrap() = true;
                                            let _ = closed_tx.send(true);
                                            let _ = event_tx.send(WorkerEvent::Disconnected(
                                                "ipc_invalid_frame".to_string(),
                                            ));
                                            break;
                                        };
                                        if let Ok(inner_txt) = serde_json::to_string(inner) {
                                            let _ = event_tx.send(WorkerEvent::Line(inner_txt));
                                        }
                                    }
                                    MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST => {
                                        let Ok(rid) =
                                            validate_macos_virtual_display_request(&env, macos_gen)
                                        else {
                                            *closed_flag.lock().unwrap() = true;
                                            let _ = closed_tx.send(true);
                                            let _ = event_tx.send(WorkerEvent::Disconnected(
                                                "ipc_invalid_frame".to_string(),
                                            ));
                                            break;
                                        };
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
                                        let Ok((rid, reveal)) =
                                            validate_macos_unlock_request(&env, macos_gen)
                                        else {
                                            *closed_flag.lock().unwrap() = true;
                                            let _ = closed_tx.send(true);
                                            let _ = event_tx.send(WorkerEvent::Disconnected(
                                                "ipc_invalid_frame".to_string(),
                                            ));
                                            break;
                                        };
                                        let unlock_dir_ref = match &mode {
                                            IpcMode::MacosEnvelope { unlock_dir, .. } => unlock_dir.as_deref(),
                                            IpcMode::RawWorkerJsonl { .. } => None,
                                        };
                                        let (configured, secret) = match unlock_dir_ref {
                                            Some(dir) => read_macos_unlock_secret(dir, reveal),
                                            None => (false, String::new()),
                                        };
                                        let mut reply = MacosUnlockReplyEnvelope {
                                            msg_type: MACOS_IPC_MSG_UNLOCK_REPLY,
                                            ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                            worker_generation: macos_gen,
                                            request_id: rid,
                                            configured,
                                            secret,
                                        };
                                        let framed = frame_jsonl_serializable(&reply, max_frame_bytes);
                                        // Safety: overwrites UTF-8 secret buffer bytes with zeros in-place
                                        // before freeing; length stays unchanged so UTF-8 invariant holds.
                                        unsafe {
                                            zeroize_bytes(reply.secret.as_bytes_mut());
                                        }
                                        if let Ok(mut bytes) = framed {
                                            let _ = writer.write_all(&bytes).await;
                                            let _ = writer.flush().await;
                                            zeroize_bytes(&mut bytes);
                                        }
                                    }
                                    MACOS_IPC_MSG_PRIVACY_REQUEST => {
                                        let Ok((rid, shield)) =
                                            validate_macos_privacy_request(&env, macos_gen)
                                        else {
                                            *closed_flag.lock().unwrap() = true;
                                            let _ = closed_tx.send(true);
                                            let _ = event_tx.send(WorkerEvent::Disconnected(
                                                "ipc_invalid_frame".to_string(),
                                            ));
                                            break;
                                        };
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
                                    _ => {
                                        *closed_flag.lock().unwrap() = true;
                                        let _ = closed_tx.send(true);
                                        let _ = event_tx.send(WorkerEvent::Disconnected(
                                            "ipc_invalid_frame".to_string(),
                                        ));
                                        break;
                                    }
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

#[cfg(unix)]
pub(crate) fn probe_verified_unix_process(
    identity: &VerifiedUnixProcessIdentity,
) -> ProcessProbeState {
    if identity.pid == 0 {
        return ProcessProbeState::Unverifiable;
    }
    #[cfg(target_os = "macos")]
    {
        let mut pbsd: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let rc = unsafe {
            libc::proc_pidinfo(
                identity.pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut pbsd as *mut libc::proc_bsdinfo as *mut libc::c_void,
                size,
            )
        };
        if rc <= 0 {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if err == libc::ESRCH {
                return ProcessProbeState::GoneOrIdentityChanged;
            }
            let krc = unsafe { libc::kill(identity.pid as libc::pid_t, 0) };
            let kerr = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            return if krc != 0 && kerr == libc::ESRCH {
                ProcessProbeState::GoneOrIdentityChanged
            } else {
                ProcessProbeState::Unverifiable
            };
        }
        if rc != size {
            return ProcessProbeState::Unverifiable;
        }
        if pbsd.pbi_pid == identity.pid
            && pbsd.pbi_uid == identity.uid
            && pbsd.pbi_start_tvsec == identity.start_tvsec
            && pbsd.pbi_start_tvusec == identity.start_tvusec
        {
            ProcessProbeState::AliveSameIdentity
        } else {
            ProcessProbeState::GoneOrIdentityChanged
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let rc = unsafe { libc::kill(identity.pid as libc::pid_t, 0) };
        if rc == 0 {
            return ProcessProbeState::AliveSameIdentity;
        }
        let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        if err == libc::ESRCH {
            ProcessProbeState::GoneOrIdentityChanged
        } else {
            ProcessProbeState::Unverifiable
        }
    }
}

#[cfg(unix)]
pub fn signal_verified_unix_process(
    identity: &VerifiedUnixProcessIdentity,
    signal: libc::c_int,
) -> bool {
    if probe_verified_unix_process(identity) != ProcessProbeState::AliveSameIdentity {
        return false;
    }
    unsafe { libc::kill(identity.pid as libc::pid_t, signal) == 0 }
}

#[cfg(unix)]
pub(crate) fn read_verified_unix_peer_identity(
    stream: &tokio::net::UnixStream,
    expected_uid: u32,
) -> Result<VerifiedUnixProcessIdentity, String> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::io::AsRawFd;
        let fd = stream.as_raw_fd();
        let mut pid: libc::pid_t = 0;
        let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                &mut pid as *mut libc::pid_t as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 || pid <= 0 {
            return Err(format!("uds_peer_pid_unavailable:rc={rc},pid={pid}"));
        }
        let pid_u32 = pid as u32;

        let mut audit_token = [0u32; 8];
        let mut token_len = std::mem::size_of_val(&audit_token) as libc::socklen_t;
        let tok_rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERTOKEN,
                audit_token.as_mut_ptr() as *mut libc::c_void,
                &mut token_len,
            )
        };
        if tok_rc != 0 || token_len as usize != std::mem::size_of_val(&audit_token) {
            return Err("uds_peer_token_unavailable".to_string());
        }
        // Darwin audit_token_t layout: [auid, euid, egid, ruid, rgid, pid, asid, pidversion].
        if audit_token[1] != expected_uid || audit_token[5] != pid_u32 {
            return Err("uds_peer_token_mismatch".to_string());
        }
        let audit_session_id = Some(audit_token[6]).filter(|&v| v > 0);
        let pid_version = Some(audit_token[7]);

        let mut pbsd: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let proc_rc = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut pbsd as *mut libc::proc_bsdinfo as *mut libc::c_void,
                size,
            )
        };
        if proc_rc != size || pbsd.pbi_pid != pid_u32 || pbsd.pbi_uid != expected_uid {
            return Err("uds_peer_proc_info_mismatch".to_string());
        }

        Ok(VerifiedUnixProcessIdentity {
            pid: pid_u32,
            uid: expected_uid,
            start_tvsec: pbsd.pbi_start_tvsec,
            start_tvusec: pbsd.pbi_start_tvusec,
            audit_session_id,
            pid_version,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let pid = stream
            .peer_cred()
            .ok()
            .and_then(|c| c.pid())
            .and_then(|p| u32::try_from(p).ok())
            .filter(|&p| p > 0)
            .ok_or_else(|| "uds_peer_pid_unavailable".to_string())?;
        Ok(VerifiedUnixProcessIdentity {
            pid,
            uid: expected_uid,
        })
    }
}

/// Connects and authenticates over a bound Unix Domain Socket listener.
/// Peer process identity is NOT exposed until `HELLO` challenge/generation succeeds.
#[cfg(unix)]
pub async fn accept_uds_worker(
    listener: tokio::net::UnixListener,
    mode: IpcMode,
    connection_generation: u64,
    connect_timeout: Duration,
    hello_timeout: Duration,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<WorkerSessionHandle, String> {
    accept_uds_worker_with_verifier(
        listener,
        mode,
        connection_generation,
        connect_timeout,
        hello_timeout,
        event_tx,
        None,
    )
    .await
}

#[cfg(unix)]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn accept_uds_worker_with_verifier(
    listener: tokio::net::UnixListener,
    mode: IpcMode,
    connection_generation: u64,
    connect_timeout: Duration,
    hello_timeout: Duration,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    worker_verifier: Option<&dyn MacosWorkerPeerVerifier>,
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
    let (peer_identity, peer_asid, peer_pid_version) = match (&mode, worker_verifier) {
        (
            IpcMode::MacosEnvelope {
                uid,
                audit_session_id,
                session_type,
                ..
            },
            Some(verifier),
        ) => {
            let verified = verifier
                .verify_worker_peer(&stream, *uid, *audit_session_id, *session_type)
                .await?;
            #[cfg(target_os = "macos")]
            let (asid, pv) = (
                verified
                    .audit_session_id
                    .filter(|&a| a > 0 && audit_session_id.is_none_or(|exp| a == exp))
                    .ok_or_else(|| "macos_peer_audit_session_unavailable".to_string())?,
                verified
                    .pid_version
                    .filter(|&pv| pv > 0)
                    .ok_or_else(|| "macos_peer_pid_version_unavailable".to_string())?,
            );
            #[cfg(not(target_os = "macos"))]
            let (asid, pv) = (
                audit_session_id
                    .filter(|&a| a > 0)
                    .ok_or_else(|| "macos_peer_audit_session_unavailable".to_string())?,
                1u32,
            );
            (Some(verified), Some(asid), Some(pv))
        }
        _ => {
            let peer_identity = read_verified_unix_peer_identity(&stream, expected_uid).ok();
            #[cfg(target_os = "macos")]
            let (asid, pv) = (
                peer_identity.as_ref().and_then(|id| id.audit_session_id),
                peer_identity.as_ref().and_then(|id| id.pid_version),
            );
            #[cfg(not(target_os = "macos"))]
            let (asid, pv): (Option<u32>, Option<u32>) = (None, None);
            (peer_identity, asid, pv)
        }
    };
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
        peer_asid,
        peer_pid_version,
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
        worker_pid: pid.or_else(|| peer_identity.as_ref().map(|id| id.pid)),
        worker_identity: peer_identity,
        connection_generation,
        closed,
        closed_rx,
        exit_rx: None,
        session_check: None,
        revoke_action: None,
        terminate_action: None,
        #[cfg(test)]
        async_terminate_action: None,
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
    pub(crate) fn parse_display_var_number(display: &str) -> Option<u32> {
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
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ParsedManagedDesktopUnit {
        pub user: String,
        pub runtime_dir_name: String,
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
    pub fn read_managed_linux_desktop_unit(
        service_path: Option<&Path>,
    ) -> Option<ParsedManagedDesktopUnit> {
        let unit_content = std::fs::read_to_string(service_path?).ok()?;
        parse_managed_desktop_service_unit(&unit_content)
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
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum X11DisplayProbeStatus {
        Dead,
        AliveAuthRequired,
        AnonymousOk,
    }

    #[cfg(unix)]
    pub async fn probe_x11_display_status(socket_path: &Path) -> X11DisplayProbeStatus {
        use tokio::io::AsyncReadExt;
        const X11_SETUP_REQUEST: [u8; 12] = [0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let fut = async {
            let mut stream = tokio::net::UnixStream::connect(socket_path).await.ok()?;
            stream.write_all(&X11_SETUP_REQUEST).await.ok()?;
            let mut buf = [0u8; 8];
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                return Some(X11DisplayProbeStatus::Dead);
            }
            match buf[0] {
                1 => Some(X11DisplayProbeStatus::AnonymousOk),
                0 | 2 => Some(X11DisplayProbeStatus::AliveAuthRequired),
                _ => Some(X11DisplayProbeStatus::Dead),
            }
        };
        tokio::time::timeout(Duration::from_millis(1500), fut)
            .await
            .ok()
            .flatten()
            .unwrap_or(X11DisplayProbeStatus::Dead)
    }

    #[cfg(unix)]
    pub async fn probe_x11_display_statuses(
        socket_dir: &Path,
    ) -> std::collections::BTreeMap<u32, X11DisplayProbeStatus> {
        let numbers = list_x11_display_numbers(socket_dir);
        let mut futs = Vec::with_capacity(numbers.len());
        for n in numbers {
            let sock = socket_dir.join(format!("X{n}"));
            futs.push(async move { (n, probe_x11_display_status(&sock).await) });
        }
        futures_util::future::join_all(futs).await.into_iter().collect()
    }

    #[cfg(unix)]
    pub async fn accessible_x11_display_numbers(socket_dir: &Path) -> Vec<u32> {
        probe_x11_display_statuses(socket_dir)
            .await
            .into_iter()
            .filter_map(|(n, status)| (status == X11DisplayProbeStatus::AnonymousOk).then_some(n))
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

async fn resolve_linux_worker_env_default() -> HashMap<String, String> {
    #[cfg(unix)]
    {
        let base: HashMap<String, String> = std::env::vars().collect();
        resolve_linux_worker_runtime_env(&base, Path::new(X11_SOCKET_DIR)).await
    }
    #[cfg(not(unix))]
    {
        HashMap::<String, String>::new()
    }
}

/// Spawns `imcodes-linux-remote-desktop-worker` using stdio JSONL pipes (matching `linux-remote-desktop-worker-host.ts`).
#[allow(dead_code)]
pub async fn spawn_linux_stdio_worker(
    worker_path: &Path,
    connection_generation: u64,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<WorkerSessionHandle, String> {
    let resolved_env = resolve_linux_worker_env_default().await;
    spawn_linux_stdio_worker_with_unlock_dir(
        worker_path,
        connection_generation,
        event_tx,
        &resolved_env,
        None,
    )
    .await
}

#[allow(dead_code)]
pub async fn spawn_linux_stdio_worker_with_env(
    worker_path: &Path,
    connection_generation: u64,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    env_overrides: &HashMap<String, String>,
) -> Result<WorkerSessionHandle, String> {
    spawn_linux_stdio_worker_with_unlock_dir(
        worker_path,
        connection_generation,
        event_tx,
        env_overrides,
        None,
    )
    .await
}

pub async fn spawn_linux_stdio_worker_with_unlock_dir(
    worker_path: &Path,
    connection_generation: u64,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    env_overrides: &HashMap<String, String>,
    unlock_dir: Option<PathBuf>,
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
                            if let Ok(parsed) = serde_json::from_str::<Value>(&txt) {
                                if parsed.get("type").and_then(Value::as_str) == Some(LINUX_IPC_MSG_UNLOCK_REQUEST) {
                                    if let Ok((rid, reveal)) = validate_linux_unlock_request(&parsed) {
                                        let (configured, secret) = match unlock_dir.as_deref() {
                                            Some(dir) => read_macos_unlock_secret(dir, reveal),
                                            None => (false, String::new()),
                                        };
                                        let mut reply = LinuxUnlockReplyEnvelope {
                                            msg_type: LINUX_IPC_MSG_UNLOCK_REPLY,
                                            request_id: rid,
                                            configured,
                                            secret,
                                        };
                                        let framed = frame_jsonl_serializable_zeroizing(
                                            &reply,
                                            REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
                                        );
                                        // Safety: overwrites UTF-8 secret buffer bytes with zeros in-place
                                        // before freeing; length stays unchanged so UTF-8 invariant holds.
                                        unsafe {
                                            zeroize_bytes(reply.secret.as_bytes_mut());
                                        }
                                        if let Ok(mut bytes) = framed {
                                            let write_ok = writer.write_all(&bytes).await.is_ok()
                                                && writer.flush().await.is_ok();
                                            zeroize_bytes(&mut bytes);
                                            if !write_ok {
                                                *closed_clone.lock().unwrap() = true;
                                                let _ = event_tx.send(WorkerEvent::Disconnected("linux_stdin_write_failed".to_string()));
                                                break;
                                            }
                                        }
                                    }
                                    // Never forward internal unlock requests (valid or malformed) to event_tx/Server.
                                    continue;
                                }
                            }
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
        #[cfg(unix)]
        worker_identity: None,
        connection_generation,
        closed,
        closed_rx,
        exit_rx: Some(exit_rx),
        session_check: None,
        revoke_action: None,
        terminate_action: None,
        #[cfg(test)]
        async_terminate_action: None,
    })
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
    state_dir: &Path,
    worker_exe: &Path,
    pipe_suffix: &str,
    connection_generation: u64,
    connect_timeout: Duration,
    hello_timeout: Duration,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<(WorkerSessionHandle, String), String> {
    use tokio::net::windows::named_pipe::ServerOptions;

    // Firewall ensured once per exe path in background so cold PowerShell/CIM never stalls connect.
    super::windows_session::ensure_windows_rd_firewall_allowed_background(worker_exe);

    let pipe_path = windows_pipe_path(pipe_suffix);
    let nonce = generate_nonce_b64url();
    let prepared = match super::windows_session::prepare_system_session_launch() {
        Ok(p) => p,
        Err(err) => {
            super::windows_session::append_worker_diagnostic_event(
                state_dir,
                "spawn_failed",
                serde_json::json!({
                    "connectionGeneration": connection_generation,
                    "stage": "prepare_system_session_launch",
                    "error": err,
                }),
            );
            return Err(err);
        }
    };

    let server = match prepared.as_ref() {
        Some(system_launch) => system_launch.create_secured_named_pipe(&pipe_path)?,
        None => ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&pipe_path)
            .map_err(|e| format!("named_pipe_create:{e}"))?,
    };

    let (exit_tx, exit_rx) = watch::channel(false);
    let state_dir_exit = state_dir.to_path_buf();
    let (child_pid, launch_guard, terminate_action): (Option<u32>, PendingWorkerLaunchGuard, Option<WorkerTerminateFn>) = match prepared {
        Some(system_launch) => {
            let plan = system_launch.plan();
            let proc_handle = match system_launch.spawn_worker(worker_exe, &pipe_path, &nonce) {
                Ok(handle) => handle,
                Err(err) => {
                    super::windows_session::append_worker_diagnostic_event(
                        state_dir,
                        "spawn_failed",
                        serde_json::json!({
                            "connectionGeneration": connection_generation,
                            "stage": "spawn_system_worker",
                            "sessionId": plan.session_id(),
                            "desktop": plan.desktop(),
                            "secureConsole": plan.secure_console(),
                            "error": err,
                        }),
                    );
                    return Err(err);
                }
            };
            let pid = proc_handle.pid();
            super::windows_session::append_worker_diagnostic_event(
                state_dir,
                "spawn_verified",
                serde_json::json!({
                    "connectionGeneration": connection_generation,
                    "workerPid": pid,
                    "mode": "system_console",
                    "sessionId": plan.session_id(),
                    "desktop": plan.desktop(),
                    "secureConsole": plan.secure_console(),
                    "stdio": "ignored_cross_session",
                }),
            );
            let wait_handle = proc_handle.clone();
            let proc_handle_session = proc_handle.clone();
            let exit_tx_wait = exit_tx.clone();
            let wait_task = tokio::task::spawn_blocking(move || {
                wait_handle.wait_exit();
                super::windows_session::append_worker_diagnostic_event(
                    &state_dir_exit,
                    "process_exit",
                    serde_json::json!({
                        "connectionGeneration": connection_generation,
                        "workerPid": pid,
                        "mode": "system_console",
                    }),
                );
                let _ = exit_tx_wait.send(true);
            });
            let guard = PendingWorkerLaunchGuard::new(
                move || {
                    proc_handle.terminate();
                },
                wait_task,
            );
            let term_fn: WorkerTerminateFn = Arc::new(move |force: bool| {
                if force {
                    proc_handle_session.terminate();
                }
            });
            (Some(pid), guard, Some(term_fn))
        }
        None => {
            let mut cmd = tokio::process::Command::new(worker_exe);
            cmd.args(["--pipe", &pipe_path, "--nonce", &nonce])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .creation_flags(crate::remote_desktop::WINDOWS_RD_WORKER_CREATION_FLAGS);
            let mut child = match cmd.spawn() {
                Ok(child) => child,
                Err(e) => {
                    let err = format!("windows_worker_spawn:{e}");
                    super::windows_session::append_worker_diagnostic_event(
                        state_dir,
                        "spawn_failed",
                        serde_json::json!({
                            "connectionGeneration": connection_generation,
                            "stage": "spawn_same_session_fallback",
                            "error": err,
                        }),
                    );
                    return Err(err);
                }
            };
            let pid = child.id();
            let pipe_ctx = serde_json::json!({
                "connectionGeneration": connection_generation,
                "workerPid": pid,
                "mode": "same_session_fallback",
            });
            let stdout_drain = child.stdout.take().map(|stdout| {
                super::spawn_bounded_diag_pipe_drain(
                    stdout,
                    Some(state_dir.to_path_buf()),
                    super::DiagPipeTarget::Worker,
                    "stdout",
                    pipe_ctx.clone(),
                )
            });
            let stderr_drain = child.stderr.take().map(|stderr| {
                super::spawn_bounded_diag_pipe_drain(
                    stderr,
                    Some(state_dir.to_path_buf()),
                    super::DiagPipeTarget::Worker,
                    "stderr",
                    pipe_ctx,
                )
            });
            super::windows_session::append_worker_diagnostic_event(
                state_dir,
                "spawn_verified",
                serde_json::json!({
                    "connectionGeneration": connection_generation,
                    "workerPid": pid,
                    "mode": "same_session_fallback",
                    "stdio": "piped_bounded_same_session",
                }),
            );
            let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
            let cancel_tx_shared = Arc::new(StdMutex::new(Some(cancel_tx)));
            let cancel_tx_guard = Arc::clone(&cancel_tx_shared);
            let exit_tx_wait = exit_tx.clone();
            let wait_task = tokio::spawn(async move {
                tokio::select! {
                    res = child.wait() => {
                        if let Ok(status) = res {
                            super::windows_session::append_worker_diagnostic_event(
                                &state_dir_exit,
                                "process_exit",
                                serde_json::json!({
                                    "connectionGeneration": connection_generation,
                                    "workerPid": pid,
                                    "mode": "same_session_fallback",
                                    "exitCode": status.code(),
                                }),
                            );
                            let _ = exit_tx_wait.send(true);
                        }
                    }
                    Ok(()) = &mut cancel_rx => {
                        let _ = child.start_kill();
                        let status = child.wait().await.ok();
                        super::windows_session::append_worker_diagnostic_event(
                            &state_dir_exit,
                            "process_exit",
                            serde_json::json!({
                                "connectionGeneration": connection_generation,
                                "workerPid": pid,
                                "mode": "same_session_fallback",
                                "exitCode": status.and_then(|s| s.code()),
                                "cancelled": true,
                            }),
                        );
                        let _ = exit_tx_wait.send(true);
                    }
                }
                if let Some(h) = stdout_drain {
                    let _ = tokio::time::timeout(Duration::from_millis(250), h).await;
                }
                if let Some(h) = stderr_drain {
                    let _ = tokio::time::timeout(Duration::from_millis(250), h).await;
                }
            });
            let guard = PendingWorkerLaunchGuard::new(
                move || {
                    if let Some(tx) = cancel_tx_guard.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                },
                wait_task,
            );
            let term_fn: WorkerTerminateFn = Arc::new(move |force: bool| {
                if force {
                    if let Some(tx) = cancel_tx_shared.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            });
            (pid, guard, Some(term_fn))
        }
    };

    if let Err(err) = tokio::time::timeout(connect_timeout, server.connect())
        .await
        .map_err(|_| "named_pipe_connect_timeout".to_string())
        .and_then(|res| res.map_err(|e| format!("named_pipe_connect:{e}")))
    {
        super::windows_session::append_worker_diagnostic_event(
            state_dir,
            "pipe_connect_error",
            serde_json::json!({
                "connectionGeneration": connection_generation,
                "workerPid": child_pid,
                "error": err,
            }),
        );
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
        None,
        None,
        REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
        hello_timeout,
        outbound_rx,
        event_tx,
        Arc::clone(&closed),
        Arc::clone(&closed_tx),
        ready_tx,
    ));

    let pid = match ready_rx
        .await
        .map_err(|_| "named_pipe_handshake_dropped".to_string())
        .and_then(|res| res)
    {
        Ok(pid) => {
            super::windows_session::append_worker_diagnostic_event(
                state_dir,
                "handshake_ready",
                serde_json::json!({
                    "connectionGeneration": connection_generation,
                    "workerPid": pid.or(child_pid),
                }),
            );
            pid
        }
        Err(err) => {
            super::windows_session::append_worker_diagnostic_event(
                state_dir,
                "handshake_failed",
                serde_json::json!({
                    "connectionGeneration": connection_generation,
                    "workerPid": child_pid,
                    "error": err,
                }),
            );
            launch_guard.cancel_and_wait(Duration::from_secs(2)).await;
            return Err(err);
        }
    };
    launch_guard.disarm();
    let outbound_tx_arc = Arc::new(StdMutex::new(Some(outbound_tx)));
    let handle = WorkerSessionHandle {
        outbound_tx: outbound_tx_arc,
        worker_pid: pid.or(child_pid),
        connection_generation,
        closed,
        closed_rx,
        exit_rx: Some(exit_rx),
        session_check: None,
        revoke_action: None,
        terminate_action,
        #[cfg(test)]
        async_terminate_action: None,
    };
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

#[cfg(unix)]
#[allow(dead_code)]
async fn wait_for_verified_process_exit(identity: &VerifiedUnixProcessIdentity) -> bool {
    loop {
        match probe_verified_unix_process(identity) {
            ProcessProbeState::AliveSameIdentity => {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            ProcessProbeState::GoneOrIdentityChanged => return true,
            ProcessProbeState::Unverifiable => return false,
        }
    }
}

#[cfg(unix)]
#[allow(dead_code)]
struct MacosLaunchLifecycleGuard {
    uds_guard: Option<UdsCleanupGuard>,
    child: Option<tokio::process::Child>,
    disarmed: bool,
}

#[cfg(unix)]
#[allow(dead_code)]
impl MacosLaunchLifecycleGuard {
    fn new(uds_guard: UdsCleanupGuard) -> Self {
        Self {
            uds_guard: Some(uds_guard),
            child: None,
            disarmed: false,
        }
    }

    fn set_child(&mut self, child: tokio::process::Child) {
        self.child = Some(child);
    }

    fn into_active_parts(mut self) -> (Option<tokio::process::Child>, Option<UdsCleanupGuard>) {
        self.disarmed = true;
        (self.child.take(), self.uds_guard.take())
    }
}

#[cfg(unix)]
impl Drop for MacosLaunchLifecycleGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        // Close/remove our UDS resources first so any unauthenticated peer fails IPC
        // without granting termination authority over arbitrary peer PIDs.
        if let Some(mut g) = self.uds_guard.take() {
            g.cleanup_now();
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                });
            }
        }
    }
}

#[cfg(all(unix, test))]
type MacosLaunchPlanHook = Arc<
    dyn Fn(&Path, &[(&str, &OsStr)]) -> Result<MacosWorkerLaunchSpec, String> + Send + Sync,
>;

pub struct PlatformWorkerLauncher {
    #[allow(dead_code)]
    state_dir: PathBuf,
    launch_verifier: LaunchTrustVerifier,
    #[allow(dead_code)]
    capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    #[cfg(unix)]
    #[allow(dead_code)]
    responsible_verifier: Arc<dyn MacosResponsibleAppVerifier>,
    #[cfg(unix)]
    #[allow(dead_code)]
    macos_global_agent_tracker: MacosGlobalLaunchAgentTracker,
    #[cfg(test)]
    spawn_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    #[cfg(all(unix, test))]
    #[allow(dead_code)]
    macos_launch_plan_hook: Option<MacosLaunchPlanHook>,
    #[cfg(all(unix, test))]
    #[allow(dead_code)]
    macos_bypass_live_session_for_test: bool,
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
            #[cfg(unix)]
            responsible_verifier: Arc::new(RealMacosResponsibleAppVerifier),
            #[cfg(unix)]
            macos_global_agent_tracker: MacosGlobalLaunchAgentTracker::new(),
            #[cfg(test)]
            spawn_hook: None,
            #[cfg(all(unix, test))]
            macos_launch_plan_hook: None,
            #[cfg(all(unix, test))]
            macos_bypass_live_session_for_test: false,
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
            #[cfg(unix)]
            responsible_verifier: Arc::new(RealMacosResponsibleAppVerifier),
            #[cfg(unix)]
            macos_global_agent_tracker: MacosGlobalLaunchAgentTracker::new(),
            spawn_hook: Some(spawn_hook),
            #[cfg(all(unix, test))]
            macos_launch_plan_hook: None,
            #[cfg(all(unix, test))]
            macos_bypass_live_session_for_test: false,
        }
    }

    #[cfg(all(unix, test))]
    #[allow(dead_code)]
    pub(crate) fn with_macos_launch_plan_hook_for_test(
        state_dir: PathBuf,
        launch_verifier: LaunchTrustVerifier,
        capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
        macos_launch_plan_hook: MacosLaunchPlanHook,
    ) -> Self {
        Self {
            state_dir,
            launch_verifier,
            capabilities_provider,
            responsible_verifier: Arc::new(RealMacosResponsibleAppVerifier),
            macos_global_agent_tracker: MacosGlobalLaunchAgentTracker::new(),
            spawn_hook: None,
            macos_launch_plan_hook: Some(macos_launch_plan_hook),
            macos_bypass_live_session_for_test: true,
        }
    }

    #[cfg(all(unix, test))]
    #[allow(dead_code)]
    pub(crate) fn with_macos_local_test_session_for_test(
        state_dir: PathBuf,
        launch_verifier: LaunchTrustVerifier,
        capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    ) -> Self {
        Self {
            state_dir,
            launch_verifier,
            capabilities_provider,
            responsible_verifier: Arc::new(RealMacosResponsibleAppVerifier),
            macos_global_agent_tracker: MacosGlobalLaunchAgentTracker::new(),
            spawn_hook: None,
            macos_launch_plan_hook: None,
            macos_bypass_live_session_for_test: true,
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
            // Re-verify artifact trust on disk at launch time on a blocking thread before ANY spawn.
            let launch_verifier = Arc::clone(&self.launch_verifier);
            let verify_fut = async move {
                tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
                    let exe = (launch_verifier)()?;
                    if !exe.is_file() || crate::remote_desktop::is_symlink_path(&exe) {
                        return Err("remote_desktop_worker_trust_verification_failed".to_string());
                    }
                    Ok(exe)
                })
                .await
                .map_err(|_| "remote_desktop_worker_trust_verification_failed".to_string())?
            };

            #[cfg(not(target_os = "macos"))]
            let exe = verify_fut.await?;

            #[cfg(target_os = "macos")]
            let (exe, macos_session_res) = {
                #[cfg(test)]
                let bypass_live_session = self.macos_bypass_live_session_for_test;
                #[cfg(not(test))]
                let bypass_live_session = false;
                if bypass_live_session {
                    let exe = verify_fut.await?;
                    let euid = unsafe { libc::geteuid() };
                    let asid = if euid == 0 {
                        1
                    } else {
                        current_macos_audit_session_id().unwrap_or(1)
                    };
                    (
                        exe,
                        Some(Ok(MacosLaunchSessionContext::NonRoot {
                            uid: euid,
                            audit_session_id: asid,
                        })),
                    )
                } else {
                    let (exe_res, session_res) =
                        tokio::join!(verify_fut, resolve_macos_launch_session_context());
                    (exe_res?, Some(session_res))
                }
            };
            #[cfg(test)]
            if let Some(ref hook) = self.spawn_hook {
                hook(&exe);
            }

            #[cfg(target_os = "windows")]
            {
                let suffix = format!("{}-{}", std::process::id(), connection_generation);
                let (handle, nonce) = spawn_windows_named_pipe_worker(
                    &self.state_dir,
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
                let worker_generation = connection_generation.max(1);
                let challenge = generate_nonce_b64url();
                let is_root = unsafe { libc::geteuid() } == 0;
                #[cfg(test)]
                let bypass_live_session = self.macos_bypass_live_session_for_test;
                #[cfg(not(test))]
                let bypass_live_session = false;
                let session_res = macos_session_res
                    .expect("macos_session_res always populated on macOS");
                match session_res {
                    Ok(session) => {
                        if !bypass_live_session && !session.is_valid_non_root_principal() {
                            return Err("macos_remote_desktop_invalid_graphical_session".to_string());
                        }
                        let mut prefetched_responsible = None;
                        if !bypass_live_session {
                            let use_hook = {
                                #[cfg(test)]
                                {
                                    self.macos_launch_plan_hook.is_some()
                                }
                                #[cfg(not(test))]
                                {
                                    false
                                }
                            };
                            if let MacosLaunchSessionContext::RootAquaUser(ref aqua) = session {
                                let runner = RealMacosSystemCommandRunner;
                                if use_hook {
                                    retire_macos_global_launch_agent_with(
                                        Path::new(MACOS_RD_GLOBAL_LAUNCH_AGENT_PLIST_PATH),
                                        Path::new(MACOS_RD_BOOTSTRAP_SOCKET_PATH),
                                        Some(aqua.uid),
                                        &runner,
                                    )
                                    .await?;
                                } else {
                                    let (retire_res, responsible_res) = tokio::join!(
                                        retire_macos_global_launch_agent_with(
                                            Path::new(MACOS_RD_GLOBAL_LAUNCH_AGENT_PLIST_PATH),
                                            Path::new(MACOS_RD_BOOTSTRAP_SOCKET_PATH),
                                            Some(aqua.uid),
                                            &runner,
                                        ),
                                        resolve_responsible_app_for_launch(
                                            &exe,
                                            Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH),
                                            Arc::clone(&self.responsible_verifier),
                                        ),
                                    );
                                    retire_res?;
                                    prefetched_responsible = Some(responsible_res?);
                                }
                                self.macos_global_agent_tracker.mark_unverified();
                            } else if !use_hook {
                                prefetched_responsible = Some(
                                    resolve_responsible_app_for_launch(
                                        &exe,
                                        Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH),
                                        Arc::clone(&self.responsible_verifier),
                                    )
                                    .await?,
                                );
                            }
                        }
                        let target_uid = session.target_uid();
                        let session_type = session.session_type();
                        let session_asid = session.audit_session_id();
                        let preferred_dir = self.state_dir.join("rd-run");
                        let sock_name = format!("rd-{worker_generation}.sock");
                        let (uds_guard, sock_path, listener) = if session.is_root_daemon() {
                            let nonce = &uuid::Uuid::new_v4().simple().to_string()[..12];
                            let runtime_dir =
                                PathBuf::from(format!("/private/tmp/imcodes-rd-{nonce}"));
                            create_exclusive_uds_listener(
                                &runtime_dir,
                                &sock_name,
                                Some(target_uid),
                            )?
                        } else if preferred_dir.join(&sock_name).to_string_lossy().len()
                            <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES
                        {
                            let (sock_path, listener) =
                                create_secure_uds_listener(&preferred_dir, &sock_name)?;
                            (
                                UdsCleanupGuard::for_shared_socket(sock_path.clone()),
                                sock_path,
                                listener,
                            )
                        } else {
                            let nonce = &uuid::Uuid::new_v4().simple().to_string()[..12];
                            let runtime_dir =
                                std::env::temp_dir().join(format!("imcodes-rd-{nonce}"));
                            create_exclusive_uds_listener(&runtime_dir, &sock_name, None)?
                        };
                        let mut launch_guard = MacosLaunchLifecycleGuard::new(uds_guard);

                        let user_runtime_dir = if session.is_root_daemon() {
                            Some(ensure_macos_user_control_runtime_dir(
                                Path::new(MACOS_RD_USER_RUNTIME_ROOT),
                                target_uid,
                                Some(target_uid),
                            )?)
                        } else {
                            None
                        };
                        let gen_str = worker_generation.to_string();
                        let asid_str = session_asid.to_string();
                        let mut env_pairs: Vec<(&str, &OsStr)> = vec![
                            (MACOS_RD_ENV_SOCKET, sock_path.as_os_str()),
                            (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new(&challenge)),
                            (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new(&gen_str)),
                            (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(session_type.as_str())),
                            (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new(&asid_str)),
                        ];
                        if let Some(ref runtime_dir) = user_runtime_dir {
                            env_pairs.push((MACOS_RD_ENV_RUNTIME_DIR, runtime_dir.as_os_str()));
                        }
                        let launch_spec = {
                            #[cfg(test)]
                            if let Some(ref hook) = self.macos_launch_plan_hook {
                                Some(hook(&exe, &env_pairs)?)
                            } else {
                                None
                            }
                            #[cfg(not(test))]
                            {
                                None
                            }
                        };
                        let launch_spec = match launch_spec {
                            Some(spec) => spec,
                            None if bypass_live_session => plan_macos_worker_launch(
                                &exe,
                                &session,
                                None,
                                Err("macos_remote_desktop_responsible_app_unavailable".to_string()),
                                &env_pairs,
                            )?,
                            None => {
                                let (canon_component_dir, responsible_app_res) =
                                    match prefetched_responsible {
                                        Some(res) => res,
                                        None => {
                                            resolve_responsible_app_for_launch(
                                                &exe,
                                                Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH),
                                                Arc::clone(&self.responsible_verifier),
                                            )
                                            .await?
                                        }
                                    };
                                plan_macos_worker_launch(
                                    &exe,
                                    &session,
                                    canon_component_dir.as_deref(),
                                    responsible_app_res,
                                    &env_pairs,
                                )?
                            }
                        };

                        let mut cmd = tokio::process::Command::new(&launch_spec.program);
                        cmd.args(&launch_spec.args)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::inherit())
                            .kill_on_drop(true);
                        if launch_spec.pass_env_to_command {
                            cmd.envs(env_pairs);
                        }
                        let child = cmd.spawn().map_err(|e| format!("macos_worker_spawn:{e}"))?;
                        let child_pid = child.id();
                        launch_guard.set_child(child);

                        let mut h = accept_uds_worker(
                            listener,
                            IpcMode::MacosEnvelope {
                                uid: target_uid,
                                audit_session_id: Some(session_asid),
                                pid_version: None,
                                session_type,
                                expected_generation: Some(worker_generation),
                                expected_challenge: Some(challenge),
                                send_authenticated: false,
                                require_graphical_readiness: false,
                                unlock_dir: Some(self.state_dir.join(MACOS_UNLOCK_SECRET_DIR)),
                            },
                            connection_generation,
                            Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
                            Duration::from_millis(DEFAULT_MACOS_HELLO_TIMEOUT_MS),
                            event_tx,
                        )
                        .await?;

                        let tracked_identity = if launch_spec.wrapper_mode {
                            let Some(ref id) = h.worker_identity else {
                                return Err("macos_worker_peer_identity_unavailable".to_string());
                            };
                            id.clone()
                        } else {
                            if h.worker_identity.is_none() {
                                h.worker_pid = h.worker_pid.or(child_pid);
                            }
                            match h.worker_identity.clone() {
                                Some(id) => id,
                                None => {
                                    return Err("macos_worker_peer_identity_unavailable".to_string());
                                }
                            }
                        };

                        let wrapper_mode = launch_spec.wrapper_mode;
                        let (exit_tx, exit_rx) = watch::channel(false);
                        h.exit_rx = Some(exit_rx);
                        let (child_opt, mut uds_guard_opt) = launch_guard.into_active_parts();
                        tokio::spawn(async move {
                            let confirmed_exit = if wrapper_mode {
                                let peer_dead = wait_for_verified_process_exit(&tracked_identity).await;
                                if let Some(mut c) = child_opt {
                                    let _ = tokio::time::timeout(Duration::from_secs(2), c.wait()).await;
                                }
                                peer_dead
                            } else {
                                match child_opt {
                                    Some(mut c) => {
                                        c.wait().await.is_ok()
                                            && wait_for_verified_process_exit(&tracked_identity).await
                                    }
                                    None => false,
                                }
                            };
                            if confirmed_exit {
                                let _ = exit_tx.send(true);
                            }
                            if let Some(ref mut g) = uds_guard_opt {
                                g.cleanup_now();
                            }
                        });
                        Ok((h, None))
                    }
                    Err(aqua_err) => {
                        if !is_root {
                            return Err(aqua_err);
                        }
                        let sealed_dir = std::fs::canonicalize(&exe)
                            .ok()
                            .and_then(|p| p.parent().map(Path::to_path_buf))
                            .filter(|dir| is_sealed_root_component_dir(dir))
                            .ok_or_else(|| {
                                "macos_root_requires_sealed_component_dir".to_string()
                            })?;
                        let agent_exe = sealed_dir.join(
                            crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
                        );
                        // Bind bootstrap socket BEFORE installing/loading plist so LaunchAgent
                        // cannot race an absent rendezvous.
                        let bootstrap_listener = bind_macos_bootstrap_listener(
                            Path::new(MACOS_RD_BOOTSTRAP_SOCKET_PATH),
                            0o666,
                        )?;
                        let _bootstrap_cleanup = BootstrapSocketCleanupGuard::new(PathBuf::from(
                            MACOS_RD_BOOTSTRAP_SOCKET_PATH,
                        ));
                        let plist_path = Path::new(MACOS_RD_GLOBAL_LAUNCH_AGENT_PLIST_PATH);
                        let plist_changed = ensure_macos_global_launch_agent_plist_with(
                            plist_path,
                            &agent_exe,
                            &RealMacosResponsibleAppVerifier,
                        )?;
                        let cmd_runner = RealMacosSystemCommandRunner;
                        let mut ledger = MacosBootstrapLedger::new(PathBuf::from(
                            MACOS_RD_GRAPHICAL_RUNTIME_ROOT,
                        ));
                        let verifier = RealMacosBootstrapPeerVerifier;
                        let (peer, grant, uds_guard, worker_listener) =
                            reconcile_macos_global_launch_agent_and_bootstrap_with(
                                plist_path,
                                plist_changed,
                                None,
                                &self.macos_global_agent_tracker,
                                &cmd_runner,
                                bootstrap_listener,
                                Path::new(MACOS_RD_GRAPHICAL_RUNTIME_ROOT),
                                Some(Path::new(MACOS_RD_USER_RUNTIME_ROOT)),
                                worker_generation,
                                &challenge,
                                None,
                                Duration::from_millis(500),
                                Duration::from_millis(17_500),
                                &verifier,
                                &mut ledger,
                            )
                            .await?;
                        drop(_bootstrap_cleanup);
                        let launch_guard = MacosLaunchLifecycleGuard::new(uds_guard);
                        let worker_verifier = RealMacosWorkerPeerVerifier;
                        let mut h = accept_uds_worker_with_verifier(
                            worker_listener,
                            IpcMode::MacosEnvelope {
                                uid: peer.uid,
                                audit_session_id: Some(peer.audit_session_id),
                                pid_version: None,
                                session_type: peer.session_type,
                                expected_generation: Some(grant.worker_generation),
                                expected_challenge: Some(grant.challenge),
                                send_authenticated: true,
                                require_graphical_readiness: peer.session_type
                                    == MacosGraphicalSessionType::LoginWindow,
                                unlock_dir: Some(self.state_dir.join(MACOS_UNLOCK_SECRET_DIR)),
                            },
                            connection_generation,
                            Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
                            Duration::from_millis(DEFAULT_MACOS_HELLO_TIMEOUT_MS),
                            event_tx,
                            Some(&worker_verifier),
                        )
                        .await?;
                        let tracked_identity = match h.worker_identity.clone() {
                            Some(id) => id,
                            None => return Err("macos_worker_peer_identity_unavailable".to_string()),
                        };
                        let (exit_tx, exit_rx) = watch::channel(false);
                        h.exit_rx = Some(exit_rx);
                        let (_child_opt, mut uds_guard_opt) = launch_guard.into_active_parts();
                        tokio::spawn(async move {
                            if wait_for_verified_process_exit(&tracked_identity).await {
                                let _ = exit_tx.send(true);
                            }
                            if let Some(ref mut g) = uds_guard_opt {
                                g.cleanup_now();
                            }
                        });
                        Ok((h, None))
                    }
                }
            }

            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            {
                let resolved_env = resolve_linux_worker_env_default().await;
                let unlock_dir = self.state_dir.join(MACOS_UNLOCK_SECRET_DIR);
                let handle = spawn_linux_stdio_worker_with_unlock_dir(
                    &exe,
                    connection_generation,
                    event_tx,
                    &resolved_env,
                    Some(unlock_dir),
                )
                .await?;
                Ok((handle, None))
            }
        })
    }

    fn runtime_capabilities(&self) -> Vec<String> {
        (self.capabilities_provider)()
    }
}

#[cfg(all(test, unix))]
pub(crate) struct ShortUdsTestDir {
    path: PathBuf,
}

#[cfg(all(test, unix))]
static NEXT_SHORT_UDS_TEST_DIR_SEQ: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[cfg(all(test, unix))]
impl ShortUdsTestDir {
    /// Creates a uniquely named directory whose path stays short enough that
    /// appending `max_tail_bytes` fits within `MACOS_UNIX_SOCKET_PATH_MAX_BYTES`
    /// even when `TMPDIR` is a long macOS `/var/folders/.../T/` path, while
    /// avoiding symlink parent directories (e.g. macOS `/tmp` -> `/private/tmp`).
    pub(crate) fn new(max_tail_bytes: usize) -> Self {
        Self::new_with_roots(max_tail_bytes, true)
    }

    #[cfg(test)]
    pub(crate) fn new_in_short_tmp(max_tail_bytes: usize) -> Self {
        Self::new_with_roots(max_tail_bytes, false)
    }

    fn new_with_roots(max_tail_bytes: usize, prefer_sys_tmp: bool) -> Self {
        use std::os::unix::fs::DirBuilderExt;
        use std::sync::atomic::Ordering;

        let pid = std::process::id();
        let sys_tmp = std::env::temp_dir();
        // Reserve up to 16 bytes for "/u<pid_hex>_<seq_hex>"
        let max_root_len = MACOS_UNIX_SOCKET_PATH_MAX_BYTES
            .saturating_sub(max_tail_bytes)
            .saturating_sub(16);

        let is_usable_non_symlink_dir = |p: &Path| -> bool {
            std::fs::symlink_metadata(p)
                .map(|m| !m.file_type().is_symlink() && m.is_dir())
                .unwrap_or(false)
        };

        let mut roots: Vec<PathBuf> = Vec::with_capacity(3);
        if prefer_sys_tmp
            && sys_tmp.to_string_lossy().len() <= max_root_len
            && is_usable_non_symlink_dir(&sys_tmp)
        {
            roots.push(sys_tmp.clone());
        }
        for candidate in [Path::new("/private/tmp"), Path::new("/tmp")] {
            if is_usable_non_symlink_dir(candidate)
                && !roots.iter().any(|existing| existing == candidate)
            {
                roots.push(candidate.to_path_buf());
            }
        }
        if roots.is_empty() {
            roots.push(sys_tmp);
        }

        let mut last_err = None;
        for root in &roots {
            for _ in 0..64 {
                let seq = NEXT_SHORT_UDS_TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
                let cand = root.join(format!("u{:x}_{:x}", pid, seq));
                match std::fs::DirBuilder::new().mode(0o700).create(&cand) {
                    Ok(()) => {
                        let total = cand.to_string_lossy().len() + max_tail_bytes;
                        assert!(
                            total <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES,
                            "ShortUdsTestDir path too long ({total} > {MACOS_UNIX_SOCKET_PATH_MAX_BYTES}): {}",
                            cand.display()
                        );
                        return Self { path: cand };
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        last_err = Some(e);
                        break;
                    }
                }
            }
        }
        panic!(
            "failed to allocate ShortUdsTestDir (max_tail_bytes={max_tail_bytes}): {last_err:?}"
        );
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(all(test, unix))]
impl Drop for ShortUdsTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tokio::io::AsyncWriteExt;
    use uuid::Uuid;

    #[cfg(unix)]
    async fn read_frame_or_server_err<R, T, E>(
        reader: &mut BufReader<R>,
        max_bytes: usize,
        server_task: tokio::task::JoinHandle<Result<T, E>>,
        label: &str,
    ) -> (String, tokio::task::JoinHandle<Result<T, E>>)
    where
        R: tokio::io::AsyncRead + Unpin,
        E: std::fmt::Debug,
    {
        match read_bounded_jsonl_line(reader, max_bytes)
            .await
            .unwrap_or_else(|e| panic!("{label}: failed reading frame: {e}"))
        {
            Some(line) => (line, server_task),
            None => match server_task.await {
                Ok(Ok(_)) => panic!("{label}: server task exited Ok without sending frame"),
                Ok(Err(err)) => {
                    panic!("{label}: server closed stream before sending frame; server error: {err:?}")
                }
                Err(join_err) => {
                    panic!("{label}: server task panicked before sending frame: {join_err}")
                }
            },
        }
    }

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

        // Internal worker_diag event validates nonce and never forwards over server WS
        let diag_bad_nonce = json!({
            "type": REMOTE_DESKTOP_WORKER_DIAG_TYPE,
            "ipcVersion": 1,
            "nonce": "wrong-nonce",
            "sessionId": "sid-1",
            "event": "peer_connection_state",
            "detail": "failed"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&diag_bad_nonce, Some(&nonce)),
            WorkerInboundOutcome::Ignore
        ));

        let diag_ok = json!({
            "type": REMOTE_DESKTOP_WORKER_DIAG_TYPE,
            "ipcVersion": 1,
            "nonce": nonce,
            "sessionId": "sid-1",
            "event": "media_stall_warning",
            "detail": "stallMs=8500;Bearer secret_tok_999\nline2",
            "capability": "0123456789abcdef0123456789abcdef0123456789a",
            "stallMs": 8500u64,
            "source": "transport.media_stall"
        })
        .to_string();
        match core.push_inbound_line(&diag_ok, Some(&nonce)) {
            WorkerInboundOutcome::Diag(d) => {
                assert_eq!(d.event, "media_stall_warning");
                assert_eq!(d.session_id.as_deref(), Some("sid-1"));
                let detail = d.detail.expect("detail");
                assert!(!detail.contains("secret_tok_999"));
                assert!(!detail.contains('\n'));
                assert_eq!(d.fields["stallMs"], 8500);
                assert!(d.fields.get("capability").is_none());
            }
            other => panic!("expected Diag, got {other:?}"),
        }
    }

    #[test]
    fn default_watchdog_timeouts_accommodate_cold_start_within_negotiation_budget() {
        assert_eq!(DEFAULT_PREPARE_READY_TIMEOUT_MS, 115_000);
        assert_eq!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS, 110_000);
        assert_eq!(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS, 118_000);
        assert_eq!(DEFAULT_CONNECT_TIMEOUT_MS, 60_000);
        assert_eq!(DEFAULT_MACOS_HELLO_TIMEOUT_MS, 30_000);
        assert!(DEFAULT_PREPARE_READY_TIMEOUT_MS >= 110_000);
        assert!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS >= 100_000);
        assert!(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS < 120_000);
        assert!(DEFAULT_PREPARE_READY_TIMEOUT_MS < DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
        assert!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS < DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
        assert!(DEFAULT_CONNECT_TIMEOUT_MS + DEFAULT_MACOS_HELLO_TIMEOUT_MS <= 120_000);

        let nonce = generate_nonce_b64url();
        let mut core = RemoteDesktopWorkerCore::new_with_initial_budget(
            Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS),
            Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
            Duration::from_millis(DEFAULT_DISCONNECT_GRACE_MS),
            Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
        );
        let t0 = Instant::now();

        // 1. Cold worker in Preparing survives past the legacy 15s and 45s bounds up to 115s-1ms.
        let prep_cold = sample_prepare("sess_cold", "control", 1);
        core.track_command_with_received_at(&prep_cold, 1, Some(1001), t0, Some(t0))
            .unwrap();
        assert!(core
            .collect_expired_watchdogs(t0 + Duration::from_millis(15_001))
            .is_empty());
        assert!(core
            .collect_expired_watchdogs(t0 + Duration::from_millis(45_001))
            .is_empty());
        assert!(core
            .collect_expired_watchdogs(t0 + Duration::from_millis(90_000))
            .is_empty());
        assert!(core
            .collect_expired_watchdogs(t0 + Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS - 1))
            .is_empty());

        // True wedged Preparing worker expires cleanly at DEFAULT_PREPARE_READY_TIMEOUT_MS (115s).
        let expired_prep =
            core.collect_expired_watchdogs(t0 + Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS));
        assert_eq!(expired_prep.len(), 1);
        assert_eq!(expired_prep[0].session_id, "sess_cold");
        assert_eq!(expired_prep[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert!(!core.has_active_sessions());

        // 2. Cold start takes 50s (> legacy 45s) to spawn/handshake, then OFFER stalls: initial OFFER deadline
        //    MUST survive >45s and be capped at the 118s monotonic budget from PREPARE receipt (NOT 50s + 110s = 160s).
        let t_recv_12 = t0 + Duration::from_secs(200);
        let t_start_12 = t_recv_12 + Duration::from_secs(50);
        let prep_12 = sample_prepare("sess_12s", "control", 2);
        core.track_command_with_received_at(&prep_12, 2, Some(1002), t_start_12, Some(t_recv_12))
            .unwrap();
        let mode_12 = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_1",
            "sessionId": "sess_12s",
            "capability": prep_12["capability"],
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&mode_12, Some(&nonce)),
            WorkerInboundOutcome::Forward(_)
        ));
        let offer_12 = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_offer_12",
            "sessionId": "sess_12s",
            "capability": prep_12["capability"],
            "sdp": "v=0"
        });
        core.track_command(&offer_12, 2, Some(1002), t_start_12)
            .unwrap();
        assert!(core
            .collect_expired_watchdogs(t_recv_12 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS - 1))
            .is_empty());
        let expired_12 = core.collect_expired_watchdogs(
            t_recv_12 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
        );
        assert_eq!(expired_12.len(), 1);
        assert_eq!(expired_12[0].session_id, "sess_12s");

        // 3. Cold MODE_STATE arrives at 70s, followed by stalled OFFER at 70s: expires at 118s (70s+48s), NOT 180s.
        let t_recv_22 = t0 + Duration::from_secs(400);
        let prep_22 = sample_prepare("sess_22s", "control", 3);
        core.track_command_with_received_at(&prep_22, 3, Some(1003), t_recv_22, Some(t_recv_22))
            .unwrap();
        let mode_22 = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_1",
            "sessionId": "sess_22s",
            "capability": prep_22["capability"],
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&mode_22, Some(&nonce)),
            WorkerInboundOutcome::Forward(_)
        ));
        let t_offer_22 = t_recv_22 + Duration::from_secs(70);
        let offer_22 = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_offer_22",
            "sessionId": "sess_22s",
            "capability": prep_22["capability"],
            "sdp": "v=0"
        });
        core.track_command(&offer_22, 3, Some(1003), t_offer_22)
            .unwrap();
        assert!(core
            .collect_expired_watchdogs(t_recv_22 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS - 1))
            .is_empty());
        let expired_22 = core.collect_expired_watchdogs(
            t_recv_22 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
        );
        assert_eq!(expired_22.len(), 1);
        assert_eq!(expired_22[0].session_id, "sess_22s");

        // 4. Slow cold start succeeds at 90s inside 118s, and subsequent post-connected ICE restart receives
        //    its full independent DEFAULT_OFFER_ANSWER_TIMEOUT_MS (110s) window.
        let t_recv_ok = t0 + Duration::from_secs(600);
        let t_start_ok = t_recv_ok + Duration::from_secs(50);
        let prep_ok = sample_prepare("sess_ok", "control", 4);
        core.track_command_with_received_at(&prep_ok, 4, Some(1004), t_start_ok, Some(t_recv_ok))
            .unwrap();
        let mode_ok = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_1",
            "sessionId": "sess_ok",
            "capability": prep_ok["capability"],
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&mode_ok, Some(&nonce)),
            WorkerInboundOutcome::Forward(_)
        ));
        let t_offer_ok = t_recv_ok + Duration::from_secs(90);
        let offer_ok = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_offer_ok",
            "sessionId": "sess_ok",
            "capability": prep_ok["capability"],
            "sdp": "v=0"
        });
        core.track_command(&offer_ok, 4, Some(1004), t_offer_ok).unwrap();
        let answer_ok = json!({
            "type": REMOTE_DESKTOP_MSG_ANSWER,
            "requestId": "req_offer_ok",
            "sessionId": "sess_ok",
            "capability": prep_ok["capability"],
            "sdp": "v=0"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&answer_ok, Some(&nonce)),
            WorkerInboundOutcome::Forward(_)
        ));
        assert!(core
            .collect_expired_watchdogs(t_recv_ok + Duration::from_secs(180))
            .is_empty());

        // Post-connected ICE restart at +200s gets full 110s window (NOT clamped to initial 118s budget).
        let t_ice_restart = t_recv_ok + Duration::from_secs(200);
        let ice_offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_ice_restart",
            "sessionId": "sess_ok",
            "capability": prep_ok["capability"],
            "sdp": "v=0"
        });
        core.track_command(&ice_offer, 4, Some(1004), t_ice_restart)
            .unwrap();
        assert!(core
            .collect_expired_watchdogs(
                t_ice_restart + Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS - 1)
            )
            .is_empty());
        let expired_ice = core.collect_expired_watchdogs(
            t_ice_restart + Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
        );
        assert_eq!(expired_ice.len(), 1);
        assert_eq!(expired_ice[0].session_id, "sess_ok");
        assert_eq!(expired_ice[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);

        // 5. Initial OFFER arriving after initial_negotiation_deadline retains stopping tracking
        //    with a bounded stop-ack deadline and converts worker TERMINAL into SilentCleanup.
        let t_late_recv = t0 + Duration::from_secs(900);
        let prep_late = sample_prepare("sess_late_offer", "control", 5);
        core.track_command_with_received_at(
            &prep_late,
            5,
            Some(1005),
            t_late_recv,
            Some(t_late_recv),
        )
        .unwrap();
        let mode_late = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_1",
            "sessionId": "sess_late_offer",
            "capability": prep_late["capability"],
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&mode_late, Some(&nonce)),
            WorkerInboundOutcome::Forward(_)
        ));
        let late_offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_late",
            "sessionId": "sess_late_offer",
            "capability": prep_late["capability"],
            "sdp": "v=0"
        });
        assert_eq!(
            core.track_command(
                &late_offer,
                5,
                Some(1005),
                t_late_recv + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
            )
            .unwrap_err(),
            "initial_negotiation_budget_exceeded"
        );
        assert!(core.has_active_sessions());
        assert!(core.build_stop_command_for_session("sess_late_offer").is_some());
        let term_late = json!({
            "type": REMOTE_DESKTOP_MSG_TERMINAL,
            "requestId": "req_1",
            "sessionId": "sess_late_offer",
            "capability": prep_late["capability"],
            "reason": "stopped_by_controller"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&term_late, Some(&nonce)),
            WorkerInboundOutcome::SilentCleanup
        ));
        assert!(!core.has_active_sessions());

        // 6. Reverse order: initial OFFER expires while stage is still Preparing (before MODE_STATE
        //    arrives). Late MODE_STATE, ANSWER, STATUS, and ICE must NOT clear stop-ack deadline or
        //    forward upstream; queued non-teardown commands return session_stopping_terminal_emitted;
        //    and wedged STOP expires via watchdog with suppress_terminal = true.
        let t_rev_recv = t0 + Duration::from_secs(600);
        let prep_rev = sample_prepare("sess_rev_offer", "control", 6);
        core.track_command_with_received_at(
            &prep_rev,
            6,
            Some(1006),
            t_rev_recv,
            Some(t_rev_recv),
        )
        .unwrap();
        let rev_offer_ts = t_rev_recv + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
        let rev_offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_rev",
            "sessionId": "sess_rev_offer",
            "capability": prep_rev["capability"],
            "sdp": "v=0"
        });
        assert_eq!(
            core.track_command(&rev_offer, 6, Some(1006), rev_offer_ts)
                .unwrap_err(),
            "initial_negotiation_budget_exceeded"
        );
        let late_mode_rev = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_1",
            "sessionId": "sess_rev_offer",
            "capability": prep_rev["capability"],
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&late_mode_rev, Some(&nonce)),
            WorkerInboundOutcome::Ignore
        ));
        let late_ans_rev = json!({
            "type": REMOTE_DESKTOP_MSG_ANSWER,
            "requestId": "req_rev",
            "sessionId": "sess_rev_offer",
            "capability": prep_rev["capability"],
            "sdp": "v=0"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&late_ans_rev, Some(&nonce)),
            WorkerInboundOutcome::Ignore
        ));
        let queued_ice_rev = json!({
            "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
            "requestId": "req_ice_rev",
            "sessionId": "sess_rev_offer",
            "capability": prep_rev["capability"],
            "candidate": "candidate:1",
            "mid": "0"
        });
        assert_eq!(
            core.track_command(&queued_ice_rev, 6, Some(1006), rev_offer_ts)
                .unwrap_err(),
            "session_stopping_terminal_emitted"
        );
        let queued_lease_rev = json!({
            "type": REMOTE_DESKTOP_MSG_LEASE,
            "requestId": "req_lease_rev",
            "sessionId": "sess_rev_offer",
            "capability": prep_rev["capability"],
            "leaseExpiresAt": 9_999_999_999_000_u64,
            "daemonGeneration": 1,
            "mode": "control",
            "inputEpoch": 1
        });
        assert_eq!(
            core.track_command(&queued_lease_rev, 6, Some(1006), rev_offer_ts)
                .unwrap_err(),
            "session_stopping_terminal_emitted"
        );
        let expected_stop_ack = rev_offer_ts + Duration::from_secs(2);
        assert!(core
            .collect_expired_watchdogs(expected_stop_ack - Duration::from_millis(1))
            .is_empty());
        let expired_rev = core.collect_expired_watchdogs(expected_stop_ack);
        assert_eq!(expired_rev.len(), 1);
        assert_eq!(expired_rev[0].session_id, "sess_rev_offer");
        assert!(expired_rev[0].suppress_terminal);
        assert_eq!(
            core.track_command(&queued_ice_rev, 6, Some(1006), expected_stop_ack)
                .unwrap_err(),
            "session_stopping_terminal_emitted"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uds_raw_and_macos_envelope_roundtrip_and_symlink_safety() {
        use std::os::unix::fs::symlink;

        let short_dir = ShortUdsTestDir::new(16);
        let short_base = short_dir.path().to_path_buf();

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
                    audit_session_id: Some(1),
                    pid_version: Some(1),
                    session_type: MacosGraphicalSessionType::Aqua,
                    expected_generation: Some(7),
                    expected_challenge: Some(mac_ev_tx_chal),
                    send_authenticated: true,
                    require_graphical_readiness: false,
                    unlock_dir: None,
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
        let actual_asid = auth_val["auditSessionId"].as_u64().unwrap();
        let actual_pv = auth_val["pidVersion"].as_u64().unwrap();
        assert!(actual_asid > 0);
        assert!(actual_pv > 0);
        let expected_auth_prefix = format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"uid\":{uid},\"auditSessionId\":{actual_asid},\"pidVersion\":{actual_pv},\"sessionType\":\"Aqua\",\"launchChallenge\":\"{chal}\"}}",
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

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_stdio_worker_unlock_secret_ipc_replies_and_never_forwards() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("rd_linux_unlock_{}", Uuid::new_v4()));
        let unlock_dir = dir.join(MACOS_UNLOCK_SECRET_DIR);
        fs::create_dir_all(&dir).unwrap();
        let secret = "S3cr3t!Pass_#1";
        let expected_b64 = URL_SAFE_NO_PAD.encode(secret.as_bytes());
        assert!(store_macos_unlock_secret(&unlock_dir, secret));

        let capture_file = dir.join("replies.jsonl");
        let script = dir.join("fake-linux-unlock-worker.sh");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":1,\"reveal\":false}}\\n'\n\
IFS= read -r r1\n\
printf '%s\\n' \"$r1\" >> '{cap}'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":2,\"reveal\":true}}\\n'\n\
IFS= read -r r2\n\
printf '%s\\n' \"$r2\" >> '{cap}'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":3,\"reveal\":\"bad\"}}\\n'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":0,\"reveal\":true}}\\n'\n\
printf '{{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}}\\n'\n",
                cap = capture_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let _handle = spawn_linux_stdio_worker_with_unlock_dir(
            &script,
            1,
            ev_tx,
            &HashMap::new(),
            Some(unlock_dir.clone()),
        )
        .await
        .unwrap();

        match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Line(line) => {
                assert!(!line.contains(LINUX_IPC_MSG_UNLOCK_REQUEST));
                assert!(!line.contains(secret));
                assert!(!line.contains(&expected_b64));
                let v: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(v["type"], "remote_desktop.answer");
            }
            WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
        }

        let captured = fs::read_to_string(&capture_file).unwrap();
        let lines: Vec<&str> = captured.lines().collect();
        assert_eq!(lines.len(), 2);
        let r1: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(r1["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
        assert_eq!(r1["requestId"], 1);
        assert_eq!(r1["configured"], true);
        assert_eq!(r1["secret"], "");
        let r2: Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r2["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
        assert_eq!(r2["requestId"], 2);
        assert_eq!(r2["configured"], true);
        assert_eq!(r2["secret"], expected_b64);

        // Unconfigured / None unlock_dir replies configured=false with empty secret.
        let capture_empty = dir.join("replies-empty.jsonl");
        let script_empty = dir.join("fake-linux-unlock-empty.sh");
        fs::write(
            &script_empty,
            format!(
                "#!/bin/sh\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":7,\"reveal\":true}}\\n'\n\
IFS= read -r r1\n\
printf '%s\\n' \"$r1\" >> '{cap}'\n\
printf '{{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_2\",\"sessionId\":\"s2\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}}\\n'\n",
                cap = capture_empty.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script_empty, fs::Permissions::from_mode(0o755)).unwrap();

        let (ev_tx2, mut ev_rx2) = mpsc::unbounded_channel();
        let _handle2 = spawn_linux_stdio_worker_with_unlock_dir(
            &script_empty,
            1,
            ev_tx2,
            &HashMap::new(),
            None,
        )
        .await
        .unwrap();
        match tokio::time::timeout(Duration::from_secs(3), ev_rx2.recv())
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
        let empty_reply: Value =
            serde_json::from_str(fs::read_to_string(&capture_empty).unwrap().trim()).unwrap();
        assert_eq!(empty_reply["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
        assert_eq!(empty_reply["requestId"], 7);
        assert_eq!(empty_reply["configured"], false);
        assert_eq!(empty_reply["secret"], "");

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

        let _dir_guard = ShortUdsTestDir::new(8);
        let dir = _dir_guard.path().to_path_buf();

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
        let asid = if unsafe { libc::geteuid() } == 0 {
            assert_eq!(
                current_macos_audit_session_id().unwrap_err(),
                "macos_worker_refuses_root_uid"
            );
            1
        } else {
            let live_asid = current_macos_audit_session_id()
                .expect("live macOS session must have positive audit session id");
            assert!(live_asid > 0);
            live_asid
        };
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
        let _short_guard = ShortUdsTestDir::new(16);
        let short_base = _short_guard.path().to_path_buf();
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
                    audit_session_id: None,
                    pid_version: None,
                    session_type: MacosGraphicalSessionType::Aqua,
                    expected_generation: Some(1),
                    expected_challenge: Some(chal1),
                    send_authenticated: false,
                    require_graphical_readiness: false,
                    unlock_dir: None,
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
                    audit_session_id: None,
                    pid_version: None,
                    session_type: MacosGraphicalSessionType::Aqua,
                    expected_generation: Some(1),
                    expected_challenge: Some(chal2),
                    send_authenticated: false,
                    require_graphical_readiness: false,
                    unlock_dir: None,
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
                    audit_session_id: None,
                    pid_version: None,
                    session_type: MacosGraphicalSessionType::Aqua,
                    expected_generation: Some(3),
                    expected_challenge: Some(chal3),
                    send_authenticated: false,
                    require_graphical_readiness: false,
                    unlock_dir: None,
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
        let launcher = if unsafe { libc::geteuid() } == 0 {
            PlatformWorkerLauncher::with_macos_local_test_session_for_test(
                base.clone(),
                Arc::new(move || Ok(worker_path_for_verifier.clone())),
                Arc::new(Vec::new),
            )
        } else {
            PlatformWorkerLauncher::new(
                base.clone(),
                Arc::new(move || Ok(worker_path_for_verifier.clone())),
                Arc::new(Vec::new),
            )
        };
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
        let expected_asid = if unsafe { libc::geteuid() } == 0 {
            "1".to_string()
        } else {
            current_macos_audit_session_id().unwrap().to_string()
        };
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
                None,
                None,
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
    async fn system_session_worker_stdio_captures_logs_and_skips_ordinary_lock_watchdog() {
        let dir = std::env::temp_dir().join(format!("rd_win_stdio_{}", Uuid::new_v4()));
        let log_path = super::super::windows_session::worker_log_path(&dir);

        // Spawn real child process draining stdout + stderr via shared bounded pipe drainer
        // (never inheriting writable log file handles into child processes).
        #[cfg(unix)]
        let mut child = tokio::process::Command::new("sh")
            .args([
                "-c",
                "echo 'worker dxgi_duplication_ok SECRET_CLIPBOARD_FREE_TEXT'; echo 'error Bearer tok_leak' 1>&2",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        #[cfg(windows)]
        let mut child = tokio::process::Command::new("cmd")
            .args([
                "/C",
                "echo worker dxgi_duplication_ok SECRET_CLIPBOARD_FREE_TEXT & echo error Bearer tok_leak 1>&2",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();

        let h_out = crate::remote_desktop::spawn_bounded_diag_pipe_drain(
            child.stdout.take().unwrap(),
            Some(dir.clone()),
            crate::remote_desktop::DiagPipeTarget::Worker,
            "stdout",
            json!({ "connectionGeneration": 1 }),
        );
        let h_err = crate::remote_desktop::spawn_bounded_diag_pipe_drain(
            child.stderr.take().unwrap(),
            Some(dir.clone()),
            crate::remote_desktop::DiagPipeTarget::Worker,
            "stderr",
            json!({ "connectionGeneration": 1 }),
        );
        let status = child.wait().await.unwrap();
        assert!(status.success());
        h_out.await.unwrap();
        h_err.await.unwrap();

        let contents = fs::read_to_string(&log_path).expect("log file captured bounded child stdio");
        assert!(contents.contains("worker_stdio"));
        assert!(contents.contains("dxgi_capture"));
        assert!(contents.contains("auth_or_token_redacted"));
        assert!(!contents.contains("SECRET_CLIPBOARD_FREE_TEXT"));
        assert!(!contents.contains("tok_leak"));

        // Verify unguarded `WorkerSessionHandle` (System console worker contract) stays open without lock polling.
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Value>();
        let closed = Arc::new(StdMutex::new(false));
        let (_closed_tx, closed_rx) = watch::channel(false);
        let handle = WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx,
            1,
            Some(777),
            closed,
            closed_rx,
            None,
        );
        handle.send(serde_json::json!({"type": "ping"})).unwrap();
        assert_eq!(cmd_rx.recv().await.unwrap()["type"], "ping");
        assert!(!handle.is_closed());

        // Strict SYSTEM + Administrators SDDL rejects ordinary user / broad SIDs.
        assert!(!super::super::windows_session::is_authorized_system_pipe_principal(
            "S-1-5-21-1000000000-2000000000-3000000000-1001"
        ));
        assert!(super::super::windows_session::is_authorized_system_pipe_principal(
            "S-1-5-18"
        ));

        let _ = fs::remove_dir_all(&dir);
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

        let non_root = MacosLaunchSessionContext::NonRoot {
            uid: 501,
            audit_session_id: 100017,
        };
        let root_aqua = MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
            name: "alice".to_string(),
            uid: 501,
            gid: 20,
            home: "/Users/alice".to_string(),
            temp_dir: "/var/folders/xx/T/".to_string(),
            audit_session_id: 100017,
        });

        // Root without sealed component dir MUST fail closed (no unsupported direct fallback).
        assert_eq!(
            plan_macos_worker_launch(
                &exe_path,
                &root_aqua,
                None,
                Ok(app_path.to_path_buf()),
                &envs,
            )
            .unwrap_err(),
            "macos_root_requires_sealed_component_dir"
        );

        // Non-root with unsealed temp exe falls back to direct execution cleanly.
        let non_root_direct = plan_macos_worker_launch(
            &exe_path,
            &non_root,
            None,
            Err("macos_remote_desktop_responsible_app_unavailable".to_string()),
            &envs,
        )
        .unwrap();
        assert_eq!(non_root_direct.program, exe_path.as_os_str().to_os_string());
        assert_eq!(non_root_direct.args, vec![OsString::from(MACOS_RD_LAUNCH_AGENT_ARG)]);
        assert!(non_root_direct.pass_env_to_command);
        assert!(!non_root_direct.wrapper_mode);

        // Build root & non-root responsible specs using sealed `/usr/bin` (exists & root-owned on unix).
        let sealed_usr_bin = Path::new("/usr/bin");
        if is_sealed_root_component_dir(sealed_usr_bin) {
            let root_spec = plan_macos_worker_launch(
                &exe_path,
                &root_aqua,
                Some(sealed_usr_bin),
                Ok(app_path.to_path_buf()),
                &envs,
            )
            .unwrap();
            assert_eq!(root_spec.program, OsString::from("/bin/launchctl"));
            assert!(!root_spec.pass_env_to_command);
            assert!(root_spec.wrapper_mode);
            assert_eq!(
                &root_spec.args[..10],
                &[
                    OsString::from("asuser"),
                    OsString::from("501"),
                    OsString::from("/usr/bin/sudo"),
                    OsString::from("-n"),
                    OsString::from("-u"),
                    OsString::from("alice"),
                    OsString::from("/usr/bin/env"),
                    OsString::from("HOME=/Users/alice"),
                    OsString::from("TMPDIR=/var/folders/xx/T/"),
                    OsString::from("/usr/bin/open"),
                ]
            );
            assert!(root_spec.args.contains(&OsString::from("HOME=/Users/alice")));
            assert!(root_spec.args.contains(&OsString::from("TMPDIR=/var/folders/xx/T/")));

            // Root with untrusted/missing responsible app MUST fail closed.
            assert_eq!(
                plan_macos_worker_launch(
                    &exe_path,
                    &root_aqua,
                    Some(sealed_usr_bin),
                    Err("macos_remote_desktop_responsible_app_identity_mismatch".to_string()),
                    &envs,
                )
                .unwrap_err(),
                "macos_remote_desktop_responsible_app_identity_mismatch"
            );

            // Non-root with sealed dir + tampered responsible app MUST fail closed too.
            assert_eq!(
                plan_macos_worker_launch(
                    &exe_path,
                    &non_root,
                    Some(sealed_usr_bin),
                    Err("macos_remote_desktop_responsible_app_identity_mismatch".to_string()),
                    &envs,
                )
                .unwrap_err(),
                "macos_remote_desktop_responsible_app_identity_mismatch"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_aqua_user_session_resolver_drops_privileges_and_rejects_ineligible_users() {
        struct MockRunner {
            stat_user: String,
            uid_out: Result<String, String>,
            gid_out: Result<String, String>,
            dscl_out: Result<String, String>,
            tmp_out: Result<String, String>,
            launchctl_out: Result<String, String>,
        }
        impl MacosSystemCommandRunner for MockRunner {
            fn run(
                &self,
                program: &str,
                _args: &[&str],
            ) -> BoxFuture<'static, Result<String, String>> {
                let res = match program {
                    MACOS_STAT_PATH => Ok(self.stat_user.clone()),
                    MACOS_ID_PATH if _args.first() == Some(&"-u") => self.uid_out.clone(),
                    MACOS_ID_PATH => self.gid_out.clone(),
                    MACOS_DSCL_PATH => self.dscl_out.clone(),
                    MACOS_SUDO_PATH => self.tmp_out.clone(),
                    MACOS_LAUNCHCTL_PATH => self.launchctl_out.clone(),
                    _ => Err("unexpected_cmd".to_string()),
                };
                Box::pin(async move { res })
            }
        }

        let valid_runner = MockRunner {
            stat_user: "alice".to_string(),
            uid_out: Ok("501".to_string()),
            gid_out: Ok("20".to_string()),
            dscl_out: Ok("NFSHomeDirectory: /Users/alice".to_string()),
            tmp_out: Ok("/var/folders/aa/T/".to_string()),
            launchctl_out: Ok("gui/501 = {\n\tsession = Aqua\n\tsecurity context = {\n\t\tasid = 100017\n\t}\n}".to_string()),
        };
        let sess = resolve_macos_aqua_user_session_with(Some(501), &valid_runner)
            .await
            .unwrap();
        assert_eq!(sess.name, "alice");
        assert_eq!(sess.uid, 501);
        assert_eq!(sess.gid, 20);
        assert_eq!(sess.home, "/Users/alice");
        assert_eq!(sess.temp_dir, "/var/folders/aa/T/");
        assert_eq!(sess.audit_session_id, 100017);

        for bad_user in ["root", "loginwindow", "_mbsetupuser", "-bad", ""] {
            let bad = MockRunner {
                stat_user: bad_user.to_string(),
                uid_out: Ok("501".to_string()),
                gid_out: Ok("20".to_string()),
                dscl_out: valid_runner.dscl_out.clone(),
                tmp_out: valid_runner.tmp_out.clone(),
                launchctl_out: valid_runner.launchctl_out.clone(),
            };
            assert!(
                resolve_macos_aqua_user_session_with(Some(501), &bad)
                    .await
                    .is_err(),
                "must reject ineligible console user `{bad_user}`"
            );
        }

        // /dev/console st_uid mismatch fails closed
        assert!(resolve_macos_aqua_user_session_with(Some(502), &valid_runner)
            .await
            .is_err());

        // Background non-Aqua session fails closed
        let bg_runner = MockRunner {
            launchctl_out: Ok("user/501 = {\n\tsession = Background\n\tsecurity context = {\n\t\tasid = 100001\n\t}\n}".to_string()),
            stat_user: valid_runner.stat_user.clone(),
            uid_out: valid_runner.uid_out.clone(),
            gid_out: valid_runner.gid_out.clone(),
            dscl_out: valid_runner.dscl_out.clone(),
            tmp_out: valid_runner.tmp_out.clone(),
        };
        assert_eq!(
            resolve_macos_aqua_user_session_with(Some(501), &bg_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_ui_or_probe_aqua_fallback_handles_root_console_and_rejects_inactive_sessions() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct FallbackMockRunner {
            stat_user: String,
            who_out: Result<String, String>,
            dscl_list_out: Result<String, String>,
            uid_map: std::collections::HashMap<String, String>,
            gid_map: std::collections::HashMap<String, String>,
            home_map: std::collections::HashMap<String, String>,
            tmp_map: std::collections::HashMap<String, String>,
            launchctl_map: std::collections::HashMap<String, Result<String, String>>,
            pgrep_finder_uids: std::collections::HashSet<String>,
            id_u_calls: AtomicUsize,
            launchctl_calls: AtomicUsize,
            dscl_list_calls: AtomicUsize,
            cmd_delay: Duration,
        }
        impl MacosSystemCommandRunner for FallbackMockRunner {
            fn run(
                &self,
                program: &str,
                args: &[&str],
            ) -> BoxFuture<'static, Result<String, String>> {
                let delay = self.cmd_delay;
                let res = match (program, args) {
                    (MACOS_STAT_PATH, ["-f", "%Su", "/dev/console"]) => Ok(self.stat_user.clone()),
                    (MACOS_WHO_PATH, []) => self.who_out.clone(),
                    (MACOS_DSCL_PATH, [".", "-list", "/Users", "UniqueID"]) => {
                        self.dscl_list_calls.fetch_add(1, Ordering::AcqRel);
                        self.dscl_list_out.clone()
                    }
                    (MACOS_ID_PATH, ["-u", user]) => {
                        self.id_u_calls.fetch_add(1, Ordering::AcqRel);
                        self.uid_map
                            .get(*user)
                            .cloned()
                            .ok_or_else(|| "no_such_user".to_string())
                    }
                    (MACOS_ID_PATH, ["-g", user]) => self
                        .gid_map
                        .get(*user)
                        .cloned()
                        .ok_or_else(|| "no_such_gid".to_string()),
                    (MACOS_DSCL_PATH, [".", "-read", rec, "NFSHomeDirectory"]) => {
                        let name = rec.strip_prefix("/Users/").unwrap_or("");
                        self.home_map
                            .get(name)
                            .map(|h| format!("NFSHomeDirectory: {h}"))
                            .ok_or_else(|| "no_home".to_string())
                    }
                    (MACOS_SUDO_PATH, ["-n", "-u", user, MACOS_GETCONF_PATH, "DARWIN_USER_TEMP_DIR"]) => {
                        self.tmp_map
                            .get(*user)
                            .cloned()
                            .ok_or_else(|| "no_tmp".to_string())
                    }
                    (MACOS_LAUNCHCTL_PATH, ["print", domain]) => {
                        self.launchctl_calls.fetch_add(1, Ordering::AcqRel);
                        self.launchctl_map
                            .get(*domain)
                            .cloned()
                            .unwrap_or_else(|| Err("no_domain".to_string()))
                    }
                    (MACOS_PGREP_PATH, ["-u", uid, "-x", "Finder"]) => {
                        if self.pgrep_finder_uids.contains(*uid) {
                            Ok("1234\n".to_string())
                        } else {
                            Err("no_finder".to_string())
                        }
                    }
                    _ => Err(format!("unexpected_cmd:{program}")),
                };
                Box::pin(async move {
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    res
                })
            }
        }

        let aqua_out = |asid: u32| {
            Ok(format!(
                "gui/x = {{\n\tsession = Aqua\n\tsecurity context = {{\n\t\tasid = {asid}\n\t}}\n}}"
            ))
        };

        let mut base_runner = FallbackMockRunner {
            stat_user: "root".to_string(),
            who_out: Ok("admin    console  Dec 18 10:00\n".to_string()),
            dscl_list_out: Ok("root 0\n_mbsetupuser 248\nadmin 501\n".to_string()),
            uid_map: [("admin".to_string(), "501".to_string()), ("root".to_string(), "0".to_string())].into(),
            gid_map: [("admin".to_string(), "20".to_string())].into(),
            home_map: [("admin".to_string(), "/Users/admin".to_string())].into(),
            tmp_map: [("admin".to_string(), "/var/folders/ad/T/".to_string())].into(),
            launchctl_map: [("gui/501".to_string(), aqua_out(100019))].into(),
            pgrep_finder_uids: Default::default(),
            id_u_calls: AtomicUsize::new(0),
            launchctl_calls: AtomicUsize::new(0),
            dscl_list_calls: AtomicUsize::new(0),
            cmd_delay: Duration::ZERO,
        };

        // Strict resolver still rejects /dev/console owned by root (0) or missing (None).
        assert_eq!(
            resolve_macos_aqua_user_session_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
        assert_eq!(
            resolve_macos_aqua_user_session_with(None, &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // Fallback resolves active Aqua user `admin` (uid=501) when /dev/console is root (0) or None.
        for console_uid in [Some(0), None] {
            let resolved = resolve_macos_aqua_user_session_for_ui_or_probe_with(console_uid, &base_runner)
                .await
                .expect("should resolve active Aqua user when /dev/console is root or unavailable");
            assert_eq!(resolved.name, "admin");
            assert_eq!(resolved.uid, 501);
            assert_eq!(resolved.gid, 20);
            assert_eq!(resolved.home, "/Users/admin");
            assert_eq!(resolved.temp_dir, "/var/folders/ad/T/");
            assert_eq!(resolved.audit_session_id, 100019);
        }

        // Valid `who` `console` user + 70 unresolvable tty entries: returns immediately without scanning tty or dscl!
        let mut noisy_who = String::from("admin console Dec 18 10:00\n");
        for i in 0..70 {
            noisy_who.push_str(&format!("baduser_{i} ttys{i:03} Dec 18 10:01\n"));
        }
        base_runner.who_out = Ok(noisy_who.clone());
        base_runner.id_u_calls.store(0, Ordering::Release);
        base_runner.dscl_list_calls.store(0, Ordering::Release);
        base_runner.launchctl_calls.store(0, Ordering::Release);
        let fast_console = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .expect("unique valid console user should short-circuit before scanning 70 tty users");
        assert_eq!(fast_console.uid, 501);
        assert_eq!(base_runner.id_u_calls.load(Ordering::Acquire), 1);
        assert_eq!(base_runner.dscl_list_calls.load(Ordering::Acquire), 0);
        assert_eq!(base_runner.launchctl_calls.load(Ordering::Acquire), 1);

        // No `console` user + 70 unresolvable tty entries: failed id -u queries are strictly capped (never 70+).
        let mut tty_only_who = String::new();
        for i in 0..70 {
            tty_only_who.push_str(&format!("baduser_{i} ttys{i:03} Dec 18 10:01\n"));
        }
        base_runner.who_out = Ok(tty_only_who);
        base_runner.dscl_list_out = Ok(String::new());
        base_runner.id_u_calls.store(0, Ordering::Release);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
        assert!(base_runner.id_u_calls.load(Ordering::Acquire) <= 16);

        // Virtual display / Screen Sharing case: `who` is empty, `dscl` discovers uid >= 500 with active Aqua gui/501.
        base_runner.dscl_list_out = Ok("root 0\n_mbsetupuser 248\nadmin 501\n".to_string());
        base_runner.who_out = Ok(String::new());
        let resolved_dscl = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .expect("should discover active Aqua user via dscl when who has no entries");
        assert_eq!(resolved_dscl.name, "admin");
        assert_eq!(resolved_dscl.uid, 501);

        // Multi-Aqua attribution & fail-closed checks:
        base_runner.dscl_list_out = Ok("admin 501\nbob 502\n".to_string());
        base_runner.uid_map.insert("bob".to_string(), "502".to_string());
        base_runner.gid_map.insert("bob".to_string(), "20".to_string());
        base_runner.home_map.insert("bob".to_string(), "/Users/bob".to_string());
        base_runner.tmp_map.insert("bob".to_string(), "/var/folders/bb/T/".to_string());
        base_runner.launchctl_map.insert("gui/502".to_string(), aqua_out(100022));

        // 1) Neither has Finder -> fails closed, regardless of who ttys* order!
        base_runner.pgrep_finder_uids.clear();
        for tty_order in [
            "",
            "bob ttys001\nadmin ttys002\n",
            "admin ttys002\nbob ttys001\n",
        ] {
            base_runner.who_out = Ok(tty_order.to_string());
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user",
                "dual Aqua with no Finder must fail closed regardless of tty order `{tty_order}`"
            );
        }

        // 2) Dual Finder -> fails closed, regardless of who ttys* order!
        base_runner.pgrep_finder_uids.insert("501".to_string());
        base_runner.pgrep_finder_uids.insert("502".to_string());
        for tty_order in [
            "",
            "bob ttys001\nadmin ttys002\n",
            "admin ttys002\nbob ttys001\n",
        ] {
            base_runner.who_out = Ok(tty_order.to_string());
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user",
                "dual Finder must fail closed regardless of tty order `{tty_order}`"
            );
        }

        // 3) Unique Finder (only 502 has Finder) -> resolves bob regardless of ttys* order!
        base_runner.pgrep_finder_uids.clear();
        base_runner.pgrep_finder_uids.insert("502".to_string());
        for tty_order in [
            "",
            "admin ttys001\nbob ttys002\n",
            "bob ttys002\nadmin ttys001\n",
        ] {
            base_runner.who_out = Ok(tty_order.to_string());
            let resolved_finder =
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap();
            assert_eq!(resolved_finder.name, "bob");
            assert_eq!(resolved_finder.uid, 502);
        }

        // 4) Multiple active `console` entries -> fails closed!
        base_runner.who_out = Ok("admin console\nbob console\n".to_string());
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // 5) Unique active `console` user wins cleanly even if another dscl user is active Aqua!
        base_runner.who_out = Ok("admin console\nbob ttys001\n".to_string());
        let resolved_unique_console =
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap();
        assert_eq!(resolved_unique_console.name, "admin");
        assert_eq!(resolved_unique_console.uid, 501);

        // 5b) Truncation fail-closed counterexamples (exact cap vs cap + 1, swapped order):
        // Case A: dscl list exact cap (16) vs cap+1 (17) when 501 and 517 both have Aqua + Finder.
        base_runner.who_out = Ok(String::new());
        base_runner.uid_map.insert("user517".to_string(), "517".to_string());
        base_runner.gid_map.insert("user517".to_string(), "20".to_string());
        base_runner.home_map.insert("user517".to_string(), "/Users/user517".to_string());
        base_runner.tmp_map.insert("user517".to_string(), "/var/folders/517/T/".to_string());
        base_runner.launchctl_map.insert("gui/517".to_string(), aqua_out(100517));
        base_runner.pgrep_finder_uids.clear();
        base_runner.pgrep_finder_uids.insert("501".to_string());
        base_runner.pgrep_finder_uids.insert("517".to_string());

        // Exact cap (501 + 14 inactive = 15, plus 517 = 16): fails closed due to dual Aqua+Finder.
        let mut dscl_16_dual = String::from("admin 501\n");
        for i in 0..14 {
            dscl_16_dual.push_str(&format!("idle_{i} {}\n", 600 + i));
        }
        dscl_16_dual.push_str("user517 517\n");
        base_runner.dscl_list_out = Ok(dscl_16_dual);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // Exact cap with single active 501 + 15 inactive = 16 -> uniquely resolves 501.
        let mut dscl_16_single = String::from("admin 501\n");
        for i in 0..15 {
            dscl_16_single.push_str(&format!("idle_{i} {}\n", 600 + i));
        }
        base_runner.dscl_list_out = Ok(dscl_16_single);
        base_runner.pgrep_finder_uids.clear();
        base_runner.pgrep_finder_uids.insert("501".to_string());
        let ok_16 = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .expect("16 total dscl candidates (exact cap) with 1 active user should resolve");
        assert_eq!(ok_16.uid, 501);

        // Cap + 1 (17 total: 501 active + 15 inactive 502..516 + 517 active at slot 17): MUST fail closed!
        let mut dscl_17_truncated = String::from("admin 501\n");
        for i in 0..15 {
            dscl_17_truncated.push_str(&format!("mid_{i} {}\n", 502 + i));
        }
        dscl_17_truncated.push_str("user517 517\n");
        base_runner.dscl_list_out = Ok(dscl_17_truncated);
        base_runner.pgrep_finder_uids.insert("517".to_string());
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // Case B: dscl unavailable + unresolvable tty entries + admin/user517 at exact cap (14+2=16) vs cap+1 (15+2=17).
        base_runner.dscl_list_out = Err("dscl_unavailable".to_string());
        for (a, b) in [("admin", "user517"), ("user517", "admin")] {
            // 14 bad + 2 active = 16 (exact cap): both probed, dual Aqua+Finder fails closed cleanly.
            let mut who_16 = String::new();
            for i in 0..14 {
                who_16.push_str(&format!("badtty_{i} ttys{i:03}\n"));
            }
            who_16.push_str(&format!("{a} ttys100\n{b} ttys101\n"));
            base_runner.who_out = Ok(who_16);
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user"
            );

            // 15 bad + 2 active = 17 (cap + 1): truncated -> fails closed cleanly regardless of tail order.
            let mut who_17 = String::new();
            for i in 0..15 {
                who_17.push_str(&format!("badtty_{i} ttys{i:03}\n"));
            }
            who_17.push_str(&format!("{a} ttys100\n{b} ttys101\n"));
            base_runner.who_out = Ok(who_17);
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user"
            );
        }

        // Case C: `who` `console` entries exact cap (8) vs cap+1 (9), including swapped tail order.
        base_runner.dscl_list_out = Ok(String::new());
        // 7 bad console + 1 valid admin = 8 (exact cap): resolves admin.
        let mut con_8_single = String::new();
        for i in 0..7 {
            con_8_single.push_str(&format!("badcon_{i} console\n"));
        }
        con_8_single.push_str("admin console\n");
        base_runner.who_out = Ok(con_8_single);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap()
                .uid,
            501
        );

        // 7 bad console + admin + user517 = 9 (cap + 1): fails closed in both orders!
        for (a, b) in [("admin", "user517"), ("user517", "admin")] {
            let mut con_9 = String::new();
            for i in 0..7 {
                con_9.push_str(&format!("badcon_{i} console\n"));
            }
            con_9.push_str(&format!("{a} console\n{b} console\n"));
            base_runner.who_out = Ok(con_9);
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user"
            );
        }

        // 6) Total wall-clock budget caps slow fallback resolution cleanly without hanging.
        base_runner.who_out = Ok(String::new());
        base_runner.cmd_delay = Duration::from_millis(25);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with_budget(
                Some(0),
                &base_runner,
                Duration::from_millis(15),
            )
            .await
            .unwrap_err(),
            "macos_no_active_aqua_user"
        );
        base_runner.cmd_delay = Duration::ZERO;

        // Explicit non-root /dev/console mismatch MUST still fail closed (do not fall back!).
        base_runner.stat_user = "admin".to_string();
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(502), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
        base_runner.stat_user = "root".to_string();

        // Negative cases: only root / loginwindow / uid < 500 -> rejected.
        base_runner.who_out = Ok("root console\nloginwindow ttys000\n_mbsetupuser console\n".to_string());
        base_runner.dscl_list_out = Ok("root 0\nloginwindow 99\n_windowserver 88\n_mbsetupuser 248\nservice 499\n".to_string());
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // Negative cases: eligible user >= 500 exists, but only Background / LoginWindow / missing gui/<uid> -> rejected.
        base_runner.dscl_list_out = Ok("admin 501\n".to_string());
        for bad_launchctl in [
            Ok("gui/501 = {\n\tsession = Background\n\tsecurity context = {\n\t\tasid = 100019\n\t}\n}".to_string()),
            Ok("gui/501 = {\n\tsession = LoginWindow\n\tsecurity context = {\n\t\tasid = 100019\n\t}\n}".to_string()),
            Ok("gui/501 = {\n\tsession = Aqua\n\tsecurity context = {\n\t\tasid = 0\n\t}\n}".to_string()),
            Err("no_gui_domain".to_string()),
        ] {
            base_runner.launchctl_map.insert("gui/501".to_string(), bad_launchctl);
            assert_eq!(
                resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                    .await
                    .unwrap_err(),
                "macos_no_active_aqua_user"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_responsible_app_identity_verification_enforces_bundle_and_codesign() {
        struct MockVerifier(Result<(), String>);
        impl MacosResponsibleAppVerifier for MockVerifier {
            fn verify_app(
                &self,
                _canonical_app_path: &Path,
                expected_bundle_id: &str,
                expected_team_id: &str,
                expected_designated_requirement: &str,
            ) -> Result<(), String> {
                assert_eq!(expected_bundle_id, MACOS_AIDESK_BUNDLE_ID);
                assert_eq!(
                    expected_team_id,
                    crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                );
                assert!(expected_designated_requirement.contains("identifier \"to.aidesk.app\""));
                assert!(expected_designated_requirement.contains("subject.OU] = M675E26Q67"));
                self.0.clone()
            }
        }

        let base = std::env::temp_dir().join(format!("rd_appver_{}", Uuid::new_v4().simple()));
        let app = base.join("aiDesk.to by IM.codes.app");
        let missing = verify_macos_responsible_app_identity_with(&app, &MockVerifier(Ok(())));
        assert_eq!(
            missing.unwrap_err(),
            "macos_remote_desktop_responsible_app_unavailable"
        );

        let real_app = base.join("real.app");
        let macos_dir = real_app.join("Contents").join("MacOS");
        fs::create_dir_all(&macos_dir).unwrap();
        let sym_app = base.join("sym.app");
        std::os::unix::fs::symlink(&real_app, &sym_app).unwrap();
        assert_eq!(
            verify_macos_responsible_app_identity_with(&sym_app, &MockVerifier(Ok(())))
                .unwrap_err(),
            "macos_remote_desktop_responsible_app_untrusted"
        );

        // Missing Contents/MacOS/aidesk-agent
        assert_eq!(
            verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(())))
                .unwrap_err(),
            "macos_remote_desktop_responsible_app_unavailable"
        );

        // Symlinked Contents/MacOS/aidesk-agent refused
        let dummy_bin = base.join("other_bin");
        fs::write(&dummy_bin, b"#!/bin/sh\n").unwrap();
        let agent_exec = macos_dir.join(MACOS_AIDESK_EXECUTABLE);
        std::os::unix::fs::symlink(&dummy_bin, &agent_exec).unwrap();
        assert_eq!(
            verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(())))
                .unwrap_err(),
            "macos_remote_desktop_responsible_app_untrusted"
        );
        fs::remove_file(&agent_exec).unwrap();

        // Regular Contents/MacOS/aidesk-agent + failing codesign rejected
        fs::write(&agent_exec, b"#!/bin/sh\n").unwrap();
        assert_eq!(
            verify_macos_responsible_app_identity_with(
                &real_app,
                &MockVerifier(Err(
                    "macos_remote_desktop_responsible_app_identity_mismatch".to_string()
                ))
            )
            .unwrap_err(),
            "macos_remote_desktop_responsible_app_identity_mismatch"
        );

        // Valid bundle + passing verifier returns canonicalized path
        let ok = verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(()))).unwrap();
        assert_eq!(ok, fs::canonicalize(&real_app).unwrap());

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exclusive_root_uds_dir_refuses_preexisting_or_symlink_cleans_on_partial_failure_and_ignores_swapped_dir() {
        let _base_guard = ShortUdsTestDir::new(16);
        let base = _base_guard.path().to_path_buf();
        let my_uid = unsafe { libc::geteuid() };

        // 1. Pre-existing directory must be refused cleanly without mutating it.
        let pre_dir = base.join("pre");
        fs::create_dir(&pre_dir).unwrap();
        assert!(create_exclusive_uds_listener(&pre_dir, "s.sock", Some(my_uid)).is_err());
        assert!(pre_dir.exists());

        // 2. Pre-existing symlink must be refused.
        let sym_dir = base.join("sym");
        std::os::unix::fs::symlink(&pre_dir, &sym_dir).unwrap();
        assert!(create_exclusive_uds_listener(&sym_dir, "s.sock", Some(my_uid)).is_err());

        // 3. Partial failure AFTER mkdir and socket bind (e.g., lchown EPERM as non-root) cleans up both socket and created dir.
        if my_uid != 0 {
            let partial_dir = base.join("part");
            assert!(
                create_exclusive_uds_listener(&partial_dir, "s.sock", Some(my_uid.saturating_add(1)))
                    .is_err()
            );
            assert!(
                !partial_dir.exists(),
                "partial failure after mkdir + bind must clean up created socket and directory"
            );
        }

        // 4. Successful exclusive creation -> drop removes socket & dir; if swapped with symlink, cleanup refuses to touch victim.
        let victim = base.join("vic");
        fs::create_dir(&victim).unwrap();
        let victim_file = victim.join("keep.txt");
        fs::write(&victim_file, b"preserve").unwrap();

        let target_dir = base.join("ok");
        let (guard, sock_path, listener) =
            create_exclusive_uds_listener(&target_dir, "r.sock", Some(my_uid)).unwrap();
        assert!(sock_path.exists());
        drop(listener);
        drop(guard);
        assert!(!sock_path.exists());
        assert!(!target_dir.exists());

        // Swapped-dir protection: create exclusive dir, then simulate swap to symlink pointing to victim before Drop runs.
        let swapped_dir = base.join("swp");
        let (guard2, sock2, listener2) =
            create_exclusive_uds_listener(&swapped_dir, "r.sock", Some(my_uid)).unwrap();
        drop(listener2);
        fs::remove_file(&sock2).unwrap();
        fs::remove_dir(&swapped_dir).unwrap();
        std::os::unix::fs::symlink(&victim, &swapped_dir).unwrap();
        drop(guard2);
        assert!(
            victim_file.exists(),
            "guard must never unlink inside a swapped symlink target"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_wrapper_exit_never_marks_live_worker_exited_and_tracks_real_peer_pid() {
        let base = std::env::temp_dir().join(format!("rd_wrap_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&base).unwrap();
        use std::os::unix::fs::PermissionsExt;

        let worker_py = base.join("detached_worker.py");
        let worker_pid_file = base.join("real_worker.pid");
        fs::write(
            &worker_py,
            format!(
                r#"import json, os, signal, socket, sys, time
with open({pid_file:?}, "w") as f:
    f.write(str(os.getpid()))
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
hello = {{
    "type": "remote_desktop.macos_ipc.hello",
    "ipcVersion": 1,
    "workerGeneration": int(os.environ["IMCODES_REMOTE_DESKTOP_WORKER_GENERATION"]),
    "challenge": os.environ["IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE"],
}}
sock.sendall((json.dumps(hello) + "\n").encode())
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True:
    time.sleep(0.2)
"#,
                pid_file = worker_pid_file.to_string_lossy().into_owned(),
            ),
        )
        .unwrap();

        let wrapper_sh = base.join("wrapper.sh");
        let wrapper_pid_file = base.join("wrapper.pid");
        fs::write(
            &wrapper_sh,
            format!(
                r#"#!/bin/sh
echo "$$" > {wpid:?}
python3 -c 'import subprocess, sys; subprocess.Popen([sys.executable, sys.argv[1]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)' {py:?}
exit 0
"#,
                wpid = wrapper_pid_file.to_string_lossy().into_owned(),
                py = worker_py.to_string_lossy().into_owned(),
            ),
        )
        .unwrap();
        fs::set_permissions(&wrapper_sh, fs::Permissions::from_mode(0o755)).unwrap();

        let wrapper_for_verifier = wrapper_sh.clone();
        let wrapper_for_hook = wrapper_sh.clone();
        let launcher = PlatformWorkerLauncher::with_macos_launch_plan_hook_for_test(
            base.clone(),
            Arc::new(move || Ok(wrapper_for_verifier.clone())),
            Arc::new(Vec::new),
            Arc::new(move |_exe, _envs| {
                Ok(MacosWorkerLaunchSpec {
                    program: wrapper_for_hook.as_os_str().to_os_string(),
                    args: Vec::new(),
                    pass_env_to_command: true,
                    wrapper_mode: true,
                })
            }),
        );

        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let (mut handle, _nonce) = launcher.start_worker(1, ev_tx).await.unwrap();
        let wrapper_pid: u32 = fs::read_to_string(&wrapper_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let real_pid: u32 = fs::read_to_string(&worker_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_ne!(wrapper_pid, real_pid);
        assert_eq!(
            handle.worker_pid,
            Some(real_pid),
            "must track UDS LOCAL_PEERPID of actual worker, never wrapper PID"
        );

        // Wrapper already exited 0, yet real worker is still alive -> wait_fully_closed MUST remain false.
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(
            !handle.wait_fully_closed(Duration::from_millis(80)).await,
            "wrapper exit must never fake worker exit while real UDS peer PID stays alive"
        );

        // Terminating real worker PID confirms exit & cleans socket.
        handle.close_outbound();
        unsafe {
            libc::kill(real_pid as libc::pid_t, libc::SIGTERM);
        }
        assert!(
            handle.wait_fully_closed(Duration::from_secs(2)).await,
            "killing real worker PID must converge exit watcher"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_start_worker_cancellation_cleans_socket_dir_and_direct_child() {
        let base = std::env::temp_dir().join(format!("rd_cancel_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&base).unwrap();
        use std::os::unix::fs::PermissionsExt;

        // Long state_dir forces exclusive temp runtime dir creation.
        let long_state = base.join("very_long_state_dir_segment_to_trigger_exclusive_temp_runtime_dir_cleanup_test");
        fs::create_dir_all(&long_state).unwrap();

        let captured_sock_file = base.join("sock_path.txt");
        let worker_pid_file = base.join("peer.pid");
        let slow_worker = base.join("slow_hello.py");
        fs::write(
            &slow_worker,
            format!(
                r#"#!/usr/bin/env python3
import os, socket, time
sock_file = {sock_file:?}
sock_tmp = sock_file + ".tmp"
with open(sock_tmp, "w") as f:
    f.write(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
os.replace(sock_tmp, sock_file)
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
pid_file = {pid_file:?}
pid_tmp = pid_file + ".tmp"
with open(pid_tmp, "w") as f:
    f.write(str(os.getpid()))
os.replace(pid_tmp, pid_file)
# Hold connected WITHOUT sending HELLO so accept_uds_worker blocks until cancelled.
time.sleep(30)
"#,
                sock_file = captured_sock_file.to_string_lossy().into_owned(),
                pid_file = worker_pid_file.to_string_lossy().into_owned(),
            ),
        )
        .unwrap();
        fs::set_permissions(&slow_worker, fs::Permissions::from_mode(0o755)).unwrap();

        let worker_for_verifier = slow_worker.clone();
        let launcher = if unsafe { libc::geteuid() } == 0 {
            PlatformWorkerLauncher::with_macos_local_test_session_for_test(
                long_state,
                Arc::new(move || Ok(worker_for_verifier.clone())),
                Arc::new(Vec::new),
            )
        } else {
            PlatformWorkerLauncher::new(
                long_state,
                Arc::new(move || Ok(worker_for_verifier.clone())),
                Arc::new(Vec::new),
            )
        };
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();

        let cancel_sock_check = captured_sock_file.clone();
        let cancel_pid_check = worker_pid_file.clone();
        let wait_ready = async move {
            let pid = wait_for_valid_pid_file_for_test(&cancel_pid_check, Duration::from_secs(5)).await;
            let sock_deadline = std::time::Instant::now() + Duration::from_secs(5);
            let sock_path = loop {
                if let Ok(raw) = fs::read_to_string(&cancel_sock_check) {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        break PathBuf::from(trimmed);
                    }
                }
                if std::time::Instant::now() >= sock_deadline {
                    panic!(
                        "timed out waiting for non-empty socket path in {}",
                        cancel_sock_check.display()
                    );
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            (pid, sock_path)
        };

        let (peer_pid, sock_path) = tokio::select! {
            ready = wait_ready => ready,
            res = launcher.start_worker(1, ev_tx) => {
                panic!("start_worker finished unexpectedly before cancel readiness: {:?}", res.map(|_| ()));
            }
        };

        let excl_dir = sock_path.parent().unwrap().to_path_buf();
        assert!(!sock_path.exists(), "cancelled start_worker must clean up UDS socket");
        assert!(!excl_dir.exists(), "cancelled start_worker must clean up exclusive runtime dir");

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let rc = unsafe { libc::kill(peer_pid, 0) };
                if rc != 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("cancelled start_worker must kill observed peer process");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_unauthenticated_uds_peer_never_signalled_on_invalid_hello_or_cancel() {
        let _base_guard = ShortUdsTestDir::new(24);
        let base = _base_guard.path().to_path_buf();
        use std::os::unix::fs::PermissionsExt;

        // Spawn a slow wrapper child whose PID is NOT the independent unauthenticated UDS peer.
        let wrapper_sh = base.join("noop_wrapper.sh");
        let captured_sock = base.join("sock_path.txt");
        fs::write(
            &wrapper_sh,
            format!(
                r#"#!/bin/sh
printf '%s' "$IMCODES_REMOTE_DESKTOP_SOCKET" > {sock:?}
sleep 30
"#,
                sock = captured_sock.to_string_lossy().into_owned(),
            ),
        )
        .unwrap();
        fs::set_permissions(&wrapper_sh, fs::Permissions::from_mode(0o755)).unwrap();

        let wrapper_for_verifier = wrapper_sh.clone();
        let wrapper_for_hook = wrapper_sh.clone();
        let launcher = PlatformWorkerLauncher::with_macos_launch_plan_hook_for_test(
            base.clone(),
            Arc::new(move || Ok(wrapper_for_verifier.clone())),
            Arc::new(Vec::new),
            Arc::new(move |_exe, _envs| {
                Ok(MacosWorkerLaunchSpec {
                    program: wrapper_for_hook.as_os_str().to_os_string(),
                    args: Vec::new(),
                    pass_env_to_command: true,
                    wrapper_mode: true,
                })
            }),
        );

        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let sock_wait = captured_sock.clone();
        let peer_pid_file = base.join("unauth_peer.pid");
        let peer_ready = base.join("unauth_ready");
        let peer_pid_copy = peer_pid_file.clone();
        let peer_ready_copy = peer_ready.clone();
        let trigger_cancel = tokio::spawn(async move {
            for _ in 0..100 {
                if sock_wait.exists() {
                    if let Ok(path) = fs::read_to_string(&sock_wait) {
                        let sock_str = path.trim().to_string();
                        if !sock_str.is_empty() && Path::new(&sock_str).exists() {
                            let spoof = std::process::Command::new("python3")
                                .arg("-c")
                                .arg(format!(
                                    r#"import os, socket, time
with open({pid_f:?}, "w") as f:
    f.write(str(os.getpid()))
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
with open({ready_f:?}, "w") as f:
    f.write("1")
time.sleep(30)
"#,
                                    pid_f = peer_pid_copy.to_string_lossy().into_owned(),
                                    sock = sock_str,
                                    ready_f = peer_ready_copy.to_string_lossy().into_owned(),
                                ))
                                .spawn()
                                .unwrap();
                            // Wait until accept_uds_worker has accepted the silent unauthenticated peer,
                            // then resolve so tokio::select! drops start_worker mid-handshake.
                            for _ in 0..100 {
                                if peer_ready_copy.exists() {
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(10)).await;
                            }
                            tokio::time::sleep(Duration::from_millis(40)).await;
                            return spoof;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            panic!("socket never appeared");
        });

        let mut spoof_child = tokio::select! {
            _ = launcher.start_worker(1, ev_tx) => panic!("silent unauthenticated peer must not complete start_worker"),
            child = trigger_cancel => child.unwrap(),
        };

        // Wait past delayed-kill grace (250ms) and assert unauthenticated peer was NEVER signalled.
        tokio::time::sleep(Duration::from_millis(320)).await;
        assert!(
            spoof_child.try_wait().unwrap().is_none(),
            "unauthenticated UDS peer must NEVER be signalled when start_worker cancels pre-HELLO"
        );
        let _ = spoof_child.kill();
        let _ = spoof_child.wait();
        let _ = peer_pid_file;

        // Also test invalid HELLO challenge fails closed without signalling peer.
        let (bad_sock, bad_listener) = create_secure_uds_listener(&base, "bad.sock").unwrap();
        let mut bad_peer = tokio::process::Command::new("python3")
            .arg("-c")
            .arg(format!(
                r#"import json, socket, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
s.sendall((json.dumps({{"type":"remote_desktop.macos_ipc.hello","ipcVersion":1,"workerGeneration":1,"challenge":"wrong"}}) + "\n").encode())
time.sleep(30)
"#,
                sock = bad_sock.to_string_lossy().into_owned(),
            ))
            .spawn()
            .unwrap();
        let (bad_tx, _bad_rx) = mpsc::unbounded_channel();
        let bad_res = accept_uds_worker(
            bad_listener,
            IpcMode::MacosEnvelope {
                uid: unsafe { libc::geteuid() },
                audit_session_id: None,
                pid_version: None,
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(1),
                expected_challenge: Some("expected_secret_challenge".to_string()),
                send_authenticated: false,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            bad_tx,
        )
        .await;
        assert_eq!(bad_res.unwrap_err(), "macos_hello_invalid_fields");
        tokio::time::sleep(Duration::from_millis(320)).await;
        assert!(
            bad_peer.try_wait().unwrap().is_none(),
            "invalid HELLO must only close IPC, never signal peer process"
        );
        let _ = bad_peer.kill().await;
        let _ = bad_peer.wait().await;

        // Socket and dir must be cleaned when cancelled before valid HELLO.
        let sock_path = PathBuf::from(fs::read_to_string(&captured_sock).unwrap().trim());
        assert!(!sock_path.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_verified_process_identity_refuses_signal_on_pid_reuse_or_uid_drift() {
        let _base_guard = ShortUdsTestDir::new(10);
        let base = _base_guard.path().to_path_buf();
        let (sock_path, listener) = create_secure_uds_listener(&base, "id.sock").unwrap();
        let my_uid = unsafe { libc::geteuid() };

        let mut peer_child = tokio::process::Command::new("python3")
            .arg("-c")
            .arg(format!(
                r#"import socket, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
time.sleep(30)
"#,
                sock = sock_path.to_string_lossy().into_owned(),
            ))
            .spawn()
            .unwrap();
        let (stream, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();

        let real_id = read_verified_unix_peer_identity(&stream, my_uid).unwrap();
        assert_eq!(real_id.pid, peer_child.id().unwrap());
        assert_eq!(
            probe_verified_unix_process(&real_id),
            ProcessProbeState::AliveSameIdentity
        );

        // Simulate PID reuse (different start_tvusec) -> must refuse SIGKILL and report GoneOrIdentityChanged.
        let mut reused_id = real_id.clone();
        reused_id.start_tvusec = reused_id.start_tvusec.wrapping_add(1);
        assert_eq!(
            probe_verified_unix_process(&reused_id),
            ProcessProbeState::GoneOrIdentityChanged
        );
        assert!(
            !signal_verified_unix_process(&reused_id, libc::SIGKILL),
            "must refuse delayed SIGKILL when start timestamp drifted (PID reused)"
        );
        assert!(
            wait_for_verified_process_exit(&reused_id).await,
            "exit probe must treat PID reuse as original process exited without polling new owner"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            peer_child.try_wait().unwrap().is_none(),
            "unrelated/reused process must stay alive when identity drifted"
        );

        // Simulate UID drift -> must also refuse SIGKILL.
        let mut uid_drifted = real_id.clone();
        uid_drifted.uid = my_uid.saturating_add(1);
        assert_eq!(
            probe_verified_unix_process(&uid_drifted),
            ProcessProbeState::GoneOrIdentityChanged
        );
        assert!(!signal_verified_unix_process(&uid_drifted, libc::SIGKILL));
        assert!(peer_child.try_wait().unwrap().is_none());

        // Matching verified identity cleanly signals and confirms exit.
        assert!(signal_verified_unix_process(&real_id, libc::SIGKILL));
        let _ = peer_child.wait().await;
        assert!(wait_for_verified_process_exit(&real_id).await);

        drop(stream);
        drop(listener);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_unlock_secret_store_enforces_modes_symlinks_bounds_and_ipc_reveal() {
        use std::os::unix::fs::PermissionsExt;

        let _base_guard = ShortUdsTestDir::new(16);
        let base = _base_guard.path().to_path_buf();
        let unlock_dir = base.join(MACOS_UNLOCK_SECRET_DIR);

        // Missing -> unconfigured
        assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));

        // Invalid secrets refused on store
        assert!(!store_macos_unlock_secret(&unlock_dir, ""));
        assert!(!store_macos_unlock_secret(&unlock_dir, "bad\0pass"));
        let oversize = "a".repeat(MACOS_UNLOCK_SECRET_MAX_BYTES + 1);
        assert!(!store_macos_unlock_secret(&unlock_dir, &oversize));

        // Valid secret including special chars & non-ASCII UTF-8
        let secret = "P@ss:\"w0rd\\🔑\n1";
        assert!(store_macos_unlock_secret(&unlock_dir, secret));
        assert_eq!(read_macos_unlock_secret(&unlock_dir, false), (true, String::new()));
        let expected_b64url = URL_SAFE_NO_PAD.encode(secret.as_bytes());
        assert_eq!(
            read_macos_unlock_secret(&unlock_dir, true),
            (true, expected_b64url.clone())
        );

        // Over-permissive file mode -> fail closed
        let secret_file = unlock_dir.join(MACOS_UNLOCK_SECRET_FILE);
        fs::set_permissions(&secret_file, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));
        fs::set_permissions(&secret_file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            read_macos_unlock_secret(&unlock_dir, true),
            (true, expected_b64url.clone())
        );

        // Over-permissive dir mode -> fail closed
        fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o750)).unwrap();
        assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));
        fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o700)).unwrap();

        // IPC UNLOCK_REQUEST reveals base64url only when reveal == true
        let (sock, listener) = create_secure_uds_listener(&base, "ul.sock").unwrap();
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let chal = generate_nonce_b64url();
        let srv_chal = chal.clone();
        let srv_unlock_dir = unlock_dir.clone();
        let srv = tokio::spawn(async move {
            accept_uds_worker(
                listener,
                IpcMode::MacosEnvelope {
                    uid: unsafe { libc::geteuid() },
                    audit_session_id: Some(901),
                    pid_version: Some(77),
                    session_type: MacosGraphicalSessionType::LoginWindow,
                    expected_generation: Some(4),
                    expected_challenge: Some(srv_chal),
                    send_authenticated: true,
                    require_graphical_readiness: true,
                    unlock_dir: Some(srv_unlock_dir),
                },
                1,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx,
            )
            .await
        });

        let client = tokio::net::UnixStream::connect(&sock).await.unwrap();
        let (cr, mut cw) = client.into_split();
        let mut reader = BufReader::new(cr);
        cw.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 4,
                    "challenge": chal,
                    "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();

        let (auth_line, srv) = read_frame_or_server_err(
            &mut reader,
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            srv,
            "loginwindow unlock AUTHENTICATED",
        )
        .await;
        let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
        assert_eq!(auth_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
        assert_eq!(auth_val["sessionType"], MACOS_RD_SESSION_TYPE_LOGIN_WINDOW);
        let asid = auth_val["auditSessionId"].as_u64().unwrap();
        let pv = auth_val["pidVersion"].as_u64().unwrap();
        assert!(asid > 0 && pv > 0);

        // Host accepts right after AUTHENTICATED so bridge can dispatch PREPARE first;
        // native worker emits graphical_readiness during PREPARE.
        let handle = srv.await.unwrap().unwrap();
        handle
            .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "r1", "sessionId": "s1", "capability": "screen.control.v1"}))
            .unwrap();
        let prep_line =
            read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        let prep_val: Value = serde_json::from_str(&prep_line).unwrap();
        assert_eq!(prep_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
        assert_eq!(prep_val["command"]["type"], REMOTE_DESKTOP_MSG_PREPARE);

        // Send graphical_readiness after PREPARE and before UNLOCK_REQUEST on LoginWindow
        cw.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                    "ipcVersion": 1,
                    "workerGeneration": 4,
                    "uid": unsafe { libc::geteuid() },
                    "auditSessionId": asid,
                    "pidVersion": pv,
                    "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                    "launchChallenge": chal,
                    "capture": true,
                    "encoder": true,
                    "input": true,
                    "clipboard": false,
                    "display": false,
                    "disclosure": true,
                    "graphicalSession": true,
                    "cleanupReachable": true,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();

        // reveal: false -> configured=true, secret=""
        cw.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 4,
                    "requestId": 10,
                    "reveal": false,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let r1: Value = serde_json::from_str(
            &read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r1["configured"], true);
        assert_eq!(r1["secret"], "");

        // reveal: true -> configured=true, secret=base64url
        cw.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 4,
                    "requestId": 11,
                    "reveal": true,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let r2: Value = serde_json::from_str(
            &read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r2["configured"], true);
        assert_eq!(r2["secret"], expected_b64url);

        // Symlink sign-in-secret -> fail closed
        fs::remove_file(&secret_file).unwrap();
        let decoys = base.join("decoy");
        fs::write(&decoys, "fake").unwrap();
        std::os::unix::fs::symlink(&decoys, &secret_file).unwrap();
        assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_root_session_refuses_forged_uid0_loginwindow_and_validates_bootstrap_contract() {
        struct MockLwRunner;
        impl MacosSystemCommandRunner for MockLwRunner {
            fn run(
                &self,
                program: &str,
                args: &[&str],
            ) -> BoxFuture<'static, Result<String, String>> {
                let p = program.to_string();
                let a: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
                Box::pin(async move {
                    if p == MACOS_STAT_PATH {
                        return Ok("root".to_string());
                    }
                    if p == MACOS_PGREP_PATH && a == ["-x", "loginwindow"] {
                        return Ok("142\n".to_string());
                    }
                    if p == MACOS_LAUNCHCTL_PATH && a == ["print", "pid/142"] {
                        return Ok("system/loginwindow = {\n\tsession = LoginWindow\n\tasid = 100004\n}\n".to_string());
                    }
                    Err("unexpected".to_string())
                })
            }
        }

        // 1. Root console without Aqua user MUST NOT synthesize uid=0 RootLoginWindow launch context
        let err = resolve_macos_root_session_with(Some(0), &MockLwRunner)
            .await
            .unwrap_err();
        assert_eq!(err, "macos_no_active_aqua_user");
        assert_eq!(
            resolve_macos_loginwindow_asid_with(&MockLwRunner).await.unwrap(),
            100004
        );

        // 2. Zero uid / asid are refused by native bootstrap path & principal contracts
        assert!(macos_graphical_session_paths(0, 100004, Path::new(MACOS_RD_GRAPHICAL_RUNTIME_ROOT)).is_err());
        assert!(macos_graphical_session_paths(88, 0, Path::new(MACOS_RD_GRAPHICAL_RUNTIME_ROOT)).is_err());
        let invalid_ctx = MacosLaunchSessionContext::GlobalBootstrap {
            uid: 0,
            audit_session_id: 100004,
            pid_version: 2,
            session_type: MacosGraphicalSessionType::LoginWindow,
        };
        assert!(!invalid_ctx.is_valid_non_root_principal());
        assert_eq!(
            plan_macos_worker_launch(
                Path::new("/tmp/imcodes-remote-desktop-worker"),
                &invalid_ctx,
                None,
                Err("unused".to_string()),
                &[],
            )
            .unwrap_err(),
            "macos_global_bootstrap_uses_launch_agent"
        );

        // 3. GlobalBootstrap grant & AUTHENTICATED contract checks match native ParseBootstrapGrantFrame
        // & ParseIpcAuthenticationAcknowledgement exact keys, alphabets, and graphical-sessions socket path
        let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
            MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
            crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
        );
        let peer_lw = MacosBootstrapVerifiedPeer {
            uid: 88,
            audit_session_id: 100000,
            pid_version: 2,
            session_type: MacosGraphicalSessionType::LoginWindow,
            bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
            team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID.to_string(),
            designated_requirement: expected_req.clone(),
        };
        let hello_nonce = generate_nonce_b64url();
        let hello_line = json!({
            "type": MACOS_BOOTSTRAP_MSG_HELLO,
            "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
            "uid": 88,
            "auditSessionId": 100000,
            "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            "instanceNonce": hello_nonce,
        })
        .to_string();
        let parsed_hello = parse_macos_bootstrap_hello(&hello_line).unwrap();
        let mut ledger = MacosBootstrapLedger::new(PathBuf::from(MACOS_RD_GRAPHICAL_RUNTIME_ROOT));
        let chal = generate_nonce_b64url();
        let grant = ledger
            .issue_grant(
                &peer_lw,
                &parsed_hello,
                MacosGraphicalSessionType::LoginWindow,
                5,
                &chal,
            )
            .unwrap();
        assert_eq!(
            grant.socket_path,
            "/private/var/run/imcodes-node/graphical-sessions/88/100000/remote-desktop-agent.sock"
        );
        let grant_json: Value = serde_json::from_slice(
            &frame_jsonl_serializable(&grant, 16 * 1024).unwrap(),
        )
        .unwrap();
        assert!(has_exact_json_keys(
            grant_json.as_object().unwrap(),
            &[
                "type",
                "bootstrapVersion",
                "uid",
                "auditSessionId",
                "sessionType",
                "instanceNonce",
                "workerGeneration",
                "challenge",
                "socketPath",
            ]
        ));
        assert_eq!(grant_json["type"], MACOS_BOOTSTRAP_MSG_GRANT);
        assert_eq!(grant_json["uid"], 88);
        assert_eq!(grant_json["auditSessionId"], 100000);
        assert_eq!(grant_json["sessionType"], MACOS_RD_SESSION_TYPE_LOGIN_WINDOW);
        assert_eq!(grant_json["workerGeneration"], 5);
        assert!(is_valid_b64url_secret_43(grant_json["challenge"].as_str().unwrap()));

        // Replay of the same instanceNonce MUST be refused
        assert_eq!(
            ledger
                .issue_grant(
                    &peer_lw,
                    &parsed_hello,
                    MacosGraphicalSessionType::LoginWindow,
                    6,
                    &chal,
                )
                .unwrap_err(),
            "macos_remote_desktop_bootstrap_replay"
        );

        // 4. End-to-end UDS bootstrap exchange + LoginWindow AUTHENTICATED + graphical_readiness flow
        // running under non-root test uid
        let my_uid = unsafe { libc::geteuid() };
        if my_uid > 0 {
            struct TestBootstrapVerifier {
                uid: u32,
                asid: u32,
                req: String,
            }
            impl MacosBootstrapPeerVerifier for TestBootstrapVerifier {
                fn verify_bootstrap_peer<'a>(
                    &'a self,
                    stream: &'a tokio::net::UnixStream,
                    hello: &'a MacosBootstrapHello,
                ) -> BoxFuture<
                    'a,
                    Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>,
                > {
                    Box::pin(async move {
                        let proc_id = read_verified_unix_peer_identity(stream, self.uid)?;
                        if hello.uid != self.uid || hello.audit_session_id != self.asid {
                            return Err(
                                "macos_remote_desktop_bootstrap_identity_mismatch".to_string(),
                            );
                        }
                        Ok((
                            MacosBootstrapVerifiedPeer {
                                uid: self.uid,
                                audit_session_id: self.asid,
                                pid_version: 9,
                                session_type: MacosGraphicalSessionType::LoginWindow,
                                bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                                team_id:
                                    crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                                        .to_string(),
                                designated_requirement: self.req.clone(),
                            },
                            proc_id,
                        ))
                    })
                }
            }

            // Path budget: "/gs/" (4) + max u32 uid (10) + "/" (1) + asid "100042" (6) + "/" (1) + MACOS_RD_SOCKET_NAME (25) = 47 <= 48
            let _base_guard = ShortUdsTestDir::new(48);
            let base = _base_guard.path().to_path_buf();
            let bs_sock = base.join("bootstrap.sock");
            let runtime_root = base.join("gs");
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock, 0o600).unwrap();
            let verifier = TestBootstrapVerifier {
                uid: my_uid,
                asid: 100042,
                req: expected_req,
            };
            let bs_chal = generate_nonce_b64url();
            let bs_chal_srv = bs_chal.clone();
            let rt_srv = runtime_root.clone();
            let bs_task = tokio::spawn(async move {
                let mut l = MacosBootstrapLedger::new(rt_srv.clone());
                exchange_macos_bootstrap_once_with(
                    bs_listener,
                    &rt_srv,
                    None,
                    3,
                    &bs_chal_srv,
                    Some(my_uid),
                    Duration::from_secs(2),
                    &verifier,
                    &mut l,
                )
                .await
            });

            let mut agent_conn = tokio::net::UnixStream::connect(&bs_sock).await.unwrap();
            let agent_hello = json!({
                "type": MACOS_BOOTSTRAP_MSG_HELLO,
                "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
                "uid": my_uid,
                "auditSessionId": 100042,
                "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                "instanceNonce": generate_nonce_b64url(),
            });
            agent_conn
                .write_all(&frame_jsonl(&agent_hello, 16 * 1024).unwrap())
                .await
                .unwrap();
            let (ar, _aw) = agent_conn.into_split();
            let mut ar_buf = BufReader::new(ar);
            let (grant_line, bs_task) = read_frame_or_server_err(
                &mut ar_buf,
                16 * 1024,
                bs_task,
                "macos bootstrap grant",
            )
            .await;
            let grant_val: Value = serde_json::from_str(&grant_line).unwrap();
            let (_peer, grant, _guard, worker_listener) = bs_task.await.unwrap().unwrap();
            assert_eq!(grant_val["socketPath"], grant.socket_path);
            assert!(grant
                .socket_path
                .ends_with(&format!("/{my_uid}/100042/{MACOS_RD_SOCKET_NAME}")));

            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
            // Worker has a different process pid_version (42) from LaunchAgent pid_version (9)
            struct TestWorkerPeerVerifier {
                uid: u32,
                asid: u32,
                session_type: MacosGraphicalSessionType,
                worker_pid_version: u32,
            }
            impl MacosWorkerPeerVerifier for TestWorkerPeerVerifier {
                fn verify_worker_peer<'a>(
                    &'a self,
                    stream: &'a tokio::net::UnixStream,
                    expected_uid: u32,
                    expected_asid: Option<u32>,
                    expected_session_type: MacosGraphicalSessionType,
                ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>> {
                    let _ = self.worker_pid_version;
                    Box::pin(async move {
                        if expected_uid != self.uid
                            || expected_asid != Some(self.asid)
                            || expected_session_type != self.session_type
                        {
                            return Err("macos_remote_desktop_peer_session_mismatch".to_string());
                        }
                        #[cfg(target_os = "macos")]
                        {
                            let mut id = read_verified_unix_peer_identity(stream, self.uid)?;
                            id.audit_session_id = Some(self.asid);
                            id.pid_version = Some(self.worker_pid_version);
                            Ok(id)
                        }
                        #[cfg(not(target_os = "macos"))]
                        read_verified_unix_peer_identity(stream, self.uid)
                    })
                }
            }
            let worker_verifier = TestWorkerPeerVerifier {
                uid: my_uid,
                asid: 100042,
                session_type: MacosGraphicalSessionType::LoginWindow,
                worker_pid_version: 42,
            };
            let worker_srv = tokio::spawn(async move {
                accept_uds_worker_with_verifier(
                    worker_listener,
                    IpcMode::MacosEnvelope {
                        uid: grant.uid,
                        audit_session_id: Some(grant.audit_session_id),
                        pid_version: None,
                        session_type: MacosGraphicalSessionType::LoginWindow,
                        expected_generation: Some(grant.worker_generation),
                        expected_challenge: Some(grant.challenge),
                        send_authenticated: true,
                        require_graphical_readiness: true,
                        unlock_dir: None,
                    },
                    3,
                    Duration::from_secs(2),
                    Duration::from_secs(2),
                    ev_tx,
                    Some(&worker_verifier),
                )
                .await
            });

            let worker_sock = tokio::net::UnixStream::connect(&grant.socket_path)
                .await
                .unwrap();
            let (wr, mut ww) = worker_sock.into_split();
            let mut wr_buf = BufReader::new(wr);
            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_HELLO,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "challenge": bs_chal,
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            let (auth_line, worker_srv) = read_frame_or_server_err(
                &mut wr_buf,
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                worker_srv,
                "macos loginwindow worker AUTHENTICATED",
            )
            .await;
            let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
            assert!(has_exact_json_keys(
                auth_val.as_object().unwrap(),
                &[
                    "type",
                    "ipcVersion",
                    "workerGeneration",
                    "uid",
                    "auditSessionId",
                    "pidVersion",
                    "sessionType",
                    "launchChallenge",
                ]
            ));
            // CRITICAL native ordering: worker_srv returns handle AFTER AUTHENTICATED (during Warm),
            // host sends PREPARE, and ONLY THEN worker emits graphical_readiness before WORKER_MESSAGE!
            let worker_handle = worker_srv.await.unwrap().unwrap();
            worker_handle
                .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "req_lw", "sessionId": "sess_lw", "capability": "screen.control.v1"}))
                .unwrap();
            let host_cmd_line =
                read_bounded_jsonl_line(&mut wr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                    .await
                    .unwrap()
                    .unwrap();
            let host_cmd_val: Value = serde_json::from_str(&host_cmd_line).unwrap();
            assert_eq!(host_cmd_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
            assert_eq!(host_cmd_val["command"]["type"], REMOTE_DESKTOP_MSG_PREPARE);

            let asid = auth_val["auditSessionId"].as_u64().unwrap();
            let pv = auth_val["pidVersion"].as_u64().unwrap();
            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "uid": my_uid,
                        "auditSessionId": asid,
                        "pidVersion": pv,
                        "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                        "launchChallenge": bs_chal,
                        "capture": true,
                        "encoder": true,
                        "input": true,
                        "clipboard": false,
                        "display": false,
                        "disclosure": true,
                        "graphicalSession": true,
                        "cleanupReachable": true,
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "message": { "type": "remote_desktop.mode_state", "sessionId": "sess_lw" },
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            let ev = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
                .await
                .unwrap()
                .unwrap();
            match ev {
                WorkerEvent::Line(txt) => {
                    let inner: Value = serde_json::from_str(&txt).unwrap();
                    assert_eq!(inner["type"], "remote_desktop.mode_state");
                    assert_eq!(inner["sessionId"], "sess_lw");
                }
                other => panic!("expected WorkerEvent::Line after readiness, got {other:?}"),
            }

            // Second route PREPARE on the SAME LoginWindow worker emits another graphical_readiness
            // frame and MUST be accepted without closing the shared worker connection.
            worker_handle
                .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "req_lw_2", "sessionId": "sess_lw_2", "capability": "screen.control.v1"}))
                .unwrap();
            let host_cmd_line_2 =
                read_bounded_jsonl_line(&mut wr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                    .await
                    .unwrap()
                    .unwrap();
            let host_cmd_val_2: Value = serde_json::from_str(&host_cmd_line_2).unwrap();
            assert_eq!(host_cmd_val_2["command"]["sessionId"], "sess_lw_2");

            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "uid": my_uid,
                        "auditSessionId": asid,
                        "pidVersion": pv,
                        "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                        "launchChallenge": bs_chal,
                        "capture": true,
                        "encoder": true,
                        "input": true,
                        "clipboard": false,
                        "display": false,
                        "disclosure": true,
                        "graphicalSession": true,
                        "cleanupReachable": true,
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "message": { "type": "remote_desktop.mode_state", "sessionId": "sess_lw_2" },
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            let ev2 = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
                .await
                .unwrap()
                .unwrap();
            match ev2 {
                WorkerEvent::Line(txt) => {
                    let inner: Value = serde_json::from_str(&txt).unwrap();
                    assert_eq!(inner["sessionId"], "sess_lw_2");
                }
                other => panic!("expected WorkerEvent::Line for 2nd route after readiness, got {other:?}"),
            }

            // A tampered subsequent readiness frame (wrong pidVersion) MUST still fail closed
            ww.write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                        "ipcVersion": 1,
                        "workerGeneration": 3,
                        "uid": my_uid,
                        "auditSessionId": asid,
                        "pidVersion": pv + 999,
                        "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                        "launchChallenge": bs_chal,
                        "capture": true,
                        "encoder": true,
                        "input": true,
                        "clipboard": false,
                        "display": false,
                        "disclosure": true,
                        "graphicalSession": true,
                        "cleanupReachable": true,
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
            match tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                WorkerEvent::Disconnected(r) => assert_eq!(r, "ipc_invalid_frame"),
                other => panic!("expected ipc_invalid_frame on tampered 3rd readiness, got {other:?}"),
            }

            drop(worker_handle);
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_global_bootstrap_enforces_worker_identity_pre_readiness_gate_global_aqua_and_plist_lifecycle() {
        use std::os::unix::fs::PermissionsExt;

        let _base_guard = ShortUdsTestDir::new(16);
        let base = _base_guard.path().to_path_buf();
        let my_uid = unsafe { libc::geteuid() };

        // 1. Plist generation & root/dir-safe installation helper (upgraded Mac missing plist)
        let launch_agent_bin = base.join("imcodes-remote-desktop-launch-agent");
        fs::write(&launch_agent_bin, b"agent-bin").unwrap();
        let plist_dir = base.join("LaunchAgents");
        fs::create_dir_all(&plist_dir).unwrap();
        fs::set_permissions(&plist_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let plist_path = plist_dir.join("cc.imcodes.node.remote-desktop-agent.plist");

        struct MockAgentAppVerifier {
            allow: bool,
        }
        impl MacosResponsibleAppVerifier for MockAgentAppVerifier {
            fn verify_app(
                &self,
                _path: &Path,
                bundle_id: &str,
                team_id: &str,
                _req: &str,
            ) -> Result<(), String> {
                if self.allow
                    && bundle_id == MACOS_RD_LAUNCH_AGENT_BUNDLE_ID
                    && team_id == crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                {
                    Ok(())
                } else {
                    Err("macos_remote_desktop_launch_agent_signature_mismatch".to_string())
                }
            }
        }
        // Unverified LaunchAgent executable must fail closed before writing plist
        assert!(ensure_macos_global_launch_agent_plist_with(
            &plist_path,
            &launch_agent_bin,
            &MockAgentAppVerifier { allow: false },
        )
        .is_err());
        assert!(!plist_path.exists());

        if my_uid > 0 {
            // Test with dir owned by my_uid when non-root: missing plist is created (0644) -> changed=true;
            // second call is idempotent -> changed=false.
            let changed1 = ensure_macos_global_launch_agent_plist_with(
                &plist_path,
                &launch_agent_bin,
                &MockAgentAppVerifier { allow: true },
            )
            .unwrap();
            assert!(changed1);
            assert_eq!(
                fs::symlink_metadata(&plist_path).unwrap().permissions().mode() & 0o777,
                0o644
            );
            let plist_txt = fs::read_to_string(&plist_path).unwrap();
            assert!(plist_txt.contains("<string>Aqua</string>"));
            assert!(plist_txt.contains("<string>LoginWindow</string>"));
            assert!(plist_txt.contains(MACOS_RD_BOOTSTRAP_SOCKET_PATH));

            let changed2 = ensure_macos_global_launch_agent_plist_with(
                &plist_path,
                &launch_agent_bin,
                &MockAgentAppVerifier { allow: true },
            )
            .unwrap();
            assert!(!changed2);
        }

        // 2. Worker code identity / graphical principal verifier failure MUST reject BEFORE AUTHENTICATED
        struct RejectWorkerVerifier;
        impl MacosWorkerPeerVerifier for RejectWorkerVerifier {
            fn verify_worker_peer<'a>(
                &'a self,
                _stream: &'a tokio::net::UnixStream,
                _expected_uid: u32,
                _expected_asid: Option<u32>,
                _expected_session_type: MacosGraphicalSessionType,
            ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>> {
                Box::pin(async move {
                    Err("macos_remote_desktop_peer_signature_mismatch".to_string())
                })
            }
        }
        let (rej_sock, rej_listener) = create_secure_uds_listener(&base, "rej.sock").unwrap();
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let rej_chal = generate_nonce_b64url();
        let rej_srv = tokio::spawn(async move {
            accept_uds_worker_with_verifier(
                rej_listener,
                IpcMode::MacosEnvelope {
                    uid: my_uid,
                    audit_session_id: Some(901),
                    pid_version: None,
                    session_type: MacosGraphicalSessionType::LoginWindow,
                    expected_generation: Some(1),
                    expected_challenge: Some(rej_chal),
                    send_authenticated: true,
                    require_graphical_readiness: true,
                    unlock_dir: None,
                },
                1,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx,
                Some(&RejectWorkerVerifier),
            )
            .await
        });
        let rej_client = tokio::net::UnixStream::connect(&rej_sock).await.unwrap();
        let (rcr, _rcw) = rej_client.into_split();
        let mut rej_buf = BufReader::new(rcr);
        assert_eq!(
            rej_srv.await.unwrap().unwrap_err(),
            "macos_remote_desktop_peer_signature_mismatch"
        );
        assert!(read_bounded_jsonl_line(&mut rej_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .is_none());

        // 3. LoginWindow pre-readiness WORKER_MESSAGE / UNLOCK_REQUEST fails closed before secret read
        let unlock_dir = base.join(MACOS_UNLOCK_SECRET_DIR);
        assert!(store_macos_unlock_secret(&unlock_dir, "synthetic-lw-secret"));
        let (pre_sock, pre_listener) = create_secure_uds_listener(&base, "pre.sock").unwrap();
        let (pre_ev_tx, mut pre_ev_rx) = mpsc::unbounded_channel();
        let pre_chal = generate_nonce_b64url();
        let pre_chal_srv = pre_chal.clone();
        let pre_unlock_srv = unlock_dir.clone();
        let pre_srv = tokio::spawn(async move {
            accept_uds_worker(
                pre_listener,
                IpcMode::MacosEnvelope {
                    uid: my_uid,
                    audit_session_id: Some(902),
                    pid_version: Some(44),
                    session_type: MacosGraphicalSessionType::LoginWindow,
                    expected_generation: Some(2),
                    expected_challenge: Some(pre_chal_srv),
                    send_authenticated: true,
                    require_graphical_readiness: true,
                    unlock_dir: Some(pre_unlock_srv),
                },
                2,
                Duration::from_secs(2),
                Duration::from_secs(2),
                pre_ev_tx,
            )
            .await
        });
        let pre_client = tokio::net::UnixStream::connect(&pre_sock).await.unwrap();
        let (pcr, mut pcw) = pre_client.into_split();
        let mut pcr_buf = BufReader::new(pcr);
        pcw.write_all(
            &frame_jsonl(
                &json!({"type": MACOS_IPC_MSG_HELLO, "ipcVersion": 1, "workerGeneration": 2, "challenge": pre_chal}),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let _auth_line =
            read_bounded_jsonl_line(&mut pcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        let _pre_h = pre_srv.await.unwrap().unwrap();
        // Sending UNLOCK_REQUEST before graphical_readiness MUST fail closed with ZERO reply
        pcw.write_all(
            &frame_jsonl(
                &json!({"type": MACOS_IPC_MSG_UNLOCK_REQUEST, "ipcVersion": 1, "workerGeneration": 2, "requestId": 1, "reveal": true}),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        assert!(read_bounded_jsonl_line(&mut pcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .is_none());
        match tokio::time::timeout(Duration::from_secs(2), pre_ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Disconnected(r) => assert_eq!(r, "ipc_invalid_frame"),
            other => panic!("expected ipc_invalid_frame, got {other:?}"),
        }

        // 4. Global Aqua path (send_authenticated=true, require_graphical_readiness=false) accepts
        // WORKER_MESSAGE cleanly without waiting for LoginWindow graphical_readiness
        let (ga_sock, ga_listener) = create_secure_uds_listener(&base, "ga.sock").unwrap();
        let (ga_ev_tx, mut ga_ev_rx) = mpsc::unbounded_channel();
        let ga_chal = generate_nonce_b64url();
        let ga_chal_srv = ga_chal.clone();
        let ga_srv = tokio::spawn(async move {
            accept_uds_worker(
                ga_listener,
                IpcMode::MacosEnvelope {
                    uid: my_uid,
                    audit_session_id: Some(903),
                    pid_version: Some(55),
                    session_type: MacosGraphicalSessionType::Aqua,
                    expected_generation: Some(5),
                    expected_challenge: Some(ga_chal_srv),
                    send_authenticated: true,
                    require_graphical_readiness: false,
                    unlock_dir: None,
                },
                5,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ga_ev_tx,
            )
            .await
        });
        let ga_client = tokio::net::UnixStream::connect(&ga_sock).await.unwrap();
        let (gcr, mut gcw) = ga_client.into_split();
        let mut gcr_buf = BufReader::new(gcr);
        gcw.write_all(
            &frame_jsonl(
                &json!({"type": MACOS_IPC_MSG_HELLO, "ipcVersion": 1, "workerGeneration": 5, "challenge": ga_chal}),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let ga_auth: Value = serde_json::from_str(
            &read_bounded_jsonl_line(&mut gcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(ga_auth["sessionType"], MACOS_RD_SESSION_TYPE_AQUA);
        let ga_h = ga_srv.await.unwrap().unwrap();
        gcw.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                    "ipcVersion": 1,
                    "workerGeneration": 5,
                    "message": {"type": "remote_desktop.mode_state", "sessionId": "sess_aqua"}
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        match tokio::time::timeout(Duration::from_secs(2), ga_ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Line(txt) => {
                let inner: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(inner["sessionId"], "sess_aqua");
            }
            other => panic!("expected WorkerEvent::Line for global Aqua, got {other:?}"),
        }
        drop(ga_h);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_global_launch_agent_load_retry_and_loginwindow_to_aqua_retirement() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};

        #[derive(Clone, Copy, PartialEq, Eq)]
        enum LegacyLoadBehavior {
            FailExit,
            SilentExitZeroNoStart,
            SucceedAndConnect,
        }

        fn spawn_mock_bootstrap_client(
            sock: PathBuf,
            uid: u32,
            session_type: &'static str,
        ) -> tokio::task::JoinHandle<()> {
            let line = format!(
                "{}\n",
                json!({
                    "type": MACOS_BOOTSTRAP_MSG_HELLO,
                    "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
                    "uid": uid,
                    "auditSessionId": 100004,
                    "sessionType": session_type,
                    "instanceNonce": generate_nonce_b64url(),
                })
            );
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                if let Ok(mut s) = tokio::net::UnixStream::connect(&sock).await {
                    let _ = s.write_all(line.as_bytes()).await;
                    let _ = s.flush().await;
                    let mut buf = [0u8; 4096];
                    let _ = tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await;
                }
            })
        }

        struct MockLaunchctlRunner {
            aqua_loaded: Arc<AtomicBool>,
            legacy_behavior: Arc<StdMutex<LegacyLoadBehavior>>,
            load_attempts: Arc<AtomicUsize>,
            bootstrap_sock_for_connect: PathBuf,
            peer_uid: u32,
            calls: Arc<StdMutex<Vec<(String, Vec<String>)>>>,
        }
        impl MacosSystemCommandRunner for MockLaunchctlRunner {
            fn run(
                &self,
                program: &str,
                args: &[&str],
            ) -> BoxFuture<'static, Result<String, String>> {
                let prog = program.to_string();
                let owned_args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
                // Fabricated `loginwindow/<label>` domain-target MUST NEVER be constructed.
                assert!(
                    !owned_args.iter().any(|a| a.starts_with("loginwindow/")),
                    "invalid launchctl domain specifier used: {owned_args:?}"
                );
                self.calls
                    .lock()
                    .unwrap()
                    .push((prog, owned_args.clone()));
                let aqua_loaded = Arc::clone(&self.aqua_loaded);
                let legacy_behavior = Arc::clone(&self.legacy_behavior);
                let attempts = Arc::clone(&self.load_attempts);
                let bs_sock = self.bootstrap_sock_for_connect.clone();
                let peer_uid = self.peer_uid;
                Box::pin(async move {
                    match owned_args.first().map(String::as_str) {
                        Some("print") => {
                            let target = owned_args.get(1).map(String::as_str).unwrap_or("");
                            assert!(
                                target.starts_with("gui/"),
                                "print must target a documented gui/<uid>/<label> domain: {target}"
                            );
                            if aqua_loaded.load(AtomicOrdering::SeqCst) {
                                Ok(format!("{target} = {{}}"))
                            } else {
                                Err("Could not find service".to_string())
                            }
                        }
                        Some("bootstrap") => {
                            attempts.fetch_add(1, AtomicOrdering::SeqCst);
                            aqua_loaded.store(true, AtomicOrdering::SeqCst);
                            spawn_mock_bootstrap_client(
                                bs_sock,
                                peer_uid,
                                MACOS_RD_SESSION_TYPE_AQUA,
                            );
                            Ok(String::new())
                        }
                        Some("load") => {
                            attempts.fetch_add(1, AtomicOrdering::SeqCst);
                            let mode = *legacy_behavior.lock().unwrap();
                            match mode {
                                LegacyLoadBehavior::FailExit => Err("launchd_busy".to_string()),
                                LegacyLoadBehavior::SilentExitZeroNoStart => Ok(String::new()),
                                LegacyLoadBehavior::SucceedAndConnect => {
                                    spawn_mock_bootstrap_client(
                                        bs_sock,
                                        peer_uid,
                                        MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                                    );
                                    Ok(String::new())
                                }
                            }
                        }
                        _ => Ok(String::new()),
                    }
                })
            }
        }

        struct MockPeerVerifier {
            uid: u32,
            session_type: MacosGraphicalSessionType,
        }
        impl MacosBootstrapPeerVerifier for MockPeerVerifier {
            fn verify_bootstrap_peer<'a>(
                &'a self,
                _stream: &'a tokio::net::UnixStream,
                _hello: &'a MacosBootstrapHello,
            ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>
            {
                let uid = self.uid;
                let st = self.session_type;
                Box::pin(async move {
                    Ok((
                        MacosBootstrapVerifiedPeer {
                            uid,
                            audit_session_id: 100004,
                            pid_version: 1,
                            session_type: st,
                            bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                            team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                                .to_string(),
                            designated_requirement:
                                crate::remote_desktop::artifact::apple_designated_requirement(
                                    MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
                                    crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
                                ),
                        },
                        VerifiedUnixProcessIdentity {
                            pid: std::process::id(),
                            uid,
                            #[cfg(target_os = "macos")]
                            start_tvsec: 1,
                            #[cfg(target_os = "macos")]
                            start_tvusec: 0,
                            #[cfg(target_os = "macos")]
                            audit_session_id: Some(100004),
                            #[cfg(target_os = "macos")]
                            pid_version: Some(1),
                        },
                    ))
                })
            }
        }

        // Path budget: "/r/" (3) + max u32 uid (10) + "/" (1) + max u32 asid (10) + "/" (1) + MACOS_RD_SOCKET_NAME (25) = 50
        let _base_guard = ShortUdsTestDir::new(50);
        let base = _base_guard.path().to_path_buf();
        let plist_path = base.join("cc.imcodes.node.remote-desktop-agent.plist");
        let bs_sock_path = base.join("bs.sock");
        let runtime_root = base.join("r");
        fs::create_dir_all(&runtime_root).unwrap();
        fs::write(&plist_path, "<plist/>").unwrap();
        fs::set_permissions(&plist_path, fs::Permissions::from_mode(0o644)).unwrap();

        let my_uid = unsafe { libc::geteuid() };
        let peer_uid = if my_uid == 0 { 501 } else { my_uid };
        let aqua_loaded = Arc::new(AtomicBool::new(false));
        let legacy_behavior = Arc::new(StdMutex::new(LegacyLoadBehavior::FailExit));
        let load_attempts = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(StdMutex::new(Vec::new()));
        let runner = MockLaunchctlRunner {
            aqua_loaded: Arc::clone(&aqua_loaded),
            legacy_behavior: Arc::clone(&legacy_behavior),
            load_attempts: Arc::clone(&load_attempts),
            bootstrap_sock_for_connect: bs_sock_path.clone(),
            peer_uid,
            calls: Arc::clone(&calls),
        };
        let tracker = MacosGlobalLaunchAgentTracker::new();
        let verifier = MockPeerVerifier {
            uid: peer_uid,
            session_type: MacosGraphicalSessionType::LoginWindow,
        };
        let mut ledger = MacosBootstrapLedger::new(runtime_root.clone());

        // 1. LoginWindow `load` non-zero failure propagates error & BootstrapSocketCleanupGuard cleans socket.
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let err = reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                None,
                &tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                1,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(80),
                &verifier,
                &mut ledger,
            )
            .await
            .err()
            .unwrap();
            assert!(err.starts_with("macos_remote_desktop_launch_agent_load_failed:"));
        }
        assert!(!bs_sock_path.exists());
        assert!(!tracker.is_verified());
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 1);

        // 2. Legacy `load -S LoginWindow` exiting 0 silently without starting agent MUST NOT mark
        // loaded/verified; authenticated rendezvous timeout fails closed and cleans up socket!
        *legacy_behavior.lock().unwrap() = LegacyLoadBehavior::SilentExitZeroNoStart;
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let err = reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                None,
                &tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                2,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(80),
                &verifier,
                &mut ledger,
            )
            .await
            .err()
            .unwrap();
            assert_eq!(err, "macos_remote_desktop_bootstrap_handshake_timeout");
        }
        assert!(!bs_sock_path.exists());
        assert!(!tracker.is_verified());
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 2);

        // 3. Retry with `plist_changed=false` loads & establishes authenticated rendezvous -> verified!
        *legacy_behavior.lock().unwrap() = LegacyLoadBehavior::SucceedAndConnect;
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let (peer, _grant, _uds_guard, _wl) =
                reconcile_macos_global_launch_agent_and_bootstrap_with(
                    &plist_path,
                    false,
                    None,
                    &tracker,
                    &runner,
                    bs_listener,
                    &runtime_root,
                    None,
                    3,
                    &generate_nonce_b64url(),
                    Some(my_uid),
                    Duration::from_millis(20),
                    Duration::from_millis(500),
                    &verifier,
                    &mut ledger,
                )
                .await
                .unwrap();
            assert_eq!(peer.session_type, MacosGraphicalSessionType::LoginWindow);
        }
        assert!(tracker.is_verified());
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

        // 4. Subsequent attempt with `plist_changed=false` & verified tracker skips `unload`/`load`!
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let _client = spawn_mock_bootstrap_client(
                bs_sock_path.clone(),
                peer_uid,
                MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            );
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                None,
                &tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                4,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(500),
                &verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        }
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

        // 5. Fresh tracker (`plist_changed=false`) with healthy resident agent connecting during
        // `resident_probe_timeout` MUST NOT call `unload` or `load`!
        let fresh_tracker = MacosGlobalLaunchAgentTracker::new();
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let _client = spawn_mock_bootstrap_client(
                bs_sock_path.clone(),
                peer_uid,
                MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            );
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                None,
                &fresh_tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                5,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(250),
                Duration::from_millis(500),
                &verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        }
        assert!(fresh_tracker.is_verified());
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

        // 5b. `plist_changed=true` MUST invalidate verified tracker, run `unload -S LoginWindow`
        // + `load -S LoginWindow`, and re-establish via authenticated rendezvous.
        calls.lock().unwrap().clear();
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                true,
                None,
                &fresh_tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                6,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(500),
                &verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        }
        assert!(fresh_tracker.is_verified());
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 4);
        let changed_calls = calls.lock().unwrap().clone();
        assert!(changed_calls.iter().any(|(p, a)| {
            p == MACOS_LAUNCHCTL_PATH
                && a.len() == 4
                && a[0] == "unload"
                && a[1] == "-S"
                && a[2] == "LoginWindow"
        }));
        assert!(changed_calls.iter().any(|(p, a)| {
            p == MACOS_LAUNCHCTL_PATH
                && a.len() == 4
                && a[0] == "load"
                && a[1] == "-S"
                && a[2] == "LoginWindow"
        }));

        // 6. Documented `gui/<uid>` Aqua domain path uses `print`, `bootstrap`, `kickstart -k`
        // and skips reload when `plist_changed=false` and `print gui/<uid>/<label>` succeeds.
        calls.lock().unwrap().clear();
        let aqua_tracker = MacosGlobalLaunchAgentTracker::new();
        let aqua_verifier = MockPeerVerifier {
            uid: peer_uid,
            session_type: MacosGraphicalSessionType::Aqua,
        };
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                Some(501),
                &aqua_tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                7,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(500),
                &aqua_verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        }
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 5);
        assert!(aqua_loaded.load(AtomicOrdering::SeqCst));
        {
            let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
            let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
            let _client = spawn_mock_bootstrap_client(
                bs_sock_path.clone(),
                peer_uid,
                MACOS_RD_SESSION_TYPE_AQUA,
            );
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                Some(501),
                &aqua_tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                8,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(500),
                &aqua_verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        }
        assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 5);

        // 7. Transition LoginWindow -> Aqua (RootAquaUser) retires global plist, boots out gui/<uid>,
        // unloads LoginWindow, removes stale bootstrap socket, and never calls `bootout loginwindow/...`.
        fs::write(&bs_sock_path, b"sock-stale").unwrap();
        calls.lock().unwrap().clear();
        let retired = retire_macos_global_launch_agent_with(
            &plist_path,
            &bs_sock_path,
            Some(501),
            &runner,
        )
        .await
        .unwrap();
        assert!(retired);
        assert!(!plist_path.exists());
        assert!(!bs_sock_path.exists());
        let recorded = calls.lock().unwrap().clone();
        assert!(recorded.iter().any(|(p, a)| {
            p == MACOS_LAUNCHCTL_PATH
                && a == &["bootout", "gui/501/cc.imcodes.node.remote-desktop-agent"]
        }));
        assert!(recorded.iter().any(|(p, a)| {
            p == MACOS_LAUNCHCTL_PATH
                && a.len() == 4
                && a[0] == "unload"
                && a[1] == "-S"
                && a[2] == "LoginWindow"
        }));

        // 8. Idempotent second retirement returns false cleanly when plist is already gone.
        assert!(!retire_macos_global_launch_agent_with(
            &plist_path,
            &bs_sock_path,
            Some(501),
            &runner,
        )
        .await
        .unwrap());

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn short_uds_test_dir_respects_budget_non_symlink_and_cleans_up_on_drop() {
        let dir1 = ShortUdsTestDir::new(50);
        let dir2 = ShortUdsTestDir::new(50);
        let p1 = dir1.path().to_path_buf();
        let p2 = dir2.path().to_path_buf();
        assert_ne!(p1, p2);
        assert!(p1.exists() && p2.exists());
        assert!(p1.to_string_lossy().len() + 50 <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
        assert!(p2.to_string_lossy().len() + 50 <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
        assert!(!crate::remote_desktop::is_symlink_path(&p1));
        assert!(!crate::remote_desktop::is_symlink_path(p1.parent().unwrap()));
        drop(dir1);
        drop(dir2);
        assert!(!p1.exists() && !p2.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    #[should_panic(expected = "macos_remote_desktop_socket_path_too_long")]
    async fn read_frame_or_server_err_surfaces_server_error_on_eof() {
        let dir = ShortUdsTestDir::new(16);
        let sock = dir.path().join("bs.sock");
        let listener = bind_macos_bootstrap_listener(&sock, 0o600).unwrap();
        let srv = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
            Err::<(), String>("macos_remote_desktop_socket_path_too_long".to_string())
        });
        let client = tokio::net::UnixStream::connect(&sock).await.unwrap();
        let (r, _w) = client.into_split();
        let mut reader = BufReader::new(r);
        let _ = read_frame_or_server_err(&mut reader, 4096, srv, "bootstrap grant").await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn platform_worker_launcher_runs_launch_verifier_on_blocking_thread() {
        let dir = std::env::temp_dir().join(format!("rd_ipc_spawn_blk_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let entered_v = Arc::clone(&entered);
        let release_v = Arc::clone(&release);

        let launcher = PlatformWorkerLauncher::new(
            dir.clone(),
            Arc::new(move || {
                entered_v.store(true, std::sync::atomic::Ordering::Release);
                let deadline = Instant::now() + Duration::from_secs(2);
                while !release_v.load(std::sync::atomic::Ordering::Acquire) {
                    assert!(
                        Instant::now() < deadline,
                        "tokio executor tick stalled while waiting on launch_verifier"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err("blocking_verify_done".to_string())
            }),
            Arc::new(Vec::new),
        );

        let (tx, _rx) = mpsc::unbounded_channel();
        let launch_fut = launcher.start_worker(1, tx);
        let release_task = Arc::clone(&release);
        let entered_task = Arc::clone(&entered);

        let releaser = tokio::spawn(async move {
            while !entered_task.load(std::sync::atomic::Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
            // Running on the single-threaded runtime: reaching here proves `launch_verifier`
            // is running inside `spawn_blocking` rather than blocking the async executor thread.
            release_task.store(true, std::sync::atomic::Ordering::Release);
        });

        let (res, rel_res) = tokio::join!(launch_fut, releaser);
        rel_res.unwrap();
        assert_eq!(res.unwrap_err(), "blocking_verify_done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn responsible_app_verification_panic_fails_closed_instead_of_falling_back() {
        struct PanickingResponsibleAppVerifier;
        impl MacosResponsibleAppVerifier for PanickingResponsibleAppVerifier {
            fn verify_app(
                &self,
                _app_path: &Path,
                _expected_bundle_id: &str,
                _expected_team_id: &str,
                _expected_designated_requirement: &str,
            ) -> Result<(), String> {
                panic!("simulated_responsible_app_verifier_panic");
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_ipc_resp_panic_{}", Uuid::new_v4()));
        let app_dir = dir.join("IMCodesAid.app");
        let exec_dir = app_dir.join("Contents").join("MacOS");
        fs::create_dir_all(&exec_dir).unwrap();
        fs::write(exec_dir.join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        let exe = dir.join("imcodes-remote-desktop-worker");
        fs::write(&exe, b"worker").unwrap();

        let verifier: Arc<dyn MacosResponsibleAppVerifier> =
            Arc::new(PanickingResponsibleAppVerifier);
        let err = resolve_responsible_app_for_launch(&exe, &app_dir, verifier.clone())
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "macos_remote_desktop_responsible_app_verification_task_failed"
        );

        // Contrast: genuinely missing responsible app returns Ok((..., Err("...unavailable"))),
        // so plan_macos_worker_launch still falls back to direct worker launch.
        let missing_app = dir.join("MissingAid.app");
        let (canon_dir, res) =
            resolve_responsible_app_for_launch(&exe, &missing_app, verifier)
                .await
                .expect("missing app should not return JoinError");
        assert!(canon_dir.is_none());
        assert_eq!(
            res.as_deref().unwrap_err(),
            "macos_remote_desktop_responsible_app_unavailable"
        );
        let spec = plan_macos_worker_launch(
            &exe,
            &MacosLaunchSessionContext::NonRoot {
                uid: 501,
                audit_session_id: 100001,
            },
            canon_dir.as_deref(),
            res,
            &[],
        )
        .unwrap();
        assert_eq!(spec.program, exe.as_os_str());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn builds_macos_one_shot_commands_for_aqua_and_rejects_global_bootstrap() {
        let exe = Path::new("/usr/local/bin/imcodes-remote-desktop-worker");
        let (prog1, args1) = build_macos_one_shot_command(
            exe,
            "--imcodes-readiness-v1",
            &MacosLaunchSessionContext::NonRoot {
                uid: 501,
                audit_session_id: 100001,
            },
        )
        .unwrap();
        assert_eq!(prog1, exe.as_os_str());
        assert_eq!(args1, vec![OsString::from("--imcodes-readiness-v1")]);

        let (prog2, args2) = build_macos_one_shot_command(
            exe,
            "--imcodes-perform-auto-unlock-v1",
            &MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
                name: "k".to_string(),
                uid: 501,
                gid: 20,
                home: "/Users/k".to_string(),
                temp_dir: "/var/folders/xx/T".to_string(),
                audit_session_id: 100001,
            }),
        )
        .unwrap();
        assert_eq!(prog2, OsString::from(MACOS_LAUNCHCTL_PATH));
        assert!(args2.contains(&OsString::from("--imcodes-perform-auto-unlock-v1")));
        assert!(args2.contains(&OsString::from("501")));

        let err = build_macos_one_shot_command(
            exe,
            "--imcodes-perform-auto-unlock-v1",
            &MacosLaunchSessionContext::GlobalBootstrap {
                uid: 0,
                audit_session_id: 100,
                pid_version: 1,
                session_type: MacosGraphicalSessionType::LoginWindow,
            },
        )
        .unwrap_err();
        assert_eq!(err, "auto_unlock_session_inactive");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn zeroizing_secret_bytes_wipes_memory_on_async_cancellation_and_kills_child() {
        let obs1 = std::sync::Arc::new(std::sync::Mutex::new(None::<Vec<u8>>));
        let mut secret = ZeroizingSecretBytes::new(b"synth-tok".to_vec());
        secret.set_zeroize_observer(obs1.clone());
        // Heap allocation stays valid while `secret` lives; confirm Drop zeroes every byte before deallocation.
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _held = secret;
            let _ = rx.await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        task.abort();
        let _ = task.await;
        drop(tx);
        let observed1 = obs1.lock().unwrap().take().expect("Drop observer must fire on task abort");
        assert_eq!(observed1, vec![0u8; 9], "secret bytes must be zeroized before deallocation");

        // Real fake child process cancelled mid-run: ensure secret is wiped AND child is killed & reaped promptly.
        let dir = std::env::temp_dir().join(format!("imcodes-oneshot-kill-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("child.pid");
        let script = format!(
            "tmp='{pid}.tmp'; echo $$ > \"$tmp\" && mv \"$tmp\" '{pid}'; exec sleep 30",
            pid = pid_file.display()
        );
        let (cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let obs2 = std::sync::Arc::new(std::sync::Mutex::new(None::<Vec<u8>>));
        let mut secret2 = ZeroizingSecretBytes::new(b"synthetic-marker-bytes".to_vec());
        secret2.set_zeroize_observer(obs2.clone());
        let expected_len2 = secret2.as_bytes().len();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let pid_check = pid_file.clone();
        let pid_wait_task = tokio::spawn(async move {
            let pid = wait_for_valid_pid_file_for_test(&pid_check, Duration::from_secs(5)).await;
            let _ = cancel_tx.send(1);
            pid
        });
        let run = run_unix_one_shot_command_tracked(
            OsStr::new("/bin/sh"),
            &[OsString::from("-c"), OsString::from(script)],
            Some(secret2),
            deadline,
            &mut cancel_rx,
            Duration::from_secs(3),
        )
        .await;
        let child_pid = pid_wait_task.await.expect("pid waiter must observe valid child pid");
        assert_eq!(run.output.unwrap_err(), UnixOneShotError::CancelledAfterLaunch);
        assert!(run.reaper.is_none());
        let observed2 = obs2.lock().unwrap().take().expect("secret2 Drop observer must fire");
        assert_eq!(observed2, vec![0u8; expected_len2]);
        // Process must already be dead/reaped when run_unix_one_shot_command returns.
        let alive = unsafe { libc::kill(child_pid, 0) } == 0;
        assert!(!alive, "cancelled child process {child_pid} still alive!");

        // Unreaped child within zero reap_grace returns a JoinHandle reaper that cleanly kills & reaps on await.
        let pid_file3 = dir.join("child3.pid");
        let script3 = format!(
            "tmp='{pid}.tmp'; echo $$ > \"$tmp\" && mv \"$tmp\" '{pid}'; exec sleep 30",
            pid = pid_file3.display()
        );
        let (cancel_tx3, mut cancel_rx3) = watch::channel(0u64);
        let pid_check3 = pid_file3.clone();
        let pid_wait_task3 = tokio::spawn(async move {
            let pid = wait_for_valid_pid_file_for_test(&pid_check3, Duration::from_secs(5)).await;
            let _ = cancel_tx3.send(1);
            pid
        });
        let run3 = run_unix_one_shot_command_tracked(
            OsStr::new("/bin/sh"),
            &[OsString::from("-c"), OsString::from(script3)],
            None,
            std::time::Instant::now() + std::time::Duration::from_secs(10),
            &mut cancel_rx3,
            Duration::ZERO,
        )
        .await;
        let child_pid3 = pid_wait_task3.await.expect("pid waiter 3 must observe valid child pid");
        assert_eq!(run3.output.unwrap_err(), UnixOneShotError::CancelledAfterLaunch);
        let reaper = run3.reaper.expect("zero reap_grace must return lingering reaper handle");
        reaper.await.unwrap();
        let alive = unsafe { libc::kill(child_pid3, 0) } == 0;
        assert!(!alive, "child process {child_pid3} still alive after reaper completed!");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_valid_pid_file_ignores_empty_until_populated() {
        let dir = std::env::temp_dir().join(format!("imcodes-pid-wait-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("delayed.pid");
        // Pre-create an empty file to mimic non-atomic creation before flush.
        fs::write(&pid_file, "").unwrap();

        let writer_path = pid_file.clone();
        let writer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let tmp = writer_path.with_extension("pid.tmp");
            fs::write(&tmp, "42424\n").unwrap();
            fs::rename(&tmp, &writer_path).unwrap();
        });

        let observed = wait_for_valid_pid_file_for_test(&pid_file, Duration::from_secs(2)).await;
        writer.await.unwrap();
        assert_eq!(observed, 42424);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn macos_user_control_runtime_dir_creates_chain_and_tightens_idempotently() {
        use std::os::unix::fs::PermissionsExt;

        let my_uid = unsafe { libc::geteuid() };
        if my_uid == 0 {
            return;
        }
        // Budget: "/imcodes-node/user-sessions/" (28) + max u32 (10) + "/remote-desktop/remote-desktop-control.sock" (43) = 81
        let base_guard = ShortUdsTestDir::new(82);
        let base = base_guard.path().to_path_buf();
        let node_root = base.join("imcodes-node");
        let user_root = node_root.join("user-sessions");
        assert!(!node_root.exists());

        let leaf = ensure_macos_user_control_runtime_dir(&user_root, my_uid, Some(my_uid))
            .expect("create full missing post-reboot dir chain");
        let expected_leaf = user_root
            .join(my_uid.to_string())
            .join(MACOS_RD_USER_RUNTIME_LEAF);
        assert_eq!(leaf, expected_leaf);

        assert_eq!(
            fs::symlink_metadata(&node_root).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::symlink_metadata(&user_root).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::symlink_metadata(user_root.join(my_uid.to_string()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
        assert_eq!(
            fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let sock_path = leaf.join(MACOS_RD_CONTROL_SOCKET_NAME);
        let _listener = std::os::unix::net::UnixListener::bind(&sock_path)
            .expect("bind remote-desktop-control.sock inside provisioned dir");
        let log_path = leaf.join("worker-video.log");
        fs::write(&log_path, b"live-log").unwrap();

        // Widen leaf permissions; repeated call must tighten back to 0o700 and preserve live files.
        fs::set_permissions(&leaf, fs::Permissions::from_mode(0o755)).unwrap();
        let leaf_again =
            ensure_macos_user_control_runtime_dir(&user_root, my_uid, Some(my_uid)).unwrap();
        assert_eq!(leaf_again, leaf);
        assert_eq!(
            fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert!(sock_path.exists());
        assert_eq!(fs::read(&log_path).unwrap(), b"live-log");
    }

    #[cfg(unix)]
    #[test]
    fn macos_user_control_runtime_dir_rejects_unsafe_inputs_and_symlinks() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let my_uid = unsafe { libc::geteuid() };
        let base_guard = ShortUdsTestDir::new(82);
        let base = base_guard.path().to_path_buf();
        let node_root = base.join("imcodes-node");
        let user_root = node_root.join("user-sessions");

        // uid == 0 rejected
        assert_eq!(
            ensure_macos_user_control_runtime_dir(&user_root, 0, Some(0)).unwrap_err(),
            "macos_remote_desktop_invalid_user_uid"
        );
        // relative and traversal paths rejected
        assert_eq!(
            ensure_macos_user_control_runtime_dir(Path::new("relative/us"), 501, None).unwrap_err(),
            "macos_remote_desktop_invalid_user_runtime_root"
        );
        assert_eq!(
            ensure_macos_user_control_runtime_dir(Path::new("/tmp/../var/us"), 501, None)
                .unwrap_err(),
            "macos_remote_desktop_invalid_user_runtime_root"
        );
        // path length exceeding MACOS_UNIX_SOCKET_PATH_MAX_BYTES (103) rejected
        let long_root = PathBuf::from(format!("/tmp/{}", "a".repeat(80)));
        assert_eq!(
            ensure_macos_user_control_runtime_dir(&long_root, 501, None).unwrap_err(),
            "macos_remote_desktop_control_socket_path_too_long"
        );

        let target = base.join("sym-target");
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();

        // Symlink at `imcodes-node` parent
        std::os::unix::fs::symlink(&target, &node_root).unwrap();
        assert!(ensure_macos_user_control_runtime_dir(&user_root, my_uid.max(1), None).is_err());
        assert_eq!(
            fs::symlink_metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::remove_file(&node_root).unwrap();

        // Symlink at `user-sessions`
        fs::create_dir(&node_root).unwrap();
        std::os::unix::fs::symlink(&target, &user_root).unwrap();
        assert!(ensure_macos_user_control_runtime_dir(&user_root, my_uid.max(1), None).is_err());
        fs::remove_file(&user_root).unwrap();

        // Symlink at `<uid>`
        fs::create_dir(&user_root).unwrap();
        let uid_for_test = my_uid.max(1);
        let uid_dir = user_root.join(uid_for_test.to_string());
        std::os::unix::fs::symlink(&target, &uid_dir).unwrap();
        assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());
        fs::remove_file(&uid_dir).unwrap();

        // Symlink at `remote-desktop` leaf
        fs::create_dir(&uid_dir).unwrap();
        let leaf = uid_dir.join(MACOS_RD_USER_RUNTIME_LEAF);
        std::os::unix::fs::symlink(&target, &leaf).unwrap();
        assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());
        assert_eq!(
            fs::symlink_metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::remove_file(&leaf).unwrap();

        // Regular file at leaf path
        fs::write(&leaf, b"not-a-dir").unwrap();
        assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());

        // Directory owned by a UID outside allowed_owner_uids is rejected before fchmod/fchown
        let wrong_owner_dir = base.join("wrong-owner");
        fs::create_dir(&wrong_owner_dir).unwrap();
        fs::set_permissions(&wrong_owner_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let other_uid = if my_uid == u32::MAX { 1 } else { my_uid + 1 };
        let err = ensure_owned_dir_nofollow(&wrong_owner_dir, &[other_uid], 0o700, Some(other_uid))
            .unwrap_err();
        assert_eq!(
            err,
            format!("macos_remote_desktop_user_runtime_wrong_owner:actual={my_uid}")
        );
        let meta = fs::symlink_metadata(&wrong_owner_dir).unwrap();
        assert_eq!(meta.uid(), my_uid);
        assert_eq!(meta.permissions().mode() & 0o777, 0o755);
    }

    #[cfg(unix)]
    #[test]
    fn macos_aqua_launch_plan_forwards_runtime_dir_env() {
        let sealed_usr_bin = Path::new("/usr/bin");
        if !is_sealed_root_component_dir(sealed_usr_bin) {
            return;
        }
        let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
        let exe_path = sealed_usr_bin.join("imcodes-edge");
        let root_aqua = MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
            name: "alice".to_string(),
            uid: 503,
            gid: 20,
            home: "/Users/alice".to_string(),
            temp_dir: "/var/folders/xx/T/".to_string(),
            audit_session_id: 100021,
        });
        let runtime_dir = format!("{MACOS_RD_USER_RUNTIME_ROOT}/503/{MACOS_RD_USER_RUNTIME_LEAF}");
        let envs: [(&str, &OsStr); 6] = [
            (MACOS_RD_ENV_SOCKET, OsStr::new("/private/tmp/imcodes-rd-abc/rd-1.sock")),
            (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new("chal_1")),
            (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new("1")),
            (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(MACOS_RD_SESSION_TYPE_AQUA)),
            (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new("100021")),
            (MACOS_RD_ENV_RUNTIME_DIR, OsStr::new(&runtime_dir)),
        ];
        let spec = plan_macos_worker_launch(
            &exe_path,
            &root_aqua,
            Some(sealed_usr_bin),
            Ok(app_path.to_path_buf()),
            &envs,
        )
        .unwrap();
        let expected_env = OsString::from(format!("{MACOS_RD_ENV_RUNTIME_DIR}={runtime_dir}"));
        let idx = spec
            .args
            .iter()
            .position(|a| a == &expected_env)
            .expect("IMCODES_REMOTE_DESKTOP_RUNTIME_DIR must be forwarded via open --env");
        assert_eq!(spec.args[idx - 1], OsString::from("--env"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_bootstrap_exchange_provisions_user_runtime_dir_and_rejects_symlink() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::AsyncReadExt;

        let my_uid = unsafe { libc::geteuid() };
        if my_uid == 0 {
            return;
        }
        struct StaticVerifier {
            uid: u32,
        }
        impl MacosBootstrapPeerVerifier for StaticVerifier {
            fn verify_bootstrap_peer<'a>(
                &'a self,
                _stream: &'a tokio::net::UnixStream,
                _hello: &'a MacosBootstrapHello,
            ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>
            {
                let uid = self.uid;
                Box::pin(async move {
                    Ok((
                        MacosBootstrapVerifiedPeer {
                            uid,
                            audit_session_id: 100055,
                            pid_version: 1,
                            session_type: MacosGraphicalSessionType::LoginWindow,
                            bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                            team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                                .to_string(),
                            designated_requirement:
                                crate::remote_desktop::artifact::apple_designated_requirement(
                                    MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
                                    crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
                                ),
                        },
                        VerifiedUnixProcessIdentity {
                            pid: std::process::id(),
                            uid,
                            #[cfg(target_os = "macos")]
                            start_tvsec: 1,
                            #[cfg(target_os = "macos")]
                            start_tvusec: 0,
                            #[cfg(target_os = "macos")]
                            audit_session_id: Some(100055),
                            #[cfg(target_os = "macos")]
                            pid_version: Some(1),
                        },
                    ))
                })
            }
        }

        let base_guard = ShortUdsTestDir::new(82);
        let base = base_guard.path().to_path_buf();
        let gs_root = base.join("gs");
        let user_root = base.join("us");
        let verifier = StaticVerifier { uid: my_uid };
        let hello = json!({
            "type": MACOS_BOOTSTRAP_MSG_HELLO,
            "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
            "uid": my_uid,
            "auditSessionId": 100055,
            "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            "instanceNonce": generate_nonce_b64url(),
        });
        let hello_bytes = frame_jsonl(&hello, 16 * 1024).unwrap();

        // 1. Missing user-sessions/<uid>/remote-desktop is created before sending the grant frame.
        let (server_stream, mut client_stream) = tokio::net::UnixStream::pair().unwrap();
        let mut ledger = MacosBootstrapLedger::new(gs_root.clone());
        client_stream.write_all(&hello_bytes).await.unwrap();
        let (_peer, grant, _uds_guard, _wl) = exchange_macos_bootstrap_stream_with(
            server_stream,
            &gs_root,
            Some(&user_root),
            1,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_secs(2),
            &verifier,
            &mut ledger,
        )
        .await
        .unwrap();
        let leaf = user_root
            .join(my_uid.to_string())
            .join(MACOS_RD_USER_RUNTIME_LEAF);
        assert!(leaf.is_dir());
        assert_eq!(
            fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let mut grant_buf = Vec::new();
        client_stream.read_to_end(&mut grant_buf).await.unwrap();
        let grant_text = String::from_utf8(grant_buf).unwrap();
        assert!(grant_text.contains(&grant.challenge));

        // 2. Symlink at leaf fails closed without sending any grant frame.
        fs::remove_dir(&leaf).unwrap();
        let target = base.join("evil-target");
        fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, &leaf).unwrap();

        let (server_stream2, mut client_stream2) = tokio::net::UnixStream::pair().unwrap();
        let mut ledger2 = MacosBootstrapLedger::new(gs_root.clone());
        client_stream2.write_all(&hello_bytes).await.unwrap();
        let err = exchange_macos_bootstrap_stream_with(
            server_stream2,
            &gs_root,
            Some(&user_root),
            2,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_secs(2),
            &verifier,
            &mut ledger2,
        )
        .await
        .err()
        .unwrap();
        assert!(err.starts_with("macos_remote_desktop_user_runtime_open:"));
        let mut buf2 = Vec::new();
        client_stream2.read_to_end(&mut buf2).await.unwrap();
        assert!(buf2.is_empty(), "no grant frame may be sent on fail-closed");
    }
}

#[cfg(all(test, unix))]
pub(crate) async fn wait_for_valid_pid_file_for_test(
    pid_file: &Path,
    timeout: Duration,
) -> libc::pid_t {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Ok(raw) = std::fs::read_to_string(pid_file) {
            if let Ok(pid) = raw.trim().parse::<libc::pid_t>() {
                if pid > 0 {
                    return pid;
                }
            }
        }
        if std::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for valid positive pid in {}",
                pid_file.display()
            );
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
