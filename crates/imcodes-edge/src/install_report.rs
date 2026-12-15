//! First-run installer console UX, localization, health-lease wait, and failure reporting.
//!
//! Mirrors the behavioral contract of `src/node/install-report.ts`, `src/node/health-lease.ts`,
//! and `src/node/index.ts` for standalone / interactive installations, while keeping non-TTY,
//! `--no-os-register`, and `--json` paths fast and machine-parseable.

use crate::config::{now_epoch_ms, EdgeConfig};
use crate::service::LeaseRecord;
use std::ffi::OsStr;
use std::fs;
use std::io::{IsTerminal, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

pub const CONTROLLED_NODE_INSTALL_WARNING_SECONDS: u32 = 30;
pub const OWNER_NAME_MAX_CHARS: usize = 64;
pub const HEALTH_LEASE_WAIT_TIMEOUT_MS: u64 = 45_000;
pub const HEALTH_LEASE_POLL_MS: u64 = 250;
pub const HEALTH_LEASE_CLOCK_SKEW_MS: u64 = 60_000;
pub const CONSOLE_HOLD_KEYPRESS_TIMEOUT_MS: u64 = 600_000;
pub const CONSOLE_HOLD_COUNTDOWN_MS: u64 = 60_000;

const RULE: &str = "────────────────────────────────────────────────────────";

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallPlatform {
    Windows,
    Darwin,
    Linux,
}

impl InstallPlatform {
    pub fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::Darwin
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallFailureCause {
    NotElevated,
    EnrollmentMissing,
    EnrollmentRejected,
    ServerUnreachable,
    JournalRecovery,
    PublisherTrust,
    ServiceOffline,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleHoldMode {
    Keypress,
    Countdown,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyPoll {
    None,
    KeyPressed,
    Closed,
}

#[derive(Debug, Clone, Default)]
pub struct InstallConsentFacts<'a> {
    pub server_url: Option<&'a str>,
    pub owner_name: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct InstallSuccessFacts<'a> {
    pub display_name: Option<&'a str>,
    pub node_id: Option<&'a str>,
    pub ref_name: Option<&'a str>,
    pub server_url: &'a str,
    pub publisher_trust_error: Option<&'a str>,
    pub remote_desktop_warning: Option<&'a str>,
}

pub fn is_chinese(locale: &str) -> bool {
    let lower = locale.trim().to_ascii_lowercase();
    if !lower.starts_with("zh") {
        return false;
    }
    match lower.as_bytes().get(2) {
        None => true,
        Some(b'-' | b'_' | b'.') => true,
        Some(_) => false,
    }
}

pub fn resolve_installer_locale<'a>(
    env_vars: impl IntoIterator<Item = Option<&'a str>>,
    platform_ui_locale: Option<&str>,
) -> String {
    for val in env_vars.into_iter().flatten() {
        let trimmed = val.trim();
        if !trimmed.is_empty()
            && !trimmed.eq_ignore_ascii_case("C")
            && !trimmed.eq_ignore_ascii_case("POSIX")
        {
            let first = trimmed.split(':').next().unwrap_or(trimmed).trim();
            if !first.is_empty() {
                return first.to_string();
            }
        }
    }
    if let Some(ui) = platform_ui_locale.map(str::trim).filter(|s| !s.is_empty()) {
        return ui.to_string();
    }
    "en-US".to_string()
}

pub fn detect_installer_locale() -> String {
    let vars: Vec<Option<String>> = ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]
        .into_iter()
        .map(|k| std::env::var(k).ok())
        .collect();
    #[cfg(target_os = "windows")]
    let platform_ui = windows_platform::user_ui_locale();
    #[cfg(not(target_os = "windows"))]
    let platform_ui: Option<String> = None;

    resolve_installer_locale(vars.iter().map(|v| v.as_deref()), platform_ui.as_deref())
}

#[cfg(unix)]
fn resolve_unix_abs_path(path: &Path) -> Option<PathBuf> {
    let base = if path.is_relative() {
        std::env::current_dir().ok()?.join(path)
    } else {
        path.to_path_buf()
    };
    let mut resolved = PathBuf::new();
    for comp in base.components() {
        match comp {
            Component::RootDir => resolved.push(Path::new("/")),
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            Component::Normal(seg) => resolved.push(seg),
            Component::Prefix(_) => {}
        }
    }
    if resolved.as_os_str().is_empty() {
        None
    } else {
        Some(resolved)
    }
}

#[cfg(unix)]
pub fn unix_path_writable_via_ancestor(path: &Path) -> bool {
    let Some(abs) = resolve_unix_abs_path(path) else {
        return false;
    };
    let mut probe = Some(abs.as_path());
    while let Some(cur) = probe {
        if cur.exists() {
            if let Some(s) = cur.to_str() {
                if let Ok(cstr) = std::ffi::CString::new(s) {
                    return unsafe { libc::access(cstr.as_ptr(), libc::W_OK | libc::X_OK) == 0 };
                }
            }
            return false;
        }
        probe = cur.parent();
    }
    false
}

/// Checks before token redemption or any write whether the current install requires
/// administrator/root privileges that the process lacks.
pub fn requires_elevation_before_writes_with(
    platform: InstallPlatform,
    register_with_os: bool,
    elevated: bool,
    state_dir: &Path,
    cred_path: &Path,
    target_bin_dir: Option<&Path>,
    service_dir_override: Option<&Path>,
    dir_writable: &dyn Fn(&Path) -> bool,
) -> bool {
    if elevated {
        return false;
    }
    match platform {
        InstallPlatform::Windows => register_with_os,
        InstallPlatform::Darwin | InstallPlatform::Linux => {
            let mut dirs: Vec<&Path> = vec![state_dir];
            if let Some(p) = cred_path.parent() {
                dirs.push(p);
            }
            if let Some(bin_dir) = target_bin_dir {
                dirs.push(bin_dir);
            }
            if let Some(svc_dir) = service_dir_override {
                dirs.push(svc_dir);
            }
            dirs.into_iter().any(|d| !dir_writable(d))
        }
    }
}

pub fn requires_elevation_before_writes(
    platform: InstallPlatform,
    register_with_os: bool,
    state_dir: &Path,
    cred_path: &Path,
    target_bin_dir: Option<&Path>,
    service_dir_override: Option<&Path>,
) -> bool {
    let elevated = is_process_elevated();
    #[cfg(unix)]
    let checker = &unix_path_writable_via_ancestor;
    #[cfg(not(unix))]
    let checker = &|_: &Path| true;
    requires_elevation_before_writes_with(
        platform,
        register_with_os,
        elevated,
        state_dir,
        cred_path,
        target_bin_dir,
        service_dir_override,
        checker,
    )
}

pub fn init_installer_console() {
    #[cfg(target_os = "windows")]
    {
        windows_platform::enable_utf8_console();
    }
}

pub fn is_process_elevated() -> bool {
    #[cfg(unix)]
    {
        crate::config::is_effective_root()
    }
    #[cfg(target_os = "windows")]
    {
        windows_platform::is_elevated()
    }
    #[cfg(all(not(unix), not(target_os = "windows")))]
    {
        false
    }
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if rc == 0 {
            return true;
        }
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::EPERM)
        )
    }
    #[cfg(target_os = "windows")]
    {
        windows_platform::is_pid_alive(pid)
    }
    #[cfg(all(not(unix), not(target_os = "windows")))]
    {
        let _ = pid;
        false
    }
}

fn normalize_path_for_compare(path: &Path, platform: InstallPlatform) -> String {
    let raw = path.to_string_lossy();
    match platform {
        InstallPlatform::Windows => {
            let replaced = raw.replace('/', "\\");
            let mut parts: Vec<String> = Vec::new();
            let mut prefix = String::new();
            let rest = if replaced.len() >= 2 && replaced.as_bytes()[1] == b':' {
                prefix = replaced[..2].to_ascii_lowercase();
                if replaced.as_bytes().get(2) == Some(&b'\\') {
                    prefix.push('\\');
                    &replaced[3..]
                } else {
                    &replaced[2..]
                }
            } else if let Some(stripped) = replaced.strip_prefix("\\\\") {
                prefix = "\\\\".to_string();
                stripped
            } else if let Some(stripped) = replaced.strip_prefix('\\') {
                prefix = "\\".to_string();
                stripped
            } else {
                replaced.as_str()
            };
            for seg in rest.split('\\') {
                match seg {
                    "" | "." => {}
                    ".." => {
                        parts.pop();
                    }
                    s => parts.push(s.to_ascii_lowercase()),
                }
            }
            format!("{prefix}{}", parts.join("\\"))
        }
        InstallPlatform::Darwin | InstallPlatform::Linux => {
            let mut abs = false;
            let mut parts: Vec<String> = Vec::new();
            for comp in path.components() {
                match comp {
                    Component::RootDir => abs = true,
                    Component::CurDir => {}
                    Component::ParentDir => {
                        parts.pop();
                    }
                    Component::Normal(s) => {
                        if let Some(s_str) = s.to_str() {
                            if platform == InstallPlatform::Darwin {
                                parts.push(s_str.to_lowercase());
                            } else {
                                parts.push(s_str.to_string());
                            }
                        }
                    }
                    Component::Prefix(_) => {}
                }
            }
            if abs {
                format!("/{}", parts.join("/"))
            } else {
                parts.join("/")
            }
        }
    }
}

