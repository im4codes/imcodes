//! macOS filesystem delegation client (`IMCODES-FS-V1`).
//!
//! Mirrors `shared/macos-fs-delegate.ts` + `src/node/macos-fs-delegate-client.ts`.
//! When the root Edge daemon lacks macOS Full Disk Access for a directory, it
//! writes a root-owned request file under `/private/var/run/imcodes-node/fs-delegate/<uid>/<nonce>.req`,
//! runs the signed `aiDesk.to by IM.codes.app` helper (`--aidesk-fs-request <file>`)
//! in the active Aqua user's session, and parses the `IMCODES-FS-V1` stdout answer.
//! The caller (`file_transfer.rs`) MUST still enforce its own path policy on the
//! returned `real_path` before exposing any entries.

#[cfg(any(target_os = "macos", test))]
use rand::RngCore;
#[cfg(any(target_os = "macos", test))]
use std::collections::HashSet;
#[cfg(any(target_os = "macos", test))]
use std::future::Future;
#[cfg(all(unix, any(target_os = "macos", test)))]
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", test))]
use std::pin::Pin;
#[cfg(all(unix, any(target_os = "macos", test)))]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(all(unix, any(target_os = "macos", test)))]
use std::sync::{Mutex, OnceLock};

#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_PROTOCOL_VERSION: u32 = 1;
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_INFO_PLIST_VERSION_KEY: &str = "AideskFsDelegateVersion";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_INFO_PLIST_OPS_KEY: &str = "AideskFsDelegateOps";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_REQUEST_FLAG: &str = "--aidesk-fs-request";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_RUNTIME_ROOT: &str = "/private/var/run/imcodes-node/fs-delegate";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_TRUSTED_CHAIN_START: &str = "/private/var/run/imcodes-node";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_FALLBACK_APP_PATH: &str = "/Applications/aiDesk.to by IM.codes.app";
#[cfg(any(target_os = "macos", test))]
pub const MACOS_FS_DELEGATE_ANSWER_MAGIC: &str = "IMCODES-FS-V1";

#[cfg(any(target_os = "macos", test))]
pub const REQUEST_TTL_MS: u64 = 10_000;
#[cfg(any(target_os = "macos", test))]
pub const RUN_TIMEOUT_MS: u64 = 10_000;
#[cfg(any(target_os = "macos", test))]
pub const MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;
#[cfg(any(target_os = "macos", test))]
pub const MAX_PATH_BYTES: usize = 4_096;
#[cfg(any(target_os = "macos", test))]
pub const MAX_CONCURRENT_RUNS: usize = 2;
#[cfg(any(target_os = "macos", test))]
pub const STALE_REQUEST_MS: u64 = 60_000;

#[cfg(any(target_os = "macos", test))]
pub const REASON_PERMISSION_DENIED: &str = "permission_denied";
#[cfg(any(target_os = "macos", test))]
pub const REASON_PERMISSION_UNKNOWN: &str = "permission_unknown";
#[cfg(any(target_os = "macos", test))]
pub const REASON_NOT_FOUND: &str = "not_found";
#[cfg(any(target_os = "macos", test))]
pub const REASON_NOT_DIRECTORY: &str = "not_directory";
#[cfg(any(target_os = "macos", test))]
pub const REASON_BAD_PATH: &str = "bad_path";
pub const REASON_APP_UNAVAILABLE: &str = "app_unavailable";
#[cfg(any(target_os = "macos", test))]
pub const REASON_APP_TOO_OLD: &str = "app_too_old";
#[cfg(any(target_os = "macos", test))]
pub const REASON_NO_USER_SESSION: &str = "no_user_session";
#[cfg(any(target_os = "macos", test))]
pub const REASON_REQUEST_DIR_UNTRUSTED: &str = "request_dir_untrusted";
#[cfg(any(target_os = "macos", test))]
pub const REASON_SPAWN_FAILED: &str = "spawn_failed";
#[cfg(any(target_os = "macos", test))]
pub const REASON_TIMEOUT: &str = "timeout";
#[cfg(any(target_os = "macos", test))]
pub const REASON_BAD_ANSWER: &str = "bad_answer";
#[cfg(any(target_os = "macos", test))]
pub const REASON_BUSY: &str = "busy";

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosFsDelegateOp {
    List,
    ListMeta,
}

