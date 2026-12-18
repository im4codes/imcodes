#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, Mutex, OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

#[cfg(target_os = "linux")]
use crate::config::now_epoch_ms;
#[cfg(not(unix))]
use crate::config::{read_json_state_file, write_json_state_file};
use crate::config::EdgeConfig;
use crate::extension::RemoteDesktopBridge;
#[cfg(target_os = "linux")]
use crate::remote_desktop::artifact::{LinuxSharedLibVerifier, RealLinuxSharedLibVerifier};
use crate::remote_desktop::artifact::{
    run_tail_bounded_command_with_timeout_cancellable, BoundedCommandError,
    WorkerInstallCancelContext,
};
use crate::remote_desktop::ipc::{
    parse_display_var_number, LINUX_DESKTOP_DISPLAY_MARKER_PATH,
    LINUX_DESKTOP_SESSION_SCRIPT_PATH, LINUX_DESKTOP_SESSION_SERVICE_PATH, LINUX_RUNTIME_ROOT_DIR,
};
#[cfg(unix)]
use crate::remote_desktop::ipc::{
    accessible_x11_display_numbers, list_x11_display_numbers, X11_SOCKET_DIR,
};

/// Canonical headless Linux XFCE + Xvfb provisioning script (single source of truth).
pub const INSTALL_LINUX_DESKTOP_SCRIPT: &str =
    include_str!("../../../../scripts/install-linux-desktop-environment.sh");

/// apt, a full XFCE install and the session start can take a while on a slow mirror.
pub const PROVISION_TIMEOUT_MS: u64 = 30 * 60 * 1000;
pub const OUTPUT_TAIL_BYTES: usize = 4096;
pub const LINUX_FALLBACK_DESKTOP_USER: &str = "imcodes-desktop";

pub const UBUNTU_MANUAL_INSTALL_CMD: &str = "sudo apt-get update && sudo apt-get install -y xvfb x11-utils x11-xserver-utils xauth dbus dbus-x11 at-spi2-core libatk-adaptor gir1.2-atspi-2.0 xdotool libx11-6 libxext6 libxtst6 libxfixes3 libxrandr2 xfce4 mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget ca-certificates xfce4-whiskermenu-plugin fonts-noto-core fonts-noto-color-emoji";
pub const CENTOS_MANUAL_INSTALL_CMD: &str = "sudo dnf install -y epel-release && sudo dnf install -y xorg-x11-server-Xvfb xorg-x11-xauth xorg-x11-utils dbus-x11 at-spi2-core at-spi2-atk xdotool xfce4-session xfwm4 xfce4-panel xfdesktop xfce4-terminal thunar mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxPackageManager {
    Apt,
    Dnf,
    Yum,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxDesktopProvisionFailure {
    UnsupportedDistro,
    NoDesktopUser,
    InstallFailed,
    SudoRequired,
    TerminationUnconfirmed,
}

impl LinuxDesktopProvisionFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedDistro => "unsupported_distro",
            Self::NoDesktopUser => "no_desktop_user",
            Self::InstallFailed => "install_failed",
            Self::SudoRequired => "sudo_required",
            Self::TerminationUnconfirmed => "termination_unconfirmed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinuxDesktopProvisionResult {
    Ok {
        user: String,
    },
    Err {
        reason: LinuxDesktopProvisionFailure,
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxDesktopUserProfile {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptExecOutput {
    pub code: i32,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ScriptExecOutcome {
    Completed(ScriptExecOutput),
    TerminationUnconfirmed { detail: String },
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create_private(prefix: &str) -> Result<Self, String> {
        Self::create_private_with(prefix, |p| {
            #[cfg(unix)]
            {
                std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("chmod_temp_dir:{e}"))
            }
            #[cfg(not(unix))]
            {
                let _ = p;
                Ok(())
            }
        })
    }

    fn create_private_with<F>(prefix: &str, post_create: F) -> Result<Self, String>
    where
        F: FnOnce(&Path) -> Result<(), String>,
    {
        let path = std::env::temp_dir().join(format!("{prefix}{}", Uuid::new_v4()));
        let builder = {
            #[allow(unused_mut)]
            let mut b = std::fs::DirBuilder::new();
            #[cfg(unix)]
            b.mode(0o700);
            b
        };
        builder
            .create(&path)
            .map_err(|e| format!("create_temp_dir:{e}"))?;
        let guard = Self { path };
        post_create(guard.path())?;
        Ok(guard)
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

pub fn tail_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

pub fn detect_linux_package_manager_with<F>(exists: F) -> Option<LinuxPackageManager>
where
    F: Fn(&Path) -> bool,
{
    if exists(Path::new("/usr/bin/apt-get")) || exists(Path::new("/bin/apt-get")) {
        return Some(LinuxPackageManager::Apt);
    }
    if exists(Path::new("/usr/bin/dnf")) || exists(Path::new("/bin/dnf")) {
        return Some(LinuxPackageManager::Dnf);
    }
    if exists(Path::new("/usr/bin/yum")) || exists(Path::new("/bin/yum")) {
        return Some(LinuxPackageManager::Yum);
    }
    None
}

pub fn detect_linux_package_manager() -> Option<LinuxPackageManager> {
    detect_linux_package_manager_with(|p| p.exists())
}

/// The installer supports apt-based (Debian/Ubuntu) and dnf/yum-based (CentOS/RHEL) with systemd.
pub fn linux_desktop_provision_supported_with<F>(exists: F) -> bool
where
    F: Fn(&Path) -> bool,
{
    detect_linux_package_manager_with(&exists).is_some()
        && (exists(Path::new("/usr/bin/systemctl")) || exists(Path::new("/bin/systemctl")))
}

pub fn linux_desktop_provision_supported() -> bool {
    linux_desktop_provision_supported_with(|p| p.exists())
}

pub fn get_linux_desktop_manual_install_command(pkg_mgr: Option<LinuxPackageManager>) -> String {
    match pkg_mgr {
        Some(LinuxPackageManager::Dnf) => CENTOS_MANUAL_INSTALL_CMD.to_string(),
        Some(LinuxPackageManager::Yum) => CENTOS_MANUAL_INSTALL_CMD.replace("dnf ", "yum "),
        Some(LinuxPackageManager::Apt) | None => UBUNTU_MANUAL_INSTALL_CMD.to_string(),
    }
}

/// Selects the lowest regular human UID (`1000..65534`, valid GID `1..65534`,
/// real login shell, and existing home directory) matching `src/node/linux-desktop-environment.ts`.
pub fn pick_linux_desktop_user_profile_with<F>(
    passwd: &str,
    is_directory: F,
) -> Option<LinuxDesktopUserProfile>
where
    F: Fn(&Path) -> bool,
{
    let mut candidates: Vec<LinuxDesktopUserProfile> = passwd
        .lines()
        .filter_map(|raw_line| {
            let line = raw_line.trim_end_matches('\r');
            let mut parts = line.split(':');
            let name = parts.next()?;
            let _pw = parts.next()?;
            let uid_text = parts.next()?;
            let gid_text = parts.next()?;
            let _gecos = parts.next()?;
            let home = parts.next()?;
            let shell = parts.next()?;

            if name.is_empty() || home.is_empty() || shell.is_empty() {
                return None;
            }
            let uid = uid_text.parse::<u32>().ok()?;
            let gid = gid_text.parse::<u32>().ok()?;
            if !(1000..65534).contains(&uid) || !(1..65534).contains(&gid) {
                return None;
            }
            if shell.ends_with("nologin") || shell.ends_with("false") {
                return None;
            }
            if !is_directory(Path::new(home)) {
                return None;
            }
            Some(LinuxDesktopUserProfile {
                name: name.to_string(),
                uid,
                gid,
                home: home.to_string(),
            })
        })
        .collect();
    candidates.sort_by_key(|c| c.uid);
    candidates.into_iter().next()
}

pub fn pick_linux_desktop_user_profile(passwd: &str) -> Option<LinuxDesktopUserProfile> {
    pick_linux_desktop_user_profile_with(passwd, |p| p.is_dir())
}

pub fn pick_linux_desktop_user_with<F>(passwd: &str, is_directory: F) -> Option<String>
where
    F: Fn(&Path) -> bool,
{
    pick_linux_desktop_user_profile_with(passwd, is_directory).map(|p| p.name)
}

pub fn pick_linux_desktop_user(passwd: &str) -> Option<String> {
    pick_linux_desktop_user_profile(passwd).map(|p| p.name)
}

pub fn linux_graphical_display_available_with<F>(socket_dir: &Path, list_sockets: F, accessible: &[u32]) -> bool
where
    F: FnOnce(&Path) -> Vec<u32>,
{
    let sockets = list_sockets(socket_dir);
    if sockets.is_empty() {
        return false;
    }
    sockets.iter().any(|n| accessible.contains(n))
}

pub async fn linux_graphical_display_available(socket_dir: &Path) -> bool {
    #[cfg(unix)]
    {
        let sockets = list_x11_display_numbers(socket_dir);
        if sockets.is_empty() {
            return false;
        }
        let accessible = accessible_x11_display_numbers(socket_dir).await;
        sockets.iter().any(|n| accessible.contains(n))
    }
    #[cfg(not(unix))]
    {
        let _ = socket_dir;
        false
    }
}

pub async fn default_linux_graphical_display_available() -> bool {
    #[cfg(unix)]
    {
        linux_graphical_display_available(Path::new(X11_SOCKET_DIR)).await
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// Checks whether the worker binary can resolve all dynamic shared library dependencies.
/// Uses `LD_TRACE_LOADED_OBJECTS=1` (with `ldd` fallback) in the injectable probe seam,
/// and delegates to `RealLinuxSharedLibVerifier` on Linux hosts so `ldd` + `LD_TRACE_LOADED_OBJECTS=1`
/// share one bounded-timeout implementation.
pub fn check_linux_worker_libraries_with<FExists, FProbe>(
    worker_path: &Path,
    exists: FExists,
    mut probe: FProbe,
) -> bool
where
    FExists: FnOnce(&Path) -> bool,
    FProbe: FnMut(&Path, bool) -> Result<String, ()>,
{
    if !exists(worker_path) {
        return false;
    }
    match probe(worker_path, false) {
        Ok(output) => !output.contains("not found"),
        Err(()) => match probe(worker_path, true) {
            Ok(output) => !output.contains("not found"),
            Err(()) => false,
        },
    }
}

pub fn check_linux_worker_libraries(worker_path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        if !worker_path.is_file() {
            return false;
        }
        RealLinuxSharedLibVerifier.verify(worker_path).is_ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = worker_path;
        false
    }
}

pub fn is_linux_root_user() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub(crate) async fn check_linux_passwordless_sudo_cancellable(
    cancel: WorkerInstallCancelContext,
) -> bool {
    if is_linux_root_user() {
        return true;
    }
    #[cfg(unix)]
    {
        let (child_cancel, mut cancel_guard) = cancel.child_scope();
        let join_res = tokio::task::spawn_blocking(move || {
            run_tail_bounded_command_with_timeout_cancellable(
                std::ffi::OsStr::new("sudo"),
                &[std::ffi::OsStr::new("-n"), std::ffi::OsStr::new("true")],
                None,
                Duration::from_secs(3),
                0,
                Some(&child_cancel),
            )
        })
        .await;
        cancel_guard.disarm();
        matches!(join_res, Ok(Ok(out)) if out.status.success())
    }
    #[cfg(not(unix))]
    {
        let _ = cancel;
        false
    }
}

pub async fn check_linux_passwordless_sudo() -> bool {
    check_linux_passwordless_sudo_cancellable(WorkerInstallCancelContext::never()).await
}

pub(crate) async fn run_supervised_tail_command_outcome(
    program: std::ffi::OsString,
    args: Vec<std::ffi::OsString>,
    env_pair: Option<(String, String)>,
    timeout: Duration,
    max_tail_bytes: usize,
    cancel: WorkerInstallCancelContext,
) -> ScriptExecOutcome {
    let (child_cancel, mut cancel_guard) = cancel.child_scope();
    let join_res = tokio::task::spawn_blocking(move || {
        let arg_refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
        let env_ref = env_pair.as_ref().map(|(k, v)| (k.as_str(), v.as_str()));
        run_tail_bounded_command_with_timeout_cancellable(
            program.as_os_str(),
            &arg_refs,
            env_ref,
            timeout,
            max_tail_bytes,
            Some(&child_cancel),
        )
    })
    .await;
    cancel_guard.disarm();

    match join_res {
        Ok(Ok(out)) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
            combined.push_str(&String::from_utf8_lossy(&out.stderr));
            ScriptExecOutcome::Completed(ScriptExecOutput {
                code: out.status.code().unwrap_or(1),
                output: tail_utf8_bytes(&combined, max_tail_bytes),
            })
        }
        Ok(Err(BoundedCommandError::TerminationUnconfirmed)) => {
            ScriptExecOutcome::TerminationUnconfirmed {
                detail: "desktop installer termination could not be confirmed within the current privilege boundary (the elevated task may still be finishing); temporary workspace removed".to_string(),
            }
        }
        Ok(Err(BoundedCommandError::Timeout)) => ScriptExecOutcome::Completed(ScriptExecOutput {
            code: 1,
            output: "desktop installer timed out after 30m".to_string(),
        }),
        Ok(Err(BoundedCommandError::Cancelled)) => ScriptExecOutcome::Completed(ScriptExecOutput {
            code: 1,
            output: "desktop installer cancelled".to_string(),
        }),
        Ok(Err(BoundedCommandError::OutputExceeded)) => {
            ScriptExecOutcome::Completed(ScriptExecOutput {
                code: 1,
                output: "desktop installer output exceeded".to_string(),
            })
        }
        Ok(Err(BoundedCommandError::Spawn(e))) => ScriptExecOutcome::Completed(ScriptExecOutput {
            code: 1,
            output: tail_utf8_bytes(
                &format!("failed to spawn desktop installer: {e}"),
                max_tail_bytes,
            ),
        }),
        Ok(Err(BoundedCommandError::Wait(e))) => ScriptExecOutcome::Completed(ScriptExecOutput {
            code: 1,
            output: tail_utf8_bytes(&format!("desktop installer failed: {e}"), max_tail_bytes),
        }),
        Err(e) => ScriptExecOutcome::Completed(ScriptExecOutput {
            code: 1,
            output: tail_utf8_bytes(&format!("desktop installer task failed: {e}"), max_tail_bytes),
        }),
    }
}

pub(crate) async fn run_supervised_tail_command(
    program: std::ffi::OsString,
    args: Vec<std::ffi::OsString>,
    env_pair: Option<(String, String)>,
    timeout: Duration,
    max_tail_bytes: usize,
    cancel: WorkerInstallCancelContext,
) -> ScriptExecOutput {
    match run_supervised_tail_command_outcome(
        program,
        args,
        env_pair,
        timeout,
        max_tail_bytes,
        cancel,
    )
    .await
    {
        ScriptExecOutcome::Completed(out) => out,
        ScriptExecOutcome::TerminationUnconfirmed { detail } => ScriptExecOutput {
            code: 1,
            output: detail,
        },
    }
}

async fn default_run_script_cancellable(
    script_path: &Path,
    args: &[String],
    cancel: WorkerInstallCancelContext,
) -> ScriptExecOutcome {
    let is_root = is_linux_root_user();
    let (program, mut cmd_args) = if is_root {
        (
            std::ffi::OsString::from("bash"),
            vec![script_path.as_os_str().to_os_string()],
        )
    } else {
        (
            std::ffi::OsString::from("sudo"),
            vec![
                std::ffi::OsString::from("-n"),
                std::ffi::OsString::from("bash"),
                script_path.as_os_str().to_os_string(),
            ],
        )
    };
    cmd_args.extend(args.iter().map(std::ffi::OsString::from));
    run_supervised_tail_command_outcome(
        program,
        cmd_args,
        Some((
            "DEBIAN_FRONTEND".to_string(),
            "noninteractive".to_string(),
        )),
        Duration::from_millis(PROVISION_TIMEOUT_MS),
        OUTPUT_TAIL_BYTES,
        cancel,
    )
    .await
}

fn write_private_script(dir: &Path) -> Result<PathBuf, String> {
    let script_path = dir.join("install-linux-desktop-environment.sh");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o700);
    use std::io::Write;
    let mut file = opts
        .open(&script_path)
        .map_err(|e| format!("open_script:{e}"))?;
    file.write_all(INSTALL_LINUX_DESKTOP_SCRIPT.as_bytes())
        .map_err(|e| format!("write_script:{e}"))?;
    #[cfg(unix)]
    {
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod_script:{e}"))?;
    }
    Ok(script_path)
}

/// Idempotently installs and starts the XFCE + Xvfb desktop session using the
/// embedded `scripts/install-linux-desktop-environment.sh`.
pub(crate) async fn provision_linux_desktop_environment_outcome_with<
    FSup,
    FDetect,
    FElev,
    FutElev,
    FPasswd,
    FPick,
    FRun,
    FutRun,
>(
    supported: FSup,
    detect_pkg_mgr: FDetect,
    can_elevate: FElev,
    read_passwd: FPasswd,
    pick_user: FPick,
    run_script: FRun,
) -> LinuxDesktopProvisionResult
where
    FSup: FnOnce() -> bool,
    FDetect: FnOnce() -> Option<LinuxPackageManager>,
    FElev: FnOnce() -> FutElev,
    FutElev: Future<Output = bool>,
    FPasswd: FnOnce() -> Result<String, String>,
    FPick: FnOnce(&str) -> Option<String>,
    FRun: FnOnce(PathBuf, Vec<String>) -> FutRun,
    FutRun: Future<Output = ScriptExecOutcome>,
{
    if !supported() {
        return LinuxDesktopProvisionResult::Err {
            reason: LinuxDesktopProvisionFailure::UnsupportedDistro,
            detail: None,
        };
    }

    if !can_elevate().await {
        let pkg_mgr = detect_pkg_mgr();
        return LinuxDesktopProvisionResult::Err {
            reason: LinuxDesktopProvisionFailure::SudoRequired,
            detail: Some(get_linux_desktop_manual_install_command(pkg_mgr)),
        };
    }

    let passwd = match read_passwd() {
        Ok(content) => content,
        Err(err) => {
            return LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                detail: Some(err),
            };
        }
    };

    let picked_user = pick_user(&passwd);
    let (user, ensure_user) = match picked_user {
        Some(u) => (u, false),
        None => (LINUX_FALLBACK_DESKTOP_USER.to_string(), true),
    };
    let mut script_args = vec!["--user".to_string(), user.clone()];
    if ensure_user {
        script_args.push("--ensure-user".to_string());
    }

    let temp_dir = match TempDirGuard::create_private("imcodes-desktop-") {
        Ok(d) => d,
        Err(err) => {
            return LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                detail: Some(err),
            };
        }
    };

    let script_path = match write_private_script(temp_dir.path()) {
        Ok(p) => p,
        Err(err) => {
            return LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                detail: Some(err),
            };
        }
    };

    match run_script(script_path, script_args).await {
        ScriptExecOutcome::Completed(res) => {
            if res.code != 0 {
                return LinuxDesktopProvisionResult::Err {
                    reason: LinuxDesktopProvisionFailure::InstallFailed,
                    detail: Some(res.output),
                };
            }
            LinuxDesktopProvisionResult::Ok { user }
        }
        ScriptExecOutcome::TerminationUnconfirmed { detail } => LinuxDesktopProvisionResult::Err {
            reason: LinuxDesktopProvisionFailure::TerminationUnconfirmed,
            detail: Some(detail),
        },
    }
}

pub async fn provision_linux_desktop_environment_with<
    FSup,
    FDetect,
    FElev,
    FutElev,
    FPasswd,
    FPick,
    FRun,
    FutRun,
>(
    supported: FSup,
    detect_pkg_mgr: FDetect,
    can_elevate: FElev,
    read_passwd: FPasswd,
    pick_user: FPick,
    run_script: FRun,
) -> LinuxDesktopProvisionResult
where
    FSup: FnOnce() -> bool,
    FDetect: FnOnce() -> Option<LinuxPackageManager>,
    FElev: FnOnce() -> FutElev,
    FutElev: Future<Output = bool>,
    FPasswd: FnOnce() -> Result<String, String>,
    FPick: FnOnce(&str) -> Option<String>,
    FRun: FnOnce(PathBuf, Vec<String>) -> FutRun,
    FutRun: Future<Output = ScriptExecOutput>,
{
    provision_linux_desktop_environment_outcome_with(
        supported,
        detect_pkg_mgr,
        can_elevate,
        read_passwd,
        pick_user,
        move |script_path, args| async move {
            ScriptExecOutcome::Completed(run_script(script_path, args).await)
        },
    )
    .await
}

pub(crate) async fn provision_linux_desktop_environment_cancellable(
    cancel: WorkerInstallCancelContext,
) -> LinuxDesktopProvisionResult {
    let cancel_elev = cancel.clone();
    provision_linux_desktop_environment_outcome_with(
        linux_desktop_provision_supported,
        detect_linux_package_manager,
        move || {
            let c = cancel_elev;
            async move { is_linux_root_user() || check_linux_passwordless_sudo_cancellable(c).await }
        },
        || std::fs::read_to_string("/etc/passwd").map_err(|e| format!("read_passwd:{e}")),
        pick_linux_desktop_user,
        move |script_path, args| {
            let c = cancel;
            async move { default_run_script_cancellable(&script_path, &args, c).await }
        },
    )
    .await
}

pub async fn provision_linux_desktop_environment() -> LinuxDesktopProvisionResult {
    provision_linux_desktop_environment_cancellable(WorkerInstallCancelContext::never()).await
}

/// Checks whether a Linux host needs headless desktop provisioning (either no accessible X11
/// display or missing worker shared libraries) and provisions it best-effort when needed.
pub async fn ensure_linux_desktop_if_needed_with<FDisp, FutDisp, FLibs, FProv, FutProv>(
    worker_path: Option<&Path>,
    display_available: FDisp,
    libs_available: FLibs,
    provision: FProv,
) -> Option<LinuxDesktopProvisionResult>
where
    FDisp: FnOnce() -> FutDisp,
    FutDisp: Future<Output = bool>,
    FLibs: FnOnce(&Path) -> bool,
    FProv: FnOnce() -> FutProv,
    FutProv: Future<Output = LinuxDesktopProvisionResult>,
{
    let has_display = display_available().await;
    let has_libs = worker_path.is_some_and(libs_available);
    if has_display && has_libs {
        return None;
    }
    Some(provision().await)
}

