use crate::config::{now_epoch_ms, EdgeConfig};
use crate::enrollment::{generate_random_hex_token, normalize_server_origin};
use base64::{engine::general_purpose::STANDARD as B64, engine::general_purpose::URL_SAFE_NO_PAD as B64URL, Engine};
use futures_util::StreamExt;
use ring::{aead, hkdf, hmac};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex};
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

#[derive(Debug, Clone)]
pub struct SourceIdentity {
    pub size: u64,
    pub mtime_ms: u64,
    pub device: u64,
    pub inode: u64,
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

#[derive(Debug, Clone)]
pub struct FileTransferState {
    pub server_id: String,
    pub server_url: String,
    pub cfg: EdgeConfig,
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
            attachments: Arc::new(Mutex::new(HashMap::new())),
            client_uploads: Arc::new(Mutex::new(HashMap::new())),
            active_direct: Arc::new(Mutex::new(HashSet::new())),
        }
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
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn normalize_for_compare(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(any(target_os = "windows", target_os = "macos"))]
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

fn is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let r = normalize_for_compare(root);
    let c = normalize_for_compare(candidate);
    if c == r {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    c.starts_with(&format!("{r}{sep}"))
}

/// Checks whether a canonicalized path is allowed (not inside `~/.ssh`, `~/.gnupg`, `~/.pki`).
pub fn is_canonical_path_allowed(real_path: &Path) -> bool {
    if let Some(home) = home_dir() {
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
        if let Ok(canonical_home) = fs::canonicalize(&home) {
            for denied in DENIED_HOME_DIRS {
                if is_same_or_inside(&canonical_home.join(denied), real_path) {
                    return false;
                }
            }
        }
    }
    true
}

pub fn expand_tilde_path(raw_path: &str) -> Result<PathBuf, &'static str> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("invalid_path");
    }
    if raw_path == "~" {
        home_dir().ok_or("not_found")
    } else if let Some(rest) = raw_path
        .strip_prefix("~/")
        .or_else(|| raw_path.strip_prefix("~\\"))
    {
        Ok(home_dir().ok_or("not_found")?.join(rest))
    } else {
        Ok(PathBuf::from(raw_path))
    }
}

fn resolve_open_fd_real_path(file: &fs::File, _fallback_path: &Path) -> Result<PathBuf, &'static str> {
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
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = file;
        fs::canonicalize(_fallback_path).map_err(|_| "forbidden_path")
    }
}

/// Opens a regular file using O_NOFOLLOW (Unix) and validates its open OS handle identity and canonical
/// realpath before returning the same `tokio::fs::File` (preventing path-reopen TOCTOU).
pub fn open_authorized_regular_file(
    raw_path: &Path,
    expected_identity: Option<&SourceIdentity>,
    require_under: Option<&Path>,
) -> Result<(tokio::fs::File, PathBuf, SourceIdentity), &'static str> {
    let path_str = raw_path.to_str().ok_or("invalid_path")?;
    let expanded = expand_tilde_path(path_str)?;

    #[cfg(not(unix))]
    {
        let sym = fs::symlink_metadata(&expanded).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "not_found"
            } else {
                "forbidden_path"
            }
        })?;
        if sym.file_type().is_symlink() {
            return Err("forbidden_path");
        }
    }

    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    let std_file = opts.open(&expanded).map_err(|e| {
        match e.kind() {
            std::io::ErrorKind::NotFound => "not_found",
            std::io::ErrorKind::PermissionDenied => "forbidden_path",
            _ => {
                #[cfg(unix)]
                if e.raw_os_error() == Some(libc::ELOOP) {
                    return "forbidden_path";
                }
                "download_failed"
            }
        }
    })?;

    let meta = std_file.metadata().map_err(|_| "download_failed")?;
    if !meta.is_file() {
        return Err("not_regular_file");
    }
    if meta.len() > MAX_FILE_SIZE {
        return Err("file_too_large");
    }
    let real_path = resolve_open_fd_real_path(&std_file, &expanded)?;
    if !is_canonical_path_allowed(&real_path) {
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

/// Opens a directory with O_NOFOLLOW | O_DIRECTORY and verifies its open OS handle realpath.
pub fn open_authorized_directory(
    raw_path: &Path,
    must_be_under: Option<&Path>,
) -> Result<(fs::File, PathBuf, SourceIdentity), &'static str> {
    let path_str = raw_path.to_str().ok_or("invalid_path")?;
    let expanded = expand_tilde_path(path_str)?;

    #[cfg(not(unix))]
    {
        let sym = fs::symlink_metadata(&expanded).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "not_found"
            } else {
                "forbidden_path"
            }
        })?;
        if sym.file_type().is_symlink() || !sym.is_dir() {
            return Err("forbidden_path");
        }
    }

    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    }

    let dir_file = opts.open(&expanded).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "not_found",
        std::io::ErrorKind::PermissionDenied => "forbidden_path",
        _ => {
            #[cfg(unix)]
            if e.raw_os_error() == Some(libc::ENOTDIR) {
                return "not_directory";
            }
            "forbidden_path"
        }
    })?;

    let meta = dir_file.metadata().map_err(|_| "forbidden_path")?;
    if !meta.is_dir() {
        return Err("not_directory");
    }
    let real_path = resolve_open_fd_real_path(&dir_file, &expanded)?;
    if !is_canonical_path_allowed(&real_path) {
        return Err("forbidden_path");
    }
    if let Some(root) = must_be_under {
        let canon_root = fs::canonicalize(root).map_err(|_| "forbidden_path")?;
        if !is_same_or_inside(&canon_root, &real_path) {
            return Err("forbidden");
        }
    }
    Ok((dir_file, real_path, extract_source_identity(&meta)))
}