pub fn default_staged_bin_name(platform: InstallPlatform) -> &'static str {
    match platform {
        InstallPlatform::Windows => "imcodes-edge.exe",
        InstallPlatform::Darwin | InstallPlatform::Linux => "imcodes-edge",
    }
}

pub fn paths_differ(platform: InstallPlatform, source: &Path, staged: &Path) -> bool {
    normalize_path_for_compare(source, platform) != normalize_path_for_compare(staged, platform)
}

/// Returns `true` when this process should behave as an interactive/first-run installer rather
/// than a background daemon or explicit service invocation.
pub fn is_installer_launch(
    args: &[String],
    current_exe: &Path,
    staged_dir: &Path,
    has_embedded_enrollment: bool,
    platform: InstallPlatform,
) -> bool {
    if args.first().map(|s| s.as_str()) == Some("install") {
        return true;
    }
    if args.first().map(|s| s.as_str()) == Some("port-forward") {
        return false;
    }
    if args.iter().any(|a| {
        matches!(
            a.as_str(),
            "--version"
                | "-V"
                | "--help"
                | "-h"
                | "--headless"
                | "--foreground"
                | "--credential"
                | "--state-dir"
                | "--enroll-file"
                | "--enroll-stdin"
                | "--bin-dest"
                | "--service-dir"
                | "--no-os-register"
                | "--trust-peer"
                | "--log-level"
                | "--json"
        ) || a.starts_with("--trust-peer=")
    }) {
        return false;
    }
    if !args.is_empty() {
        return false;
    }
    if has_embedded_enrollment {
        return true;
    }
    let exe_name = current_exe
        .file_name()
        .unwrap_or_else(|| OsStr::new(default_staged_bin_name(platform)));
    let staged_by_name = staged_dir.join(exe_name);
    let staged_canonical = staged_dir.join(default_staged_bin_name(platform));
    let mut non_matching = paths_differ(platform, current_exe, &staged_by_name)
        && paths_differ(platform, current_exe, &staged_canonical);
    if platform == InstallPlatform::Darwin {
        let staged_macos_app_exe =
            crate::config::default_macos_install_executable_path(staged_dir);
        non_matching = non_matching && paths_differ(platform, current_exe, &staged_macos_app_exe);
    }
    non_matching
}

pub fn controlled_node_install_status(locale: &str) -> &'static str {
    if is_chinese(locale) {
        "IM.codes 安装中，请稍候..."
    } else {
        "Installing IM.codes, please wait..."
    }
}

pub fn remote_desktop_install_status(locale: &str) -> &'static str {
    if is_chinese(locale) {
        "正在安装远程桌面组件..."
    } else {
        "Installing Remote Desktop component..."
    }
}

pub fn sanitize_owner_name(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\u{0000}'..='\u{001f}' | '\u{007f}' | '\u{2028}' | '\u{2029}') {
            cleaned.push(' ');
        } else {
            cleaned.push(ch);
        }
    }
    let collapsed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(OWNER_NAME_MAX_CHARS).collect())
}

pub fn controlled_node_install_warning(locale: &str, facts: &InstallConsentFacts<'_>) -> String {
    let zh = is_chinese(locale);
    let owner_name = sanitize_owner_name(facts.owner_name);
    let mut destination = if zh {
        vec![
            String::new(),
            match &owner_name {
                Some(name) => format!("   ▸ 把这台电脑绑定到 {name} 的 IM.codes 账号"),
                None => "   ▸ 把这台电脑绑定到我的 IM.codes 账号".to_string(),
            },
            "     只有这个账号的主人能访问，".to_string(),
            "     只有拿到控制权限的人能远程控制它。".to_string(),
            "     权限随时可以收回。".to_string(),
        ]
    } else {
        vec![
            String::new(),
            match &owner_name {
                Some(name) => format!("   ▸ Bind this computer to {name}'s IM.codes account"),
                None => "   ▸ Bind this computer to my IM.codes account".to_string(),
            },
            "     Only that account holder can access it,".to_string(),
            "     and only those granted control can control it.".to_string(),
            "     Access can be revoked at any time.".to_string(),
        ]
    };

    if let Some(url) = facts.server_url.filter(|u| !u.trim().is_empty()) {
        if zh {
            destination.push(format!("     服务地址（仅用于连接同步）：{url}"));
        } else {
            destination.push(format!("     Server address (connection only): {url}"));
        }
    }

    let mut lines = if zh {
        vec![
            RULE.to_string(),
            "⚠️  警告：装完之后，别人就能远程控制这台电脑。".to_string(),
            String::new(),
            "   对方将可以：看到你的屏幕、操作你的鼠标键盘、".to_string(),
            "   读写你的文件、以管理员身份运行任何命令。".to_string(),
            "   这包括你的聊天记录、网银、照片和文档。".to_string(),
        ]
    } else {
        vec![
            RULE.to_string(),
            "⚠️  WARNING: after this, someone else can control this computer remotely.".to_string(),
            String::new(),
            "   They will be able to: see your screen, move your mouse and keyboard,".to_string(),
            "   read and write your files, and run any command as administrator.".to_string(),
            "   That includes your messages, your banking, and your photos.".to_string(),
        ]
    };
    lines.extend(destination);
    if zh {
        lines.extend([
            String::new(),
            "   如果你是被下面这些人或理由带到这里的，这就是诈骗：".to_string(),
            "     · 陌生人、“客服”、“技术支持”让你装".to_string(),
            "     · 自称公安/检察院/法院，说你涉案、要你“配合调查”".to_string(),
            "     · 刷单、贷款、投资、退款、解冻资金、领取补贴".to_string(),
            "     · 让你共享屏幕、开视频，或者念出验证码".to_string(),
            String::new(),
            "❗ 立即关闭当前窗口，并删除刚才下载的软件！".to_string(),
            "   真正的公检法不会让你装远程控制软件，也不会让你转账。".to_string(),
            "   现在关掉，对方什么也拿不到。".to_string(),
            RULE.to_string(),
        ]);
    } else {
        lines.extend([
            String::new(),
            "   If any of these is why you are here, it is a scam:".to_string(),
            "     · a stranger, \"support\", or \"technical service\" told you to install".to_string(),
            "     · someone claiming to be the police says you are under investigation".to_string(),
            "     · refunds, loans, investments, unfreezing money, claiming a subsidy".to_string(),
            "     · they asked you to share your screen or read out a verification code".to_string(),
            String::new(),
            "❗ Close this window now and delete the file you just downloaded!".to_string(),
            "   Real police never ask you to install remote-control software, and".to_string(),
            "   never ask you to move money. Close it now and they get nothing.".to_string(),
            RULE.to_string(),
        ]);
    }
    lines.join("\n")
}

pub fn controlled_node_install_countdown(locale: &str, seconds_left: u32) -> String {
    if is_chinese(locale) {
        format!("   {seconds_left} 秒后开始安装 —— 按任意键立即取消。")
    } else {
        format!("   Installing in {seconds_left}s — press any key to cancel.")
    }
}

pub fn controlled_node_install_declined(locale: &str) -> &'static str {
    if is_chinese(locale) {
        "已取消安装，这台电脑没有任何改动。"
    } else {
        "Install cancelled. Nothing on this computer was changed."
    }
}