pub(crate) async fn ensure_linux_desktop_if_needed_cancellable(
    worker_path: Option<&Path>,
    cancel: WorkerInstallCancelContext,
) -> Option<LinuxDesktopProvisionResult> {
    ensure_linux_desktop_if_needed_with(
        worker_path,
        default_linux_graphical_display_available,
        check_linux_worker_libraries,
        move || provision_linux_desktop_environment_cancellable(cancel),
    )
    .await
}

pub async fn ensure_linux_desktop_if_needed(
    worker_path: Option<&Path>,
) -> Option<LinuxDesktopProvisionResult> {
    ensure_linux_desktop_if_needed_cancellable(worker_path, WorkerInstallCancelContext::never()).await
}

// ---------------------------------------------------------------------------
// Managed Linux desktop AT-SPI2 / fixed D-Bus self-heal
// ---------------------------------------------------------------------------

pub const LINUX_DESKTOP_A11Y_VERSION: u32 = 1;
pub const LINUX_DESKTOP_A11Y_VERSION_MARKER_PREFIX: &str = "# imcodes-linux-desktop-a11y-version:";
pub const LINUX_DESKTOP_A11Y_REPAIR_STATE_FILE: &str = "linux-desktop-a11y-repair.json";
pub const LINUX_DESKTOP_XVFB_SERVICE_PATH: &str =
    "/etc/systemd/system/imcodes-desktop-xvfb.service";
pub const LINUX_DESKTOP_A11Y_MAX_ATTEMPTS: u32 = 3;
pub const LINUX_DESKTOP_A11Y_RETRY_BASE_MS: u64 = 5 * 60 * 1000;
pub const LINUX_DESKTOP_A11Y_INITIAL_DELAY_MS: u64 = 20_000;
pub const LINUX_DESKTOP_A11Y_PENDING_INTERVAL_MS: u64 = 5 * 60 * 1000;
pub const LINUX_DESKTOP_A11Y_SETTLED_INTERVAL_MS: u64 = 60 * 60 * 1000;
pub const LINUX_DESKTOP_A11Y_BUS_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
pub const LINUX_DESKTOP_A11Y_BUS_WAIT_POLL: Duration = Duration::from_millis(200);
pub const LINUX_DESKTOP_A11Y_BUS_CONNECT_PROBE_TIMEOUT: Duration = Duration::from_millis(50);
pub const LINUX_DESKTOP_A11Y_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
pub const LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
pub const LINUX_DESKTOP_A11Y_RESTART_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_MANAGED_DESKTOP_RUNTIME_DIR_NAME: &str = "imcodes-desktop";
pub const IMCODES_SKIP_LINUX_DESKTOP_A11Y_REPAIR_ENV: &str =
    "IMCODES_SKIP_LINUX_DESKTOP_A11Y_REPAIR";

pub const AT_SPI_BUS_LAUNCHER_CANDIDATES: [&str; 3] = [
    "/usr/libexec/at-spi-bus-launcher",
    "/usr/lib/at-spi2-core/at-spi-bus-launcher",
    "/usr/lib64/at-spi2-core/at-spi-bus-launcher",
];

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum CachedLinuxDesktopA11yStatus {
    #[default]
    Unknown,
    NotApplicable,
    AlreadyRepaired {
        version: u32,
    },
    CapReached {
        last_reason: Option<String>,
        manual_hint: String,
    },
}

#[derive(Debug, Default)]
pub struct LinuxDesktopA11yCoordination {
    pub desktop_op_gate: Arc<RwLock<()>>,
    pub bus_epoch: AtomicU64,
    pub repair_in_flight: AtomicBool,
    pub repair_lock: Mutex<()>,
    pub cached_status: std::sync::Mutex<CachedLinuxDesktopA11yStatus>,
}

pub fn is_linux_desktop_a11y_attempts_exhausted(state: &LinuxDesktopA11yRepairState) -> bool {
    state.repaired_version != Some(LINUX_DESKTOP_A11Y_VERSION)
        && state.target_version == Some(LINUX_DESKTOP_A11Y_VERSION)
        && state.attempts >= LINUX_DESKTOP_A11Y_MAX_ATTEMPTS
        && state.last_reason.as_deref() != Some("in_progress")
}

impl LinuxDesktopA11yCoordination {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_state_dir(state_dir: &Path) -> Self {
        let coord = Self::new();
        coord.hydrate_from_state_dir(state_dir);
        coord
    }

    pub fn hydrate_from_state_dir(&self, state_dir: &Path) {
        if !should_enable_linux_desktop_a11y_self_heal_env() {
            return;
        }
        let path = resolve_linux_desktop_a11y_repair_state_path(state_dir);
        let state = read_linux_desktop_a11y_repair_state(&path);
        self.update_cached_from_state(&state);
    }

    pub fn update_cached_from_state(&self, state: &LinuxDesktopA11yRepairState) {
        let next = if state.repaired_version == Some(LINUX_DESKTOP_A11Y_VERSION)
            && !state.restart_required
            && !state.bus_verify_pending
        {
            CachedLinuxDesktopA11yStatus::AlreadyRepaired {
                version: LINUX_DESKTOP_A11Y_VERSION,
            }
        } else if is_linux_desktop_a11y_attempts_exhausted(state) {
            CachedLinuxDesktopA11yStatus::CapReached {
                last_reason: state.last_reason.clone(),
                manual_hint: get_at_spi_manual_repair_command(detect_linux_package_manager()),
            }
        } else {
            CachedLinuxDesktopA11yStatus::Unknown
        };
        *self.cached_status.lock().unwrap() = next;
    }

    pub fn set_cached_status(&self, status: CachedLinuxDesktopA11yStatus) {
        *self.cached_status.lock().unwrap() = status;
    }

    pub fn peek_cached_status(&self) -> CachedLinuxDesktopA11yStatus {
        self.cached_status.lock().unwrap().clone()
    }

    pub fn is_ocu_idle(&self) -> bool {
        self.desktop_op_gate.try_write().is_ok()
    }

    pub fn current_bus_epoch(&self) -> u64 {
        self.bus_epoch.load(Ordering::Acquire)
    }

    pub fn bump_bus_epoch(&self) -> u64 {
        self.bus_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxDesktopA11yRepairState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repaired_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<u32>,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reason: Option<String>,
    #[serde(default)]
    pub restart_required: bool,
    #[serde(default)]
    pub bus_verify_pending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceActiveState {
    Active,
    Inactive,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedLinuxDesktopConfig {
    pub display: String,
    pub target_user: Option<String>,
    pub target_home: String,
    pub runtime_dir_name: String,
    pub resolution: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxDesktopA11yRepairPlan {
    pub config: ManagedLinuxDesktopConfig,
    pub missing_at_spi_launcher: bool,
    pub needs_session_script_update: bool,
    pub needs_session_restart: bool,
    pub service_state: ServiceActiveState,
    pub bus_socket_ready: bool,
    pub bus_socket_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinuxManagedDesktopA11yGap {
    NotManagedDesktop,
    UnsafePath { path: PathBuf, reason: &'static str },
    InvalidConfig { detail: String },
    ProbeUnavailable { detail: String },
    UpToDate {
        config: ManagedLinuxDesktopConfig,
        service_state: ServiceActiveState,
        bus_socket_ready: bool,
        bus_socket_path: PathBuf,
    },
    NeedsRepair(LinuxDesktopA11yRepairPlan),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinuxDesktopA11yRepairOutcome {
    UnsupportedPlatform,
    NotManagedDesktop,
    UpToDate,
    AlreadyRepaired,
    Unprivileged,
    UnsafePath(String),
    InvalidConfig(String),
    CapReached,
    RetryWait { remaining_ms: u64 },
    ActiveSession,
    Repaired { restarted_service: bool },
    Failed { reason: &'static str, detail: String },
}

impl LinuxDesktopA11yRepairOutcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::NotManagedDesktop => "not_managed_desktop",
            Self::UpToDate => "up_to_date",
            Self::AlreadyRepaired => "already_repaired",
            Self::Unprivileged => "unprivileged",
            Self::UnsafePath(_) => "unsafe_path",
            Self::InvalidConfig(_) => "invalid_config",
            Self::CapReached => "cap_reached",
            Self::RetryWait { .. } => "retry_wait",
            Self::ActiveSession => "active_session",
            Self::Repaired { .. } => "repaired",
            Self::Failed { reason, .. } => reason,
        }
    }
}

pub fn linux_desktop_a11y_retry_backoff_ms(attempts: u32) -> u64 {
    if attempts == 0 {
        return 0;
    }
    let shift = attempts.saturating_sub(1).min(6);
    LINUX_DESKTOP_A11Y_RETRY_BASE_MS.saturating_mul(1u64 << shift)
}

pub fn resolve_linux_desktop_a11y_repair_state_path(state_dir: &Path) -> PathBuf {
    state_dir.join(LINUX_DESKTOP_A11Y_REPAIR_STATE_FILE)
}

pub fn read_linux_desktop_a11y_repair_state_under(
    trusted_root: &Path,
    path: &Path,
) -> LinuxDesktopA11yRepairState {
    #[cfg(unix)]
    {
        match read_regular_file_under(trusted_root, path) {
            Ok(raw) => serde_json::from_str::<LinuxDesktopA11yRepairState>(&raw).unwrap_or_default(),
            Err(_) => LinuxDesktopA11yRepairState::default(),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = trusted_root;
        read_json_state_file(path)
    }
}

pub fn read_linux_desktop_a11y_repair_state(path: &Path) -> LinuxDesktopA11yRepairState {
    read_linux_desktop_a11y_repair_state_under(Path::new("/"), path)
}

pub fn write_linux_desktop_a11y_repair_state_under(
    trusted_root: &Path,
    path: &Path,
    state: &LinuxDesktopA11yRepairState,
) -> Result<(), String> {
    #[cfg(unix)]
    {
        let serialized = serde_json::to_string(state)
            .map_err(|e| format!("{LINUX_DESKTOP_A11Y_REPAIR_STATE_FILE}_json:{e}"))?;
        let payload = format!("{serialized}\n");
        atomic_write_file_under(
            trusted_root,
            path,
            payload.as_bytes(),
            0o600,
            true,
            false,
        )
    }
    #[cfg(not(unix))]
    {
        let _ = trusted_root;
        write_json_state_file(path, state, LINUX_DESKTOP_A11Y_REPAIR_STATE_FILE)
    }
}

pub fn write_linux_desktop_a11y_repair_state(
    path: &Path,
    state: &LinuxDesktopA11yRepairState,
) -> Result<(), String> {
    write_linux_desktop_a11y_repair_state_under(Path::new("/"), path, state)
}

pub fn parse_managed_desktop_a11y_version(script_content: &str) -> Option<u32> {
    for line in script_content.lines().take(24) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(LINUX_DESKTOP_A11Y_VERSION_MARKER_PREFIX) {
            if let Ok(ver) = rest.trim().parse::<u32>() {
                return Some(ver);
            }
        }
    }
    None
}

fn strip_unquoted_shell_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if !in_single && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_double && ch == '\'' {
            in_single = !in_single;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            continue;
        }
        if !in_single && !in_double && ch == '#' {
            return line[..idx].trim_end();
        }
    }
    line.trim()
}

fn active_shell_lines(script_content: &str) -> Vec<String> {
    script_content
        .lines()
        .map(|l| strip_unquoted_shell_comment(l.trim()))
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn script_has_required_a11y_and_bus_support(script_content: &str) -> bool {
    if !parse_managed_desktop_a11y_version(script_content)
        .is_some_and(|v| v >= LINUX_DESKTOP_A11Y_VERSION)
    {
        return false;
    }
    let active = active_shell_lines(script_content);
    let has_exact = |needle: &str| active.iter().any(|l| l == needle);
    let has_substr = |needle: &str| active.iter().any(|l| l.contains(needle));

    has_exact("export ACCESSIBILITY_ENABLED=1")
        && has_exact("export GNOME_ACCESSIBILITY=1")
        && has_exact("export QT_ACCESSIBILITY=1")
        && has_exact("export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1")
        && has_exact("export NO_AT_BRIDGE=0")
        && active
            .iter()
            .any(|l| l.contains("export GTK_MODULES=") && l.contains("atk-bridge"))
        && has_exact("start_fixed_xdg_dbus_daemon() {")
        && has_exact("if start_fixed_xdg_dbus_daemon; then")
        && has_exact("run_imcodes_session_body() {")
        && has_exact("run_imcodes_session_body")
        && has_substr("at-spi-bus-launcher")
        && has_substr("--launch-immediately")
        && active.iter().any(|l| {
            l.contains("bus_socket=")
                && (l.contains("${XDG_RUNTIME_DIR}/bus") || l.contains("$XDG_RUNTIME_DIR/bus"))
        })
        && has_substr("export DBUS_SESSION_BUS_ADDRESS=")
}

fn strip_shell_var_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn is_valid_x11_display_string(display: &str) -> bool {
    parse_display_var_number(display).is_some()
}

fn is_safe_target_home(home: &str) -> bool {
    !home.is_empty()
        && home.starts_with('/')
        && !home.chars().any(|c| {
            matches!(c, '\0' | '\r' | '\n' | '"' | '\'' | '`' | '$' | '\\') || c.is_control()
        })
}

fn is_safe_runtime_dir_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn parse_exported_shell_var<'a>(script_content: &'a str, var_name: &str) -> Option<&'a str> {
    let prefix = format!("export {var_name}=");
    for raw_line in script_content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            let val_trimmed = rest.trim_start();
            if let Some(quote) = val_trimmed.chars().next().filter(|c| *c == '"' || *c == '\'') {
                if let Some(end_idx) = val_trimmed[1..].find(quote) {
                    return Some(&val_trimmed[1..1 + end_idx]);
                }
                return Some(val_trimmed);
            }
            let unquoted = val_trimmed
                .split_once('#')
                .map(|(head, _)| head)
                .unwrap_or(val_trimmed);
            return Some(strip_shell_var_quotes(unquoted));
        }
    }
    None
}

fn parse_runtime_dir_name_from_script(script_content: &str) -> Option<String> {
    for raw_line in script_content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('#') {
            continue;
        }
        if !trimmed.contains("XDG_RUNTIME_DIR") && !trimmed.contains("REQUESTED_RUNTIME_DIR") {
            continue;
        }
        if let Some(idx) = trimmed.find("/run/") {
            let tail = &trimmed[idx + 5..];
            let candidate: String = tail
                .chars()
                .take_while(|&c| {
                    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')
                })
                .collect();
            if is_safe_runtime_dir_name(&candidate) && candidate != "user" {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn parse_resolution_from_xvfb_unit(unit_content: &str) -> Option<String> {
    for raw_line in unit_content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        let Some(rest) = trimmed.strip_prefix("ExecStart=") else {
            continue;
        };
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        for win in tokens.windows(3) {
            if win[0] == "-screen" && win[1].bytes().all(|b| b.is_ascii_digit()) {
                let res = win[2];
                if !res.is_empty() && res.contains('x') {
                    return Some(res.to_string());
                }
            }
        }
    }
    None
}

pub fn parse_managed_desktop_session_config_with<FPasswdHome>(
    script_content: &str,
    display_marker_content: Option<&str>,
    session_unit_content: Option<&str>,
    xvfb_unit_content: Option<&str>,
    lookup_passwd_home: FPasswdHome,
) -> Result<ManagedLinuxDesktopConfig, String>
where
    FPasswdHome: FnOnce(&str) -> Option<String>,
{
    let display = match parse_exported_shell_var(script_content, "DISPLAY") {
        Some(raw) => {
            if !is_valid_x11_display_string(raw) {
                return Err(format!("invalid_display_in_script:{raw}"));
            }
            raw.to_string()
        }
        None => match display_marker_content.map(str::trim) {
            Some(raw) if !raw.is_empty() => {
                if !is_valid_x11_display_string(raw) {
                    return Err(format!("invalid_display_marker:{raw}"));
                }
                raw.to_string()
            }
            _ => return Err("missing_display".to_string()),
        },
    };

    let parsed_unit = session_unit_content.and_then(|u| {
        let mut user: Option<String> = None;
        let mut runtime_dir_name: Option<String> = None;
        let mut in_service = false;
        for raw_line in u.lines() {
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
            if key == "User" && !val.is_empty() && val != "root" {
                user = Some(val.to_string());
            } else if key == "RuntimeDirectory" && !val.is_empty() {
                if let Some(first) = val.split_whitespace().next() {
                    if is_safe_runtime_dir_name(first) {
                        runtime_dir_name = Some(first.to_string());
                    }
                }
            }
        }
        Some((user, runtime_dir_name))
    });

    let target_user = parsed_unit.as_ref().and_then(|(u, _)| u.clone());
    let runtime_dir_name = parsed_unit
        .as_ref()
        .and_then(|(_, r)| r.clone())
        .or_else(|| parse_runtime_dir_name_from_script(script_content))
        .unwrap_or_else(|| DEFAULT_MANAGED_DESKTOP_RUNTIME_DIR_NAME.to_string());
    if !is_safe_runtime_dir_name(&runtime_dir_name) {
        return Err("invalid_runtime_dir_name".to_string());
    }

    let target_home = match parse_exported_shell_var(script_content, "HOME") {
        Some(raw) => {
            if !is_safe_target_home(raw) {
                return Err("invalid_home_in_script".to_string());
            }
            raw.to_string()
        }
        None => target_user
            .as_deref()
            .and_then(lookup_passwd_home)
            .filter(|h| is_safe_target_home(h))
            .ok_or_else(|| "missing_target_home".to_string())?,
    };

    let resolution = xvfb_unit_content.and_then(parse_resolution_from_xvfb_unit);

    Ok(ManagedLinuxDesktopConfig {
        display,
        target_user,
        target_home,
        runtime_dir_name,
        resolution,
    })
}

pub fn extract_managed_desktop_session_template() -> Result<&'static str, String> {
    const START_MARKER: &str = "cat > /usr/local/lib/imcodes/imcodes-desktop-session.sh <<SESSION\n";
    const END_MARKER: &str = "\nSESSION\n";
    let start_idx = INSTALL_LINUX_DESKTOP_SCRIPT
        .find(START_MARKER)
        .ok_or_else(|| "session_template_start_not_found".to_string())?;
    let body_start = start_idx + START_MARKER.len();
    let rest = &INSTALL_LINUX_DESKTOP_SCRIPT[body_start..];
    let end_rel = rest
        .find(END_MARKER)
        .ok_or_else(|| "session_template_end_not_found".to_string())?;
    Ok(&rest[..end_rel + 1])
}

/// Renders the canonical `/usr/local/lib/imcodes/imcodes-desktop-session.sh` directly from the
/// embedded `scripts/install-linux-desktop-environment.sh` heredoc, preserving `display`,
/// `target_home`, and `runtime_dir_name` with bash unquoted-heredoc unescaping parity.
pub fn render_managed_desktop_session_script(
    display: &str,
    target_home: &str,
    runtime_dir_name: &str,
) -> Result<String, String> {
    if !is_valid_x11_display_string(display) {
        return Err(format!("invalid_display:{display}"));
    }
    if !is_safe_target_home(target_home) {
        return Err("invalid_target_home".to_string());
    }
    if !is_safe_runtime_dir_name(runtime_dir_name) {
        return Err("invalid_runtime_dir_name".to_string());
    }

    let raw = extract_managed_desktop_session_template()?;
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'\n' => {
                    i += 2;
                    continue;
                }
                b'$' | b'`' | b'\\' => {
                    out.push(bytes[i + 1] as char);
                    i += 2;
                    continue;
                }
                _ => {
                    out.push('\\');
                    i += 1;
                    continue;
                }
            }
        }
        if bytes[i] == b'$' {
            let rem = &raw[i + 1..];
            let next_boundary = |suffix_len: usize| -> bool {
                rem.as_bytes()
                    .get(suffix_len)
                    .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
            };
            if rem.starts_with("DISPLAY_NUM") && next_boundary("DISPLAY_NUM".len()) {
                out.push_str(display);
                i += 1 + "DISPLAY_NUM".len();
                continue;
            }
            if rem.starts_with("TARGET_HOME") && next_boundary("TARGET_HOME".len()) {
                out.push_str(target_home);
                i += 1 + "TARGET_HOME".len();
                continue;
            }
            if rem.starts_with("RUNTIME_DIR_NAME") && next_boundary("RUNTIME_DIR_NAME".len()) {
                out.push_str(runtime_dir_name);
                i += 1 + "RUNTIME_DIR_NAME".len();
                continue;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SafePathKind {
    Missing,
    RegularFile,
    Directory,
    Socket,
    Unsafe,
}

#[cfg(unix)]
fn cstring_from_str(s: &str) -> Result<std::ffi::CString, String> {
    std::ffi::CString::new(s).map_err(|_| "nul_in_path".to_string())
}

#[cfg(unix)]
enum DirChainLookup {
    Found(std::os::fd::OwnedFd),
    Missing,
    Unsafe(String),
}

#[cfg(unix)]
fn walk_dir_chain_no_follow(
    trusted_root: &Path,
    dir_path: &Path,
    create_missing: bool,
    create_mode: libc::mode_t,
) -> DirChainLookup {
    use std::os::fd::{AsRawFd, FromRawFd};

    let Ok(rel) = dir_path.strip_prefix(trusted_root) else {
        return DirChainLookup::Unsafe("path_outside_trusted_root".to_string());
    };
    let Some(root_str) = trusted_root.to_str() else {
        return DirChainLookup::Unsafe("non_utf8_trusted_root".to_string());
    };
    let Ok(c_root) = cstring_from_str(root_str) else {
        return DirChainLookup::Unsafe("nul_in_trusted_root".to_string());
    };
    let root_fd = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        let err = std::io::Error::last_os_error();
        return if err.raw_os_error() == Some(libc::ENOENT) {
            DirChainLookup::Missing
        } else {
            DirChainLookup::Unsafe(format!("open_root:{err}"))
        };
    }
    let mut cur_fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(root_fd) };
    for comp in rel.components() {
        match comp {
            std::path::Component::CurDir => continue,
            std::path::Component::Normal(seg) => {
                let Some(seg_str) = seg.to_str() else {
                    return DirChainLookup::Unsafe("non_utf8_segment".to_string());
                };
                let Ok(c_seg) = cstring_from_str(seg_str) else {
                    return DirChainLookup::Unsafe("nul_in_segment".to_string());
                };
                let mut next_fd = unsafe {
                    libc::openat(
                        cur_fd.as_raw_fd(),
                        c_seg.as_ptr(),
                        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    )
                };
                if next_fd < 0 {
                    let err = std::io::Error::last_os_error();
                    if create_missing && err.raw_os_error() == Some(libc::ENOENT) {
                        let mk = unsafe {
                            libc::mkdirat(cur_fd.as_raw_fd(), c_seg.as_ptr(), create_mode)
                        };
                        if mk < 0 {
                            let mk_err = std::io::Error::last_os_error();
                            if mk_err.raw_os_error() != Some(libc::EEXIST) {
                                return DirChainLookup::Unsafe(format!("mkdirat:{mk_err}"));
                            }
                        }
                        next_fd = unsafe {
                            libc::openat(
                                cur_fd.as_raw_fd(),
                                c_seg.as_ptr(),
                                libc::O_RDONLY
                                    | libc::O_DIRECTORY
                                    | libc::O_NOFOLLOW
                                    | libc::O_CLOEXEC,
                            )
                        };
                        if next_fd < 0 {
                            let err2 = std::io::Error::last_os_error();
                            return DirChainLookup::Unsafe(format!("openat_after_mkdir:{err2}"));
                        }
                    } else if err.raw_os_error() == Some(libc::ENOENT) {
                        return DirChainLookup::Missing;
                    } else {
                        return DirChainLookup::Unsafe(format!("openat({seg_str}):{err}"));
                    }
                }
                cur_fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(next_fd) };
            }
            _ => return DirChainLookup::Unsafe("unsafe_path_component".to_string()),
        }
    }
    DirChainLookup::Found(cur_fd)
}

