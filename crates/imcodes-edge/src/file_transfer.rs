use crate::config::{now_epoch_ms, EdgeConfig};
use crate::enrollment::{generate_random_hex_token, normalize_server_origin};
use base64::{engine::general_purpose::STANDARD as B64, engine::general_purpose::URL_SAFE_NO_PAD as B64URL, Engine};
use futures_util::StreamExt;
use ring::{aead, hkdf, hmac};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::fs::{self, Metadata};
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::Duration;
use url::Url;

pub const MAX_FILE_SIZE: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB
pub const DOWNLOAD_INLINE_MAX_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const DIRECTORY_MAX_ENTRIES: usize = 512;
pub const DIRECTORY_QUERY_MAX_STAT_ENTRIES: usize = 5000;
pub const DENIED_HOME_DIRS: &[&str] = &[".ssh", ".gnupg", ".pki"];
pub const MACHINE_DIRECT_MAX_CONCURRENT: usize = 4;
pub const MACHINE_DIRECT_FRAME_DATA: u8 = 1;
pub const MACHINE_DIRECT_FRAME_FINISH: u8 = 2;
pub const MACHINE_DIRECT_FRAME_START: u8 = 3;
pub const MACHINE_DIRECT_MAX_START_METADATA_BYTES: usize = 2 * 1024;
pub const MACHINE_DIRECT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
pub const MACHINE_DIRECT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
pub const MACHINE_DIRECT_STALL_TIMEOUT: Duration = Duration::from_secs(30);
pub const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAX_CACHED_ATTACHMENTS: usize = 512;

/// Evicts expired attachment entries (`expires_at_ms <= now_ms`) without disturbing live capacity.
pub fn prune_expired_attachments(map: &mut HashMap<String, AttachmentEntry>, now_ms: u64) {
    map.retain(|_, entry| entry.expires_at_ms.is_none_or(|exp| exp > now_ms));
}

/// Prunes expired attachment entries (`expires_at_ms <= now_ms`) first, then evicts the oldest
/// entries when `map.len() >= max_entries` so a subsequent insert keeps `len <= max_entries`.
pub fn prune_attachment_cache(
    map: &mut HashMap<String, AttachmentEntry>,
    now_ms: u64,
    max_entries: usize,
) {
    prune_expired_attachments(map, now_ms);
    if max_entries == 0 {
        map.clear();
        return;
    }
    if map.len() >= max_entries {
        let remove_count = (map.len() - max_entries) + 1;
        let mut ordered: Vec<(String, String, u64)> = map
            .iter()
            .map(|(k, v)| {
                (
                    v.created_at.clone(),
                    k.clone(),
                    v.expires_at_ms.unwrap_or(u64::MAX),
                )
            })
            .collect();
        ordered.sort_by(|a, b| a.0.cmp(&b.0).then(a.2.cmp(&b.2)).then(a.1.cmp(&b.1)));
        for (_, key, _) in ordered.into_iter().take(remove_count) {
            map.remove(&key);
        }
    }
}

pub fn insert_bounded_attachment(
    map: &mut HashMap<String, AttachmentEntry>,
    key: String,
    entry: AttachmentEntry,
    now_ms: u64,
    max_entries: usize,
) {
    prune_expired_attachments(map, now_ms);
    if max_entries == 0 {
        map.clear();
        return;
    }
    if !map.contains_key(&key) && map.len() >= max_entries {
        prune_attachment_cache(map, now_ms, max_entries);
    }
    map.insert(key, entry);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceIdentity {
    pub size: u64,
    pub mtime_ms: u64,
    pub device: u64,
    pub inode: u64,
}

fn identity_u64_to_json(value: u64) -> Value {
    if value <= JS_MAX_SAFE_INTEGER {
        json!(value)
    } else {
        Value::String(value.to_string())
    }
}

/// Serializes `SourceIdentity` with lossless JSON numbers for `<= JS_MAX_SAFE_INTEGER`
/// and canonical decimal strings for larger 64-bit values (such as Windows NTFS file IDs).
pub fn source_identity_to_json(identity: &SourceIdentity) -> Value {
    json!({
        "size": identity.size,
        "mtimeMs": identity.mtime_ms,
        "device": identity_u64_to_json(identity.device),
        "inode": identity_u64_to_json(identity.inode),
    })
}

#[derive(Debug, Clone)]
pub struct AttachmentEntry {
    pub id: String,
    pub source: String, // "upload" | "local"
    pub server_id: String,
    pub daemon_path: PathBuf,
    pub original_name: String,
    pub mime: String,
    pub size: u64,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub expires_at_ms: Option<u64>,
    pub identity: Option<SourceIdentity>,
}

impl AttachmentEntry {
    pub fn to_attachment_ref(&self) -> Value {
        let mut obj = json!({
            "id": self.id,
            "source": self.source,
            "serverId": self.server_id,
            "daemonPath": self.daemon_path.to_string_lossy(),
            "originalName": self.original_name,
            "mime": self.mime,
            "size": self.size,
            "createdAt": self.created_at,
            "downloadable": true,
        });
        if let Some(ref exp) = self.expires_at {
            obj["expiresAt"] = Value::String(exp.clone());
        }
        obj
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct UploadOwner {
    uid: libc::uid_t,
    gid: libc::gid_t,
    supplementary_gids: Vec<libc::gid_t>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EffectiveUploadRoot {
    pub(crate) root_dir: PathBuf,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    home_dir: Option<PathBuf>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    owner: Option<UploadOwner>,
    #[cfg(windows)]
    pub(crate) windows_user_sid: Option<String>,
    #[cfg(windows)]
    pub(crate) windows_private_staging_root: Option<PathBuf>,
    #[cfg(windows)]
    pub(crate) windows_upload_unresolved: bool,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolve_effective_upload_root_unix_with(
    is_root: bool,
    cfg: &EdgeConfig,
    bound_user: Option<&str>,
    lookup: impl Fn(&str) -> Result<crate::user_context::UnixTargetUser, (&'static str, String)>,
) -> EffectiveUploadRoot {
    if is_root {
        if let Ok(Some(target)) =
            crate::user_context::resolve_bound_user_with_lookup(0, true, bound_user, lookup)
        {
            let trimmed = target.home_dir.trim();
            let home = Path::new(trimmed);
            if !trimmed.is_empty() && home.is_absolute() && home != Path::new("/") {
                return EffectiveUploadRoot {
                    root_dir: home.join(".imcodes").join("node").join("uploads"),
                    home_dir: Some(home.to_path_buf()),
                    owner: Some(UploadOwner {
                        uid: target.uid,
                        gid: target.gid,
                        supplementary_gids: target.supplementary_gids,
                    }),
                };
            }
        }
    }
    EffectiveUploadRoot {
        root_dir: cfg.upload_root_dir(),
        home_dir: None,
        owner: None,
    }
}

#[derive(Debug, Clone)]
pub struct FileTransferState {
    pub server_id: String,
    pub server_url: String,
    pub cfg: EdgeConfig,
    pub bound_user: Option<String>,
    pub attachments: Arc<Mutex<HashMap<String, AttachmentEntry>>>,
    pub client_uploads: Arc<Mutex<HashMap<String, AttachmentEntry>>>,
    pub active_direct: Arc<Mutex<HashSet<String>>>,
}

impl FileTransferState {
    pub fn new(server_id: String, server_url: String, cfg: EdgeConfig) -> Self {
        Self {
            server_id,
            server_url,
            cfg,
            bound_user: None,
            attachments: Arc::new(Mutex::new(HashMap::new())),
            client_uploads: Arc::new(Mutex::new(HashMap::new())),
            active_direct: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub fn with_bound_user(mut self, bound_user: Option<String>) -> Self {
        self.bound_user = bound_user;
        self
    }

    fn effective_upload_root(&self) -> EffectiveUploadRoot {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            resolve_effective_upload_root_unix_with(
                crate::config::is_effective_root(),
                &self.cfg,
                self.bound_user.as_deref(),
                crate::user_context::lookup_unix_user,
            )
        }
        #[cfg(windows)]
        {
            let is_system = crate::user_context::is_current_process_system();
            let imcodes_home = std::env::var("IMCODES_HOME").ok();
            let pd = std::env::var("ProgramData").ok();
            let lad = std::env::var("LOCALAPPDATA").ok();
            let sys_drive = std::env::var("SystemDrive").ok();
            let isolated = crate::windows_file_transfer::is_isolated_windows_home_override(
                imcodes_home.as_deref(),
                pd.as_deref(),
                lad.as_deref(),
            );
            let target_sid = if is_system && !isolated {
                crate::user_context::resolve_windows_upload_user_target(self.bound_user.as_deref())
                    .map(|(sid, _)| sid)
            } else {
                None
            };
            let (root_dir, windows_user_sid, windows_private_staging_root, windows_upload_unresolved) =
                crate::windows_file_transfer::plan_effective_upload_root_windows(
                    is_system,
                    isolated,
                    imcodes_home.as_deref(),
                    &self.cfg.state_dir,
                    &self.cfg.upload_root_dir(),
                    pd.as_deref(),
                    sys_drive.as_deref(),
                    target_sid.as_deref(),
                );
            EffectiveUploadRoot {
                root_dir,
                windows_user_sid,
                windows_private_staging_root,
                windows_upload_unresolved,
            }
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        {
            EffectiveUploadRoot {
                root_dir: self.cfg.upload_root_dir(),
            }
        }
    }

    pub async fn insert_attachment(&self, id: String, entry: AttachmentEntry, now_ms: u64) {
        let mut attachments = self.attachments.lock().await;
        insert_bounded_attachment(&mut attachments, id, entry, now_ms, MAX_CACHED_ATTACHMENTS);
    }

    pub async fn insert_uploaded_attachment(
        &self,
        attachment_id: String,
        client_upload_id: Option<&str>,
        entry: AttachmentEntry,
        now_ms: u64,
    ) {
        let mut attachments = self.attachments.lock().await;
        insert_bounded_attachment(
            &mut attachments,
            attachment_id,
            entry.clone(),
            now_ms,
            MAX_CACHED_ATTACHMENTS,
        );
        if let Some(cid) = client_upload_id {
            let mut uploads = self.client_uploads.lock().await;
            insert_bounded_attachment(
                &mut uploads,
                cid.to_string(),
                entry,
                now_ms,
                MAX_CACHED_ATTACHMENTS,
            );
        }
    }

    pub async fn lookup_client_upload(
        &self,
        client_upload_id: &str,
        now_ms: u64,
    ) -> Option<AttachmentEntry> {
        let mut attachments = self.attachments.lock().await;
        prune_expired_attachments(&mut attachments, now_ms);
        let mut uploads = self.client_uploads.lock().await;
        prune_expired_attachments(&mut uploads, now_ms);
        let existing = uploads.get(client_upload_id).cloned()?;
        if !attachments.contains_key(&existing.id) {
            uploads.remove(client_upload_id);
            return None;
        }
        Some(existing)
    }

    pub async fn remove_attachment_and_indexes(&self, attachment_id: &str) {
        let mut attachments = self.attachments.lock().await;
        attachments.remove(attachment_id);
        let mut uploads = self.client_uploads.lock().await;
        uploads.retain(|_, v| v.id != attachment_id);
    }
}

pub fn format_iso8601_utc(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = (epoch_ms % 1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(unix)]
fn passwd_home_dir_for_uid_with_initial(uid: libc::uid_t, initial_buf_size: usize) -> Option<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    const MAX_BUF_SIZE: usize = 1024 * 1024;
    let mut buf_size = initial_buf_size.clamp(1, MAX_BUF_SIZE);

    loop {
        let mut buf = vec![0u8; buf_size];
        let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == 0 {
            if result.is_null() || pwd.pw_dir.is_null() {
                return None;
            }
            let bytes = unsafe { CStr::from_ptr(pwd.pw_dir) }.to_bytes();
            if bytes.is_empty() {
                return None;
            }
            return Some(PathBuf::from(OsStr::from_bytes(bytes)));
        }
        if rc == libc::ERANGE && buf_size < MAX_BUF_SIZE {
            buf_size = buf_size.saturating_mul(2).min(MAX_BUF_SIZE);
            continue;
        }
        return None;
    }
}

#[cfg(unix)]
fn passwd_home_dir_for_uid(uid: libc::uid_t) -> Option<PathBuf> {
    const DEFAULT_BUF_SIZE: usize = 1024;
    let init_size = match unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) } {
        n if n > 0 => (n as usize).max(DEFAULT_BUF_SIZE),
        _ => DEFAULT_BUF_SIZE,
    };
    passwd_home_dir_for_uid_with_initial(uid, init_size)
}

#[cfg(not(windows))]
fn home_dir_from_env_and_fallback(
    env_home: Option<std::ffi::OsString>,
    passwd_fallback: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = env_home.filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    passwd_fallback()
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .or_else(|| match (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH")) {
                (Some(d), Some(p)) => Some(PathBuf::from(d).join(p)),
                _ => None,
            })
    }
    #[cfg(unix)]
    {
        home_dir_from_env_and_fallback(std::env::var_os("HOME"), || {
            let uid = unsafe { libc::geteuid() };
            passwd_home_dir_for_uid(uid)
        })
    }
    #[cfg(all(not(windows), not(unix)))]
    {
        home_dir_from_env_and_fallback(std::env::var_os("HOME"), || None)
    }
}

pub(crate) fn normalize_for_compare(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(target_os = "windows")]
    {
        crate::windows_file_transfer::normalize_windows_compare_str(&s)
    }
    #[cfg(target_os = "macos")]
    {
        let trimmed = s.trim_end_matches(['/', '\\']);
        if trimmed.is_empty() {
            s.to_lowercase()
        } else {
            trimmed.to_lowercase()
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let trimmed = s.trim_end_matches('/');
        if trimmed.is_empty() {
            s
        } else {
            trimmed.to_string()
        }
    }
}

pub(crate) fn is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let r = normalize_for_compare(root);
    let c = normalize_for_compare(candidate);
    if c == r {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    c.starts_with(&format!("{r}{sep}"))
}

fn is_canonical_path_allowed_with_home(real_path: &Path, home: Option<&Path>) -> bool {
    if let Some(home) = home {
        for denied in DENIED_HOME_DIRS {
            let denied_path = home.join(denied);
            if is_same_or_inside(&denied_path, real_path) {
                return false;
            }
            if let Ok(canonical_denied) = fs::canonicalize(&denied_path) {
                if is_same_or_inside(&canonical_denied, real_path) {
                    return false;
                }
            }
        }
        if let Ok(canonical_home) = fs::canonicalize(home) {
            for denied in DENIED_HOME_DIRS {
                if is_same_or_inside(&canonical_home.join(denied), real_path) {
                    return false;
                }
            }
        }
    }
    true
}

/// Checks whether a canonicalized path is allowed (not inside `~/.ssh`, `~/.gnupg`, `~/.pki`).
pub fn is_canonical_path_allowed(real_path: &Path) -> bool {
    is_canonical_path_allowed_with_home(real_path, home_dir().as_deref())
}

pub(crate) fn expand_tilde_path_with_home(
    raw_path: &str,
    resolve_home: impl FnOnce() -> Option<PathBuf>,
) -> Result<PathBuf, &'static str> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("invalid_path");
    }
    if cfg!(windows) && crate::windows_file_transfer::has_windows_device_or_extended_prefix(raw_path)
    {
        return Err("forbidden_path");
    }
    if raw_path == "~" {
        resolve_home().ok_or("not_found")
    } else if let Some(rest) = raw_path
        .strip_prefix("~/")
        .or_else(|| raw_path.strip_prefix("~\\"))
    {
        Ok(resolve_home().ok_or("not_found")?.join(rest))
    } else {
        Ok(PathBuf::from(raw_path))
    }
}

#[allow(dead_code)]
pub fn expand_tilde_path(raw_path: &str) -> Result<PathBuf, &'static str> {
    expand_tilde_path_with_home(raw_path, home_dir)
}

pub fn is_auth_active(auth_rx: &watch::Receiver<bool>) -> bool {
    *auth_rx.borrow()
}

pub async fn wait_auth_revoked(auth_rx: &mut watch::Receiver<bool>) {
    if !*auth_rx.borrow() {
        return;
    }
    while auth_rx.changed().await.is_ok() {
        if !*auth_rx.borrow() {
            return;
        }
    }
    // Sender dropped => treat connection as revoked
}

fn send_if_auth(auth_rx: &watch::Receiver<bool>, tx: &mpsc::UnboundedSender<Value>, msg: Value) {
    if is_auth_active(auth_rx) {
        let _ = tx.send(msg);
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolve_open_fd_real_path(file: &fs::File) -> Result<PathBuf, &'static str> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::io::AsRawFd;
        let mut buf = vec![0u8; libc::PATH_MAX as usize];
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) };
        if rc == -1 {
            return Err("forbidden_path");
        }
        let cstr = unsafe { std::ffi::CStr::from_ptr(buf.as_ptr() as *const libc::c_char) };
        let path_str = cstr.to_str().map_err(|_| "forbidden_path")?;
        return fs::canonicalize(PathBuf::from(path_str)).map_err(|_| "forbidden_path");
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let link = format!("/proc/self/fd/{}", file.as_raw_fd());
        return fs::canonicalize(link).map_err(|_| "forbidden_path");
    }
}

fn resolve_windows_effective_homes(bound_user: Option<&str>) -> (Option<PathBuf>, Option<PathBuf>) {
    #[cfg(windows)]
    {
        let is_system = crate::user_context::is_current_process_system();
        let imcodes_home = std::env::var("IMCODES_HOME").ok();
        let pd = std::env::var("ProgramData").ok();
        let lad = std::env::var("LOCALAPPDATA").ok();
        let isolated = crate::windows_file_transfer::is_isolated_windows_home_override(
            imcodes_home.as_deref(),
            pd.as_deref(),
            lad.as_deref(),
        );
        let daemon_home = home_dir();
        if is_system && !isolated {
            if let Some((_, Some(profile))) =
                crate::user_context::resolve_windows_upload_user_target(bound_user)
            {
                return (Some(profile), daemon_home);
            }
        }
        (daemon_home, None)
    }
    #[cfg(not(windows))]
    {
        let _ = bound_user;
        (home_dir(), None)
    }
}

