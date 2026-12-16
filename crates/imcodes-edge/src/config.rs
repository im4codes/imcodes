use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const DAEMON_VERSION: &str = env!("IMCODES_EDGE_VERSION");
pub const ABI_PROFILE_EDGE: &str = "edge";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosNodeAppConfig {
    pub macos_app_name: String,
    pub bundle_identifier: String,
    pub bundle_name: String,
    pub display_name: String,
    pub executable_name: String,
    #[allow(dead_code)]
    pub legacy_bare_executable_names: Vec<String>,
    #[allow(dead_code)]
    pub support_dir: String,
    pub app_asset: String,
    pub app_archive_filename: String,
    #[allow(dead_code)]
    pub app_manifest_filename: String,
    pub minimum_system_version: String,
}

static MACOS_NODE_APP_CONFIG: OnceLock<MacosNodeAppConfig> = OnceLock::new();

pub fn macos_node_app_config() -> &'static MacosNodeAppConfig {
    MACOS_NODE_APP_CONFIG.get_or_init(|| {
        serde_json::from_str(include_str!("../../../shared/controlled-node-macos-app.json"))
            .expect("valid shared/controlled-node-macos-app.json")
    })
}

/// Returns `<Bundle>.app` when `exe` is `<Bundle>.app/Contents/MacOS/<file>`.
pub fn macos_app_bundle_root_for_executable(exe: &Path) -> Option<PathBuf> {
    let exe_name = exe.file_name()?.to_str()?;
    if exe_name.is_empty() {
        return None;
    }
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name()?.to_str()?;
    if !bundle_name.ends_with(".app") || bundle_name == ".app" {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

pub fn macos_node_app_bundle_executable(bundle_root: &Path) -> PathBuf {
    bundle_root
        .join("Contents")
        .join("MacOS")
        .join(&macos_node_app_config().executable_name)
}

pub fn default_macos_install_executable_path(state_dir: &Path) -> PathBuf {
    macos_node_app_bundle_executable(&state_dir.join(&macos_node_app_config().macos_app_name))
}

#[allow(dead_code)]
pub fn resolve_macos_target_app_bundle(current_exe: &Path) -> PathBuf {
    if let Some(bundle_root) = macos_app_bundle_root_for_executable(current_exe) {
        return bundle_root;
    }
    let parent = current_exe
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/Library/Application Support/imcodes-node"));
    parent.join(&macos_node_app_config().macos_app_name)
}

pub const CONTROLLED_NODE_PUBLIC_IDENTITY_FILE: &str = "public-identity.json";
pub const CONTROLLED_NODE_ENDPOINTS_FILE: &str = "server-endpoints.json";
pub const CONTROLLED_NODE_HEALTH_LEASE_FILE: &str = "health-lease.json";
pub const CONTROLLED_NODE_LIVENESS_LEASE_FILE: &str = "liveness-lease.json";
pub const CONTROLLED_NODE_CREDENTIAL_FILE: &str = "credential.json";
pub const CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX: &str = ".upgrade-old";
pub const CONTROLLED_NODE_UPGRADE_RESULT_FILE: &str = "last-upgrade-result.json";

#[allow(dead_code)]
pub const SERVICE_WINDOWS_TASK: &str = "imcodes-node";
pub const SERVICE_MACOS_LABEL: &str = "cc.imcodes.node";
#[allow(dead_code)]
pub const SERVICE_LINUX_UNIT: &str = "edge-ctl.service";
#[allow(dead_code)]
pub const LEGACY_SERVICE_LINUX_UNIT: &str = "imcodes-node.service";

#[derive(Debug, Clone)]
pub struct EdgeConfig {
    pub credential_path: PathBuf,
    pub state_dir: PathBuf,
    pub binary_path: Option<PathBuf>,
    #[allow(dead_code)]
    pub log_level: String,
    #[allow(dead_code)]
    pub headless: bool,
}

impl EdgeConfig {
    pub fn public_identity_path(&self) -> PathBuf {
        self.state_dir.join(CONTROLLED_NODE_PUBLIC_IDENTITY_FILE)
    }

    pub fn endpoints_path(&self) -> PathBuf {
        self.state_dir.join(CONTROLLED_NODE_ENDPOINTS_FILE)
    }

    pub fn health_lease_path(&self) -> PathBuf {
        self.state_dir.join(CONTROLLED_NODE_HEALTH_LEASE_FILE)
    }

    pub fn liveness_lease_path(&self) -> PathBuf {
        self.state_dir.join(CONTROLLED_NODE_LIVENESS_LEASE_FILE)
    }

    pub fn upgrade_result_path(&self) -> PathBuf {
        self.state_dir.join(CONTROLLED_NODE_UPGRADE_RESULT_FILE)
    }

    pub fn upload_root_dir(&self) -> PathBuf {
        self.state_dir.join("uploads")
    }
}

pub fn default_state_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let imcodes_home = std::env::var("IMCODES_HOME").ok();
        let pd = std::env::var("ProgramData").ok();
        let lad = std::env::var("LOCALAPPDATA").ok();
        if crate::windows_file_transfer::is_isolated_windows_home_override(
            imcodes_home.as_deref(),
            pd.as_deref(),
            lad.as_deref(),
        ) {
            if let Some(trimmed) = imcodes_home.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                return PathBuf::from(trimmed);
            }
        }
        if let Some(program_data) = pd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(program_data).join("IM.codes").join("node");
        }
        return PathBuf::from(r"C:\ProgramData\IM.codes\node");
    }
    #[cfg(not(target_os = "windows"))]
    {
        if is_effective_root() {
            return PathBuf::from("/etc/imcodes/node");
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(".imcodes").join("node");
        }
        PathBuf::from("/tmp/imcodes/node")
    }
}

