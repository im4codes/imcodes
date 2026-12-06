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
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::Duration;
use uuid::Uuid;

pub const DEFAULT_HEALTH_VERIFY_TIMEOUT_MS: u64 = 20_000;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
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

#[derive(Debug, Clone)]
pub struct NodeArtifactHeaders {
    #[allow(dead_code)]
    pub abi_profile: String,
    pub sha256: String,
    #[allow(dead_code)]
    pub filename: Option<String>,
    pub version: String,
    pub size_bytes: Option<u64>,
    pub authenticode_signer_sha256: Option<String>,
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

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'))
}

pub fn parse_and_validate_artifact_headers(
    headers: &reqwest::header::HeaderMap,
    expected_os: &str,
    expected_file_name: &str,
    expected_version: Option<&str>,
) -> Result<NodeArtifactHeaders, String> {
    let read_hdr = |name: &str| -> Option<String> {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };

    let abi_profile = read_hdr("x-imcodes-node-artifact-abi-profile")
        .ok_or("missing_artifact_abi_profile")?;
    if abi_profile != ABI_PROFILE_EDGE {
        return Err(format!("artifact_abi_profile_mismatch:{abi_profile}"));
    }

    let sha256 = read_hdr("x-imcodes-node-artifact-sha256")
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| is_valid_sha256_hex(s))
        .ok_or("missing_or_invalid_artifact_sha256")?;

    let filename = read_hdr("x-imcodes-node-artifact-filename");
    if let Some(ref fname) = filename {
        let base = Path::new(fname)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if base != expected_file_name {
            return Err(format!("artifact_filename_mismatch:{base}"));
        }
    }

    let size_bytes = match read_hdr("x-imcodes-node-artifact-size-bytes") {
        Some(raw) => {
            let parsed = raw
                .parse::<u64>()
                .map_err(|_| "invalid_artifact_size_header".to_string())?;
            Some(parsed)
        }
        None => None,
    };

    let version = read_hdr("x-imcodes-node-artifact-version")
        .ok_or("missing_artifact_version")?;
    if let Some(v) = expected_version {
        if v != "latest" && version != v {
            return Err(format!("artifact_version_mismatch:expected={v},actual={version}"));
        }
    }

    let signer_sha = read_hdr("x-imcodes-node-artifact-authenticode-signer-sha256")
        .map(|s| s.to_ascii_lowercase());
    if expected_os == "win" {
        match signer_sha {
            Some(ref s) if is_valid_sha256_hex(s) => {}
            _ => return Err("missing_artifact_authenticode_signer_sha256".to_string()),
        }
    }

    Ok(NodeArtifactHeaders {
        abi_profile,
        sha256,
        filename,
        version,
        size_bytes,
        authenticode_signer_sha256: signer_sha,
    })
}

pub fn verify_downloaded_artifact_bytes(
    hdrs: &NodeArtifactHeaders,
    bytes: &[u8],
    expected_os: &str,
    staged_path_for_win_verify: Option<&Path>,
) -> Result<(), String> {
    if let Some(expected_len) = hdrs.size_bytes {
        if expected_len != bytes.len() as u64 {
            return Err("artifact_size_mismatch".to_string());
        }
    }
    let actual_sha = sha256_hex(bytes);
    if !actual_sha.eq_ignore_ascii_case(&hdrs.sha256) {
        return Err("artifact_sha256_mismatch".to_string());
    }
    if expected_os == "win" {
        let expected_signer = hdrs
            .authenticode_signer_sha256
            .as_deref()
            .filter(|s| is_valid_sha256_hex(s))
            .ok_or("missing_artifact_authenticode_signer_sha256")?;
        verify_windows_pe_has_pkcs_signature(bytes)?;
        if let Some(exe_path) = staged_path_for_win_verify {
            verify_windows_authenticode_trust(exe_path, expected_signer)?;
        }
    }
    Ok(())
}

/// Verifies a Windows PE binary contains a non-empty DataDirectory[4] PKCS#7 WIN_CERTIFICATE entry.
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