#[cfg(any(target_os = "macos", test))]
impl MacosFsDelegateOp {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::ListMeta => "list_meta",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosFsDelegateEntryKind {
    Dir,
    File,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosFsDelegateEntryMeta {
    pub size: Option<u64>,
    pub mtime_ms: Option<u64>,
    pub birthtime_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosFsDelegateEntry {
    pub name: String,
    pub kind: MacosFsDelegateEntryKind,
    pub meta: Option<MacosFsDelegateEntryMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub enum MacosFsDelegateListResult {
    Ok {
        real_path: String,
        entries: Vec<MacosFsDelegateEntry>,
        truncated: bool,
        has_metadata: bool,
    },
    AppDenied,
    Refused(String),
    Unavailable(String),
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MacosFsDelegateAnswer {
    Ok {
        real_path: String,
        entries: Vec<MacosFsDelegateEntry>,
        truncated: bool,
    },
    Error {
        reason: String,
    },
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosFsDelegateRequest<'a> {
    pub op: MacosFsDelegateOp,
    pub path: &'a str,
    pub nonce: &'a str,
    pub created_ms: u64,
    pub expires_ms: u64,
}

#[cfg(any(target_os = "macos", test))]
pub type BoxDelegateFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

#[cfg(any(target_os = "macos", test))]
pub fn hex_encode_utf8(value: &str) -> String {
    hex::encode(value.as_bytes())
}

#[cfg(any(target_os = "macos", test))]
pub fn hex_decode_utf8(value: &str) -> Option<String> {
    if value.len() % 2 != 0
        || !value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let bytes = hex::decode(value).ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(any(target_os = "macos", test))]
pub fn serialize_request(req: &MacosFsDelegateRequest<'_>) -> String {
    format!(
        "v={MACOS_FS_DELEGATE_PROTOCOL_VERSION}\nop={}\npath_hex={}\ncreated_ms={}\nexpires_ms={}\nnonce={}\n",
        req.op.as_str(),
        hex_encode_utf8(req.path),
        req.created_ms,
        req.expires_ms,
        req.nonce,
    )
}

#[cfg(any(target_os = "macos", test))]
fn is_valid_reason(reason: &str) -> bool {
    !reason.is_empty()
        && reason.len() <= 64
        && reason
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

#[cfg(any(target_os = "macos", test))]
fn parse_meta_token(token: &str) -> Option<Option<u64>> {
    if token == "-" {
        return Some(None);
    }
    if token.is_empty() || token.len() > 16 || !token.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    token.parse::<u64>().ok().map(Some)
}

#[cfg(any(target_os = "macos", test))]
fn parse_entry_line(line: &str) -> Option<MacosFsDelegateEntry> {
    let rest = line.strip_prefix("entry ")?;
    let mut parts = rest.split(' ');
    let kind_tok = parts.next()?;
    let hex_name = parts.next()?;
    if hex_name.is_empty() {
        return None;
    }
    let kind = match kind_tok {
        "d" => MacosFsDelegateEntryKind::Dir,
        "f" => MacosFsDelegateEntryKind::File,
        "o" => MacosFsDelegateEntryKind::Other,
        _ => return None,
    };
    let name = hex_decode_utf8(hex_name)?;
    if name.is_empty() || name.contains('/') || name.contains('\0') {
        return None;
    }
    let meta = match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (None, None, None, None) => None,
        (Some(sz), Some(mt), Some(bt), None) => Some(MacosFsDelegateEntryMeta {
            size: parse_meta_token(sz)?,
            mtime_ms: parse_meta_token(mt)?,
            birthtime_ms: parse_meta_token(bt)?,
        }),
        _ => return None,
    };
    Some(MacosFsDelegateEntry { name, kind, meta })
}

#[cfg(any(target_os = "macos", test))]
fn parse_end_line(line: &str) -> Option<(usize, bool)> {
    let rest = line.strip_prefix("end ")?;
    let (count_tok, trunc_tok) = rest.split_once(' ')?;
    if count_tok.is_empty()
        || count_tok.len() > 9
        || !count_tok.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let count = count_tok.parse::<usize>().ok()?;
    let truncated = match trunc_tok {
        "0" => false,
        "1" => true,
        _ => return None,
    };
    Some((count, truncated))
}

#[cfg(any(target_os = "macos", test))]
pub fn parse_answer(stdout: &str) -> Option<MacosFsDelegateAnswer> {
    let mut lines: Vec<&str> = stdout.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    if lines.first().copied() != Some(MACOS_FS_DELEGATE_ANSWER_MAGIC) {
        return None;
    }
    if lines.len() == 2 {
        if let Some(reason) = lines[1].strip_prefix("error ") {
            return is_valid_reason(reason).then(|| MacosFsDelegateAnswer::Error {
                reason: reason.to_string(),
            });
        }
    }

    let mut real_path: Option<String> = None;
    let mut entries: Vec<MacosFsDelegateEntry> = Vec::new();
    let mut end: Option<(usize, bool)> = None;

    for line in &lines[1..] {
        if end.is_some() {
            return None;
        }
        if let Some(hex_path) = line.strip_prefix("realpath ") {
            if real_path.is_some() {
                return None;
            }
            let decoded = hex_decode_utf8(hex_path)?;
            if decoded.is_empty() {
                return None;
            }
            real_path = Some(decoded);
        } else if line.starts_with("entry ") {
            entries.push(parse_entry_line(line)?);
        } else if line.starts_with("end ") {
            end = Some(parse_end_line(line)?);
        } else {
            return None;
        }
    }

    let real_path = real_path?;
    let (count, truncated) = end?;
    if count != entries.len() {
        return None;
    }
    if let Some(first) = entries.first() {
        let expect_meta = first.meta.is_some();
        if entries.iter().any(|e| e.meta.is_some() != expect_meta) {
            return None;
        }
    }
    Some(MacosFsDelegateAnswer::Ok {
        real_path,
        entries,
        truncated,
    })
}

#[cfg(any(target_os = "macos", test))]
pub fn parse_ops(version: Option<u32>, ops: Option<&str>) -> Vec<MacosFsDelegateOp> {
    let Some(ver) = version else {
        return Vec::new();
    };
    if ver < MACOS_FS_DELEGATE_PROTOCOL_VERSION {
        return Vec::new();
    }
    let Some(ops_str) = ops else {
        return Vec::new();
    };
    let advertised: HashSet<&str> = ops_str.split_whitespace().collect();
    let mut supported = Vec::new();
    if advertised.contains(MacosFsDelegateOp::List.as_str()) {
        supported.push(MacosFsDelegateOp::List);
    }
    if advertised.contains(MacosFsDelegateOp::ListMeta.as_str()) {
        supported.push(MacosFsDelegateOp::ListMeta);
    }
    supported
}

#[cfg(any(target_os = "macos", test))]
fn extract_plist_tag_value(plist: &str, key_name: &str, tag: &str) -> Option<String> {
    let key_needle = format!("<key>{key_name}</key>");
    let start = plist.find(&key_needle)? + key_needle.len();
    let after_key = plist[start..].trim_start();
    let open_tag = format!("<{tag}>");
    let close_tag = format!("</{tag}>");
    let inner_start = after_key.strip_prefix(&open_tag)?;
    let close_idx = inner_start.find(&close_tag)?;
    Some(inner_start[..close_idx].to_string())
}

#[cfg(any(target_os = "macos", test))]
pub fn read_capability_from_info_plist(plist: &str) -> Vec<MacosFsDelegateOp> {
    let version = extract_plist_tag_value(plist, MACOS_FS_DELEGATE_INFO_PLIST_VERSION_KEY, "integer")
        .and_then(|s| {
            (!s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit()))
                .then(|| s.parse::<u32>().ok())
                .flatten()
        });
    let ops = extract_plist_tag_value(plist, MACOS_FS_DELEGATE_INFO_PLIST_OPS_KEY, "string")
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes().all(|b| matches!(b, b'a'..=b'z' | b'_' | b' '))
        });
    parse_ops(version, ops.as_deref())
}

#[cfg(any(target_os = "macos", test))]
fn known_reason_or_bad_answer(reason: &str) -> String {
    match reason {
        "bad_usage"
        | "bad_request_file"
        | "request_dir_untrusted"
        | "request_owner_untrusted"
        | "request_expired"
        | "request_expiry_too_far"
        | "request_created_in_future"
        | "unsupported_version"
        | "unsupported_op"
        | "bad_path"
        | "permission_denied"
        | "permission_unknown"
        | "not_found"
        | "not_directory"
        | "symlink_refused"
        | "changed_during_read"
        | "io_error"
        | "app_unavailable"
        | "app_too_old"
        | "no_user_session"
        | "spawn_failed"
        | "timeout"
        | "bad_answer"
        | "busy"
        | "policy_forbidden" => reason.to_string(),
        _ => REASON_BAD_ANSWER.to_string(),
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegateUserSession {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: String,
    pub temp_dir: String,
}

#[cfg(all(unix, any(target_os = "macos", test)))]
pub struct DelegateTracker {
    active_runs: AtomicUsize,
    in_flight_request_files: Mutex<HashSet<PathBuf>>,
}

#[cfg(all(unix, any(target_os = "macos", test)))]
impl DelegateTracker {
    pub fn new() -> Self {
        Self {
            active_runs: AtomicUsize::new(0),
            in_flight_request_files: Mutex::new(HashSet::new()),
        }
    }

    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<DelegateTracker> = OnceLock::new();
        GLOBAL.get_or_init(DelegateTracker::new)
    }

    fn try_acquire(&self) -> Option<ActiveRunGuard<'_>> {
        loop {
            let current = self.active_runs.load(Ordering::SeqCst);
            if current >= MAX_CONCURRENT_RUNS {
                return None;
            }
            if self
                .active_runs
                .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Some(ActiveRunGuard {
                    tracker: self,
                    request_file: Mutex::new(None),
                });
            }
        }
    }

