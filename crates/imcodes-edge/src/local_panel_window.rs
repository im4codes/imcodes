use crate::config::{now_epoch_ms, runtime_arch, runtime_os};
use crate::enrollment::{atomic_write_bytes, normalize_server_origin, ControlledNodeCredential};
use crate::local_panel::{SettingsPane, LOCAL_PANEL_HOST, LOCAL_PANEL_PORT, LOCAL_PANEL_ROOT_PATH};
use crate::remote_desktop::artifact::{
    compiled_windows_signer_pin, download_rd_artifact_with_options,
    rename_dir_with_retry_delays, RealWindowsAuthenticodeVerifier, WindowsAuthenticodeVerifier,
    WINDOWS_RENAME_RETRY_DELAYS,
};
use crate::remote_desktop::{is_symlink_path, is_valid_sha256_lower};
use base64::{engine::general_purpose::STANDARD as B64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
#[cfg(any(target_os = "linux", test))]
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

// Helper trait alias so enrollment crate usage stays clean without unused warnings.
#[allow(dead_code)]
fn _sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

pub const AIDESK_PRODUCT_NAME: &str = "aiDesk.to by IM.codes";
pub const AIDESK_MACOS_APP_NAME: &str = "aiDesk.to by IM.codes.app";
#[allow(dead_code)]
pub const AIDESK_MACOS_BUNDLE_ID: &str = "to.aidesk.app";
pub const AIDESK_LINUX_DESKTOP_FILE_NAME: &str = "aidesk.desktop";
pub const AIDESK_WINDOWS_SHORTCUT_FILE_NAME: &str = "aiDesk.to by IM.codes.lnk";
pub const AIDESK_LOCAL_UI_EXECUTABLE_NAME: &str = "aidesk-local-ui";
#[allow(dead_code)]
pub const AIDESK_PANEL_HOST_PLIST_KEY: &str = "AiDeskHostsPanelWindow";

pub const LOCAL_PANEL_WINDOW_TITLE: &str = AIDESK_PRODUCT_NAME;
pub const LOCAL_PANEL_WINDOW_STATE_FILE: &str = "local-panel-window.json";
pub const LOCAL_PANEL_WINDOW_LOCK_FILE: &str = "local-panel-window.lock";
pub const LOCAL_PANEL_RUNTIME_MISSING_FILE: &str = "aidesk-runtime-missing.json";
pub const LOCAL_PANEL_PROFILE_DIR_ENV: &str = "IMCODES_LOCAL_PANEL_PROFILE_DIR";
pub const LOCAL_PANEL_WINDOW_WIDTH: u32 = 960;
pub const LOCAL_PANEL_WINDOW_HEIGHT: u32 = 640;
pub const LOCAL_PANEL_REFUSING_PROXY: &str = "http://127.0.0.1:1";
pub const LOCAL_PANEL_LINUX_WM_CLASS: &str = "aidesk";
pub const LOCAL_PANEL_PENDING_LAUNCH_MS: u64 = 20_000;
pub const LOCAL_PANEL_WINDOW_RECORD_TOLERANCE_MS: u64 = 5_000;

#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_TRAY_FLAG: &str = "--tray";
#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_QUIT_FLAG: &str = "--quit";
#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_EXIT_RUNTIME_MISSING: i32 = 3;
#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_LAUNCH_WAIT_MS: u64 = 2_000;
#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_DIRECT_WATCH_MS: u64 = 1_500;
#[allow(dead_code)]
pub const LOCAL_PANEL_WINDOWS_RUNTIME_MISSING_REMEMBER_MS: u64 = 5 * 60_000;
#[allow(dead_code)]
pub const WINDOWS_TRAY_SESSION_POLL_INTERVAL_MS: u64 = 15_000;
#[allow(dead_code)]
pub const WINDOWS_TRAY_TRANSIENT_RETRY_MS: u64 = 60_000;

pub const AIDESK_LOCAL_UI_ARTIFACT_DIRECTORY: &str = "aidesk-local-ui";
pub const AIDESK_LOCAL_UI_MANIFEST_FILENAME: &str = "aidesk-local-ui.manifest.json";
pub const AIDESK_LOCAL_UI_NOTICES_FILENAME: &str = "THIRD-PARTY-NOTICES.txt";
pub const AIDESK_LOCAL_UI_VERIFIED_FILENAME: &str = "aidesk-local-ui.verified.json";
pub const AIDESK_LOCAL_UI_MANIFEST_SCHEMA_VERSION: u32 = 1;
pub const AIDESK_LOCAL_UI_VERIFIED_SCHEMA_VERSION: u32 = 1;
pub const AIDESK_LOCAL_UI_MANIFEST_MAX_BYTES: usize = 16 * 1024;
pub const AIDESK_LOCAL_UI_NOTICES_MAX_BYTES: usize = 256 * 1024;
pub const AIDESK_LOCAL_UI_VERIFIED_MAX_BYTES: usize = 4 * 1024;
pub const AIDESK_LOCAL_UI_MAX_BYTES: u64 = 256 * 1024 * 1024;

pub const ASSET_AIDESK_LOCAL_UI: &str = "aidesk-local-ui";
pub const ASSET_AIDESK_LOCAL_UI_MANIFEST: &str = "aidesk-local-ui-manifest";
pub const ASSET_AIDESK_LOCAL_UI_NOTICES: &str = "aidesk-local-ui-notices";

pub const LINUX_AIDESK_ICON_NAME: &str = "aidesk";
pub const DESKTOP_ENTRY_MANAGED_MARKER: &str = "X-IMCodes-Managed=true";

pub const LOCAL_PANEL_WARNING_BAR_FLAGS: &[&str] = &[
    "--host-resolver-rules",
    "--no-sandbox",
    "--disable-web-security",
    "--ignore-certificate-errors",
    "--allow-running-insecure-content",
    "--single-process",
    "--disable-site-isolation-trials",
    "--disable-gpu-sandbox",
    "--reduce-security-for-testing",
    "--enable-automation",
    "--remote-debugging-port",
    "--remote-debugging-pipe",
    "--user-level-cache-dir",
    "--disable-popup-blocking-for-tests",
];

#[allow(dead_code)]
pub const LOCAL_PANEL_APP_MODE_BROWSERS_WIN32: &[&str] = &["msedge.exe", "chrome.exe", "brave.exe"];
#[allow(dead_code)]
pub const LOCAL_PANEL_APP_MODE_BROWSERS_DARWIN: &[&str] =
    &["Microsoft Edge", "Google Chrome", "Brave Browser", "Chromium"];
#[allow(dead_code)]
pub const LOCAL_PANEL_APP_MODE_BROWSERS_LINUX: &[&str] = &[
    "microsoft-edge",
    "microsoft-edge-stable",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "brave-browser",
];

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const AIDESK_ICO_BYTES: &[u8] = include_bytes!("../assets/aidesk.ico");
const AIDESK_PNG_48_BYTES: &[u8] = include_bytes!("../assets/aidesk-48.png");
const AIDESK_PNG_256_BYTES: &[u8] = include_bytes!("../assets/aidesk-256.png");

pub fn local_panel_url() -> String {
    format!("http://{LOCAL_PANEL_HOST}:{LOCAL_PANEL_PORT}{LOCAL_PANEL_ROOT_PATH}")
}

pub fn is_allowed_local_panel_url(value: &str) -> bool {
    let Ok(parsed) = url::Url::parse(value) else {
        return false;
    };
    parsed.scheme() == "http"
        && parsed.host_str() == Some(LOCAL_PANEL_HOST)
        && parsed.port() == Some(LOCAL_PANEL_PORT)
        && parsed.username().is_empty()
        && parsed.password().is_none()
}

pub fn is_allowed_desktop_browser_url(value: &str) -> bool {
    is_allowed_local_panel_url(value) || crate::enrollment::normalize_server_origin(value).is_ok()
}

pub fn build_local_panel_app_mode_args(profile_dir: &Path, is_linux: bool) -> Vec<String> {
    let mut args = vec![
        format!("--app={}", local_panel_url()),
        format!("--user-data-dir={}", profile_dir.to_string_lossy()),
        format!("--window-size={LOCAL_PANEL_WINDOW_WIDTH},{LOCAL_PANEL_WINDOW_HEIGHT}"),
        format!("--proxy-server={LOCAL_PANEL_REFUSING_PROXY}"),
        format!("--proxy-bypass-list={LOCAL_PANEL_HOST};localhost"),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--disable-extensions".to_string(),
        "--disable-features=Translate".to_string(),
    ];
    if is_linux {
        args.push(format!("--class={LOCAL_PANEL_LINUX_WM_CLASS}"));
        args.push(format!("--name={LOCAL_PANEL_LINUX_WM_CLASS}"));
    }
    args
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalPanelPlatformKind {
    Win32,
    Darwin,
    Linux,
    Unsupported,
}

impl LocalPanelPlatformKind {
    #[allow(dead_code)]
    pub fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Win32
        }
        #[cfg(target_os = "macos")]
        {
            Self::Darwin
        }
        #[cfg(target_os = "linux")]
        {
            Self::Linux
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            Self::Unsupported
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPanelWindowMechanism {
    Native,
    AppMode,
    DefaultBrowser,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalPanelWindowReason {
    OpenedNative,
    OpenedAppMode,
    OpenedDefaultBrowser,
    FocusedExisting,
    KeptExisting,
    NoPanel,
    NoDesktop,
    NoUserSession,
    NativeUiMissing,
    NativeRuntimeMissing,
    LaunchInProgress,
    NoAppModeBrowser,
    LaunchFailed,
    #[allow(dead_code)]
    UrlRejected,
    UnsupportedPlatform,
}

impl LocalPanelWindowReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenedNative => "opened_native_window",
            Self::OpenedAppMode => "opened_app_mode_window",
            Self::OpenedDefaultBrowser => "opened_default_browser",
            Self::FocusedExisting => "focused_existing_window",
            Self::KeptExisting => "kept_existing_window_focus_unsupported",
            Self::NoPanel => "panel_not_running",
            Self::NoDesktop => "no_desktop_session",
            Self::NoUserSession => "no_user_session",
            Self::NativeUiMissing => "native_window_not_installed",
            Self::NativeRuntimeMissing => "native_runtime_missing",
            Self::LaunchInProgress => "launch_in_progress",
            Self::NoAppModeBrowser => "no_app_mode_browser_found",
            Self::LaunchFailed => "launch_failed",
            Self::UrlRejected => "url_not_allowed",
            Self::UnsupportedPlatform => "unsupported_platform",
        }
    }
}

pub fn opened_reason_of(mechanism: LocalPanelWindowMechanism) -> LocalPanelWindowReason {
    match mechanism {
        LocalPanelWindowMechanism::Native => LocalPanelWindowReason::OpenedNative,
        LocalPanelWindowMechanism::AppMode => LocalPanelWindowReason::OpenedAppMode,
        LocalPanelWindowMechanism::DefaultBrowser => LocalPanelWindowReason::OpenedDefaultBrowser,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPanelWindowFacts {
    pub platform: LocalPanelPlatformKind,
    pub panel_running: bool,
    pub has_desktop: bool,
    pub native_ui_installed: bool,
    pub native_hosts_own_instance: bool,
    pub app_mode_browsers: Vec<String>,
    pub existing_window_alive: bool,
    pub can_focus_existing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalPanelWindowAttempt {
    Native,
    AppMode { browser: String },
    DefaultBrowser,
}

impl LocalPanelWindowAttempt {
    pub fn mechanism(&self) -> LocalPanelWindowMechanism {
        match self {
            Self::Native => LocalPanelWindowMechanism::Native,
            Self::AppMode { .. } => LocalPanelWindowMechanism::AppMode,
            Self::DefaultBrowser => LocalPanelWindowMechanism::DefaultBrowser,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalPanelWindowPlan {
    None {
        reason: LocalPanelWindowReason,
    },
    Focus {
        reason: LocalPanelWindowReason,
    },
    Open {
        attempts: Vec<LocalPanelWindowAttempt>,
        skipped: Vec<LocalPanelWindowReason>,
    },
}

pub fn plan_local_panel_window(facts: &LocalPanelWindowFacts) -> LocalPanelWindowPlan {
    if facts.platform == LocalPanelPlatformKind::Unsupported {
        return LocalPanelWindowPlan::None {
            reason: LocalPanelWindowReason::UnsupportedPlatform,
        };
    }
    if !facts.panel_running {
        return LocalPanelWindowPlan::None {
            reason: LocalPanelWindowReason::NoPanel,
        };
    }
    if !facts.has_desktop {
        return LocalPanelWindowPlan::None {
            reason: if facts.platform == LocalPanelPlatformKind::Linux {
                LocalPanelWindowReason::NoDesktop
            } else {
                LocalPanelWindowReason::NoUserSession
            },
        };
    }
    if facts.existing_window_alive
        && !(facts.native_ui_installed && facts.native_hosts_own_instance)
    {
        return LocalPanelWindowPlan::Focus {
            reason: if facts.can_focus_existing {
                LocalPanelWindowReason::FocusedExisting
            } else {
                LocalPanelWindowReason::KeptExisting
            },
        };
    }
    let mut attempts = Vec::new();
    let mut skipped = Vec::new();
    if facts.native_ui_installed {
        attempts.push(LocalPanelWindowAttempt::Native);
    } else {
        skipped.push(LocalPanelWindowReason::NativeUiMissing);
    }
    if !facts.app_mode_browsers.is_empty() {
        for browser in &facts.app_mode_browsers {
            attempts.push(LocalPanelWindowAttempt::AppMode {
                browser: browser.clone(),
            });
        }
    } else {
        skipped.push(LocalPanelWindowReason::NoAppModeBrowser);
    }
    attempts.push(LocalPanelWindowAttempt::DefaultBrowser);
    LocalPanelWindowPlan::Open { attempts, skipped }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelWindowRecord {
    pub pid: u32,
    pub started_at_ms: u64,
    pub mechanism: LocalPanelWindowMechanism,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelPendingLaunch {
    pub at_ms: u64,
    pub mechanism: LocalPanelWindowMechanism,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalPanelPendingWrapper {
    pending_launch: LocalPanelPendingLaunch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowProcessInfo {
    pub pid: u32,
    pub started_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowPidProbe {
    pub alive: bool,
    pub started_at_ms: Option<u64>,
}

pub fn is_recorded_window_alive(
    record: &LocalPanelWindowRecord,
    probe: &WindowPidProbe,
    tolerance_ms: u64,
) -> bool {
    if record.pid == 0 || !probe.alive {
        return false;
    }
    match probe.started_at_ms {
        None => true,
        Some(actual) => actual.abs_diff(record.started_at_ms) <= tolerance_ms,
    }
}

pub fn parse_window_record(raw: &str) -> Option<LocalPanelWindowRecord> {
    let rec: LocalPanelWindowRecord = serde_json::from_str(raw).ok()?;
    if rec.pid == 0 {
        return None;
    }
    Some(rec)
}

pub fn parse_pending_launch(raw: &str) -> Option<LocalPanelPendingLaunch> {
    let wrap: LocalPanelPendingWrapper = serde_json::from_str(raw).ok()?;
    Some(wrap.pending_launch)
}

pub trait LocalPanelWindowStore: Send + Sync {
    fn read(&self) -> Option<String>;
    fn write(&self, value: &str);
    fn clear(&self);
}

pub struct FileWindowRecordStore {
    state_dir: PathBuf,
}

impl FileWindowRecordStore {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }

    fn file_path(&self) -> PathBuf {
        self.state_dir.join(LOCAL_PANEL_WINDOW_STATE_FILE)
    }
}

impl LocalPanelWindowStore for FileWindowRecordStore {
    fn read(&self) -> Option<String> {
        let path = self.file_path();
        if is_symlink_path(&path) {
            return None;
        }
        fs::read_to_string(path).ok()
    }

    fn write(&self, value: &str) {
        let _ = fs::create_dir_all(&self.state_dir);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.state_dir, fs::Permissions::from_mode(0o700));
        }
        let path = self.file_path();
        let _ = atomic_write_bytes(&path, value.as_bytes(), false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }

    fn clear(&self) {
        let _ = fs::remove_file(self.file_path());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LockAcquireError {
    Busy,
    Unavailable(String),
}

/// Advisory lock file in `state_dir` coordinating concurrent launches within an owner
/// directory; fails closed if the lock cannot be acquired (`Busy` -> `LaunchInProgress`,
/// `Unavailable` -> error).
struct StateDirWindowLockGuard {
    path: PathBuf,
}

impl StateDirWindowLockGuard {
    fn acquire(state_dir: &Path, timeout: Duration) -> Result<Self, LockAcquireError> {
        if is_symlink_path(state_dir) {
            return Err(LockAcquireError::Unavailable(
                "window_lock_state_dir_symlink".to_string(),
            ));
        }
        fs::create_dir_all(state_dir)
            .map_err(|e| LockAcquireError::Unavailable(format!("window_lock_mkdir:{e}")))?;
        let lock_path = state_dir.join(LOCAL_PANEL_WINDOW_LOCK_FILE);
        if is_symlink_path(&lock_path) {
            return Err(LockAcquireError::Unavailable(
                "window_lock_symlink_refused".to_string(),
            ));
        }
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock_path)
            {
                Ok(mut f) => {
                    use std::io::Write;
                    let _ = writeln!(f, "{}", std::process::id());
                    return Ok(Self { path: lock_path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Recover stale lock left behind by a crashed launcher (>30s old).
                    if let Ok(meta) = fs::symlink_metadata(&lock_path) {
                        if let Ok(modified) = meta.modified() {
                            if modified.elapsed().unwrap_or_default() > Duration::from_secs(30) {
                                let _ = fs::remove_file(&lock_path);
                                continue;
                            }
                        }
                    }
                    if std::time::Instant::now() >= deadline {
                        return Err(LockAcquireError::Busy);
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    return Err(LockAcquireError::Unavailable(format!(
                        "window_lock_open:{e}"
                    )));
                }
            }
        }
    }
}

impl Drop for StateDirWindowLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRuntimeMissingRecord {
    pub path: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub until_ms: u64,
}

pub fn read_native_runtime_missing_until(
    state_dir: &Path,
    exe_path: &Path,
    size: u64,
    mtime_ms: u64,
    now_ms: u64,
) -> Option<u64> {
    let rec_path = state_dir.join(LOCAL_PANEL_RUNTIME_MISSING_FILE);
    if is_symlink_path(&rec_path) {
        return None;
    }
    let raw = fs::read_to_string(&rec_path).ok()?;
    let rec: NativeRuntimeMissingRecord = serde_json::from_str(&raw).ok()?;
    if rec.path == exe_path.to_string_lossy()
        && rec.size == size
        && rec.mtime_ms == mtime_ms
        && now_ms < rec.until_ms
    {
        Some(rec.until_ms)
    } else {
        None
    }
}

pub fn write_native_runtime_missing_until(
    state_dir: &Path,
    exe_path: &Path,
    size: u64,
    mtime_ms: u64,
    until_ms: u64,
) {
    let _ = fs::create_dir_all(state_dir);
    let rec = NativeRuntimeMissingRecord {
        path: exe_path.to_string_lossy().into_owned(),
        size,
        mtime_ms,
        until_ms,
    };
    if let Ok(bytes) = serde_json::to_vec(&rec) {
        let _ = atomic_write_bytes(
            &state_dir.join(LOCAL_PANEL_RUNTIME_MISSING_FILE),
            &bytes,
            false,
        );
    }
}

pub fn clear_native_runtime_missing(state_dir: &Path) {
    let _ = fs::remove_file(state_dir.join(LOCAL_PANEL_RUNTIME_MISSING_FILE));
}

pub fn decode_windows_result_text(raw: &str) -> &str {
    raw.trim_start_matches('\u{FEFF}').trim()
}

// ---------------------------------------------------------------------------
// Manifest & Sidecar Verification (aidesk-local-ui)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AideskLocalUiManifest {
    pub schema_version: u32,
    pub artifact: String,
    pub os: String,
    pub arch: String,
    pub version: String,
    pub size: u64,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AideskLocalUiVerifiedRecord {
    pub schema_version: u32,
    pub sha256: String,
    pub size: u64,
    pub mtime_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer_sha256: Option<String>,
    pub verified_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifySource {
    Record,
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAideskLocalUi {
    pub path: PathBuf,
    pub sha256: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub source: VerifySource,
}

pub fn aidesk_local_ui_executable_filename(os: &str) -> &'static str {
    if os == "win32" {
        "aidesk-local-ui.exe"
    } else {
        AIDESK_LOCAL_UI_EXECUTABLE_NAME
    }
}

pub fn aidesk_local_ui_dir(exec_dir: &Path, os: &str, arch: &str) -> PathBuf {
    exec_dir
        .join(AIDESK_LOCAL_UI_ARTIFACT_DIRECTORY)
        .join(format!("{os}-{arch}"))
}

fn is_valid_version_token(version: &str) -> bool {
    let mut chars = version.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || version.len() > 64 {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

pub fn parse_and_validate_aidesk_local_ui_manifest(
    bytes: &[u8],
    expected_os: &str,
    expected_arch: &str,
) -> Result<AideskLocalUiManifest, String> {
    if bytes.is_empty() || bytes.len() > AIDESK_LOCAL_UI_MANIFEST_MAX_BYTES {
        return Err("aidesk_manifest_size_invalid".to_string());
    }
    let manifest: AideskLocalUiManifest =
        serde_json::from_slice(bytes).map_err(|e| format!("aidesk_manifest_parse:{e}"))?;
    if manifest.schema_version != AIDESK_LOCAL_UI_MANIFEST_SCHEMA_VERSION {
        return Err("aidesk_manifest_schema_mismatch".to_string());
    }
    if manifest.os != expected_os || manifest.arch != expected_arch {
        return Err("aidesk_manifest_target_mismatch".to_string());
    }
    if manifest.artifact != aidesk_local_ui_executable_filename(expected_os) {
        return Err("aidesk_manifest_artifact_mismatch".to_string());
    }
    if !is_valid_version_token(&manifest.version) {
        return Err("aidesk_manifest_version_invalid".to_string());
    }
    if manifest.size == 0 || manifest.size > AIDESK_LOCAL_UI_MAX_BYTES {
        return Err("aidesk_manifest_file_size_invalid".to_string());
    }
    if !is_valid_sha256_lower(&manifest.sha256) {
        return Err("aidesk_manifest_sha256_invalid".to_string());
    }
    if let Some(ref signer) = manifest.signer_sha256 {
        if !is_valid_sha256_lower(signer) {
            return Err("aidesk_manifest_signer_invalid".to_string());
        }
    }
    if expected_os == "win32" && manifest.signer_sha256.is_none() {
        return Err("aidesk_manifest_signer_required".to_string());
    }
    Ok(manifest)
}

pub fn parse_and_validate_verified_record(bytes: &[u8]) -> Option<AideskLocalUiVerifiedRecord> {
    if bytes.is_empty() || bytes.len() > AIDESK_LOCAL_UI_VERIFIED_MAX_BYTES {
        return None;
    }
    let rec: AideskLocalUiVerifiedRecord = serde_json::from_slice(bytes).ok()?;
    if rec.schema_version != AIDESK_LOCAL_UI_VERIFIED_SCHEMA_VERSION {
        return None;
    }
    if !is_valid_sha256_lower(&rec.sha256) {
        return None;
    }
    if rec.size == 0 || rec.size > AIDESK_LOCAL_UI_MAX_BYTES {
        return None;
    }
    if let Some(ref s) = rec.signer_sha256 {
        if !is_valid_sha256_lower(s) {
            return None;
        }
    }
    Some(rec)
}

pub fn verified_record_covers(
    record: &AideskLocalUiVerifiedRecord,
    manifest: &AideskLocalUiManifest,
    actual_size: u64,
    actual_mtime_ms: u64,
    expected_signer: Option<&str>,
) -> bool {
    record.sha256 == manifest.sha256
        && record.size == manifest.size
        && record.size == actual_size
        && record.mtime_ms == actual_mtime_ms
        && record.signer_sha256.as_deref() == expected_signer
}

fn file_identity_regular(path: &Path) -> Result<(u64, u64), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("stat:{e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("not_regular_file".to_string());
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok((meta.len(), mtime_ms))
}

fn hash_file_streaming(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("open:{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read:{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn verify_aidesk_local_ui_dir_with(
    dir: &Path,
    expected_os: &str,
    expected_arch: &str,
    compiled_signer_pin: Option<&str>,
    auth_verifier: &dyn WindowsAuthenticodeVerifier,
    now_ms: u64,
) -> Result<VerifiedAideskLocalUi, String> {
    verify_aidesk_local_ui_dir_with_protection(
        dir,
        expected_os,
        expected_arch,
        compiled_signer_pin,
        auth_verifier,
        default_sidecar_dir_protected,
        now_ms,
    )
}

pub fn verify_aidesk_local_ui_dir_with_protection<FProt>(
    dir: &Path,
    expected_os: &str,
    expected_arch: &str,
    compiled_signer_pin: Option<&str>,
    auth_verifier: &dyn WindowsAuthenticodeVerifier,
    is_dir_protected: FProt,
    now_ms: u64,
) -> Result<VerifiedAideskLocalUi, String>
where
    FProt: Fn(&Path) -> bool,
{
    if is_symlink_path(dir) {
        return Err("sidecar_dir_symlink_refused".to_string());
    }
    if !is_dir_protected(dir) {
        return Err("aidesk_sidecar_dir_unprotected".to_string());
    }
    let exe_path = dir.join(aidesk_local_ui_executable_filename(expected_os));
    let manifest_path = dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME);
    let record_path = dir.join(AIDESK_LOCAL_UI_VERIFIED_FILENAME);

    let (exe_size, exe_mtime_ms) = file_identity_regular(&exe_path)?;
    let (manifest_size, _) = file_identity_regular(&manifest_path)?;
    if manifest_size == 0 || manifest_size > AIDESK_LOCAL_UI_MANIFEST_MAX_BYTES as u64 {
        return Err("aidesk_manifest_size_invalid".to_string());
    }
    let manifest_bytes = fs::read(&manifest_path).map_err(|e| format!("manifest_read:{e}"))?;
    let manifest =
        parse_and_validate_aidesk_local_ui_manifest(&manifest_bytes, expected_os, expected_arch)?;
    if manifest.size != exe_size {
        return Err("aidesk_executable_size_mismatch".to_string());
    }

    let expected_signer: Option<String> = if expected_os == "win32" {
        let manifest_signer = manifest
            .signer_sha256
            .as_deref()
            .ok_or_else(|| "aidesk_manifest_signer_required".to_string())?;
        if let Some(pin) = compiled_signer_pin {
            if !manifest_signer.eq_ignore_ascii_case(pin) {
                return Err("aidesk_manifest_signer_pin_mismatch".to_string());
            }
            Some(pin.to_ascii_lowercase())
        } else {
            Some(manifest_signer.to_ascii_lowercase())
        }
    } else {
        None
    };

    if let Ok((rec_size, _)) = file_identity_regular(&record_path) {
        if rec_size <= AIDESK_LOCAL_UI_VERIFIED_MAX_BYTES as u64 {
            if let Ok(rec_bytes) = fs::read(&record_path) {
                if let Some(record) = parse_and_validate_verified_record(&rec_bytes) {
                    if verified_record_covers(
                        &record,
                        &manifest,
                        exe_size,
                        exe_mtime_ms,
                        expected_signer.as_deref(),
                    ) {
                        return Ok(VerifiedAideskLocalUi {
                            path: exe_path,
                            sha256: manifest.sha256,
                            size: exe_size,
                            mtime_ms: exe_mtime_ms,
                            source: VerifySource::Record,
                        });
                    }
                }
            }
        }
    }

    let actual_sha = hash_file_streaming(&exe_path)?;
    if actual_sha != manifest.sha256 {
        return Err("aidesk_executable_sha256_mismatch".to_string());
    }
    if let Some(ref signer) = expected_signer {
        auth_verifier.verify(&exe_path, signer)?;
    }

    // Re-stat to close TOCTOU window between verification and writing cache record.
    let (after_size, after_mtime_ms) = file_identity_regular(&exe_path)?;
    if after_size != exe_size || after_mtime_ms != exe_mtime_ms {
        return Err("aidesk_executable_changed_during_verify".to_string());
    }

    let rec = AideskLocalUiVerifiedRecord {
        schema_version: AIDESK_LOCAL_UI_VERIFIED_SCHEMA_VERSION,
        sha256: manifest.sha256.clone(),
        size: exe_size,
        mtime_ms: exe_mtime_ms,
        signer_sha256: expected_signer,
        verified_at_ms: now_ms,
    };
    if let Ok(encoded) = serde_json::to_vec(&rec) {
        let _ = atomic_write_bytes(&record_path, &encoded, false);
    }

    Ok(VerifiedAideskLocalUi {
        path: exe_path,
        sha256: manifest.sha256,
        size: exe_size,
        mtime_ms: exe_mtime_ms,
        source: VerifySource::Full,
    })
}

pub fn verify_installed_aidesk_local_ui_for_exe(
    exec_path: &Path,
) -> Result<VerifiedAideskLocalUi, String> {
    let exec_dir = exec_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "exec_dir_unavailable".to_string())?;
    let (os, arch) = if cfg!(target_os = "windows") {
        ("win32", "x64")
    } else if cfg!(target_os = "linux") {
        ("linux", runtime_arch())
    } else {
        return Err("unsupported_target".to_string());
    };
    let dir = aidesk_local_ui_dir(exec_dir, os, arch);
    verify_aidesk_local_ui_dir_with(
        &dir,
        os,
        arch,
        compiled_windows_signer_pin(),
        &RealWindowsAuthenticodeVerifier,
        now_epoch_ms(),
    )
}

// ---------------------------------------------------------------------------
// Version Comparison & Windows Sidecar Refresh
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleasePart {
    Num(u64),
    Text(String),
}

fn parse_imcodes_version(version: &str) -> Option<(u64, u64, u64, Vec<PrereleasePart>)> {
    let trimmed = version.trim();
    let (core, pre_raw) = match trimmed.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (trimmed, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next()?.parse::<u64>().ok()?;
    let patch = nums.next()?.parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }
    let prerelease = match pre_raw {
        Some(raw) => {
            if raw.is_empty() {
                return None;
            }
            let mut parts = Vec::new();
            for p in raw.split('.') {
                if p.is_empty()
                    || !p
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return None;
                }
                if p.bytes().all(|b| b.is_ascii_digit()) {
                    parts.push(PrereleasePart::Num(p.parse::<u64>().ok()?));
                } else {
                    parts.push(PrereleasePart::Text(p.to_ascii_lowercase()));
                }
            }
            parts
        }
        None => Vec::new(),
    };
    Some((major, minor, patch, prerelease))
}

pub fn compare_imcodes_versions(a: &str, b: &str) -> Option<Ordering> {
    let (ma, mia, pa, prea) = parse_imcodes_version(a)?;
    let (mb, mib, pb, preb) = parse_imcodes_version(b)?;
    match (ma, mia, pa).cmp(&(mb, mib, pb)) {
        Ordering::Equal => {}
        ord => return Some(ord),
    }
    match (prea.is_empty(), preb.is_empty()) {
        (true, true) => Some(Ordering::Equal),
        (true, false) => Some(Ordering::Greater),
        (false, true) => Some(Ordering::Less),
        (false, false) => {
            let max_len = prea.len().max(preb.len());
            for i in 0..max_len {
                match (prea.get(i), preb.get(i)) {
                    (None, Some(_)) => return Some(Ordering::Less),
                    (Some(_), None) => return Some(Ordering::Greater),
                    (Some(PrereleasePart::Num(x)), Some(PrereleasePart::Num(y))) => {
                        match x.cmp(y) {
                            Ordering::Equal => {}
                            ord => return Some(ord),
                        }
                    }
                    (Some(PrereleasePart::Num(_)), Some(PrereleasePart::Text(_))) => {
                        return Some(Ordering::Less);
                    }
                    (Some(PrereleasePart::Text(_)), Some(PrereleasePart::Num(_))) => {
                        return Some(Ordering::Greater);
                    }
                    (Some(PrereleasePart::Text(x)), Some(PrereleasePart::Text(y))) => {
                        match x.cmp(y) {
                            Ordering::Equal => {}
                            ord => return Some(ord),
                        }
                    }
                    (None, None) => break,
                }
            }
            Some(Ordering::Equal)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AideskLocalUiRefreshReason {
    Updated,
    Current,
    UnsupportedPlatform,
    NotPublished,
    ManifestInvalid,
    DowngradeRejected,
    VerificationFailed,
    AclFailed,
    HostInUse,
    DownloadFailed,
}

impl AideskLocalUiRefreshReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Updated => "updated",
            Self::Current => "current",
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::NotPublished => "not_published",
            Self::ManifestInvalid => "manifest_invalid",
            Self::DowngradeRejected => "downgrade_rejected",
            Self::VerificationFailed => "verification_failed",
            Self::AclFailed => "acl_failed",
            Self::HostInUse => "host_in_use",
            Self::DownloadFailed => "download_failed",
        }
    }

    pub fn is_settled(self) -> bool {
        matches!(
            self,
            Self::Updated
                | Self::Current
                | Self::UnsupportedPlatform
                | Self::NotPublished
                | Self::DowngradeRejected
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AideskLocalUiRefreshOutcome {
    pub updated: bool,
    pub reason: AideskLocalUiRefreshReason,
    pub installed_version: Option<String>,
    pub target_version: Option<String>,
}

pub const SIDECAR_REFRESH_INITIAL_DELAY_MS: u64 = 90_000;
pub const SIDECAR_REFRESH_INITIAL_JITTER_MS: i64 = 30_000;
pub const SIDECAR_REFRESH_SETTLED_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;
pub const SIDECAR_REFRESH_FAILURE_BASE_MS: u64 = 15 * 60 * 1000;
pub const SIDECAR_WARM_VERIFY_DELAY_MS: u64 = 20_000;

pub fn next_sidecar_refresh_delay_ms(reason: AideskLocalUiRefreshReason, failures: u32) -> u64 {
    if reason.is_settled() {
        return SIDECAR_REFRESH_SETTLED_INTERVAL_MS;
    }
    let exp = failures.saturating_sub(1).min(10);
    let delay = SIDECAR_REFRESH_FAILURE_BASE_MS.saturating_mul(1u64 << exp);
    delay.min(SIDECAR_REFRESH_SETTLED_INTERVAL_MS)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsSidAce {
    pub sid: String,
    pub is_deny: bool,
    pub access_mask: u32,
    pub inherit_only: bool,
}

/// Locale-independent well-known privileged SIDs matching `lockdown_windows_sidecar_dir`:
/// `S-1-5-18` (LocalSystem) and `S-1-5-32-544` (BUILTIN\Administrators), regardless of OS UI language.
pub fn is_privileged_windows_sid(sid: &str) -> bool {
    let norm = sid.trim();
    norm.eq_ignore_ascii_case("S-1-5-18") || norm.eq_ignore_ascii_case("S-1-5-32-544")
}

/// Win32 file/directory access mask bits that grant write, create, append, delete, or ACL mutation.
/// Read+Execute (`RX`, e.g. `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE` = `0x0012_00A9` or
/// `GENERIC_READ | GENERIC_EXECUTE` = `0xA000_0000`) has zero bits set here.
const WIN_UNSAFE_WRITE_ACCESS_MASK: u32 = 0x0002 // FILE_WRITE_DATA / FILE_ADD_FILE
    | 0x0004 // FILE_APPEND_DATA / FILE_ADD_SUBDIRECTORY
    | 0x0010 // FILE_WRITE_EA
    | 0x0040 // FILE_DELETE_CHILD
    | 0x0100 // FILE_WRITE_ATTRIBUTES
    | 0x0001_0000 // DELETE
    | 0x0004_0000 // WRITE_DAC
    | 0x0008_0000 // WRITE_OWNER
    | 0x1000_0000 // GENERIC_ALL
    | 0x4000_0000; // GENERIC_WRITE

/// Evaluates directory security strictly from Win32 kernel SIDs and ACCESS_MASK bitflags
/// (zero dependence on localized Windows display names such as `BUILTIN\Administrators`).
pub fn are_windows_sid_aces_protected(
    owner_sid: Option<&str>,
    dacl_present: bool,
    aces: &[WindowsSidAce],
) -> bool {
    if !dacl_present || aces.is_empty() {
        return false;
    }
    let Some(owner) = owner_sid.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if !is_privileged_windows_sid(owner) {
        return false;
    }
    let mut saw_privileged_allow = false;
    for ace in aces {
        if ace.is_deny {
            continue;
        }
        if is_privileged_windows_sid(&ace.sid) {
            saw_privileged_allow = true;
            continue;
        }
        // Any non-privileged SID holding any write/create/delete/ACL-mutation right fails closed.
        if (ace.access_mask & WIN_UNSAFE_WRITE_ACCESS_MASK) != 0 {
            return false;
        }
    }
    saw_privileged_allow
}

#[cfg(windows)]
mod win32_acl {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    const SE_FILE_OBJECT: u32 = 1;
    const OWNER_SECURITY_INFORMATION: u32 = 0x0000_0001;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const SE_DACL_PRESENT: u16 = 0x0004;
    const ACL_SIZE_INFORMATION_CLASS: u32 = 2;
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ACCESS_DENIED_ACE_TYPE: u8 = 1;
    const INHERIT_ONLY_ACE: u8 = 0x08;

    #[repr(C)]
    struct AclSizeInformation {
        ace_count: u32,
        acl_bytes_in_use: u32,
        acl_bytes_free: u32,
    }

    #[repr(C)]
    struct AceHeader {
        ace_type: u8,
        ace_flags: u8,
        ace_size: u16,
    }

    #[repr(C)]
    struct AccessAce {
        header: AceHeader,
        mask: u32,
        sid_start: u32,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn GetNamedSecurityInfoW(
            p_object_name: *const u16,
            object_type: u32,
            security_info: u32,
            ppsid_owner: *mut *mut c_void,
            ppsid_group: *mut *mut c_void,
            pp_dacl: *mut *mut c_void,
            pp_sacl: *mut *mut c_void,
            pp_security_descriptor: *mut *mut c_void,
        ) -> u32;
        fn GetSecurityDescriptorControl(
            p_security_descriptor: *const c_void,
            p_control: *mut u16,
            lpdw_revision: *mut u32,
        ) -> i32;
        fn GetAclInformation(
            p_acl: *const c_void,
            p_acl_information: *mut AclSizeInformation,
            n_acl_information_length: u32,
            dw_acl_information_class: u32,
        ) -> i32;
        fn GetAce(p_acl: *const c_void, dw_ace_index: u32, p_ace: *mut *mut c_void) -> i32;
        fn ConvertSidToStringSidW(sid: *const c_void, string_sid: *mut *mut u16) -> i32;
        fn IsValidSid(sid: *const c_void) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    struct LocalMemGuard(*mut c_void);
    impl Drop for LocalMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    unsafe fn sid_ptr_to_string(sid: *const c_void) -> Option<String> {
        if sid.is_null() || IsValidSid(sid) == 0 {
            return None;
        }
        let mut wide_ptr: *mut u16 = ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut wide_ptr) == 0 || wide_ptr.is_null() {
            return None;
        }
        let _guard = LocalMemGuard(wide_ptr as *mut c_void);
        let mut len = 0usize;
        while len < 256 && *wide_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(wide_ptr, len);
        Some(String::from_utf16_lossy(slice))
    }

    pub fn is_dir_protected_via_win32_sid(dir: &Path) -> bool {
        let wide_path: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut owner_ptr: *mut c_void = ptr::null_mut();
        let mut dacl_ptr: *mut c_void = ptr::null_mut();
        let mut sd_ptr: *mut c_void = ptr::null_mut();
        let err = unsafe {
            GetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner_ptr,
                ptr::null_mut(),
                &mut dacl_ptr,
                ptr::null_mut(),
                &mut sd_ptr,
            )
        };
        if err != 0 || sd_ptr.is_null() {
            return false;
        }
        let _sd_guard = LocalMemGuard(sd_ptr);

        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        if unsafe { GetSecurityDescriptorControl(sd_ptr, &mut control, &mut revision) } == 0 {
            return false;
        }
        let dacl_present = (control & SE_DACL_PRESENT) != 0 && !dacl_ptr.is_null();
        if !dacl_present {
            return false;
        }

        let owner_sid = unsafe { sid_ptr_to_string(owner_ptr) };
        let mut info = AclSizeInformation {
            ace_count: 0,
            acl_bytes_in_use: 0,
            acl_bytes_free: 0,
        };
        if unsafe {
            GetAclInformation(
                dacl_ptr,
                &mut info,
                std::mem::size_of::<AclSizeInformation>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            )
        } == 0
        {
            return false;
        }

        let mut aces = Vec::with_capacity(info.ace_count as usize);
        for idx in 0..info.ace_count {
            let mut raw_ace: *mut c_void = ptr::null_mut();
            if unsafe { GetAce(dacl_ptr, idx, &mut raw_ace) } == 0 || raw_ace.is_null() {
                return false;
            }
            let header = unsafe { &*(raw_ace as *const AceHeader) };
            match header.ace_type {
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE => {
                    if (header.ace_size as usize) < std::mem::size_of::<AccessAce>() {
                        return false;
                    }
                    let ace = unsafe { &*(raw_ace as *const AccessAce) };
                    let sid_ptr = (&ace.sid_start as *const u32) as *const c_void;
                    let Some(sid) = (unsafe { sid_ptr_to_string(sid_ptr) }) else {
                        return false;
                    };
                    aces.push(WindowsSidAce {
                        sid,
                        is_deny: header.ace_type == ACCESS_DENIED_ACE_TYPE,
                        access_mask: ace.mask,
                        inherit_only: (header.ace_flags & INHERIT_ONLY_ACE) != 0,
                    });
                }
                _ => {
                    // Fail closed on unrecognized allow/callback ACE types.
                    return false;
                }
            }
        }
        are_windows_sid_aces_protected(owner_sid.as_deref(), dacl_present, &aces)
    }
}

#[cfg(windows)]
fn is_windows_sidecar_dir_protected(dir: &Path) -> bool {
    if is_symlink_path(dir) || !dir.is_dir() {
        return false;
    }
    win32_acl::is_dir_protected_via_win32_sid(dir)
}

#[cfg(not(windows))]
fn is_windows_sidecar_dir_protected(dir: &Path) -> bool {
    !is_symlink_path(dir) && dir.is_dir()
}

fn default_sidecar_dir_protected(dir: &Path) -> bool {
    if is_symlink_path(dir) || !dir.is_dir() {
        return false;
    }
    if let Some(parent) = dir.parent() {
        if is_symlink_path(parent) {
            return false;
        }
    }
    is_windows_sidecar_dir_protected(dir)
}

fn lockdown_windows_sidecar_dir_with<F>(dir: &Path, mut run_icacls: F) -> Result<(), String>
where
    F: FnMut(&[&str]) -> Result<(), String>,
{
    let dir_s = dir.to_string_lossy().to_string();
    let cmds: &[&[&str]] = &[
        &[&dir_s, "/reset"],
        &[&dir_s, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        &[&dir_s, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"],
        &[&dir_s, "/grant:r", "*S-1-5-11:(OI)(CI)RX"],
        &[&dir_s, "/inheritance:r"],
    ];
    for args in cmds {
        run_icacls(args)?;
    }
    // Prefer LocalSystem ownership when SeRestorePrivilege is held (service context),
    // and fall back to BUILTIN\Administrators under an elevated Admin token without
    // SeRestorePrivilege; `is_privileged_windows_sid` trusts both SIDs equally.
    if let Err(system_err) = run_icacls(&[&dir_s, "/setowner", "*S-1-5-18", "/T"]) {
        run_icacls(&[&dir_s, "/setowner", "*S-1-5-32-544", "/T"])
            .map_err(|admin_err| format!("{system_err};fallback:{admin_err}"))?;
    }
    Ok(())
}

#[cfg(windows)]
fn lockdown_windows_sidecar_dir(dir: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let sys_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
    lockdown_windows_sidecar_dir_with(dir, |args| {
        let status = std::process::Command::new(&icacls)
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("icacls_exec:{e}"))?;
        if !status.success() {
            return Err(format!("icacls_failed:{}", status));
        }
        Ok(())
    })
}

#[cfg(not(windows))]
fn lockdown_windows_sidecar_dir(_dir: &Path) -> Result<(), String> {
    Ok(())
}

fn read_installed_sidecar_manifest(dir: &Path) -> Option<AideskLocalUiManifest> {
    let path = dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME);
    if is_symlink_path(&path) {
        return None;
    }
    let bytes = fs::read(&path).ok()?;
    parse_and_validate_aidesk_local_ui_manifest(&bytes, "win32", "x64").ok()
}

struct TempDirRemoveGuard(PathBuf);
impl Drop for TempDirRemoveGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn refresh_aidesk_local_ui_sidecar_with<FLock>(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    exec_dir: &Path,
    platform_os: &str,
    platform_arch: &str,
    compiled_signer_pin: Option<&str>,
    auth_verifier: &dyn WindowsAuthenticodeVerifier,
    lock_down_dir: FLock,
    allow_insecure_http_for_test: bool,
) -> AideskLocalUiRefreshOutcome
where
    FLock: Fn(&Path) -> Result<(), String>,
{
    refresh_aidesk_local_ui_sidecar_io_with(
        client,
        cred,
        exec_dir,
        platform_os,
        platform_arch,
        compiled_signer_pin,
        auth_verifier,
        &lock_down_dir,
        default_sidecar_dir_protected,
        &WINDOWS_RENAME_RETRY_DELAYS,
        |from, to| fs::rename(from, to),
        allow_insecure_http_for_test,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn refresh_aidesk_local_ui_sidecar_full_with<FLock, FProt, FRename>(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    exec_dir: &Path,
    platform_os: &str,
    platform_arch: &str,
    compiled_signer_pin: Option<&str>,
    auth_verifier: &dyn WindowsAuthenticodeVerifier,
    lock_down_dir: FLock,
    check_dir_protected: FProt,
    rename_dir: FRename,
    allow_insecure_http_for_test: bool,
) -> AideskLocalUiRefreshOutcome
where
    FLock: Fn(&Path) -> Result<(), String>,
    FProt: Fn(&Path) -> bool,
    FRename: Fn(&Path, &Path) -> Result<(), String>,
{
    refresh_aidesk_local_ui_sidecar_io_with(
        client,
        cred,
        exec_dir,
        platform_os,
        platform_arch,
        compiled_signer_pin,
        auth_verifier,
        lock_down_dir,
        check_dir_protected,
        &[],
        move |from, to| rename_dir(from, to).map_err(std::io::Error::other),
        allow_insecure_http_for_test,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn refresh_aidesk_local_ui_sidecar_io_with<FLock, FProt, FRename>(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    exec_dir: &Path,
    platform_os: &str,
    platform_arch: &str,
    compiled_signer_pin: Option<&str>,
    auth_verifier: &dyn WindowsAuthenticodeVerifier,
    lock_down_dir: FLock,
    check_dir_protected: FProt,
    rename_retry_delays: &[Duration],
    mut rename_dir: FRename,
    allow_insecure_http_for_test: bool,
) -> AideskLocalUiRefreshOutcome
where
    FLock: Fn(&Path) -> Result<(), String>,
    FProt: Fn(&Path) -> bool,
    FRename: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    if platform_os != "win32" || platform_arch != "x64" {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::UnsupportedPlatform,
            installed_version: None,
            target_version: None,
        };
    }

    let final_dir = aidesk_local_ui_dir(exec_dir, "win32", "x64");
    let parent_dir = exec_dir.join(AIDESK_LOCAL_UI_ARTIFACT_DIRECTORY);
    let backup_dir = parent_dir.join("win32-x64.previous");

    // Recover the previous generation FIRST if a prior swap crashed after moving final_dir -> backup_dir.
    if !final_dir.exists() && backup_dir.exists() {
        if rename_dir_with_retry_delays(
            &backup_dir,
            &final_dir,
            rename_retry_delays,
            None,
            &mut rename_dir,
        )
        .await
        .is_err()
        {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::HostInUse,
                installed_version: None,
                target_version: None,
            };
        }
        let _ = lock_down_dir(&final_dir);
    }

    let installed = read_installed_sidecar_manifest(&final_dir);
    let installed_ver = installed.as_ref().map(|m| m.version.clone());

    if fs::create_dir_all(exec_dir).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: None,
        };
    }

    let staging_root = exec_dir.join(format!(".aidesk-local-ui-refresh-{}", Uuid::new_v4()));
    if fs::create_dir_all(&staging_root).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: None,
        };
    }
    let _staging_guard = TempDirRemoveGuard(staging_root.clone());
    let staged_parent = staging_root.join(AIDESK_LOCAL_UI_ARTIFACT_DIRECTORY);
    let staged_dir = aidesk_local_ui_dir(&staging_root, "win32", "x64");
    if fs::create_dir_all(&staged_dir).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: None,
        };
    }

    let req_os = "win";
    let req_arch = "x64";

    let manifest_dl = match download_rd_artifact_with_options(
        client,
        cred,
        req_os,
        req_arch,
        ASSET_AIDESK_LOCAL_UI_MANIFEST,
        Some(AIDESK_LOCAL_UI_MANIFEST_FILENAME),
        allow_insecure_http_for_test,
    )
    .await
    {
        Ok(d) => d,
        Err(e) if e.starts_with("not_available:") => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::NotPublished,
                installed_version: installed_ver,
                target_version: None,
            };
        }
        Err(_) => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::DownloadFailed,
                installed_version: installed_ver,
                target_version: None,
            };
        }
    };

    let wanted = match parse_and_validate_aidesk_local_ui_manifest(
        &manifest_dl.bytes,
        "win32",
        "x64",
    ) {
        Ok(m) => m,
        Err(_) => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::ManifestInvalid,
                installed_version: installed_ver,
                target_version: None,
            };
        }
    };
    let target_ver = Some(wanted.version.clone());

    if let Some(ref cur) = installed {
        if cur.sha256 == wanted.sha256 {
            if verify_aidesk_local_ui_dir_with_protection(
                &final_dir,
                "win32",
                "x64",
                compiled_signer_pin,
                auth_verifier,
                &check_dir_protected,
                now_epoch_ms(),
            )
            .is_ok()
            {
                if backup_dir.exists() {
                    let _ = fs::remove_dir_all(&backup_dir);
                }
                return AideskLocalUiRefreshOutcome {
                    updated: false,
                    reason: AideskLocalUiRefreshReason::Current,
                    installed_version: installed_ver,
                    target_version: target_ver,
                };
            }
        } else if compare_imcodes_versions(&cur.version, &wanted.version)
            == Some(Ordering::Greater)
        {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::DowngradeRejected,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
    }

    if fs::write(
        staged_dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME),
        &manifest_dl.bytes,
    )
    .is_err()
    {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    let exe_dl = match download_rd_artifact_with_options(
        client,
        cred,
        req_os,
        req_arch,
        ASSET_AIDESK_LOCAL_UI,
        Some(aidesk_local_ui_executable_filename("win32")),
        allow_insecure_http_for_test,
    )
    .await
    {
        Ok(d) => d,
        Err(e) if e.starts_with("not_available:") => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::NotPublished,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
        Err(e) if e.starts_with("verification_failed:") => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::VerificationFailed,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
        Err(_) => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::DownloadFailed,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
    };

    if exe_dl.bytes.len() as u64 != wanted.size || exe_dl.sha256 != wanted.sha256 {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::VerificationFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    if fs::write(
        staged_dir.join(aidesk_local_ui_executable_filename("win32")),
        &exe_dl.bytes,
    )
    .is_err()
    {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    let notices_dl = match download_rd_artifact_with_options(
        client,
        cred,
        req_os,
        req_arch,
        ASSET_AIDESK_LOCAL_UI_NOTICES,
        Some(AIDESK_LOCAL_UI_NOTICES_FILENAME),
        allow_insecure_http_for_test,
    )
    .await
    {
        Ok(d) => d,
        Err(e) if e.starts_with("not_available:") => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::NotPublished,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
        Err(_) => {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::DownloadFailed,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
    };
    if notices_dl.bytes.len() > AIDESK_LOCAL_UI_NOTICES_MAX_BYTES {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::VerificationFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }
    if fs::write(
        staged_dir.join(AIDESK_LOCAL_UI_NOTICES_FILENAME),
        &notices_dl.bytes,
    )
    .is_err()
    {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::DownloadFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    if verify_aidesk_local_ui_dir_with_protection(
        &staged_dir,
        "win32",
        "x64",
        compiled_signer_pin,
        auth_verifier,
        |_| true,
        now_epoch_ms(),
    )
    .is_err()
    {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::VerificationFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    if lock_down_dir(&staged_parent).is_err() || lock_down_dir(&staged_dir).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::AclFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    if fs::create_dir_all(&parent_dir).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::HostInUse,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }
    if lock_down_dir(&parent_dir).is_err() {
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::AclFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    // Preserve any redundant previous backup outside the backup slot until the new
    // generation is confirmed installed & protected.
    let stale_backup_dir = if backup_dir.exists() && final_dir.exists() {
        let stale = parent_dir.join(format!("win32-x64.previous.stale-{}", Uuid::new_v4()));
        if rename_dir_with_retry_delays(
            &backup_dir,
            &stale,
            rename_retry_delays,
            None,
            &mut rename_dir,
        )
        .await
        .is_err()
        {
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::HostInUse,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
        Some(stale)
    } else {
        None
    };

    let mut moved_aside = false;
    if final_dir.exists() {
        if rename_dir_with_retry_delays(
            &final_dir,
            &backup_dir,
            rename_retry_delays,
            None,
            &mut rename_dir,
        )
        .await
        .is_err()
        {
            if let Some(ref stale) = stale_backup_dir {
                let _ = rename_dir_with_retry_delays(
                    stale,
                    &backup_dir,
                    rename_retry_delays,
                    None,
                    &mut rename_dir,
                )
                .await;
            }
            return AideskLocalUiRefreshOutcome {
                updated: false,
                reason: AideskLocalUiRefreshReason::HostInUse,
                installed_version: installed_ver,
                target_version: target_ver,
            };
        }
        moved_aside = true;
    }

    if rename_dir_with_retry_delays(
        &staged_dir,
        &final_dir,
        rename_retry_delays,
        None,
        &mut rename_dir,
    )
    .await
    .is_err()
    {
        if moved_aside {
            let _ = rename_dir_with_retry_delays(
                &backup_dir,
                &final_dir,
                rename_retry_delays,
                None,
                &mut rename_dir,
            )
            .await;
        } else if let Some(ref stale) = stale_backup_dir {
            let _ = rename_dir_with_retry_delays(
                stale,
                &backup_dir,
                rename_retry_delays,
                None,
                &mut rename_dir,
            )
            .await;
        }
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::HostInUse,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    // Final-path protection & verification is mandatory before declaring success; roll back
    // to the previous generation if ACL protection or verification fails on final_dir.
    if lock_down_dir(&final_dir).is_err() || !check_dir_protected(&final_dir) {
        let _ = fs::rename(&final_dir, &staged_dir);
        if final_dir.exists() {
            let _ = fs::remove_dir_all(&final_dir);
        }
        if moved_aside {
            let _ = rename_dir_with_retry_delays(
                &backup_dir,
                &final_dir,
                rename_retry_delays,
                None,
                &mut rename_dir,
            )
            .await;
        } else if let Some(ref stale) = stale_backup_dir {
            let _ = rename_dir_with_retry_delays(
                stale,
                &backup_dir,
                rename_retry_delays,
                None,
                &mut rename_dir,
            )
            .await;
        }
        return AideskLocalUiRefreshOutcome {
            updated: false,
            reason: AideskLocalUiRefreshReason::AclFailed,
            installed_version: installed_ver,
            target_version: target_ver,
        };
    }

    // New generation is confirmed & protected: remove redundant backups cleanly.
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    if let Some(ref stale) = stale_backup_dir {
        let _ = fs::remove_dir_all(stale);
    }

    AideskLocalUiRefreshOutcome {
        updated: true,
        reason: AideskLocalUiRefreshReason::Updated,
        installed_version: installed_ver,
        target_version: target_ver,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowsTrayLaunchState {
    pub last_launched: Option<(u32, String)>,
    pub runtime_missing_until_ms: u64,
    pub transient_retry_after_ms: Option<(u32, String, u64)>,
}

impl WindowsTrayLaunchState {
    pub fn invalidate_for_sidecar_update(&mut self) {
        self.last_launched = None;
        self.transient_retry_after_ms = None;
        self.runtime_missing_until_ms = 0;
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowsTrayLaunchDecision<'a> {
    NoActiveSession,
    RuntimeMissingBackoff,
    AlreadyLaunched,
    TransientRetryBackoff,
    Launch { session_id: u32, exe_sha256: &'a str },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsTrayLaunchResult {
    Started,
    RuntimeMissing,
    TransientFailure,
}

/// Fast pre-check before touching disk or Authenticode verification: skips unnecessary polls when
/// no desktop session is active, runtime-missing backoff is active, or the active session already launched.
pub fn needs_tray_check_for_session(
    state: &WindowsTrayLaunchState,
    active_session_id: Option<u32>,
    now_ms: u64,
) -> bool {
    let Some(sid) = active_session_id else {
        return false;
    };
    if now_ms < state.runtime_missing_until_ms {
        return false;
    }
    if state
        .last_launched
        .as_ref()
        .is_some_and(|(launched_sid, _)| *launched_sid == sid)
    {
        return false;
    }
    if state
        .transient_retry_after_ms
        .as_ref()
        .is_some_and(|(failed_sid, _, retry_at)| *failed_sid == sid && now_ms < *retry_at)
    {
        return false;
    }
    true
}

pub fn decide_windows_tray_launch<'a>(
    state: &WindowsTrayLaunchState,
    active_session_id: Option<u32>,
    verified_sha256: &'a str,
    now_ms: u64,
) -> WindowsTrayLaunchDecision<'a> {
    let Some(session_id) = active_session_id else {
        return WindowsTrayLaunchDecision::NoActiveSession;
    };
    if now_ms < state.runtime_missing_until_ms {
        return WindowsTrayLaunchDecision::RuntimeMissingBackoff;
    }
    if state
        .last_launched
        .as_ref()
        .is_some_and(|(sid, sha)| *sid == session_id && sha == verified_sha256)
    {
        return WindowsTrayLaunchDecision::AlreadyLaunched;
    }
    if state
        .transient_retry_after_ms
        .as_ref()
        .is_some_and(|(sid, sha, retry_at)| {
            *sid == session_id && sha == verified_sha256 && now_ms < *retry_at
        })
    {
        return WindowsTrayLaunchDecision::TransientRetryBackoff;
    }
    WindowsTrayLaunchDecision::Launch {
        session_id,
        exe_sha256: verified_sha256,
    }
}

pub fn record_windows_tray_launch_result(
    state: &mut WindowsTrayLaunchState,
    session_id: u32,
    verified_sha256: String,
    result: WindowsTrayLaunchResult,
    now_ms: u64,
) {
    match result {
        WindowsTrayLaunchResult::Started => {
            state.last_launched = Some((session_id, verified_sha256));
            state.runtime_missing_until_ms = 0;
            state.transient_retry_after_ms = None;
        }
        WindowsTrayLaunchResult::RuntimeMissing => {
            state.runtime_missing_until_ms =
                now_ms.saturating_add(LOCAL_PANEL_WINDOWS_RUNTIME_MISSING_REMEMBER_MS);
            state.transient_retry_after_ms = None;
        }
        WindowsTrayLaunchResult::TransientFailure => {
            state.transient_retry_after_ms = Some((
                session_id,
                verified_sha256,
                now_ms.saturating_add(WINDOWS_TRAY_TRANSIENT_RETRY_MS),
            ));
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsTrayHostOutcome {
    Started,
    RuntimeMissing,
    Exited(i32),
}

#[cfg_attr(not(windows), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub fn ensure_windows_tray_for_verified_with<
    FReadMissing,
    FClearMissing,
    FWriteMissing,
    FResolveSid,
    FLaunch,
>(
    state: &mut WindowsTrayLaunchState,
    verified: &VerifiedAideskLocalUi,
    now: u64,
    mut read_missing: FReadMissing,
    mut clear_missing: FClearMissing,
    mut write_missing: FWriteMissing,
    mut resolve_sid: FResolveSid,
    mut launch_for_session: FLaunch,
) where
    FReadMissing: FnMut() -> Option<u64>,
    FClearMissing: FnMut(),
    FWriteMissing: FnMut(u64),
    FResolveSid: FnMut() -> Option<u32>,
    FLaunch: FnMut(u32) -> Result<(u32, WindowsTrayHostOutcome), String>,
{
    if let Some(until) = read_missing() {
        state.runtime_missing_until_ms = until;
    }
    let active_sid = resolve_sid();
    let WindowsTrayLaunchDecision::Launch { session_id, .. } =
        decide_windows_tray_launch(state, active_sid, &verified.sha256, now)
    else {
        return;
    };
    match launch_for_session(session_id) {
        Ok((launched_session_id, WindowsTrayHostOutcome::Started)) => {
            record_windows_tray_launch_result(
                state,
                launched_session_id,
                verified.sha256.clone(),
                WindowsTrayLaunchResult::Started,
                now,
            );
            clear_missing();
            eprintln!(
                "imcodes-edge: aidesk-local-ui --tray started (session={launched_session_id})"
            );
        }
        Ok((launched_session_id, WindowsTrayHostOutcome::RuntimeMissing)) => {
            record_windows_tray_launch_result(
                state,
                launched_session_id,
                verified.sha256.clone(),
                WindowsTrayLaunchResult::RuntimeMissing,
                now,
            );
            write_missing(state.runtime_missing_until_ms);
            eprintln!("imcodes-edge: aidesk-local-ui --tray skipped (webview2 runtime missing)");
        }
        Ok((launched_session_id, WindowsTrayHostOutcome::Exited(code))) => {
            record_windows_tray_launch_result(
                state,
                launched_session_id,
                verified.sha256.clone(),
                WindowsTrayLaunchResult::TransientFailure,
                now,
            );
            eprintln!(
                "imcodes-edge: aidesk-local-ui --tray exited early session={launched_session_id} code={code}"
            );
        }
        Err(err) => {
            record_windows_tray_launch_result(
                state,
                session_id,
                verified.sha256.clone(),
                WindowsTrayLaunchResult::TransientFailure,
                now,
            );
            eprintln!("imcodes-edge: aidesk-local-ui --tray launch failed: {err}");
        }
    }
}

#[cfg(windows)]
fn ensure_windows_tray_for_verified_blocking(
    state: &mut WindowsTrayLaunchState,
    state_dir: Option<&Path>,
    verified: &VerifiedAideskLocalUi,
) {
    use crate::remote_desktop::windows_session::{
        is_service_process, launch_windows_user_host_for_session,
        resolve_active_desktop_user_session_id, WindowsHostLaunchOutcome,
    };
    let now = now_epoch_ms();
    let watch_ms = if is_service_process() {
        LOCAL_PANEL_WINDOWS_LAUNCH_WAIT_MS
    } else {
        LOCAL_PANEL_WINDOWS_DIRECT_WATCH_MS
    };
    ensure_windows_tray_for_verified_with(
        state,
        verified,
        now,
        || {
            state_dir.and_then(|sd| {
                read_native_runtime_missing_until(
                    sd,
                    &verified.path,
                    verified.size,
                    verified.mtime_ms,
                    now,
                )
            })
        },
        || {
            if let Some(sd) = state_dir {
                clear_native_runtime_missing(sd);
            }
        },
        |until_ms| {
            if let Some(sd) = state_dir {
                write_native_runtime_missing_until(
                    sd,
                    &verified.path,
                    verified.size,
                    verified.mtime_ms,
                    until_ms,
                );
            }
        },
        resolve_active_desktop_user_session_id,
        |target_sid| {
            launch_windows_user_host_for_session(
                Some(target_sid),
                &verified.path,
                &[LOCAL_PANEL_WINDOWS_TRAY_FLAG],
                watch_ms,
                LOCAL_PANEL_WINDOWS_EXIT_RUNTIME_MISSING,
            )
            .map(|(actual_sid, outcome)| {
                let mapped = match outcome {
                    WindowsHostLaunchOutcome::Started => WindowsTrayHostOutcome::Started,
                    WindowsHostLaunchOutcome::RuntimeMissing => {
                        WindowsTrayHostOutcome::RuntimeMissing
                    }
                    WindowsHostLaunchOutcome::Exited(code) => WindowsTrayHostOutcome::Exited(code),
                };
                (actual_sid, mapped)
            })
        },
    );
}

#[cfg(windows)]
async fn maybe_ensure_windows_tray(
    tray_state: &mut WindowsTrayLaunchState,
    exec_path: &Path,
    state_dir: Option<&Path>,
    verified_override: Option<VerifiedAideskLocalUi>,
) {
    use crate::remote_desktop::windows_session::resolve_active_desktop_user_session_id;
    let now = now_epoch_ms();
    let active_sid = tokio::task::spawn_blocking(resolve_active_desktop_user_session_id)
        .await
        .ok()
        .flatten();
    if verified_override.is_none() && !needs_tray_check_for_session(tray_state, active_sid, now) {
        return;
    }
    let mut state_clone = tray_state.clone();
    let exec_clone = exec_path.to_path_buf();
    let state_dir_clone = state_dir.map(Path::to_path_buf);
    let updated_state = tokio::task::spawn_blocking(move || {
        let verified = match verified_override {
            Some(v) => v,
            None => match verify_installed_aidesk_local_ui_for_exe(&exec_clone) {
                Ok(v) => v,
                Err(_) => return state_clone,
            },
        };
        ensure_windows_tray_for_verified_blocking(
            &mut state_clone,
            state_dir_clone.as_deref(),
            &verified,
        );
        state_clone
    })
    .await;
    if let Ok(next) = updated_state {
        *tray_state = next;
    }
}

#[cfg(not(windows))]
async fn maybe_ensure_windows_tray(
    _tray_state: &mut WindowsTrayLaunchState,
    _exec_path: &Path,
    _state_dir: Option<&Path>,
    _verified_override: Option<VerifiedAideskLocalUi>,
) {
}

#[cfg(windows)]
async fn stop_running_windows_aidesk_local_ui(exec_dir: &Path) {
    use crate::remote_desktop::windows_session::stop_windows_host_processes_for_exe;
    let dir = aidesk_local_ui_dir(exec_dir, "win32", "x64");
    let exe = dir.join(aidesk_local_ui_executable_filename("win32"));
    let _ = tokio::task::spawn_blocking(move || {
        stop_windows_host_processes_for_exe(
            &exe,
            LOCAL_PANEL_WINDOWS_QUIT_FLAG,
            LOCAL_PANEL_WINDOWS_EXIT_RUNTIME_MISSING,
        );
    })
    .await;
}

#[cfg(not(windows))]
async fn stop_running_windows_aidesk_local_ui(_exec_dir: &Path) {}

pub fn spawn_aidesk_local_ui_background_tasks(
    cred_rx: watch::Receiver<ControlledNodeCredential>,
    exec_path: PathBuf,
    state_dir: Option<PathBuf>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Option<JoinHandle<()>> {
    if runtime_os() != "win" || runtime_arch() != "x64" {
        return None;
    }
    let exec_dir = exec_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)?;

    Some(tokio::spawn(async move {
        let mut warm_done = false;
        let mut tray_state = WindowsTrayLaunchState::default();
        let jitter = (rand::random::<f64>() * 2.0 - 1.0) * (SIDECAR_REFRESH_INITIAL_JITTER_MS as f64);
        let initial_ms = (SIDECAR_REFRESH_INITIAL_DELAY_MS as i64 + jitter.round() as i64).max(1_000) as u64;
        let mut next_refresh_at = tokio::time::Instant::now() + Duration::from_millis(initial_ms);
        let warm_at = tokio::time::Instant::now() + Duration::from_millis(SIDECAR_WARM_VERIFY_DELAY_MS);
        let mut next_tray_poll_at = warm_at + Duration::from_millis(WINDOWS_TRAY_SESSION_POLL_INTERVAL_MS);
        let mut failures: u32 = 0;

        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            let next_wakeup = if !warm_done && warm_at < next_refresh_at {
                warm_at
            } else if warm_done && next_tray_poll_at < next_refresh_at {
                next_tray_poll_at
            } else {
                next_refresh_at
            };
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                _ = tokio::time::sleep_until(next_wakeup) => {
                    let now_tick = tokio::time::Instant::now();
                    if !warm_done && now_tick >= warm_at {
                        warm_done = true;
                        next_tray_poll_at =
                            now_tick + Duration::from_millis(WINDOWS_TRAY_SESSION_POLL_INTERVAL_MS);
                        let exe_clone = exec_path.clone();
                        let res = tokio::task::spawn_blocking(move || {
                            verify_installed_aidesk_local_ui_for_exe(&exe_clone)
                        }).await;
                        match res {
                            Ok(Ok(v)) => {
                                eprintln!("imcodes-edge: aidesk-local-ui verification warmed ({:?})", v.source);
                                maybe_ensure_windows_tray(
                                    &mut tray_state,
                                    &exec_path,
                                    state_dir.as_deref(),
                                    Some(v),
                                )
                                .await;
                            }
                            Ok(Err(_)) => {}
                            Err(_) => {}
                        }
                    } else if now_tick >= next_refresh_at {
                        let cred = cred_rx.borrow().clone();
                        let client = match reqwest::Client::builder()
                            .timeout(Duration::from_secs(120))
                            .redirect(reqwest::redirect::Policy::none())
                            .build()
                        {
                            Ok(c) => c,
                            Err(_) => {
                                failures = failures.saturating_add(1);
                                next_refresh_at = tokio::time::Instant::now()
                                    + Duration::from_millis(next_sidecar_refresh_delay_ms(
                                        AideskLocalUiRefreshReason::DownloadFailed,
                                        failures,
                                    ));
                                continue;
                            }
                        };
                        let mut outcome = refresh_aidesk_local_ui_sidecar_with(
                            &client,
                            &cred,
                            &exec_dir,
                            "win32",
                            "x64",
                            compiled_windows_signer_pin(),
                            &RealWindowsAuthenticodeVerifier,
                            lockdown_windows_sidecar_dir,
                            false,
                        )
                        .await;
                        if outcome.reason == AideskLocalUiRefreshReason::HostInUse {
                            // Resident --tray process may lock final_dir on Windows; close it cleanly and retry once.
                            stop_running_windows_aidesk_local_ui(&exec_dir).await;
                            tray_state.invalidate_for_sidecar_update();
                            outcome = refresh_aidesk_local_ui_sidecar_with(
                                &client,
                                &cred,
                                &exec_dir,
                                "win32",
                                "x64",
                                compiled_windows_signer_pin(),
                                &RealWindowsAuthenticodeVerifier,
                                lockdown_windows_sidecar_dir,
                                false,
                            )
                            .await;
                        }
                        eprintln!(
                            "imcodes-edge: aidesk-local-ui sidecar refresh reason={} installed={:?} target={:?}",
                            outcome.reason.as_str(),
                            outcome.installed_version,
                            outcome.target_version,
                        );
                        if outcome.updated {
                            tray_state.invalidate_for_sidecar_update();
                            maybe_ensure_windows_tray(
                                &mut tray_state,
                                &exec_path,
                                state_dir.as_deref(),
                                None,
                            )
                            .await;
                        }
                        failures = if outcome.reason.is_settled() {
                            0
                        } else {
                            failures.saturating_add(1)
                        };
                        next_refresh_at = tokio::time::Instant::now()
                            + Duration::from_millis(next_sidecar_refresh_delay_ms(
                                outcome.reason,
                                failures,
                            ));
                    } else if warm_done && now_tick >= next_tray_poll_at {
                        next_tray_poll_at =
                            now_tick + Duration::from_millis(WINDOWS_TRAY_SESSION_POLL_INTERVAL_MS);
                        maybe_ensure_windows_tray(
                            &mut tray_state,
                            &exec_path,
                            state_dir.as_deref(),
                            None,
                        )
                        .await;
                    }
                }
            }
        }
    }))
}

// ---------------------------------------------------------------------------
// Desktop Profile Dir & HTTP Panel Probe
// ---------------------------------------------------------------------------

fn is_windows_drive_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn is_windows_target_absolute(path: &str) -> bool {
    if is_windows_drive_absolute(path) {
        return true;
    }
    let rest = if let Some(s) = path.strip_prefix(r"\\") {
        s
    } else if let Some(s) = path.strip_prefix("//") {
        s
    } else {
        return false;
    };
    let mut parts = rest.split(['\\', '/']).filter(|part| !part.is_empty());
    let Some(first) = parts.next() else {
        return false;
    };
    if first == "?" {
        let Some(second) = parts.next() else {
            return false;
        };
        if second.eq_ignore_ascii_case("UNC") {
            return matches!((parts.next(), parts.next()), (Some(_), Some(_)));
        }
        return is_windows_drive_absolute(second);
    }
    if first == "." {
        return false;
    }
    parts.next().is_some()
}

fn is_absolute_for_target_os(path: &str, is_windows: bool) -> bool {
    if is_windows == cfg!(windows) {
        Path::new(path).is_absolute()
    } else if is_windows {
        is_windows_target_absolute(path)
    } else {
        path.starts_with('/')
    }
}

pub fn resolve_browser_profile_dir_and_source(
    env_override: Option<&str>,
    home_or_local_app_data: Option<&Path>,
    is_windows: bool,
) -> Option<(PathBuf, bool)> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && is_absolute_for_target_os(trimmed, is_windows) {
            return Some((PathBuf::from(trimmed), true));
        }
    }
    let root = home_or_local_app_data?;
    if root.as_os_str().is_empty() {
        return None;
    }
    if is_windows == cfg!(windows) || is_windows {
        Some((
            root.join(if is_windows { "IM.codes" } else { ".imcodes" })
                .join("local-panel")
                .join("browser-profile"),
            false,
        ))
    } else {
        // Only used when resolving a POSIX profile path on a non-POSIX host (e.g. unit tests on Windows);
        // keep relative roots relative so downstream safety checks still reject them.
        let base = root.to_string_lossy();
        let trimmed_base = base.trim_end_matches('/');
        let joined = if trimmed_base.is_empty() && base.starts_with('/') {
            "/.imcodes/local-panel/browser-profile".to_string()
        } else {
            format!("{trimmed_base}/.imcodes/local-panel/browser-profile")
        };
        Some((PathBuf::from(joined), false))
    }
}

pub fn resolve_browser_profile_dir(
    env_override: Option<&str>,
    home_or_local_app_data: Option<&Path>,
    is_windows: bool,
) -> Option<PathBuf> {
    resolve_browser_profile_dir_and_source(env_override, home_or_local_app_data, is_windows)
        .map(|(p, _)| p)
}

/// Prepare a dedicated browser profile directory WITHOUT changing permissions or ownership
/// of any pre-existing parent directory (only newly created directories receive mode/owner).
/// Rejects unsafe paths (`..`, relative paths, symlink targets, non-directory ancestors, or
/// pre-existing override targets owned by another user / unusable by the desktop session).
pub fn prepare_browser_profile_dir_with(
    profile: &Path,
    is_override: bool,
    owner: Option<(u32, u32)>,
    current_euid_is_root: bool,
) -> Result<PathBuf, String> {
    use std::path::Component;
    if !profile.is_absolute()
        || profile
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("profile_path_unsafe".to_string());
    }
    let mut missing: Vec<PathBuf> = Vec::new();
    let mut probe = profile.to_path_buf();
    loop {
        match fs::symlink_metadata(&probe) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err("profile_ancestor_not_dir".to_string());
                }
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing.push(probe.clone());
                let Some(parent) = probe.parent() else {
                    return Err("profile_root_missing".to_string());
                };
                if parent == probe {
                    return Err("profile_root_missing".to_string());
                }
                probe = parent.to_path_buf();
            }
            Err(e) => return Err(format!("profile_stat:{e}")),
        }
    }

    // Check existing leaf / direct dedicated parent safety without touching arbitrary parents.
    if missing.is_empty() {
        let leaf_meta = fs::symlink_metadata(profile).map_err(|e| format!("profile_stat:{e}"))?;
        if leaf_meta.file_type().is_symlink() || !leaf_meta.is_dir() {
            return Err("profile_leaf_unsafe".to_string());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if is_override {
                if let Some((uid, _gid)) = owner {
                    if current_euid_is_root && leaf_meta.uid() != uid {
                        let mode = leaf_meta.permissions().mode();
                        // Existing override owned by root/another user and lacking group/other rwx
                        // cannot be safely written by desktop user; fallback instead of chmodding.
                        if (mode & 0o007) != 0o007 {
                            return Err("profile_override_unusable_for_user".to_string());
                        }
                    }
                }
            }
        }
        return Ok(profile.to_path_buf());
    }

    // Create only missing directories from top to bottom; never alter existing parents.
    for dir in missing.iter().rev() {
        match fs::create_dir(dir) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let is_leaf = dir == profile;
                    let is_dedicated_parent = !is_override
                        && dir
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n == "local-panel");
                    let mode = if is_leaf || is_dedicated_parent {
                        0o700
                    } else {
                        0o755
                    };
                    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode));
                    if current_euid_is_root {
                        if let Some((uid, gid)) = owner {
                            let _ = std::os::unix::fs::chown(dir, Some(uid), Some(gid));
                        }
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(dir).map_err(|err| format!("profile_stat:{err}"))?;
                if (dir == profile && meta.file_type().is_symlink()) || !meta.is_dir() {
                    return Err("profile_target_unsafe".to_string());
                }
            }
            Err(e) => return Err(format!("profile_mkdir:{e}")),
        }
    }
    let _ = (is_override, owner, current_euid_is_root);
    Ok(profile.to_path_buf())
}

/// Bounded launcher wait: returns `false` immediately if child exits with non-zero status
/// within `grace`, `true` if child exits 0 or stays alive past `grace`.
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub fn wait_child_bounded_start(child: &mut std::process::Child, grace: Duration) -> bool {
    let deadline = std::time::Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => return false,
        }
    }
}

pub async fn probe_local_panel(port: u16, timeout: Duration) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let fut = async move {
        let mut stream = TcpStream::connect(addr).await.ok()?;
        let req = format!(
            "HEAD {LOCAL_PANEL_ROOT_PATH} HTTP/1.1\r\nHost: {LOCAL_PANEL_HOST}:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.ok()?;
        let _ = stream.shutdown().await;
        let mut buf = [0u8; 256];
        let n = stream.read(&mut buf).await.ok()?;
        let head = std::str::from_utf8(&buf[..n]).ok()?;
        let first_line = head.lines().next()?;
        let code: u16 = first_line.split_whitespace().nth(1)?.parse().ok()?;
        (code > 0).then_some(())
    };
    tokio::time::timeout(timeout, fut).await.ok().flatten().is_some()
}

// ---------------------------------------------------------------------------
// macOS Helpers (plist, System Settings panes, Aqua session launching)
// ---------------------------------------------------------------------------

pub fn macos_privacy_pane_url(pane: SettingsPane) -> &'static str {
    match pane {
        SettingsPane::ScreenRecording => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
        SettingsPane::Accessibility => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        }
        SettingsPane::FullDiskAccess => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        }
    }
}

pub fn build_macos_panel_host_open_args(app_path: &Path) -> Vec<String> {
    vec![
        "-a".to_string(),
        app_path.to_string_lossy().into_owned(),
        "--args".to_string(),
        "--aidesk-background".to_string(),
        "--aidesk-open-panel".to_string(),
    ]
}

pub fn parse_plutil_bool(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed == "true" || trimmed == "1" || trimmed.eq_ignore_ascii_case("YES")
}

#[cfg(target_os = "macos")]
async fn run_macos_open_in_session(args: &[String]) -> Result<(), String> {
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_for_ui_or_probe_with, RealMacosSystemCommandRunner,
        MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_OPEN_PATH, MACOS_SUDO_PATH,
    };
    use std::os::unix::fs::MetadataExt;
    let is_root = crate::config::is_effective_root();
    let res = if is_root {
        let runner = RealMacosSystemCommandRunner;
        let console_uid = fs::metadata("/dev/console").ok().map(|m| m.uid());
        let user =
            resolve_macos_aqua_user_session_for_ui_or_probe_with(console_uid, &runner).await?;
        let mut cmd_args = vec![
            "asuser".to_string(),
            user.uid.to_string(),
            MACOS_SUDO_PATH.to_string(),
            "-n".to_string(),
            "-u".to_string(),
            user.name.clone(),
            MACOS_ENV_PATH.to_string(),
            format!("HOME={}", user.home),
            format!("TMPDIR={}", user.temp_dir),
            MACOS_OPEN_PATH.to_string(),
        ];
        cmd_args.extend(args.iter().cloned());
        tokio::process::Command::new(MACOS_LAUNCHCTL_PATH)
            .args(&cmd_args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await
    } else {
        tokio::process::Command::new(MACOS_OPEN_PATH)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await
    };
    match res {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("macos_open_failed:{s}")),
        Err(e) => Err(format!("macos_open_exec:{e}")),
    }
}

#[allow(dead_code)]
pub async fn open_macos_privacy_pane(pane: SettingsPane) -> Result<(), String> {
    let url = macos_privacy_pane_url(pane);
    #[cfg(target_os = "macos")]
    {
        run_macos_open_in_session(&[url.to_string()]).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("macos_only".to_string())
    }
}

#[allow(dead_code)]
pub fn check_macos_panel_host_app_with<FExists, FPlutil>(
    app_path: &Path,
    exists: FExists,
    plutil_extract: FPlutil,
) -> Option<PathBuf>
where
    FExists: Fn(&Path) -> bool,
    FPlutil: Fn(&Path) -> Option<String>,
{
    let plist = app_path.join("Contents").join("Info.plist");
    if !exists(&plist) {
        return None;
    }
    let raw = plutil_extract(&plist)?;
    if parse_plutil_bool(&raw) {
        Some(app_path.to_path_buf())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Cross-Platform Window Decision Executor
// ---------------------------------------------------------------------------

pub type BoxPanelFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

pub trait PanelWindowPlatform: Send + Sync {
    fn platform_kind(&self) -> LocalPanelPlatformKind;
    fn can_focus(&self) -> bool {
        true
    }
    fn native_hosts_own_instance(&self) -> bool {
        false
    }
    fn has_desktop(&self) -> BoxPanelFuture<'_, bool>;
    fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>>;
    fn native_unavailable_reason(&self) -> Option<LocalPanelWindowReason> {
        None
    }
    fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>>;
    fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>>;
    fn probe_pid(&self, pid: u32) -> BoxPanelFuture<'_, WindowPidProbe>;
    fn focus_window(&self, window: WindowProcessInfo) -> BoxPanelFuture<'_, bool>;
    fn launch_native(&self, path: &Path) -> BoxPanelFuture<'_, bool>;
    fn launch_app_mode(&self, browser: &str) -> BoxPanelFuture<'_, bool>;
    fn open_default_browser(&self, url: &str) -> BoxPanelFuture<'_, bool>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPanelWindowOutcome {
    pub reason: LocalPanelWindowReason,
    pub mechanism: Option<LocalPanelWindowMechanism>,
    pub trail: Vec<LocalPanelWindowReason>,
}

async fn resolve_existing_window<FNow>(
    platform: &dyn PanelWindowPlatform,
    store: &dyn LocalPanelWindowStore,
    now_ms: &FNow,
) -> (Option<WindowProcessInfo>, bool)
where
    FNow: Fn() -> u64,
{
    let raw = store.read();
    let record = raw.as_deref().and_then(parse_window_record);
    let pending = if record.is_some() {
        None
    } else {
        raw.as_deref().and_then(parse_pending_launch)
    };
    if let Some(rec) = record {
        let probe = platform.probe_pid(rec.pid).await;
        if is_recorded_window_alive(&rec, &probe, LOCAL_PANEL_WINDOW_RECORD_TOLERANCE_MS) {
            return (
                Some(WindowProcessInfo {
                    pid: rec.pid,
                    started_at_ms: rec.started_at_ms,
                }),
                false,
            );
        }
        store.clear();
    } else if raw.is_some() && pending.is_none() {
        store.clear();
    }
    if let Some(found) = platform.find_window_process().await {
        let rec = LocalPanelWindowRecord {
            pid: found.pid,
            started_at_ms: found.started_at_ms,
            mechanism: pending
                .as_ref()
                .map(|p| p.mechanism)
                .unwrap_or(LocalPanelWindowMechanism::AppMode),
        };
        if let Ok(text) = serde_json::to_string(&rec) {
            store.write(&text);
        }
        return (Some(found), false);
    }
    if let Some(p) = pending {
        if now_ms().saturating_sub(p.at_ms) < LOCAL_PANEL_PENDING_LAUNCH_MS {
            return (None, true);
        }
        store.clear();
    }
    (None, false)
}

async fn locate_launched_window<FNow>(
    platform: &dyn PanelWindowPlatform,
    store: &dyn LocalPanelWindowStore,
    mechanism: LocalPanelWindowMechanism,
    locate_timeout_ms: u64,
    now_ms: &FNow,
) where
    FNow: Fn() -> u64,
{
    let steps = (locate_timeout_ms / 200).max(1);
    for _ in 0..=steps {
        if let Some(found) = platform.find_window_process().await {
            let rec = LocalPanelWindowRecord {
                pid: found.pid,
                started_at_ms: found.started_at_ms,
                mechanism,
            };
            if let Ok(text) = serde_json::to_string(&rec) {
                store.write(&text);
            }
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let pending = LocalPanelPendingWrapper {
        pending_launch: LocalPanelPendingLaunch {
            at_ms: now_ms(),
            mechanism,
        },
    };
    if let Ok(text) = serde_json::to_string(&pending) {
        store.write(&text);
    }
}

pub async fn open_local_panel_window_with<FPanel, FPanelFut, FNow>(
    platform: &dyn PanelWindowPlatform,
    store: &dyn LocalPanelWindowStore,
    panel_running: FPanel,
    now_ms: FNow,
    locate_timeout_ms: u64,
) -> LocalPanelWindowOutcome
where
    FPanel: FnOnce() -> FPanelFut,
    FPanelFut: std::future::Future<Output = bool>,
    FNow: Fn() -> u64,
{
    let mut trail = Vec::new();
    let is_running = panel_running().await;
    let (has_desktop, native_path) = if is_running {
        tokio::join!(platform.has_desktop(), platform.native_ui_path())
    } else {
        (false, None)
    };
    let effective_native = if is_running && has_desktop {
        native_path
    } else {
        None
    };
    let self_managed_native =
        effective_native.is_some() && platform.native_hosts_own_instance();

    let (existing, launch_in_progress) =
        if is_running && has_desktop && !self_managed_native {
            resolve_existing_window(platform, store, &now_ms).await
        } else {
            (None, false)
        };
    if launch_in_progress {
        return LocalPanelWindowOutcome {
            reason: LocalPanelWindowReason::LaunchInProgress,
            mechanism: None,
            trail,
        };
    }

    let app_mode_browsers = if is_running && has_desktop && existing.is_none() {
        platform.find_app_mode_browsers().await
    } else {
        Vec::new()
    };

    let plan = plan_local_panel_window(&LocalPanelWindowFacts {
        platform: platform.platform_kind(),
        panel_running: is_running,
        has_desktop,
        native_ui_installed: effective_native.is_some(),
        native_hosts_own_instance: platform.native_hosts_own_instance(),
        app_mode_browsers,
        existing_window_alive: existing.is_some(),
        can_focus_existing: platform.can_focus(),
    });

    match plan {
        LocalPanelWindowPlan::None { reason } => LocalPanelWindowOutcome {
            reason,
            mechanism: None,
            trail,
        },
        LocalPanelWindowPlan::Focus { reason } => {
            if platform.can_focus() {
                if let Some(win) = existing {
                    if !platform.focus_window(win).await {
                        trail.push(LocalPanelWindowReason::KeptExisting);
                        return LocalPanelWindowOutcome {
                            reason: LocalPanelWindowReason::KeptExisting,
                            mechanism: None,
                            trail,
                        };
                    }
                }
            }
            LocalPanelWindowOutcome {
                reason,
                mechanism: None,
                trail,
            }
        }
        LocalPanelWindowPlan::Open { attempts, skipped } => {
            let unavailable = if effective_native.is_none() {
                platform.native_unavailable_reason()
            } else {
                None
            };
            for reason in skipped {
                if reason == LocalPanelWindowReason::NativeUiMissing {
                    trail.push(unavailable.unwrap_or(reason));
                } else {
                    trail.push(reason);
                }
            }

            let mut checked_fallback_instance = false;
            for attempt in attempts {
                // If self-managed native failed (e.g. WebView2 missing) and we are about to
                // fall back to a browser window, enforce single-instance against any previously
                // launched fallback window tracked in `store` BEFORE spawning a duplicate window.
                if self_managed_native
                    && !matches!(attempt, LocalPanelWindowAttempt::Native)
                    && !checked_fallback_instance
                {
                    checked_fallback_instance = true;
                    let (fb_existing, fb_pending) =
                        resolve_existing_window(platform, store, &now_ms).await;
                    if fb_pending {
                        return LocalPanelWindowOutcome {
                            reason: LocalPanelWindowReason::LaunchInProgress,
                            mechanism: None,
                            trail,
                        };
                    }
                    if let Some(win) = fb_existing {
                        if platform.can_focus() && platform.focus_window(win).await {
                            return LocalPanelWindowOutcome {
                                reason: LocalPanelWindowReason::FocusedExisting,
                                mechanism: None,
                                trail,
                            };
                        }
                        trail.push(LocalPanelWindowReason::KeptExisting);
                        return LocalPanelWindowOutcome {
                            reason: LocalPanelWindowReason::KeptExisting,
                            mechanism: None,
                            trail,
                        };
                    }
                }

                let is_app_mode = matches!(attempt, LocalPanelWindowAttempt::AppMode { .. });
                let mut wrote_pending = false;
                if is_app_mode && store.read().is_none() {
                    let pending = LocalPanelPendingWrapper {
                        pending_launch: LocalPanelPendingLaunch {
                            at_ms: now_ms(),
                            mechanism: LocalPanelWindowMechanism::AppMode,
                        },
                    };
                    if let Ok(text) = serde_json::to_string(&pending) {
                        store.write(&text);
                        wrote_pending = true;
                    }
                }

                let ok = match &attempt {
                    LocalPanelWindowAttempt::Native => {
                        if let Some(ref p) = effective_native {
                            platform.launch_native(p).await
                        } else {
                            false
                        }
                    }
                    LocalPanelWindowAttempt::AppMode { browser } => {
                        platform.launch_app_mode(browser).await
                    }
                    LocalPanelWindowAttempt::DefaultBrowser => {
                        let url = local_panel_url();
                        is_allowed_local_panel_url(&url) && platform.open_default_browser(&url).await
                    }
                };
                if ok {
                    let mech = attempt.mechanism();
                    let self_managed = mech == LocalPanelWindowMechanism::Native
                        && platform.native_hosts_own_instance();
                    if mech != LocalPanelWindowMechanism::DefaultBrowser && !self_managed {
                        locate_launched_window(platform, store, mech, locate_timeout_ms, &now_ms)
                            .await;
                    }
                    return LocalPanelWindowOutcome {
                        reason: opened_reason_of(mech),
                        mechanism: Some(mech),
                        trail,
                    };
                }
                if wrote_pending {
                    store.clear();
                }
                trail.push(LocalPanelWindowReason::LaunchFailed);
            }

            LocalPanelWindowOutcome {
                reason: LocalPanelWindowReason::LaunchFailed,
                mechanism: None,
                trail,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Concrete Platform Implementations
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone)]
pub struct LinuxGraphicalSessionQuery<'a> {
    pub is_root: bool,
    pub desktop_user: Option<&'a crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    pub env_display: Option<&'a str>,
    pub env_wayland: Option<&'a str>,
    pub env_xauthority: Option<&'a str>,
    pub env_xdg_runtime_dir: Option<&'a str>,
    pub env_home: Option<&'a str>,
    pub env_path: Option<&'a str>,
    pub accessible_x11_displays: &'a [u32],
    pub fallback_x11_displays: &'a [u32],
    pub detected_user_wayland_display: Option<&'a str>,
    pub user_xauthority_exists: bool,
}

#[cfg(any(target_os = "linux", test))]
pub fn resolve_linux_session_env_from_query(
    q: &LinuxGraphicalSessionQuery<'_>,
) -> Option<Vec<(String, String)>> {
    if q.is_root && q.desktop_user.is_none() {
        return None;
    }
    let mut env_pairs = Vec::new();
    let path = q
        .env_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/usr/local/bin:/usr/bin:/bin");
    env_pairs.push(("PATH".to_string(), path.to_string()));

    let home_str = q
        .desktop_user
        .map(|u| u.home.clone())
        .or_else(|| q.env_home.map(ToString::to_string));
    if let Some(ref h) = home_str {
        env_pairs.push(("HOME".to_string(), h.clone()));
    }
    if let Some(u) = q.desktop_user {
        env_pairs.push(("USER".to_string(), u.name.clone()));
    }

    let env_display = q.env_display.map(str::trim).filter(|s| !s.is_empty());
    let env_wayland = q.env_wayland.map(str::trim).filter(|s| !s.is_empty());
    let wayland = env_wayland.or_else(|| {
        q.detected_user_wayland_display
            .map(str::trim)
            .filter(|s| !s.is_empty())
    });

    // When running as root, never forward root's own /run/user/0; bind the desktop user's runtime dir.
    let xdg_runtime = if q.is_root {
        q.desktop_user.map(|u| format!("/run/user/{}", u.uid))
    } else {
        q.env_xdg_runtime_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let display = env_display.map(ToString::to_string).or_else(|| {
        let num = q.accessible_x11_displays.first().copied().or_else(|| {
            if q.is_root && q.desktop_user.is_some() {
                q.fallback_x11_displays.first().copied()
            } else {
                None
            }
        })?;
        Some(format!(":{num}"))
    });

    if let Some(disp) = display {
        env_pairs.push(("DISPLAY".to_string(), disp));
        if let Some(xauth) = q.env_xauthority.map(str::trim).filter(|s| !s.is_empty()) {
            if !q.is_root {
                env_pairs.push(("XAUTHORITY".to_string(), xauth.to_string()));
            }
        }
        if q.is_root || q.env_xauthority.is_none() {
            if let Some(ref h) = home_str {
                if q.user_xauthority_exists {
                    env_pairs.push((
                        "XAUTHORITY".to_string(),
                        format!("{}/.Xauthority", h.trim_end_matches('/')),
                    ));
                }
            }
        }
        if let Some(ref xdg) = xdg_runtime {
            env_pairs.push(("XDG_RUNTIME_DIR".to_string(), xdg.clone()));
        }
        if let Some(w) = wayland {
            env_pairs.push(("WAYLAND_DISPLAY".to_string(), w.to_string()));
        }
        return Some(env_pairs);
    }

    // Wayland-only desktop session (both non-root and root with confirmed desktop user).
    if let Some(w) = wayland {
        if q.is_root && xdg_runtime.is_none() {
            return None;
        }
        env_pairs.push(("WAYLAND_DISPLAY".to_string(), w.to_string()));
        if let Some(xdg) = xdg_runtime {
            env_pairs.push(("XDG_RUNTIME_DIR".to_string(), xdg));
        }
        return Some(env_pairs);
    }

    None
}

#[cfg(any(target_os = "linux", test))]
fn is_linux_panel_browser_executable_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "chrome"
            | "google-chrome"
            | "google-chrome-stable"
            | "chromium"
            | "chromium-browser"
            | "msedge"
            | "microsoft-edge"
            | "microsoft-edge-stable"
            | "brave"
            | "brave-browser"
    )
}

#[cfg(any(target_os = "linux", all(unix, test)))]
fn parse_proc_cmdline_bytes(raw: &[u8]) -> Vec<String> {
    raw.split(|&b| b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect()
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxWindowMatchKind {
    BrowserProfile,
    NativeHost,
}

#[cfg(any(target_os = "linux", test))]
pub fn match_linux_window_process_argv(
    argv: &[String],
    exe_path: Option<&Path>,
    profile: Option<&Path>,
) -> Option<LinuxWindowMatchKind> {
    let first_arg = argv.first()?;
    if argv.iter().any(|arg| arg.starts_with("--type=")) {
        return None;
    }

    let exe_name = exe_path
        .and_then(|p| p.file_name())
        .or_else(|| Path::new(first_arg).file_name())
        .and_then(|n| n.to_str());

    if let Some(p) = profile {
        if exe_name.is_some_and(is_linux_panel_browser_executable_name) {
            let profile_str = p.to_string_lossy();
            let expected_flag = format!("--user-data-dir={profile_str}");
            let has_exact_profile = argv.iter().any(|arg| arg == &expected_flag)
                || argv
                    .windows(2)
                    .any(|pair| pair[0] == "--user-data-dir" && pair[1] == profile_str.as_ref());
            if has_exact_profile {
                return Some(LinuxWindowMatchKind::BrowserProfile);
            }
        }
    }

    let native_suffix = format!("/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}");
    let matches_native_exe = exe_path.is_some_and(|exe| {
        exe.file_name().and_then(|n| n.to_str()) == Some(AIDESK_LOCAL_UI_EXECUTABLE_NAME)
    });
    let matches_native_argv0 = exe_path.is_none()
        && (first_arg == AIDESK_LOCAL_UI_EXECUTABLE_NAME || first_arg.ends_with(&native_suffix));
    if matches_native_exe || matches_native_argv0 {
        return Some(LinuxWindowMatchKind::NativeHost);
    }

    None
}

#[cfg(any(target_os = "linux", all(unix, test)))]
pub fn find_linux_window_pids_in_proc(
    proc_root: &Path,
    profile: Option<&Path>,
    self_pid: u32,
) -> Vec<u32> {
    let Ok(entries) = fs::read_dir(proc_root) else {
        return Vec::new();
    };
    let mut pids = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if pid == 0 || pid == self_pid {
            continue;
        }
        pids.push(pid);
    }
    pids.sort_unstable();

    let mut profile_pids = Vec::new();
    let mut native_pids = Vec::new();
    for pid in pids {
        let pid_dir = proc_root.join(pid.to_string());
        let Ok(raw_cmdline) = fs::read(pid_dir.join("cmdline")) else {
            continue;
        };
        let argv = parse_proc_cmdline_bytes(&raw_cmdline);
        if argv.is_empty() {
            continue;
        }
        let exe_link = fs::read_link(pid_dir.join("exe")).ok();
        match match_linux_window_process_argv(&argv, exe_link.as_deref(), profile) {
            Some(LinuxWindowMatchKind::BrowserProfile) => profile_pids.push(pid),
            Some(LinuxWindowMatchKind::NativeHost) => native_pids.push(pid),
            None => {}
        }
    }
    profile_pids.extend(native_pids);
    profile_pids
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxBrowserLaunchCandidate {
    pub program: String,
    pub args: Vec<String>,
    pub grace_ms: u64,
}

#[cfg(any(target_os = "linux", test))]
pub fn resolve_linux_browser_launch_candidates_with<F>(
    url: &str,
    mut lookup: F,
) -> Vec<LinuxBrowserLaunchCandidate>
where
    F: FnMut(&str) -> Option<String>,
{
    if !is_allowed_desktop_browser_url(url) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen_cmds: HashSet<(String, Vec<String>)> = HashSet::new();

    let mut push_candidate = |program: String, args: Vec<String>, grace_ms: u64| {
        if seen_cmds.insert((program.clone(), args.clone())) {
            out.push(LinuxBrowserLaunchCandidate {
                program,
                args,
                grace_ms,
            });
        }
    };

    if let Some(p) = lookup("xdg-open") {
        push_candidate(p, vec![url.to_string()], 1_500);
    }
    if let Some(p) = lookup("gio") {
        push_candidate(p, vec!["open".to_string(), url.to_string()], 1_500);
    }
    if let Some(p) = lookup("sensible-browser") {
        push_candidate(p, vec![url.to_string()], 1_500);
    }
    if let Some(p) = lookup("x-www-browser") {
        push_candidate(p, vec![url.to_string()], 1_500);
    }

    const DIRECT_BROWSERS: &[&str] = &[
        "firefox",
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "microsoft-edge",
        "microsoft-edge-stable",
        "brave-browser",
    ];
    for name in DIRECT_BROWSERS {
        if let Some(p) = lookup(name) {
            push_candidate(p, vec![url.to_string()], 800);
        }
    }

    out
}

#[cfg(any(target_os = "linux", test))]
pub fn linux_which_in(name: &str, path_var: &str, extra_dirs: &[&str]) -> Option<String> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    for dir in path_var.split(':').chain(extra_dirs.iter().copied()) {
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(name);
        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        #[cfg(unix)]
        if meta.permissions().mode() & 0o111 == 0 {
            continue;
        }
        return Some(candidate.to_string_lossy().into_owned());
    }
    None
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
pub(crate) fn detect_wayland_sockets_in_dir(dir: &Path) -> Vec<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut names: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("wayland-") || name.ends_with(".lock") {
                continue;
            }
            if let Ok(ft) = entry.file_type() {
                if ft.is_socket() {
                    names.push(name);
                }
            }
        }
        names.sort();
        names.dedup();
        names
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn detect_wayland_socket_in_dir(dir: &Path) -> Option<String> {
    detect_wayland_sockets_in_dir(dir).into_iter().next()
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use crate::remote_desktop::ipc::{
        accessible_x11_display_numbers, list_x11_display_numbers, X11_SOCKET_DIR,
    };
    use crate::remote_desktop::linux_desktop::{
        pick_linux_desktop_user_profile, LinuxDesktopUserProfile,
    };
    use std::os::unix::process::CommandExt;

    pub struct LinuxPanelPlatform {
        exec_path: PathBuf,
    }

    impl LinuxPanelPlatform {
        pub fn new(exec_path: PathBuf) -> Self {
            Self { exec_path }
        }

        pub fn resolve_desktop_user() -> Option<LinuxDesktopUserProfile> {
            if !crate::config::is_effective_root() {
                return None;
            }
            let passwd = fs::read_to_string("/etc/passwd").ok()?;
            pick_linux_desktop_user_profile(&passwd)
        }

        fn desktop_user(&self) -> Option<LinuxDesktopUserProfile> {
            Self::resolve_desktop_user()
        }

        fn profile_dir_and_source(
            &self,
            user: Option<&LinuxDesktopUserProfile>,
        ) -> Option<(PathBuf, bool)> {
            let env_override = std::env::var(LOCAL_PANEL_PROFILE_DIR_ENV).ok();
            let home_owned;
            let home_ref = if let Some(u) = user {
                Some(Path::new(&u.home))
            } else {
                home_owned = std::env::var_os("HOME").map(PathBuf::from);
                home_owned.as_deref()
            };
            resolve_browser_profile_dir_and_source(env_override.as_deref(), home_ref, false)
        }

        fn profile_dir(&self, user: Option<&LinuxDesktopUserProfile>) -> Option<PathBuf> {
            self.profile_dir_and_source(user).map(|(p, _)| p)
        }

        pub fn resolve_session_env(
            user: Option<&LinuxDesktopUserProfile>,
            accessible_displays: &[u32],
        ) -> Option<Vec<(String, String)>> {
            let is_root = crate::config::is_effective_root();
            let env_display = std::env::var("DISPLAY").ok();
            let env_wayland = std::env::var("WAYLAND_DISPLAY").ok();
            let env_xauthority = std::env::var("XAUTHORITY").ok();
            let env_xdg = std::env::var("XDG_RUNTIME_DIR").ok();
            let env_home = std::env::var("HOME").ok();
            let env_path = std::env::var("PATH").ok();

            let runtime_dir_for_probe = if is_root {
                user.map(|u| PathBuf::from(format!("/run/user/{}", u.uid)))
            } else {
                env_xdg.as_deref().map(PathBuf::from)
            };
            let detected_wayland = runtime_dir_for_probe
                .as_deref()
                .and_then(detect_wayland_socket_in_dir);
            let fallback_x11 = if is_root && user.is_some() && accessible_displays.is_empty() {
                list_x11_display_numbers(Path::new(X11_SOCKET_DIR))
            } else {
                Vec::new()
            };
            let user_home = user
                .map(|u| PathBuf::from(&u.home))
                .or_else(|| env_home.as_deref().map(PathBuf::from));
            let user_xauthority_exists = user_home
                .as_deref()
                .is_some_and(|h| h.join(".Xauthority").is_file());

            resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
                is_root,
                desktop_user: user,
                env_display: env_display.as_deref(),
                env_wayland: env_wayland.as_deref(),
                env_xauthority: env_xauthority.as_deref(),
                env_xdg_runtime_dir: env_xdg.as_deref(),
                env_home: env_home.as_deref(),
                env_path: env_path.as_deref(),
                accessible_x11_displays: accessible_displays,
                fallback_x11_displays: &fallback_x11,
                detected_user_wayland_display: detected_wayland.as_deref(),
                user_xauthority_exists,
            })
        }

        fn session_env(
            &self,
            user: Option<&LinuxDesktopUserProfile>,
            accessible_displays: &[u32],
        ) -> Option<Vec<(String, String)>> {
            Self::resolve_session_env(user, accessible_displays)
        }

        fn which(name: &str) -> Option<String> {
            let path_var = std::env::var("PATH")
                .unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".to_string());
            linux_which_in(
                name,
                &path_var,
                &["/opt/google/chrome", "/opt/microsoft/msedge", "/snap/bin", "/usr/bin"],
            )
        }

        fn started_at_ms(pid: u32) -> Option<u64> {
            let out = std::process::Command::new("ps")
                .args(["-o", "etimes=", "-p", &pid.to_string()])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let secs: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
            Some(now_epoch_ms().saturating_sub(secs.saturating_mul(1000)))
        }

        pub fn spawn_as_desktop_with_grace(
            program: &str,
            args: &[String],
            env_pairs: &[(String, String)],
            user: Option<&LinuxDesktopUserProfile>,
            grace: Duration,
        ) -> bool {
            let mut cmd = std::process::Command::new(program);
            cmd.args(args)
                .env_clear()
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            for (k, v) in env_pairs {
                cmd.env(k, v);
            }
            if let Some(u) = user {
                let uid = u.uid;
                let gid = u.gid;
                cmd.uid(uid).gid(gid);
            }
            unsafe {
                cmd.pre_exec(|| {
                    let _ = libc::setsid();
                    Ok(())
                });
            }
            let Ok(mut child) = cmd.spawn() else {
                return false;
            };
            wait_child_bounded_start(&mut child, grace)
        }

        fn spawn_as_desktop(
            program: &str,
            args: &[String],
            env_pairs: &[(String, String)],
            user: Option<&LinuxDesktopUserProfile>,
        ) -> bool {
            Self::spawn_as_desktop_with_grace(
                program,
                args,
                env_pairs,
                user,
                Duration::from_millis(800),
            )
        }

        pub fn open_default_browser_with<F>(
            url: &str,
            env_pairs: &[(String, String)],
            user: Option<&LinuxDesktopUserProfile>,
            lookup: F,
        ) -> bool
        where
            F: FnMut(&str) -> Option<String>,
        {
            let candidates = resolve_linux_browser_launch_candidates_with(url, lookup);
            for candidate in candidates {
                if Self::spawn_as_desktop_with_grace(
                    &candidate.program,
                    &candidate.args,
                    env_pairs,
                    user,
                    Duration::from_millis(candidate.grace_ms),
                ) {
                    return true;
                }
            }
            false
        }
    }

    impl PanelWindowPlatform for LinuxPanelPlatform {
        fn platform_kind(&self) -> LocalPanelPlatformKind {
            LocalPanelPlatformKind::Linux
        }

        fn has_desktop(&self) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move {
                let user = self.desktop_user();
                let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
                self.session_env(user.as_ref(), &accessible).is_some()
            })
        }

        fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>> {
            let exe = self.exec_path.clone();
            Box::pin(async move {
                verify_installed_aidesk_local_ui_for_exe(&exe)
                    .ok()
                    .map(|v| v.path)
            })
        }

        fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>> {
            Box::pin(async move {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for name in LOCAL_PANEL_APP_MODE_BROWSERS_LINUX {
                    if let Some(p) = Self::which(name) {
                        if seen.insert(p.clone()) {
                            out.push(p);
                        }
                    }
                }
                out
            })
        }

        fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>> {
            let user = self.desktop_user();
            let profile = self.profile_dir(user.as_ref());
            Box::pin(async move {
                let self_pid = std::process::id();
                let pids = tokio::task::spawn_blocking(move || {
                    find_linux_window_pids_in_proc(
                        Path::new("/proc"),
                        profile.as_deref(),
                        self_pid,
                    )
                })
                .await
                .unwrap_or_default();
                for pid in pids {
                    if let Some(started_at_ms) = Self::started_at_ms(pid) {
                        return Some(WindowProcessInfo { pid, started_at_ms });
                    }
                }
                None
            })
        }

        fn probe_pid(&self, pid: u32) -> BoxPanelFuture<'_, WindowPidProbe> {
            Box::pin(async move {
                match Self::started_at_ms(pid) {
                    Some(ts) => WindowPidProbe {
                        alive: true,
                        started_at_ms: Some(ts),
                    },
                    None => WindowPidProbe {
                        alive: false,
                        started_at_ms: None,
                    },
                }
            })
        }

        fn focus_window(&self, window: WindowProcessInfo) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move {
                let user = self.desktop_user();
                let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
                let Some(env_pairs) = self.session_env(user.as_ref(), &accessible) else {
                    return false;
                };
                if !env_pairs.iter().any(|(k, _)| k == "DISPLAY") {
                    return false;
                }
                let run_tool = |prog: &str, args: &[&str]| -> bool {
                    let mut cmd = std::process::Command::new(prog);
                    cmd.args(args)
                        .env_clear()
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null());
                    for (k, v) in &env_pairs {
                        cmd.env(k, v);
                    }
                    if let Some(ref u) = user {
                        cmd.uid(u.uid).gid(u.gid);
                    }
                    cmd.status().is_ok_and(|s| s.success())
                };
                if let Some(xdotool) = Self::which("xdotool") {
                    let pid_str = window.pid.to_string();
                    let exact = "^aiDesk\\.to by IM\\.codes$";
                    for sel in [["--pid", &pid_str], ["--name", exact]] {
                        if run_tool(&xdotool, &["search", sel[0], sel[1], "windowactivate"])
                            || run_tool(
                                &xdotool,
                                &["search", sel[0], sel[1], "windowraise", "windowfocus"],
                            )
                        {
                            return true;
                        }
                    }
                }
                if let Some(wmctrl) = Self::which("wmctrl") {
                    return run_tool(&wmctrl, &["-a", LOCAL_PANEL_WINDOW_TITLE]);
                }
                false
            })
        }

        fn launch_native(&self, path: &Path) -> BoxPanelFuture<'_, bool> {
            let path = path.to_path_buf();
            Box::pin(async move {
                let user = self.desktop_user();
                let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
                let Some(env_pairs) = self.session_env(user.as_ref(), &accessible) else {
                    return false;
                };
                Self::spawn_as_desktop(
                    &path.to_string_lossy(),
                    &[],
                    &env_pairs,
                    user.as_ref(),
                )
            })
        }

        fn launch_app_mode(&self, browser: &str) -> BoxPanelFuture<'_, bool> {
            let browser = browser.to_string();
            Box::pin(async move {
                let user = self.desktop_user();
                let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
                let Some(env_pairs) = self.session_env(user.as_ref(), &accessible) else {
                    return false;
                };
                let Some((profile, is_override)) = self.profile_dir_and_source(user.as_ref()) else {
                    return false;
                };
                let owner = user.as_ref().map(|u| (u.uid, u.gid));
                let is_root = crate::config::is_effective_root();
                if prepare_browser_profile_dir_with(&profile, is_override, owner, is_root).is_err()
                {
                    return false;
                }
                let args = build_local_panel_app_mode_args(&profile, true);
                tokio::task::spawn_blocking(move || {
                    Self::spawn_as_desktop(&browser, &args, &env_pairs, user.as_ref())
                })
                .await
                .unwrap_or(false)
            })
        }

        fn open_default_browser(&self, url: &str) -> BoxPanelFuture<'_, bool> {
            let url = url.to_string();
            Box::pin(async move {
                if !is_allowed_desktop_browser_url(&url) {
                    return false;
                }
                let user = self.desktop_user();
                let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
                let Some(env_pairs) = self.session_env(user.as_ref(), &accessible) else {
                    return false;
                };
                tokio::task::spawn_blocking(move || {
                    Self::open_default_browser_with(&url, &env_pairs, user.as_ref(), Self::which)
                })
                .await
                .unwrap_or(false)
            })
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_for_ui_or_probe_with,
        verify_macos_responsible_app_identity_with, MacosAquaUserSession,
        RealMacosResponsibleAppVerifier, RealMacosSystemCommandRunner,
        MACOS_AIDESK_RESPONSIBLE_APP_PATH, MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_OPEN_PATH,
        MACOS_PGREP_PATH, MACOS_SUDO_PATH,
    };
    use std::os::unix::fs::MetadataExt;

    pub struct MacosPanelPlatform;

    impl MacosPanelPlatform {
        async fn session_user() -> Option<MacosAquaUserSession> {
            if !crate::config::is_effective_root() {
                return None;
            }
            let runner = RealMacosSystemCommandRunner;
            let console_uid = fs::metadata("/dev/console").ok().map(|m| m.uid());
            resolve_macos_aqua_user_session_for_ui_or_probe_with(console_uid, &runner)
                .await
                .ok()
        }

        async fn home_of() -> Option<PathBuf> {
            if let Some(u) = Self::session_user().await {
                return Some(PathBuf::from(u.home));
            }
            std::env::var_os("HOME").map(PathBuf::from)
        }

        async fn profile_dir_and_source() -> Option<(PathBuf, bool)> {
            let override_env = std::env::var(LOCAL_PANEL_PROFILE_DIR_ENV).ok();
            let home = Self::home_of().await;
            resolve_browser_profile_dir_and_source(override_env.as_deref(), home.as_deref(), false)
        }

        async fn profile_dir() -> Option<PathBuf> {
            Self::profile_dir_and_source().await.map(|(p, _)| p)
        }

        fn started_at_ms(pid: u32) -> Option<u64> {
            let out = std::process::Command::new("/bin/ps")
                .args(["-o", "etime=", "-p", &pid.to_string()])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if text.is_empty() {
                return None;
            }
            let (days, clock) = match text.split_once('-') {
                Some((d, c)) => (d.parse::<u64>().ok()?, c),
                None => (0, text.as_str()),
            };
            let parts: Vec<u64> = clock
                .split(':')
                .map(|p| p.parse::<u64>())
                .collect::<Result<Vec<_>, _>>()
                .ok()?;
            if parts.len() < 2 || parts.len() > 3 {
                return None;
            }
            let (secs, mins, hrs) = match parts.as_slice() {
                [m, s] => (*s, *m, 0),
                [h, m, s] => (*s, *m, *h),
                _ => return None,
            };
            let total_secs = ((days * 24 + hrs) * 60 + mins) * 60 + secs;
            Some(now_epoch_ms().saturating_sub(total_secs * 1000))
        }
    }

    impl PanelWindowPlatform for MacosPanelPlatform {
        fn platform_kind(&self) -> LocalPanelPlatformKind {
            LocalPanelPlatformKind::Darwin
        }

        fn native_hosts_own_instance(&self) -> bool {
            true
        }

        fn has_desktop(&self) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move {
                if !crate::config::is_effective_root() {
                    return true;
                }
                Self::session_user().await.is_some()
            })
        }

        fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>> {
            Box::pin(async move {
                let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
                let Ok(canonical) = verify_macos_responsible_app_identity_with(
                    app_path,
                    &RealMacosResponsibleAppVerifier,
                ) else {
                    return None;
                };
                check_macos_panel_host_app_with(
                    &canonical,
                    |p| p.is_file() && !is_symlink_path(p),
                    |plist| {
                        let out = std::process::Command::new("/usr/bin/plutil")
                            .args(["-extract", AIDESK_PANEL_HOST_PLIST_KEY, "raw", "-o", "-"])
                            .arg(plist)
                            .output()
                            .ok()?;
                        out.status
                            .success()
                            .then(|| String::from_utf8_lossy(&out.stdout).to_string())
                    },
                )
            })
        }

        fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>> {
            Box::pin(async move {
                let home = Self::home_of().await;
                let mut roots = vec![PathBuf::from("/Applications")];
                if let Some(h) = home {
                    roots.push(h.join("Applications"));
                }
                let mut out = Vec::new();
                for name in LOCAL_PANEL_APP_MODE_BROWSERS_DARWIN {
                    for root in &roots {
                        let exe = root
                            .join(format!("{name}.app"))
                            .join("Contents")
                            .join("MacOS")
                            .join(name);
                        if exe.is_file() {
                            out.push(exe.to_string_lossy().into_owned());
                            break;
                        }
                    }
                }
                out
            })
        }

        fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>> {
            Box::pin(async move {
                let profile = Self::profile_dir().await?;
                let out = std::process::Command::new(MACOS_PGREP_PATH)
                    .args(["-f", "--", &profile.to_string_lossy()])
                    .output()
                    .ok()?;
                let mut pids: Vec<u32> = String::from_utf8_lossy(&out.stdout)
                    .split_whitespace()
                    .filter_map(|s| s.parse::<u32>().ok())
                    .filter(|&p| p > 0)
                    .collect();
                pids.sort_unstable();
                let pid = *pids.first()?;
                let started_at_ms = Self::started_at_ms(pid)?;
                Some(WindowProcessInfo { pid, started_at_ms })
            })
        }

        fn probe_pid(&self, pid: u32) -> BoxPanelFuture<'_, WindowPidProbe> {
            Box::pin(async move {
                match Self::started_at_ms(pid) {
                    Some(ts) => WindowPidProbe {
                        alive: true,
                        started_at_ms: Some(ts),
                    },
                    None => WindowPidProbe {
                        alive: false,
                        started_at_ms: None,
                    },
                }
            })
        }

        fn focus_window(&self, window: WindowProcessInfo) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move {
                let script = format!(
                    "tell application \"System Events\" to set frontmost of (first process whose unix id is {}) to true",
                    window.pid
                );
                if let Some(user) = Self::session_user().await {
                    std::process::Command::new(MACOS_LAUNCHCTL_PATH)
                        .args([
                            "asuser",
                            &user.uid.to_string(),
                            MACOS_SUDO_PATH,
                            "-n",
                            "-u",
                            &user.name,
                            "/usr/bin/osascript",
                            "-e",
                            &script,
                        ])
                        .status()
                        .is_ok_and(|s| s.success())
                } else {
                    std::process::Command::new("/usr/bin/osascript")
                        .args(["-e", &script])
                        .status()
                        .is_ok_and(|s| s.success())
                }
            })
        }

        fn launch_native(&self, path: &Path) -> BoxPanelFuture<'_, bool> {
            let args = build_macos_panel_host_open_args(path);
            Box::pin(async move { run_macos_open_in_session(&args).await.is_ok() })
        }

        fn launch_app_mode(&self, browser: &str) -> BoxPanelFuture<'_, bool> {
            let browser = browser.to_string();
            Box::pin(async move {
                let Some((profile, is_override)) = Self::profile_dir_and_source().await else {
                    return false;
                };
                let user = Self::session_user().await;
                let owner = user.as_ref().map(|u| (u.uid, u.gid));
                let is_root = crate::config::is_effective_root();
                if prepare_browser_profile_dir_with(&profile, is_override, owner, is_root).is_err()
                {
                    return false;
                }
                let args = build_local_panel_app_mode_args(&profile, false);
                tokio::task::spawn_blocking(move || {
                    let mut child = if let Some(ref u) = user {
                        let mut cmd_args = vec![
                            "asuser".to_string(),
                            u.uid.to_string(),
                            MACOS_SUDO_PATH.to_string(),
                            "-n".to_string(),
                            "-u".to_string(),
                            u.name.clone(),
                            MACOS_ENV_PATH.to_string(),
                            format!("HOME={}", u.home),
                            format!("TMPDIR={}", u.temp_dir),
                            browser,
                        ];
                        cmd_args.extend(args);
                        std::process::Command::new(MACOS_LAUNCHCTL_PATH)
                            .args(&cmd_args)
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn()
                    } else {
                        std::process::Command::new(&browser)
                            .args(&args)
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn()
                    };
                    match child {
                        Ok(ref mut c) => {
                            wait_child_bounded_start(c, Duration::from_millis(800))
                        }
                        Err(_) => false,
                    }
                })
                .await
                .unwrap_or(false)
            })
        }

        fn open_default_browser(&self, url: &str) -> BoxPanelFuture<'_, bool> {
            let url = url.to_string();
            Box::pin(async move { run_macos_open_in_session(&[url]).await.is_ok() })
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use crate::remote_desktop::windows_session::{
        grant_path_access_to_user_sid, has_active_desktop_user_session, is_service_process,
        launch_windows_user_host, spawn_in_active_user_session, WindowsHostLaunchOutcome,
    };
    use std::os::windows::process::CommandExt;
    use std::sync::Mutex as StdMutex;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn encode_powershell_encoded_command(script: &str) -> String {
        crate::user_context::encode_powershell_encoded_command(script)
    }

    pub fn windows_powershell_exe() -> PathBuf {
        let root = std::env::var("SystemRoot")
            .or_else(|_| std::env::var("WINDIR"))
            .unwrap_or_else(|_| r"C:\Windows".to_string());
        PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe")
    }

    pub fn run_windows_powershell_op(script: &str, result_needed: bool) -> Option<String> {
        let ps_exe = windows_powershell_exe();
        if is_service_process() {
            let result_path = if result_needed {
                let p = std::env::temp_dir()
                    .join(format!("imcodes-panel-{}.result", Uuid::new_v4()));
                let _ = fs::write(&p, b"");
                Some(p)
            } else {
                None
            };
            let wrapped = if let Some(ref rp) = result_path {
                let rp_b64 = B64_STANDARD.encode(rp.to_string_lossy().as_bytes());
                format!(
                    "$ErrorActionPreference='Stop'\n$utf8=[Text.Encoding]::UTF8\n$utf8NoBom=New-Object System.Text.UTF8Encoding $false\n$resultPath=$utf8.GetString([Convert]::FromBase64String('{rp_b64}'))\nfunction Report([string]$v){{[IO.File]::WriteAllText($resultPath,$v,$utf8NoBom)}}\ntrap{{Report 'failed';exit 0}}\n{script}"
                )
            } else {
                format!(
                    "$ErrorActionPreference='Stop'\n$utf8=[Text.Encoding]::UTF8\nfunction Report([string]$v){{Write-Output $v}}\ntrap{{exit 0}}\n{script}"
                )
            };
            let encoded = encode_powershell_encoded_command(&wrapped);
            let cmd_line = format!(
                "{} -NoProfile -NonInteractive -EncodedCommand {encoded}",
                crate::remote_desktop::windows_session::quote_windows_arg(
                    &ps_exe.to_string_lossy()
                )
            );
            let spawn_res = spawn_in_active_user_session(&ps_exe, &cmd_line, true);
            let Ok((_proc, user_sid)) = spawn_res else {
                if let Some(ref rp) = result_path {
                    let _ = fs::remove_file(rp);
                }
                return None;
            };
            let Some(rp) = result_path else {
                return Some("ok".to_string());
            };
            if grant_path_access_to_user_sid(&rp, &user_sid).is_err() {
                let _ = fs::remove_file(&rp);
                return None;
            }
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            let mut answer = None;
            while std::time::Instant::now() < deadline {
                if let Ok(raw) = fs::read_to_string(&rp) {
                    let trimmed = decode_windows_result_text(&raw);
                    if !trimmed.is_empty() {
                        answer = Some(trimmed.to_string());
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = fs::remove_file(&rp);
            return answer;
        }

        let wrapped = format!(
            "$ErrorActionPreference='Stop'\n$utf8=[Text.Encoding]::UTF8\nfunction Report([string]$v){{Write-Output $v}}\ntrap{{Report 'failed';exit 0}}\n{script}"
        );
        let encoded = encode_powershell_encoded_command(&wrapped);
        let out = std::process::Command::new(ps_exe)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        let stdout_text = String::from_utf8_lossy(&out.stdout);
        let cleaned = decode_windows_result_text(&stdout_text);
        let word = cleaned
            .split_whitespace()
            .last()
            .unwrap_or("")
            .to_string();
        (!word.is_empty()).then_some(word)
    }

    pub struct WindowsPanelPlatform {
        exec_path: PathBuf,
        state_dir: Option<PathBuf>,
        verified_host: StdMutex<Option<VerifiedAideskLocalUi>>,
        runtime_missing_until_ms: StdMutex<u64>,
        runtime_missing_last: StdMutex<bool>,
    }

    impl WindowsPanelPlatform {
        pub fn new_with_state_dir(exec_path: PathBuf, state_dir: Option<PathBuf>) -> Self {
            Self {
                exec_path,
                state_dir,
                verified_host: StdMutex::new(None),
                runtime_missing_until_ms: StdMutex::new(0),
                runtime_missing_last: StdMutex::new(false),
            }
        }
    }

    impl PanelWindowPlatform for WindowsPanelPlatform {
        fn platform_kind(&self) -> LocalPanelPlatformKind {
            LocalPanelPlatformKind::Win32
        }

        fn native_hosts_own_instance(&self) -> bool {
            true
        }

        fn has_desktop(&self) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move { has_active_desktop_user_session() })
        }

        fn native_unavailable_reason(&self) -> Option<LocalPanelWindowReason> {
            if *self.runtime_missing_last.lock().unwrap() {
                Some(LocalPanelWindowReason::NativeRuntimeMissing)
            } else {
                None
            }
        }

        fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>> {
            let exe = self.exec_path.clone();
            let state_dir = self.state_dir.clone();
            Box::pin(async move {
                *self.runtime_missing_last.lock().unwrap() = false;
                *self.verified_host.lock().unwrap() = None;
                let now = now_epoch_ms();
                let until = *self.runtime_missing_until_ms.lock().unwrap();
                if now < until {
                    *self.runtime_missing_last.lock().unwrap() = true;
                    return None;
                }
                let Ok(verified) = verify_installed_aidesk_local_ui_for_exe(&exe) else {
                    return None;
                };
                if let Some(ref sd) = state_dir {
                    if let Some(persisted_until) = read_native_runtime_missing_until(
                        sd,
                        &verified.path,
                        verified.size,
                        verified.mtime_ms,
                        now,
                    ) {
                        *self.runtime_missing_until_ms.lock().unwrap() = persisted_until;
                        *self.runtime_missing_last.lock().unwrap() = true;
                        return None;
                    }
                }
                let p = verified.path.clone();
                *self.verified_host.lock().unwrap() = Some(verified);
                Some(p)
            })
        }

        fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>> {
            Box::pin(async move {
                LOCAL_PANEL_APP_MODE_BROWSERS_WIN32
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect()
            })
        }

        fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>> {
            Box::pin(async move {
                let title_b64 = B64_STANDARD.encode(LOCAL_PANEL_WINDOW_TITLE.as_bytes());
                let script = format!(
                    "$title=$utf8.GetString([Convert]::FromBase64String('{title_b64}'))\n\
                     $images=@('msedge','chrome','brave','{AIDESK_LOCAL_UI_EXECUTABLE_NAME}')\n\
                     $p=Get-Process | Where-Object{{$_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -eq $title -and ($images -contains $_.ProcessName.ToLowerInvariant())}} | Sort-Object Id | Select-Object -First 1\n\
                     if($p){{Report ('ok:{{0}}:{{1}}' -f $p.Id,([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds())}}else{{Report 'not_found'}}"
                );
                let out = tokio::task::spawn_blocking(move || run_windows_powershell_op(&script, true))
                    .await
                    .ok()
                    .flatten()?;
                let rest = out.strip_prefix("ok:")?;
                let (pid_s, ts_s) = rest.split_once(':')?;
                Some(WindowProcessInfo {
                    pid: pid_s.parse().ok()?,
                    started_at_ms: ts_s.parse().ok()?,
                })
            })
        }

        fn probe_pid(&self, pid: u32) -> BoxPanelFuture<'_, WindowPidProbe> {
            Box::pin(async move {
                let sys_root = std::env::var("SystemRoot")
                    .or_else(|_| std::env::var("WINDIR"))
                    .unwrap_or_else(|_| r"C:\Windows".to_string());
                let tasklist = PathBuf::from(sys_root).join("System32").join("tasklist.exe");
                let ok = tokio::task::spawn_blocking(move || {
                    let out = std::process::Command::new(tasklist)
                        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                        .creation_flags(CREATE_NO_WINDOW)
                        .output()
                        .ok()?;
                    let txt = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
                    let found = ["msedge.exe", "chrome.exe", "brave.exe", "aidesk-local-ui.exe"]
                        .iter()
                        .any(|img| txt.contains(&format!("\"{img}\",\"{pid}\"")));
                    Some(found)
                })
                .await
                .ok()
                .flatten()
                .unwrap_or(false);
                WindowPidProbe {
                    alive: ok,
                    started_at_ms: None,
                }
            })
        }

        fn focus_window(&self, window: WindowProcessInfo) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move {
                let title_b64 = B64_STANDARD.encode(LOCAL_PANEL_WINDOW_TITLE.as_bytes());
                let pid = window.pid;
                let script = format!(
                    "$src=@'\nusing System;using System.Runtime.InteropServices;using System.Text;\n\
                     public static class PanelWin{{\n\
                      public delegate bool EnumProc(IntPtr h,IntPtr l);\n\
                      [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc p,IntPtr l);\n\
                      [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);\n\
                      [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);\n\
                      [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h);\n\
                      [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h,int c);\n\
                      [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);\n\
                      [DllImport(\"user32.dll\",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);\n\
                      public static bool Focus(uint pid,string title){{\n\
                       IntPtr found=IntPtr.Zero;\n\
                       EnumWindows((h,l)=>{{\n\
                        if(!IsWindowVisible(h)) return true;\n\
                        uint owner;GetWindowThreadProcessId(h,out owner);\n\
                        var sb=new StringBuilder(256);GetWindowText(h,sb,256);\n\
                        if(owner==pid||sb.ToString()==title){{found=h;return false;}}\n\
                        return true;}},IntPtr.Zero);\n\
                       if(found==IntPtr.Zero) return false;\n\
                       if(IsIconic(found)) ShowWindow(found,9);\n\
                       return SetForegroundWindow(found);\n\
                      }}\n\
                     }}\n'@\nAdd-Type -TypeDefinition $src\n\
                     $title=$utf8.GetString([Convert]::FromBase64String('{title_b64}'))\n\
                     if([PanelWin]::Focus({pid},$title)){{Report 'ok'}}else{{Report 'not_found'}}"
                );
                tokio::task::spawn_blocking(move || run_windows_powershell_op(&script, true))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|s| s == "ok")
            })
        }

        fn launch_native(&self, path: &Path) -> BoxPanelFuture<'_, bool> {
            let path = path.to_path_buf();
            let state_dir = self.state_dir.clone();
            Box::pin(async move {
                let Some(verified) = self.verified_host.lock().unwrap().clone() else {
                    return false;
                };
                if verified.path != path {
                    return false;
                }
                let Ok((sz, mt)) = file_identity_regular(&path) else {
                    return false;
                };
                if sz != verified.size || mt != verified.mtime_ms {
                    return false;
                }
                let watch_ms = if is_service_process() {
                    LOCAL_PANEL_WINDOWS_LAUNCH_WAIT_MS
                } else {
                    LOCAL_PANEL_WINDOWS_DIRECT_WATCH_MS
                };
                let launch_path = path.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    launch_windows_user_host(
                        &launch_path,
                        watch_ms,
                        LOCAL_PANEL_WINDOWS_EXIT_RUNTIME_MISSING,
                    )
                })
                .await
                .ok()
                .and_then(Result::ok);
                match outcome {
                    Some(WindowsHostLaunchOutcome::Started) => {
                        if let Some(ref sd) = state_dir {
                            clear_native_runtime_missing(sd);
                        }
                        true
                    }
                    Some(WindowsHostLaunchOutcome::RuntimeMissing) => {
                        let until = now_epoch_ms()
                            .saturating_add(LOCAL_PANEL_WINDOWS_RUNTIME_MISSING_REMEMBER_MS);
                        *self.runtime_missing_until_ms.lock().unwrap() = until;
                        *self.runtime_missing_last.lock().unwrap() = true;
                        if let Some(ref sd) = state_dir {
                            write_native_runtime_missing_until(sd, &path, sz, mt, until);
                        }
                        false
                    }
                    _ => false,
                }
            })
        }

        fn launch_app_mode(&self, browser: &str) -> BoxPanelFuture<'_, bool> {
            let browser_b64 = B64_STANDARD.encode(browser.as_bytes());
            let args = build_local_panel_app_mode_args(Path::new("__LOCAL_PANEL_PROFILE__"), false);
            let args_json = serde_json::to_string(&args).unwrap_or_else(|_| "[]".to_string());
            let args_b64 = B64_STANDARD.encode(args_json.as_bytes());
            let env_profile = std::env::var(LOCAL_PANEL_PROFILE_DIR_ENV)
                .ok()
                .filter(|s| !s.trim().is_empty() && Path::new(s.trim()).is_absolute())
                .unwrap_or_default();
            let env_prof_b64 = B64_STANDARD.encode(env_profile.as_bytes());
            Box::pin(async move {
                let script = format!(
                    "$browser=$utf8.GetString([Convert]::FromBase64String('{browser_b64}'))\n\
                     $args=($utf8.GetString([Convert]::FromBase64String('{args_b64}'))) | ConvertFrom-Json\n\
                     $override=$utf8.GetString([Convert]::FromBase64String('{env_prof_b64}'))\n\
                     $exe=$null\n\
                     foreach($key in @(\"HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$browser\",\"HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$browser\",\"HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$browser\")){{\n\
                       if(Test-Path -LiteralPath $key){{$candidate=(Get-ItemProperty -LiteralPath $key).'(default)';if($candidate -and (Test-Path -LiteralPath $candidate)){{$exe=$candidate;break}}}}\n\
                     }}\n\
                     if(-not $exe){{Report 'not_found';exit 0}}\n\
                     $profile=if($override){{$override}}else{{Join-Path $env:LOCALAPPDATA 'IM.codes\\local-panel\\browser-profile'}}\n\
                     New-Item -ItemType Directory -Force -Path (Split-Path -Parent $profile) | Out-Null\n\
                     $line=($args | ForEach-Object{{$a=$_.Replace('__LOCAL_PANEL_PROFILE__',$profile);if($a -match '[\\s\"]'){{'\"'+$a.Replace('\"','\\\"')+'\"'}}else{{$a}}}}) -join ' '\n\
                     Start-Process -FilePath $exe -ArgumentList $line\n\
                     Report 'ok'"
                );
                tokio::task::spawn_blocking(move || run_windows_powershell_op(&script, true))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|s| s == "ok")
            })
        }

        fn open_default_browser(&self, url: &str) -> BoxPanelFuture<'_, bool> {
            let url_b64 = B64_STANDARD.encode(url.as_bytes());
            Box::pin(async move {
                let script = format!(
                    "Start-Process -FilePath ($utf8.GetString([Convert]::FromBase64String('{url_b64}')))\nReport 'ok'"
                );
                tokio::task::spawn_blocking(move || run_windows_powershell_op(&script, true))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|s| s == "ok")
            })
        }
    }
}