struct AuthorizedStagingDir {
    dir_handle: fs::File,
    dir_identity: SourceIdentity,
    real_dir: PathBuf,
    part_name: String,
    part_path: PathBuf,
}

fn create_staged_file_in_authorized_dir(
    dest_dir: &Path,
    safe_name: &str,
    must_be_under: Option<&Path>,
) -> Result<(AuthorizedStagingDir, tokio::fs::File), &'static str> {
    let (dir_handle, real_dir, dir_identity) = open_authorized_directory(dest_dir, must_be_under)?;
    let part_name = format!(
        ".{}.part-{}",
        safe_name,
        generate_random_hex_token(6).unwrap_or_else(|_| "0".into())
    );
    let part_path = real_dir.join(&part_name);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let std_part = opts.open(&part_path).map_err(|_| "create_file")?;
    let ctx = AuthorizedStagingDir {
        dir_handle,
        dir_identity,
        real_dir,
        part_name,
        part_path,
    };
    Ok((ctx, tokio::fs::File::from_std(std_part)))
}

fn commit_staged_file_in_authorized_dir(
    ctx: &AuthorizedStagingDir,
    final_name: &str,
    must_be_under: Option<&Path>,
) -> Result<PathBuf, &'static str> {
    // Re-verify open directory handle identity & path policy right before committing
    let cur_meta = ctx.dir_handle.metadata().map_err(|_| "rename_failed")?;
    let cur_id = extract_source_identity(&cur_meta);
    if cur_id.device != ctx.dir_identity.device || cur_id.inode != ctx.dir_identity.inode {
        return Err("forbidden_path");
    }
    let real_dir = resolve_open_fd_real_path(&ctx.dir_handle, &ctx.real_dir)?;
    if !is_canonical_path_allowed(&real_dir) {
        return Err("forbidden_path");
    }
    if let Some(root) = must_be_under {
        let canon_root = fs::canonicalize(root).map_err(|_| "forbidden_path")?;
        if !is_same_or_inside(&canon_root, &real_dir) {
            return Err("forbidden");
        }
    }
    let final_path = real_dir.join(final_name);
    if let Ok(existing_sym) = fs::symlink_metadata(&final_path) {
        if existing_sym.file_type().is_symlink() {
            return Err("forbidden_path");
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let c_src = std::ffi::CString::new(ctx.part_name.as_str()).map_err(|_| "invalid_filename")?;
        let c_dst = std::ffi::CString::new(final_name).map_err(|_| "invalid_filename")?;
        let rc = unsafe {
            libc::renameat(
                ctx.dir_handle.as_raw_fd(),
                c_src.as_ptr(),
                ctx.dir_handle.as_raw_fd(),
                c_dst.as_ptr(),
            )
        };
        if rc != 0 {
            return Err("rename_failed");
        }
        return Ok(final_path);
    }
    #[cfg(not(unix))]
    {
        fs::rename(&ctx.part_path, &final_path).map_err(|_| "rename_failed")?;
        Ok(final_path)
    }
}

