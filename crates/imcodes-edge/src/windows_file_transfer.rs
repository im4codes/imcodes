//! Windows file-transfer handle safety, canonical path normalization, and `LocalSystem`
//! per-SID `%ProgramData%\imcodes-node-uploads\<userSid>` isolation.

use std::path::{Path, PathBuf};

pub const WINDOWS_UPLOADS_PARTITION_NAME: &str = "imcodes-node-uploads";
pub const WINDOWS_SYSTEM_SID: &str = "S-1-5-18";
pub const WINDOWS_ADMINISTRATORS_SID: &str = "S-1-5-32-544";

/// `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE` (`0x0012_00A9`), matching `icacls` `(OI)(CI)RX`.
pub const WINDOWS_USER_READ_EXECUTE: u32 = 0x0012_00a9;
/// `STANDARD_RIGHTS_ALL | SPECIFIC_RIGHTS_ALL` (`0x001F_01FF`), matching `icacls` `F`.
pub const WINDOWS_REQUIRED_FULL_CONTROL: u32 = 0x001f_01ff;
pub const WINDOWS_GENERIC_READ: u32 = 0x8000_0000;
pub const WINDOWS_GENERIC_EXECUTE: u32 = 0x2000_0000;
pub const WINDOWS_GENERIC_ALL: u32 = 0x1000_0000;

/// Access mask bits that allow writing, creating, appending, deleting, or mutating ACLs.
pub const WINDOWS_UNSAFE_WRITE_MASK: u32 = 0x0002
    | 0x0004
    | 0x0010
    | 0x0040
    | 0x0100
    | 0x0001_0000
    | 0x0004_0000
    | 0x0008_0000
    | 0x1000_0000
    | 0x4000_0000;

pub const ACE_FLAG_OBJECT_INHERIT: u8 = 0x01;
pub const ACE_FLAG_CONTAINER_INHERIT: u8 = 0x02;
pub const ACE_FLAG_INHERIT_ONLY: u8 = 0x08;
pub const ACE_FLAG_INHERITED: u8 = 0x10;

pub const WINDOWS_FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
pub const WINDOWS_FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
pub const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsAclAce {
    pub sid: String,
    pub is_deny: bool,
    pub access_mask: u32,
    pub flags: u8,
}

/// Validates and canonicalizes a Windows user SID (`S-1-5-21-...` or `S-1-12-1-...`).
pub fn normalize_windows_user_sid(sid: &str) -> Option<String> {
    let trimmed = sid.trim();
    if trimmed.is_empty() {
        return None;
    }
    let rest = trimmed
        .strip_prefix("S-")
        .or_else(|| trimmed.strip_prefix("s-"))?;
    let parts: Vec<&str> = rest.split('-').collect();
    // Domain / local user: 1-5-21-<sub...> ; Entra / AzureAD user: 1-12-1-<sub...>
    let tail = match parts.as_slice() {
        ["1", "5", "21", tail @ ..] if !tail.is_empty() => tail,
        ["1", "12", "1", tail @ ..] if !tail.is_empty() => tail,
        _ => return None,
    };
    if tail
        .iter()
        .any(|seg| seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some(format!("S-{rest}"))
}

pub fn is_valid_windows_user_sid(sid: &str) -> bool {
    normalize_windows_user_sid(sid).is_some()
}

/// Returns `true` when an external path carries a Win32 device or extended-length namespace
/// prefix (`\\?\`, `\\.\`, `\??\`) which must be rejected from untrusted callers.
pub fn has_windows_device_or_extended_prefix(raw: &str) -> bool {
    let norm = raw.replace('/', r"\");
    norm.starts_with(r"\\?\") || norm.starts_with(r"\\.\") || norm.starts_with(r"\??\")
}

/// Strips Win32 extended-length prefixes (`\\?\` and `\\?\UNC\`) safely on UTF-8 boundaries.
pub fn strip_windows_extended_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if let Some(prefix) = rest.get(..4) {
            if prefix.eq_ignore_ascii_case(r"UNC\") {
                return format!(r"\\{}", &rest[4..]);
            }
        }
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return rest.to_string();
        }
    }
    raw.to_string()
}

/// Normalizes a Windows path string for case-insensitive, slash-insensitive prefix comparison.
pub fn normalize_windows_compare_str(raw: &str) -> String {
    let stripped = strip_windows_extended_prefix(raw).replace('/', r"\");
    let trimmed = stripped.trim_end_matches('\\');
    if trimmed.is_empty() {
        stripped.to_ascii_lowercase()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

/// Returns `true` when `IMCODES_HOME` points to a non-default isolated state directory so test
/// or isolated daemons never read/write `%ProgramData%\imcodes-node-uploads`.
pub fn is_isolated_windows_home_override(
    imcodes_home: Option<&str>,
    program_data: Option<&str>,
    local_app_data: Option<&str>,
) -> bool {
    let Some(home_raw) = imcodes_home.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let norm_home = normalize_windows_compare_str(home_raw);
    let pd = program_data
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(r"C:\ProgramData");
    let pd_norm = normalize_windows_compare_str(pd);
    let mut standard_roots = vec![
        format!(r"{pd_norm}\imcodes-node"),
        format!(r"{pd_norm}\imcodes\node"),
        format!(r"{pd_norm}\im.codes\node"),
    ];
    if let Some(lad) = local_app_data.map(str::trim).filter(|s| !s.is_empty()) {
        let lad_norm = normalize_windows_compare_str(lad);
        standard_roots.push(format!(r"{lad_norm}\imcodes\node"));
        standard_roots.push(format!(r"{lad_norm}\imcodes-node"));
        standard_roots.push(format!(r"{lad_norm}\im.codes\node"));
    }
    !standard_roots.iter().any(|root| root == &norm_home)
}

pub fn resolve_windows_program_data_uploads_root(
    program_data: Option<&str>,
    system_drive: Option<&str>,
) -> PathBuf {
    let base_raw = program_data
        .map(str::trim)
        .filter(|s| {
            let b = s.as_bytes();
            (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
                || s.starts_with(r"\\")
        })
        .map(|s| strip_windows_extended_prefix(s).replace('/', r"\"))
        .unwrap_or_else(|| {
            let drive = system_drive
                .map(str::trim)
                .filter(|d| d.len() == 2 && d.as_bytes()[0].is_ascii_alphabetic() && d.as_bytes()[1] == b':')
                .unwrap_or("C:");
            format!(r"{drive}\ProgramData")
        });
    let trimmed = base_raw.trim_end_matches('\\');
    PathBuf::from(format!(r"{trimmed}\{WINDOWS_UPLOADS_PARTITION_NAME}"))
}

/// Splits a Windows absolute drive path into `[drive_root, seg1, seg1\seg2, ...]` for
/// segment-by-segment reparse-point verification.
pub fn split_windows_drive_ancestors(raw: &str) -> Result<Vec<String>, &'static str> {
    let clean = strip_windows_extended_prefix(raw).replace('/', r"\");
    let bytes = clean.as_bytes();
    let (root, tail_str) = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
    {
        (format!("{}:\\", bytes[0] as char), &clean[3..])
    } else if let Some(unc_rest) = clean.strip_prefix(r"\\") {
        let mut parts = unc_rest.splitn(3, '\\').filter(|s| !s.is_empty());
        let server = parts.next().ok_or("invalid_path")?;
        let share = parts.next().ok_or("invalid_path")?;
        let tail = parts.next().unwrap_or("");
        (format!(r"\\{server}\{share}"), tail)
    } else {
        return Err("invalid_path");
    };

    let mut out = vec![root.clone()];
    let mut cur = root;
    for seg in tail_str.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("invalid_path");
        }
        if !cur.ends_with('\\') {
            cur.push('\\');
        }
        cur.push_str(seg);
        out.push(cur.clone());
    }
    Ok(out)
}

pub fn build_windows_partition_root_sddl() -> String {
    format!("O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
}

/// Protected non-inherited DACL for privileged-only directories (`SYSTEM` + `Administrators`).
/// Omits `O:SY` so elevated Administrators can create directories without `SeRestorePrivilege`
/// while handle ACL inspection strictly enforces owner in `{S-1-5-18, S-1-5-32-544}`.
pub fn build_windows_privileged_only_dir_sddl() -> &'static str {
    "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
}

/// Protected non-inherited DACL for privileged-only files (`SYSTEM` + `Administrators`).
pub fn build_windows_privileged_only_file_sddl() -> &'static str {
    "D:P(A;;FA;;;SY)(A;;FA;;;BA)"
}

pub fn build_windows_user_upload_dir_sddl(user_sid: &str) -> Result<String, &'static str> {
    let sid = normalize_windows_user_sid(user_sid).ok_or("invalid_user_sid")?;
    Ok(format!(
        "O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001200a9;;;{sid})"
    ))
}

pub fn build_windows_published_file_sddl(user_sid: &str) -> Result<String, &'static str> {
    let sid = normalize_windows_user_sid(user_sid).ok_or("invalid_user_sid")?;
    Ok(format!(
        "O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x001200a9;;;{sid})"
    ))
}

fn is_privileged_sid(sid: &str) -> bool {
    let t = sid.trim();
    t.eq_ignore_ascii_case(WINDOWS_SYSTEM_SID)
        || t.eq_ignore_ascii_case(WINDOWS_ADMINISTRATORS_SID)
}

fn has_full_control(mask: u32) -> bool {
    (mask & WINDOWS_REQUIRED_FULL_CONTROL) == WINDOWS_REQUIRED_FULL_CONTROL
        || (mask & WINDOWS_GENERIC_ALL) != 0
}

fn has_read_execute(mask: u32) -> bool {
    (mask & WINDOWS_USER_READ_EXECUTE) == WINDOWS_USER_READ_EXECUTE
        || ((mask & WINDOWS_GENERIC_READ) != 0 && (mask & WINDOWS_GENERIC_EXECUTE) != 0)
        || (mask & WINDOWS_GENERIC_ALL) != 0
}

/// Evaluates whether a Windows Security Descriptor matches our protected upload isolation contract:
/// - Protected non-inherited DACL (`SE_DACL_PRESENT | SE_DACL_PROTECTED`, zero `INHERITED_ACE`)
/// - Owner is `S-1-5-18` or `S-1-5-32-544`
/// - Zero deny ACEs
/// - Only `S-1-5-18`, `S-1-5-32-544`, and optional `required_rx_user_sid` present
/// - `S-1-5-18` & `S-1-5-32-544` hold effective FullControl
/// - Optional `required_rx_user_sid` holds effective Read+Execute with ZERO write/delete/ACL bits
pub fn evaluate_windows_acl_report(
    owner_sid: Option<&str>,
    dacl_present: bool,
    dacl_protected: bool,
    aces: &[WindowsAclAce],
    required_rx_user_sid: Option<&str>,
    is_directory: bool,
) -> Result<(), &'static str> {
    let expected_user_sid = match required_rx_user_sid {
        Some(raw) => Some(normalize_windows_user_sid(raw).ok_or("invalid_user_sid")?),
        None => None,
    };
    if !dacl_present || !dacl_protected {
        return Err("dacl_inheritance_enabled");
    }
    if aces.iter().any(|a| (a.flags & ACE_FLAG_INHERITED) != 0) {
        return Err("inherited_ace_present");
    }
    let Some(owner) = owner_sid.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("missing_owner");
    };
    if !is_privileged_sid(owner) {
        return Err("unauthorized_owner");
    }
    if aces.iter().any(|a| a.is_deny) {
        return Err("deny_ace_present");
    }

    for ace in aces {
        let sid = ace.sid.trim();
        let allowed_sid = is_privileged_sid(sid)
            || expected_user_sid
                .as_deref()
                .is_some_and(|u| sid.eq_ignore_ascii_case(u));
        if !allowed_sid {
            return Err("unexpected_principal");
        }
    }

    for req in [WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID] {
        let effective_mask = aces
            .iter()
            .filter(|a| a.sid.trim().eq_ignore_ascii_case(req) && (a.flags & ACE_FLAG_INHERIT_ONLY) == 0)
            .fold(0u32, |acc, a| acc | a.access_mask);
        if !has_full_control(effective_mask) {
            return Err("missing_privileged_full_control");
        }
        if is_directory {
            let has_oi_ci = aces.iter().any(|a| {
                a.sid.trim().eq_ignore_ascii_case(req)
                    && (a.flags & (ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT))
                        == (ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT)
            });
            if !has_oi_ci {
                return Err("missing_inheritance_flags");
            }
        }
    }

    if let Some(ref user_sid) = expected_user_sid {
        let mut effective_rx_mask = 0u32;
        let mut saw_oi_ci = false;
        for ace in aces {
            if !ace.sid.trim().eq_ignore_ascii_case(user_sid) {
                continue;
            }
            if (ace.access_mask & WINDOWS_UNSAFE_WRITE_MASK) != 0 {
                return Err("excessive_user_write_rights");
            }
            if (ace.flags & ACE_FLAG_INHERIT_ONLY) == 0 {
                effective_rx_mask |= ace.access_mask;
            }
            if (ace.flags & (ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT))
                == (ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT)
            {
                saw_oi_ci = true;
            }
        }
        if !has_read_execute(effective_rx_mask) {
            return Err("missing_user_read_execute");
        }
        if is_directory && !saw_oi_ci {
            return Err("missing_user_inheritance_flags");
        }
    }

    Ok(())
}