#[allow(dead_code)]
struct UnsupportedPanelPlatform;
impl PanelWindowPlatform for UnsupportedPanelPlatform {
    fn platform_kind(&self) -> LocalPanelPlatformKind {
        LocalPanelPlatformKind::Unsupported
    }
    fn has_desktop(&self) -> BoxPanelFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>> {
        Box::pin(async { None })
    }
    fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>> {
        Box::pin(async { Vec::new() })
    }
    fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>> {
        Box::pin(async { None })
    }
    fn probe_pid(&self, _pid: u32) -> BoxPanelFuture<'_, WindowPidProbe> {
        Box::pin(async {
            WindowPidProbe {
                alive: false,
                started_at_ms: None,
            }
        })
    }
    fn focus_window(&self, _window: WindowProcessInfo) -> BoxPanelFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn launch_native(&self, _path: &Path) -> BoxPanelFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn launch_app_mode(&self, _browser: &str) -> BoxPanelFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn open_default_browser(&self, _url: &str) -> BoxPanelFuture<'_, bool> {
        Box::pin(async { false })
    }
}

fn create_platform_adapter(
    exec_path: &Path,
    state_dir: Option<&Path>,
) -> Box<dyn PanelWindowPlatform> {
    #[cfg(target_os = "linux")]
    {
        let _ = state_dir;
        Box::new(linux_impl::LinuxPanelPlatform::new(exec_path.to_path_buf()))
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (exec_path, state_dir);
        Box::new(macos_impl::MacosPanelPlatform)
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(windows_impl::WindowsPanelPlatform::new_with_state_dir(
            exec_path.to_path_buf(),
            state_dir.map(Path::to_path_buf),
        ))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (exec_path, state_dir);
        Box::new(UnsupportedPanelPlatform)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServerOpenWindowResult {
    Opened,
    InProgress,
    Failed,
    NotRunning,
    Unsupported,
}

async fn request_server_open_window(port: u16, timeout: Duration) -> ServerOpenWindowResult {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let fut = async move {
        let mut stream = match TcpStream::connect(addr).await {
            Ok(s) => s,
            Err(_) => return ServerOpenWindowResult::NotRunning,
        };
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\n{hdr}: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            path = crate::local_panel::LOCAL_PANEL_OPEN_WINDOW_PATH,
            host = LOCAL_PANEL_HOST,
            hdr = crate::local_panel::LOCAL_PANEL_OPEN_WINDOW_HEADER,
        );
        if stream.write_all(req.as_bytes()).await.is_err() {
            return ServerOpenWindowResult::NotRunning;
        }
        let _ = stream.shutdown().await;
        let mut raw = Vec::with_capacity(1024);
        let mut buf = [0u8; 512];
        loop {
            match stream.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    raw.extend_from_slice(&buf[..n]);
                    if raw.len() >= 16 * 1024 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&raw);
        let Some(first_line) = text.lines().next() else {
            return ServerOpenWindowResult::NotRunning;
        };
        let Some(code) = first_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
        else {
            return ServerOpenWindowResult::NotRunning;
        };
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.trim())
            .unwrap_or("");
        match code {
            200..=299 => {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
                    if v.get("reason").and_then(|r| r.as_str()) == Some("in_progress") {
                        return ServerOpenWindowResult::InProgress;
                    }
                }
                ServerOpenWindowResult::Opened
            }
            404 | 501 => ServerOpenWindowResult::Unsupported,
            _ => ServerOpenWindowResult::Failed,
        }
    };
    tokio::time::timeout(timeout, fut)
        .await
        .unwrap_or(ServerOpenWindowResult::InProgress)
}