fn delete_authorized_file_in_upload_root(
    entry: &AttachmentEntry,
    upload_root: &Path,
) -> Result<(), &'static str> {
    if entry.source != "upload" {
        return Err("forbidden");
    }
    let canon_root = fs::canonicalize(upload_root).map_err(|_| "forbidden")?;
    let parent = entry.daemon_path.parent().ok_or("forbidden")?;
    let file_name = entry
        .daemon_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("forbidden")?;

    let (dir_handle, real_dir, _) = open_authorized_directory(parent, Some(&canon_root))?;
    // Verify the target is a regular non-symlink inside canon_root and still matches entry.identity
    let (file_handle, _real_file, _) = open_authorized_regular_file(
        &real_dir.join(file_name),
        entry.identity.as_ref(),
        Some(&canon_root),
    )?;
    drop(file_handle);

    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let c_name = std::ffi::CString::new(file_name).map_err(|_| "delete_failed")?;
        let rc = unsafe { libc::unlinkat(dir_handle.as_raw_fd(), c_name.as_ptr(), 0) };
        if rc != 0 {
            return Err("delete_failed");
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir_handle;
        fs::remove_file(&real_dir.join(file_name)).map_err(|_| "delete_failed")?;
    }

    if real_dir.file_name().and_then(|s| s.to_str()) == Some(entry.id.as_str()) {
        let _ = fs::remove_dir(&real_dir);
    }
    Ok(())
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
) {
    let msg_type = match msg.get("type").and_then(|v| v.as_str()) {
        Some(t) => t.to_string(),
        None => return,
    };

    tokio::spawn(async move {
        match msg_type.as_str() {
            "file.path_handle" => handle_path_handle(&state, &msg, &outbound_tx).await,
            "file.upload_fetch" => handle_upload_fetch(&state, &msg, &outbound_tx).await,
            "file.download" => handle_download_inline(&state, &msg, &outbound_tx).await,
            "file.download_stream" => handle_download_stream(&state, &msg, &outbound_tx).await,
            "file.delete_attachment" => handle_delete_attachment(&state, &msg, &outbound_tx).await,
            "file.directory_list" => handle_directory_list(&state, &msg, &outbound_tx).await,
            "file.macos_open_full_disk_access" => {
                handle_macos_open_fda(&msg, &outbound_tx).await
            }
            "file.machine_direct.request" => {
                handle_machine_direct_upload(&state, &msg, &outbound_tx).await
            }
            "file.machine_direct.fetch_request" => {
                handle_machine_direct_fetch(&state, &msg, &outbound_tx).await
            }
            _ => {}
        }
    });
}

async fn handle_path_handle(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let raw_path = match msg.get("path").and_then(|v| v.as_str()) {
        Some(p) if !p.is_empty() && !p.contains('\0') => p,
        _ => {
            let _ = tx.send(json!({
                "type": "file.path_handle_error",
                "requestId": request_id,
                "error": "invalid_path"
            }));
            return;
        }
    };

    let (_opened_file, real_path, identity) =
        match open_authorized_regular_file(Path::new(raw_path), None, None) {
            Ok(v) => v,
            Err(err) => {
                let _ = tx.send(json!({
                    "type": "file.path_handle_error",
                    "requestId": request_id,
                    "error": err
                }));
                return;
            }
        };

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
    state.attachments.lock().await.insert(id, entry);

    let _ = tx.send(json!({
        "type": "file.path_handle_done",
        "requestId": request_id,
        "attachment": attachment,
        "sourceIdentity": {
            "size": identity.size,
            "mtimeMs": identity.mtime_ms,
            "device": identity.device,
            "inode": identity.inode,
        }
    }));
}

async fn handle_upload_fetch(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let upload_id = match msg.get("uploadId").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => return,
    };

    if let Some(client_upload_id) = msg.get("clientUploadId").and_then(|v| v.as_str()) {
        if let Some(existing) = state.client_uploads.lock().await.get(client_upload_id).cloned() {
            let _ = tx.send(json!({
                "type": "file.upload_done",
                "uploadId": upload_id,
                "attachment": existing.to_attachment_ref()
            }));
            return;
        }
    }

    let download_url = match msg.get("downloadUrl").and_then(|v| v.as_str()) {
        Some(u) => u,
        None => {
            send_upload_error(tx, upload_id, "missing_download_url", None);
            return;
        }
    };
    if verify_same_origin(download_url, &state.server_url).is_err() {
        send_upload_error(tx, upload_id, "disallowed_origin", None);
        return;
    }

    let declared_size = msg.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    if declared_size > MAX_FILE_SIZE {
        send_upload_error(tx, upload_id, "file_too_large", Some("file_too_large"));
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
            send_upload_error(tx, upload_id, e, Some(e));
            return;
        }
    };

    let attachment_id = format!("upl_{}", generate_random_hex_token(12).unwrap_or_else(|_| "0".into()));
    let upload_root = state.cfg.upload_root_dir();
    let custom_dest_dir = msg.get("destinationDirectory").and_then(|v| v.as_str());
    let (target_dir, must_be_under): (PathBuf, Option<&Path>) = if let Some(dest_dir) = custom_dest_dir {
        match expand_tilde_path(dest_dir) {
            Ok(p) => (p, None),
            Err(e) => {
                send_upload_error(tx, upload_id, e, Some(e));
                return;
            }
        }
    } else {
        let staged_dir = upload_root.join(&attachment_id);
        if let Err(e) = tokio::fs::create_dir_all(&staged_dir).await {
            send_upload_error(tx, upload_id, &format!("mkdir_failed:{e}"), None);
            return;
        }
        (staged_dir, Some(upload_root.as_path()))
    };

    let (staging_ctx, mut file) =
        match create_staged_file_in_authorized_dir(&target_dir, &safe_name, must_be_under) {
            Ok(v) => v,
            Err(e) => {
                send_upload_error(tx, upload_id, e, Some(e));
                return;
            }
        };

    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(300))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, &format!("http_client:{e}"), None);
            return;
        }
    };

    let resp = match client.get(download_url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, &format!("relay_download_{}", r.status().as_u16()), None);
            return;
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, &format!("download_failed:{e}"), None);
            return;
        }
    };

    let mut stream = resp.bytes_stream();
    let mut loaded: u64 = 0;
    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
                send_upload_error(tx, upload_id, &format!("stream_read:{e}"), None);
                return;
            }
        };
        loaded += chunk.len() as u64;
        if loaded > MAX_FILE_SIZE {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, "file_too_large", Some("file_too_large"));
            return;
        }
        if let Err(e) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, &format!("write_failed:{e}"), None);
            return;
        }
        let _ = tx.send(json!({
            "type": "file.upload_progress",
            "uploadId": upload_id,
            "loaded": loaded,
            "total": declared_size.max(loaded),
        }));
    }
    let _ = file.flush().await;
    drop(file);

    let dest_path = match commit_staged_file_in_authorized_dir(&staging_ctx, &safe_name, must_be_under) {
        Ok(p) => p,
        Err(e) => {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            send_upload_error(tx, upload_id, e, Some(e));
            return;
        }
    };
    let final_identity = fs::symlink_metadata(&dest_path).ok().map(|m| extract_source_identity(&m));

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
        identity: final_identity,
    };
    let attachment_ref = entry.to_attachment_ref();
    state.attachments.lock().await.insert(attachment_id, entry.clone());
    if let Some(client_upload_id) = msg.get("clientUploadId").and_then(|v| v.as_str()) {
        state
            .client_uploads
            .lock()
            .await
            .insert(client_upload_id.to_string(), entry);
    }

    let _ = tx.send(json!({
        "type": "file.upload_done",
        "uploadId": upload_id,
        "attachment": attachment_ref
    }));
}

