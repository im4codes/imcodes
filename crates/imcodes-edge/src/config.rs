use std::path::PathBuf;

pub const DAEMON_VERSION: &str = env!("IMCODES_EDGE_VERSION");
pub const ABI_PROFILE_EDGE: &str = "edge";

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
        if let Ok(program_data) = std::env::var("ProgramData") {
            if !program_data.trim().is_empty() {
                return PathBuf::from(program_data).join("IM.codes").join("node");
            }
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

pub fn default_credential_path(state_dir: &std::path::Path) -> PathBuf {
    state_dir.join(CONTROLLED_NODE_CREDENTIAL_FILE)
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
    #[cfg(target_arch = "x86_64")]
    {
        "x64"
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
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