async fn open_local_panel_window_locked_with<FPanel, FPanelFut>(
    state_dir: &Path,
    platform: &dyn PanelWindowPlatform,
    panel_running: FPanel,
    lock_timeout: Duration,
    locate_timeout_ms: u64,
) -> Result<LocalPanelWindowOutcome, String>
where
    FPanel: FnOnce() -> FPanelFut,
    FPanelFut: std::future::Future<Output = bool>,
{
    let lock_dir = state_dir.to_path_buf();
    let lock_res = tokio::task::spawn_blocking(move || {
        StateDirWindowLockGuard::acquire(&lock_dir, lock_timeout)
    })
    .await
    .map_err(|e| format!("window_lock_join:{e}"))?;
    let _lock = match lock_res {
        Ok(guard) => guard,
        Err(LockAcquireError::Busy) => {
            return Ok(LocalPanelWindowOutcome {
                reason: LocalPanelWindowReason::LaunchInProgress,
                mechanism: None,
                trail: Vec::new(),
            });
        }
        Err(LockAcquireError::Unavailable(err)) => {
            return Err(err);
        }
    };
    let store = FileWindowRecordStore::new(state_dir.to_path_buf());
    Ok(open_local_panel_window_with(
        platform,
        &store,
        panel_running,
        now_epoch_ms,
        locate_timeout_ms,
    )
    .await)
}

