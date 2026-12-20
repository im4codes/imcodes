//! Cross-platform bound-user identity, home/profile directory, `PATH`, and runtime
//! environment resolution shared by `enrollment.rs`, `terminal.rs`, and `exec.rs`.

use std::collections::HashSet;
use std::path::Path;

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

/// Rejects empty, whitespace, path-separator, or `root` Unix binding usernames.
pub fn normalize_non_root_binding_user(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed == "root"
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains(':')
        || trimmed.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Validates an explicit `bound_user` configured in `credential.json` on Unix.
/// Returns `Ok(None)` when `"root"` (explicit root opt-out), `Ok(Some(name))` for
/// valid non-root usernames, or `Err(("spawn_failed", ...))` for malformed names.
#[cfg(unix)]
pub fn validate_explicit_bound_user(raw: &str) -> Result<Option<&str>, (&'static str, String)> {
    let trimmed = raw.trim();
    if raw != trimmed
        || trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains(':')
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err((
            "spawn_failed",
            format!("invalid bound user name '{raw}'"),
        ));
    }
    if trimmed == "root" {
        return Ok(None);
    }
    Ok(Some(trimmed))
}

/// Validates and normalizes a Windows username, rejecting built-in service accounts
/// (`SYSTEM`, `LOCAL SERVICE`, `NETWORK SERVICE`, `DWM-*`, `UMFD-*`, machine `$`).
#[allow(dead_code)]
pub fn normalize_windows_binding_user(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    let leaf = trimmed.rsplit('\\').next().unwrap_or(trimmed).trim();
    if leaf.is_empty() || leaf.ends_with('$') {
        return None;
    }
    let lower_full = trimmed.to_ascii_lowercase();
    let lower_leaf = leaf.to_ascii_lowercase();
    if matches!(
        lower_full.as_str(),
        "system"
            | "nt authority\\system"
            | "local service"
            | "nt authority\\local service"
            | "network service"
            | "nt authority\\network service"
            | "anonymous logon"
            | "nt authority\\anonymous logon"
    ) || matches!(
        lower_leaf.as_str(),
        "system"
            | "local service"
            | "network service"
            | "anonymous logon"
            | "defaultaccount"
            | "guest"
            | "wdagutilityaccount"
    ) || lower_leaf.starts_with("dwm-")
        || lower_leaf.starts_with("umfd-")
    {
        return None;
    }
    Some(leaf.to_string())
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnixTargetUser {
    pub username: String,
    pub uid: libc::uid_t,
    pub gid: libc::gid_t,
    pub supplementary_gids: Vec<libc::gid_t>,
    pub home_dir: String,
    pub login_shell: String,
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnixCurrentUser {
    pub username: String,
    pub uid: libc::uid_t,
    pub gid: libc::gid_t,
    pub home_dir: String,
    pub login_shell: String,
}

#[cfg(unix)]
pub fn validate_non_root_target_uid(
    username: &str,
    uid: libc::uid_t,
) -> Result<(), (&'static str, String)> {
    if uid == 0 {
        return Err((
            "spawn_failed",
            format!("bound user '{username}' resolved to privileged uid 0"),
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub fn resolve_supplementary_gids(
    c_name: &std::ffi::CStr,
    primary_gid: libc::gid_t,
) -> Result<Vec<libc::gid_t>, (&'static str, String)> {
    #[cfg(target_vendor = "apple")]
    type GroupElem = libc::c_int;
    #[cfg(not(target_vendor = "apple"))]
    type GroupElem = libc::gid_t;

    let mut ngroups: libc::c_int = 64;
    let mut groups: Vec<GroupElem> = vec![0; ngroups as usize];
    let rc = unsafe {
        libc::getgrouplist(
            c_name.as_ptr(),
            primary_gid as GroupElem,
            groups.as_mut_ptr(),
            &mut ngroups,
        )
    };
    if rc == -1 {
        let needed = ngroups.max(0) as usize;
        if needed == 0 || needed > 65_536 {
            return Err((
                "spawn_failed",
                format!("failed to resolve supplementary groups (ngroups={ngroups})"),
            ));
        }
        groups.resize(needed, 0);
        let rc2 = unsafe {
            libc::getgrouplist(
                c_name.as_ptr(),
                primary_gid as GroupElem,
                groups.as_mut_ptr(),
                &mut ngroups,
            )
        };
        if rc2 == -1 {
            return Err((
                "spawn_failed",
                "getgrouplist failed resolving supplementary groups".to_string(),
            ));
        }
    }
    let count = ngroups.max(0).min(groups.len() as libc::c_int) as usize;
    let mut resolved: Vec<libc::gid_t> = Vec::with_capacity(count.max(1));
    resolved.push(primary_gid);
    for &g in &groups[..count] {
        let gid_val = g as libc::gid_t;
        if !resolved.contains(&gid_val) {
            resolved.push(gid_val);
        }
    }
    #[cfg(target_vendor = "apple")]
    {
        let max_groups = unsafe { libc::sysconf(libc::_SC_NGROUPS_MAX) };
        let cap = if max_groups > 0 {
            max_groups as usize
        } else {
            16
        };
        resolved.truncate(cap);
    }
    Ok(resolved)
}

#[cfg(unix)]
pub fn unix_dir_mode_allows_enter(
    meta: &std::fs::Metadata,
    uid: libc::uid_t,
    gid: libc::gid_t,
    supplementary_gids: &[libc::gid_t],
) -> bool {
    if !meta.is_dir() {
        return false;
    }
    if uid == 0 {
        return true;
    }
    let mode = meta.mode();
    if meta.uid() == uid {
        return (mode & 0o100) != 0;
    }
    if meta.gid() == gid || supplementary_gids.contains(&meta.gid()) {
        return (mode & 0o010) != 0;
    }
    (mode & 0o001) != 0
}

#[cfg(unix)]
pub fn unix_path_allows_enter(
    path: &Path,
    uid: libc::uid_t,
    gid: libc::gid_t,
    supplementary_gids: &[libc::gid_t],
) -> bool {
    if !path.is_absolute() {
        return false;
    }
    for ancestor in path.ancestors() {
        let Ok(meta) = std::fs::metadata(ancestor) else {
            return false;
        };
        if !unix_dir_mode_allows_enter(&meta, uid, gid, supplementary_gids) {
            return false;
        }
    }
    true
}

#[cfg(unix)]
pub fn resolve_user_home_dir(
    home_dir: &str,
    uid: libc::uid_t,
    gid: libc::gid_t,
    supplementary_gids: &[libc::gid_t],
) -> Result<String, (&'static str, String)> {
    let trimmed = home_dir.trim();
    if trimmed.is_empty()
        || !unix_path_allows_enter(Path::new(trimmed), uid, gid, supplementary_gids)
    {
        return Err((
            "spawn_failed",
            format!("bound user home directory '{home_dir}' is missing or inaccessible"),
        ));
    }
    Ok(trimmed.to_string())
}

#[cfg(unix)]
pub fn lookup_unix_user_by_uid(uid: libc::uid_t) -> Option<UnixCurrentUser> {
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buf = vec![0u8; 4096];
    loop {
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE {
            if buf.len() >= 1024 * 1024 {
                return None;
            }
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        let pw = unsafe { &*result };
        let username = if pw.pw_name.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(pw.pw_name) }
                .to_string_lossy()
                .into_owned()
        };
        let home_dir = if pw.pw_dir.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(pw.pw_dir) }
                .to_string_lossy()
                .into_owned()
        };
        let login_shell = if pw.pw_shell.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(pw.pw_shell) }
                .to_string_lossy()
                .into_owned()
        };
        return Some(UnixCurrentUser {
            username,
            uid: pw.pw_uid,
            gid: pw.pw_gid,
            home_dir,
            login_shell,
        });
    }
}

#[cfg(unix)]
pub fn current_unix_user_info() -> UnixCurrentUser {
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    if let Some(mut info) = lookup_unix_user_by_uid(uid) {
        if info.username.is_empty() {
            info.username = if uid == 0 {
                "root".to_string()
            } else {
                uid.to_string()
            };
        }
        if info.home_dir.trim().is_empty() {
            info.home_dir = if uid == 0 {
                "/root".to_string()
            } else {
                "/".to_string()
            };
        }
        return info;
    }
    let fallback_user = std::env::var("USER")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if uid == 0 {
                "root".to_string()
            } else {
                uid.to_string()
            }
        });
    UnixCurrentUser {
        username: fallback_user,
        uid,
        gid,
        home_dir: if uid == 0 {
            "/root".to_string()
        } else {
            std::env::var("HOME")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/".to_string())
        },
        login_shell: std::env::var("SHELL").unwrap_or_default(),
    }
}

#[cfg(unix)]
pub fn lookup_unix_user(username: &str) -> Result<UnixTargetUser, (&'static str, String)> {
    let c_name = std::ffi::CString::new(username).map_err(|_| {
        (
            "spawn_failed",
            format!("invalid bound user name '{username}'"),
        )
    })?;
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buf = vec![0u8; 4096];
    loop {
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwnam_r(
                c_name.as_ptr(),
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE {
            if buf.len() >= 1024 * 1024 {
                return Err((
                    "spawn_failed",
                    format!("passwd buffer overflow looking up bound user '{username}'"),
                ));
            }
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 {
            return Err((
                "spawn_failed",
                format!(
                    "failed to look up bound user '{username}': {}",
                    std::io::Error::from_raw_os_error(rc)
                ),
            ));
        }
        if result.is_null() {
            return Err((
                "spawn_failed",
                format!("bound user '{username}' does not exist"),
            ));
        }
        let pw = unsafe { &*result };
        validate_non_root_target_uid(username, pw.pw_uid)?;
        let supplementary_gids = resolve_supplementary_gids(&c_name, pw.pw_gid)?;
        let raw_home = if pw.pw_dir.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(pw.pw_dir) }
                .to_string_lossy()
                .into_owned()
        };
        let home_dir =
            resolve_user_home_dir(&raw_home, pw.pw_uid, pw.pw_gid, &supplementary_gids)?;
        let login_shell = if pw.pw_shell.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(pw.pw_shell) }
                .to_string_lossy()
                .into_owned()
        };
        return Ok(UnixTargetUser {
            username: username.to_string(),
            uid: pw.pw_uid,
            gid: pw.pw_gid,
            supplementary_gids,
            home_dir,
            login_shell,
        });
    }
}