fn send_upload_error(tx: &mpsc::UnboundedSender<Value>, upload_id: &str, message: &str, code: Option<&str>) {
    let mut err = json!({
        "type": "file.upload_error",
        "uploadId": upload_id,
        "message": message,
    });
    if let Some(c) = code {
        err["code"] = Value::String(c.to_string());
    }
    let _ = tx.send(err);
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
            state.attachments.lock().await.remove(attachment_id);
            return Err("expired");
        }
    }
    let (file, _real, identity) =
        open_authorized_regular_file(&entry.daemon_path, entry.identity.as_ref(), None)?;
    Ok((entry, file, identity))
}

async fn handle_download_inline(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let download_id = match msg.get("downloadId").and_then(|v| v.as_str()) {
        Some(d) if !d.is_empty() => d,
        _ => return,
    };
    let attachment_id = msg.get("attachmentId").and_then(|v| v.as_str()).unwrap_or("");
    let (entry, mut file, identity) = match resolve_and_open_download(state, attachment_id).await {
        Ok(v) => v,
        Err(msg_err) => {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": msg_err
            }));
            return;
        }
    };
    if identity.size > DOWNLOAD_INLINE_MAX_BYTES {
        let _ = tx.send(json!({
            "type": "file.download_error",
            "downloadId": download_id,
            "message": "file_too_large"
        }));
        return;
    }
    let mut bytes = Vec::with_capacity(identity.size as usize);
    if tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes).await.is_err() {
        let _ = tx.send(json!({
            "type": "file.download_error",
            "downloadId": download_id,
            "message": "download_failed"
        }));
        return;
    }
    let _ = tx.send(json!({
        "type": "file.download_done",
        "downloadId": download_id,
        "content": B64.encode(&bytes),
        "mime": entry.mime,
        "filename": entry.original_name,
        "size": bytes.len(),
    }));
}

async fn handle_download_stream(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let download_id = match msg.get("downloadId").and_then(|v| v.as_str()) {
        Some(d) if !d.is_empty() => d,
        _ => return,
    };
    let attachment_id = msg.get("attachmentId").and_then(|v| v.as_str()).unwrap_or("");
    let upload_url = match msg.get("uploadUrl").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "missing_upload_url"
            }));
            return;
        }
    };
    if verify_same_origin(upload_url, &state.server_url).is_err() {
        let _ = tx.send(json!({
            "type": "file.download_error",
            "downloadId": download_id,
            "message": "disallowed_origin"
        }));
        return;
    }
    let offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
    let (entry, mut file, identity) = match resolve_and_open_download(state, attachment_id).await {
        Ok(v) => v,
        Err(msg_err) => {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": msg_err
            }));
            return;
        }
    };
    let size = identity.size;
    if let Some(max_bytes) = msg.get("maxBytes").and_then(|v| v.as_u64()) {
        if size > max_bytes {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "file_too_large"
            }));
            return;
        }
    }
    if offset > size {
        let _ = tx.send(json!({
            "type": "file.download_error",
            "downloadId": download_id,
            "message": "range_not_satisfiable"
        }));
        return;
    }

    if size <= DOWNLOAD_INLINE_MAX_BYTES && offset == 0 {
        let mut bytes = Vec::with_capacity(size as usize);
        if tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes).await.is_err() {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "download_failed"
            }));
            return;
        }
        let _ = tx.send(json!({
            "type": "file.download_done",
            "downloadId": download_id,
            "content": B64.encode(&bytes),
            "mime": entry.mime,
            "filename": entry.original_name,
            "size": bytes.len(),
        }));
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
    let _ = tx.send(ready);

    use tokio::io::AsyncSeekExt;
    if offset > 0 && file.seek(std::io::SeekFrom::Start(offset)).await.is_err() {
        let _ = tx.send(json!({
            "type": "file.download_error",
            "downloadId": download_id,
            "message": "download_failed"
        }));
        return;
    }

    let content_len = size - offset;
    let byte_stream = tokio_util_reader_stream(file);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(300))
        .build()
        .unwrap();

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
    match req.send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": format!("relay_upload_{}", r.status().as_u16()),
            }));
        }
        Err(_) => {
            let _ = tx.send(json!({
                "type": "file.download_error",
                "downloadId": download_id,
                "message": "download_failed",
            }));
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
) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let attachment_id = match msg.get("attachmentId").and_then(|v| v.as_str()) {
        Some(a) if !a.is_empty() => a,
        _ => {
            let _ = tx.send(json!({
                "type": "file.delete_attachment_error",
                "requestId": request_id,
                "error": "delete_failed"
            }));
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
            let _ = tx.send(json!({
                "type": "file.delete_attachment_error",
                "requestId": request_id,
                "error": "delete_failed"
            }));
            return;
        }
    };
    if let Err(err) = delete_authorized_file_in_upload_root(&entry, &state.cfg.upload_root_dir()) {
        let _ = tx.send(json!({
            "type": "file.delete_attachment_error",
            "requestId": request_id,
            "error": err
        }));
        return;
    }
    state.attachments.lock().await.remove(attachment_id);
    let _ = tx.send(json!({
        "type": "file.delete_attachment_done",
        "requestId": request_id
    }));
}

