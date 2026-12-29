use super::*;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_required_helper_name(darwin_release: Option<&str>) -> &'static str {
    if darwin_release
        .and_then(parse_darwin_major_version)
        .is_some_and(|major| major < MACOS_SONOMA_DARWIN_MAJOR)
    {
        MACOS_COMPUTER_USE_LEGACY_EXECUTABLE
    } else {
        MACOS_COMPUTER_USE_EXECUTABLE
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_aidesk_bundle_has_required_helper(
    app_bundle: &Path,
    darwin_release: Option<&str>,
) -> bool {
    let required = macos_required_helper_name(darwin_release);
    if required == MACOS_COMPUTER_USE_LEGACY_EXECUTABLE {
        return app_bundle
            .join("Contents")
            .join("Helpers")
            .join(MACOS_COMPUTER_USE_LEGACY_EXECUTABLE)
            .is_file();
    }
    true
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_open_computer_use_candidates(
    exe_dir: Option<&Path>,
    helper_dir_override: Option<&str>,
    explicit_override: Option<&str>,
) -> Vec<PathBuf> {
    let push_bundle_candidates = |out: &mut Vec<PathBuf>, root: &Path| {
        out.push(
            root.join(MACOS_AIDESK_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
        out.push(
            root.join(MACOS_COMPUTER_USE_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    };

    let mut out = Vec::new();
    if let Some(explicit) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(PathBuf::from(explicit));
        return out;
    }
    if let Some(hdir) = helper_dir_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(hdir);
        push_bundle_candidates(&mut out, p);
        out.push(p.join("open-computer-use"));
    }
    if let Some(dir) = exe_dir {
        let helper_base = dir.join("computer-use-helper");
        let darwin_uni = helper_base.join("darwin-universal");
        push_bundle_candidates(&mut out, &darwin_uni);
        out.push(darwin_uni.join("open-computer-use"));
        push_bundle_candidates(&mut out, &helper_base);
        out.push(helper_base.join("open-computer-use"));
    }
    // 1. Packaged aidesk responsible .app bundle (TCC owner: to.aidesk.app)
    out.push(
        Path::new("/Library/Application Support/aidesk")
            .join(MACOS_AIDESK_APP_NAME)
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE),
    );
    // 2. imcodes-node-computer-use runtime root
    push_bundle_candidates(
        &mut out,
        Path::new("/Library/Application Support/imcodes-node-computer-use"),
    );
    // 3. imcodes-node computer-use-helper dir
    let imcodes_node_helper =
        Path::new("/Library/Application Support/imcodes-node/computer-use-helper");
    push_bundle_candidates(&mut out, imcodes_node_helper);
    out.push(imcodes_node_helper.join("darwin-universal").join("open-computer-use"));
    out.push(imcodes_node_helper.join("open-computer-use"));

    let mut seen = HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

#[cfg(target_os = "macos")]
pub(super) fn current_darwin_release() -> Option<String> {
    use std::ffi::CStr;
    let mut info: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut info) } != 0 {
        return None;
    }
    unsafe { CStr::from_ptr(info.release.as_ptr()) }
        .to_str()
        .ok()
        .map(ToString::to_string)
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(super) fn verify_macos_candidate_with<FVerifyAidesk, FVerifyOcu, FHelper, FExec>(
    candidate: &Path,
    darwin_release: Option<&str>,
    verify_aidesk: FVerifyAidesk,
    verify_ocu: FVerifyOcu,
    has_required_helper: FHelper,
    is_exec: FExec,
) -> Option<PathBuf>
where
    FVerifyAidesk: Fn(&Path) -> Option<PathBuf>,
    FVerifyOcu: Fn(&Path) -> Option<PathBuf>,
    FHelper: Fn(&Path, Option<&str>) -> bool,
    FExec: Fn(&Path) -> bool,
{
    let app_bundle = candidate.parent()?.parent()?.parent()?;
    let app_name = app_bundle.file_name().and_then(|n| n.to_str());
    let file_name = candidate.file_name().and_then(|n| n.to_str());
    if app_name == Some(MACOS_AIDESK_APP_NAME) && file_name == Some(MACOS_AIDESK_EXECUTABLE) {
        let verified_app = verify_aidesk(app_bundle)?;
        if !has_required_helper(&verified_app, darwin_release) {
            return None;
        }
        return Some(
            verified_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
    }
    if app_name == Some(MACOS_COMPUTER_USE_APP_NAME)
        && file_name == Some(MACOS_COMPUTER_USE_EXECUTABLE)
    {
        if !is_exec(candidate) {
            return None;
        }
        let verified_app = verify_ocu(app_bundle)?;
        return Some(
            verified_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    }
    // Fail closed: arbitrary or unsigned standalone executables on macOS MUST never pass signature verification.
    None
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(super) fn verify_macos_disclaimed_browser_candidate_with<FNoSymlink, FExec, FVerifySig>(
    candidate: &Path,
    no_symlink_components: FNoSymlink,
    is_exec: FExec,
    verify_sig: FVerifySig,
) -> Option<PathBuf>
where
    FNoSymlink: Fn(&Path) -> bool,
    FExec: Fn(&Path) -> bool,
    FVerifySig: Fn(&Path, &TrustedMacosBrowserSpec) -> bool,
{
    let spec = find_trusted_macos_browser_spec(candidate)?;
    if !no_symlink_components(candidate) || !is_exec(candidate) {
        return None;
    }
    if !verify_sig(candidate, spec) {
        return None;
    }
    Some(candidate.to_path_buf())
}

#[cfg(target_os = "macos")]
pub(super) fn path_has_no_symlink_components(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let mut cur = PathBuf::new();
    let components: Vec<_> = path.components().collect();
    for (idx, comp) in components.iter().enumerate() {
        cur.push(comp.as_os_str());
        let Ok(meta) = std::fs::symlink_metadata(&cur) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
        let is_last = idx + 1 == components.len();
        if is_last {
            if !meta.file_type().is_file() {
                return false;
            }
        } else if !meta.file_type().is_dir() {
            return false;
        }
    }
    std::fs::canonicalize(path).ok().as_deref() == Some(path)
}

#[cfg(target_os = "macos")]
pub(super) fn verify_macos_candidate(candidate: &Path, darwin_release: Option<&str>) -> Option<PathBuf> {
    use crate::remote_desktop::ipc::{
        verify_macos_responsible_app_identity_with, MacosResponsibleAppVerifier,
        RealMacosResponsibleAppVerifier,
    };
    if let Some(ocu_path) = verify_macos_candidate_with(
        candidate,
        darwin_release,
        |app_bundle| {
            verify_macos_responsible_app_identity_with(app_bundle, &RealMacosResponsibleAppVerifier)
                .ok()
        },
        |app_bundle| {
            let canonical_app = std::fs::canonicalize(app_bundle).ok()?;
            let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
                "com.ifuryst.opencomputeruse",
                "J9P29FA5BX",
            );
            RealMacosResponsibleAppVerifier
                .verify_app(
                    &canonical_app,
                    "com.ifuryst.opencomputeruse",
                    "J9P29FA5BX",
                    &expected_req,
                )
                .ok()?;
            Some(canonical_app)
        },
        macos_aidesk_bundle_has_required_helper,
        is_executable_file,
    ) {
        return Some(ocu_path);
    }

    verify_macos_disclaimed_browser_candidate_with(
        candidate,
        path_has_no_symlink_components,
        is_executable_file,
        |bin, spec| {
            let expected_req = match spec.team_id.as_deref() {
                Some(team_id) => {
                    crate::remote_desktop::artifact::apple_designated_requirement(
                        &spec.bundle_id,
                        team_id,
                    )
                }
                None => format!(
                    "identifier {}",
                    if spec.bundle_id.chars().all(|c| c.is_ascii_alphanumeric()) {
                        spec.bundle_id.clone()
                    } else {
                        format!("\"{}\"", spec.bundle_id)
                    }
                ),
            };
            crate::remote_desktop::artifact::verify_macos_executable_signature(
                bin,
                spec.team_id.as_deref(),
                &expected_req,
            )
            .is_ok()
        },
    )
}

pub const OCU_SOURCE_DIGEST_FILENAME: &str = ".open-computer-use-source.sha256";
#[cfg_attr(not(windows), allow(dead_code))]
pub const WINDOWS_DEFAULT_OCU_DIR: &str = r"C:\ProgramData\imcodes-node\computer-use-helper";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const LINUX_SYSTEM_OCU_DIR: &str = "/opt/imcodes/computer-use-helper";

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn validate_macos_archive_entries(entries: &[&str]) -> Result<&'static str, &'static str> {
    if entries.is_empty() {
        return Err("computer_use_app_archive_empty");
    }
    let mut detected_root: Option<&'static str> = None;
    for raw_entry in entries {
        let entry = raw_entry.strip_suffix('/').unwrap_or(raw_entry);
        if entry.is_empty() || entry.starts_with('/') || entry.contains('\\') {
            return Err("computer_use_app_archive_unsafe");
        }
        let mut parts = entry.split('/');
        let first = parts.next().unwrap_or("");
        let root_name = if first == MACOS_AIDESK_APP_NAME {
            MACOS_AIDESK_APP_NAME
        } else if first == MACOS_COMPUTER_USE_APP_NAME {
            MACOS_COMPUTER_USE_APP_NAME
        } else {
            return Err("computer_use_app_archive_unsafe");
        };
        if let Some(prev) = detected_root {
            if prev != root_name {
                return Err("computer_use_app_archive_unsafe");
            }
        } else {
            detected_root = Some(root_name);
        }
        for comp in parts {
            if comp.is_empty() || comp == "." || comp == ".." {
                return Err("computer_use_app_archive_unsafe");
            }
        }
    }
    detected_root.ok_or("computer_use_app_archive_empty")
}

pub fn read_sha256_marker(marker_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(marker_path).ok()?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

pub fn write_sha256_marker(marker_path: &Path, sha256: &str) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("ocu_marker_dir:{e}"))?;
    }
    let tmp = marker_path.with_file_name(format!(".sha256.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, format!("{}\n", sha256.trim().to_ascii_lowercase()))
        .map_err(|e| format!("ocu_marker_write:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp, marker_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("ocu_marker_rename:{e}")
    })
}

#[cfg(target_os = "macos")]
pub(super) fn validate_extracted_app_tree(path: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
    let ft = meta.file_type();
    if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
        return Err("computer_use_app_archive_unsafe".to_string());
    }
    if ft.is_dir() {
        for entry in std::fs::read_dir(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())? {
            let entry = entry.map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
            validate_extracted_app_tree(&entry.path())?;
        }
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) async fn publish_extracted_app_when_idle<F>(
    extracted_app: &Path,
    app_name: &str,
    install_root: &Path,
    digest_path: &Path,
    archive_sha256: &str,
    bridge: Option<&dyn RemoteDesktopBridge>,
    verify_published: F,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path) -> bool + Send + 'static,
{
    let dest_app = install_root.join(app_name);
    let backup_app = install_root.join(format!("{app_name}.{}.old", Uuid::new_v4()));
    let extracted_owned = extracted_app.to_path_buf();
    let dest_owned = dest_app.clone();
    let backup_owned = backup_app.clone();
    let digest_owned = digest_path.to_path_buf();
    let sha_owned = archive_sha256.to_string();

    let do_publish = move || -> Result<(), String> {
        let mut moved_existing = false;
        if std::fs::symlink_metadata(&dest_owned).is_ok() {
            std::fs::rename(&dest_owned, &backup_owned)
                .map_err(|e| format!("computer_use_backup_rename:{e}"))?;
            moved_existing = true;
        }
        if let Err(e) = std::fs::rename(&extracted_owned, &dest_owned) {
            if moved_existing {
                let _ = std::fs::rename(&backup_owned, &dest_owned);
            }
            return Err(format!("computer_use_publish_rename:{e}"));
        }
        if !verify_published(&dest_owned) {
            let _ = std::fs::remove_dir_all(&dest_owned);
            if moved_existing {
                let _ = std::fs::rename(&backup_owned, &dest_owned);
            }
            return Err("computer_use_app_untrusted_signature".to_string());
        }
        let _ = std::fs::remove_dir_all(&backup_owned);
        write_sha256_marker(&digest_owned, &sha_owned)?;
        Ok(())
    };

    if let Some(b) = bridge {
        match b
            .try_run_when_idle_sync(Box::new(move || {
                do_publish().map_err(TryRunIdleError::ActionFailed)
            }))
            .await
        {
            Ok(()) => Ok(dest_app),
            Err(TryRunIdleError::ActiveSession | TryRunIdleError::Cancelled) => {
                Err("active_session_deferred".to_string())
            }
            Err(TryRunIdleError::ActionFailed(e)) => Err(e),
        }
    } else {
        do_publish()?;
        Ok(dest_app)
    }
}

#[cfg(target_os = "macos")]
pub(crate) async fn install_macos_aidesk_app_from_archive(
    archive_path: &Path,
    archive_sha256: &str,
    install_root: &Path,
) -> Result<PathBuf, String> {
    install_macos_aidesk_app_from_archive_when_idle(
        archive_path,
        archive_sha256,
        install_root,
        None,
    )
    .await
}

#[cfg(target_os = "macos")]
pub(crate) async fn install_macos_aidesk_app_from_archive_when_idle(
    archive_path: &Path,
    archive_sha256: &str,
    install_root: &Path,
    bridge: Option<&dyn RemoteDesktopBridge>,
) -> Result<PathBuf, String> {
    let rel = current_darwin_release();
    let digest_path = install_root.join(OCU_SOURCE_DIGEST_FILENAME);
    if read_sha256_marker(&digest_path).is_some_and(|s| s.eq_ignore_ascii_case(archive_sha256)) {
        for cand_name in [MACOS_AIDESK_APP_NAME, MACOS_COMPUTER_USE_APP_NAME] {
            let existing = install_root.join(cand_name);
            let exe = existing.join("Contents").join("MacOS").join(if cand_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
            if verify_macos_candidate(&exe, rel.as_deref()).is_some() {
                return Ok(existing);
            }
        }
    }

    std::fs::create_dir_all(install_root)
        .map_err(|e| format!("computer_use_runtime_root_mkdir:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(install_root, std::fs::Permissions::from_mode(0o755));
        if crate::config::is_effective_root() {
            fchown_dir_nofollow(install_root, 0, 0)
                .map_err(|e| format!("computer_use_runtime_root_chown:{e}"))?;
        }
    }

    let list_out = tokio::process::Command::new("/usr/bin/unzip")
        .args(["-Z1", &archive_path.to_string_lossy()])
        .output()
        .await
        .map_err(|e| format!("computer_use_unzip_failed:{e}"))?;
    if !list_out.status.success() {
        return Err("computer_use_app_archive_invalid".to_string());
    }
    let list_text = String::from_utf8_lossy(&list_out.stdout).into_owned();
    let entries: Vec<&str> = list_text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let app_name = validate_macos_archive_entries(&entries)?;

    let extract_root = install_root.join(format!(".open-computer-use-extract-{}", Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&extract_root);
    std::fs::create_dir_all(&extract_root)
        .map_err(|e| format!("computer_use_extract_dir:{e}"))?;

    let publish_res = async {
        let ditto_out = tokio::process::Command::new("/usr/bin/ditto")
            .args([
                "-x",
                "-k",
                &archive_path.to_string_lossy(),
                &extract_root.to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| format!("computer_use_ditto_failed:{e}"))?;
        if !ditto_out.status.success() {
            return Err("computer_use_ditto_failed".to_string());
        }
        let extracted_app = extract_root.join(app_name);
        if !extracted_app.is_dir() {
            return Err("computer_use_app_archive_unsafe".to_string());
        }
        validate_extracted_app_tree(&extracted_app)?;
        if crate::config::is_effective_root() {
            let chown_out = tokio::process::Command::new("/usr/sbin/chown")
                .args(["-R", "root:wheel", &extract_root.to_string_lossy()])
                .output()
                .await
                .map_err(|e| format!("computer_use_chown_failed:{e}"))?;
            if !chown_out.status.success() {
                return Err("computer_use_chown_failed".to_string());
            }
        }
        let extracted_exe = extracted_app
            .join("Contents")
            .join("MacOS")
            .join(if app_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
        if verify_macos_candidate(&extracted_exe, rel.as_deref()).is_none() {
            return Err("computer_use_app_untrusted_signature".to_string());
        }

        let app_name_owned = app_name.to_string();
        let rel_owned = rel.clone();
        publish_extracted_app_when_idle(
            &extracted_app,
            &app_name,
            install_root,
            &digest_path,
            archive_sha256,
            bridge,
            move |dest| {
                let dest_exe = dest
                    .join("Contents")
                    .join("MacOS")
                    .join(if app_name_owned == MACOS_AIDESK_APP_NAME {
                        MACOS_AIDESK_EXECUTABLE
                    } else {
                        MACOS_COMPUTER_USE_EXECUTABLE
                    });
                verify_macos_candidate(&dest_exe, rel_owned.as_deref()).is_some()
            },
        )
        .await
    }
    .await;

    let _ = std::fs::remove_dir_all(&extract_root);
    publish_res
}

#[cfg(windows)]
pub(super) fn apply_windows_computer_use_helper_acls(dir: &Path) {
    let sys_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
    let dir_str = dir.to_string_lossy().into_owned();
    let cmds: &[&[&str]] = &[
        &[&dir_str, "/reset"],
        &[&dir_str, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-11:(OI)(CI)RX"],
        &[&dir_str, "/inheritance:r"],
        &[&dir_str, "/setowner", "*S-1-5-18", "/T"],
    ];
    for args in cmds {
        let _ = std::process::Command::new(&icacls)
            .args(*args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Downloads and verifies the macOS `open-computer-use.app.zip` archive into
/// `<state_dir>/computer-use-helper/darwin-universal/open-computer-use.app.zip` without
/// touching `/Library/Application Support/aidesk/`. Returns `(archive_path, sha256)`.
#[cfg(target_os = "macos")]
pub(crate) async fn stage_macos_computer_use_helper_archive(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
) -> Result<(PathBuf, String), String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("ocu_http_client:{e}"))?;
    let downloaded = crate::remote_desktop::artifact::download_rd_artifact(
        &client,
        cred,
        "mac",
        "universal",
        "computer-use-helper",
        Some("open-computer-use.app.zip"),
    )
    .await?;
    let helper_dir = state_dir.join("computer-use-helper").join("darwin-universal");
    std::fs::create_dir_all(&helper_dir).map_err(|e| format!("ocu_helper_dir:{e}"))?;
    let archive_path = helper_dir.join("open-computer-use.app.zip");
    let tmp = helper_dir.join(format!(".open-computer-use.app.zip.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_archive_write:{e}"))?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp, &archive_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("ocu_archive_rename:{e}")
    })?;
    Ok((archive_path, downloaded.sha256))
}

pub async fn ensure_computer_use_helper_installed(
    #[cfg_attr(windows, allow(unused_variables))] state_dir: &Path,
    cred: &ControlledNodeCredential,
) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let (archive_path, sha256) =
            stage_macos_computer_use_helper_archive(state_dir, cred).await?;
        let install_root = Path::new(crate::remote_desktop::ipc::MACOS_AIDESK_RESPONSIBLE_APP_PATH)
            .parent()
            .unwrap_or_else(|| Path::new("/Library/Application Support/aidesk"));
        let installed_app =
            install_macos_aidesk_app_from_archive(&archive_path, &sha256, install_root).await?;
        let exe = installed_app.join("Contents").join("MacOS").join(
            if installed_app.file_name().and_then(|n| n.to_str()) == Some(MACOS_AIDESK_APP_NAME) {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            },
        );
        return Ok(exe);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| format!("ocu_http_client:{e}"))?;

        let os = crate::config::runtime_os();
        let arch = if os == "win" {
            "x64"
        } else {
            crate::config::runtime_arch()
        };
        let expected_name = if os == "win" {
            "open-computer-use.exe"
        } else {
            "open-computer-use"
        };

        let downloaded = crate::remote_desktop::artifact::download_rd_artifact(
            &client,
            cred,
            os,
            arch,
            "computer-use-helper",
            Some(expected_name),
        )
        .await?;

        let key = if os == "linux" {
            format!("linux-{arch}")
        } else {
            format!("{os}-{arch}")
        };
        #[cfg(windows)]
        {
            let _ = &key;
            let dest_dir = PathBuf::from(WINDOWS_DEFAULT_OCU_DIR);
            std::fs::create_dir_all(&dest_dir).map_err(|e| format!("ocu_dest_dir:{e}"))?;
            let target_bin = dest_dir.join("open-computer-use.exe");
            let digest_path = dest_dir.join(OCU_SOURCE_DIGEST_FILENAME);
            let target_is_symlink = std::fs::symlink_metadata(&target_bin)
                .is_ok_and(|m| m.file_type().is_symlink());
            if !target_is_symlink
                && read_sha256_marker(&digest_path)
                    .is_some_and(|s| s.eq_ignore_ascii_case(&downloaded.sha256))
                && is_executable_file(&target_bin)
            {
                if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
                    if crate::upgrade::verify_windows_authenticode_trust(&target_bin, pin).is_ok() {
                        return Ok(target_bin);
                    }
                } else {
                    return Ok(target_bin);
                }
            }
            let tmp = dest_dir.join(format!(".open-computer-use.exe.{}.tmp", Uuid::new_v4()));
            std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_bin_write:{e}"))?;
            if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
                if let Err(err) = crate::upgrade::verify_windows_authenticode_trust(&tmp, pin) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("signed_open_computer_use_helper_unavailable:{err}"));
                }
            }
            std::fs::rename(&tmp, &target_bin).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("ocu_bin_rename:{e}")
            })?;
            if crate::remote_desktop::windows_session::is_service_process() {
                apply_windows_computer_use_helper_acls(&dest_dir);
            }
            write_sha256_marker(&digest_path, &downloaded.sha256)?;
            return Ok(target_bin);
        }

        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let binary_name = "open-computer-use";
            let is_root = cfg!(target_os = "linux") && crate::config::is_effective_root();
            if is_root {
                let segments = ["opt", "imcodes", "computer-use-helper", key.as_str()];
                let (dest_dir, dest_fd) =
                    ensure_trusted_dir_chain_from(Path::new("/"), &segments, 0, 1, 0)?;
                let target_bin = dest_dir.join(binary_name);
                if is_trusted_linux_root_helper_cached_at(
                    dest_fd.as_raw_fd(),
                    binary_name,
                    OCU_SOURCE_DIGEST_FILENAME,
                    &downloaded.sha256,
                    0,
                ) {
                    return Ok(target_bin);
                }
                let tmp_bin = format!(".{binary_name}.{}.tmp", Uuid::new_v4());
                atomic_write_file_at(
                    dest_fd.as_raw_fd(),
                    &tmp_bin,
                    binary_name,
                    &downloaded.bytes,
                    0o755,
                )?;
                let tmp_digest = format!(".{OCU_SOURCE_DIGEST_FILENAME}.{}.tmp", Uuid::new_v4());
                let digest_line = format!("{}\n", downloaded.sha256.trim());
                atomic_write_file_at(
                    dest_fd.as_raw_fd(),
                    &tmp_digest,
                    OCU_SOURCE_DIGEST_FILENAME,
                    digest_line.as_bytes(),
                    0o644,
                )?;
                return Ok(target_bin);
            }

            let dest_dir = ensure_linux_nonroot_ocu_dest_dir(state_dir, &key)?;
            let target_bin = dest_dir.join(binary_name);
            let digest_path = dest_dir.join(OCU_SOURCE_DIGEST_FILENAME);
            let target_is_symlink = std::fs::symlink_metadata(&target_bin)
                .is_ok_and(|m| m.file_type().is_symlink());
            if !target_is_symlink
                && read_sha256_marker(&digest_path)
                    .is_some_and(|s| s.eq_ignore_ascii_case(&downloaded.sha256))
                && is_executable_file(&target_bin)
            {
                return Ok(target_bin);
            }
            let tmp = dest_dir.join(format!(".{binary_name}.{}.tmp", Uuid::new_v4()));
            std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_bin_write:{e}"))?;
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| format!("ocu_bin_chmod:{e}"))?;
            }
            std::fs::rename(&tmp, &target_bin).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("ocu_bin_rename:{e}")
            })?;
            write_sha256_marker(&digest_path, &downloaded.sha256)?;
            Ok(target_bin)
        }
    }
}