    fn is_in_flight(&self, path: &Path) -> bool {
        self.in_flight_request_files
            .lock()
            .map(|set| set.contains(path))
            .unwrap_or(true)
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
struct ActiveRunGuard<'a> {
    tracker: &'a DelegateTracker,
    request_file: Mutex<Option<PathBuf>>,
}

#[cfg(all(unix, any(target_os = "macos", test)))]
impl<'a> ActiveRunGuard<'a> {
    fn track_request_file(&self, path: PathBuf) {
        if let Ok(mut set) = self.tracker.in_flight_request_files.lock() {
            set.insert(path.clone());
        }
        if let Ok(mut slot) = self.request_file.lock() {
            *slot = Some(path);
        }
    }

    fn cleanup(&self) {
        let maybe_path = self.request_file.lock().ok().and_then(|mut s| s.take());
        if let Some(path) = maybe_path {
            let _ = std::fs::remove_file(&path);
            if let Ok(mut set) = self.tracker.in_flight_request_files.lock() {
                set.remove(&path);
            }
        }
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
impl Drop for ActiveRunGuard<'_> {
    fn drop(&mut self) {
        self.cleanup();
        self.tracker.active_runs.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
pub struct MacosFsDelegateDeps<'a> {
    pub is_macos: bool,
    pub now_ms: &'a (dyn Fn() -> u64 + Send + Sync),
    pub app_path: Option<&'a Path>,
    pub runtime_root: &'a Path,
    pub trusted_chain_start: &'a Path,
    pub tracker: &'a DelegateTracker,
    pub resolve_user: &'a (dyn Fn() -> BoxDelegateFuture<Result<DelegateUserSession, String>> + Send + Sync),
    pub read_info_plist: &'a (dyn Fn(&Path) -> BoxDelegateFuture<Option<String>> + Send + Sync),
    pub run_app: &'a (dyn Fn(DelegateUserSession, PathBuf, PathBuf) -> BoxDelegateFuture<Result<String, String>> + Send + Sync),
    pub get_uid: &'a (dyn Fn() -> u32 + Send + Sync),
    pub trusted_owner_uid: u32,
    pub random_hex: &'a (dyn Fn(usize) -> String + Send + Sync),
}

#[cfg(any(target_os = "macos", test))]
pub fn default_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(any(target_os = "macos", test))]
pub fn default_random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(all(unix, any(target_os = "macos", test)))]
fn dirs_to_ensure(trusted_chain_start: &Path, runtime_root: &Path, uid: u32) -> Vec<PathBuf> {
    let user_dir = runtime_root.join(uid.to_string());
    if runtime_root != trusted_chain_start && runtime_root.starts_with(trusted_chain_start) {
        let mut chain = Vec::new();
        chain.push(trusted_chain_start.to_path_buf());
        if let Ok(rel) = runtime_root.strip_prefix(trusted_chain_start) {
            let mut cur = trusted_chain_start.to_path_buf();
            for comp in rel.components() {
                cur = cur.join(comp);
                chain.push(cur.clone());
            }
        }
        chain.push(user_dir);
        chain
    } else {
        vec![runtime_root.to_path_buf(), user_dir]
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
pub fn ensure_request_directory(
    trusted_chain_start: &Path,
    runtime_root: &Path,
    uid: u32,
    trusted_owner_uid: u32,
) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;
    let mut chain = dirs_to_ensure(trusted_chain_start, runtime_root, uid);
    for dir in &chain {
        let created = match std::fs::DirBuilder::new().mode(0o755).create(dir) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(_) => return None,
        };
        if created {
            let fd = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(dir)
                .ok()?;
            if unsafe { libc::fchmod(fd.as_raw_fd(), 0o755) } != 0 {
                return None;
            }
        }
        let meta = std::fs::symlink_metadata(dir).ok()?;
        if !meta.file_type().is_dir()
            || meta.file_type().is_symlink()
            || meta.uid() != trusted_owner_uid
            || (meta.mode() & 0o022) != 0
        {
            return None;
        }
    }
    chain.pop()
}

#[cfg(all(unix, any(target_os = "macos", test)))]
pub fn sweep_stale_requests(directory: &Path, now_ms: u64, tracker: &DelegateTracker) {
    let Ok(rd) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("req") {
            continue;
        }
        if tracker.is_in_flight(&path) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        let mtime_ms = mtime
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(now_ms);
        if now_ms.saturating_sub(mtime_ms) > STALE_REQUEST_MS {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(target_os = "macos")]
async fn default_read_info_plist(app_path: &Path) -> Option<String> {
    tokio::fs::read_to_string(app_path.join("Contents").join("Info.plist"))
        .await
        .ok()
}

#[cfg(target_os = "macos")]
async fn default_resolve_user() -> Result<DelegateUserSession, String> {
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    let runner = RealMacosSystemCommandRunner;
    let sess = resolve_macos_aqua_user_session_with(console_uid, &runner).await?;
    Ok(DelegateUserSession {
        name: sess.name,
        uid: sess.uid,
        gid: sess.gid,
        home: sess.home,
        temp_dir: sess.temp_dir,
    })
}

#[cfg(all(unix, any(target_os = "macos", test)))]
struct SecureOutputFiles {
    out_dir: PathBuf,
    stdout_path: PathBuf,
    stderr_path: PathBuf,
    stdout_file: std::fs::File,
}

#[cfg(all(unix, any(target_os = "macos", test)))]
struct TempDirCleanup(PathBuf);

#[cfg(all(unix, any(target_os = "macos", test)))]
impl Drop for TempDirCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(all(unix, any(target_os = "macos", test)))]
fn verify_trusted_root_dir(dir: &Path, trusted_owner_uid: u32) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(dir).map_err(|_| REASON_SPAWN_FAILED.to_string())?;
    if !meta.file_type().is_dir()
        || meta.file_type().is_symlink()
        || meta.uid() != trusted_owner_uid
        || (meta.mode() & 0o022) != 0
    {
        return Err(REASON_REQUEST_DIR_UNTRUSTED.to_string());
    }
    Ok(())
}

#[cfg(all(unix, any(target_os = "macos", test)))]
fn create_secure_output_files(
    trusted_chain_start: &Path,
    out_parent: &Path,
    euid: u32,
    trusted_owner_uid: u32,
    target_uid: u32,
    target_gid: u32,
) -> Result<(SecureOutputFiles, TempDirCleanup), String> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;

    if out_parent != trusted_chain_start && out_parent.starts_with(trusted_chain_start) {
        verify_trusted_root_dir(trusted_chain_start, trusted_owner_uid)?;
        if let Ok(rel) = out_parent.strip_prefix(trusted_chain_start) {
            let mut cur = trusted_chain_start.to_path_buf();
            for comp in rel.components() {
                cur = cur.join(comp);
                verify_trusted_root_dir(&cur, trusted_owner_uid)?;
            }
        }
    } else {
        verify_trusted_root_dir(out_parent, trusted_owner_uid)?;
    }

    let out_dir = out_parent.join(format!("out-{}", default_random_hex(8)));
    std::fs::DirBuilder::new()
        .mode(0o711)
        .create(&out_dir)
        .map_err(|_| REASON_SPAWN_FAILED.to_string())?;
    let cleanup = TempDirCleanup(out_dir.clone());

