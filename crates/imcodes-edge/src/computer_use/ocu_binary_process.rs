use super::*;

#[cfg(target_os = "linux")]
pub(super) async fn resolve_linux_ocu_spawn_context(
    bound_user: Option<&str>,
    #[cfg_attr(not(test), allow(unused_variables))] allow_headless_linux_test: bool,
) -> Result<LinuxDesktopContext, &'static str> {
    match resolve_linux_desktop_context(true, false, bound_user).await {
        Ok(c) => Ok(c),
        Err(err) => {
            #[cfg(test)]
            if allow_headless_linux_test
                && err == "linux_no_active_desktop_user"
                && !crate::config::is_effective_root()
            {
                return Ok(LinuxDesktopContext {
                    user: None,
                    env: std::env::vars().collect(),
                    has_graphical_display: false,
                });
            }
            Err(err)
        }
    }
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) struct UnixPathMeta {
    pub(super) is_dir: bool,
    pub(super) is_file: bool,
    pub(super) is_symlink: bool,
    pub(super) mode: u32,
    pub(super) uid: u32,
    pub(super) gid: u32,
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_unix_exec_path_valid_with<FLstat, FReadlink, FCheckEntry, FCheckSymlink>(
    path: &Path,
    cwd: Option<&Path>,
    mut lstat_fn: FLstat,
    mut readlink_fn: FReadlink,
    mut check_entry: FCheckEntry,
    mut check_symlink: FCheckSymlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
    FCheckEntry: FnMut(&Path, &UnixPathMeta, bool) -> bool,
    FCheckSymlink: FnMut(&Path, &UnixPathMeta) -> bool,
{
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::path::Component;

    enum OwnedComp {
        Root,
        Cur,
        Parent,
        Normal(OsString),
    }

    fn push_front_components(queue: &mut VecDeque<OwnedComp>, p: &Path) {
        let comps: Vec<OwnedComp> = p
            .components()
            .filter_map(|c| match c {
                Component::Prefix(_) => None,
                Component::RootDir => Some(OwnedComp::Root),
                Component::CurDir => Some(OwnedComp::Cur),
                Component::ParentDir => Some(OwnedComp::Parent),
                Component::Normal(s) => Some(OwnedComp::Normal(s.to_os_string())),
            })
            .collect();
        for c in comps.into_iter().rev() {
            queue.push_front(c);
        }
    }

    const MAX_SYMLINK_HOPS: usize = 40;
    let start_path = if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(base) = cwd {
        base.join(path)
    } else {
        return false;
    };
    if !start_path.is_absolute() {
        return false;
    }

    let mut queue = VecDeque::new();
    push_front_components(&mut queue, &start_path);
    let mut cur = PathBuf::new();
    let mut hops = 0usize;

    while let Some(comp) = queue.pop_front() {
        match comp {
            OwnedComp::Root => {
                if queue.is_empty() {
                    return false;
                }
                cur = PathBuf::from("/");
                let Some(meta) = lstat_fn(&cur) else {
                    return false;
                };
                if meta.is_symlink || !meta.is_dir || !check_entry(&cur, &meta, false) {
                    return false;
                }
            }
            OwnedComp::Cur => {
                if queue.is_empty() {
                    return false;
                }
            }
            OwnedComp::Parent => {
                if queue.is_empty() {
                    return false;
                }
                cur.pop();
            }
            OwnedComp::Normal(name) => {
                let next = cur.join(name);
                let Some(meta) = lstat_fn(&next) else {
                    return false;
                };
                if meta.is_symlink {
                    if !check_symlink(&next, &meta) {
                        return false;
                    }
                    hops += 1;
                    if hops > MAX_SYMLINK_HOPS {
                        return false;
                    }
                    let Some(target) = readlink_fn(&next) else {
                        return false;
                    };
                    if target.as_os_str().is_empty() {
                        return false;
                    }
                    if target.is_absolute() {
                        cur.clear();
                    }
                    push_front_components(&mut queue, &target);
                } else {
                    let is_final = queue.is_empty();
                    if !check_entry(&next, &meta, is_final) {
                        return false;
                    }
                    if is_final {
                        return true;
                    }
                    cur = next;
                }
            }
        }
    }
    false
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_path_executable_by_unix_user_with_ops<FLstat, FReadlink>(
    path: &Path,
    cwd: Option<&Path>,
    uid: u32,
    gid: u32,
    lstat_fn: FLstat,
    readlink_fn: FReadlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
{
    is_unix_exec_path_valid_with(
        path,
        cwd,
        lstat_fn,
        readlink_fn,
        |_p, meta, is_final| {
            let kind_ok = if is_final { meta.is_file } else { meta.is_dir };
            kind_ok && unix_mode_allows_exec(meta.mode, meta.uid, meta.gid, uid, gid)
        },
        |_p, _meta| true,
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_path_trusted_root_chain_with<FLstat, FReadlink>(
    path: &Path,
    cwd: Option<&Path>,
    required_owner_uid: u32,
    lstat_fn: FLstat,
    readlink_fn: FReadlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
{
    is_unix_exec_path_valid_with(
        path,
        cwd,
        lstat_fn,
        readlink_fn,
        |_p, meta, is_final| {
            let kind_ok = if is_final { meta.is_file } else { meta.is_dir };
            kind_ok && meta.uid == required_owner_uid && (meta.mode & 0o022) == 0
        },
        |_p, meta| meta.uid == required_owner_uid,
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn real_unix_lstat(path: &Path) -> Option<UnixPathMeta> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).ok()?;
    Some(UnixPathMeta {
        is_dir: m.is_dir(),
        is_file: m.is_file(),
        is_symlink: m.file_type().is_symlink(),
        mode: m.mode(),
        uid: m.uid(),
        gid: m.gid(),
    })
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_path_executable_by_unix_user_real_in(
    path: &Path,
    cwd: Option<&Path>,
    uid: u32,
    gid: u32,
) -> bool {
    is_path_executable_by_unix_user_with_ops(
        path,
        cwd,
        uid,
        gid,
        real_unix_lstat,
        |p| std::fs::read_link(p).ok(),
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_path_executable_by_unix_user_real(path: &Path, uid: u32, gid: u32) -> bool {
    let cwd = std::env::current_dir().ok();
    is_path_executable_by_unix_user_real_in(path, cwd.as_deref(), uid, gid)
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn is_path_trusted_root_chain_real_in(
    path: &Path,
    cwd: Option<&Path>,
    required_owner_uid: u32,
) -> bool {
    is_path_trusted_root_chain_with(
        path,
        cwd,
        required_owner_uid,
        real_unix_lstat,
        |p| std::fs::read_link(p).ok(),
    )
}

#[cfg(not(target_os = "macos"))]
pub(super) fn non_macos_open_computer_use_candidates(
    state_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    helper_dir: Option<&str>,
    explicit: Option<&str>,
    target_os: &str,
    target_arch: &str,
) -> Vec<PathBuf> {
    let binary = if target_os == "windows" {
        "open-computer-use.exe"
    } else {
        "open-computer-use"
    };
    let arch_key = match (target_os, target_arch) {
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("windows", "x86_64") => "win32-x64",
        ("windows", "aarch64") => "win32-arm64",
        _ => "unknown",
    };
    let mut candidates = Vec::new();
    if let Some(exp) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(exp));
    }
    if let Some(hdir) = helper_dir.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(Path::new(hdir).join(binary));
        candidates.push(Path::new(hdir).join(arch_key).join(binary));
    }
    if let Some(sd) = state_dir {
        candidates.push(sd.join("computer-use-helper").join(binary));
        candidates.push(sd.join("computer-use-helper").join(arch_key).join(binary));
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("computer-use-helper").join(binary));
        candidates.push(dir.join("computer-use-helper").join(arch_key).join(binary));
    }
    if target_os == "linux" {
        candidates.push(PathBuf::from(format!("{LINUX_SYSTEM_OCU_DIR}/{binary}")));
        candidates.push(PathBuf::from(format!("{LINUX_SYSTEM_OCU_DIR}/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{binary}")));
        candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{binary}")));
        candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!(
            "/usr/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
        )));
        candidates.push(PathBuf::from(format!(
            "/usr/local/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
        )));
    } else if target_os == "windows" {
        candidates.push(PathBuf::from(format!(r"{WINDOWS_DEFAULT_OCU_DIR}\open-computer-use.exe")));
    }
    candidates
}

#[cfg(not(target_os = "macos"))]
pub(super) fn anchor_path_against_cwd(path: &Path, resolve_cwd: Option<&Path>) -> Option<PathBuf> {
    if path.as_os_str().is_empty() {
        return None;
    }
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    let base = resolve_cwd.filter(|b| b.is_absolute())?;
    Some(join_lexical_dot_clean(base, path))
}

#[cfg(not(target_os = "macos"))]
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_non_macos_open_computer_use_binary_with<FAccess, FVerify>(
    state_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    helper_dir: Option<&str>,
    explicit: Option<&str>,
    path_var: Option<&std::ffi::OsStr>,
    resolve_cwd: Option<&Path>,
    target_os: &str,
    target_arch: &str,
    require_release_signature: bool,
    is_accessible: FAccess,
    verify_signature: FVerify,
) -> Result<PathBuf, &'static str>
where
    FAccess: Fn(&Path, bool) -> bool,
    FVerify: Fn(&Path) -> Result<PathBuf, &'static str>,
{
    let explicit_trimmed = explicit.map(str::trim).filter(|s| !s.is_empty());
    let explicit_anchored = if let Some(exp) = explicit_trimmed {
        let Some(abs_exp) = anchor_path_against_cwd(Path::new(exp), resolve_cwd) else {
            return Err("open_computer_use_helper_unavailable");
        };
        Some(abs_exp)
    } else {
        None
    };

    if !require_release_signature {
        if let Some(ref abs_exp) = explicit_anchored {
            return if abs_exp.is_absolute() && is_accessible(abs_exp, true) {
                Ok(abs_exp.clone())
            } else {
                Err("open_computer_use_helper_unavailable")
            };
        }
    }

    let binary = if target_os == "windows" {
        "open-computer-use.exe"
    } else {
        "open-computer-use"
    };
    let mut candidates = Vec::new();
    if let Some(ref abs_exp) = explicit_anchored {
        candidates.push(abs_exp.clone());
    }
    candidates.extend(
        non_macos_open_computer_use_candidates(
            state_dir,
            exe_dir,
            helper_dir,
            None,
            target_os,
            target_arch,
        )
        .into_iter()
        .filter_map(|cand| anchor_path_against_cwd(&cand, resolve_cwd)),
    );

    let path_binary = if require_release_signature {
        None
    } else {
        find_in_path_matching_with(binary, path_var, resolve_cwd, |cand| {
            cand.is_absolute() && is_accessible(cand, false)
        })
    };

    select_open_computer_use_binary_with(
        &candidates,
        require_release_signature,
        None,
        path_binary,
        |cand| {
            let is_explicit = explicit_anchored.as_ref().is_some_and(|exp| exp == cand);
            cand.is_absolute() && is_accessible(cand, is_explicit)
        },
        verify_signature,
    )
}

pub(super) fn resolve_open_computer_use_binary_for_unix_user(
    #[cfg_attr(target_os = "macos", allow(unused_variables))] state_dir: Option<&Path>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] target_user: Option<(u32, u32)>,
) -> Result<PathBuf, &'static str> {
    let explicit = std::env::var("IMCODES_COMPUTER_USE_EXE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let helper_dir = std::env::var("IMCODES_COMPUTER_USE_HELPER_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(target_os = "macos")]
    {
        let rel = current_darwin_release();
        let candidates = macos_open_computer_use_candidates(
            exe_dir.as_deref(),
            helper_dir.as_deref(),
            explicit.as_deref(),
        );
        return select_open_computer_use_binary_with(
            &candidates,
            true,
            explicit.as_deref(),
            None,
            is_executable_file,
            |cand| {
                verify_macos_candidate(cand, rel.as_deref())
                    .ok_or("open_computer_use_helper_unavailable")
            },
        );
    }

    #[cfg(not(target_os = "macos"))]
    {
        let resolve_cwd = std::env::current_dir().ok();
        let path_var = std::env::var_os("PATH");

        #[cfg(windows)]
        let pin = crate::remote_desktop::artifact::compiled_windows_signer_pin();
        #[cfg(not(windows))]
        let pin: Option<&'static str> = None;

        #[cfg(target_os = "linux")]
        let target_check = if crate::config::is_effective_root() {
            let Some((uid, gid)) = target_user else {
                return Err("open_computer_use_helper_unavailable");
            };
            Some((uid, gid))
        } else {
            None
        };

        resolve_non_macos_open_computer_use_binary_with(
            state_dir,
            exe_dir.as_deref(),
            helper_dir.as_deref(),
            explicit.as_deref(),
            path_var.as_deref(),
            resolve_cwd.as_deref(),
            std::env::consts::OS,
            std::env::consts::ARCH,
            pin.is_some(),
            |cand, is_explicit| {
                #[cfg(target_os = "linux")]
                if let Some((uid, gid)) = target_check {
                    if !is_path_executable_by_unix_user_real_in(cand, resolve_cwd.as_deref(), uid, gid) {
                        return false;
                    }
                    return is_explicit
                        || is_path_trusted_root_chain_real_in(cand, resolve_cwd.as_deref(), 0);
                }
                #[cfg(not(target_os = "linux"))]
                let _ = is_explicit;
                cand.is_absolute() && is_executable_file(cand)
            },
            |cand| {
                #[cfg(windows)]
                {
                    if let Some(p) = pin {
                        crate::upgrade::verify_windows_authenticode_trust(cand, p)
                            .map_err(|_| "open_computer_use_helper_unavailable")?;
                        return Ok(cand.to_path_buf());
                    }
                }
                Ok(cand.to_path_buf())
            },
        )
    }
}

pub(super) enum OcuStdin {
    Tokio(tokio::process::ChildStdin),
    #[cfg(windows)]
    ActiveUserPipe(tokio::net::windows::named_pipe::NamedPipeServer),
}

pub(super) enum OcuProcessHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser {
        process: Arc<crate::remote_desktop::windows_session::ActiveUserProcessGuard>,
        ctl: Option<AsyncBufReader<tokio::net::windows::named_pipe::NamedPipeServer>>,
    },
    #[cfg(test)]
    TestMock,
}

pub(super) fn exit_status_parts(status: std::process::ExitStatus) -> (Option<i32>, Option<i32>) {
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal = None;
    (status.code(), signal)
}

impl OcuProcessHandle {
    pub(super) fn pid_u32(&self) -> Option<u32> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { pid, .. } => Some(*pid),
            #[cfg(windows)]
            Self::TokioChild(child) => child.id(),
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => process.pid(),
            #[cfg(test)]
            Self::TestMock => None,
        }
    }

    pub(super) fn try_wait_exit(&mut self) -> Option<i32> {
        self.try_wait_exit_status().and_then(|(code, _)| code)
    }

    pub(super) fn try_wait_exit_status(&mut self) -> Option<(Option<i32>, Option<i32>)> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => child
                .try_wait()
                .ok()
                .flatten()
                .map(exit_status_parts),
            #[cfg(windows)]
            Self::TokioChild(child) => child
                .try_wait()
                .ok()
                .flatten()
                .map(exit_status_parts),
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => process.try_wait_exit().map(|code| (Some(code), None)),
            #[cfg(test)]
            Self::TestMock => None,
        }
    }

    pub(super) async fn wait_exit_bounded(
        &mut self,
        timeout: Duration,
    ) -> Result<(Option<i32>, Option<i32>), ()> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => {
                match tokio::time::timeout(timeout, child.wait()).await {
                    Ok(Ok(status)) => Ok(exit_status_parts(status)),
                    _ => Err(()),
                }
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                match tokio::time::timeout(timeout, child.wait()).await {
                    Ok(Ok(status)) => Ok(exit_status_parts(status)),
                    _ => Err(()),
                }
            }
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => {
                let proc_arc = Arc::clone(process);
                let timeout_ms = timeout.as_millis().clamp(1, u32::MAX as u128) as u32;
                match tokio::task::spawn_blocking(move || proc_arc.wait_exit_timeout(timeout_ms))
                    .await
                {
                    Ok(Some(code)) => Ok((Some(code), None)),
                    _ => Err(()),
                }
            }
            #[cfg(test)]
            Self::TestMock => Ok((Some(0), None)),
        }
    }

    pub(super) fn is_alive(&mut self) -> bool {
        self.try_wait_exit_status().is_none()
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
            Self::ActiveUser { process, ctl } => {
                drop(ctl.take());
                process.terminate();
            }
            #[cfg(test)]
            Self::TestMock => {}
        }
    }
}