pub async fn open_local_panel_window_for_server(
    state_dir: &Path,
) -> Result<LocalPanelWindowOutcome, String> {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("imcodes-edge"));
    let platform = create_platform_adapter(&exe, Some(state_dir));
    let outcome = open_local_panel_window_locked_with(
        state_dir,
        platform.as_ref(),
        || async { true },
        Duration::from_secs(4),
        3_000,
    )
    .await?;
    eprintln!(
        "imcodes-edge: local panel window reason={} mechanism={:?}",
        outcome.reason.as_str(),
        outcome.mechanism
    );
    if outcome.reason == LocalPanelWindowReason::LaunchFailed
        || outcome.reason == LocalPanelWindowReason::UnsupportedPlatform
    {
        Err(outcome.reason.as_str().to_string())
    } else {
        Ok(outcome)
    }
}

pub async fn open_default_desktop_browser(url: &str) -> Result<(), String> {
    if normalize_server_origin(url).is_err() {
        return Err("invalid_external_url".to_string());
    }
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("imcodes-edge"));
    let platform = create_platform_adapter(&exe, None);
    if platform.open_default_browser(url).await {
        Ok(())
    } else {
        Err("open_default_browser_failed".to_string())
    }
}

pub async fn open_local_panel_cli_with_port(
    state_dir: &Path,
    port: u16,
    lock_timeout: Duration,
) -> LocalPanelWindowOutcome {
    // Route desktop CLI launches through the running panel service's single-owner /open-window
    // endpoint first so tray/GUI clicks and desktop shortcuts share one session owner and state dir.
    let outcome = match request_server_open_window(port, Duration::from_secs(9)).await {
        ServerOpenWindowResult::Opened => LocalPanelWindowOutcome {
            reason: LocalPanelWindowReason::FocusedExisting,
            mechanism: None,
            trail: Vec::new(),
        },
        ServerOpenWindowResult::InProgress => LocalPanelWindowOutcome {
            reason: LocalPanelWindowReason::LaunchInProgress,
            mechanism: None,
            trail: Vec::new(),
        },
        ServerOpenWindowResult::Failed => LocalPanelWindowOutcome {
            reason: LocalPanelWindowReason::LaunchFailed,
            mechanism: None,
            trail: Vec::new(),
        },
        ServerOpenWindowResult::NotRunning => LocalPanelWindowOutcome {
            reason: LocalPanelWindowReason::NoPanel,
            mechanism: None,
            trail: Vec::new(),
        },
        ServerOpenWindowResult::Unsupported => {
            let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("imcodes-edge"));
            let platform = create_platform_adapter(&exe, Some(state_dir));
            match open_local_panel_window_locked_with(
                state_dir,
                platform.as_ref(),
                || probe_local_panel(port, Duration::from_millis(1_500)),
                lock_timeout,
                3_000,
            )
            .await
            {
                Ok(out) => out,
                Err(_) => LocalPanelWindowOutcome {
                    reason: LocalPanelWindowReason::LaunchFailed,
                    mechanism: None,
                    trail: Vec::new(),
                },
            }
        }
    };

    match outcome.reason {
        LocalPanelWindowReason::NoPanel => {
            eprintln!(
                "imcodes-edge: local panel is not running on {}",
                local_panel_url()
            );
        }
        LocalPanelWindowReason::NoDesktop | LocalPanelWindowReason::NoUserSession => {
            eprintln!(
                "imcodes-edge: no interactive desktop session ({}); panel reachable at {}",
                outcome.reason.as_str(),
                local_panel_url()
            );
        }
        LocalPanelWindowReason::LaunchFailed => {
            eprintln!(
                "imcodes-edge: failed to launch local panel window ({})",
                local_panel_url()
            );
        }
        _ => {}
    }
    outcome
}