    let out_dir_fd = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(&out_dir)
        .map_err(|_| REASON_SPAWN_FAILED.to_string())?;
    if unsafe { libc::fchmod(out_dir_fd.as_raw_fd(), 0o711) } != 0 {
        return Err(REASON_SPAWN_FAILED.to_string());
    }
    drop(out_dir_fd);

    let open_regular = |path: &Path, read_back: bool| -> Result<std::fs::File, String> {
        let mut opts = std::fs::OpenOptions::new();
        opts.read(read_back)
            .write(true)
            .create_new(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600);
        let file = opts.open(path).map_err(|_| REASON_SPAWN_FAILED.to_string())?;
        let meta = file.metadata().map_err(|_| REASON_SPAWN_FAILED.to_string())?;
        if !meta.is_file() {
            return Err(REASON_SPAWN_FAILED.to_string());
        }
        if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
            return Err(REASON_SPAWN_FAILED.to_string());
        }
        if euid == 0 {
            if unsafe {
                libc::fchown(
                    file.as_raw_fd(),
                    target_uid as libc::uid_t,
                    target_gid as libc::gid_t,
                )
            } != 0
            {
                return Err(REASON_SPAWN_FAILED.to_string());
            }
        }
        Ok(file)
    };

    let stdout_path = out_dir.join("stdout");
    let stderr_path = out_dir.join("stderr");
    let stdout_file = open_regular(&stdout_path, true)?;
    let _stderr_file = open_regular(&stderr_path, false)?;

    Ok((
        SecureOutputFiles {
            out_dir,
            stdout_path,
            stderr_path,
            stdout_file,
        },
        cleanup,
    ))
}

#[cfg(all(unix, any(target_os = "macos", test)))]
async fn read_bounded_stdout_from_fd(stdout_file: std::fs::File) -> Result<String, String> {
    use std::io::SeekFrom;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let mut file = tokio::fs::File::from_std(stdout_file);
    file.seek(SeekFrom::Start(0))
        .await
        .map_err(|_| REASON_BAD_ANSWER.to_string())?;
    let mut reader = file.take((MAX_STDOUT_BYTES + 1) as u64);
    let mut buf = Vec::new();
    reader
        .read_to_end(&mut buf)
        .await
        .map_err(|_| REASON_BAD_ANSWER.to_string())?;
    if buf.len() > MAX_STDOUT_BYTES {
        return Err(REASON_BAD_ANSWER.to_string());
    }
    String::from_utf8(buf).map_err(|_| REASON_BAD_ANSWER.to_string())
}

#[cfg(all(unix, any(target_os = "macos", test)))]
async fn run_command_with_bounded_stdout_fd(
    mut cmd: tokio::process::Command,
    stdout_file: std::fs::File,
    timeout_ms: u64,
) -> Result<String, String> {
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    tokio::time::timeout(tokio::time::Duration::from_millis(timeout_ms), async move {
        let output = cmd
            .output()
            .await
            .map_err(|_| REASON_SPAWN_FAILED.to_string())?;
        if !output.status.success() {
            return Err(REASON_SPAWN_FAILED.to_string());
        }
        read_bounded_stdout_from_fd(stdout_file).await
    })
    .await
    .map_err(|_| REASON_TIMEOUT.to_string())?
}

#[cfg(all(unix, any(target_os = "macos", test)))]
fn build_delegate_open_command_spec(
    user: &DelegateUserSession,
    canonical_app: &Path,
    req_file: &Path,
    stdout_path: &Path,
    stderr_path: &Path,
    euid: u32,
) -> (String, Vec<std::ffi::OsString>) {
    use std::ffi::OsString;
    let mut args: Vec<OsString> = Vec::new();
    let program = if euid == 0 {
        args.extend([
            OsString::from("asuser"),
            OsString::from(user.uid.to_string()),
            OsString::from("/usr/bin/sudo"),
            OsString::from("-n"),
            OsString::from("-u"),
            OsString::from(&user.name),
            OsString::from("/usr/bin/env"),
            OsString::from(format!("HOME={}", user.home)),
            OsString::from(format!("TMPDIR={}", user.temp_dir)),
            OsString::from("/usr/bin/open"),
        ]);
        "/bin/launchctl".to_string()
    } else {
        "/usr/bin/open".to_string()
    };
    args.extend([
        OsString::from("-W"),
        OsString::from("-n"),
        OsString::from("-g"),
        OsString::from("--stdout"),
        stdout_path.as_os_str().to_os_string(),
        OsString::from("--stderr"),
        stderr_path.as_os_str().to_os_string(),
        OsString::from("--env"),
        OsString::from(format!("HOME={}", user.home)),
        OsString::from("--env"),
        OsString::from(format!("TMPDIR={}", user.temp_dir)),
        canonical_app.as_os_str().to_os_string(),
        OsString::from("--args"),
        OsString::from(MACOS_FS_DELEGATE_REQUEST_FLAG),
        req_file.as_os_str().to_os_string(),
    ]);
    (program, args)
}

#[cfg(target_os = "macos")]
async fn default_run_app(
    user: DelegateUserSession,
    app_path: PathBuf,
    req_file: PathBuf,
) -> Result<String, String> {
    use crate::remote_desktop::ipc::{
        verify_macos_responsible_app_identity_with, RealMacosResponsibleAppVerifier,
    };

    let app_for_verify = app_path.clone();
    let canonical_app = tokio::task::spawn_blocking(move || {
        verify_macos_responsible_app_identity_with(&app_for_verify, &RealMacosResponsibleAppVerifier)
    })
    .await
    .map_err(|_| REASON_SPAWN_FAILED.to_string())?
    .map_err(|_| REASON_APP_UNAVAILABLE.to_string())?;

    let euid = unsafe { libc::geteuid() };
    let (secure, _cleanup) = create_secure_output_files(
        Path::new(MACOS_FS_DELEGATE_TRUSTED_CHAIN_START),
        Path::new(MACOS_FS_DELEGATE_RUNTIME_ROOT),
        euid,
        0,
        user.uid,
        user.gid,
    )?;

    let (program, args) = build_delegate_open_command_spec(
        &user,
        &canonical_app,
        &req_file,
        &secure.stdout_path,
        &secure.stderr_path,
        euid,
    );
    let mut cmd = tokio::process::Command::new(&program);
    cmd.args(&args);

    run_command_with_bounded_stdout_fd(cmd, secure.stdout_file, RUN_TIMEOUT_MS).await
}

