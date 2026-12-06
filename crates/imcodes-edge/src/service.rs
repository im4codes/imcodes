use crate::config::{
    current_pid, now_epoch_ms, EdgeConfig, SERVICE_MACOS_LABEL, SERVICE_WINDOWS_TASK,
};
#[allow(unused_imports)]
use crate::config::SERVICE_LINUX_UNIT;
use crate::enrollment::atomic_write_json;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseRecord {
    pub version: u32,
    pub pid: u32,
    pub updated_at: u64,
}

pub fn write_health_lease(cfg: &EdgeConfig) -> Result<(), String> {
    let record = LeaseRecord {
        version: 1,
        pid: current_pid(),
        updated_at: now_epoch_ms(),
    };
    atomic_write_json(&cfg.health_lease_path(), &record)
}

pub fn write_liveness_lease(cfg: &EdgeConfig) -> Result<(), String> {
    let record = LeaseRecord {
        version: 1,
        pid: current_pid(),
        updated_at: now_epoch_ms(),
    };
    atomic_write_json(&cfg.liveness_lease_path(), &record)
}

#[allow(dead_code)]
pub fn render_linux_systemd_unit(bin_path: &Path, credential_path: &Path, state_dir: &Path) -> String {
    let bin = bin_path.display();
    let cred = credential_path.display();
    let state = state_dir.display();
    format!(
        "[Unit]\n\
Description=IM.codes Edge Controlled Node\n\
After=network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={bin} --headless --credential {cred} --state-dir {state}\n\
Restart=always\n\
RestartSec=5\n\
WatchdogSec=180\n\
NotifyAccess=all\n\
\n\
[Install]\n\
WantedBy=multi-user.target\n"
    )
}

pub fn render_macos_launch_daemon_plist(
    bin_path: &Path,
    credential_path: &Path,
    state_dir: &Path,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let cred = xml_escape(&credential_path.display().to_string());
    let state = xml_escape(&state_dir.display().to_string());
    let stdout_log = xml_escape(&state_dir.join("edge-node.log").display().to_string());
    let stderr_log = xml_escape(&state_dir.join("edge-node.err.log").display().to_string());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{SERVICE_MACOS_LABEL}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{bin}</string>\n\
    <string>--headless</string>\n\
    <string>--credential</string>\n\
    <string>{cred}</string>\n\
    <string>--state-dir</string>\n\
    <string>{state}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <true/>\n\
  <key>StandardOutPath</key>\n\
  <string>{stdout_log}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{stderr_log}</string>\n\
</dict>\n\
</plist>\n"
    )
}

#[allow(dead_code)]
pub fn render_windows_scheduled_task_xml(
    bin_path: &Path,
    credential_path: &Path,
    state_dir: &Path,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let args = xml_escape(&format!(
        "--headless --credential \"{}\" --state-dir \"{}\"",
        credential_path.display(),
        state_dir.display()
    ));
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n\
<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n\
  <RegistrationInfo>\r\n\
    <URI>\\{SERVICE_WINDOWS_TASK}</URI>\r\n\
  </RegistrationInfo>\r\n\
  <Triggers>\r\n\
    <BootTrigger>\r\n\
      <Enabled>true</Enabled>\r\n\
    </BootTrigger>\r\n\
  </Triggers>\r\n\
  <Principals>\r\n\
    <Principal id=\"Author\">\r\n\
      <UserId>S-1-5-18</UserId>\r\n\
      <RunLevel>HighestAvailable</RunLevel>\r\n\
    </Principal>\r\n\
  </Principals>\r\n\
  <Settings>\r\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n\
    <RestartOnFailure>\r\n\
      <Interval>PT1M</Interval>\r\n\
      <Count>999</Count>\r\n\
    </RestartOnFailure>\r\n\
    <Enabled>true</Enabled>\r\n\
  </Settings>\r\n\
  <Actions Context=\"Author\">\r\n\
    <Exec>\r\n\
      <Command>{bin}</Command>\r\n\
      <Arguments>{args}</Arguments>\r\n\
    </Exec>\r\n\
  </Actions>\r\n\
</Task>\r\n"
    )
}

#[allow(dead_code)]
pub fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + text.len() * 2);
    out.push(0xFF);
    out.push(0xFE);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Writes the OS service definition to `service_dir` (or OS default if None). Does not execute