#[cfg(unix)]
fn fstatat_no_follow(
    dir_fd: &std::os::fd::OwnedFd,
    name: &str,
) -> Result<Option<libc::stat>, String> {
    use std::os::fd::AsRawFd;
    let c_name = cstring_from_str(name)?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            dir_fd.as_raw_fd(),
            c_name.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ENOENT) {
            return Ok(None);
        }
        return Err(format!("fstatat({name}):{err}"));
    }
    Ok(Some(st))
}

#[cfg(unix)]
fn safe_kind_from_stat(st: &libc::stat) -> SafePathKind {
    match st.st_mode & libc::S_IFMT {
        libc::S_IFLNK => SafePathKind::Unsafe,
        libc::S_IFREG => SafePathKind::RegularFile,
        libc::S_IFDIR => SafePathKind::Directory,
        libc::S_IFSOCK => SafePathKind::Socket,
        _ => SafePathKind::Unsafe,
    }
}

pub fn inspect_path_hierarchy_no_follow(trusted_root: &Path, path: &Path) -> SafePathKind {
    #[cfg(unix)]
    {
        if path == trusted_root {
            return match walk_dir_chain_no_follow(trusted_root, path, false, 0) {
                DirChainLookup::Found(_) => SafePathKind::Directory,
                DirChainLookup::Missing => SafePathKind::Missing,
                DirChainLookup::Unsafe(_) => SafePathKind::Unsafe,
            };
        }
        let Some(parent) = path.parent() else {
            return SafePathKind::Unsafe;
        };
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            return SafePathKind::Unsafe;
        };
        let parent_fd = match walk_dir_chain_no_follow(trusted_root, parent, false, 0) {
            DirChainLookup::Found(fd) => fd,
            DirChainLookup::Missing => return SafePathKind::Missing,
            DirChainLookup::Unsafe(_) => return SafePathKind::Unsafe,
        };
        match fstatat_no_follow(&parent_fd, name) {
            Ok(Some(st)) => safe_kind_from_stat(&st),
            Ok(None) => SafePathKind::Missing,
            Err(_) => SafePathKind::Unsafe,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = trusted_root;
        inspect_path_no_follow(path)
    }
}

#[cfg(unix)]
fn read_regular_file_under(trusted_root: &Path, path: &Path) -> Result<String, String> {
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd};

    let parent = path
        .parent()
        .ok_or_else(|| "missing_parent".to_string())?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "invalid_filename".to_string())?;
    let parent_fd = match walk_dir_chain_no_follow(trusted_root, parent, false, 0) {
        DirChainLookup::Found(fd) => fd,
        DirChainLookup::Missing => return Err("not_found".to_string()),
        DirChainLookup::Unsafe(e) => return Err(e),
    };
    let c_name = cstring_from_str(name)?;
    let fd = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            c_name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(format!("openat({name}):{}", std::io::Error::last_os_error()));
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(file.as_raw_fd(), &mut st) } < 0 {
        return Err(format!("fstat({name}):{}", std::io::Error::last_os_error()));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err("not_a_regular_file".to_string());
    }
    let mut buf = String::new();
    file.read_to_string(&mut buf)
        .map_err(|e| format!("read({name}):{e}"))?;
    Ok(buf)
}

#[cfg(unix)]
fn atomic_write_file_under(
    trusted_root: &Path,
    path: &Path,
    content: &[u8],
    mode: libc::mode_t,
    create_parent_dirs: bool,
    require_existing_regular: bool,
) -> Result<(), String> {
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd};

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "missing_parent".to_string())?;
    let target_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "invalid_filename".to_string())?;
    let parent_fd = match walk_dir_chain_no_follow(trusted_root, parent, create_parent_dirs, 0o700) {
        DirChainLookup::Found(fd) => fd,
        DirChainLookup::Missing => return Err("parent_missing".to_string()),
        DirChainLookup::Unsafe(e) => return Err(format!("parent_unsafe:{e}")),
    };

    match fstatat_no_follow(&parent_fd, target_name)? {
        Some(st) => {
            if safe_kind_from_stat(&st) != SafePathKind::RegularFile {
                return Err("target_symlink_or_non_regular".to_string());
            }
        }
        None => {
            if require_existing_regular {
                return Err("target_missing".to_string());
            }
        }
    }

    let tmp_name = format!(".{target_name}.{}.{}.tmp", std::process::id(), Uuid::new_v4());
    let c_tmp = cstring_from_str(&tmp_name)?;
    let c_target = cstring_from_str(target_name)?;

    let tmp_fd = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            c_tmp.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if tmp_fd < 0 {
        return Err(format!("openat_tmp:{}", std::io::Error::last_os_error()));
    }
    let write_res = (|| -> Result<(), String> {
        let mut file = unsafe { std::fs::File::from_raw_fd(tmp_fd) };
        file.write_all(content)
            .map_err(|e| format!("write_tmp:{e}"))?;
        file.sync_all().map_err(|e| format!("sync_tmp:{e}"))?;
        if unsafe { libc::fchmod(file.as_raw_fd(), mode) } < 0 {
            return Err(format!("fchmod_tmp:{}", std::io::Error::last_os_error()));
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        unsafe { libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0) };
        return Err(err);
    }

    match fstatat_no_follow(&parent_fd, target_name)? {
        Some(st) if safe_kind_from_stat(&st) != SafePathKind::RegularFile => {
            unsafe { libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0) };
            return Err("target_became_unsafe_before_rename".to_string());
        }
        None if require_existing_regular => {
            unsafe { libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0) };
            return Err("target_vanished_before_rename".to_string());
        }
        _ => {}
    }

    let ren = unsafe {
        libc::renameat(
            parent_fd.as_raw_fd(),
            c_tmp.as_ptr(),
            parent_fd.as_raw_fd(),
            c_target.as_ptr(),
        )
    };
    if ren < 0 {
        let err = std::io::Error::last_os_error();
        unsafe { libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0) };
        return Err(format!("renameat:{err}"));
    }
    Ok(())
}

pub fn inspect_path_no_follow(path: &Path) -> SafePathKind {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return SafePathKind::Missing,
        Err(_) => return SafePathKind::Unsafe,
    };
    let ft = meta.file_type();
    if ft.is_symlink() {
        return SafePathKind::Unsafe;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if ft.is_socket() {
            return SafePathKind::Socket;
        }
    }
    if meta.is_file() {
        SafePathKind::RegularFile
    } else if meta.is_dir() {
        SafePathKind::Directory
    } else {
        SafePathKind::Unsafe
    }
}

pub fn find_at_spi_bus_launcher_with<F>(path_var: Option<&str>, is_safe_exec: F) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    for cand in AT_SPI_BUS_LAUNCHER_CANDIDATES {
        let p = Path::new(cand);
        if is_safe_exec(p) {
            return Some(p.to_path_buf());
        }
    }
    if let Some(raw_path) = path_var {
        for dir in std::env::split_paths(raw_path) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let cand = dir.join("at-spi-bus-launcher");
            if is_safe_exec(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

pub fn is_safe_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub fn default_find_at_spi_bus_launcher() -> Option<PathBuf> {
    let path_var = std::env::var("PATH").ok();
    find_at_spi_bus_launcher_with(path_var.as_deref(), is_safe_executable_file)
}

#[cfg(unix)]
fn connect_unix_socket_bounded(socket_path: &Path, timeout: Duration) -> bool {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let path_bytes = socket_path.as_os_str().as_bytes();
    if path_bytes.is_empty() || path_bytes.contains(&0) {
        return false;
    }
    let mut un: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if path_bytes.len() >= un.sun_path.len() {
        return false;
    }
    un.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (idx, &byte) in path_bytes.iter().enumerate() {
        un.sun_path[idx] = byte as libc::c_char;
    }
    let sun_path_offset = std::mem::offset_of!(libc::sockaddr_un, sun_path);
    let addr_len = (sun_path_offset + path_bytes.len() + 1) as libc::socklen_t;

    let raw_fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw_fd < 0 {
        return false;
    }
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let fd = owned_fd.as_raw_fd();

    let fd_flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if fd_flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC) } < 0 {
        return false;
    }
    let fl_flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if fl_flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, fl_flags | libc::O_NONBLOCK) } < 0 {
        return false;
    }

    let rc = unsafe {
        libc::connect(
            fd,
            (&un as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
            addr_len,
        )
    };
    if rc == 0 {
        return true;
    }

    let mut errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
    if errno != libc::EINPROGRESS && errno != libc::EAGAIN && errno != libc::EWOULDBLOCK {
        return false;
    }
    if timeout.is_zero() {
        return false;
    }

    let is_peer_connected = || -> bool {
        let mut peer: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        let mut peer_len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
        unsafe {
            libc::getpeername(
                fd,
                (&mut peer as *mut libc::sockaddr_un).cast::<libc::sockaddr>(),
                &mut peer_len,
            ) == 0
        }
    };

    let deadline = std::time::Instant::now() + timeout;
    loop {
        let now = std::time::Instant::now();
        if now >= deadline {
            return false;
        }
        let rem = deadline.saturating_duration_since(now);
        if errno == libc::EAGAIN || errno == libc::EWOULDBLOCK {
            // Linux AF_UNIX returns EAGAIN synchronously when the listener accept backlog is full;
            // retrying connect() (never poll() on an unconnected socket which sees POLLOUT|POLLHUP)
            // keeps the probe bounded and unfooled by unconnected socket state.
            std::thread::sleep(rem.min(Duration::from_millis(5)));
            if std::time::Instant::now() > deadline {
                return false;
            }
            let retry_rc = unsafe {
                libc::connect(
                    fd,
                    (&un as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                    addr_len,
                )
            };
            if retry_rc == 0 {
                return true;
            }
            errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if errno == libc::EAGAIN || errno == libc::EWOULDBLOCK || errno == libc::EINPROGRESS {
                continue;
            }
            return false;
        }

        let rem_ms = rem.as_millis().clamp(1, i32::MAX as u128) as libc::c_int;
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLOUT,
            revents: 0,
        };
        let prc = unsafe { libc::poll(&mut pfd, 1, rem_ms) };
        if prc < 0 {
            let poll_err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if poll_err == libc::EINTR {
                continue;
            }
            return false;
        }
        if prc == 0 {
            return false;
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
            return false;
        }
        let mut so_err: libc::c_int = 0;
        let mut so_len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        if unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_ERROR,
                (&mut so_err as *mut libc::c_int).cast::<libc::c_void>(),
                &mut so_len,
            )
        } < 0
        {
            return false;
        }
        return so_err == 0 && (pfd.revents & libc::POLLOUT) != 0 && is_peer_connected();
    }
}

pub fn is_live_bus_unix_socket_under_with_timeout(
    trusted_root: &Path,
    socket_path: &Path,
    expected_uid: Option<u32>,
    connect_timeout: Duration,
) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let Some(parent) = socket_path.parent() else {
            return false;
        };
        let Some(name) = socket_path.file_name().and_then(|s| s.to_str()) else {
            return false;
        };
        let DirChainLookup::Found(parent_fd) = walk_dir_chain_no_follow(trusted_root, parent, false, 0) else {
            return false;
        };
        let mut parent_st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(parent_fd.as_raw_fd(), &mut parent_st) } < 0 {
            return false;
        }
        if (parent_st.st_mode & 0o077) != 0 {
            return false;
        }
        if let Some(uid) = expected_uid {
            if parent_st.st_uid != uid {
                return false;
            }
        }
        let Ok(Some(sock_st)) = fstatat_no_follow(&parent_fd, name) else {
            return false;
        };
        if safe_kind_from_stat(&sock_st) != SafePathKind::Socket {
            return false;
        }
        if let Some(uid) = expected_uid {
            if sock_st.st_uid != uid {
                return false;
            }
        }
        // Verify an active D-Bus listener is actually accepting connections without blocking
        // indefinitely if its accept backlog is full or the daemon is stalled.
        connect_unix_socket_bounded(socket_path, connect_timeout)
    }
    #[cfg(not(unix))]
    {
        let _ = (trusted_root, socket_path, expected_uid, connect_timeout);
        false
    }
}

pub fn is_live_bus_unix_socket_under(
    trusted_root: &Path,
    socket_path: &Path,
    expected_uid: Option<u32>,
) -> bool {
    is_live_bus_unix_socket_under_with_timeout(
        trusted_root,
        socket_path,
        expected_uid,
        LINUX_DESKTOP_A11Y_BUS_CONNECT_PROBE_TIMEOUT,
    )
}

pub fn is_safe_bus_unix_socket(socket_path: &Path, expected_uid: Option<u32>) -> bool {
    is_live_bus_unix_socket_under(Path::new("/"), socket_path, expected_uid)
}

#[derive(Debug, Clone)]
pub struct LinuxDesktopInspectPaths {
    pub trusted_root: PathBuf,
    pub session_script_path: PathBuf,
    pub display_marker_path: PathBuf,
    pub session_service_path: PathBuf,
    pub xvfb_service_path: PathBuf,
    pub runtime_root_dir: PathBuf,
}

impl Default for LinuxDesktopInspectPaths {
    fn default() -> Self {
        Self {
            trusted_root: PathBuf::from("/"),
            session_script_path: PathBuf::from(LINUX_DESKTOP_SESSION_SCRIPT_PATH),
            display_marker_path: PathBuf::from(LINUX_DESKTOP_DISPLAY_MARKER_PATH),
            session_service_path: PathBuf::from(LINUX_DESKTOP_SESSION_SERVICE_PATH),
            xvfb_service_path: PathBuf::from(LINUX_DESKTOP_XVFB_SERVICE_PATH),
            runtime_root_dir: PathBuf::from(LINUX_RUNTIME_ROOT_DIR),
        }
    }
}

pub trait LinuxDesktopEnvironmentProbe: Send + Sync {
    fn inspect_path(&self, trusted_root: &Path, path: &Path) -> SafePathKind;
    fn read_file(&self, trusted_root: &Path, path: &Path) -> Result<String, String>;
    fn find_at_spi_launcher(&self) -> Option<PathBuf>;
    fn service_active_state(&self) -> A11yBoxFuture<'_, ServiceActiveState>;
    fn is_bus_socket_ready(
        &self,
        trusted_root: &Path,
        socket_path: &Path,
        expected_uid: Option<u32>,
    ) -> A11yBoxFuture<'_, bool>;
    fn lookup_user_home_and_uid(&self, username: &str) -> Option<(u32, String)>;
}

pub struct RealLinuxDesktopEnvironmentProbe;

impl LinuxDesktopEnvironmentProbe for RealLinuxDesktopEnvironmentProbe {
    fn inspect_path(&self, trusted_root: &Path, path: &Path) -> SafePathKind {
        inspect_path_hierarchy_no_follow(trusted_root, path)
    }

    fn read_file(&self, trusted_root: &Path, path: &Path) -> Result<String, String> {
        #[cfg(unix)]
        {
            read_regular_file_under(trusted_root, path)
        }
        #[cfg(not(unix))]
        {
            let _ = trusted_root;
            if inspect_path_no_follow(path) != SafePathKind::RegularFile {
                return Err("unsafe_or_missing_file".to_string());
            }
            std::fs::read_to_string(path).map_err(|e| format!("read_file:{e}"))
        }
    }

    fn find_at_spi_launcher(&self) -> Option<PathBuf> {
        default_find_at_spi_bus_launcher()
    }

    fn service_active_state(&self) -> A11yBoxFuture<'_, ServiceActiveState> {
        Box::pin(async move {
            #[cfg(target_os = "linux")]
            {
                let res = tokio::task::spawn_blocking(|| {
                    run_tail_bounded_command_with_timeout_cancellable(
                        std::ffi::OsStr::new("systemctl"),
                        &[
                            std::ffi::OsStr::new("is-active"),
                            std::ffi::OsStr::new("imcodes-desktop-session.service"),
                        ],
                        None,
                        LINUX_DESKTOP_A11Y_PROBE_TIMEOUT,
                        1024,
                        None,
                    )
                })
                .await;
                match res {
                    Ok(Ok(out)) => {
                        let status_text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if out.status.success() && status_text == "active" {
                            ServiceActiveState::Active
                        } else if matches!(
                            status_text.as_str(),
                            "inactive" | "failed" | "deactivating"
                        ) {
                            ServiceActiveState::Inactive
                        } else {
                            ServiceActiveState::Unknown
                        }
                    }
                    _ => ServiceActiveState::Unknown,
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                ServiceActiveState::Unknown
            }
        })
    }

    fn is_bus_socket_ready(
        &self,
        trusted_root: &Path,
        socket_path: &Path,
        expected_uid: Option<u32>,
    ) -> A11yBoxFuture<'_, bool> {
        let trusted_root = trusted_root.to_path_buf();
        let socket_path = socket_path.to_path_buf();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                is_live_bus_unix_socket_under(&trusted_root, &socket_path, expected_uid)
            })
            .await
            .unwrap_or(false)
        })
    }

    fn lookup_user_home_and_uid(&self, username: &str) -> Option<(u32, String)> {
        #[cfg(unix)]
        {
            crate::user_context::lookup_unix_user(username)
                .ok()
                .map(|u| (u.uid, u.home_dir))
        }
        #[cfg(not(unix))]
        {
            let _ = username;
            None
        }
    }
}

pub async fn detect_managed_linux_desktop_a11y_gap_with(
    paths: &LinuxDesktopInspectPaths,
    probe: &dyn LinuxDesktopEnvironmentProbe,
) -> LinuxManagedDesktopA11yGap {
    let root = &paths.trusted_root;
    if let Some(parent) = paths.session_script_path.parent() {
        match probe.inspect_path(root, parent) {
            SafePathKind::Missing => return LinuxManagedDesktopA11yGap::NotManagedDesktop,
            SafePathKind::Directory => {}
            SafePathKind::Unsafe | SafePathKind::RegularFile | SafePathKind::Socket => {
                return LinuxManagedDesktopA11yGap::UnsafePath {
                    path: parent.to_path_buf(),
                    reason: "session_script_parent_unsafe",
                };
            }
        }
    }

    match probe.inspect_path(root, &paths.session_script_path) {
        SafePathKind::Missing => return LinuxManagedDesktopA11yGap::NotManagedDesktop,
        SafePathKind::RegularFile => {}
        SafePathKind::Unsafe | SafePathKind::Directory | SafePathKind::Socket => {
            return LinuxManagedDesktopA11yGap::UnsafePath {
                path: paths.session_script_path.clone(),
                reason: "session_script_unsafe",
            };
        }
    }

    let script_content = match probe.read_file(root, &paths.session_script_path) {
        Ok(c) => c,
        Err(err) => return LinuxManagedDesktopA11yGap::InvalidConfig { detail: err },
    };

    let display_marker_content = match probe.inspect_path(root, &paths.display_marker_path) {
        SafePathKind::Missing => None,
        SafePathKind::RegularFile => probe.read_file(root, &paths.display_marker_path).ok(),
        SafePathKind::Unsafe | SafePathKind::Directory | SafePathKind::Socket => {
            return LinuxManagedDesktopA11yGap::UnsafePath {
                path: paths.display_marker_path.clone(),
                reason: "display_marker_unsafe",
            };
        }
    };

    let session_unit_content = match probe.inspect_path(root, &paths.session_service_path) {
        SafePathKind::RegularFile => probe.read_file(root, &paths.session_service_path).ok(),
        SafePathKind::Unsafe => {
            return LinuxManagedDesktopA11yGap::UnsafePath {
                path: paths.session_service_path.clone(),
                reason: "session_service_unsafe",
            };
        }
        _ => None,
    };
    let xvfb_unit_content = match probe.inspect_path(root, &paths.xvfb_service_path) {
        SafePathKind::RegularFile => probe.read_file(root, &paths.xvfb_service_path).ok(),
        _ => None,
    };

    let config = match parse_managed_desktop_session_config_with(
        &script_content,
        display_marker_content.as_deref(),
        session_unit_content.as_deref(),
        xvfb_unit_content.as_deref(),
        |user| probe.lookup_user_home_and_uid(user).map(|(_, h)| h),
    ) {
        Ok(cfg) => cfg,
        Err(detail) => return LinuxManagedDesktopA11yGap::InvalidConfig { detail },
    };

    let expected_uid = config
        .target_user
        .as_deref()
        .and_then(|u| probe.lookup_user_home_and_uid(u).map(|(uid, _)| uid));
    let bus_socket_path = paths
        .runtime_root_dir
        .join(&config.runtime_dir_name)
        .join("bus");

    let missing_at_spi_launcher = probe.find_at_spi_launcher().is_none();
    let needs_session_script_update = !script_has_required_a11y_and_bus_support(&script_content);
    let service_state = probe.service_active_state().await;
    let bus_socket_ready = probe
        .is_bus_socket_ready(root, &bus_socket_path, expected_uid)
        .await;

    if !missing_at_spi_launcher
        && !needs_session_script_update
        && service_state == ServiceActiveState::Unknown
        && !bus_socket_ready
    {
        return LinuxManagedDesktopA11yGap::ProbeUnavailable {
            detail: "systemctl is-active probe failed or timed out while bus socket is unavailable".to_string(),
        };
    }

    let needs_session_restart = service_state == ServiceActiveState::Active
        && (missing_at_spi_launcher || needs_session_script_update || !bus_socket_ready);

    if !missing_at_spi_launcher && !needs_session_script_update && !needs_session_restart {
        return LinuxManagedDesktopA11yGap::UpToDate {
            config,
            service_state,
            bus_socket_ready,
            bus_socket_path,
        };
    }

    LinuxManagedDesktopA11yGap::NeedsRepair(LinuxDesktopA11yRepairPlan {
        config,
        missing_at_spi_launcher,
        needs_session_script_update,
        needs_session_restart,
        service_state,
        bus_socket_ready,
        bus_socket_path,
    })
}

