#![allow(dead_code)]

use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

#[cfg(target_os = "linux")]
use crate::remote_desktop::artifact::{LinuxSharedLibVerifier, RealLinuxSharedLibVerifier};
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

pub const UBUNTU_MANUAL_INSTALL_CMD: &str = "sudo apt-get update && sudo apt-get install -y xvfb x11-utils x11-xserver-utils xauth dbus-x11 libx11-6 libxext6 libxtst6 libxfixes3 libxrandr2 xfce4 mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget ca-certificates xfce4-whiskermenu-plugin fonts-noto-core fonts-noto-color-emoji";
pub const CENTOS_MANUAL_INSTALL_CMD: &str = "sudo dnf install -y epel-release && sudo dnf install -y xorg-x11-server-Xvfb xorg-x11-xauth xorg-x11-utils dbus-x11 xfce4-session xfwm4 xfce4-panel xfdesktop xfce4-terminal thunar mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget";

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
}

impl LinuxDesktopProvisionFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedDistro => "unsupported_distro",
            Self::NoDesktopUser => "no_desktop_user",
            Self::InstallFailed => "install_failed",
            Self::SudoRequired => "sudo_required",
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

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create_private(prefix: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("{prefix}{}", Uuid::new_v4()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder
            .create(&path)
            .map_err(|e| format!("create_temp_dir:{e}"))?;
        #[cfg(unix)]
        {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("chmod_temp_dir:{e}"))?;
        }
        Ok(Self { path })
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

pub async fn check_linux_passwordless_sudo() -> bool {
    if is_linux_root_user() {
        return true;
    }
    #[cfg(unix)]
    {
        let mut cmd = tokio::process::Command::new("sudo");
        cmd.args(["-n", "true"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        match tokio::time::timeout(Duration::from_secs(3), cmd.status()).await {
            Ok(Ok(status)) => status.success(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

async fn default_run_script(script_path: &Path, args: &[String]) -> ScriptExecOutput {
    let is_root = is_linux_root_user();
    let mut cmd = if is_root {
        let mut c = tokio::process::Command::new("bash");
        c.arg(script_path);
        c
    } else {
        let mut c = tokio::process::Command::new("sudo");
        c.arg("-n").arg("bash").arg(script_path);
        c
    };
    cmd.args(args)
        .env("DEBIAN_FRONTEND", "noninteractive")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ScriptExecOutput {
                code: 1,
                output: format!("failed to spawn desktop installer: {e}"),
            };
        }
    };

    match tokio::time::timeout(
        Duration::from_millis(PROVISION_TIMEOUT_MS),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
            combined.push_str(&String::from_utf8_lossy(&out.stderr));
            let code = out.status.code().unwrap_or(1);
            ScriptExecOutput {
                code,
                output: tail_utf8_bytes(&combined, OUTPUT_TAIL_BYTES),
            }
        }
        Ok(Err(e)) => ScriptExecOutput {
            code: 1,
            output: tail_utf8_bytes(&format!("desktop installer failed: {e}"), OUTPUT_TAIL_BYTES),
        },
        Err(_) => ScriptExecOutput {
            code: 1,
            output: "desktop installer timed out after 30m".to_string(),
        },
    }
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

    let res = run_script(script_path, script_args).await;
    if res.code != 0 {
        return LinuxDesktopProvisionResult::Err {
            reason: LinuxDesktopProvisionFailure::InstallFailed,
            detail: Some(res.output),
        };
    }

    LinuxDesktopProvisionResult::Ok { user }
}

pub async fn provision_linux_desktop_environment() -> LinuxDesktopProvisionResult {
    provision_linux_desktop_environment_with(
        linux_desktop_provision_supported,
        detect_linux_package_manager,
        || async { is_linux_root_user() || check_linux_passwordless_sudo().await },
        || std::fs::read_to_string("/etc/passwd").map_err(|e| format!("read_passwd:{e}")),
        pick_linux_desktop_user,
        |script_path, args| async move { default_run_script(&script_path, &args).await },
    )
    .await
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

pub async fn ensure_linux_desktop_if_needed(
    worker_path: Option<&Path>,
) -> Option<LinuxDesktopProvisionResult> {
    ensure_linux_desktop_if_needed_with(
        worker_path,
        default_linux_graphical_display_available,
        check_linux_worker_libraries,
        provision_linux_desktop_environment,
    )
    .await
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
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Dnf))
            .contains("sudo dnf install"));
        assert!(get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Yum))
            .contains("sudo yum install"));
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
}