pub fn is_windows_hidden_entry(name: &str, attrs: u32) -> bool {
    name.starts_with('.') || (attrs & WINDOWS_FILE_ATTRIBUTE_HIDDEN) != 0
}

pub fn is_windows_same_or_inside(root: &str, candidate: &str) -> bool {
    let r = normalize_windows_compare_str(root);
    let c = normalize_windows_compare_str(candidate);
    if c == r {
        return true;
    }
    c.starts_with(&format!(r"{r}\"))
}

pub fn is_windows_canonical_path_allowed(real_path: &str, home: Option<&str>) -> bool {
    let Some(home) = home.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let norm_home = normalize_windows_compare_str(home);
    for denied in [".ssh", ".gnupg", ".pki"] {
        let denied_path = format!(r"{norm_home}\{denied}");
        if is_windows_same_or_inside(&denied_path, real_path) {
            return false;
        }
    }
    true
}

pub fn is_windows_service_state_dir(
    state_dir: &Path,
    program_data: Option<&str>,
    system_drive: Option<&str>,
) -> bool {
    let pd = program_data
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| strip_windows_extended_prefix(s).replace('/', r"\"))
        .unwrap_or_else(|| {
            let drive = system_drive
                .map(str::trim)
                .filter(|d| {
                    d.len() == 2 && d.as_bytes()[0].is_ascii_alphabetic() && d.as_bytes()[1] == b':'
                })
                .unwrap_or("C:");
            format!(r"{drive}\ProgramData")
        });
    let pd_norm = normalize_windows_compare_str(&pd);
    let state_norm = normalize_windows_compare_str(&state_dir.to_string_lossy());
    [
        format!(r"{pd_norm}\im.codes\node"),
        format!(r"{pd_norm}\imcodes-node"),
        format!(r"{pd_norm}\imcodes\node"),
    ]
    .iter()
    .any(|svc| svc == &state_norm)
}

/// Computes the Windows default upload root plan cleanly without OS side effects so both Linux
/// and Windows unit tests can assert `LocalSystem` isolation and `IMCODES_HOME` override rules.
pub fn plan_effective_upload_root_windows(
    is_system: bool,
    isolated_override: bool,
    imcodes_home: Option<&str>,
    service_state_dir: &Path,
    service_upload_root: &Path,
    program_data: Option<&str>,
    system_drive: Option<&str>,
    target_sid: Option<&str>,
) -> (PathBuf, Option<String>, Option<PathBuf>, bool) {
    if isolated_override {
        if is_windows_service_state_dir(service_state_dir, program_data, system_drive) {
            if let Some(trimmed) = imcodes_home.map(str::trim).filter(|s| !s.is_empty()) {
                let clean = trimmed.trim_end_matches(['\\', '/']);
                return (PathBuf::from(format!(r"{clean}\uploads")), None, None, false);
            }
        }
        return (service_upload_root.to_path_buf(), None, None, false);
    }
    if !is_system {
        return (service_upload_root.to_path_buf(), None, None, false);
    }
    if let Some(norm_sid) = target_sid.and_then(normalize_windows_user_sid) {
        let partition = resolve_windows_program_data_uploads_root(program_data, system_drive);
        let user_root = PathBuf::from(format!(r"{}\{norm_sid}", partition.to_string_lossy()));
        return (
            user_root,
            Some(norm_sid),
            Some(service_upload_root.to_path_buf()),
            false,
        );
    }
    (service_upload_root.to_path_buf(), None, None, true)
}

pub(crate) fn win_filetime_parts_to_unix_ms(high: u32, low: u32) -> u64 {
    const WINDOWS_TICK_OFFSET: u64 = 116_444_736_000_000_000;
    let ticks = ((high as u64) << 32) | (low as u64);
    ticks.saturating_sub(WINDOWS_TICK_OFFSET) / 10_000
}

#[derive(Clone, Debug)]
pub(crate) struct WinFindEntryInput {
    pub(crate) name: String,
    pub(crate) dw_file_attributes: u32,
    pub(crate) file_size_high: u32,
    pub(crate) file_size_low: u32,
    pub(crate) write_time_high: u32,
    pub(crate) write_time_low: u32,
    pub(crate) creation_time_high: u32,
    pub(crate) creation_time_low: u32,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn collect_single_win_find_entry(
    name: String,
    dw_file_attributes: u32,
    file_size_high: u32,
    file_size_low: u32,
    write_time_high: u32,
    write_time_low: u32,
    creation_time_high: u32,
    creation_time_low: u32,
    filter_terms: &[String],
    meta_mode: crate::file_transfer::DirectoryMetadataMode,
    stat_count: &mut usize,
    total_matched: &mut usize,
    partial: &mut bool,
) -> Option<crate::file_transfer::RawFdDirEntry> {
    if name == "." || name == ".." {
        return None;
    }
    if (dw_file_attributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return None;
    }
    if !crate::file_transfer::file_browser_name_matches(&name, filter_terms) {
        return None;
    }
    *total_matched += 1;
    let is_dir = (dw_file_attributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) != 0;
    let mut size = None;
    let mut mtime_ms = None;
    let mut birthtime_ms = None;

    let collect_meta = match meta_mode {
        crate::file_transfer::DirectoryMetadataMode::None => false,
        crate::file_transfer::DirectoryMetadataMode::PostTruncateOrAll => true,
        crate::file_transfer::DirectoryMetadataMode::PreSortCapped => {
            if *stat_count < crate::file_transfer::DIRECTORY_QUERY_MAX_STAT_ENTRIES {
                *stat_count += 1;
                true
            } else {
                // Match Node `buildQueriedDirectoryListing`: exclude excess entries from
                // metadata-sorted candidates so un-statted directories never displace files.
                *partial = true;
                return None;
            }
        }
    };

    if collect_meta {
        if !is_dir {
            size = Some(((file_size_high as u64) << 32) | (file_size_low as u64));
        }
        mtime_ms = Some(win_filetime_parts_to_unix_ms(write_time_high, write_time_low));
        let birth_ticks = ((creation_time_high as u64) << 32) | (creation_time_low as u64);
        if birth_ticks > 0 {
            let birth = win_filetime_parts_to_unix_ms(creation_time_high, creation_time_low);
            if birth > 0 {
                birthtime_ms = Some(birth);
            }
        }
    }

    Some(crate::file_transfer::RawFdDirEntry {
        name,
        is_dir,
        size,
        mtime_ms,
        birthtime_ms,
    })
}

pub(crate) fn build_win_dir_entries_from_find_data(
    records: impl IntoIterator<Item = WinFindEntryInput>,
    filter_terms: &[String],
    meta_mode: crate::file_transfer::DirectoryMetadataMode,
) -> (Vec<crate::file_transfer::RawFdDirEntry>, usize, bool) {
    let mut entries = Vec::new();
    let mut partial = false;
    let mut stat_count = 0usize;
    let mut total_matched = 0usize;
    for rec in records {
        if let Some(entry) = collect_single_win_find_entry(
            rec.name,
            rec.dw_file_attributes,
            rec.file_size_high,
            rec.file_size_low,
            rec.write_time_high,
            rec.write_time_low,
            rec.creation_time_high,
            rec.creation_time_low,
            filter_terms,
            meta_mode,
            &mut stat_count,
            &mut total_matched,
            &mut partial,
        ) {
            entries.push(entry);
        }
    }
    (entries, total_matched, partial)
}

#[cfg(windows)]
pub mod win32 {
    use super::*;
    use crate::file_transfer::{DirOpenError, RawFdDirEntry, SourceIdentity};
    use std::ffi::c_void;
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
    use std::ptr;

    type BOOL = i32;
    type DWORD = u32;
    type HANDLE = *mut c_void;
    type HLOCAL = *mut c_void;
    type LPVOID = *mut c_void;
    type LPWSTR = *mut u16;
    type LPCWSTR = *const u16;

    const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
    const INVALID_FILE_ATTRIBUTES: DWORD = u32::MAX;

    const GENERIC_READ: DWORD = 0x8000_0000;
    const GENERIC_WRITE: DWORD = 0x4000_0000;
    const FILE_LIST_DIRECTORY: DWORD = 0x0001;
    const FILE_READ_ATTRIBUTES: DWORD = 0x0080;
    const DELETE_ACCESS: DWORD = 0x0001_0000;
    const READ_CONTROL: DWORD = 0x0002_0000;

    const FILE_SHARE_READ: DWORD = 0x0000_0001;
    const FILE_SHARE_WRITE: DWORD = 0x0000_0002;
    const FILE_SHARE_DELETE: DWORD = 0x0000_0004;
    const FILE_SHARE_DIR_LOCK: DWORD = FILE_SHARE_READ | FILE_SHARE_WRITE;
    const FILE_SHARE_ALL: DWORD = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    const CREATE_NEW: DWORD = 1;
    const OPEN_EXISTING: DWORD = 3;

    const FILE_ATTRIBUTE_NORMAL: DWORD = 0x0000_0080;
    const FILE_FLAG_OPEN_REPARSE_POINT: DWORD = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: DWORD = 0x0200_0000;

    const VOLUME_NAME_DOS: DWORD = 0x0;
    const FILE_DISPOSITION_INFO_CLASS: i32 = 4;
    const FILE_ATTRIBUTE_TAG_INFO_CLASS: i32 = 9;

    const MOVEFILE_REPLACE_EXISTING: DWORD = 0x1;
    const MOVEFILE_WRITE_THROUGH: DWORD = 0x8;

    const ERROR_FILE_NOT_FOUND: DWORD = 2;
    const ERROR_PATH_NOT_FOUND: DWORD = 3;
    const ERROR_ACCESS_DENIED: DWORD = 5;
    const ERROR_NO_MORE_FILES: DWORD = 18;
    const ERROR_SHARING_VIOLATION: DWORD = 32;
    const ERROR_FILE_EXISTS: DWORD = 80;
    const ERROR_ALREADY_EXISTS: DWORD = 183;
    const ERROR_DIRECTORY: DWORD = 267;

    const DRIVE_UNKNOWN: u32 = 0;
    const DRIVE_NO_ROOT_DIR: u32 = 1;

    const SDDL_REVISION_1: DWORD = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const OWNER_SECURITY_INFORMATION: u32 = 0x0000_0001;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const SE_DACL_PRESENT: u16 = 0x0004;
    const SE_DACL_PROTECTED: u16 = 0x1000;
    const ACL_SIZE_INFORMATION_CLASS: u32 = 2;
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ACCESS_DENIED_ACE_TYPE: u8 = 1;

    #[repr(C)]
    #[allow(non_snake_case)]
    #[derive(Clone, Copy)]
    struct FILETIME {
        dwLowDateTime: DWORD,
        dwHighDateTime: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct BY_HANDLE_FILE_INFORMATION {
        dwFileAttributes: DWORD,
        ftCreationTime: FILETIME,
        ftLastAccessTime: FILETIME,
        ftLastWriteTime: FILETIME,
        dwVolumeSerialNumber: DWORD,
        nFileSizeHigh: DWORD,
        nFileSizeLow: DWORD,
        nNumberOfLinks: DWORD,
        nFileIndexHigh: DWORD,
        nFileIndexLow: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct FILE_ATTRIBUTE_TAG_INFO {
        FileAttributes: DWORD,
        ReparseTag: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct FILE_DISPOSITION_INFO {
        DeleteFile: u8,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct SECURITY_ATTRIBUTES {
        nLength: DWORD,
        lpSecurityDescriptor: LPVOID,
        bInheritHandle: BOOL,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WIN32_FIND_DATAW {
        dwFileAttributes: DWORD,
        ftCreationTime: FILETIME,
        ftLastAccessTime: FILETIME,
        ftLastWriteTime: FILETIME,
        nFileSizeHigh: DWORD,
        nFileSizeLow: DWORD,
        dwReserved0: DWORD,
        dwReserved1: DWORD,
        cFileName: [u16; 260],
        cAlternateFileName: [u16; 14],
    }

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

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            lpFileName: LPCWSTR,
            dwDesiredAccess: DWORD,
            dwShareMode: DWORD,
            lpSecurityAttributes: *const c_void,
            dwCreationDisposition: DWORD,
            dwFlagsAndAttributes: DWORD,
            hTemplateFile: HANDLE,
        ) -> HANDLE;
        fn CreateDirectoryW(
            lpPathName: LPCWSTR,
            lpSecurityAttributes: *const SECURITY_ATTRIBUTES,
        ) -> BOOL;
        fn RemoveDirectoryW(lpPathName: LPCWSTR) -> BOOL;
        fn DeleteFileW(lpFileName: LPCWSTR) -> BOOL;
        fn MoveFileExW(
            lpExistingFileName: LPCWSTR,
            lpNewFileName: LPCWSTR,
            dwFlags: DWORD,
        ) -> BOOL;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
        fn GetLastError() -> DWORD;
        fn LocalFree(hMem: HLOCAL) -> HLOCAL;
        fn GetFileAttributesW(lpFileName: LPCWSTR) -> DWORD;
        fn GetFileInformationByHandle(
            hFile: HANDLE,
            lpFileInformation: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> BOOL;
        fn GetFileInformationByHandleEx(
            hFile: HANDLE,
            FileInformationClass: i32,
            lpFileInformation: LPVOID,
            dwBufferSize: DWORD,
        ) -> BOOL;
        fn GetFinalPathNameByHandleW(
            hFile: HANDLE,
            lpszFilePath: LPWSTR,
            cchFilePath: DWORD,
            dwFlags: DWORD,
        ) -> DWORD;
        fn SetFileInformationByHandle(
            hFile: HANDLE,
            FileInformationClass: i32,
            lpFileInformation: LPVOID,
            dwBufferSize: DWORD,
        ) -> BOOL;
        fn FindFirstFileExW(
            lpFileName: LPCWSTR,
            fInfoLevelId: i32,
            lpFindFileData: *mut WIN32_FIND_DATAW,
            fSearchOp: i32,
            lpSearchFilter: LPVOID,
            dwAdditionalFlags: DWORD,
        ) -> HANDLE;
        fn FindNextFileW(hFindFile: HANDLE, lpFindFileData: *mut WIN32_FIND_DATAW) -> BOOL;
        fn FindClose(hFindFile: HANDLE) -> BOOL;
        fn GetLogicalDrives() -> DWORD;
        fn GetDriveTypeW(lpRootPathName: LPCWSTR) -> u32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            StringSecurityDescriptor: LPCWSTR,
            StringSDRevision: DWORD,
            SecurityDescriptor: *mut LPVOID,
            SecurityDescriptorSize: *mut DWORD,
        ) -> BOOL;
        fn GetSecurityInfo(
            handle: HANDLE,
            ObjectType: u32,
            SecurityInfo: u32,
            ppsidOwner: *mut *mut c_void,
            ppsidGroup: *mut *mut c_void,
            ppDacl: *mut *mut c_void,
            ppSacl: *mut *mut c_void,
            ppSecurityDescriptor: *mut LPVOID,
        ) -> u32;
        fn GetSecurityDescriptorControl(
            pSecurityDescriptor: *const c_void,
            pControl: *mut u16,
            lpdwRevision: *mut u32,
        ) -> BOOL;
        fn GetAclInformation(
            pAcl: *const c_void,
            pAclInformation: *mut AclSizeInformation,
            nAclInformationLength: u32,
            dwAclInformationClass: u32,
        ) -> BOOL;
        fn GetAce(pAcl: *const c_void, dwAceIndex: u32, pAce: *mut *mut c_void) -> BOOL;
        fn ConvertSidToStringSidW(Sid: *const c_void, StringSid: *mut LPWSTR) -> BOOL;
        fn IsValidSid(Sid: *const c_void) -> BOOL;
    }

    struct LocalMemGuard(LPVOID);
    impl Drop for LocalMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    struct FindHandleGuard(HANDLE);
    impl Drop for FindHandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    FindClose(self.0);
                }
            }
        }
    }

    fn to_wide_path(path: &Path) -> Result<Vec<u16>, &'static str> {
        let s = path.as_os_str();
        if s.to_string_lossy().contains('\0') {
            return Err("invalid_path");
        }
        Ok(s.encode_wide().chain(Some(0)).collect())
    }

    fn to_wide_str(s: &str) -> Result<Vec<u16>, &'static str> {
        if s.contains('\0') {
            return Err("invalid_path");
        }
        Ok(std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect())
    }

    fn filetime_to_unix_ms(ft: FILETIME) -> u64 {
        win_filetime_parts_to_unix_ms(ft.dwHighDateTime, ft.dwLowDateTime)
    }

    unsafe fn sid_ptr_to_string(sid: *const c_void) -> Option<String> {
        if sid.is_null() || IsValidSid(sid) == 0 {
            return None;
        }
        let mut wide_ptr: LPWSTR = ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut wide_ptr) == 0 || wide_ptr.is_null() {
            return None;
        }
        let _guard = LocalMemGuard(wide_ptr as LPVOID);
        let mut len = 0usize;
        while len < 256 && *wide_ptr.add(len) != 0 {
            len += 1;
        }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(
            wide_ptr, len,
        )))
    }

    fn handle_file_info(handle: HANDLE) -> Result<BY_HANDLE_FILE_INFORMATION, &'static str> {
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
            return Err("forbidden_path");
        }
        let mut tag_info: FILE_ATTRIBUTE_TAG_INFO = unsafe { std::mem::zeroed() };
        if unsafe {
            GetFileInformationByHandleEx(
                handle,
                FILE_ATTRIBUTE_TAG_INFO_CLASS,
                (&mut tag_info as *mut FILE_ATTRIBUTE_TAG_INFO) as LPVOID,
                std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as DWORD,
            )
        } != 0
        {
            if (tag_info.FileAttributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                return Err("forbidden_path");
            }
        }
        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err("forbidden_path");
        }
        Ok(info)
    }

    pub fn extract_identity_from_handle(file: &fs::File) -> Result<SourceIdentity, &'static str> {
        let info = handle_file_info(file.as_raw_handle() as HANDLE)?;
        Ok(SourceIdentity {
            size: ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64),
            mtime_ms: filetime_to_unix_ms(info.ftLastWriteTime),
            device: info.dwVolumeSerialNumber as u64,
            inode: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        })
    }

    pub fn resolve_open_handle_real_path(file: &fs::File) -> Result<PathBuf, &'static str> {
        let handle = file.as_raw_handle() as HANDLE;
        let _ = handle_file_info(handle)?;
        let len = unsafe { GetFinalPathNameByHandleW(handle, ptr::null_mut(), 0, VOLUME_NAME_DOS) };
        if len == 0 {
            return Err("forbidden_path");
        }
        let mut buf = vec![0u16; len as usize];
        let written = unsafe {
            GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), len, VOLUME_NAME_DOS)
        };
        if written == 0 || written as usize >= buf.len() {
            return Err("forbidden_path");
        }
        let raw = String::from_utf16_lossy(&buf[..written as usize]);
        let clean = strip_windows_extended_prefix(&raw);
        Ok(PathBuf::from(clean))
    }

    fn open_handle_nofollow(
        path: &Path,
        desired_access: DWORD,
        flags: DWORD,
        share_mode: DWORD,
    ) -> Result<(fs::File, BY_HANDLE_FILE_INFORMATION), DWORD> {
        let wide = to_wide_path(path).map_err(|_| ERROR_PATH_NOT_FOUND)?;
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                desired_access,
                share_mode,
                ptr::null(),
                OPEN_EXISTING,
                flags | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err(unsafe { GetLastError() });
        }
        let Ok(info) = handle_file_info(handle) else {
            unsafe { CloseHandle(handle) };
            return Err(ERROR_ACCESS_DENIED);
        };
        let std_file = unsafe { fs::File::from_raw_handle(handle as RawHandle) };
        Ok((std_file, info))
    }

    pub fn open_authorized_regular_file_win(
        raw_path: &Path,
        expected_identity: Option<&SourceIdentity>,
        require_under: Option<&Path>,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(tokio::fs::File, PathBuf, SourceIdentity), &'static str> {
        let path_str = raw_path.to_str().ok_or("invalid_path")?;
        if has_windows_device_or_extended_prefix(path_str) {
            return Err("forbidden_path");
        }
        let expanded =
            crate::file_transfer::expand_tilde_path_with_home(path_str, resolve_home)?;
        if has_windows_device_or_extended_prefix(&expanded.to_string_lossy()) {
            return Err("forbidden_path");
        }
        let lex_abs =
            crate::file_transfer::make_lexical_absolute_path(&expanded).ok_or("invalid_path")?;
        if let Some(parent) = lex_abs.parent() {
            assert_no_reparse_points_from_root_win(parent, true).map_err(|e| {
                if e == "not_found" {
                    "not_found"
                } else {
                    "forbidden_path"
                }
            })?;
        }

        let (std_file, info) =
            open_handle_nofollow(&lex_abs, GENERIC_READ, 0, FILE_SHARE_ALL).map_err(|err| {
                match err {
                    ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => "not_found",
                    ERROR_ACCESS_DENIED => "forbidden_path",
                    _ => "download_failed",
                }
            })?;

        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err("not_regular_file");
        }
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        if size > crate::file_transfer::MAX_FILE_SIZE {
            return Err("file_too_large");
        }

        let real_path = resolve_open_handle_real_path(&std_file)?;
        if let Some(real_parent) = real_path.parent() {
            assert_no_reparse_points_from_root_win(real_parent, true)
                .map_err(|_| "forbidden_path")?;
        }
        let effective_home = resolve_home();
        if !crate::file_transfer::is_canonical_path_allowed_with_homes(
            &real_path,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err("forbidden_path");
        }
        if let Some(root) = require_under {
            let (_root_file, canon_root, _) =
                open_authorized_directory_win(root, None, resolve_home, extra_denied_home)
                    .map_err(|_| "forbidden_path")?;
            if !crate::file_transfer::is_same_or_inside(&canon_root, &real_path) {
                return Err("forbidden");
            }
        }

        let identity = SourceIdentity {
            size,
            mtime_ms: filetime_to_unix_ms(info.ftLastWriteTime),
            device: info.dwVolumeSerialNumber as u64,
            inode: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        };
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

    pub fn open_authorized_directory_win(
        raw_path: &Path,
        must_be_under: Option<&Path>,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(fs::File, PathBuf, SourceIdentity), DirOpenError> {
        let path_str = raw_path.to_str().ok_or(DirOpenError {
            wire_code: "invalid_path",
            permission_denied: false,
        })?;
        if has_windows_device_or_extended_prefix(path_str) {
            return Err(DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            });
        }
        let expanded =
            crate::file_transfer::expand_tilde_path_with_home(path_str, resolve_home).map_err(
                |code| DirOpenError {
                    wire_code: code,
                    permission_denied: false,
                },
            )?;
        if has_windows_device_or_extended_prefix(&expanded.to_string_lossy()) {
            return Err(DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            });
        }
        let lex_abs =
            crate::file_transfer::make_lexical_absolute_path(&expanded).ok_or(DirOpenError {
                wire_code: "invalid_path",
                permission_denied: false,
            })?;
        if let Err(code) = assert_no_reparse_points_from_root_win(&lex_abs, true) {
            return Err(DirOpenError {
                wire_code: match code {
                    "not_found" => "not_found",
                    "not_directory" => "not_directory",
                    _ => "forbidden_path",
                },
                permission_denied: false,
            });
        }

        let (dir_file, info) = open_handle_nofollow(
            &lex_abs,
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_FLAG_BACKUP_SEMANTICS,
            FILE_SHARE_DIR_LOCK,
        )
        .map_err(|err| match err {
            ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => DirOpenError {
                wire_code: "not_found",
                permission_denied: false,
            },
            ERROR_DIRECTORY => DirOpenError {
                wire_code: "not_directory",
                permission_denied: false,
            },
            ERROR_ACCESS_DENIED => {
                let effective_home = resolve_home();
                let lex_allowed = crate::file_transfer::is_canonical_path_allowed_with_homes(
                    &lex_abs,
                    &[effective_home.as_deref(), extra_denied_home],
                );
                DirOpenError {
                    wire_code: "forbidden_path",
                    permission_denied: lex_allowed,
                }
            }
            _ => DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            },
        })?;

        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(DirOpenError {
                wire_code: "not_directory",
                permission_denied: false,
            });
        }
        let real_path = resolve_open_handle_real_path(&dir_file).map_err(|code| DirOpenError {
            wire_code: code,
            permission_denied: false,
        })?;
        if let Err(code) = assert_no_reparse_points_from_root_win(&real_path, true) {
            return Err(DirOpenError {
                wire_code: match code {
                    "not_found" => "not_found",
                    "not_directory" => "not_directory",
                    _ => "forbidden_path",
                },
                permission_denied: false,
            });
        }
        let effective_home = resolve_home();
        if !crate::file_transfer::is_canonical_path_allowed_with_homes(
            &real_path,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err(DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: false,
            });
        }
        if let Some(root) = must_be_under {
            let (_root_fd, canon_root, _) =
                open_authorized_directory_win(root, None, resolve_home, extra_denied_home)
                    .map_err(|_| DirOpenError {
                        wire_code: "forbidden_path",
                        permission_denied: false,
                    })?;
            if !crate::file_transfer::is_same_or_inside(&canon_root, &real_path) {
                return Err(DirOpenError {
                    wire_code: "forbidden",
                    permission_denied: false,
                });
            }
        }
        let identity = SourceIdentity {
            size: ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64),
            mtime_ms: filetime_to_unix_ms(info.ftLastWriteTime),
            device: info.dwVolumeSerialNumber as u64,
            inode: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        };
        Ok((dir_file, real_path, identity))
    }

    pub fn read_authorized_dir_entries_win(
        dir_handle: &fs::File,
        filter_terms: &[String],
        meta_mode: crate::file_transfer::DirectoryMetadataMode,
    ) -> Result<(Vec<RawFdDirEntry>, usize, bool), DirOpenError> {
        let real_dir = resolve_open_handle_real_path(dir_handle).map_err(|code| DirOpenError {
            wire_code: code,
            permission_denied: false,
        })?;
        assert_no_reparse_points_from_root_win(&real_dir, true).map_err(|code| DirOpenError {
            wire_code: code,
            permission_denied: false,
        })?;
        let raw_dir = real_dir.to_string_lossy().to_string();
        let trimmed = raw_dir.trim_end_matches('\\');
        let pattern = if raw_dir.starts_with(r"\\") {
            let rest = trimmed.trim_start_matches('\\');
            format!(r"\\?\UNC\{rest}\*")
        } else {
            format!(r"\\?\{trimmed}\*")
        };
        let pattern_w = to_wide_str(&pattern).map_err(|_| DirOpenError {
            wire_code: "directory_list_failed",
            permission_denied: false,
        })?;

        let mut data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
        // FindExInfoBasic = 1, FindExSearchNameMatch = 0, FIND_FIRST_EX_LARGE_FETCH = 2
        let find_handle = unsafe {
            FindFirstFileExW(
                pattern_w.as_ptr(),
                1,
                &mut data,
                0,
                ptr::null_mut(),
                2,
            )
        };
        if find_handle == INVALID_HANDLE_VALUE || find_handle.is_null() {
            let err = unsafe { GetLastError() };
            return match err {
                ERROR_FILE_NOT_FOUND | ERROR_NO_MORE_FILES => Ok((Vec::new(), 0, false)),
                ERROR_ACCESS_DENIED => Err(DirOpenError {
                    wire_code: "forbidden_path",
                    permission_denied: true,
                }),
                _ => Err(DirOpenError {
                    wire_code: "directory_list_failed",
                    permission_denied: false,
                }),
            };
        }
        let _find_guard = FindHandleGuard(find_handle);

        let mut entries = Vec::new();
        let mut partial = false;
        let mut stat_count = 0usize;
        let mut total_matched = 0usize;

        loop {
            let name_len = data
                .cFileName
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(data.cFileName.len());
            let name = String::from_utf16_lossy(&data.cFileName[..name_len]);
            let _hidden = is_windows_hidden_entry(&name, data.dwFileAttributes);
            if let Some(entry) = collect_single_win_find_entry(
                name,
                data.dwFileAttributes,
                data.nFileSizeHigh,
                data.nFileSizeLow,
                data.ftLastWriteTime.dwHighDateTime,
                data.ftLastWriteTime.dwLowDateTime,
                data.ftCreationTime.dwHighDateTime,
                data.ftCreationTime.dwLowDateTime,
                filter_terms,
                meta_mode,
                &mut stat_count,
                &mut total_matched,
                &mut partial,
            ) {
                entries.push(entry);
            }
            if unsafe { FindNextFileW(find_handle, &mut data) } == 0 {
                let err = unsafe { GetLastError() };
                if err == ERROR_NO_MORE_FILES {
                    break;
                }
                if err == ERROR_ACCESS_DENIED {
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
        Ok((entries, total_matched, partial))
    }

    pub fn list_windows_drives() -> Vec<RawFdDirEntry> {
        let mask = unsafe { GetLogicalDrives() };
        let mut out = Vec::new();
        for idx in 0..26u32 {
            if (mask & (1u32 << idx)) == 0 {
                continue;
            }
            let letter = (b'A' + idx as u8) as char;
            let drive = format!(r"{letter}:\");
            let Ok(wide) = to_wide_str(&drive) else {
                continue;
            };
            let dtype = unsafe { GetDriveTypeW(wide.as_ptr()) };
            if dtype == DRIVE_UNKNOWN || dtype == DRIVE_NO_ROOT_DIR {
                continue;
            }
            if fs::metadata(&drive).is_ok() {
                out.push(RawFdDirEntry {
                    name: drive,
                    is_dir: true,
                    size: None,
                    mtime_ms: None,
                    birthtime_ms: None,
                });
            }
        }
        out
    }

    fn path_has_reparse_point_win(path: &Path) -> Result<bool, &'static str> {
        let wide = to_wide_path(path)?;
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                return Ok(false);
            }
            return Err("forbidden_path");
        }
        Ok((attrs & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    }

    pub fn assert_no_reparse_points_from_root_win(
        target: &Path,
        require_all_exist: bool,
    ) -> Result<(), &'static str> {
        let raw = target.to_string_lossy();
        let ancestors = split_windows_drive_ancestors(&raw)?;
        for (idx, seg) in ancestors.iter().enumerate() {
            let seg_path = Path::new(seg);
            if idx == 0 {
                let wide = to_wide_path(seg_path)?;
                let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
                if attrs == INVALID_FILE_ATTRIBUTES {
                    let err = unsafe { GetLastError() };
                    if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                        if require_all_exist {
                            return Err("not_found");
                        }
                        return Ok(());
                    }
                    return Err("forbidden_path");
                }
                if (attrs & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err("forbidden_path");
                }
                if (attrs & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
                    return Err("not_directory");
                }
                continue;
            }
            match open_handle_nofollow(
                seg_path,
                FILE_READ_ATTRIBUTES,
                FILE_FLAG_BACKUP_SEMANTICS,
                FILE_SHARE_ALL,
            ) {
                Ok((_seg_file, info)) => {
                    if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
                        return Err("not_directory");
                    }
                }
                Err(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => {
                    if require_all_exist {
                        return Err("not_found");
                    }
                    return Ok(());
                }
                Err(_) => return Err("forbidden_path"),
            }
        }
        Ok(())
    }

    fn inspect_handle_acl(
        handle: HANDLE,
        expected_rx_user_sid: Option<&str>,
        is_directory: bool,
    ) -> Result<(), &'static str> {
        let mut owner_ptr: *mut c_void = ptr::null_mut();
        let mut dacl_ptr: *mut c_void = ptr::null_mut();
        let mut sd_ptr: LPVOID = ptr::null_mut();
        let rc = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner_ptr,
                ptr::null_mut(),
                &mut dacl_ptr,
                ptr::null_mut(),
                &mut sd_ptr,
            )
        };
        if rc != 0 || sd_ptr.is_null() {
            return Err("forbidden");
        }
        let _sd_guard = LocalMemGuard(sd_ptr);

        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        if unsafe { GetSecurityDescriptorControl(sd_ptr, &mut control, &mut revision) } == 0 {
            return Err("forbidden");
        }
        let dacl_present = (control & SE_DACL_PRESENT) != 0 && !dacl_ptr.is_null();
        let dacl_protected = (control & SE_DACL_PROTECTED) != 0;
        if !dacl_present || !dacl_protected {
            return Err("dacl_inheritance_enabled");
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
            return Err("forbidden");
        }

        let mut aces = Vec::with_capacity(info.ace_count as usize);
        for idx in 0..info.ace_count {
            let mut raw_ace: *mut c_void = ptr::null_mut();
            if unsafe { GetAce(dacl_ptr, idx, &mut raw_ace) } == 0 || raw_ace.is_null() {
                return Err("forbidden");
            }
            let header = unsafe { &*(raw_ace as *const AceHeader) };
            match header.ace_type {
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE => {
                    if (header.ace_size as usize) < std::mem::size_of::<AccessAce>() {
                        return Err("forbidden");
                    }
                    let ace = unsafe { &*(raw_ace as *const AccessAce) };
                    let sid_ptr = (&ace.sid_start as *const u32) as *const c_void;
                    let Some(sid) = (unsafe { sid_ptr_to_string(sid_ptr) }) else {
                        return Err("forbidden");
                    };
                    aces.push(WindowsAclAce {
                        sid,
                        is_deny: header.ace_type == ACCESS_DENIED_ACE_TYPE,
                        access_mask: ace.mask,
                        flags: header.ace_flags,
                    });
                }
                _ => return Err("forbidden"),
            }
        }
        evaluate_windows_acl_report(
            owner_sid.as_deref(),
            dacl_present,
            dacl_protected,
            &aces,
            expected_rx_user_sid,
            is_directory,
        )
    }

    pub fn ensure_secured_directory_win(
        dir: &Path,
        sddl: &str,
        expected_rx_user_sid: Option<&str>,
    ) -> Result<fs::File, &'static str> {
        assert_no_reparse_points_from_root_win(dir, false)?;

        let sddl_w = to_wide_str(sddl)?;
        let mut sd_ptr: LPVOID = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_w.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        } == 0
            || sd_ptr.is_null()
        {
            return Err("mkdir_failed");
        }
        let _sd_guard = LocalMemGuard(sd_ptr);

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };
        let wide = to_wide_path(dir)?;
        let created = unsafe { CreateDirectoryW(wide.as_ptr(), &sa) };
        let existed = if created == 0 {
            let err = unsafe { GetLastError() };
            if err != ERROR_ALREADY_EXISTS {
                return Err(if err == ERROR_ACCESS_DENIED {
                    "forbidden"
                } else {
                    "mkdir_failed"
                });
            }
            true
        } else {
            false
        };

        // Re-check all ancestor segments after create/open race and inspect opened handle read-only.
        // Never overwrite/take over ACL or ownership of an existing directory.
        assert_no_reparse_points_from_root_win(dir, true)?;
        let (dir_file, info) = open_handle_nofollow(
            dir,
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_FLAG_BACKUP_SEMANTICS,
            FILE_SHARE_DIR_LOCK,
        )
        .map_err(|err| {
            if err == ERROR_ACCESS_DENIED {
                "forbidden"
            } else if existed {
                "forbidden"
            } else {
                "mkdir_failed"
            }
        })?;
        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err("forbidden_path");
        }
        let handle = dir_file.as_raw_handle() as HANDLE;
        inspect_handle_acl(handle, expected_rx_user_sid, true).map_err(|_| "forbidden")?;
        Ok(dir_file)
    }

    pub(crate) fn verify_protected_dir_acl_win(dir: &Path) -> Result<(), &'static str> {
        assert_no_reparse_points_from_root_win(dir, true)?;
        let (dir_file, info) = open_handle_nofollow(
            dir,
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_FLAG_BACKUP_SEMANTICS,
            FILE_SHARE_DIR_LOCK,
        )
        .map_err(|_| "forbidden")?;
        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err("forbidden_path");
        }
        let handle = dir_file.as_raw_handle() as HANDLE;
        inspect_handle_acl(handle, None, true)
    }

    /// Verifies every ancestor directory of `file_path` is a real directory with zero reparse
    /// points, and checks that `file_path` itself (if present) is not a reparse point.
    /// Unlike `assert_no_reparse_points_from_root_win(file_path, ...)`, this accepts regular
    /// files at the leaf while still rejecting junctions/symlinks on both parents and leaf.
    pub(crate) fn verify_file_no_reparse_win(
        file_path: &Path,
        require_parent_exists: bool,
    ) -> Result<(), &'static str> {
        let parent = file_path.parent().ok_or("forbidden_path")?;
        assert_no_reparse_points_from_root_win(parent, require_parent_exists)?;
        if path_has_reparse_point_win(file_path)? {
            return Err("forbidden_path");
        }
        Ok(())
    }

    pub(crate) fn open_and_verify_protected_file_win(path: &Path) -> Result<fs::File, &'static str> {
        verify_file_no_reparse_win(path, true)?;
        let (file, info) = open_handle_nofollow(
            path,
            GENERIC_READ | READ_CONTROL,
            0,
            FILE_SHARE_READ,
        )
        .map_err(|err| {
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                "not_found"
            } else {
                "forbidden"
            }
        })?;
        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err("forbidden_path");
        }
        let handle = file.as_raw_handle() as HANDLE;
        inspect_handle_acl(handle, None, false)?;
        Ok(file)
    }

    pub(crate) fn create_protected_temp_file_win(path: &Path) -> Result<fs::File, &'static str> {
        verify_file_no_reparse_win(path, true)?;
        let sddl_w = to_wide_str(build_windows_privileged_only_file_sddl())?;
        let mut sd_ptr: LPVOID = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_w.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        } == 0
            || sd_ptr.is_null()
        {
            return Err("create_failed");
        }
        let _sd_guard = LocalMemGuard(sd_ptr);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };
        let wide = to_wide_path(path)?;
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                0,
                (&sa as *const SECURITY_ATTRIBUTES) as *const c_void,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err("create_failed");
        }
        Ok(unsafe { fs::File::from_raw_handle(handle as std::os::windows::io::RawHandle) })
    }

    pub fn ensure_windows_user_upload_root(
        user_sid: &str,
    ) -> Result<(PathBuf, PathBuf), &'static str> {
        let sid = normalize_windows_user_sid(user_sid).ok_or("forbidden")?;
        let pd = std::env::var("ProgramData").ok();
        let sys_drive = std::env::var("SystemDrive").ok();
        let partition_root =
            resolve_windows_program_data_uploads_root(pd.as_deref(), sys_drive.as_deref());
        let user_root = partition_root.join(&sid);

        // Create parent %ProgramData% first if missing (never mutates %ProgramData% ACL).
        if let Some(pd_dir) = partition_root.parent() {
            if !pd_dir.exists() {
                fs::create_dir_all(pd_dir).map_err(|_| "mkdir_failed")?;
            }
        }
        let part_sddl = build_windows_partition_root_sddl();
        let _part_handle = ensure_secured_directory_win(&partition_root, &part_sddl, None)?;

        let user_sddl = build_windows_user_upload_dir_sddl(&sid)?;
        let _user_handle = ensure_secured_directory_win(&user_root, &user_sddl, Some(&sid))?;
        Ok((partition_root, user_root))
    }

    #[derive(Clone)]
    pub struct WindowsCrossRootPublish {
        pub user_root: PathBuf,
        pub user_sid: String,
        pub attachment_id: String,
    }

    pub fn create_staged_file_on_handle_win(
        dir_handle: fs::File,
        dir_identity: SourceIdentity,
        dir_path: PathBuf,
        empty_cleanup_root: Option<PathBuf>,
        safe_name: &str,
        windows_publish: Option<WindowsCrossRootPublish>,
    ) -> Result<(crate::file_transfer::AuthorizedStagingDir, tokio::fs::File), &'static str> {
        let rand_tok = crate::enrollment::generate_random_hex_token(8)
            .map_err(|_| "create_failed")?;
        let part_name = format!(".{safe_name}.{rand_tok}.part");
        let real_dir = resolve_open_handle_real_path(&dir_handle)?;
        assert_no_reparse_points_from_root_win(&real_dir, true)?;
        let part_path = real_dir.join(&part_name);
        if path_has_reparse_point_win(&part_path)? {
            return Err("forbidden_path");
        }
        let wide = to_wide_path(&part_path)?;
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS,
                FILE_SHARE_READ | FILE_SHARE_DELETE,
                ptr::null(),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            let err = unsafe { GetLastError() };
            return Err(match err {
                ERROR_FILE_EXISTS | ERROR_ALREADY_EXISTS => "create_failed",
                ERROR_ACCESS_DENIED => "forbidden_path",
                _ => "create_failed",
            });
        }
        if handle_file_info(handle).is_err() {
            unsafe { CloseHandle(handle) };
            return Err("forbidden_path");
        }
        let std_file = unsafe { fs::File::from_raw_handle(handle as RawHandle) };
        let staging_ctx = crate::file_transfer::AuthorizedStagingDir {
            dir_handle: std::sync::Mutex::new(Some(dir_handle)),
            dir_identity,
            part_name,
            dir_path,
            authorized_real_dir: real_dir,
            empty_cleanup_root,
            windows_publish,
        };
        Ok((staging_ctx, tokio::fs::File::from_std(std_file)))
    }

    pub fn create_staged_file_in_authorized_dir_win(
        dest_dir: &Path,
        safe_name: &str,
        must_be_under: Option<&Path>,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(crate::file_transfer::AuthorizedStagingDir, tokio::fs::File), &'static str> {
        let (dir_handle, _real_dir, dir_identity) =
            open_authorized_directory_win(dest_dir, must_be_under, resolve_home, extra_denied_home)
                .map_err(|e| e.wire_code)?;
        create_staged_file_on_handle_win(
            dir_handle,
            dir_identity,
            dest_dir.to_path_buf(),
            must_be_under.map(|p| p.to_path_buf()),
            safe_name,
            None,
        )
    }

    pub async fn stage_default_upload_file_win(
        upload_ctx: &crate::file_transfer::EffectiveUploadRoot,
        attachment_id: &str,
        safe_name: &str,
        eff_home: Option<PathBuf>,
        extra_denied_home: Option<PathBuf>,
    ) -> Result<
        (
            crate::file_transfer::AuthorizedStagingDir,
            tokio::fs::File,
            Option<PathBuf>,
        ),
        &'static str,
    > {
        if upload_ctx.windows_upload_unresolved {
            return Err("forbidden");
        }
        if let Some(ref user_sid) = upload_ctx.windows_user_sid {
            let (_partition_root, user_root) = ensure_windows_user_upload_root(user_sid)?;
            let staging_root = upload_ctx
                .windows_private_staging_root
                .as_ref()
                .ok_or("mkdir_failed")?;
            if let Some(parent) = staging_root.parent() {
                if !parent.exists() && tokio::fs::create_dir_all(parent).await.is_err() {
                    return Err("mkdir_failed");
                }
            }
            let _staging_root_handle = ensure_secured_directory_win(
                staging_root,
                &build_windows_partition_root_sddl(),
                None,
            )?;
            let staging_base = staging_root.join(".staging");
            let _staging_base_handle = ensure_secured_directory_win(
                &staging_base,
                &build_windows_partition_root_sddl(),
                None,
            )?;
            let staged_dir = staging_base.join(attachment_id);
            let _staged_handle = ensure_secured_directory_win(
                &staged_dir,
                &build_windows_partition_root_sddl(),
                None,
            )?;
            drop(_staged_handle);
            drop(_staging_base_handle);
            drop(_staging_root_handle);
            let (dir_handle, _real_dir, dir_identity) = open_authorized_directory_win(
                &staged_dir,
                Some(staging_root),
                &|| eff_home.clone(),
                extra_denied_home.as_deref(),
            )
            .map_err(|e| e.wire_code)?;
            let publish = WindowsCrossRootPublish {
                user_root: user_root.clone(),
                user_sid: user_sid.clone(),
                attachment_id: attachment_id.to_string(),
            };
            match create_staged_file_on_handle_win(
                dir_handle,
                dir_identity,
                staged_dir.clone(),
                Some(staging_root.clone()),
                safe_name,
                Some(publish),
            ) {
                Ok((ctx, f)) => Ok((ctx, f, Some(user_root))),
                Err(e) => {
                    cleanup_empty_staged_dir_win(&staged_dir, staging_root);
                    Err(e)
                }
            }
        } else {
            let staged_dir = upload_ctx.root_dir.join(attachment_id);
            if tokio::fs::create_dir_all(&staged_dir).await.is_err() {
                return Err("mkdir_failed");
            }
            match create_staged_file_in_authorized_dir_win(
                &staged_dir,
                safe_name,
                Some(&upload_ctx.root_dir),
                &|| eff_home.clone(),
                extra_denied_home.as_deref(),
            ) {
                Ok((ctx, f)) => Ok((ctx, f, Some(upload_ctx.root_dir.clone()))),
                Err(e) => {
                    cleanup_empty_staged_dir_win(&staged_dir, &upload_ctx.root_dir);
                    Err(e)
                }
            }
        }
    }

    pub fn delete_open_handle_file(file: fs::File) -> Result<(), &'static str> {
        let mut disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
        let rc = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as HANDLE,
                FILE_DISPOSITION_INFO_CLASS,
                (&mut disp as *mut FILE_DISPOSITION_INFO) as LPVOID,
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as DWORD,
            )
        };
        drop(file);
        if rc == 0 {
            return Err("delete_failed");
        }
        Ok(())
    }

    pub fn cleanup_part_win(ctx: &crate::file_transfer::AuthorizedStagingDir) {
        let taken_handle = ctx
            .dir_handle
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(ref handle) = taken_handle {
            if let Ok(real_dir) = resolve_open_handle_real_path(handle) {
                if crate::file_transfer::normalize_for_compare(&real_dir)
                    == crate::file_transfer::normalize_for_compare(&ctx.authorized_real_dir)
                {
                    let part_path = real_dir.join(&ctx.part_name);
                    if let Ok((part_file, info)) = open_handle_nofollow(
                        &part_path,
                        DELETE_ACCESS | FILE_READ_ATTRIBUTES,
                        0,
                        FILE_SHARE_ALL,
                    ) {
                        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) == 0 {
                            let _ = delete_open_handle_file(part_file);
                        }
                    }
                }
            }
        }
        drop(taken_handle);
        if let Some(ref root) = ctx.empty_cleanup_root {
            cleanup_empty_staged_dir_win(&ctx.dir_path, root);
        }
    }

    pub fn cleanup_empty_staged_dir_win(staged_dir: &Path, upload_root: &Path) {
        if staged_dir == upload_root {
            return;
        }
        let Ok((root_handle, real_root, _root_id)) =
            open_authorized_directory_win(upload_root, None, &|| None, None)
        else {
            return;
        };
        let Ok((dir_handle, real_dir, _)) =
            open_authorized_directory_win(staged_dir, Some(&real_root), &|| None, None)
        else {
            return;
        };
        if real_dir == real_root || !crate::file_transfer::is_same_or_inside(&real_root, &real_dir)
        {
            return;
        }
        drop(dir_handle);
        drop(root_handle);
        if let Ok(wide) = to_wide_path(&real_dir) {
            unsafe {
                RemoveDirectoryW(wide.as_ptr());
            }
        }
        if let Some(parent_dir) = real_dir.parent() {
            if parent_dir != real_root
                && parent_dir.file_name().and_then(|s| s.to_str()) == Some(".staging")
                && crate::file_transfer::is_same_or_inside(&real_root, parent_dir)
            {
                if let Ok(pw) = to_wide_path(parent_dir) {
                    unsafe {
                        RemoveDirectoryW(pw.as_ptr());
                    }
                }
            }
        }
    }

    fn publish_cross_root_win(
        ctx: &crate::file_transfer::AuthorizedStagingDir,
        stage_dir_handle: &fs::File,
        pub_info: &WindowsCrossRootPublish,
        final_name: &str,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(PathBuf, SourceIdentity), &'static str> {
        let (_partition_root, expected_user_root) =
            ensure_windows_user_upload_root(&pub_info.user_sid)?;
        if crate::file_transfer::normalize_for_compare(&expected_user_root)
            != crate::file_transfer::normalize_for_compare(&pub_info.user_root)
        {
            return Err("forbidden_path");
        }
        let (_user_handle, real_user_root, _) = open_authorized_directory_win(
            &expected_user_root,
            None,
            resolve_home,
            extra_denied_home,
        )
        .map_err(|_| "forbidden_path")?;

        let att_dir = real_user_root.join(&pub_info.attachment_id);
        let dir_sddl = build_windows_user_upload_dir_sddl(&pub_info.user_sid)?;
        let att_handle =
            ensure_secured_directory_win(&att_dir, &dir_sddl, Some(&pub_info.user_sid))?;

        let real_stage_dir = resolve_open_handle_real_path(stage_dir_handle)?;
        let src_part = real_stage_dir.join(&ctx.part_name);
        let (mut src_file, src_info) = open_handle_nofollow(
            &src_part,
            GENERIC_READ | DELETE_ACCESS,
            0,
            FILE_SHARE_ALL,
        )
        .map_err(|_| "rename_failed")?;
        if (src_info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err("forbidden_path");
        }

        let rand_tok = crate::enrollment::generate_random_hex_token(8)
            .map_err(|_| "rename_failed")?;
        let tmp_path = att_dir.join(format!(".{final_name}.{rand_tok}.tmp"));
        if path_has_reparse_point_win(&tmp_path)? {
            return Err("forbidden_path");
        }

        let file_sddl = build_windows_published_file_sddl(&pub_info.user_sid)?;
        let sddl_w = to_wide_str(&file_sddl)?;
        let mut sd_ptr: LPVOID = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_w.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        } == 0
            || sd_ptr.is_null()
        {
            return Err("rename_failed");
        }
        let _sd_guard = LocalMemGuard(sd_ptr);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };
        let tmp_w = to_wide_path(&tmp_path)?;
        let tmp_handle = unsafe {
            CreateFileW(
                tmp_w.as_ptr(),
                GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
                0,
                (&sa as *const SECURITY_ATTRIBUTES) as *const c_void,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        if tmp_handle == INVALID_HANDLE_VALUE || tmp_handle.is_null() {
            return Err("rename_failed");
        }
        if handle_file_info(tmp_handle).is_err() {
            unsafe { CloseHandle(tmp_handle) };
            let _ = unsafe { DeleteFileW(tmp_w.as_ptr()) };
            return Err("forbidden_path");
        }
        let mut dst_file = unsafe { fs::File::from_raw_handle(tmp_handle as RawHandle) };
        if std::io::copy(&mut src_file, &mut dst_file).is_err() || dst_file.sync_all().is_err() {
            drop(dst_file);
            let _ = unsafe { DeleteFileW(tmp_w.as_ptr()) };
            return Err("rename_failed");
        }
        let dst_raw = dst_file.as_raw_handle() as HANDLE;
        if inspect_handle_acl(dst_raw, Some(&pub_info.user_sid), false).is_err() {
            drop(dst_file);
            let _ = unsafe { DeleteFileW(tmp_w.as_ptr()) };
            return Err("forbidden");
        }
        drop(dst_file);

        let final_path = att_dir.join(final_name);
        if path_has_reparse_point_win(&final_path)? {
            let _ = unsafe { DeleteFileW(tmp_w.as_ptr()) };
            return Err("forbidden_path");
        }
        let final_w = to_wide_path(&final_path)?;
        let moved = unsafe {
            MoveFileExW(
                tmp_w.as_ptr(),
                final_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if moved == 0 {
            let _ = unsafe { DeleteFileW(tmp_w.as_ptr()) };
            return Err("rename_failed");
        }

        // Re-open final file without following reparse points and verify final handle, path, and ACL.
        let (final_file, _) = open_handle_nofollow(
            &final_path,
            GENERIC_READ | READ_CONTROL,
            0,
            FILE_SHARE_ALL,
        )
        .map_err(|_| "forbidden_path")?;
        let final_real = resolve_open_handle_real_path(&final_file)?;
        if final_real.parent().map(crate::file_transfer::normalize_for_compare)
            != Some(crate::file_transfer::normalize_for_compare(&att_dir))
        {
            return Err("forbidden_path");
        }
        if inspect_handle_acl(
            final_file.as_raw_handle() as HANDLE,
            Some(&pub_info.user_sid),
            false,
        )
        .is_err()
        {
            return Err("forbidden");
        }
        let final_identity = extract_identity_from_handle(&final_file)?;
        drop(final_file);
        drop(att_handle);

        // Delete private staged .part copy; directory handle is closed by caller before cleanup.
        let _ = delete_open_handle_file(src_file);

        Ok((final_real, final_identity))
    }

    pub fn commit_staged_file_in_authorized_dir_win(
        ctx: &crate::file_transfer::AuthorizedStagingDir,
        final_name: &str,
        must_be_under: Option<&Path>,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(PathBuf, SourceIdentity), &'static str> {
        let mut dir_guard = ctx.dir_handle.lock().map_err(|_| "forbidden_path")?;
        let dir_handle = dir_guard.as_ref().ok_or("forbidden_path")?;
        let cur_id = extract_identity_from_handle(dir_handle)?;
        if cur_id.device != ctx.dir_identity.device || cur_id.inode != ctx.dir_identity.inode {
            return Err("forbidden_path");
        }
        let real_dir = resolve_open_handle_real_path(dir_handle)?;
        if crate::file_transfer::normalize_for_compare(&real_dir)
            != crate::file_transfer::normalize_for_compare(&ctx.authorized_real_dir)
        {
            return Err("forbidden_path");
        }
        assert_no_reparse_points_from_root_win(&real_dir, true)?;
        let effective_home = resolve_home();
        if !crate::file_transfer::is_canonical_path_allowed_with_homes(
            &real_dir,
            &[effective_home.as_deref(), extra_denied_home],
        ) {
            return Err("forbidden_path");
        }

        if let Some(ref pub_info) = ctx.windows_publish {
            let res = publish_cross_root_win(
                ctx,
                dir_handle,
                pub_info,
                final_name,
                resolve_home,
                extra_denied_home,
            )?;
            let _ = dir_guard.take();
            drop(dir_guard);
            if let Some(ref root) = ctx.empty_cleanup_root {
                cleanup_empty_staged_dir_win(&ctx.dir_path, root);
            }
            return Ok(res);
        }

        if let Some(root) = must_be_under {
            let (_root_fd, canon_root, _) =
                open_authorized_directory_win(root, None, resolve_home, extra_denied_home)
                    .map_err(|e| e.wire_code)?;
            if !crate::file_transfer::is_same_or_inside(&canon_root, &real_dir) {
                return Err("forbidden");
            }
        }

        let src_path = real_dir.join(&ctx.part_name);
        if path_has_reparse_point_win(&src_path)? {
            return Err("forbidden_path");
        }
        let dst_path = real_dir.join(final_name);
        if path_has_reparse_point_win(&dst_path)? {
            return Err("forbidden_path");
        }
        let src_w = to_wide_path(&src_path)?;
        let dst_w = to_wide_path(&dst_path)?;
        let moved = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if moved == 0 {
            let err = unsafe { GetLastError() };
            return Err(match err {
                ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION => "rename_failed",
                _ => "rename_failed",
            });
        }
        let (final_file, _) =
            open_handle_nofollow(&dst_path, GENERIC_READ, 0, FILE_SHARE_ALL)
                .map_err(|_| "forbidden_path")?;
        let final_real = resolve_open_handle_real_path(&final_file)?;
        if final_real.parent().map(crate::file_transfer::normalize_for_compare)
            != Some(crate::file_transfer::normalize_for_compare(&real_dir))
        {
            return Err("forbidden_path");
        }
        if let Some(root) = must_be_under {
            let (_root_fd, canon_root, _) =
                open_authorized_directory_win(root, None, resolve_home, extra_denied_home)
                    .map_err(|_| "forbidden_path")?;
            if !crate::file_transfer::is_same_or_inside(&canon_root, &final_real) {
                return Err("forbidden");
            }
        }
        let id = extract_identity_from_handle(&final_file)?;
        Ok((final_real, id))
    }

    pub fn delete_authorized_file_in_upload_root_win(
        entry: &crate::file_transfer::AttachmentEntry,
        upload_root: &Path,
        resolve_home: &dyn Fn() -> Option<PathBuf>,
        extra_denied_home: Option<&Path>,
    ) -> Result<(), &'static str> {
        if entry.source != "upload" {
            return Err("forbidden");
        }
        let (root_handle, real_root, _) =
            open_authorized_directory_win(upload_root, None, resolve_home, extra_denied_home)
                .map_err(|_| "forbidden")?;
        let parent = entry.daemon_path.parent().ok_or("forbidden")?;
        let file_name = entry
            .daemon_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("forbidden")?;

        let (dir_handle, real_dir, _) = open_authorized_directory_win(
            parent,
            Some(&real_root),
            resolve_home,
            extra_denied_home,
        )
        .map_err(|e| e.wire_code)?;

        let target_path = real_dir.join(file_name);
        let (file, info) = open_handle_nofollow(
            &target_path,
            DELETE_ACCESS | FILE_READ_ATTRIBUTES,
            0,
            FILE_SHARE_ALL,
        )
        .map_err(|_| "delete_failed")?;
        if (info.dwFileAttributes & WINDOWS_FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err("forbidden");
        }
        let real_file = resolve_open_handle_real_path(&file)?;
        if real_file.parent().map(crate::file_transfer::normalize_for_compare)
            != Some(crate::file_transfer::normalize_for_compare(&real_dir))
        {
            return Err("forbidden");
        }
        if let Some(ref expected) = entry.identity {
            let cur = SourceIdentity {
                size: ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64),
                mtime_ms: filetime_to_unix_ms(info.ftLastWriteTime),
                device: info.dwVolumeSerialNumber as u64,
                inode: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
            };
            if cur.size != expected.size
                || cur.device != expected.device
                || cur.inode != expected.inode
            {
                return Err("forbidden");
            }
        }
        delete_open_handle_file(file)?;
        drop(dir_handle);
        drop(root_handle);
        cleanup_empty_staged_dir_win(&real_dir, &real_root);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_normalizes_windows_user_sids() {
        assert_eq!(
            normalize_windows_user_sid("S-1-5-21-12345-67890-1001"),
            Some("S-1-5-21-12345-67890-1001".to_string())
        );
        assert_eq!(
            normalize_windows_user_sid(" s-1-12-1-998877-665544 "),
            Some("S-1-12-1-998877-665544".to_string())
        );
        assert!(!is_valid_windows_user_sid("S-1-5-18"));
        assert!(!is_valid_windows_user_sid("S-1-5-32-544"));
        assert!(!is_valid_windows_user_sid("S-1-5-21"));
        assert!(!is_valid_windows_user_sid("S-1-5-21-1001\\..\\evil"));
        assert!(!is_valid_windows_user_sid("S-1-5-21-abc"));
    }

    #[test]
    fn strips_windows_extended_and_unc_prefixes_cleanly() {
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\C:\Users\Alice\doc.txt"),
            r"C:\Users\Alice\doc.txt"
        );
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\UNC\fileserver\share\a.txt"),
            r"\\fileserver\share\a.txt"
        );
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\unc\fs01\data"),
            r"\\fs01\data"
        );
        // Regression: UTF-8 multi-byte first-level directories (Chinese / 4-byte emoji)
        // must never panic on byte offset slicing.
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\C:\中文"),
            r"C:\中文"
        );
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\C:\🚀\目录\文档.txt"),
            r"C:\🚀\目录\文档.txt"
        );
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\UNC\服务器\共享\中文"),
            r"\\服务器\共享\中文"
        );
        assert!(has_windows_device_or_extended_prefix(r"\\?\C:\中文"));
        assert!(has_windows_device_or_extended_prefix(r"\\.\PhysicalDrive0"));
        assert!(has_windows_device_or_extended_prefix(r"\??\C:\Users\Alice"));
        assert!(has_windows_device_or_extended_prefix("//?/C:/Users/Alice"));
        assert!(!has_windows_device_or_extended_prefix(r"C:\Users\Alice\doc.txt"));
        assert_eq!(
            normalize_windows_compare_str(r"\\?\C:/Users/Alice/Desktop/"),
            r"c:\users\alice\desktop"
        );
    }

    #[test]
    fn detects_isolated_windows_home_override() {
        assert!(!is_isolated_windows_home_override(None, None, None));
        assert!(!is_isolated_windows_home_override(
            Some(r"C:\ProgramData\IM.codes\node"),
            Some(r"C:\ProgramData"),
            None
        ));
        assert!(!is_isolated_windows_home_override(
            Some(r"C:\ProgramData\imcodes-node\"),
            Some(r"C:\ProgramData"),
            None
        ));
        assert!(!is_isolated_windows_home_override(
            Some(r"C:\Users\alice\AppData\Local\imcodes\node"),
            Some(r"C:\ProgramData"),
            Some(r"C:\Users\alice\AppData\Local")
        ));
        assert!(is_isolated_windows_home_override(
            Some(r"C:\Users\runneradmin\AppData\Local\Temp\imcodes_test_123"),
            Some(r"C:\ProgramData"),
            Some(r"C:\Users\runneradmin\AppData\Local")
        ));
    }

    #[test]
    fn resolves_program_data_uploads_root_and_ancestors() {
        assert_eq!(
            resolve_windows_program_data_uploads_root(Some(r"D:\ProgramData\"), None),
            PathBuf::from(r"D:\ProgramData\imcodes-node-uploads")
        );
        assert_eq!(
            resolve_windows_program_data_uploads_root(None, Some("E:")),
            PathBuf::from(r"E:\ProgramData\imcodes-node-uploads")
        );
        assert_eq!(
            split_windows_drive_ancestors(
                r"\\?\C:\ProgramData\imcodes-node-uploads\S-1-5-21-1-2-3-1001"
            )
            .unwrap(),
            vec![
                r"C:\".to_string(),
                r"C:\ProgramData".to_string(),
                r"C:\ProgramData\imcodes-node-uploads".to_string(),
                r"C:\ProgramData\imcodes-node-uploads\S-1-5-21-1-2-3-1001".to_string(),
            ]
        );
        assert!(split_windows_drive_ancestors(r"C:\ProgramData\..\evil").is_err());
        assert!(split_windows_drive_ancestors(r"relative\path").is_err());
    }

    #[test]
    fn evaluates_windows_upload_root_and_published_file_acls() {
        let user_sid = "S-1-5-21-100-200-300-1001";
        assert_eq!(
            build_windows_user_upload_dir_sddl(user_sid).unwrap(),
            "O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001200a9;;;S-1-5-21-100-200-300-1001)"
        );

        let dir_aces = vec![
            WindowsAclAce {
                sid: WINDOWS_SYSTEM_SID.into(),
                is_deny: false,
                access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
                flags: ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT,
            },
            WindowsAclAce {
                sid: WINDOWS_ADMINISTRATORS_SID.into(),
                is_deny: false,
                access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
                flags: ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT,
            },
            WindowsAclAce {
                sid: user_sid.into(),
                is_deny: false,
                access_mask: WINDOWS_USER_READ_EXECUTE,
                flags: ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT,
            },
        ];
        assert_eq!(
            evaluate_windows_acl_report(
                Some(WINDOWS_SYSTEM_SID),
                true,
                true,
                &dir_aces,
                Some(user_sid),
                true,
            ),
            Ok(())
        );

        // Inherited ACE must fail closed.
        let mut bad_inherited = dir_aces.clone();
        bad_inherited[2].flags |= ACE_FLAG_INHERITED;
        assert_eq!(
            evaluate_windows_acl_report(
                Some(WINDOWS_SYSTEM_SID),
                true,
                true,
                &bad_inherited,
                Some(user_sid),
                true,
            ),
            Err("inherited_ace_present")
        );

        // User granted FILE_WRITE_DATA (0x0002) or GENERIC_WRITE must fail closed.
        let mut bad_writable = dir_aces.clone();
        bad_writable[2].access_mask |= 0x0002;
        assert_eq!(
            evaluate_windows_acl_report(
                Some(WINDOWS_SYSTEM_SID),
                true,
                true,
                &bad_writable,
                Some(user_sid),
                true,
            ),
            Err("excessive_user_write_rights")
        );

        // Unexpected Users SID (S-1-5-32-545) must fail closed.
        let mut bad_extra = dir_aces.clone();
        bad_extra.push(WindowsAclAce {
            sid: "S-1-5-32-545".into(),
            is_deny: false,
            access_mask: WINDOWS_USER_READ_EXECUTE,
            flags: ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT,
        });
        assert_eq!(
            evaluate_windows_acl_report(
                Some(WINDOWS_SYSTEM_SID),
                true,
                true,
                &bad_extra,
                Some(user_sid),
                true,
            ),
            Err("unexpected_principal")
        );

        // Published file ACL without directory inheritance flags succeeds for is_directory=false.
        let file_aces = vec![
            WindowsAclAce {
                sid: WINDOWS_SYSTEM_SID.into(),
                is_deny: false,
                access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
                flags: 0,
            },
            WindowsAclAce {
                sid: WINDOWS_ADMINISTRATORS_SID.into(),
                is_deny: false,
                access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
                flags: 0,
            },
            WindowsAclAce {
                sid: user_sid.into(),
                is_deny: false,
                access_mask: WINDOWS_USER_READ_EXECUTE,
                flags: 0,
            },
        ];
        assert_eq!(
            evaluate_windows_acl_report(
                Some(WINDOWS_SYSTEM_SID),
                true,
                true,
                &file_aces,
                Some(user_sid),
                false,
            ),
            Ok(())
        );
    }

    #[test]
    fn plans_windows_upload_root_with_local_system_and_imcodes_home_isolation() {
        let svc_state = Path::new(r"C:\ProgramData\IM.codes\node");
        let svc_uploads = Path::new(r"C:\ProgramData\IM.codes\node\uploads");
        let isolated_state = Path::new(r"C:\Users\runneradmin\AppData\Local\Temp\test");
        let isolated_uploads = Path::new(r"C:\Users\runneradmin\AppData\Local\Temp\test\uploads");
        let user_sid = "S-1-5-21-100-200-300-1001";

        // 1. LocalSystem + default install + resolved user SID -> %ProgramData%\imcodes-node-uploads\<sid>
        assert_eq!(
            plan_effective_upload_root_windows(
                true,
                false,
                None,
                svc_state,
                svc_uploads,
                Some(r"C:\ProgramData"),
                Some("C:"),
                Some(user_sid),
            ),
            (
                PathBuf::from(r"C:\ProgramData\imcodes-node-uploads\S-1-5-21-100-200-300-1001"),
                Some(user_sid.to_string()),
                Some(svc_uploads.to_path_buf()),
                false,
            )
        );

        // 2. LocalSystem + default install + unresolved user SID -> fails closed
        assert_eq!(
            plan_effective_upload_root_windows(
                true,
                false,
                None,
                svc_state,
                svc_uploads,
                Some(r"C:\ProgramData"),
                Some("C:"),
                None,
            ),
            (svc_uploads.to_path_buf(), None, None, true)
        );

        // 3a. Isolated IMCODES_HOME override with explicit isolated state_dir -> stays in isolated uploads
        assert_eq!(
            plan_effective_upload_root_windows(
                true,
                true,
                Some(r"C:\Users\runneradmin\AppData\Local\Temp\imcodes_iso"),
                isolated_state,
                isolated_uploads,
                Some(r"C:\ProgramData"),
                Some("C:"),
                Some(user_sid),
            ),
            (isolated_uploads.to_path_buf(), None, None, false)
        );

        // 3b. Isolated IMCODES_HOME override even when state_dir was left at real ProgramData service dir
        //     -> redirects uploads strictly under IMCODES_HOME and never touches ProgramData.
        assert_eq!(
            plan_effective_upload_root_windows(
                true,
                true,
                Some(r"C:\Users\runneradmin\AppData\Local\Temp\imcodes_iso"),
                svc_state,
                svc_uploads,
                Some(r"C:\ProgramData"),
                Some("C:"),
                Some(user_sid),
            ),
            (
                PathBuf::from(r"C:\Users\runneradmin\AppData\Local\Temp\imcodes_iso\uploads"),
                None,
                None,
                false,
            )
        );

        // 4. Non-SYSTEM interactive user -> stays in own uploads root without ACL mutation
        assert_eq!(
            plan_effective_upload_root_windows(
                false,
                false,
                None,
                isolated_state,
                isolated_uploads,
                Some(r"C:\ProgramData"),
                Some("C:"),
                Some(user_sid),
            ),
            (isolated_uploads.to_path_buf(), None, None, false)
        );
    }

    #[test]
    fn windows_sensitive_path_and_hidden_checks_handle_extended_prefixes() {
        let home = r"C:\Users\Alice";
        assert!(!is_windows_canonical_path_allowed(
            r"\\?\C:\Users\Alice\.ssh\id_ed25519",
            Some(home),
        ));
        assert!(!is_windows_canonical_path_allowed(
            r"c:/users/alice/.gnupg/private-keys-v1.d",
            Some(home),
        ));
        assert!(!is_windows_canonical_path_allowed(
            r"\\?\C:\Users\Alice\.PKI\nssdb",
            Some(home),
        ));
        assert!(is_windows_canonical_path_allowed(
            r"\\?\C:\Users\Alice\Documents\report.txt",
            Some(home),
        ));
        assert!(is_windows_hidden_entry("desktop.ini", WINDOWS_FILE_ATTRIBUTE_HIDDEN));
        assert!(is_windows_hidden_entry(".env", 0));
        assert!(!is_windows_hidden_entry("notes.txt", 0));
    }

    #[test]
    fn extracts_windows_find_metadata_for_name_kind_and_respects_stat_caps_without_false_partial() {
        use crate::file_transfer::{DirectoryMetadataMode, DIRECTORY_QUERY_MAX_STAT_ENTRIES};

        // 2024-01-01T00:00:00Z = 1704067200000 ms => Windows ticks = 116444736000000000 + 1704067200000*10000
        let sample_ticks: u64 = 116_444_736_000_000_000 + 1_704_067_200_000 * 10_000;
        let sample_hi = (sample_ticks >> 32) as u32;
        let sample_lo = (sample_ticks & 0xFFFF_FFFF) as u32;

        let birth_ticks: u64 = 116_444_736_000_000_000 + 1_700_000_000_123 * 10_000;
        let birth_hi = (birth_ticks >> 32) as u32;
        let birth_lo = (birth_ticks & 0xFFFF_FFFF) as u32;

        // UNIX epoch 0 (mtime_ms = 0 boundary)
        let epoch_ticks: u64 = 116_444_736_000_000_000;
        let epoch_hi = (epoch_ticks >> 32) as u32;
        let epoch_lo = (epoch_ticks & 0xFFFF_FFFF) as u32;

        let sample_records = vec![
            WinFindEntryInput {
                name: ".".into(),
                dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_DIRECTORY,
                file_size_high: 0,
                file_size_low: 0,
                write_time_high: sample_hi,
                write_time_low: sample_lo,
                creation_time_high: birth_hi,
                creation_time_low: birth_lo,
            },
            WinFindEntryInput {
                name: "..".into(),
                dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_DIRECTORY,
                file_size_high: 0,
                file_size_low: 0,
                write_time_high: sample_hi,
                write_time_low: sample_lo,
                creation_time_high: birth_hi,
                creation_time_low: birth_lo,
            },
            WinFindEntryInput {
                name: "symlink_skip".into(),
                dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT,
                file_size_high: 0,
                file_size_low: 12,
                write_time_high: sample_hi,
                write_time_low: sample_lo,
                creation_time_high: birth_hi,
                creation_time_low: birth_lo,
            },
            WinFindEntryInput {
                name: "folder".into(),
                dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_DIRECTORY,
                file_size_high: 0,
                file_size_low: 99, // folder size must stay None
                write_time_high: sample_hi,
                write_time_low: sample_lo,
                creation_time_high: birth_hi,
                creation_time_low: birth_lo,
            },
            WinFindEntryInput {
                name: "video.mp4".into(),
                dw_file_attributes: 0,
                file_size_high: 1,
                file_size_low: 42,
                write_time_high: epoch_hi,
                write_time_low: epoch_lo,
                creation_time_high: 0, // unavailable creation time -> None
                creation_time_low: 0,
            },
        ];

        // 1. Legacy None mode omits all metadata and filters ., .., and reparse points
        let (none_entries, none_total, none_partial) = build_win_dir_entries_from_find_data(
            sample_records.clone(),
            &[],
            DirectoryMetadataMode::None,
        );
        assert!(!none_partial);
        assert_eq!(none_total, 2);
        assert_eq!(none_entries.len(), 2);
        assert!(none_entries.iter().all(|e| e.size.is_none() && e.mtime_ms.is_none() && e.birthtime_ms.is_none()));

        // 2. PostTruncateOrAll mode (name/kind query) returns full Win32 metadata
        let (all_entries, all_total, all_partial) = build_win_dir_entries_from_find_data(
            sample_records,
            &[],
            DirectoryMetadataMode::PostTruncateOrAll,
        );
        assert!(!all_partial);
        assert_eq!(all_total, 2);
        assert_eq!(all_entries.len(), 2);
        assert_eq!(all_entries[0].name, "folder");
        assert!(all_entries[0].is_dir);
        assert!(all_entries[0].size.is_none());
        assert_eq!(all_entries[0].mtime_ms, Some(1_704_067_200_000));
        assert_eq!(all_entries[0].birthtime_ms, Some(1_700_000_000_123));

        assert_eq!(all_entries[1].name, "video.mp4");
        assert!(!all_entries[1].is_dir);
        assert_eq!(all_entries[1].size, Some((1u64 << 32) | 42u64));
        assert_eq!(all_entries[1].mtime_ms, Some(0));
        assert!(all_entries[1].birthtime_ms.is_none());

        // 3. Large > 5000 directory: PostTruncateOrAll populates all without partial=true,
        //    whereas PreSortCapped caps candidates at DIRECTORY_QUERY_MAX_STAT_ENTRIES, preserves total,
        //    and sets partial=true.
        let large_count = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 50;
        let large_records: Vec<WinFindEntryInput> = (0..large_count)
            .map(|i| WinFindEntryInput {
                name: format!("file_{i:04}.dat"),
                dw_file_attributes: 0,
                file_size_high: 0,
                file_size_low: i as u32,
                write_time_high: sample_hi,
                write_time_low: sample_lo,
                creation_time_high: birth_hi,
                creation_time_low: birth_lo,
            })
            .collect();

        let (win_all, win_all_total, win_all_partial) = build_win_dir_entries_from_find_data(
            large_records.clone(),
            &[],
            DirectoryMetadataMode::PostTruncateOrAll,
        );
        assert!(!win_all_partial);
        assert_eq!(win_all_total, large_count);
        assert_eq!(win_all.len(), large_count);
        assert_eq!(win_all[large_count - 1].mtime_ms, Some(1_704_067_200_000));
        assert_eq!(win_all[large_count - 1].birthtime_ms, Some(1_700_000_000_123));

        let (win_capped, win_capped_total, win_capped_partial) = build_win_dir_entries_from_find_data(
            large_records,
            &[],
            DirectoryMetadataMode::PreSortCapped,
        );
        assert!(win_capped_partial);
        assert_eq!(win_capped_total, large_count);
        assert_eq!(win_capped.len(), DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert!(win_capped.iter().all(|e| e.mtime_ms.is_some()));

        // 4. Filter-before-quota PreSortCapped counterexamples on Windows FindFirstFileExW path:
        //    5,000 non-matching "other_" before 513 (or 1) matching "keep_" must keep partial == false
        //    and preserve metadata on every matching entry; only > 5,000 matching sets partial == true.
        let keep_terms = crate::file_transfer::parse_file_browser_filter("keep_");
        let make_win_other_and_keep = |keep_n: usize| -> Vec<WinFindEntryInput> {
            let mut recs: Vec<WinFindEntryInput> = (0..DIRECTORY_QUERY_MAX_STAT_ENTRIES)
                .map(|i| WinFindEntryInput {
                    name: format!("other_{i:04}.dat"),
                    dw_file_attributes: 0,
                    file_size_high: 0,
                    file_size_low: 10,
                    write_time_high: sample_hi,
                    write_time_low: sample_lo,
                    creation_time_high: birth_hi,
                    creation_time_low: birth_lo,
                })
                .collect();
            for i in 0..keep_n {
                recs.push(WinFindEntryInput {
                    name: format!("keep_{i:04}.dat"),
                    dw_file_attributes: 0,
                    file_size_high: 0,
                    file_size_low: (i + 1) as u32,
                    write_time_high: sample_hi,
                    write_time_low: sample_lo,
                    creation_time_high: birth_hi,
                    creation_time_low: birth_lo,
                });
            }
            recs
        };

        let (win_k513, win_k513_total, win_k513_partial) = build_win_dir_entries_from_find_data(
            make_win_other_and_keep(513),
            &keep_terms,
            DirectoryMetadataMode::PreSortCapped,
        );
        assert!(!win_k513_partial);
        assert_eq!(win_k513_total, 513);
        assert_eq!(win_k513.len(), 513);
        assert!(win_k513.iter().all(|e| {
            e.name.starts_with("keep_")
                && e.size.is_some()
                && e.mtime_ms == Some(1_704_067_200_000)
                && e.birthtime_ms == Some(1_700_000_000_123)
        }));

        let (win_k1, win_k1_total, win_k1_partial) = build_win_dir_entries_from_find_data(
            make_win_other_and_keep(1),
            &keep_terms,
            DirectoryMetadataMode::PreSortCapped,
        );
        assert!(!win_k1_partial);
        assert_eq!(win_k1_total, 1);
        assert_eq!(win_k1.len(), 1);
        assert_eq!(win_k1[0].name, "keep_0000.dat");
        assert_eq!(win_k1[0].size, Some(1));
        assert_eq!(win_k1[0].mtime_ms, Some(1_704_067_200_000));
        assert_eq!(win_k1[0].birthtime_ms, Some(1_700_000_000_123));

        let (win_k_over, win_k_over_total, win_k_over_partial) = build_win_dir_entries_from_find_data(
            make_win_other_and_keep(large_count),
            &keep_terms,
            DirectoryMetadataMode::PreSortCapped,
        );
        assert!(win_k_over_partial);
        assert_eq!(win_k_over_total, large_count);
        assert_eq!(win_k_over.len(), DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        assert!(win_k_over.iter().all(|e| e.mtime_ms.is_some()));
    }
}