#[cfg(unix)]
pub fn resolve_target_user_cwd(
    explicit_cwd: Option<String>,
    target_user: &UnixTargetUser,
) -> Result<String, (&'static str, String)> {
    match explicit_cwd {
        Some(dir) => Ok(dir),
        None => resolve_user_home_dir(
            &target_user.home_dir,
            target_user.uid,
            target_user.gid,
            &target_user.supplementary_gids,
        ),
    }
}

#[cfg(unix)]
pub const TRUSTED_UNIX_ROOT_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

#[cfg(unix)]
pub fn trusted_unix_env_bin() -> &'static str {
    for candidate in ["/usr/bin/env", "/bin/env"] {
        if Path::new(candidate).is_file() {
            return candidate;
        }
    }
    "/usr/bin/env"
}

#[cfg(unix)]
#[allow(dead_code)]
pub fn trusted_unix_shell_path(shell: &str) -> &'static str {
    match shell {
        "bash" => {
            for candidate in ["/bin/bash", "/usr/bin/bash"] {
                if Path::new(candidate).is_file() {
                    return candidate;
                }
            }
            "/bin/bash"
        }
        "sh" => {
            for candidate in ["/bin/sh", "/usr/bin/sh"] {
                if Path::new(candidate).is_file() {
                    return candidate;
                }
            }
            "/bin/sh"
        }
        _ => "/bin/sh",
    }
}

#[cfg(unix)]
pub fn trusted_unix_wrapper_env(effective_user: &UnixCurrentUser) -> Vec<(&'static str, String)> {
    let home = if effective_user.home_dir.trim().is_empty() {
        if effective_user.uid == 0 {
            "/root".to_string()
        } else {
            "/".to_string()
        }
    } else {
        effective_user.home_dir.trim().to_string()
    };
    let user = if effective_user.username.trim().is_empty() {
        if effective_user.uid == 0 {
            "root".to_string()
        } else {
            effective_user.uid.to_string()
        }
    } else {
        effective_user.username.trim().to_string()
    };
    vec![
        ("HOME", home),
        ("USER", user.clone()),
        ("LOGNAME", user),
        ("PATH", TRUSTED_UNIX_ROOT_PATH.to_string()),
    ]
}

#[cfg(unix)]
pub fn wrap_command_with_child_env(
    program: &str,
    args: &[String],
    child_env: &[(&str, String)],
    extra_env: &[(String, String)],
    env_remove: &[&str],
) -> (String, Vec<String>) {
    let mut out = Vec::with_capacity(
        env_remove.len() * 2 + child_env.len() + extra_env.len() + 1 + args.len(),
    );
    for key in env_remove {
        out.push("-u".to_string());
        out.push((*key).to_string());
    }
    for (k, v) in child_env {
        out.push(format!("{k}={v}"));
    }
    for (k, v) in extra_env {
        out.push(format!("{k}={v}"));
    }
    out.push(program.to_string());
    out.extend(args.iter().cloned());
    (trusted_unix_env_bin().to_string(), out)
}

#[cfg(unix)]
pub fn resolve_bound_user_with_lookup(
    effective_uid: libc::uid_t,
    is_root: bool,
    bound_user: Option<&str>,
    lookup: impl Fn(&str) -> Result<UnixTargetUser, (&'static str, String)>,
) -> Result<Option<UnixTargetUser>, (&'static str, String)> {
    let Some(raw) = bound_user else {
        return Ok(None);
    };
    let Some(username) = validate_explicit_bound_user(raw)? else {
        if is_root {
            return Ok(None);
        }
        return Err((
            "spawn_failed",
            format!(
                "configured boundUser 'root' requires root privileges (running uid {effective_uid})"
            ),
        ));
    };
    let target = lookup(username)?;
    if is_root {
        return Ok(Some(target));
    }
    if target.uid == effective_uid {
        return Ok(None);
    }
    Err((
        "spawn_failed",
        format!(
            "configured boundUser '{username}' (uid {}) does not match running uid {effective_uid} and process lacks root privileges",
            target.uid
        ),
    ))
}

#[cfg(unix)]
pub fn resolve_bound_user_for_spawn_with(
    is_root: bool,
    bound_user: Option<&str>,
) -> Result<Option<UnixTargetUser>, (&'static str, String)> {
    let effective_uid = if is_root {
        0
    } else {
        unsafe { libc::geteuid() }
    };
    resolve_bound_user_with_lookup(effective_uid, is_root, bound_user, lookup_unix_user)
}

/// Builds a baseline Unix `PATH` that preserves any custom leading user entries, injects
/// missing standard/Homebrew/`~/.local/bin` directories ahead of minimal OS system bins,
/// and deduplicates entries in order.
pub fn build_unix_baseline_path(
    existing_path: Option<&str>,
    home_dir: Option<&str>,
    is_macos: bool,
) -> String {
    let mut existing: Vec<String> = existing_path
        .unwrap_or("")
        .split(':')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();

    let mut preferred: Vec<String> = Vec::new();
    if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty() && *s != "/") {
        preferred.push(format!("{home}/.local/bin"));
        preferred.push(format!("{home}/.cargo/bin"));
    }
    if is_macos {
        preferred.extend([
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            "/usr/local/bin".to_string(),
            "/usr/local/sbin".to_string(),
        ]);
    } else {
        preferred.extend([
            "/usr/local/sbin".to_string(),
            "/usr/local/bin".to_string(),
        ]);
    }
    let system_bins = ["/usr/sbin", "/usr/bin", "/sbin", "/bin"];

    let existing_set: HashSet<String> = existing.iter().cloned().collect();
    let missing_preferred: Vec<String> = preferred
        .into_iter()
        .filter(|p| !existing_set.contains(p))
        .collect();

    let insert_idx = existing
        .iter()
        .position(|p| system_bins.contains(&p.as_str()))
        .unwrap_or(existing.len());

    let mut combined = Vec::with_capacity(existing.len() + missing_preferred.len() + system_bins.len());
    combined.extend(existing.drain(..insert_idx));
    combined.extend(missing_preferred);
    combined.extend(existing);
    for sys in system_bins {
        combined.push(sys.to_string());
    }

    let mut seen = HashSet::with_capacity(combined.len());
    let mut deduped = Vec::with_capacity(combined.len());
    for entry in combined {
        if seen.insert(entry.clone()) {
            deduped.push(entry);
        }
    }
    deduped.join(":")
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnixRuntimeEnvPlan {
    pub env: Vec<(&'static str, String)>,
    pub env_remove: Vec<&'static str>,
    pub cwd: Option<String>,
}

/// Computes `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `XDG_RUNTIME_DIR` hygiene, and
/// default `cwd` for both privilege-dropped (`target_user = Some`) and non-dropped
/// (`target_user = None`, including root-only / systemd user services) Unix spawns.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn resolve_unix_runtime_env_and_cwd_inner(
    is_root: bool,
    target_user: Option<&UnixTargetUser>,
    effective_user: &UnixCurrentUser,
    explicit_cwd: Option<&str>,
    shell_executable: &str,
    existing_path: Option<&str>,
    existing_home: Option<&str>,
    existing_user: Option<&str>,
    existing_logname: Option<&str>,
    existing_shell: Option<&str>,
    existing_xdg_runtime_dir: Option<&str>,
    is_macos: bool,
    dir_exists: impl Fn(&str) -> bool,
    target_cwd_resolver: impl Fn(Option<String>, &UnixTargetUser) -> Result<String, (&'static str, String)>,
) -> Result<UnixRuntimeEnvPlan, (&'static str, String)> {
    let mut env = Vec::with_capacity(5);
    let mut env_remove = Vec::new();

    if let Some(user) = target_user {
        let cwd = target_cwd_resolver(explicit_cwd.map(str::to_string), user)?;
        let path = build_unix_baseline_path(existing_path, Some(&user.home_dir), is_macos);
        env.push(("HOME", user.home_dir.clone()));
        env.push(("USER", user.username.clone()));
        env.push(("LOGNAME", user.username.clone()));
        env.push(("SHELL", shell_executable.to_string()));
        env.push(("PATH", path));
        if let Some(xdg) = existing_xdg_runtime_dir {
            if xdg == "/run/user/0" || xdg.starts_with("/run/user/0/") {
                env_remove.push("XDG_RUNTIME_DIR");
            }
        }
        return Ok(UnixRuntimeEnvPlan {
            env,
            env_remove,
            cwd: Some(cwd),
        });
    }

    let home = {
        let pw_home = effective_user.home_dir.trim();
        if !pw_home.is_empty() {
            pw_home.to_string()
        } else if !is_root {
            existing_home
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| "/".to_string())
        } else if effective_user.uid == 0 {
            "/root".to_string()
        } else {
            "/".to_string()
        }
    };
    let user = {
        let pw_user = effective_user.username.trim();
        if !pw_user.is_empty() {
            pw_user.to_string()
        } else {
            existing_user
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    if effective_user.uid == 0 {
                        "root".to_string()
                    } else {
                        effective_user.uid.to_string()
                    }
                })
        }
    };
    let logname = {
        let pw_user = effective_user.username.trim();
        if !pw_user.is_empty() {
            pw_user.to_string()
        } else {
            existing_logname
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| user.clone())
        }
    };
    let shell = {
        let exec_trim = shell_executable.trim();
        if !exec_trim.is_empty() {
            exec_trim.to_string()
        } else {
            existing_shell
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| "/bin/sh".to_string())
        }
    };
    let path = build_unix_baseline_path(existing_path, Some(&home), is_macos);

    env.push(("HOME", home.clone()));
    env.push(("USER", user));
    env.push(("LOGNAME", logname));
    env.push(("SHELL", shell));
    env.push(("PATH", path));

    let cwd = match explicit_cwd {
        Some(dir) => Some(dir.to_string()),
        None => {
            if dir_exists(&home) {
                Some(home)
            } else {
                None
            }
        }
    };

    Ok(UnixRuntimeEnvPlan {
        env,
        env_remove,
        cwd,
    })
}

/// Computes Unix runtime environment and working directory using real filesystem checks
/// (including `unix_path_allows_enter` permission checks for privilege-dropped target users).
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub fn resolve_unix_runtime_env_and_cwd(
    is_root: bool,
    target_user: Option<&UnixTargetUser>,
    effective_user: &UnixCurrentUser,
    explicit_cwd: Option<&str>,
    shell_executable: &str,
    existing_path: Option<&str>,
    existing_home: Option<&str>,
    existing_user: Option<&str>,
    existing_logname: Option<&str>,
    existing_shell: Option<&str>,
    existing_xdg_runtime_dir: Option<&str>,
    is_macos: bool,
) -> Result<UnixRuntimeEnvPlan, (&'static str, String)> {
    resolve_unix_runtime_env_and_cwd_inner(
        is_root,
        target_user,
        effective_user,
        explicit_cwd,
        shell_executable,
        existing_path,
        existing_home,
        existing_user,
        existing_logname,
        existing_shell,
        existing_xdg_runtime_dir,
        is_macos,
        |d| Path::new(d).is_dir(),
        resolve_target_user_cwd,
    )
}