/// Opens a regular file using O_NOFOLLOW (macOS/Linux) or Win32 handle-reparse checks (Windows)
/// and validates its open OS handle identity and canonical realpath before returning the same
/// `tokio::fs::File` (preventing path-reopen TOCTOU).
pub fn open_authorized_regular_file(
    raw_path: &Path,
    expected_identity: Option<&SourceIdentity>,
    require_under: Option<&Path>,
) -> Result<(tokio::fs::File, PathBuf, SourceIdentity), &'static str> {
    open_authorized_regular_file_with_policy(
        raw_path,
        expected_identity,
        require_under,
        &home_dir,
        None,
    )
}

fn open_authorized_regular_file_with_policy(
    raw_path: &Path,
    expected_identity: Option<&SourceIdentity>,
    require_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
    extra_denied_home: Option<&Path>,
) -> Result<(tokio::fs::File, PathBuf, SourceIdentity), &'static str> {
    #[cfg(target_os = "windows")]
    {
        return crate::windows_file_transfer::win32::open_authorized_regular_file_win(
            raw_path,
            expected_identity,
            require_under,
            resolve_home,
            extra_denied_home,
        );
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (
            raw_path,
            expected_identity,
            require_under,
            resolve_home,
            extra_denied_home,
        );
        return Err("unsupported_platform");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let path_str = raw_path.to_str().ok_or("invalid_path")?;
        let expanded = expand_tilde_path_with_home(path_str, resolve_home)?;

        let mut opts = fs::OpenOptions::new();
        opts.read(true).custom_flags(libc::O_NOFOLLOW);

        let std_file = opts.open(&expanded).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => "not_found",
            std::io::ErrorKind::PermissionDenied => "forbidden_path",
            _ => {
                if e.raw_os_error() == Some(libc::ELOOP) {
                    return "forbidden_path";
                }
                "download_failed"
            }
        })?;

        let meta = std_file.metadata().map_err(|_| "download_failed")?;
        if !meta.is_file() {
            return Err("not_regular_file");
        }
        if meta.len() > MAX_FILE_SIZE {
            return Err("file_too_large");
        }
        let real_path = resolve_open_fd_real_path(&std_file)?;
        let effective_home = resolve_home();
        if !is_canonical_path_allowed_with_homes(
            &real_path,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err("forbidden_path");
        }
        if let Some(root) = require_under {
            let canon_root = fs::canonicalize(root).map_err(|_| "forbidden_path")?;
            if !is_same_or_inside(&canon_root, &real_path) {
                return Err("forbidden");
            }
        }
        let identity = extract_source_identity(&meta);
        if let Some(exp) = expected_identity {
            if identity.size != exp.size
                || identity.mtime_ms != exp.mtime_ms
                || identity.device != exp.device
                || identity.inode != exp.inode
            {
                return Err("file_changed");
            }
        }
        Ok((tokio::fs::File::from_std(std_file), real_path, identity))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DirOpenError {
    pub(crate) wire_code: &'static str,
    pub(crate) permission_denied: bool,
}

pub(crate) fn make_lexical_absolute_path(path: &Path) -> Option<PathBuf> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => normalized.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized.file_name().is_some() {
                    normalized.pop();
                }
            }
            Component::Normal(seg) => normalized.push(seg),
        }
    }
    normalized.is_absolute().then_some(normalized)
}

pub(crate) fn is_canonical_path_allowed_with_homes(real_path: &Path, homes: &[Option<&Path>]) -> bool {
    homes
        .iter()
        .flatten()
        .all(|home| is_canonical_path_allowed_with_home(real_path, Some(home)))
}

fn open_authorized_directory_detailed_with_policy(
    raw_path: &Path,
    must_be_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
    extra_denied_home: Option<&Path>,
) -> Result<(fs::File, PathBuf, SourceIdentity), DirOpenError> {
    #[cfg(target_os = "windows")]
    {
        return crate::windows_file_transfer::win32::open_authorized_directory_win(
            raw_path,
            must_be_under,
            resolve_home,
            extra_denied_home,
        );
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (raw_path, must_be_under, resolve_home, extra_denied_home);
        return Err(DirOpenError {
            wire_code: "unsupported_platform",
            permission_denied: false,
        });
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let path_str = raw_path.to_str().ok_or(DirOpenError {
            wire_code: "invalid_path",
            permission_denied: false,
        })?;
        let expanded = expand_tilde_path_with_home(path_str, resolve_home).map_err(|code| {
            DirOpenError {
                wire_code: code,
                permission_denied: false,
            }
        })?;

        let mut opts = fs::OpenOptions::new();
        opts.read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);

        let dir_file = opts.open(&expanded).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => DirOpenError {
                wire_code: "not_found",
                permission_denied: false,
            },
            std::io::ErrorKind::PermissionDenied => {
                let effective_home = resolve_home();
                let lex_allowed = make_lexical_absolute_path(&expanded)
                    .map(|p| {
                        is_canonical_path_allowed_with_homes(
                            &p,
                            &[effective_home.as_deref(), extra_denied_home],
                        )
                    })
                    .unwrap_or(false);
                DirOpenError {
                    wire_code: "forbidden_path",
                    permission_denied: lex_allowed,
                }
            }
            _ => {
                if e.raw_os_error() == Some(libc::ENOTDIR) {
                    return DirOpenError {
                        wire_code: "not_directory",
                        permission_denied: false,
                    };
                }
                DirOpenError {
                    wire_code: "forbidden_path",
                    permission_denied: false,
                }
            }
        })?;

        let meta = dir_file.metadata().map_err(|_| DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: false,
        })?;
        if !meta.is_dir() {
            return Err(DirOpenError {
                wire_code: "not_directory",
                permission_denied: false,
            });
        }
        let real_path = resolve_open_fd_real_path(&dir_file).map_err(|code| DirOpenError {
            wire_code: code,
            permission_denied: false,
        })?;
        let effective_home = resolve_home();
        if !is_canonical_path_allowed_with_homes(
            &real_path,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err(DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            });
        }
        if let Some(root) = must_be_under {
            let canon_root = fs::canonicalize(root).map_err(|_| DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            })?;
            if !is_same_or_inside(&canon_root, &real_path) {
                return Err(DirOpenError {
                    wire_code: "forbidden",
                    permission_denied: false,
                });
            }
        }
        Ok((dir_file, real_path, extract_source_identity(&meta)))
    }
}

fn open_authorized_directory_detailed(
    raw_path: &Path,
    must_be_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
) -> Result<(fs::File, PathBuf, SourceIdentity), DirOpenError> {
    open_authorized_directory_detailed_with_policy(raw_path, must_be_under, resolve_home, None)
}

fn open_authorized_directory_with_home(
    raw_path: &Path,
    must_be_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
) -> Result<(fs::File, PathBuf, SourceIdentity), &'static str> {
    open_authorized_directory_detailed(raw_path, must_be_under, resolve_home)
        .map_err(|e| e.wire_code)
}

/// Opens a directory with O_NOFOLLOW | O_DIRECTORY and verifies its open OS handle realpath.
pub fn open_authorized_directory(
    raw_path: &Path,
    must_be_under: Option<&Path>,
) -> Result<(fs::File, PathBuf, SourceIdentity), &'static str> {
    open_authorized_directory_with_home(raw_path, must_be_under, &home_dir)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[derive(Clone)]
struct OwnedUploadRootAnchor {
    home_dir: PathBuf,
    owner: UploadOwner,
    uploads_identity: SourceIdentity,
    attachment_id: String,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn same_dir_identity(a: &SourceIdentity, b: &SourceIdentity) -> bool {
    a.device == b.device && a.inode == b.inode
}

pub(crate) struct AuthorizedStagingDir {
    #[cfg(not(windows))]
    pub(crate) dir_handle: fs::File,
    #[cfg(windows)]
    pub(crate) dir_handle: std::sync::Mutex<Option<fs::File>>,
    pub(crate) dir_identity: SourceIdentity,
    pub(crate) part_name: String,
    pub(crate) dir_path: PathBuf,
    #[cfg(windows)]
    pub(crate) authorized_real_dir: PathBuf,
    pub(crate) empty_cleanup_root: Option<PathBuf>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    owned_anchor: Option<OwnedUploadRootAnchor>,
    #[cfg(windows)]
    pub(crate) windows_publish: Option<crate::windows_file_transfer::win32::WindowsCrossRootPublish>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn unlinkat_empty_dir(parent_dir: &fs::File, name: &str) {
    use std::os::unix::io::AsRawFd;
    if let Ok(c_name) = std::ffi::CString::new(name) {
        unsafe {
            libc::unlinkat(parent_dir.as_raw_fd(), c_name.as_ptr(), libc::AT_REMOVEDIR);
        }
    }
}

fn cleanup_empty_staged_dir(staged_dir: &Path, upload_root: &Path) {
    if staged_dir == upload_root {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        crate::windows_file_transfer::win32::cleanup_empty_staged_dir_win(staged_dir, upload_root);
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (staged_dir, upload_root);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        // Reject symlinks on BOTH upload_root and staged_dir by opening both with
        // O_DIRECTORY | O_NOFOLLOW instead of calling fs::canonicalize(upload_root).
        let Ok((root_handle, real_root, root_id)) = open_authorized_directory(upload_root, None) else {
            return;
        };
        let Ok((_dir_handle, real_dir, _)) =
            open_authorized_directory(staged_dir, Some(&real_root))
        else {
            return;
        };
        if real_dir == real_root || !is_same_or_inside(&real_root, &real_dir) {
            return;
        }
        let Some(child_name) = real_dir.file_name().and_then(|s| s.to_str()) else {
            return;
        };
        let Some(parent_path) = real_dir.parent() else {
            return;
        };
        if parent_path == real_root {
            unlinkat_empty_dir(&root_handle, child_name);
        } else if let Ok((parent_handle, _real_parent, parent_id)) =
            open_authorized_directory(parent_path, Some(&real_root))
        {
            if same_dir_identity(&parent_id, &root_id) {
                unlinkat_empty_dir(&root_handle, child_name);
            } else {
                unlinkat_empty_dir(&parent_handle, child_name);
            }
        }
    }
}

impl AuthorizedStagingDir {
    fn cleanup_part(&self) {
        #[cfg(target_os = "windows")]
        {
            crate::windows_file_transfer::win32::cleanup_part_win(self);
            return;
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use std::os::unix::io::AsRawFd;
            if let Ok(c_part) = std::ffi::CString::new(self.part_name.as_str()) {
                unsafe {
                    libc::unlinkat(self.dir_handle.as_raw_fd(), c_part.as_ptr(), 0);
                }
            }
            if let Some(ref anchor) = self.owned_anchor {
                if let Ok(verified) = open_owned_upload_chain_existing(
                    &anchor.home_dir,
                    &anchor.owner,
                    Some(&anchor.attachment_id),
                ) {
                    if same_dir_identity(&verified.uploads_identity, &anchor.uploads_identity)
                        && verified
                            .staged_identity
                            .as_ref()
                            .is_some_and(|id| same_dir_identity(id, &self.dir_identity))
                    {
                        unlinkat_empty_dir(&verified.uploads_fd, &anchor.attachment_id);
                    }
                }
                return;
            }
        }
        #[cfg(not(target_os = "windows"))]
        if let Some(ref upload_root) = self.empty_cleanup_root {
            cleanup_empty_staged_dir(&self.dir_path, upload_root);
        }
    }
}

fn default_transfer_http_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(300))
}