pub fn classify_install_failure(error: &str) -> InstallFailureCause {
    let msg = error.to_ascii_lowercase();
    if msg.contains("requires administrator")
        || msg.contains("elevated privileges")
        || msg.contains("permission denied")
        || msg.contains("access is denied")
        || msg.contains("operation not permitted")
        || msg.contains("os error 5")
        || msg.contains("os error 13")
        || msg.contains("eacces")
        || msg.contains("eperm")
    {
        return InstallFailureCause::NotElevated;
    }
    if msg.contains("publisher trust") {
        return InstallFailureCause::PublisherTrust;
    }
    if msg.contains("manual recovery required") || msg.contains("journal is corrupt") {
        return InstallFailureCause::JournalRecovery;
    }
    if msg.contains("did not authenticate after installation") {
        return InstallFailureCause::ServiceOffline;
    }
    if msg.contains("enrollment blob")
        || msg.contains("enrollment trailer")
        || msg.contains("missing enrollment")
        || msg.contains("invalid enrollment payload")
        || msg.contains("invalid enrollment json")
        || msg.contains("enrollment_missing")
    {
        return InstallFailureCause::EnrollmentMissing;
    }
    // Check network/transport failures BEFORE rejection matching so wrapped errors
    // (e.g. `enrollment redeem failed: redeem_request_failed:...`) classify accurately.
    if msg.contains("redeem_request_failed")
        || msg.contains("http_client_build")
        || msg.contains("enotfound")
        || msg.contains("econnrefused")
        || msg.contains("etimedout")
        || msg.contains("econnreset")
        || msg.contains("fetch failed")
        || msg.contains("getaddrinfo")
        || msg.contains("dns error")
        || msg.contains("connection refused")
        || msg.contains("timed out")
        || msg.contains("network is unreachable")
        || msg.contains("error sending request")
        || msg.contains("failed to lookup address")
        || msg.contains("connection reset")
        || msg.contains("tcp connect error")
    {
        return InstallFailureCause::ServerUnreachable;
    }
    if msg.contains("redeem_failed")
        || msg.contains("redeem_http_400")
        || msg.contains("redeem_http_401")
        || msg.contains("redeem_http_403")
        || msg.contains("redeem_http_404")
        || msg.contains("redeem_http_409")
        || msg.contains("redeem_http_410")
        || msg.contains("redeem_http_422")
        || msg.contains("redeem_abi_mismatch")
        || msg.contains("redeem_origin_mismatch")
        || msg.contains("redeem_redirect_forbidden")
        || msg.contains("redeem_unexpected_plaintext_token")
        || msg.contains("redeem_missing_server_id")
        || msg.contains("redeem_invalid_node_id")
        || msg.contains(" 401")
        || msg.contains(" 409")
        || msg.starts_with("401")
        || msg.starts_with("409")
    {
        return InstallFailureCause::EnrollmentRejected;
    }
    InstallFailureCause::Unknown
}

fn elevation_hint(platform: InstallPlatform, zh: bool) -> String {
    match platform {
        InstallPlatform::Windows => {
            if zh {
                "请右键点击此程序，选择「以管理员身份运行」。".to_string()
            } else {
                "Right-click this program and choose \"Run as administrator\".".to_string()
            }
        }
        InstallPlatform::Darwin => {
            let cmd = "sudo ./imcodes-edge-macos";
            if zh {
                format!("请用 root 权限重新运行：{cmd}")
            } else {
                format!("Re-run with root privileges: {cmd}")
            }
        }
        InstallPlatform::Linux => {
            let cmd = "sudo ./imcodes-edge-linux";
            if zh {
                format!("请用 root 权限重新运行：{cmd}")
            } else {
                format!("Re-run with root privileges: {cmd}")
            }
        }
    }
}

fn hint_for(cause: InstallFailureCause, platform: InstallPlatform, zh: bool) -> String {
    match cause {
        InstallFailureCause::NotElevated => elevation_hint(platform, zh),
        InstallFailureCause::EnrollmentMissing => {
            if zh {
                "这个文件缺少安装凭据，可能被杀毒软件改动或没有下载完整。请从 IM.codes 重新下载一份，不要复制别人的副本。".to_string()
            } else {
                "This file carries no enrolment credential — antivirus may have altered it, or the download was incomplete. Download a fresh copy from IM.codes rather than copying someone else's.".to_string()
            }
        }
        InstallFailureCause::EnrollmentRejected => {
            if zh {
                "服务器拒绝了这个安装凭据：它可能已过期、已被撤销，或这份安装包已经用完了次数。请回到 IM.codes 重新生成安装链接。".to_string()
            } else {
                "The server rejected this enrolment credential: it may have expired, been revoked, or exhausted its uses. Generate a fresh install link from IM.codes.".to_string()
            }
        }
        InstallFailureCause::ServerUnreachable => {
            if zh {
                "无法连接到 IM.codes 服务器。请检查这台机器的网络、代理和防火墙设置。".to_string()
            } else {
                "Could not reach the IM.codes server. Check this machine's network, proxy and firewall settings.".to_string()
            }
        }
        InstallFailureCause::PublisherTrust => {
            if zh {
                "这台机器拒绝安装 IM.codes 的发布者证书。常见原因是组策略锁定了证书存储、杀毒软件拦截了 PowerShell，或这份安装包不是官方签名版本。请把上面这行「原因」连同这台机器的杀毒/组策略情况发给管理员。".to_string()
            } else {
                "This machine refused to install the IM.codes publisher certificate. Common causes are group policy locking the certificate stores, antivirus blocking PowerShell, or an installer that is not an officially signed release. Send the Reason line above, plus this machine's antivirus/group-policy situation, to your administrator.".to_string()
            }
        }
        InstallFailureCause::ServiceOffline => {
            if zh {
                "安装文件和后台任务已写入，但新节点未能在 45 秒内连接服务器。请运行只读诊断脚本，检查任务退出码、网络和认证日志；安装器不会再把这种情况显示为成功。".to_string()
            } else {
                "The files and background task were installed, but the new node did not connect to the server within 45 seconds. Run the read-only diagnostic script and check the task result, network, and authentication log; the installer no longer reports this state as success.".to_string()
            }
        }
        InstallFailureCause::JournalRecovery => {
            if zh {
                "这台机器上有一次未完成的安装残留，需要先清理。请联系管理员，或删除安装状态目录后重试。".to_string()
            } else {
                "A previous unfinished install is still on this machine and must be cleared first. Contact your administrator, or remove the install state directory and retry.".to_string()
            }
        }
        InstallFailureCause::Unknown => {
            if zh {
                "请把上面这条错误信息完整发给 IM.codes 管理员。".to_string()
            } else {
                "Send the exact error line above to your IM.codes administrator.".to_string()
            }
        }
    }
}

pub fn format_install_success(locale: &str, facts: &InstallSuccessFacts<'_>) -> String {
    let zh = is_chinese(locale);
    let name = facts
        .display_name
        .filter(|s| !s.is_empty())
        .or(facts.node_id.filter(|s| !s.is_empty()))
        .or(facts.ref_name.filter(|s| !s.is_empty()))
        .unwrap_or("");
    let mut lines: Vec<String> = Vec::new();
    lines.push(RULE.to_string());
    if zh {
        lines.push("✅ IM.codes 注册成功".to_string());
        lines.push(String::new());
        if !name.is_empty() {
            lines.push(format!("   设备名称：{name}"));
        }
        if let Some(node_id) = facts.node_id.filter(|s| !s.is_empty()) {
            lines.push(format!("   节点 ID： {node_id}"));
        }
        lines.push(format!("   服务器：  {}", facts.server_url));
        lines.push(String::new());
        lines.push("   这台机器已经注册，后台服务已安装并会开机自启。".to_string());
        lines.push("   现在可以在 IM.codes 网页端看到它了。".to_string());
        if let Some(err) = facts.publisher_trust_error.filter(|s| !s.is_empty()) {
            lines.push(String::new());
            lines.push("⚠️  发布者证书未能安装，远程桌面等原生功能暂不可用：".to_string());
            lines.push(format!("   {err}"));
            lines.push("   基础功能（终端、命令、文件传输）不受影响，可以先远程连上来再修。".to_string());
        }
        if let Some(err) = facts.remote_desktop_warning.filter(|s| !s.is_empty()) {
            lines.push(String::new());
            lines.push("⚠️  远程桌面组件安装失败（不影响受控节点注册与在线）：".to_string());
            lines.push(format!("   {err}"));
            lines.push("   可稍后在 IM.codes 网页端点击安装远程桌面组件。".to_string());
        }
    } else {
        lines.push("✅ IM.codes registered successfully".to_string());
        lines.push(String::new());
        if !name.is_empty() {
            lines.push(format!("   Device:  {name}"));
        }
        if let Some(node_id) = facts.node_id.filter(|s| !s.is_empty()) {
            lines.push(format!("   Node ID: {node_id}"));
        }
        lines.push(format!("   Server:  {}", facts.server_url));
        lines.push(String::new());
        lines.push("   This machine is registered. The background service is installed".to_string());
        lines.push("   and will start automatically on boot.".to_string());
        lines.push("   You can now see it in the IM.codes web app.".to_string());
        if let Some(err) = facts.publisher_trust_error.filter(|s| !s.is_empty()) {
            lines.push(String::new());
            lines.push("⚠️  The publisher certificate could not be installed, so native".to_string());
            lines.push("   features such as remote desktop stay unavailable:".to_string());
            lines.push(format!("   {err}"));
            lines.push("   Terminal, commands and file transfer still work, so you can".to_string());
            lines.push("   connect remotely and fix this from there.".to_string());
        }
        if let Some(err) = facts.remote_desktop_warning.filter(|s| !s.is_empty()) {
            lines.push(String::new());
            lines.push("⚠️  Remote Desktop component install failed (node enrollment succeeded):".to_string());
            lines.push(format!("   {err}"));
            lines.push("   You can retry installing Remote Desktop from the IM.codes web app.".to_string());
        }
    }
    lines.push(RULE.to_string());
    lines.join("\n")
}