/// Pure testable variant of `resolve_unix_runtime_env_and_cwd` honoring the injected `dir_exists`
/// predicate for both privilege-dropped (`target_user = Some`) and non-dropped (`None`) spawns.
#[cfg(unix)]
#[allow(clippy::too_many_arguments, dead_code)]
pub fn resolve_unix_runtime_env_and_cwd_with(
    is_root: bool,
    target_user: Option<&UnixTargetUser>,
    effective_user: &UnixCurrentUser,
    explicit_cwd: Option<&str>,
    shell_executable: &str,
    existing_path: Option<&str>,
    existing_home: Option<&str>,
    existing_user: Option<&str>,
    existing_logname: Option<&str>,
    existing_shell: Option<&str>,
    existing_xdg_runtime_dir: Option<&str>,
    is_macos: bool,
    dir_exists: impl Fn(&str) -> bool,
) -> Result<UnixRuntimeEnvPlan, (&'static str, String)> {
    resolve_unix_runtime_env_and_cwd_inner(
        is_root,
        target_user,
        effective_user,
        explicit_cwd,
        shell_executable,
        existing_path,
        existing_home,
        existing_user,
        existing_logname,
        existing_shell,
        existing_xdg_runtime_dir,
        is_macos,
        &dir_exists,
        |explicit, user| match explicit {
            Some(dir) => Ok(dir),
            None => {
                let trimmed = user.home_dir.trim();
                if trimmed.is_empty() || !dir_exists(trimmed) {
                    Err((
                        "spawn_failed",
                        format!(
                            "bound user home directory '{}' is missing or inaccessible",
                            user.home_dir
                        ),
                    ))
                } else {
                    Ok(trimmed.to_string())
                }
            }
        },
    )
}

/// Checks whether a login shell path from `/etc/passwd` represents a non-login / disabled shell.
pub fn is_nologin_shell(shell: &str) -> bool {
    let trimmed = shell.trim();
    if trimmed.is_empty() {
        return true;
    }
    let name = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(trimmed);
    matches!(
        name,
        "nologin" | "false" | "sync" | "halt" | "shutdown" | "poweroff"
    )
}

/// Pure testable selector for unambiguous single-user Linux systems from `/etc/passwd`.
/// Returns `Some(username)` ONLY when there is exactly ONE interactive human user
/// (`uid >= 1000 && uid < 65534`, non-system home directory that exists, valid non-nologin shell).
/// Multi-user servers (>1) or pure root-only hosts (0) return `None`.
pub fn select_unambiguous_linux_user_from_passwd(
    passwd_content: &str,
    home_exists: impl Fn(&str) -> bool,
) -> Option<String> {
    let mut matches: Vec<String> = Vec::new();
    for line in passwd_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut fields = trimmed.split(':');
        let Some(name) = fields.next() else { continue };
        let _pw = fields.next();
        let Some(uid_str) = fields.next() else { continue };
        let _gid = fields.next();
        let _gecos = fields.next();
        let Some(home) = fields.next() else { continue };
        let Some(shell) = fields.next() else { continue };

        let Ok(uid) = uid_str.parse::<u32>() else { continue };
        if !(1000..65534).contains(&uid) || name == "nobody" {
            continue;
        }
        let Some(valid_name) = normalize_non_root_binding_user(Some(name)) else {
            continue;
        };
        let home_trimmed = home.trim();
        if home_trimmed.is_empty()
            || !home_trimmed.starts_with('/')
            || home_trimmed == "/"
            || home_trimmed == "/nonexistent"
            || home_trimmed.starts_with("/var/")
            || home_trimmed.starts_with("/run/")
            || !home_exists(home_trimmed)
        {
            continue;
        }
        let shell_trimmed = shell.trim();
        if is_nologin_shell(shell_trimmed) || !shell_trimmed.starts_with('/') {
            continue;
        }
        if !matches.contains(&valid_name) {
            matches.push(valid_name);
        }
    }
    if matches.len() == 1 {
        matches.into_iter().next()
    } else {
        None
    }
}

/// Pure testable selector for unambiguous active systemd session owner under `/run/systemd/sessions/*`.
/// Only selects a non-root user if all `STATE=active` human sessions belong to a single username.
#[allow(dead_code)]
pub fn select_unambiguous_active_systemd_session_user(
    session_files: &[&str],
) -> Option<String> {
    let mut active_users: Vec<String> = Vec::new();
    for content in session_files {
        let mut state: Option<&str> = None;
        let mut user: Option<&str> = None;
        let mut class: Option<&str> = None;
        for line in content.lines() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("STATE=") {
                state = Some(val.trim());
            } else if let Some(val) = trimmed.strip_prefix("USER=") {
                user = Some(val.trim());
            } else if let Some(val) = trimmed.strip_prefix("CLASS=") {
                class = Some(val.trim());
            }
        }
        if state != Some("active") {
            continue;
        }
        if matches!(class, Some("greeter" | "lock-screen" | "manager-early")) {
            continue;
        }
        if let Some(valid) = normalize_non_root_binding_user(user) {
            if !active_users.contains(&valid) {
                active_users.push(valid);
            }
        }
    }
    if active_users.len() == 1 {
        active_users.into_iter().next()
    } else {
        None
    }
}

/// Pure testable selector for unambiguous macOS `/Users/*` local interactive account.
pub fn select_unambiguous_macos_user_candidate(candidates: &[(&str, u32, &str, &str)]) -> Option<String> {
    let mut matches: Vec<String> = Vec::new();
    for &(name, uid, home, shell) in candidates {
        if uid < 500 || name.starts_with('_') || name == "nobody" {
            continue;
        }
        let Some(valid_name) = normalize_non_root_binding_user(Some(name)) else {
            continue;
        };
        if !home.starts_with("/Users/") || is_nologin_shell(shell) {
            continue;
        }
        if !matches.contains(&valid_name) {
            matches.push(valid_name);
        }
    }
    if matches.len() == 1 {
        matches.into_iter().next()
    } else {
        None
    }
}

/// Pure testable predicate identifying headless Linux AIKVM appliances so root-managed
/// hardware appliances do not auto-bind to a leftover non-root `/etc/passwd` account.
pub fn is_linux_aikvm_appliance_with(
    onekvm_db_exists: bool,
    has_kvm_env: bool,
    has_udc_entry: bool,
    has_video_dev: bool,
) -> bool {
    onekvm_db_exists || has_kvm_env || (has_udc_entry && has_video_dev)
}

#[cfg(target_os = "linux")]
pub fn is_linux_aikvm_appliance() -> bool {
    let onekvm_db_exists = Path::new("/etc/one-kvm/one-kvm.db").exists();
    let has_kvm_env = [
        "IMCODES_KVM_BACKEND",
        "IMCODES_KVM_DRIVER",
        "IMCODES_KVM_ATX_POWER_GPIO",
    ]
    .iter()
    .any(|k| {
        std::env::var(k)
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    });
    let has_udc_entry = std::fs::read_dir("/sys/class/udc")
        .ok()
        .is_some_and(|mut it| it.any(|e| e.is_ok()));
    let has_video_dev = std::fs::read_dir("/dev").ok().is_some_and(|it| {
        it.flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("video"))
    });
    is_linux_aikvm_appliance_with(onekvm_db_exists, has_kvm_env, has_udc_entry, has_video_dev)
}

#[cfg(target_os = "linux")]
pub fn detect_active_systemd_session_binding_user() -> Option<String> {
    let entries = std::fs::read_dir("/run/systemd/sessions").ok()?;
    let mut contents = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if let Ok(s) = std::fs::read_to_string(&p) {
                contents.push(s);
            }
        }
    }
    let refs: Vec<&str> = contents.iter().map(String::as_str).collect();
    let u = select_unambiguous_active_systemd_session_user(&refs)?;
    if lookup_unix_user(&u).is_ok() {
        Some(u)
    } else {
        None
    }
}