fn build_transfer_http_client_with(
    builder: reqwest::ClientBuilder,
) -> Result<reqwest::Client, reqwest::Error> {
    builder.build()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn libc_fchown(fd: std::os::unix::io::RawFd, uid: libc::uid_t, gid: libc::gid_t) -> std::io::Result<()> {
    let rc = unsafe { libc::fchown(fd, uid, gid) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn libc_fchmod(fd: std::os::unix::io::RawFd, mode: libc::mode_t) -> std::io::Result<()> {
    let rc = unsafe { libc::fchmod(fd, mode) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct VerifiedOwnedUploadChain {
    uploads_fd: fs::File,
    uploads_identity: SourceIdentity,
    uploads_real_path: PathBuf,
    staged_fd: Option<fs::File>,
    staged_identity: Option<SourceIdentity>,
    staged_real_path: Option<PathBuf>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn validate_existing_owned_subdir(
    dir_file: fs::File,
    mode: libc::mode_t,
    owner: &UploadOwner,
    strict_mode: bool,
) -> Result<(fs::File, SourceIdentity), &'static str> {
    use std::os::unix::fs::MetadataExt;

    let meta = dir_file.metadata().map_err(|_| "forbidden_path")?;
    if !meta.is_dir() || meta.uid() != owner.uid {
        return Err("forbidden_path");
    }
    if !crate::user_context::unix_dir_mode_allows_enter(
        &meta,
        owner.uid,
        owner.gid,
        &owner.supplementary_gids,
    ) {
        return Err("forbidden_path");
    }
    if strict_mode {
        let cur_mode = meta.mode() as libc::mode_t & 0o777;
        if cur_mode != mode {
            return Err("forbidden_path");
        }
    }
    let id = extract_source_identity(&meta);
    Ok((dir_file, id))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn open_existing_owned_subdir(
    parent_dir: &fs::File,
    name: &str,
    mode: libc::mode_t,
    owner: &UploadOwner,
    strict_mode: bool,
) -> Result<(fs::File, SourceIdentity), &'static str> {
    use std::os::unix::io::{AsRawFd, FromRawFd};

    if name.is_empty() || name.contains('/') || name.contains('\0') || name == "." || name == ".." {
        return Err("invalid_path");
    }
    let c_name = std::ffi::CString::new(name).map_err(|_| "invalid_path")?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let existing_fd = unsafe { libc::openat(parent_dir.as_raw_fd(), c_name.as_ptr(), flags) };
    if existing_fd < 0 {
        let err = std::io::Error::last_os_error();
        if matches!(
            err.raw_os_error(),
            Some(libc::ENOENT)
                | Some(libc::ELOOP)
                | Some(libc::ENOTDIR)
                | Some(libc::EACCES)
                | Some(libc::EPERM)
        ) {
            return Err("forbidden_path");
        }
        return Err("mkdir_failed");
    }
    let dir_file = unsafe { fs::File::from_raw_fd(existing_fd) };
    validate_existing_owned_subdir(dir_file, mode, owner, strict_mode)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn is_forbidden_unix_errno(err: libc::c_int) -> bool {
    matches!(
        err,
        libc::ENOENT | libc::ELOOP | libc::ENOTDIR | libc::EACCES | libc::EPERM
    )
}

/// Async-signal-safe helper executed strictly inside the privilege-dropped `fork()` child.
#[cfg(any(target_os = "macos", target_os = "linux"))]
unsafe fn child_open_or_create_owned_dir(
    parent_fd: libc::c_int,
    c_name: *const libc::c_char,
    expected_uid: libc::uid_t,
    strict_mode: bool,
) -> Result<libc::c_int, libc::c_int> {
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let mut fd = libc::openat(parent_fd, c_name, flags);
    if fd < 0 {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err != libc::ENOENT {
            return Err(if is_forbidden_unix_errno(err) { 2 } else { 3 });
        }
        if libc::mkdirat(parent_fd, c_name, 0o700 as libc::mode_t) != 0 {
            let mk_err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if mk_err != libc::EEXIST {
                return Err(if is_forbidden_unix_errno(mk_err) {
                    2
                } else {
                    3
                });
            }
        }
        fd = libc::openat(parent_fd, c_name, flags);
        if fd < 0 {
            let open_err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            return Err(if is_forbidden_unix_errno(open_err) {
                2
            } else {
                3
            });
        }
    }

    let mut st: libc::stat = std::mem::zeroed();
    if libc::fstat(fd, &mut st) != 0 {
        libc::close(fd);
        return Err(2);
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR || st.st_uid != expected_uid {
        libc::close(fd);
        return Err(2);
    }
    if strict_mode {
        let cur_mode = st.st_mode & (0o777 as libc::mode_t);
        if (cur_mode & (0o700 as libc::mode_t)) != (0o700 as libc::mode_t) {
            libc::close(fd);
            return Err(2);
        }
        if (cur_mode & (0o077 as libc::mode_t)) != 0 {
            if libc::fchmod(fd, 0o700 as libc::mode_t) != 0 {
                libc::close(fd);
                return Err(4);
            }
        }
    }
    Ok(fd)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn ensure_owned_upload_chain_as_owner(
    home_dir: &Path,
    owner: &UploadOwner,
    attachment_id: &str,
) -> Result<(), &'static str> {
    use std::os::unix::ffi::OsStrExt;

    if attachment_id.is_empty()
        || attachment_id.contains('/')
        || attachment_id.contains('\0')
        || attachment_id == "."
        || attachment_id == ".."
    {
        return Err("invalid_path");
    }
    if !crate::user_context::unix_path_allows_enter(
        home_dir,
        owner.uid,
        owner.gid,
        &owner.supplementary_gids,
    ) {
        return Err("forbidden_path");
    }

    let c_home = std::ffi::CString::new(home_dir.as_os_str().as_bytes()).map_err(|_| "invalid_path")?;
    let c_imcodes = std::ffi::CString::new(".imcodes").map_err(|_| "invalid_path")?;
    let c_node = std::ffi::CString::new("node").map_err(|_| "invalid_path")?;
    let c_uploads = std::ffi::CString::new("uploads").map_err(|_| "invalid_path")?;
    let c_att = std::ffi::CString::new(attachment_id).map_err(|_| "invalid_path")?;

    let should_drop_privs = unsafe { libc::geteuid() } == 0 && owner.uid != 0;
    let uid = owner.uid;
    let gid = owner.gid;
    let supp_len = owner.supplementary_gids.len();
    let supp_ptr = if supp_len == 0 {
        std::ptr::null()
    } else {
        owner.supplementary_gids.as_ptr()
    };

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err("mkdir_failed");
    }
    if pid == 0 {
        // Child executes ONLY async-signal-safe syscalls after fork().
        unsafe {
            if should_drop_privs {
                if libc::setgroups(supp_len as _, supp_ptr) != 0 {
                    libc::_exit(5);
                }
                if libc::setgid(gid) != 0 {
                    libc::_exit(5);
                }
                if libc::setuid(uid) != 0 {
                    libc::_exit(5);
                }
            }
            libc::umask(0o077);
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let home_fd = libc::open(c_home.as_ptr(), flags);
            if home_fd < 0 {
                let err = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                libc::_exit(if is_forbidden_unix_errno(err) { 2 } else { 3 });
            }
            let mut home_st: libc::stat = std::mem::zeroed();
            if libc::fstat(home_fd, &mut home_st) != 0
                || (home_st.st_mode & libc::S_IFMT) != libc::S_IFDIR
                || (home_st.st_uid != uid && home_st.st_uid != 0)
            {
                libc::close(home_fd);
                libc::_exit(2);
            }

            let imcodes_fd = match child_open_or_create_owned_dir(home_fd, c_imcodes.as_ptr(), uid, false) {
                Ok(fd) => {
                    libc::close(home_fd);
                    fd
                }
                Err(code) => {
                    libc::close(home_fd);
                    libc::_exit(code);
                }
            };
            let node_fd = match child_open_or_create_owned_dir(imcodes_fd, c_node.as_ptr(), uid, false) {
                Ok(fd) => {
                    libc::close(imcodes_fd);
                    fd
                }
                Err(code) => {
                    libc::close(imcodes_fd);
                    libc::_exit(code);
                }
            };
            let uploads_fd = match child_open_or_create_owned_dir(node_fd, c_uploads.as_ptr(), uid, true) {
                Ok(fd) => {
                    libc::close(node_fd);
                    fd
                }
                Err(code) => {
                    libc::close(node_fd);
                    libc::_exit(code);
                }
            };
            let att_fd = match child_open_or_create_owned_dir(uploads_fd, c_att.as_ptr(), uid, true) {
                Ok(fd) => {
                    libc::close(uploads_fd);
                    fd
                }
                Err(code) => {
                    libc::close(uploads_fd);
                    libc::_exit(code);
                }
            };
            libc::close(att_fd);
            libc::_exit(0);
        }
    }

    let mut status: libc::c_int = 0;
    loop {
        let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
        if waited < 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            if err == libc::EINTR {
                continue;
            }
            return Err("mkdir_failed");
        }
        break;
    }

    if !libc::WIFEXITED(status) {
        return Err("mkdir_failed");
    }
    match libc::WEXITSTATUS(status) {
        0 => Ok(()),
        2 | 5 => Err("forbidden_path"),
        4 => Err("chmod_failed"),
        _ => Err("mkdir_failed"),
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn open_owned_upload_chain_existing(
    home_dir: &Path,
    owner: &UploadOwner,
    attachment_id: Option<&str>,
) -> Result<VerifiedOwnedUploadChain, &'static str> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    if !crate::user_context::unix_path_allows_enter(
        home_dir,
        owner.uid,
        owner.gid,
        &owner.supplementary_gids,
    ) {
        return Err("forbidden_path");
    }

    let mut home_opts = fs::OpenOptions::new();
    home_opts
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC);
    let home_fd = home_opts.open(home_dir).map_err(|_| "forbidden_path")?;
    let home_meta = home_fd.metadata().map_err(|_| "forbidden_path")?;
    if !home_meta.is_dir()
        || (home_meta.uid() != owner.uid && home_meta.uid() != 0)
        || !crate::user_context::unix_dir_mode_allows_enter(
            &home_meta,
            owner.uid,
            owner.gid,
            &owner.supplementary_gids,
        )
    {
        return Err("forbidden_path");
    }

    let (imcodes_fd, _) =
        open_existing_owned_subdir(&home_fd, ".imcodes", 0o700 as libc::mode_t, owner, false)?;
    let (node_fd, _) =
        open_existing_owned_subdir(&imcodes_fd, "node", 0o700 as libc::mode_t, owner, false)?;
    let (uploads_fd, uploads_identity) =
        open_existing_owned_subdir(&node_fd, "uploads", 0o700 as libc::mode_t, owner, true)?;
    let uploads_real_path = resolve_open_fd_real_path(&uploads_fd)?;

    let (staged_fd, staged_identity, staged_real_path) = if let Some(att_id) = attachment_id {
        let (s_fd, s_id) = open_existing_owned_subdir(
            &uploads_fd,
            att_id,
            0o700 as libc::mode_t,
            owner,
            true,
        )?;
        let s_real = resolve_open_fd_real_path(&s_fd)?;
        (Some(s_fd), Some(s_id), Some(s_real))
    } else {
        (None, None, None)
    };

    Ok(VerifiedOwnedUploadChain {
        uploads_fd,
        uploads_identity,
        uploads_real_path,
        staged_fd,
        staged_identity,
        staged_real_path,
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn create_staged_file_on_dir_handle_with<Fchown, Fchmod>(
    dir_handle: fs::File,
    dir_identity: SourceIdentity,
    dir_path: PathBuf,
    empty_cleanup_root: Option<PathBuf>,
    owned_anchor: Option<OwnedUploadRootAnchor>,
    safe_name: &str,
    owner: Option<&UploadOwner>,
    fchown_fn: &mut Fchown,
    fchmod_fn: &mut Fchmod,
) -> Result<(AuthorizedStagingDir, tokio::fs::File), &'static str>
where
    Fchown: FnMut(std::os::unix::io::RawFd, libc::uid_t, libc::gid_t) -> std::io::Result<()>,
    Fchmod: FnMut(std::os::unix::io::RawFd, libc::mode_t) -> std::io::Result<()>,
{
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let part_name = format!(
        ".{}.part-{}",
        safe_name,
        generate_random_hex_token(6).unwrap_or_else(|_| "0".into())
    );
    let c_part = std::ffi::CString::new(part_name.as_str()).map_err(|_| "invalid_filename")?;
    let raw_fd = unsafe {
        libc::openat(
            dir_handle.as_raw_fd(),
            c_part.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
            0o600 as libc::c_uint,
        )
    };
    if raw_fd < 0 {
        return Err("create_file");
    }
    let std_part = unsafe { fs::File::from_raw_fd(raw_fd) };
    if let Some(target) = owner {
        if fchown_fn(std_part.as_raw_fd(), target.uid, target.gid).is_err()
            || fchmod_fn(std_part.as_raw_fd(), 0o600 as libc::mode_t).is_err()
        {
            drop(std_part);
            unsafe {
                libc::unlinkat(dir_handle.as_raw_fd(), c_part.as_ptr(), 0);
            }
            return Err("chown_failed");
        }
    }
    let ctx = AuthorizedStagingDir {
        dir_handle,
        dir_identity,
        part_name,
        dir_path,
        empty_cleanup_root,
        owned_anchor,
    };
    Ok((ctx, tokio::fs::File::from_std(std_part)))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stage_owned_upload_file_with_ensure<Fensure, Fchown, Fchmod>(
    home_dir: &Path,
    owner: &UploadOwner,
    attachment_id: &str,
    safe_name: &str,
    ensure_fn: &mut Fensure,
    fchown_fn: &mut Fchown,
    fchmod_fn: &mut Fchmod,
) -> Result<(AuthorizedStagingDir, tokio::fs::File, PathBuf), &'static str>
where
    Fensure: FnMut(&Path, &UploadOwner, &str) -> Result<(), &'static str>,
    Fchown: FnMut(std::os::unix::io::RawFd, libc::uid_t, libc::gid_t) -> std::io::Result<()>,
    Fchmod: FnMut(std::os::unix::io::RawFd, libc::mode_t) -> std::io::Result<()>,
{
    ensure_fn(home_dir, owner, attachment_id)?;
    let mut chain = open_owned_upload_chain_existing(home_dir, owner, Some(attachment_id))?;
    let staged_fd = chain.staged_fd.take().ok_or("mkdir_failed")?;
    let staged_identity = chain.staged_identity.take().ok_or("mkdir_failed")?;
    let staged_real_path = chain.staged_real_path.take().ok_or("mkdir_failed")?;
    let uploads_real_path = chain.uploads_real_path.clone();
    let anchor = OwnedUploadRootAnchor {
        home_dir: home_dir.to_path_buf(),
        owner: owner.clone(),
        uploads_identity: chain.uploads_identity.clone(),
        attachment_id: attachment_id.to_string(),
    };
    match create_staged_file_on_dir_handle_with(
        staged_fd,
        staged_identity,
        staged_real_path,
        Some(uploads_real_path.clone()),
        Some(anchor),
        safe_name,
        Some(owner),
        fchown_fn,
        fchmod_fn,
    ) {
        Ok((ctx, file)) => Ok((ctx, file, uploads_real_path)),
        Err(err) => {
            unlinkat_empty_dir(&chain.uploads_fd, attachment_id);
            Err(err)
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stage_owned_upload_file_with<Fchown, Fchmod>(
    home_dir: &Path,
    owner: &UploadOwner,
    attachment_id: &str,
    safe_name: &str,
    fchown_fn: &mut Fchown,
    fchmod_fn: &mut Fchmod,
) -> Result<(AuthorizedStagingDir, tokio::fs::File, PathBuf), &'static str>
where
    Fchown: FnMut(std::os::unix::io::RawFd, libc::uid_t, libc::gid_t) -> std::io::Result<()>,
    Fchmod: FnMut(std::os::unix::io::RawFd, libc::mode_t) -> std::io::Result<()>,
{
    stage_owned_upload_file_with_ensure(
        home_dir,
        owner,
        attachment_id,
        safe_name,
        &mut ensure_owned_upload_chain_as_owner,
        fchown_fn,
        fchmod_fn,
    )
}

async fn stage_default_upload_file(
    upload_ctx: &EffectiveUploadRoot,
    attachment_id: &str,
    safe_name: &str,
    bound_user: Option<&str>,
) -> Result<(AuthorizedStagingDir, tokio::fs::File, Option<PathBuf>), &'static str> {
    #[cfg(windows)]
    {
        let (eff_home, extra_home) = resolve_windows_effective_homes(bound_user);
        return crate::windows_file_transfer::win32::stage_default_upload_file_win(
            upload_ctx,
            attachment_id,
            safe_name,
            eff_home,
            extra_home,
        )
        .await;
    }

    #[cfg(not(windows))]
    let _ = bound_user;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if let (Some(ref home_dir), Some(ref owner)) = (&upload_ctx.home_dir, &upload_ctx.owner) {
        let (ctx, file, root) = stage_owned_upload_file_with(
            home_dir,
            owner,
            attachment_id,
            safe_name,
            &mut libc_fchown,
            &mut libc_fchmod,
        )?;
        return Ok((ctx, file, Some(root)));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let staged_dir = upload_ctx.root_dir.join(attachment_id);
        if tokio::fs::create_dir_all(&staged_dir).await.is_err() {
            return Err("mkdir_failed");
        }
        match create_staged_file_in_authorized_dir(&staged_dir, safe_name, Some(&upload_ctx.root_dir))
        {
            Ok((ctx, file)) => Ok((ctx, file, Some(upload_ctx.root_dir.clone()))),
            Err(e) => {
                cleanup_empty_staged_dir(&staged_dir, &upload_ctx.root_dir);
                Err(e)
            }
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (upload_ctx, attachment_id, safe_name);
        Err("unsupported_platform")
    }
}

fn create_staged_file_in_authorized_dir(
    dest_dir: &Path,
    safe_name: &str,
    must_be_under: Option<&Path>,
) -> Result<(AuthorizedStagingDir, tokio::fs::File), &'static str> {
    create_staged_file_in_authorized_dir_with_policy(
        dest_dir,
        safe_name,
        must_be_under,
        &home_dir,
        None,
    )
}

fn create_staged_file_in_authorized_dir_with_policy(
    dest_dir: &Path,
    safe_name: &str,
    must_be_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
    extra_denied_home: Option<&Path>,
) -> Result<(AuthorizedStagingDir, tokio::fs::File), &'static str> {
    #[cfg(target_os = "windows")]
    {
        return crate::windows_file_transfer::win32::create_staged_file_in_authorized_dir_win(
            dest_dir,
            safe_name,
            must_be_under,
            resolve_home,
            extra_denied_home,
        );
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (dest_dir, safe_name, must_be_under, resolve_home, extra_denied_home);
        Err("unsupported_platform")
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        if let Some(root) = must_be_under {
            let _ = open_authorized_directory_detailed_with_policy(
                root,
                None,
                resolve_home,
                extra_denied_home,
            )
            .map_err(|e| e.wire_code)?;
        }
        let (dir_handle, _real_dir, dir_identity) =
            open_authorized_directory_detailed_with_policy(
                dest_dir,
                must_be_under,
                resolve_home,
                extra_denied_home,
            )
            .map_err(|e| e.wire_code)?;
        create_staged_file_on_dir_handle_with(
            dir_handle,
            dir_identity,
            dest_dir.to_path_buf(),
            must_be_under.map(|p| p.to_path_buf()),
            None,
            safe_name,
            None,
            &mut libc_fchown,
            &mut libc_fchmod,
        )
    }
}

fn commit_staged_file_in_authorized_dir(
    ctx: &AuthorizedStagingDir,
    final_name: &str,
    must_be_under: Option<&Path>,
) -> Result<(PathBuf, SourceIdentity), &'static str> {
    commit_staged_file_in_authorized_dir_with_policy(
        ctx,
        final_name,
        must_be_under,
        &home_dir,
        None,
    )
}

fn commit_staged_file_in_authorized_dir_with_policy(
    ctx: &AuthorizedStagingDir,
    final_name: &str,
    must_be_under: Option<&Path>,
    resolve_home: &dyn Fn() -> Option<PathBuf>,
    extra_denied_home: Option<&Path>,
) -> Result<(PathBuf, SourceIdentity), &'static str> {
    #[cfg(target_os = "windows")]
    {
        return crate::windows_file_transfer::win32::commit_staged_file_in_authorized_dir_win(
            ctx,
            final_name,
            must_be_under,
            resolve_home,
            extra_denied_home,
        );
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (ctx, final_name, must_be_under, resolve_home, extra_denied_home);
        return Err("unsupported_platform");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let _ = (resolve_home, extra_denied_home);
        use std::os::unix::io::AsRawFd;
        let cur_meta = ctx.dir_handle.metadata().map_err(|_| "rename_failed")?;
        let cur_id = extract_source_identity(&cur_meta);
        if !same_dir_identity(&cur_id, &ctx.dir_identity) {
            return Err("forbidden_path");
        }
        let real_dir = resolve_open_fd_real_path(&ctx.dir_handle)?;
        if !is_canonical_path_allowed(&real_dir) {
            return Err("forbidden_path");
        }
        if let Some(ref anchor) = ctx.owned_anchor {
            let verified = open_owned_upload_chain_existing(
                &anchor.home_dir,
                &anchor.owner,
                Some(&anchor.attachment_id),
            )?;
            if !same_dir_identity(&verified.uploads_identity, &anchor.uploads_identity)
                || !verified
                    .staged_identity
                    .as_ref()
                    .is_some_and(|id| same_dir_identity(id, &ctx.dir_identity))
            {
                return Err("forbidden_path");
            }
        } else if let Some(root) = must_be_under {
            let (_root_fd, canon_root, _) = open_authorized_directory(root, None)?;
            if !is_same_or_inside(&canon_root, &real_dir) {
                return Err("forbidden");
            }
        }
        let dir_fd = ctx.dir_handle.as_raw_fd();
        let c_src = std::ffi::CString::new(ctx.part_name.as_str()).map_err(|_| "invalid_filename")?;
        let c_dst = std::ffi::CString::new(final_name).map_err(|_| "invalid_filename")?;

        let mut existing_stat: libc::stat = unsafe { std::mem::zeroed() };
        let existing_rc = unsafe {
            libc::fstatat(dir_fd, c_dst.as_ptr(), &mut existing_stat, libc::AT_SYMLINK_NOFOLLOW)
        };
        if existing_rc == 0 && (existing_stat.st_mode & libc::S_IFMT) == libc::S_IFLNK {
            return Err("forbidden_path");
        }

        let rc = unsafe { libc::renameat(dir_fd, c_src.as_ptr(), dir_fd, c_dst.as_ptr()) };
        if rc != 0 {
            return Err("rename_failed");
        }

        let mut final_stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(dir_fd, c_dst.as_ptr(), &mut final_stat, libc::AT_SYMLINK_NOFOLLOW)
        } != 0
            || (final_stat.st_mode & libc::S_IFMT) != libc::S_IFREG
        {
            return Err("forbidden_path");
        }
        if let Some(ref anchor) = ctx.owned_anchor {
            if final_stat.st_uid != anchor.owner.uid
                || (final_stat.st_mode as libc::mode_t & 0o777) != 0o600
            {
                return Err("forbidden_path");
            }
        }
        let mtime_ms = (final_stat.st_mtime as u64)
            .saturating_mul(1000)
            .saturating_add((final_stat.st_mtime_nsec as u64) / 1_000_000);
        let id = SourceIdentity {
            size: final_stat.st_size as u64,
            mtime_ms,
            device: final_stat.st_dev as u64,
            inode: final_stat.st_ino as u64,
        };
        Ok((real_dir.join(final_name), id))
    }
}

fn delete_authorized_file_for_root(
    entry: &AttachmentEntry,
    upload_ctx: &EffectiveUploadRoot,
) -> Result<(), &'static str> {
    #[cfg(windows)]
    if upload_ctx.windows_upload_unresolved {
        return Err("forbidden");
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if let (Some(ref home_dir), Some(ref owner)) = (&upload_ctx.home_dir, &upload_ctx.owner) {
        use std::os::unix::io::AsRawFd;
        if entry.source != "upload" {
            return Err("forbidden");
        }
        let parent = entry.daemon_path.parent().ok_or("forbidden")?;
        if parent.file_name().and_then(|s| s.to_str()) != Some(entry.id.as_str()) {
            return Err("forbidden");
        }
        let file_name = entry
            .daemon_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("forbidden")?;
        let verified =
            open_owned_upload_chain_existing(home_dir, owner, Some(&entry.id))
                .map_err(|e| if e == "forbidden_path" { "forbidden" } else { e })?;
        let staged_fd = verified.staged_fd.as_ref().ok_or("forbidden")?;
        let expected_staged_path = verified.staged_real_path.as_ref().ok_or("forbidden")?;
        if parent != expected_staged_path {
            return Err("forbidden");
        }
        let c_name = std::ffi::CString::new(file_name).map_err(|_| "delete_failed")?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                staged_fd.as_raw_fd(),
                c_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err("delete_failed");
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG || st.st_uid != owner.uid {
            return Err("forbidden");
        }
        if let Some(ref expected) = entry.identity {
            if st.st_size as u64 != expected.size
                || st.st_dev as u64 != expected.device
                || st.st_ino as u64 != expected.inode
            {
                return Err("forbidden");
            }
        }
        let rc = unsafe { libc::unlinkat(staged_fd.as_raw_fd(), c_name.as_ptr(), 0) };
        if rc != 0 {
            return Err("delete_failed");
        }
        unlinkat_empty_dir(&verified.uploads_fd, &entry.id);
        return Ok(());
    }
    delete_authorized_file_in_upload_root(entry, &upload_ctx.root_dir)
}

fn delete_authorized_file_in_upload_root(
    entry: &AttachmentEntry,
    upload_root: &Path,
) -> Result<(), &'static str> {
    #[cfg(target_os = "windows")]
    {
        return crate::windows_file_transfer::win32::delete_authorized_file_in_upload_root_win(
            entry,
            upload_root,
            &home_dir,
            None,
        );
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (entry, upload_root);
        return Err("unsupported_platform");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::io::AsRawFd;
        if entry.source != "upload" {
            return Err("forbidden");
        }
        let (root_handle, real_root, _) =
            open_authorized_directory(upload_root, None).map_err(|_| "forbidden")?;
        let parent = entry.daemon_path.parent().ok_or("forbidden")?;
        let file_name = entry
            .daemon_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("forbidden")?;

        let (dir_handle, real_dir, _) = open_authorized_directory(parent, Some(&real_root))?;
        let dir_fd = dir_handle.as_raw_fd();
        let c_name = std::ffi::CString::new(file_name).map_err(|_| "delete_failed")?;

        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(dir_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0
        {
            return Err("delete_failed");
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err("forbidden");
        }
        if let Some(ref expected) = entry.identity {
            if st.st_size as u64 != expected.size
                || st.st_dev as u64 != expected.device
                || st.st_ino as u64 != expected.inode
            {
                return Err("forbidden");
            }
        }

        let rc = unsafe { libc::unlinkat(dir_fd, c_name.as_ptr(), 0) };
        if rc != 0 {
            return Err("delete_failed");
        }

        if real_dir.file_name().and_then(|s| s.to_str()) == Some(entry.id.as_str())
            && real_dir.parent() == Some(real_root.as_path())
        {
            unlinkat_empty_dir(&root_handle, &entry.id);
        }
        Ok(())
    }
}

#[derive(Clone)]
pub(crate) struct RawFdDirEntry {
    pub(crate) name: String,
    pub(crate) is_dir: bool,
    pub(crate) size: Option<u64>,
    pub(crate) mtime_ms: Option<u64>,
    pub(crate) birthtime_ms: Option<u64>,
}

/// Controls how directory enumeration collects entry metadata across platforms.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DirectoryMetadataMode {
    /// Legacy listing (`query` omitted): return names/types only and omit metadata.
    None,
    /// Query ordered by `name` or `kind`: avoid O(N) `fstatat` during POSIX enumeration
    /// and stat only surviving (<= 512) entries after filtering/sorting/truncation;
    /// on Windows, read metadata directly from `WIN32_FIND_DATAW` without marking `partial`.
    PostTruncateOrAll,
    /// Query ordered by `modified`, `created`, or `size`: stat up to
    /// `DIRECTORY_QUERY_MAX_STAT_ENTRIES` upfront before sorting and mark `partial`
    /// if the cap is exceeded.
    PreSortCapped,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[derive(Clone, Copy, Debug)]
struct PosixStatMeta {
    size: Option<u64>,
    mtime_ms: Option<u64>,
    birthtime_ms: Option<u64>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[derive(Clone, Debug)]
struct PosixRawDirent {
    raw_c_name: std::ffi::CString,
    name: String,
    d_type: u8,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
unsafe fn clear_errno() {
    #[cfg(target_os = "macos")]
    {
        *libc::__error() = 0;
    }
    #[cfg(target_os = "linux")]
    {
        *libc::__errno_location() = 0;
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn extract_posix_entry_metadata(st: &libc::stat, is_dir: bool) -> PosixStatMeta {
    let size = if is_dir {
        None
    } else {
        u64::try_from(st.st_size).ok()
    };
    let mtime_ms = u64::try_from(st.st_mtime).ok().map(|secs| {
        let nsec = u64::try_from(st.st_mtime_nsec).unwrap_or(0);
        secs.saturating_mul(1000).saturating_add(nsec / 1_000_000)
    });
    #[cfg(target_os = "macos")]
    let birthtime_ms = u64::try_from(st.st_birthtime).ok().and_then(|secs| {
        let nsec = u64::try_from(st.st_birthtime_nsec).unwrap_or(0);
        let ms = secs.saturating_mul(1000).saturating_add(nsec / 1_000_000);
        (ms > 0).then_some(ms)
    });
    #[cfg(not(target_os = "macos"))]
    let birthtime_ms = None;
    PosixStatMeta {
        size,
        mtime_ms,
        birthtime_ms,
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stat_posix_entry_nofollow(
    raw_fd: libc::c_int,
    c_name: &std::ffi::CStr,
) -> Option<(bool, PosixStatMeta)> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(raw_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return None;
    }
    let kind = st.st_mode & libc::S_IFMT;
    if kind == libc::S_IFLNK || (kind != libc::S_IFDIR && kind != libc::S_IFREG) {
        return None;
    }
    let is_dir = kind == libc::S_IFDIR;
    Some((is_dir, extract_posix_entry_metadata(&st, is_dir)))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn read_raw_posix_dirents_from_fd(
    dir_handle: &fs::File,
    filter_terms: &[String],
) -> Result<Vec<PosixRawDirent>, DirOpenError> {
    use std::os::unix::io::AsRawFd;
    let raw_fd = dir_handle.as_raw_fd();
    let dup_fd = unsafe { libc::dup(raw_fd) };
    if dup_fd < 0 {
        return Err(DirOpenError {
            wire_code: "directory_list_failed",
            permission_denied: false,
        });
    }
    let dir_ptr = unsafe { libc::fdopendir(dup_fd) };
    if dir_ptr.is_null() {
        let err = std::io::Error::last_os_error();
        unsafe { libc::close(dup_fd) };
        if matches!(err.raw_os_error(), Some(libc::EACCES) | Some(libc::EPERM)) {
            return Err(DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            });
        }
        return Err(DirOpenError {
            wire_code: "directory_list_failed",
            permission_denied: false,
        });
    }

    struct DirGuard(*mut libc::DIR);
    impl Drop for DirGuard {
        fn drop(&mut self) {
            unsafe { libc::closedir(self.0) };
        }
    }
    let _guard = DirGuard(dir_ptr);

    let mut dirents = Vec::new();
    loop {
        unsafe { clear_errno() };
        let dent = unsafe { libc::readdir(dir_ptr) };
        if dent.is_null() {
            if let Some(raw_err) = std::io::Error::last_os_error().raw_os_error() {
                if raw_err != 0 {
                    if raw_err == libc::EACCES || raw_err == libc::EPERM {
                        return Err(DirOpenError {
                            wire_code: "forbidden_path",
                            permission_denied: true,
                        });
                    }
                    return Err(DirOpenError {
                        wire_code: "directory_list_failed",
                        permission_denied: false,
                    });
                }
            }
            break;
        }
        let c_name = unsafe { std::ffi::CStr::from_ptr((*dent).d_name.as_ptr()) };
        let name_bytes = c_name.to_bytes();
        if name_bytes == b"." || name_bytes == b".." {
            continue;
        }
        let d_type = unsafe { (*dent).d_type };
        if !matches!(d_type, libc::DT_DIR | libc::DT_REG | libc::DT_UNKNOWN) {
            continue;
        }
        let name = c_name.to_string_lossy().to_string();
        if !file_browser_name_matches(&name, filter_terms) {
            continue;
        }
        dirents.push(PosixRawDirent {
            raw_c_name: c_name.to_owned(),
            name,
            d_type,
        });
    }
    Ok(dirents)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolve_and_collect_posix_directory_entries_with<F>(
    dirents: Vec<PosixRawDirent>,
    real_path: &Path,
    query: Option<&serde_json::Map<String, Value>>,
    meta_mode: DirectoryMetadataMode,
    mut stat_entry: F,
) -> (Vec<DirEntrySortable>, usize, bool)
where
    F: FnMut(&std::ffi::CStr) -> Option<(bool, PosixStatMeta)>,
{
    let filter_terms = parse_query_filter_terms(query);
    let (sort_key, sort_desc, dirs_first) = parse_query_sort_options(query);

    struct Candidate {
        raw_c_name: std::ffi::CString,
        entry: DirEntrySortable,
        has_cached_stat: bool,
    }

    let make_candidate = |d: PosixRawDirent, is_dir: bool, meta: Option<PosixStatMeta>| Candidate {
        raw_c_name: d.raw_c_name,
        entry: DirEntrySortable {
            hidden: d.name.starts_with('.'),
            path: real_path.join(&d.name).to_string_lossy().to_string(),
            name: d.name,
            is_dir,
            size: meta.and_then(|m| m.size),
            mtime_ms: meta.and_then(|m| m.mtime_ms),
            birthtime_ms: meta.and_then(|m| m.birthtime_ms),
        },
        has_cached_stat: meta.is_some(),
    };

    let matched_dirents: Vec<PosixRawDirent> = dirents
        .into_iter()
        .filter(|d| file_browser_name_matches(&d.name, &filter_terms))
        .collect();

    let mut stat_attempts = 0usize;
    let mut partial = false;
    let mut total = 0usize;
    let mut candidates = Vec::new();

    match meta_mode {
        DirectoryMetadataMode::None => {
            // Legacy tree view (no `query`): classify DT_UNKNOWN without query metadata cap
            // or partial flag, while preserving symlink exclusion and omitting time/size fields.
            for d in matched_dirents {
                let is_dir = match d.d_type {
                    libc::DT_DIR => true,
                    libc::DT_REG => false,
                    libc::DT_UNKNOWN => {
                        let Some((resolved_is_dir, _)) = stat_entry(&d.raw_c_name) else {
                            continue;
                        };
                        resolved_is_dir
                    }
                    _ => continue,
                };
                candidates.push(make_candidate(d, is_dir, None));
            }
            total = candidates.len();
        }
        DirectoryMetadataMode::PreSortCapped => {
            // Single enumeration-order pass: spend the 5,000 stat budget in match order, and
            // keep only statted candidates in `candidates` while counting verified excess matches
            // in `total` (matches `buildQueriedDirectoryListing`).
            for d in matched_dirents {
                if !matches!(d.d_type, libc::DT_DIR | libc::DT_REG | libc::DT_UNKNOWN) {
                    continue;
                }
                if stat_attempts < DIRECTORY_QUERY_MAX_STAT_ENTRIES {
                    stat_attempts += 1;
                    let Some((is_dir, meta)) = stat_entry(&d.raw_c_name) else {
                        continue;
                    };
                    total += 1;
                    candidates.push(make_candidate(d, is_dir, Some(meta)));
                } else {
                    partial = true;
                    if matches!(d.d_type, libc::DT_DIR | libc::DT_REG) {
                        total += 1;
                    }
                }
            }
        }
        DirectoryMetadataMode::PostTruncateOrAll => {
            // Reserve up to min(known_count, 512) slots so DT_UNKNOWN probing can never starve
            // final-page DT_REG/DT_DIR entries after name/kind sort + truncation.
            let known_count = matched_dirents
                .iter()
                .filter(|d| matches!(d.d_type, libc::DT_DIR | libc::DT_REG))
                .count();
            let reserved_for_final_known = known_count.min(DIRECTORY_MAX_ENTRIES);
            let unknown_probe_budget =
                DIRECTORY_QUERY_MAX_STAT_ENTRIES.saturating_sub(reserved_for_final_known);

            for d in matched_dirents {
                let (is_dir, cached) = match d.d_type {
                    libc::DT_DIR => (true, None),
                    libc::DT_REG => (false, None),
                    libc::DT_UNKNOWN => {
                        if stat_attempts < unknown_probe_budget {
                            stat_attempts += 1;
                            let Some((resolved_is_dir, meta)) = stat_entry(&d.raw_c_name) else {
                                continue;
                            };
                            (resolved_is_dir, Some(meta))
                        } else {
                            // Never guess type for unverified DT_UNKNOWN entries beyond budget.
                            partial = true;
                            continue;
                        }
                    }
                    _ => continue,
                };
                candidates.push(make_candidate(d, is_dir, cached));
            }
            total = candidates.len();
        }
    }

    candidates.sort_by(|a, b| compare_sortable_entries(&a.entry, &b.entry, sort_key, sort_desc, dirs_first));

    if candidates.len() > DIRECTORY_MAX_ENTRIES {
        candidates.truncate(DIRECTORY_MAX_ENTRIES);
    }

    if meta_mode == DirectoryMetadataMode::PostTruncateOrAll {
        for cand in &mut candidates {
            if cand.has_cached_stat {
                continue;
            }
            if stat_attempts < DIRECTORY_QUERY_MAX_STAT_ENTRIES {
                stat_attempts += 1;
                if let Some((verified_is_dir, meta)) = stat_entry(&cand.raw_c_name) {
                    cand.entry.is_dir = verified_is_dir;
                    cand.entry.size = meta.size;
                    cand.entry.mtime_ms = meta.mtime_ms;
                    cand.entry.birthtime_ms = meta.birthtime_ms;
                    cand.has_cached_stat = true;
                }
            } else {
                partial = true;
            }
        }
    }

    (
        candidates.into_iter().map(|c| c.entry).collect(),
        total,
        partial,
    )
}

pub fn sanitize_upload_filename(raw: &str) -> Result<String, &'static str> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("invalid_filename");
    }
    let p = Path::new(raw);
    let mut comps = p.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) => {
            let s = name.to_string_lossy().to_string();
            if s.is_empty() || s == "." || s == ".." {
                Err("invalid_filename")
            } else {
                Ok(s)
            }
        }
        _ => Err("invalid_filename"),
    }
}

fn verify_same_origin(raw_url: &str, expected_server_url: &str) -> Result<(), String> {
    let parsed = Url::parse(raw_url).map_err(|_| "invalid_url".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("disallowed_scheme".to_string());
    }
    let origin = normalize_server_origin(raw_url)?;
    let expected = normalize_server_origin(expected_server_url)?;
    if origin != expected {
        return Err("origin_mismatch".to_string());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn extract_source_identity(meta: &Metadata) -> SourceIdentity {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    #[cfg(unix)]
    let (device, inode) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (device, inode) = (0u64, 0u64);
    SourceIdentity {
        size: meta.len(),
        mtime_ms,
        device,
        inode,
    }
}

fn sniff_mime(name: &str) -> String {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
    .to_string()
}

pub async fn handle_file_message(
    state: Arc<FileTransferState>,
    msg: Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    mut auth_rx: watch::Receiver<bool>,
) {
    if !is_auth_active(&auth_rx) {
        return;
    }
    let msg_type = match msg.get("type").and_then(|v| v.as_str()) {
        Some(t) => t.to_string(),
        None => return,
    };

    tokio::spawn(async move {
        if !is_auth_active(&auth_rx) {
            return;
        }
        match msg_type.as_str() {
            "file.path_handle" => handle_path_handle(&state, &msg, &outbound_tx, &auth_rx).await,
            "file.upload_fetch" => {
                handle_upload_fetch(&state, &msg, &outbound_tx, &mut auth_rx).await
            }
            "file.download" => {
                handle_download_inline(&state, &msg, &outbound_tx, &auth_rx).await
            }
            "file.download_stream" => {
                handle_download_stream(&state, &msg, &outbound_tx, &mut auth_rx).await
            }
            "file.delete_attachment" => {
                handle_delete_attachment(&state, &msg, &outbound_tx, &auth_rx).await
            }
            "file.directory_list" => {
                handle_directory_list(&state, &msg, &outbound_tx, &auth_rx).await
            }
            "file.macos_open_full_disk_access" => {
                handle_macos_open_fda(&msg, &outbound_tx, &auth_rx).await
            }
            "file.machine_direct.request" => {
                handle_machine_direct_upload(&state, &msg, &outbound_tx, &mut auth_rx).await
            }
            "file.machine_direct.fetch_request" => {
                handle_machine_direct_fetch(&state, &msg, &outbound_tx, &mut auth_rx).await
            }
            _ => {}
        }
    });
}

async fn handle_path_handle(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let raw_path = match msg.get("path").and_then(|v| v.as_str()) {
        Some(p) if !p.is_empty() && !p.contains('\0') => p,
        _ => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.path_handle_error",
                    "requestId": request_id,
                    "error": "invalid_path"
                }),
            );
            return;
        }
    };

    let (eff_home, extra_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
    let (_opened_file, real_path, identity) = match open_authorized_regular_file_with_policy(
        Path::new(raw_path),
        None,
        None,
        &|| eff_home.clone(),
        extra_home.as_deref(),
    ) {
            Ok(v) => v,
            Err(err) => {
                send_if_auth(
                    auth_rx,
                    tx,
                    json!({
                        "type": "file.path_handle_error",
                        "requestId": request_id,
                        "error": err
                    }),
                );
                return;
            }
        };

    if !is_auth_active(auth_rx) {
        return;
    }

    let orig_name = real_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let id = format!("pth_{}", generate_random_hex_token(12).unwrap_or_else(|_| "0".into()));
    let now_ms = now_epoch_ms();
    let entry = AttachmentEntry {
        id: id.clone(),
        source: "local".to_string(),
        server_id: state.server_id.clone(),
        daemon_path: real_path,
        original_name: orig_name.clone(),
        mime: sniff_mime(&orig_name),
        size: identity.size,
        created_at: format_iso8601_utc(now_ms),
        expires_at: None,
        expires_at_ms: None,
        identity: Some(identity.clone()),
    };
    let attachment = entry.to_attachment_ref();
    state.insert_attachment(id, entry, now_ms).await;

    send_if_auth(
        auth_rx,
        tx,
        json!({
            "type": "file.path_handle_done",
            "requestId": request_id,
            "attachment": attachment,
            "sourceIdentity": source_identity_to_json(&identity)
        }),
    );
}

async fn handle_upload_fetch(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let upload_id = match msg.get("uploadId").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => return,
    };

    if cfg!(not(any(target_os = "windows", target_os = "macos", target_os = "linux"))) {
        send_upload_error(
            auth_rx,
            tx,
            upload_id,
            "unsupported_platform",
            Some("unsupported_platform"),
        );
        return;
    }

    if let Some(client_upload_id) = msg.get("clientUploadId").and_then(|v| v.as_str()) {
        if let Some(existing) = state
            .lookup_client_upload(client_upload_id, now_epoch_ms())
            .await
        {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.upload_done",
                    "uploadId": upload_id,
                    "attachment": existing.to_attachment_ref()
                }),
            );
            return;
        }
    }

    let download_url = match msg.get("downloadUrl").and_then(|v| v.as_str()) {
        Some(u) => u,
        None => {
            send_upload_error(auth_rx, tx, upload_id, "missing_download_url", None);
            return;
        }
    };
    if verify_same_origin(download_url, &state.server_url).is_err() {
        send_upload_error(auth_rx, tx, upload_id, "disallowed_origin", None);
        return;
    }

    let declared_size = msg.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    if declared_size > MAX_FILE_SIZE {
        send_upload_error(auth_rx, tx, upload_id, "file_too_large", Some("file_too_large"));
        return;
    }

    let raw_name = msg
        .get("sanitizedName")
        .or_else(|| msg.get("originalName"))
        .or_else(|| msg.get("filename"))
        .and_then(|v| v.as_str())
        .unwrap_or("upload.bin");
    let safe_name = match sanitize_upload_filename(raw_name) {
        Ok(n) => n,
        Err(e) => {
            send_upload_error(auth_rx, tx, upload_id, e, Some(e));
            return;
        }
    };

    let attachment_id = format!("upl_{}", generate_random_hex_token(12).unwrap_or_else(|_| "0".into()));
    let upload_ctx = state.effective_upload_root();
    let (eff_home, extra_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
    let custom_dest_dir = msg.get("destinationDirectory").and_then(|v| v.as_str());
    let (staging_ctx, mut file, must_be_under_buf): (
        AuthorizedStagingDir,
        tokio::fs::File,
        Option<PathBuf>,
    ) = if let Some(dest_dir) = custom_dest_dir {
        let target_dir = match expand_tilde_path_with_home(dest_dir, || eff_home.clone()) {
            Ok(p) => p,
            Err(e) => {
                send_upload_error(auth_rx, tx, upload_id, e, Some(e));
                return;
            }
        };
        match create_staged_file_in_authorized_dir_with_policy(
            &target_dir,
            &safe_name,
            None,
            &|| eff_home.clone(),
            extra_home.as_deref(),
        ) {
            Ok((ctx, f)) => (ctx, f, None),
            Err(e) => {
                send_upload_error(auth_rx, tx, upload_id, e, Some(e));
                return;
            }
        }
    } else {
        match stage_default_upload_file(
            &upload_ctx,
            &attachment_id,
            &safe_name,
            state.bound_user.as_deref(),
        )
        .await
        {
            Ok((ctx, f, root)) => (ctx, f, root),
            Err(e) => {
                let wire_hint = matches!(e, "forbidden_path" | "forbidden" | "invalid_path")
                    .then_some(e);
                send_upload_error(auth_rx, tx, upload_id, e, wire_hint);
                return;
            }
        }
    };
    let must_be_under = must_be_under_buf.as_deref();

    let client = match build_transfer_http_client_with(default_transfer_http_client_builder()) {
        Ok(c) => c,
        Err(e) => {
            staging_ctx.cleanup_part();
            send_upload_error(auth_rx, tx, upload_id, &format!("http_client:{e}"), None);
            return;
        }
    };

    let resp = tokio::select! {
        _ = wait_auth_revoked(auth_rx) => {
            staging_ctx.cleanup_part();
            return;
        }
        res = client.get(download_url).send() => match res {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                staging_ctx.cleanup_part();
                send_upload_error(auth_rx, tx, upload_id, &format!("relay_download_{}", r.status().as_u16()), None);
                return;
            }
            Err(e) => {
                staging_ctx.cleanup_part();
                send_upload_error(auth_rx, tx, upload_id, &format!("download_failed:{e}"), None);
                return;
            }
        }
    };

    let mut stream = resp.bytes_stream();
    let mut loaded: u64 = 0;
    loop {
        let next_chunk = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => {
                drop(file);
                staging_ctx.cleanup_part();
                return;
            }
            c = stream.next() => c,
        };
        let Some(chunk_res) = next_chunk else { break };
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                staging_ctx.cleanup_part();
                send_upload_error(auth_rx, tx, upload_id, &format!("stream_read:{e}"), None);
                return;
            }
        };
        loaded += chunk.len() as u64;
        if loaded > MAX_FILE_SIZE {
            drop(file);
            staging_ctx.cleanup_part();
            send_upload_error(auth_rx, tx, upload_id, "file_too_large", Some("file_too_large"));
            return;
        }
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            staging_ctx.cleanup_part();
            send_upload_error(auth_rx, tx, upload_id, &format!("write_failed:{e}"), None);
            return;
        }
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.upload_progress",
                "uploadId": upload_id,
                "loaded": loaded,
                "total": declared_size.max(loaded),
            }),
        );
    }
    let _ = file.flush().await;
    drop(file);

    if !is_auth_active(auth_rx) {
        staging_ctx.cleanup_part();
        return;
    }

    let (dest_path, final_identity) = match commit_staged_file_in_authorized_dir_with_policy(
        &staging_ctx,
        &safe_name,
        must_be_under,
        &|| eff_home.clone(),
        extra_home.as_deref(),
    ) {
            Ok(v) => v,
            Err(e) => {
                staging_ctx.cleanup_part();
                send_upload_error(auth_rx, tx, upload_id, e, Some(e));
                return;
            }
        };

    let now_ms = now_epoch_ms();
    let expires_ms = now_ms + 3_600_000;
    let mime = msg
        .get("mime")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| sniff_mime(&safe_name));
    let original_name = msg
        .get("originalName")
        .and_then(|v| v.as_str())
        .unwrap_or(&safe_name)
        .to_string();

    let entry = AttachmentEntry {
        id: attachment_id.clone(),
        source: "upload".to_string(),
        server_id: state.server_id.clone(),
        daemon_path: dest_path,
        original_name,
        mime,
        size: loaded,
        created_at: format_iso8601_utc(now_ms),
        expires_at: Some(format_iso8601_utc(expires_ms)),
        expires_at_ms: Some(expires_ms),
        identity: Some(final_identity),
    };
    let attachment_ref = entry.to_attachment_ref();
    let client_upload_id = msg.get("clientUploadId").and_then(|v| v.as_str());
    state
        .insert_uploaded_attachment(attachment_id, client_upload_id, entry, now_ms)
        .await;

    send_if_auth(
        auth_rx,
        tx,
        json!({
            "type": "file.upload_done",
            "uploadId": upload_id,
            "attachment": attachment_ref
        }),
    );
}