pub async fn detect_managed_linux_desktop_a11y_gap() -> LinuxManagedDesktopA11yGap {
    detect_managed_linux_desktop_a11y_gap_with(
        &LinuxDesktopInspectPaths::default(),
        &RealLinuxDesktopEnvironmentProbe,
    )
    .await
}

/// Atomically replaces an existing non-symlink managed `imcodes-desktop-session.sh` file
/// under `trusted_root`, walking every ancestor directory with `O_NOFOLLOW` and enforcing `0o755`.
pub fn atomic_replace_managed_desktop_session_script_under(
    trusted_root: &Path,
    script_path: &Path,
    content: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    {
        atomic_write_file_under(
            trusted_root,
            script_path,
            content.as_bytes(),
            0o755,
            false,
            true,
        )
    }
    #[cfg(not(unix))]
    {
        let _ = (trusted_root, script_path, content);
        Err("unsupported_platform".to_string())
    }
}

pub fn atomic_replace_managed_desktop_session_script(
    script_path: &Path,
    content: &str,
) -> Result<(), String> {
    atomic_replace_managed_desktop_session_script_under(Path::new("/"), script_path, content)
}

pub type A11yBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub struct RdIdleCommitGuard {
    _ocu_write_guard: Option<OwnedRwLockWriteGuard<()>>,
    on_drop: Option<Box<dyn FnOnce() + Send>>,
}

impl RdIdleCommitGuard {
    pub fn new<F: FnOnce() + Send + 'static>(
        ocu_write_guard: Option<OwnedRwLockWriteGuard<()>>,
        f: F,
    ) -> Self {
        Self {
            _ocu_write_guard: ocu_write_guard,
            on_drop: Some(Box::new(f)),
        }
    }

    pub fn noop() -> Self {
        Self {
            _ocu_write_guard: None,
            on_drop: None,
        }
    }
}

impl Drop for RdIdleCommitGuard {
    fn drop(&mut self) {
        if let Some(f) = self.on_drop.take() {
            f();
        }
    }
}

pub trait LinuxDesktopA11yRepairHooks: Send + Sync {
    fn is_linux(&self) -> bool;
    fn is_privileged(&self) -> bool;
    fn now_ms(&self) -> u64;
    fn detect_gap(&self) -> A11yBoxFuture<'_, LinuxManagedDesktopA11yGap>;
    fn detect_package_manager(&self) -> Option<LinuxPackageManager>;
    fn read_state(&self) -> LinuxDesktopA11yRepairState;
    fn write_state(&self, state: &LinuxDesktopA11yRepairState) -> Result<(), String>;
    fn is_idle_for_repair(&self) -> A11yBoxFuture<'_, bool>;
    fn try_acquire_restart_fence(&self) -> A11yBoxFuture<'_, Option<RdIdleCommitGuard>>;
    fn install_at_spi2_packages(&self, pkg_mgr: LinuxPackageManager) -> A11yBoxFuture<'_, Result<(), String>>;
    fn write_session_script(&self, content: &str) -> A11yBoxFuture<'_, Result<(), String>>;
    fn restart_session_service(&self) -> A11yBoxFuture<'_, Result<(), String>>;
    fn wait_for_bus_socket(
        &self,
        bus_socket_path: &Path,
        expected_user: Option<&str>,
    ) -> A11yBoxFuture<'_, Result<(), String>>;
    fn on_service_restarted(&self) {}
    fn sleep(&self, ms: u64) -> A11yBoxFuture<'_, ()>;
}

pub async fn repair_managed_linux_desktop_a11y_with(
    hooks: &dyn LinuxDesktopA11yRepairHooks,
    shutdown_rx: Option<&watch::Receiver<bool>>,
) -> LinuxDesktopA11yRepairOutcome {
    if !hooks.is_linux() {
        return LinuxDesktopA11yRepairOutcome::UnsupportedPlatform;
    }
    if shutdown_rx.is_some_and(|rx| *rx.borrow()) {
        return LinuxDesktopA11yRepairOutcome::Failed {
            reason: "shutdown",
            detail: "shutdown requested".to_string(),
        };
    }

    let prev_state = hooks.read_state();
    let same_target = prev_state.target_version == Some(LINUX_DESKTOP_A11Y_VERSION);
    let prev_attempts = if same_target { prev_state.attempts } else { 0 };
    let prev_restart_required = same_target && prev_state.restart_required;
    let prev_bus_verify_pending = same_target && prev_state.bus_verify_pending;

    if prev_state.repaired_version == Some(LINUX_DESKTOP_A11Y_VERSION)
        && !prev_restart_required
        && !prev_bus_verify_pending
    {
        return LinuxDesktopA11yRepairOutcome::AlreadyRepaired;
    }

    let initial_gap = hooks.detect_gap().await;
    let mut plan = match initial_gap {
        LinuxManagedDesktopA11yGap::NotManagedDesktop => {
            return LinuxDesktopA11yRepairOutcome::NotManagedDesktop;
        }
        LinuxManagedDesktopA11yGap::UnsafePath { path, reason } => {
            return LinuxDesktopA11yRepairOutcome::UnsafePath(format!(
                "{reason}:{}",
                path.display()
            ));
        }
        LinuxManagedDesktopA11yGap::InvalidConfig { detail } => {
            return LinuxDesktopA11yRepairOutcome::InvalidConfig(detail);
        }
        LinuxManagedDesktopA11yGap::ProbeUnavailable { detail } => {
            if prev_attempts >= LINUX_DESKTOP_A11Y_MAX_ATTEMPTS {
                return LinuxDesktopA11yRepairOutcome::CapReached;
            }
            if !hooks.is_privileged() {
                return LinuxDesktopA11yRepairOutcome::Unprivileged;
            }
            return LinuxDesktopA11yRepairOutcome::Failed {
                reason: "service_probe_unavailable",
                detail,
            };
        }
        LinuxManagedDesktopA11yGap::UpToDate {
            config,
            service_state,
            bus_socket_ready,
            bus_socket_path,
        } => {
            if !prev_restart_required && !prev_bus_verify_pending {
                return LinuxDesktopA11yRepairOutcome::UpToDate;
            }
            if !hooks.is_privileged() {
                return LinuxDesktopA11yRepairOutcome::Unprivileged;
            }
            // Previous attempt left a pending restart or unverified bus socket.
            if prev_restart_required {
                match service_state {
                    ServiceActiveState::Active => LinuxDesktopA11yRepairPlan {
                        config,
                        missing_at_spi_launcher: false,
                        needs_session_script_update: false,
                        needs_session_restart: true,
                        service_state,
                        bus_socket_ready,
                        bus_socket_path,
                    },
                    ServiceActiveState::Unknown => {
                        if prev_attempts >= LINUX_DESKTOP_A11Y_MAX_ATTEMPTS {
                            return LinuxDesktopA11yRepairOutcome::CapReached;
                        }
                        return LinuxDesktopA11yRepairOutcome::Failed {
                            reason: "service_probe_unavailable",
                            detail: "systemctl active state unknown while pending desktop restart exists".to_string(),
                        };
                    }
                    ServiceActiveState::Inactive => {
                        // Service is cleanly inactive, so next start will load the updated script.
                        let now_ms = hooks.now_ms();
                        let done_state = LinuxDesktopA11yRepairState {
                            repaired_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                            target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                            attempts: prev_attempts.max(1),
                            last_attempt_at_ms: Some(prev_state.last_attempt_at_ms.unwrap_or(now_ms)),
                            last_reason: Some("repaired".to_string()),
                            restart_required: false,
                            bus_verify_pending: false,
                        };
                        if let Err(detail) = hooks.write_state(&done_state) {
                            return LinuxDesktopA11yRepairOutcome::Failed {
                                reason: "write_state_failed",
                                detail,
                            };
                        }
                        return LinuxDesktopA11yRepairOutcome::Repaired {
                            restarted_service: false,
                        };
                    }
                }
            } else {
                // Only `prev_bus_verify_pending` was pending (restart already ran earlier), and
                // `UpToDate` confirmed live bus socket is now up (or service became inactive).
                let now_ms = hooks.now_ms();
                let done_state = LinuxDesktopA11yRepairState {
                    repaired_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                    target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                    attempts: prev_attempts.max(1),
                    last_attempt_at_ms: Some(prev_state.last_attempt_at_ms.unwrap_or(now_ms)),
                    last_reason: Some("repaired".to_string()),
                    restart_required: false,
                    bus_verify_pending: false,
                };
                if let Err(detail) = hooks.write_state(&done_state) {
                    return LinuxDesktopA11yRepairOutcome::Failed {
                        reason: "write_state_failed",
                        detail,
                    };
                }
                return LinuxDesktopA11yRepairOutcome::Repaired {
                    restarted_service: false,
                };
            }
        }
        LinuxManagedDesktopA11yGap::NeedsRepair(plan) => plan,
    };

    if !hooks.is_privileged() {
        return LinuxDesktopA11yRepairOutcome::Unprivileged;
    }

    if prev_attempts >= LINUX_DESKTOP_A11Y_MAX_ATTEMPTS {
        return LinuxDesktopA11yRepairOutcome::CapReached;
    }

    let now_ms = hooks.now_ms();
    if prev_attempts > 0 {
        if let Some(last_attempt_at_ms) = prev_state.last_attempt_at_ms {
            let backoff = linux_desktop_a11y_retry_backoff_ms(prev_attempts);
            let elapsed = now_ms.saturating_sub(last_attempt_at_ms);
            if elapsed < backoff {
                return LinuxDesktopA11yRepairOutcome::RetryWait {
                    remaining_ms: backoff - elapsed,
                };
            }
        }
    }

    if !hooks.is_idle_for_repair().await {
        return LinuxDesktopA11yRepairOutcome::ActiveSession;
    }

    let attempt_num = prev_attempts.saturating_add(1);
    let mut restart_required_state =
        prev_restart_required || plan.missing_at_spi_launcher || plan.needs_session_script_update || plan.needs_session_restart;
    let mut bus_verify_pending_state = prev_bus_verify_pending;

    let in_progress_state = LinuxDesktopA11yRepairState {
        repaired_version: None,
        target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
        attempts: attempt_num,
        last_attempt_at_ms: Some(now_ms),
        last_reason: Some("in_progress".to_string()),
        restart_required: restart_required_state,
        bus_verify_pending: bus_verify_pending_state,
    };
    if let Err(detail) = hooks.write_state(&in_progress_state) {
        return LinuxDesktopA11yRepairOutcome::Failed {
            reason: "write_state_failed",
            detail,
        };
    }

    let record_failure =
        |reason: &'static str, detail: String, rr: bool, bvp: bool| {
            let fail_state = LinuxDesktopA11yRepairState {
                repaired_version: None,
                target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                attempts: attempt_num,
                last_attempt_at_ms: Some(now_ms),
                last_reason: Some(format!("{reason}: {detail}")),
                restart_required: rr,
                bus_verify_pending: bvp,
            };
            let _ = hooks.write_state(&fail_state);
            LinuxDesktopA11yRepairOutcome::Failed { reason, detail }
        };

    if plan.missing_at_spi_launcher {
        let Some(pkg_mgr) = hooks.detect_package_manager() else {
            return record_failure(
                "unsupported_pkg_mgr",
                "no apt-get/dnf/yum found for at-spi2-core install".to_string(),
                restart_required_state,
                bus_verify_pending_state,
            );
        };
        if let Err(detail) = hooks.install_at_spi2_packages(pkg_mgr).await {
            return record_failure(
                "install_at_spi2_failed",
                detail,
                restart_required_state,
                bus_verify_pending_state,
            );
        }
    }

    // Re-probe managed script/config right before replacing session script so we never overwrite
    // a host change made while package installation was running.
    if plan.needs_session_script_update {
        let fresh_gap = hooks.detect_gap().await;
        match fresh_gap {
            LinuxManagedDesktopA11yGap::NotManagedDesktop => {
                return LinuxDesktopA11yRepairOutcome::NotManagedDesktop;
            }
            LinuxManagedDesktopA11yGap::UnsafePath { path, reason } => {
                return record_failure(
                    "unsafe_path",
                    format!("{reason}:{}", path.display()),
                    false,
                    false,
                );
            }
            LinuxManagedDesktopA11yGap::InvalidConfig { detail } => {
                return record_failure("invalid_config", detail, false, false);
            }
            LinuxManagedDesktopA11yGap::NeedsRepair(fresh_plan) => {
                plan = fresh_plan;
            }
            LinuxManagedDesktopA11yGap::UpToDate { config, service_state, bus_socket_ready, bus_socket_path } => {
                plan = LinuxDesktopA11yRepairPlan {
                    config,
                    missing_at_spi_launcher: false,
                    needs_session_script_update: false,
                    needs_session_restart: restart_required_state && service_state == ServiceActiveState::Active,
                    service_state,
                    bus_socket_ready,
                    bus_socket_path,
                };
            }
            LinuxManagedDesktopA11yGap::ProbeUnavailable { detail } => {
                return record_failure(
                    "service_probe_unavailable",
                    detail,
                    restart_required_state,
                    bus_verify_pending_state,
                );
            }
        }

        if plan.needs_session_script_update {
            let rendered_script = match render_managed_desktop_session_script(
                &plan.config.display,
                &plan.config.target_home,
                &plan.config.runtime_dir_name,
            ) {
                Ok(s) => s,
                Err(detail) => {
                    return record_failure(
                        "invalid_config",
                        detail,
                        restart_required_state,
                        bus_verify_pending_state,
                    );
                }
            };
            if let Err(detail) = hooks.write_session_script(&rendered_script).await {
                return record_failure(
                    "write_session_script_failed",
                    detail,
                    restart_required_state,
                    bus_verify_pending_state,
                );
            }
            restart_required_state = true;
        }
    }

    // Re-probe service active state & socket health right before restart decision so a service
    // stopped during package install is NOT resurrected and a needed restart is never dropped.
    let post_install_gap = hooks.detect_gap().await;
    let (fresh_service_state, fresh_bus_ready, fresh_bus_path, fresh_target_user) =
        match post_install_gap {
            LinuxManagedDesktopA11yGap::NotManagedDesktop => {
                return LinuxDesktopA11yRepairOutcome::NotManagedDesktop;
            }
            LinuxManagedDesktopA11yGap::UnsafePath { path, reason } => {
                return record_failure(
                    "unsafe_path",
                    format!("{reason}:{}", path.display()),
                    false,
                    false,
                );
            }
            LinuxManagedDesktopA11yGap::InvalidConfig { detail } => {
                return record_failure("invalid_config", detail, false, false);
            }
            LinuxManagedDesktopA11yGap::ProbeUnavailable { detail } => {
                return record_failure(
                    "service_probe_unavailable",
                    detail,
                    restart_required_state,
                    bus_verify_pending_state,
                );
            }
            LinuxManagedDesktopA11yGap::UpToDate {
                config,
                service_state,
                bus_socket_ready,
                bus_socket_path,
            } => (
                service_state,
                bus_socket_ready,
                bus_socket_path,
                config.target_user,
            ),
            LinuxManagedDesktopA11yGap::NeedsRepair(p) => {
                if p.missing_at_spi_launcher {
                    return record_failure(
                        "missing_at_spi_launcher_after_install",
                        "at-spi-bus-launcher still missing after package installation".to_string(),
                        restart_required_state || p.needs_session_restart,
                        bus_verify_pending_state,
                    );
                }
                if p.needs_session_script_update {
                    return record_failure(
                        "session_script_still_needs_update",
                        "managed desktop session script still lacks AT-SPI2/D-Bus setup".to_string(),
                        true,
                        bus_verify_pending_state,
                    );
                }
                (
                    p.service_state,
                    p.bus_socket_ready,
                    p.bus_socket_path,
                    p.config.target_user,
                )
            }
        };

    let should_restart_now = match fresh_service_state {
        ServiceActiveState::Active => restart_required_state || !fresh_bus_ready,
        ServiceActiveState::Inactive => false,
        ServiceActiveState::Unknown => {
            return record_failure(
                "service_probe_unavailable",
                "systemctl active state unknown before restart".to_string(),
                restart_required_state,
                bus_verify_pending_state,
            );
        }
    };

    let mut restarted_service = false;
    if should_restart_now {
        let Some(_fence_guard) = hooks.try_acquire_restart_fence().await else {
            // Preserve restart_required_state so next idle run restarts even if script+launcher look up-to-date.
            let deferred_state = LinuxDesktopA11yRepairState {
                repaired_version: None,
                target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
                attempts: prev_attempts,
                last_attempt_at_ms: prev_state.last_attempt_at_ms,
                last_reason: Some("active_session_deferred".to_string()),
                restart_required: true,
                bus_verify_pending: bus_verify_pending_state,
            };
            let _ = hooks.write_state(&deferred_state);
            return LinuxDesktopA11yRepairOutcome::ActiveSession;
        };

        let pre_restart_state = LinuxDesktopA11yRepairState {
            repaired_version: None,
            target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
            attempts: attempt_num,
            last_attempt_at_ms: Some(now_ms),
            last_reason: Some("restarting_session".to_string()),
            restart_required: true,
            bus_verify_pending: true,
        };
        if let Err(detail) = hooks.write_state(&pre_restart_state) {
            return LinuxDesktopA11yRepairOutcome::Failed {
                reason: "write_state_failed",
                detail,
            };
        }

        if let Err(detail) = hooks.restart_session_service().await {
            return record_failure("restart_session_failed", detail, true, bus_verify_pending_state);
        }
        // Invalidate any cached OcuMcpClient IMMEDIATELY after restart succeeds, regardless of
        // whether bus wait succeeds within 10s, because the previous D-Bus daemon was replaced.
        hooks.on_service_restarted();
        restarted_service = true;
        restart_required_state = false;
        bus_verify_pending_state = true;

        if let Err(detail) = hooks
            .wait_for_bus_socket(&fresh_bus_path, fresh_target_user.as_deref())
            .await
        {
            return record_failure(
                "bus_socket_timeout",
                detail,
                restart_required_state,
                bus_verify_pending_state,
            );
        }
        bus_verify_pending_state = false;
    } else if fresh_service_state == ServiceActiveState::Inactive {
        // Service is cleanly inactive; next start will load updated script.
        restart_required_state = false;
        bus_verify_pending_state = false;
    }

    let done_state = LinuxDesktopA11yRepairState {
        repaired_version: Some(LINUX_DESKTOP_A11Y_VERSION),
        target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
        attempts: attempt_num,
        last_attempt_at_ms: Some(now_ms),
        last_reason: Some("repaired".to_string()),
        restart_required: restart_required_state,
        bus_verify_pending: bus_verify_pending_state,
    };
    if let Err(detail) = hooks.write_state(&done_state) {
        return LinuxDesktopA11yRepairOutcome::Failed {
            reason: "write_state_failed",
            detail,
        };
    }

    LinuxDesktopA11yRepairOutcome::Repaired { restarted_service }
}

pub fn get_at_spi_manual_repair_command(pkg_mgr: Option<LinuxPackageManager>) -> String {
    match pkg_mgr {
        Some(LinuxPackageManager::Dnf) => {
            "sudo dnf install -y at-spi2-core at-spi2-atk && sudo systemctl try-restart imcodes-desktop-session.service".to_string()
        }
        Some(LinuxPackageManager::Yum) => {
            "sudo yum install -y at-spi2-core at-spi2-atk && sudo systemctl try-restart imcodes-desktop-session.service".to_string()
        }
        Some(LinuxPackageManager::Apt) | None => {
            "sudo apt-get update && sudo apt-get install -y at-spi2-core libatk-adaptor && sudo systemctl try-restart imcodes-desktop-session.service".to_string()
        }
    }
}

#[cfg(target_os = "linux")]
pub struct RealLinuxDesktopA11yRepairHooks {
    pub state_dir: PathBuf,
    pub bridge: Arc<dyn RemoteDesktopBridge>,
    pub coord: Arc<LinuxDesktopA11yCoordination>,
    pub paths: LinuxDesktopInspectPaths,
}

#[cfg(unix)]
async fn wait_for_bus_socket_with_timeout(
    trusted_root: &Path,
    bus_socket_path: &Path,
    expected_uid: Option<u32>,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(format!(
                "live bus socket did not become ready at {} within {:?}",
                bus_socket_path.display(),
                timeout
            ));
        }
        let remaining = deadline.saturating_duration_since(now);
        let probe_cap = remaining.min(LINUX_DESKTOP_A11Y_BUS_CONNECT_PROBE_TIMEOUT);
        let probe_root = trusted_root.to_path_buf();
        let probe_sock = bus_socket_path.to_path_buf();
        let probe_res = tokio::time::timeout(
            remaining,
            tokio::task::spawn_blocking(move || {
                is_live_bus_unix_socket_under_with_timeout(
                    &probe_root,
                    &probe_sock,
                    expected_uid,
                    probe_cap,
                )
            }),
        )
        .await;
        let is_live = matches!(probe_res, Ok(Ok(true)));
        if tokio::time::Instant::now() > deadline {
            return Err(format!(
                "live bus socket did not become ready at {} within {:?}",
                bus_socket_path.display(),
                timeout
            ));
        }
        if is_live {
            return Ok(());
        }
        let now_after = tokio::time::Instant::now();
        if now_after >= deadline {
            return Err(format!(
                "live bus socket did not become ready at {} within {:?}",
                bus_socket_path.display(),
                timeout
            ));
        }
        let sleep_for = poll_interval.min(deadline.saturating_duration_since(now_after));
        if sleep_for.is_zero() {
            return Err(format!(
                "live bus socket did not become ready at {} within {:?}",
                bus_socket_path.display(),
                timeout
            ));
        }
        tokio::time::sleep(sleep_for).await;
    }
}

