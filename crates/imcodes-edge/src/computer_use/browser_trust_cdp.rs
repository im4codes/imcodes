use super::*;

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn parse_nsswitch_sources(line_value: &str) -> Option<Vec<String>> {
    let mut cleaned = String::with_capacity(line_value.len());
    let mut in_bracket = false;
    for ch in line_value.chars() {
        if ch == '[' {
            if in_bracket {
                return None;
            }
            in_bracket = true;
            cleaned.push(' ');
        } else if ch == ']' {
            if !in_bracket {
                return None;
            }
            in_bracket = false;
            cleaned.push(' ');
        } else if !in_bracket {
            cleaned.push(ch);
        }
    }
    if in_bracket {
        return None;
    }
    Some(cleaned.split_whitespace().map(str::to_string).collect())
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn nsswitch_proves_local_passwd_group_authoritative(
    nsswitch_text: &str,
    uid: u32,
    systemd_userdb_entries: Option<&[String]>,
    systemd_static_userdb_entries: Option<&[String]>,
) -> bool {
    let mut passwd_sources: Option<Vec<String>> = None;
    let mut group_sources: Option<Vec<String>> = None;
    let mut initgroups_sources: Option<Vec<String>> = None;

    for raw_line in nsswitch_text.lines() {
        let no_comment = raw_line.split('#').next().unwrap_or("").trim();
        if no_comment.is_empty() {
            continue;
        }
        let Some((db, rest)) = no_comment.split_once(':') else {
            continue;
        };
        let db = db.trim();
        match db {
            "passwd" => {
                if passwd_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                passwd_sources = Some(parsed);
            }
            "group" => {
                if group_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                group_sources = Some(parsed);
            }
            "initgroups" => {
                if initgroups_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                initgroups_sources = Some(parsed);
            }
            _ => {}
        }
    }

    let (Some(pw), Some(gr)) = (passwd_sources, group_sources) else {
        return false;
    };
    if pw.first().map(String::as_str) != Some("files")
        || gr.first().map(String::as_str) != Some("files")
    {
        return false;
    }
    if let Some(ref ig) = initgroups_sources {
        if ig.first().map(String::as_str) != Some("files") {
            return false;
        }
    }

    let mut uses_systemd = false;
    for src in pw
        .iter()
        .chain(gr.iter())
        .chain(initgroups_sources.iter().flatten())
    {
        match src.as_str() {
            "files" => {}
            "systemd" => uses_systemd = true,
            _ => return false,
        }
    }

    if uses_systemd {
        // Reject systemd dynamic-user range, any external userdb socket besides
        // `io.systemd.DynamicUser`, and any static drop-in userdb records.
        if uid >= 61_184 {
            return false;
        }
        let Some(entries) = systemd_userdb_entries else {
            return false;
        };
        if entries
            .iter()
            .any(|name| name != "io.systemd.DynamicUser")
        {
            return false;
        }
        let Some(static_entries) = systemd_static_userdb_entries else {
            return false;
        };
        if !static_entries.is_empty() {
            return false;
        }
    }
    true
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn parse_passwd_entry_for_upg(passwd_text: &str, owner_uid: u32, gid: u32) -> Option<String> {
    let mut matched_owner: Option<(String, u32)> = None;
    for raw_line in passwd_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('+') || line.starts_with('-') {
            return None;
        }
        let mut parts = line.split(':');
        let name = parts.next()?.trim();
        let _pass = parts.next()?;
        let uid = parts.next()?.parse::<u32>().ok()?;
        let pw_gid = parts.next()?.parse::<u32>().ok()?;
        if uid == owner_uid {
            if matched_owner.is_some() {
                return None;
            }
            matched_owner = Some((name.to_string(), pw_gid));
        } else if pw_gid == gid {
            return None;
        }
    }
    let (owner_name, owner_gid) = matched_owner?;
    if owner_name.is_empty() || owner_gid != gid {
        return None;
    }
    Some(owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn parse_group_has_only_owner(group_text: &str, owner_name: &str, gid: u32) -> bool {
    let mut matched_members: Option<Vec<String>> = None;
    for raw_line in group_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('+') || line.starts_with('-') {
            return false;
        }
        let mut parts = line.split(':');
        let Some(_name) = parts.next() else {
            return false;
        };
        let Some(_pass) = parts.next() else {
            return false;
        };
        let Some(Ok(entry_gid)) = parts.next().map(str::parse::<u32>) else {
            return false;
        };
        let Some(members_str) = parts.next() else {
            return false;
        };
        if entry_gid == gid {
            if matched_members.is_some() {
                return false;
            }
            matched_members = Some(
                members_str
                    .split(',')
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                    .map(str::to_string)
                    .collect(),
            );
        }
    }
    let Some(members) = matched_members else {
        return false;
    };
    !members.iter().any(|m| m != owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(clippy::too_many_arguments)]
pub(super) fn is_sole_member_private_group_with<FUser, FGroup>(
    uid: u32,
    gid: u32,
    nsswitch_text: &str,
    systemd_userdb_entries: Option<&[String]>,
    systemd_static_userdb_entries: Option<&[String]>,
    passwd_text: &str,
    group_text: &str,
    lookup_user: &FUser,
    lookup_group_members: &FGroup,
) -> bool
where
    FUser: Fn(u32) -> Option<(String, u32)>,
    FGroup: Fn(u32) -> Option<Vec<String>>,
{
    if uid == 0 || uid != gid {
        return false;
    }
    if !nsswitch_proves_local_passwd_group_authoritative(
        nsswitch_text,
        uid,
        systemd_userdb_entries,
        systemd_static_userdb_entries,
    ) {
        return false;
    }
    let Some(owner_name) = parse_passwd_entry_for_upg(passwd_text, uid, gid) else {
        return false;
    };
    if !parse_group_has_only_owner(group_text, &owner_name, gid) {
        return false;
    }
    let Some((nss_name, nss_gid)) = lookup_user(uid) else {
        return false;
    };
    if nss_name != owner_name || nss_gid != gid {
        return false;
    }
    let Some(nss_members) = lookup_group_members(gid) else {
        return false;
    };
    !nss_members.iter().any(|m| m != &owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn read_userdb_dir_entries(dirs: &[&str]) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for dir in dirs {
        match std::fs::read_dir(Path::new(dir)) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.ok()?;
                    names.push(entry.file_name().to_string_lossy().into_owned());
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(names)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) const SYSTEMD_STATIC_USERDB_DIRS: &[&str] = &[
    "/etc/userdb",
    "/run/userdb",
    "/run/host/userdb",
    "/usr/lib/userdb",
];

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn make_cached_private_group_checker() -> impl Fn(u32, u32) -> bool {
    let cache = std::cell::RefCell::new(HashMap::<(u32, u32), bool>::new());
    move |uid: u32, gid: u32| -> bool {
        if let Some(&cached) = cache.borrow().get(&(uid, gid)) {
            return cached;
        }
        let val = if uid == 0 || uid != gid {
            false
        } else if let (Ok(nsswitch_text), Ok(passwd_text), Ok(group_text)) = (
            std::fs::read_to_string("/etc/nsswitch.conf"),
            std::fs::read_to_string("/etc/passwd"),
            std::fs::read_to_string("/etc/group"),
        ) {
            let userdb_entries = read_userdb_dir_entries(&["/run/systemd/userdb"]);
            let static_userdb_entries = read_userdb_dir_entries(SYSTEMD_STATIC_USERDB_DIRS);
            is_sole_member_private_group_with(
                uid,
                gid,
                &nsswitch_text,
                userdb_entries.as_deref(),
                static_userdb_entries.as_deref(),
                &passwd_text,
                &group_text,
                &|u| {
                    crate::user_context::lookup_unix_user_by_uid(u as libc::uid_t)
                        .map(|info| (info.username, info.gid))
                },
                &lookup_unix_group_members_by_gid,
            )
        } else {
            false
        };
        cache.borrow_mut().insert((uid, gid), val);
        val
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn is_unix_trust_mode_safe<FPrivate>(
    uid: u32,
    gid: u32,
    mode: u32,
    allow_root_sticky_temp: bool,
    is_private_group: &FPrivate,
) -> bool
where
    FPrivate: Fn(u32, u32) -> bool,
{
    if (mode & 0o022) == 0 {
        return true;
    }
    if allow_root_sticky_temp && uid == 0 && (mode & 0o1000) != 0 {
        return true;
    }
    (mode & 0o002) == 0 && uid > 0 && is_private_group(uid, gid)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn ancestors_are_safe_with<FLstat, FAccess, FPrivate>(
    start_path: &Path,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    strict_from: bool,
    lstat_fn: &FLstat,
    access_x_ok: &FAccess,
    is_private_group: &FPrivate,
) -> bool
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    let mut current = start_path;
    loop {
        let Some(st) = lstat_fn(current) else {
            return false;
        };
        if !is_trusted_owner(st.uid, trusted_uid) {
            return false;
        }
        if !is_unix_trust_mode_safe(st.uid, st.gid, st.mode, !strict_from, is_private_group) {
            return false;
        }
        if st.is_symlink
            || !st.is_dir
            || !can_identity_exec_or_traverse_with(current, st, exec_identity, access_x_ok)
        {
            return false;
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    true
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_trusted_playwright_executable_with<FLstat, FCanon, FAccess, FPrivate>(
    root: &Path,
    version_dir_name: &str,
    rel_exe: &str,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    lstat_fn: &FLstat,
    canon_fn: &FCanon,
    access_x_ok: &FAccess,
    is_private_group: &FPrivate,
) -> Option<PathBuf>
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FCanon: Fn(&Path) -> Option<PathBuf>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    let configured_root = if root.is_absolute() {
        root.to_path_buf()
    } else {
        let base = std::env::current_dir().ok()?;
        join_lexical_dot_clean(&base, root)
    };
    let version_dir = configured_root.join(version_dir_name);
    let rel_path = Path::new(rel_exe);
    let sub_dir = version_dir.join(rel_path.parent()?);
    let exe_path = version_dir.join(rel_path);

    let root_lstat = lstat_fn(&configured_root)?;
    if !is_trusted_owner(root_lstat.uid, trusted_uid) {
        return None;
    }

    for dir in [&version_dir, &sub_dir] {
        let st = lstat_fn(dir)?;
        if st.is_symlink || !st.is_dir {
            return None;
        }
    }
    let exe_lstat = lstat_fn(&exe_path)?;
    if exe_lstat.is_symlink || !exe_lstat.is_file {
        return None;
    }

    let real_root = canon_fn(&configured_root)?;
    let real_exe = canon_fn(&exe_path)?;
    let rel_from_root = real_exe.strip_prefix(&real_root).ok()?;
    if rel_from_root.as_os_str().is_empty() {
        return None;
    }

    if let Some(parent) = configured_root.parent() {
        if !ancestors_are_safe_with(
            parent,
            trusted_uid,
            exec_identity,
            false,
            lstat_fn,
            access_x_ok,
            is_private_group,
        ) {
            return None;
        }
    }

    let mut cur: &Path = &real_exe;
    loop {
        let st = lstat_fn(cur)?;
        if !is_trusted_owner(st.uid, trusted_uid) {
            return None;
        }
        if !is_unix_trust_mode_safe(st.uid, st.gid, st.mode, false, is_private_group) {
            return None;
        }
        if !can_identity_exec_or_traverse_with(cur, st, exec_identity, access_x_ok) {
            return None;
        }
        if cur == real_root {
            if let Some(parent_above_root) = cur.parent() {
                if parent_above_root != cur
                    && !ancestors_are_safe_with(
                        parent_above_root,
                        trusted_uid,
                        exec_identity,
                        false,
                        lstat_fn,
                        access_x_ok,
                        is_private_group,
                    )
                {
                    return None;
                }
            }
            break;
        }
        cur = cur.parent()?;
    }

    let real_exe_st = lstat_fn(&real_exe)?;
    (real_exe_st.is_file
        && can_identity_exec_or_traverse_with(&real_exe, real_exe_st, exec_identity, access_x_ok))
    .then_some(real_exe)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
pub(super) fn resolve_trusted_playwright_executable(
    root: &Path,
    version_dir_name: &str,
    rel_exe: &str,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
) -> Option<PathBuf> {
    let is_private_group = make_cached_private_group_checker();
    resolve_trusted_playwright_executable_with(
        root,
        version_dir_name,
        rel_exe,
        trusted_uid,
        exec_identity,
        &fs_trust_lstat,
        &|p| std::fs::canonicalize(p).ok(),
        &fs_eaccess_x_ok,
        &is_private_group,
    )
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn parse_playwright_chromium_revision(dir_name: &str) -> Option<u64> {
    let rest = dir_name.strip_prefix("chromium-")?;
    let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let tail = &rest[digits_len..];
    if !tail.is_empty() && !tail.starts_with('-') && !tail.starts_with('_') {
        return None;
    }
    rest[..digits_len].parse::<u64>().ok()
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn collect_playwright_cache_roots_with(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut add_root = |candidate: Option<&str>, allow_relative: bool| {
        let Some(trimmed) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        let p = Path::new(trimmed);
        let normalized = if p.is_absolute() {
            p.to_path_buf()
        } else if allow_relative {
            let Some(base) = cwd else {
                return;
            };
            join_lexical_dot_clean(base, p)
        } else {
            return;
        };
        if seen.insert(normalized.clone()) {
            roots.push(normalized);
        }
    };

    if let Some(xdg) = xdg_cache_home.map(str::trim).filter(|s| !s.is_empty()) {
        if Path::new(xdg).is_absolute() {
            let joined = Path::new(xdg).join("ms-playwright");
            add_root(joined.to_str(), false);
        }
    }
    if let Some(home) = target_home.map(str::trim).filter(|s| !s.is_empty()) {
        let joined = Path::new(home).join(".cache").join("ms-playwright");
        add_root(joined.to_str(), false);
    }
    if let Some(home) = current_home.map(str::trim).filter(|s| !s.is_empty()) {
        let joined = Path::new(home).join(".cache").join("ms-playwright");
        add_root(joined.to_str(), false);
    }
    if let Some(env_pw) = playwright_browsers_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "0")
    {
        add_root(Some(env_pw), true);
    }
    roots
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) const PLAYWRIGHT_CHROMIUM_RELATIVE_EXES: &[&str] = &["chrome-linux64/chrome", "chrome-linux/chrome"];

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(clippy::too_many_arguments)]
pub(super) fn find_playwright_chromium_executable_with_ops<
    FRootIsDir,
    FListDirs,
    FLstat,
    FCanon,
    FAccess,
    FPrivate,
>(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    root_is_dir: FRootIsDir,
    list_subdirs: FListDirs,
    lstat_fn: FLstat,
    canon_fn: FCanon,
    access_x_ok: FAccess,
    is_private_group: FPrivate,
) -> Option<PathBuf>
where
    FRootIsDir: Fn(&Path) -> bool,
    FListDirs: Fn(&Path) -> Vec<String>,
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FCanon: Fn(&Path) -> Option<PathBuf>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    #[derive(Clone)]
    struct PwCandidate {
        revision: u64,
        root_order: usize,
        rel_order: usize,
        root: PathBuf,
        version_dir_name: String,
        rel_exe: &'static str,
    }

    let roots = collect_playwright_cache_roots_with(
        xdg_cache_home,
        target_home,
        current_home,
        playwright_browsers_path,
        cwd,
    );
    let mut candidates: Vec<PwCandidate> = Vec::new();
    for (root_order, root) in roots.iter().enumerate() {
        if !root_is_dir(root) {
            continue;
        }
        for dir_name in list_subdirs(root) {
            let Some(revision) = parse_playwright_chromium_revision(&dir_name) else {
                continue;
            };
            for (rel_order, &rel_exe) in PLAYWRIGHT_CHROMIUM_RELATIVE_EXES.iter().enumerate() {
                candidates.push(PwCandidate {
                    revision,
                    root_order,
                    rel_order,
                    root: root.clone(),
                    version_dir_name: dir_name.clone(),
                    rel_exe,
                });
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.revision
            .cmp(&a.revision)
            .then_with(|| a.root_order.cmp(&b.root_order))
            .then_with(|| a.rel_order.cmp(&b.rel_order))
    });

    for c in candidates {
        if let Some(verified) = resolve_trusted_playwright_executable_with(
            &c.root,
            &c.version_dir_name,
            c.rel_exe,
            trusted_uid,
            exec_identity,
            &lstat_fn,
            &canon_fn,
            &access_x_ok,
            &is_private_group,
        ) {
            return Some(verified);
        }
    }
    None
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn find_playwright_chromium_executable_with(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
) -> Option<PathBuf> {
    let is_private_group = make_cached_private_group_checker();
    find_playwright_chromium_executable_with_ops(
        xdg_cache_home,
        target_home,
        current_home,
        playwright_browsers_path,
        cwd,
        trusted_uid,
        exec_identity,
        |root| std::fs::metadata(root).is_ok_and(|m| m.is_dir()),
        |root| {
            let Ok(entries) = std::fs::read_dir(root) else {
                return Vec::new();
            };
            entries
                .flatten()
                .filter_map(|entry| {
                    let ft = entry.file_type().ok()?;
                    ft.is_dir()
                        .then(|| entry.file_name().to_string_lossy().into_owned())
                })
                .collect()
        },
        fs_trust_lstat,
        |p| std::fs::canonicalize(p).ok(),
        fs_eaccess_x_ok,
        is_private_group,
    )
}

#[cfg(target_os = "linux")]
pub(super) fn find_playwright_chromium_executable(
    target_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
) -> Option<PathBuf> {
    let xdg_cache = std::env::var("XDG_CACHE_HOME").ok();
    let current_home = std::env::var("HOME").ok();
    let pw_path = std::env::var("PLAYWRIGHT_BROWSERS_PATH").ok();
    let cwd = std::env::current_dir().ok();
    let exec_identity = current_unix_exec_identity(target_user);
    let trusted_uid = match exec_identity {
        UnixExecIdentity::Dropped { uid, .. } => Some(uid),
        _ => Some(unsafe { libc::geteuid() }),
    };
    find_playwright_chromium_executable_with(
        xdg_cache.as_deref(),
        target_user.map(|u| u.home.as_str()),
        current_home.as_deref(),
        pw_path.as_deref(),
        cwd.as_deref(),
        trusted_uid,
        &exec_identity,
    )
}

pub(super) fn first_existing_browser(
    args: &Map<String, Value>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    target_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
) -> Result<PathBuf, &'static str> {
    let explicit = optional_nonempty_str(args, "executablePath")
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("IMCODES_BROWSER_EXE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    #[cfg(target_os = "linux")]
    let linux_exec_identity = current_unix_exec_identity(target_user);
    for candidate in browser_executable_candidates(args) {
        let has_sep = candidate.contains('/') || candidate.contains('\\');
        let resolved = if has_sep {
            let p = PathBuf::from(&candidate);
            let normalized = if !p.is_absolute() && explicit.is_none() {
                std::env::current_dir()
                    .ok()
                    .map(|cwd| join_lexical_dot_clean(&cwd, &p))
                    .unwrap_or(p)
            } else {
                p
            };
            if is_executable_file(&normalized) {
                Some(normalized)
            } else {
                None
            }
        } else {
            #[cfg(target_os = "linux")]
            {
                if explicit.is_none() {
                    find_in_path_matching(&candidate, |p| {
                        is_usable_linux_auto_browser(p, &linux_exec_identity)
                    })
                } else {
                    find_in_path(&candidate)
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                find_in_path(&candidate)
            }
        };
        let Some(p) = resolved else {
            continue;
        };
        #[cfg(target_os = "linux")]
        if explicit.is_none() && !is_usable_linux_auto_browser(&p, &linux_exec_identity) {
            continue;
        }
        return Ok(p);
    }
    #[cfg(target_os = "linux")]
    {
        let channel = optional_nonempty_str(args, "channel").map(|s| s.to_ascii_lowercase());
        if explicit.is_none() && matches!(channel.as_deref(), None | Some("chromium")) {
            if let Some(pw) = find_playwright_chromium_executable(target_user) {
                return Ok(pw);
            }
        }
    }
    let _ = explicit;
    Err("browser_executable_not_found")
}

pub(super) fn reserve_free_port() -> Result<u16, &'static str> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|_| "browser_debug_port_unavailable")?;
    let port = listener
        .local_addr()
        .map_err(|_| "browser_debug_port_unavailable")?
        .port();
    drop(listener);
    if port == 0 {
        return Err("browser_debug_port_unavailable");
    }
    Ok(port)
}

pub(super) enum SpawnedBrowserHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser(crate::remote_desktop::windows_session::ActiveUserProcessGuard),
}

impl SpawnedBrowserHandle {
    pub(super) fn try_wait_exit(&mut self) -> Option<Option<i32>> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => match child.try_wait() {
                Ok(Some(status)) => Some(status.code()),
                Ok(None) => None,
                Err(_) => Some(None),
            },
            #[cfg(windows)]
            Self::TokioChild(child) => match child.try_wait() {
                Ok(Some(status)) => Some(status.code()),
                Ok(None) => None,
                Err(_) => Some(None),
            },
            #[cfg(windows)]
            Self::ActiveUser(handle) => handle.try_wait_exit().map(Some),
        }
    }

    pub(super) fn kill(&mut self) {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, pid } => {
                kill_unix_process_group(*pid);
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::ActiveUser(handle) => {
                handle.terminate();
            }
        }
    }
}

impl Drop for SpawnedBrowserHandle {
    fn drop(&mut self) {
        self.kill();
    }
}

pub(super) struct CdpClient {
    pub(super) cmd_tx: mpsc::UnboundedSender<CdpCommand>,
    pub(super) reader_task: tokio::task::JoinHandle<()>,
}

impl CdpClient {
    pub(super) fn is_alive(&self) -> bool {
        !self.reader_task.is_finished() && !self.cmd_tx.is_closed()
    }
}

pub(super) enum CdpCommand {
    Call {
        method: String,
        params: Value,
        resp_tx: oneshot::Sender<Result<Value, String>>,
    },
    WaitEvent {
        method: String,
        waiter_tx: oneshot::Sender<()>,
    },
}

pub(super) async fn apply_cdp_user_agent_override(
    client: &CdpClient,
    ua: &str,
    ua_meta: Option<&Value>,
    timeout_dur: Duration,
) -> Result<(), String> {
    if ua.is_empty() {
        return Ok(());
    }
    let mut params = Map::new();
    params.insert("userAgent".to_string(), json!(ua));
    if let Some(meta) = ua_meta {
        params.insert("userAgentMetadata".to_string(), meta.clone());
    }
    let primary_res = client
        .call(
            "Emulation.setUserAgentOverride",
            Value::Object(params),
            timeout_dur,
        )
        .await;
    if primary_res.is_ok() {
        return Ok(());
    }
    let primary_err = primary_res.err().unwrap_or_default();
    if primary_err.contains("timeout") || primary_err.contains("closed") {
        return Err(primary_err);
    }
    if ua_meta.is_some() {
        let retry_res = client
            .call(
                "Emulation.setUserAgentOverride",
                json!({ "userAgent": ua }),
                timeout_dur,
            )
            .await;
        if retry_res.is_ok() {
            return Ok(());
        }
        if let Err(err) = retry_res {
            if err.contains("timeout") || err.contains("closed") {
                return Err(err);
            }
        }
    }
    client
        .call(
            "Network.setUserAgentOverride",
            json!({ "userAgent": ua }),
            timeout_dur,
        )
        .await
        .map(|_| ())
}

impl CdpClient {
    pub(super) async fn connect(ws_url: &str, timeout_dur: Duration) -> Result<Self, String> {
        let (ws_stream, _) = tokio::time::timeout(
            timeout_dur,
            tokio_tungstenite::connect_async(ws_url),
        )
        .await
        .map_err(|_| "browser_cdp_connect_timeout".to_string())?
        .map_err(|e| format!("browser_cdp_connect_failed:{e}"))?;

        let (mut write, mut read) = ws_stream.split();
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<CdpCommand>();

        let reader_task = tokio::spawn(async move {
            let mut next_id: u64 = 1;
            let mut pending: HashMap<u64, oneshot::Sender<Result<Value, String>>> = HashMap::new();
            let mut waiters: Vec<(String, oneshot::Sender<()>)> = Vec::new();
            loop {
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        let Some(cmd) = cmd else {
                            break;
                        };
                        match cmd {
                            CdpCommand::Call { method, params, resp_tx } => {
                                let id = next_id;
                                next_id += 1;
                                let frame = json!({
                                    "id": id,
                                    "method": method,
                                    "params": params,
                                });
                                pending.insert(id, resp_tx);
                                if write.send(Message::Text(frame.to_string().into())).await.is_err() {
                                    if let Some(tx) = pending.remove(&id) {
                                        let _ = tx.send(Err("browser_cdp_closed".to_string()));
                                    }
                                    break;
                                }
                            }
                            CdpCommand::WaitEvent { method, waiter_tx } => {
                                waiters.push((method, waiter_tx));
                            }
                        }
                    }
                    inbound = read.next() => {
                        match inbound {
                            Some(Ok(Message::Text(txt))) => {
                                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                                    continue;
                                };
                                if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
                                    if let Some(tx) = pending.remove(&id) {
                                        if let Some(err) = val.get("error") {
                                            let msg = err
                                                .get("message")
                                                .and_then(|v| v.as_str())
                                                .map(ToString::to_string)
                                                .unwrap_or_else(|| err.to_string());
                                            let _ = tx.send(Err(msg));
                                        } else {
                                            let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                                        }
                                    }
                                } else if let Some(method) = val.get("method").and_then(|v| v.as_str()) {
                                    if val.get("sessionId").is_none() {
                                        let mut remaining = Vec::with_capacity(waiters.len());
                                        for (w_method, tx) in waiters.drain(..) {
                                            if w_method == method {
                                                let _ = tx.send(());
                                            } else {
                                                remaining.push((w_method, tx));
                                            }
                                        }
                                        waiters = remaining;
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        }
                    }
                }
            }
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("browser_cdp_closed".to_string()));
            }
        });

        Ok(Self {
            cmd_tx,
            reader_task,
        })
    }

    pub(super) async fn call(&self, method: &str, params: Value, timeout_dur: Duration) -> Result<Value, String> {
        let (resp_tx, resp_rx) = oneshot::channel();
        self.cmd_tx
            .send(CdpCommand::Call {
                method: method.to_string(),
                params,
                resp_tx,
            })
            .map_err(|_| "browser_cdp_not_connected".to_string())?;
        tokio::time::timeout(timeout_dur, resp_rx)
            .await
            .map_err(|_| format!("browser_cdp_timeout:{method}"))?
            .map_err(|_| "browser_cdp_closed".to_string())?
    }

    pub(super) fn subscribe_event(&self, method: &str) -> oneshot::Receiver<()> {
        let (waiter_tx, waiter_rx) = oneshot::channel();
        let _ = self.cmd_tx.send(CdpCommand::WaitEvent {
            method: method.to_string(),
            waiter_tx,
        });
        waiter_rx
    }

    pub(super) fn close(self) {
        self.reader_task.abort();
    }
}

pub(super) async fn remove_browser_profile_dir_retry(dir: &Path, deadline: Option<Instant>) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..6 {
        let res = match deadline {
            Some(dl) => {
                match tokio::time::timeout_at(tokio::time::Instant::from_std(dl), tokio::fs::remove_dir_all(dir)).await {
                    Ok(inner) => inner,
                    Err(_) => return Err("browser_timeout".to_string()),
                }
            }
            None => tokio::fs::remove_dir_all(dir).await,
        };
        match res {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 5 {
                    let sleep_dur = match deadline {
                        Some(dl) => remaining_until(dl).min(Duration::from_millis(50)),
                        None => Duration::from_millis(50),
                    };
                    if sleep_dur.is_zero() {
                        break;
                    }
                    tokio::time::sleep(sleep_dur).await;
                }
            }
        }
    }
    Err(last_err
        .map(|e| format!("browser_profile_cleanup_failed:{e}"))
        .unwrap_or_else(|| "browser_profile_cleanup_failed".to_string()))
}

pub(super) struct BrowserCleanupState {
    pub(super) child: Option<SpawnedBrowserHandle>,
    pub(super) user_data_dir: Option<PathBuf>,
    pub(super) client: Option<CdpClient>,
    pub(super) cdp_http_endpoint: Option<String>,
    pub(super) created_target_id: Option<String>,
}

impl BrowserCleanupState {
    pub(super) fn kill_local_sync(&mut self) {
        if let Some(mut handle) = self.child.take() {
            handle.kill();
        }
    }

    pub(super) fn needs_async_cleanup(&self) -> bool {
        self.client.is_some()
            || self.created_target_id.is_some()
            || self.user_data_dir.is_some()
    }

    pub(super) async fn run_cdp_close_and_dir(&mut self, owned_browser: bool) {
        if let Some(client) = self.client.take() {
            if owned_browser {
                let _ = tokio::time::timeout(
                    Duration::from_millis(800),
                    client.call("Browser.close", json!({}), Duration::from_millis(800)),
                )
                .await;
            } else if let Some(ref target_id) = self.created_target_id {
                let closed_via_cdp = tokio::time::timeout(
                    Duration::from_millis(500),
                    client.call(
                        "Target.closeTarget",
                        json!({ "targetId": target_id }),
                        Duration::from_millis(500),
                    ),
                )
                .await
                .is_ok_and(|r| r.is_ok());
                if !closed_via_cdp {
                    if let Some(ref base) = self.cdp_http_endpoint {
                        if let Ok(http) = reqwest::Client::builder().no_proxy().build() {
                            let _ = http
                                .get(format!("{base}/json/close/{target_id}"))
                                .timeout(Duration::from_millis(500))
                                .send()
                                .await;
                        }
                    }
                }
            }
            client.close();
        } else if let (Some(ref target_id), Some(ref base)) =
            (&self.created_target_id, &self.cdp_http_endpoint)
        {
            if let Ok(http) = reqwest::Client::builder().no_proxy().build() {
                let _ = http
                    .get(format!("{base}/json/close/{target_id}"))
                    .timeout(Duration::from_millis(500))
                    .send()
                    .await;
            }
        }
        self.created_target_id = None;
        self.cdp_http_endpoint = None;
        if let Some(dir) = self.user_data_dir.take() {
            let _ = remove_browser_profile_dir_retry(&dir, None).await;
        }
    }

    pub(super) async fn run(mut self) {
        self.kill_local_sync();
        let owned = false; // Child was already terminated synchronously when handing off async cleanup.
        self.run_cdp_close_and_dir(owned).await;
    }
}

pub(super) async fn close_external_target_http(
    base: &str,
    target_id: &str,
    deadline: Instant,
) -> Result<(), (String, bool)> {
    let rem_http = remaining_until(deadline);
    if rem_http.is_zero() {
        return Err(("browser_timeout".to_string(), true));
    }
    let http = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|_| ("browser_close_failed".to_string(), false))?;
    match tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        http.get(format!("{base}/json/close/{target_id}")).send(),
    )
    .await
    {
        Ok(Ok(resp)) if resp.status().is_success() => Ok(()),
        Ok(Ok(_)) => Err(("browser_close_failed".to_string(), false)),
        Ok(Err(e)) if e.is_timeout() => Err(("browser_timeout".to_string(), true)),
        Ok(Err(_)) => Err(("browser_close_failed".to_string(), false)),
        Err(_) => Err(("browser_timeout".to_string(), true)),
    }
}

#[derive(Default)]
pub(super) struct BrowserController {
    pub(super) child: Option<SpawnedBrowserHandle>,
    pub(super) user_data_dir: Option<PathBuf>,
    pub(super) client: Option<CdpClient>,
    pub(super) cdp_http_endpoint: Option<String>,
    pub(super) created_target_id: Option<String>,
    #[cfg(test)]
    pub(super) test_pre_spawn_delay: Option<Duration>,
    #[cfg(test)]
    pub(super) test_profile_created_tx: Option<tokio::sync::oneshot::Sender<PathBuf>>,
}