pub async fn open_local_panel_cli(state_dir: &Path) -> LocalPanelWindowOutcome {
    open_local_panel_cli_with_port(state_dir, LOCAL_PANEL_PORT, Duration::from_secs(4)).await
}

// ---------------------------------------------------------------------------
// Managed Desktop Entries / Shortcuts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopEntryResult {
    Created,
    Repaired,
    Unchanged,
    Preserved,
    Unavailable,
    Failed,
}

impl DesktopEntryResult {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Repaired => "repaired",
            Self::Unchanged => "unchanged",
            Self::Preserved => "preserved",
            Self::Unavailable => "unavailable",
            Self::Failed => "failed",
        }
    }
}

pub fn desktop_exec_quote(value: &Path) -> Result<String, String> {
    let s = value.to_string_lossy();
    if s.is_empty() || s.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return Err("aidesk_desktop_entry_invalid_path".to_string());
    }
    let escaped = s
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('`', "\\`")
        .replace('$', "\\$");
    Ok(format!("\"{escaped}\""))
}

pub fn build_linux_aidesk_desktop_entry(executable_path: &Path) -> Result<String, String> {
    let quoted = desktop_exec_quote(executable_path)?;
    Ok(format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName={AIDESK_PRODUCT_NAME}\nComment={AIDESK_PRODUCT_NAME}\nExec={quoted} --open-local-panel\nIcon={LINUX_AIDESK_ICON_NAME}\nTerminal=false\nCategories=Network;RemoteAccess;\nStartupNotify=true\nStartupWMClass={LOCAL_PANEL_LINUX_WM_CLASS}\n{DESKTOP_ENTRY_MANAGED_MARKER}\n"
    ))
}

fn ensure_safe_directory(path: &Path, owner: Option<(u32, u32)>) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("aidesk_desktop_entry_parent_unsafe".to_string());
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(|err| format!("mkdir:{err}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o755));
                if let Some((uid, gid)) = owner {
                    let _ = std::os::unix::fs::chown(path, Some(uid), Some(gid));
                }
            }
            #[cfg(not(unix))]
            let _ = owner;
            Ok(())
        }
        Err(e) => Err(format!("stat:{e}")),
    }
}

fn ensure_owned_dir_chain(
    base: &Path,
    parts: &[&str],
    owner: Option<(u32, u32)>,
) -> Result<PathBuf, String> {
    let mut cur = base.to_path_buf();
    for part in parts {
        cur.push(part);
        ensure_safe_directory(&cur, owner)?;
    }
    Ok(cur)
}

fn write_managed_file_with_owner(
    path: &Path,
    bytes: &[u8],
    owner: Option<(u32, u32)>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "missing_parent".to_string())?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("tmp"),
        Uuid::new_v4()
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("write_tmp:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o644));
        if let Some((uid, gid)) = owner {
            let _ = std::os::unix::fs::chown(&tmp, Some(uid), Some(gid));
        }
    }
    #[cfg(not(unix))]
    let _ = owner;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename:{e}")
    })
}

pub fn is_managed_linux_desktop_entry(content: &str) -> bool {
    let mut in_desktop_entry = false;
    for raw_line in content.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_desktop_entry = line == "[Desktop Entry]";
            continue;
        }
        if in_desktop_entry && line == DESKTOP_ENTRY_MANAGED_MARKER {
            return true;
        }
    }
    false
}

pub fn ensure_linux_aidesk_desktop_entry_in<FDb>(
    home: &Path,
    owner: Option<(u32, u32)>,
    executable_path: &Path,
    has_graphical_session: bool,
    run_update_db: FDb,
) -> Result<DesktopEntryResult, String>
where
    FDb: FnOnce(&Path),
{
    if !has_graphical_session {
        return Ok(DesktopEntryResult::Unavailable);
    }

    // Best-effort hicolor PNG icons
    for (size_dir, bytes) in [
        ("48x48", AIDESK_PNG_48_BYTES),
        ("256x256", AIDESK_PNG_256_BYTES),
    ] {
        if let Ok(dir) = ensure_owned_dir_chain(
            home,
            &[".local", "share", "icons", "hicolor", size_dir, "apps"],
            owner,
        ) {
            let icon_path = dir.join(format!("{LINUX_AIDESK_ICON_NAME}.png"));
            if !is_symlink_path(&icon_path) {
                let needs_write = match fs::symlink_metadata(&icon_path) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                    Ok(meta) if meta.is_file() => {
                        fs::read(&icon_path).map(|cur| cur != bytes).unwrap_or(false)
                    }
                    _ => false,
                };
                if needs_write {
                    let _ = write_managed_file_with_owner(&icon_path, bytes, owner);
                }
            }
        }
    }

    let apps_dir = ensure_owned_dir_chain(home, &[".local", "share", "applications"], owner)?;
    let entry_path = apps_dir.join(AIDESK_LINUX_DESKTOP_FILE_NAME);

    let entry_existed = match fs::symlink_metadata(&entry_path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("stat_desktop_entry:{e}")),
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Ok(DesktopEntryResult::Preserved);
            }
            true
        }
    };

    let wanted = build_linux_aidesk_desktop_entry(executable_path)?;
    if entry_existed {
        let cur = match fs::read_to_string(&entry_path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                // Non-UTF8 user-authored file already exists: preserve untouched.
                return Ok(DesktopEntryResult::Preserved);
            }
            Err(e) => return Err(format!("read_desktop_entry:{e}")),
        };
        if !is_managed_linux_desktop_entry(&cur) {
            return Ok(DesktopEntryResult::Preserved);
        }
        if cur == wanted {
            return Ok(DesktopEntryResult::Unchanged);
        }
    }

    write_managed_file_with_owner(&entry_path, wanted.as_bytes(), owner)?;
    run_update_db(&apps_dir);
    Ok(if !entry_existed {
        DesktopEntryResult::Created
    } else {
        DesktopEntryResult::Repaired
    })
}