#[cfg(target_os = "linux")]
impl RealLinuxDesktopA11yRepairHooks {
    async fn run_cmd(program: &str, args: &[&str], timeout: Duration) -> Result<(), String> {
        let res = run_supervised_tail_command(
            std::ffi::OsString::from(program),
            args.iter().map(std::ffi::OsString::from).collect(),
            Some(("DEBIAN_FRONTEND".to_string(), "noninteractive".to_string())),
            timeout,
            OUTPUT_TAIL_BYTES,
            WorkerInstallCancelContext::never(),
        )
        .await;
        if res.code == 0 {
            Ok(())
        } else {
            Err(format!("exit={} out={}", res.code, res.output.trim()))
        }
    }
}

#[cfg(target_os = "linux")]
impl LinuxDesktopA11yRepairHooks for RealLinuxDesktopA11yRepairHooks {
    fn is_linux(&self) -> bool {
        true
    }

    fn is_privileged(&self) -> bool {
        is_linux_root_user()
    }

    fn now_ms(&self) -> u64 {
        now_epoch_ms()
    }

    fn detect_gap(&self) -> A11yBoxFuture<'_, LinuxManagedDesktopA11yGap> {
        Box::pin(async move {
            detect_managed_linux_desktop_a11y_gap_with(&self.paths, &RealLinuxDesktopEnvironmentProbe)
                .await
        })
    }

    fn detect_package_manager(&self) -> Option<LinuxPackageManager> {
        detect_linux_package_manager()
    }

    fn read_state(&self) -> LinuxDesktopA11yRepairState {
        let p = resolve_linux_desktop_a11y_repair_state_path(&self.state_dir);
        read_linux_desktop_a11y_repair_state_under(&self.paths.trusted_root, &p)
    }

    fn write_state(&self, state: &LinuxDesktopA11yRepairState) -> Result<(), String> {
        let p = resolve_linux_desktop_a11y_repair_state_path(&self.state_dir);
        let res = write_linux_desktop_a11y_repair_state_under(&self.paths.trusted_root, &p, state);
        if res.is_ok() {
            self.coord.update_cached_from_state(state);
        }
        res
    }

    fn is_idle_for_repair(&self) -> A11yBoxFuture<'_, bool> {
        Box::pin(async move {
            if !self.coord.is_ocu_idle() {
                return false;
            }
            if self.bridge.is_upgrade_blocked() {
                return false;
            }
            self.bridge
                .try_run_when_idle_sync(Box::new(|| Ok(())))
                .await
                .is_ok()
        })
    }

    fn try_acquire_restart_fence(&self) -> A11yBoxFuture<'_, Option<RdIdleCommitGuard>> {
        Box::pin(async move {
            let Ok(ocu_write_guard) = Arc::clone(&self.coord.desktop_op_gate).try_write_owned() else {
                return None;
            };
            if self
                .bridge
                .try_run_when_idle_sync(Box::new(|| Ok(())))
                .await
                .is_err()
            {
                return None;
            }
            if !self.bridge.try_begin_node_upgrade_commit() {
                return None;
            }
            let bridge = Arc::clone(&self.bridge);
            Some(RdIdleCommitGuard::new(Some(ocu_write_guard), move || {
                bridge.end_node_upgrade_commit();
            }))
        })
    }

    fn install_at_spi2_packages(
        &self,
        pkg_mgr: LinuxPackageManager,
    ) -> A11yBoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            match pkg_mgr {
                LinuxPackageManager::Apt => {
                    let _ = Self::run_cmd(
                        "apt-get",
                        &["update", "-qq"],
                        LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT,
                    )
                    .await;
                    Self::run_cmd(
                        "apt-get",
                        &[
                            "install",
                            "-y",
                            "-qq",
                            "-o",
                            "DPkg::Lock::Timeout=60",
                            "at-spi2-core",
                        ],
                        LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT,
                    )
                    .await?;
                    for opt in [
                        "libatk-adaptor",
                        "libatk-bridge2.0-0",
                        "libatk-bridge2.0-0t64",
                        "gir1.2-atspi-2.0",
                        "xdotool",
                        "dbus",
                        "dbus-daemon",
                    ] {
                        let _ = Self::run_cmd(
                            "apt-get",
                            &["install", "-y", "-qq", "-o", "DPkg::Lock::Timeout=60", opt],
                            LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT,
                        )
                        .await;
                    }
                }
                LinuxPackageManager::Dnf | LinuxPackageManager::Yum => {
                    let bin = match pkg_mgr {
                        LinuxPackageManager::Dnf => "dnf",
                        LinuxPackageManager::Yum => "yum",
                        LinuxPackageManager::Apt => unreachable!(),
                    };
                    Self::run_cmd(
                        bin,
                        &["install", "-y", "-q", "at-spi2-core"],
                        LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT,
                    )
                    .await?;
                    for opt in ["at-spi2-atk", "xdotool", "dbus-daemon", "dbus"] {
                        let _ = Self::run_cmd(
                            bin,
                            &["install", "-y", "-q", opt],
                            LINUX_DESKTOP_A11Y_INSTALL_TIMEOUT,
                        )
                        .await;
                    }
                }
            }
            if default_find_at_spi_bus_launcher().is_none() {
                return Err("at-spi-bus-launcher still missing after package install".to_string());
            }
            Ok(())
        })
    }

    fn write_session_script(&self, content: &str) -> A11yBoxFuture<'_, Result<(), String>> {
        let trusted_root = self.paths.trusted_root.clone();
        let script_path = self.paths.session_script_path.clone();
        let owned = content.to_string();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                atomic_replace_managed_desktop_session_script_under(
                    &trusted_root,
                    &script_path,
                    &owned,
                )
            })
            .await
            .map_err(|e| format!("write_session_script_join:{e}"))?
        })
    }

    fn restart_session_service(&self) -> A11yBoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            Self::run_cmd(
                "systemctl",
                &["try-restart", "imcodes-desktop-session.service"],
                LINUX_DESKTOP_A11Y_RESTART_TIMEOUT,
            )
            .await
        })
    }

    fn wait_for_bus_socket(
        &self,
        bus_socket_path: &Path,
        expected_user: Option<&str>,
    ) -> A11yBoxFuture<'_, Result<(), String>> {
        let trusted_root = self.paths.trusted_root.clone();
        let bus_path = bus_socket_path.to_path_buf();
        let expected_uid = expected_user
            .and_then(|u| crate::user_context::lookup_unix_user(u).ok().map(|p| p.uid));
        Box::pin(async move {
            wait_for_bus_socket_with_timeout(
                &trusted_root,
                &bus_path,
                expected_uid,
                LINUX_DESKTOP_A11Y_BUS_WAIT_TIMEOUT,
                LINUX_DESKTOP_A11Y_BUS_WAIT_POLL,
            )
            .await
        })
    }

    fn on_service_restarted(&self) {
        self.coord.bump_bus_epoch();
    }

    fn sleep(&self, ms: u64) -> A11yBoxFuture<'_, ()> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        })
    }
}

#[cfg(target_os = "linux")]
pub async fn run_linux_desktop_a11y_repair_once(
    state_dir: PathBuf,
    bridge: Arc<dyn RemoteDesktopBridge>,
    coord: Arc<LinuxDesktopA11yCoordination>,
    shutdown_rx: Option<&watch::Receiver<bool>>,
) -> LinuxDesktopA11yRepairOutcome {
    if !should_enable_linux_desktop_a11y_self_heal_env() {
        return LinuxDesktopA11yRepairOutcome::UnsupportedPlatform;
    }
    let _single_flight = coord.repair_lock.lock().await;
    let hooks = RealLinuxDesktopA11yRepairHooks {
        state_dir: state_dir.clone(),
        bridge,
        coord: Arc::clone(&coord),
        paths: LinuxDesktopInspectPaths::default(),
    };
    let outcome = repair_managed_linux_desktop_a11y_with(&hooks, shutdown_rx).await;
    match &outcome {
        LinuxDesktopA11yRepairOutcome::NotManagedDesktop
        | LinuxDesktopA11yRepairOutcome::UnsupportedPlatform => {
            coord.set_cached_status(CachedLinuxDesktopA11yStatus::NotApplicable);
        }
        LinuxDesktopA11yRepairOutcome::AlreadyRepaired => {
            coord.set_cached_status(CachedLinuxDesktopA11yStatus::AlreadyRepaired {
                version: LINUX_DESKTOP_A11Y_VERSION,
            });
        }
        LinuxDesktopA11yRepairOutcome::CapReached => {
            let st = read_linux_desktop_a11y_repair_state(
                &resolve_linux_desktop_a11y_repair_state_path(&state_dir),
            );
            coord.set_cached_status(CachedLinuxDesktopA11yStatus::CapReached {
                last_reason: st.last_reason,
                manual_hint: get_at_spi_manual_repair_command(detect_linux_package_manager()),
            });
        }
        LinuxDesktopA11yRepairOutcome::Repaired { .. } => {
            coord.set_cached_status(CachedLinuxDesktopA11yStatus::AlreadyRepaired {
                version: LINUX_DESKTOP_A11Y_VERSION,
            });
        }
        _ => {
            coord.hydrate_from_state_dir(&state_dir);
        }
    }
    outcome
}

#[cfg(not(target_os = "linux"))]
pub async fn run_linux_desktop_a11y_repair_once(
    _state_dir: PathBuf,
    _bridge: Arc<dyn RemoteDesktopBridge>,
    _coord: Arc<LinuxDesktopA11yCoordination>,
    _shutdown_rx: Option<&watch::Receiver<bool>>,
) -> LinuxDesktopA11yRepairOutcome {
    LinuxDesktopA11yRepairOutcome::UnsupportedPlatform
}

pub fn should_spawn_linux_desktop_a11y_repair_task(
    is_linux: bool,
    imcodes_home: Option<&str>,
    skip_flag: Option<&str>,
) -> bool {
    is_linux
        && imcodes_home.is_none_or(|v| v.trim().is_empty())
        && skip_flag.is_none_or(|v| v.trim() != "1")
}

pub fn should_enable_linux_desktop_a11y_self_heal_env() -> bool {
    let imcodes_home = std::env::var(crate::macos_privacy::IMCODES_HOME_ENV).ok();
    let skip_flag = std::env::var(IMCODES_SKIP_LINUX_DESKTOP_A11Y_REPAIR_ENV).ok();
    should_spawn_linux_desktop_a11y_repair_task(
        cfg!(target_os = "linux"),
        imcodes_home.as_deref(),
        skip_flag.as_deref(),
    )
}

pub fn next_linux_desktop_a11y_delay_ms(outcome: &LinuxDesktopA11yRepairOutcome) -> u64 {
    match outcome {
        LinuxDesktopA11yRepairOutcome::ActiveSession | LinuxDesktopA11yRepairOutcome::Failed { .. } => {
            LINUX_DESKTOP_A11Y_PENDING_INTERVAL_MS
        }
        LinuxDesktopA11yRepairOutcome::RetryWait { remaining_ms } => {
            (*remaining_ms).clamp(1_000, LINUX_DESKTOP_A11Y_SETTLED_INTERVAL_MS)
        }
        _ => LINUX_DESKTOP_A11Y_SETTLED_INTERVAL_MS,
    }
}

async fn run_linux_desktop_a11y_scheduler_loop(
    state_dir: PathBuf,
    bridge: Arc<dyn RemoteDesktopBridge>,
    coord: Arc<LinuxDesktopA11yCoordination>,
    mut shutdown_rx: watch::Receiver<bool>,
    initial_delay_ms: u64,
) {
    if *shutdown_rx.borrow() {
        return;
    }
    let interrupted = tokio::select! {
        changed = shutdown_rx.changed() => changed.is_err() || *shutdown_rx.borrow(),
        _ = tokio::time::sleep(Duration::from_millis(initial_delay_ms)) => *shutdown_rx.borrow(),
    };
    if interrupted {
        return;
    }

    let mut last_logged = String::new();
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        let outcome = run_linux_desktop_a11y_repair_once(
            state_dir.clone(),
            Arc::clone(&bridge),
            Arc::clone(&coord),
            Some(&shutdown_rx),
        )
        .await;
        if *shutdown_rx.borrow() {
            return;
        }
        let tag = outcome.as_str().to_string();
        if tag != last_logged
            || matches!(
                outcome,
                LinuxDesktopA11yRepairOutcome::Repaired { .. }
                    | LinuxDesktopA11yRepairOutcome::Failed { .. }
            )
        {
            match &outcome {
                LinuxDesktopA11yRepairOutcome::NotManagedDesktop
                | LinuxDesktopA11yRepairOutcome::UpToDate
                | LinuxDesktopA11yRepairOutcome::AlreadyRepaired
                | LinuxDesktopA11yRepairOutcome::UnsupportedPlatform => {}
                LinuxDesktopA11yRepairOutcome::Repaired { restarted_service } => eprintln!(
                    "imcodes-edge: linux_desktop_a11y_repair outcome=repaired restarted_service={restarted_service}"
                ),
                LinuxDesktopA11yRepairOutcome::Failed { reason, detail } => eprintln!(
                    "imcodes-edge: linux_desktop_a11y_repair outcome=failed reason={reason} detail={detail}"
                ),
                other => eprintln!(
                    "imcodes-edge: linux_desktop_a11y_repair outcome={}",
                    other.as_str()
                ),
            }
            last_logged = tag;
        }

        let delay_ms = next_linux_desktop_a11y_delay_ms(&outcome);
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    return;
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
        }
    }
}