pub fn legacy_ts_state_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(program_data) = std::env::var("ProgramData") {
            if !program_data.trim().is_empty() {
                return PathBuf::from(program_data).join("imcodes-node");
            }
        }
        return PathBuf::from(r"C:\ProgramData\imcodes-node");
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/Application Support/imcodes-node")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        PathBuf::from("/var/lib/imcodes-node")
    }
}

pub fn default_credential_path(state_dir: &Path) -> PathBuf {
    state_dir.join(CONTROLLED_NODE_CREDENTIAL_FILE)
}

/// Resolves `(state_dir, credential_path)` honoring:
/// 1. Explicit `--state-dir` / `--credential` CLI flags (with `state_dir` derived
///    from `credential_path.parent()` when only `--credential` is given).
/// 2. Existing Rust `default_state_dir()/credential.json` when both flags are omitted.
/// 3. Legacy TS state dir (`legacy_ts_state_dir()/credential.json`) when both flags are
///    omitted and Rust default `credential.json` does not exist.
/// 4. Rust `default_state_dir()` otherwise.
pub fn resolve_default_edge_paths_with(
    explicit_state: Option<PathBuf>,
    explicit_cred: Option<PathBuf>,
    rust_default_state: &Path,
    legacy_ts_state: &Path,
) -> (PathBuf, PathBuf) {
    match (explicit_state, explicit_cred) {
        (Some(state), Some(cred)) => (state, cred),
        (Some(state), None) => {
            let cred = default_credential_path(&state);
            (state, cred)
        }
        (None, Some(cred)) => {
            let state = cred
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| rust_default_state.to_path_buf());
            (state, cred)
        }
        (None, None) => {
            let rust_cred = default_credential_path(rust_default_state);
            if rust_cred.is_file() {
                return (rust_default_state.to_path_buf(), rust_cred);
            }
            let legacy_cred = default_credential_path(legacy_ts_state);
            if legacy_cred.is_file() {
                return (legacy_ts_state.to_path_buf(), legacy_cred);
            }
            (rust_default_state.to_path_buf(), rust_cred)
        }
    }
}

