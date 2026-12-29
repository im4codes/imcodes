use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(crate) enum UnlockPlatformState {
    Unlocked,
    Locked,
    Inactive,
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(crate) enum UnlockPerformOutcome {
    Dispatched,
    AlreadyUnlocked,
    NotConfigured,
    WorkerUnsupported,
    NotAttempted(String),
    AttemptedFailed(String),
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) const MACOS_NATIVE_AUTOLOCK_DIR: &str = "/var/db/aidesk-autounlock";
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) const MACOS_NATIVE_LEDGER_VERSION: &str = "aidesk-auto-unlock-ledger-v1";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockAttemptLedger {
    #[serde(default)]
    pub(super) failures: u32,
    #[serde(default)]
    pub(super) first_failure_at_ms: Option<u64>,
    #[serde(default)]
    pub(super) locked_until_ms: Option<u64>,
    #[serde(default)]
    pub(super) synced_native_attempts: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct NativeAutoUnlockLedgerRecord {
    pub(super) attempts: u32,
    pub(super) locked_out_until_ms: u64,
    pub(super) last_nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) enum LedgerLoadOutcome<T> {
    Absent,
    Present(T),
    FailClosed(String),
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn parse_macos_native_ledger_text(text: &str) -> Option<NativeAutoUnlockLedgerRecord> {
    if text.is_empty() {
        return None;
    }
    let fields: Vec<&str> = text.split('\n').collect();
    // Preserve compatibility with C++ `ParseAutoUnlockLedger` (std::getline skips trailing empty field).
    if fields.len() != 4 || fields[0] != MACOS_NATIVE_LEDGER_VERSION || fields[1].is_empty() || fields[2].is_empty() {
        return None;
    }
    let attempts = fields[1].parse::<u32>().ok()?;
    let locked_out_until_ms = fields[2].parse::<u64>().ok()?;
    Some(NativeAutoUnlockLedgerRecord {
        attempts,
        locked_out_until_ms,
        last_nonce: fields[3].to_string(),
    })
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn serialize_macos_native_ledger_text(record: &NativeAutoUnlockLedgerRecord) -> Option<String> {
    if record.last_nonce.contains('\n') || record.last_nonce.contains('\0') {
        return None;
    }
    let nonce = if record.last_nonce.is_empty() {
        "mcp-unlock"
    } else {
        record.last_nonce.as_str()
    };
    Some(format!(
        "{MACOS_NATIVE_LEDGER_VERSION}\n{}\n{}\n{nonce}",
        record.attempts, record.locked_out_until_ms
    ))
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn unlock_attempts_file_path(state_dir: &Path) -> PathBuf {
    state_dir.join(COMPUTER_USE_UNLOCK_ATTEMPTS_FILE)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn load_unlock_attempt_ledger_strict(state_dir: &Path) -> LedgerLoadOutcome<UnlockAttemptLedger> {
    let path = unlock_attempts_file_path(state_dir);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LedgerLoadOutcome::Absent,
        Err(_) => return LedgerLoadOutcome::FailClosed("unlock_ledger_unreadable".to_string()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 8 * 1024 {
        return LedgerLoadOutcome::FailClosed("unlock_ledger_unsafe".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o077) != 0 {
            return LedgerLoadOutcome::FailClosed("unlock_ledger_unsafe".to_string());
        }
    }
    let raw = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return LedgerLoadOutcome::FailClosed("unlock_ledger_unreadable".to_string()),
    };
    match serde_json::from_slice::<UnlockAttemptLedger>(&raw) {
        Ok(ledger) if ledger.failures <= 1_000 && ledger.synced_native_attempts <= 1_000 => {
            LedgerLoadOutcome::Present(ledger)
        }
        _ => LedgerLoadOutcome::FailClosed("unlock_ledger_corrupt".to_string()),
    }
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn inspect_unix_native_ledger_dir(dir: &Path, expected_uid: u32) -> LedgerLoadOutcome<()> {
    use std::os::unix::fs::MetadataExt;
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LedgerLoadOutcome::Absent,
        Err(_) => {
            return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
        }
    };
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != expected_uid
        || (meta.mode() & 0o077) != 0
    {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    }
    LedgerLoadOutcome::Present(())
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn load_macos_native_ledger_strict(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
) -> LedgerLoadOutcome<NativeAutoUnlockLedgerRecord> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;

    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return LedgerLoadOutcome::Absent,
        LedgerLoadOutcome::FailClosed(err) => return LedgerLoadOutcome::FailClosed(err),
        LedgerLoadOutcome::Present(()) => {}
    }

    let path = native_dir.join(format!("ledger-{target_uid}"));
    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    };
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return LedgerLoadOutcome::Absent;
        }
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || st.st_uid != expected_owner_uid
        || (st.st_mode & 0o077) != 0
        || st.st_nlink != 1
        || st.st_size <= 0
        || st.st_size > 4096
    {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    }
    let mut contents = String::new();
    if (&mut file).take(4097).read_to_string(&mut contents).is_err() || contents.len() > 4096 {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    match parse_macos_native_ledger_text(&contents) {
        Some(rec) => LedgerLoadOutcome::Present(rec),
        None => LedgerLoadOutcome::FailClosed("unlock_native_ledger_corrupt".to_string()),
    }
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn save_macos_native_ledger(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
    record: &NativeAutoUnlockLedgerRecord,
) -> Result<bool, String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return Ok(false),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
        LedgerLoadOutcome::Present(()) => {}
    }
    let euid = unsafe { libc::geteuid() };
    if euid != expected_owner_uid {
        return Err("unlock_native_ledger_unprivileged".to_string());
    }
    let body = serialize_macos_native_ledger_text(record)
        .ok_or_else(|| "unlock_native_ledger_encode".to_string())?;
    let path = native_dir.join(format!("ledger-{target_uid}"));
    let tmp_path = native_dir.join(format!(
        "ledger-{target_uid}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW);
        let mut f = opts.open(&tmp_path)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        std::fs::rename(&tmp_path, &path)
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("unlock_native_ledger_write_failed:{e}"));
    }
    Ok(true)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn save_unlock_attempt_ledger(state_dir: &Path, ledger: &UnlockAttemptLedger) -> Result<(), String> {
    use std::io::Write;

    if let Err(e) = std::fs::create_dir_all(state_dir) {
        return Err(format!("unlock_ledger_dir_failed:{e}"));
    }
    let path = unlock_attempts_file_path(state_dir);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("unlock_ledger_unsafe".to_string());
        }
    }
    let tmp_path = state_dir.join(format!(
        "{COMPUTER_USE_UNLOCK_ATTEMPTS_FILE}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let body = serde_json::to_vec(ledger).map_err(|e| format!("unlock_ledger_encode:{e}"))?;
    let write_res = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW);
            let mut f = opts.open(&tmp_path)?;
            f.write_all(&body)?;
            f.sync_all()?;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        #[cfg(not(unix))]
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            let mut f = opts.open(&tmp_path)?;
            f.write_all(&body)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp_path, &path)
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("unlock_ledger_write_failed:{e}"));
    }
    Ok(())
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockLedgerConfig {
    pub(super) native_ledger_dir: Option<PathBuf>,
    pub(super) native_uid: Option<u32>,
    pub(super) native_expected_owner_uid: u32,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
impl UnlockLedgerConfig {
    pub(super) fn platform_default() -> Self {
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::MetadataExt;
            let console_uid = std::fs::metadata("/dev/console")
                .ok()
                .map(|m| m.uid())
                .filter(|&u| u > 0);
            Self {
                native_ledger_dir: Some(PathBuf::from(MACOS_NATIVE_AUTOLOCK_DIR)),
                native_uid: console_uid,
                native_expected_owner_uid: 0,
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            Self {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            }
        }
    }
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct CombinedUnlockAttemptSnapshot {
    pub(super) had_mcp_file: bool,
    pub(super) prev_mcp: UnlockAttemptLedger,
    pub(super) prev_native: Option<NativeAutoUnlockLedgerRecord>,
    pub(super) effective_attempts: u32,
    pub(super) effective_first_failure_ms: Option<u64>,
    pub(super) is_locked_out: bool,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn load_combined_unlock_attempt_snapshot(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    now_ms: u64,
) -> Result<CombinedUnlockAttemptSnapshot, String> {
    let (had_mcp_file, prev_mcp) = match load_unlock_attempt_ledger_strict(state_dir) {
        LedgerLoadOutcome::Absent => (false, UnlockAttemptLedger::default()),
        LedgerLoadOutcome::Present(l) => (true, l),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
    };

    #[cfg(unix)]
    let prev_native = match (&cfg.native_ledger_dir, cfg.native_uid) {
        (Some(dir), Some(uid)) => {
            match load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid) {
                LedgerLoadOutcome::Absent => None,
                LedgerLoadOutcome::Present(rec) => Some(rec),
                LedgerLoadOutcome::FailClosed(err) => return Err(err),
            }
        }
        _ => None,
    };
    #[cfg(not(unix))]
    let prev_native: Option<NativeAutoUnlockLedgerRecord> = {
        let _ = cfg;
        None
    };

    let mcp_locked = prev_mcp.locked_until_ms.is_some_and(|u| now_ms < u);
    let native_locked = prev_native
        .as_ref()
        .is_some_and(|n| n.locked_out_until_ms > now_ms);
    if mcp_locked || native_locked {
        return Ok(CombinedUnlockAttemptSnapshot {
            had_mcp_file,
            prev_mcp,
            prev_native,
            effective_attempts: COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS,
            effective_first_failure_ms: Some(now_ms),
            is_locked_out: true,
        });
    }

    let mcp_expired_window = prev_mcp
        .first_failure_at_ms
        .is_some_and(|first| now_ms.saturating_sub(first) >= COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS);
    let mcp_expired_lock = prev_mcp.locked_until_ms.is_some_and(|u| now_ms >= u);
    let mcp_active = if mcp_expired_window || mcp_expired_lock {
        0
    } else {
        prev_mcp.failures
    };
    let mcp_first = if mcp_expired_window || mcp_expired_lock {
        None
    } else {
        prev_mcp.first_failure_at_ms
    };

    let native_active = prev_native.as_ref().map_or(0, |n| {
        if n.locked_out_until_ms > 0 && n.locked_out_until_ms <= now_ms {
            0
        } else {
            n.attempts
        }
    });
    let native_delta = native_active.saturating_sub(prev_mcp.synced_native_attempts);
    let effective_attempts = mcp_active.saturating_add(native_delta).max(native_active);

    Ok(CombinedUnlockAttemptSnapshot {
        had_mcp_file,
        prev_mcp,
        prev_native,
        effective_attempts,
        effective_first_failure_ms: mcp_first,
        is_locked_out: effective_attempts >= COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS,
    })
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn remove_macos_native_ledger_if_present(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
) -> Result<(), String> {
    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return Ok(()),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
        LedgerLoadOutcome::Present(()) => {}
    }
    let euid = unsafe { libc::geteuid() };
    if euid != expected_owner_uid {
        return Err("unlock_native_ledger_unprivileged".to_string());
    }
    let path = native_dir.join(format!("ledger-{target_uid}"));
    match std::fs::symlink_metadata(&path) {
        Ok(m) => {
            if m.file_type().is_symlink() || !m.is_file() {
                return Err("unlock_native_ledger_unsafe".to_string());
            }
            std::fs::remove_file(&path)
                .map_err(|e| format!("unlock_native_ledger_remove_failed:{e}"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("unlock_native_ledger_remove_failed:{e}")),
    }
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockAttemptReceipt {
    pub(super) snap: CombinedUnlockAttemptSnapshot,
    pub(super) native_written: bool,
    pub(super) written_native_attempts: u32,
    pub(super) written_native_nonce: String,
    pub(super) mcp_written: bool,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn restore_native_ledger_from_parts(
    cfg: &UnlockLedgerConfig,
    prev_native: &Option<NativeAutoUnlockLedgerRecord>,
    written_attempts: u32,
    written_nonce: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        match load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid) {
            LedgerLoadOutcome::Present(current) => {
                // Avoid clobbering concurrent updates from another writer (e.g. native SecurityAgent).
                if current.attempts != written_attempts || current.last_nonce != written_nonce {
                    return Ok(());
                }
            }
            LedgerLoadOutcome::Absent => return Ok(()),
            LedgerLoadOutcome::FailClosed(err) => return Err(err),
        }
        match prev_native {
            Some(prev_nat) => {
                save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, prev_nat)?;
            }
            None => {
                remove_macos_native_ledger_if_present(dir, uid, cfg.native_expected_owner_uid)?;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (cfg, prev_native, written_attempts, written_nonce);
    Ok(())
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn persist_recorded_unlock_attempt(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    snap: &CombinedUnlockAttemptSnapshot,
    now_ms: u64,
) -> Result<UnlockAttemptReceipt, String> {
    let next_attempts = snap.effective_attempts.saturating_add(1);
    let next_locked_until = if next_attempts >= COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS {
        Some(now_ms.saturating_add(COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS))
    } else {
        None
    };
    let written_nonce = snap
        .prev_native
        .as_ref()
        .map(|n| n.last_nonce.clone())
        .unwrap_or_else(|| "mcp-unlock".to_string());
    #[cfg(unix)]
    let native_written = if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        let next_native = NativeAutoUnlockLedgerRecord {
            attempts: next_attempts,
            locked_out_until_ms: next_locked_until.unwrap_or(0),
            last_nonce: written_nonce.clone(),
        };
        save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, &next_native)?
    } else {
        false
    };
    #[cfg(not(unix))]
    let native_written = {
        let _ = cfg;
        false
    };

    let next_mcp = UnlockAttemptLedger {
        failures: next_attempts,
        first_failure_at_ms: Some(snap.effective_first_failure_ms.unwrap_or(now_ms)),
        locked_until_ms: next_locked_until,
        synced_native_attempts: if native_written { next_attempts } else { 0 },
    };
    if let Err(mcp_err) = save_unlock_attempt_ledger(state_dir, &next_mcp) {
        if native_written {
            if let Err(comp_err) = restore_native_ledger_from_parts(
                cfg,
                &snap.prev_native,
                next_attempts,
                &written_nonce,
            ) {
                return Err(format!("{mcp_err};rollback_failed:{comp_err}"));
            }
        }
        return Err(mcp_err);
    }
    Ok(UnlockAttemptReceipt {
        snap: snap.clone(),
        native_written,
        written_native_attempts: next_attempts,
        written_native_nonce: written_nonce,
        mcp_written: true,
    })
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn restore_unlock_attempt_snapshot(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    receipt: &UnlockAttemptReceipt,
) -> Result<(), String> {
    let mut errs: Vec<String> = Vec::new();
    if receipt.mcp_written {
        let res = if receipt.snap.had_mcp_file {
            save_unlock_attempt_ledger(state_dir, &receipt.snap.prev_mcp)
        } else {
            let p = unlock_attempts_file_path(state_dir);
            match std::fs::symlink_metadata(&p) {
                Ok(m) if m.file_type().is_symlink() || !m.is_file() => {
                    Err("unlock_ledger_unsafe".to_string())
                }
                Ok(_) => std::fs::remove_file(&p)
                    .map_err(|e| format!("unlock_ledger_remove_failed:{e}")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("unlock_ledger_remove_failed:{e}")),
            }
        };
        if let Err(e) = res {
            errs.push(e);
        }
    }
    if receipt.native_written {
        if let Err(e) = restore_native_ledger_from_parts(
            cfg,
            &receipt.snap.prev_native,
            receipt.written_native_attempts,
            &receipt.written_native_nonce,
        ) {
            errs.push(e);
        }
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(format!("unlock_ledger_rollback_failed:{}", errs.join(";")))
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn clear_unlock_attempt_ledger(state_dir: &Path, cfg: &UnlockLedgerConfig) {
    let path = unlock_attempts_file_path(state_dir);
    let _ = std::fs::remove_file(path);
    #[cfg(unix)]
    if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        if let LedgerLoadOutcome::Present(prev_nat) =
            load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid)
        {
            let reset = NativeAutoUnlockLedgerRecord {
                attempts: 0,
                locked_out_until_ms: 0,
                last_nonce: prev_nat.last_nonce,
            };
            let _ = save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, &reset);
        }
    }
    #[cfg(not(unix))]
    let _ = cfg;
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn parse_macos_readiness_unlock_state(stdout: &str) -> UnlockPlatformState {
    let Ok(val) = serde_json::from_str::<Value>(stdout) else {
        return UnlockPlatformState::Unavailable("auto_unlock_readiness_invalid".to_string());
    };
    let state = val
        .get("sessionState")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if state == "active_unlocked" {
        return UnlockPlatformState::Unlocked;
    }
    if state == "inactive" || state.is_empty() {
        return UnlockPlatformState::Inactive;
    }
    if val.get("accessibility").and_then(|v| v.as_bool()) == Some(false) {
        return UnlockPlatformState::Unavailable(
            "auto_unlock_accessibility_unavailable".to_string(),
        );
    }
    UnlockPlatformState::Locked
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn unlock_success_payload(unlocked: bool, already_unlocked: bool) -> ComputerUseResultPayload {
    let text = json!({
        "ok": true,
        "unlocked": unlocked,
        "alreadyUnlocked": already_unlocked,
    })
    .to_string();
    ComputerUseResultPayload::success(vec![json!({ "type": "text", "text": text })], false)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockProbeResult {
    pub(super) state: UnlockPlatformState,
    pub(super) reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockConfigResult {
    pub(super) configured: Result<bool, String>,
    pub(super) reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) struct UnlockPerformResult {
    pub(super) outcome: UnlockPerformOutcome,
    pub(super) reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg(test)]
pub(crate) trait TestUnlockBackend: Send + Sync {
    fn probe_state<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>;
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        let fut = self.probe_state(deadline, cancel_rx);
        Box::pin(async move {
            UnlockProbeResult {
                state: fut.await,
                reaper: None,
            }
        })
    }
    fn is_configured<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>;
    fn is_locked_sync(&self) -> Option<bool> {
        None
    }
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        let fut = self.is_configured(deadline, cancel_rx);
        Box::pin(async move {
            UnlockConfigResult {
                configured: fut.await,
                reaper: None,
            }
        })
    }
    fn perform_unlock<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>;
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        let fut = self.perform_unlock(deadline, cancel_rx);
        Box::pin(async move {
            UnlockPerformResult {
                outcome: fut.await,
                reaper: None,
            }
        })
    }
    fn now_ms(&self) -> u64 {
        now_unix_ms()
    }
    fn now_instant(&self) -> Instant {
        Instant::now()
    }
    fn poll_interval(&self) -> Duration {
        Duration::from_millis(10)
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        UnlockLedgerConfig {
            native_ledger_dir: None,
            native_uid: None,
            native_expected_owner_uid: 0,
        }
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) trait UnlockBackend: Send + Sync {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>>;
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>>;
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>>;
    fn now_ms(&self) -> u64 {
        now_unix_ms()
    }
    fn now_instant(&self) -> Instant {
        Instant::now()
    }
    fn poll_interval(&self) -> Duration {
        Duration::from_millis(COMPUTER_USE_UNLOCK_POLL_INTERVAL_MS)
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        UnlockLedgerConfig::platform_default()
    }
}

#[cfg(test)]
pub(super) struct TestUnlockBackendAdapter(pub(super) Arc<dyn TestUnlockBackend>);

#[cfg(test)]
impl UnlockBackend for TestUnlockBackendAdapter {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        self.0.probe_state_tracked(deadline, cancel_rx)
    }
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        self.0.is_configured_tracked(deadline, cancel_rx)
    }
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        self.0.perform_unlock_tracked(deadline, cancel_rx)
    }
    fn now_ms(&self) -> u64 {
        self.0.now_ms()
    }
    fn now_instant(&self) -> Instant {
        self.0.now_instant()
    }
    fn poll_interval(&self) -> Duration {
        self.0.poll_interval()
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        self.0.ledger_config()
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub(super) fn resolve_verified_rd_worker_exe(state_dir: &Path) -> Result<PathBuf, String> {
    let feature_enabled = crate::remote_desktop::is_remote_desktop_feature_enabled();
    let override_exe = std::env::var("IMCODES_REMOTE_DESKTOP_WORKER_EXE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    crate::remote_desktop::artifact::verify_worker_executable_for_launch(
        state_dir,
        feature_enabled,
        override_exe.as_deref(),
    )
    .map_err(|_| "unlock_worker_unavailable".to_string())
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn map_windows_config_run_to_result(
    run: crate::remote_desktop::windows_session::WindowsUnlockRunResult,
) -> UnlockConfigResult {
    use crate::remote_desktop::windows_session::WindowsUnlockRunOutcome;
    let configured = match run.outcome {
        WindowsUnlockRunOutcome::Exited(0) => Ok(true),
        WindowsUnlockRunOutcome::Exited(22) => Ok(false),
        WindowsUnlockRunOutcome::Exited(2) => Err("unlock_worker_unsupported".to_string()),
        WindowsUnlockRunOutcome::Exited(_) => Err("unlock_state_check_failed".to_string()),
        WindowsUnlockRunOutcome::NotLaunched(r) | WindowsUnlockRunOutcome::FailedAfterLaunch(r) => {
            Err(r)
        }
        WindowsUnlockRunOutcome::CancelledAfterLaunch => Err("authority_revoked".to_string()),
        WindowsUnlockRunOutcome::TimedOutAfterLaunch => Err("unlock_timeout".to_string()),
    };
    UnlockConfigResult {
        configured,
        reaper: run.reaper,
    }
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn map_windows_perform_run_to_result(
    run: crate::remote_desktop::windows_session::WindowsUnlockRunResult,
) -> UnlockPerformResult {
    use crate::remote_desktop::windows_session::WindowsUnlockRunOutcome;
    let outcome = match run.outcome {
        WindowsUnlockRunOutcome::Exited(0) => UnlockPerformOutcome::Dispatched,
        WindowsUnlockRunOutcome::Exited(20) => UnlockPerformOutcome::AlreadyUnlocked,
        WindowsUnlockRunOutcome::Exited(22) => UnlockPerformOutcome::NotConfigured,
        WindowsUnlockRunOutcome::Exited(2) => UnlockPerformOutcome::WorkerUnsupported,
        WindowsUnlockRunOutcome::Exited(18) => {
            UnlockPerformOutcome::NotAttempted("unlock_requires_system_service".to_string())
        }
        WindowsUnlockRunOutcome::Exited(24) => {
            UnlockPerformOutcome::NotAttempted("unlock_signin_desktop_unavailable".to_string())
        }
        WindowsUnlockRunOutcome::Exited(_) => {
            UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())
        }
        WindowsUnlockRunOutcome::NotLaunched(r) => UnlockPerformOutcome::NotAttempted(r),
        WindowsUnlockRunOutcome::FailedAfterLaunch(e) => UnlockPerformOutcome::AttemptedFailed(e),
        WindowsUnlockRunOutcome::CancelledAfterLaunch => {
            UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
        }
        WindowsUnlockRunOutcome::TimedOutAfterLaunch => {
            UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
        }
    };
    UnlockPerformResult {
        outcome,
        reaper: run.reaper,
    }
}

#[cfg(target_os = "windows")]
pub(super) struct WindowsUnlockBackend {
    pub(super) worker_exe: PathBuf,
}

#[cfg(target_os = "windows")]
impl UnlockBackend for WindowsUnlockBackend {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        Box::pin(async move {
            let mut fut = tokio::task::spawn_blocking(
                crate::remote_desktop::windows_session::query_console_session_locked,
            );
            let await_or_handoff = |handle: tokio::task::JoinHandle<Result<Option<bool>, String>>| async move {
                let mut h = handle;
                match tokio::time::timeout(Duration::from_secs(3), &mut h).await {
                    Ok(_) => None,
                    Err(_) => Some(tokio::spawn(async move {
                        let _ = h.await;
                    })),
                }
            };
            tokio::select! {
                _ = wait_cancel_changed(cancel_rx) => UnlockProbeResult {
                    state: UnlockPlatformState::Unavailable("authority_revoked".to_string()),
                    reaper: await_or_handoff(fut).await,
                },
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => UnlockProbeResult {
                    state: UnlockPlatformState::Unavailable("unlock_timeout".to_string()),
                    reaper: await_or_handoff(fut).await,
                },
                res = &mut fut => UnlockProbeResult {
                    state: match res {
                        Ok(Ok(Some(false))) => UnlockPlatformState::Unlocked,
                        Ok(Ok(Some(true))) | Ok(Ok(None)) => UnlockPlatformState::Locked,
                        Ok(Err(e)) => UnlockPlatformState::Unavailable(e),
                        Err(_) => UnlockPlatformState::Unavailable("unlock_probe_failed".to_string()),
                    },
                    reaper: None,
                },
            }
        })
    }

    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        Box::pin(async move {
            let probe_deadline = deadline.min(Instant::now() + Duration::from_secs(5));
            let run = crate::remote_desktop::windows_session::run_windows_unlock_worker_flag(
                &self.worker_exe,
                "--unlock-secret-state",
                probe_deadline,
                cancel_rx,
            )
            .await;
            map_windows_config_run_to_result(run)
        })
    }

    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        Box::pin(async move {
            let run = crate::remote_desktop::windows_session::run_windows_unlock_worker_flag(
                &self.worker_exe,
                "--perform-auto-unlock",
                deadline,
                cancel_rx,
            )
            .await;
            map_windows_perform_run_to_result(run)
        })
    }
}

#[cfg(target_os = "macos")]
pub(super) struct MacosUnlockBackend {
    pub(super) worker_exe: PathBuf,
    pub(super) unlock_dir: PathBuf,
}

#[cfg(target_os = "macos")]
impl UnlockBackend for MacosUnlockBackend {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        use crate::remote_desktop::ipc::UnixOneShotError;
        Box::pin(async move {
            let probe_deadline = deadline.min(Instant::now() + Duration::from_secs(5));
            let run = crate::remote_desktop::ipc::run_macos_worker_one_shot(
                &self.worker_exe,
                "--imcodes-readiness-v1",
                None,
                probe_deadline,
                cancel_rx,
            )
            .await;
            let state = match run.output {
                Ok(out) => {
                    if out.status_code == 64 {
                        UnlockPlatformState::Unavailable("unlock_worker_unsupported".to_string())
                    } else if out.status_code != 0 && out.stdout.is_empty() {
                        UnlockPlatformState::Unavailable("unlock_readiness_failed".to_string())
                    } else {
                        parse_macos_readiness_unlock_state(&out.stdout)
                    }
                }
                Err(UnixOneShotError::NotLaunched(e)) | Err(UnixOneShotError::FailedAfterLaunch(e)) => {
                    UnlockPlatformState::Unavailable(e)
                }
                Err(UnixOneShotError::CancelledAfterLaunch) => {
                    UnlockPlatformState::Unavailable("authority_revoked".to_string())
                }
                Err(UnixOneShotError::TimedOutAfterLaunch) => {
                    UnlockPlatformState::Unavailable("unlock_timeout".to_string())
                }
            };
            UnlockProbeResult {
                state,
                reaper: run.reaper,
            }
        })
    }

    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        Box::pin(async move {
            if cancel_rx.has_changed().unwrap_or(false) {
                return UnlockConfigResult {
                    configured: Err("authority_revoked".to_string()),
                    reaper: None,
                };
            }
            if Instant::now() >= deadline {
                return UnlockConfigResult {
                    configured: Err("unlock_timeout".to_string()),
                    reaper: None,
                };
            }
            UnlockConfigResult {
                configured: Ok(crate::remote_desktop::ipc::read_macos_unlock_secret(&self.unlock_dir, false).0),
                reaper: None,
            }
        })
    }

    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        use crate::remote_desktop::ipc::UnixOneShotError;
        Box::pin(async move {
            if cancel_rx.has_changed().unwrap_or(false) {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotAttempted("authority_revoked".to_string()),
                    reaper: None,
                };
            }
            if Instant::now() >= deadline {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()),
                    reaper: None,
                };
            }
            let Some(secret_bytes) =
                crate::remote_desktop::ipc::read_macos_unlock_secret_bytes(&self.unlock_dir)
            else {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotConfigured,
                    reaper: None,
                };
            };
            let run = crate::remote_desktop::ipc::run_macos_worker_one_shot(
                &self.worker_exe,
                "--imcodes-perform-auto-unlock-v1",
                Some(secret_bytes),
                deadline,
                cancel_rx,
            )
            .await;
            let outcome = match run.output {
                Ok(out) => match out.status_code {
                    0 => UnlockPerformOutcome::Dispatched,
                    20 => UnlockPerformOutcome::AlreadyUnlocked,
                    64 => UnlockPerformOutcome::WorkerUnsupported,
                    65 => UnlockPerformOutcome::NotConfigured,
                    69 => {
                        if out
                            .stderr
                            .contains("macos_sign_in_unlock_accessibility_unavailable")
                        {
                            UnlockPerformOutcome::NotAttempted(
                                "auto_unlock_accessibility_unavailable".to_string(),
                            )
                        } else if out.stderr.contains("macos_sign_in_unlock_session_inactive") {
                            UnlockPerformOutcome::NotAttempted(
                                "auto_unlock_session_inactive".to_string(),
                            )
                        } else {
                            UnlockPerformOutcome::NotAttempted("unlock_worker_unavailable".to_string())
                        }
                    }
                    _ => UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string()),
                },
                Err(UnixOneShotError::NotLaunched(e)) => UnlockPerformOutcome::NotAttempted(e),
                Err(UnixOneShotError::CancelledAfterLaunch) => {
                    UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
                }
                Err(UnixOneShotError::TimedOutAfterLaunch) => {
                    UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
                }
                Err(UnixOneShotError::FailedAfterLaunch(e)) => {
                    UnlockPerformOutcome::AttemptedFailed(e)
                }
            };
            UnlockPerformResult {
                outcome,
                reaper: run.reaper,
            }
        })
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) fn handoff_unlock_reapers_to_guard(
    mut guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    reapers: Vec<tokio::task::JoinHandle<()>>,
) {
    if reapers.is_empty() {
        return;
    }
    if let Some(held) = guard.take() {
        tokio::spawn(async move {
            let _keep_locked = held;
            for handle in reapers {
                let _ = handle.await;
            }
        });
    }
}