pub fn spawn_linux_desktop_a11y_repair_task(
    cfg: EdgeConfig,
    bridge: Arc<dyn RemoteDesktopBridge>,
    coord: Arc<LinuxDesktopA11yCoordination>,
    shutdown_rx: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    if !should_enable_linux_desktop_a11y_self_heal_env() {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        Some(tokio::spawn(run_linux_desktop_a11y_scheduler_loop(
            cfg.state_dir,
            bridge,
            coord,
            shutdown_rx,
            LINUX_DESKTOP_A11Y_INITIAL_DELAY_MS,
        )))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (cfg, bridge, coord, shutdown_rx);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    #[test]
    fn embedded_script_is_valid_bash_entrypoint() {
        assert!(INSTALL_LINUX_DESKTOP_SCRIPT.starts_with("#!/usr/bin/env bash"));
        assert!(INSTALL_LINUX_DESKTOP_SCRIPT.contains("--ensure-user"));
        assert!(INSTALL_LINUX_DESKTOP_SCRIPT.contains("imcodes-desktop-session.service"));
    }

    #[test]
    fn detect_package_manager_and_supported_checks_apt_dnf_yum_and_systemctl() {
        let with_apt = |p: &Path| {
            matches!(
                p.to_str(),
                Some("/usr/bin/apt-get") | Some("/usr/bin/systemctl")
            )
        };
        assert_eq!(
            detect_linux_package_manager_with(with_apt),
            Some(LinuxPackageManager::Apt)
        );
        assert!(linux_desktop_provision_supported_with(with_apt));

        let with_dnf =
            |p: &Path| matches!(p.to_str(), Some("/usr/bin/dnf") | Some("/bin/systemctl"));
        assert_eq!(
            detect_linux_package_manager_with(with_dnf),
            Some(LinuxPackageManager::Dnf)
        );
        assert!(linux_desktop_provision_supported_with(with_dnf));

        let with_yum =
            |p: &Path| matches!(p.to_str(), Some("/bin/yum") | Some("/usr/bin/systemctl"));
        assert_eq!(
            detect_linux_package_manager_with(with_yum),
            Some(LinuxPackageManager::Yum)
        );
        assert!(linux_desktop_provision_supported_with(with_yum));

        let no_systemd = |p: &Path| p.to_str() == Some("/usr/bin/apt-get");
        assert_eq!(
            detect_linux_package_manager_with(no_systemd),
            Some(LinuxPackageManager::Apt)
        );
        assert!(!linux_desktop_provision_supported_with(no_systemd));

        let apk_only = |p: &Path| p.to_str() == Some("/sbin/apk");
        assert_eq!(detect_linux_package_manager_with(apk_only), None);
        assert!(!linux_desktop_provision_supported_with(apk_only));

        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt))
            .contains("sudo apt-get install"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt))
            .contains("at-spi2-core"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt))
            .contains("libatk-adaptor"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt))
            .contains("gir1.2-atspi-2.0"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt))
            .contains("xdotool"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Dnf))
            .contains("sudo dnf install"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Dnf))
            .contains("at-spi2-core"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Dnf))
            .contains("at-spi2-atk"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Dnf))
            .contains("xdotool"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Yum))
            .contains("sudo yum install"));
    }

    #[test]
    fn embedded_desktop_script_enables_at_spi2_and_fixed_xdg_dbus() {
        for needle in [
            "at-spi2-core",
            "libatk-adaptor",
            "gir1.2-atspi-2.0",
            "xdotool",
            "at-spi2-atk",
            "export ACCESSIBILITY_ENABLED=1",
            "export GNOME_ACCESSIBILITY=1",
            "export QT_ACCESSIBILITY=1",
            "export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1",
            "export NO_AT_BRIDGE=0",
            "atk-bridge",
            "at-spi-bus-launcher",
            "org.gnome.desktop.interface toolkit-accessibility true",
            "StartAssistiveTechnologies",
            "dbus-daemon --session --nofork --address=",
            "dbus-launch --exit-with-session",
        ] {
            assert!(
                INSTALL_LINUX_DESKTOP_SCRIPT.contains(needle),
                "embedded desktop install script missing required AT-SPI2 / D-Bus snippet: {needle}"
            );
        }
    }

    #[test]
    fn pick_linux_desktop_user_filters_system_nologin_missing_home_and_picks_lowest_uid() {
        let passwd = "\
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
svc:x:1000:1000:svc:/home/svc:/usr/sbin/nologin
ghost:x:1001:1001:ghost:/home/ghost:/bin/bash
bob:x:1005:1005:bob:/home/bob:/bin/zsh
alice:x:1002:1002:alice:/home/alice:/bin/bash
falseuser:x:999:999:false:/home/falseuser:/bin/bash
disabled:x:1003:1003:disabled:/home/disabled:/bin/false
zero_gid:x:1004:0:zg:/home/zg:/bin/bash
";
        let existing_homes: HashSet<&str> = [
            "/home/svc",
            "/home/bob",
            "/home/alice",
            "/home/falseuser",
            "/home/disabled",
            "/home/zg",
        ]
        .into_iter()
        .collect();

        let picked = pick_linux_desktop_user_profile_with(passwd, |p| {
            p.to_str().is_some_and(|s| existing_homes.contains(s))
        });
        assert_eq!(
            picked,
            Some(LinuxDesktopUserProfile {
                name: "alice".to_string(),
                uid: 1002,
                gid: 1002,
                home: "/home/alice".to_string(),
            })
        );
        assert_eq!(
            pick_linux_desktop_user_with(passwd, |p| {
                p.to_str().is_some_and(|s| existing_homes.contains(s))
            }),
            Some("alice".to_string())
        );

        let none = pick_linux_desktop_user_with("root:x:0:0:root:/root:/bin/bash\n", |_| true);
        assert_eq!(none, None);
    }

    #[test]
    fn check_linux_worker_libraries_handles_trace_ldd_fallback_and_not_found() {
        let path = Path::new("/tmp/fake-worker");
        assert!(!check_linux_worker_libraries_with(
            path,
            |_| false,
            |_, _| Ok(String::new())
        ));
        assert!(check_linux_worker_libraries_with(
            path,
            |_| true,
            |_, is_ldd| {
                assert!(!is_ldd);
                Ok("libXtst.so.6 => /lib/x86_64-linux-gnu/libXtst.so.6\n".to_string())
            }
        ));
        assert!(!check_linux_worker_libraries_with(
            path,
            |_| true,
            |_, _| Ok("libXtst.so.6 => not found\n".to_string())
        ));
        // Primary LD_TRACE_LOADED_OBJECTS fails -> falls back to ldd
        assert!(check_linux_worker_libraries_with(
            path,
            |_| true,
            |_, is_ldd| {
                if !is_ldd {
                    Err(())
                } else {
                    Ok("libXrandr.so.2 => /lib/x86_64-linux-gnu/libXrandr.so.2\n".to_string())
                }
            }
        ));
        assert!(!check_linux_worker_libraries_with(
            path,
            |_| true,
            |_, is_ldd| {
                if !is_ldd {
                    Err(())
                } else {
                    Ok("libXrandr.so.2 => not found\n".to_string())
                }
            }
        ));
    }

    #[test]
    fn linux_graphical_display_available_requires_accessible_socket() {
        let dir = Path::new("/tmp/.X11-unix");
        assert!(!linux_graphical_display_available_with(
            dir,
            |_| vec![],
            &[0]
        ));
        assert!(!linux_graphical_display_available_with(
            dir,
            |_| vec![0, 1],
            &[]
        ));
        assert!(linux_graphical_display_available_with(
            dir,
            |_| vec![0, 99],
            &[99]
        ));
    }

    #[tokio::test]
    async fn provision_linux_desktop_environment_handles_unsupported_sudo_user_selection_and_cleanup(
    ) {
        // 1. Unsupported distro returns UnsupportedDistro
        let unsupported = provision_linux_desktop_environment_with(
            || false,
            || None,
            || async { true },
            || Ok(String::new()),
            |_| None,
            |_, _| async {
                panic!("must not run script on unsupported distro");
            },
        )
        .await;
        assert_eq!(
            unsupported,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::UnsupportedDistro,
                detail: None,
            }
        );

        // 2. Non-root without passwordless sudo fails cleanly with manual command hint
        let sudo_req = provision_linux_desktop_environment_with(
            || true,
            || Some(LinuxPackageManager::Dnf),
            || async { false },
            || Ok(String::new()),
            |_| None,
            |_, _| async {
                panic!("must not run script without sudo");
            },
        )
        .await;
        assert_eq!(
            sudo_req,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::SudoRequired,
                detail: Some(CENTOS_MANUAL_INSTALL_CMD.to_string()),
            }
        );

        // 3. Fallback user imcodes-desktop passes --ensure-user, sets 0700, and cleans up temp dir
        let captured_path = Arc::new(Mutex::new(None::<PathBuf>));
        let captured_args = Arc::new(Mutex::new(Vec::<String>::new()));
        let cp = Arc::clone(&captured_path);
        let ca = Arc::clone(&captured_args);
        let ok_fallback = provision_linux_desktop_environment_with(
            || true,
            || Some(LinuxPackageManager::Apt),
            || async { true },
            || Ok("root:x:0:0:root:/root:/bin/bash\n".to_string()),
            pick_linux_desktop_user,
            move |script_path, args| {
                let cp = Arc::clone(&cp);
                let ca = Arc::clone(&ca);
                async move {
                    #[cfg(unix)]
                    {
                        let dir_mode = std::fs::metadata(script_path.parent().unwrap())
                            .unwrap()
                            .permissions()
                            .mode()
                            & 0o777;
                        let file_mode = std::fs::metadata(&script_path)
                            .unwrap()
                            .permissions()
                            .mode()
                            & 0o777;
                        assert_eq!(dir_mode, 0o700);
                        assert_eq!(file_mode, 0o700);
                    }
                    let body = std::fs::read_to_string(&script_path).unwrap();
                    assert_eq!(body, INSTALL_LINUX_DESKTOP_SCRIPT);
                    *cp.lock().unwrap() = Some(script_path);
                    *ca.lock().unwrap() = args;
                    ScriptExecOutput {
                        code: 0,
                        output: String::new(),
                    }
                }
            },
        )
        .await;
        assert_eq!(
            ok_fallback,
            LinuxDesktopProvisionResult::Ok {
                user: LINUX_FALLBACK_DESKTOP_USER.to_string()
            }
        );
        assert_eq!(
            *captured_args.lock().unwrap(),
            vec!["--user", "imcodes-desktop", "--ensure-user"]
        );
        let ran_path = captured_path.lock().unwrap().clone().unwrap();
        assert!(!ran_path.parent().unwrap().exists());

        // 4. Non-zero exit cleans up temp dir and returns InstallFailed with output tail
        let failed_path = Arc::new(Mutex::new(None::<PathBuf>));
        let fp = Arc::clone(&failed_path);
        let fail_res = provision_linux_desktop_environment_with(
            || true,
            || Some(LinuxPackageManager::Apt),
            || async { true },
            || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
            |_| Some("alice".to_string()),
            move |script_path, args| {
                let fp = Arc::clone(&fp);
                async move {
                    assert_eq!(args, vec!["--user", "alice"]);
                    *fp.lock().unwrap() = Some(script_path);
                    ScriptExecOutput {
                        code: 42,
                        output: "apt-get failed".to_string(),
                    }
                }
            },
        )
        .await;
        assert_eq!(
            fail_res,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                detail: Some("apt-get failed".to_string()),
            }
        );
        let ran_fail_path = failed_path.lock().unwrap().clone().unwrap();
        assert!(!ran_fail_path.parent().unwrap().exists());
    }

    #[tokio::test]
    async fn ensure_linux_desktop_skips_when_display_and_libs_present_and_runs_when_missing() {
        let called = Arc::new(Mutex::new(0usize));
        let c1 = Arc::clone(&called);
        let res_ok = ensure_linux_desktop_if_needed_with(
            Some(Path::new("/tmp/worker")),
            || async { true },
            |_| true,
            move || {
                let c1 = Arc::clone(&c1);
                async move {
                    *c1.lock().unwrap() += 1;
                    LinuxDesktopProvisionResult::Ok {
                        user: "alice".to_string(),
                    }
                }
            },
        )
        .await;
        assert_eq!(res_ok, None);
        assert_eq!(*called.lock().unwrap(), 0);

        let c2 = Arc::clone(&called);
        let res_missing_disp = ensure_linux_desktop_if_needed_with(
            Some(Path::new("/tmp/worker")),
            || async { false },
            |_| true,
            move || {
                let c2 = Arc::clone(&c2);
                async move {
                    *c2.lock().unwrap() += 1;
                    LinuxDesktopProvisionResult::Ok {
                        user: "alice".to_string(),
                    }
                }
            },
        )
        .await;
        assert!(matches!(
            res_missing_disp,
            Some(LinuxDesktopProvisionResult::Ok { .. })
        ));
        assert_eq!(*called.lock().unwrap(), 1);

        let c3 = Arc::clone(&called);
        let res_missing_libs = ensure_linux_desktop_if_needed_with(
            Some(Path::new("/tmp/worker")),
            || async { true },
            |_| false,
            move || {
                let c3 = Arc::clone(&c3);
                async move {
                    *c3.lock().unwrap() += 1;
                    LinuxDesktopProvisionResult::Ok {
                        user: "imcodes-desktop".to_string(),
                    }
                }
            },
        )
        .await;
        assert!(matches!(
            res_missing_libs,
            Some(LinuxDesktopProvisionResult::Ok { .. })
        ));
        assert_eq!(*called.lock().unwrap(), 2);
    }

    #[test]
    fn temp_dir_guard_cleans_up_even_when_post_create_step_fails() {
        let recorded_path = Arc::new(Mutex::new(None::<PathBuf>));
        let rp = Arc::clone(&recorded_path);
        let res = TempDirGuard::create_private_with("imcodes_desktop_err_", move |p| {
            assert!(p.exists());
            *rp.lock().unwrap() = Some(p.to_path_buf());
            Err("simulated_chmod_failure".to_string())
        });
        assert!(res.is_err());
        let created = recorded_path.lock().unwrap().clone().unwrap();
        assert!(
            !created.exists(),
            "temp dir {} should be removed when post-create step fails",
            created.display()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn supervised_script_runner_bounds_large_output_kills_process_group_on_timeout_cancel_and_signal() {
        use std::sync::atomic::{AtomicBool, Ordering};

        // 1. Large output (> OUTPUT_TAIL_BYTES) is bounded to rolling tail and preserves final marker.
        let big_out = run_supervised_tail_command(
            std::ffi::OsString::from("sh"),
            vec![
                std::ffi::OsString::from("-c"),
                std::ffi::OsString::from(
                    "dd if=/dev/zero bs=1024 count=128 2>/dev/null | tr '\\0' 'A'; printf '\\nTAIL_OK\\n'",
                ),
            ],
            None,
            Duration::from_secs(5),
            OUTPUT_TAIL_BYTES,
            WorkerInstallCancelContext::never(),
        )
        .await;
        assert_eq!(big_out.code, 0);
        assert!(
            big_out.output.len() <= OUTPUT_TAIL_BYTES,
            "expected bounded output <= {}, got {}",
            OUTPUT_TAIL_BYTES,
            big_out.output.len()
        );
        assert!(big_out.output.ends_with("TAIL_OK\n"));

        // 2. Timeout kills entire process group (including grandchild background sleep) BEFORE returning,
        //    and TempDirGuard removes dir only after subprocess exits.
        let pid_dir = std::env::temp_dir().join(format!("imcodes_ld_timeout_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&pid_dir).unwrap();
        let child_pid_file = pid_dir.join("grandchild.pid");
        let child_pid_file_str = child_pid_file.to_string_lossy().into_owned();
        let timeout_res = provision_linux_desktop_environment_with(
            || true,
            || Some(LinuxPackageManager::Apt),
            || async { true },
            || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
            pick_linux_desktop_user,
            move |script_path, _args| {
                let pf = child_pid_file_str.clone();
                async move {
                    assert!(script_path.parent().unwrap().exists());
                    run_supervised_tail_command(
                        std::ffi::OsString::from("sh"),
                        vec![
                            std::ffi::OsString::from("-c"),
                            std::ffi::OsString::from(format!(
                                "sleep 30 & echo $! > \"{}\"; wait",
                                pf
                            )),
                        ],
                        None,
                        Duration::from_millis(120),
                        OUTPUT_TAIL_BYTES,
                        WorkerInstallCancelContext::never(),
                    )
                    .await
                }
            },
        )
        .await;
        assert!(matches!(
            timeout_res,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                ..
            }
        ));
        if let Ok(raw_pid) = std::fs::read_to_string(&child_pid_file) {
            if let Ok(gpid) = raw_pid.trim().parse::<libc::pid_t>() {
                // Process group kill should have terminated grandchild synchronously; yield briefly if kernel reaps.
                for _ in 0..20 {
                    if unsafe { libc::kill(gpid, 0) } != 0 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert_ne!(
                    unsafe { libc::kill(gpid, 0) },
                    0,
                    "grandchild process {gpid} survived timeout"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&pid_dir);

        // 3. Cancellation via WorkerInstallCancelContext kills process group cleanly and keeps temp dir
        //    alive until subprocess teardown finishes, then removes it.
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let cancel_ctx = WorkerInstallCancelContext::new(Arc::clone(&cancel_flag), None);
        let temp_dir_observed = Arc::new(Mutex::new(None::<PathBuf>));
        let td_clone = Arc::clone(&temp_dir_observed);
        let started = Arc::new(tokio::sync::Notify::new());
        let started_clone = Arc::clone(&started);
        let pid_dir2 = std::env::temp_dir().join(format!("imcodes_ld_cancel_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&pid_dir2).unwrap();
        let child_pid_file2 = pid_dir2.join("grandchild.pid");
        let child_pid_file2_str = child_pid_file2.to_string_lossy().into_owned();

        let prov_task = tokio::spawn(async move {
            provision_linux_desktop_environment_with(
                || true,
                || Some(LinuxPackageManager::Apt),
                || async { true },
                || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
                pick_linux_desktop_user,
                move |script_path, _args| {
                    let td = script_path.parent().unwrap().to_path_buf();
                    *td_clone.lock().unwrap() = Some(td.clone());
                    let pf = child_pid_file2_str.clone();
                    let st = started_clone;
                    let c = cancel_ctx;
                    async move {
                        st.notify_one();
                        let res = run_supervised_tail_command(
                            std::ffi::OsString::from("sh"),
                            vec![
                                std::ffi::OsString::from("-c"),
                                std::ffi::OsString::from(format!(
                                    "sleep 30 & echo $! > \"{}\"; wait",
                                    pf
                                )),
                            ],
                            None,
                            Duration::from_secs(10),
                            OUTPUT_TAIL_BYTES,
                            c,
                        )
                        .await;
                        assert!(
                            td.exists(),
                            "temp dir must remain alive until subprocess unwind finishes"
                        );
                        res
                    }
                },
            )
            .await
        });

        started.notified().await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        let td_while_running = temp_dir_observed.lock().unwrap().clone().unwrap();
        assert!(td_while_running.exists());
        cancel_flag.store(true, Ordering::Release);
        let cancel_res = prov_task.await.unwrap();
        assert!(matches!(
            cancel_res,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                detail: Some(ref d),
            } if d.contains("cancelled")
        ));
        assert!(
            !td_while_running.exists(),
            "temp dir must be removed after cancelled provision exits"
        );
        if let Ok(raw_pid) = std::fs::read_to_string(&child_pid_file2) {
            if let Ok(gpid) = raw_pid.trim().parse::<libc::pid_t>() {
                assert_ne!(
                    unsafe { libc::kill(gpid, 0) },
                    0,
                    "grandchild process {gpid} survived cancel"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&pid_dir2);

        // 4. Abnormal signal termination produces non-zero InstallFailed and cleans up temp dir.
        let sig_temp = Arc::new(Mutex::new(None::<PathBuf>));
        let st_clone = Arc::clone(&sig_temp);
        let sig_res = provision_linux_desktop_environment_with(
            || true,
            || Some(LinuxPackageManager::Apt),
            || async { true },
            || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
            pick_linux_desktop_user,
            move |script_path, _args| {
                *st_clone.lock().unwrap() = Some(script_path.parent().unwrap().to_path_buf());
                async {
                    run_supervised_tail_command(
                        std::ffi::OsString::from("sh"),
                        vec![
                            std::ffi::OsString::from("-c"),
                            std::ffi::OsString::from("echo before_sig; kill -TERM $$"),
                        ],
                        None,
                        Duration::from_secs(5),
                        OUTPUT_TAIL_BYTES,
                        WorkerInstallCancelContext::never(),
                    )
                    .await
                }
            },
        )
        .await;
        assert!(matches!(
            sig_res,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::InstallFailed,
                ..
            }
        ));
        assert!(!sig_temp.lock().unwrap().as_ref().unwrap().exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sequential_supervised_stages_sharing_parent_cancel_context_keep_parent_uncancelled() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let parent_flag = Arc::new(AtomicBool::new(false));
        let parent_ctx = WorkerInstallCancelContext::new(Arc::clone(&parent_flag), None);

        // Stage 1 completes normally -> parent cancel flag MUST remain false.
        let stage1 = run_supervised_tail_command(
            std::ffi::OsString::from("sh"),
            vec![
                std::ffi::OsString::from("-c"),
                std::ffi::OsString::from("echo stage1_ok"),
            ],
            None,
            Duration::from_secs(5),
            OUTPUT_TAIL_BYTES,
            parent_ctx.clone(),
        )
        .await;
        assert_eq!(stage1.code, 0);
        assert_eq!(stage1.output, "stage1_ok\n");
        assert!(!parent_flag.load(Ordering::Acquire));
        assert!(!parent_ctx.is_cancelled());

        // Stage 2 with the exact same parent context succeeds cleanly.
        let stage2 = run_supervised_tail_command(
            std::ffi::OsString::from("sh"),
            vec![
                std::ffi::OsString::from("-c"),
                std::ffi::OsString::from("echo stage2_ok"),
            ],
            None,
            Duration::from_secs(5),
            OUTPUT_TAIL_BYTES,
            parent_ctx.clone(),
        )
        .await;
        assert_eq!(stage2.code, 0);
        assert_eq!(stage2.output, "stage2_ok\n");
        assert!(!parent_flag.load(Ordering::Acquire));
        assert!(!parent_ctx.is_cancelled());

        // True parent cancellation blocks any subsequent stage from spawning.
        parent_flag.store(true, Ordering::Release);
        let marker =
            std::env::temp_dir().join(format!("imcodes_ld_stage3_{}", Uuid::new_v4()));
        let stage3 = run_supervised_tail_command(
            std::ffi::OsString::from("sh"),
            vec![
                std::ffi::OsString::from("-c"),
                std::ffi::OsString::from(format!("touch \"{}\"", marker.display())),
            ],
            None,
            Duration::from_secs(5),
            OUTPUT_TAIL_BYTES,
            parent_ctx,
        )
        .await;
        assert_ne!(stage3.code, 0);
        assert!(stage3.output.contains("cancelled"));
        assert!(!marker.exists(), "cancelled stage 3 must not execute command");
    }

    #[tokio::test]
    async fn unconfirmed_termination_returns_explicit_failure_boundedly_and_cleans_temp_dir() {
        let observed_dir: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
        let od = Arc::clone(&observed_dir);

        let res = provision_linux_desktop_environment_outcome_with(
            || true,
            || Some(LinuxPackageManager::Apt),
            || async { true },
            || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
            |passwd| pick_linux_desktop_user_with(passwd, |_| true),
            move |script_path, _args| {
                let td = script_path.parent().unwrap().to_path_buf();
                assert!(td.exists());
                *od.lock().unwrap() = Some(td);
                async {
                    ScriptExecOutcome::TerminationUnconfirmed {
                        detail: "elevated sudo child EPERM; may still be finishing".to_string(),
                    }
                }
            },
        )
        .await;

        assert!(matches!(
            res,
            LinuxDesktopProvisionResult::Err {
                reason: LinuxDesktopProvisionFailure::TerminationUnconfirmed,
                detail: Some(ref d),
            } if d.contains("EPERM")
        ));
        let td = observed_dir.lock().unwrap().clone().unwrap();
        assert!(
            !td.exists(),
            "temp dir must be removed on bounded scope exit"
        );
    }

    struct MockEnvProbe {
        existing_files: HashMap<PathBuf, String>,
        dirs: HashSet<PathBuf>,
        symlinks: HashSet<PathBuf>,
        sockets: HashMap<PathBuf, u32>,
        launcher: Option<PathBuf>,
        service_state: ServiceActiveState,
        passwd_homes: HashMap<String, (u32, String)>,
    }

    impl Default for MockEnvProbe {
        fn default() -> Self {
            Self {
                existing_files: HashMap::new(),
                dirs: HashSet::new(),
                symlinks: HashSet::new(),
                sockets: HashMap::new(),
                launcher: None,
                service_state: ServiceActiveState::Inactive,
                passwd_homes: HashMap::new(),
            }
        }
    }

    use std::collections::HashMap;

    impl LinuxDesktopEnvironmentProbe for MockEnvProbe {
        fn inspect_path(&self, _trusted_root: &Path, path: &Path) -> SafePathKind {
            if self.symlinks.contains(path) {
                return SafePathKind::Unsafe;
            }
            if self.sockets.contains_key(path) {
                return SafePathKind::Socket;
            }
            if self.existing_files.contains_key(path) {
                return SafePathKind::RegularFile;
            }
            if self.dirs.contains(path) {
                return SafePathKind::Directory;
            }
            SafePathKind::Missing
        }

        fn read_file(&self, _trusted_root: &Path, path: &Path) -> Result<String, String> {
            if self.symlinks.contains(path) {
                return Err("symlink_forbidden".to_string());
            }
            self.existing_files
                .get(path)
                .cloned()
                .ok_or_else(|| "not_found".to_string())
        }

        fn find_at_spi_launcher(&self) -> Option<PathBuf> {
            self.launcher.clone()
        }

        fn service_active_state(&self) -> A11yBoxFuture<'_, ServiceActiveState> {
            let st = self.service_state;
            Box::pin(async move { st })
        }

        fn is_bus_socket_ready(
            &self,
            _trusted_root: &Path,
            socket_path: &Path,
            expected_uid: Option<u32>,
        ) -> A11yBoxFuture<'_, bool> {
            let ready = if self.symlinks.contains(socket_path) {
                false
            } else {
                match self.sockets.get(socket_path) {
                    Some(&uid) => expected_uid.is_none_or(|exp| exp == uid),
                    None => false,
                }
            };
            Box::pin(async move { ready })
        }

        fn lookup_user_home_and_uid(&self, username: &str) -> Option<(u32, String)> {
            self.passwd_homes.get(username).cloned()
        }
    }

    fn test_paths() -> LinuxDesktopInspectPaths {
        LinuxDesktopInspectPaths::default()
    }

    const LEGACY_SESSION_SCRIPT: &str = "\
#!/usr/bin/env bash
set -euo pipefail
export DISPLAY=\":98\"
export HOME=\"/home/customuser\"
export XDG_SESSION_TYPE=\"x11\"
export XDG_DATA_DIRS=\"${XDG_DATA_DIRS:-/usr/local/share:/usr/share}:/var/lib/snapd/desktop:/var/lib/flatpak/exports/share\"
export XDG_RUNTIME_DIR=\"${XDG_RUNTIME_DIR:-/run/imcodes-desktop}\"

exec dbus-launch --exit-with-session bash -c '
  pulseaudio --start --exit-idle-time=-1 2>/dev/null || true
  exec startxfce4
'
";

    const SAMPLE_SESSION_UNIT: &str = "\
[Unit]
Description=IM.codes desktop session (XFCE) on :98

[Service]
Type=simple
User=customuser
Group=customuser
RuntimeDirectory=imcodes-desktop
RuntimeDirectoryMode=0700
ExecStart=/usr/local/lib/imcodes/imcodes-desktop-session.sh
";

    const SAMPLE_XVFB_UNIT: &str = "\
[Service]
ExecStart=/usr/bin/Xvfb :98 -screen 0 1600x900x24 -nolisten tcp -ac
";

    #[tokio::test]
    async fn detector_distinguishes_unmanaged_legacy_and_uptodate_managed_desktops() {
        let paths = test_paths();

        // 1. Unmanaged standard Linux desktop (no /usr/local/lib/imcodes/imcodes-desktop-session.sh)
        let unmanaged = MockEnvProbe {
            dirs: [PathBuf::from("/usr/local/lib/imcodes")].into_iter().collect(),
            ..Default::default()
        };
        assert_eq!(
            detect_managed_linux_desktop_a11y_gap_with(&paths, &unmanaged).await,
            LinuxManagedDesktopA11yGap::NotManagedDesktop
        );

        // 2. Legacy managed desktop (missing AT-SPI2 / a11y version marker / fixed D-Bus / launcher / socket)
        let mut legacy = MockEnvProbe {
            dirs: [PathBuf::from("/usr/local/lib/imcodes")].into_iter().collect(),
            service_state: ServiceActiveState::Active,
            ..Default::default()
        };
        legacy
            .existing_files
            .insert(paths.session_script_path.clone(), LEGACY_SESSION_SCRIPT.to_string());
        legacy
            .existing_files
            .insert(paths.display_marker_path.clone(), ":98\n".to_string());
        legacy
            .existing_files
            .insert(paths.session_service_path.clone(), SAMPLE_SESSION_UNIT.to_string());
        legacy
            .existing_files
            .insert(paths.xvfb_service_path.clone(), SAMPLE_XVFB_UNIT.to_string());
        legacy
            .passwd_homes
            .insert("customuser".to_string(), (1005, "/home/customuser".to_string()));

        let gap = detect_managed_linux_desktop_a11y_gap_with(&paths, &legacy).await;
        let LinuxManagedDesktopA11yGap::NeedsRepair(plan) = gap else {
            panic!("expected NeedsRepair, got {gap:?}");
        };
        assert!(plan.missing_at_spi_launcher);
        assert!(plan.needs_session_script_update);
        assert!(plan.needs_session_restart);
        assert_eq!(plan.config.display, ":98");
        assert_eq!(plan.config.target_user.as_deref(), Some("customuser"));
        assert_eq!(plan.config.target_home, "/home/customuser");
        assert_eq!(plan.config.runtime_dir_name, "imcodes-desktop");
        assert_eq!(plan.config.resolution.as_deref(), Some("1600x900x24"));
        assert_eq!(plan.bus_socket_path, PathBuf::from("/run/imcodes-desktop/bus"));

        // 3. Up-to-date AT-SPI2 managed desktop -> UpToDate
        let rendered =
            render_managed_desktop_session_script(":98", "/home/customuser", "imcodes-desktop")
                .expect("render session script");
        let mut upto = legacy;
        upto.existing_files
            .insert(paths.session_script_path.clone(), rendered.clone());
        upto.launcher = Some(PathBuf::from("/usr/libexec/at-spi-bus-launcher"));
        upto.sockets
            .insert(PathBuf::from("/run/imcodes-desktop/bus"), 1005);
        assert!(matches!(
            detect_managed_linux_desktop_a11y_gap_with(&paths, &upto).await,
            LinuxManagedDesktopA11yGap::UpToDate { .. }
        ));

        // 3b. Counterexamples: commented-out export or disabled start_fixed_xdg_dbus_daemon call MUST trigger update!
        let commented_export = rendered.replace(
            "export ACCESSIBILITY_ENABLED=1",
            "# export ACCESSIBILITY_ENABLED=1",
        );
        assert!(!script_has_required_a11y_and_bus_support(&commented_export));
        let mut bad_export_probe = upto.clone_for_test(&paths, &commented_export);
        bad_export_probe.launcher = Some(PathBuf::from("/usr/libexec/at-spi-bus-launcher"));
        assert!(matches!(
            detect_managed_linux_desktop_a11y_gap_with(&paths, &bad_export_probe).await,
            LinuxManagedDesktopA11yGap::NeedsRepair(p) if p.needs_session_script_update
        ));

        let disabled_dbus = rendered.replace(
            "if start_fixed_xdg_dbus_daemon; then",
            "if false; then # start_fixed_xdg_dbus_daemon",
        );
        assert!(!script_has_required_a11y_and_bus_support(&disabled_dbus));

        // 4. Up-to-date script + launcher, service active, ONLY bus socket missing -> NeedsRepair (restart only)
        upto.sockets.clear();
        let socket_gap = detect_managed_linux_desktop_a11y_gap_with(&paths, &upto).await;
        let LinuxManagedDesktopA11yGap::NeedsRepair(restart_plan) = socket_gap else {
            panic!("expected NeedsRepair when bus socket missing while active, got {socket_gap:?}");
        };
        assert!(!restart_plan.missing_at_spi_launcher);
        assert!(!restart_plan.needs_session_script_update);
        assert!(restart_plan.needs_session_restart);

        // 4b. Service probe Unknown while socket missing -> ProbeUnavailable (never UpToDate)
        upto.service_state = ServiceActiveState::Unknown;
        assert!(matches!(
            detect_managed_linux_desktop_a11y_gap_with(&paths, &upto).await,
            LinuxManagedDesktopA11yGap::ProbeUnavailable { .. }
        ));

        // 5. Symlinked session script -> UnsafePath
        let mut sym = upto;
        sym.service_state = ServiceActiveState::Active;
        sym.symlinks.insert(paths.session_script_path.clone());
        assert!(matches!(
            detect_managed_linux_desktop_a11y_gap_with(&paths, &sym).await,
            LinuxManagedDesktopA11yGap::UnsafePath {
                reason: "session_script_unsafe",
                ..
            }
        ));
    }

    impl MockEnvProbe {
        fn clone_for_test(&self, paths: &LinuxDesktopInspectPaths, script: &str) -> Self {
            let mut files = self.existing_files.clone();
            files.insert(paths.session_script_path.clone(), script.to_string());
            Self {
                existing_files: files,
                dirs: self.dirs.clone(),
                symlinks: self.symlinks.clone(),
                sockets: self.sockets.clone(),
                launcher: self.launcher.clone(),
                service_state: self.service_state,
                passwd_homes: self.passwd_homes.clone(),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn bus_socket_liveness_rejects_stale_closed_socket_and_bad_dir_mode() {
        use std::os::unix::net::UnixListener;

        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let base_dir = std::env::temp_dir().join(format!("icb_{short_id}"));
        std::fs::create_dir_all(&base_dir).unwrap();
        let rt_dir = base_dir.join("r");
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::set_permissions(&rt_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let sock_path = rt_dir.join("bus");

        let listener = UnixListener::bind(&sock_path).unwrap();
        let cur_uid = unsafe { libc::geteuid() };
        assert!(is_live_bus_unix_socket_under(&base_dir, &sock_path, Some(cur_uid)));

        // Non-0700 runtime dir MUST fail closed (matching OCU runtime dir contract)
        std::fs::set_permissions(&rt_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!is_live_bus_unix_socket_under(&base_dir, &sock_path, Some(cur_uid)));
        std::fs::set_permissions(&rt_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(is_live_bus_unix_socket_under(&base_dir, &sock_path, Some(cur_uid)));

        // Drop listener while stale socket file stays on disk (ECONNREFUSED 111) -> MUST return false!
        drop(listener);
        assert!(sock_path.exists());
        assert!(!is_live_bus_unix_socket_under(&base_dir, &sock_path, Some(cur_uid)));
        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn config_preserves_display_with_screen_and_rejects_missing_or_corrupt_display() {
        // :98.0 with screen number preserved verbatim
        let script_screen = "export DISPLAY=\":98.0\"\nexport HOME=\"/home/bob\"\n";
        let cfg = parse_managed_desktop_session_config_with(script_screen, None, None, None, |_| None)
            .expect(":98.0 must parse and preserve verbatim");
        assert_eq!(cfg.display, ":98.0");
        assert_eq!(cfg.target_home, "/home/bob");

        let rendered = render_managed_desktop_session_script(":98.0", "/home/bob", "imcodes-desktop")
            .expect("render :98.0");
        assert!(rendered.contains("export DISPLAY=\":98.0\""));

        // Non-default :101 via marker when script omits DISPLAY -> preserved
        let no_disp_script = "export HOME=\"/home/bob\"\n";
        let cfg_marker = parse_managed_desktop_session_config_with(
            no_disp_script,
            Some(":101\n"),
            None,
            None,
            |_| None,
        )
        .expect("marker :101 preserved");
        assert_eq!(cfg_marker.display, ":101");

        // Missing BOTH script DISPLAY and marker -> MUST fail closed (never silently overwrite with :99!)
        assert!(parse_managed_desktop_session_config_with(
            no_disp_script,
            None,
            None,
            None,
            |_| None
        )
        .is_err());

        // Corrupt DISPLAY in script (even when marker is valid) -> MUST fail closed (never guess :99!)
        let corrupt_script = "export DISPLAY=\"bad_disp\"\nexport HOME=\"/home/bob\"\n";
        assert!(parse_managed_desktop_session_config_with(
            corrupt_script,
            Some(":98"),
            None,
            None,
            |_| None
        )
        .is_err());

        // Corrupt HOME in script -> MUST fail closed
        let corrupt_home = "export DISPLAY=\":98\"\nexport HOME=\"relative/dir\"\n";
        assert!(parse_managed_desktop_session_config_with(
            corrupt_home,
            None,
            None,
            None,
            |_| None
        )
        .is_err());
    }

    #[test]
    fn rendered_session_script_preserves_custom_config_and_passes_bash_syntax() {
        let rendered =
            render_managed_desktop_session_script(":97", "/home/alice_desk", "imcodes-desktop")
                .expect("render script");
        assert!(script_has_required_a11y_and_bus_support(&rendered));
        assert!(rendered.contains("export DISPLAY=\":97\""));
        assert!(rendered.contains("export HOME=\"/home/alice_desk\""));
        assert!(rendered.contains("/run/imcodes-desktop"));
        assert!(rendered.contains("# $DISPLAY_NUM is already up"));
        assert!(!rendered.contains("export DISPLAY=\"$DISPLAY_NUM\""));
        assert!(!rendered.contains("export HOME=\"$TARGET_HOME\""));
        assert!(!rendered.contains("$RUNTIME_DIR_NAME"));
        assert!(!rendered.contains("\\${XDG_RUNTIME_DIR}"));
        assert!(rendered.contains("${XDG_RUNTIME_DIR}/bus"));

        // Invalid custom inputs fail closed
        assert!(render_managed_desktop_session_script("97", "/home/alice", "imcodes-desktop").is_err());
        assert!(render_managed_desktop_session_script(":97", "relative/home", "imcodes-desktop").is_err());
        assert!(render_managed_desktop_session_script(":97", "/home/alice\"$(id)", "imcodes-desktop").is_err());
        assert!(render_managed_desktop_session_script(":97", "/home/alice", "../bad").is_err());

        // On Unix, syntax-check the rendered script with `bash -n` (Windows `bash.exe` is WSL stub).
        #[cfg(unix)]
        if let Ok(status) = std::process::Command::new("bash")
            .arg("-n")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .and_then(|mut child| {
                use std::io::Write;
                if let Some(mut stdin) = child.stdin.take() {
                    stdin.write_all(rendered.as_bytes())?;
                }
                child.wait()
            })
        {
            assert!(status.success(), "rendered script failed `bash -n` syntax check");
        }
    }

    #[test]
    fn atomic_replace_rejects_symlinks_across_ancestors_session_and_state_dirs() {
        let dir = TempDirGuard::create_private("imcodes_a11y_atomic_").unwrap();
        let root = dir.path();
        let decoy_dir = root.join("decoy_dir");
        std::fs::create_dir_all(&decoy_dir).unwrap();
        let decoy_file = decoy_dir.join("imcodes-desktop-session.sh");
        std::fs::write(&decoy_file, "decoy").unwrap();

        #[cfg(unix)]
        {
            // 1. Target session script symlink rejected
            let sess_dir = root.join("usr/local/lib/imcodes");
            std::fs::create_dir_all(&sess_dir).unwrap();
            let sess_link = sess_dir.join("imcodes-desktop-session.sh");
            std::os::unix::fs::symlink(&decoy_file, &sess_link).unwrap();
            assert!(atomic_replace_managed_desktop_session_script_under(
                root,
                &sess_link,
                "#!/bin/bash\n"
            )
            .is_err());
            assert_eq!(std::fs::read_to_string(&decoy_file).unwrap(), "decoy");
            std::fs::remove_file(&sess_link).unwrap();

            // 2. Session parent/ancestor symlink rejected
            let sym_ancestor_parent = root.join("sym_usr");
            std::fs::create_dir_all(&sym_ancestor_parent).unwrap();
            let sym_dir = sym_ancestor_parent.join("local");
            std::os::unix::fs::symlink(&decoy_dir, &sym_dir).unwrap();
            assert!(atomic_replace_managed_desktop_session_script_under(
                root,
                &sym_dir.join("imcodes-desktop-session.sh"),
                "#!/bin/bash\n"
            )
            .is_err());
            assert_eq!(std::fs::read_to_string(&decoy_file).unwrap(), "decoy");

            // 3. State file ancestor symlink rejected with ZERO files created in decoy_dir
            let bad_state_path = sym_dir.join("nested/linux-desktop-a11y-repair.json");
            assert!(write_linux_desktop_a11y_repair_state_under(
                root,
                &bad_state_path,
                &LinuxDesktopA11yRepairState::default()
            )
            .is_err());
            assert!(!decoy_dir.join("nested").exists());
            let entries: Vec<_> = std::fs::read_dir(&decoy_dir).unwrap().collect();
            assert_eq!(entries.len(), 1, "decoy_dir must have no new files created");

            // 4. Direct state file symlink rejected
            let direct_state_link = sess_dir.join("repair.json");
            std::os::unix::fs::symlink(&decoy_file, &direct_state_link).unwrap();
            assert!(write_linux_desktop_a11y_repair_state_under(
                root,
                &direct_state_link,
                &LinuxDesktopA11yRepairState::default()
            )
            .is_err());
            assert_eq!(std::fs::read_to_string(&decoy_file).unwrap(), "decoy");
        }

        // 5. Regular existing script replaced atomically with 0o755 on Unix (fail-closed on non-Unix);
        // valid state file written 0o600 across all platforms.
        let clean_dir = root.join("clean/imcodes");
        std::fs::create_dir_all(&clean_dir).unwrap();
        let target = clean_dir.join("imcodes-desktop-session.sh");
        std::fs::write(&target, "#!/bin/bash\nold\n").unwrap();
        #[cfg(unix)]
        {
            atomic_replace_managed_desktop_session_script_under(
                root,
                &target,
                "#!/bin/bash\nnew\n",
            )
            .unwrap();
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "#!/bin/bash\nnew\n");
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        #[cfg(not(unix))]
        {
            assert_eq!(
                atomic_replace_managed_desktop_session_script_under(
                    root,
                    &target,
                    "#!/bin/bash\nnew\n",
                )
                .unwrap_err(),
                "unsupported_platform"
            );
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "#!/bin/bash\nold\n");
        }

        let clean_state = root.join("clean_state/nested/linux-desktop-a11y-repair.json");
        let st = LinuxDesktopA11yRepairState {
            repaired_version: Some(1),
            ..Default::default()
        };
        write_linux_desktop_a11y_repair_state_under(root, &clean_state, &st).unwrap();
        assert_eq!(
            read_linux_desktop_a11y_repair_state_under(root, &clean_state),
            st
        );
    }

    struct MockRepairHooks {
        is_linux: bool,
        is_privileged: bool,
        now_ms: std::sync::atomic::AtomicU64,
        gap_queue: Mutex<Vec<LinuxManagedDesktopA11yGap>>,
        pkg_mgr: Option<LinuxPackageManager>,
        state: Mutex<LinuxDesktopA11yRepairState>,
        idle: std::sync::atomic::AtomicBool,
        fence_idle: std::sync::atomic::AtomicBool,
        fail_done_write: std::sync::atomic::AtomicBool,
        install_result: Mutex<Result<(), String>>,
        write_result: Mutex<Result<(), String>>,
        restart_result: Mutex<Result<(), String>>,
        wait_bus_result: Mutex<Result<(), String>>,
        install_calls: std::sync::atomic::AtomicUsize,
        write_calls: std::sync::atomic::AtomicUsize,
        restart_calls: std::sync::atomic::AtomicUsize,
        restarted_callbacks: std::sync::atomic::AtomicUsize,
        written_script: Mutex<Option<String>>,
        auto_clear_on_action: std::sync::atomic::AtomicBool,
    }

    impl MockRepairHooks {
        fn sample_plan(
            missing_launcher: bool,
            needs_script: bool,
            service_state: ServiceActiveState,
            bus_ready: bool,
        ) -> LinuxDesktopA11yRepairPlan {
            LinuxDesktopA11yRepairPlan {
                config: ManagedLinuxDesktopConfig {
                    display: ":98".to_string(),
                    target_user: Some("customuser".to_string()),
                    target_home: "/home/customuser".to_string(),
                    runtime_dir_name: "imcodes-desktop".to_string(),
                    resolution: Some("1600x900x24".to_string()),
                },
                missing_at_spi_launcher: missing_launcher,
                needs_session_script_update: needs_script,
                needs_session_restart: service_state == ServiceActiveState::Active
                    && (missing_launcher || needs_script || !bus_ready),
                service_state,
                bus_socket_ready: bus_ready,
                bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
            }
        }

        fn new_legacy() -> Self {
            Self {
                is_linux: true,
                is_privileged: true,
                now_ms: std::sync::atomic::AtomicU64::new(10_000_000),
                gap_queue: Mutex::new(vec![LinuxManagedDesktopA11yGap::NeedsRepair(
                    Self::sample_plan(true, true, ServiceActiveState::Active, false),
                )]),
                pkg_mgr: Some(LinuxPackageManager::Apt),
                state: Mutex::new(LinuxDesktopA11yRepairState::default()),
                idle: std::sync::atomic::AtomicBool::new(true),
                fence_idle: std::sync::atomic::AtomicBool::new(true),
                fail_done_write: std::sync::atomic::AtomicBool::new(false),
                install_result: Mutex::new(Ok(())),
                write_result: Mutex::new(Ok(())),
                restart_result: Mutex::new(Ok(())),
                wait_bus_result: Mutex::new(Ok(())),
                install_calls: std::sync::atomic::AtomicUsize::new(0),
                write_calls: std::sync::atomic::AtomicUsize::new(0),
                restart_calls: std::sync::atomic::AtomicUsize::new(0),
                restarted_callbacks: std::sync::atomic::AtomicUsize::new(0),
                written_script: Mutex::new(None),
                auto_clear_on_action: std::sync::atomic::AtomicBool::new(true),
            }
        }

        fn set_gaps(&self, gaps: Vec<LinuxManagedDesktopA11yGap>) {
            self.auto_clear_on_action
                .store(false, std::sync::atomic::Ordering::Release);
            *self.gap_queue.lock().unwrap() = gaps;
        }
    }

    impl LinuxDesktopA11yRepairHooks for MockRepairHooks {
        fn is_linux(&self) -> bool {
            self.is_linux
        }
        fn is_privileged(&self) -> bool {
            self.is_privileged
        }
        fn now_ms(&self) -> u64 {
            self.now_ms.load(std::sync::atomic::Ordering::Acquire)
        }
        fn detect_gap(&self) -> A11yBoxFuture<'_, LinuxManagedDesktopA11yGap> {
            let mut q = self.gap_queue.lock().unwrap();
            let item = if q.len() > 1 {
                q.remove(0)
            } else {
                q[0].clone()
            };
            Box::pin(async move { item })
        }
        fn detect_package_manager(&self) -> Option<LinuxPackageManager> {
            self.pkg_mgr
        }
        fn read_state(&self) -> LinuxDesktopA11yRepairState {
            self.state.lock().unwrap().clone()
        }
        fn write_state(&self, state: &LinuxDesktopA11yRepairState) -> Result<(), String> {
            if self.fail_done_write.load(std::sync::atomic::Ordering::Acquire)
                && state.repaired_version.is_some()
            {
                return Err("disk_full".to_string());
            }
            *self.state.lock().unwrap() = state.clone();
            Ok(())
        }
        fn is_idle_for_repair(&self) -> A11yBoxFuture<'_, bool> {
            let idle = self.idle.load(std::sync::atomic::Ordering::Acquire);
            Box::pin(async move { idle })
        }
        fn try_acquire_restart_fence(&self) -> A11yBoxFuture<'_, Option<RdIdleCommitGuard>> {
            let fence_idle = self.fence_idle.load(std::sync::atomic::Ordering::Acquire);
            Box::pin(async move { fence_idle.then(RdIdleCommitGuard::noop) })
        }
        fn install_at_spi2_packages(
            &self,
            _pkg_mgr: LinuxPackageManager,
        ) -> A11yBoxFuture<'_, Result<(), String>> {
            self.install_calls
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let res = self.install_result.lock().unwrap().clone();
            if res.is_ok() && self.auto_clear_on_action.load(std::sync::atomic::Ordering::Acquire) {
                let mut q = self.gap_queue.lock().unwrap();
                if let Some(LinuxManagedDesktopA11yGap::NeedsRepair(p)) = q.get_mut(0) {
                    p.missing_at_spi_launcher = false;
                }
            }
            Box::pin(async move { res })
        }
        fn write_session_script(&self, content: &str) -> A11yBoxFuture<'_, Result<(), String>> {
            self.write_calls
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            *self.written_script.lock().unwrap() = Some(content.to_string());
            let res = self.write_result.lock().unwrap().clone();
            if res.is_ok() && self.auto_clear_on_action.load(std::sync::atomic::Ordering::Acquire) {
                let mut q = self.gap_queue.lock().unwrap();
                if let Some(LinuxManagedDesktopA11yGap::NeedsRepair(p)) = q.get_mut(0) {
                    p.needs_session_script_update = false;
                }
            }
            Box::pin(async move { res })
        }
        fn restart_session_service(&self) -> A11yBoxFuture<'_, Result<(), String>> {
            self.restart_calls
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let res = self.restart_result.lock().unwrap().clone();
            Box::pin(async move { res })
        }
        fn wait_for_bus_socket(
            &self,
            _bus_socket_path: &Path,
            _expected_user: Option<&str>,
        ) -> A11yBoxFuture<'_, Result<(), String>> {
            let res = self.wait_bus_result.lock().unwrap().clone();
            Box::pin(async move { res })
        }
        fn on_service_restarted(&self) {
            self.restarted_callbacks
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
        fn sleep(&self, _ms: u64) -> A11yBoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    #[tokio::test]
    async fn repair_skips_unmanaged_defers_active_session_caps_retries_and_stays_idempotent() {
        // 1. Unmanaged host -> zero changes, zero attempts
        let unmanaged = MockRepairHooks::new_legacy();
        unmanaged.set_gaps(vec![LinuxManagedDesktopA11yGap::NotManagedDesktop]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&unmanaged, None).await,
            LinuxDesktopA11yRepairOutcome::NotManagedDesktop
        );
        assert_eq!(unmanaged.install_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(unmanaged.write_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(unmanaged.restart_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(unmanaged.read_state().attempts, 0);

        // 2. Active RD/OCU session -> defers WITHOUT consuming attempt cap
        let active = MockRepairHooks::new_legacy();
        active.idle.store(false, std::sync::atomic::Ordering::Release);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&active, None).await,
            LinuxDesktopA11yRepairOutcome::ActiveSession
        );
        assert_eq!(active.install_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(active.restart_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(active.read_state().attempts, 0);

        // 3. Failure retry limit = 3 with exponential backoff + CapReached
        let failing = MockRepairHooks::new_legacy();
        *failing.install_result.lock().unwrap() = Err("dpkg_locked".to_string());
        let r1 = repair_managed_linux_desktop_a11y_with(&failing, None).await;
        assert!(matches!(r1, LinuxDesktopA11yRepairOutcome::Failed { reason: "install_at_spi2_failed", .. }));
        assert_eq!(failing.read_state().attempts, 1);

        // Too soon -> RetryWait (no extra install call)
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&failing, None).await,
            LinuxDesktopA11yRepairOutcome::RetryWait { .. }
        ));
        assert_eq!(failing.install_calls.load(std::sync::atomic::Ordering::Acquire), 1);

        // After 5 min -> Attempt 2
        failing.now_ms.fetch_add(LINUX_DESKTOP_A11Y_RETRY_BASE_MS, std::sync::atomic::Ordering::AcqRel);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&failing, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { .. }
        ));
        assert_eq!(failing.read_state().attempts, 2);

        // After +5 min (< 10 min) -> still RetryWait
        failing.now_ms.fetch_add(LINUX_DESKTOP_A11Y_RETRY_BASE_MS, std::sync::atomic::Ordering::AcqRel);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&failing, None).await,
            LinuxDesktopA11yRepairOutcome::RetryWait { .. }
        ));

        // After +10 min total -> Attempt 3
        failing.now_ms.fetch_add(LINUX_DESKTOP_A11Y_RETRY_BASE_MS, std::sync::atomic::Ordering::AcqRel);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&failing, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { .. }
        ));
        assert_eq!(failing.read_state().attempts, 3);
        assert_eq!(failing.install_calls.load(std::sync::atomic::Ordering::Acquire), 3);

        // 4th try -> CapReached forever for this version
        failing.now_ms.fetch_add(100_000_000, std::sync::atomic::Ordering::AcqRel);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&failing, None).await,
            LinuxDesktopA11yRepairOutcome::CapReached
        );
        assert_eq!(failing.install_calls.load(std::sync::atomic::Ordering::Acquire), 3);

        // 4. Full success + config preservation + idempotent skip on subsequent runs
        let ok = MockRepairHooks::new_legacy();
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&ok, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: true }
        );
        let written = ok.written_script.lock().unwrap().clone().unwrap();
        assert!(written.contains("export DISPLAY=\":98\""));
        assert!(written.contains("export HOME=\"/home/customuser\""));
        assert_eq!(ok.restarted_callbacks.load(std::sync::atomic::Ordering::Acquire), 1);
        assert_eq!(
            ok.read_state().repaired_version,
            Some(LINUX_DESKTOP_A11Y_VERSION)
        );
        assert!(!ok.read_state().restart_required);
        assert!(!ok.read_state().bus_verify_pending);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&ok, None).await,
            LinuxDesktopA11yRepairOutcome::AlreadyRepaired
        );
        assert_eq!(ok.install_calls.load(std::sync::atomic::Ordering::Acquire), 1);
        assert_eq!(ok.write_calls.load(std::sync::atomic::Ordering::Acquire), 1);
        assert_eq!(ok.restart_calls.load(std::sync::atomic::Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn repair_handles_stop_mid_install_deferred_restart_late_bus_and_state_write_fail() {
        // Case A: Service active initially, stops during apt-get -> must NOT restart / resurrect stopped service
        let stopped_mid = MockRepairHooks::new_legacy();
        stopped_mid.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, false, ServiceActiveState::Inactive, false,
            )),
        ]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&stopped_mid, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: false }
        );
        assert_eq!(stopped_mid.restart_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert!(!stopped_mid.read_state().restart_required);

        // Case B: Active service already had fixed bus socket, lacked launcher; install+script finish,
        // RD enters and defers restart -> next run sees UpToDate disk+socket YET MUST STILL RESTART!
        let deferred = MockRepairHooks::new_legacy();
        deferred.fence_idle.store(false, std::sync::atomic::Ordering::Release);
        deferred.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, true,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, true, ServiceActiveState::Active, true,
            )),
            LinuxManagedDesktopA11yGap::UpToDate {
                config: ManagedLinuxDesktopConfig {
                    display: ":98".to_string(),
                    target_user: Some("customuser".to_string()),
                    target_home: "/home/customuser".to_string(),
                    runtime_dir_name: "imcodes-desktop".to_string(),
                    resolution: None,
                },
                service_state: ServiceActiveState::Active,
                bus_socket_ready: true,
                bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
            },
        ]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&deferred, None).await,
            LinuxDesktopA11yRepairOutcome::ActiveSession
        );
        assert!(deferred.read_state().restart_required);
        assert_eq!(deferred.read_state().attempts, 0);
        assert_eq!(deferred.restart_calls.load(std::sync::atomic::Ordering::Acquire), 0);

        // Next idle run sees UpToDate on disk + live socket, still performs pending restart!
        deferred.fence_idle.store(true, std::sync::atomic::Ordering::Release);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&deferred, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: true }
        );
        assert_eq!(deferred.restart_calls.load(std::sync::atomic::Ordering::Acquire), 1);
        assert_eq!(deferred.restarted_callbacks.load(std::sync::atomic::Ordering::Acquire), 1);
        assert!(!deferred.read_state().restart_required);

        // Case C: Restart succeeded, bus socket took >10s -> epoch MUST STILL bump immediately,
        // bus_verify_pending persisted, and next run when socket is ready completes cleanly!
        let late_bus = MockRepairHooks::new_legacy();
        *late_bus.wait_bus_result.lock().unwrap() = Err("bus_timeout_10s".to_string());
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&late_bus, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { reason: "bus_socket_timeout", .. }
        ));
        assert_eq!(
            late_bus.restarted_callbacks.load(std::sync::atomic::Ordering::Acquire),
            1,
            "epoch MUST bump immediately on restart even if bus wait times out"
        );
        assert!(late_bus.read_state().bus_verify_pending);
        assert!(!late_bus.read_state().restart_required);

        // Once bus socket finally appears, next run sees UpToDate + bus_verify_pending -> finalizes cleanly
        late_bus.set_gaps(vec![LinuxManagedDesktopA11yGap::UpToDate {
            config: ManagedLinuxDesktopConfig {
                display: ":98".to_string(),
                target_user: Some("customuser".to_string()),
                target_home: "/home/customuser".to_string(),
                runtime_dir_name: "imcodes-desktop".to_string(),
                resolution: None,
            },
            service_state: ServiceActiveState::Active,
            bus_socket_ready: true,
            bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
        }]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&late_bus, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: false }
        );
        assert!(!late_bus.read_state().bus_verify_pending);
        assert_eq!(
            late_bus.read_state().repaired_version,
            Some(LINUX_DESKTOP_A11Y_VERSION)
        );

        // Case D: Final done_state persistence failure MUST return Failed (never falsely Repaired)
        let write_fail = MockRepairHooks::new_legacy();
        write_fail.fail_done_write.store(true, std::sync::atomic::Ordering::Release);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&write_fail, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { reason: "write_state_failed", .. }
        ));
        assert_eq!(write_fail.read_state().repaired_version, None);

        // Case E: Case B Unknown after deferred restart MUST NOT clear restart_required or mark Repaired;
        // once systemctl recovers to Active, pending restart completes cleanly!
        let unknown_after_defer = MockRepairHooks::new_legacy();
        unknown_after_defer.fence_idle.store(false, std::sync::atomic::Ordering::Release);
        unknown_after_defer.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, true,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, true, ServiceActiveState::Active, true,
            )),
            LinuxManagedDesktopA11yGap::UpToDate {
                config: ManagedLinuxDesktopConfig {
                    display: ":98".to_string(),
                    target_user: Some("customuser".to_string()),
                    target_home: "/home/customuser".to_string(),
                    runtime_dir_name: "imcodes-desktop".to_string(),
                    resolution: None,
                },
                service_state: ServiceActiveState::Active,
                bus_socket_ready: true,
                bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
            },
            LinuxManagedDesktopA11yGap::UpToDate {
                config: ManagedLinuxDesktopConfig {
                    display: ":98".to_string(),
                    target_user: Some("customuser".to_string()),
                    target_home: "/home/customuser".to_string(),
                    runtime_dir_name: "imcodes-desktop".to_string(),
                    resolution: None,
                },
                service_state: ServiceActiveState::Unknown,
                bus_socket_ready: true,
                bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
            },
        ]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&unknown_after_defer, None).await,
            LinuxDesktopA11yRepairOutcome::ActiveSession
        );
        assert!(unknown_after_defer.read_state().restart_required);
        unknown_after_defer.fence_idle.store(true, std::sync::atomic::Ordering::Release);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&unknown_after_defer, None).await,
            LinuxDesktopA11yRepairOutcome::Failed {
                reason: "service_probe_unavailable",
                detail: "systemctl active state unknown while pending desktop restart exists".to_string(),
            }
        );
        assert!(unknown_after_defer.read_state().restart_required);
        assert_eq!(unknown_after_defer.read_state().repaired_version, None);
        unknown_after_defer.set_gaps(vec![LinuxManagedDesktopA11yGap::UpToDate {
            config: ManagedLinuxDesktopConfig {
                display: ":98".to_string(),
                target_user: Some("customuser".to_string()),
                target_home: "/home/customuser".to_string(),
                runtime_dir_name: "imcodes-desktop".to_string(),
                resolution: None,
            },
            service_state: ServiceActiveState::Active,
            bus_socket_ready: true,
            bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
        }]);
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&unknown_after_defer, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: true }
        );
        assert!(!unknown_after_defer.read_state().restart_required);
        assert_eq!(unknown_after_defer.read_state().repaired_version, Some(LINUX_DESKTOP_A11Y_VERSION));

        // Case F: Config changed mid-install while pre-write re-probe returns ProbeUnavailable ->
        // MUST fail closed and MUST NOT overwrite script with stale DISPLAY=:98 config!
        let probe_fail_mid = MockRepairHooks::new_legacy();
        probe_fail_mid.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::ProbeUnavailable {
                detail: "systemctl timed out after config changed to :2".to_string(),
            },
        ]);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&probe_fail_mid, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { reason: "service_probe_unavailable", .. }
        ));
        assert_eq!(probe_fail_mid.write_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        assert!(probe_fail_mid.written_script.lock().unwrap().is_none());

        // Case G: Post-install gap still reports missing launcher or outdated script -> MUST NOT mark Repaired!
        let still_missing_launcher = MockRepairHooks::new_legacy();
        still_missing_launcher.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, false, ServiceActiveState::Inactive, false,
            )),
        ]);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&still_missing_launcher, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { reason: "missing_at_spi_launcher_after_install", .. }
        ));
        assert_eq!(still_missing_launcher.read_state().repaired_version, None);

        let still_old_script = MockRepairHooks::new_legacy();
        still_old_script.set_gaps(vec![
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                true, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, true, ServiceActiveState::Active, false,
            )),
            LinuxManagedDesktopA11yGap::NeedsRepair(MockRepairHooks::sample_plan(
                false, true, ServiceActiveState::Inactive, false,
            )),
        ]);
        assert!(matches!(
            repair_managed_linux_desktop_a11y_with(&still_old_script, None).await,
            LinuxDesktopA11yRepairOutcome::Failed { reason: "session_script_still_needs_update", .. }
        ));
        assert_eq!(still_old_script.read_state().repaired_version, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bus_socket_backlog_full_probe_is_bounded_and_wait_times_out_releasing_locks() {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        use std::os::unix::ffi::OsStrExt;

        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let base_dir = std::env::temp_dir().join(format!("icb_{short_id}"));
        std::fs::create_dir_all(&base_dir).unwrap();
        let rt_dir = base_dir.join("r");
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::set_permissions(&rt_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let sock_path = rt_dir.join("bus");

        // Bind a tiny backlog=1 listener and NEVER call accept(), then saturate its backlog
        // strictly with O_NONBLOCK sockets so test setup itself never hangs.
        let path_bytes = sock_path.as_os_str().as_bytes();
        let mut un: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        assert!(path_bytes.len() < un.sun_path.len());
        un.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (idx, &b) in path_bytes.iter().enumerate() {
            un.sun_path[idx] = b as libc::c_char;
        }
        let addr_len = (std::mem::offset_of!(libc::sockaddr_un, sun_path) + path_bytes.len() + 1)
            as libc::socklen_t;
        let listen_raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
        assert!(listen_raw >= 0);
        let _listener_fd = unsafe { OwnedFd::from_raw_fd(listen_raw) };
        assert_eq!(
            unsafe {
                libc::bind(
                    listen_raw,
                    (&un as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                    addr_len,
                )
            },
            0
        );
        assert_eq!(unsafe { libc::listen(listen_raw, 1) }, 0);

        let connect_nonblocking_keep = || -> Option<OwnedFd> {
            let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
            if raw < 0 {
                return None;
            }
            let fd = unsafe { OwnedFd::from_raw_fd(raw) };
            let fl = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFL) };
            if fl < 0
                || unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, fl | libc::O_NONBLOCK) } < 0
            {
                return None;
            }
            let rc = unsafe {
                libc::connect(
                    fd.as_raw_fd(),
                    (&un as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                    addr_len,
                )
            };
            if rc == 0 {
                Some(fd)
            } else {
                None
            }
        };

        let mut held_conns: Vec<OwnedFd> = Vec::new();
        for _ in 0..64 {
            if let Some(fd) = connect_nonblocking_keep() {
                held_conns.push(fd);
            } else {
                break;
            }
        }
        assert!(!held_conns.is_empty(), "at least one backlog connection must succeed");

        let cur_uid = unsafe { libc::geteuid() };
        let start_probe = std::time::Instant::now();
        let saturated_probe = is_live_bus_unix_socket_under_with_timeout(
            &base_dir,
            &sock_path,
            Some(cur_uid),
            Duration::from_millis(40),
        );
        assert!(
            start_probe.elapsed() < Duration::from_millis(500),
            "bounded unix connect probe took {:?}",
            start_probe.elapsed()
        );
        #[cfg(target_os = "linux")]
        assert!(
            !saturated_probe,
            "Linux AF_UNIX saturated backlog must return false boundedly"
        );

        if !saturated_probe {
            let coord = Arc::new(LinuxDesktopA11yCoordination::new());
            let rd_idle_released = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let rd_flag = Arc::clone(&rd_idle_released);
            let ocu_write = Arc::clone(&coord.desktop_op_gate).try_write_owned().unwrap();
            let fence = RdIdleCommitGuard::new(Some(ocu_write), move || {
                rd_flag.store(true, std::sync::atomic::Ordering::Release);
            });
            assert!(!coord.is_ocu_idle());

            let wait_start = std::time::Instant::now();
            let res = wait_for_bus_socket_with_timeout(
                &base_dir,
                &sock_path,
                Some(cur_uid),
                Duration::from_millis(220),
                Duration::from_millis(40),
            )
            .await;
            assert!(res.is_err(), "backlog-full wait must time out instead of hanging");
            assert!(
                wait_start.elapsed() < Duration::from_secs(2),
                "backlog-full wait exceeded budget: {:?}",
                wait_start.elapsed()
            );

            drop(fence);
            assert!(rd_idle_released.load(std::sync::atomic::Ordering::Acquire));
            assert!(coord.is_ocu_idle());
            assert!(Arc::clone(&coord.desktop_op_gate).try_write_owned().is_ok());
            assert!(Arc::clone(&coord.desktop_op_gate).try_read_owned().is_ok());
        }

        drop(held_conns);
        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[tokio::test]
    async fn real_three_install_failures_surface_cap_hint_after_disk_reload_while_preserving_late_bus_check() {
        let dir = TempDirGuard::create_private("imcodes_a11y_cap3_").unwrap();
        let state_path = resolve_linux_desktop_a11y_repair_state_path(dir.path());
        let state_path_for_rw = state_path.clone();

        struct DiskBackedFailingHooks {
            dir: PathBuf,
            state_path: PathBuf,
            now_ms: std::sync::atomic::AtomicU64,
            install_calls: std::sync::atomic::AtomicUsize,
            restart_calls: std::sync::atomic::AtomicUsize,
            gap_mode: Mutex<LinuxManagedDesktopA11yGap>,
            fail_reason: Mutex<Option<&'static str>>,
        }

        impl LinuxDesktopA11yRepairHooks for DiskBackedFailingHooks {
            fn is_linux(&self) -> bool { true }
            fn is_privileged(&self) -> bool { true }
            fn now_ms(&self) -> u64 {
                self.now_ms.load(std::sync::atomic::Ordering::Acquire)
            }
            fn detect_gap(&self) -> A11yBoxFuture<'_, LinuxManagedDesktopA11yGap> {
                let g = self.gap_mode.lock().unwrap().clone();
                Box::pin(async move { g })
            }
            fn detect_package_manager(&self) -> Option<LinuxPackageManager> {
                Some(LinuxPackageManager::Apt)
            }
            fn read_state(&self) -> LinuxDesktopA11yRepairState {
                read_linux_desktop_a11y_repair_state_under(&self.dir, &self.state_path)
            }
            fn write_state(&self, state: &LinuxDesktopA11yRepairState) -> Result<(), String> {
                write_linux_desktop_a11y_repair_state_under(&self.dir, &self.state_path, state)
            }
            fn is_idle_for_repair(&self) -> A11yBoxFuture<'_, bool> {
                Box::pin(async { true })
            }
            fn try_acquire_restart_fence(&self) -> A11yBoxFuture<'_, Option<RdIdleCommitGuard>> {
                Box::pin(async { Some(RdIdleCommitGuard::noop()) })
            }
            fn install_at_spi2_packages(&self, _pkg_mgr: LinuxPackageManager) -> A11yBoxFuture<'_, Result<(), String>> {
                self.install_calls.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                let in_prog = self.read_state();
                assert_eq!(in_prog.last_reason.as_deref(), Some("in_progress"));
                assert!(
                    !is_linux_desktop_a11y_attempts_exhausted(&in_prog),
                    "in-progress attempt must never prematurely report CapReached"
                );
                let c = LinuxDesktopA11yCoordination::new();
                c.update_cached_from_state(&in_prog);
                assert_eq!(c.peek_cached_status(), CachedLinuxDesktopA11yStatus::Unknown);
                let err = *self.fail_reason.lock().unwrap();
                Box::pin(async move {
                    match err {
                        Some(msg) => Err(msg.to_string()),
                        None => Ok(()),
                    }
                })
            }
            fn write_session_script(&self, _content: &str) -> A11yBoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn restart_session_service(&self) -> A11yBoxFuture<'_, Result<(), String>> {
                self.restart_calls.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                Box::pin(async { Ok(()) })
            }
            fn wait_for_bus_socket(&self, _p: &Path, _u: Option<&str>) -> A11yBoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn sleep(&self, _ms: u64) -> A11yBoxFuture<'_, ()> {
                Box::pin(async {})
            }
        }

        let hooks = DiskBackedFailingHooks {
            dir: dir.path().to_path_buf(),
            state_path: state_path_for_rw,
            now_ms: std::sync::atomic::AtomicU64::new(1_000_000),
            install_calls: std::sync::atomic::AtomicUsize::new(0),
            restart_calls: std::sync::atomic::AtomicUsize::new(0),
            gap_mode: Mutex::new(LinuxManagedDesktopA11yGap::NeedsRepair(
                MockRepairHooks::sample_plan(true, true, ServiceActiveState::Active, false),
            )),
            fail_reason: Mutex::new(Some("dpkg_locked")),
        };

        for attempt in 1..=LINUX_DESKTOP_A11Y_MAX_ATTEMPTS {
            hooks.now_ms.fetch_add(120 * 60 * 1000, std::sync::atomic::Ordering::AcqRel);
            let outcome = repair_managed_linux_desktop_a11y_with(&hooks, None).await;
            assert!(matches!(
                outcome,
                LinuxDesktopA11yRepairOutcome::Failed { reason: "install_at_spi2_failed", .. }
            ));
            let disk_state = read_linux_desktop_a11y_repair_state_under(dir.path(), &state_path);
            assert_eq!(disk_state.attempts, attempt);
            assert!(
                disk_state.restart_required,
                "missing_at_spi_launcher keeps restart_required=true in failed state"
            );
        }
        assert_eq!(hooks.install_calls.load(std::sync::atomic::Ordering::Acquire), 3);

        // Reload state from disk as a fresh process would: MUST immediately report CapReached
        // despite restart_required == true!
        let reloaded_state = read_linux_desktop_a11y_repair_state_under(dir.path(), &state_path);
        assert!(is_linux_desktop_a11y_attempts_exhausted(&reloaded_state));
        let reloaded_coord = LinuxDesktopA11yCoordination::new();
        reloaded_coord.update_cached_from_state(&reloaded_state);
        assert!(matches!(
            reloaded_coord.peek_cached_status(),
            CachedLinuxDesktopA11yStatus::CapReached { ref last_reason, .. }
                if last_reason.as_deref() == Some("install_at_spi2_failed: dpkg_locked")
        ));

        // Passive late-bus confirmation after 3rd-attempt bus_socket_timeout still confirms Repaired
        // without dispatching any 4th install or restart!
        let bus_timeout_state = LinuxDesktopA11yRepairState {
            repaired_version: None,
            target_version: Some(LINUX_DESKTOP_A11Y_VERSION),
            attempts: LINUX_DESKTOP_A11Y_MAX_ATTEMPTS,
            last_attempt_at_ms: Some(1_000_000),
            last_reason: Some("bus_socket_timeout: waited 10s".to_string()),
            restart_required: false,
            bus_verify_pending: true,
        };
        write_linux_desktop_a11y_repair_state_under(dir.path(), &state_path, &bus_timeout_state).unwrap();
        reloaded_coord.update_cached_from_state(&bus_timeout_state);
        assert!(matches!(
            reloaded_coord.peek_cached_status(),
            CachedLinuxDesktopA11yStatus::CapReached { .. }
        ));
        *hooks.gap_mode.lock().unwrap() = LinuxManagedDesktopA11yGap::UpToDate {
            config: ManagedLinuxDesktopConfig {
                display: ":98".to_string(),
                target_user: Some("customuser".to_string()),
                target_home: "/home/customuser".to_string(),
                runtime_dir_name: "imcodes-desktop".to_string(),
                resolution: None,
            },
            service_state: ServiceActiveState::Active,
            bus_socket_ready: true,
            bus_socket_path: PathBuf::from("/run/imcodes-desktop/bus"),
        };
        assert_eq!(
            repair_managed_linux_desktop_a11y_with(&hooks, None).await,
            LinuxDesktopA11yRepairOutcome::Repaired { restarted_service: false }
        );
        assert_eq!(hooks.install_calls.load(std::sync::atomic::Ordering::Acquire), 3);
        assert_eq!(hooks.restart_calls.load(std::sync::atomic::Ordering::Acquire), 0);
        let final_state = read_linux_desktop_a11y_repair_state_under(dir.path(), &state_path);
        assert_eq!(final_state.repaired_version, Some(LINUX_DESKTOP_A11Y_VERSION));
        assert!(!final_state.bus_verify_pending);
    }

    #[test]
    fn spawn_gate_honors_linux_imcodes_home_and_skip_env() {
        assert!(should_spawn_linux_desktop_a11y_repair_task(true, None, None));
        assert!(should_spawn_linux_desktop_a11y_repair_task(true, Some("  "), Some("0")));
        assert!(!should_spawn_linux_desktop_a11y_repair_task(false, None, None));
        assert!(!should_spawn_linux_desktop_a11y_repair_task(true, Some("/tmp/iso"), None));
        assert!(!should_spawn_linux_desktop_a11y_repair_task(true, None, Some("1")));
    }
}