pub fn resolve_default_edge_paths_with_imcodes_home(
    explicit_state: Option<PathBuf>,
    explicit_cred: Option<PathBuf>,
    imcodes_home: Option<&str>,
    is_windows: bool,
    program_data: Option<&str>,
    local_app_data: Option<&str>,
    rust_default_state: &Path,
    legacy_ts_state: &Path,
) -> (PathBuf, PathBuf) {
    if explicit_state.is_none()
        && explicit_cred.is_none()
        && is_windows
        && crate::windows_file_transfer::is_isolated_windows_home_override(
            imcodes_home,
            program_data,
            local_app_data,
        )
    {
        if let Some(trimmed) = imcodes_home.map(str::trim).filter(|s| !s.is_empty()) {
            let iso_state = PathBuf::from(trimmed);
            let iso_cred = default_credential_path(&iso_state);
            return (iso_state, iso_cred);
        }
    }
    resolve_default_edge_paths_with(
        explicit_state,
        explicit_cred,
        rust_default_state,
        legacy_ts_state,
    )
}

pub fn resolve_default_edge_paths(
    explicit_state: Option<PathBuf>,
    explicit_cred: Option<PathBuf>,
) -> (PathBuf, PathBuf) {
    let imcodes_home = std::env::var("IMCODES_HOME").ok();
    let pd = std::env::var("ProgramData").ok();
    let lad = std::env::var("LOCALAPPDATA").ok();
    resolve_default_edge_paths_with_imcodes_home(
        explicit_state,
        explicit_cred,
        imcodes_home.as_deref(),
        cfg!(target_os = "windows"),
        pd.as_deref(),
        lad.as_deref(),
        &default_state_dir(),
        &legacy_ts_state_dir(),
    )
}

#[cfg(unix)]
pub fn is_effective_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(not(unix))]
pub fn is_effective_root() -> bool {
    false
}

pub fn runtime_os() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "win"
    }
    #[cfg(target_os = "macos")]
    {
        "mac"
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        "linux"
    }
}

pub fn runtime_arch() -> &'static str {
    #[cfg(target_arch = "aarch64")]
    {
        "arm64"
    }
    #[cfg(target_arch = "arm")]
    {
        "armv7"
    }
    #[cfg(target_arch = "x86_64")]
    {
        "x64"
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "arm", target_arch = "x86_64")))]
    {
        std::env::consts::ARCH
    }
}