fn resolve_sentinel_path(path_str: &str) -> Result<Option<PathBuf>, &'static str> {
    let home = match home_dir() {
        Some(h) => h,
        None => return Err("not_found"),
    };
    let resolved = match path_str {
        ":home:" => Some(home),
        ":desktop:" => Some(home.join("Desktop")),
        ":downloads:" => Some(home.join("Downloads")),
        ":documents:" => Some(home.join("Documents")),
        _ => None,
    };
    Ok(resolved)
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

async fn handle_directory_list(
    _state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    let requested_path = match msg.get("path").and_then(|v| v.as_str()) {
        Some(p) if !p.is_empty() => p,
        _ => {
            let _ = tx.send(json!({
                "type": "file.directory_list_error",
                "requestId": request_id,
                "error": "invalid_path"
            }));
            return;
        }
    };

    #[cfg(windows)]
    if requested_path == ":drives:" {
        let mut entries = Vec::new();
        for letter in b'A'..=b'Z' {
            let drive = format!("{}:\\", letter as char);
            if fs::read_dir(&drive).is_ok() {
                entries.push(json!({
                    "name": drive,
                    "path": drive,
                    "isDir": true,
                    "hidden": false,
                }));
            }
        }
        let _ = tx.send(json!({
            "type": "file.directory_list_done",
            "requestId": request_id,
            "path": requested_path,
            "resolvedPath": "",
            "entries": entries,
        }));
        return;
    }

    let is_sentinel = matches!(
        requested_path,
        ":home:" | ":desktop:" | ":downloads:" | ":documents:"
    );
    let candidate_path = match resolve_sentinel_path(requested_path) {
        Ok(Some(p)) => p,
        Ok(None) => PathBuf::from(requested_path),
        Err(e) => {
            let _ = tx.send(json!({
                "type": "file.directory_list_error",
                "requestId": request_id,
                "error": e
            }));
            return;
        }
    };

    let (dir_fd, real_path, dir_identity) = match open_authorized_directory(&candidate_path, None) {
        Ok(v) => v,
        Err(e) => {
            let code = if cfg!(target_os = "macos") && is_sentinel && e == "forbidden_path" {
                "macos_full_disk_access_required"
            } else {
                e
            };
            let _ = tx.send(json!({
                "type": "file.directory_list_error",
                "requestId": request_id,
                "error": code
            }));
            return;
        }
    };
    let read_dir = match fs::read_dir(&real_path) {
        Ok(r) => r,
        Err(e) => {
            let code = if cfg!(target_os = "macos")
                && is_sentinel
                && e.kind() == std::io::ErrorKind::PermissionDenied
            {
                "macos_full_disk_access_required"
            } else if e.kind() == std::io::ErrorKind::NotFound {
                "not_found"
            } else {
                "directory_list_failed"
            };
            let _ = tx.send(json!({
                "type": "file.directory_list_error",
                "requestId": request_id,
                "error": code
            }));
            return;
        }
    };
    // Verify directory handle was not swapped across read_dir open
    if let Ok(after_meta) = fs::symlink_metadata(&real_path) {
        let after_id = extract_source_identity(&after_meta);
        if after_id.device != dir_identity.device || after_id.inode != dir_identity.inode {
            let _ = tx.send(json!({
                "type": "file.directory_list_error",
                "requestId": request_id,
                "error": "forbidden_path"
            }));
            return;
        }
    }
    drop(dir_fd);

    let query = msg.get("query").and_then(|v| v.as_object());
    let filter_text = query
        .and_then(|q| q.get("filter"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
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
    let need_stat = query.is_some() && matches!(sort_key, "modified" | "created" | "size");

    let mut collected = Vec::new();
    let mut partial = false;
    let mut stat_count = 0usize;

    for item in read_dir.flatten() {
        let ft = match item.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
            continue;
        }
        let name = item.file_name().to_string_lossy().to_string();
        if let Some(ref f) = filter_text {
            if !name.to_ascii_lowercase().contains(f) {
                continue;
            }
        }
        let is_dir = ft.is_dir();
        let entry_path = real_path.join(&name);
        let mut size = None;
        let mut mtime_ms = None;
        let mut birthtime_ms = None;
        if need_stat && stat_count < DIRECTORY_QUERY_MAX_STAT_ENTRIES {
            stat_count += 1;
            if let Ok(meta) = item.metadata() {
                if !is_dir {
                    size = Some(meta.len());
                }
                mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64);
                #[cfg(any(target_os = "windows", target_os = "macos"))]
                {
                    birthtime_ms = meta
                        .created()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64);
                }
            }
        } else if need_stat {
            partial = true;
        }

        collected.push(DirEntrySortable {
            hidden: name.starts_with('.'),
            name,
            path: entry_path.to_string_lossy().to_string(),
            is_dir,
            size,
            mtime_ms,
            birthtime_ms,
        });
    }

    collected.sort_by(|a, b| {
        if dirs_first && a.is_dir != b.is_dir {
            return b.is_dir.cmp(&a.is_dir);
        }
        let ord = match sort_key {
            "modified" => a.mtime_ms.cmp(&b.mtime_ms),
            "created" => a.birthtime_ms.cmp(&b.birthtime_ms),
            "size" => a.size.cmp(&b.size),
            "kind" => Path::new(&a.name)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .cmp(
                    &Path::new(&b.name)
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase(),
                ),
            _ => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
        };
        let dir_ord = if sort_desc { ord.reverse() } else { ord };
        dir_ord.then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    let total = collected.len();
    let truncated = total > DIRECTORY_MAX_ENTRIES;
    if truncated {
        collected.truncate(DIRECTORY_MAX_ENTRIES);
    }

    // Populate metadata for returned entries if queried cleanly by name/kind too
    let has_query = query.is_some();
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
    let _ = tx.send(done);
}

async fn handle_macos_open_fda(msg: &Value, tx: &mpsc::UnboundedSender<Value>) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r,
        _ => return,
    };
    #[cfg(not(target_os = "macos"))]
    {
        let _ = tx.send(json!({
            "type": "file.macos_open_full_disk_access_error",
            "requestId": request_id,
            "error": "unsupported_platform"
        }));
    }
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
            .status()
            .await;
        match status {
            Ok(s) if s.success() => {
                let _ = tx.send(json!({
                    "type": "file.macos_open_full_disk_access_done",
                    "requestId": request_id
                }));
            }
            _ => {
                let _ = tx.send(json!({
                    "type": "file.macos_open_full_disk_access_error",
                    "requestId": request_id,
                    "error": "no_active_gui_session"
                }));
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
) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r.to_string(),
        _ => return,
    };
    {
        let mut active = state.active_direct.lock().await;
        if active.len() >= MACHINE_DIRECT_MAX_CONCURRENT || active.contains(&request_id) {
            let _ = tx.send(json!({
                "type": "file.machine_direct.error",
                "requestId": request_id,
                "error": "transfer_failed"
            }));
            return;
        }
        active.insert(request_id.clone());
    }

    let result = execute_machine_direct_receive(state, msg, &request_id).await;
    state.active_direct.lock().await.remove(&request_id);
    match result {
        Ok(attachment) => {
            let _ = tx.send(json!({
                "type": "file.machine_direct.done",
                "requestId": request_id,
                "attachment": attachment
            }));
        }
        Err(err) => {
            let _ = tx.send(json!({
                "type": "file.machine_direct.error",
                "requestId": request_id,
                "error": err
            }));
        }
    }
}