fn send_upload_error(
    auth_rx: &watch::Receiver<bool>,
    tx: &mpsc::UnboundedSender<Value>,
    upload_id: &str,
    message: &str,
    code: Option<&str>,
) {
    let mut err = json!({
        "type": "file.upload_error",
        "uploadId": upload_id,
        "message": message,
    });
    if let Some(c) = code {
        err["code"] = Value::String(c.to_string());
    }
    send_if_auth(auth_rx, tx, err);
}

async fn resolve_and_open_download(
    state: &FileTransferState,
    attachment_id: &str,
) -> Result<(AttachmentEntry, tokio::fs::File, SourceIdentity), &'static str> {
    let entry = state
        .attachments
        .lock()
        .await
        .get(attachment_id)
        .cloned()
        .ok_or("not_found")?;
    if let Some(exp) = entry.expires_at_ms {
        if now_epoch_ms() > exp {
            state.remove_attachment_and_indexes(attachment_id).await;
            return Err("expired");
        }
    }
    let (eff_home, extra_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
    let (file, _real, identity) = open_authorized_regular_file_with_policy(
        &entry.daemon_path,
        entry.identity.as_ref(),
        None,
        &|| eff_home.clone(),
        extra_home.as_deref(),
    )?;
    Ok((entry, file, identity))
}