/// Cryptographic Windows Authenticode + signer certificate SHA-256 verification via WinVerifyTrust / PowerShell.
pub fn verify_windows_authenticode_trust(exe_path: &Path, expected_signer_sha256: &str) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (exe_path, expected_signer_sha256);
        Err("windows_authenticode_verification_requires_windows_host".to_string())
    }
    #[cfg(target_os = "windows")]
    {
        let escaped = exe_path.to_string_lossy().replace('\'', "''");
        let ps_cmd = format!(
            "$sig = Get-AuthenticodeSignature -LiteralPath '{escaped}'; \
             if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) {{ exit 11 }}; \
             $sha = [System.Security.Cryptography.SHA256]::Create(); \
             try {{ $h = [BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-', '').ToLowerInvariant() }} finally {{ $sha.Dispose() }}; \
             Write-Output $h"
        );
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("authenticode_exec:{e}"))?;
        if !out.status.success() {
            return Err("authenticode_signature_invalid".to_string());
        }
        let actual_signer = String::from_utf8_lossy(&out.stdout).trim().to_ascii_lowercase();
        if actual_signer != expected_signer_sha256.to_ascii_lowercase() {
            return Err(format!("authenticode_signer_mismatch:{actual_signer}"));
        }
        Ok(())
    }
}

fn read_health_lease_if_fresh(lease_path: &Path, expected_pid: u32, min_updated_at: u64) -> bool {
    let raw = match fs::read_to_string(lease_path) {
        Ok(r) => r,
        Err(_) => return false,
    };
    let val: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let pid = val.get("pid").and_then(|v| v.as_u64());
    let updated_at = val.get("updatedAt").and_then(|v| v.as_u64());
    val.get("version").and_then(|v| v.as_u64()) == Some(1)
        && pid == Some(expected_pid as u64)
        && updated_at.map_or(false, |ts| ts >= min_updated_at)
}