pub fn host_name_fallback() -> String {
    if let Ok(h) = std::env::var("HOSTNAME") {
        let t = h.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Ok(h) = std::env::var("COMPUTERNAME") {
        let t = h.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            if let Some(pos) = buf.iter().position(|&b| b == 0) {
                let s = String::from_utf8_lossy(&buf[..pos]).trim().to_string();
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    "unknown-host".to_string()
}

pub fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn current_pid() -> u32 {
    std::process::id()
}

#[cfg_attr(not(any(not(unix), target_os = "macos")), allow(dead_code))]
pub(crate) fn read_json_state_file<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return T::default();
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return T::default();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return T::default();
    };
    serde_json::from_str::<T>(&raw).unwrap_or_default()
}

#[cfg_attr(not(any(not(unix), target_os = "macos")), allow(dead_code))]
pub(crate) fn write_json_state_file<T: serde::Serialize>(
    path: &Path,
    state: &T,
    tmp_prefix: &str,
) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!("{tmp_prefix}_symlink_forbidden"));
        }
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("{tmp_prefix}_missing_parent"))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{tmp_prefix}_mkdir:{e}"))?;
    let serialized = serde_json::to_string(state).map_err(|e| format!("{tmp_prefix}_json:{e}"))?;
    let temp = parent.join(format!(
        "{tmp_prefix}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let write_res = (|| -> Result<(), String> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&temp)
            .map_err(|e| format!("{tmp_prefix}_tmp_open:{e}"))?;
        f.write_all(format!("{serialized}\n").as_bytes())
            .map_err(|e| format!("{tmp_prefix}_tmp_write:{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    std::fs::rename(&temp, path).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("{tmp_prefix}_rename:{e}")
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn resolve_default_edge_paths_honors_explicit_flags_rust_default_and_legacy_ts_fallback() {
        let base = std::env::temp_dir().join(format!("edge_cfg_paths_{}", Uuid::new_v4()));
        let rust_def = base.join("rust-default");
        let legacy_ts = base.join("legacy-ts");
        let custom_dir = base.join("custom-dir");
        fs::create_dir_all(&rust_def).unwrap();
        fs::create_dir_all(&legacy_ts).unwrap();
        fs::create_dir_all(&custom_dir).unwrap();

        // 1. Neither credential exists -> falls back to rust_default
        assert_eq!(
            resolve_default_edge_paths_with(None, None, &rust_def, &legacy_ts),
            (rust_def.clone(), rust_def.join("credential.json"))
        );

        // 2. Legacy TS credential exists while Rust default absent -> picks legacy TS dir
        fs::write(legacy_ts.join("credential.json"), b"{}").unwrap();
        assert_eq!(
            resolve_default_edge_paths_with(None, None, &rust_def, &legacy_ts),
            (legacy_ts.clone(), legacy_ts.join("credential.json"))
        );

        // 3. Explicit --credential derives state_dir from parent even when legacy exists
        let custom_cred = custom_dir.join("my-cred.json");
        assert_eq!(
            resolve_default_edge_paths_with(None, Some(custom_cred.clone()), &rust_def, &legacy_ts),
            (custom_dir.clone(), custom_cred.clone())
        );

        // 4. Explicit --state-dir uses <dir>/credential.json even when legacy exists
        assert_eq!(
            resolve_default_edge_paths_with(Some(custom_dir.clone()), None, &rust_def, &legacy_ts),
            (custom_dir.clone(), custom_dir.join("credential.json"))
        );

        // 5. Both explicit flags kept verbatim
        let custom_state2 = base.join("other-state");
        assert_eq!(
            resolve_default_edge_paths_with(
                Some(custom_state2.clone()),
                Some(custom_cred.clone()),
                &rust_def,
                &legacy_ts,
            ),
            (custom_state2, custom_cred)
        );

        // 6. Existing Rust default credential takes precedence over legacy TS credential
        fs::write(rust_def.join("credential.json"), b"{}").unwrap();
        assert_eq!(
            resolve_default_edge_paths_with(None, None, &rust_def, &legacy_ts),
            (rust_def.clone(), rust_def.join("credential.json"))
        );

        // 7. Isolated Windows IMCODES_HOME resolves BEFORE probing ProgramData/legacy creds,
        //    while explicit --state-dir / --credential still win.
        let iso_dir = base.join("isolated-imcodes-home");
        assert_eq!(
            resolve_default_edge_paths_with_imcodes_home(
                None,
                None,
                Some(&iso_dir.to_string_lossy()),
                true,
                Some(r"C:\ProgramData"),
                None,
                &rust_def,
                &legacy_ts,
            ),
            (iso_dir.clone(), iso_dir.join("credential.json"))
        );
        assert_eq!(
            resolve_default_edge_paths_with_imcodes_home(
                Some(custom_dir.clone()),
                None,
                Some(&iso_dir.to_string_lossy()),
                true,
                Some(r"C:\ProgramData"),
                None,
                &rust_def,
                &legacy_ts,
            ),
            (custom_dir.clone(), custom_dir.join("credential.json"))
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn runtime_arch_matches_expected_canonical_name() {
        let arch = runtime_arch();
        #[cfg(target_arch = "arm")]
        assert_eq!(arch, "armv7");
        #[cfg(target_arch = "aarch64")]
        assert_eq!(arch, "arm64");
        #[cfg(target_arch = "x86_64")]
        assert_eq!(arch, "x64");
        assert!(!arch.is_empty());
    }
}