impl Drop for OcuProcessHandle {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(any(target_os = "macos", test))]
pub const INTERNAL_SPAWN_DISCLAIMED_FLAG: &str = "--internal-spawn-disclaimed";
#[cfg(any(target_os = "macos", test))]
pub const INTERNAL_MACOS_TYPE_TEXT_FLAG: &str = "--internal-macos-type-text";
#[cfg(any(target_os = "macos", test))]
pub const INTERNAL_MACOS_CLICK_FLAG: &str = "--internal-macos-click";

pub(super) const MACOS_CGEVENT_MAX_UNICODE_UNITS: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum KeyboardTextSegment {
    Text(String),
    Tab,
    Return,
}

pub(super) fn tokenize_keyboard_text_segments(text: &str) -> Vec<KeyboardTextSegment> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut buf_start = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\t' => {
                if i > buf_start {
                    out.push(KeyboardTextSegment::Text(text[buf_start..i].to_string()));
                }
                out.push(KeyboardTextSegment::Tab);
                i += 1;
                buf_start = i;
            }
            b'\r' => {
                if i > buf_start {
                    out.push(KeyboardTextSegment::Text(text[buf_start..i].to_string()));
                }
                out.push(KeyboardTextSegment::Return);
                i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    2
                } else {
                    1
                };
                buf_start = i;
            }
            b'\n' => {
                if i > buf_start {
                    out.push(KeyboardTextSegment::Text(text[buf_start..i].to_string()));
                }
                out.push(KeyboardTextSegment::Return);
                i += 1;
                buf_start = i;
            }
            _ => {
                i += 1;
            }
        }
    }
    if buf_start < bytes.len() {
        out.push(KeyboardTextSegment::Text(text[buf_start..].to_string()));
    }
    out
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn chunk_utf16_for_macos(text: &str, max_units: usize) -> Vec<Vec<u16>> {
    if text.is_empty() {
        return Vec::new();
    }
    let limit = max_units.max(2);
    let mut chunks: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    let mut buf = [0u16; 2];
    for ch in text.chars() {
        let units = ch.encode_utf16(&mut buf);
        if !current.is_empty() && current.len() + units.len() > limit {
            chunks.push(current);
            current = Vec::new();
        }
        current.extend_from_slice(units);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

#[cfg(all(windows, not(test)))]
pub(super) type WinFastInputSlot<'a> = &'a Arc<Mutex<Option<SessionBoundClient<WindowsFastInputClient>>>>;
#[cfg(not(all(windows, not(test))))]
pub(super) type WinFastInputSlot<'a> = &'a Arc<Mutex<Option<()>>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum DirectInputOutcome {
    Completed,
    Fallback(String),
    Fatal {
        error: String,
        timed_out: bool,
        cancelled: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CoordinateClickButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct CoordinateClickArgs {
    pub(super) app: Option<String>,
    pub(super) coords_are_screen: bool,
    pub(super) x: f64,
    pub(super) y: f64,
    pub(super) button: CoordinateClickButton,
    pub(super) clicks: u32,
    pub(super) smooth: bool,
}

pub(super) fn parse_screen_coords_flag(args: &Map<String, Value>) -> Option<bool> {
    match args.get("screen") {
        None => Some(false),
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => None,
    }
}

pub(super) fn direct_tool_completed_label(tool: &str) -> &'static str {
    match tool {
        "type_text" => "type_text completed",
        "type" => "type completed",
        "click" => "click completed",
        "right_click" => "right_click completed",
        "double_click" => "double_click completed",
        "triple_click" => "triple_click completed",
        "middle_click" => "middle_click completed",
        "press_key" => "press_key completed",
        "key" => "key completed",
        "hold_key" => "hold_key completed",
        "move" => "move completed",
        "mouse_down" => "mouse_down completed",
        "mouse_up" => "mouse_up completed",
        "scroll" => "scroll completed",
        "drag" => "drag completed",
        _ => "action completed",
    }
}

pub(super) fn parse_fast_coordinate_click_args(tool: &str, args: &Map<String, Value>) -> Option<CoordinateClickArgs> {
    let (default_button, default_clicks, allow_override) = match tool {
        "click" => (CoordinateClickButton::Left, 1u32, true),
        "right_click" => (CoordinateClickButton::Right, 1u32, false),
        "double_click" => (CoordinateClickButton::Left, 2u32, false),
        "triple_click" => (CoordinateClickButton::Left, 3u32, false),
        "middle_click" => (CoordinateClickButton::Middle, 1u32, false),
        _ => return None,
    };
    let smooth = match args.get("smooth") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return None,
    };
    if matches!(args.get("element_index"), Some(v) if !v.is_null()) {
        return None;
    }
    let coords_are_screen = parse_screen_coords_flag(args)?;
    let app = optional_nonempty_str(args, "app").map(str::to_string);
    if app.is_none() && !coords_are_screen {
        return None;
    }
    let x = args.get("x").and_then(|v| v.as_f64()).filter(|n| n.is_finite())?;
    let y = args.get("y").and_then(|v| v.as_f64()).filter(|n| n.is_finite())?;
    let button = if allow_override {
        let raw_button = args.get("mouse_button").or_else(|| args.get("button"));
        match raw_button {
            None => default_button,
            Some(v) => match v.as_str() {
                Some("left") => CoordinateClickButton::Left,
                Some("right") => CoordinateClickButton::Right,
                Some("middle") => CoordinateClickButton::Middle,
                _ => return None,
            },
        }
    } else {
        default_button
    };
    let clicks = if allow_override {
        let raw_clicks = args.get("click_count").or_else(|| args.get("clicks"));
        match raw_clicks {
            None => default_clicks,
            Some(v) => {
                let n = v.as_f64().filter(|n| n.is_finite())?;
                (n.round() as i64).clamp(1, 3) as u32
            }
        }
    } else {
        default_clicks
    };
    Some(CoordinateClickArgs {
        app,
        coords_are_screen,
        x,
        y,
        button,
        clicks,
        smooth,
    })
}

pub(super) fn should_use_direct_coordinate_click_for_platform(is_macos: bool, parsed: &CoordinateClickArgs) -> bool {
    if is_macos && !parsed.coords_are_screen {
        !parsed.smooth
    } else {
        true
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct WindowBoundsEntry {
    pub(super) layer: i64,
    pub(super) pid: i64,
    pub(super) owner_name: String,
    pub(super) x: f64,
    pub(super) y: f64,
    pub(super) width: f64,
    pub(super) height: f64,
    pub(super) alpha: f64,
}

pub(super) fn app_name_matches_owner(owner_name: &str, app: &str) -> bool {
    let owner = owner_name.trim();
    let target = app.trim();
    if owner.is_empty() || target.is_empty() {
        return false;
    }
    if owner.eq_ignore_ascii_case(target) {
        return true;
    }
    if let Some(stripped) = strip_ascii_ci_suffix(target, ".app") {
        if !stripped.trim().is_empty() && owner.eq_ignore_ascii_case(stripped.trim()) {
            return true;
        }
    }
    false
}

pub(super) fn resolve_target_window_screen_point_with_coords(
    windows: &[WindowBoundsEntry],
    app: &str,
    coord_x: f64,
    coord_y: f64,
    coords_are_screen: bool,
    bundle_pid: Option<i64>,
) -> Result<(f64, f64), &'static str> {
    if !coord_x.is_finite() || !coord_y.is_finite() {
        return Err("invalid_click_coordinates");
    }
    let matched_idx = windows
        .iter()
        .position(|w| w.layer == 0 && w.width > 0.0 && w.height > 0.0 && app_name_matches_owner(&w.owner_name, app))
        .or_else(|| {
            bundle_pid.and_then(|pid| {
                windows
                    .iter()
                    .position(|w| w.layer == 0 && w.width > 0.0 && w.height > 0.0 && w.pid == pid)
            })
        })
        .ok_or("window_not_found")?;
    let matched = &windows[matched_idx];
    let (screen_x, screen_y) = if coords_are_screen {
        if coord_x < matched.x
            || coord_y < matched.y
            || coord_x > matched.x + matched.width
            || coord_y > matched.y + matched.height
        {
            return Err("coords_out_of_window");
        }
        (coord_x, coord_y)
    } else {
        if coord_x < 0.0 || coord_y < 0.0 || coord_x > matched.width || coord_y > matched.height {
            return Err("coords_out_of_window");
        }
        (matched.x + coord_x, matched.y + coord_y)
    };
    for front in &windows[..matched_idx] {
        if front.layer < 0 || front.alpha <= 0.01 || front.width <= 0.0 || front.height <= 0.0 {
            continue;
        }
        if screen_x >= front.x
            && screen_x <= front.x + front.width
            && screen_y >= front.y
            && screen_y <= front.y + front.height
        {
            return Err("window_occluded");
        }
    }
    Ok((screen_x, screen_y))
}

pub(super) fn resolve_target_window_screen_point(
    windows: &[WindowBoundsEntry],
    app: &str,
    rel_x: f64,
    rel_y: f64,
    bundle_pid: Option<i64>,
) -> Result<(f64, f64), &'static str> {
    resolve_target_window_screen_point_with_coords(windows, app, rel_x, rel_y, false, bundle_pid)
}

#[cfg(target_os = "macos")]
pub(super) mod macos_cgevent {
    use std::ffi::c_void;

    pub type CGEventRef = *mut c_void;
    pub type CGEventSourceRef = *mut c_void;
    pub type CGEventTapLocation = u32;
    pub type CGEventFlags = u64;
    pub type CGEventField = u32;
    pub type CGEventType = u32;
    pub type CGMouseButton = u32;
    pub type CGWindowID = u32;
    pub type CGWindowListOption = u32;
    pub type CGKeyCode = u16;
    pub type UniCharCount = std::os::raw::c_ulong;
    pub type UniChar = u16;
    pub type CGEventSourceStateID = i32;
    pub type CFArrayRef = *const c_void;
    pub type CFDictionaryRef = *const c_void;
    pub type CFStringRef = *const c_void;
    pub type CFNumberRef = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGSize {
        pub width: f64,
        pub height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGRect {
        pub origin: CGPoint,
        pub size: CGSize,
    }

    impl Default for CGPoint {
        fn default() -> Self {
            Self { x: 0.0, y: 0.0 }
        }
    }

    pub const K_CG_EVENT_SOURCE_STATE_PRIVATE: CGEventSourceStateID = -1;
    pub const K_CG_HID_EVENT_TAP: CGEventTapLocation = 0;
    pub const K_CG_KEY_TAB: CGKeyCode = 48;
    pub const K_CG_KEY_RETURN: CGKeyCode = 36;
    pub const K_CG_MOUSE_EVENT_CLICK_STATE: CGEventField = 1;
    pub const K_CG_EVENT_LEFT_MOUSE_DOWN: CGEventType = 1;
    pub const K_CG_EVENT_LEFT_MOUSE_UP: CGEventType = 2;
    pub const K_CG_EVENT_RIGHT_MOUSE_DOWN: CGEventType = 3;
    pub const K_CG_EVENT_RIGHT_MOUSE_UP: CGEventType = 4;
    pub const K_CG_EVENT_OTHER_MOUSE_DOWN: CGEventType = 25;
    pub const K_CG_EVENT_OTHER_MOUSE_UP: CGEventType = 26;
    pub const K_CG_MOUSE_BUTTON_LEFT: CGMouseButton = 0;
    pub const K_CG_MOUSE_BUTTON_RIGHT: CGMouseButton = 1;
    pub const K_CG_MOUSE_BUTTON_CENTER: CGMouseButton = 2;
    pub const K_CG_NULL_WINDOW_ID: CGWindowID = 0;
    pub const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: CGWindowListOption = 1 << 0;
    pub const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: CGWindowListOption = 1 << 4;
    pub const K_CF_NUMBER_SINT64_TYPE: i32 = 4;
    pub const K_CF_NUMBER_FLOAT64_TYPE: i32 = 6;
    pub const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    pub const K_AX_ERROR_SUCCESS: i32 = 0;
    pub const K_AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
    pub const K_AX_ERROR_ACTION_UNSUPPORTED: i32 = -25206;
    pub const K_AX_ERROR_API_DISABLED: i32 = -25211;
    pub const K_AX_VALUE_TYPE_CGPOINT: u32 = 1;
    pub const K_AX_VALUE_TYPE_CGSIZE: u32 = 2;
    pub const K_AX_VALUE_AX_ERROR_TYPE: u32 = 5;

    pub type CFTypeRef = *const c_void;
    pub type CFBooleanRef = *const c_void;
    pub type AXUIElementRef = *const c_void;
    pub type AXValueRef = *const c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        pub fn AXIsProcessTrusted() -> u8;
        pub fn AXUIElementGetTypeID() -> usize;
        pub fn AXValueGetTypeID() -> usize;
        pub fn AXUIElementCreateApplication(pid: libc::pid_t) -> AXUIElementRef;
        pub fn AXUIElementCreateSystemWide() -> AXUIElementRef;
        pub fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut libc::pid_t) -> i32;
        pub fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, timeoutInSeconds: f32) -> i32;
        pub fn AXUIElementCopyAttributeValue(
            element: AXUIElementRef,
            attribute: CFStringRef,
            value: *mut CFTypeRef,
        ) -> i32;
        pub fn AXUIElementGetAttributeValueCount(
            element: AXUIElementRef,
            attribute: CFStringRef,
            count: *mut isize,
        ) -> i32;
        pub fn AXUIElementCopyMultipleAttributeValues(
            element: AXUIElementRef,
            attributes: CFArrayRef,
            options: u32,
            values: *mut CFArrayRef,
        ) -> i32;
        pub fn AXUIElementCopyElementAtPosition(
            application: AXUIElementRef,
            x: f32,
            y: f32,
            element: *mut AXUIElementRef,
        ) -> i32;
        pub fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef) -> i32;
        pub fn AXUIElementIsAttributeSettable(
            element: AXUIElementRef,
            attribute: CFStringRef,
            settable: *mut u8,
        ) -> i32;
        pub fn AXUIElementSetAttributeValue(
            element: AXUIElementRef,
            attribute: CFStringRef,
            value: CFTypeRef,
        ) -> i32;
        pub fn AXValueGetType(value: AXValueRef) -> u32;
        pub fn AXValueGetValue(value: AXValueRef, theType: u32, valuePtr: *mut c_void) -> bool;
    }

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    #[link(name = "objc")]
    extern "C" {
        pub fn objc_getClass(name: *const std::os::raw::c_char) -> *const c_void;
        pub fn sel_registerName(name: *const std::os::raw::c_char) -> *const c_void;
        pub fn objc_msgSend();
        pub fn objc_autoreleasePoolPush() -> *mut c_void;
        pub fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        pub static kCGWindowLayer: CFStringRef;
        pub static kCGWindowOwnerName: CFStringRef;
        pub static kCGWindowOwnerPID: CFStringRef;
        pub static kCGWindowNumber: CFStringRef;
        pub static kCGWindowName: CFStringRef;
        pub static kCGWindowBounds: CFStringRef;
        pub static kCGWindowAlpha: CFStringRef;

        pub fn CGPreflightPostEventAccess() -> bool;
        pub fn CGEventSourceCreate(stateID: CGEventSourceStateID) -> CGEventSourceRef;
        pub fn CGEventCreateKeyboardEvent(
            source: CGEventSourceRef,
            virtualKey: CGKeyCode,
            keyDown: bool,
        ) -> CGEventRef;
        pub fn CGEventKeyboardSetUnicodeString(
            event: CGEventRef,
            stringLength: UniCharCount,
            unicodeString: *const UniChar,
        );
        pub fn CGEventCreateMouseEvent(
            source: CGEventSourceRef,
            mouseType: CGEventType,
            mouseCursorPosition: CGPoint,
            mouseButton: CGMouseButton,
        ) -> CGEventRef;
        pub fn CGEventSetIntegerValueField(event: CGEventRef, field: CGEventField, value: i64);
        pub fn CGEventSetFlags(event: CGEventRef, flags: CGEventFlags);
        pub fn CGEventPost(tap: CGEventTapLocation, event: CGEventRef);
        pub fn CGWindowListCopyWindowInfo(
            option: CGWindowListOption,
            relativeToWindow: CGWindowID,
        ) -> CFArrayRef;
        pub fn CGRectMakeWithDictionaryRepresentation(
            dict: CFDictionaryRef,
            rect: *mut CGRect,
        ) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        pub static kCFAllocatorDefault: *const c_void;
        pub static kCFTypeArrayCallBacks: c_void;

        pub fn CFRetain(cf: *const c_void) -> *const c_void;
        pub fn CFRelease(cf: *const c_void);
        pub fn CFGetTypeID(cf: *const c_void) -> usize;
        pub fn CFEqual(cf1: *const c_void, cf2: *const c_void) -> u8;
        pub fn CFHash(cf: *const c_void) -> usize;
        pub fn CFArrayGetCount(theArray: CFArrayRef) -> isize;
        pub fn CFArrayGetValueAtIndex(theArray: CFArrayRef, idx: isize) -> *const c_void;
        pub fn CFArrayCreate(
            allocator: *const c_void,
            values: *const *const c_void,
            numValues: isize,
            callBacks: *const c_void,
        ) -> CFArrayRef;
        pub fn CFDictionaryGetValue(theDict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        pub fn CFNumberGetValue(number: CFNumberRef, theType: i32, valuePtr: *mut c_void) -> bool;
        pub fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
        pub fn CFStringGetLength(theString: CFStringRef) -> isize;
        pub fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        pub fn CFStringGetCString(
            theString: CFStringRef,
            buffer: *mut std::os::raw::c_char,
            bufferSize: isize,
            encoding: u32,
        ) -> u8;
        pub fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            numBytes: isize,
            encoding: u32,
            isExternalRepresentation: u8,
        ) -> CFStringRef;
        pub fn CFStringGetTypeID() -> usize;
        pub fn CFBooleanGetTypeID() -> usize;
        pub fn CFNumberGetTypeID() -> usize;
        pub fn CFArrayGetTypeID() -> usize;
        pub fn CFURLCreateFromFileSystemRepresentation(
            allocator: *const c_void,
            buffer: *const u8,
            bufLen: isize,
            isDirectory: u8,
        ) -> *const c_void;
        pub fn CFBundleCreate(allocator: *const c_void, bundleURL: *const c_void) -> *const c_void;
        pub fn CFBundleGetIdentifier(bundle: *const c_void) -> CFStringRef;
    }

    extern "C" {
        pub fn proc_pidpath(
            pid: libc::c_int,
            buffer: *mut c_void,
            buffersize: u32,
        ) -> libc::c_int;
    }
}

#[cfg(target_os = "macos")]
pub(super) struct CfOwned(pub(super) *const std::ffi::c_void);

#[cfg(target_os = "macos")]
unsafe impl Send for CfOwned {}

#[cfg(target_os = "macos")]
unsafe impl Sync for CfOwned {}

#[cfg(target_os = "macos")]
impl CfOwned {
    pub(super) unsafe fn from_retained(ptr: *const std::ffi::c_void) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }

    pub(super) unsafe fn from_borrowed(ptr: *const std::ffi::c_void) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(macos_cgevent::CFRetain(ptr)))
        }
    }

    pub(super) fn as_ptr(&self) -> *const std::ffi::c_void {
        self.0
    }
}