async fn handle_download_inline(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let download_id = match msg.get("downloadId").and_then(|v| v.as_str()) {
        Some(d) if !d.is_empty() => d,
        _ => return,
    };
    if cfg!(not(any(target_os = "windows", target_os = "macos", target_os = "linux"))) {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "unsupported_platform"
            }),
        );
        return;
    }
    let attachment_id = msg.get("attachmentId").and_then(|v| v.as_str()).unwrap_or("");
    let (entry, mut file, identity) = match resolve_and_open_download(state, attachment_id).await {
        Ok(v) => v,
        Err(msg_err) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": msg_err
                }),
            );
            return;
        }
    };
    if identity.size > DOWNLOAD_INLINE_MAX_BYTES {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "file_too_large"
            }),
        );
        return;
    }
    let mut bytes = Vec::with_capacity(identity.size as usize);
    if tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes).await.is_err() {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "download_failed"
            }),
        );
        return;
    }
    send_if_auth(
        auth_rx,
        tx,
        json!({
            "type": "file.download_done",
            "downloadId": download_id,
            "content": B64.encode(&bytes),
            "mime": entry.mime,
            "filename": entry.original_name,
            "size": bytes.len(),
        }),
    );
}

async fn handle_download_stream(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
) {
    handle_download_stream_with_client_builder(
        state,
        msg,
        tx,
        auth_rx,
        default_transfer_http_client_builder(),
    )
    .await;
}

async fn handle_download_stream_with_client_builder(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
    client_builder: reqwest::ClientBuilder,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let download_id = match msg.get("downloadId").and_then(|v| v.as_str()) {
        Some(d) if !d.is_empty() => d,
        _ => return,
    };
    if cfg!(not(any(target_os = "windows", target_os = "macos", target_os = "linux"))) {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "unsupported_platform"
            }),
        );
        return;
    }
    let attachment_id = msg.get("attachmentId").and_then(|v| v.as_str()).unwrap_or("");
    let upload_url = match msg.get("uploadUrl").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": "missing_upload_url"
                }),
            );
            return;
        }
    };
    if verify_same_origin(upload_url, &state.server_url).is_err() {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "disallowed_origin"
            }),
        );
        return;
    }
    let offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
    let (entry, mut file, identity) = match resolve_and_open_download(state, attachment_id).await {
        Ok(v) => v,
        Err(msg_err) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": msg_err
                }),
            );
            return;
        }
    };
    let size = identity.size;
    if let Some(max_bytes) = msg.get("maxBytes").and_then(|v| v.as_u64()) {
        if size > max_bytes {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": "file_too_large"
                }),
            );
            return;
        }
    }
    if offset > size {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "range_not_satisfiable"
            }),
        );
        return;
    }

    if size <= DOWNLOAD_INLINE_MAX_BYTES && offset == 0 {
        let mut bytes = Vec::with_capacity(size as usize);
        if tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes).await.is_err() {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": "download_failed"
                }),
            );
            return;
        }
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_done",
                "downloadId": download_id,
                "content": B64.encode(&bytes),
                "mime": entry.mime,
                "filename": entry.original_name,
                "size": bytes.len(),
            }),
        );
        return;
    }

    let mut ready = json!({
        "type": "file.download_stream_ready",
        "downloadId": download_id,
        "mime": entry.mime,
        "filename": entry.original_name,
        "size": size,
    });
    if offset > 0 {
        ready["offset"] = json!(offset);
    }
    if !is_auth_active(auth_rx) {
        return;
    }
    send_if_auth(auth_rx, tx, ready);

    use tokio::io::AsyncSeekExt;
    if offset > 0 && file.seek(std::io::SeekFrom::Start(offset)).await.is_err() {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "download_failed"
            }),
        );
        return;
    }

    let content_len = size - offset;
    let byte_stream = tokio_util_reader_stream(file);
    let client = match build_transfer_http_client_with(client_builder) {
        Ok(c) => c,
        Err(e) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.download_error",
                    "downloadId": download_id,
                    "message": format!("http_client:{e}"),
                }),
            );
            return;
        }
    };

    let encoded_name = percent_encode_component(&entry.original_name);
    let mut req = client
        .put(upload_url)
        .header("content-type", &entry.mime)
        .header("content-length", content_len.to_string())
        .header("x-imcodes-filename", encoded_name)
        .body(reqwest::Body::wrap_stream(byte_stream));
    if offset > 0 {
        req = req.header("x-imcodes-offset", offset.to_string());
    }
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => return,
        res = req.send() => match res {
            Ok(r) if r.status().is_success() => {}
            Ok(r) => {
                send_if_auth(
                    auth_rx,
                    tx,
                    json!({
                        "type": "file.download_error",
                        "downloadId": download_id,
                        "message": format!("relay_upload_{}", r.status().as_u16()),
                    }),
                );
            }
            Err(_) => {
                send_if_auth(
                    auth_rx,
                    tx,
                    json!({
                        "type": "file.download_error",
                        "downloadId": download_id,
                        "message": "download_failed",
                    }),
                );
            }
        }
    }
}

fn tokio_util_reader_stream(
    mut file: tokio::fs::File,
) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> + Send + 'static {
    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
    tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match tokio::io::AsyncReadExt::read(&mut file, &mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Ok(buf[..n].to_vec())).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    break;
                }
            }
        }
    });
    async_stream_from_mpsc(rx)
}

fn async_stream_from_mpsc<T>(
    rx: mpsc::Receiver<T>,
) -> impl futures_util::Stream<Item = T> {
    futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            other => {
                out.push('%');
                out.push_str(&format!("{other:02X}"));
            }
        }
    }
    out
}

async fn handle_delete_attachment(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let attachment_id = match msg.get("attachmentId").and_then(|v| v.as_str()) {
        Some(a) if !a.is_empty() => a,
        _ => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.delete_attachment_error",
                    "requestId": request_id,
                    "error": "delete_failed"
                }),
            );
            return;
        }
    };

    let entry = {
        let guard = state.attachments.lock().await;
        guard.get(attachment_id).cloned()
    };
    let entry = match entry {
        Some(e) => e,
        None => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.delete_attachment_error",
                    "requestId": request_id,
                    "error": "delete_failed"
                }),
            );
            return;
        }
    };
    if !is_auth_active(auth_rx) {
        return;
    }
    let upload_ctx = state.effective_upload_root();
    if let Err(err) = delete_authorized_file_for_root(&entry, &upload_ctx) {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.delete_attachment_error",
                "requestId": request_id,
                "error": err
            }),
        );
        return;
    }
    state.remove_attachment_and_indexes(attachment_id).await;
    send_if_auth(
        auth_rx,
        tx,
        json!({
            "type": "file.delete_attachment_done",
            "requestId": request_id
        }),
    );
}

fn resolve_sentinel_path_with(
    path_str: &str,
    resolve_home: impl FnOnce() -> Option<PathBuf>,
) -> Result<Option<PathBuf>, &'static str> {
    let subdir = match path_str {
        ":home:" => None,
        ":desktop:" => Some("Desktop"),
        ":downloads:" => Some("Downloads"),
        ":documents:" => Some("Documents"),
        _ => return Ok(None),
    };
    let home = resolve_home().ok_or("not_found")?;
    Ok(Some(match subdir {
        Some(sub) => home.join(sub),
        None => home,
    }))
}

#[cfg(test)]
fn resolve_sentinel_path(path_str: &str) -> Result<Option<PathBuf>, &'static str> {
    resolve_sentinel_path_with(path_str, home_dir)
}

#[derive(Debug, Clone)]
struct DirEntrySortable {
    name: String,
    path: String,
    is_dir: bool,
    hidden: bool,
    size: Option<u64>,
    mtime_ms: Option<u64>,
    birthtime_ms: Option<u64>,
}

#[cfg_attr(windows, allow(dead_code))]
fn select_effective_directory_home(
    is_macos: bool,
    is_effective_root: bool,
    aqua_home: Option<PathBuf>,
    own_home: Option<PathBuf>,
) -> Option<PathBuf> {
    if is_macos && is_effective_root {
        return aqua_home;
    }
    own_home
}