#[cfg(all(unix, any(target_os = "macos", test)))]
pub async fn list_directory_with_deps(
    requested_path: &str,
    with_metadata: bool,
    deps: &MacosFsDelegateDeps<'_>,
) -> MacosFsDelegateListResult {
    if !deps.is_macos {
        return MacosFsDelegateListResult::Unavailable(REASON_APP_UNAVAILABLE.to_string());
    }
    if requested_path.len() > MAX_PATH_BYTES
        || !requested_path.starts_with('/')
        || requested_path.contains('\0')
    {
        return MacosFsDelegateListResult::Refused(REASON_BAD_PATH.to_string());
    }

    if (deps.get_uid)() != deps.trusted_owner_uid {
        return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
    }

    let primary = deps
        .app_path
        .unwrap_or_else(|| Path::new(crate::remote_desktop::ipc::MACOS_AIDESK_RESPONSIBLE_APP_PATH));
    let mut app_path = primary.to_path_buf();
    let mut plist = (deps.read_info_plist)(&app_path).await;
    if plist.is_none() && deps.app_path.is_none() {
        let fallback = Path::new(MACOS_FS_DELEGATE_FALLBACK_APP_PATH);
        if let Some(alt) = (deps.read_info_plist)(fallback).await {
            app_path = fallback.to_path_buf();
            plist = Some(alt);
        }
    }
    let Some(plist_text) = plist else {
        return MacosFsDelegateListResult::Unavailable(REASON_APP_UNAVAILABLE.to_string());
    };
    let capability = read_capability_from_info_plist(&plist_text);
    if !capability.contains(&MacosFsDelegateOp::List) {
        return MacosFsDelegateListResult::Unavailable(REASON_APP_TOO_OLD.to_string());
    }
    let op = if with_metadata && capability.contains(&MacosFsDelegateOp::ListMeta) {
        MacosFsDelegateOp::ListMeta
    } else {
        MacosFsDelegateOp::List
    };

    let Some(guard) = deps.tracker.try_acquire() else {
        return MacosFsDelegateListResult::Unavailable(REASON_BUSY.to_string());
    };

    let Ok(user) = (deps.resolve_user)().await else {
        return MacosFsDelegateListResult::Unavailable(REASON_NO_USER_SESSION.to_string());
    };

    let now_ms = (deps.now_ms)();
    let Some(request_dir) = ensure_request_directory(
        deps.trusted_chain_start,
        deps.runtime_root,
        user.uid,
        deps.trusted_owner_uid,
    ) else {
        return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
    };

    sweep_stale_requests(&request_dir, now_ms, deps.tracker);

    let nonce = (deps.random_hex)(16);
    let request_file = request_dir.join(format!("{nonce}.req"));
    guard.track_request_file(request_file.clone());

    let request_body = serialize_request(&MacosFsDelegateRequest {
        op,
        path: requested_path,
        nonce: &nonce,
        created_ms: now_ms,
        expires_ms: now_ms.saturating_add(REQUEST_TTL_MS),
    });

    {
        use std::io::Write;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        use std::os::unix::io::AsRawFd;
        let Ok(mut f) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o644)
            .open(&request_file)
        else {
            return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
        };
        if unsafe { libc::fchmod(f.as_raw_fd(), 0o644) } != 0 {
            return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
        }
        let Ok(req_meta) = f.metadata() else {
            return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
        };
        if !req_meta.is_file()
            || req_meta.uid() != deps.trusted_owner_uid
            || (req_meta.mode() & 0o777) != 0o644
        {
            return MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string());
        }
        if f.write_all(request_body.as_bytes()).is_err() || f.flush().is_err() {
            return MacosFsDelegateListResult::Unavailable(REASON_SPAWN_FAILED.to_string());
        }
    }

    let stdout = match (deps.run_app)(user, app_path, request_file.clone()).await {
        Ok(s) => s,
        Err(err) => {
            let reason = if err == REASON_TIMEOUT
                || err == REASON_APP_UNAVAILABLE
                || err == REASON_BAD_ANSWER
            {
                err
            } else {
                REASON_SPAWN_FAILED.to_string()
            };
            return MacosFsDelegateListResult::Unavailable(reason);
        }
    };

    if stdout.len() > MAX_STDOUT_BYTES {
        return MacosFsDelegateListResult::Unavailable(REASON_BAD_ANSWER.to_string());
    }

    let Some(answer) = parse_answer(&stdout) else {
        return MacosFsDelegateListResult::Unavailable(REASON_BAD_ANSWER.to_string());
    };

    match answer {
        MacosFsDelegateAnswer::Error { reason } => {
            if reason == REASON_PERMISSION_DENIED || reason == REASON_PERMISSION_UNKNOWN {
                MacosFsDelegateListResult::AppDenied
            } else if reason == REASON_NOT_FOUND || reason == REASON_NOT_DIRECTORY {
                MacosFsDelegateListResult::Refused(reason)
            } else {
                MacosFsDelegateListResult::Unavailable(known_reason_or_bad_answer(&reason))
            }
        }
        MacosFsDelegateAnswer::Ok {
            real_path,
            entries,
            truncated,
        } => {
            if op == MacosFsDelegateOp::ListMeta && entries.iter().any(|e| e.meta.is_none()) {
                return MacosFsDelegateListResult::Unavailable(REASON_BAD_ANSWER.to_string());
            }
            if op == MacosFsDelegateOp::List && entries.iter().any(|e| e.meta.is_some()) {
                return MacosFsDelegateListResult::Unavailable(REASON_BAD_ANSWER.to_string());
            }
            MacosFsDelegateListResult::Ok {
                real_path,
                entries,
                truncated,
                has_metadata: op == MacosFsDelegateOp::ListMeta,
            }
        }
    }
}