pub(crate) type UnlockPrePerformHook = Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), &'static str>> + Send>>
        + Send
        + Sync,
>;

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) async fn execute_unlock_screen_flow(
    state_dir: &Path,
    backend: &dyn UnlockBackend,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    guard: tokio::sync::OwnedMutexGuard<()>,
) -> ComputerUseResultPayload {
    execute_unlock_screen_flow_with_hook(state_dir, backend, deadline, cancel_rx, guard, None).await
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
pub(super) async fn execute_unlock_screen_flow_with_hook(
    state_dir: &Path,
    backend: &dyn UnlockBackend,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    guard: tokio::sync::OwnedMutexGuard<()>,
    pre_perform: Option<UnlockPrePerformHook>,
) -> ComputerUseResultPayload {
    struct UnlockFlowCleanup {
        guard: Option<tokio::sync::OwnedMutexGuard<()>>,
        reapers: Vec<tokio::task::JoinHandle<()>>,
    }
    impl Drop for UnlockFlowCleanup {
        fn drop(&mut self) {
            let reapers = std::mem::take(&mut self.reapers);
            handoff_unlock_reapers_to_guard(self.guard.take(), reapers);
        }
    }
    let mut cleanup = UnlockFlowCleanup {
        guard: Some(guard),
        reapers: Vec::new(),
    };

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }

    let initial_probe = backend.probe_state_tracked(deadline, cancel_rx).await;
    if let Some(r) = initial_probe.reaper {
        cleanup.reapers.push(r);
    }
    match initial_probe.state {
        UnlockPlatformState::Unlocked => {
            if backend.now_instant() > deadline {
                return ComputerUseResultPayload::failure("unlock_timeout", true);
            }
            return unlock_success_payload(false, true);
        }
        UnlockPlatformState::Inactive => {
            return ComputerUseResultPayload::failure("auto_unlock_session_inactive", false);
        }
        UnlockPlatformState::Unavailable(err) => {
            return ComputerUseResultPayload::failure(err.clone(), err.contains("timeout"));
        }
        UnlockPlatformState::Locked => {}
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }

    let now_ms = backend.now_ms();
    let ledger_cfg = backend.ledger_config();
    let prev_snap = match load_combined_unlock_attempt_snapshot(state_dir, &ledger_cfg, now_ms) {
        Ok(s) => s,
        Err(err) => return ComputerUseResultPayload::failure(err, false),
    };
    if prev_snap.is_locked_out {
        return ComputerUseResultPayload::failure("unlock_rate_limited", false);
    }

    let cfg_check = backend.is_configured_tracked(deadline, cancel_rx).await;
    if let Some(r) = cfg_check.reaper {
        cleanup.reapers.push(r);
    }
    match cfg_check.configured {
        Ok(true) => {}
        Ok(false) => {
            return ComputerUseResultPayload::failure("auto_unlock_not_configured", false);
        }
        Err(err) => return ComputerUseResultPayload::failure(err.clone(), err.contains("timeout")),
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }
    if let Some(ref hook) = pre_perform {
        if let Err(code) = hook().await {
            return ComputerUseResultPayload::failure(code, false);
        }
    }

    let receipt = match persist_recorded_unlock_attempt(state_dir, &ledger_cfg, &prev_snap, now_ms) {
        Ok(r) => r,
        Err(err) => return ComputerUseResultPayload::failure(err, false),
    };

    let perform_res = backend.perform_unlock_tracked(deadline, cancel_rx).await;
    if let Some(r) = perform_res.reaper {
        cleanup.reapers.push(r);
    }

    match perform_res.outcome {
        UnlockPerformOutcome::AlreadyUnlocked => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(err, false);
            }
            unlock_success_payload(false, true)
        }
        UnlockPerformOutcome::NotConfigured => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("auto_unlock_not_configured:{err}"), false);
            }
            ComputerUseResultPayload::failure("auto_unlock_not_configured", false)
        }
        UnlockPerformOutcome::WorkerUnsupported => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("unlock_worker_unsupported:{err}"), false);
            }
            ComputerUseResultPayload::failure("unlock_worker_unsupported", false)
        }
        UnlockPerformOutcome::NotAttempted(err) => {
            let timed_out = err.contains("timeout");
            if let Err(rb_err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("{err}:{rb_err}"), timed_out);
            }
            ComputerUseResultPayload::failure(err, timed_out)
        }
        UnlockPerformOutcome::AttemptedFailed(err) => {
            let timed_out = err.contains("timeout");
            ComputerUseResultPayload::failure(err, timed_out)
        }
        UnlockPerformOutcome::Dispatched => {
            let poll_limit =
                backend.now_instant() + Duration::from_millis(COMPUTER_USE_UNLOCK_POLL_MAX_MS);
            let poll_deadline = if deadline < poll_limit {
                deadline
            } else {
                poll_limit
            };
            let poll_step = backend.poll_interval();
            loop {
                if cancel_rx.has_changed().unwrap_or(false) {
                    return ComputerUseResultPayload::failure("authority_revoked", false);
                }
                let now_check = backend.now_instant();
                if now_check >= poll_deadline {
                    return ComputerUseResultPayload::failure(
                        "unlock_verification_failed",
                        now_check >= deadline,
                    );
                }
                let poll_probe = backend.probe_state_tracked(poll_deadline, cancel_rx).await;
                if let Some(r) = poll_probe.reaper {
                    cleanup.reapers.push(r);
                }
                match poll_probe.state {
                    UnlockPlatformState::Unlocked => {
                        let completed_at = backend.now_instant();
                        if completed_at > poll_deadline {
                            return ComputerUseResultPayload::failure(
                                "unlock_verification_failed",
                                completed_at >= deadline,
                            );
                        }
                        clear_unlock_attempt_ledger(state_dir, &ledger_cfg);
                        return unlock_success_payload(true, false);
                    }
                    UnlockPlatformState::Inactive => {
                        return ComputerUseResultPayload::failure(
                            "auto_unlock_session_inactive",
                            false,
                        );
                    }
                    UnlockPlatformState::Unavailable(err) => {
                        let timed_out = err.contains("timeout");
                        return ComputerUseResultPayload::failure(err, timed_out);
                    }
                    UnlockPlatformState::Locked => {}
                }
                let now_after = backend.now_instant();
                if now_after >= poll_deadline {
                    return ComputerUseResultPayload::failure(
                        "unlock_verification_failed",
                        now_after >= deadline,
                    );
                }
                let sleep_for = poll_deadline.saturating_duration_since(now_after).min(poll_step);
                tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        return ComputerUseResultPayload::failure("authority_revoked", false);
                    }
                    _ = tokio::time::sleep(sleep_for) => {}
                }
            }
        }
    }
}