/// privileged system reload commands when `register_with_os == false`.
pub fn install_service_definition(
    cfg: &EdgeConfig,
    bin_path: &Path,
    service_dir_override: Option<&Path>,
    register_with_os: bool,
) -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        let dir = service_dir_override
            .map(PathBuf::from)
            .unwrap_or_else(|| cfg.state_dir.clone());
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
        let xml_path = dir.join(format!("{SERVICE_WINDOWS_TASK}.xml"));
        let xml = render_windows_scheduled_task_xml(bin_path, &cfg.credential_path, &cfg.state_dir);
        fs::write(&xml_path, encode_utf16le_bom(&xml)).map_err(|e| format!("write_task_xml:{e}"))?;
        if register_with_os {
            let status = std::process::Command::new("schtasks")
                .args([
                    "/Create",
                    "/TN",
                    SERVICE_WINDOWS_TASK,
                    "/XML",
                    &xml_path.to_string_lossy(),
                    "/F",
                ])
                .status()
                .map_err(|e| format!("schtasks_create:{e}"))?;
            if !status.success() {
                return Err(format!("schtasks_failed:{}", status));
            }
            let _ = std::process::Command::new("schtasks")
                .args(["/Run", "/TN", SERVICE_WINDOWS_TASK])
                .status();
        }
        Ok(xml_path)
    }

    #[cfg(target_os = "macos")]
    {
        let dir = service_dir_override.map(PathBuf::from).unwrap_or_else(|| {
            if crate::config::is_effective_root() {
                PathBuf::from("/Library/LaunchDaemons")
            } else if let Some(home) = std::env::var_os("HOME") {
                PathBuf::from(home).join("Library").join("LaunchAgents")
            } else {
                cfg.state_dir.clone()
            }
        });
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
        let plist_path = dir.join(format!("{SERVICE_MACOS_LABEL}.plist"));
        let plist = render_macos_launch_daemon_plist(bin_path, &cfg.credential_path, &cfg.state_dir);
        fs::write(&plist_path, plist).map_err(|e| format!("write_plist:{e}"))?;
        if register_with_os {
            let _ = std::process::Command::new("launchctl")
                .args(["load", "-w", &plist_path.to_string_lossy()])
                .status();
        }
        Ok(plist_path)
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = service_dir_override.map(PathBuf::from).unwrap_or_else(|| {
            if crate::config::is_effective_root() {
                PathBuf::from("/etc/systemd/system")
            } else if let Some(home) = std::env::var_os("HOME") {
                PathBuf::from(home)
                    .join(".config")
                    .join("systemd")
                    .join("user")
            } else {
                cfg.state_dir.clone()
            }
        });
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
        let unit_path = dir.join(SERVICE_LINUX_UNIT);
        let unit = render_linux_systemd_unit(bin_path, &cfg.credential_path, &cfg.state_dir);
        fs::write(&unit_path, unit).map_err(|e| format!("write_systemd:{e}"))?;
        if register_with_os {
            let mut args = vec!["daemon-reload"];
            let is_user = !crate::config::is_effective_root();
            if is_user {
                args.insert(0, "--user");
            }
            let _ = std::process::Command::new("systemctl").args(&args).status();
            let mut enable_args = vec!["enable", "--now", SERVICE_LINUX_UNIT];
            if is_user {
                enable_args.insert(0, "--user");
            }
            let _ = std::process::Command::new("systemctl")
                .args(&enable_args)
                .status();
        }
        Ok(unit_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use uuid::Uuid;

    #[test]
    fn renders_all_three_os_service_manifests_faithfully() {
        let bin = PathBuf::from("/opt/imcodes/imcodes-edge");
        let cred = PathBuf::from("/etc/imcodes/node/credential.json");
        let state = PathBuf::from("/etc/imcodes/node");

        let unit = render_linux_systemd_unit(&bin, &cred, &state);
        assert!(unit.contains("Type=simple"));
        assert!(unit.contains("WatchdogSec=180"));
        assert!(unit.contains("NotifyAccess=all"));
        assert!(unit.contains("ExecStart=/opt/imcodes/imcodes-edge --headless --credential /etc/imcodes/node/credential.json"));

        let plist = render_macos_launch_daemon_plist(&bin, &cred, &state);
        assert!(plist.contains(&format!("<string>{SERVICE_MACOS_LABEL}</string>")));
        assert!(plist.contains("<key>RunAtLoad</key>"));

        let xml = render_windows_scheduled_task_xml(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Path::new(r"C:\ProgramData\IM.codes\node\credential.json"),
            Path::new(r"C:\ProgramData\IM.codes\node"),
        );
        assert!(xml.contains(&format!("\\{SERVICE_WINDOWS_TASK}")));
        let utf16 = encode_utf16le_bom(&xml);
        assert_eq!(&utf16[0..2], &[0xFF, 0xFE]);
    }

    #[test]
    fn writes_atomic_health_and_liveness_leases() {
        let dir = std::env::temp_dir().join(format!("imcodes_lease_test_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        write_health_lease(&cfg).unwrap();
        write_liveness_lease(&cfg).unwrap();
        let h: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(cfg.health_lease_path()).unwrap()).unwrap();
        let l: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(cfg.liveness_lease_path()).unwrap()).unwrap();
        assert_eq!(h["version"], 1);
        assert_eq!(l["version"], 1);
        assert_eq!(h["pid"], current_pid());
        assert_eq!(l["pid"], current_pid());
        let _ = fs::remove_dir_all(&dir);
    }
}