pub async fn list_directory(requested_path: &str, with_metadata: bool) -> MacosFsDelegateListResult {
    #[cfg(target_os = "macos")]
    {
        let read_plist = |p: &Path| -> BoxDelegateFuture<Option<String>> {
            let owned = p.to_path_buf();
            Box::pin(async move { default_read_info_plist(&owned).await })
        };
        let resolve_user = || -> BoxDelegateFuture<Result<DelegateUserSession, String>> {
            Box::pin(default_resolve_user())
        };
        let run_app = |user: DelegateUserSession,
                       app: PathBuf,
                       req: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            Box::pin(default_run_app(user, app, req))
        };
        let get_uid = || unsafe { libc::geteuid() };
        let deps = MacosFsDelegateDeps {
            is_macos: true,
            now_ms: &default_now_ms,
            app_path: None,
            runtime_root: Path::new(MACOS_FS_DELEGATE_RUNTIME_ROOT),
            trusted_chain_start: Path::new(MACOS_FS_DELEGATE_TRUSTED_CHAIN_START),
            tracker: DelegateTracker::global(),
            resolve_user: &resolve_user,
            read_info_plist: &read_plist,
            run_app: &run_app,
            get_uid: &get_uid,
            trusted_owner_uid: 0,
            random_hex: &default_random_hex,
        };
        list_directory_with_deps(requested_path, with_metadata, &deps).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (requested_path, with_metadata);
        MacosFsDelegateListResult::Unavailable(REASON_APP_UNAVAILABLE.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_list_and_list_meta_answers_and_rejects_malformed_framing() {
        let dir = hex_encode_utf8("/Users/tester/Documents");
        let name_a = hex_encode_utf8("alpha.txt");
        let name_b = hex_encode_utf8("sub");
        let name_c = hex_encode_utf8("sock");

        let plain = format!(
            "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nentry f {name_a}\nentry d {name_b}\nentry o {name_c}\nend 3 0\n"
        );
        assert_eq!(
            parse_answer(&plain),
            Some(MacosFsDelegateAnswer::Ok {
                real_path: "/Users/tester/Documents".to_string(),
                entries: vec![
                    MacosFsDelegateEntry {
                        name: "alpha.txt".to_string(),
                        kind: MacosFsDelegateEntryKind::File,
                        meta: None,
                    },
                    MacosFsDelegateEntry {
                        name: "sub".to_string(),
                        kind: MacosFsDelegateEntryKind::Dir,
                        meta: None,
                    },
                    MacosFsDelegateEntry {
                        name: "sock".to_string(),
                        kind: MacosFsDelegateEntryKind::Other,
                        meta: None,
                    },
                ],
                truncated: false,
            })
        );

        let meta = format!(
            "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nentry f {name_a} 42 1700000000123 -\nentry d {name_b} - - 1700000000000\nend 2 1\n"
        );
        assert_eq!(
            parse_answer(&meta),
            Some(MacosFsDelegateAnswer::Ok {
                real_path: "/Users/tester/Documents".to_string(),
                entries: vec![
                    MacosFsDelegateEntry {
                        name: "alpha.txt".to_string(),
                        kind: MacosFsDelegateEntryKind::File,
                        meta: Some(MacosFsDelegateEntryMeta {
                            size: Some(42),
                            mtime_ms: Some(1_700_000_000_123),
                            birthtime_ms: None,
                        }),
                    },
                    MacosFsDelegateEntry {
                        name: "sub".to_string(),
                        kind: MacosFsDelegateEntryKind::Dir,
                        meta: Some(MacosFsDelegateEntryMeta {
                            size: None,
                            mtime_ms: None,
                            birthtime_ms: Some(1_700_000_000_000),
                        }),
                    },
                ],
                truncated: true,
            })
        );

        // Errors & malformed rejections
        assert_eq!(
            parse_answer(&format!("{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nerror permission_denied\n")),
            Some(MacosFsDelegateAnswer::Error {
                reason: "permission_denied".to_string()
            })
        );
        assert_eq!(parse_answer("WRONG-MAGIC\nerror not_found\n"), None);
        assert_eq!(
            parse_answer(&format!("{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nend 1 0\n")),
            None
        );
        // Mixed metadata/non-metadata entries rejected
        assert_eq!(
            parse_answer(&format!(
                "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nentry f {name_a} 1 2 3\nentry f {name_b}\nend 2 0\n"
            )),
            None
        );
        // Trailing lines after end rejected
        assert_eq!(
            parse_answer(&format!(
                "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nend 0 0\nextra\n"
            )),
            None
        );
        // Path separator in entry name rejected
        let slash_name = hex_encode_utf8("bad/name");
        assert_eq!(
            parse_answer(&format!(
                "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {dir}\nentry f {slash_name}\nend 1 0\n"
            )),
            None
        );
        // Uppercase or invalid hex rejected
        assert_eq!(
            parse_answer(&format!("{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath ABCD\nend 0 0\n")),
            None
        );
    }

    #[test]
    fn info_plist_capability_rejects_missing_old_and_supports_list_or_list_meta() {
        assert_eq!(
            read_capability_from_info_plist("<key>CFBundleIdentifier</key><string>to.aidesk.app</string>"),
            Vec::<MacosFsDelegateOp>::new()
        );
        assert_eq!(
            read_capability_from_info_plist(
                "<key>AideskFsDelegateVersion</key><integer>0</integer><key>AideskFsDelegateOps</key><string>list list_meta</string>"
            ),
            Vec::<MacosFsDelegateOp>::new()
        );
        assert_eq!(
            read_capability_from_info_plist(
                "<key>AideskFsDelegateVersion</key>\n  <integer>1</integer>\n  <key>AideskFsDelegateOps</key>\n  <string>list</string>"
            ),
            vec![MacosFsDelegateOp::List]
        );
        assert_eq!(
            read_capability_from_info_plist(
                "<key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list list_meta unknown_op</string>"
            ),
            vec![MacosFsDelegateOp::List, MacosFsDelegateOp::ListMeta]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn client_enforces_request_dir_security_cleanup_concurrency_and_fallback_semantics() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("imcodes_fsd_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let rt_root = root.join("fs-delegate");
        let app = root.join("aiDesk.app");
        let uid = unsafe { libc::geteuid() };
        let tracker = DelegateTracker::new();

        let make_user = || DelegateUserSession {
            name: "tester".to_string(),
            uid: 501,
            gid: 20,
            home: root.join("home").to_string_lossy().to_string(),
            temp_dir: root.to_string_lossy().to_string(),
        };

        // 1. Valid request writes 0644 file, passes --aidesk-fs-request, cleans up afterwards
        let plist_both = "<key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list list_meta</string>".to_string();
        let req_snapshot: std::sync::Arc<Mutex<Option<(PathBuf, String, u32)>>> =
            std::sync::Arc::new(Mutex::new(None));
        let snap_clone = req_snapshot.clone();
        let dir_hex = hex_encode_utf8("/Users/tester/Documents");
        let file_hex = hex_encode_utf8("doc.txt");

        let resolve_user = || -> BoxDelegateFuture<Result<DelegateUserSession, String>> {
            let u = make_user();
            Box::pin(async move { Ok(u) })
        };
        let read_plist = |_: &Path| -> BoxDelegateFuture<Option<String>> {
            let p = plist_both.clone();
            Box::pin(async move { Some(p) })
        };
        let run_ok = |_u: DelegateUserSession,
                      _a: PathBuf,
                      req: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            let snap = snap_clone.clone();
            let d = dir_hex.clone();
            let f = file_hex.clone();
            Box::pin(async move {
                use std::os::unix::fs::MetadataExt;
                let body = std::fs::read_to_string(&req).unwrap();
                let mode = std::fs::symlink_metadata(&req).unwrap().mode() & 0o777;
                *snap.lock().unwrap() = Some((req.clone(), body, mode));
                Ok(format!(
                    "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {d}\nentry f {f} 10 1000 900\nend 1 0\n"
                ))
            })
        };
        let get_uid = || uid;
        let now_ms = || 1_700_000_000_000;
        let rand_hex = |_: usize| "deadbeef".to_string();
        let deps = MacosFsDelegateDeps {
            is_macos: true,
            now_ms: &now_ms,
            app_path: Some(&app),
            runtime_root: &rt_root,
            trusted_chain_start: &rt_root,
            tracker: &tracker,
            resolve_user: &resolve_user,
            read_info_plist: &read_plist,
            run_app: &run_ok,
            get_uid: &get_uid,
            trusted_owner_uid: uid,
            random_hex: &rand_hex,
        };

        let ok = list_directory_with_deps("/Users/tester/Documents", true, &deps).await;
        match ok {
            MacosFsDelegateListResult::Ok {
                real_path,
                entries,
                has_metadata,
                ..
            } => {
                assert_eq!(real_path, "/Users/tester/Documents");
                assert!(has_metadata);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].name, "doc.txt");
            }
            other => panic!("expected Ok, got {other:?}"),
        }
        let (req_path, body, mode) = req_snapshot.lock().unwrap().take().unwrap();
        assert!(!req_path.exists(), ".req file must be removed after run");
        assert_eq!(mode, 0o644);
        assert!(body.contains("v=1\nop=list_meta\n"));
        assert!(body.contains(&format!("path_hex={dir_hex}\n")));
        assert!(body.contains("nonce=deadbeef\n"));

        // 2. Older app with only `list` downgrades cleanly when `with_metadata=true`
        let plist_list_only =
            "<key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list</string>"
                .to_string();
        let read_plist_old = |_: &Path| -> BoxDelegateFuture<Option<String>> {
            let p = plist_list_only.clone();
            Box::pin(async move { Some(p) })
        };
        let run_plain = |_u: DelegateUserSession,
                         _a: PathBuf,
                         req: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            let d = dir_hex.clone();
            let f = file_hex.clone();
            Box::pin(async move {
                let body = std::fs::read_to_string(&req).unwrap();
                assert!(body.contains("op=list\n"));
                Ok(format!(
                    "{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {d}\nentry f {f}\nend 1 0\n"
                ))
            })
        };
        let deps_old = MacosFsDelegateDeps {
            read_info_plist: &read_plist_old,
            run_app: &run_plain,
            ..deps
        };
        match list_directory_with_deps("/Users/tester/Documents", true, &deps_old).await {
            MacosFsDelegateListResult::Ok { has_metadata, .. } => assert!(!has_metadata),
            other => panic!("expected Ok(has_metadata=false), got {other:?}"),
        }

        // 3. Both permission_denied and permission_unknown map to AppDenied
        for reason in [REASON_PERMISSION_DENIED, REASON_PERMISSION_UNKNOWN] {
            let run_err = move |_: DelegateUserSession,
                                _: PathBuf,
                                _: PathBuf|
                  -> BoxDelegateFuture<Result<String, String>> {
                Box::pin(async move {
                    Ok(format!("{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nerror {reason}\n"))
                })
            };
            let deps_err = MacosFsDelegateDeps {
                is_macos: true,
                now_ms: &now_ms,
                app_path: Some(&app),
                runtime_root: &rt_root,
                trusted_chain_start: &rt_root,
                tracker: &tracker,
                resolve_user: &resolve_user,
                read_info_plist: &read_plist,
                run_app: &run_err,
                get_uid: &get_uid,
                trusted_owner_uid: uid,
                random_hex: &rand_hex,
            };
            assert_eq!(
                list_directory_with_deps("/Users/tester/Documents", false, &deps_err).await,
                MacosFsDelegateListResult::AppDenied
            );
        }

        // 4. Timeout cleans up .req file and returns Unavailable("timeout")
        let rand_timeout = |_: usize| "timeoutreq".to_string();
        let run_timeout = |_: DelegateUserSession,
                           _: PathBuf,
                           _: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            Box::pin(async { Err(REASON_TIMEOUT.to_string()) })
        };
        let deps_timeout = MacosFsDelegateDeps {
            random_hex: &rand_timeout,
            run_app: &run_timeout,
            ..deps
        };
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_timeout).await,
            MacosFsDelegateListResult::Unavailable(REASON_TIMEOUT.to_string())
        );
        assert!(!rt_root.join("501").join("timeoutreq.req").exists());

        // 5. Untrusted request dir (uid mismatch, group-writable, or symlink) aborts without writing .req
        let other_uid = || uid + 1;
        let deps_bad_uid = MacosFsDelegateDeps {
            get_uid: &other_uid,
            ..deps
        };
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_bad_uid).await,
            MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string())
        );

        let writable_dir = rt_root.join("501");
        std::fs::set_permissions(&writable_dir, std::fs::Permissions::from_mode(0o775)).unwrap();
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps).await,
            MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string())
        );
        assert!(!writable_dir.join("deadbeef.req").exists());
        std::fs::set_permissions(&writable_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let sym_root = root.join("sym-fs-delegate");
        std::os::unix::fs::symlink(&rt_root, &sym_root).unwrap();
        let deps_sym = MacosFsDelegateDeps {
            runtime_root: &sym_root,
            trusted_chain_start: &sym_root,
            ..deps
        };
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_sym).await,
            MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string())
        );

        // 6. Stale sweeper removes old .req (>60s) while keeping fresh & active in-flight .req
        let stale_file = writable_dir.join("stale.req");
        let fresh_file = writable_dir.join("fresh.req");
        let active_file = writable_dir.join("active.req");
        std::fs::write(&stale_file, "x").unwrap();
        std::fs::write(&fresh_file, "x").unwrap();
        std::fs::write(&active_file, "x").unwrap();
        let old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(120);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&stale_file)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&active_file)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        {
            let guard = tracker.try_acquire().unwrap();
            guard.track_request_file(active_file.clone());
            sweep_stale_requests(&writable_dir, default_now_ms(), &tracker);
            assert!(!stale_file.exists(), "stale .req must be swept");
            assert!(active_file.exists(), "in-flight .req must NOT be swept");
            assert!(fresh_file.exists(), "fresh .req must not be swept");
        }
        assert!(!active_file.exists());

        // 7. Non-macOS returns Unavailable immediately; relative/oversized paths refused cleanly
        let deps_linux = MacosFsDelegateDeps {
            is_macos: false,
            ..deps
        };
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_linux).await,
            MacosFsDelegateListResult::Unavailable(REASON_APP_UNAVAILABLE.to_string())
        );
        assert_eq!(
            list_directory_with_deps("relative/path", false, &deps).await,
            MacosFsDelegateListResult::Refused(REASON_BAD_PATH.to_string())
        );
        let too_long = format!("/{}", "a".repeat(MAX_PATH_BYTES));
        assert_eq!(
            list_directory_with_deps(&too_long, false, &deps).await,
            MacosFsDelegateListResult::Refused(REASON_BAD_PATH.to_string())
        );

        // 8. Concurrency cap MAX_CONCURRENT_RUNS = 2
        let _g1 = tracker.try_acquire().unwrap();
        let _g2 = tracker.try_acquire().unwrap();
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps).await,
            MacosFsDelegateListResult::Unavailable(REASON_BUSY.to_string())
        );
        drop((_g1, _g2));

        // 9. Oversized stdout rejected as bad_answer
        let run_huge = |_: DelegateUserSession,
                        _: PathBuf,
                        _: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            Box::pin(async { Ok("x".repeat(MAX_STDOUT_BYTES + 1)) })
        };
        let deps_huge = MacosFsDelegateDeps {
            run_app: &run_huge,
            ..deps
        };
        assert_eq!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_huge).await,
            MacosFsDelegateListResult::Unavailable(REASON_BAD_ANSWER.to_string())
        );

        // 10. App bundle discovery falls back to /Applications/aiDesk.to by IM.codes.app when primary is absent
        let saw_app = std::sync::Arc::new(Mutex::new(None::<PathBuf>));
        let saw_app_c = saw_app.clone();
        let read_plist_fb = |p: &Path| -> BoxDelegateFuture<Option<String>> {
            let owned = p.to_path_buf();
            let txt = plist_both.clone();
            Box::pin(async move {
                (owned == Path::new(MACOS_FS_DELEGATE_FALLBACK_APP_PATH)).then_some(txt)
            })
        };
        let run_fb = |_u: DelegateUserSession,
                      app_p: PathBuf,
                      _req: PathBuf|
         -> BoxDelegateFuture<Result<String, String>> {
            let saw = saw_app_c.clone();
            let d = dir_hex.clone();
            Box::pin(async move {
                *saw.lock().unwrap() = Some(app_p);
                Ok(format!("{MACOS_FS_DELEGATE_ANSWER_MAGIC}\nrealpath {d}\nend 0 0\n"))
            })
        };
        let deps_fb = MacosFsDelegateDeps {
            app_path: None,
            read_info_plist: &read_plist_fb,
            run_app: &run_fb,
            ..deps
        };
        assert!(matches!(
            list_directory_with_deps("/Users/tester/Documents", false, &deps_fb).await,
            MacosFsDelegateListResult::Ok { .. }
        ));
        assert_eq!(
            saw_app.lock().unwrap().as_deref(),
            Some(Path::new(MACOS_FS_DELEGATE_FALLBACK_APP_PATH))
        );

        // 11. Responsible LaunchServices invocation spec for root vs non-root
        let sess = make_user();
        let (root_prog, root_args) = build_delegate_open_command_spec(
            &sess,
            Path::new("/Applications/aiDesk.to by IM.codes.app"),
            Path::new("/private/var/run/imcodes-node/fs-delegate/501/abc.req"),
            Path::new("/tmp/out/stdout"),
            Path::new("/tmp/out/stderr"),
            0,
        );
        assert_eq!(root_prog, "/bin/launchctl");
        assert!(root_args.iter().any(|a| a == "asuser"));
        assert!(root_args.iter().any(|a| a == "--aidesk-fs-request"));
        let (user_prog, user_args) = build_delegate_open_command_spec(
            &sess,
            Path::new("/Applications/aiDesk.to by IM.codes.app"),
            Path::new("/private/var/run/imcodes-node/fs-delegate/501/abc.req"),
            Path::new("/tmp/out/stdout"),
            Path::new("/tmp/out/stderr"),
            501,
        );
        assert_eq!(user_prog, "/usr/bin/open");
        assert!(user_args.iter().any(|a| a == "--aidesk-fs-request"));

        // 12. Counterexample (P0 #3): non-root euid matching existing dir owner still refuses before sweeping/writing when trusted_owner_uid=0
        let stale_keep = writable_dir.join("keep_stale.req");
        std::fs::write(&stale_keep, "keep").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&stale_keep)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        let non_root_uid = || 501u32;
        let non_root_nonce = |_: usize| "nonrootreq".to_string();
        let deps_non_root = MacosFsDelegateDeps {
            get_uid: if uid == 0 { &non_root_uid } else { &get_uid },
            trusted_owner_uid: 0,
            random_hex: &non_root_nonce,
            ..deps
        };
        if uid != 0 {
            assert_eq!(
                list_directory_with_deps("/Users/tester/Documents", false, &deps_non_root).await,
                MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string())
            );
            assert!(stale_keep.exists(), "non-root must not sweep existing dir");
            assert!(!writable_dir.join("nonrootreq.req").exists());
        } else {
            // Even when geteuid == 0, mismatched deps.get_uid() != trusted_owner_uid refuses
            assert_eq!(
                list_directory_with_deps("/Users/tester/Documents", false, &deps_non_root).await,
                MacosFsDelegateListResult::Unavailable(REASON_REQUEST_DIR_UNTRUSTED.to_string())
            );
        }

        // 13. Counterexample (P0 #2): secure output files (0711 out_dir + 0600 files + held FD + timeout cleanup)
        {
            use std::os::unix::fs::MetadataExt;
            let out_parent = root.join("trusted_out_parent");
            std::fs::create_dir_all(&out_parent).unwrap();
            std::fs::set_permissions(&out_parent, std::fs::Permissions::from_mode(0o755)).unwrap();
            let (secure, cleanup) =
                create_secure_output_files(&out_parent, &out_parent, uid, uid, 501, 20).unwrap();
            let out_meta = std::fs::symlink_metadata(&secure.out_dir).unwrap();
            assert_eq!(out_meta.mode() & 0o777, 0o711);
            assert_eq!(
                std::fs::symlink_metadata(&secure.stdout_path).unwrap().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::symlink_metadata(&secure.stderr_path).unwrap().mode() & 0o777,
                0o600
            );
            let mut cmd_ok = tokio::process::Command::new("/bin/sh");
            cmd_ok
                .arg("-c")
                .arg("printf 'IMCODES-FS-V1\\nerror not_found\\n' > \"$1\"")
                .arg("sh")
                .arg(&secure.stdout_path);
            let out_str =
                run_command_with_bounded_stdout_fd(cmd_ok, secure.stdout_file, 2_000)
                    .await
                    .unwrap();
            assert_eq!(out_str, "IMCODES-FS-V1\nerror not_found\n");
            let out_dir_saved = secure.out_dir.clone();
            drop(cleanup);
            assert!(!out_dir_saved.exists());

            // Oversized stdout via held FD returns bad_answer
            let (secure_big, _cleanup_big) =
                create_secure_output_files(&out_parent, &out_parent, uid, uid, 501, 20).unwrap();
            {
                use std::io::Write;
                let mut f = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&secure_big.stdout_path)
                    .unwrap();
                f.write_all(&vec![b'a'; MAX_STDOUT_BYTES + 16]).unwrap();
            }
            let cmd_noop = tokio::process::Command::new("/usr/bin/true");
            assert_eq!(
                run_command_with_bounded_stdout_fd(cmd_noop, secure_big.stdout_file, 2_000).await,
                Err(REASON_BAD_ANSWER.to_string())
            );

            // Timeout kills child, cleans up out_dir + .req, and releases concurrency slot
            let out_parent_c = out_parent.clone();
            let run_slow_real = move |_: DelegateUserSession,
                                      _: PathBuf,
                                      _: PathBuf|
                  -> BoxDelegateFuture<Result<String, String>> {
                let op = out_parent_c.clone();
                Box::pin(async move {
                    let (secure_t, _cleanup_t) =
                        create_secure_output_files(&op, &op, uid, uid, 501, 20)?;
                    let mut cmd_sleep = tokio::process::Command::new("/bin/sleep");
                    cmd_sleep.arg("5");
                    run_command_with_bounded_stdout_fd(cmd_sleep, secure_t.stdout_file, 80).await
                })
            };
            let slow_nonce = |_: usize| "slowtimeout".to_string();
            let deps_slow = MacosFsDelegateDeps {
                random_hex: &slow_nonce,
                run_app: &run_slow_real,
                ..deps
            };
            assert_eq!(
                list_directory_with_deps("/Users/tester/Documents", false, &deps_slow).await,
                MacosFsDelegateListResult::Unavailable(REASON_TIMEOUT.to_string())
            );
            assert!(!rt_root.join("501").join("slowtimeout.req").exists());
            let _g1 = tracker.try_acquire().unwrap();
            let _g2 = tracker.try_acquire().unwrap();
            drop((_g1, _g2));

            // Symlinked out_parent rejected
            let sym_out = root.join("sym_out_parent");
            std::os::unix::fs::symlink(&out_parent, &sym_out).unwrap();
            assert_eq!(
                create_secure_output_files(&sym_out, &sym_out, uid, uid, 501, 20).err(),
                Some(REASON_REQUEST_DIR_UNTRUSTED.to_string())
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