pub fn format_port_forward_identity_line(
    server_id: &str,
    public_key_b64: &str,
    fingerprint: Option<&str>,
) -> String {
    match fingerprint.filter(|fp| !fp.is_empty()) {
        Some(fp) => format!("Port-forward identity key ({server_id}): {public_key_b64} ({fp})"),
        None => format!("Port-forward identity key ({server_id}): {public_key_b64}"),
    }
}

pub fn format_install_failure(
    locale: &str,
    platform: InstallPlatform,
    raw_error: &str,
    cause: Option<InstallFailureCause>,
) -> String {
    let zh = is_chinese(locale);
    let cause = cause.unwrap_or_else(|| classify_install_failure(raw_error));
    let hint = hint_for(cause, platform, zh);
    if zh {
        [
            RULE,
            "❌ IM.codes 注册失败",
            "",
            &format!("   原因：{raw_error}"),
            "",
            &format!("   {hint}"),
            RULE,
        ]
        .join("\n")
    } else {
        [
            RULE,
            "❌ IM.codes registration failed",
            "",
            &format!("   Reason: {raw_error}"),
            "",
            &format!("   {hint}"),
            RULE,
        ]
        .join("\n")
    }
}

pub fn console_hold_prompt(locale: &str) -> &'static str {
    if is_chinese(locale) {
        "按回车键关闭此窗口..."
    } else {
        "Press Enter to close this window..."
    }
}

pub fn console_hold_countdown(locale: &str, seconds: u64) -> String {
    if is_chinese(locale) {
        format!("此窗口将在 {seconds} 秒后关闭...")
    } else {
        format!("This window will close in {seconds} seconds...")
    }
}

pub fn console_hold_mode(
    installer_launch: bool,
    stdin_is_tty: bool,
    stdout_is_tty: bool,
) -> ConsoleHoldMode {
    if !installer_launch {
        return ConsoleHoldMode::None;
    }
    if stdin_is_tty {
        return ConsoleHoldMode::Keypress;
    }
    if stdout_is_tty {
        return ConsoleHoldMode::Countdown;
    }
    ConsoleHoldMode::None
}

pub fn clear_stale_health_lease(cfg: &EdgeConfig) {
    let lease_path = cfg.health_lease_path();
    match fs::remove_file(&lease_path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {}
    }
}

pub fn check_fresh_online_lease(
    lease_path: &Path,
    not_before_ms: u64,
    wall_now_ms: u64,
    pid_alive: &dyn Fn(u32) -> bool,
) -> bool {
    let Ok(raw) = fs::read_to_string(lease_path) else {
        return false;
    };
    let Ok(record) = serde_json::from_str::<LeaseRecord>(&raw) else {
        return false;
    };
    if record.version != 1 || record.pid == 0 {
        return false;
    }
    if record.updated_at < not_before_ms {
        return false;
    }
    if record.updated_at > wall_now_ms.saturating_add(HEALTH_LEASE_CLOCK_SKEW_MS) {
        return false;
    }
    pid_alive(record.pid)
}

pub async fn wait_for_online_lease_with(
    lease_path: &Path,
    not_before_ms: u64,
    timeout: Duration,
    poll_interval: Duration,
    now_ms: &dyn Fn() -> u64,
    pid_alive: &dyn Fn(u32) -> bool,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        if check_fresh_online_lease(lease_path, not_before_ms, now_ms(), pid_alive) {
            return Ok(());
        }
        let now = Instant::now();
        if now >= deadline {
            return Err("controlled node service did not authenticate after installation".to_string());
        }
        let remaining = deadline.saturating_duration_since(now);
        tokio::time::sleep(poll_interval.min(remaining)).await;
    }
}

pub async fn wait_for_online_lease(cfg: &EdgeConfig, not_before_ms: u64) -> Result<(), String> {
    wait_for_online_lease_with(
        &cfg.health_lease_path(),
        not_before_ms,
        Duration::from_millis(HEALTH_LEASE_WAIT_TIMEOUT_MS),
        Duration::from_millis(HEALTH_LEASE_POLL_MS),
        &now_epoch_ms,
        &is_pid_alive,
    )
    .await
}

pub fn warn_before_install_with(
    out: &mut dyn Write,
    locale: &str,
    facts: &InstallConsentFacts<'_>,
    seconds: u32,
    tick_interval: Duration,
    poll_key: &mut dyn FnMut(Duration) -> KeyPoll,
) -> bool {
    let warning = controlled_node_install_warning(locale, facts);
    let _ = writeln!(out, "{warning}");
    let _ = out.flush();

    for left in (0..=seconds).rev() {
        let line = controlled_node_install_countdown(locale, left);
        let _ = write!(out, "\r{line}   ");
        let _ = out.flush();
        if left == 0 {
            let _ = writeln!(out);
            let _ = out.flush();
            return true;
        }
        let deadline = Instant::now() + tick_interval;
        loop {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let slice = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(50));
            match poll_key(slice) {
                KeyPoll::KeyPressed => {
                    let _ = writeln!(out);
                    let _ = out.flush();
                    return false;
                }
                KeyPoll::Closed => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if !rem.is_zero() {
                        std::thread::sleep(rem);
                    }
                    break;
                }
                KeyPoll::None => {}
            }
        }
    }
    let _ = writeln!(out);
    let _ = out.flush();
    true
}

pub fn warn_before_install(locale: &str, facts: &InstallConsentFacts<'_>) -> bool {
    let mut stdout = std::io::stdout().lock();
    let mut input = ConsoleKeyReader::open(
        std::io::stdin().is_terminal(),
        std::io::stdout().is_terminal(),
    );
    warn_before_install_with(
        &mut stdout,
        locale,
        facts,
        CONTROLLED_NODE_INSTALL_WARNING_SECONDS,
        Duration::from_secs(1),
        &mut |d| input.poll_key(d),
    )
}

/// Runs the pre-write security warning & countdown when interactive consent is required,
/// returning `Ok(false)` (cancelled) before any callback write step executes.
#[cfg(test)]
pub fn run_before_writes_with<F, E>(
    out: &mut dyn Write,
    locale: &str,
    facts: &InstallConsentFacts<'_>,
    seconds: u32,
    tick_interval: Duration,
    poll_key: &mut dyn FnMut(Duration) -> KeyPoll,
    perform_writes: F,
) -> Result<bool, E>
where
    F: FnOnce() -> Result<(), E>,
{
    if !warn_before_install_with(out, locale, facts, seconds, tick_interval, poll_key) {
        let _ = writeln!(out, "{}", controlled_node_install_declined(locale));
        let _ = out.flush();
        return Ok(false);
    }
    perform_writes()?;
    Ok(true)
}

pub fn hold_console_for_reader_with(
    out: &mut dyn Write,
    locale: &str,
    mode: ConsoleHoldMode,
    keypress_timeout: Duration,
    countdown_duration: Duration,
    wait_for_key: &mut dyn FnMut(Duration) -> bool,
) {
    match mode {
        ConsoleHoldMode::None => {}
        ConsoleHoldMode::Countdown => {
            let secs = (countdown_duration.as_millis() as f64 / 1000.0).round() as u64;
            let _ = writeln!(out, "\n{}", console_hold_countdown(locale, secs));
            let _ = out.flush();
            std::thread::sleep(countdown_duration);
        }
        ConsoleHoldMode::Keypress => {
            let _ = writeln!(out, "\n{}", console_hold_prompt(locale));
            let _ = out.flush();
            let _ = wait_for_key(keypress_timeout);
        }
    }
}