/// Detects an unambiguous primary non-root user on macOS/Linux when running as `root`
/// without `SUDO_USER`/`DOAS_USER` (e.g. LaunchDaemon / systemd restart or upgraded installs).
#[cfg(unix)]
pub fn detect_unambiguous_host_binding_user() -> Option<String> {
    if unsafe { libc::geteuid() } != 0 {
        return None;
    }

    #[cfg(target_os = "macos")]
    {
        // 1. Active GUI console owner via `/dev/console` uid.
        if let Ok(meta) = std::fs::metadata("/dev/console") {
            let console_uid = meta.uid();
            if console_uid >= 500 {
                if let Some(info) = lookup_unix_user_by_uid(console_uid) {
                    if !info.username.starts_with('_')
                        && normalize_non_root_binding_user(Some(&info.username)).is_some()
                        && Path::new(&info.home_dir).is_dir()
                    {
                        return Some(info.username);
                    }
                }
            }
        }
        // 2. Fallback for headless macOS before login: single interactive account under `/Users/*`.
        let Ok(entries) = std::fs::read_dir("/Users") else {
            return None;
        };
        let mut raw_candidates = Vec::new();
        for entry in entries.flatten() {
            let fname = entry.file_name();
            let Some(name) = fname.to_str() else { continue };
            if name.starts_with('.') || matches!(name, "Shared" | "Guest" | "Deleted Users") {
                continue;
            }
            if !entry.path().is_dir() {
                continue;
            }
            if let Ok(target) = lookup_unix_user(name) {
                raw_candidates.push((target.username, target.uid, target.home_dir, target.login_shell));
            }
        }
        let refs: Vec<(&str, u32, &str, &str)> = raw_candidates
            .iter()
            .map(|(n, u, h, s)| (n.as_str(), *u as u32, h.as_str(), s.as_str()))
            .collect();
        return select_unambiguous_macos_user_candidate(&refs);
    }

    #[cfg(target_os = "linux")]
    {
        // 1. Check unambiguous single active non-root systemd session if available.
        if let Some(u) = detect_active_systemd_session_binding_user() {
            return Some(u);
        }
        // 2. Fallback: unambiguous single human UID>=1000 user in `/etc/passwd` with real home dir.
        if let Ok(passwd) = std::fs::read_to_string("/etc/passwd") {
            return select_unambiguous_linux_user_from_passwd(&passwd, |h| Path::new(h).is_dir());
        }
        None
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Pure testable selector for unambiguous single Windows user profile under `C:\Users\*`.
/// Each candidate is `(folder_name, has_ntuser_dat)`.
pub fn select_unambiguous_windows_user_from_profiles(
    candidates: &[(String, bool)],
) -> Option<String> {
    let mut matches: Vec<String> = Vec::new();
    for (name, has_ntuser) in candidates {
        if !*has_ntuser {
            continue;
        }
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || lower.starts_with('.')
            || matches!(
                lower.as_str(),
                "public"
                    | "default"
                    | "default user"
                    | "all users"
                    | "defaultapppool"
                    | "administrator.bak"
            )
            || lower.starts_with("mssql")
            || lower.starts_with("default.")
        {
            continue;
        }
        if let Some(valid) = normalize_windows_binding_user(Some(name)) {
            if !matches.iter().any(|m| m.eq_ignore_ascii_case(&valid)) {
                matches.push(valid);
            }
        }
    }
    if matches.len() == 1 {
        matches.into_iter().next()
    } else {
        None
    }
}

/// Merges Windows user `PATH` entries ahead of system `PATH` entries, case-insensitively
/// deduplicating and excluding `systemprofile` paths.
pub fn merge_windows_path(
    user_path: Option<&str>,
    system_path: Option<&str>,
    profile_dir: Option<&str>,
    extra_existing_user_bins: &[String],
) -> String {
    let mut combined = Vec::new();
    let expand_profile = |raw: &str| -> String {
        if let Some(prof) = profile_dir {
            raw.replace("%USERPROFILE%", prof)
                .replace("%userprofile%", prof)
        } else {
            raw.to_string()
        }
    };
    let push_list = |raw: Option<&str>, out: &mut Vec<String>| {
        let Some(val) = raw else { return };
        for part in val.split(';') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let expanded = expand_profile(trimmed);
            if expanded.to_ascii_lowercase().contains("systemprofile") {
                continue;
            }
            out.push(expanded);
        }
    };

    push_list(user_path, &mut combined);
    for extra in extra_existing_user_bins {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            combined.push(trimmed.to_string());
        }
    }
    push_list(system_path, &mut combined);

    let mut seen = HashSet::with_capacity(combined.len());
    let mut deduped = Vec::with_capacity(combined.len());
    for entry in combined {
        if seen.insert(entry.to_ascii_lowercase()) {
            deduped.push(entry);
        }
    }
    deduped.join(";")
}

fn split_windows_profile_drive(profile_dir: &str) -> Option<(String, String)> {
    let bytes = profile_dir.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = profile_dir[..2].to_string();
        let path = profile_dir[2..].to_string();
        Some((drive, path))
    } else {
        None
    }
}

/// Returns a validated drive-anchored Windows `%SystemRoot%` (defaulting to `C:\Windows`).
#[allow(dead_code)]
pub fn trusted_windows_system_root() -> String {
    if let Ok(raw) = std::env::var("SystemRoot") {
        let trimmed = raw.trim().trim_end_matches(['\\', '/']).replace('/', "\\");
        let bytes = trimmed.as_bytes();
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
        {
            return trimmed;
        }
    }
    r"C:\Windows".to_string()
}

/// Returns the trusted absolute path to `cmd.exe` under `%SystemRoot%\System32`.
#[allow(dead_code)]
pub fn trusted_windows_cmd_path() -> String {
    format!(r"{}\System32\cmd.exe", trusted_windows_system_root())
}

/// Returns the trusted absolute path to `chcp.com` under `%SystemRoot%\System32`.
#[allow(dead_code)]
pub fn trusted_windows_chcp_path() -> String {
    format!(r"{}\System32\chcp.com", trusted_windows_system_root())
}

/// Returns the trusted absolute path to `powershell.exe` under `%SystemRoot%\System32\WindowsPowerShell\v1.0`.
#[allow(dead_code)]
pub fn trusted_windows_powershell_path() -> String {
    format!(
        r"{}\System32\WindowsPowerShell\v1.0\powershell.exe",
        trusted_windows_system_root()
    )
}

/// Encodes a PowerShell script as UTF-16LE base64 for `powershell.exe -EncodedCommand`.
#[allow(dead_code)]
pub fn encode_powershell_encoded_command(script: &str) -> String {
    use base64::Engine as _;
    let utf16_bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16_bytes)
}

/// Sanitizes a Windows `PATH` for elevated (`LocalSystem`) processes by stripping user-profile,
/// relative (`.`), UNC, and user-writable subdirectories (`\Users\...`, `%USERPROFILE%`, `.local\bin`, `.cargo\bin`, etc.).
pub fn sanitize_trusted_system_windows_path(
    process_path: Option<&str>,
    user_profile_dir: Option<&str>,
) -> String {
    let profile_lower = user_profile_dir
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| p.trim_end_matches(['\\', '/']).replace('/', "\\").to_ascii_lowercase());

    let is_user_writable_entry = |entry: &str| -> bool {
        let cleaned = entry.trim().trim_matches('"');
        if cleaned.is_empty() {
            return true;
        }
        let norm = cleaned.trim_end_matches(['\\', '/']).replace('/', "\\").to_ascii_lowercase();
        let bytes = norm.as_bytes();
        let is_drive_rooted =
            bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
        if !is_drive_rooted {
            return true;
        }
        if norm.contains("\\users\\")
            || norm.ends_with("\\users")
            || norm.starts_with("%userprofile%")
            || norm.starts_with("%appdata%")
            || norm.starts_with("%localappdata%")
            || norm.ends_with("\\.local\\bin")
            || norm.ends_with("\\.cargo\\bin")
            || norm.contains("\\appdata\\")
        {
            return true;
        }
        if let Some(ref prof) = profile_lower {
            if norm == *prof || norm.starts_with(&format!("{prof}\\")) {
                return true;
            }
        }
        false
    };

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in process_path.unwrap_or("").split(';') {
        let trimmed = raw.trim().trim_matches('"');
        if trimmed.is_empty() || is_user_writable_entry(trimmed) {
            continue;
        }
        let key = trimmed.trim_end_matches(['\\', '/']).to_ascii_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    out.join(";")
}