async fn execute_machine_direct_receive(
    state: &FileTransferState,
    msg: &Value,
    request_id: &str,
) -> Result<Value, &'static str> {
    let capability = msg
        .get("capability")
        .and_then(|v| v.as_str())
        .ok_or("transfer_failed")?;
    let candidates = msg
        .get("candidates")
        .and_then(|v| v.as_array())
        .ok_or("transfer_failed")?;
    let raw_name = msg
        .get("sanitizedName")
        .or_else(|| msg.get("originalName"))
        .and_then(|v| v.as_str())
        .unwrap_or("direct.bin");
    let safe_name = sanitize_upload_filename(raw_name)?;

    let mut stream_opt = None;
    for cand in candidates {
        let host = match cand.get("host").and_then(|v| v.as_str()) {
            Some(h) => h,
            None => continue,
        };
        let port = match cand.get("port").and_then(|v| v.as_u64()) {
            Some(p) if (1..=65535).contains(&p) => p as u16,
            _ => continue,
        };
        if let Ok(Ok(s)) = tokio::time::timeout(
            Duration::from_secs(3),
            TcpStream::connect((host, port)),
        )
        .await
        {
            stream_opt = Some(s);
            break;
        }
    }
    let mut stream = stream_opt.ok_or("connect_timeout")?;
    let target_nonce_bytes = generate_random_hex_token(12).map_err(|_| "transfer_failed")?;
    let target_nonce = B64URL.encode(target_nonce_bytes.as_bytes());
    let target_nonce = &target_nonce[..24.min(target_nonce.len())];
    let proof = create_machine_direct_proof(capability, "target", request_id, target_nonce, None, 0)?;

    let hello = serde_json::to_string(&json!({
        "type": "target_hello",
        "requestId": request_id,
        "nonce": target_nonce,
        "proof": proof,
    }))
    .map_err(|_| "transfer_failed")?;
    stream
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .map_err(|_| "transfer_failed")?;

    let mut line_buf = Vec::new();
    let mut b = [0u8; 1];
    loop {
        if stream.read_exact(&mut b).await.is_err() {
            return Err("transfer_failed");
        }
        if b[0] == b'\n' {
            break;
        }
        line_buf.push(b[0]);
        if line_buf.len() > 4096 {
            return Err("transfer_failed");
        }
    }
    let src_hello: Value = serde_json::from_slice(&line_buf).map_err(|_| "transfer_failed")?;
    let source_nonce = src_hello
        .get("nonce")
        .and_then(|v| v.as_str())
        .ok_or("transfer_failed")?;
    let expected_src_proof = create_machine_direct_proof(
        capability,
        "source",
        request_id,
        target_nonce,
        Some(source_nonce),
        0,
    )?;
    if src_hello.get("proof").and_then(|v| v.as_str()) != Some(expected_src_proof.as_str()) {
        return Err("transfer_failed");
    }

    let key = derive_machine_direct_key(capability, target_nonce, source_nonce, request_id)?;
    let attachment_id = format!(
        "dir_{}",
        generate_random_hex_token(12).map_err(|_| "transfer_failed")?
    );
    let upload_root = state.cfg.upload_root_dir();
    let staged_dir = upload_root.join(&attachment_id);
    tokio::fs::create_dir_all(&staged_dir)
        .await
        .map_err(|_| "transfer_failed")?;
    let (staging_ctx, mut out_file) =
        create_staged_file_in_authorized_dir(&staged_dir, &safe_name, Some(&upload_root))?;

    let mut counter: u64 = 0;
    let mut total: u64 = 0;
    loop {
        let mut len_buf = [0u8; 4];
        if stream.read_exact(&mut len_buf).await.is_err() {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            return Err("transfer_failed");
        }
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        if frame_len < 17 || frame_len > 256 * 1024 {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            return Err("transfer_failed");
        }
        let mut cipher = vec![0u8; frame_len];
        if stream.read_exact(&mut cipher).await.is_err() {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            return Err("transfer_failed");
        }
        let plain = decrypt_machine_direct_frame(&key, request_id, counter, &cipher)?;
        counter += 1;
        if plain.is_empty() {
            let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
            return Err("transfer_failed");
        }
        match plain[0] {
            MACHINE_DIRECT_FRAME_DATA => {
                total += (plain.len() - 1) as u64;
                if total > MAX_FILE_SIZE {
                    let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
                    return Err("file_too_large");
                }
                if out_file.write_all(&plain[1..]).await.is_err() {
                    let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
                    return Err("transfer_failed");
                }
            }
            MACHINE_DIRECT_FRAME_FINISH => break,
            _ => {
                let _ = tokio::fs::remove_file(&staging_ctx.part_path).await;
                return Err("transfer_failed");
            }
        }
    }
    let _ = out_file.flush().await;
    drop(out_file);
    let dest_path = commit_staged_file_in_authorized_dir(&staging_ctx, &safe_name, Some(&upload_root))
        .inspect_err(|_| {
            let _ = fs::remove_file(&staging_ctx.part_path);
        })?;
    let final_identity = fs::symlink_metadata(&dest_path)
        .ok()
        .map(|m| extract_source_identity(&m));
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
        identity: final_identity,
    };
    let ref_val = entry.to_attachment_ref();
    state.attachments.lock().await.insert(attachment_id, entry);
    Ok(ref_val)
}