#[cfg_attr(windows, allow(dead_code))]
async fn resolve_effective_directory_home() -> Option<PathBuf> {
    let is_root = crate::config::is_effective_root();
    #[cfg(target_os = "macos")]
    let aqua_home = if is_root {
        use std::os::unix::fs::MetadataExt;
        let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
        let runner = crate::remote_desktop::ipc::RealMacosSystemCommandRunner;
        crate::remote_desktop::ipc::resolve_macos_aqua_user_session_with(
            console_uid,
            &runner,
        )
        .await
        .ok()
        .map(|u| PathBuf::from(u.home))
    } else {
        None
    };
    #[cfg(not(target_os = "macos"))]
    let aqua_home: Option<PathBuf> = None;
    select_effective_directory_home(cfg!(target_os = "macos"), is_root, aqua_home, home_dir())
}

const FILE_BROWSER_FILTER_MAX_QUERY_CHARS: usize = 256;

fn is_combining_mark(ch: char) -> bool {
    use icu_properties::props::GeneralCategory;
    matches!(
        icu_properties::CodePointMapData::<GeneralCategory>::new().get(ch),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

fn fold_fullwidth_ascii_char(ch: char) -> char {
    match ch {
        '\u{3000}' => ' ',
        '\u{FF01}'..='\u{FF5E}' => char::from_u32((ch as u32) - 0xFEE0).unwrap_or(ch),
        _ => ch,
    }
}

pub(crate) fn parse_file_browser_filter(query: &str) -> Vec<String> {
    let end = query
        .char_indices()
        .nth(FILE_BROWSER_FILTER_MAX_QUERY_CHARS)
        .map(|(i, _)| i)
        .unwrap_or(query.len());
    let truncated = &query[..end];
    let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(truncated);
    nfc.to_lowercase()
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

pub(crate) fn file_browser_name_matches(name: &str, terms: &[String]) -> bool {
    if terms.is_empty() {
        return true;
    }
    let haystack = icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
        .normalize(name)
        .to_lowercase();
    terms.iter().all(|term| haystack.contains(term))
}

fn parse_query_filter_terms(query: Option<&serde_json::Map<String, Value>>) -> Vec<String> {
    query
        .and_then(|q| q.get("nameFilter").or_else(|| q.get("filter")))
        .and_then(|v| v.as_str())
        .map(parse_file_browser_filter)
        .unwrap_or_default()
}

fn parse_query_sort_options<'a>(
    query: Option<&'a serde_json::Map<String, Value>>,
) -> (&'a str, bool, bool) {
    let sort_obj = query.and_then(|q| q.get("sort")).and_then(|v| v.as_object());
    let sort_key = sort_obj
        .and_then(|s| s.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("name");
    let sort_desc = sort_obj
        .and_then(|s| s.get("direction"))
        .and_then(|v| v.as_str())
        == Some("desc");
    let dirs_first = sort_obj
        .and_then(|s| s.get("dirsFirst"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    (sort_key, sort_desc, dirs_first)
}

fn fold_base_name(name: &str) -> String {
    let nfd = icu_normalizer::DecomposingNormalizerBorrowed::new_nfd().normalize(name);
    let stripped: String = nfd
        .chars()
        .filter(|c| !is_combining_mark(*c))
        .map(fold_fullwidth_ascii_char)
        .collect();
    // Strip combining marks again after lowercasing (e.g. 'İ' -> "i\u{0307}") so
    // base-level collation parity matches Intl.Collator(..., { sensitivity: 'base' }).
    stripped
        .to_lowercase()
        .chars()
        .filter(|c| !is_combining_mark(*c))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CollationUnit {
    Digits(String),
    Char(char),
}

fn unicode_decimal_digit(ch: char) -> Option<u8> {
    if ch.is_ascii_digit() {
        return Some((ch as u8) - b'0');
    }
    use icu_properties::props::GeneralCategory;
    let gc = icu_properties::CodePointMapData::<GeneralCategory>::new();
    if gc.get(ch) != GeneralCategory::DecimalNumber {
        return None;
    }
    // Every Unicode Decimal_Number (Nd) block is a contiguous 10-digit run 0..=9;
    // even adjacent blocks (e.g. mathematical bold/sans/mono digits) keep mod-10 parity.
    let mut start = ch as u32;
    while start > 0 {
        if let Some(prev) = char::from_u32(start - 1) {
            if gc.get(prev) == GeneralCategory::DecimalNumber {
                start -= 1;
                continue;
            }
        }
        break;
    }
    Some((((ch as u32) - start) % 10) as u8)
}

fn next_collation_unit(s: &str, idx: &mut usize) -> Option<CollationUnit> {
    let rem = s.get(*idx..)?;
    let mut chars = rem.chars();
    let first = chars.next()?;
    if let Some(first_digit) = unicode_decimal_digit(first) {
        let mut digits = String::new();
        digits.push((b'0' + first_digit) as char);
        *idx += first.len_utf8();
        while let Some(next_ch) = s[*idx..].chars().next() {
            let Some(d) = unicode_decimal_digit(next_ch) else {
                break;
            };
            digits.push((b'0' + d) as char);
            *idx += next_ch.len_utf8();
        }
        Some(CollationUnit::Digits(digits))
    } else {
        *idx += first.len_utf8();
        Some(CollationUnit::Char(first))
    }
}

/// Primary rank matching `Intl.Collator('en', { numeric: true, sensitivity: 'base' })`:
/// 0 = whitespace/punctuation/symbols, 1 = Decimal_Number digit runs,
/// 2 = non-decimal Other_Number (`²`, `½`), 3 = alphabetic/letters (ASCII a..z first).
fn char_primary_key(c: char) -> (u8, u32) {
    use icu_properties::props::GeneralCategory;
    if c.is_alphabetic() {
        if c.is_ascii_lowercase() {
            (3, c as u32)
        } else {
            (3, 0x100 + (c as u32))
        }
    } else if icu_properties::CodePointMapData::<GeneralCategory>::new().get(c)
        == GeneralCategory::OtherNumber
    {
        (2, c as u32)
    } else {
        let ascii_punct_rank = match c {
            ' ' => Some(0),
            '_' => Some(1),
            '-' => Some(2),
            ',' => Some(3),
            ';' => Some(4),
            ':' => Some(5),
            '!' => Some(6),
            '?' => Some(7),
            '.' => Some(8),
            '\'' => Some(9),
            '"' => Some(10),
            '(' => Some(11),
            ')' => Some(12),
            '[' => Some(13),
            ']' => Some(14),
            '{' => Some(15),
            '}' => Some(16),
            '@' => Some(17),
            '*' => Some(18),
            '&' => Some(19),
            '#' => Some(20),
            '%' => Some(21),
            '`' => Some(22),
            '^' => Some(23),
            '+' => Some(24),
            '<' => Some(25),
            '=' => Some(26),
            '>' => Some(27),
            '|' => Some(28),
            '~' => Some(29),
            '$' => Some(30),
            _ => None,
        };
        if let Some(rank) = ascii_punct_rank {
            (0, rank)
        } else {
            (0, 0x100 + (c as u32))
        }
    }
}

fn compare_file_browser_names(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let fa = fold_base_name(a);
    let fb = fold_base_name(b);
    let mut ia = 0;
    let mut ib = 0;
    loop {
        match (
            next_collation_unit(&fa, &mut ia),
            next_collation_unit(&fb, &mut ib),
        ) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ua), Some(ub)) => {
                let ord = match (ua, ub) {
                    (CollationUnit::Digits(ref da), CollationUnit::Digits(ref db)) => {
                        let na = da.trim_start_matches('0');
                        let nb = db.trim_start_matches('0');
                        na.len().cmp(&nb.len()).then_with(|| na.cmp(nb))
                    }
                    (CollationUnit::Digits(_), CollationUnit::Char(cb)) => {
                        1u8.cmp(&char_primary_key(cb).0)
                    }
                    (CollationUnit::Char(ca), CollationUnit::Digits(_)) => {
                        char_primary_key(ca).0.cmp(&1u8)
                    }
                    (CollationUnit::Char(ca), CollationUnit::Char(cb)) => {
                        char_primary_key(ca).cmp(&char_primary_key(cb))
                    }
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

fn file_kind_sort_key(name: &str, is_dir: bool) -> String {
    if is_dir {
        return "folder".to_string();
    }
    let lower = name.to_lowercase();
    if let Some(last_dot) = lower.rfind('.') {
        if last_dot > 0 {
            if let Some(second_dot) = lower[..last_dot].rfind('.') {
                if second_dot > 0 {
                    let compound = &lower[second_dot + 1..];
                    if let Some(k) = known_kind_by_extension(compound) {
                        return k.to_string();
                    }
                }
            }
        }
    }
    let ext = match lower.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < lower.len() => &lower[dot + 1..],
        _ => return "file".to_string(),
    };
    match known_kind_by_extension(ext) {
        Some(k) => k.to_string(),
        None => format!("ext:{}", ext.to_uppercase()),
    }
}

fn known_kind_by_extension(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst" | "zip" | "rar" | "7z" | "tar" | "gz"
        | "tgz" | "bz2" | "xz" | "zst" => "archive",
        "pdf" => "pdf",
        "doc" | "docx" | "odt" | "rtf" | "pages" => "word",
        "xls" | "xlsx" | "ods" | "numbers" => "excel",
        "ppt" | "pptx" | "odp" | "key" => "powerpoint",
        "txt" | "text" => "text",
        "log" => "log",
        "md" | "markdown" => "markdown",
        "csv" | "tsv" => "csv",
        "json" | "jsonl" => "json",
        "xml" => "xml",
        "yaml" | "yml" => "yaml",
        "toml" | "ini" | "conf" | "cfg" | "env" => "config",
        "html" | "htm" => "html",
        "png" => "png",
        "jpg" | "jpeg" => "jpeg",
        "gif" => "gif",
        "svg" => "svg",
        "webp" | "bmp" | "ico" | "heic" | "heif" | "tif" | "tiff" | "raw" | "psd" | "ai" => {
            "image"
        }
        "mp3" | "wav" | "flac" | "m4a" | "aac" | "ogg" | "opus" | "wma" | "aiff" => "audio",
        "mp4" | "mov" | "mkv" | "avi" | "webm" | "wmv" | "flv" | "m4v" => "video",
        "dmg" | "iso" | "img" | "vhd" | "vhdx" => "disk_image",
        "exe" | "msi" | "pkg" | "deb" | "rpm" | "apk" | "appimage" | "msix" => "installer",
        "app" => "application",
        "sh" | "bash" | "zsh" | "bat" | "cmd" | "ps1" => "script",
        "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py" | "rb" | "go" | "rs" | "java"
        | "kt" | "swift" | "c" | "h" | "cpp" | "hpp" | "cs" | "php" | "lua" | "sql" | "css"
        | "scss" | "vue" => "source",
        "ttf" | "otf" | "woff" | "woff2" => "font",
        "sqlite" | "db" | "sqlite3" => "database",
        "torrent" => "torrent",
        "lnk" => "shortcut",
        "crdownload" | "part" | "download" => "partial_download",
        _ => return None,
    })
}

fn compare_sortable_entries(
    a: &DirEntrySortable,
    b: &DirEntrySortable,
    sort_key: &str,
    sort_desc: bool,
    dirs_first: bool,
) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    if dirs_first && a.is_dir != b.is_dir {
        return b.is_dir.cmp(&a.is_dir);
    }
    match sort_key {
        "kind" => {
            let ka = file_kind_sort_key(&a.name, a.is_dir);
            let kb = file_kind_sort_key(&b.name, b.is_dir);
            let by_kind = compare_file_browser_names(&ka, &kb);
            if by_kind != Ordering::Equal {
                if sort_desc {
                    by_kind.reverse()
                } else {
                    by_kind
                }
            } else {
                compare_file_browser_names(&a.name, &b.name)
            }
        }
        "modified" | "created" | "size" => {
            let (left, right) = match sort_key {
                "modified" => (a.mtime_ms, b.mtime_ms),
                "created" => (a.birthtime_ms, b.birthtime_ms),
                _ => (
                    if a.is_dir { None } else { a.size },
                    if b.is_dir { None } else { b.size },
                ),
            };
            match (left, right) {
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(l), Some(r)) if l != r => {
                    if sort_desc {
                        r.cmp(&l)
                    } else {
                        l.cmp(&r)
                    }
                }
                _ => compare_file_browser_names(&a.name, &b.name),
            }
        }
        _ => {
            let ord = compare_file_browser_names(&a.name, &b.name);
            if sort_desc {
                ord.reverse()
            } else {
                ord
            }
        }
    }
}

fn build_and_send_directory_list_done(
    request_id: &str,
    requested_path: &str,
    real_path: &Path,
    entries: Vec<RawFdDirEntry>,
    partial: bool,
    query: Option<&serde_json::Map<String, Value>>,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    build_and_send_directory_list_done_with_total(
        request_id,
        requested_path,
        real_path,
        entries,
        None,
        partial,
        query,
        tx,
        auth_rx,
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_and_send_directory_list_done_with_total(
    request_id: &str,
    requested_path: &str,
    real_path: &Path,
    entries: Vec<RawFdDirEntry>,
    total_override: Option<usize>,
    partial: bool,
    query: Option<&serde_json::Map<String, Value>>,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    let filter_terms = parse_query_filter_terms(query);
    let (sort_key, sort_desc, dirs_first) = parse_query_sort_options(query);

    let mut collected = Vec::new();
    for entry in entries {
        if !file_browser_name_matches(&entry.name, &filter_terms) {
            continue;
        }
        let entry_path = real_path.join(&entry.name);
        collected.push(DirEntrySortable {
            hidden: entry.name.starts_with('.'),
            name: entry.name,
            path: entry_path.to_string_lossy().to_string(),
            is_dir: entry.is_dir,
            size: entry.size,
            mtime_ms: entry.mtime_ms,
            birthtime_ms: entry.birthtime_ms,
        });
    }

    collected.sort_by(|a, b| compare_sortable_entries(a, b, sort_key, sort_desc, dirs_first));

    let total = total_override.unwrap_or(collected.len()).max(collected.len());
    if collected.len() > DIRECTORY_MAX_ENTRIES {
        collected.truncate(DIRECTORY_MAX_ENTRIES);
    }

    send_directory_list_done_payload(
        request_id,
        requested_path,
        real_path,
        collected,
        total,
        partial,
        query.is_some(),
        tx,
        auth_rx,
    );
}

#[allow(clippy::too_many_arguments)]
fn send_directory_list_done_payload(
    request_id: &str,
    requested_path: &str,
    real_path: &Path,
    collected: Vec<DirEntrySortable>,
    total: usize,
    partial: bool,
    has_query: bool,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    let truncated = total > DIRECTORY_MAX_ENTRIES;
    let entries_json: Vec<Value> = collected
        .into_iter()
        .map(|e| {
            let mut obj = json!({
                "name": e.name,
                "path": e.path,
                "isDir": e.is_dir,
                "hidden": e.hidden,
            });
            if has_query {
                if let Some(s) = e.size {
                    obj["size"] = json!(s);
                }
                if let Some(m) = e.mtime_ms {
                    obj["mtimeMs"] = json!(m);
                }
                if let Some(b) = e.birthtime_ms {
                    obj["birthtimeMs"] = json!(b);
                }
            }
            obj
        })
        .collect();

    let mut done = json!({
        "type": "file.directory_list_done",
        "requestId": request_id,
        "path": requested_path,
        "resolvedPath": real_path.to_string_lossy(),
        "entries": entries_json,
    });
    if truncated {
        done["truncated"] = json!(true);
        done["total"] = json!(total);
    }
    if partial {
        done["partial"] = json!(true);
    }
    send_if_auth(auth_rx, tx, done);
}

type BoxDirDelegateFuture<'a> = std::pin::Pin<
    Box<dyn std::future::Future<Output = crate::macos_fs_delegate::MacosFsDelegateListResult> + Send + 'a>,
>;

async fn handle_directory_list(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    #[cfg(windows)]
    let (resolved_home, daemon_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
    #[cfg(not(windows))]
    let (resolved_home, daemon_home) = (resolve_effective_directory_home().await, home_dir());
    handle_directory_list_with_policy_and_delegate(
        state,
        msg,
        tx,
        auth_rx,
        &move || resolved_home.clone(),
        daemon_home.as_deref(),
        cfg!(target_os = "macos"),
        &|path, with_metadata| {
            let owned = path.to_string();
            Box::pin(async move {
                crate::macos_fs_delegate::list_directory(&owned, with_metadata).await
            })
        },
    )
    .await;
}

#[cfg(test)]
async fn handle_directory_list_with_home(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    resolve_home: &(dyn Fn() -> Option<PathBuf> + Sync),
) {
    handle_directory_list_with_delegate(
        state,
        msg,
        tx,
        auth_rx,
        resolve_home,
        false,
        &|_, _| {
            Box::pin(async {
                crate::macos_fs_delegate::MacosFsDelegateListResult::Unavailable(
                    crate::macos_fs_delegate::REASON_APP_UNAVAILABLE.to_string(),
                )
            })
        },
    )
    .await;
}

fn validate_delegated_real_path(
    raw_real_path: &str,
    effective_home: Option<&Path>,
    extra_denied_home: Option<&Path>,
) -> Result<PathBuf, &'static str> {
    if raw_real_path.is_empty() || !raw_real_path.starts_with('/') || raw_real_path.contains('\0') {
        return Err("forbidden_path");
    }
    let candidate = Path::new(raw_real_path);
    let normalized = make_lexical_absolute_path(candidate).ok_or("forbidden_path")?;
    if !is_canonical_path_allowed_with_homes(&normalized, &[effective_home, extra_denied_home]) {
        return Err("forbidden_path");
    }
    if let Ok(canon) = fs::canonicalize(candidate) {
        if !is_canonical_path_allowed_with_homes(&canon, &[effective_home, extra_denied_home]) {
            return Err("forbidden_path");
        }
    }
    if let Ok(meta) = fs::symlink_metadata(candidate) {
        if meta.file_type().is_symlink() {
            return Err("forbidden_path");
        }
        if !meta.is_dir() {
            return Err("not_directory");
        }
    }
    Ok(candidate.to_path_buf())
}

async fn try_delegate_directory_list(
    requested_path: &str,
    candidate_path: &Path,
    is_sentinel: bool,
    original_err: DirOpenError,
    resolve_home: &(dyn Fn() -> Option<PathBuf> + Sync),
    extra_denied_home: Option<&Path>,
    query: Option<&serde_json::Map<String, Value>>,
    need_stat: bool,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    request_id: &str,
    delegate: &(dyn Fn(&str, bool) -> BoxDirDelegateFuture<'_> + Send + Sync),
) -> Result<(), &'static str> {
    use crate::macos_fs_delegate::{MacosFsDelegateEntryKind, MacosFsDelegateListResult};

    let effective_home = resolve_home();
    let mut candidates = Vec::new();
    candidates.push(candidate_path.to_path_buf());
    if is_sentinel && requested_path != ":home:" {
        if let Some(ref home) = effective_home {
            if home != candidate_path {
                candidates.push(home.clone());
            }
        }
    }

    let with_metadata = query.is_some();
    for cand in candidates {
        let expanded = expand_tilde_path_with_home(
            cand.to_str().ok_or("invalid_path")?,
            resolve_home,
        )?;
        let Some(abs_path) = make_lexical_absolute_path(&expanded) else {
            continue;
        };
        if !is_canonical_path_allowed_with_homes(
            &abs_path,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err("forbidden_path");
        }
        let Some(abs_str) = abs_path.to_str() else {
            return Err("invalid_path");
        };

        match delegate(abs_str, with_metadata).await {
            MacosFsDelegateListResult::Ok {
                real_path,
                entries,
                truncated: helper_truncated,
                has_metadata,
            } => {
                let validated_real_path = validate_delegated_real_path(
                    &real_path,
                    effective_home.as_deref(),
                    extra_denied_home,
                )?;
                let raw_entries: Vec<RawFdDirEntry> = entries
                    .into_iter()
                    .filter(|e| {
                        matches!(
                            e.kind,
                            MacosFsDelegateEntryKind::Dir | MacosFsDelegateEntryKind::File
                        )
                    })
                    .map(|e| {
                        let is_dir = e.kind == MacosFsDelegateEntryKind::Dir;
                        let meta = e.meta;
                        RawFdDirEntry {
                            name: e.name,
                            is_dir,
                            size: if is_dir {
                                None
                            } else {
                                meta.as_ref().and_then(|m| m.size)
                            },
                            mtime_ms: meta.as_ref().and_then(|m| m.mtime_ms),
                            birthtime_ms: meta.as_ref().and_then(|m| m.birthtime_ms),
                        }
                    })
                    .collect();
                let partial = helper_truncated || (need_stat && !has_metadata);
                build_and_send_directory_list_done(
                    request_id,
                    requested_path,
                    &validated_real_path,
                    raw_entries,
                    partial,
                    query,
                    tx,
                    auth_rx,
                );
                return Ok(());
            }
            MacosFsDelegateListResult::AppDenied => {
                return Err("macos_full_disk_access_required_app");
            }
            MacosFsDelegateListResult::Refused(reason) => {
                if !is_sentinel {
                    return Err(match reason.as_str() {
                        "not_directory" => "not_directory",
                        "not_found" => "not_found",
                        "bad_path" => "invalid_path",
                        _ => original_err.wire_code,
                    });
                }
                continue;
            }
            MacosFsDelegateListResult::Unavailable(_) => {
                break;
            }
        }
    }

    if is_sentinel && original_err.wire_code == "forbidden_path" {
        Err("macos_full_disk_access_required")
    } else {
        Err(original_err.wire_code)
    }
}

#[cfg(test)]
async fn handle_directory_list_with_delegate(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    resolve_home: &(dyn Fn() -> Option<PathBuf> + Sync),
    allow_macos_delegate: bool,
    delegate: &(dyn Fn(&str, bool) -> BoxDirDelegateFuture<'_> + Send + Sync),
) {
    handle_directory_list_with_policy_and_delegate(
        state,
        msg,
        tx,
        auth_rx,
        resolve_home,
        None,
        allow_macos_delegate,
        delegate,
    )
    .await;
}

async fn handle_directory_list_with_policy_and_delegate(
    _state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    resolve_home: &(dyn Fn() -> Option<PathBuf> + Sync),
    extra_denied_home: Option<&Path>,
    allow_macos_delegate: bool,
    delegate: &(dyn Fn(&str, bool) -> BoxDirDelegateFuture<'_> + Send + Sync),
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let requested_path = match msg.get("path").and_then(|v| v.as_str()) {
        Some(p) if !p.is_empty() => p,
        _ => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.directory_list_error",
                    "requestId": request_id,
                    "error": "invalid_path"
                }),
            );
            return;
        }
    };

    if requested_path == ":drives:" {
        #[cfg(target_os = "windows")]
        {
            let query = msg.get("query").and_then(|v| v.as_object());
            let entries = crate::windows_file_transfer::win32::list_windows_drives();
            build_and_send_directory_list_done(
                request_id,
                requested_path,
                Path::new("__imcodes_windows_drives__"),
                entries,
                false,
                query,
                tx,
                auth_rx,
            );
            return;
        }
        #[cfg(not(target_os = "windows"))]
        {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.directory_list_error",
                    "requestId": request_id,
                    "error": "unsupported_platform"
                }),
            );
            return;
        }
    }

    let is_sentinel = matches!(
        requested_path,
        ":home:" | ":desktop:" | ":downloads:" | ":documents:"
    );
    let candidate_path = match resolve_sentinel_path_with(requested_path, resolve_home) {
        Ok(Some(p)) => p,
        Ok(None) => PathBuf::from(requested_path),
        Err(e) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.directory_list_error",
                    "requestId": request_id,
                    "error": e
                }),
            );
            return;
        }
    };

    let query = msg.get("query").and_then(|v| v.as_object());
    let filter_terms = parse_query_filter_terms(query);
    let (sort_key, _, _) = parse_query_sort_options(query);
    let sort_needs_stat = query.is_some() && matches!(sort_key, "modified" | "created" | "size");
    let meta_mode = if query.is_none() {
        DirectoryMetadataMode::None
    } else if sort_needs_stat {
        DirectoryMetadataMode::PreSortCapped
    } else {
        DirectoryMetadataMode::PostTruncateOrAll
    };

    enum DirListOutcome {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Posix {
            real_path: PathBuf,
            entries: Vec<DirEntrySortable>,
            total: usize,
            partial: bool,
        },
        #[cfg(target_os = "windows")]
        Windows {
            real_path: PathBuf,
            entries: Vec<RawFdDirEntry>,
            total: usize,
            partial: bool,
        },
    }

    let read_result: Result<DirListOutcome, DirOpenError> =
        match open_authorized_directory_detailed_with_policy(
            &candidate_path,
            None,
            resolve_home,
            extra_denied_home,
        ) {
            Ok((dir_fd, real_path, _dir_identity)) => {
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                {
                    use std::os::unix::io::AsRawFd;
                    match read_raw_posix_dirents_from_fd(&dir_fd, &filter_terms) {
                        Ok(dirents) => {
                            let raw_fd = dir_fd.as_raw_fd();
                            let (entries, total, partial) =
                                resolve_and_collect_posix_directory_entries_with(
                                    dirents,
                                    &real_path,
                                    query,
                                    meta_mode,
                                    |c_name| stat_posix_entry_nofollow(raw_fd, c_name),
                                );
                            drop(dir_fd);
                            Ok(DirListOutcome::Posix {
                                real_path,
                                entries,
                                total,
                                partial,
                            })
                        }
                        Err(err) => Err(err),
                    }
                }
                #[cfg(target_os = "windows")]
                {
                    match crate::windows_file_transfer::win32::read_authorized_dir_entries_win(
                        &dir_fd,
                        &filter_terms,
                        meta_mode,
                    ) {
                        Ok((entries, total, partial)) => {
                            drop(dir_fd);
                            Ok(DirListOutcome::Windows {
                                real_path,
                                entries,
                                total,
                                partial,
                            })
                        }
                        Err(err) => Err(err),
                    }
                }
                #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
                {
                    let _ = (dir_fd, real_path, filter_terms, meta_mode);
                    Err(DirOpenError {
                        wire_code: "unsupported_platform",
                        permission_denied: false,
                    })
                }
            }
            Err(err) => Err(err),
        };

    match read_result {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Ok(DirListOutcome::Posix {
            real_path,
            entries,
            total,
            partial,
        }) => {
            send_directory_list_done_payload(
                request_id,
                requested_path,
                &real_path,
                entries,
                total,
                partial,
                query.is_some(),
                tx,
                auth_rx,
            );
        }
        #[cfg(target_os = "windows")]
        Ok(DirListOutcome::Windows {
            real_path,
            entries,
            total,
            partial,
        }) => {
            build_and_send_directory_list_done_with_total(
                request_id,
                requested_path,
                &real_path,
                entries,
                Some(total),
                partial,
                query,
                tx,
                auth_rx,
            );
        }
        Err(err) => {
            let final_err = if allow_macos_delegate && err.permission_denied {
                match try_delegate_directory_list(
                    requested_path,
                    &candidate_path,
                    is_sentinel,
                    err,
                    resolve_home,
                    extra_denied_home,
                    query,
                    sort_needs_stat,
                    tx,
                    auth_rx,
                    request_id,
                    delegate,
                )
                .await
                {
                    Ok(()) => return,
                    Err(code) => code,
                }
            } else if cfg!(target_os = "macos") && is_sentinel && err.wire_code == "forbidden_path"
            {
                "macos_full_disk_access_required"
            } else {
                err.wire_code
            };
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.directory_list_error",
                    "requestId": request_id,
                    "error": final_err
                }),
            );
        }
    }
}