pub fn select_open_computer_use_binary_with<FExists, FVerify>(
    candidates: &[PathBuf],
    require_release_signature: bool,
    explicit_override: Option<&str>,
    path_binary: Option<PathBuf>,
    is_file: FExists,
    verify_signature: FVerify,
) -> Result<PathBuf, &'static str>
where
    FExists: Fn(&Path) -> bool,
    FVerify: Fn(&Path) -> Result<PathBuf, &'static str>,
{
    if require_release_signature {
        // Production macOS and signed Windows builds never fall back to PATH or
        // unsigned helpers. Every concrete candidate (including explicit overrides)
        // must be an absolute path passing signature verification.
        for candidate in candidates {
            if !candidate.is_absolute() || !is_file(candidate) {
                continue;
            }
            if let Ok(verified) = verify_signature(candidate) {
                return Ok(verified);
            }
        }
        return Err("open_computer_use_helper_unavailable");
    }

    if let Some(exp) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(exp);
        if is_file(&p) {
            return Ok(p);
        }
        return Err("open_computer_use_helper_unavailable");
    }

    for candidate in candidates {
        if is_file(candidate) {
            return Ok(candidate.clone());
        }
    }
    if let Some(found) = path_binary {
        return Ok(found);
    }
    Err("open_computer_use_helper_unavailable")
}

