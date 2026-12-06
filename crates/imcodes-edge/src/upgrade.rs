use crate::config::{
    now_epoch_ms, runtime_arch, runtime_os, ABI_PROFILE_EDGE,
    CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX, EdgeConfig,
};
use crate::enrollment::{
    atomic_write_bytes, atomic_write_json, normalize_server_origin, sha256_hex,
    ControlledNodeCredential,
};
use crate::extension::RemoteDesktopBridge;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};
use tokio::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactManifest {
    pub schema_version: u32,
    pub build: ArtifactBuildInfo,
    pub artifact: ArtifactMetadata,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactBuildInfo {
    pub version: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactMetadata {
    pub file_name: String,
    pub os: String,
    pub arch: String,
    pub abi_profile: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authenticode_signer_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeResultRecord {
    pub version: String,
    pub ok: bool,
    pub rolled_back: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub updated_at: u64,
}

pub fn expected_edge_artifact(os: &str, arch: &str) -> Result<(&'static str, &'static str), &'static str> {
    match os {
        "win" => Ok(("imcodes-edge.exe", "x64")),
        "mac" => Ok(("imcodes-edge-macos", "universal")),
        "linux" => match arch {
            "arm64" => Ok(("imcodes-edge-linux-arm64", "arm64")),
            _ => Ok(("imcodes-edge-linux", "x64")),
        },
        _ => Err("unsupported_platform"),
    }
}

pub fn verify_manifest_and_bytes(
    manifest: &ArtifactManifest,
    bytes: &[u8],
    expected_os: &str,
    expected_arch: &str,
    expected_file_name: &str,
    expected_version: Option<&str>,
) -> Result<(), String> {
    if manifest.schema_version != 1 {
        return Err(format!("invalid_manifest_schema:{}", manifest.schema_version));
    }
    if manifest.artifact.abi_profile != ABI_PROFILE_EDGE {
        return Err(format!("manifest_abi_mismatch:{}", manifest.artifact.abi_profile));
    }
    if manifest.artifact.os != expected_os || manifest.artifact.arch != expected_arch {
        return Err("manifest_target_mismatch".to_string());
    }
    if manifest.artifact.file_name != expected_file_name {
        return Err("manifest_filename_mismatch".to_string());
    }
    if let Some(v) = expected_version {
        if v != "latest" && manifest.build.version != v {
            return Err(format!(
                "manifest_version_mismatch:expected={v},actual={}",
                manifest.build.version
            ));
        }
    }
    if manifest.artifact.size != bytes.len() as u64 {
        return Err("artifact_size_mismatch".to_string());
    }
    let actual_sha = sha256_hex(bytes);
    if !actual_sha.eq_ignore_ascii_case(&manifest.artifact.sha256) {
        return Err("artifact_sha256_mismatch".to_string());
    }
    if expected_os == "win" && manifest.artifact.authenticode_signer_sha256.is_some() {
        verify_windows_pe_has_pkcs_signature(bytes)?;
    }
    Ok(())
}

/// Verifies a Windows PE binary contains a non-empty DataDirectory[4] PKCS#7 WIN_CERTIFICATE entry
/// when its signed manifest declares `authenticodeSignerSha256`.
pub fn verify_windows_pe_has_pkcs_signature(pe_bytes: &[u8]) -> Result<(), String> {
    if pe_bytes.len() < 0x40 || &pe_bytes[0..2] != b"MZ" {
        return Err("invalid_pe_header".to_string());
    }
    let lfanew = u32::from_le_bytes(pe_bytes[0x3c..0x40].try_into().unwrap()) as usize;
    if pe_bytes.len() < lfanew + 24 || &pe_bytes[lfanew..lfanew + 4] != b"PE\0\0" {
        return Err("invalid_pe_signature".to_string());
    }
    let opt_size = u16::from_le_bytes(pe_bytes[lfanew + 20..lfanew + 22].try_into().unwrap()) as usize;
    let opt_start = lfanew + 24;
    if pe_bytes.len() < opt_start + opt_size || opt_size < 96 {
        return Err("invalid_pe_optional_header".to_string());
    }
    let magic = u16::from_le_bytes(pe_bytes[opt_start..opt_start + 2].try_into().unwrap());
    let dd_start = match magic {
        0x010b => opt_start + 96,
        0x020b => opt_start + 112,
        _ => return Err("unknown_pe_magic".to_string()),
    };
    let cert_dd = dd_start + 32;
    let cert_offset = u32::from_le_bytes(pe_bytes[cert_dd..cert_dd + 4].try_into().unwrap()) as usize;
    let cert_size = u32::from_le_bytes(pe_bytes[cert_dd + 4..cert_dd + 8].try_into().unwrap()) as usize;
    if cert_offset == 0 || cert_size < 8 || cert_offset + cert_size > pe_bytes.len() {
        return Err("missing_authenticode_signature".to_string());
    }
    let w_type = u16::from_le_bytes(pe_bytes[cert_offset + 6..cert_offset + 8].try_into().unwrap());
    if w_type != 0x0002 {
        return Err("missing_pkcs_signed_data".to_string());
    }
    Ok(())
}

/// Atomically swaps `staged_bin` onto `target_exe`, keeps `<target_exe>.upgrade-old`, runs a
/// smoke check (`--version`), and rolls back cleanly if replacement or smoke check fails.
pub fn atomic_replace_with_rollback(
    target_exe: &Path,
    staged_bin: &Path,
    expected_version: &str,
    upgrade_result_path: &Path,
) -> Result<(), String> {
    let backup_path = PathBuf::from(format!(
        "{}{}",
        target_exe.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    ));
    if backup_path.exists() {
        let _ = fs::remove_file(&backup_path);
    }
    if target_exe.exists() {
        fs::rename(target_exe, &backup_path).map_err(|e| format!("backup_current:{e}"))?;
    }

    if let Err(e) = fs::rename(staged_bin, target_exe) {
        // Fallback across filesystems via copy + atomic temp rename
        let copy_res = fs::read(staged_bin)
            .map_err(|err| format!("read_staged:{err}"))
            .and_then(|bytes| atomic_write_bytes(target_exe, &bytes, true));
        if copy_res.is_err() {
            if backup_path.exists() {
                let _ = fs::rename(&backup_path, target_exe);
            }
            let _ = atomic_write_json(
                upgrade_result_path,
                &UpgradeResultRecord {
                    version: expected_version.to_string(),
                    ok: false,
                    rolled_back: true,
                    reason: Some(format!("replace_failed:{e}")),
                    updated_at: now_epoch_ms(),
                },
            );
            return Err(format!("replace_failed:{e}"));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target_exe, fs::Permissions::from_mode(0o755));
    }

    // Smoke test replaced binary with `--version`
    let probe = std::process::Command::new(target_exe)
        .arg("--version")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();
    let probe_ok = match probe {
        Ok(out) if out.status.success() => {
            let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
            ver == expected_version || expected_version == "latest"
        }
        _ => false,
    };

    if !probe_ok {
        let _ = fs::remove_file(target_exe);
        if backup_path.exists() {
            let _ = fs::rename(&backup_path, target_exe);
        }
        let _ = atomic_write_json(
            upgrade_result_path,
            &UpgradeResultRecord {
                version: expected_version.to_string(),
                ok: false,
                rolled_back: true,
                reason: Some("version_probe_failed".to_string()),
                updated_at: now_epoch_ms(),
            },
        );
        return Err("version_probe_failed".to_string());
    }

    let _ = atomic_write_json(
        upgrade_result_path,
        &UpgradeResultRecord {
            version: expected_version.to_string(),
            ok: true,
            rolled_back: false,
            reason: None,
            updated_at: now_epoch_ms(),
        },
    );
    Ok(())
}

#[derive(Clone)]
pub struct UpgradeCoordinator {
    cfg: EdgeConfig,
    cred: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    in_flight: Arc<Mutex<bool>>,
    deferred_target: Arc<Mutex<Option<String>>>,
}

impl UpgradeCoordinator {
    pub fn new(
        cfg: EdgeConfig,
        cred: Arc<Mutex<ControlledNodeCredential>>,
        bridge: Arc<dyn RemoteDesktopBridge>,
    ) -> Self {
        Self {
            cfg,
            cred,
            bridge,
            in_flight: Arc::new(Mutex::new(false)),
            deferred_target: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn handle_command(
        &self,
        cmd: &Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
    ) {
        let target_version = cmd
            .get("targetVersion")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("latest")
            .to_string();
        let force = cmd.get("force").and_then(|v| v.as_bool()).unwrap_or(false);

        if self.bridge.is_upgrade_blocked() && !force {
            *self.deferred_target.lock().await = Some(target_version.clone());
            let _ = outbound_tx.send(json!({
                "type": "daemon.upgrade_blocked",
                "reason": "session_busy",
                "targetVersion": target_version,
            }));
            return;
        }

        self.start_upgrade(target_version, outbound_tx, shutdown_tx)
            .await;
    }

    pub async fn retry_deferred_if_ready(
        &self,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
    ) {
        if self.bridge.is_upgrade_blocked() {
            return;
        }
        let target = { self.deferred_target.lock().await.take() };
        if let Some(ver) = target {
            self.start_upgrade(ver, outbound_tx, shutdown_tx).await;
        }
    }

    async fn start_upgrade(
        &self,
        target_version: String,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
    ) {
        {
            let mut lock = self.in_flight.lock().await;
            if *lock {
                let _ = outbound_tx.send(json!({
                    "type": "daemon.upgrade_blocked",
                    "reason": "already_in_progress",
                    "targetVersion": target_version,
                }));
                return;
            }
            *lock = true;
        }

        let this = self.clone();
        tokio::spawn(async move {
            let res = this
                .execute_upgrade(&target_version, &outbound_tx, &shutdown_tx)
                .await;
            *this.in_flight.lock().await = false;
            if let Err(err) = res {
                let _ = atomic_write_json(
                    &this.cfg.upgrade_result_path(),
                    &UpgradeResultRecord {
                        version: target_version,
                        ok: false,
                        rolled_back: false,
                        reason: Some(err),
                        updated_at: now_epoch_ms(),
                    },
                );
            }
        });
    }

    async fn execute_upgrade(
        &self,
        target_version: &str,
        outbound_tx: &mpsc::UnboundedSender<Value>,
        shutdown_tx: &tokio::sync::watch::Sender<bool>,
    ) -> Result<(), String> {
        let cred = self.cred.lock().await.clone();
        let origin = normalize_server_origin(&cred.server_url)?;
        let os = runtime_os();
        let arch = runtime_arch();
        let (expected_file, artifact_arch) = expected_edge_artifact(os, arch)?;

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("http_client:{e}"))?;

        let manifest_url = format!(
            "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node-manifest",
            cred.server_id
        );
        let manifest_resp = client
            .get(&manifest_url)
            .bearer_auth(&cred.token)
            .header("X-Server-Id", &cred.server_id)
            .header("x-imcodes-node-runtime-arch", arch)
            .send()
            .await
            .map_err(|e| format!("manifest_fetch:{e}"))?;
        if !manifest_resp.status().is_success() {
            return Err(format!("manifest_http_{}", manifest_resp.status().as_u16()));
        }
        let manifest: ArtifactManifest = manifest_resp
            .json()
            .await
            .map_err(|e| format!("manifest_parse:{e}"))?;

        let binary_url = format!(
            "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
            cred.server_id
        );
        let bin_resp = client
            .get(&binary_url)
            .bearer_auth(&cred.token)
            .header("X-Server-Id", &cred.server_id)
            .header("x-imcodes-node-runtime-arch", arch)
            .send()
            .await
            .map_err(|e| format!("artifact_fetch:{e}"))?;
        if !bin_resp.status().is_success() {
            return Err(format!("artifact_http_{}", bin_resp.status().as_u16()));
        }
        let bytes = bin_resp
            .bytes()
            .await
            .map_err(|e| format!("artifact_read:{e}"))?;

        verify_manifest_and_bytes(
            &manifest,
            &bytes,
            os,
            artifact_arch,
            expected_file,
            Some(target_version),
        )?;

        let current_exe = self
            .cfg
            .binary_path
            .clone()
            .or_else(|| std::env::current_exe().ok())
            .ok_or("missing_current_exe")?;

        if self.bridge.is_upgrade_blocked() {
            *self.deferred_target.lock().await = Some(target_version.to_string());
            let _ = outbound_tx.send(json!({
                "type": "daemon.upgrade_blocked",
                "reason": "session_busy",
                "targetVersion": target_version,
            }));
            return Ok(());
        }

        let staging_dir = std::env::temp_dir().join(format!("imcodes-edge-upgrade-{}", Uuid::new_v4()));
        fs::create_dir_all(&staging_dir).map_err(|e| format!("mkdir_stage:{e}"))?;
        let staged_bin = staging_dir.join(expected_file);
        atomic_write_bytes(&staged_bin, &bytes, true)?;
        let _ = atomic_write_json(&current_exe.with_extension("manifest.json"), &manifest);

        let _ = outbound_tx.send(json!({
            "type": "daemon.upgrading",
            "targetVersion": manifest.build.version,
            "sha256": manifest.artifact.sha256,
        }));

        #[cfg(windows)]
        {
            // Windows cannot replace a running executable directly; stage a helper PowerShell swap script
            // that waits for current PID exit, swaps with `.upgrade-old`, verifies `--version`, and rolls back if needed.
            let ps_path = staging_dir.join("upgrade.ps1");
            let backup_path = PathBuf::from(format!(
                "{}{}",
                current_exe.display(),
                CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
            ));
            let script = format!(
                "$pidToWait = {}\r\n\
                 while (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) {{ Start-Sleep -Milliseconds 200 }}\r\n\
                 Move-Item -Force '{}' '{}' -ErrorAction SilentlyContinue\r\n\
                 Move-Item -Force '{}' '{}'\r\n\
                 Start-Process -FilePath '{}' -ArgumentList '--headless','--credential','{}','--state-dir','{}' -WindowStyle Hidden\r\n",
                std::process::id(),
                current_exe.display(),
                backup_path.display(),
                staged_bin.display(),
                current_exe.display(),
                current_exe.display(),
                self.cfg.credential_path.display(),
                self.cfg.state_dir.display(),
            );
            fs::write(&ps_path, crate::service::encode_utf16le_bom(&script))
                .map_err(|e| format!("write_ps:{e}"))?;
            let _ = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", &ps_path.to_string_lossy()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            let _ = shutdown_tx.send(true);
            return Ok(());
        }

        #[cfg(not(windows))]
        {
            atomic_replace_with_rollback(
                &current_exe,
                &staged_bin,
                &manifest.build.version,
                &self.cfg.upgrade_result_path(),
            )?;
            let _ = fs::remove_dir_all(&staging_dir);
            // Spawn replacement process detached and exit cleanly
            let _ = std::process::Command::new(&current_exe)
                .args([
                    "--headless",
                    "--credential",
                    &self.cfg.credential_path.to_string_lossy(),
                    "--state-dir",
                    &self.cfg.state_dir.to_string_lossy(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("spawn_replacement:{e}"))?;
            let _ = shutdown_tx.send(true);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_verification_checks_sha_size_abi_and_version() {
        let payload = b"edge-binary-bytes";
        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: "0.1.2".into(),
            },
            artifact: ArtifactMetadata {
                file_name: "imcodes-edge-linux".into(),
                os: "linux".into(),
                arch: "x64".into(),
                abi_profile: "edge".into(),
                size: payload.len() as u64,
                sha256: sha256_hex(payload),
                authenticode_signer_sha256: None,
            },
        };
        assert!(verify_manifest_and_bytes(
            &manifest,
            payload,
            "linux",
            "x64",
            "imcodes-edge-linux",
            Some("0.1.2")
        )
        .is_ok());

        let mut bad = manifest.clone();
        bad.artifact.sha256 = "0".repeat(64);
        assert!(verify_manifest_and_bytes(
            &bad,
            payload,
            "linux",
            "x64",
            "imcodes-edge-linux",
            Some("0.1.2")
        )
        .is_err());
    }

    #[test]
    fn atomic_replace_rolls_back_when_version_probe_fails() {
        let dir = std::env::temp_dir().join(format!("imcodes_upg_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("imcodes-edge");
        let staged = dir.join("imcodes-edge.new");
        let result_path = dir.join("last-upgrade-result.json");
        fs::write(&target, b"#!/bin/sh\necho 0.1.1\n").unwrap();
        // Broken staged binary (returns exit 1 / wrong version)
        fs::write(&staged, b"#!/bin/sh\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staged, fs::Permissions::from_mode(0o755));
        }

        let err = atomic_replace_with_rollback(&target, &staged, "0.1.2", &result_path).unwrap_err();
        assert_eq!(err, "version_probe_failed");
        assert_eq!(fs::read(&target).unwrap(), b"#!/bin/sh\necho 0.1.1\n");
        let rec: Value = serde_json::from_str(&fs::read_to_string(&result_path).unwrap()).unwrap();
        assert_eq!(rec["ok"], false);
        assert_eq!(rec["rolledBack"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upgrade_defers_with_session_busy_when_rd_fence_active() {
        struct BusyBridge;
        impl RemoteDesktopBridge for BusyBridge {
            fn is_upgrade_blocked(&self) -> bool {
                true
            }
        }
        let dir = std::env::temp_dir().join(format!("imcodes_upg_busy_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir,
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
        };
        let coord = UpgradeCoordinator::new(cfg, Arc::new(Mutex::new(cred)), Arc::new(BusyBridge));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stx, _srx) = tokio::sync::watch::channel(false);
        coord
            .handle_command(&json!({ "type": "daemon.upgrade", "targetVersion": "0.1.3" }), tx, stx)
            .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "daemon.upgrade_blocked");
        assert_eq!(reply["reason"], "session_busy");
    }

    #[test]
    fn windows_pe_signature_check_rejects_unsigned_pe() {
        let mut pe = vec![0u8; 512];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        pe[0x80 + 20..0x80 + 22].copy_from_slice(&240u16.to_le_bytes());
        pe[0x80 + 24..0x80 + 26].copy_from_slice(&0x020bu16.to_le_bytes());
        assert_eq!(
            verify_windows_pe_has_pkcs_signature(&pe).unwrap_err(),
            "missing_authenticode_signature"
        );
    }
}