async fn handle_macos_open_fda(
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    #[cfg(not(target_os = "macos"))]
    {
        send_if_auth(
            auth_rx,
            tx,
            json!({
                "type": "file.macos_open_full_disk_access_error",
                "requestId": request_id,
                "error": "unsupported_platform"
            }),
        );
    }
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
            .status()
            .await;
        match status {
            Ok(s) if s.success() => {
                send_if_auth(
                    auth_rx,
                    tx,
                    json!({
                        "type": "file.macos_open_full_disk_access_done",
                        "requestId": request_id
                    }),
                );
            }
            _ => {
                send_if_auth(
                    auth_rx,
                    tx,
                    json!({
                        "type": "file.macos_open_full_disk_access_error",
                        "requestId": request_id,
                        "error": "no_active_gui_session"
                    }),
                );
            }
        }
    }
}

pub fn create_machine_direct_proof(
    capability: &str,
    role: &str,
    request_id: &str,
    target_nonce: &str,
    source_nonce: Option<&str>,
    resume_offset: u64,
) -> Result<String, &'static str> {
    let secret = B64URL
        .decode(capability)
        .map_err(|_| "invalid_capability")?;
    if secret.len() != 32 {
        return Err("invalid_capability");
    }
    let base = if role == "target" {
        format!("target:{request_id}:{target_nonce}")
    } else {
        format!(
            "source:{request_id}:{target_nonce}:{}",
            source_nonce.unwrap_or("")
        )
    };
    let input = if resume_offset > 0 {
        format!("{base}:resume:{resume_offset}")
    } else {
        base
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
    let sig = hmac::sign(&key, input.as_bytes());
    Ok(B64URL.encode(sig.as_ref()))
}

pub fn derive_machine_direct_key(
    capability: &str,
    target_nonce: &str,
    source_nonce: &str,
    request_id: &str,
) -> Result<[u8; 32], &'static str> {
    let secret = B64URL
        .decode(capability)
        .map_err(|_| "invalid_capability")?;
    if secret.len() != 32 {
        return Err("invalid_capability");
    }
    let salt_bytes = format!("{target_nonce}:{source_nonce}");
    let info_bytes = format!("imcodes-machine-direct-v1:{request_id}");
    let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, salt_bytes.as_bytes());
    let prk = salt.extract(&secret);
    let info = [info_bytes.as_bytes()];
    let okm = prk
        .expand(&info, HkdfLen32)
        .map_err(|_| "hkdf_expand_failed")?;
    let mut out = [0u8; 32];
    okm.fill(&mut out).map_err(|_| "hkdf_fill_failed")?;
    Ok(out)
}

struct HkdfLen32;
impl hkdf::KeyType for HkdfLen32 {
    fn len(&self) -> usize {
        32
    }
}

fn frame_iv(key: &[u8; 32], counter: u64) -> [u8; 12] {
    let hkey = hmac::Key::new(hmac::HMAC_SHA256, key);
    let msg = format!("iv:{counter}");
    let tag = hmac::sign(&hkey, msg.as_bytes());
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&tag.as_ref()[..12]);
    iv
}

pub fn encrypt_machine_direct_frame(
    key: &[u8; 32],
    request_id: &str,
    counter: u64,
    plaintext: &[u8],
) -> Result<Vec<u8>, &'static str> {
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| "bad_key")?;
    let less_safe = aead::LessSafeKey::new(unbound);
    let iv = frame_iv(key, counter);
    let nonce = aead::Nonce::assume_unique_for_key(iv);
    let aad = aead::Aad::from(format!("{request_id}:{counter}"));
    let mut in_out = plaintext.to_vec();
    less_safe
        .seal_in_place_append_tag(nonce, aad, &mut in_out)
        .map_err(|_| "encrypt_failed")?;
    let mut framed = Vec::with_capacity(4 + in_out.len());
    framed.extend_from_slice(&(in_out.len() as u32).to_be_bytes());
    framed.extend_from_slice(&in_out);
    Ok(framed)
}

pub fn decrypt_machine_direct_frame(
    key: &[u8; 32],
    request_id: &str,
    counter: u64,
    ciphertext: &[u8],
) -> Result<Vec<u8>, &'static str> {
    if ciphertext.len() < 17 {
        return Err("invalid_frame");
    }
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| "bad_key")?;
    let less_safe = aead::LessSafeKey::new(unbound);
    let iv = frame_iv(key, counter);
    let nonce = aead::Nonce::assume_unique_for_key(iv);
    let aad = aead::Aad::from(format!("{request_id}:{counter}"));
    let mut buf = ciphertext.to_vec();
    let plain = less_safe
        .open_in_place(nonce, aad, &mut buf)
        .map_err(|_| "frame_auth_failed")?;
    Ok(plain.to_vec())
}

async fn handle_machine_direct_upload(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r.to_string(),
        _ => return,
    };
    {
        let mut active = state.active_direct.lock().await;
        if active.len() >= MACHINE_DIRECT_MAX_CONCURRENT || active.contains(&request_id) {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.error",
                    "requestId": request_id,
                    "error": "transfer_failed"
                }),
            );
            return;
        }
        active.insert(request_id.clone());
    }

    let result = execute_machine_direct_receive(state, msg, &request_id, auth_rx).await;
    state.active_direct.lock().await.remove(&request_id);
    match result {
        Ok(attachment) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.done",
                    "requestId": request_id,
                    "attachment": attachment
                }),
            );
        }
        Err(err) if err == "session_revoked" => {}
        Err(err) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.error",
                    "requestId": request_id,
                    "error": err
                }),
            );
        }
    }
}

async fn connect_machine_direct_candidates(
    candidates: &[Value],
    connect_timeout: Duration,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<TcpStream, &'static str> {
    for cand in candidates {
        if !is_auth_active(auth_rx) {
            return Err("session_revoked");
        }
        let host = match cand.get("host").and_then(|v| v.as_str()) {
            Some(h) => h,
            None => continue,
        };
        let port = match cand.get("port").and_then(|v| v.as_u64()) {
            Some(p) if (1..=65535).contains(&p) => p as u16,
            _ => continue,
        };
        let conn = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => return Err("session_revoked"),
            res = tokio::time::timeout(connect_timeout, TcpStream::connect((host, port))) => res,
        };
        if let Ok(Ok(s)) = conn {
            return Ok(s);
        }
    }
    Err("connect_failed")
}

async fn read_json_line_until_deadline(
    stream: &mut TcpStream,
    deadline: tokio::time::Instant,
    max_bytes: usize,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<Value, &'static str> {
    let line_buf = tokio::select! {
        _ = wait_auth_revoked(auth_rx) => return Err("session_revoked"),
        timed = tokio::time::timeout_at(deadline, async {
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            loop {
                stream.read_exact(&mut b).await.map_err(|_| "transfer_failed")?;
                if b[0] == b'\n' {
                    break;
                }
                buf.push(b[0]);
                if buf.len() > max_bytes {
                    return Err("transfer_failed");
                }
            }
            Ok(buf)
        }) => match timed {
            Ok(inner) => inner?,
            Err(_) => return Err("timeout"),
        },
    };
    serde_json::from_slice(&line_buf).map_err(|_| "auth_failed")
}

async fn write_all_until_deadline(
    stream: &mut TcpStream,
    data: &[u8],
    deadline: tokio::time::Instant,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => Err("session_revoked"),
        timed = tokio::time::timeout_at(deadline, stream.write_all(data)) => match timed {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err("transfer_failed"),
            Err(_) => Err("timeout"),
        },
    }
}

async fn read_exact_with_stall_and_auth(
    stream: &mut TcpStream,
    buf: &mut [u8],
    stall_timeout: Duration,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => Err("session_revoked"),
        timed = tokio::time::timeout(stall_timeout, stream.read_exact(buf)) => match timed {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(_)) => Err("transfer_failed"),
            Err(_) => Err("timeout"),
        },
    }
}