pub fn windows_managed_shortcut_description() -> String {
    format!("{AIDESK_PRODUCT_NAME} \u{2014} managed by IM.codes")
}

pub fn build_windows_aidesk_shortcut_script(
    executable_path: &Path,
    result_path: Option<&Path>,
    staged_icon_path: Option<&Path>,
) -> String {
    let target64 = B64_STANDARD.encode(executable_path.to_string_lossy().as_bytes());
    let name64 = B64_STANDARD.encode(AIDESK_WINDOWS_SHORTCUT_FILE_NAME.as_bytes());
    let desc64 = B64_STANDARD.encode(windows_managed_shortcut_description().as_bytes());
    let res64 = B64_STANDARD.encode(
        result_path
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default()
            .as_bytes(),
    );
    let icon64 = B64_STANDARD.encode(
        staged_icon_path
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default()
            .as_bytes(),
    );
    format!(
        "$ErrorActionPreference='Stop'\n\
         $utf8=[Text.Encoding]::UTF8\n\
         $utf8NoBom=New-Object System.Text.UTF8Encoding $false\n\
         $target=$utf8.GetString([Convert]::FromBase64String('{target64}'))\n\
         $name=$utf8.GetString([Convert]::FromBase64String('{name64}'))\n\
         $description=$utf8.GetString([Convert]::FromBase64String('{desc64}'))\n\
         $resultPath=$utf8.GetString([Convert]::FromBase64String('{res64}'))\n\
         $stagedIcon=$utf8.GetString([Convert]::FromBase64String('{icon64}'))\n\
         function Report([string]$value){{if($resultPath){{[IO.File]::WriteAllText($resultPath,$value,$utf8NoBom)}}else{{Write-Output $value}}}}\n\
         trap{{Report 'failed';exit 0}}\n\
         $targetDir=[IO.Path]::GetDirectoryName($target)\n\
         $siblingIco=if($targetDir){{[IO.Path]::Combine($targetDir,'aidesk.ico')}}else{{''}}\n\
         $iconLocation=$target+',0'\n\
         if($siblingIco -and (Test-Path -LiteralPath $siblingIco -PathType Leaf)){{\n\
           $iconLocation=$siblingIco+',0'\n\
         }}elseif($stagedIcon -and (Test-Path -LiteralPath $stagedIcon -PathType Leaf)){{\n\
           try{{\n\
             $icoDir=[IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'),'IM.codes')\n\
             New-Item -ItemType Directory -Force -Path $icoDir|Out-Null\n\
             $userIco=[IO.Path]::Combine($icoDir,'aidesk.ico')\n\
             $icoBytes=[IO.File]::ReadAllBytes($stagedIcon)\n\
             [IO.File]::WriteAllBytes($userIco,$icoBytes)\n\
             $iconLocation=$userIco+',0'\n\
           }}catch{{}}\n\
         }}\n\
         $roots=@([Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('DesktopDirectory')) | Where-Object{{$_}} | Select-Object -Unique\n\
         $shell=New-Object -ComObject WScript.Shell\n\
         $statuses=@()\n\
         foreach($rootDir in $roots){{\n\
           New-Item -ItemType Directory -Force -Path $rootDir|Out-Null\n\
           $path=[IO.Path]::Combine($rootDir,$name)\n\
           $rootStatus='created'\n\
           if(Test-Path -LiteralPath $path){{\n\
             $old=$null\n\
             try{{$old=$shell.CreateShortcut($path)}}catch{{$old=$null}}\n\
             if(-not $old -or $old.Description -ne $description){{$statuses+='preserved';continue}}\n\
             if($old.TargetPath -eq $target -and $old.Arguments -eq '--open-local-panel' -and $old.Description -eq $description -and $old.IconLocation -eq $iconLocation){{$statuses+='unchanged';continue}}\n\
             $rootStatus='repaired'\n\
           }}\n\
           $shortcut=$shell.CreateShortcut($path)\n\
           $shortcut.TargetPath=$target\n\
           $shortcut.Arguments='--open-local-panel'\n\
           $shortcut.WorkingDirectory=$targetDir\n\
           $shortcut.IconLocation=$iconLocation\n\
           $shortcut.Description=$description\n\
           $shortcut.Save()\n\
           $statuses+=$rootStatus\n\
         }}\n\
         $overall='preserved'\n\
         if($statuses -contains 'repaired'){{$overall='repaired'}}elseif($statuses -contains 'created'){{$overall='created'}}elseif($statuses -contains 'unchanged'){{$overall='unchanged'}}\n\
         Report $overall"
    )
}

#[cfg(target_os = "macos")]
pub fn ensure_macos_aidesk_application_entry(
    home: &Path,
    owner: Option<(u32, u32)>,
    signed_app_path: &Path,
) -> Result<DesktopEntryResult, String> {
    let Ok(src_meta) = fs::symlink_metadata(signed_app_path) else {
        return Ok(DesktopEntryResult::Unavailable);
    };
    if src_meta.file_type().is_symlink() || !src_meta.is_dir() {
        return Ok(DesktopEntryResult::Unavailable);
    }
    let applications = home.join("Applications");
    ensure_safe_directory(&applications, owner)?;
    let entry = applications.join(AIDESK_MACOS_APP_NAME);
    if let Ok(meta) = fs::symlink_metadata(&entry) {
        if !meta.file_type().is_symlink() {
            return Ok(DesktopEntryResult::Preserved);
        }
        let target = fs::read_link(&entry).map_err(|e| format!("readlink:{e}"))?;
        let abs_target = if target.is_absolute() {
            target
        } else {
            applications.join(target)
        };
        let canon_src =
            fs::canonicalize(signed_app_path).unwrap_or_else(|_| signed_app_path.to_path_buf());
        let canon_tgt = fs::canonicalize(&abs_target).unwrap_or(abs_target);
        return Ok(if canon_tgt == canon_src {
            DesktopEntryResult::Unchanged
        } else {
            DesktopEntryResult::Preserved
        });
    }
    std::os::unix::fs::symlink(signed_app_path, &entry)
        .map_err(|e| format!("symlink:{e}"))?;
    if let Some((uid, gid)) = owner {
        let _ = std::os::unix::fs::lchown(&entry, Some(uid), Some(gid));
    }
    Ok(DesktopEntryResult::Created)
}