/// Atomically replaces `target_exe` with `staged_bin`, keeps `<target_exe>.upgrade-old`,
/// spawns replacement (`spawn_args`), verifies BOTH `--version` AND live `health-lease.json`
/// publication from the new PID within `health_timeout_ms`, and rolls back cleanly on any failure.
pub fn replace_relaunch_and_verify_health(
    target_exe: &Path,
    staged_bin: &Path,
    expected_version: &str,
    health_lease_path: &Path,
    upgrade_result_path: &Path,
    spawn_args: &[&str],
    health_timeout_ms: u64,
    relaunch_backup_on_rollback: bool,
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

    let rollback = |reason: &str| {
        let _ = fs::remove_file(target_exe);
        if backup_path.exists() {
            let _ = fs::rename(&backup_path, target_exe);
        }
        if relaunch_backup_on_rollback && target_exe.exists() {
            let _ = std::process::Command::new(target_exe)
                .args(spawn_args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
        let _ = atomic_write_json(
            upgrade_result_path,
            &UpgradeResultRecord {
                version: expected_version.to_string(),
                ok: false,
                rolled_back: true,
                reason: Some(reason.to_string()),
                updated_at: now_epoch_ms(),
            },
        );
    };

    if let Err(e) = fs::rename(staged_bin, target_exe) {
        let copy_res = fs::read(staged_bin)
            .map_err(|err| format!("read_staged:{err}"))
            .and_then(|bytes| atomic_write_bytes(target_exe, &bytes, true));
        if copy_res.is_err() {
            rollback(&format!("replace_failed:{e}"));
            return Err(format!("replace_failed:{e}"));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target_exe, fs::Permissions::from_mode(0o755));
    }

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
        rollback("version_probe_failed");
        return Err("version_probe_failed".to_string());
    }

    let pre_handoff_ms = now_epoch_ms();
    let mut child = match std::process::Command::new(target_exe)
        .args(spawn_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            rollback(&format!("spawn_replacement:{e}"));
            return Err(format!("spawn_replacement:{e}"));
        }
    };
    let new_pid = child.id();

    let deadline = std::time::Instant::now() + Duration::from_millis(health_timeout_ms);
    let mut healthy = false;
    let mut fail_reason = "health_lease_timeout";

    while std::time::Instant::now() < deadline {
        if read_health_lease_if_fresh(health_lease_path, new_pid, pre_handoff_ms) {
            healthy = true;
            break;
        }
        match child.try_wait() {
            Ok(Some(_)) => {
                fail_reason = "replacement_exited_before_healthy";
                break;
            }
            Ok(None) => {}
            Err(_) => {
                fail_reason = "replacement_wait_error";
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    if !healthy {
        let _ = child.kill();
        let _ = child.wait();
        rollback(fail_reason);
        return Err(fail_reason.to_string());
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
    in_flight_tx: Arc<watch::Sender<bool>>,
    in_flight_rx: watch::Receiver<bool>,
    deferred_target: Arc<Mutex<Option<String>>>,
}

async fn wait_auth_revoked(auth_rx: &mut watch::Receiver<bool>) {
    loop {
        if !*auth_rx.borrow_and_update() {
            return;
        }
        if auth_rx.changed().await.is_err() {
            return;
        }
    }
}

impl UpgradeCoordinator {
    pub fn new(
        cfg: EdgeConfig,
        cred: Arc<Mutex<ControlledNodeCredential>>,
        bridge: Arc<dyn RemoteDesktopBridge>,
    ) -> Self {
        let (in_flight_tx, in_flight_rx) = watch::channel(false);
        Self {
            cfg,
            cred,
            bridge,
            in_flight: Arc::new(Mutex::new(false)),
            in_flight_tx: Arc::new(in_flight_tx),
            in_flight_rx,
            deferred_target: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn wait_idle(&self) {
        loop {
            let mut rx = self.in_flight_rx.clone();
            while *rx.borrow_and_update() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
            if !*self.in_flight.lock().await {
                return;
            }
        }
    }

    pub async fn handle_command(
        &self,
        cmd: &Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: watch::Sender<bool>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let target_version = cmd
            .get("targetVersion")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("latest")
            .to_string();
        let force = cmd.get("force").and_then(|v| v.as_bool()).unwrap_or(false);

        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            let _ = outbound_tx.send(json!({
                "type": "daemon.upgrade_blocked",
                "reason": "unsupported_platform",
                "targetVersion": target_version,
            }));
            return;
        }

        if self.bridge.is_upgrade_blocked() && !force {
            *self.deferred_target.lock().await = Some(target_version.clone());
            let _ = outbound_tx.send(json!({
                "type": "daemon.upgrade_blocked",
                "reason": "session_busy",
                "targetVersion": target_version,
            }));
            return;
        }

        self.start_upgrade(target_version, outbound_tx, shutdown_tx, auth_rx)
            .await;
    }

    pub async fn retry_deferred_if_ready(
        &self,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: watch::Sender<bool>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() || self.bridge.is_upgrade_blocked() {
            return;
        }
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return;
        }
        let target = { self.deferred_target.lock().await.take() };
        if let Some(ver) = target {
            self.start_upgrade(ver, outbound_tx, shutdown_tx, auth_rx)
                .await;
        }
    }

    async fn start_upgrade(
        &self,
        target_version: String,
        outbound_tx: mpsc::UnboundedSender<Value>,
        shutdown_tx: watch::Sender<bool>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        {
            let mut lock = self.in_flight.lock().await;
            if *lock {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(json!({
                        "type": "daemon.upgrade_blocked",
                        "reason": "already_in_progress",
                        "targetVersion": target_version,
                    }));
                }
                return;
            }
            *lock = true;
            let _ = self.in_flight_tx.send_replace(true);
        }

        let this = self.clone();
        tokio::spawn(async move {
            let res = this
                .execute_upgrade(&target_version, &outbound_tx, &shutdown_tx, auth_rx)
                .await;
            if let Err(err) = res {
                if err != "session_revoked" {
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
            }
            *this.in_flight.lock().await = false;
            let _ = this.in_flight_tx.send_replace(false);
        });
    }

    async fn execute_upgrade(
        &self,
        target_version: &str,
        outbound_tx: &mpsc::UnboundedSender<Value>,
        shutdown_tx: &watch::Sender<bool>,
        mut auth_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return Err("unsupported_platform".to_string());
        }
        if !*auth_rx.borrow() {
            return Err("session_revoked".to_string());
        }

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

        let artifact_url = format!(
            "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
            cred.server_id
        );
        let resp = tokio::select! {
            _ = wait_auth_revoked(&mut auth_rx) => return Err("session_revoked".to_string()),
            r = client
                .get(&artifact_url)
                .bearer_auth(&cred.token)
                .header("X-Server-Id", &cred.server_id)
                .header("x-imcodes-node-runtime-arch", arch)
                .send() => r.map_err(|e| format!("artifact_fetch:{e}"))?,
        };

        let hdrs = parse_and_validate_artifact_headers(
            resp.headers(),
            os,
            expected_file,
            Some(target_version),
        )?;

        let bytes = if resp.status().is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("missing_redirect_location")?;
            let redir_parsed = url::Url::parse(location).map_err(|_| "invalid_redirect_url")?;
            if redir_parsed.scheme() != "https" {
                return Err("insecure_external_redirect_scheme".to_string());
            }
            let dl_resp = tokio::select! {
                _ = wait_auth_revoked(&mut auth_rx) => return Err("session_revoked".to_string()),
                r = client.get(location).send() => r.map_err(|e| format!("external_artifact_fetch:{e}"))?,
            };
            if !dl_resp.status().is_success() {
                return Err(format!("external_artifact_http_{}", dl_resp.status().as_u16()));
            }
            tokio::select! {
                _ = wait_auth_revoked(&mut auth_rx) => return Err("session_revoked".to_string()),
                b = dl_resp.bytes() => b.map_err(|e| format!("external_artifact_read:{e}"))?,
            }
        } else if resp.status().is_success() {
            tokio::select! {
                _ = wait_auth_revoked(&mut auth_rx) => return Err("session_revoked".to_string()),
                b = resp.bytes() => b.map_err(|e| format!("artifact_read:{e}"))?,
            }
        } else {
            return Err(format!("artifact_http_{}", resp.status().as_u16()));
        };

        if !*auth_rx.borrow() {
            return Err("session_revoked".to_string());
        }

        let staging_dir = std::env::temp_dir().join(format!("imcodes-edge-upgrade-{}", Uuid::new_v4()));
        fs::create_dir_all(&staging_dir).map_err(|e| format!("mkdir_stage:{e}"))?;
        let staged_bin = staging_dir.join(expected_file);
        if let Err(e) = atomic_write_bytes(&staged_bin, &bytes, true) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(e);
        }

        if let Err(e) = verify_downloaded_artifact_bytes(
            &hdrs,
            &bytes,
            os,
            if os == "win" { Some(&staged_bin) } else { None },
        ) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(e);
        }

        let current_exe = self
            .cfg
            .binary_path
            .clone()
            .or_else(|| std::env::current_exe().ok())
            .ok_or_else(|| {
                let _ = fs::remove_dir_all(&staging_dir);
                "missing_current_exe".to_string()
            })?;

        if !*auth_rx.borrow() {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err("session_revoked".to_string());
        }

        struct NodeUpgradeCommitGuard<'a>(&'a dyn RemoteDesktopBridge);
        impl Drop for NodeUpgradeCommitGuard<'_> {
            fn drop(&mut self) {
                self.0.end_node_upgrade_commit();
            }
        }

        if !self.bridge.try_begin_node_upgrade_commit() {
            let _ = fs::remove_dir_all(&staging_dir);
            *self.deferred_target.lock().await = Some(target_version.to_string());
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(json!({
                    "type": "daemon.upgrade_blocked",
                    "reason": "session_busy",
                    "targetVersion": target_version,
                }));
            }
            return Ok(());
        }
        let _upgrade_commit_guard = NodeUpgradeCommitGuard(self.bridge.as_ref());

        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: hdrs.version.clone(),
                source: Some("controlled-node-self-upgrade".to_string()),
            },
            artifact: ArtifactMetadata {
                file_name: expected_file.to_string(),
                os: os.to_string(),
                arch: artifact_arch.to_string(),
                abi_profile: ABI_PROFILE_EDGE.to_string(),
                size: bytes.len() as u64,
                sha256: hdrs.sha256.clone(),
                authenticode_signer_sha256: hdrs.authenticode_signer_sha256.clone(),
            },
        };

        let _ = outbound_tx.send(json!({
            "type": "daemon.upgrading",
            "targetVersion": hdrs.version,
            "sha256": hdrs.sha256,
        }));
        tokio::time::sleep(Duration::from_millis(40)).await;

        // Close old WS loop before spawning the replacement so only the replacement holds the session.
        let _ = shutdown_tx.send(true);

        let cred_arg = self.cfg.credential_path.to_string_lossy().to_string();
        let state_arg = self.cfg.state_dir.to_string_lossy().to_string();
        let health_path = self.cfg.health_lease_path();
        let res_path = self.cfg.upgrade_result_path();
        let target_ver = hdrs.version.clone();
        let manifest_path = current_exe.with_extension("manifest.json");
        let spawn_args_owned = [
            "--headless".to_string(),
            "--credential".to_string(),
            cred_arg,
            "--state-dir".to_string(),
            state_arg,
        ];

        let handle_res = tokio::task::spawn_blocking(move || {
            let refs: Vec<&str> = spawn_args_owned.iter().map(|s| s.as_str()).collect();
            let res = replace_relaunch_and_verify_health(
                &current_exe,
                &staged_bin,
                &target_ver,
                &health_path,
                &res_path,
                &refs,
                DEFAULT_HEALTH_VERIFY_TIMEOUT_MS,
                true,
            );
            let _ = fs::remove_dir_all(&staging_dir);
            if res.is_ok() {
                let _ = atomic_write_json(&manifest_path, &manifest);
            }
            res
        })
        .await
        .map_err(|e| format!("upgrade_join:{e}"))?;
        handle_res
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_real_server_headers_and_rejects_missing_or_tampered_fields() {
        let payload = b"edge-binary-bytes";
        let sha = sha256_hex(payload);

        let mut hdrs = reqwest::header::HeaderMap::new();
        hdrs.insert("x-imcodes-node-artifact-abi-profile", "edge".parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-sha256", sha.parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-filename", "imcodes-edge-linux".parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-version", "0.1.2".parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-size-bytes", payload.len().to_string().parse().unwrap());

        let parsed = parse_and_validate_artifact_headers(&hdrs, "linux", "imcodes-edge-linux", Some("0.1.2")).unwrap();
        assert!(verify_downloaded_artifact_bytes(&parsed, payload, "linux", None).is_ok());

        // Missing Windows signer sha256 must fail closed
        assert!(parse_and_validate_artifact_headers(&hdrs, "win", "imcodes-edge-linux", Some("0.1.2")).is_err());

        // Mismatched sha256 rejected
        assert!(verify_downloaded_artifact_bytes(&parsed, b"tampered", "linux", None).is_err());

        // Missing abiProfile header rejected
        let mut missing_abi = hdrs.clone();
        missing_abi.remove("x-imcodes-node-artifact-abi-profile");
        assert!(parse_and_validate_artifact_headers(&missing_abi, "linux", "imcodes-edge-linux", Some("0.1.2")).is_err());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn rolls_back_when_replacement_runs_version_but_never_publishes_health_lease() {
        let dir = std::env::temp_dir().join(format!("imcodes_upg_health_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("imcodes-edge");
        let staged = dir.join("imcodes-edge.new");
        let health_path = dir.join("health-lease.json");
        let result_path = dir.join("last-upgrade-result.json");

        fs::write(&target, b"#!/bin/sh\necho 0.1.1\n").unwrap();
        // Passes `--version`, but exits/idles WITHOUT writing health-lease.json
        fs::write(
            &staged,
            b"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 0.1.2; exit 0; fi\nexit 0\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staged, fs::Permissions::from_mode(0o755));
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o755));
        }

        let err = replace_relaunch_and_verify_health(
            &target,
            &staged,
            "0.1.2",
            &health_path,
            &result_path,
            &["--headless"],
            400,
            false,
        )
        .unwrap_err();
        assert_eq!(err, "replacement_exited_before_healthy");
        assert_eq!(fs::read(&target).unwrap(), b"#!/bin/sh\necho 0.1.1\n");
        let rec: Value = serde_json::from_str(&fs::read_to_string(&result_path).unwrap()).unwrap();
        assert_eq!(rec["ok"], false);
        assert_eq!(rec["rolledBack"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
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
        let (stx, _srx) = watch::channel(false);
        let (_atx, arx) = watch::channel(true);
        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "0.1.3" }),
                tx,
                stx,
                arx,
            )
            .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "daemon.upgrade_blocked");
        assert_eq!(reply["reason"], "session_busy");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn revoked_session_aborts_in_flight_upgrade_fetch_without_swap_or_manifest() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = std::env::temp_dir().join(format!("imcodes_upg_rev_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-edge");
        fs::write(&fake_exe, b"old-binary").unwrap();
        let old_manifest = dir.join("imcodes-edge.manifest.json");
        fs::write(&old_manifest, b"{\"build\":{\"version\":\"0.1.1\"}}").unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(
                    b"HTTP/1.1 200 OK\r\n\
                      x-imcodes-node-artifact-abi-profile: edge\r\n\
                      x-imcodes-node-artifact-sha256: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n\
                      x-imcodes-node-artifact-version: 0.1.3\r\n\
                      x-imcodes-node-artifact-size-bytes: 100\r\n\
                      Content-Length: 100\r\n\r\npartial",
                )
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(fake_exe.clone()),
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://127.0.0.1:{}", addr.port()),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
        };
        let coord = UpgradeCoordinator::new(
            cfg.clone(),
            Arc::new(Mutex::new(cred)),
            Arc::new(crate::extension::NoopRemoteDesktopBridge),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stx, _srx) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(true);

        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "0.1.3" }),
                tx,
                stx,
                auth_rx,
            )
            .await;

        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = auth_tx.send(false);
        tokio::time::sleep(Duration::from_millis(120)).await;

        assert_eq!(fs::read(&fake_exe).unwrap(), b"old-binary");
        assert!(fs::read_to_string(&old_manifest).unwrap().contains("0.1.1"));
        assert!(!cfg.upgrade_result_path().exists());
        assert!(rx.try_recv().is_err());

        server_task.abort();
        let _ = fs::remove_dir_all(&dir);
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

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    #[tokio::test]
    async fn non_posix_upgrade_fails_closed_with_unsupported_platform() {
        let dir = std::env::temp_dir().join(format!("imcodes_upg_win_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-edge.exe");
        fs::write(&fake_exe, b"old-binary").unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(fake_exe.clone()),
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
        let coord = UpgradeCoordinator::new(
            cfg.clone(),
            Arc::new(Mutex::new(cred)),
            Arc::new(crate::extension::NoopRemoteDesktopBridge),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stx, _srx) = watch::channel(false);
        let (_atx, arx) = watch::channel(true);
        coord
            .handle_command(&json!({ "type": "daemon.upgrade", "targetVersion": "0.1.3" }), tx, stx, arx)
            .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "daemon.upgrade_blocked");
        assert_eq!(reply["reason"], "unsupported_platform");
        assert_eq!(fs::read(&fake_exe).unwrap(), b"old-binary");
        assert!(!cfg.upgrade_result_path().exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wait_idle_blocks_when_observer_subscribes_after_in_flight_starts() {
        let dir = std::env::temp_dir().join(format!("imcodes_upg_wait_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_wait".into(),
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
        let coord = UpgradeCoordinator::new(
            cfg,
            Arc::new(Mutex::new(cred)),
            Arc::new(crate::extension::NoopRemoteDesktopBridge),
        );

        // Transition to busy with zero external wait_idle observers subscribed yet.
        *coord.in_flight.lock().await = true;
        let _ = coord.in_flight_tx.send_replace(true);

        // Observer arrives AFTER busy transition: wait_idle must remain blocked.
        let coord_wait = coord.clone();
        let mut wait_task = tokio::spawn(async move {
            coord_wait.wait_idle().await;
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(60), &mut wait_task)
                .await
                .is_err(),
            "wait_idle must not return idle while upgrade is still in flight"
        );

        // Clear authoritative in_flight state: wait_idle must now resolve promptly.
        *coord.in_flight.lock().await = false;
        let _ = coord.in_flight_tx.send_replace(false);
        tokio::time::timeout(Duration::from_secs(2), wait_task)
            .await
            .expect("wait_idle should finish after idle transition")
            .expect("wait_idle task panicked");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn execute_upgrade_defers_atomically_when_bridge_rejects_commit_reservation() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        struct LateFenceBridge {
            blocked: AtomicBool,
            commit_attempts: AtomicUsize,
        }
        impl RemoteDesktopBridge for LateFenceBridge {
            fn is_upgrade_blocked(&self) -> bool {
                false
            }
            fn try_begin_node_upgrade_commit(&self) -> bool {
                self.commit_attempts.fetch_add(1, Ordering::AcqRel);
                !self.blocked.load(Ordering::Acquire)
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_upg_atomic_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-edge");
        fs::write(&fake_exe, b"old-exe").unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = b"new-edge-binary-payload".to_vec();
        let sha = sha256_hex(&payload);
        let expected_name = expected_edge_artifact(runtime_os(), runtime_arch()).unwrap().0;
        let bridge = Arc::new(LateFenceBridge {
            blocked: AtomicBool::new(true),
            commit_attempts: AtomicUsize::new(0),
        });

        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Abi-Profile: edge\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {}\r\nX-IMCodes-Node-Artifact-Version: 9.9.9\r\nConnection: close\r\n\r\n",
                    payload.len(),
                    sha,
                    payload.len(),
                    expected_name
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&payload).await;
            }
        });

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(fake_exe.clone()),
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_atom".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
        };
        let coord = UpgradeCoordinator::new(cfg, Arc::new(Mutex::new(cred)), bridge.clone());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "9.9.9" }),
                out_tx,
                shutdown_tx,
                auth_rx,
            )
            .await;

        let msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["type"], "daemon.upgrade_blocked");
        assert_eq!(msg["reason"], "session_busy");
        assert_eq!(bridge.commit_attempts.load(Ordering::Acquire), 1);
        assert!(!*shutdown_rx.borrow());
        assert_eq!(fs::read(&fake_exe).unwrap(), b"old-exe");

        let _ = fs::remove_dir_all(&dir);
    }
}