/// Selects the matching active WTS session for launching a Windows interactive terminal under a
/// user token, preferring an active console session when eligible and refusing cross-user matches.
pub fn select_windows_terminal_token_session(
    bound_user: Option<&str>,
    active_console_sid: Option<u32>,
    sessions: &[(u32, &str, bool)],
) -> Option<(u32, String)> {
    let valid_sessions: Vec<(u32, String)> = sessions
        .iter()
        .filter(|(sid, _, has_token)| *sid > 0 && *has_token)
        .filter_map(|(sid, raw_user, _)| {
            normalize_windows_binding_user(Some(raw_user)).map(|u| (*sid, u))
        })
        .collect();

    if let Some(raw_bound) = bound_user {
        let target = normalize_windows_binding_user(Some(raw_bound))?;
        if let Some(console_sid) = active_console_sid {
            if let Some(hit) = valid_sessions
                .iter()
                .find(|(sid, u)| *sid == console_sid && u.eq_ignore_ascii_case(&target))
            {
                return Some(hit.clone());
            }
        }
        return valid_sessions
            .into_iter()
            .find(|(_, u)| u.eq_ignore_ascii_case(&target));
    }

    if let Some(console_sid) = active_console_sid {
        if let Some(hit) = valid_sessions.iter().find(|(sid, _)| *sid == console_sid) {
            return Some(hit.clone());
        }
    }

    let mut unique_users: Vec<(u32, String)> = Vec::new();
    for (sid, u) in valid_sessions {
        if !unique_users.iter().any(|(_, prev)| prev.eq_ignore_ascii_case(&u)) {
            unique_users.push((sid, u));
        }
    }
    if unique_users.len() == 1 {
        unique_users.into_iter().next()
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsUserEnvPlan {
    pub env: Vec<(String, String)>,
    pub default_cwd: Option<String>,
}

/// Pure Windows user environment & `cwd` planner.
/// When `impersonating_user_token` is false while `is_system` is true (e.g., `exec_remote` staying
/// `LocalSystem` or headless fallback), user-writable directories are excluded from `PATH`.
#[allow(clippy::too_many_arguments)]
pub fn plan_windows_user_env(
    is_system: bool,
    impersonating_user_token: bool,
    resolved_username: Option<&str>,
    resolved_profile_dir: Option<&str>,
    token_env: &[(String, String)],
    process_userprofile: Option<&str>,
    process_home: Option<&str>,
    process_path: Option<&str>,
    explicit_cwd: Option<&str>,
    dir_exists: impl Fn(&str) -> bool,
) -> WindowsUserEnvPlan {
    let allow_user_search_path = !is_system || impersonating_user_token;
    let is_system_profile_path = |p: &str| {
        p.to_ascii_lowercase().contains("systemprofile")
    };

    let effective_profile = resolved_profile_dir
        .map(str::trim)
        .filter(|p| !p.is_empty() && !is_system_profile_path(p) && dir_exists(p))
        .map(String::from)
        .or_else(|| {
            if !is_system {
                process_userprofile
                    .map(str::trim)
                    .filter(|p| !p.is_empty() && !is_system_profile_path(p) && dir_exists(p))
                    .map(String::from)
            } else {
                None
            }
        });

    let mut env: Vec<(String, String)> = Vec::new();

    if let Some(ref profile) = effective_profile {
        env.push(("USERPROFILE".to_string(), profile.clone()));
        let keep_proc_home = !is_system
            && process_home
                .map(str::trim)
                .is_some_and(|h| !h.is_empty() && !is_system_profile_path(h));
        let home_val = if keep_proc_home {
            process_home.unwrap().trim().to_string()
        } else {
            profile.clone()
        };
        env.push(("HOME".to_string(), home_val));

        if let Some(user) = resolved_username.and_then(|u| normalize_windows_binding_user(Some(u))) {
            env.push(("USERNAME".to_string(), user));
        } else if let Some(leaf) = Path::new(profile).file_name().and_then(|s| s.to_str()) {
            if let Some(user) = normalize_windows_binding_user(Some(leaf)) {
                env.push(("USERNAME".to_string(), user));
            }
        }

        if let Some((drive, homepath)) = split_windows_profile_drive(profile) {
            env.push(("HOMEDRIVE".to_string(), drive));
            env.push(("HOMEPATH".to_string(), homepath));
        }

        let find_token_var = |key: &str| -> Option<String> {
            token_env
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.clone())
                .filter(|v| !v.trim().is_empty())
        };

        let roaming = find_token_var("APPDATA")
            .unwrap_or_else(|| format!("{profile}\\AppData\\Roaming"));
        if dir_exists(&roaming) {
            env.push(("APPDATA".to_string(), roaming));
        }

        let local_app = find_token_var("LOCALAPPDATA")
            .unwrap_or_else(|| format!("{profile}\\AppData\\Local"));
        if dir_exists(&local_app) {
            env.push(("LOCALAPPDATA".to_string(), local_app.clone()));
        }

        let temp_dir = find_token_var("TEMP")
            .or_else(|| find_token_var("TMP"))
            .unwrap_or_else(|| format!("{local_app}\\Temp"));
        if dir_exists(&temp_dir) {
            env.push(("TEMP".to_string(), temp_dir.clone()));
            env.push(("TMP".to_string(), temp_dir));
        }

        if allow_user_search_path {
            let mut extra_bins = Vec::new();
            for rel in [".local\\bin", ".cargo\\bin"] {
                let candidate = format!("{profile}\\{rel}");
                if dir_exists(&candidate) {
                    extra_bins.push(candidate);
                }
            }
            let user_path = find_token_var("PATH");
            let merged_path =
                merge_windows_path(user_path.as_deref(), process_path, Some(profile), &extra_bins);
            if !merged_path.is_empty() {
                env.push(("PATH".to_string(), merged_path));
            }
        } else {
            // Prevent elevated SYSTEM shells (cmd.exe / SearchPath) from implicitly searching
            // user-writable cwd before PATH when running in user profile directories.
            env.push((
                "NoDefaultCurrentDirectoryInExePath".to_string(),
                "1".to_string(),
            ));
            let trusted_path =
                sanitize_trusted_system_windows_path(process_path, Some(profile));
            if !trusted_path.is_empty() {
                env.push(("PATH".to_string(), trusted_path));
            }
        }

        let default_cwd = if explicit_cwd.is_none() {
            Some(profile.clone())
        } else {
            None
        };
        return WindowsUserEnvPlan { env, default_cwd };
    }

    // Headless SYSTEM with no local user profile resolved: keep trusted PATH & populate HOME if unset.
    if !allow_user_search_path {
        env.push((
            "NoDefaultCurrentDirectoryInExePath".to_string(),
            "1".to_string(),
        ));
        let trusted_path = sanitize_trusted_system_windows_path(process_path, None);
        if !trusted_path.is_empty() {
            env.push(("PATH".to_string(), trusted_path));
        }
    }
    if process_home.map(str::trim).is_none_or(|s| s.is_empty()) {
        if let Some(up) = process_userprofile.map(str::trim).filter(|s| !s.is_empty()) {
            env.push(("HOME".to_string(), up.to_string()));
        }
    }
    WindowsUserEnvPlan {
        env,
        default_cwd: None,
    }
}

#[cfg(windows)]
mod win_impl {
    use super::{
        normalize_windows_binding_user, plan_windows_user_env,
        select_unambiguous_windows_user_from_profiles, WindowsUserEnvPlan,
    };
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;

    type BOOL = i32;
    type DWORD = u32;
    type HANDLE = *mut c_void;
    type HKEY = *mut c_void;
    type HLOCAL = *mut c_void;
    type LPVOID = *mut c_void;
    type LPWSTR = *mut u16;
    type LPCWSTR = *const u16;

    const TOKEN_QUERY: DWORD = 0x0008;
    const TOKEN_USER_CLASS: i32 = 1;
    const MAXIMUM_ALLOWED: DWORD = 0x0200_0000;
    const SECURITY_IMPERSONATION: i32 = 2;
    const TOKEN_PRIMARY: i32 = 1;
    const WTS_CURRENT_SERVER_HANDLE: HANDLE = ptr::null_mut();
    const WTS_USER_NAME: i32 = 5;
    const HKEY_LOCAL_MACHINE: HKEY = 0x8000_0002usize as HKEY;
    const HKEY_USERS: HKEY = 0x8000_0003usize as HKEY;
    const KEY_READ: DWORD = 0x20019;
    const ERROR_SUCCESS: i32 = 0;

    #[derive(Debug)]
    struct OwnedTokenHandle(usize);

    unsafe impl Send for OwnedTokenHandle {}
    unsafe impl Sync for OwnedTokenHandle {}

    impl Drop for OwnedTokenHandle {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    CloseHandle(self.0 as HANDLE);
                }
            }
        }
    }

    #[derive(Clone, Debug)]
    pub struct WindowsLaunchToken(std::sync::Arc<OwnedTokenHandle>);

    impl WindowsLaunchToken {
        pub fn as_raw(&self) -> HANDLE {
            self.0 .0 as HANDLE
        }
    }

    #[derive(Clone, Debug)]
    pub struct WindowsTerminalLaunchContext {
        pub env_plan: WindowsUserEnvPlan,
        pub launch_token: Option<WindowsLaunchToken>,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WTS_SESSION_INFOW {
        SessionId: DWORD,
        pWinStationName: LPWSTR,
        State: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
        fn LocalFree(hMem: HLOCAL) -> HLOCAL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            ProcessHandle: HANDLE,
            DesiredAccess: DWORD,
            TokenHandle: *mut HANDLE,
        ) -> BOOL;
        fn DuplicateTokenEx(
            hExistingToken: HANDLE,
            dwDesiredAccess: DWORD,
            lpTokenAttributes: *const c_void,
            ImpersonationLevel: i32,
            TokenType: i32,
            phNewToken: *mut HANDLE,
        ) -> BOOL;
        fn GetTokenInformation(
            TokenHandle: HANDLE,
            TokenInformationClass: i32,
            TokenInformation: LPVOID,
            TokenInformationLength: DWORD,
            ReturnLength: *mut DWORD,
        ) -> BOOL;
        fn ConvertSidToStringSidW(Sid: *const c_void, StringSid: *mut LPWSTR) -> BOOL;
        fn LookupAccountNameW(
            lpSystemName: LPCWSTR,
            lpAccountName: LPCWSTR,
            Sid: *mut c_void,
            cbSid: *mut DWORD,
            ReferencedDomainName: LPWSTR,
            cchReferencedDomainName: *mut DWORD,
            peUse: *mut i32,
        ) -> BOOL;
        fn RegOpenKeyExW(
            hKey: HKEY,
            lpSubKey: LPCWSTR,
            ulOptions: DWORD,
            samDesired: DWORD,
            phkResult: *mut HKEY,
        ) -> i32;
        fn RegQueryValueExW(
            hKey: HKEY,
            lpValueName: LPCWSTR,
            lpReserved: *mut DWORD,
            lpType: *mut DWORD,
            lpData: *mut u8,
            lpcbData: *mut DWORD,
        ) -> i32;
        fn RegCloseKey(hKey: HKEY) -> i32;
    }

    #[link(name = "wtsapi32")]
    extern "system" {
        fn WTSEnumerateSessionsW(
            hServer: HANDLE,
            Reserved: DWORD,
            Version: DWORD,
            ppSessionInfo: *mut *mut WTS_SESSION_INFOW,
            pCount: *mut DWORD,
        ) -> BOOL;
        fn WTSQuerySessionInformationW(
            hServer: HANDLE,
            SessionId: DWORD,
            WTSInfoClass: i32,
            ppBuffer: *mut LPWSTR,
            pBytesReturned: *mut DWORD,
        ) -> BOOL;
        fn WTSFreeMemory(pMemory: LPVOID);
        fn WTSQueryUserToken(SessionId: DWORD, phToken: *mut HANDLE) -> BOOL;
    }

    #[link(name = "userenv")]
    extern "system" {
        fn GetUserProfileDirectoryW(
            hToken: HANDLE,
            lpProfileDir: LPWSTR,
            lpcchSize: *mut DWORD,
        ) -> BOOL;
        fn GetProfilesDirectoryW(lpProfileDir: LPWSTR, lpcchSize: *mut DWORD) -> BOOL;
        fn CreateEnvironmentBlock(
            lpEnvironment: *mut LPVOID,
            hToken: HANDLE,
            bInherit: BOOL,
        ) -> BOOL;
        fn DestroyEnvironmentBlock(lpEnvironment: LPVOID) -> BOOL;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    unsafe fn token_user_sid_string(token: HANDLE) -> Option<String> {
        if token.is_null() {
            return None;
        }
        let mut needed: DWORD = 0;
        GetTokenInformation(token, TOKEN_USER_CLASS, ptr::null_mut(), 0, &mut needed);
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(
            token,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr() as LPVOID,
            needed,
            &mut needed,
        ) == 0
        {
            return None;
        }
        // TOKEN_USER starts with SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; }
        let sid_ptr = *(buf.as_ptr() as *const *const c_void);
        let mut str_ptr: LPWSTR = ptr::null_mut();
        if !sid_ptr.is_null()
            && ConvertSidToStringSidW(sid_ptr, &mut str_ptr) != 0
            && !str_ptr.is_null()
        {
            let sid = wide_ptr_to_string(str_ptr);
            LocalFree(str_ptr as HLOCAL);
            if !sid.is_empty() {
                return Some(sid);
            }
        }
        None
    }

    pub fn is_current_process_system() -> bool {
        unsafe {
            let mut token: HANDLE = ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0 && !token.is_null() {
                let sid = token_user_sid_string(token);
                CloseHandle(token);
                if let Some(sid) = sid {
                    return sid == "S-1-5-18";
                }
            }
        }
        std::env::var("USERPROFILE")
            .map(|p| p.to_ascii_lowercase().contains("systemprofile"))
            .unwrap_or(false)
    }

    fn query_session_username(session_id: DWORD) -> Option<String> {
        if session_id == 0 || session_id == 0xFFFF_FFFF {
            return None;
        }
        unsafe {
            let mut buf: LPWSTR = ptr::null_mut();
            let mut bytes: DWORD = 0;
            if WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                session_id,
                WTS_USER_NAME,
                &mut buf,
                &mut bytes,
            ) == 0
                || buf.is_null()
            {
                return None;
            }
            let raw = wide_ptr_to_string(buf);
            WTSFreeMemory(buf as LPVOID);
            normalize_windows_binding_user(Some(&raw))
        }
    }

    fn find_active_console_session_and_user() -> Option<(DWORD, String)> {
        unsafe {
            let active_sid = WTSGetActiveConsoleSessionId();
            if let Some(u) = query_session_username(active_sid) {
                return Some((active_sid, u));
            }
            let mut infos: *mut WTS_SESSION_INFOW = ptr::null_mut();
            let mut count: DWORD = 0;
            if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut infos, &mut count) == 0
                || infos.is_null()
            {
                return None;
            }
            let slice = std::slice::from_raw_parts(infos, count as usize);
            let mut candidates: Vec<(DWORD, String)> = Vec::new();
            for s in slice {
                if s.SessionId == 0 || !matches!(s.State, 0 | 1) {
                    continue;
                }
                if let Some(u) = query_session_username(s.SessionId) {
                    if !candidates.iter().any(|(_, prev)| prev.eq_ignore_ascii_case(&u)) {
                        candidates.push((s.SessionId, u));
                    }
                }
            }
            WTSFreeMemory(infos as LPVOID);
            if candidates.len() == 1 {
                candidates.into_iter().next()
            } else {
                None
            }
        }
    }

    fn profiles_root_dir() -> PathBuf {
        unsafe {
            let mut len: DWORD = 0;
            GetProfilesDirectoryW(ptr::null_mut(), &mut len);
            if len > 0 {
                let mut buf = vec![0u16; len as usize];
                if GetProfilesDirectoryW(buf.as_mut_ptr(), &mut len) != 0 {
                    let s = wide_ptr_to_string(buf.as_ptr());
                    if !s.trim().is_empty() {
                        return PathBuf::from(s);
                    }
                }
            }
        }
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
        PathBuf::from(format!("{drive}\\Users"))
    }

    fn detect_single_profile_user() -> Option<String> {
        let root = profiles_root_dir();
        let Ok(entries) = std::fs::read_dir(&root) else {
            return None;
        };
        let mut candidates = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(String::from) else {
                continue;
            };
            let has_ntuser = p.join("NTUSER.DAT").is_file();
            candidates.push((name, has_ntuser));
        }
        select_unambiguous_windows_user_from_profiles(&candidates)
    }

    pub fn detect_windows_binding_user(allow_profile_scan: bool) -> Option<String> {
        if !is_current_process_system() {
            if let Ok(u) = std::env::var("USERNAME") {
                if let Some(valid) = normalize_windows_binding_user(Some(&u)) {
                    return Some(valid);
                }
            }
        }
        if let Some((_, user)) = find_active_console_session_and_user() {
            return Some(user);
        }
        if allow_profile_scan {
            return detect_single_profile_user();
        }
        None
    }

    fn lookup_account_sid_string(username: &str) -> Option<String> {
        unsafe {
            let name_w = to_wide(username);
            let mut sid_len: DWORD = 0;
            let mut dom_len: DWORD = 0;
            let mut use_kind: i32 = 0;
            LookupAccountNameW(
                ptr::null(),
                name_w.as_ptr(),
                ptr::null_mut(),
                &mut sid_len,
                ptr::null_mut(),
                &mut dom_len,
                &mut use_kind,
            );
            if sid_len == 0 {
                return None;
            }
            let mut sid_buf = vec![0u8; sid_len as usize];
            let mut dom_buf = vec![0u16; dom_len.max(1) as usize];
            if LookupAccountNameW(
                ptr::null(),
                name_w.as_ptr(),
                sid_buf.as_mut_ptr() as *mut c_void,
                &mut sid_len,
                dom_buf.as_mut_ptr(),
                &mut dom_len,
                &mut use_kind,
            ) == 0
            {
                return None;
            }
            let mut str_ptr: LPWSTR = ptr::null_mut();
            if ConvertSidToStringSidW(sid_buf.as_ptr() as *const c_void, &mut str_ptr) == 0
                || str_ptr.is_null()
            {
                return None;
            }
            let sid = wide_ptr_to_string(str_ptr);
            LocalFree(str_ptr as HLOCAL);
            if sid.is_empty() {
                None
            } else {
                Some(sid)
            }
        }
    }

    fn read_registry_sz(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
        unsafe {
            let subkey_w = to_wide(subkey);
            let val_w = to_wide(value_name);
            let mut hkey: HKEY = ptr::null_mut();
            if RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) != ERROR_SUCCESS
                || hkey.is_null()
            {
                return None;
            }
            let mut data_type: DWORD = 0;
            let mut byte_len: DWORD = 0;
            let rc = RegQueryValueExW(
                hkey,
                val_w.as_ptr(),
                ptr::null_mut(),
                &mut data_type,
                ptr::null_mut(),
                &mut byte_len,
            );
            if rc != ERROR_SUCCESS || byte_len == 0 {
                RegCloseKey(hkey);
                return None;
            }
            let mut buf = vec![0u8; byte_len as usize];
            let rc2 = RegQueryValueExW(
                hkey,
                val_w.as_ptr(),
                ptr::null_mut(),
                &mut data_type,
                buf.as_mut_ptr(),
                &mut byte_len,
            );
            RegCloseKey(hkey);
            if rc2 != ERROR_SUCCESS || !(data_type == 1 || data_type == 2) {
                return None;
            }
            let u16_slice = std::slice::from_raw_parts(
                buf.as_ptr() as *const u16,
                (byte_len as usize) / 2,
            );
            let trimmed_end = u16_slice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(u16_slice.len());
            let s = String::from_utf16_lossy(&u16_slice[..trimmed_end]);
            if s.trim().is_empty() {
                None
            } else {
                Some(s)
            }
        }
    }

    fn parse_windows_env_block(block: *const u16) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if block.is_null() {
            return out;
        }
        unsafe {
            let mut p = block;
            loop {
                let mut len = 0usize;
                while *p.add(len) != 0 {
                    len += 1;
                }
                if len == 0 {
                    break;
                }
                let entry = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
                if let Some((k, v)) = entry.split_once('=') {
                    if !k.is_empty() {
                        out.push((k.to_string(), v.to_string()));
                    }
                }
                p = p.add(len + 1);
            }
        }
        out
    }

    fn enumerate_wts_sessions_with_tokens() -> (Option<DWORD>, Vec<(DWORD, String, bool)>) {
        unsafe {
            let active_raw = WTSGetActiveConsoleSessionId();
            let active_console_sid = (active_raw != 0 && active_raw != 0xFFFF_FFFF).then_some(active_raw);
            let mut infos: *mut WTS_SESSION_INFOW = ptr::null_mut();
            let mut count: DWORD = 0;
            if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut infos, &mut count) == 0
                || infos.is_null()
            {
                if let Some(sid) = active_console_sid {
                    if let Some(user) = query_session_username(sid) {
                        let mut tok: HANDLE = ptr::null_mut();
                        let has_tok = WTSQueryUserToken(sid, &mut tok) != 0 && !tok.is_null();
                        if !tok.is_null() {
                            CloseHandle(tok);
                        }
                        return (Some(sid), vec![(sid, user, has_tok)]);
                    }
                }
                return (active_console_sid, Vec::new());
            }
            let slice = std::slice::from_raw_parts(infos, count as usize);
            let mut out = Vec::new();
            for s in slice {
                if s.SessionId == 0 || !matches!(s.State, 0 | 1 | 4) {
                    continue;
                }
                if let Some(u) = query_session_username(s.SessionId) {
                    let mut tok: HANDLE = ptr::null_mut();
                    let has_tok = WTSQueryUserToken(s.SessionId, &mut tok) != 0 && !tok.is_null();
                    if !tok.is_null() {
                        CloseHandle(tok);
                    }
                    out.push((s.SessionId, u, has_tok));
                }
            }
            WTSFreeMemory(infos as LPVOID);
            (active_console_sid, out)
        }
    }

    fn query_wts_user_token_profile_and_env(
        session_id: DWORD,
        acquire_primary_token: bool,
    ) -> (Option<WindowsLaunchToken>, Option<String>, Vec<(String, String)>) {
        unsafe {
            let mut token: HANDLE = ptr::null_mut();
            if WTSQueryUserToken(session_id, &mut token) == 0 || token.is_null() {
                return (None, None, Vec::new());
            }
            let mut dir_len: DWORD = 0;
            GetUserProfileDirectoryW(token, ptr::null_mut(), &mut dir_len);
            let profile_dir = if dir_len > 0 {
                let mut buf = vec![0u16; dir_len as usize];
                if GetUserProfileDirectoryW(token, buf.as_mut_ptr(), &mut dir_len) != 0 {
                    let s = wide_ptr_to_string(buf.as_ptr());
                    if s.trim().is_empty() {
                        None
                    } else {
                        Some(s)
                    }
                } else {
                    None
                }
            } else {
                None
            };
            let mut env_ptr: LPVOID = ptr::null_mut();
            let env = if CreateEnvironmentBlock(&mut env_ptr, token, 0) != 0 && !env_ptr.is_null() {
                let parsed = parse_windows_env_block(env_ptr as *const u16);
                DestroyEnvironmentBlock(env_ptr);
                parsed
            } else {
                Vec::new()
            };
            let primary_token = if acquire_primary_token {
                let mut dup: HANDLE = ptr::null_mut();
                if DuplicateTokenEx(
                    token,
                    MAXIMUM_ALLOWED,
                    ptr::null(),
                    SECURITY_IMPERSONATION,
                    TOKEN_PRIMARY,
                    &mut dup,
                ) != 0
                    && !dup.is_null()
                {
                    Some(WindowsLaunchToken(std::sync::Arc::new(OwnedTokenHandle(
                        dup as usize,
                    ))))
                } else {
                    None
                }
            } else {
                None
            };
            CloseHandle(token);
            (primary_token, profile_dir, env)
        }
    }

    pub fn resolve_windows_terminal_launch_context(
        bound_user: Option<&str>,
        explicit_cwd: Option<&str>,
    ) -> WindowsTerminalLaunchContext {
        resolve_windows_user_context_inner(bound_user, explicit_cwd, true)
    }

    pub fn resolve_windows_user_context(
        bound_user: Option<&str>,
        explicit_cwd: Option<&str>,
    ) -> WindowsUserEnvPlan {
        resolve_windows_user_context_inner(bound_user, explicit_cwd, false).env_plan
    }

    pub fn resolve_windows_upload_user_target(
        bound_user: Option<&str>,
    ) -> Option<(String, Option<PathBuf>)> {
        if !is_current_process_system() {
            return None;
        }
        let (resolved_user, resolved_profile, _) =
            resolve_windows_user_context_with_identity(bound_user, None, false);
        let profile = resolved_profile.map(PathBuf::from);
        let (active_console_sid, wts_sessions) = enumerate_wts_sessions_with_tokens();
        let session_refs: Vec<(u32, &str, bool)> = wts_sessions
            .iter()
            .map(|(sid, user, has_tok)| (*sid, user.as_str(), *has_tok))
            .collect();
        if let Some((session_id, _)) = super::select_windows_terminal_token_session(
            bound_user,
            active_console_sid,
            &session_refs,
        ) {
            unsafe {
                let mut token: HANDLE = ptr::null_mut();
                if WTSQueryUserToken(session_id, &mut token) != 0 && !token.is_null() {
                    let sid = token_user_sid_string(token);
                    CloseHandle(token);
                    if let Some(sid) = sid {
                        return Some((sid, profile));
                    }
                }
            }
        }
        let username = resolved_user.as_deref()?;
        let sid = lookup_account_sid_string(username)?;
        Some((sid, profile))
    }

    fn resolve_windows_user_context_inner(
        bound_user: Option<&str>,
        explicit_cwd: Option<&str>,
        acquire_launch_token: bool,
    ) -> WindowsTerminalLaunchContext {
        resolve_windows_user_context_with_identity(bound_user, explicit_cwd, acquire_launch_token).2
    }

    fn resolve_windows_user_context_with_identity(
        bound_user: Option<&str>,
        explicit_cwd: Option<&str>,
        acquire_launch_token: bool,
    ) -> (Option<String>, Option<String>, WindowsTerminalLaunchContext) {
        let is_system = is_current_process_system();
        let (active_console_sid, wts_sessions) = enumerate_wts_sessions_with_tokens();
        let session_refs: Vec<(u32, &str, bool)> = wts_sessions
            .iter()
            .map(|(sid, user, has_tok)| (*sid, user.as_str(), *has_tok))
            .collect();
        let matched_session = if is_system {
            super::select_windows_terminal_token_session(
                bound_user,
                active_console_sid,
                &session_refs,
            )
        } else {
            None
        };
        let active_console = find_active_console_session_and_user();
        let resolved_user = bound_user
            .and_then(|u| normalize_windows_binding_user(Some(u)))
            .or_else(|| matched_session.as_ref().map(|(_, u)| u.clone()))
            .or_else(|| active_console.as_ref().map(|(_, u)| u.clone()))
            .or_else(|| {
                if is_system {
                    detect_single_profile_user()
                } else {
                    None
                }
            });

        let mut token_env: Vec<(String, String)> = Vec::new();
        let mut resolved_profile: Option<String> = None;
        let mut launch_token: Option<WindowsLaunchToken> = None;

        // Only attach WTS token/block when session matches resolved target user.
        if let Some((sid, _)) = matched_session {
            let (tok, prof, tenv) =
                query_wts_user_token_profile_and_env(sid, acquire_launch_token);
            launch_token = tok;
            resolved_profile = prof;
            token_env = tenv;
        }

        // Headless fallback: look up ProfileImagePath + HKU\<SID>\Environment by username.
        if let Some(ref user) = resolved_user {
            if let Some(sid) = lookup_account_sid_string(user) {
                if resolved_profile.is_none() {
                    let subkey = format!(
                        "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\{sid}"
                    );
                    if let Some(img) = read_registry_sz(HKEY_LOCAL_MACHINE, &subkey, "ProfileImagePath") {
                        let expanded = img.replace(
                            "%SystemDrive%",
                            &std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string()),
                        );
                        if Path::new(&expanded).is_dir() {
                            resolved_profile = Some(expanded);
                        }
                    }
                }
                if token_env.is_empty() {
                    let env_key = format!("{sid}\\Environment");
                    for var in ["TEMP", "TMP", "APPDATA", "LOCALAPPDATA"] {
                        if let Some(val) = read_registry_sz(HKEY_USERS, &env_key, var) {
                            token_env.push((var.to_ascii_uppercase(), val));
                        }
                    }
                }
            }
            if resolved_profile.is_none() {
                let candidate = profiles_root_dir().join(user);
                if candidate.is_dir() {
                    resolved_profile = Some(candidate.to_string_lossy().into_owned());
                }
            }
        }

        let proc_up = std::env::var("USERPROFILE").ok();
        let proc_home = std::env::var("HOME").ok();
        let proc_path = std::env::var("PATH").ok();
        let impersonating_user_token = !is_system || (acquire_launch_token && launch_token.is_some());

        let env_plan = plan_windows_user_env(
            is_system,
            impersonating_user_token,
            resolved_user.as_deref(),
            resolved_profile.as_deref(),
            &token_env,
            proc_up.as_deref(),
            proc_home.as_deref(),
            proc_path.as_deref(),
            explicit_cwd,
            |p| Path::new(p).is_dir(),
        );
        (
            resolved_user,
            resolved_profile,
            WindowsTerminalLaunchContext {
                env_plan,
                launch_token,
            },
        )
    }
}