pub async fn ensure_desktop_entry(executable_path: &Path) -> DesktopEntryResult {
    #[cfg(target_os = "linux")]
    {
        use crate::remote_desktop::ipc::{accessible_x11_display_numbers, X11_SOCKET_DIR};

        let is_root = crate::config::is_effective_root();
        let desktop_user = linux_impl::LinuxPanelPlatform::resolve_desktop_user();
        if is_root && desktop_user.is_none() {
            return DesktopEntryResult::Unavailable;
        }
        let accessible = accessible_x11_display_numbers(Path::new(X11_SOCKET_DIR)).await;
        if linux_impl::LinuxPanelPlatform::resolve_session_env(desktop_user.as_ref(), &accessible)
            .is_none()
        {
            return DesktopEntryResult::Unavailable;
        }
        let (home, owner) = if let Some(u) = desktop_user {
            (PathBuf::from(u.home), Some((u.uid, u.gid)))
        } else {
            let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
                return DesktopEntryResult::Unavailable;
            };
            (home, None)
        };
        let exe = executable_path.to_path_buf();
        ensure_linux_aidesk_desktop_entry_in(&home, owner, &exe, true, |apps_dir| {
            if Path::new("/usr/bin/update-desktop-database").is_file() {
                let _ = std::process::Command::new("/usr/bin/update-desktop-database")
                    .arg(apps_dir)
                    .status();
            }
        })
        .unwrap_or(DesktopEntryResult::Failed)
    }

    #[cfg(target_os = "macos")]
    {
        use crate::remote_desktop::ipc::{
            resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
            MACOS_AIDESK_RESPONSIBLE_APP_PATH,
        };
        use std::os::unix::fs::MetadataExt;
        let _ = executable_path;
        let (home, owner) = if crate::config::is_effective_root() {
            let runner = RealMacosSystemCommandRunner;
            let console_uid = fs::metadata("/dev/console").ok().map(|m| m.uid());
            let Ok(u) = resolve_macos_aqua_user_session_with(console_uid, &runner).await else {
                return DesktopEntryResult::Unavailable;
            };
            (PathBuf::from(u.home), Some((u.uid, u.gid)))
        } else {
            let Some(h) = std::env::var_os("HOME").map(PathBuf::from) else {
                return DesktopEntryResult::Unavailable;
            };
            (h, None)
        };
        ensure_macos_aidesk_application_entry(
            &home,
            owner,
            Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH),
        )
        .unwrap_or(DesktopEntryResult::Failed)
    }

    #[cfg(target_os = "windows")]
    {
        use crate::remote_desktop::windows_session::{
            has_active_desktop_user_session, is_service_process,
        };
        if !has_active_desktop_user_session() {
            return DesktopEntryResult::Unavailable;
        }
        // Best-effort sibling aidesk.ico next to executable_path
        if let Some(dir) = executable_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            let sibling_ico = dir.join("aidesk.ico");
            if !is_symlink_path(&sibling_ico) {
                let needs = fs::read(&sibling_ico)
                    .map(|b| b != AIDESK_ICO_BYTES)
                    .unwrap_or(true);
                if needs {
                    let _ = atomic_write_bytes(&sibling_ico, AIDESK_ICO_BYTES, false);
                }
            }
        }
        let exe = executable_path.to_path_buf();
        let res = tokio::task::spawn_blocking(move || {
            let mut staged_ico: Option<PathBuf> = None;
            let has_sibling = exe
                .parent()
                .is_some_and(|d| d.join("aidesk.ico").is_file());
            if !has_sibling {
                let tmp_ico = std::env::temp_dir().join(format!("aidesk-icon-{}.ico", Uuid::new_v4()));
                if fs::write(&tmp_ico, AIDESK_ICO_BYTES).is_ok() {
                    staged_ico = Some(tmp_ico);
                }
            }
            let result_word = if is_service_process() {
                let rp = std::env::temp_dir()
                    .join(format!("aidesk-shortcut-{}.result", Uuid::new_v4()));
                let _ = fs::write(&rp, b"");
                let script = build_windows_aidesk_shortcut_script(
                    &exe,
                    Some(&rp),
                    staged_ico.as_deref(),
                );
                let ps_exe = windows_impl::windows_powershell_exe();
                let encoded = windows_impl::encode_powershell_encoded_command(&script);
                let cmd_line = format!(
                    "{} -NoProfile -NonInteractive -EncodedCommand {encoded}",
                    crate::remote_desktop::windows_session::quote_windows_arg(
                        &ps_exe.to_string_lossy()
                    )
                );
                let mut answer = None;
                if let Ok((_proc, user_sid)) =
                    crate::remote_desktop::windows_session::spawn_in_active_user_session(
                        &ps_exe, &cmd_line, true,
                    )
                {
                    let mut access_ok =
                        crate::remote_desktop::windows_session::grant_path_access_to_user_sid(
                            &rp, &user_sid,
                        )
                        .is_ok();
                    if let Some(ref ico) = staged_ico {
                        if crate::remote_desktop::windows_session::grant_path_access_to_user_sid(
                            ico, &user_sid,
                        )
                        .is_err()
                        {
                            access_ok = false;
                        }
                    }
                    if access_ok {
                        let deadline = std::time::Instant::now() + Duration::from_secs(15);
                        while std::time::Instant::now() < deadline {
                            if let Ok(raw) = fs::read_to_string(&rp) {
                                let w = decode_windows_result_text(&raw);
                                if !w.is_empty() {
                                    answer = Some(w.to_string());
                                    break;
                                }
                            }
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                }
                let _ = fs::remove_file(&rp);
                answer
            } else {
                let script =
                    build_windows_aidesk_shortcut_script(&exe, None, staged_ico.as_deref());
                windows_impl::run_windows_powershell_op(&script, false)
            };
            if let Some(ref ico) = staged_ico {
                let _ = fs::remove_file(ico);
            }
            match result_word.as_deref() {
                Some("created") => DesktopEntryResult::Created,
                Some("repaired") => DesktopEntryResult::Repaired,
                Some("unchanged") => DesktopEntryResult::Unchanged,
                Some("preserved") => DesktopEntryResult::Preserved,
                _ => DesktopEntryResult::Failed,
            }
        })
        .await
        .unwrap_or(DesktopEntryResult::Failed);
        res
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = executable_path;
        DesktopEntryResult::Unavailable
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::{AtomicUsize, Ordering}, Mutex};
    use tokio::net::TcpListener;

    struct DummyAuthVerifier {
        allow: bool,
    }
    impl WindowsAuthenticodeVerifier for DummyAuthVerifier {
        fn verify(&self, _path: &Path, _expected_signer_sha256: &str) -> Result<(), String> {
            if self.allow {
                Ok(())
            } else {
                Err("authenticode_signer_rejected".to_string())
            }
        }
    }

    struct MemWindowStore {
        data: Mutex<Option<String>>,
    }
    impl MemWindowStore {
        fn new() -> Self {
            Self {
                data: Mutex::new(None),
            }
        }
    }
    impl LocalPanelWindowStore for MemWindowStore {
        fn read(&self) -> Option<String> {
            self.data.lock().unwrap().clone()
        }
        fn write(&self, value: &str) {
            *self.data.lock().unwrap() = Some(value.to_string());
        }
        fn clear(&self) {
            *self.data.lock().unwrap() = None;
        }
    }

    struct MockPlatform {
        kind: LocalPanelPlatformKind,
        desktop: bool,
        native_path: Option<PathBuf>,
        native_own_instance: bool,
        native_unavailable: Option<LocalPanelWindowReason>,
        browsers: Vec<String>,
        existing: Mutex<Option<WindowProcessInfo>>,
        probe_alive: bool,
        can_focus: bool,
        focus_ok: bool,
        native_launch_ok: bool,
        app_launch_ok: bool,
        default_browser_ok: bool,
        native_calls: AtomicUsize,
        app_calls: AtomicUsize,
        default_calls: AtomicUsize,
        focus_calls: AtomicUsize,
    }

    impl Default for MockPlatform {
        fn default() -> Self {
            Self {
                kind: LocalPanelPlatformKind::Linux,
                desktop: true,
                native_path: None,
                native_own_instance: false,
                native_unavailable: None,
                browsers: vec!["/usr/bin/chromium".to_string()],
                existing: Mutex::new(None),
                probe_alive: true,
                can_focus: true,
                focus_ok: true,
                native_launch_ok: false,
                app_launch_ok: true,
                default_browser_ok: true,
                native_calls: AtomicUsize::new(0),
                app_calls: AtomicUsize::new(0),
                default_calls: AtomicUsize::new(0),
                focus_calls: AtomicUsize::new(0),
            }
        }
    }

    impl PanelWindowPlatform for MockPlatform {
        fn platform_kind(&self) -> LocalPanelPlatformKind {
            self.kind
        }
        fn can_focus(&self) -> bool {
            self.can_focus
        }
        fn native_hosts_own_instance(&self) -> bool {
            self.native_own_instance
        }
        fn has_desktop(&self) -> BoxPanelFuture<'_, bool> {
            Box::pin(async move { self.desktop })
        }
        fn native_ui_path(&self) -> BoxPanelFuture<'_, Option<PathBuf>> {
            let p = self.native_path.clone();
            Box::pin(async move { p })
        }
        fn native_unavailable_reason(&self) -> Option<LocalPanelWindowReason> {
            self.native_unavailable
        }
        fn find_app_mode_browsers(&self) -> BoxPanelFuture<'_, Vec<String>> {
            let b = self.browsers.clone();
            Box::pin(async move { b })
        }
        fn find_window_process(&self) -> BoxPanelFuture<'_, Option<WindowProcessInfo>> {
            let e = *self.existing.lock().unwrap();
            Box::pin(async move { e })
        }
        fn probe_pid(&self, _pid: u32) -> BoxPanelFuture<'_, WindowPidProbe> {
            Box::pin(async move {
                WindowPidProbe {
                    alive: self.probe_alive,
                    started_at_ms: self.existing.lock().unwrap().map(|w| w.started_at_ms),
                }
            })
        }
        fn focus_window(&self, _window: WindowProcessInfo) -> BoxPanelFuture<'_, bool> {
            self.focus_calls.fetch_add(1, Ordering::AcqRel);
            Box::pin(async move { self.focus_ok })
        }
        fn launch_native(&self, _path: &Path) -> BoxPanelFuture<'_, bool> {
            self.native_calls.fetch_add(1, Ordering::AcqRel);
            Box::pin(async move { self.native_launch_ok })
        }
        fn launch_app_mode(&self, _browser: &str) -> BoxPanelFuture<'_, bool> {
            self.app_calls.fetch_add(1, Ordering::AcqRel);
            if self.app_launch_ok {
                *self.existing.lock().unwrap() = Some(WindowProcessInfo {
                    pid: 4242,
                    started_at_ms: 100_000,
                });
            }
            Box::pin(async move { self.app_launch_ok })
        }
        fn open_default_browser(&self, _url: &str) -> BoxPanelFuture<'_, bool> {
            self.default_calls.fetch_add(1, Ordering::AcqRel);
            Box::pin(async move { self.default_browser_ok })
        }
    }

    #[test]
    fn manifest_validation_rejects_malformed_wrong_target_and_missing_win_signer() {
        let valid_sha = "a".repeat(64);
        let valid_signer = "b".repeat(64);
        let valid_win = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "0.1.2-rc.1",
            "size": 1024,
            "sha256": valid_sha,
            "signerSha256": valid_signer,
        });
        let m = parse_and_validate_aidesk_local_ui_manifest(
            valid_win.to_string().as_bytes(),
            "win32",
            "x64",
        )
        .unwrap();
        assert_eq!(m.artifact, "aidesk-local-ui.exe");

        // Missing signerSha256 on Windows fails closed
        let mut missing_signer = valid_win.clone();
        missing_signer.as_object_mut().unwrap().remove("signerSha256");
        assert!(parse_and_validate_aidesk_local_ui_manifest(
            missing_signer.to_string().as_bytes(),
            "win32",
            "x64",
        )
        .is_err());

        // Unknown extra key fails closed
        let mut extra_key = valid_win.clone();
        extra_key
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), "bad".into());
        assert!(parse_and_validate_aidesk_local_ui_manifest(
            extra_key.to_string().as_bytes(),
            "win32",
            "x64",
        )
        .is_err());

        // Bad sha256 or oversize fails closed
        let mut bad_sha = valid_win.clone();
        bad_sha["sha256"] = serde_json::json!("not_hex");
        assert!(parse_and_validate_aidesk_local_ui_manifest(
            bad_sha.to_string().as_bytes(),
            "win32",
            "x64",
        )
        .is_err());

        let mut huge = valid_win;
        huge["size"] = serde_json::json!(AIDESK_LOCAL_UI_MAX_BYTES + 1);
        assert!(parse_and_validate_aidesk_local_ui_manifest(
            huge.to_string().as_bytes(),
            "win32",
            "x64",
        )
        .is_err());
    }

    #[test]
    fn sidecar_verification_rejects_bad_sha256_bad_signer_and_uses_cache_only_on_exact_match() {
        let dir = std::env::temp_dir().join(format!("imcodes_ui_verify_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("aidesk-local-ui.exe");
        let manifest_path = dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME);
        let payload = b"signed-pe-mock-binary";
        fs::write(&exe, payload).unwrap();
        let sha = _sha256_hex(payload);
        let signer = "c".repeat(64);
        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "1.0.0",
            "size": payload.len(),
            "sha256": sha,
            "signerSha256": signer,
        });
        fs::write(&manifest_path, manifest.to_string().as_bytes()).unwrap();

        // 1. Bad Authenticode fails closed
        let bad_auth = DummyAuthVerifier { allow: false };
        assert!(verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &bad_auth,
            |_| true,
            1_000_000,
        )
        .is_err());

        // 2. Wrong pin rejects even valid Authenticode
        let good_auth = DummyAuthVerifier { allow: true };
        let wrong_pin = "d".repeat(64);
        assert!(verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&wrong_pin),
            &good_auth,
            |_| true,
            1_000_000,
        )
        .is_err());

        // 3. Matching signer + sha256 passes full verification and creates cache record
        let v1 = verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &good_auth,
            |_| true,
            1_000_000,
        )
        .unwrap();
        assert_eq!(v1.source, VerifySource::Full);
        assert!(dir.join(AIDESK_LOCAL_UI_VERIFIED_FILENAME).is_file());

        // 4. Subsequent check uses cached record
        let v2 = verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &good_auth,
            |_| true,
            1_001_000,
        )
        .unwrap();
        assert_eq!(v2.source, VerifySource::Record);

        // 5. Tampered binary fails closed even with cache present (bump mtime deterministically
        // so cache never sees the identical sub-millisecond write timestamp, and test size mismatch).
        let tampered_same_len = b"tampered-mock-binary!";
        assert_eq!(tampered_same_len.len(), payload.len());
        fs::write(&exe, tampered_same_len).unwrap();
        let bumped_mtime = UNIX_EPOCH + Duration::from_millis(v1.mtime_ms.saturating_add(2_000));
        fs::OpenOptions::new()
            .write(true)
            .open(&exe)
            .unwrap()
            .set_modified(bumped_mtime)
            .unwrap();
        assert!(verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &good_auth,
            |_| true,
            1_002_000,
        )
        .is_err());

        fs::write(&exe, b"tampered-longer-binary").unwrap();
        assert!(verify_aidesk_local_ui_dir_with_protection(
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &good_auth,
            |_| true,
            1_003_000,
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sidecar_refresh_downloads_via_r2_redirect_with_origin_fallback_and_rejects_downgrade() {
        let dir = std::env::temp_dir().join(format!("imcodes_sidecar_dl_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe_bytes = b"fake-windows-aidesk-ui-binary".to_vec();
        let exe_sha = _sha256_hex(&exe_bytes);
        let signer = "e".repeat(64);
        let manifest_bytes = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "1.2.0",
            "size": exe_bytes.len(),
            "sha256": exe_sha,
            "signerSha256": signer,
        })
        .to_string()
        .into_bytes();
        let notices_bytes = b"WebView2 third-party notice\n".to_vec();

        let cdn_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_addr = cdn_listener.local_addr().unwrap();
        let exe_for_cdn = exe_bytes.clone();
        let cdn_task = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut sock, _)) = cdn_listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let req = String::from_utf8_lossy(&buf);
                // R2 hop must NOT receive Authorization header
                assert!(!req.to_ascii_lowercase().contains("authorization:"));
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    exe_for_cdn.len()
                )
                .into_bytes();
                resp.extend_from_slice(&exe_for_cdn);
                let _ = sock.write_all(&resp).await;
            }
        });

        let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        let manifest_sha = _sha256_hex(&manifest_bytes);
        let notices_sha = _sha256_hex(&notices_bytes);
        let m_bytes = manifest_bytes.clone();
        let n_bytes = notices_bytes.clone();
        let e_sha = exe_sha.clone();
        let e_len = exe_bytes.len();
        let origin_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = origin_listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                if first.contains("asset=aidesk-local-ui-manifest") {
                    let mut resp = format!(
                        "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {manifest_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: {AIDESK_LOCAL_UI_MANIFEST_FILENAME}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        m_bytes.len(),
                        m_bytes.len()
                    )
                    .into_bytes();
                    resp.extend_from_slice(&m_bytes);
                    let _ = sock.write_all(&resp).await;
                } else if first.contains("asset=aidesk-local-ui-notices") {
                    let mut resp = format!(
                        "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {notices_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: {AIDESK_LOCAL_UI_NOTICES_FILENAME}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        n_bytes.len(),
                        n_bytes.len()
                    )
                    .into_bytes();
                    resp.extend_from_slice(&n_bytes);
                    let _ = sock.write_all(&resp).await;
                } else if first.contains("asset=aidesk-local-ui") {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/aidesk-local-ui.exe\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {e_sha}\r\nx-imcodes-node-artifact-size-bytes: {e_len}\r\nx-imcodes-node-artifact-filename: aidesk-local-ui.exe\r\nConnection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{origin_addr}"),
            node_id: Some("1234567890".into()),
            token: "secret_tok".into(),
            install_id: "inst_1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let auth = DummyAuthVerifier { allow: true };
        let res = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert_eq!(res.reason, AideskLocalUiRefreshReason::Updated);
        assert!(res.updated);
        assert_eq!(res.target_version.as_deref(), Some("1.2.0"));
        let final_dir = aidesk_local_ui_dir(&dir, "win32", "x64");
        assert!(final_dir.join("aidesk-local-ui.exe").is_file());
        assert!(final_dir.join(AIDESK_LOCAL_UI_NOTICES_FILENAME).is_file());
        assert!(final_dir.join(AIDESK_LOCAL_UI_VERIFIED_FILENAME).is_file());

        // Second run with same hash -> Current without re-downloading
        let res2 = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert_eq!(res2.reason, AideskLocalUiRefreshReason::Current);
        assert!(!res2.updated);

        // Downgrade rejection: simulate installed v2.0.0 vs server 1.2.0
        let higher_manifest = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "2.0.0",
            "size": exe_bytes.len(),
            "sha256": "f".repeat(64),
            "signerSha256": signer,
        });
        fs::write(
            final_dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME),
            higher_manifest.to_string().as_bytes(),
        )
        .unwrap();
        let res3 = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert_eq!(res3.reason, AideskLocalUiRefreshReason::DowngradeRejected);
        assert!(!res3.updated);

        origin_task.abort();
        cdn_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_mode_args_never_emit_forbidden_warning_bar_flags_and_isolate_profile() {
        let profile = PathBuf::from("/tmp/isolated-local-panel-profile");
        for is_linux in [false, true] {
            let args = build_local_panel_app_mode_args(&profile, is_linux);
            assert!(args.iter().any(|a| a == "--app=http://127.0.0.1:43751/"));
            assert!(args
                .iter()
                .any(|a| a == "--user-data-dir=/tmp/isolated-local-panel-profile"));
            assert!(args
                .iter()
                .any(|a| a == "--proxy-server=http://127.0.0.1:1"));
            if is_linux {
                assert!(args.iter().any(|a| a == "--class=aidesk"));
                assert!(args.iter().any(|a| a == "--name=aidesk"));
            } else {
                assert!(!args.iter().any(|a| a.starts_with("--class=")));
            }
            for forbidden in LOCAL_PANEL_WARNING_BAR_FLAGS {
                assert!(
                    !args
                        .iter()
                        .any(|a| a == forbidden || a.starts_with(&format!("{forbidden}="))),
                    "forbidden Chromium flag emitted: {forbidden}"
                );
            }
        }
    }

    #[tokio::test]
    async fn single_instance_focus_headless_guard_and_fallback_chain() {
        // 1. Headless Linux skips GUI launch completely
        let store = MemWindowStore::new();
        let headless = MockPlatform {
            kind: LocalPanelPlatformKind::Linux,
            desktop: false,
            ..Default::default()
        };
        let out = open_local_panel_window_with(
            &headless,
            &store,
            || async { true },
            || 1_000_000,
            200,
        )
        .await;
        assert_eq!(out.reason, LocalPanelWindowReason::NoDesktop);
        assert_eq!(headless.app_calls.load(Ordering::Acquire), 0);
        assert_eq!(headless.default_calls.load(Ordering::Acquire), 0);

        // 2. Panel not running -> NoPanel
        let with_desktop = MockPlatform::default();
        let out_no_panel = open_local_panel_window_with(
            &with_desktop,
            &store,
            || async { false },
            || 1_000_000,
            200,
        )
        .await;
        assert_eq!(out_no_panel.reason, LocalPanelWindowReason::NoPanel);

        // 3. First open launches app_mode and records single-instance PID; second open focuses existing
        let out_open = open_local_panel_window_with(
            &with_desktop,
            &store,
            || async { true },
            || 1_000_000,
            200,
        )
        .await;
        assert_eq!(out_open.reason, LocalPanelWindowReason::OpenedAppMode);
        assert_eq!(out_open.trail, vec![LocalPanelWindowReason::NativeUiMissing]);
        assert!(store.read().unwrap().contains("4242"));

        let out_focus = open_local_panel_window_with(
            &with_desktop,
            &store,
            || async { true },
            || 1_000_100,
            200,
        )
        .await;
        assert_eq!(out_focus.reason, LocalPanelWindowReason::FocusedExisting);
        assert_eq!(with_desktop.app_calls.load(Ordering::Acquire), 1);
        assert_eq!(with_desktop.focus_calls.load(Ordering::Acquire), 1);

        // 4. Native runtime missing falls back cleanly to app_mode with trail reason
        let win_store = MemWindowStore::new();
        let win_plat = MockPlatform {
            kind: LocalPanelPlatformKind::Win32,
            native_path: None,
            native_unavailable: Some(LocalPanelWindowReason::NativeRuntimeMissing),
            ..Default::default()
        };
        let out_rt = open_local_panel_window_with(
            &win_plat,
            &win_store,
            || async { true },
            || 1_000_000,
            200,
        )
        .await;
        assert_eq!(out_rt.reason, LocalPanelWindowReason::OpenedAppMode);
        assert_eq!(out_rt.trail, vec![LocalPanelWindowReason::NativeRuntimeMissing]);
    }

    #[test]
    fn managed_desktop_entry_and_windows_shortcut_respect_user_files() {
        let dir = std::env::temp_dir().join(format!("imcodes_desktop_entry_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe = PathBuf::from("/opt/imcodes/imcodes-edge");

        // Headless -> Unavailable, creates zero files
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, false, |_| {}).unwrap(),
            DesktopEntryResult::Unavailable
        );
        assert!(!dir.join(".local").exists());

        // Graphical session -> Created with hicolor PNGs & X-IMCodes-Managed=true
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
            DesktopEntryResult::Created
        );
        let desktop_file = dir
            .join(".local/share/applications")
            .join(AIDESK_LINUX_DESKTOP_FILE_NAME);
        let content = fs::read_to_string(&desktop_file).unwrap();
        assert!(content.contains("--open-local-panel"));
        assert!(content.contains(DESKTOP_ENTRY_MANAGED_MARKER));
        assert!(content.contains("StartupWMClass=aidesk"));
        assert!(dir
            .join(".local/share/icons/hicolor/48x48/apps/aidesk.png")
            .is_file());
        assert!(dir
            .join(".local/share/icons/hicolor/256x256/apps/aidesk.png")
            .is_file());

        // Re-run -> Unchanged
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
            DesktopEntryResult::Unchanged
        );

        // User-authored desktop entry (no X-IMCodes-Managed=true) is Preserved
        fs::write(&desktop_file, "[Desktop Entry]\nName=Custom\n").unwrap();
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
            DesktopEntryResult::Preserved
        );
        assert_eq!(
            fs::read_to_string(&desktop_file).unwrap(),
            "[Desktop Entry]\nName=Custom\n"
        );

        // Windows shortcut script checks description and --open-local-panel
        let win_script = build_windows_aidesk_shortcut_script(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Some(Path::new(r"C:\Temp\out.result")),
            None,
        );
        assert!(win_script.contains("GetFolderPath('Programs')"));
        assert!(win_script.contains("--open-local-panel"));
        assert!(win_script.contains("preserved"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_plist_open_args_and_settings_panes_match_contract() {
        let dir = std::env::temp_dir().join(format!("imcodes_mac_plist_{}", Uuid::new_v4()));
        let app = dir.join(AIDESK_MACOS_APP_NAME);
        fs::create_dir_all(app.join("Contents")).unwrap();
        let plist = app.join("Contents/Info.plist");
        fs::write(&plist, "stub").unwrap();

        let matched = check_macos_panel_host_app_with(
            &app,
            |p| p.is_file(),
            |_| Some("true\n".to_string()),
        );
        assert_eq!(matched.as_deref(), Some(app.as_path()));

        let not_matched = check_macos_panel_host_app_with(
            &app,
            |p| p.is_file(),
            |_| Some("false\n".to_string()),
        );
        assert!(not_matched.is_none());

        let args = build_macos_panel_host_open_args(&app);
        assert_eq!(
            args,
            vec![
                "-a",
                &app.to_string_lossy(),
                "--args",
                "--aidesk-background",
                "--aidesk-open-panel"
            ]
        );

        assert_eq!(
            macos_privacy_pane_url(SettingsPane::ScreenRecording),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
        assert_eq!(
            macos_privacy_pane_url(SettingsPane::Accessibility),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            macos_privacy_pane_url(SettingsPane::FullDiskAccess),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_local_panel_detects_live_and_dead_port() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        assert!(probe_local_panel(port, Duration::from_secs(1)).await);
        srv.abort();

        // Bind then drop immediately to get a guaranteed closed port
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);
        assert!(!probe_local_panel(closed_port, Duration::from_millis(250)).await);
    }

    #[test]
    fn resolve_browser_profile_dir_respects_override_and_isolates_from_user_profile() {
        let overridden = resolve_browser_profile_dir(
            Some("/tmp/scoped-edge-browser-profile"),
            Some(Path::new("/home/alice")),
            false,
        );
        assert_eq!(
            overridden,
            Some(PathBuf::from("/tmp/scoped-edge-browser-profile"))
        );

        let posix_default =
            resolve_browser_profile_dir(Some("relative-ignored"), Some(Path::new("/home/alice")), false);
        assert_eq!(
            posix_default,
            Some(PathBuf::from("/home/alice/.imcodes/local-panel/browser-profile"))
        );

        let win_override = resolve_browser_profile_dir(
            Some(r"C:\ProgramData\IM.codes\panel-profile"),
            Some(Path::new(r"C:\Users\Alice\AppData\Local")),
            true,
        );
        assert_eq!(
            win_override,
            Some(PathBuf::from(r"C:\ProgramData\IM.codes\panel-profile"))
        );

        let win_relative_ignored = resolve_browser_profile_dir(
            Some("/tmp/posix-ignored-on-windows"),
            Some(Path::new(r"C:\Users\Alice\AppData\Local")),
            true,
        );
        assert_eq!(
            win_relative_ignored,
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")
                .join("IM.codes")
                .join("local-panel")
                .join("browser-profile"))
        );

        // Empty root must fail closed (never turn into `/.imcodes/...`), and drive-relative or
        // incomplete UNC overrides must not be accepted as absolute on Windows targets.
        assert_eq!(resolve_browser_profile_dir(None, Some(Path::new("")), false), None);
        assert_eq!(resolve_browser_profile_dir(None, Some(Path::new("")), true), None);
        assert_eq!(
            resolve_browser_profile_dir(
                Some(r"\\server"),
                Some(Path::new(r"C:\Users\Alice\AppData\Local")),
                true,
            ),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")
                .join("IM.codes")
                .join("local-panel")
                .join("browser-profile"))
        );
        assert_eq!(
            resolve_browser_profile_dir(
                Some(r"C:relative"),
                Some(Path::new(r"C:\Users\Alice\AppData\Local")),
                true,
            ),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")
                .join("IM.codes")
                .join("local-panel")
                .join("browser-profile"))
        );
        assert_eq!(
            resolve_browser_profile_dir(
                Some(r"\\server\share\panel-profile"),
                Some(Path::new(r"C:\Users\Alice\AppData\Local")),
                true,
            ),
            Some(PathBuf::from(r"\\server\share\panel-profile"))
        );
        let rel_home =
            resolve_browser_profile_dir(None, Some(Path::new("relative-home")), false).unwrap();
        assert!(!rel_home.is_absolute());
        assert!(prepare_browser_profile_dir_with(&rel_home, false, None, false).is_err());
    }

    #[tokio::test]
    async fn sidecar_refresh_falls_back_to_origin_when_r2_fails_or_502() {
        let dir = std::env::temp_dir().join(format!("imcodes_sidecar_fb_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe_bytes = b"origin-fallback-pe-binary".to_vec();
        let exe_sha = _sha256_hex(&exe_bytes);
        let signer = "f".repeat(64);
        let manifest_bytes = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "1.3.0",
            "size": exe_bytes.len(),
            "sha256": exe_sha,
            "signerSha256": signer,
        })
        .to_string()
        .into_bytes();
        let notices_bytes = b"Fallback Notice\n".to_vec();

        // CDN returns 502 Bad Gateway
        let cdn_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_addr = cdn_listener.local_addr().unwrap();
        let cdn_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = cdn_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        let m_sha = _sha256_hex(&manifest_bytes);
        let n_sha = _sha256_hex(&notices_bytes);
        let m_bytes = manifest_bytes.clone();
        let n_bytes = notices_bytes.clone();
        let e_bytes = exe_bytes.clone();
        let e_sha = exe_sha.clone();
        let origin_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = origin_listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let has_opt_in = req
                    .to_ascii_lowercase()
                    .contains("x-imcodes-external-artifact-redirect: 1");
                if first.contains("asset=aidesk-local-ui-manifest") {
                    let mut resp = format!(
                        "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {m_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: {AIDESK_LOCAL_UI_MANIFEST_FILENAME}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        m_bytes.len(),
                        m_bytes.len()
                    )
                    .into_bytes();
                    resp.extend_from_slice(&m_bytes);
                    let _ = sock.write_all(&resp).await;
                } else if first.contains("asset=aidesk-local-ui-notices") {
                    let mut resp = format!(
                        "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {n_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: {AIDESK_LOCAL_UI_NOTICES_FILENAME}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        n_bytes.len(),
                        n_bytes.len()
                    )
                    .into_bytes();
                    resp.extend_from_slice(&n_bytes);
                    let _ = sock.write_all(&resp).await;
                } else if first.contains("asset=aidesk-local-ui") {
                    if has_opt_in {
                        let resp = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/aidesk-local-ui.exe\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {e_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: aidesk-local-ui.exe\r\nConnection: close\r\n\r\n",
                            e_bytes.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let mut resp = format!(
                            "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {e_sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: aidesk-local-ui.exe\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            e_bytes.len(),
                            e_bytes.len()
                        )
                        .into_bytes();
                        resp.extend_from_slice(&e_bytes);
                        let _ = sock.write_all(&resp).await;
                    }
                }
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{origin_addr}"),
            node_id: Some("1234567890".into()),
            token: "secret_tok".into(),
            install_id: "inst_1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let auth = DummyAuthVerifier { allow: true };
        let res = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert_eq!(res.reason, AideskLocalUiRefreshReason::Updated);
        assert!(res.updated);
        assert_eq!(
            fs::read(aidesk_local_ui_dir(&dir, "win32", "x64").join("aidesk-local-ui.exe")).unwrap(),
            exe_bytes
        );

        origin_task.abort();
        cdn_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_result_codec_handles_bom_and_bomless_and_scripts_avoid_bom() {
        for expected in [
            "ok",
            "ok:4242:1700000000123",
            "created",
            "repaired",
            "unchanged",
            "preserved",
            "not_found",
            "failed",
        ] {
            assert_eq!(decode_windows_result_text(expected), expected);
            assert_eq!(
                decode_windows_result_text(&format!("\u{FEFF}{expected}\r\n")),
                expected
            );
            assert_eq!(
                decode_windows_result_text(&format!("\u{FEFF}  {expected}  ")),
                expected
            );
        }
        let script = build_windows_aidesk_shortcut_script(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Some(Path::new(r"C:\Temp\out.result")),
            None,
        );
        assert!(script.contains("UTF8Encoding $false"));
        assert!(script.contains("[IO.File]::WriteAllText"));
        assert!(!script.contains("Set-Content"));
        assert!(!script.contains("-Encoding UTF8"));
    }

    #[tokio::test]
    async fn native_failure_fallback_respects_single_instance_and_runtime_missing_persists() {
        let store = MemWindowStore::new();
        // 1. Native installed + owns instance, fails to start -> falls back cleanly to AppMode.
        let p1 = MockPlatform {
            kind: LocalPanelPlatformKind::Win32,
            native_path: Some(PathBuf::from(r"C:\Program Files\IM.codes\aidesk-local-ui.exe")),
            native_own_instance: true,
            native_launch_ok: false,
            app_launch_ok: true,
            ..Default::default()
        };
        let o1 = open_local_panel_window_with(&p1, &store, || async { true }, || 1_000_000, 200)
            .await;
        assert_eq!(o1.reason, LocalPanelWindowReason::OpenedAppMode);
        assert_eq!(o1.trail, vec![LocalPanelWindowReason::LaunchFailed]);
        assert_eq!(p1.app_calls.load(Ordering::Acquire), 1);

        // 2. Fresh platform instance (like CLI or new POST request) with same store ->
        // native still fails, fallback check sees existing PID 4242 BEFORE spawning AppMode!
        let p2 = MockPlatform {
            kind: LocalPanelPlatformKind::Win32,
            native_path: Some(PathBuf::from(r"C:\Program Files\IM.codes\aidesk-local-ui.exe")),
            native_own_instance: true,
            native_launch_ok: false,
            app_launch_ok: true,
            existing: Mutex::new(Some(WindowProcessInfo {
                pid: 4242,
                started_at_ms: 100_000,
            })),
            ..Default::default()
        };
        let o2 = open_local_panel_window_with(&p2, &store, || async { true }, || 1_000_500, 200)
            .await;
        assert_eq!(o2.reason, LocalPanelWindowReason::FocusedExisting);
        assert_eq!(p2.app_calls.load(Ordering::Acquire), 0);
        assert_eq!(p2.focus_calls.load(Ordering::Acquire), 1);

        // 3. When focus is unsupported, returns KeptExisting without spawning duplicate fallback.
        let p3 = MockPlatform {
            kind: LocalPanelPlatformKind::Win32,
            native_path: Some(PathBuf::from(r"C:\Program Files\IM.codes\aidesk-local-ui.exe")),
            native_own_instance: true,
            native_launch_ok: false,
            can_focus: false,
            existing: Mutex::new(Some(WindowProcessInfo {
                pid: 4242,
                started_at_ms: 100_000,
            })),
            ..Default::default()
        };
        let o3 = open_local_panel_window_with(&p3, &store, || async { true }, || 1_001_000, 200)
            .await;
        assert_eq!(o3.reason, LocalPanelWindowReason::KeptExisting);
        assert_eq!(p3.app_calls.load(Ordering::Acquire), 0);

        // 4. Persisted RuntimeMissing cooldown binds to exact path + size + mtime and expires cleanly.
        let sd = std::env::temp_dir().join(format!("imcodes_rt_miss_{}", Uuid::new_v4()));
        let bin = Path::new("/opt/imcodes/aidesk-local-ui.exe");
        write_native_runtime_missing_until(&sd, bin, 12345, 999_000, 2_000_000);
        assert_eq!(
            read_native_runtime_missing_until(&sd, bin, 12345, 999_000, 1_500_000),
            Some(2_000_000)
        );
        // Changed binary size or expired cooldown invalidates persisted record.
        assert_eq!(
            read_native_runtime_missing_until(&sd, bin, 99999, 999_000, 1_500_000),
            None
        );
        assert_eq!(
            read_native_runtime_missing_until(&sd, bin, 12345, 999_000, 2_000_000),
            None
        );
        clear_native_runtime_missing(&sd);
        assert_eq!(
            read_native_runtime_missing_until(&sd, bin, 12345, 999_000, 1_500_000),
            None
        );
        let _ = fs::remove_dir_all(&sd);
    }

    #[test]
    fn windows_shortcut_covers_desktop_and_start_menu_and_linux_preserves_unreadable_entries() {
        let win_script = build_windows_aidesk_shortcut_script(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Some(Path::new(r"C:\Temp\out.result")),
            None,
        );
        assert!(win_script.contains("GetFolderPath('Programs')"));
        assert!(win_script.contains("GetFolderPath('DesktopDirectory')"));
        assert!(win_script.contains("$statuses+='preserved';continue"));

        let dir = std::env::temp_dir().join(format!("imcodes_desktop_p03_{}", Uuid::new_v4()));
        let apps_dir = dir.join(".local/share/applications");
        fs::create_dir_all(&apps_dir).unwrap();
        let entry_path = apps_dir.join(AIDESK_LINUX_DESKTOP_FILE_NAME);
        let exe = PathBuf::from("/opt/imcodes/imcodes-edge");

        // 1. Existing undecodable non-UTF8 file MUST be preserved untouched, NEVER overwritten.
        let invalid_utf8: &[u8] = &[0xff, 0xfe, 0x00, 0x80, b'k', b'\n'];
        fs::write(&entry_path, invalid_utf8).unwrap();
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
            DesktopEntryResult::Preserved
        );
        assert_eq!(fs::read(&entry_path).unwrap(), invalid_utf8);

        // 2. Commented or non-section-field marker MUST NOT trigger managed overwrite.
        let spoofed_cases = [
            "[Desktop Entry]\nName=Custom\n# X-IMCodes-Managed=true\n",
            "[Desktop Entry]\nName=Custom X-IMCodes-Managed=true\n",
            "[Desktop Entry]\nName=Custom\n[Desktop Action Open]\nX-IMCodes-Managed=true\n",
        ];
        for body in spoofed_cases {
            fs::write(&entry_path, body).unwrap();
            assert!(!is_managed_linux_desktop_entry(body));
            assert_eq!(
                ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
                DesktopEntryResult::Preserved
            );
            assert_eq!(fs::read_to_string(&entry_path).unwrap(), body);
        }

        // 3. Real managed entry with changed exe path IS repaired.
        let old_managed = build_linux_aidesk_desktop_entry(Path::new("/old/imcodes-edge")).unwrap();
        assert!(is_managed_linux_desktop_entry(&old_managed));
        fs::write(&entry_path, &old_managed).unwrap();
        assert_eq!(
            ensure_linux_aidesk_desktop_entry_in(&dir, None, &exe, true, |_| {}).unwrap(),
            DesktopEntryResult::Repaired
        );
        assert!(fs::read_to_string(&entry_path)
            .unwrap()
            .contains("/opt/imcodes/imcodes-edge"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn linux_session_env_resolves_root_and_non_root_wayland_x11_and_headless() {
        let user = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "k".into(),
            uid: 1000,
            gid: 1000,
            home: "/home/k".into(),
        };

        // 1. Root daemon + Wayland-only (via discovered /run/user/1000/wayland-0, zero X11) -> resolved!
        let root_wayland = resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
            is_root: true,
            desktop_user: Some(&user),
            env_display: None,
            env_wayland: None,
            env_xauthority: None,
            env_xdg_runtime_dir: Some("/run/user/0"),
            env_home: Some("/root"),
            env_path: None,
            accessible_x11_displays: &[],
            fallback_x11_displays: &[],
            detected_user_wayland_display: Some("wayland-0"),
            user_xauthority_exists: false,
        })
        .expect("root Wayland-only should resolve");
        assert!(root_wayland
            .iter()
            .any(|(k, v)| k == "WAYLAND_DISPLAY" && v == "wayland-0"));
        assert!(root_wayland
            .iter()
            .any(|(k, v)| k == "XDG_RUNTIME_DIR" && v == "/run/user/1000"));
        assert!(root_wayland.iter().any(|(k, v)| k == "USER" && v == "k"));
        assert!(!root_wayland.iter().any(|(k, _)| k == "DISPLAY"));

        // 2. Non-root Wayland-only -> resolved!
        let user_wayland = resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
            is_root: false,
            desktop_user: None,
            env_display: None,
            env_wayland: Some("wayland-1"),
            env_xauthority: None,
            env_xdg_runtime_dir: Some("/run/user/1000"),
            env_home: Some("/home/k"),
            env_path: None,
            accessible_x11_displays: &[],
            fallback_x11_displays: &[],
            detected_user_wayland_display: None,
            user_xauthority_exists: false,
        })
        .expect("non-root Wayland-only should resolve");
        assert!(user_wayland
            .iter()
            .any(|(k, v)| k == "WAYLAND_DISPLAY" && v == "wayland-1"));

        // 3. Root X11 session -> resolved with DISPLAY & user .Xauthority
        let root_x11 = resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
            is_root: true,
            desktop_user: Some(&user),
            env_display: None,
            env_wayland: None,
            env_xauthority: None,
            env_xdg_runtime_dir: None,
            env_home: Some("/root"),
            env_path: None,
            accessible_x11_displays: &[0],
            fallback_x11_displays: &[],
            detected_user_wayland_display: None,
            user_xauthority_exists: true,
        })
        .expect("root X11 should resolve");
        assert!(root_x11
            .iter()
            .any(|(k, v)| k == "DISPLAY" && v == ":0"));
        assert!(root_x11
            .iter()
            .any(|(k, v)| k == "XAUTHORITY" && v == "/home/k/.Xauthority"));

        // 4. Headless (no X11, no Wayland) & root without user -> None
        assert!(resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
            is_root: false,
            desktop_user: None,
            env_display: None,
            env_wayland: None,
            env_xauthority: None,
            env_xdg_runtime_dir: None,
            env_home: Some("/home/k"),
            env_path: None,
            accessible_x11_displays: &[],
            fallback_x11_displays: &[],
            detected_user_wayland_display: None,
            user_xauthority_exists: false,
        })
        .is_none());
        assert!(resolve_linux_session_env_from_query(&LinuxGraphicalSessionQuery {
            is_root: true,
            desktop_user: None,
            env_display: None,
            env_wayland: Some("wayland-0"),
            env_xauthority: None,
            env_xdg_runtime_dir: None,
            env_home: Some("/root"),
            env_path: None,
            accessible_x11_displays: &[0],
            fallback_x11_displays: &[0],
            detected_user_wayland_display: Some("wayland-0"),
            user_xauthority_exists: false,
        })
        .is_none());
    }

    #[test]
    fn prepare_browser_profile_dir_preserves_existing_parent_perms_and_rejects_unsafe_overrides() {
        let base = std::env::temp_dir().join(format!("imcodes_prof_safe_{}", Uuid::new_v4()));
        let existing_parent = base.join("shared-user-dir");
        fs::create_dir_all(&existing_parent).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&existing_parent, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let custom_profile = existing_parent.join("nested").join("my-panel-profile");
        let created =
            prepare_browser_profile_dir_with(&custom_profile, true, None, false).unwrap();
        assert_eq!(created, custom_profile);
        assert!(created.is_dir());
        fs::write(created.join("probe.txt"), b"writable").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let parent_mode = fs::metadata(&existing_parent).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                parent_mode, 0o755,
                "pre-existing parent directory permissions MUST NOT be modified"
            );
            let leaf_mode = fs::metadata(&created).unwrap().permissions().mode() & 0o777;
            assert_eq!(leaf_mode, 0o700);
        }

        // Reject unsafe relative and parent-traversal overrides
        assert!(prepare_browser_profile_dir_with(
            Path::new("relative/profile"),
            true,
            None,
            false
        )
        .is_err());
        assert!(prepare_browser_profile_dir_with(
            &existing_parent.join("nested").join("..").join("escaped"),
            true,
            None,
            false
        )
        .is_err());

        // Reject symlink target so caller falls back cleanly
        #[cfg(unix)]
        {
            let link_path = existing_parent.join("symlink-profile");
            std::os::unix::fs::symlink(&created, &link_path).unwrap();
            assert!(
                prepare_browser_profile_dir_with(&link_path, true, None, false).is_err()
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bounded_launcher_start_detects_early_failure_and_allows_fallback() {
        // Early non-zero exit returns false (triggers fallback)
        let mut fail_child = std::process::Command::new("sh")
            .args(["-c", "exit 1"])
            .spawn()
            .unwrap();
        assert!(!wait_child_bounded_start(
            &mut fail_child,
            Duration::from_millis(200)
        ));

        // Healthy background child staying alive past grace returns true
        let mut ok_child = std::process::Command::new("sh")
            .args(["-c", "sleep 2"])
            .spawn()
            .unwrap();
        assert!(wait_child_bounded_start(
            &mut ok_child,
            Duration::from_millis(120)
        ));
        let _ = ok_child.kill();
        let _ = ok_child.wait();

        // Fallback chain propagates AppMode launch failure -> DefaultBrowser
        let store = MemWindowStore::new();
        let p = MockPlatform {
            kind: LocalPanelPlatformKind::Darwin,
            app_launch_ok: false,
            default_browser_ok: true,
            ..Default::default()
        };
        let out = open_local_panel_window_with(&p, &store, || async { true }, || 1_000_000, 200)
            .await;
        assert_eq!(out.reason, LocalPanelWindowReason::OpenedDefaultBrowser);
        assert_eq!(p.default_calls.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn sidecar_protection_and_atomic_swap_recovery_and_cleanup() {
        // 1. Locale-independent SID/ACCESS_MASK evaluator works across any localized Windows UI
        // (e.g. Chinese/German/English SYSTEM S-1-5-18 + Administrators S-1-5-32-544 + RX S-1-5-11)
        let localized_protected_aces = vec![
            WindowsSidAce {
                sid: "S-1-5-18".into(),
                is_deny: false,
                access_mask: 0x001F_01FF, // Full Control (FILE_ALL_ACCESS)
                inherit_only: false,
            },
            WindowsSidAce {
                sid: "S-1-5-32-544".into(),
                is_deny: false,
                access_mask: 0x1000_0000, // GENERIC_ALL (localized Administrators group)
                inherit_only: false,
            },
            WindowsSidAce {
                sid: "S-1-5-11".into(),
                is_deny: false,
                access_mask: 0x0012_00A9, // Authenticated Users Read+Execute (RX)
                inherit_only: false,
            },
        ];
        assert!(are_windows_sid_aces_protected(
            Some("S-1-5-18"),
            true,
            &localized_protected_aces
        ));
        assert!(are_windows_sid_aces_protected(
            Some("S-1-5-32-544"),
            true,
            &localized_protected_aces
        ));

        // Unprivileged Users/Everyone with write/modify/full/delete MUST fail closed
        let mut users_modify = localized_protected_aces.clone();
        users_modify.push(WindowsSidAce {
            sid: "S-1-5-32-545".into(), // BUILTIN\Users
            is_deny: false,
            access_mask: 0x0013_01BF, // Modify
            inherit_only: false,
        });
        assert!(!are_windows_sid_aces_protected(
            Some("S-1-5-18"),
            true,
            &users_modify
        ));
        let mut everyone_write = localized_protected_aces.clone();
        everyone_write.push(WindowsSidAce {
            sid: "S-1-1-0".into(), // Everyone
            is_deny: false,
            access_mask: 0x4000_0000, // GENERIC_WRITE
            inherit_only: false,
        });
        assert!(!are_windows_sid_aces_protected(
            Some("S-1-5-18"),
            true,
            &everyone_write
        ));
        let auth_users_write = vec![
            WindowsSidAce {
                sid: "S-1-5-18".into(),
                is_deny: false,
                access_mask: 0x001F_01FF,
                inherit_only: false,
            },
            WindowsSidAce {
                sid: "S-1-5-11".into(), // Authenticated Users
                is_deny: false,
                access_mask: 0x0012_00A9 | 0x0002, // RX + FILE_WRITE_DATA
                inherit_only: false,
            },
        ];
        assert!(!are_windows_sid_aces_protected(
            Some("S-1-5-18"),
            true,
            &auth_users_write
        ));
        // Unprivileged owner or missing/NULL DACL MUST fail closed
        assert!(!are_windows_sid_aces_protected(
            Some("S-1-5-21-100-200-300-1001"),
            true,
            &localized_protected_aces
        ));
        assert!(!are_windows_sid_aces_protected(
            Some("S-1-5-18"),
            false,
            &localized_protected_aces
        ));

        // 2. verify_aidesk_local_ui_dir_with_protection refuses cached record when unprotected
        let vdir = std::env::temp_dir().join(format!("imcodes_prot_v_{}", Uuid::new_v4()));
        fs::create_dir_all(&vdir).unwrap();
        let payload_v1 = b"signed-pe-v1";
        let sha_v1 = _sha256_hex(payload_v1);
        let signer = "a".repeat(64);
        fs::write(vdir.join("aidesk-local-ui.exe"), payload_v1).unwrap();
        let man_v1 = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "1.0.0",
            "size": payload_v1.len(),
            "sha256": sha_v1,
            "signerSha256": signer,
        });
        fs::write(
            vdir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME),
            man_v1.to_string().as_bytes(),
        )
        .unwrap();
        let auth = DummyAuthVerifier { allow: true };
        assert_eq!(
            verify_aidesk_local_ui_dir_with_protection(
                &vdir,
                "win32",
                "x64",
                Some(&signer),
                &auth,
                |_| true,
                1_000_000,
            )
            .unwrap()
            .source,
            VerifySource::Full
        );
        // Unprotected directory MUST reject cache and fail closed
        assert_eq!(
            verify_aidesk_local_ui_dir_with_protection(
                &vdir,
                "win32",
                "x64",
                Some(&signer),
                &auth,
                |_| false,
                1_001_000,
            )
            .unwrap_err(),
            "aidesk_sidecar_dir_unprotected"
        );
        let _ = fs::remove_dir_all(&vdir);

        // 3. lockdown_windows_sidecar_dir_with prefers S-1-5-18 and falls back to S-1-5-32-544
        let sample_dir = Path::new(r"C:\ProgramData\IM.codes\aidesk-local-ui\win32-x64");
        let mut system_cmds: Vec<Vec<String>> = Vec::new();
        lockdown_windows_sidecar_dir_with(sample_dir, |args| {
            system_cmds.push(args.iter().map(|s| s.to_string()).collect());
            Ok(())
        })
        .unwrap();
        assert_eq!(system_cmds.len(), 6);
        assert_eq!(system_cmds.last().unwrap(), &vec![
            sample_dir.to_string_lossy().to_string(),
            "/setowner".to_string(),
            "*S-1-5-18".to_string(),
            "/T".to_string(),
        ]);

        let mut fallback_cmds: Vec<Vec<String>> = Vec::new();
        lockdown_windows_sidecar_dir_with(sample_dir, |args| {
            fallback_cmds.push(args.iter().map(|s| s.to_string()).collect());
            if args.get(1) == Some(&"/setowner") && args.get(2) == Some(&"*S-1-5-18") {
                return Err("icacls_failed:access_denied".to_string());
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(fallback_cmds.len(), 7);
        assert_eq!(fallback_cmds.last().unwrap(), &vec![
            sample_dir.to_string_lossy().to_string(),
            "/setowner".to_string(),
            "*S-1-5-32-544".to_string(),
            "/T".to_string(),
        ]);

        let both_fail = lockdown_windows_sidecar_dir_with(sample_dir, |args| {
            if args.get(1) == Some(&"/setowner") {
                return Err("icacls_failed:access_denied".to_string());
            }
            Ok(())
        });
        assert!(both_fail.is_err());

        let mut grant_fail_cmds = 0usize;
        let grant_fail = lockdown_windows_sidecar_dir_with(sample_dir, |args| {
            grant_fail_cmds += 1;
            if args.get(1) == Some(&"/inheritance:r") {
                return Err("icacls_failed:inheritance".to_string());
            }
            Ok(())
        });
        assert!(grant_fail.is_err());
        assert_eq!(grant_fail_cmds, 5);

        // 3. Full refresh recovery + ACL/rename rollback fixtures
        let dir = std::env::temp_dir().join(format!("imcodes_swap_rec_{}", Uuid::new_v4()));
        let exe_v1 = b"sidecar-generation-1".to_vec();
        let exe_v2 = b"sidecar-generation-2-updated".to_vec();
        let sha_2 = _sha256_hex(&exe_v2);
        let man_2_bytes = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "2.0.0",
            "size": exe_v2.len(),
            "sha256": sha_2,
            "signerSha256": signer,
        })
        .to_string()
        .into_bytes();
        let notices_bytes = b"Notices v2\n".to_vec();

        // Pre-seed crash state: final_dir missing, ONLY win32-x64.previous exists with gen-1!
        let parent_dir = dir.join(AIDESK_LOCAL_UI_ARTIFACT_DIRECTORY);
        let backup_dir = parent_dir.join("win32-x64.previous");
        let final_dir = aidesk_local_ui_dir(&dir, "win32", "x64");
        fs::create_dir_all(&backup_dir).unwrap();
        fs::write(backup_dir.join("aidesk-local-ui.exe"), &exe_v1).unwrap();
        let man_1 = serde_json::json!({
            "schemaVersion": 1,
            "artifact": "aidesk-local-ui.exe",
            "os": "win32",
            "arch": "x64",
            "version": "1.0.0",
            "size": exe_v1.len(),
            "sha256": _sha256_hex(&exe_v1),
            "signerSha256": signer,
        });
        fs::write(
            backup_dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME),
            man_1.to_string().as_bytes(),
        )
        .unwrap();

        let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        let m_sha = _sha256_hex(&man_2_bytes);
        let n_sha = _sha256_hex(&notices_bytes);
        let e_sha = sha_2.clone();
        let m_b = man_2_bytes.clone();
        let n_b = notices_bytes.clone();
        let e_b = exe_v2.clone();
        let origin_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = origin_listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let (body, sha, fname) = if first.contains("asset=aidesk-local-ui-manifest") {
                    (&m_b, &m_sha, AIDESK_LOCAL_UI_MANIFEST_FILENAME)
                } else if first.contains("asset=aidesk-local-ui-notices") {
                    (&n_b, &n_sha, AIDESK_LOCAL_UI_NOTICES_FILENAME)
                } else {
                    (&e_b, &e_sha, "aidesk-local-ui.exe")
                };
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\nx-imcodes-node-artifact-abi-profile: edge\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-filename: {fname}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len(),
                    body.len()
                )
                .into_bytes();
                resp.extend_from_slice(body);
                let _ = sock.write_all(&resp).await;
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{origin_addr}"),
            node_id: Some("1234567890".into()),
            token: "secret_tok".into(),
            install_id: "inst_1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };

        // 3a. Recovery + injected final ACL verification failure -> rolls back gen-1 to final_dir and reports AclFailed!
        let r_acl = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |p| p != final_dir,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert!(!r_acl.updated);
        assert_eq!(r_acl.reason, AideskLocalUiRefreshReason::AclFailed);
        assert_eq!(fs::read(final_dir.join("aidesk-local-ui.exe")).unwrap(), exe_v1);

        // 3b. Injected rename failure when swapping staged -> final -> restores gen-1 and reports HostInUse!
        let r_ren = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| {
                if to == final_dir && from.to_string_lossy().contains(".aidesk-local-ui-refresh-") {
                    return Err("simulated_rename_locked".to_string());
                }
                fs::rename(from, to).map_err(|e| format!("rename:{e}"))
            },
            true,
        )
        .await;
        assert!(!r_ren.updated);
        assert_eq!(r_ren.reason, AideskLocalUiRefreshReason::HostInUse);
        assert_eq!(fs::read(final_dir.join("aidesk-local-ui.exe")).unwrap(), exe_v1);

        // 3c. Happy path installs gen-2, protects final_dir, and cleans up redundant backup_dir!
        let r_ok = refresh_aidesk_local_ui_sidecar_full_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            |from, to| fs::rename(from, to).map_err(|e| format!("rename:{e}")),
            true,
        )
        .await;
        assert!(r_ok.updated);
        assert_eq!(r_ok.reason, AideskLocalUiRefreshReason::Updated);
        assert_eq!(fs::read(final_dir.join("aidesk-local-ui.exe")).unwrap(), exe_v2);
        assert!(!backup_dir.exists(), "redundant backup must be cleaned up after confirmed success");

        // 3d. Transient PermissionDenied during staged->final swap retries cleanly via shared helper.
        fs::write(final_dir.join("aidesk-local-ui.exe"), &exe_v1).unwrap();
        let _ = fs::remove_file(final_dir.join(AIDESK_LOCAL_UI_MANIFEST_FILENAME));
        let mut swap_attempts = 0usize;
        let r_retry = refresh_aidesk_local_ui_sidecar_io_with(
            &client,
            &cred,
            &dir,
            "win32",
            "x64",
            Some(&signer),
            &auth,
            |_| Ok(()),
            |_| true,
            &[Duration::ZERO; 4],
            |from, to| {
                if to == final_dir
                    && from.to_string_lossy().contains(".aidesk-local-ui-refresh-")
                {
                    swap_attempts += 1;
                    if swap_attempts <= 2 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "os error 5",
                        ));
                    }
                }
                fs::rename(from, to)
            },
            true,
        )
        .await;
        assert!(r_retry.updated);
        assert_eq!(r_retry.reason, AideskLocalUiRefreshReason::Updated);
        assert_eq!(swap_attempts, 3);
        assert_eq!(fs::read(final_dir.join("aidesk-local-ui.exe")).unwrap(), exe_v2);

        origin_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn window_lock_contention_and_cli_server_delegation_coordinate_single_owner() {
        use crate::local_panel::{start_local_panel, LocalPanelCallbacks, LocalPanelState, OpenError};
        use futures_util::future::BoxFuture;
        use std::sync::Arc;

        // 1. Held lock timeout MUST fail closed as LaunchInProgress WITHOUT calling platform launch.
        let lock_dir = std::env::temp_dir().join(format!("imcodes_lock_busy_{}", Uuid::new_v4()));
        let held = StateDirWindowLockGuard::acquire(&lock_dir, Duration::from_secs(1)).unwrap();
        let busy_plat = MockPlatform::default();
        let busy_out = open_local_panel_window_locked_with(
            &lock_dir,
            &busy_plat,
            || async { true },
            Duration::from_millis(80),
            100,
        )
        .await
        .unwrap();
        assert_eq!(busy_out.reason, LocalPanelWindowReason::LaunchInProgress);
        assert_eq!(busy_plat.app_calls.load(Ordering::Acquire), 0);
        drop(held);

        // 2. Symlink lock file MUST fail closed as Err WITHOUT calling platform launch.
        #[cfg(unix)]
        {
            let target = lock_dir.join("real-target");
            fs::write(&target, b"").unwrap();
            std::os::unix::fs::symlink(&target, lock_dir.join(LOCAL_PANEL_WINDOW_LOCK_FILE)).unwrap();
            let sym_plat = MockPlatform::default();
            assert!(open_local_panel_window_locked_with(
                &lock_dir,
                &sym_plat,
                || async { true },
                Duration::from_millis(80),
                100,
            )
            .await
            .is_err());
            assert_eq!(sym_plat.app_calls.load(Ordering::Acquire), 0);
            let _ = fs::remove_file(lock_dir.join(LOCAL_PANEL_WINDOW_LOCK_FILE));
        }

        // 3. Concurrent CLI launches + tray POST /open-window route through ONE running server
        // owner (different CLI state_dir never splits ownership, and platform launches once).
        struct OwnerCallbacks {
            owner_dir: PathBuf,
            plat: Arc<MockPlatform>,
            launch_delay: Duration,
        }
        impl LocalPanelCallbacks for OwnerCallbacks {
            fn public_node_id(&self) -> Option<String> {
                Some("1234567890".into())
            }
            fn server_url(&self) -> String {
                "https://panel.example".into()
            }
            fn status(&self) -> BoxFuture<'_, LocalPanelState> {
                Box::pin(async {
                    LocalPanelState {
                        public_node_id: "1234567890".into(),
                        paused: false,
                        connections: Vec::new(),
                        traffic: None,
                        device_name: None,
                        version: None,
                        permissions: None,
                        daemon_full_disk_access: None,
                        server_connection: None,
                        daemon: None,
                        pending_consents: Vec::new(),
                        local_password: None,
                        claim_state: None,
                        qr_claim: None,
                        server_url: None,
                        manage_url: None,
                        share_url: None,
                        local_proximity_unlock: None,
                    }
                })
            }
            fn set_paused(&self, _paused: bool) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn disconnect(&self, _id: &str) -> BoxFuture<'_, Result<bool, String>> {
                Box::pin(async { Ok(false) })
            }
            fn open_window(&self) -> BoxFuture<'_, Result<(), OpenError>> {
                let dir = self.owner_dir.clone();
                let plat = Arc::clone(&self.plat);
                let d = self.launch_delay;
                Box::pin(async move {
                    tokio::time::sleep(d).await;
                    let out = open_local_panel_window_locked_with(
                        &dir,
                        plat.as_ref(),
                        || async { true },
                        Duration::from_secs(2),
                        200,
                    )
                    .await
                    .map_err(OpenError::Failed)?;
                    if out.reason == LocalPanelWindowReason::LaunchFailed {
                        Err(OpenError::Failed("launch_failed".into()))
                    } else {
                        Ok(())
                    }
                })
            }
        }

        let owner_dir = lock_dir.join("service-owner");
        let separate_cli_dir = lock_dir.join("desktop-cli-never-used-when-delegated");
        let shared_plat = Arc::new(MockPlatform::default());
        let (_stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let srv = start_local_panel(
            std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
            Arc::new(OwnerCallbacks {
                owner_dir: owner_dir.clone(),
                plat: Arc::clone(&shared_plat),
                launch_delay: Duration::from_millis(80),
            }),
            stop_rx,
        )
        .await
        .unwrap();
        let port = srv.local_addr().port();

        let (cli_a, cli_b) = tokio::join!(
            open_local_panel_cli_with_port(&separate_cli_dir, port, Duration::from_secs(1)),
            open_local_panel_cli_with_port(&separate_cli_dir, port, Duration::from_secs(1)),
        );
        assert_eq!(cli_a.reason, LocalPanelWindowReason::FocusedExisting);
        assert_eq!(cli_b.reason, LocalPanelWindowReason::FocusedExisting);
        assert_eq!(
            shared_plat.app_calls.load(Ordering::Acquire),
            1,
            "concurrent CLI calls must coalesce on the running service owner and open only once"
        );
        assert!(
            !separate_cli_dir.join(LOCAL_PANEL_WINDOW_STATE_FILE).exists(),
            "CLI must not maintain a conflicting separate window state when server handles /open-window"
        );

        // Next sequential CLI call reuses the recorded window inside owner_dir (still 1 app_calls).
        let cli_c =
            open_local_panel_cli_with_port(&separate_cli_dir, port, Duration::from_secs(1)).await;
        assert_eq!(cli_c.reason, LocalPanelWindowReason::FocusedExisting);
        assert_eq!(shared_plat.app_calls.load(Ordering::Acquire), 1);

        srv.shutdown().await;
        let _ = fs::remove_dir_all(&lock_dir);
    }

    #[test]
    fn match_linux_window_process_argv_enforces_exact_profile_and_identity_cross_platform() {
        let profile = PathBuf::from("/home/alice.smith/dir (1)+[test]/.imcodes/local-panel-browser");
        let other_prefix_profile =
            PathBuf::from("/home/alice.smith/dir (1)+[test]/.imcodes/local-panel-browser-2");
        let browser_exe = Path::new("/opt/google/chrome/chrome");
        let bash_exe = Path::new("/bin/bash");
        let python_exe = Path::new("/usr/bin/python3");
        let native_exe = PathBuf::from(format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}"));

        // 1. Non-browser shell mentioning exact `--user-data-dir=<profile>` MUST NOT match.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/bin/bash".into(),
                    "-c".into(),
                    format!("pgrep -f -- --user-data-dir={}", profile.display()),
                ],
                Some(bash_exe),
                Some(&profile),
            ),
            None
        );
        // 2. Python runner with spoofed argv[0]="chrome" still resolves exe_path -> python3 and MUST NOT match.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/opt/google/chrome/chrome".into(),
                    format!("--user-data-dir={}", profile.display()),
                ],
                Some(python_exe),
                Some(&profile),
            ),
            None
        );
        // 3. Browser with prefix-similar OTHER profile MUST NOT match.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/opt/google/chrome/chrome".into(),
                    format!("--app={}", local_panel_url()),
                    format!("--user-data-dir={}", other_prefix_profile.display()),
                ],
                Some(browser_exe),
                Some(&profile),
            ),
            None
        );
        // 4. Browser renderer subprocess (--type=renderer) MUST NOT match main window.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/opt/google/chrome/chrome".into(),
                    "--type=renderer".into(),
                    format!("--user-data-dir={}", profile.display()),
                ],
                Some(browser_exe),
                Some(&profile),
            ),
            None
        );
        // 5. Shell wrapper launching native executable string MUST NOT match NativeHost.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/bin/bash".into(),
                    "-c".into(),
                    format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}"),
                ],
                Some(bash_exe),
                Some(&profile),
            ),
            None
        );
        // 6. Genuine native host executable matches NativeHost (both explicit exe and argv[0] fallback).
        assert_eq!(
            match_linux_window_process_argv(
                &[format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}")],
                Some(&native_exe),
                Some(&profile),
            ),
            Some(LinuxWindowMatchKind::NativeHost)
        );
        assert_eq!(
            match_linux_window_process_argv(
                &[format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}")],
                None,
                Some(Path::new("/nonexistent/profile")),
            ),
            Some(LinuxWindowMatchKind::NativeHost)
        );
        // 7. Genuine browser main window with exact profile containing spaces and regex metacharacters.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/opt/google/chrome/chrome".into(),
                    format!("--app={}", local_panel_url()),
                    format!("--user-data-dir={}", profile.display()),
                ],
                Some(browser_exe),
                Some(&profile),
            ),
            Some(LinuxWindowMatchKind::BrowserProfile)
        );
        // 8. Split two-arg `--user-data-dir` `<profile>` form on Chromium also matches.
        assert_eq!(
            match_linux_window_process_argv(
                &[
                    "/usr/bin/chromium".into(),
                    "--user-data-dir".into(),
                    profile.to_string_lossy().into_owned(),
                ],
                None,
                Some(&profile),
            ),
            Some(LinuxWindowMatchKind::BrowserProfile)
        );
    }

    #[cfg(unix)]
    #[test]
    fn linux_window_process_proc_matching_enforces_exact_profile_argv_and_browser_identity() {
        let dir = std::env::temp_dir().join(format!("imcodes_proc_match_{}", Uuid::new_v4()));
        let proc_root = dir.join("proc");
        let bin_dir = dir.join("bins");
        fs::create_dir_all(&proc_root).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let profile = PathBuf::from("/home/alice.smith/dir (1)+[test]/.imcodes/local-panel-browser");
        let other_prefix_profile =
            PathBuf::from("/home/alice.smith/dir (1)+[test]/.imcodes/local-panel-browser-2");

        let browser_exe = bin_dir.join("chrome");
        let bash_exe = bin_dir.join("bash");
        let python_exe = bin_dir.join("python3");
        let native_exe = bin_dir.join(AIDESK_LOCAL_UI_EXECUTABLE_NAME);
        for exe in [&browser_exe, &bash_exe, &python_exe, &native_exe] {
            fs::write(exe, b"").unwrap();
        }

        let write_proc = |pid: u32, argv: &[String], exe: Option<&Path>| {
            let pdir = proc_root.join(pid.to_string());
            fs::create_dir_all(&pdir).unwrap();
            let mut bytes = Vec::new();
            for arg in argv {
                bytes.extend_from_slice(arg.as_bytes());
                bytes.push(0);
            }
            fs::write(pdir.join("cmdline"), bytes).unwrap();
            #[cfg(unix)]
            if let Some(target) = exe {
                std::os::unix::fs::symlink(target, pdir.join("exe")).unwrap();
            }
        };

        // 1. Non-browser shell mentioning exact `--user-data-dir=<profile>` string MUST NOT match.
        write_proc(
            101,
            &[
                "/bin/bash".into(),
                "-c".into(),
                format!("pgrep -f -- --user-data-dir={}", profile.display()),
            ],
            Some(&bash_exe),
        );
        // 2. Python runner with spoofed argv[0]="chrome" still resolves /proc/<pid>/exe -> python3 and MUST NOT match.
        write_proc(
            102,
            &[
                "/opt/google/chrome/chrome".into(),
                format!("--user-data-dir={}", profile.display()),
            ],
            Some(&python_exe),
        );
        // 3. Browser with prefix-similar OTHER profile MUST NOT match.
        write_proc(
            103,
            &[
                "/opt/google/chrome/chrome".into(),
                format!("--app={}", local_panel_url()),
                format!("--user-data-dir={}", other_prefix_profile.display()),
            ],
            Some(&browser_exe),
        );
        // 4. Browser renderer subprocess (--type=renderer) MUST NOT match main window.
        write_proc(
            104,
            &[
                "/opt/google/chrome/chrome".into(),
                "--type=renderer".into(),
                format!("--user-data-dir={}", profile.display()),
            ],
            Some(&browser_exe),
        );
        // 5. Shell wrapper launching native executable string MUST NOT match NativeHost.
        write_proc(
            105,
            &[
                "/bin/bash".into(),
                "-c".into(),
                format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}"),
            ],
            Some(&bash_exe),
        );
        // 6. Genuine native host PID (only fallback when no browser profile window is present).
        write_proc(
            108,
            &[format!("/opt/imcodes/{AIDESK_LOCAL_UI_EXECUTABLE_NAME}")],
            Some(&native_exe),
        );
        // 7. Genuine browser main window with exact profile containing spaces and regex metacharacters, EXCLUDING self_pid.
        write_proc(
            110,
            &[
                "/opt/google/chrome/chrome".into(),
                format!("--app={}", local_panel_url()),
                format!("--user-data-dir={}", profile.display()),
            ],
            Some(&browser_exe),
        );
        // 8. Split two-arg `--user-data-dir` `<profile>` form on Chromium also matches.
        write_proc(
            112,
            &[
                "/usr/bin/chromium".into(),
                "--user-data-dir".into(),
                profile.to_string_lossy().into_owned(),
            ],
            None,
        );

        assert_eq!(
            find_linux_window_pids_in_proc(&proc_root, Some(&profile), 999),
            vec![110, 112, 108]
        );
        // Excluding self_pid=110 selects 112 next.
        assert_eq!(
            find_linux_window_pids_in_proc(&proc_root, Some(&profile), 110),
            vec![112, 108]
        );
        // When no profile matches, falls back to genuine NativeHost PID 108 (ignoring bash 105).
        assert_eq!(
            find_linux_window_pids_in_proc(
                &proc_root,
                Some(Path::new("/nonexistent/profile")),
                999
            ),
            vec![108]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn linux_browser_fallback_chain_orders_openers_then_browsers_and_preserves_external_urls() {
        let url = local_panel_url();
        let manage_url = "https://panel.example/remote-desktop/1234567890?action=manage";

        // 1. All launchers present -> ordered xdg-open -> gio open -> sensible-browser -> x-www-browser -> firefox -> chromium family.
        let all = resolve_linux_browser_launch_candidates_with(&url, |name| {
            Some(format!("/usr/bin/{name}"))
        });
        let summary: Vec<(&str, Vec<&str>, u64)> = all
            .iter()
            .map(|c| {
                (
                    c.program.as_str(),
                    c.args.iter().map(String::as_str).collect(),
                    c.grace_ms,
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("/usr/bin/xdg-open", vec![url.as_str()], 1_500),
                ("/usr/bin/gio", vec!["open", url.as_str()], 1_500),
                ("/usr/bin/sensible-browser", vec![url.as_str()], 1_500),
                ("/usr/bin/x-www-browser", vec![url.as_str()], 1_500),
                ("/usr/bin/firefox", vec![url.as_str()], 800),
                ("/usr/bin/google-chrome", vec![url.as_str()], 800),
                ("/usr/bin/google-chrome-stable", vec![url.as_str()], 800),
                ("/usr/bin/chromium", vec![url.as_str()], 800),
                ("/usr/bin/chromium-browser", vec![url.as_str()], 800),
                ("/usr/bin/microsoft-edge", vec![url.as_str()], 800),
                ("/usr/bin/microsoft-edge-stable", vec![url.as_str()], 800),
                ("/usr/bin/brave-browser", vec![url.as_str()], 800),
            ]
        );

        // 2. Host lacking xdg-open (only gio, sensible-browser, /snap/bin/firefox) -> falls back cleanly in order.
        let ubuntu_minimal = resolve_linux_browser_launch_candidates_with(&url, |name| match name {
            "gio" => Some("/usr/bin/gio".to_string()),
            "sensible-browser" => Some("/usr/bin/sensible-browser".to_string()),
            "firefox" => Some("/snap/bin/firefox".to_string()),
            _ => None,
        });
        assert_eq!(
            ubuntu_minimal,
            vec![
                LinuxBrowserLaunchCandidate {
                    program: "/usr/bin/gio".into(),
                    args: vec!["open".into(), url.clone()],
                    grace_ms: 1_500,
                },
                LinuxBrowserLaunchCandidate {
                    program: "/usr/bin/sensible-browser".into(),
                    args: vec![url.clone()],
                    grace_ms: 1_500,
                },
                LinuxBrowserLaunchCandidate {
                    program: "/snap/bin/firefox".into(),
                    args: vec![url.clone()],
                    grace_ms: 800,
                },
            ]
        );

        // 3. Valid HTTPS Manage/Share external server URLs remain allowed by the Linux desktop browser launcher,
        // while the local panel window URL guard continues to reject non-local URLs.
        assert!(!is_allowed_local_panel_url(manage_url));
        assert!(is_allowed_desktop_browser_url(manage_url));
        let manage_candidates = resolve_linux_browser_launch_candidates_with(manage_url, |name| {
            (name == "gio").then(|| "/usr/bin/gio".to_string())
        });
        assert_eq!(
            manage_candidates,
            vec![LinuxBrowserLaunchCandidate {
                program: "/usr/bin/gio".into(),
                args: vec!["open".into(), manage_url.into()],
                grace_ms: 1_500,
            }]
        );

        // 4. Disallowed schemes, non-loopback plain HTTP, credentials-in-URL, and flag-like inputs fail closed.
        for bad in [
            "http://evil.example/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pass@panel.example/",
            "--evil-flag",
        ] {
            assert!(!is_allowed_desktop_browser_url(bad), "expected {bad} rejected");
            assert!(
                resolve_linux_browser_launch_candidates_with(bad, |_| Some(
                    "/usr/bin/xdg-open".into()
                ))
                .is_empty()
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_browser_fallback_executes_failing_openers_and_non_blocking_browser_spawn() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_linux_browser_fb_{}", Uuid::new_v4()));
        let bin_dir = dir.join("bin");
        let snap_dir = dir.join("snap");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&snap_dir).unwrap();

        let write_script = |path: &Path, body: &str| {
            fs::write(path, body).unwrap();
            let mut perms = fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).unwrap();
        };

        // Non-executable file with same name in primary PATH must be ignored in favor of executable snap fallback.
        fs::write(bin_dir.join("firefox"), "#!/bin/sh\nexit 0\n").unwrap();
        let pid_file = dir.join("firefox.pid");
        write_script(
            &snap_dir.join("firefox"),
            &format!(
                "#!/bin/sh\necho $$ > \"{}\"\necho \"$1\" > \"{}\"\nsleep 5\n",
                pid_file.display(),
                dir.join("firefox.url").display()
            ),
        );
        let snap_ref = snap_dir.to_string_lossy().into_owned();
        let bin_ref = bin_dir.to_string_lossy().into_owned();
        assert_eq!(
            linux_which_in("firefox", &bin_ref, &[&snap_ref]),
            Some(snap_dir.join("firefox").to_string_lossy().into_owned())
        );

        // Failing xdg-open + failing gio should fall through to non-blocking firefox spawn without hanging 5s.
        let arg_log = dir.join("gio.args");
        write_script(&bin_dir.join("xdg-open"), "#!/bin/sh\nexit 3\n");
        write_script(
            &bin_dir.join("gio"),
            &format!("#!/bin/sh\nprintf '%s|%s' \"$1\" \"$2\" > \"{}\"\nexit 1\n", arg_log.display()),
        );

        let url = local_panel_url();
        let env_pairs = vec![
            ("PATH".to_string(), format!("{bin_ref}:{snap_ref}:/usr/bin:/bin")),
            ("DISPLAY".to_string(), ":0".to_string()),
        ];
        let started = std::time::Instant::now();
        let launched = linux_impl::LinuxPanelPlatform::open_default_browser_with(
            &url,
            &env_pairs,
            None,
            |name| linux_which_in(name, &bin_ref, &[&snap_ref]),
        );
        let elapsed = started.elapsed();
        assert!(launched, "expected fallback to long-running firefox stub to succeed");
        assert!(
            elapsed < Duration::from_secs(3),
            "detached browser fallback must not block for child exit (elapsed {elapsed:?})"
        );
        assert_eq!(fs::read_to_string(&arg_log).unwrap(), format!("open|{url}"));
        assert_eq!(fs::read_to_string(dir.join("firefox.url")).unwrap().trim(), url);

        if let Ok(pid_txt) = fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_txt.trim().parse::<libc::pid_t>() {
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_tray_launch_state_handles_sessions_dedup_backoff_and_sidecar_updates() {
        let mut state = WindowsTrayLaunchState::default();
        let sha_v1 = "a".repeat(64);
        let sha_v2 = "b".repeat(64);

        // No logged-in desktop session yet -> do not launch or verify.
        assert!(!needs_tray_check_for_session(&state, None, 1_000));
        assert_eq!(
            decide_windows_tray_launch(&state, None, &sha_v1, 1_000),
            WindowsTrayLaunchDecision::NoActiveSession
        );

        // Session 1 becomes active -> verify and launch --tray.
        assert!(needs_tray_check_for_session(&state, Some(1), 2_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(1), &sha_v1, 2_000),
            WindowsTrayLaunchDecision::Launch {
                session_id: 1,
                exe_sha256: &sha_v1,
            }
        );

        // Record successful start -> same session + same SHA must NOT re-launch (respects user Exit).
        record_windows_tray_launch_result(
            &mut state,
            1,
            sha_v1.clone(),
            WindowsTrayLaunchResult::Started,
            2_500,
        );
        assert!(!needs_tray_check_for_session(&state, Some(1), 20_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(1), &sha_v1, 20_000),
            WindowsTrayLaunchDecision::AlreadyLaunched
        );

        // User switches desktop session (session 1 -> session 2) -> launch again for session 2.
        assert!(needs_tray_check_for_session(&state, Some(2), 21_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &sha_v1, 21_000),
            WindowsTrayLaunchDecision::Launch {
                session_id: 2,
                exe_sha256: &sha_v1,
            }
        );

        // RuntimeMissing (exit 3) -> suppress repeated launches during remember window.
        record_windows_tray_launch_result(
            &mut state,
            2,
            sha_v1.clone(),
            WindowsTrayLaunchResult::RuntimeMissing,
            21_000,
        );
        assert!(!needs_tray_check_for_session(&state, Some(2), 22_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &sha_v1, 22_000),
            WindowsTrayLaunchDecision::RuntimeMissingBackoff
        );
        let after_missing = 21_000 + LOCAL_PANEL_WINDOWS_RUNTIME_MISSING_REMEMBER_MS + 1;
        assert!(needs_tray_check_for_session(&state, Some(2), after_missing));

        // Sidecar update invalidates prior session/SHA state so the new binary re-launches immediately.
        record_windows_tray_launch_result(
            &mut state,
            2,
            sha_v1.clone(),
            WindowsTrayLaunchResult::Started,
            after_missing,
        );
        state.invalidate_for_sidecar_update();
        assert!(needs_tray_check_for_session(&state, Some(2), after_missing + 10));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &sha_v2, after_missing + 10),
            WindowsTrayLaunchDecision::Launch {
                session_id: 2,
                exe_sha256: &sha_v2,
            }
        );

        // Transient failure applies bounded cooldown before retrying same session/SHA.
        record_windows_tray_launch_result(
            &mut state,
            2,
            sha_v2.clone(),
            WindowsTrayLaunchResult::TransientFailure,
            after_missing + 10,
        );
        assert!(!needs_tray_check_for_session(&state, Some(2), after_missing + 1_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &sha_v2, after_missing + 1_000),
            WindowsTrayLaunchDecision::TransientRetryBackoff
        );
        let after_retry = after_missing + 10 + WINDOWS_TRAY_TRANSIENT_RETRY_MS;
        assert!(needs_tray_check_for_session(&state, Some(2), after_retry));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &sha_v2, after_retry),
            WindowsTrayLaunchDecision::Launch {
                session_id: 2,
                exe_sha256: &sha_v2,
            }
        );
    }

    #[test]
    fn windows_tray_launch_attributes_session_to_actual_launched_target_across_session_switch() {
        let verified = VerifiedAideskLocalUi {
            path: PathBuf::from(r"C:\ProgramData\IM.codes\aidesk-local-ui\win32-x64\aidesk-local-ui.exe"),
            sha256: "c".repeat(64),
            size: 4096,
            mtime_ms: 123_456,
            source: VerifySource::Record,
        };
        let mut state = WindowsTrayLaunchState::default();
        let mut pinned_targets = Vec::new();
        let mut cleared = false;

        // Counterexample: initial query observes session 1, while actual launch occurred in session 2
        // (returning (2, Started)). Dedup MUST attribute launch to session 2, never session 1.
        ensure_windows_tray_for_verified_with(
            &mut state,
            &verified,
            10_000,
            || None,
            || {
                cleared = true;
            },
            |_| {},
            || Some(1),
            |requested_sid| {
                pinned_targets.push(requested_sid);
                Ok((2, WindowsTrayHostOutcome::Started))
            },
        );

        assert!(cleared);
        assert_eq!(pinned_targets, vec![1]);
        assert_eq!(state.last_launched, Some((2, verified.sha256.clone())));

        // Switching back to session 1 must NOT be skipped as already launched.
        assert!(needs_tray_check_for_session(&state, Some(1), 15_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(1), &verified.sha256, 15_000),
            WindowsTrayLaunchDecision::Launch {
                session_id: 1,
                exe_sha256: &verified.sha256,
            }
        );

        // Session 2 IS deduplicated because session 2 actually launched.
        assert!(!needs_tray_check_for_session(&state, Some(2), 15_000));
        assert_eq!(
            decide_windows_tray_launch(&state, Some(2), &verified.sha256, 15_000),
            WindowsTrayLaunchDecision::AlreadyLaunched
        );
    }
}