pub fn hold_console_for_reader(installer_launch: bool, locale: &str) {
    let stdout_is_tty = std::io::stdout().is_terminal();
    let mut input = ConsoleKeyReader::open(std::io::stdin().is_terminal(), stdout_is_tty);
    let mode = console_hold_mode(installer_launch, input.is_interactive(), stdout_is_tty);
    if mode == ConsoleHoldMode::None {
        return;
    }
    let mut stdout = std::io::stdout().lock();
    hold_console_for_reader_with(
        &mut stdout,
        locale,
        mode,
        Duration::from_millis(CONSOLE_HOLD_KEYPRESS_TIMEOUT_MS),
        Duration::from_millis(CONSOLE_HOLD_COUNTDOWN_MS),
        &mut |timeout| {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                let rem = deadline.saturating_duration_since(Instant::now());
                let slice = rem.min(Duration::from_millis(100));
                match input.poll_enter(slice) {
                    KeyPoll::KeyPressed | KeyPoll::Closed => return true,
                    KeyPoll::None => {}
                }
            }
            false
        },
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyFilter {
    AnyKey,
    EnterOrInterrupt,
}

struct ConsoleKeyReader {
    interactive: bool,
    #[cfg(unix)]
    guard: Option<unix_platform::RawTermGuard>,
    #[cfg(target_os = "windows")]
    guard: Option<windows_platform::RawConsoleGuard>,
}

impl ConsoleKeyReader {
    fn open(stdin_is_tty: bool, stdout_is_tty: bool) -> Self {
        #[cfg(unix)]
        {
            let guard = if stdin_is_tty {
                unix_platform::RawTermGuard::enter_stdin()
            } else if stdout_is_tty {
                unix_platform::RawTermGuard::enter_controlling_tty()
            } else {
                None
            };
            Self {
                interactive: guard.is_some(),
                guard,
            }
        }
        #[cfg(target_os = "windows")]
        {
            let guard = if stdin_is_tty {
                windows_platform::RawConsoleGuard::enter_stdin()
            } else if stdout_is_tty {
                windows_platform::RawConsoleGuard::enter_conin()
            } else {
                None
            };
            Self {
                interactive: guard.is_some(),
                guard,
            }
        }
        #[cfg(all(not(unix), not(target_os = "windows")))]
        {
            let _ = stdout_is_tty;
            Self {
                interactive: stdin_is_tty,
            }
        }
    }

    fn is_interactive(&self) -> bool {
        self.interactive
    }

    fn poll_key(&mut self, timeout: Duration) -> KeyPoll {
        self.poll_with_filter(timeout, KeyFilter::AnyKey)
    }

    fn poll_enter(&mut self, timeout: Duration) -> KeyPoll {
        self.poll_with_filter(timeout, KeyFilter::EnterOrInterrupt)
    }

    fn poll_with_filter(&mut self, timeout: Duration, filter: KeyFilter) -> KeyPoll {
        if !self.interactive {
            std::thread::sleep(timeout);
            return KeyPoll::Closed;
        }
        #[cfg(unix)]
        {
            if let Some(ref guard) = self.guard {
                guard.poll_key(timeout, filter)
            } else {
                std::thread::sleep(timeout);
                KeyPoll::Closed
            }
        }
        #[cfg(target_os = "windows")]
        {
            if let Some(ref guard) = self.guard {
                guard.poll_key(timeout, filter)
            } else {
                std::thread::sleep(timeout);
                KeyPoll::Closed
            }
        }
        #[cfg(all(not(unix), not(target_os = "windows")))]
        {
            let _ = filter;
            std::thread::sleep(timeout);
            KeyPoll::Closed
        }
    }
}

#[cfg(unix)]
mod unix_platform {
    use super::{KeyFilter, KeyPoll};
    use std::time::{Duration, Instant};

    pub struct RawTermGuard {
        fd: libc::c_int,
        owned: bool,
        saved: libc::termios,
    }

    impl RawTermGuard {
        pub fn enter_stdin() -> Option<Self> {
            Self::enter_fd(libc::STDIN_FILENO, false)
        }

        pub fn enter_controlling_tty() -> Option<Self> {
            let fd = unsafe {
                libc::open(
                    b"/dev/tty\0".as_ptr() as *const libc::c_char,
                    libc::O_RDONLY | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return None;
            }
            if unsafe { libc::isatty(fd) } != 1 {
                unsafe { libc::close(fd) };
                return None;
            }
            Self::enter_fd(fd, true)
        }

        fn enter_fd(fd: libc::c_int, owned: bool) -> Option<Self> {
            unsafe {
                let mut saved: libc::termios = std::mem::zeroed();
                if libc::tcgetattr(fd, &mut saved) != 0 {
                    if owned {
                        let _ = libc::close(fd);
                    }
                    return None;
                }
                let mut raw = saved;
                // Disable ISIG too so Ctrl+C (0x03) is handled as a clean keypress cancellation
                // and Drop always restores terminal mode before exiting.
                raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG);
                raw.c_cc[libc::VMIN] = 0;
                raw.c_cc[libc::VTIME] = 0;
                if libc::tcsetattr(fd, libc::TCSANOW, &raw) != 0 {
                    if owned {
                        let _ = libc::close(fd);
                    }
                    return None;
                }
                let _ = libc::tcflush(fd, libc::TCIFLUSH);
                Some(Self { fd, owned, saved })
            }
        }

        pub fn poll_key(&self, timeout: Duration, filter: KeyFilter) -> KeyPoll {
            let deadline = Instant::now() + timeout;
            loop {
                let rem_ms = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(i32::MAX as u128) as libc::c_int;
                let mut pfd = libc::pollfd {
                    fd: self.fd,
                    events: libc::POLLIN,
                    revents: 0,
                };
                let rc = unsafe { libc::poll(&mut pfd, 1, rem_ms) };
                if rc < 0 {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error() == Some(libc::EINTR) {
                        if Instant::now() >= deadline {
                            return KeyPoll::None;
                        }
                        continue;
                    }
                    return KeyPoll::Closed;
                }
                if rc == 0 {
                    return KeyPoll::None;
                }
                if (pfd.revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
                    return KeyPoll::Closed;
                }
                if (pfd.revents & libc::POLLIN) != 0 {
                    let mut buf = [0u8; 64];
                    let n = unsafe {
                        libc::read(
                            self.fd,
                            buf.as_mut_ptr() as *mut libc::c_void,
                            buf.len(),
                        )
                    };
                    if n <= 0 {
                        return KeyPoll::Closed;
                    }
                    let bytes = &buf[..n as usize];
                    match filter {
                        KeyFilter::AnyKey => return KeyPoll::KeyPressed,
                        KeyFilter::EnterOrInterrupt => {
                            if bytes.iter().any(|b| matches!(b, b'\r' | b'\n' | 0x03 | 0x04)) {
                                return KeyPoll::KeyPressed;
                            }
                            if Instant::now() >= deadline {
                                return KeyPoll::None;
                            }
                            continue;
                        }
                    }
                }
                if (pfd.revents & libc::POLLHUP) != 0 {
                    return KeyPoll::Closed;
                }
                return KeyPoll::None;
            }
        }
    }

    impl Drop for RawTermGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = libc::tcsetattr(self.fd, libc::TCSANOW, &self.saved);
                if self.owned {
                    let _ = libc::close(self.fd);
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_platform {
    use super::{KeyFilter, KeyPoll};
    use std::ffi::c_void;
    use std::time::{Duration, Instant};

    const CP_UTF8: u32 = 65001;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ELEVATION_CLASS: i32 = 20;
    const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
    const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
    const ENABLE_LINE_INPUT: u32 = 0x0002;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const KEY_EVENT: u16 = 0x0001;
    const VK_RETURN: u16 = 0x0D;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: u32 = 5;

    type Handle = *mut c_void;

    #[repr(C)]
    #[derive(Default)]
    struct TokenElevation {
        token_is_elevated: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct InputRecord {
        event_type: u16,
        _pad: u16,
        data: [u32; 4],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
        fn SetConsoleOutputCP(w_code_page_id: u32) -> i32;
        fn SetConsoleCP(w_code_page_id: u32) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn CloseHandle(h_object: Handle) -> i32;
        fn GetLastError() -> u32;
        fn GetStdHandle(n_std_handle: u32) -> Handle;
        fn GetConsoleMode(h_console_handle: Handle, lp_mode: *mut u32) -> i32;
        fn SetConsoleMode(h_console_handle: Handle, dw_mode: u32) -> i32;
        fn FlushConsoleInputBuffer(h_console_input: Handle) -> i32;
        fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
        fn PeekConsoleInputW(
            h_console_input: Handle,
            lp_buffer: *mut InputRecord,
            n_length: u32,
            lp_number_of_events_read: *mut u32,
        ) -> i32;
        fn ReadConsoleInputW(
            h_console_input: Handle,
            lp_buffer: *mut InputRecord,
            n_length: u32,
            lp_number_of_events_read: *mut u32,
        ) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn GetExitCodeProcess(h_process: Handle, lp_exit_code: *mut u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: Handle,
        ) -> Handle;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: Handle,
            desired_access: u32,
            token_handle: *mut Handle,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: Handle,
            token_information_class: i32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    pub fn user_ui_locale() -> Option<String> {
        let lang_id = unsafe { GetUserDefaultUILanguage() };
        if lang_id == 0 {
            return None;
        }
        let primary = lang_id & 0x03ff;
        if primary == 0x04 {
            Some("zh-CN".to_string())
        } else {
            Some("en-US".to_string())
        }
    }

    pub fn enable_utf8_console() {
        unsafe {
            let _ = SetConsoleOutputCP(CP_UTF8);
            let _ = SetConsoleCP(CP_UTF8);
        }
    }

    pub fn is_elevated() -> bool {
        unsafe {
            let mut token: Handle = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token.is_null() {
                return false;
            }
            let mut elevation = TokenElevation::default();
            let mut returned: u32 = 0;
            let ok = GetTokenInformation(
                token,
                TOKEN_ELEVATION_CLASS,
                (&mut elevation as *mut TokenElevation).cast::<c_void>(),
                std::mem::size_of::<TokenElevation>() as u32,
                &mut returned,
            );
            let _ = CloseHandle(token);
            ok != 0 && elevation.token_is_elevated != 0
        }
    }

    pub fn is_pid_alive(pid: u32) -> bool {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut exit_code: u32 = 0;
            let got = GetExitCodeProcess(handle, &mut exit_code);
            let _ = CloseHandle(handle);
            got != 0 && exit_code == STILL_ACTIVE
        }
    }

    fn is_modifier_only_vk(vk: u16) -> bool {
        matches!(vk, 0x10 | 0x11 | 0x12 | 0x14 | 0x5B | 0x5C | 0x90 | 0x91)
    }

    pub struct RawConsoleGuard {
        handle: Handle,
        owned: bool,
        saved_mode: u32,
    }

    impl RawConsoleGuard {
        pub fn enter_stdin() -> Option<Self> {
            let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
            Self::enter_handle(handle, false)
        }

        pub fn enter_conin() -> Option<Self> {
            let name: Vec<u16> = "CONIN$\0".encode_utf16().collect();
            let handle = unsafe {
                CreateFileW(
                    name.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };
            Self::enter_handle(handle, true)
        }

        fn enter_handle(handle: Handle, owned: bool) -> Option<Self> {
            unsafe {
                if handle.is_null() || handle == (-1isize) as Handle {
                    return None;
                }
                let mut mode: u32 = 0;
                if GetConsoleMode(handle, &mut mode) == 0 {
                    if owned {
                        let _ = CloseHandle(handle);
                    }
                    return None;
                }
                let raw_mode = mode & !(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT);
                if SetConsoleMode(handle, raw_mode) == 0 {
                    if owned {
                        let _ = CloseHandle(handle);
                    }
                    return None;
                }
                let _ = FlushConsoleInputBuffer(handle);
                Some(Self {
                    handle,
                    owned,
                    saved_mode: mode,
                })
            }
        }

        pub fn poll_key(&self, timeout: Duration, filter: KeyFilter) -> KeyPoll {
            let deadline = Instant::now() + timeout;
            loop {
                let rem_ms = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(u32::MAX as u128) as u32;
                let wait = unsafe { WaitForSingleObject(self.handle, rem_ms) };
                if wait == WAIT_TIMEOUT {
                    return KeyPoll::None;
                }
                if wait != WAIT_OBJECT_0 {
                    return KeyPoll::Closed;
                }
                loop {
                    let mut rec = InputRecord::default();
                    let mut count: u32 = 0;
                    if unsafe { PeekConsoleInputW(self.handle, &mut rec, 1, &mut count) } == 0 {
                        return KeyPoll::Closed;
                    }
                    if count == 0 {
                        break;
                    }
                    if unsafe { ReadConsoleInputW(self.handle, &mut rec, 1, &mut count) } == 0 {
                        return KeyPoll::Closed;
                    }
                    if count == 0 {
                        break;
                    }
                    if rec.event_type == KEY_EVENT {
                        let key_down = rec.data[0] != 0;
                        let vk = (rec.data[1] >> 16) as u16;
                        let uchar = (rec.data[2] >> 16) as u16;
                        if key_down && !is_modifier_only_vk(vk) {
                            match filter {
                                KeyFilter::AnyKey => return KeyPoll::KeyPressed,
                                KeyFilter::EnterOrInterrupt => {
                                    if vk == VK_RETURN
                                        || matches!(uchar, 0x0D | 0x0A | 0x03 | 0x04)
                                    {
                                        return KeyPoll::KeyPressed;
                                    }
                                }
                            }
                        }
                    }
                }
                if Instant::now() >= deadline {
                    return KeyPoll::None;
                }
            }
        }
    }

    impl Drop for RawConsoleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = SetConsoleMode(self.handle, self.saved_mode);
                if self.owned {
                    let _ = CloseHandle(self.handle);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use crate::service::write_health_lease;
    use uuid::Uuid;

    #[test]
    fn locale_detection_handles_zh_and_posix_variants() {
        assert!(is_chinese("zh"));
        assert!(is_chinese("zh-CN"));
        assert!(is_chinese("zh-Hans-CN"));
        assert!(is_chinese("zh_CN.UTF-8"));
        assert!(!is_chinese("en-US"));
        assert!(!is_chinese("zhx"));

        assert_eq!(
            resolve_installer_locale([Some("C"), Some(""), Some("zh_CN.UTF-8")], Some("en-US")),
            "zh_CN.UTF-8"
        );
        // Explicit English env MUST override Chinese Windows UI locale.
        assert_eq!(
            resolve_installer_locale([Some("en_US.UTF-8"), None], Some("zh-CN")),
            "en_US.UTF-8"
        );
        // Unset / C / POSIX falls back to Windows UI locale.
        assert_eq!(
            resolve_installer_locale([None, Some("POSIX")], Some("zh-CN")),
            "zh-CN"
        );
        // No env and no UI locale defaults to en-US.
        assert_eq!(resolve_installer_locale([None, Some("C")], None), "en-US");
    }

    #[test]
    fn elevation_check_guards_unix_system_dirs_without_blocking_user_services() {
        // Non-root Unix writing to non-writable system dirs requires elevation.
        assert!(requires_elevation_before_writes_with(
            InstallPlatform::Linux,
            true,
            false,
            Path::new("/etc/imcodes/node"),
            Path::new("/etc/imcodes/node/credential.json"),
            None,
            None,
            &|p| !p.starts_with("/etc"),
        ));
        assert!(requires_elevation_before_writes_with(
            InstallPlatform::Linux,
            true,
            false,
            Path::new("/home/alice/.imcodes/node"),
            Path::new("/home/alice/.imcodes/node/credential.json"),
            None,
            Some(Path::new("/etc/systemd/system")),
            &|p| !p.starts_with("/etc"),
        ));
        // Writable custom directory (even under /opt or /etc in custom test env) MUST be allowed.
        assert!(!requires_elevation_before_writes_with(
            InstallPlatform::Linux,
            false,
            false,
            Path::new("/opt/writable-custom/node"),
            Path::new("/opt/writable-custom/node/credential.json"),
            Some(Path::new("/opt/writable-custom/bin")),
            None,
            &|_| true,
        ));
        // Non-root user-level install into writable $HOME dirs does NOT require root.
        assert!(!requires_elevation_before_writes_with(
            InstallPlatform::Linux,
            true,
            false,
            Path::new("/home/alice/.imcodes/node"),
            Path::new("/home/alice/.imcodes/node/credential.json"),
            Some(Path::new("/home/alice/.imcodes/node")),
            Some(Path::new("/home/alice/.config/systemd/user")),
            &|_| true,
        ));
        // Already-root skips elevation requirement.
        assert!(!requires_elevation_before_writes_with(
            InstallPlatform::Linux,
            true,
            true,
            Path::new("/etc/imcodes/node"),
            Path::new("/etc/imcodes/node/credential.json"),
            None,
            Some(Path::new("/etc/systemd/system")),
            &|_| false,
        ));
        // Windows requires Admin iff register_with_os == true and not elevated.
        assert!(requires_elevation_before_writes_with(
            InstallPlatform::Windows,
            true,
            false,
            Path::new(r"C:\ProgramData\IM.codes\node"),
            Path::new(r"C:\ProgramData\IM.codes\node\credential.json"),
            None,
            None,
            &|_| true,
        ));
        assert!(!requires_elevation_before_writes_with(
            InstallPlatform::Windows,
            false,
            false,
            Path::new(r"C:\temp\node"),
            Path::new(r"C:\temp\node\credential.json"),
            None,
            None,
            &|_| true,
        ));

        // Real filesystem checks via production `requires_elevation_before_writes` on Unix:
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let base = std::env::temp_dir().join(format!("imcodes_elev_real_{}", Uuid::new_v4()));
            let writable_custom = base.join("custom/nested/node");
            fs::create_dir_all(&base).unwrap();

            // 1. Relative nonexistent state dir + single-component relative credential path -> resolved via cwd (writable).
            assert!(unix_path_writable_via_ancestor(Path::new(
                "nonexistent-rel-imcodes-dir/sub"
            )));
            assert!(unix_path_writable_via_ancestor(
                Path::new("cred.json").parent().unwrap()
            ));

            // 2. Nonexistent nested dir under writable absolute dir -> allowed.
            assert!(!requires_elevation_before_writes(
                InstallPlatform::current(),
                false,
                &writable_custom,
                &writable_custom.join("credential.json"),
                Some(&writable_custom),
                None,
            ));

            // 3. When running non-root, real read-only directory (0o555) triggers NotElevated,
            //    and real /etc/systemd/system triggers NotElevated when writable-check fails.
            if !crate::config::is_effective_root() {
                let locked = base.join("locked");
                fs::create_dir_all(&locked).unwrap();
                fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
                let locked_child = locked.join("node");
                assert!(requires_elevation_before_writes(
                    InstallPlatform::current(),
                    true,
                    &locked_child,
                    &locked_child.join("credential.json"),
                    None,
                    None,
                ));
                assert!(requires_elevation_before_writes(
                    InstallPlatform::current(),
                    true,
                    &writable_custom,
                    &writable_custom.join("credential.json"),
                    None,
                    Some(Path::new("/etc/systemd/system")),
                ));
                let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));
            }
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn installer_launch_detection_distinguishes_downloaded_vs_staged_and_flags() {
        let staged_dir = Path::new(r"C:\ProgramData\IM.codes\node");
        let staged_exe = Path::new(r"C:\ProgramData\IM.codes\node\imcodes-edge.exe");
        let downloaded_exe = Path::new(r"C:\Users\Alice\Downloads\imcodes-edge-win-x64.exe");

        assert!(!is_installer_launch(
            &[],
            staged_exe,
            staged_dir,
            false,
            InstallPlatform::Windows
        ));
        assert!(!is_installer_launch(
            &[],
            Path::new(r"c:\programdata\im.codes\node\.\IMCODES-EDGE.EXE"),
            staged_dir,
            false,
            InstallPlatform::Windows
        ));
        assert!(is_installer_launch(
            &[],
            downloaded_exe,
            staged_dir,
            false,
            InstallPlatform::Windows
        ));
        assert!(is_installer_launch(
            &[],
            staged_exe,
            staged_dir,
            true,
            InstallPlatform::Windows
        ));

        // Explicit daemon or test invocations must never be hijacked as interactive installer launches.
        assert!(!is_installer_launch(
            &["--credential".into(), "/tmp/c.json".into()],
            downloaded_exe,
            staged_dir,
            false,
            InstallPlatform::Linux
        ));
        assert!(!is_installer_launch(
            &["--headless".into()],
            downloaded_exe,
            staged_dir,
            false,
            InstallPlatform::Linux
        ));
        assert!(!is_installer_launch(
            &["--enroll-stdin".into(), "--credential".into(), "/tmp/c.json".into()],
            downloaded_exe,
            staged_dir,
            false,
            InstallPlatform::Linux
        ));
        assert!(is_installer_launch(
            &["install".into()],
            staged_exe,
            staged_dir,
            false,
            InstallPlatform::Linux
        ));

        // Linux path normalization remains case-sensitive.
        assert!(is_installer_launch(
            &[],
            Path::new("/Opt/IMCodes/imcodes-edge"),
            Path::new("/opt/imcodes"),
            false,
            InstallPlatform::Linux
        ));
    }

    #[test]
    fn darwin_app_bundle_installed_launch_is_not_misclassified_as_installer() {
        let staged_dir = Path::new("/Library/Application Support/imcodes-node");
        let app_exe = crate::config::default_macos_install_executable_path(staged_dir);

        // Regression test for upgrading from bare launchd plist (empty args) into IM.codes Node.app:
        // empty args without embedded enrollment inside the installed .app must launch daemon mode.
        assert!(!is_installer_launch(
            &[],
            &app_exe,
            staged_dir,
            false,
            InstallPlatform::Darwin
        ));

        // Case-insensitive macOS APFS/HFS+ path + dot segment + trailing slash variants must also match.
        let variant = PathBuf::from(format!(
            "/library/application support/imcodes-node/{}/contents/macos/./{}",
            crate::config::macos_node_app_config()
                .macos_app_name
                .to_lowercase(),
            crate::config::macos_node_app_config()
                .executable_name
                .to_uppercase()
        ));
        assert!(!is_installer_launch(
            &[],
            &variant,
            Path::new("/Library/Application Support/imcodes-node/"),
            false,
            InstallPlatform::Darwin
        ));

        // Legacy bare macOS executables under staged_dir continue to launch as daemon too.
        for legacy in &crate::config::macos_node_app_config().legacy_bare_executable_names {
            assert!(!is_installer_launch(
                &[],
                &staged_dir.join(legacy),
                staged_dir,
                false,
                InstallPlatform::Darwin
            ));
        }

        // First-run downloaded .app or binary outside staged_dir with empty args must still install.
        let tmp_app_exe = crate::config::default_macos_install_executable_path(Path::new("/tmp"));
        assert!(is_installer_launch(
            &[],
            &tmp_app_exe,
            staged_dir,
            false,
            InstallPlatform::Darwin
        ));
        assert!(is_installer_launch(
            &[],
            Path::new("/Users/alice/Downloads/imcodes-node-macos"),
            staged_dir,
            false,
            InstallPlatform::Darwin
        ));

        // Embedded enrollment inside installed .app still triggers installer semantics as contracted.
        assert!(is_installer_launch(
            &[],
            &app_exe,
            staged_dir,
            true,
            InstallPlatform::Darwin
        ));

        // Explicit daemon flags from outside staged_dir must never be classified as installer.
        assert!(!is_installer_launch(
            &["--headless".into()],
            &tmp_app_exe,
            staged_dir,
            false,
            InstallPlatform::Darwin
        ));
    }

    #[test]
    fn warning_sanitizes_owner_name_and_localizes_zh_and_en() {
        let dirty_owner = "Alice\n\r❗FAKE LINE\x00   Corp\u{2028}VeryLongNameThatExceedsSixtyFourCharactersInTotalLengthForTestingPurposes";
        let sanitized = sanitize_owner_name(Some(dirty_owner)).unwrap();
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\r'));
        assert!(!sanitized.contains('\u{2028}'));
        assert!(sanitized.chars().count() <= OWNER_NAME_MAX_CHARS);

        let zh_warn = controlled_node_install_warning(
            "zh-CN",
            &InstallConsentFacts {
                server_url: Some("https://im.example.com"),
                owner_name: Some("Alice\nBob"),
            },
        );
        assert!(zh_warn.contains("⚠️  警告：装完之后，别人就能远程控制这台电脑。"));
        assert!(zh_warn.contains("把这台电脑绑定到 Alice Bob 的 IM.codes 账号"));
        assert!(zh_warn.contains("服务地址（仅用于连接同步）：https://im.example.com"));
        assert!(zh_warn.contains("❗ 立即关闭当前窗口，并删除刚才下载的软件！"));

        let en_warn = controlled_node_install_warning(
            "en-US",
            &InstallConsentFacts {
                server_url: Some("https://im.example.com"),
                owner_name: None,
            },
        );
        assert!(en_warn.contains("⚠️  WARNING: after this, someone else can control this computer remotely."));
        assert!(en_warn.contains("Bind this computer to my IM.codes account"));
        assert!(en_warn.contains("Server address (connection only): https://im.example.com"));
        assert!(en_warn.contains("❗ Close this window now and delete the file you just downloaded!"));
    }

    #[test]
    fn warn_countdown_completes_without_keypress_and_cancels_on_single_keypress() {
        let mut out_proceed = Vec::new();
        let proceeded = warn_before_install_with(
            &mut out_proceed,
            "zh-CN",
            &InstallConsentFacts::default(),
            3,
            Duration::from_millis(1),
            &mut |_| KeyPoll::None,
        );
        assert!(proceeded);
        let text = String::from_utf8(out_proceed).unwrap();
        assert!(text.contains("3 秒后开始安装 —— 按任意键立即取消。"));
        assert!(text.contains("0 秒后开始安装 —— 按任意键立即取消。"));

        let mut out_cancel = Vec::new();
        let mut polls = 0u32;
        let proceeded_after_key = warn_before_install_with(
            &mut out_cancel,
            "en-US",
            &InstallConsentFacts::default(),
            30,
            Duration::from_millis(5),
            &mut |_| {
                polls += 1;
                if polls == 1 {
                    KeyPoll::KeyPressed
                } else {
                    KeyPoll::None
                }
            },
        );
        assert!(!proceeded_after_key);
        let cancel_text = String::from_utf8(out_cancel).unwrap();
        assert!(cancel_text.contains("Installing in 30s — press any key to cancel."));
        assert!(!cancel_text.contains("Installing in 29s"));
    }

    #[test]
    fn cancellation_exits_before_any_credential_or_service_write() {
        let dir = std::env::temp_dir().join(format!("imcodes_cancel_nowrite_{}", Uuid::new_v4()));
        let state_dir = dir.join("node");
        let cred_path = state_dir.join("credential.json");
        let mut out = Vec::new();
        let mut wrote = false;

        let res = run_before_writes_with(
            &mut out,
            "zh-CN",
            &InstallConsentFacts {
                server_url: Some("https://im.example.com"),
                owner_name: Some("Alice"),
            },
            30,
            Duration::from_millis(5),
            &mut |_| KeyPoll::KeyPressed,
            || -> Result<(), String> {
                wrote = true;
                fs::create_dir_all(&state_dir).map_err(|e| e.to_string())?;
                fs::write(&cred_path, "{}").map_err(|e| e.to_string())?;
                Ok(())
            },
        );
        assert_eq!(res.unwrap(), false);
        assert!(!wrote);
        assert!(!state_dir.exists());
        assert!(!cred_path.exists());
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("已取消安装，这台电脑没有任何改动。"));

        let mut out_proceed = Vec::new();
        let mut wrote_after_countdown = false;
        let res_ok = run_before_writes_with(
            &mut out_proceed,
            "en-US",
            &InstallConsentFacts::default(),
            1,
            Duration::from_millis(1),
            &mut |_| KeyPoll::None,
            || -> Result<(), String> {
                wrote_after_countdown = true;
                fs::create_dir_all(&state_dir).map_err(|e| e.to_string())?;
                fs::write(&cred_path, "{}").map_err(|e| e.to_string())?;
                Ok(())
            },
        );
        assert_eq!(res_ok.unwrap(), true);
        assert!(wrote_after_countdown);
        assert!(cred_path.is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn success_and_failure_formatters_cover_all_causes_and_hints() {
        let zh_ok = format_install_success(
            "zh-CN",
            &InstallSuccessFacts {
                display_name: Some("office-pc"),
                node_id: Some("1234567890"),
                ref_name: None,
                server_url: "https://im.example.com",
                publisher_trust_error: Some("cert blocked"),
                remote_desktop_warning: None,
            },
        );
        assert!(zh_ok.contains("✅ IM.codes 注册成功"));
        assert!(zh_ok.contains("设备名称：office-pc"));
        assert!(zh_ok.contains("节点 ID： 1234567890"));
        assert!(zh_ok.contains("服务器：  https://im.example.com"));
        assert!(zh_ok.contains("⚠️  发布者证书未能安装"));

        let pf_line = format_port_forward_identity_line("srv_1", "PUBKEY_B64", Some("fp_abc"));
        assert_eq!(pf_line, "Port-forward identity key (srv_1): PUBKEY_B64 (fp_abc)");

        assert_eq!(
            classify_install_failure("requires administrator privileges"),
            InstallFailureCause::NotElevated
        );
        assert_eq!(
            classify_install_failure("missing enrollment blob in executable"),
            InstallFailureCause::EnrollmentMissing
        );
        assert_eq!(
            classify_install_failure("redeem_http_401:expired"),
            InstallFailureCause::EnrollmentRejected
        );
        assert_eq!(
            classify_install_failure("enrollment redeem failed: redeem_http_401:expired"),
            InstallFailureCause::EnrollmentRejected
        );
        assert_eq!(
            classify_install_failure("redeem_request_failed:connection refused"),
            InstallFailureCause::ServerUnreachable
        );
        assert_eq!(
            classify_install_failure(
                "enrollment redeem failed: redeem_request_failed:error sending request for url (https://example.com)"
            ),
            InstallFailureCause::ServerUnreachable
        );
        assert_eq!(
            classify_install_failure("enrollment redeem failed: redeem_http_500:internal error"),
            InstallFailureCause::Unknown
        );
        assert_eq!(
            classify_install_failure("controlled node service did not authenticate after installation"),
            InstallFailureCause::ServiceOffline
        );
        assert_eq!(
            classify_install_failure("publisher trust store denied"),
            InstallFailureCause::PublisherTrust
        );
        assert_eq!(
            classify_install_failure("manual recovery required: journal is corrupt"),
            InstallFailureCause::JournalRecovery
        );
        assert_eq!(
            classify_install_failure("unexpected glitch"),
            InstallFailureCause::Unknown
        );

        let win_fail = format_install_failure(
            "zh-CN",
            InstallPlatform::Windows,
            "requires administrator",
            None,
        );
        assert!(win_fail.contains("❌ IM.codes 注册失败"));
        assert!(win_fail.contains("原因：requires administrator"));
        assert!(win_fail.contains("以管理员身份运行"));

        let linux_fail = format_install_failure(
            "en-US",
            InstallPlatform::Linux,
            "requires administrator",
            None,
        );
        assert!(linux_fail.contains("❌ IM.codes registration failed"));
        assert!(linux_fail.contains("Re-run with root privileges: sudo ./imcodes-edge-linux"));
    }

    #[test]
    fn console_hold_mode_and_prompts_match_tty_combinations() {
        assert_eq!(console_hold_mode(false, true, true), ConsoleHoldMode::None);
        assert_eq!(console_hold_mode(true, true, true), ConsoleHoldMode::Keypress);
        assert_eq!(console_hold_mode(true, false, true), ConsoleHoldMode::Countdown);
        assert_eq!(console_hold_mode(true, false, false), ConsoleHoldMode::None);

        let mut out_key = Vec::new();
        hold_console_for_reader_with(
            &mut out_key,
            "zh-CN",
            ConsoleHoldMode::Keypress,
            Duration::from_millis(50),
            Duration::from_millis(5),
            &mut |_| true,
        );
        assert!(String::from_utf8(out_key).unwrap().contains("按回车键关闭此窗口..."));

        let mut out_cd = Vec::new();
        hold_console_for_reader_with(
            &mut out_cd,
            "en-US",
            ConsoleHoldMode::Countdown,
            Duration::from_millis(50),
            Duration::from_millis(2),
            &mut |_| false,
        );
        assert!(String::from_utf8(out_cd).unwrap().contains("This window will close in 0 seconds..."));
    }

    #[tokio::test]
    async fn wait_for_online_lease_rejects_stale_and_dead_pid_then_accepts_live_lease() {
        let dir = std::env::temp_dir().join(format!("imcodes_lease_wait_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        // Write a stale lease first, clear it, verify it's gone.
        write_health_lease(&cfg).unwrap();
        assert!(cfg.health_lease_path().exists());
        clear_stale_health_lease(&cfg);
        assert!(!cfg.health_lease_path().exists());

        // Stale timestamp (< not_before) fails.
        let not_before = now_epoch_ms() + 10_000;
        write_health_lease(&cfg).unwrap();
        assert!(!check_fresh_online_lease(
            &cfg.health_lease_path(),
            not_before,
            now_epoch_ms(),
            &|_| true
        ));

        // Dead PID fails.
        assert!(!check_fresh_online_lease(
            &cfg.health_lease_path(),
            0,
            now_epoch_ms(),
            &|_| false
        ));

        // Valid fresh lease passes quickly.
        let res = wait_for_online_lease_with(
            &cfg.health_lease_path(),
            0,
            Duration::from_millis(50),
            Duration::from_millis(5),
            &now_epoch_ms,
            &|pid| pid == crate::config::current_pid(),
        )
        .await;
        assert!(res.is_ok());

        // Missing lease times out with exact ServiceOffline error string.
        clear_stale_health_lease(&cfg);
        let timeout_err = wait_for_online_lease_with(
            &cfg.health_lease_path(),
            0,
            Duration::from_millis(15),
            Duration::from_millis(5),
            &now_epoch_ms,
            &|_| true,
        )
        .await
        .unwrap_err();
        assert_eq!(
            classify_install_failure(&timeout_err),
            InstallFailureCause::ServiceOffline
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