pub(super) fn verify_open_computer_use_binary_for_launch(binary: &Path) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    {
        let rel = current_darwin_release();
        return verify_macos_candidate(binary, rel.as_deref())
            .map(|_| ())
            .ok_or("signed_macos_open_computer_use_helper_authenticity_failed");
    }
    #[cfg(windows)]
    {
        if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
            if !binary.is_absolute()
                || crate::upgrade::verify_windows_authenticode_trust(binary, pin).is_err()
            {
                return Err("signed_open_computer_use_helper_authenticity_failed");
            }
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = binary;
        Ok(())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn open_dir_nofollow_at(parent_fd: Option<libc::c_int>, name: &Path) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;

    let c_name = CString::new(name.as_os_str().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe {
        match parent_fd {
            Some(pfd) => libc::openat(pfd, c_name.as_ptr(), flags),
            None => libc::open(c_name.as_ptr(), flags),
        }
    };
    if raw_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw_fd) })
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn fstat_trusted_dir_fd(
    fd: std::os::fd::RawFd,
    expected_uid: u32,
    path_hint: &Path,
) -> Result<libc::stat, String> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(format!(
            "ocu_dest_dir:fstat:{}:{}",
            path_hint.display(),
            std::io::Error::last_os_error()
        ));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(format!("ocu_dest_dir:not_a_dir:{}", path_hint.display()));
    }
    if st.st_uid != expected_uid {
        return Err(format!(
            "ocu_dest_dir:untrusted_owner:{}:{}:expected_{expected_uid}",
            path_hint.display(),
            st.st_uid
        ));
    }
    if (st.st_mode & 0o022) != 0 {
        return Err(format!(
            "ocu_dest_dir:untrusted_writable_mode:{}:{:o}",
            path_hint.display(),
            st.st_mode & 0o777
        ));
    }
    Ok(st)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn ensure_trusted_dir_chain_from(
    anchor: &Path,
    segments: &[&str],
    create_from_idx: usize,
    repair_mode_from_idx: usize,
    expected_uid: u32,
) -> Result<(PathBuf, std::os::fd::OwnedFd), String> {
    use std::ffi::CString;
    use std::os::fd::AsRawFd;

    let mut cur_path = anchor.to_path_buf();
    let mut cur_fd = open_dir_nofollow_at(None, &cur_path)
        .map_err(|e| format!("ocu_dest_dir:open_anchor:{}:{e}", cur_path.display()))?;
    fstat_trusted_dir_fd(cur_fd.as_raw_fd(), expected_uid, &cur_path)?;

    for (idx, seg) in segments.iter().enumerate() {
        cur_path.push(seg);
        let seg_path = Path::new(seg);
        let child_fd = match open_dir_nofollow_at(Some(cur_fd.as_raw_fd()), seg_path) {
            Ok(fd) => fd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && idx >= create_from_idx => {
                let c_seg = CString::new(seg.as_bytes())
                    .map_err(|err| format!("ocu_dest_dir:{err}"))?;
                let rc = unsafe { libc::mkdirat(cur_fd.as_raw_fd(), c_seg.as_ptr(), 0o755 as libc::mode_t) };
                if rc != 0 {
                    let mk_err = std::io::Error::last_os_error();
                    if mk_err.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(format!("ocu_dest_dir:mkdirat:{}:{mk_err}", cur_path.display()));
                    }
                }
                open_dir_nofollow_at(Some(cur_fd.as_raw_fd()), seg_path)
                    .map_err(|err| format!("ocu_dest_dir:openat:{}:{err}", cur_path.display()))?
            }
            Err(e) => {
                return Err(format!("ocu_dest_dir:openat:{}:{e}", cur_path.display()));
            }
        };
        let st = fstat_trusted_dir_fd(child_fd.as_raw_fd(), expected_uid, &cur_path)?;
        // Only after verifying expected owner and non-writable group/other bits, ensure 0755 on
        // imcodes-managed subdirectories so root umask (e.g. 0077) cannot strand non-root OCU.
        if idx >= repair_mode_from_idx
            && ((st.st_mode & 0o777) != 0o755)
            && unsafe { libc::fchmod(child_fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0
        {
            return Err(format!(
                "ocu_dest_dir:fchmod:{}:{}",
                cur_path.display(),
                std::io::Error::last_os_error()
            ));
        }
        cur_fd = child_fd;
    }

    Ok((cur_path, cur_fd))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn read_trusted_file_at(
    dir_fd: libc::c_int,
    name: &str,
    expected_uid: u32,
    require_exec: bool,
    repair_0755: bool,
) -> Option<String> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_name = CString::new(name.as_bytes()).ok()?;
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::openat(dir_fd, c_name.as_ptr(), flags) };
    if raw_fd < 0 {
        return None;
    }
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        return None;
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || st.st_uid != expected_uid
        || (st.st_mode & 0o022) != 0
    {
        return None;
    }
    if require_exec {
        if (st.st_mode & 0o111) == 0 {
            return None;
        }
        if repair_0755
            && (st.st_mode & 0o555) != 0o555
            && unsafe { libc::fchmod(owned_fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0
        {
            return None;
        }
        return Some(String::new());
    }
    let mut file = std::fs::File::from(owned_fd);
    let mut contents = String::new();
    file.read_to_string(&mut contents).ok()?;
    Some(contents)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn is_trusted_linux_root_helper_cached_at(
    dir_fd: libc::c_int,
    binary_name: &str,
    digest_name: &str,
    expected_sha256: &str,
    expected_uid: u32,
) -> bool {
    let Some(raw_digest) = read_trusted_file_at(dir_fd, digest_name, expected_uid, false, false)
    else {
        return false;
    };
    let trimmed = raw_digest.trim().to_ascii_lowercase();
    if trimmed.len() != 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
        || !trimmed.eq_ignore_ascii_case(expected_sha256)
    {
        return false;
    }
    read_trusted_file_at(dir_fd, binary_name, expected_uid, true, true).is_some()
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn atomic_write_file_at(
    dir_fd: libc::c_int,
    tmp_name: &str,
    target_name: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_tmp = CString::new(tmp_name.as_bytes()).map_err(|e| format!("ocu_bin_write:{e}"))?;
    let c_target =
        CString::new(target_name.as_bytes()).map_err(|e| format!("ocu_bin_rename:{e}"))?;
    let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::openat(dir_fd, c_tmp.as_ptr(), flags, mode as libc::c_uint) };
    if raw_fd < 0 {
        return Err(format!("ocu_bin_write:{}", std::io::Error::last_os_error()));
    }
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    if unsafe { libc::fchmod(owned_fd.as_raw_fd(), mode as libc::mode_t) } != 0 {
        let err = std::io::Error::last_os_error();
        drop(owned_fd);
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_chmod:{err}"));
    }
    let mut file = std::fs::File::from(owned_fd);
    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
        drop(file);
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_write:{e}"));
    }
    drop(file);
    if unsafe { libc::renameat(dir_fd, c_tmp.as_ptr(), dir_fd, c_target.as_ptr()) } != 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_rename:{err}"));
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn ensure_dir_nofollow_mode_0755(path: &Path) -> std::io::Result<()> {
    let fd = open_dir_nofollow_at(None, path)?;
    use std::os::fd::AsRawFd;
    if unsafe { libc::fchmod(fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn ensure_linux_nonroot_ocu_dest_dir(state_dir: &Path, arch_key: &str) -> Result<PathBuf, String> {
    // Keep state_dir untouched (may hold credential.json at 0700) and create
    // state_dir/computer-use-helper/<arch> under current user ownership.
    let helper_root = state_dir.join("computer-use-helper");
    let arch_dir = helper_root.join(arch_key);
    std::fs::create_dir_all(&arch_dir).map_err(|e| format!("ocu_dest_dir:{e}"))?;
    let _ = ensure_dir_nofollow_mode_0755(&helper_root);
    let _ = ensure_dir_nofollow_mode_0755(&arch_dir);
    Ok(arch_dir)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) enum OcuProvisionAbort {
    Timeout,
    Revoked,
    Unavailable(&'static str),
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn prepare_linux_ocu_launch_with<
    FResolveCtx,
    FutCtx,
    FResolveBin,
    FAcquireLock,
    FutLock,
    FInstall,
    FutInst,
    G,
>(
    state_dir: Option<&Path>,
    explicit_set: bool,
    has_cred: bool,
    is_root: bool,
    mut resolve_ctx: FResolveCtx,
    mut resolve_bin: FResolveBin,
    mut acquire_lock: FAcquireLock,
    mut install_helper: FInstall,
) -> Result<(PathBuf, LinuxDesktopContext), (String, bool)>
where
    FResolveCtx: FnMut() -> FutCtx,
    FutCtx: std::future::Future<Output = Result<LinuxDesktopContext, &'static str>>,
    FResolveBin: FnMut(Option<&Path>, Option<(u32, u32)>) -> Result<PathBuf, &'static str>,
    FAcquireLock: FnMut() -> FutLock,
    FutLock: std::future::Future<Output = Result<G, (&'static str, String)>>,
    FInstall: FnMut(PathBuf) -> FutInst,
    FutInst: std::future::Future<Output = Result<Result<PathBuf, String>, OcuProvisionAbort>>,
{
    if is_root {
        let mut ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
        let (uid, gid) = ctx
            .user
            .as_ref()
            .filter(|u| u.uid > 0)
            .map(|u| (u.uid, u.gid))
            .ok_or_else(|| ("linux_no_active_desktop_user".to_string(), false))?;
        if let Ok(b) = resolve_bin(state_dir, Some((uid, gid))) {
            return Ok((b, ctx));
        }
        if explicit_set {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        }
        let Some(sd) = state_dir else {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        };
        if !has_cred {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        }
        let _prov_guard = acquire_lock()
            .await
            .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;
        if let Ok(b) = resolve_bin(Some(sd), Some((uid, gid))) {
            return Ok((b, ctx));
        }
        match install_helper(sd.to_path_buf()).await {
            Ok(_) => {}
            Err(OcuProvisionAbort::Revoked) => {
                return Err(("authority_revoked".to_string(), false));
            }
            Err(OcuProvisionAbort::Timeout) => {
                return Err(("open_computer_use_provision_timeout".to_string(), true));
            }
            Err(OcuProvisionAbort::Unavailable(c)) => {
                return Err((c.to_string(), false));
            }
        }
        // Re-resolve desktop context after installation I/O and re-run selection for the exact
        // launch identity so selection and spawn cannot diverge across session switches.
        ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
        let (uid2, gid2) = ctx
            .user
            .as_ref()
            .filter(|u| u.uid > 0)
            .map(|u| (u.uid, u.gid))
            .ok_or_else(|| ("linux_no_active_desktop_user".to_string(), false))?;
        let b = resolve_bin(Some(sd), Some((uid2, gid2))).map_err(|c| (c.to_string(), false))?;
        return Ok((b, ctx));
    }

    let bin = match resolve_bin(state_dir, None) {
        Ok(b) => b,
        Err(code) => {
            if explicit_set || !has_cred {
                return Err((code.to_string(), false));
            }
            let Some(sd) = state_dir else {
                return Err((code.to_string(), false));
            };
            let _prov_guard = acquire_lock()
                .await
                .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;
            if let Ok(b) = resolve_bin(Some(sd), None) {
                b
            } else {
                match install_helper(sd.to_path_buf()).await {
                    Ok(_) => {}
                    Err(OcuProvisionAbort::Revoked) => {
                        return Err(("authority_revoked".to_string(), false));
                    }
                    Err(OcuProvisionAbort::Timeout) => {
                        return Err(("open_computer_use_provision_timeout".to_string(), true));
                    }
                    Err(OcuProvisionAbort::Unavailable(c)) => {
                        return Err((c.to_string(), false));
                    }
                }
                resolve_bin(Some(sd), None).map_err(|c| (c.to_string(), false))?
            }
        }
    };
    let ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
    Ok((bin, ctx))
}