async fn write_all_with_stall_and_auth(
    stream: &mut TcpStream,
    data: &[u8],
    stall_timeout: Duration,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => Err("session_revoked"),
        timed = tokio::time::timeout(stall_timeout, stream.write_all(data)) => match timed {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err("transfer_failed"),
            Err(_) => Err("timeout"),
        },
    }
}

async fn flush_with_stall_and_auth(
    stream: &mut TcpStream,
    stall_timeout: Duration,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<(), &'static str> {
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => Err("session_revoked"),
        timed = tokio::time::timeout(stall_timeout, stream.flush()) => match timed {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err("transfer_failed"),
            Err(_) => Err("timeout"),
        },
    }
}

async fn extract_source_identity_from_open_file(
    file: &tokio::fs::File,
) -> Result<SourceIdentity, &'static str> {
    #[cfg(target_os = "windows")]
    {
        let cloned = file.try_clone().await.map_err(|_| "source_invalid")?;
        let std_file = cloned.into_std().await;
        return crate::windows_file_transfer::win32::extract_identity_from_handle(&std_file)
            .map_err(map_open_error_to_direct_fetch_error);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let meta = file.metadata().await.map_err(|_| "source_invalid")?;
        if !meta.is_file() {
            return Err("source_invalid");
        }
        return Ok(extract_source_identity(&meta));
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = file;
        Err("transfer_failed")
    }
}

async fn execute_machine_direct_receive(
    state: &FileTransferState,
    msg: &Value,
    request_id: &str,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<Value, &'static str> {
    execute_machine_direct_receive_with_timeouts(
        state,
        msg,
        request_id,
        auth_rx,
        MACHINE_DIRECT_CONNECT_TIMEOUT,
        MACHINE_DIRECT_HANDSHAKE_TIMEOUT,
        MACHINE_DIRECT_STALL_TIMEOUT,
    )
    .await
}

async fn execute_machine_direct_receive_with_timeouts(
    state: &FileTransferState,
    msg: &Value,
    request_id: &str,
    auth_rx: &mut watch::Receiver<bool>,
    connect_timeout: Duration,
    handshake_timeout: Duration,
    stall_timeout: Duration,
) -> Result<Value, &'static str> {
    if !is_auth_active(auth_rx) {
        return Err("session_revoked");
    }
    if cfg!(not(any(target_os = "windows", target_os = "macos", target_os = "linux"))) {
        return Err("unsupported_platform");
    }
    if let Some(expires_at) = msg.get("expiresAt").and_then(|v| v.as_u64()) {
        if now_epoch_ms() > expires_at {
            return Err("expired");
        }
    }
    let capability = msg
        .get("capability")
        .and_then(|v| v.as_str())
        .ok_or("auth_failed")?;
    let candidates = msg
        .get("candidates")
        .and_then(|v| v.as_array())
        .filter(|c| !c.is_empty())
        .ok_or("connect_failed")?;
    let raw_name = msg
        .get("sanitizedName")
        .or_else(|| msg.get("originalName"))
        .and_then(|v| v.as_str())
        .unwrap_or("direct.bin");
    let safe_name = sanitize_upload_filename(raw_name).map_err(|_| "source_invalid")?;

    let mut stream =
        connect_machine_direct_candidates(candidates, connect_timeout, auth_rx).await?;
    let handshake_deadline = tokio::time::Instant::now() + handshake_timeout;
    let target_nonce_bytes = generate_random_hex_token(12).map_err(|_| "transfer_failed")?;
    let target_nonce = B64URL.encode(target_nonce_bytes.as_bytes());
    let target_nonce = &target_nonce[..24.min(target_nonce.len())];
    let proof = create_machine_direct_proof(capability, "target", request_id, target_nonce, None, 0)
        .map_err(|_| "auth_failed")?;

    let hello = serde_json::to_string(&json!({
        "type": "target_hello",
        "requestId": request_id,
        "nonce": target_nonce,
        "proof": proof,
    }))
    .map_err(|_| "transfer_failed")?;
    write_all_until_deadline(
        &mut stream,
        format!("{hello}\n").as_bytes(),
        handshake_deadline,
        auth_rx,
    )
    .await?;

    let src_hello =
        read_json_line_until_deadline(&mut stream, handshake_deadline, 4096, auth_rx).await?;
    let source_nonce = src_hello
        .get("nonce")
        .and_then(|v| v.as_str())
        .ok_or("auth_failed")?;
    let expected_src_proof = create_machine_direct_proof(
        capability,
        "source",
        request_id,
        target_nonce,
        Some(source_nonce),
        0,
    )
    .map_err(|_| "auth_failed")?;
    let actual_src_proof = src_hello
        .get("proof")
        .and_then(|v| v.as_str())
        .ok_or("auth_failed")?;
    if !crate::port_forward::crypto::constant_time_str_eq(&expected_src_proof, actual_src_proof) {
        return Err("auth_failed");
    }

    let key = derive_machine_direct_key(capability, target_nonce, source_nonce, request_id)
        .map_err(|e| if e == "invalid_capability" { "auth_failed" } else { "transfer_failed" })?;
    let attachment_id = format!(
        "dir_{}",
        generate_random_hex_token(12).map_err(|_| "transfer_failed")?
    );
    let upload_ctx = state.effective_upload_root();
    let (eff_home, extra_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
    let (staging_ctx, mut out_file, upload_root_opt) = stage_default_upload_file(
        &upload_ctx,
        &attachment_id,
        &safe_name,
        state.bound_user.as_deref(),
    )
    .await?;
    let upload_root = upload_root_opt.unwrap_or(upload_ctx.root_dir);

    let mut counter: u64 = 0;
    let mut total: u64 = 0;
    loop {
        let mut len_buf = [0u8; 4];
        if let Err(err) =
            read_exact_with_stall_and_auth(&mut stream, &mut len_buf, stall_timeout, auth_rx).await
        {
            drop(out_file);
            staging_ctx.cleanup_part();
            return Err(err);
        }
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        if frame_len < 17 || frame_len > 256 * 1024 {
            drop(out_file);
            staging_ctx.cleanup_part();
            return Err("transfer_failed");
        }
        let mut cipher = vec![0u8; frame_len];
        if let Err(err) =
            read_exact_with_stall_and_auth(&mut stream, &mut cipher, stall_timeout, auth_rx).await
        {
            drop(out_file);
            staging_ctx.cleanup_part();
            return Err(err);
        }
        let plain = decrypt_machine_direct_frame(&key, request_id, counter, &cipher)
            .map_err(|_| "auth_failed")
            .inspect_err(|_| {
                staging_ctx.cleanup_part();
            })?;
        counter += 1;
        if plain.is_empty() {
            drop(out_file);
            staging_ctx.cleanup_part();
            return Err("transfer_failed");
        }
        match plain[0] {
            MACHINE_DIRECT_FRAME_DATA => {
                total += (plain.len() - 1) as u64;
                if total > MAX_FILE_SIZE {
                    drop(out_file);
                    staging_ctx.cleanup_part();
                    return Err("size_mismatch");
                }
                if out_file.write_all(&plain[1..]).await.is_err() {
                    drop(out_file);
                    staging_ctx.cleanup_part();
                    return Err("transfer_failed");
                }
            }
            MACHINE_DIRECT_FRAME_FINISH => break,
            _ => {
                drop(out_file);
                staging_ctx.cleanup_part();
                return Err("transfer_failed");
            }
        }
    }
    let _ = out_file.flush().await;
    drop(out_file);

    if !is_auth_active(auth_rx) {
        staging_ctx.cleanup_part();
        return Err("session_revoked");
    }

    let (dest_path, final_identity) = commit_staged_file_in_authorized_dir_with_policy(
        &staging_ctx,
        &safe_name,
        Some(&upload_root),
        &|| eff_home.clone(),
        extra_home.as_deref(),
    )
    .inspect_err(|_| {
        staging_ctx.cleanup_part();
    })?;
    let now_ms = now_epoch_ms();
    let entry = AttachmentEntry {
        id: attachment_id.clone(),
        source: "upload".to_string(),
        server_id: state.server_id.clone(),
        daemon_path: dest_path,
        original_name: safe_name.clone(),
        mime: sniff_mime(&safe_name),
        size: total,
        created_at: format_iso8601_utc(now_ms),
        expires_at: Some(format_iso8601_utc(now_ms + 3_600_000)),
        expires_at_ms: Some(now_ms + 3_600_000),
        identity: Some(final_identity),
    };
    let ref_val = entry.to_attachment_ref();
    state.insert_attachment(attachment_id, entry, now_ms).await;
    Ok(ref_val)
}

fn map_open_error_to_direct_fetch_error(err: &'static str) -> &'static str {
    match err {
        "invalid_path" | "not_found" | "forbidden_path" | "not_regular_file" | "file_too_large"
        | "forbidden" | "file_changed" => "source_invalid",
        _ => "transfer_failed",
    }
}

fn bounded_original_name_for_fetch_start(real_path: &Path) -> String {
    let raw = real_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("file");
    if raw.len() <= 1024 {
        return raw.to_string();
    }
    let mut end = 1024;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    let truncated = &raw[..end];
    if truncated.is_empty() {
        "file".to_string()
    } else {
        truncated.to_string()
    }
}

async fn handle_machine_direct_fetch(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
) {
    handle_machine_direct_fetch_with_timeouts(
        state,
        msg,
        tx,
        auth_rx,
        MACHINE_DIRECT_CONNECT_TIMEOUT,
        MACHINE_DIRECT_HANDSHAKE_TIMEOUT,
        MACHINE_DIRECT_STALL_TIMEOUT,
    )
    .await;
}

async fn handle_machine_direct_fetch_with_timeouts(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &mut watch::Receiver<bool>,
    connect_timeout: Duration,
    handshake_timeout: Duration,
    stall_timeout: Duration,
) {
    if !is_auth_active(auth_rx) {
        return;
    }
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r.to_string(),
        _ => return,
    };
    {
        let mut active = state.active_direct.lock().await;
        if active.len() >= MACHINE_DIRECT_MAX_CONCURRENT || active.contains(&request_id) {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.fetch_error",
                    "requestId": request_id,
                    "error": "transfer_failed"
                }),
            );
            return;
        }
        active.insert(request_id.clone());
    }

    let res: Result<u64, &'static str> = async {
        let expires_at = msg
            .get("expiresAt")
            .and_then(|v| v.as_u64())
            .filter(|v| *v > 0)
            .ok_or("transfer_failed")?;
        if now_epoch_ms() > expires_at {
            return Err("expired");
        }
        let source_path = match msg.get("sourcePath").and_then(|v| v.as_str()) {
            Some(p) if !p.is_empty() && !p.contains('\0') => p,
            _ => return Err("source_invalid"),
        };
        let capability = msg
            .get("capability")
            .and_then(|v| v.as_str())
            .filter(|c| !c.is_empty())
            .ok_or("auth_failed")?;
        let candidates = msg
            .get("candidates")
            .and_then(|v| v.as_array())
            .filter(|c| !c.is_empty())
            .ok_or("connect_failed")?;

        let (eff_home, extra_home) = resolve_windows_effective_homes(state.bound_user.as_deref());
        let (mut file, real_path, identity) = open_authorized_regular_file_with_policy(
            Path::new(source_path),
            None,
            None,
            &|| eff_home.clone(),
            extra_home.as_deref(),
        )
        .map_err(map_open_error_to_direct_fetch_error)?;

        let original_name = bounded_original_name_for_fetch_start(&real_path);

        let mut stream =
            connect_machine_direct_candidates(candidates, connect_timeout, auth_rx).await?;
        let handshake_deadline = tokio::time::Instant::now() + handshake_timeout;

        // Receive target_hello within the total handshake deadline.
        let target_hello =
            read_json_line_until_deadline(&mut stream, handshake_deadline, 2048, auth_rx).await?;
        if target_hello.get("type").and_then(|v| v.as_str()) != Some("target_hello")
            || target_hello.get("requestId").and_then(|v| v.as_str()) != Some(request_id.as_str())
        {
            return Err("auth_failed");
        }
        let target_nonce = target_hello
            .get("nonce")
            .and_then(|v| v.as_str())
            .filter(|n| !n.is_empty())
            .ok_or("auth_failed")?;
        let resume_offset = match target_hello.get("resumeOffset") {
            None => 0,
            Some(v) => v.as_u64().ok_or("size_mismatch")?,
        };
        let actual_target_proof = target_hello
            .get("proof")
            .and_then(|v| v.as_str())
            .ok_or("auth_failed")?;
        let expected_target_proof = create_machine_direct_proof(
            capability,
            "target",
            &request_id,
            target_nonce,
            None,
            resume_offset,
        )
        .map_err(|_| "auth_failed")?;
        if !crate::port_forward::crypto::constant_time_str_eq(
            &expected_target_proof,
            actual_target_proof,
        ) {
            return Err("auth_failed");
        }
        if resume_offset > identity.size {
            return Err("size_mismatch");
        }

        let source_nonce_raw = generate_random_hex_token(12).map_err(|_| "transfer_failed")?;
        let source_nonce = B64URL.encode(source_nonce_raw.as_bytes());
        let source_nonce = &source_nonce[..24.min(source_nonce.len())];
        let src_proof = create_machine_direct_proof(
            capability,
            "source",
            &request_id,
            target_nonce,
            Some(source_nonce),
            resume_offset,
        )
        .map_err(|_| "auth_failed")?;
        let src_hello = serde_json::to_string(&json!({
            "type": "source_hello",
            "requestId": request_id,
            "nonce": source_nonce,
            "proof": src_proof,
        }))
        .map_err(|_| "transfer_failed")?;
        write_all_until_deadline(
            &mut stream,
            format!("{src_hello}\n").as_bytes(),
            handshake_deadline,
            auth_rx,
        )
        .await?;

        // Re-verify open-handle identity right before START so a mutation between open and
        // handshake completion never sends a stale sourceIdentity or splices two versions.
        if extract_source_identity_from_open_file(&file).await? != identity {
            return Err("source_invalid");
        }

        let key = derive_machine_direct_key(capability, target_nonce, source_nonce, &request_id)
            .map_err(|e| {
                if e == "invalid_capability" {
                    "auth_failed"
                } else {
                    "transfer_failed"
                }
            })?;
        let mut start_obj = json!({
            "size": identity.size,
            "originalName": original_name,
            "sourceIdentity": source_identity_to_json(&identity),
        });
        if resume_offset > 0 {
            start_obj["resumeOffset"] = json!(resume_offset);
        }
        let start_msg = serde_json::to_vec(&start_obj).map_err(|_| "transfer_failed")?;
        if start_msg.len() > MACHINE_DIRECT_MAX_START_METADATA_BYTES {
            return Err("transfer_failed");
        }
        let mut start_plain = Vec::with_capacity(1 + start_msg.len());
        start_plain.push(MACHINE_DIRECT_FRAME_START);
        start_plain.extend_from_slice(&start_msg);
        let mut counter = 0u64;
        let frame0 = encrypt_machine_direct_frame(&key, &request_id, counter, &start_plain)
            .map_err(|_| "transfer_failed")?;
        counter += 1;
        write_all_with_stall_and_auth(&mut stream, &frame0, stall_timeout, auth_rx).await?;

        use tokio::io::AsyncSeekExt;
        if resume_offset > 0 {
            file.seek(std::io::SeekFrom::Start(resume_offset))
                .await
                .map_err(|_| "transfer_failed")?;
        }
        let mut sent_total = resume_offset;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            if !is_auth_active(auth_rx) {
                return Err("session_revoked");
            }
            let n = tokio::select! {
                _ = wait_auth_revoked(auth_rx) => return Err("session_revoked"),
                res = file.read(&mut buf) => res.map_err(|_| "transfer_failed")?,
            };
            if n == 0 {
                break;
            }
            sent_total = sent_total.saturating_add(n as u64);
            if sent_total > identity.size {
                return Err("source_invalid");
            }
            let mut plain = Vec::with_capacity(1 + n);
            plain.push(MACHINE_DIRECT_FRAME_DATA);
            plain.extend_from_slice(&buf[..n]);
            let frame = encrypt_machine_direct_frame(&key, &request_id, counter, &plain)
                .map_err(|_| "transfer_failed")?;
            counter += 1;
            write_all_with_stall_and_auth(&mut stream, &frame, stall_timeout, auth_rx).await?;
        }

        // Re-verify open-handle identity before FINISH so an in-place modification during
        // streaming never commits mixed bytes under the initial identity.
        if extract_source_identity_from_open_file(&file).await? != identity {
            return Err("source_invalid");
        }
        if sent_total != identity.size {
            return Err("size_mismatch");
        }
        if !is_auth_active(auth_rx) {
            return Err("session_revoked");
        }
        let mut finish_plain = [0u8; 9];
        finish_plain[0] = MACHINE_DIRECT_FRAME_FINISH;
        finish_plain[1..9].copy_from_slice(&sent_total.to_be_bytes());
        let finish_frame = encrypt_machine_direct_frame(&key, &request_id, counter, &finish_plain)
            .map_err(|_| "transfer_failed")?;
        write_all_with_stall_and_auth(&mut stream, &finish_frame, stall_timeout, auth_rx).await?;
        flush_with_stall_and_auth(&mut stream, stall_timeout, auth_rx).await?;
        Ok(sent_total)
    }
    .await;

    state.active_direct.lock().await.remove(&request_id);
    match res {
        Ok(size) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.fetch_done",
                    "requestId": request_id,
                    "size": size
                }),
            );
        }
        Err(err) if err == "session_revoked" => {}
        Err(err) => {
            send_if_auth(
                auth_rx,
                tx,
                json!({
                    "type": "file.machine_direct.fetch_error",
                    "requestId": request_id,
                    "error": err
                }),
            );
        }
    }
}

#[cfg(test)]
#[path = "tests/file_transfer/mod.rs"]
mod tests;
