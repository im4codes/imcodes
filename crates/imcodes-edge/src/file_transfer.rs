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
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use uuid::Uuid;

    #[test]
    fn iso8601_formatting_is_exact() {
        assert_eq!(format_iso8601_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_iso8601_utc(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
    }

    #[test]
    fn rejects_traversal_filenames_and_sensitive_home_dirs() {
        assert!(sanitize_upload_filename("../etc/passwd").is_err());
        assert!(sanitize_upload_filename("sub/file.txt").is_err());
        assert!(sanitize_upload_filename("hello.txt").is_ok());
        let scoped_home = PathBuf::from("/tmp/imcodes_denied_home_check");
        assert!(!is_canonical_path_allowed_with_home(
            &scoped_home.join(".ssh").join("id_ed25519"),
            Some(&scoped_home)
        ));
        assert!(!is_canonical_path_allowed_with_home(
            &scoped_home.join(".gnupg"),
            Some(&scoped_home)
        ));
        assert!(!is_canonical_path_allowed_with_home(
            &scoped_home.join(".pki").join("nssdb"),
            Some(&scoped_home)
        ));
        if let Some(home) = home_dir() {
            assert!(!is_canonical_path_allowed(&home.join(".ssh").join("id_ed25519")));
            assert!(!is_canonical_path_allowed(&home.join(".gnupg")));
            assert!(!is_canonical_path_allowed(&home.join(".pki").join("nssdb")));
        }
    }

    #[test]
    fn machine_direct_hkdf_and_aes_gcm_roundtrip() {
        let cap = B64URL.encode([7u8; 32]);
        let p_t = create_machine_direct_proof(&cap, "target", "req_1234567890abcdef", "tnonce", None, 0).unwrap();
        let p_s = create_machine_direct_proof(&cap, "source", "req_1234567890abcdef", "tnonce", Some("snonce"), 0).unwrap();
        assert!(!p_t.is_empty() && !p_s.is_empty());

        let key = derive_machine_direct_key(&cap, "tnonce", "snonce", "req_1234567890abcdef").unwrap();
        let frame = encrypt_machine_direct_frame(&key, "req_1234567890abcdef", 0, b"\x01hello-direct").unwrap();
        let frame_len = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
        assert_eq!(frame_len + 4, frame.len());
        let plain = decrypt_machine_direct_frame(&key, "req_1234567890abcdef", 0, &frame[4..]).unwrap();
        assert_eq!(plain, b"\x01hello-direct");
        assert!(decrypt_machine_direct_frame(&key, "req_1234567890abcdef", 1, &frame[4..]).is_err());
    }

    #[test]
    fn source_identity_to_json_preserves_safe_numbers_and_64bit_ntfs_strings() {
        let small = SourceIdentity {
            size: 42,
            mtime_ms: 1_700_000_000_123,
            device: 7,
            inode: JS_MAX_SAFE_INTEGER,
        };
        let small_json = source_identity_to_json(&small);
        assert_eq!(small_json["device"], json!(7));
        assert_eq!(small_json["inode"], json!(JS_MAX_SAFE_INTEGER));

        let large = SourceIdentity {
            size: 128,
            mtime_ms: 1_700_000_000_456,
            device: JS_MAX_SAFE_INTEGER + 1,
            inode: 57_420_895_249_428_693,
        };
        let large_json = source_identity_to_json(&large);
        assert_eq!(
            large_json["device"],
            Value::String((JS_MAX_SAFE_INTEGER + 1).to_string())
        );
        assert_eq!(
            large_json["inode"],
            Value::String("57420895249428693".to_string())
        );

        let max_id = SourceIdentity {
            size: 1,
            mtime_ms: 1,
            device: u64::MAX,
            inode: u64::MAX,
        };
        let max_json = source_identity_to_json(&max_id);
        assert_eq!(max_json["inode"], Value::String(u64::MAX.to_string()));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn handle_machine_direct_fetch_streams_with_source_path_and_strict_frames() {
        use tokio::net::TcpListener;

        const VALID_DIRECT_ERRORS: &[&str] = &[
            "connect_failed",
            "auth_failed",
            "timeout",
            "transfer_failed",
            "size_mismatch",
            "expired",
            "source_invalid",
        ];

        async fn read_encrypted_frame(
            sock: &mut tokio::net::TcpStream,
            key: &[u8; 32],
            req_id: &str,
            counter: u64,
        ) -> Vec<u8> {
            let mut len_buf = [0u8; 4];
            sock.read_exact(&mut len_buf).await.unwrap();
            let frame_len = u32::from_be_bytes(len_buf) as usize;
            let mut cipher = vec![0u8; frame_len];
            sock.read_exact(&mut cipher).await.unwrap();
            decrypt_machine_direct_frame(key, req_id, counter, &cipher).unwrap()
        }

        let dir = std::env::temp_dir().join(format!("imcodes_direct_fetch_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src_path = dir.join("payload.bin");
        let payload = b"0123456789abcdef-direct-fetch-body";
        fs::write(&src_path, payload).unwrap();

        let state = FileTransferState::new(
            "srv_fetch".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        let cap = B64URL.encode([9u8; 32]);

        // 1. Full transfer, mid-stream resumed transfer (resumeOffset = 10), and empty-tail resume (resumeOffset = payload.len())
        for resume_offset in [0u64, 10u64, payload.len() as u64] {
            let req_id = format!("req_fetch_ok_{resume_offset}");
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let cap_clone = cap.clone();
            let req_clone = req_id.clone();
            let target_task = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    &req_clone,
                    target_nonce,
                    None,
                    resume_offset,
                )
                .unwrap();
                let mut hello = json!({
                    "type": "target_hello",
                    "requestId": req_clone,
                    "nonce": target_nonce,
                    "proof": proof,
                });
                if resume_offset > 0 {
                    hello["resumeOffset"] = json!(resume_offset);
                }
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();

                let mut line = Vec::new();
                let mut b = [0u8; 1];
                loop {
                    sock.read_exact(&mut b).await.unwrap();
                    if b[0] == b'\n' {
                        break;
                    }
                    line.push(b[0]);
                }
                let src_hello: Value = serde_json::from_slice(&line).unwrap();
                assert_eq!(src_hello["type"], "source_hello");
                assert_eq!(src_hello["requestId"], req_clone);
                let source_nonce = src_hello["nonce"].as_str().unwrap();
                assert_eq!(source_nonce.len(), 24);
                let expected_src_proof = create_machine_direct_proof(
                    &cap_clone,
                    "source",
                    &req_clone,
                    target_nonce,
                    Some(source_nonce),
                    resume_offset,
                )
                .unwrap();
                assert_eq!(src_hello["proof"], expected_src_proof);

                let key =
                    derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, &req_clone)
                        .unwrap();

                // Frame 0: START
                let f0 = read_encrypted_frame(&mut sock, &key, &req_clone, 0).await;
                assert_eq!(f0[0], MACHINE_DIRECT_FRAME_START);
                let start_json: Value = serde_json::from_slice(&f0[1..]).unwrap();
                let obj = start_json.as_object().unwrap();
                assert!(obj.get("type").is_none());
                assert!(obj.get("requestId").is_none());
                assert!(obj.get("offset").is_none());
                assert_eq!(obj.get("size").and_then(|v| v.as_u64()), Some(payload.len() as u64));
                assert_eq!(obj.get("originalName").and_then(|v| v.as_str()), Some("payload.bin"));
                assert!(obj.get("sourceIdentity").is_some());
                if resume_offset > 0 {
                    assert_eq!(
                        obj.get("resumeOffset").and_then(|v| v.as_u64()),
                        Some(resume_offset)
                    );
                } else {
                    assert!(!obj.contains_key("resumeOffset"));
                }

                // Frame 1+: DATA until FINISH
                let mut counter = 1u64;
                let mut received = Vec::new();
                loop {
                    let frame = read_encrypted_frame(&mut sock, &key, &req_clone, counter).await;
                    counter += 1;
                    match frame[0] {
                        MACHINE_DIRECT_FRAME_DATA => received.extend_from_slice(&frame[1..]),
                        MACHINE_DIRECT_FRAME_FINISH => {
                            assert_eq!(frame.len(), 9);
                            let declared = u64::from_be_bytes(frame[1..9].try_into().unwrap());
                            assert_eq!(declared, payload.len() as u64);
                            break;
                        }
                        other => panic!("unexpected frame tag {other}"),
                    }
                }
                received
            });

            handle_machine_direct_fetch(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
            )
            .await;

            let received = target_task.await.unwrap();
            assert_eq!(received.as_slice(), &payload[resume_offset as usize..]);
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_done");
            assert_eq!(resp["requestId"], req_id);
            assert_eq!(resp["size"], payload.len() as u64);
        }

        // 2. Error paths must map strictly to MACHINE_DIRECT_FILE_TRANSFER_ERROR
        let err_cases = [
            (
                "req_fetch_expired",
                src_path.to_string_lossy().to_string(),
                now_epoch_ms().saturating_sub(1_000),
                vec![json!({ "host": "127.0.0.1", "port": 1 })],
                "expired",
            ),
            (
                "req_fetch_missing",
                dir.join("missing.bin").to_string_lossy().to_string(),
                now_epoch_ms() + 60_000,
                vec![json!({ "host": "127.0.0.1", "port": 1 })],
                "source_invalid",
            ),
            (
                "req_fetch_connect_fail",
                src_path.to_string_lossy().to_string(),
                now_epoch_ms() + 60_000,
                vec![json!({ "host": "127.0.0.1", "port": 1 })],
                "connect_failed",
            ),
        ];
        for (req_id, path, exp, cands, expected_err) in err_cases {
            handle_machine_direct_fetch(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": cands,
                    "sourcePath": path,
                    "expiresAt": exp,
                }),
                &tx,
                &mut auth_rx,
            )
            .await;
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["requestId"], req_id);
            let err_str = resp["error"].as_str().unwrap();
            assert!(
                VALID_DIRECT_ERRORS.contains(&err_str),
                "unexpected error code {err_str}"
            );
            assert_eq!(err_str, expected_err);
        }

        // 3. Out-of-range resumeOffset > size must fail with size_mismatch
        {
            let req_id = "req_fetch_bad_resume";
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let cap_clone = cap.clone();
            let target_task = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let bad_offset = (payload.len() as u64) + 1;
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    req_id,
                    target_nonce,
                    None,
                    bad_offset,
                )
                .unwrap();
                let hello = json!({
                    "type": "target_hello",
                    "requestId": req_id,
                    "nonce": target_nonce,
                    "proof": proof,
                    "resumeOffset": bad_offset,
                });
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            });
            handle_machine_direct_fetch(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
            )
            .await;
            target_task.await.unwrap();
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "size_mismatch");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn handle_machine_direct_fetch_rejects_same_length_source_mutation_before_start_and_finish() {
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_fetch_mut_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src_path = dir.join("mutable.bin");
        let state = FileTransferState::new(
            "srv_mut".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        let cap = B64URL.encode([11u8; 32]);

        // 1. Same-length overwrite during accept/before START must fail with source_invalid and never emit START/FINISH
        {
            fs::write(&src_path, b"AAAAAA").unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let src_clone = src_path.clone();
            let cap_clone = cap.clone();
            let req_id = "req_mut_pre_start";
            let target_task = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                tokio::time::sleep(Duration::from_millis(15)).await;
                fs::write(&src_clone, b"BBBBBB").unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    req_id,
                    target_nonce,
                    None,
                    3,
                )
                .unwrap();
                let hello = json!({
                    "type": "target_hello",
                    "requestId": req_id,
                    "nonce": target_nonce,
                    "proof": proof,
                    "resumeOffset": 3,
                });
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
                let mut line = Vec::new();
                let mut b = [0u8; 1];
                while sock.read_exact(&mut b).await.is_ok() {
                    line.push(b[0]);
                    if b[0] == b'\n' {
                        break;
                    }
                }
                let mut extra = [0u8; 4];
                assert!(
                    sock.read_exact(&mut extra).await.is_err(),
                    "must not send encrypted START frame when handle identity changed"
                );
            });
            handle_machine_direct_fetch(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
            )
            .await;
            target_task.await.unwrap();
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "source_invalid");
            assert!(state.active_direct.lock().await.is_empty());
        }

        // 2. Same-length overwrite mid-stream between START and FINISH must fail with source_invalid and withhold FINISH
        {
            const MID_STREAM_LEN: usize = 4 * 1024 * 1024;
            let initial_bytes = vec![b'A'; MID_STREAM_LEN];
            fs::write(&src_path, &initial_bytes).unwrap();
            let listener_sock = tokio::net::TcpSocket::new_v4().unwrap();
            let _ = listener_sock.set_recv_buffer_size(4096);
            listener_sock.bind("127.0.0.1:0".parse().unwrap()).unwrap();
            let listener = listener_sock.listen(8).unwrap();
            let port = listener.local_addr().unwrap().port();
            let src_clone = src_path.clone();
            let cap_clone = cap.clone();
            let req_id = "req_mut_mid_stream";
            let target_task = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    req_id,
                    target_nonce,
                    None,
                    0,
                )
                .unwrap();
                let hello = json!({
                    "type": "target_hello",
                    "requestId": req_id,
                    "nonce": target_nonce,
                    "proof": proof,
                });
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
                let mut line = Vec::new();
                let mut b = [0u8; 1];
                loop {
                    sock.read_exact(&mut b).await.unwrap();
                    if b[0] == b'\n' {
                        break;
                    }
                    line.push(b[0]);
                }
                let src_hello: Value = serde_json::from_slice(&line).unwrap();
                let source_nonce = src_hello["nonce"].as_str().unwrap();
                let key =
                    derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, req_id)
                        .unwrap();

                // Read START only first; keep TCP backpressure active while mutating the file
                // on disk so the sender is deterministically mid-stream before reaching FINISH.
                let mut len_buf = [0u8; 4];
                sock.read_exact(&mut len_buf).await.unwrap();
                let start_len = u32::from_be_bytes(len_buf) as usize;
                let mut start_cipher = vec![0u8; start_len];
                sock.read_exact(&mut start_cipher).await.unwrap();
                let start_plain =
                    decrypt_machine_direct_frame(&key, req_id, 0, &start_cipher).unwrap();
                assert_eq!(start_plain[0], MACHINE_DIRECT_FRAME_START);

                tokio::time::sleep(Duration::from_millis(20)).await;
                fs::write(&src_clone, vec![b'B'; MID_STREAM_LEN]).unwrap();

                let mut counter = 1u64;
                let mut saw_finish = false;
                loop {
                    let mut len_buf = [0u8; 4];
                    if sock.read_exact(&mut len_buf).await.is_err() {
                        break;
                    }
                    let frame_len = u32::from_be_bytes(len_buf) as usize;
                    let mut cipher = vec![0u8; frame_len];
                    if sock.read_exact(&mut cipher).await.is_err() {
                        break;
                    }
                    let plain = decrypt_machine_direct_frame(&key, req_id, counter, &cipher).unwrap();
                    counter += 1;
                    if plain[0] == MACHINE_DIRECT_FRAME_FINISH {
                        saw_finish = true;
                        break;
                    }
                }
                assert!(!saw_finish, "FINISH frame must not be sent after mid-stream mutation");
            });
            handle_machine_direct_fetch(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
            )
            .await;
            target_task.await.unwrap();
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "source_invalid");
            assert!(state.active_direct.lock().await.is_empty());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn machine_direct_handshake_and_stall_timeouts_release_slots_and_allow_recovery() {
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_direct_timeout_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src_path = dir.join("small.bin");
        fs::write(&src_path, b"healthy-payload").unwrap();

        let state = FileTransferState::new(
            "srv_timeout".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        let cap = B64URL.encode([13u8; 32]);

        // 1. Accepted socket that never sends target_hello must timeout across all 4 slots & free them
        let silent_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let silent_port = silent_listener.local_addr().unwrap().port();
        let silent_accept = tokio::spawn(async move {
            let mut held = Vec::new();
            for _ in 0..MACHINE_DIRECT_MAX_CONCURRENT {
                if let Ok((sock, _)) = silent_listener.accept().await {
                    held.push(sock);
                }
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(held);
        });
        for i in 0..MACHINE_DIRECT_MAX_CONCURRENT {
            let req_id = format!("req_silent_{i}");
            handle_machine_direct_fetch_with_timeouts(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": req_id,
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": silent_port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
                Duration::from_millis(200),
                Duration::from_millis(80),
                Duration::from_millis(80),
            )
            .await;
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "timeout");
        }
        assert!(state.active_direct.lock().await.is_empty());
        silent_accept.await.unwrap();

        // 2. Slowloris 1-byte trickle must NOT reset the handshake deadline
        {
            let trickle_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let trickle_port = trickle_listener.local_addr().unwrap().port();
            let trickle_task = tokio::spawn(async move {
                let (mut sock, _) = trickle_listener.accept().await.unwrap();
                for &b in b"{\"type\":\"target_hello\",\"nonce\":" {
                    if sock.write_all(&[b]).await.is_err() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            });
            let started = std::time::Instant::now();
            handle_machine_direct_fetch_with_timeouts(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": "req_trickle",
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": trickle_port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
                Duration::from_millis(200),
                Duration::from_millis(80),
                Duration::from_millis(80),
            )
            .await;
            assert!(started.elapsed() < Duration::from_millis(450));
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "timeout");
            assert!(state.active_direct.lock().await.is_empty());
            let _ = trickle_task.await;
        }

        // 3. Receive side (execute_machine_direct_receive_with_timeouts) also enforces handshake deadline
        {
            let stalled_recv_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let recv_port = stalled_recv_listener.local_addr().unwrap().port();
            let recv_peer = tokio::spawn(async move {
                let (mut sock, _) = stalled_recv_listener.accept().await.unwrap();
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(Duration::from_millis(200)).await;
            });
            let err = execute_machine_direct_receive_with_timeouts(
                &state,
                &json!({
                    "type": "file.machine_direct.request",
                    "requestId": "req_recv_timeout",
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": recv_port }],
                    "sanitizedName": "stalled.bin",
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                "req_recv_timeout",
                &mut auth_rx,
                Duration::from_millis(200),
                Duration::from_millis(80),
                Duration::from_millis(80),
            )
            .await
            .unwrap_err();
            assert_eq!(err, "timeout");
            recv_peer.await.unwrap();
        }

        // 4. Write stall during large transfer must timeout and free active_direct
        {
            let big_path = dir.join("big.bin");
            fs::write(&big_path, vec![b'Z'; 8 * 1024 * 1024]).unwrap();
            let stall_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let stall_port = stall_listener.local_addr().unwrap().port();
            let cap_clone = cap.clone();
            let stall_peer = tokio::spawn(async move {
                let (mut sock, _) = stall_listener.accept().await.unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    "req_write_stall",
                    target_nonce,
                    None,
                    0,
                )
                .unwrap();
                let hello = json!({
                    "type": "target_hello",
                    "requestId": "req_write_stall",
                    "nonce": target_nonce,
                    "proof": proof,
                });
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
                let mut b = [0u8; 1];
                while sock.read_exact(&mut b).await.is_ok() {
                    if b[0] == b'\n' {
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            });
            handle_machine_direct_fetch_with_timeouts(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": "req_write_stall",
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": stall_port }],
                    "sourcePath": big_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
                Duration::from_millis(200),
                Duration::from_millis(200),
                Duration::from_millis(80),
            )
            .await;
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_error");
            assert_eq!(resp["error"], "timeout");
            assert!(state.active_direct.lock().await.is_empty());
            stall_peer.await.unwrap();
        }

        // 5. Subsequent normal request succeeds cleanly after slot recovery
        {
            let ok_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let ok_port = ok_listener.local_addr().unwrap().port();
            let cap_clone = cap.clone();
            let ok_peer = tokio::spawn(async move {
                let (mut sock, _) = ok_listener.accept().await.unwrap();
                let target_nonce = "targetNonce01234567890ab";
                let proof = create_machine_direct_proof(
                    &cap_clone,
                    "target",
                    "req_recover_ok",
                    target_nonce,
                    None,
                    0,
                )
                .unwrap();
                let hello = json!({
                    "type": "target_hello",
                    "requestId": "req_recover_ok",
                    "nonce": target_nonce,
                    "proof": proof,
                });
                sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
                let mut line = Vec::new();
                let mut b = [0u8; 1];
                loop {
                    sock.read_exact(&mut b).await.unwrap();
                    if b[0] == b'\n' {
                        break;
                    }
                    line.push(b[0]);
                }
                let src_hello: Value = serde_json::from_slice(&line).unwrap();
                let source_nonce = src_hello["nonce"].as_str().unwrap();
                let key =
                    derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, "req_recover_ok")
                        .unwrap();
                let mut counter = 0u64;
                loop {
                    let mut len_buf = [0u8; 4];
                    sock.read_exact(&mut len_buf).await.unwrap();
                    let frame_len = u32::from_be_bytes(len_buf) as usize;
                    let mut cipher = vec![0u8; frame_len];
                    sock.read_exact(&mut cipher).await.unwrap();
                    let plain =
                        decrypt_machine_direct_frame(&key, "req_recover_ok", counter, &cipher)
                            .unwrap();
                    counter += 1;
                    if plain[0] == MACHINE_DIRECT_FRAME_FINISH {
                        break;
                    }
                }
            });
            handle_machine_direct_fetch_with_timeouts(
                &state,
                &json!({
                    "type": "file.machine_direct.fetch_request",
                    "requestId": "req_recover_ok",
                    "capability": cap,
                    "candidates": [{ "host": "127.0.0.1", "port": ok_port }],
                    "sourcePath": src_path.to_string_lossy(),
                    "expiresAt": now_epoch_ms() + 60_000,
                }),
                &tx,
                &mut auth_rx,
                Duration::from_millis(500),
                Duration::from_millis(500),
                Duration::from_millis(500),
            )
            .await;
            ok_peer.await.unwrap();
            let resp = rx.try_recv().unwrap();
            assert_eq!(resp["type"], "file.machine_direct.fetch_done");
            assert_eq!(resp["size"], b"healthy-payload".len() as u64);
            assert!(state.active_direct.lock().await.is_empty());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn directory_list_respects_512_cap_query_filter_and_symlink_rejection() {
        let dir = std::env::temp_dir().join(format!("imcodes_ft_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for i in 0..520 {
            fs::write(dir.join(format!("item_{i:03}.txt")), b"x").unwrap();
        }
        let state = FileTransferState::new(
            "srv_1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        handle_directory_list(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-list",
                "path": dir.to_string_lossy(),
                "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } }
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "file.directory_list_done");
        assert_eq!(reply["truncated"], true);
        assert_eq!(reply["total"], 520);
        assert_eq!(reply["entries"].as_array().unwrap().len(), 512);

        // Test path_handle + inline download + delete
        let test_file = dir.join("sample.txt");
        fs::write(&test_file, b"hello-file").unwrap();
        handle_path_handle(
            &state,
            &json!({
                "type": "file.path_handle",
                "requestId": "req-ph",
                "path": test_file.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let ph = rx.recv().await.unwrap();
        assert_eq!(ph["type"], "file.path_handle_done");
        let att_id = ph["attachment"]["id"].as_str().unwrap().to_string();

        handle_download_inline(
            &state,
            &json!({
                "type": "file.download",
                "downloadId": "dl-1",
                "attachmentId": att_id,
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let dl = rx.recv().await.unwrap();
        assert_eq!(dl["type"], "file.download_done");
        assert_eq!(dl["content"], B64.encode(b"hello-file"));

        // Modifying file invalidates bound sourceIdentity
        fs::write(&test_file, b"tampered-content").unwrap();
        handle_download_inline(
            &state,
            &json!({
                "type": "file.download",
                "downloadId": "dl-changed",
                "attachmentId": att_id,
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let dl_err = rx.recv().await.unwrap();
        assert_eq!(dl_err["type"], "file.download_error");

        // Symlink path_handle rejected
        #[cfg(unix)]
        {
            let link_path = dir.join("sym.txt");
            std::os::unix::fs::symlink(&test_file, &link_path).unwrap();
            handle_path_handle(
                &state,
                &json!({
                    "type": "file.path_handle",
                    "requestId": "req-sym",
                    "path": link_path.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
            )
            .await;
            let sym_err = rx.recv().await.unwrap();
            assert_eq!(sym_err["type"], "file.path_handle_error");

            // TOCTOU counterexample 1: replace registered file with symlink before download -> must fail closed
            let victim = dir.join("secret-victim.txt");
            fs::write(&victim, b"TOP_SECRET_DATA").unwrap();
            let swap_file = dir.join("swapped.txt");
            fs::write(&swap_file, b"benign").unwrap();
            handle_path_handle(
                &state,
                &json!({
                    "type": "file.path_handle",
                    "requestId": "req-swap",
                    "path": swap_file.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
            )
            .await;
            let ph_swap = rx.recv().await.unwrap();
            let swap_att = ph_swap["attachment"]["id"].as_str().unwrap().to_string();
            fs::remove_file(&swap_file).unwrap();
            std::os::unix::fs::symlink(&victim, &swap_file).unwrap();
            handle_download_inline(
                &state,
                &json!({
                    "type": "file.download",
                    "downloadId": "dl-swap",
                    "attachmentId": swap_att,
                }),
                &tx,
                &auth_rx,
            )
            .await;
            let dl_swap_err = rx.recv().await.unwrap();
            assert_eq!(dl_swap_err["type"], "file.download_error");

            // TOCTOU counterexample 2: symlinked directory refused at open(O_DIRECTORY | O_NOFOLLOW)
            let sym_dir = dir.join("sym-dir");
            let real_sub = dir.join("real-sub");
            fs::create_dir_all(&real_sub).unwrap();
            std::os::unix::fs::symlink(&real_sub, &sym_dir).unwrap();
            handle_directory_list(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-symdir",
                    "path": sym_dir.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
            )
            .await;
            let symdir_err = rx.recv().await.unwrap();
            assert_eq!(symdir_err["type"], "file.directory_list_error");

            // TOCTOU counterexample 3: uploaded attachment replaced by symlink pointing to external file -> delete fails closed, victim preserved
            let upl_id = "upl_swap_del";
            let upl_dir = state.cfg.upload_root_dir().join(upl_id);
            fs::create_dir_all(&upl_dir).unwrap();
            let sym_upload = upl_dir.join("payload.txt");
            std::os::unix::fs::symlink(&victim, &sym_upload).unwrap();
            state.attachments.lock().await.insert(
                upl_id.to_string(),
                AttachmentEntry {
                    id: upl_id.to_string(),
                    source: "upload".to_string(),
                    server_id: state.server_id.clone(),
                    daemon_path: sym_upload,
                    original_name: "payload.txt".to_string(),
                    mime: "text/plain".to_string(),
                    size: 15,
                    created_at: format_iso8601_utc(now_epoch_ms()),
                    expires_at: None,
                    expires_at_ms: None,
                    identity: None,
                },
            );
            handle_delete_attachment(
                &state,
                &json!({
                    "type": "file.delete_attachment",
                    "requestId": "del-sym",
                    "attachmentId": upl_id,
                }),
                &tx,
                &auth_rx,
            )
            .await;
            let del_err = rx.recv().await.unwrap();
            assert_eq!(del_err["type"], "file.delete_attachment_error");
            assert_eq!(fs::read(&victim).unwrap(), b"TOP_SECRET_DATA");

            // TOCTOU counterexample 4: staging into symlinked destination directory refused
            assert!(create_staged_file_in_authorized_dir(&sym_dir, "out.txt", None).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn revoked_session_aborts_in_flight_upload_fetch_without_commit_or_reply() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = std::env::temp_dir().join(format!("imcodes_ft_rev_{}", Uuid::new_v4()));
        let target_dir = dir.join("dest");
        fs::create_dir_all(&target_dir).unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let state = Arc::new(FileTransferState::new(
            "srv_1".into(),
            format!("http://127.0.0.1:{}", addr.port()),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        ));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);

        handle_file_message(
            state.clone(),
            json!({
                "type": "file.upload_fetch",
                "uploadId": "upl-rev-1",
                "downloadUrl": format!("http://127.0.0.1:{}/blob", addr.port()),
                "targetPath": target_dir.to_string_lossy(),
                "sanitizedName": "revoked.bin",
                "originalName": "revoked.bin",
                "size": 100
            }),
            tx,
            auth_rx,
        )
        .await;

        let first_frame = rx.recv().await.expect("expected initial progress frame while authorized");
        assert_eq!(first_frame["type"], "file.upload_progress");

        // Now revoke session while upload HTTP body is still in-flight
        let _ = auth_tx.send(false);
        tokio::time::sleep(Duration::from_millis(200)).await;

        assert!(!target_dir.join("revoked.bin").exists());
        let left_entries: Vec<_> = fs::read_dir(&target_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert!(left_entries.is_empty(), "expected no committed or .part files");
        while let Ok(frame) = rx.try_recv() {
            panic!("revoked session emitted post-revocation frame: {frame}");
        }

        server_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    #[tokio::test]
    async fn non_posix_file_operations_fail_closed_without_side_effects() {
        let dir = std::env::temp_dir().join(format!("imcodes_ft_win_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let state = Arc::new(FileTransferState::new(
            "srv_1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        ));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        handle_directory_list(
            &state,
            &json!({ "type": "file.directory_list", "requestId": "r-dir", "path": dir.to_string_lossy() }),
            &tx,
            &auth_rx,
        )
        .await;
        let dir_err = rx.recv().await.unwrap();
        assert_eq!(dir_err["type"], "file.directory_list_error");
        assert_eq!(dir_err["error"], "unsupported_platform");

        handle_path_handle(
            &state,
            &json!({ "type": "file.path_handle", "requestId": "r-ph", "path": dir.to_string_lossy() }),
            &tx,
            &auth_rx,
        )
        .await;
        let ph_err = rx.recv().await.unwrap();
        assert_eq!(ph_err["type"], "file.path_handle_error");
        assert_eq!(ph_err["error"], "unsupported_platform");

        handle_upload_fetch(
            &state,
            &json!({
                "type": "file.upload_fetch",
                "uploadId": "r-up",
                "downloadUrl": "https://im.example.com/blob",
                "filename": "deny.bin",
                "size": 10
            }),
            &tx,
            &mut auth_rx.clone(),
        )
        .await;
        let up_err = rx.recv().await.unwrap();
        assert_eq!(up_err["type"], "file.upload_error");
        assert_eq!(up_err["message"], "unsupported_platform");
        assert_eq!(up_err["code"], "unsupported_platform");
        assert!(!state.cfg.upload_root_dir().exists());

        handle_file_message(
            state.clone(),
            json!({
                "type": "file.download",
                "downloadId": "r-dl",
                "attachmentId": "att-1"
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let dl_err = rx.recv().await.unwrap();
        assert_eq!(dl_err["type"], "file.download_error");
        assert_eq!(dl_err["message"], "unsupported_platform");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_attachment_cache_evicts_expired_before_oldest_and_caps_size() {
        let mut map = HashMap::new();
        let make_entry = |id: &str, created_ms: u64, expires_at_ms: Option<u64>| AttachmentEntry {
            id: id.to_string(),
            source: "upload".to_string(),
            server_id: "srv-1".to_string(),
            daemon_path: PathBuf::from(format!("/tmp/{id}")),
            original_name: format!("{id}.bin"),
            mime: "application/octet-stream".to_string(),
            size: 1,
            created_at: format_iso8601_utc(created_ms),
            expires_at: expires_at_ms.map(format_iso8601_utc),
            expires_at_ms,
            identity: None,
        };

        // 2 expired entries (newer createdAt) + 3 live entries (older createdAt) -> expired must go first
        map.insert("exp-1".into(), make_entry("exp-1", 5_000, Some(10_000)));
        map.insert("exp-2".into(), make_entry("exp-2", 6_000, Some(9_000)));
        map.insert("live-old".into(), make_entry("live-old", 1_000, Some(50_000)));
        map.insert("live-mid".into(), make_entry("live-mid", 2_000, None));
        map.insert("live-new".into(), make_entry("live-new", 3_000, Some(60_000)));

        // Cap at 3 leaves 2 so inserting 1 yields 3; live-old is evicted after exp-1 & exp-2
        prune_attachment_cache(&mut map, 10_000, 3);
        assert_eq!(map.len(), 2);
        assert!(!map.contains_key("exp-1"));
        assert!(!map.contains_key("exp-2"));
        assert!(!map.contains_key("live-old"));
        assert!(map.contains_key("live-mid"));
        assert!(map.contains_key("live-new"));

        prune_attachment_cache(&mut map, 10_000, 0);
        assert!(map.is_empty());
    }

    #[tokio::test]
    async fn handle_path_handle_bounds_attachment_cache_to_max_cached_attachments() {
        let dir = std::env::temp_dir().join(format!("imcodes_att_cap_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        fs::write(&file, b"hello").unwrap();

        let state = FileTransferState::new(
            "srv-1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: dir.join("cred.json"),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        {
            let mut guard = state.attachments.lock().await;
            for i in 0..MAX_CACHED_ATTACHMENTS {
                let id = format!("seed_{i}");
                guard.insert(
                    id.clone(),
                    AttachmentEntry {
                        id,
                        source: "local".into(),
                        server_id: "srv-1".into(),
                        daemon_path: file.clone(),
                        original_name: "sample.txt".into(),
                        mime: "text/plain".into(),
                        size: 5,
                        created_at: format_iso8601_utc(1_000 + i as u64),
                        expires_at: None,
                        expires_at_ms: None,
                        identity: None,
                    },
                );
            }
        }

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        handle_path_handle(
            &state,
            &json!({ "type": "file.path_handle", "requestId": "r-cap", "path": file.to_string_lossy() }),
            &tx,
            &auth_rx,
        )
        .await;
        let done = rx.recv().await.unwrap();
        if !cfg!(any(target_os = "windows", target_os = "macos", target_os = "linux")) {
            assert_eq!(done["type"], "file.path_handle_error");
            assert_eq!(done["error"], "unsupported_platform");
        } else {
            assert_eq!(done["type"], "file.path_handle_done");
            let guard = state.attachments.lock().await;
            assert_eq!(guard.len(), MAX_CACHED_ATTACHMENTS);
            assert!(!guard.contains_key("seed_0"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn lookup_client_upload_invalidates_evicted_attachment_and_preserves_full_capacity_hits() {
        let dir = std::env::temp_dir().join(format!("imcodes_att_xref_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let state = FileTransferState::new(
            "srv-1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: dir.join("cred.json"),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );

        let make_entry = |id: &str, created_ms: u64, expires_at_ms: Option<u64>| AttachmentEntry {
            id: id.to_string(),
            source: "upload".to_string(),
            server_id: "srv-1".to_string(),
            daemon_path: dir.join(format!("{id}.bin")),
            original_name: format!("{id}.bin"),
            mime: "application/octet-stream".to_string(),
            size: 4,
            created_at: format_iso8601_utc(created_ms),
            expires_at: expires_at_ms.map(format_iso8601_utc),
            expires_at_ms,
            identity: None,
        };

        // 1. At exact MAX_CACHED_ATTACHMENTS live entries in both indexes, a lookup hit must NOT evict anything.
        for i in 0..MAX_CACHED_ATTACHMENTS {
            let aid = format!("att_{i}");
            let cid = format!("cli_{i}");
            state
                .insert_uploaded_attachment(
                    aid.clone(),
                    Some(&cid),
                    make_entry(&aid, 10_000 + i as u64, Some(999_999)),
                    10_000 + i as u64,
                )
                .await;
        }
        assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
        assert_eq!(state.client_uploads.lock().await.len(), MAX_CACHED_ATTACHMENTS);
        let hit = state.lookup_client_upload("cli_0", 20_000).await;
        assert_eq!(hit.as_ref().map(|e| e.id.as_str()), Some("att_0"));
        assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
        assert_eq!(state.client_uploads.lock().await.len(), MAX_CACHED_ATTACHMENTS);

        // 2. Inserting a new direct/path attachment evicts att_0 (oldest) from canonical attachments.
        // Subsequent lookup / handle_upload_fetch for cli_0 must invalidate stale cli_0 instead of
        // returning a broken file.upload_done whose att_0 fails download resolution.
        state
            .insert_attachment(
                "direct_new".into(),
                make_entry("direct_new", 50_000, Some(999_999)),
                50_000,
            )
            .await;
        assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
        assert!(!state.attachments.lock().await.contains_key("att_0"));
        assert!(state.lookup_client_upload("cli_0", 50_000).await.is_none());
        assert!(!state.client_uploads.lock().await.contains_key("cli_0"));

        // Re-verify through handle_upload_fetch when cli_1 is orphaned in client_uploads:
        state.attachments.lock().await.remove("att_1");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        handle_upload_fetch(
            &state,
            &json!({
                "type": "file.upload_fetch",
                "uploadId": "up_retry_evicted",
                "clientUploadId": "cli_1",
                "filename": "att_1.bin",
                "size": 4
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "file.upload_error");
        if cfg!(any(target_os = "windows", target_os = "macos", target_os = "linux")) {
            assert_eq!(reply["message"], "missing_download_url");
            assert!(!state.client_uploads.lock().await.contains_key("cli_1"));
        } else {
            assert_eq!(reply["message"], "unsupported_platform");
            assert!(state.lookup_client_upload("cli_1", 50_000).await.is_none());
            assert!(!state.client_uploads.lock().await.contains_key("cli_1"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_machine_direct_receive_enforces_max_cached_attachments() {
        use tokio::io::AsyncWriteExt;
        let dir = std::env::temp_dir().join(format!("imcodes_dir_cap_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let state = FileTransferState::new(
            "srv-1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: dir.join("cred.json"),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );

        for i in 0..MAX_CACHED_ATTACHMENTS {
            let id = format!("old_{i}");
            state
                .insert_attachment(
                    id.clone(),
                    AttachmentEntry {
                        id,
                        source: "local".into(),
                        server_id: "srv-1".into(),
                        daemon_path: dir.join("stub.bin"),
                        original_name: "stub.bin".into(),
                        mime: "application/octet-stream".into(),
                        size: 1,
                        created_at: format_iso8601_utc(1_000 + i as u64),
                        expires_at: None,
                        expires_at_ms: None,
                        identity: None,
                    },
                    1_000 + i as u64,
                )
                .await;
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let cap = B64URL.encode([0x42u8; 32]);
        let req_id = "req_direct_cap";
        let src_nonce = "src_nonce_456";
        let cap_clone = cap.clone();
        let peer_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut hello_line = Vec::new();
            let mut b = [0u8; 1];
            loop {
                sock.read_exact(&mut b).await.unwrap();
                if b[0] == b'\n' {
                    break;
                }
                hello_line.push(b[0]);
            }
            let tgt_hello: Value = serde_json::from_slice(&hello_line).unwrap();
            let tgt_nonce = tgt_hello["nonce"].as_str().unwrap();
            let src_proof = create_machine_direct_proof(
                &cap_clone,
                "source",
                req_id,
                tgt_nonce,
                Some(src_nonce),
                0,
            )
            .unwrap();
            let src_hello = format!(
                "{{\"nonce\":\"{src_nonce}\",\"proof\":\"{src_proof}\"}}\n"
            );
            sock.write_all(src_hello.as_bytes()).await.unwrap();

            let key = derive_machine_direct_key(&cap_clone, tgt_nonce, src_nonce, req_id).unwrap();
            let mut f0 = vec![MACHINE_DIRECT_FRAME_DATA];
            f0.extend_from_slice(b"direct-payload");
            let c0 = encrypt_machine_direct_frame(&key, req_id, 0, &f0).unwrap();
            sock.write_all(&c0).await.unwrap();

            let c1 = encrypt_machine_direct_frame(&key, req_id, 1, &[MACHINE_DIRECT_FRAME_FINISH]).unwrap();
            sock.write_all(&c1).await.unwrap();
            sock.flush().await.unwrap();
        });

        let msg = json!({
            "type": "file.machine_direct.fetch",
            "requestId": req_id,
            "capability": cap,
            "candidates": [{ "host": "127.0.0.1", "port": addr.port() }],
            "sanitizedName": "direct.txt",
        });
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        let att_ref = execute_machine_direct_receive(&state, &msg, req_id, &mut auth_rx)
            .await
            .expect("direct receive succeeds");
        peer_task.await.unwrap();

        let attachments = state.attachments.lock().await;
        assert_eq!(attachments.len(), MAX_CACHED_ATTACHMENTS);
        assert!(attachments.contains_key(att_ref["id"].as_str().unwrap()));
        assert!(!attachments.contains_key("old_0"));
        drop(attachments);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_sentinel_path_skips_home_lookup_for_non_sentinels() {
        assert_eq!(
            resolve_sentinel_path_with("/tmp", || panic!("home_dir must not be called")),
            Ok(None)
        );
        assert_eq!(
            resolve_sentinel_path_with("/var/log/syslog", || panic!("home_dir must not be called")),
            Ok(None)
        );
        assert_eq!(
            resolve_sentinel_path_with(":drives:", || panic!("home_dir must not be called")),
            Ok(None)
        );
        assert_eq!(resolve_sentinel_path_with(":home:", || None), Err("not_found"));
        assert_eq!(
            resolve_sentinel_path_with(":desktop:", || Some(PathBuf::from("/srv/home"))),
            Ok(Some(PathBuf::from("/srv/home/Desktop")))
        );
        assert_eq!(
            resolve_sentinel_path_with(":downloads:", || Some(PathBuf::from("/srv/home"))),
            Ok(Some(PathBuf::from("/srv/home/Downloads")))
        );
        assert_eq!(
            resolve_sentinel_path_with(":documents:", || Some(PathBuf::from("/srv/home"))),
            Ok(Some(PathBuf::from("/srv/home/Documents")))
        );
    }

    #[cfg(unix)]
    #[test]
    fn home_dir_ignores_empty_env_and_resolves_passwd_uid_with_erange_resize() {
        use std::ffi::OsString;

        let uid = unsafe { libc::geteuid() };
        let pw_home = passwd_home_dir_for_uid(uid).expect("effective uid has passwd entry");
        assert!(!pw_home.as_os_str().is_empty());
        assert!(pw_home.is_absolute());

        // Force tiny initial buffer (1 byte) to exercise real ERANGE buffer doubling.
        let pw_home_erange = passwd_home_dir_for_uid_with_initial(uid, 1)
            .expect("ERANGE resize recovers passwd home");
        assert_eq!(pw_home_erange, pw_home);

        // Unset and empty HOME both fall back instead of returning PathBuf::from("").
        assert_eq!(
            home_dir_from_env_and_fallback(None, || Some(pw_home.clone())),
            Some(pw_home.clone())
        );
        assert_eq!(
            home_dir_from_env_and_fallback(Some(OsString::from("")), || Some(pw_home.clone())),
            Some(pw_home.clone())
        );
        assert_eq!(
            home_dir_from_env_and_fallback(
                Some(OsString::from("/custom/env-home")),
                || panic!("fallback must not run when HOME is non-empty"),
            ),
            Some(PathBuf::from("/custom/env-home"))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn directory_list_with_injected_home_resolves_sentinel_explicit_and_denies_sensitive_dirs() {
        use std::ffi::OsString;

        let root = std::env::temp_dir().join(format!("imcodes_inj_home_{}", Uuid::new_v4()));
        let explicit_dir = root.join("explicit");
        let fake_home = root.join("home_dir");
        fs::create_dir_all(&explicit_dir).unwrap();
        fs::create_dir_all(fake_home.join("Desktop")).unwrap();
        fs::create_dir_all(fake_home.join(".ssh")).unwrap();
        fs::create_dir_all(fake_home.join(".gnupg")).unwrap();
        fs::create_dir_all(fake_home.join(".pki").join("nssdb")).unwrap();
        fs::write(explicit_dir.join("probe.txt"), b"ok").unwrap();
        fs::write(fake_home.join("home_marker.txt"), b"home").unwrap();
        fs::write(fake_home.join("Desktop").join("desk.txt"), b"desk").unwrap();
        fs::write(fake_home.join(".ssh").join("id_ed25519"), b"secret").unwrap();

        let state = FileTransferState::new(
            "srv-1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&root),
                state_dir: root.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        for env_case in [None, Some(OsString::from(""))] {
            let fake_home_clone = fake_home.clone();
            let resolver = move || -> Option<PathBuf> {
                home_dir_from_env_and_fallback(env_case.clone(), || Some(fake_home_clone.clone()))
            };

            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-explicit",
                    "path": explicit_dir.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolver,
            )
            .await;
            let explicit_reply = rx.recv().await.unwrap();
            assert_eq!(explicit_reply["type"], "file.directory_list_done");
            let explicit_names: Vec<&str> = explicit_reply["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|e| e["name"].as_str())
                .collect();
            assert!(explicit_names.contains(&"probe.txt"));

            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-home",
                    "path": ":home:",
                }),
                &tx,
                &auth_rx,
                &resolver,
            )
            .await;
            let home_reply = rx.recv().await.unwrap();
            assert_eq!(home_reply["type"], "file.directory_list_done");
            let home_names: Vec<&str> = home_reply["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|e| e["name"].as_str())
                .collect();
            assert!(home_names.contains(&"home_marker.txt"));

            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-desktop",
                    "path": ":desktop:",
                }),
                &tx,
                &auth_rx,
                &resolver,
            )
            .await;
            let desk_reply = rx.recv().await.unwrap();
            assert_eq!(desk_reply["type"], "file.directory_list_done");
            let desk_names: Vec<&str> = desk_reply["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|e| e["name"].as_str())
                .collect();
            assert!(desk_names.contains(&"desk.txt"));

            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-ssh-denied",
                    "path": fake_home.join(".ssh").to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolver,
            )
            .await;
            let ssh_reply = rx.recv().await.unwrap();
            assert_eq!(ssh_reply["type"], "file.directory_list_error");
            assert_eq!(ssh_reply["error"], "forbidden_path");

            let resolved = resolver().unwrap();
            assert!(!is_canonical_path_allowed_with_home(
                &resolved.join(".ssh").join("id_ed25519"),
                Some(&resolved)
            ));
            assert!(!is_canonical_path_allowed_with_home(
                &resolved.join(".gnupg"),
                Some(&resolved)
            ));
            assert!(!is_canonical_path_allowed_with_home(
                &resolved.join(".pki").join("nssdb"),
                Some(&resolved)
            ));
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn isolated_child_home_env_entry() {
        let Some(mode) = std::env::var_os("IMCODES_EDGE_TEST_CHILD") else {
            return;
        };
        let dir = PathBuf::from(
            std::env::var_os("IMCODES_EDGE_TEST_DIR").expect("child test dir env"),
        );
        let state = FileTransferState::new(
            "srv-1".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        let uid = unsafe { libc::geteuid() };
        let pw_home = passwd_home_dir_for_uid(uid).expect("effective uid has passwd entry");
        let mode_str = mode.to_string_lossy();
        match mode_str.as_ref() {
            "unset" => assert!(std::env::var_os("HOME").is_none()),
            "empty" => assert_eq!(std::env::var_os("HOME"), Some(std::ffi::OsString::from(""))),
            other => panic!("unexpected child test mode: {other}"),
        }

        assert_eq!(resolve_sentinel_path("/tmp"), Ok(None));
        assert_eq!(home_dir().as_ref(), Some(&pw_home));
        assert!(!is_canonical_path_allowed(&pw_home.join(".ssh").join("id_ed25519")));
        assert!(!is_canonical_path_allowed(&pw_home.join(".gnupg")));
        assert!(!is_canonical_path_allowed(&pw_home.join(".pki").join("nssdb")));

        handle_directory_list(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-child-explicit",
                "path": dir.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let explicit_reply = rx.recv().await.unwrap();
        assert_eq!(explicit_reply["type"], "file.directory_list_done");

        handle_directory_list(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-child-home",
                "path": ":home:",
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let home_reply = rx.recv().await.unwrap();
        if open_authorized_directory(&pw_home, None).is_ok() {
            assert_eq!(
                home_reply["type"], "file.directory_list_done",
                "expected successful :home: listing in mode={mode_str}: {home_reply:?}"
            );
        } else {
            assert_ne!(
                home_reply.get("error").and_then(|v| v.as_str()),
                Some("not_found"),
                "unset/empty HOME must never fail :home: with not_found: {home_reply:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn isolated_child_process_handles_unset_and_empty_home() {
        let exe = std::env::current_exe().expect("current test executable");
        let dir = std::env::temp_dir().join(format!("imcodes_child_no_home_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("probe.txt"), b"ok").unwrap();

        for mode in ["unset", "empty"] {
            let mut cmd = std::process::Command::new(&exe);
            cmd.arg("--exact")
                .arg("file_transfer::tests::isolated_child_home_env_entry")
                .arg("--nocapture")
                .env("IMCODES_EDGE_TEST_CHILD", mode)
                .env("IMCODES_EDGE_TEST_DIR", &dir);
            if mode == "unset" {
                cmd.env_remove("HOME");
            } else {
                cmd.env("HOME", "");
            }
            let output = cmd.output().expect("spawn isolated child test");
            assert!(
                output.status.success(),
                "child mode={mode} failed: stdout={} stderr={}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                stdout.contains("isolated_child_home_env_entry ... ok"),
                "expected child test to execute and pass for mode={mode}, got stdout={stdout}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_transfer_http_client_with_returns_err_on_invalid_builder() {
        let err = build_transfer_http_client_with(reqwest::Client::builder().user_agent("invalid\nua"))
            .expect_err("invalid user-agent header must return reqwest build error without panicking");
        assert!(!err.to_string().is_empty());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn cleanup_empty_staged_dir_removes_empty_child_and_preserves_siblings() {
        let dir = std::env::temp_dir().join(format!("imcodes_clean_staged_{}", Uuid::new_v4()));
        let upload_root = dir.join("uploads");
        let empty_child = upload_root.join("att_empty");
        let non_empty = upload_root.join("att_nonempty");
        let outside_empty = dir.join("outside_empty");
        fs::create_dir_all(&empty_child).unwrap();
        fs::create_dir_all(&non_empty).unwrap();
        fs::create_dir_all(&outside_empty).unwrap();
        fs::write(non_empty.join("keep.txt"), b"keep").unwrap();

        cleanup_empty_staged_dir(&empty_child, &upload_root);
        assert!(!empty_child.exists());

        cleanup_empty_staged_dir(&non_empty, &upload_root);
        assert!(non_empty.join("keep.txt").is_file());

        cleanup_empty_staged_dir(&upload_root, &upload_root);
        assert!(upload_root.is_dir());

        cleanup_empty_staged_dir(&outside_empty, &upload_root);
        assert!(outside_empty.is_dir());

        #[cfg(unix)]
        {
            let sym_dir = upload_root.join("dir_sym");
            std::os::unix::fs::symlink(&outside_empty, &sym_dir).unwrap();
            cleanup_empty_staged_dir(&sym_dir, &upload_root);
            assert!(outside_empty.is_dir());
            assert!(fs::symlink_metadata(&sym_dir).is_ok());
            let _ = fs::remove_file(&sym_dir);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn handle_download_stream_reports_client_build_error_without_panicking() {
        let dir = std::env::temp_dir().join(format!("imcodes_dl_client_err_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("payload.bin");
        fs::write(&file_path, b"0123456789abcdef").unwrap();

        let state_dir = dir.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let state = FileTransferState::new(
            "srv-dl-err".into(),
            "http://127.0.0.1:19999".to_string(),
            EdgeConfig {
                credential_path: default_credential_path(&state_dir),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);

        handle_path_handle(
            &state,
            &json!({
                "type": "file.path_handle",
                "requestId": "req-dl-client-err",
                "path": file_path.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let handle_reply = rx.recv().await.unwrap();
        assert_eq!(handle_reply["type"], "file.path_handle_done");
        let att_id = handle_reply["attachment"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        handle_download_stream_with_client_builder(
            &state,
            &json!({
                "type": "file.download",
                "downloadId": "dl-bad-client",
                "attachmentId": att_id,
                "uploadUrl": "http://127.0.0.1:19999/upload",
                "offset": 1,
            }),
            &tx,
            &mut auth_rx,
            reqwest::Client::builder().user_agent("invalid\nua"),
        )
        .await;

        let ready = rx.recv().await.unwrap();
        assert_eq!(ready["type"], "file.download_stream_ready");
        let err = rx.recv().await.unwrap();
        assert_eq!(err["type"], "file.download_error");
        assert_eq!(err["downloadId"], "dl-bad-client");
        assert!(
            err["message"].as_str().unwrap_or("").starts_with("http_client:"),
            "unexpected error payload: {err:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn failed_upload_staging_removes_empty_attachment_dir_and_preserves_siblings() {
        let dir = std::env::temp_dir().join(format!("imcodes_upl_cleanup_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        fs::create_dir_all(&state_dir).unwrap();

        // Bind an ephemeral HTTP server returning 500 Internal Server Error to force relay upload failure after staging.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let base_url = format!("http://127.0.0.1:{port}");
        let state = FileTransferState::new(
            "srv-upl-clean".into(),
            base_url.clone(),
            EdgeConfig {
                credential_path: default_credential_path(&state_dir),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let upload_root = state.cfg.upload_root_dir();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        handle_upload_fetch(
            &state,
            &json!({
                "type": "file.upload_fetch",
                "uploadId": "upl-fail-cleanup",
                "downloadUrl": format!("{base_url}/relay/file"),
                "originalName": "failed.txt",
                "size": 100,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;

        let err = rx.recv().await.unwrap();
        assert_eq!(err["type"], "file.upload_error");
        assert!(upload_root.is_dir(), "upload_root itself must be preserved");
        let remaining_entries: Vec<_> = fs::read_dir(&upload_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert!(
            remaining_entries.is_empty(),
            "empty upload_root/<attachment_id> dir should be deleted on failure, found: {remaining_entries:?}"
        );

        // cleanup_empty_staged_dir must preserve non-empty dirs, upload_root itself, and symlink targets.
        let non_empty = upload_root.join("dir_nonempty");
        fs::create_dir_all(&non_empty).unwrap();
        fs::write(non_empty.join("keep.txt"), b"keep").unwrap();
        cleanup_empty_staged_dir(&non_empty, &upload_root);
        assert!(non_empty.join("keep.txt").is_file());
        cleanup_empty_staged_dir(&upload_root, &upload_root);
        assert!(upload_root.is_dir());

        #[cfg(unix)]
        {
            let real_dir = dir.join("outside_empty");
            fs::create_dir_all(&real_dir).unwrap();
            let sym_dir = upload_root.join("dir_sym");
            std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
            cleanup_empty_staged_dir(&sym_dir, &upload_root);
            assert!(real_dir.is_dir());
            assert!(fs::symlink_metadata(&sym_dir).is_ok());
            let _ = fs::remove_file(&sym_dir);
        }

        // AuthorizedStagingDir::cleanup_part() for upload_root/dir_* cleans up both .part and the empty dir.
        let direct_dir = upload_root.join("dir_direct_fail");
        fs::create_dir_all(&direct_dir).unwrap();
        let (ctx, part_file) =
            create_staged_file_in_authorized_dir(&direct_dir, "report.bin", Some(&upload_root))
                .unwrap();
        drop(part_file);
        ctx.cleanup_part();
        assert!(!direct_dir.exists());

        srv_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn directory_list_delegates_on_permission_denial_and_enforces_real_path_policy() {
        use crate::macos_fs_delegate::{
            MacosFsDelegateEntry, MacosFsDelegateEntryKind, MacosFsDelegateEntryMeta,
            MacosFsDelegateListResult,
        };
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_ft_delegate_{}", Uuid::new_v4()));
        let fake_home = dir.join("home");
        let desktop = fake_home.join("Desktop");
        let locked_dir = fake_home.join("Documents");
        let ssh_dir = fake_home.join(".ssh");
        fs::create_dir_all(&desktop).unwrap();
        fs::create_dir_all(&locked_dir).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        let state = FileTransferState::new(
            "srv-del".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let resolve_home = {
            let h = fake_home.clone();
            move || Some(h.clone())
        };

        // 1. Lexically forbidden ~/.ssh must never invoke delegate
        let called = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let called_c = called.clone();
        let ssh_err = try_delegate_directory_list(
            &ssh_dir.to_string_lossy(),
            &ssh_dir,
            false,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-ssh",
            &move |_, _| {
                called_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { MacosFsDelegateListResult::AppDenied })
            },
        )
        .await;
        assert_eq!(ssh_err, Err("forbidden_path"));
        assert_eq!(called.load(std::sync::atomic::Ordering::SeqCst), 0);

        // 2. Delegated real_path pointing into ~/.ssh must be rejected by path policy
        let evil_real = ssh_dir.to_string_lossy().to_string();
        let evil_res = try_delegate_directory_list(
            &locked_dir.to_string_lossy(),
            &locked_dir,
            false,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-evil",
            &move |_, _| {
                let rp = evil_real.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: vec![MacosFsDelegateEntry {
                            name: "id_rsa".to_string(),
                            kind: MacosFsDelegateEntryKind::File,
                            meta: None,
                        }],
                        truncated: false,
                        has_metadata: false,
                    }
                })
            },
        )
        .await;
        assert_eq!(evil_res, Err("forbidden_path"));
        assert!(rx.try_recv().is_err());

        // 3. Delegated list_meta supports filter, size sort, 512 truncation, and filters `Other` entries
        let real_locked = fs::canonicalize(&locked_dir)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let mut meta_entries = Vec::new();
        for i in 0..530u64 {
            meta_entries.push(MacosFsDelegateEntry {
                name: format!("item-{i:04}.txt"),
                kind: MacosFsDelegateEntryKind::File,
                meta: Some(MacosFsDelegateEntryMeta {
                    size: Some(i),
                    mtime_ms: Some(1_700_000_000_000 + i),
                    birthtime_ms: None,
                }),
            });
        }
        meta_entries.push(MacosFsDelegateEntry {
            name: "sub-dir".to_string(),
            kind: MacosFsDelegateEntryKind::Dir,
            meta: Some(MacosFsDelegateEntryMeta {
                size: Some(0),
                mtime_ms: Some(1_800_000_000_000),
                birthtime_ms: None,
            }),
        });
        meta_entries.push(MacosFsDelegateEntry {
            name: "ignored-socket".to_string(),
            kind: MacosFsDelegateEntryKind::Other,
            meta: Some(MacosFsDelegateEntryMeta {
                size: None,
                mtime_ms: None,
                birthtime_ms: None,
            }),
        });
        let q_val = json!({
            "nameFilter": "item-",
            "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
        });
        let q_map = q_val.as_object();
        let meta_res = try_delegate_directory_list(
            &locked_dir.to_string_lossy(),
            &locked_dir,
            false,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            q_map,
            true,
            &tx,
            &auth_rx,
            "req-meta",
            &move |_, with_meta| {
                assert!(with_meta);
                let rp = real_locked.clone();
                let ents = meta_entries.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: ents,
                        truncated: false,
                        has_metadata: true,
                    }
                })
            },
        )
        .await;
        assert_eq!(meta_res, Ok(()));
        let done = rx.recv().await.unwrap();
        assert_eq!(done["type"], "file.directory_list_done");
        assert_eq!(done["truncated"], true);
        assert_eq!(done["total"], 530);
        assert!(done.get("partial").is_none());
        let list = done["entries"].as_array().unwrap();
        assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(list[0]["name"], "item-0529.txt");
        assert_eq!(list[0]["size"], 529);

        // 4. Older list-only app marks partial=true when sorted by size, but NOT when sorted by name
        let real_desktop = fs::canonicalize(&desktop)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let old_res_size = try_delegate_directory_list(
            ":desktop:",
            &desktop,
            true,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            q_map,
            true,
            &tx,
            &auth_rx,
            "req-old-size",
            &move |_, _| {
                let rp = real_desktop.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: vec![MacosFsDelegateEntry {
                            name: "item-a.txt".to_string(),
                            kind: MacosFsDelegateEntryKind::File,
                            meta: None,
                        }],
                        truncated: false,
                        has_metadata: false,
                    }
                })
            },
        )
        .await;
        assert_eq!(old_res_size, Ok(()));
        let old_size_done = rx.recv().await.unwrap();
        assert_eq!(old_size_done["partial"], true);

        let name_q = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
        let real_desktop2 = fs::canonicalize(&desktop)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let old_res_name = try_delegate_directory_list(
            ":desktop:",
            &desktop,
            true,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            name_q.as_object(),
            false,
            &tx,
            &auth_rx,
            "req-old-name",
            &move |_, _| {
                let rp = real_desktop2.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: vec![MacosFsDelegateEntry {
                            name: "b.txt".to_string(),
                            kind: MacosFsDelegateEntryKind::File,
                            meta: None,
                        }],
                        truncated: false,
                        has_metadata: false,
                    }
                })
            },
        )
        .await;
        assert_eq!(old_res_name, Ok(()));
        let old_name_done = rx.recv().await.unwrap();
        assert!(old_name_done.get("partial").is_none());

        // 5. AppDenied -> macos_full_disk_access_required_app; Unavailable -> macos_full_disk_access_required (sentinel) / forbidden_path (explicit)
        let denied_res = try_delegate_directory_list(
            ":desktop:",
            &desktop,
            true,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-denied",
            &|_, _| Box::pin(async { MacosFsDelegateListResult::AppDenied }),
        )
        .await;
        assert_eq!(denied_res, Err("macos_full_disk_access_required_app"));

        let unavail_sentinel = try_delegate_directory_list(
            ":desktop:",
            &desktop,
            true,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-unavail-s",
            &|_, _| {
                Box::pin(async {
                    MacosFsDelegateListResult::Unavailable("app_unavailable".to_string())
                })
            },
        )
        .await;
        assert_eq!(unavail_sentinel, Err("macos_full_disk_access_required"));

        let unavail_explicit = try_delegate_directory_list(
            &locked_dir.to_string_lossy(),
            &locked_dir,
            false,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-unavail-e",
            &|_, _| {
                Box::pin(async {
                    MacosFsDelegateListResult::Unavailable("app_unavailable".to_string())
                })
            },
        )
        .await;
        assert_eq!(unavail_explicit, Err("forbidden_path"));

        // 6. Sentinel candidate fallback [home/Desktop, home] when first returns not_found
        let seen_cands = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_cands_c = seen_cands.clone();
        let home_real = fs::canonicalize(&fake_home)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let desk_canon = fs::canonicalize(&desktop)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let desk_str = desktop.to_string_lossy().to_string();
        let fb_res = try_delegate_directory_list(
            ":desktop:",
            &desktop,
            true,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_home,
            None,
            None,
            false,
            &tx,
            &auth_rx,
            "req-fb",
            &move |cand, _| {
                seen_cands_c.lock().unwrap().push(cand.to_string());
                let hr = home_real.clone();
                let dc = desk_canon.clone();
                let ds = desk_str.clone();
                let c = cand.to_string();
                Box::pin(async move {
                    if c == dc || c == ds {
                        MacosFsDelegateListResult::Refused("not_found".to_string())
                    } else {
                        MacosFsDelegateListResult::Ok {
                            real_path: hr,
                            entries: vec![],
                            truncated: false,
                            has_metadata: false,
                        }
                    }
                })
            },
        )
        .await;
        assert_eq!(fb_res, Ok(()));
        let _ = rx.recv().await.unwrap();
        assert_eq!(seen_cands.lock().unwrap().len(), 2);

        // 7. Real OS permission refusal via chmod 000 triggers handle_directory_list_with_delegate (when non-root)
        if unsafe { libc::geteuid() } != 0 {
            let locked_canon = fs::canonicalize(&locked_dir)
                .unwrap()
                .to_string_lossy()
                .to_string();
            fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).unwrap();
            handle_directory_list_with_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-os-000",
                    "path": locked_dir.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_home,
                true,
                &move |_, _| {
                    let rp = locked_canon.clone();
                    Box::pin(async move {
                        MacosFsDelegateListResult::Ok {
                            real_path: rp,
                            entries: vec![MacosFsDelegateEntry {
                                name: "secret-user-doc.txt".to_string(),
                                kind: MacosFsDelegateEntryKind::File,
                                meta: None,
                            }],
                            truncated: false,
                            has_metadata: false,
                        }
                    })
                },
            )
            .await;
            fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755)).unwrap();
            let os_reply = rx.recv().await.unwrap();
            assert_eq!(os_reply["type"], "file.directory_list_done");
            assert_eq!(os_reply["entries"][0]["name"], "secret-user-doc.txt");
        }

        // 8. LaunchDaemon root home resolution uses Aqua user home on macOS and fails closed when unavailable
        assert_eq!(
            select_effective_directory_home(
                true,
                true,
                Some(PathBuf::from("/Users/alice")),
                Some(PathBuf::from("/var/root")),
            ),
            Some(PathBuf::from("/Users/alice"))
        );
        assert_eq!(
            select_effective_directory_home(true, true, None, Some(PathBuf::from("/var/root"))),
            None
        );
        assert_eq!(
            select_effective_directory_home(true, false, None, Some(PathBuf::from("/Users/alice"))),
            Some(PathBuf::from("/Users/alice"))
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn direct_and_delegated_directory_list_preserves_daemon_home_denylist_with_or_without_aqua_home() {
        use crate::macos_fs_delegate::MacosFsDelegateListResult;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_ft_dualhome_{}", Uuid::new_v4()));
        let aqua_home = dir.join("aqua_home");
        let daemon_home = dir.join("daemon_home");
        let allowed_dir = dir.join("allowed");
        for p in [
            aqua_home.join(".ssh"),
            daemon_home.join(".ssh"),
            daemon_home.join(".gnupg"),
            daemon_home.join(".pki"),
            allowed_dir.clone(),
        ] {
            fs::create_dir_all(&p).unwrap();
        }
        fs::write(allowed_dir.join("ok.txt"), b"ok").unwrap();
        fs::write(daemon_home.join(".ssh").join("id_ed25519"), b"secret").unwrap();
        let alias_dir = dir.join("alias_ssh");
        std::os::unix::fs::symlink(daemon_home.join(".ssh"), &alias_dir).unwrap();
        // Also verify symlink to parent of .ssh resolves realpath back into daemon_home/.ssh
        let alias_parent = dir.join("alias_daemon_home");
        std::os::unix::fs::symlink(&daemon_home, &alias_parent).unwrap();

        let state = FileTransferState::new(
            "srv-dual".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&dir),
                state_dir: dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        for maybe_aqua in [Some(aqua_home.clone()), None] {
            let resolve_aqua = {
                let h = maybe_aqua.clone();
                move || h.clone()
            };
            let delegate_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

            for denied in [
                daemon_home.join(".ssh"),
                daemon_home.join(".gnupg"),
                daemon_home.join(".pki"),
                alias_parent.join(".ssh"),
            ] {
                let calls = delegate_calls.clone();
                handle_directory_list_with_policy_and_delegate(
                    &state,
                    &json!({
                        "type": "file.directory_list",
                        "requestId": "req-deny-daemon",
                        "path": denied.to_string_lossy(),
                    }),
                    &tx,
                    &auth_rx,
                    &resolve_aqua,
                    Some(&daemon_home),
                    true,
                    &move |_, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Box::pin(async { MacosFsDelegateListResult::AppDenied })
                    },
                )
                .await;
                let err = rx.recv().await.unwrap();
                assert_eq!(err["type"], "file.directory_list_error");
                assert_eq!(err["error"], "forbidden_path");
            }

            // Direct symlink to daemon_home/.ssh is rejected by O_NOFOLLOW (not_directory / forbidden_path),
            // and never reaches the delegate.
            {
                let calls = delegate_calls.clone();
                handle_directory_list_with_policy_and_delegate(
                    &state,
                    &json!({
                        "type": "file.directory_list",
                        "requestId": "req-deny-daemon-sym",
                        "path": alias_dir.to_string_lossy(),
                    }),
                    &tx,
                    &auth_rx,
                    &resolve_aqua,
                    Some(&daemon_home),
                    true,
                    &move |_, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Box::pin(async { MacosFsDelegateListResult::AppDenied })
                    },
                )
                .await;
                let err = rx.recv().await.unwrap();
                assert_eq!(err["type"], "file.directory_list_error");
                assert!(matches!(
                    err["error"].as_str(),
                    Some("not_directory" | "forbidden_path")
                ));
            }

            // Delegated listing whose real_path resolves into daemon_home/.ssh must be rejected
            // even when Aqua user's own home is different or absent.
            let daemon_ssh_real = fs::canonicalize(daemon_home.join(".ssh"))
                .unwrap()
                .to_string_lossy()
                .to_string();
            let delegated_daemon_ssh_err = try_delegate_directory_list(
                &allowed_dir.to_string_lossy(),
                &allowed_dir,
                false,
                DirOpenError {
                    wire_code: "forbidden_path",
                    permission_denied: true,
                },
                &resolve_aqua,
                Some(&daemon_home),
                None,
                false,
                &tx,
                &auth_rx,
                "req-delegated-daemon-ssh",
                &move |_, _| {
                    let rp = daemon_ssh_real.clone();
                    Box::pin(async move {
                        MacosFsDelegateListResult::Ok {
                            real_path: rp,
                            entries: vec![],
                            truncated: false,
                            has_metadata: false,
                        }
                    })
                },
            )
            .await;
            assert_eq!(delegated_daemon_ssh_err, Err("forbidden_path"));

            if maybe_aqua.is_some() {
                let calls = delegate_calls.clone();
                handle_directory_list_with_policy_and_delegate(
                    &state,
                    &json!({
                        "type": "file.directory_list",
                        "requestId": "req-deny-aqua",
                        "path": aqua_home.join(".ssh").to_string_lossy(),
                    }),
                    &tx,
                    &auth_rx,
                    &resolve_aqua,
                    Some(&daemon_home),
                    true,
                    &move |_, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Box::pin(async { MacosFsDelegateListResult::AppDenied })
                    },
                )
                .await;
                let err = rx.recv().await.unwrap();
                assert_eq!(err["error"], "forbidden_path");
            } else {
                // No Aqua user -> sentinel fails closed instead of falling back to daemon_home
                let calls = delegate_calls.clone();
                handle_directory_list_with_policy_and_delegate(
                    &state,
                    &json!({
                        "type": "file.directory_list",
                        "requestId": "req-no-aqua-sentinel",
                        "path": ":desktop:",
                    }),
                    &tx,
                    &auth_rx,
                    &resolve_aqua,
                    Some(&daemon_home),
                    true,
                    &move |_, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Box::pin(async { MacosFsDelegateListResult::AppDenied })
                    },
                )
                .await;
                let err = rx.recv().await.unwrap();
                assert_eq!(err["error"], "not_found");
            }

            // Even if daemon_home/.ssh is chmod 000, permission denial MUST NOT invoke delegate
            if unsafe { libc::geteuid() } != 0 {
                let locked_daemon_ssh = daemon_home.join(".ssh");
                fs::set_permissions(&locked_daemon_ssh, fs::Permissions::from_mode(0o000)).unwrap();
                let calls = delegate_calls.clone();
                handle_directory_list_with_policy_and_delegate(
                    &state,
                    &json!({
                        "type": "file.directory_list",
                        "requestId": "req-daemon-ssh-000",
                        "path": locked_daemon_ssh.to_string_lossy(),
                    }),
                    &tx,
                    &auth_rx,
                    &resolve_aqua,
                    Some(&daemon_home),
                    true,
                    &move |_, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Box::pin(async { MacosFsDelegateListResult::AppDenied })
                    },
                )
                .await;
                fs::set_permissions(&locked_daemon_ssh, fs::Permissions::from_mode(0o755)).unwrap();
                let err = rx.recv().await.unwrap();
                assert_eq!(err["error"], "forbidden_path");
            }

            assert_eq!(delegate_calls.load(std::sync::atomic::Ordering::SeqCst), 0);

            // Normal allowed directory works regardless of Aqua presence
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-allowed",
                    "path": allowed_dir.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &|_, _| Box::pin(async { MacosFsDelegateListResult::AppDenied }),
            )
            .await;
            let ok = rx.recv().await.unwrap();
            assert_eq!(ok["type"], "file.directory_list_done");
            assert_eq!(ok["entries"][0]["name"], "ok.txt");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn directory_query_sorts_unknown_metadata_last_orders_naturally_and_matches_unicode_nfc() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let root = PathBuf::from("/tmp/shared_sort_check");

        // 1. 512 known-mtime files + 1 unknown-mtime file ("aaa-unknown.txt") -> unknown sorts LAST in both asc & desc
        let mut entries_513 = vec![RawFdDirEntry {
            name: "aaa-unknown.txt".to_string(),
            is_dir: false,
            size: Some(1),
            mtime_ms: None,
            birthtime_ms: None,
        }];
        for i in 1..=512u64 {
            entries_513.push(RawFdDirEntry {
                name: format!("known-{i:03}.txt"),
                is_dir: false,
                size: Some(i),
                mtime_ms: Some(1_700_000_000_000 + i),
                birthtime_ms: None,
            });
        }

        for dir in ["asc", "desc"] {
            let q = json!({ "sort": { "key": "modified", "direction": dir, "dirsFirst": true } });
            build_and_send_directory_list_done(
                "req-mod",
                "/tmp/shared_sort_check",
                &root,
                entries_513.clone(),
                false,
                q.as_object(),
                &tx,
                &auth_rx,
            );
            let reply = rx.recv().await.unwrap();
            assert_eq!(reply["truncated"], true);
            assert_eq!(reply["total"], 513);
            let list = reply["entries"].as_array().unwrap();
            assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
            assert!(
                list.iter().all(|e| e["name"] != "aaa-unknown.txt"),
                "unknown mtime must sort last and never displace real entries on {dir}"
            );
        }

        // 2. Natural name sort (file2 < file10), equal-size ascending tie-breaker on desc, and NFD vs NFC + Unicode case filter
        let mixed = vec![
            RawFdDirEntry {
                name: "file10.txt".to_string(),
                is_dir: false,
                size: Some(10),
                mtime_ms: Some(10),
                birthtime_ms: None,
            },
            RawFdDirEntry {
                name: "file2.txt".to_string(),
                is_dir: false,
                size: Some(20),
                mtime_ms: Some(20),
                birthtime_ms: None,
            },
            RawFdDirEntry {
                name: "equal-b.txt".to_string(),
                is_dir: false,
                size: Some(99),
                mtime_ms: Some(30),
                birthtime_ms: None,
            },
            RawFdDirEntry {
                name: "equal-a.txt".to_string(),
                is_dir: false,
                size: Some(99),
                mtime_ms: Some(30),
                birthtime_ms: None,
            },
            RawFdDirEntry {
                name: "Caf\u{00e9}.txt".to_string(), // NFC
                is_dir: false,
                size: Some(5),
                mtime_ms: Some(5),
                birthtime_ms: None,
            },
            RawFdDirEntry {
                name: "U\u{0308}bung.md".to_string(), // NFD Übung
                is_dir: false,
                size: Some(5),
                mtime_ms: Some(5),
                birthtime_ms: None,
            },
        ];

        let q_name = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
        build_and_send_directory_list_done(
            "req-nat",
            "/tmp/shared_sort_check",
            &root,
            mixed.clone(),
            false,
            q_name.as_object(),
            &tx,
            &auth_rx,
        );
        let nat_names: Vec<String> = rx.recv().await.unwrap()["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap().to_string())
            .collect();
        let pos2 = nat_names.iter().position(|n| n == "file2.txt").unwrap();
        let pos10 = nat_names.iter().position(|n| n == "file10.txt").unwrap();
        assert!(pos2 < pos10, "expected file2 < file10 in {nat_names:?}");

        let q_size_desc =
            json!({ "sort": { "key": "size", "direction": "desc", "dirsFirst": true } });
        build_and_send_directory_list_done(
            "req-sz",
            "/tmp/shared_sort_check",
            &root,
            mixed.clone(),
            false,
            q_size_desc.as_object(),
            &tx,
            &auth_rx,
        );
        let sz_names: Vec<String> = rx.recv().await.unwrap()["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(sz_names[0], "equal-a.txt");
        assert_eq!(sz_names[1], "equal-b.txt");

        // NFD query "cafe\u{0301}" matches NFC "Café.txt"
        let q_nfc = json!({
            "nameFilter": "cafe\u{0301}",
            "sort": { "key": "name", "direction": "asc", "dirsFirst": true }
        });
        build_and_send_directory_list_done(
            "req-nfc",
            "/tmp/shared_sort_check",
            &root,
            mixed.clone(),
            false,
            q_nfc.as_object(),
            &tx,
            &auth_rx,
        );
        let nfc_entries = rx.recv().await.unwrap()["entries"].as_array().unwrap().clone();
        assert_eq!(nfc_entries.len(), 1);
        assert_eq!(nfc_entries[0]["name"], "Caf\u{00e9}.txt");

        // NFC lowercase query "\u{00fc}bung" matches NFD uppercase "U\u{0308}bung.md"
        let q_umlaut = json!({
            "nameFilter": "\u{00fc}bung",
            "sort": { "key": "name", "direction": "asc", "dirsFirst": true }
        });
        build_and_send_directory_list_done(
            "req-umlaut",
            "/tmp/shared_sort_check",
            &root,
            mixed,
            false,
            q_umlaut.as_object(),
            &tx,
            &auth_rx,
        );
        let umlaut_entries = rx.recv().await.unwrap()["entries"].as_array().unwrap().clone();
        assert_eq!(umlaut_entries.len(), 1);
        assert_eq!(umlaut_entries[0]["name"], "U\u{0308}bung.md");

        // Counterexample (Round 2 P0): 513 entries a0..a510 + report2.txt + report.txt.
        // Punctuation ('.') sorts before digits ('2') so report.txt is retained at index 511
        // and report2.txt is truncated out, both in name ascending sort and equal-metadata tie-breaks.
        let mut trunc_513: Vec<RawFdDirEntry> = (0..=510)
            .map(|i| RawFdDirEntry {
                name: format!("a{i}.txt"),
                is_dir: false,
                size: Some(100),
                mtime_ms: Some(1_700_000_000_000),
                birthtime_ms: None,
            })
            .collect();
        trunc_513.push(RawFdDirEntry {
            name: "report2.txt".to_string(),
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        });
        trunc_513.push(RawFdDirEntry {
            name: "report.txt".to_string(),
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        });
        trunc_513.reverse();

        build_and_send_directory_list_done(
            "req-513-name",
            "/tmp/shared_sort_check",
            &root,
            trunc_513.clone(),
            false,
            q_name.as_object(),
            &tx,
            &auth_rx,
        );
        let msg_513_name = rx.recv().await.unwrap();
        assert_eq!(msg_513_name["truncated"], true);
        let arr_513_name = msg_513_name["entries"].as_array().unwrap();
        assert_eq!(arr_513_name.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(arr_513_name[0]["name"], "a0.txt");
        assert_eq!(arr_513_name[510]["name"], "a510.txt");
        assert_eq!(arr_513_name[511]["name"], "report.txt");

        let q_mtime_desc =
            json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
        build_and_send_directory_list_done(
            "req-513-tie",
            "/tmp/shared_sort_check",
            &root,
            trunc_513,
            false,
            q_mtime_desc.as_object(),
            &tx,
            &auth_rx,
        );
        let msg_513_tie = rx.recv().await.unwrap();
        assert_eq!(msg_513_tie["truncated"], true);
        let arr_513_tie = msg_513_tie["entries"].as_array().unwrap();
        assert_eq!(arr_513_tie.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(arr_513_tie[510]["name"], "a510.txt");
        assert_eq!(arr_513_tie[511]["name"], "report.txt");

        // Punctuation vs digit vs letter and numeric primary-equal tie-breaking match Intl.Collator('en')
        assert_eq!(compare_file_browser_names("report.txt", "report2.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("report~1.txt", "report2.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("report_1.txt", "report-1.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("report 1.txt", "report_1.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("report02.txt", "report2.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("report2.txt", "reporta.txt"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("a01b", "a1a"), std::cmp::Ordering::Greater);
        assert_eq!(compare_file_browser_names("00", "0"), std::cmp::Ordering::Greater);
        assert_eq!(compare_file_browser_names("Caf\u{00e9}", "cafe"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("caf\u{00e9}", "cafe"), std::cmp::Ordering::Greater);

        // Counterexample (Round 3 P0): 513 entries a0..a510 + 报告１０.txt + 报告２.txt (fullwidth Nd digits),
        // plus non-ASCII Nd scripts (Arabic-Indic, Devanagari, mixed ASCII+Unicode Nd) and OtherNumber ('²').
        let mut trunc_fw: Vec<RawFdDirEntry> = (0..=510)
            .map(|i| RawFdDirEntry {
                name: format!("a{i}.txt"),
                is_dir: false,
                size: Some(100),
                mtime_ms: Some(1_700_000_000_000),
                birthtime_ms: None,
            })
            .collect();
        trunc_fw.push(RawFdDirEntry {
            name: "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt".to_string(), // 报告１０.txt
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        });
        trunc_fw.push(RawFdDirEntry {
            name: "\u{62a5}\u{544a}\u{ff12}.txt".to_string(), // 报告２.txt
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        });
        trunc_fw.reverse();

        build_and_send_directory_list_done(
            "req-513-fw-name",
            "/tmp/shared_sort_check",
            &root,
            trunc_fw.clone(),
            false,
            q_name.as_object(),
            &tx,
            &auth_rx,
        );
        let msg_fw_name = rx.recv().await.unwrap();
        assert_eq!(msg_fw_name["truncated"], true);
        let arr_fw_name = msg_fw_name["entries"].as_array().unwrap();
        assert_eq!(arr_fw_name.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(arr_fw_name[510]["name"], "a510.txt");
        assert_eq!(arr_fw_name[511]["name"], "\u{62a5}\u{544a}\u{ff12}.txt");

        build_and_send_directory_list_done(
            "req-513-fw-tie",
            "/tmp/shared_sort_check",
            &root,
            trunc_fw,
            false,
            q_mtime_desc.as_object(),
            &tx,
            &auth_rx,
        );
        let msg_fw_tie = rx.recv().await.unwrap();
        assert_eq!(msg_fw_tie["truncated"], true);
        let arr_fw_tie = msg_fw_tie["entries"].as_array().unwrap();
        assert_eq!(arr_fw_tie.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(arr_fw_tie[510]["name"], "a510.txt");
        assert_eq!(arr_fw_tie[511]["name"], "\u{62a5}\u{544a}\u{ff12}.txt");

        assert_eq!(
            compare_file_browser_names("\u{62a5}\u{544a}\u{ff12}.txt", "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt"),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_file_browser_names("\u{62a5}\u{544a}2.txt", "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt"),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_file_browser_names("\u{62a5}\u{544a}\u{ff10}\u{ff12}.txt", "\u{62a5}\u{544a}2.txt"),
            std::cmp::Ordering::Greater
        );
        // Arabic-Indic (U+0660..0669) and Devanagari (U+0966..096F) + mixed ASCII Nd
        assert_eq!(
            compare_file_browser_names("a\u{0662}.txt", "a\u{0661}\u{0660}.txt"),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_file_browser_names("a2.txt", "a\u{0661}\u{0660}.txt"),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_file_browser_names("a\u{0968}.txt", "a\u{0967}\u{0966}.txt"),
            std::cmp::Ordering::Less
        );
        // Fullwidth Latin and Other_Number ('²') match Intl.Collator('en')
        assert_eq!(compare_file_browser_names("fullwidth\u{ff21}", "fullwidthb"), std::cmp::Ordering::Less);
        assert_eq!(compare_file_browser_names("a\u{00b2}", "a10"), std::cmp::Ordering::Greater);
        assert_eq!(compare_file_browser_names("a\u{00b2}", "aa"), std::cmp::Ordering::Less);
    }

    #[tokio::test]
    async fn directory_list_with_name_kind_or_default_query_returns_metadata_without_false_partial() {
        let root = std::env::temp_dir().join(format!("imcodes_dir_meta_{}", Uuid::new_v4()));
        let work = root.join("work");
        let outside = root.join("outside");
        let fake_home = root.join("home_dir");
        fs::create_dir_all(work.join("alpha_dir")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&fake_home).unwrap();
        fs::write(work.join("beta.txt"), b"hello world").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, work.join("link_out")).unwrap();

        let state = FileTransferState::new(
            "srv-meta".into(),
            "https://im.example.com".into(),
            EdgeConfig {
                credential_path: default_credential_path(&root),
                state_dir: root.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let home_clone = fake_home.clone();
        let resolve_home = move || Some(home_clone.clone());

        // 1. Query with name, kind, empty object {}, and omitted sort must return size (files), mtimeMs,
        //    and birthtimeMs on Windows/macOS (never fabricated on Linux), while excluding symlinks.
        for (req_id, query_val) in [
            ("q-name", json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } })),
            ("q-kind", json!({ "sort": { "key": "kind", "direction": "asc", "dirsFirst": true } })),
            ("q-empty", json!({})),
            ("q-omitted-sort", json!({ "nameFilter": "beta" })),
        ] {
            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": req_id,
                    "path": work.to_string_lossy(),
                    "query": query_val,
                }),
                &tx,
                &auth_rx,
                &resolve_home,
            )
            .await;
            let reply = rx.recv().await.unwrap();
            assert_eq!(reply["type"], "file.directory_list_done", "{req_id}: {reply}");
            assert!(reply.get("partial").is_none(), "{req_id} unexpected partial");
            let entries = reply["entries"].as_array().unwrap();
            assert!(
                entries.iter().all(|e| e["name"] != "link_out"),
                "{req_id} must exclude symlink"
            );

            let beta = entries.iter().find(|e| e["name"] == "beta.txt").unwrap();
            assert_eq!(beta["size"], 11, "{req_id} beta size");
            assert!(beta["mtimeMs"].as_u64().is_some(), "{req_id} beta mtimeMs");
            if cfg!(any(target_os = "windows", target_os = "macos")) {
                assert!(beta["birthtimeMs"].as_u64().is_some(), "{req_id} beta birthtimeMs");
            } else {
                assert!(beta.get("birthtimeMs").is_none(), "{req_id} linux must not emit birthtimeMs");
            }

            if req_id != "q-omitted-sort" {
                assert_eq!(entries.len(), 2, "{req_id} entries");
                let alpha = entries.iter().find(|e| e["name"] == "alpha_dir").unwrap();
                assert_eq!(alpha["isDir"], true);
                assert!(alpha.get("size").is_none(), "{req_id} dir must not emit size");
                assert!(alpha["mtimeMs"].as_u64().is_some(), "{req_id} alpha mtimeMs");
            }
        }

        // 2. Legacy call WITHOUT query stays lightweight (no size / mtimeMs / birthtimeMs).
        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-legacy",
                "path": work.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let legacy = rx.recv().await.unwrap();
        assert_eq!(legacy["type"], "file.directory_list_done");
        for entry in legacy["entries"].as_array().unwrap() {
            assert!(entry.get("size").is_none());
            assert!(entry.get("mtimeMs").is_none());
            assert!(entry.get("birthtimeMs").is_none());
        }

        // 3. Epoch mtimeMs = 0 must serialize cleanly on query listings.
        build_and_send_directory_list_done(
            "req-epoch-0",
            &work.to_string_lossy(),
            &work,
            vec![RawFdDirEntry {
                name: "epoch.txt".to_string(),
                is_dir: false,
                size: Some(0),
                mtime_ms: Some(0),
                birthtime_ms: None,
            }],
            false,
            json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } }).as_object(),
            &tx,
            &auth_rx,
        );
        let epoch_reply = rx.recv().await.unwrap();
        assert_eq!(epoch_reply["entries"][0]["mtimeMs"], 0);
        assert_eq!(epoch_reply["entries"][0]["size"], 0);

        // 4. Large directory (> DIRECTORY_QUERY_MAX_STAT_ENTRIES = 5000):
        //    - Under sort.key = "name", all 512 returned entries (including "0000_first.txt" created last)
        //      receive mtimeMs & size, truncated = true, total = 5060, and partial MUST NOT be set.
        //    - Under nameFilter = "0000_", returns the 1 matching entry with metadata and no partial.
        //    - Under sort.key = "modified", partial = true MUST still be set when > DIRECTORY_QUERY_MAX_STAT_ENTRIES.
        let large_dir = root.join("large_dir");
        fs::create_dir_all(&large_dir).unwrap();
        let total_large = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 60;
        for i in 1..total_large {
            fs::write(large_dir.join(format!("z_{i:04}.txt")), b"x").unwrap();
        }
        fs::write(large_dir.join("0000_first.txt"), b"first!").unwrap();

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-large-name",
                "path": large_dir.to_string_lossy(),
                "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let large_name = rx.recv().await.unwrap();
        assert_eq!(large_name["type"], "file.directory_list_done");
        assert_eq!(large_name["truncated"], true);
        assert_eq!(large_name["total"], total_large);
        assert!(
            large_name.get("partial").is_none(),
            "name sort on >5000 dir must never mark partial: {large_name}"
        );
        let large_entries = large_name["entries"].as_array().unwrap();
        assert_eq!(large_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(large_entries[0]["name"], "0000_first.txt");
        assert_eq!(large_entries[0]["size"], 6);
        assert!(large_entries[0]["mtimeMs"].as_u64().is_some());
        for (idx, item) in large_entries.iter().enumerate() {
            assert!(item["mtimeMs"].as_u64().is_some(), "missing mtimeMs at {idx}");
            assert!(item["size"].as_u64().is_some(), "missing size at {idx}");
        }

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-large-filter",
                "path": large_dir.to_string_lossy(),
                "query": { "nameFilter": "0000_", "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let large_filter = rx.recv().await.unwrap();
        assert!(large_filter.get("truncated").is_none());
        assert!(large_filter.get("partial").is_none());
        assert_eq!(large_filter["entries"].as_array().unwrap().len(), 1);
        assert_eq!(large_filter["entries"][0]["name"], "0000_first.txt");
        assert_eq!(large_filter["entries"][0]["size"], 6);
        assert!(large_filter["entries"][0]["mtimeMs"].as_u64().is_some());

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-large-modified",
                "path": large_dir.to_string_lossy(),
                "query": { "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let large_mod = rx.recv().await.unwrap();
        assert_eq!(large_mod["partial"], true);
        assert_eq!(large_mod["truncated"], true);
        assert_eq!(large_mod["total"], total_large);
        assert_eq!(large_mod["entries"].as_array().unwrap().len(), DIRECTORY_MAX_ENTRIES);

        // 5. Real non-UTF8 filename on non-macOS Unix (macOS APFS enforces valid UTF-8 filenames at the kernel VFS layer with EILSEQ)
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            use std::os::unix::ffi::OsStrExt;
            let non_utf8_name = std::ffi::OsStr::from_bytes(b"00_nonutf8_\xff.txt");
            fs::write(work.join(non_utf8_name), b"nonutf8").unwrap();
            handle_directory_list_with_home(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "q-nonutf8-name",
                    "path": work.to_string_lossy(),
                    "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
                }),
                &tx,
                &auth_rx,
                &resolve_home,
            )
            .await;
            let non_utf8_reply = rx.recv().await.unwrap();
            let first = non_utf8_reply["entries"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["size"] == 7)
                .expect("expected non-utf8 file with size=7");
            assert!(first["mtimeMs"].as_u64().is_some());
        }

        // 6. Filter-before-quota real-disk counterexamples:
        //    5,000 non-matching "other_" files + 513 matching "keep_" files must NOT hit stat cap or set partial.
        let filter_quota_dir = root.join("filter_quota_dir");
        fs::create_dir_all(&filter_quota_dir).unwrap();
        for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
            fs::write(filter_quota_dir.join(format!("other_{i:04}.txt")), b"o").unwrap();
        }
        for i in 0..513usize {
            fs::write(
                filter_quota_dir.join(format!("keep_{i:04}.txt")),
                vec![b'k'; (i % 17) + 1],
            )
            .unwrap();
        }

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-filter-513-size",
                "path": filter_quota_dir.to_string_lossy(),
                "query": {
                    "nameFilter": "keep_",
                    "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
                },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let filtered_513 = rx.recv().await.unwrap();
        assert_eq!(filtered_513["truncated"], true);
        assert_eq!(filtered_513["total"], 513);
        assert!(
            filtered_513.get("partial").is_none(),
            "filter-before-quota must not emit partial for 513 matching entries: {filtered_513}"
        );
        let f513_entries = filtered_513["entries"].as_array().unwrap();
        assert_eq!(f513_entries.len(), DIRECTORY_MAX_ENTRIES);
        for (idx, item) in f513_entries.iter().enumerate() {
            assert!(item["size"].as_u64().is_some(), "missing size at {idx}");
            assert!(item["mtimeMs"].as_u64().is_some(), "missing mtimeMs at {idx}");
        }

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-filter-single-modified",
                "path": filter_quota_dir.to_string_lossy(),
                "query": {
                    "nameFilter": "keep_0000",
                    "sort": { "key": "modified", "direction": "desc", "dirsFirst": true }
                },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let filtered_1 = rx.recv().await.unwrap();
        assert!(filtered_1.get("truncated").is_none());
        assert!(filtered_1.get("partial").is_none());
        let f1_entries = filtered_1["entries"].as_array().unwrap();
        assert_eq!(f1_entries.len(), 1);
        assert_eq!(f1_entries[0]["name"], "keep_0000.txt");
        assert!(f1_entries[0]["size"].as_u64().is_some());
        assert!(f1_entries[0]["mtimeMs"].as_u64().is_some());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn posix_name_sort_and_filter_quota_respect_stat_adapter_bounds() {
        let root = PathBuf::from("/tmp/imcodes_posix_stat_adapter");

        // 1. 5,060 non-UTF8 regular files (DT_REG, 0xff byte) under sort.key = "name":
        //    must stat ONLY the 512 surviving entries after truncation (never 5,060 upfront), partial == false.
        let total_non_utf8 = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 60;
        let non_utf8_dirents: Vec<PosixRawDirent> = (0..total_non_utf8)
            .map(|i| {
                let mut raw = format!("file_{i:04}_").into_bytes();
                raw.push(0xff);
                raw.extend_from_slice(b".bin");
                let name = String::from_utf8_lossy(&raw).to_string();
                let raw_c_name = std::ffi::CString::new(raw).unwrap();
                PosixRawDirent {
                    raw_c_name,
                    name,
                    d_type: libc::DT_REG,
                }
            })
            .collect();
        let q_name = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
        let mut stat_calls_non_utf8 = 0usize;
        let (non_utf8_entries, non_utf8_total, non_utf8_partial) =
            resolve_and_collect_posix_directory_entries_with(
                non_utf8_dirents,
                &root,
                q_name.as_object(),
                DirectoryMetadataMode::PostTruncateOrAll,
                |c_name| {
                    stat_calls_non_utf8 += 1;
                    assert!(
                        c_name.to_bytes().contains(&0xff),
                        "expected original raw 0xff bytes preserved for stat"
                    );
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(42),
                            mtime_ms: Some(1_700_000_000_000),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert_eq!(stat_calls_non_utf8, DIRECTORY_MAX_ENTRIES);
        assert_eq!(non_utf8_total, total_non_utf8);
        assert!(!non_utf8_partial);
        assert_eq!(non_utf8_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(non_utf8_entries
            .iter()
            .all(|e| e.size == Some(42) && e.mtime_ms == Some(1_700_000_000_000)));

        // 2. Simulated DT_UNKNOWN exceeding DIRECTORY_QUERY_MAX_STAT_ENTRIES (5,060 entries, including 100 symlinks):
        //    all probes count toward the 5,000 budget, symlinks are excluded, unverified entries > 5,000 are dropped
        //    (never assumed regular files), partial == true, and surviving entries reuse cached stat (0 extra calls).
        let unknown_over: Vec<PosixRawDirent> = (0..total_non_utf8)
            .map(|i| PosixRawDirent {
                raw_c_name: std::ffi::CString::new(format!("unk_{i:04}.dat")).unwrap(),
                name: format!("unk_{i:04}.dat"),
                d_type: libc::DT_UNKNOWN,
            })
            .collect();
        let mut stat_calls_unknown_over = 0usize;
        let (unk_over_entries, _unk_over_total, unk_over_partial) =
            resolve_and_collect_posix_directory_entries_with(
                unknown_over,
                &root,
                q_name.as_object(),
                DirectoryMetadataMode::PostTruncateOrAll,
                |c_name| {
                    stat_calls_unknown_over += 1;
                    let s = c_name.to_str().unwrap();
                    if s.starts_with("unk_00") {
                        return None; // simulate DT_LNK symlink excluded while probe counts toward budget
                    }
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(77),
                            mtime_ms: Some(1_700_000_000_100),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert_eq!(stat_calls_unknown_over, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert!(unk_over_partial);
        assert_eq!(unk_over_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(unk_over_entries.iter().all(|e| !e.name.starts_with("unk_00")));
        assert!(unk_over_entries
            .iter()
            .all(|e| e.size == Some(77) && e.mtime_ms == Some(1_700_000_000_100)));

        // 3. Simulated 520 DT_UNKNOWN entries (> 512, <= 5,000) under sort.key = "name":
        //    probed once (520 calls), cached stats reused without double-statting, truncated == true, partial == false.
        let unknown_520: Vec<PosixRawDirent> = (0..520)
            .map(|i| PosixRawDirent {
                raw_c_name: std::ffi::CString::new(format!("u520_{i:03}.txt")).unwrap(),
                name: format!("u520_{i:03}.txt"),
                d_type: libc::DT_UNKNOWN,
            })
            .collect();
        let mut stat_calls_unknown_520 = 0usize;
        let (unk_520_entries, unk_520_total, unk_520_partial) =
            resolve_and_collect_posix_directory_entries_with(
                unknown_520,
                &root,
                q_name.as_object(),
                DirectoryMetadataMode::PostTruncateOrAll,
                |_c_name| {
                    stat_calls_unknown_520 += 1;
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(9),
                            mtime_ms: Some(1_700_000_000_200),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert_eq!(stat_calls_unknown_520, 520);
        assert_eq!(unk_520_total, 520);
        assert!(!unk_520_partial);
        assert_eq!(unk_520_entries.len(), DIRECTORY_MAX_ENTRIES);

        // 4. Filter-before-quota PreSortCapped via countable adapter:
        //    5,000 other_ + 513 keep_ -> exactly 513 stats, partial == false, all returned have metadata;
        //    5,000 other_ + 1 keep_ -> exactly 1 stat, partial == false;
        //    5,000 other_ + 5,060 keep_ -> capped at 5,000 stats, partial == true.
        let make_other_and_keep = |keep_n: usize| -> Vec<PosixRawDirent> {
            let mut out: Vec<PosixRawDirent> = (0..DIRECTORY_QUERY_MAX_STAT_ENTRIES)
                .map(|i| PosixRawDirent {
                    raw_c_name: std::ffi::CString::new(format!("other_{i:04}.txt")).unwrap(),
                    name: format!("other_{i:04}.txt"),
                    d_type: libc::DT_REG,
                })
                .collect();
            for i in 0..keep_n {
                out.push(PosixRawDirent {
                    raw_c_name: std::ffi::CString::new(format!("keep_{i:04}.txt")).unwrap(),
                    name: format!("keep_{i:04}.txt"),
                    d_type: libc::DT_REG,
                });
            }
            out
        };

        let q_keep_size = json!({
            "nameFilter": "keep_",
            "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
        });
        let mut calls_513 = 0usize;
        let (k513_entries, k513_total, k513_partial) =
            resolve_and_collect_posix_directory_entries_with(
                make_other_and_keep(513),
                &root,
                q_keep_size.as_object(),
                DirectoryMetadataMode::PreSortCapped,
                |c_name| {
                    calls_513 += 1;
                    assert!(c_name.to_str().unwrap().starts_with("keep_"));
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(calls_513 as u64),
                            mtime_ms: Some(1_700_000_000_300),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert_eq!(calls_513, 513);
        assert_eq!(k513_total, 513);
        assert!(!k513_partial);
        assert_eq!(k513_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(k513_entries
            .iter()
            .all(|e| e.size.is_some() && e.mtime_ms == Some(1_700_000_000_300)));

        let mut calls_1 = 0usize;
        let q_keep_mod = json!({
            "nameFilter": "keep_",
            "sort": { "key": "modified", "direction": "desc", "dirsFirst": true }
        });
        let (k1_entries, k1_total, k1_partial) = resolve_and_collect_posix_directory_entries_with(
            make_other_and_keep(1),
            &root,
            q_keep_mod.as_object(),
            DirectoryMetadataMode::PreSortCapped,
            |_c_name| {
                calls_1 += 1;
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(88),
                        mtime_ms: Some(1_700_000_000_400),
                        birthtime_ms: None,
                    },
                ))
            },
        );
        assert_eq!(calls_1, 1);
        assert_eq!(k1_total, 1);
        assert!(!k1_partial);
        assert_eq!(k1_entries.len(), 1);
        assert_eq!(k1_entries[0].size, Some(88));

        let mut calls_5060 = 0usize;
        let (k5060_entries, k5060_total, k5060_partial) =
            resolve_and_collect_posix_directory_entries_with(
                make_other_and_keep(total_non_utf8),
                &root,
                q_keep_size.as_object(),
                DirectoryMetadataMode::PreSortCapped,
                |_c_name| {
                    calls_5060 += 1;
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(calls_5060 as u64),
                            mtime_ms: Some(1_700_000_000_500),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert_eq!(calls_5060, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert_eq!(k5060_total, total_non_utf8);
        assert!(k5060_partial);
        assert_eq!(k5060_entries.len(), DIRECTORY_MAX_ENTRIES);

        // 5. Round 2 P0 #1 counterexamples: mixed known (DT_REG) + DT_UNKNOWN under name sort.
        //    Whether known entries come first OR last, reserved slots guarantee all 512 returned
        //    entries receive metadata without exceeding DIRECTORY_QUERY_MAX_STAT_ENTRIES.
        for known_first in [true, false] {
            let mut mixed_dirents = Vec::with_capacity(DIRECTORY_MAX_ENTRIES + DIRECTORY_QUERY_MAX_STAT_ENTRIES);
            let push_known = |buf: &mut Vec<PosixRawDirent>| {
                for i in 0..DIRECTORY_MAX_ENTRIES {
                    let name = format!("a_{i:03}.txt");
                    buf.push(PosixRawDirent {
                        raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                        name,
                        d_type: libc::DT_REG,
                    });
                }
            };
            let push_unknown = |buf: &mut Vec<PosixRawDirent>, count: usize| {
                for i in 0..count {
                    let name = format!("z_{i:04}.txt");
                    buf.push(PosixRawDirent {
                        raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                        name,
                        d_type: libc::DT_UNKNOWN,
                    });
                }
            };
            if known_first {
                push_known(&mut mixed_dirents);
                push_unknown(&mut mixed_dirents, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
            } else {
                push_unknown(&mut mixed_dirents, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
                push_known(&mut mixed_dirents);
            }

            let mut mixed_calls = 0usize;
            let (mixed_entries, _mixed_total, mixed_partial) =
                resolve_and_collect_posix_directory_entries_with(
                    mixed_dirents,
                    &root,
                    q_name.as_object(),
                    DirectoryMetadataMode::PostTruncateOrAll,
                    |_c_name| {
                        mixed_calls += 1;
                        Some((
                            false,
                            PosixStatMeta {
                                size: Some(123),
                                mtime_ms: Some(1_700_000_000_600),
                                birthtime_ms: None,
                            },
                        ))
                    },
                );
            assert!(
                mixed_calls <= DIRECTORY_QUERY_MAX_STAT_ENTRIES,
                "stat calls {mixed_calls} exceeded budget (known_first={known_first})"
            );
            assert!(mixed_partial, "unverified z_ entries past reserved budget must set partial");
            assert_eq!(mixed_entries.len(), DIRECTORY_MAX_ENTRIES);
            assert!(mixed_entries
                .iter()
                .all(|e| e.name.starts_with("a_") && e.size == Some(123) && e.mtime_ms == Some(1_700_000_000_600)));
        }

        // Exact-fit mixed case: 300 a_ DT_REG + 4,700 z_ DT_UNKNOWN (= 5,000 total) -> all probed &
        // returned page fully populated with partial == false and total calls == 5,000.
        let mut exact_fit = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        for i in 0..300 {
            let name = format!("a_{i:03}.txt");
            exact_fit.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                name,
                d_type: libc::DT_REG,
            });
        }
        for i in 0..(DIRECTORY_QUERY_MAX_STAT_ENTRIES - 300) {
            let name = format!("z_{i:04}.txt");
            exact_fit.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                name,
                d_type: libc::DT_UNKNOWN,
            });
        }
        let mut fit_calls = 0usize;
        let (fit_entries, fit_total, fit_partial) = resolve_and_collect_posix_directory_entries_with(
            exact_fit,
            &root,
            q_name.as_object(),
            DirectoryMetadataMode::PostTruncateOrAll,
            |_c_name| {
                fit_calls += 1;
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(55),
                        mtime_ms: Some(1_700_000_000_700),
                        birthtime_ms: None,
                    },
                ))
            },
        );
        assert_eq!(fit_calls, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert_eq!(fit_total, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert!(!fit_partial);
        assert_eq!(fit_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(fit_entries
            .iter()
            .all(|e| e.size == Some(55) && e.mtime_ms == Some(1_700_000_000_700)));

        // 6. Round 2 P0 #2 counterexample on POSIX: 5,000 matching files followed by 512 matching dirs
        //    under modified sort (dirsFirst=true). Only the 5,000 statted files may compete for page 1;
        //    excess directories contribute to total=5512 & partial=true without displacing statted files.
        let mut files_then_dirs = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
        for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
            let name = format!("f_{i:04}.txt");
            files_then_dirs.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                name,
                d_type: libc::DT_REG,
            });
        }
        for i in 0..DIRECTORY_MAX_ENTRIES {
            let name = format!("d_{i:03}");
            files_then_dirs.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                name,
                d_type: libc::DT_DIR,
            });
        }
        let q_mod_dirs_first =
            json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
        let mut ftd_calls = 0usize;
        let (ftd_entries, ftd_total, ftd_partial) = resolve_and_collect_posix_directory_entries_with(
            files_then_dirs,
            &root,
            q_mod_dirs_first.as_object(),
            DirectoryMetadataMode::PreSortCapped,
            |_c_name| {
                ftd_calls += 1;
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(ftd_calls as u64),
                        mtime_ms: Some(1_700_000_000_000 + ftd_calls as u64),
                        birthtime_ms: None,
                    },
                ))
            },
        );
        assert_eq!(ftd_calls, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert_eq!(ftd_total, DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
        assert!(ftd_partial);
        assert_eq!(ftd_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(
            ftd_entries
                .iter()
                .all(|e| !e.is_dir && e.mtime_ms.is_some() && e.size.is_some()),
            "un-statted trailing dirs must never displace statted files on page 1"
        );

        // 7. Round 2 P0 #3 counterexample: legacy query=None must NOT truncate/partial DT_UNKNOWN
        //    directories at 5,000; 5,000 z_* + 1 trailing a_first.txt must keep a_first.txt at index 0,
        //    report total=5001, truncated=true, partial=false, and omit all size/mtime/birthtime fields.
        let legacy_total = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 1;
        let mut legacy_unknown = Vec::with_capacity(legacy_total);
        for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
            let name = format!("z_{i:04}.txt");
            legacy_unknown.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                name,
                d_type: libc::DT_UNKNOWN,
            });
        }
        legacy_unknown.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new("a_first.txt").unwrap(),
            name: "a_first.txt".to_string(),
            d_type: libc::DT_UNKNOWN,
        });
        let (leg_entries, leg_total, leg_partial) = resolve_and_collect_posix_directory_entries_with(
            legacy_unknown,
            &root,
            None,
            DirectoryMetadataMode::None,
            |_c_name| {
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(99),
                        mtime_ms: Some(1_700_000_000_999),
                        birthtime_ms: Some(1_700_000_000_888),
                    },
                ))
            },
        );
        assert_eq!(leg_total, legacy_total);
        assert!(!leg_partial);
        assert_eq!(leg_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert_eq!(leg_entries[0].name, "a_first.txt");
        assert!(leg_entries
            .iter()
            .all(|e| e.size.is_none() && e.mtime_ms.is_none() && e.birthtime_ms.is_none()));
    }

    #[tokio::test]
    async fn windows_presort_capped_files_before_dirs_keeps_total_and_drops_unstatted_dirs_from_page_one() {
        use crate::windows_file_transfer::{build_win_dir_entries_from_find_data, WinFindEntryInput, WINDOWS_FILE_ATTRIBUTE_DIRECTORY};
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let ticks: u64 = 116_444_736_000_000_000 + 1_704_067_200_000 * 10_000;
        let hi = (ticks >> 32) as u32;
        let lo = (ticks & 0xFFFF_FFFF) as u32;

        let mut recs = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
        for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
            recs.push(WinFindEntryInput {
                name: format!("f_{i:04}.txt"),
                dw_file_attributes: 0,
                file_size_high: 0,
                file_size_low: (i + 1) as u32,
                write_time_high: hi,
                write_time_low: (ticks.wrapping_add(i as u64 * 10_000) & 0xFFFF_FFFF) as u32,
                creation_time_high: hi,
                creation_time_low: lo,
            });
        }
        for i in 0..DIRECTORY_MAX_ENTRIES {
            recs.push(WinFindEntryInput {
                name: format!("d_{i:03}"),
                dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_DIRECTORY,
                file_size_high: 0,
                file_size_low: 0,
                write_time_high: hi,
                write_time_low: lo,
                creation_time_high: hi,
                creation_time_low: lo,
            });
        }

        let (entries, total_matched, partial) =
            build_win_dir_entries_from_find_data(recs, &[], DirectoryMetadataMode::PreSortCapped);
        assert_eq!(entries.len(), DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert_eq!(total_matched, DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
        assert!(partial);

        let q = json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
        build_and_send_directory_list_done_with_total(
            "req-win-ftd",
            r"C:\tmp\win_ftd",
            Path::new(r"C:\tmp\win_ftd"),
            entries,
            Some(total_matched),
            partial,
            q.as_object(),
            &tx,
            &auth_rx,
        );
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["truncated"], true);
        assert_eq!(reply["total"], DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
        assert_eq!(reply["partial"], true);
        let list = reply["entries"].as_array().unwrap();
        assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
        assert!(list.iter().all(|e| {
            e["isDir"] == false
                && e["size"].as_u64().is_some()
                && e["mtimeMs"].as_u64().is_some()
                && e["birthtimeMs"].as_u64().is_some()
        }));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn effective_upload_root_resolves_bound_user_home_when_root_and_preserves_fallbacks() {
        let base = std::env::temp_dir().join(format!("imcodes_upl_root_res_{}", uuid::Uuid::new_v4()));
        let state_dir = base.join("etc_imcodes_node");
        let user_home = base.join("home_k");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&user_home).unwrap();

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let lookup = |name: &str| -> Result<crate::user_context::UnixTargetUser, (&'static str, String)> {
            match name {
                "k" => Ok(crate::user_context::UnixTargetUser {
                    username: "k".into(),
                    uid: 1000,
                    gid: 1000,
                    supplementary_gids: vec![1000],
                    home_dir: user_home.to_string_lossy().into_owned(),
                    login_shell: "/bin/bash".into(),
                }),
                "missing_home" => Ok(crate::user_context::UnixTargetUser {
                    username: "missing_home".into(),
                    uid: 1001,
                    gid: 1001,
                    supplementary_gids: vec![1001],
                    home_dir: base.join("does_not_exist").to_string_lossy().into_owned(),
                    login_shell: "/bin/bash".into(),
                }),
                "root_slash_home" => Ok(crate::user_context::UnixTargetUser {
                    username: "root_slash_home".into(),
                    uid: 1002,
                    gid: 1002,
                    supplementary_gids: vec![1002],
                    home_dir: "/".into(),
                    login_shell: "/bin/bash".into(),
                }),
                _ => Err(("spawn_failed", "not found".into())),
            }
        };

        // 1. Root service + non-root bound_user -> <home>/.imcodes/node/uploads (owned)
        let resolved = resolve_effective_upload_root_unix_with(true, &cfg, Some("k"), lookup);
        assert_eq!(resolved.root_dir, user_home.join(".imcodes").join("node").join("uploads"));
        assert_eq!(resolved.home_dir.as_deref(), Some(user_home.as_path()));
        assert_eq!(
            resolved.owner,
            Some(UploadOwner {
                uid: 1000,
                gid: 1000,
                supplementary_gids: vec![1000],
            })
        );

        // Missing home keeps owned home_dir so staging fails closed instead of writing root-only state_dir.
        let missing = resolve_effective_upload_root_unix_with(true, &cfg, Some("missing_home"), lookup);
        assert_eq!(missing.owner.as_ref().map(|o| o.uid), Some(1001));
        assert!(missing.home_dir.is_some());

        // 2. Non-root service stays in cfg.upload_root_dir()
        let non_root = resolve_effective_upload_root_unix_with(false, &cfg, Some("k"), |_| {
            Ok(crate::user_context::UnixTargetUser {
                username: "k".into(),
                uid: unsafe { libc::geteuid() },
                gid: unsafe { libc::getegid() },
                supplementary_gids: vec![unsafe { libc::getegid() }],
                home_dir: user_home.to_string_lossy().into_owned(),
                login_shell: "/bin/bash".into(),
            })
        });
        assert_eq!(non_root.root_dir, cfg.upload_root_dir());
        assert_eq!(non_root.owner, None);

        // 3. Root with None / "root" / "/" home / unknown user falls back cleanly to cfg.upload_root_dir()
        for user in [None, Some("root"), Some("root_slash_home"), Some("unknown")] {
            let fb = resolve_effective_upload_root_unix_with(true, &cfg, user, lookup);
            assert_eq!(fb.root_dir, cfg.upload_root_dir(), "fallback failed for {user:?}");
            assert_eq!(fb.owner, None);
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn owned_upload_staging_creates_0700_0600_hierarchy_refuses_symlinks_and_deletes_safely() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!("imcodes_upl_owned_{}", uuid::Uuid::new_v4()));
        let user_home = base.join("home_user");
        let victim_dir = base.join("victim");
        fs::create_dir_all(&user_home).unwrap();
        fs::create_dir_all(&victim_dir).unwrap();
        fs::set_permissions(&victim_dir, fs::Permissions::from_mode(0o755)).unwrap();

        let cur_uid = unsafe { libc::geteuid() };
        let cur_gid = unsafe { libc::getegid() };
        let owner = UploadOwner {
            uid: cur_uid,
            gid: cur_gid,
            supplementary_gids: vec![cur_gid],
        };
        let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
        let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };
        let other_owner = UploadOwner {
            uid: other_uid,
            gid: other_gid,
            supplementary_gids: vec![other_gid],
        };

        // 1. Pre-existing symlink at .imcodes MUST fail closed with zero fchown/fchmod calls.
        let sym_imcodes = user_home.join(".imcodes");
        std::os::unix::fs::symlink(&victim_dir, &sym_imcodes).unwrap();
        let mut chown_calls: Vec<(libc::uid_t, libc::gid_t)> = Vec::new();
        let mut chmod_calls: Vec<libc::mode_t> = Vec::new();
        let err = stage_owned_upload_file_with(
            &user_home,
            &owner,
            "upl_sym1",
            "hook.wav",
            &mut |_, u, g| {
                chown_calls.push((u, g));
                Ok(())
            },
            &mut |_, m| {
                chmod_calls.push(m);
                Ok(())
            },
        )
        .err()
        .expect("symlinked .imcodes must fail");
        assert_eq!(err, "forbidden_path");
        assert!(chown_calls.is_empty(), "fchown must never run when .imcodes is a symlink");
        assert!(chmod_calls.is_empty(), "fchmod must never run when .imcodes is a symlink");
        assert_eq!(fs::metadata(&victim_dir).unwrap().permissions().mode() & 0o777, 0o755);
        fs::remove_file(&sym_imcodes).unwrap();

        // 2. Untraversable / private parent dir (0o700 owned by cur_uid) MUST fail closed for non-matching target user
        //    and NEVER take over pre-existing root/foreign-owned directories.
        let private_parent = base.join("private_parent");
        let nested_home = private_parent.join("sub_home");
        fs::create_dir_all(&nested_home).unwrap();
        fs::set_permissions(&private_parent, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&nested_home, fs::Permissions::from_mode(0o755)).unwrap();
        let mut takeover_chowns = 0usize;
        let mut takeover_chmods = 0usize;
        let err_priv_parent = stage_owned_upload_file_with(
            &nested_home,
            &other_owner,
            "upl_priv_parent",
            "hook.wav",
            &mut |_, _, _| {
                takeover_chowns += 1;
                Ok(())
            },
            &mut |_, _| {
                takeover_chmods += 1;
                Ok(())
            },
        )
        .err()
        .expect("untraversable private parent dir must fail");
        assert_eq!(err_priv_parent, "forbidden_path");
        assert_eq!(takeover_chowns, 0);
        assert_eq!(takeover_chmods, 0);

        // Existing private .imcodes/node owned by cur_uid (mode 0o700) must NOT be taken over for other_owner.
        let traversable_home = base.join("traversable_home");
        let existing_imcodes = traversable_home.join(".imcodes");
        fs::create_dir_all(&existing_imcodes).unwrap();
        fs::set_permissions(&traversable_home, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&existing_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
        let err_existing = stage_owned_upload_file_with(
            &traversable_home,
            &other_owner,
            "upl_takeover",
            "hook.wav",
            &mut |_, _, _| {
                takeover_chowns += 1;
                Ok(())
            },
            &mut |_, _| {
                takeover_chmods += 1;
                Ok(())
            },
        )
        .err()
        .expect("pre-existing .imcodes owned by another uid must not be taken over");
        assert_eq!(err_existing, "forbidden_path");
        assert_eq!(takeover_chowns, 0);
        assert_eq!(takeover_chmods, 0);
        assert_eq!(fs::metadata(&existing_imcodes).unwrap().permissions().mode() & 0o777, 0o700);

        // 2b. Failed directory initialization fails closed before parent verification/staging,
        //     and retrying once unblocked succeeds cleanly.
        let retry_home = base.join("retry_home");
        fs::create_dir_all(&retry_home).unwrap();
        let err_init_ensure = stage_owned_upload_file_with_ensure(
            &retry_home,
            &owner,
            "upl_retry1",
            "retry.wav",
            &mut |_, _, _| Err("chmod_failed"),
            &mut libc_fchown,
            &mut libc_fchmod,
        )
        .err()
        .expect("initial directory initialization failure must fail closed");
        assert_eq!(err_init_ensure, "chmod_failed");
        assert_eq!(fs::read_dir(&retry_home).unwrap().count(), 0);
        let (ctx_retry, part_retry, root_retry) = stage_owned_upload_file_with(
            &retry_home,
            &owner,
            "upl_retry_ok",
            "retry.wav",
            &mut libc_fchown,
            &mut libc_fchmod,
        )
        .unwrap();
        drop(part_retry);
        let (_, retry_id) =
            commit_staged_file_in_authorized_dir(&ctx_retry, "retry.wav", Some(&root_retry))
                .unwrap();
        assert_eq!(retry_id.size, 0);

        // 2c. Counterexample: directory swapped AFTER dropped-privilege creation and BEFORE parent verification
        //     must be rejected with zero fchown/fchmod calls, leaving swapped dir's owner, mode, and files intact;
        //     symlink swaps must also be rejected with zero mutations.
        let swap_race_home = base.join("swap_race_home");
        fs::create_dir_all(&swap_race_home).unwrap();
        let victim_swap_dir = base.join("victim_swap_dir");
        fs::create_dir_all(&victim_swap_dir).unwrap();
        fs::set_permissions(&victim_swap_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(victim_swap_dir.join("keep.txt"), b"keep").unwrap();
        let mut post_ensure_chowns = 0usize;
        let mut post_ensure_chmods = 0usize;
        let err_swapped_dir = stage_owned_upload_file_with_ensure(
            &swap_race_home,
            &owner,
            "upl_swapped",
            "swap.wav",
            &mut |home, target_owner, att_id| {
                ensure_owned_upload_chain_as_owner(home, target_owner, att_id)?;
                let uploads_dir = home.join(".imcodes").join("node").join("uploads");
                let backup_dir = home.join(".imcodes").join("node").join("uploads.orig");
                fs::rename(&uploads_dir, &backup_dir).unwrap();
                fs::rename(&victim_swap_dir, &uploads_dir).unwrap();
                Ok(())
            },
            &mut |_, _, _| {
                post_ensure_chowns += 1;
                Ok(())
            },
            &mut |_, _| {
                post_ensure_chmods += 1;
                Ok(())
            },
        )
        .err()
        .expect("swapped directory with non-0700 mode or foreign owner must be rejected");
        assert_eq!(err_swapped_dir, "forbidden_path");
        assert_eq!(post_ensure_chowns, 0);
        assert_eq!(post_ensure_chmods, 0);
        let swapped_uploads = swap_race_home.join(".imcodes").join("node").join("uploads");
        assert_eq!(
            fs::metadata(&swapped_uploads).unwrap().permissions().mode() & 0o777,
            0o755,
            "parent verification must never chmod a swapped directory"
        );
        assert_eq!(
            std::os::unix::fs::MetadataExt::uid(&fs::metadata(&swapped_uploads).unwrap()),
            cur_uid
        );
        assert_eq!(fs::read(swapped_uploads.join("keep.txt")).unwrap(), b"keep");

        // Also test symlink swapped in between dropped-privilege init and parent verification.
        let sym_race_home = base.join("sym_race_home");
        fs::create_dir_all(&sym_race_home).unwrap();
        let sym_race_target = base.join("sym_race_target");
        fs::create_dir_all(&sym_race_target).unwrap();
        let err_swapped_sym = stage_owned_upload_file_with_ensure(
            &sym_race_home,
            &owner,
            "upl_swapped_sym",
            "sym.wav",
            &mut |home, target_owner, att_id| {
                ensure_owned_upload_chain_as_owner(home, target_owner, att_id)?;
                let uploads_dir = home.join(".imcodes").join("node").join("uploads");
                fs::remove_dir_all(&uploads_dir).unwrap();
                std::os::unix::fs::symlink(&sym_race_target, &uploads_dir).unwrap();
                Ok(())
            },
            &mut |_, _, _| {
                post_ensure_chowns += 1;
                Ok(())
            },
            &mut |_, _| {
                post_ensure_chmods += 1;
                Ok(())
            },
        )
        .err()
        .expect("symlink swapped after ensure must be refused");
        assert_eq!(err_swapped_sym, "forbidden_path");
        assert_eq!(post_ensure_chowns, 0);
        assert_eq!(post_ensure_chmods, 0);
        assert!(fs::symlink_metadata(sym_race_home.join(".imcodes").join("node").join("uploads"))
            .unwrap()
            .file_type()
            .is_symlink());

        // 2d. Concurrent first-time upload initialization across parallel tasks on a fresh home succeeds cleanly.
        let concurrent_home = base.join("concurrent_home");
        fs::create_dir_all(&concurrent_home).unwrap();
        let h1 = concurrent_home.clone();
        let o1 = owner.clone();
        let h2 = concurrent_home.clone();
        let o2 = owner.clone();
        let (res1, res2) = tokio::join!(
            tokio::task::spawn_blocking(move || {
                stage_owned_upload_file_with(
                    &h1,
                    &o1,
                    "upl_conc_1",
                    "a.wav",
                    &mut libc_fchown,
                    &mut libc_fchmod,
                )
            }),
            tokio::task::spawn_blocking(move || {
                stage_owned_upload_file_with(
                    &h2,
                    &o2,
                    "upl_conc_2",
                    "b.wav",
                    &mut libc_fchown,
                    &mut libc_fchmod,
                )
            })
        );
        let (c_ctx1, c_part1, c_root1) = res1.unwrap().unwrap();
        let (c_ctx2, c_part2, c_root2) = res2.unwrap().unwrap();
        drop(c_part1);
        drop(c_part2);
        let (c_final1, _) =
            commit_staged_file_in_authorized_dir(&c_ctx1, "a.wav", Some(&c_root1)).unwrap();
        let (c_final2, _) =
            commit_staged_file_in_authorized_dir(&c_ctx2, "b.wav", Some(&c_root2)).unwrap();
        assert_eq!(fs::metadata(&c_final1).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&c_final2).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&c_root1).unwrap().permissions().mode() & 0o777, 0o700);

        // 3. Existing target-owned .imcodes (0o755) preserves permissions while uploads/upl_* get 0o700 and file gets 0o600,
        //    and parent never calls fchown/fchmod on directories (only 1 call each on the staged .part file).
        let fresh_home = base.join("fresh_home");
        fs::create_dir_all(&fresh_home).unwrap();
        let mut recorded_chowns = 0usize;
        let mut recorded_chmods = 0usize;
        let (ctx_fresh, part_fresh, root_fresh) = stage_owned_upload_file_with(
            &fresh_home,
            &owner,
            "upl_fresh",
            "fresh.wav",
            &mut |fd, u, g| {
                assert_eq!((u, g), (owner.uid, owner.gid));
                recorded_chowns += 1;
                libc_fchown(fd, u, g)
            },
            &mut |fd, m| {
                recorded_chmods += 1;
                libc_fchmod(fd, m)
            },
        )
        .unwrap();
        assert_eq!(recorded_chowns, 1); // ONLY the .part file (dirs are created under dropped privs)
        assert_eq!(recorded_chmods, 1);
        assert_eq!(fs::metadata(&root_fresh).unwrap().permissions().mode() & 0o777, 0o700);
        drop(part_fresh);
        ctx_fresh.cleanup_part();
        assert!(root_fresh.is_dir());
        assert!(!root_fresh.join("upl_fresh").exists());

        // Pre-existing target-owned .imcodes (0o755) + node (0o750) keep their modes while loose uploads (0o755) tightens to 0o700.
        let pre_imcodes = user_home.join(".imcodes");
        let pre_node = pre_imcodes.join("node");
        let pre_uploads = pre_node.join("uploads");
        fs::create_dir_all(&pre_uploads).unwrap();
        fs::set_permissions(&pre_imcodes, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&pre_node, fs::Permissions::from_mode(0o750)).unwrap();
        fs::set_permissions(&pre_uploads, fs::Permissions::from_mode(0o755)).unwrap();

        // Staged file fchown failure immediately unlinks .part AND cleans up newly created upl_* via dirfd.
        let fchown_err = stage_owned_upload_file_with(
            &user_home,
            &owner,
            "upl_fail_file_chown",
            "fail_chown.wav",
            &mut |_, u, g| {
                assert_eq!((u, g), (owner.uid, owner.gid));
                Err(std::io::Error::from_raw_os_error(libc::EPERM))
            },
            &mut libc_fchmod,
        )
        .err()
        .expect("fchown error on staged file must fail closed");
        assert_eq!(fchown_err, "chown_failed");
        assert!(!pre_uploads.join("upl_fail_file_chown").exists());

        // Successful upload commit verifies traversability & readability for owner, tightens uploads -> 0o700, preserves .imcodes/.node modes.
        let (staging_ctx, mut part_file, uploads_root) = stage_owned_upload_file_with(
            &user_home,
            &owner,
            "upl_real1",
            "c01_hook.wav",
            &mut libc_fchown,
            &mut libc_fchmod,
        )
        .unwrap();
        assert_eq!(fs::metadata(&pre_imcodes).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::metadata(&pre_node).unwrap().permissions().mode() & 0o777, 0o750);
        assert_eq!(fs::metadata(&uploads_root).unwrap().permissions().mode() & 0o777, 0o700);
        part_file.write_all(b"RIFFtest").await.unwrap();
        part_file.flush().await.unwrap();
        drop(part_file);
        let (final_path, identity) =
            commit_staged_file_in_authorized_dir(&staging_ctx, "c01_hook.wav", Some(&uploads_root))
                .unwrap();
        assert_eq!(fs::metadata(&final_path).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(crate::user_context::unix_path_allows_enter(
            final_path.parent().unwrap(),
            owner.uid,
            owner.gid,
            &owner.supplementary_gids
        ));
        assert_eq!(fs::read(&final_path).unwrap(), b"RIFFtest");

        let upload_ctx = EffectiveUploadRoot {
            root_dir: uploads_root.clone(),
            home_dir: Some(user_home.clone()),
            owner: Some(owner.clone()),
        };

        // 4. Post-prepare symlink replacement counterexample:
        //    (a) Stage upl_swap_commit, then rename uploads -> uploads.moved and symlink uploads -> uploads.moved.
        //        commit must reject with forbidden_path, cleanup_part must NOT remove moved dir.
        let (swap_commit_ctx, mut swap_part, swap_root) = stage_owned_upload_file_with(
            &user_home,
            &owner,
            "upl_swap_commit",
            "swap.wav",
            &mut libc_fchown,
            &mut libc_fchmod,
        )
        .unwrap();
        swap_part.write_all(b"swap-data").await.unwrap();
        swap_part.flush().await.unwrap();
        drop(swap_part);

        let moved_uploads = pre_node.join("uploads.moved");
        fs::rename(&swap_root, &moved_uploads).unwrap();
        std::os::unix::fs::symlink(&moved_uploads, &swap_root).unwrap();

        assert_eq!(
            commit_staged_file_in_authorized_dir(&swap_commit_ctx, "swap.wav", Some(&swap_root))
                .unwrap_err(),
            "forbidden_path"
        );
        swap_commit_ctx.cleanup_part();
        assert!(moved_uploads.join("upl_swap_commit").is_dir());

        //    (b) Delete across symlinked uploads root must refuse and preserve both file & dir!
        let swapped_entry = AttachmentEntry {
            id: "upl_real1".into(),
            source: "upload".into(),
            server_id: "srv".into(),
            daemon_path: final_path.clone(),
            original_name: "c01_hook.wav".into(),
            mime: "audio/wav".into(),
            size: identity.size,
            created_at: format_iso8601_utc(1_000),
            expires_at: None,
            expires_at_ms: None,
            identity: Some(identity.clone()),
        };
        assert_eq!(
            delete_authorized_file_for_root(&swapped_entry, &upload_ctx).unwrap_err(),
            "forbidden"
        );
        let moved_final = moved_uploads.join("upl_real1").join("c01_hook.wav");
        assert!(moved_final.is_file(), "original file must remain preserved when uploads root is symlinked");
        assert!(moved_uploads.join("upl_real1").is_dir());

        //    (c) cleanup_empty_staged_dir must also refuse symlinked upload_root!
        cleanup_empty_staged_dir(&moved_uploads.join("upl_swap_commit"), &swap_root);
        assert!(moved_uploads.join("upl_swap_commit").is_dir());

        // Restore real uploads directory and verify real deletion succeeds cleanly.
        fs::remove_file(&swap_root).unwrap();
        fs::rename(&moved_uploads, &swap_root).unwrap();
        fs::remove_dir(&swap_root.join("upl_swap_commit")).unwrap();
        delete_authorized_file_for_root(&swapped_entry, &upload_ctx).unwrap();
        assert!(!final_path.exists());
        assert!(!uploads_root.join("upl_real1").exists());
        assert!(uploads_root.is_dir(), "uploads root must stay intact after deletion");

        // 5. Symlinked user_home itself is rejected before touching anything inside.
        let sym_home = base.join("sym_home");
        std::os::unix::fs::symlink(&user_home, &sym_home).unwrap();
        let err_home = stage_owned_upload_file_with(
            &sym_home,
            &owner,
            "upl_sym_home",
            "hook.wav",
            &mut libc_fchown,
            &mut libc_fchmod,
        )
        .err()
        .expect("symlinked home_dir must fail");
        assert_eq!(err_home, "forbidden_path");

        // 6. Custom explicit destinationDirectory remains intact even when bound_user is set.
        let custom_dest = base.join("custom_dest");
        fs::create_dir_all(&custom_dest).unwrap();
        let state_dir = base.join("state_dir");
        fs::create_dir_all(&state_dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nping")
                    .await;
            }
        });
        let base_url = format!("http://127.0.0.1:{port}");
        let custom_state = FileTransferState::new(
            "srv-custom-dest".into(),
            base_url.clone(),
            EdgeConfig {
                credential_path: crate::config::default_credential_path(&state_dir),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        )
        .with_bound_user(crate::user_context::current_unix_user_info().username.into());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        handle_upload_fetch(
            &custom_state,
            &json!({
                "type": "file.upload_fetch",
                "uploadId": "upl-custom-dest",
                "downloadUrl": format!("{base_url}/relay/ping"),
                "originalName": "ping.txt",
                "size": 4,
                "destinationDirectory": custom_dest.to_string_lossy(),
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        let mut done_msg = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "file.upload_done" {
                done_msg = Some(msg);
                break;
            }
            assert_eq!(msg["type"], "file.upload_progress");
        }
        assert!(done_msg.is_some(), "expected file.upload_done");
        assert!(custom_dest.join("ping.txt").is_file());
        assert_eq!(fs::read(custom_dest.join("ping.txt")).unwrap(), b"ping");
        assert!(!custom_state.cfg.upload_root_dir().exists());
        srv_task.abort();

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_file_transfer_enforces_reparse_sensitive_and_roundtrip_contracts() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn recv_bounded(
            rx: &mut mpsc::UnboundedReceiver<Value>,
            label: &str,
        ) -> Value {
            tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
                .unwrap_or_else(|| panic!("channel closed waiting for {label}"))
        }

        let base = std::env::temp_dir().join(format!("imcodes_win_ft_{}", Uuid::new_v4()));
        let state_dir = base.join("state");
        let work_dir = base.join("work");
        let zh_dir = work_dir.join("中文目录");
        let target_dir = base.join("junction_target");
        let nested_target = target_dir.join("nested");
        let junction_dir = work_dir.join("junction_link");
        let fake_home = base.join("fake_home");
        let fake_ssh_dir = fake_home.join(".ssh");
        let custom_dest = base.join("custom_dest");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&zh_dir).unwrap();
        fs::create_dir_all(&nested_target).unwrap();
        fs::create_dir_all(&fake_ssh_dir).unwrap();
        fs::create_dir_all(&custom_dest).unwrap();

        let sample_file = zh_dir.join("hello.txt");
        let secret_file = nested_target.join("secret.txt");
        let ssh_key = fake_ssh_dir.join("id_ed25519");
        fs::write(&sample_file, b"hello-windows-edge").unwrap();
        fs::write(&secret_file, b"junction-secret").unwrap();
        fs::write(&ssh_key, b"fake-key").unwrap();

        // 1. Regular file & Chinese dir open strip \\?\ cleanly without UTF-8 panic, yield real NTFS device/inode.
        let (_f, real_file, file_id) =
            open_authorized_regular_file(&sample_file, None, Some(&work_dir)).unwrap();
        assert!(!real_file.to_string_lossy().starts_with(r"\\?\"));
        assert!(real_file.to_string_lossy().contains("中文目录"));
        assert_ne!(file_id.device, 0);
        assert_ne!(file_id.inode, 0);

        // 2. External Win32 extended/device prefixes must be rejected fail-closed.
        let ext_sample = PathBuf::from(format!(r"\\?\{}", sample_file.display()));
        assert_eq!(
            open_authorized_regular_file(&ext_sample, None, None).err(),
            Some("forbidden_path")
        );
        assert_eq!(
            open_authorized_directory(&ext_sample, None).err(),
            Some("forbidden_path")
        );
        assert_eq!(
            open_authorized_regular_file(Path::new(r"\\.\PhysicalDrive0"), None, None).err(),
            Some("forbidden_path")
        );

        // 3. Leaf & intermediate directory junctions must fail closed.
        let junction_cmd = format!(
            "mklink /J \"{}\" \"{}\"",
            junction_dir.display(),
            target_dir.display()
        );
        if let Ok(st) = std::process::Command::new("cmd")
            .args(["/C", &junction_cmd])
            .status()
        {
            if st.success() {
                assert_eq!(
                    open_authorized_directory(&junction_dir, None).err(),
                    Some("forbidden_path")
                );
                assert_eq!(
                    open_authorized_directory(&junction_dir.join("nested"), None).err(),
                    Some("forbidden_path")
                );
                assert_eq!(
                    open_authorized_regular_file(&junction_dir.join("nested").join("secret.txt"), None, None).err(),
                    Some("forbidden_path")
                );
            }
        }

        // 4. Isolated fake_home ~/.ssh rejection without touching real user home.
        let fake_home_fn = || Some(fake_home.clone());
        assert_eq!(
            open_authorized_directory_with_home(&fake_ssh_dir, None, &fake_home_fn).err(),
            Some("forbidden_path")
        );
        assert_eq!(
            open_authorized_regular_file_with_policy(
                Path::new("~/.ssh/id_ed25519"),
                None,
                None,
                &fake_home_fn,
                None,
            )
            .err(),
            Some("forbidden_path")
        );

        // 5. Explicit destination directory staging pins handle & authorized_real_dir:
        //    renaming dest dir is either blocked by non-delete handle share lock or rejected at commit.
        let (mut staged_ctx, staged_file) =
            create_staged_file_in_authorized_dir(&custom_dest, "pinned.txt", None).unwrap();
        drop(staged_file);
        let moved_dest = base.join("custom_dest_moved");
        if fs::rename(&custom_dest, &moved_dest).is_ok() {
            // If OS allowed rename (unexpected), commit MUST still fail closed on path mismatch!
            assert_eq!(
                commit_staged_file_in_authorized_dir(&staged_ctx, "pinned.txt", None).err(),
                Some("forbidden_path")
            );
            let _ = fs::rename(&moved_dest, &custom_dest);
        } else {
            // Confirm mismatch guard catches altered authorized_real_dir directly as well.
            staged_ctx.authorized_real_dir = moved_dest;
            assert_eq!(
                commit_staged_file_in_authorized_dir(&staged_ctx, "pinned.txt", None).err(),
                Some("forbidden_path")
            );
        }
        staged_ctx.cleanup_part();

        // 6. Existing untrusted/non-protected directory MUST NOT be taken over by ensure_secured_directory_win.
        let untrusted_dir = base.join("preplanted_untrusted");
        fs::create_dir_all(&untrusted_dir).unwrap();
        assert_eq!(
            crate::windows_file_transfer::win32::ensure_secured_directory_win(
                &untrusted_dir,
                &crate::windows_file_transfer::build_windows_partition_root_sddl(),
                None,
            )
            .err(),
            Some("forbidden")
        );

        // 7. Local upload -> download -> :drives: -> delete roundtrip with bounded timeouts & error check.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let body = b"win-upload-body";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                });
            }
        });
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let ft_state = FileTransferState::new(
            "srv_win".into(),
            base_url.clone(),
            EdgeConfig {
                credential_path: state_dir.join("cred.json"),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            },
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, mut auth_rx) = watch::channel(true);
        handle_upload_fetch(
            &ft_state,
            &json!({
                "type": "file.upload_fetch",
                "uploadId": "win-up-1",
                "downloadUrl": format!("{base_url}/blob"),
                "originalName": "win.txt",
                "size": 15,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        let att_id = loop {
            let msg = recv_bounded(&mut rx, "upload_done").await;
            match msg["type"].as_str() {
                Some("file.upload_done") => {
                    break msg["attachment"]["id"].as_str().unwrap().to_string();
                }
                Some("file.upload_progress") => continue,
                Some("file.upload_error") => panic!("unexpected upload_error: {msg}"),
                other => panic!("unexpected upload message {other:?}: {msg}"),
            }
        };

        handle_download_inline(
            &ft_state,
            &json!({ "type": "file.download", "downloadId": "win-dl-1", "attachmentId": att_id }),
            &tx,
            &auth_rx,
        )
        .await;
        let dl_done = recv_bounded(&mut rx, "download_done").await;
        assert_eq!(dl_done["type"], "file.download_done");
        assert_eq!(B64.decode(dl_done["content"].as_str().unwrap()).unwrap(), b"win-upload-body");

        handle_directory_list(
            &ft_state,
            &json!({ "type": "file.directory_list", "requestId": "win-drives", "path": ":drives:" }),
            &tx,
            &auth_rx,
        )
        .await;
        let drives_done = recv_bounded(&mut rx, "drives_done").await;
        assert_eq!(drives_done["type"], "file.directory_list_done");
        assert_eq!(drives_done["resolvedPath"], "__imcodes_windows_drives__");

        handle_delete_attachment(
            &ft_state,
            &json!({ "type": "file.delete_attachment", "requestId": "win-del-1", "attachmentId": att_id }),
            &tx,
            &auth_rx,
        )
        .await;
        let del_done = recv_bounded(&mut rx, "delete_done").await;
        assert_eq!(del_done["type"], "file.delete_attachment_done");

        srv_task.abort();
        let _ = fs::remove_dir_all(&base);
    }
}