#[cfg(windows)]
pub use win_impl::{
    detect_windows_binding_user, is_current_process_system,
    resolve_windows_terminal_launch_context, resolve_windows_upload_user_target,
    resolve_windows_user_context, WindowsLaunchToken,
};

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn detect_windows_binding_user(_allow_profile_scan: bool) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_unix_baseline_path_enriches_macos_and_linux_without_clobbering_custom_bins() {
        let mac_path = build_unix_baseline_path(
            Some("/usr/bin:/bin:/usr/sbin:/sbin"),
            Some("/Users/k"),
            true,
        );
        let parts: Vec<&str> = mac_path.split(':').collect();
        assert_eq!(parts[0], "/Users/k/.local/bin");
        assert!(parts.contains(&"/opt/homebrew/bin"));
        let brew_idx = parts.iter().position(|&p| p == "/opt/homebrew/bin").unwrap();
        let usr_idx = parts.iter().position(|&p| p == "/usr/bin").unwrap();
        assert!(brew_idx < usr_idx, "homebrew must precede /usr/bin: {mac_path}");

        let custom_path = build_unix_baseline_path(
            Some("/my/venv/bin:/usr/bin:/bin"),
            Some("/home/ai"),
            false,
        );
        let cparts: Vec<&str> = custom_path.split(':').collect();
        assert_eq!(cparts[0], "/my/venv/bin");
        assert!(cparts.contains(&"/home/ai/.local/bin"));
        assert!(cparts.contains(&"/usr/local/bin"));
    }

    #[test]
    fn select_unambiguous_linux_user_handles_single_root_only_and_multi_user() {
        let single = "\
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
k:x:1000:1000:K:/home/k:/bin/bash
";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(single, |h| h == "/home/k"),
            Some("k".to_string())
        );

        let root_only = "\
root:x:0:0:root:/root:/bin/bash
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
systemd-network:x:100:102:systemd Network:/run/systemd:/usr/sbin/nologin
";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(root_only, |_| true),
            None
        );

        let multi_user = "\
root:x:0:0:root:/root:/bin/bash
alice:x:1000:1000::/home/alice:/bin/bash
bob:x:1001:1001::/home/bob:/bin/zsh
";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(multi_user, |_| true),
            None
        );

        let relative_shell = "k:x:1000:1000:K:/home/k:bin/bash\n";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(relative_shell, |_| true),
            None
        );

        let nologin_shells = "\
a:x:1000:1000::/home/a:/usr/sbin/nologin
b:x:1001:1001::/home/b:/bin/false
c:x:1002:1002::/home/c:/bin/sync
";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(nologin_shells, |_| true),
            None
        );

        let zsh_user = "k:x:1000:1000:K:/home/k:/usr/bin/zsh\n";
        assert_eq!(
            select_unambiguous_linux_user_from_passwd(zsh_user, |h| h == "/home/k"),
            Some("k".to_string())
        );
    }

    #[test]
    fn select_unambiguous_active_systemd_session_rejects_ambiguous_multi_active() {
        let single_active = [
            "STATE=active\nUSER=alice\nCLASS=user\n",
            "STATE=closing\nUSER=bob\nCLASS=user\n",
            "STATE=active\nUSER=gdm\nCLASS=greeter\n",
        ];
        assert_eq!(
            select_unambiguous_active_systemd_session_user(&single_active),
            Some("alice".to_string())
        );

        let multi_active = [
            "STATE=active\nUSER=alice\nCLASS=user\n",
            "STATE=active\nUSER=bob\nCLASS=user\n",
        ];
        assert_eq!(
            select_unambiguous_active_systemd_session_user(&multi_active),
            None
        );
    }

    #[test]
    fn select_unambiguous_macos_user_handles_single_vs_multi_and_system() {
        assert_eq!(
            select_unambiguous_macos_user_candidate(&[
                ("_windowserver", 88, "/var/empty", "/usr/bin/false"),
                ("k", 501, "/Users/k", "/bin/zsh"),
            ]),
            Some("k".to_string())
        );
        assert_eq!(
            select_unambiguous_macos_user_candidate(&[
                ("alice", 501, "/Users/alice", "/bin/zsh"),
                ("bob", 502, "/Users/bob", "/bin/bash"),
            ]),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_runtime_env_fills_home_path_and_cwd_for_root_or_stripped_systemd() {
        let current = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let plan = resolve_unix_runtime_env_and_cwd_with(
            true,
            None,
            &current,
            None,
            "/bin/bash",
            Some("/usr/bin:/bin"),
            None,
            None,
            None,
            None,
            None,
            false,
            |d| d == "/root",
        )
        .unwrap();
        assert_eq!(plan.cwd.as_deref(), Some("/root"));
        assert!(plan.env.contains(&("HOME", "/root".to_string())));
        assert!(plan.env.contains(&("USER", "root".to_string())));
        assert!(plan.env.contains(&("LOGNAME", "root".to_string())));
        assert!(plan.env.contains(&("SHELL", "/bin/bash".to_string())));
        let path_val = plan
            .env
            .iter()
            .find(|(k, _)| *k == "PATH")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(path_val.contains("/root/.local/bin"));
        assert!(path_val.contains("/usr/local/bin"));

        // Non-root with mismatched inherited HOME still resolves default cwd and HOME to pw_dir.
        let non_root = UnixCurrentUser {
            username: "alice".to_string(),
            uid: 1001,
            gid: 1001,
            home_dir: "/home/alice".to_string(),
            login_shell: "/bin/zsh".to_string(),
        };
        let non_root_plan = resolve_unix_runtime_env_and_cwd_with(
            false,
            None,
            &non_root,
            None,
            "/bin/zsh",
            Some("/usr/bin:/bin"),
            Some("/tmp/stale-home"),
            Some("wronguser"),
            Some("wronglogname"),
            Some("/bin/sh"),
            None,
            false,
            |d| d == "/home/alice" || d == "/tmp/stale-home",
        )
        .unwrap();
        assert_eq!(non_root_plan.cwd.as_deref(), Some("/home/alice"));
        assert!(non_root_plan.env.contains(&("HOME", "/home/alice".to_string())));
        assert!(non_root_plan.env.contains(&("USER", "alice".to_string())));
        assert!(non_root_plan.env.contains(&("LOGNAME", "alice".to_string())));
        assert!(non_root_plan.env.contains(&("SHELL", "/bin/zsh".to_string())));

        // Privilege-dropped target_user honors injected dir_exists without touching real FS.
        let target = UnixTargetUser {
            username: "testuser".to_string(),
            uid: 1002,
            gid: 1002,
            supplementary_gids: vec![1002],
            home_dir: "/nonexistent_synthetic_home/testuser".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let target_plan = resolve_unix_runtime_env_and_cwd_with(
            true,
            Some(&target),
            &current,
            None,
            "/bin/bash",
            Some("/usr/bin:/bin"),
            None,
            None,
            None,
            None,
            Some("/run/user/0"),
            false,
            |d| d == "/nonexistent_synthetic_home/testuser",
        )
        .unwrap();
        assert_eq!(
            target_plan.cwd.as_deref(),
            Some("/nonexistent_synthetic_home/testuser")
        );
        let missing_err = resolve_unix_runtime_env_and_cwd_with(
            true,
            Some(&target),
            &current,
            None,
            "/bin/bash",
            Some("/usr/bin:/bin"),
            None,
            None,
            None,
            None,
            None,
            false,
            |_| false,
        )
        .unwrap_err();
        assert_eq!(missing_err.0, "spawn_failed");
    }

    #[cfg(unix)]
    #[test]
    fn non_root_resolve_bound_user_handles_none_same_uid_and_different_uid_errors() {
        let lookup = |name: &str| -> Result<UnixTargetUser, (&'static str, String)> {
            match name {
                "alice" => Ok(UnixTargetUser {
                    username: "alice".to_string(),
                    uid: 1001,
                    gid: 1001,
                    supplementary_gids: vec![1001],
                    home_dir: "/home/alice".to_string(),
                    login_shell: "/bin/bash".to_string(),
                }),
                "bob" => Ok(UnixTargetUser {
                    username: "bob".to_string(),
                    uid: 1002,
                    gid: 1002,
                    supplementary_gids: vec![1002],
                    home_dir: "/home/bob".to_string(),
                    login_shell: "/bin/zsh".to_string(),
                }),
                other => Err(("spawn_failed", format!("unknown user '{other}'"))),
            }
        };

        // 1. None stays None (default user fallback).
        assert_eq!(
            resolve_bound_user_with_lookup(1001, false, None, lookup).unwrap(),
            None
        );
        // 2. Explicit same identity runs normally without dropping privileges.
        assert_eq!(
            resolve_bound_user_with_lookup(1001, false, Some("alice"), lookup).unwrap(),
            None
        );
        // 3. Explicit different user or "root" or missing user fails closed instead of running as service user.
        for mismatched in ["bob", "root", "nobody_missing", ""] {
            let err = resolve_bound_user_with_lookup(1001, false, Some(mismatched), lookup).unwrap_err();
            assert_eq!(err.0, "spawn_failed", "expected spawn_failed for {mismatched:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn wrap_command_with_child_env_separates_root_wrapper_and_child_envs() {
        let root_user = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let wrapper_env = trusted_unix_wrapper_env(&root_user);
        let wrapper_path = wrapper_env.iter().find(|(k, _)| *k == "PATH").unwrap().1.as_str();
        assert_eq!(wrapper_path, TRUSTED_UNIX_ROOT_PATH);
        assert!(!wrapper_path.contains("/home/k"));

        let child_env = vec![
            ("HOME", "/home/k".to_string()),
            ("USER", "k".to_string()),
            ("PATH", "/home/k/.local/bin:/usr/bin:/bin".to_string()),
        ];
        let (env_bin, env_args) = wrap_command_with_child_env(
            "/bin/bash",
            &["-l".to_string(), "-c".to_string(), "echo hi".to_string()],
            &child_env,
            &[],
            &["XDG_RUNTIME_DIR"],
        );
        assert!(Path::new(&env_bin).is_absolute() && env_bin.ends_with("/env"));
        assert_eq!(
            env_args,
            vec![
                "-u",
                "XDG_RUNTIME_DIR",
                "HOME=/home/k",
                "USER=k",
                "PATH=/home/k/.local/bin:/usr/bin:/bin",
                "/bin/bash",
                "-l",
                "-c",
                "echo hi",
            ]
        );
    }

    #[test]
    fn windows_profile_selector_and_env_planner_avoid_systemprofile_and_system32() {
        assert_eq!(
            select_unambiguous_windows_user_from_profiles(&[
                ("Public".to_string(), false),
                ("Default".to_string(), true),
                ("All Users".to_string(), false),
                ("k".to_string(), true),
            ]),
            Some("k".to_string())
        );
        assert_eq!(
            select_unambiguous_windows_user_from_profiles(&[
                ("alice".to_string(), true),
                ("bob".to_string(), true),
            ]),
            None
        );

        // Token session selection: matches bound user, avoids cross-user token mismatch.
        assert_eq!(
            select_windows_terminal_token_session(
                Some("alice"),
                Some(2),
                &[(1, "alice", true), (2, "bob", true)],
            ),
            Some((1, "alice".to_string()))
        );
        assert_eq!(
            select_windows_terminal_token_session(
                Some("alice"),
                Some(2),
                &[(2, "bob", true)],
            ),
            None
        );

        let token_env = vec![(
            "PATH".to_string(),
            r"%USERPROFILE%\AppData\Local\Programs\Python\Python312;C:\Tools".to_string(),
        )];
        // 1. Impersonated terminal launch with matching user token: enables user PATH & tools.
        let plan = plan_windows_user_env(
            true,
            true,
            Some("k"),
            Some(r"C:\Users\k"),
            &token_env,
            Some(r"C:\Windows\system32\config\systemprofile"),
            None,
            Some(r"C:\Windows\system32;C:\Windows"),
            None,
            |_| true,
        );
        assert_eq!(plan.default_cwd.as_deref(), Some(r"C:\Users\k"));
        assert!(plan
            .env
            .contains(&("USERPROFILE".to_string(), r"C:\Users\k".to_string())));
        assert!(plan
            .env
            .contains(&("HOME".to_string(), r"C:\Users\k".to_string())));
        assert!(plan
            .env
            .contains(&("USERNAME".to_string(), "k".to_string())));
        let path = plan
            .env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(path.contains(r"C:\Users\k\AppData\Local\Programs\Python\Python312"));
        assert!(path.contains(r"C:\Windows\system32"));
        assert!(!path.to_ascii_lowercase().contains("systemprofile"));

        // 2. Staying SYSTEM (headless terminal fallback or exec_remote): retains profile/home/cwd,
        //    isolates PATH to trusted drive-anchored system dirs ONLY, and disables implicit cwd search.
        let sys_exec_plan = plan_windows_user_env(
            true,
            false,
            Some("k"),
            Some(r"C:\Users\k"),
            &token_env,
            Some(r"C:\Windows\system32\config\systemprofile"),
            None,
            Some(r".;.\bin;\\evil\share;C:\Users\k\.cargo\bin;C:\Windows\system32;C:\Windows"),
            None,
            |_| true,
        );
        assert_eq!(sys_exec_plan.default_cwd.as_deref(), Some(r"C:\Users\k"));
        assert!(sys_exec_plan
            .env
            .contains(&("HOME".to_string(), r"C:\Users\k".to_string())));
        assert!(sys_exec_plan.env.contains(&(
            "NoDefaultCurrentDirectoryInExePath".to_string(),
            "1".to_string()
        )));
        let sys_path = sys_exec_plan
            .env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(!sys_path.to_ascii_lowercase().contains(r"c:\users\"));
        assert!(!sys_path.to_ascii_lowercase().contains(".local\\bin"));
        assert!(!sys_path.to_ascii_lowercase().contains(".cargo\\bin"));
        assert!(!sys_path.split(';').any(|p| p == "." || p == r".\bin" || p.starts_with(r"\\")));
        assert!(sys_path.contains(r"C:\Windows\system32"));
        assert!(!plan.env.iter().any(|(k, _)| k == "NoDefaultCurrentDirectoryInExePath"));
        assert!(trusted_windows_cmd_path().ends_with(r"\System32\cmd.exe"));
        assert!(trusted_windows_powershell_path().ends_with(r"\System32\WindowsPowerShell\v1.0\powershell.exe"));

        // 3. Headless fallback when user profile dir is missing still avoids crashing, sets HOME,
        //    and disables implicit cwd search.
        let headless = plan_windows_user_env(
            true,
            false,
            None,
            None,
            &[],
            Some(r"C:\Windows\system32\config\systemprofile"),
            None,
            Some(r".;C:\Users\evil\.local\bin;C:\Windows\system32"),
            None,
            |_| false,
        );
        assert_eq!(headless.default_cwd, None);
        assert!(headless.env.contains(&(
            "NoDefaultCurrentDirectoryInExePath".to_string(),
            "1".to_string()
        )));
        assert!(headless.env.contains(&(
            "HOME".to_string(),
            r"C:\Windows\system32\config\systemprofile".to_string()
        )));
        let headless_path = headless
            .env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(!headless_path.to_ascii_lowercase().contains(r"c:\users\"));
        assert!(!headless_path.split(';').any(|p| p == "."));
        assert!(headless_path.contains(r"C:\Windows\system32"));
    }

    #[test]
    fn is_linux_aikvm_appliance_with_detects_markers_without_false_positives() {
        assert!(!is_linux_aikvm_appliance_with(false, false, false, false));
        assert!(!is_linux_aikvm_appliance_with(false, false, true, false));
        assert!(!is_linux_aikvm_appliance_with(false, false, false, true));
        assert!(is_linux_aikvm_appliance_with(true, false, false, false));
        assert!(is_linux_aikvm_appliance_with(false, true, false, false));
        assert!(is_linux_aikvm_appliance_with(false, false, true, true));
    }
}