async fn handle_machine_direct_fetch(
    state: &FileTransferState,
    msg: &Value,
    tx: &mpsc::UnboundedSender<Value>,
) {
    let request_id = match msg.get("requestId").and_then(|v| v.as_str()) {
        Some(r) if !r.is_empty() => r.to_string(),
        _ => return,
    };
    {
        let mut active = state.active_direct.lock().await;
        if active.len() >= MACHINE_DIRECT_MAX_CONCURRENT || active.contains(&request_id) {
            let _ = tx.send(json!({
                "type": "file.machine_direct.fetch_error",
                "requestId": request_id,
                "error": "transfer_failed"
            }));
            return;
        }
        active.insert(request_id.clone());
    }

    let attachment_id = msg.get("attachmentId").and_then(|v| v.as_str()).unwrap_or("");
    let capability = msg.get("capability").and_then(|v| v.as_str()).unwrap_or("");
    let candidates = msg.get("candidates").and_then(|v| v.as_array());

    let res: Result<u64, &'static str> = async {
        let (_entry, mut file, identity) = resolve_and_open_download(state, attachment_id).await?;
        let candidates = candidates.ok_or("transfer_failed")?;
        let mut stream_opt = None;
        for cand in candidates {
            let host = match cand.get("host").and_then(|v| v.as_str()) {
                Some(h) => h,
                None => continue,
            };
            let port = match cand.get("port").and_then(|v| v.as_u64()) {
                Some(p) if (1..=65535).contains(&p) => p as u16,
                _ => continue,
            };
            if let Ok(Ok(s)) =
                tokio::time::timeout(Duration::from_secs(3), TcpStream::connect((host, port))).await
            {
                stream_opt = Some(s);
                break;
            }
        }
        let mut stream = stream_opt.ok_or("connect_timeout")?;
        // Receive target_hello first
        let mut line_buf = Vec::new();
        let mut b = [0u8; 1];
        loop {
            if stream.read_exact(&mut b).await.is_err() {
                return Err("transfer_failed");
            }
            if b[0] == b'\n' {
                break;
            }
            line_buf.push(b[0]);
            if line_buf.len() > 4096 {
                return Err("transfer_failed");
            }
        }
        let target_hello: Value = serde_json::from_slice(&line_buf).map_err(|_| "transfer_failed")?;
        let target_nonce = target_hello
            .get("nonce")
            .and_then(|v| v.as_str())
            .ok_or("transfer_failed")?;
        let resume_offset = target_hello
            .get("resumeOffset")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let expected_target_proof = create_machine_direct_proof(
            capability,
            "target",
            &request_id,
            target_nonce,
            None,
            resume_offset,
        )?;
        if target_hello.get("proof").and_then(|v| v.as_str())
            != Some(expected_target_proof.as_str())
        {
            return Err("transfer_failed");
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
        )?;
        let src_hello = serde_json::to_string(&json!({
            "type": "source_hello",
            "requestId": request_id,
            "nonce": source_nonce,
            "proof": src_proof,
        }))
        .map_err(|_| "transfer_failed")?;
        stream
            .write_all(format!("{src_hello}\n").as_bytes())
            .await
            .map_err(|_| "transfer_failed")?;

        let key = derive_machine_direct_key(capability, target_nonce, source_nonce, &request_id)?;
        let start_msg = serde_json::to_vec(&json!({
            "type": "fetch_start",
            "requestId": request_id,
            "size": identity.size,
            "offset": resume_offset,
        }))
        .map_err(|_| "transfer_failed")?;
        let mut start_plain = Vec::with_capacity(1 + start_msg.len());
        start_plain.push(MACHINE_DIRECT_FRAME_START);
        start_plain.extend_from_slice(&start_msg);
        let mut counter = 0u64;
        let frame0 = encrypt_machine_direct_frame(&key, &request_id, counter, &start_plain)?;
        counter += 1;
        stream
            .write_all(&frame0)
            .await
            .map_err(|_| "transfer_failed")?;

        use tokio::io::AsyncSeekExt;
        if resume_offset > 0 {
            file.seek(std::io::SeekFrom::Start(resume_offset))
                .await
                .map_err(|_| "transfer_failed")?;
        }
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).await.map_err(|_| "transfer_failed")?;
            if n == 0 {
                break;
            }
            let mut plain = Vec::with_capacity(1 + n);
            plain.push(MACHINE_DIRECT_FRAME_DATA);
            plain.extend_from_slice(&buf[..n]);
            let frame = encrypt_machine_direct_frame(&key, &request_id, counter, &plain)?;
            counter += 1;
            stream
                .write_all(&frame)
                .await
                .map_err(|_| "transfer_failed")?;
        }
        let finish_frame =
            encrypt_machine_direct_frame(&key, &request_id, counter, &[MACHINE_DIRECT_FRAME_FINISH])?;
        stream
            .write_all(&finish_frame)
            .await
            .map_err(|_| "transfer_failed")?;
        let _ = stream.flush().await;
        Ok(identity.size)
    }
    .await;

    state.active_direct.lock().await.remove(&request_id);
    match res {
        Ok(size) => {
            let _ = tx.send(json!({
                "type": "file.machine_direct.fetch_done",
                "requestId": request_id,
                "size": size
            }));
        }
        Err(err) => {
            let _ = tx.send(json!({
                "type": "file.machine_direct.fetch_error",
                "requestId": request_id,
                "error": err
            }));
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
        handle_directory_list(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-list",
                "path": dir.to_string_lossy(),
                "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } }
            }),
            &tx,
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
}
