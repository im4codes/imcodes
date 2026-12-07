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
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::Duration;
use uuid::Uuid;

pub const DEFAULT_HEALTH_VERIFY_TIMEOUT_MS: u64 = 20_000;
pub const DEFAULT_VERSION_PROBE_TIMEOUT_MS: u64 = 5_000;
#[allow(dead_code)]
pub const WINDOWS_HEALTH_VERIFY_TIMEOUT_MS: u64 = 90_000;
#[allow(dead_code)]
pub const MACOS_LAUNCHD_HEALTH_VERIFY_TIMEOUT_MS: u64 = 90_000;
#[allow(dead_code)]
pub const WINDOWS_WATCHDOG_TASK: &str = "imcodes-node-watchdog";
#[allow(dead_code)]
pub const MACOS_WATCHDOG_LABEL: &str = "cc.imcodes.node.watchdog";
pub const EXTERNAL_REDIRECT_HEADER: &str = "x-imcodes-external-artifact-redirect";
pub const EXTERNAL_REDIRECT_OPT_IN: &str = "1";
pub const MAX_EXTERNAL_REDIRECTS: usize = 5;
const ORIGIN_TRANSIENT_RETRY_DELAYS_MS: &[u64] = &[1_000, 3_000];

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
    #[serde(default)]
    pub acknowledged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_id: Option<String>,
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

/// Matches `DAEMON_UPGRADE_TARGET_VERSION_RE` from `shared/daemon-upgrade.ts`:
/// `/^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/`.
pub fn is_valid_target_version_for_wire(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "latest" {
        return false;
    }
    let (core, pre) = match trimmed.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (trimmed, None),
    };
    let core_parts: Vec<&str> = core.split('.').collect();
    if !(2..=4).contains(&core_parts.len()) {
        return false;
    }
    if core_parts
        .iter()
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if let Some(prerelease) = pre {
        let pre_parts: Vec<&str> = prerelease.split('.').collect();
        if pre_parts.is_empty()
            || pre_parts
                .iter()
                .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return false;
        }
    }
    true
}

/// Constructs a controlled-node `daemon.upgrade_blocked` message that strictly obeys
/// `validateControlledNodeUpgradeBlockedMessage` (`type`, `reason`, optional valid `targetVersion`).
pub fn build_upgrade_blocked_message(reason: &str, target_version: Option<&str>) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert(
        "type".to_string(),
        Value::String("daemon.upgrade_blocked".to_string()),
    );
    obj.insert("reason".to_string(), Value::String(reason.to_string()));
    if let Some(ver) = target_version.filter(|v| is_valid_target_version_for_wire(v)) {
        obj.insert("targetVersion".to_string(), Value::String(ver.to_string()));
    }
    Value::Object(obj)
}

pub fn manifest_path_for_executable(exe: &Path) -> PathBuf {
    PathBuf::from(format!("{}.manifest.json", exe.display()))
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffFailure {
    pub reason: String,
    pub rolled_back: bool,
    pub failure_id: String,
}

fn is_valid_upgrade_blocked_ack_disposition(disposition: Option<&str>) -> bool {
    matches!(disposition, Some("accepted" | "obsolete" | "superseded"))
}

fn backup_existing_executable(target_exe: &Path, backup_path: &Path) -> Result<(), String> {
    if backup_path.exists() {
        let _ = fs::remove_file(backup_path);
    }
    if target_exe.exists() {
        fs::rename(target_exe, backup_path).map_err(|e| format!("backup_current:{e}"))?;
    }
    Ok(())
}

fn restore_backup_binary(backup_path: &Path, target_exe: &Path) -> bool {
    let _ = fs::remove_file(target_exe);
    if !backup_path.exists() {
        return false;
    }
    if fs::rename(backup_path, target_exe).is_ok() {
        return target_exe.exists();
    }
    if let Ok(bytes) = fs::read(backup_path) {
        if atomic_write_bytes(target_exe, &bytes, true).is_ok() {
            let _ = fs::remove_file(backup_path);
            return target_exe.exists();
        }
    }
    false
}

fn probe_binary_version(
    target_exe: &Path,
    expected_version: &str,
    timeout_ms: u64,
) -> Result<(), String> {
    use std::io::Read;
    let mut child = {
        let mut last_spawn = None;
        for attempt in 0..4 {
            match std::process::Command::new(target_exe)
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
            {
                Ok(c) => {
                    last_spawn = Some(Ok(c));
                    break;
                }
                Err(e) if e.raw_os_error() == Some(26) && attempt < 3 => {
                    std::thread::sleep(Duration::from_millis(15));
                    last_spawn = Some(Err(e));
                }
                Err(e) => {
                    last_spawn = Some(Err(e));
                    break;
                }
            }
        }
        match last_spawn {
            Some(Ok(c)) => c,
            _ => return Err("version_probe_failed".to_string()),
        }
    };
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err("version_probe_failed".to_string());
                }
                let mut buf = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = stdout.read_to_string(&mut buf);
                }
                let ver = buf.trim();
                if ver == expected_version || expected_version == "latest" {
                    return Ok(());
                }
                return Err("version_probe_failed".to_string());
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("version_probe_timeout".to_string());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("version_probe_failed".to_string());
            }
        }
    }
}

fn persist_handoff_failure(
    upgrade_result_path: &Path,
    expected_version: &str,
    rolled_back: bool,
    reason: &str,
    result_lock: Option<&std::sync::Mutex<()>>,
) -> HandoffFailure {
    let _guard = result_lock.map(|m| m.lock().unwrap_or_else(|e| e.into_inner()));
    let failure_id = Uuid::new_v4().to_string();
    let _ = atomic_write_json(
        upgrade_result_path,
        &UpgradeResultRecord {
            version: expected_version.to_string(),
            ok: false,
            rolled_back,
            acknowledged: false,
            failure_id: Some(failure_id.clone()),
            reason: Some(reason.to_string()),
            updated_at: now_epoch_ms(),
        },
    );
    HandoffFailure {
        reason: reason.to_string(),
        rolled_back,
        failure_id,
    }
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
    replace_relaunch_and_verify_health_with_mode(
        target_exe,
        staged_bin,
        expected_version,
        health_lease_path,
        upgrade_result_path,
        spawn_args,
        health_timeout_ms,
        relaunch_backup_on_rollback,
        false,
        None,
        None,
        None,
        &exec_linux_systemd_handoff,
    )
    .map_err(|f| f.reason)
}

#[cfg(target_os = "linux")]
fn exec_linux_systemd_handoff(target_exe: &Path, spawn_args: &[&str]) -> String {
    use std::os::unix::process::CommandExt;
    let err = std::process::Command::new(target_exe)
        .args(spawn_args)
        .env_remove(crate::service::ENV_UPGRADE_PROBE)
        .stdin(Stdio::null())
        .exec();
    format!("systemd_exec_handoff:{err}")
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
fn exec_linux_systemd_handoff(_target_exe: &Path, _spawn_args: &[&str]) -> String {
    "systemd_exec_unsupported".to_string()
}

fn restore_manifest_snapshot(manifest_path: &Path, previous_bytes: Option<&[u8]>) {
    match previous_bytes {
        Some(bytes) => {
            let _ = atomic_write_bytes(manifest_path, bytes, false);
        }
        None => {
            let _ = fs::remove_file(manifest_path);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn replace_relaunch_and_verify_health_with_mode(
    target_exe: &Path,
    staged_bin: &Path,
    expected_version: &str,
    health_lease_path: &Path,
    upgrade_result_path: &Path,
    spawn_args: &[&str],
    health_timeout_ms: u64,
    relaunch_backup_on_rollback: bool,
    systemd_exec_handoff: bool,
    staging_dir_to_clean: Option<&Path>,
    manifest_to_write: Option<(&Path, &ArtifactManifest)>,
    result_lock: Option<&std::sync::Mutex<()>>,
    exec_fn: &dyn Fn(&Path, &[&str]) -> String,
) -> Result<(), HandoffFailure> {
    #[cfg(target_os = "linux")]
    if systemd_exec_handoff {
        crate::service::ensure_linux_systemd_kill_mode_process();
    }

    let backup_path = PathBuf::from(format!(
        "{}{}",
        target_exe.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    ));
    if let Err(err) = backup_existing_executable(target_exe, &backup_path) {
        if let Some(dir) = staging_dir_to_clean {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(persist_handoff_failure(
            upgrade_result_path,
            expected_version,
            false,
            &err,
            result_lock,
        ));
    }

    let rollback = |reason: &str| -> HandoffFailure {
        let actual_rolled_back = restore_backup_binary(&backup_path, target_exe);
        let recorded_reason = if actual_rolled_back {
            reason.to_string()
        } else {
            format!("{reason}:rollback_restore_failed")
        };
        let failure = persist_handoff_failure(
            upgrade_result_path,
            expected_version,
            actual_rolled_back,
            &recorded_reason,
            result_lock,
        );
        if let Some(dir) = staging_dir_to_clean {
            let _ = fs::remove_dir_all(dir);
        }
        if actual_rolled_back && target_exe.exists() {
            if systemd_exec_handoff {
                let _ = exec_fn(target_exe, spawn_args);
            } else if relaunch_backup_on_rollback {
                let _ = std::process::Command::new(target_exe)
                    .args(spawn_args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        }
        failure
    };

    if let Err(e) = fs::rename(staged_bin, target_exe) {
        let copy_res = fs::read(staged_bin)
            .map_err(|err| format!("read_staged:{err}"))
            .and_then(|bytes| atomic_write_bytes(target_exe, &bytes, true));
        if copy_res.is_err() {
            return Err(rollback(&format!("replace_failed:{e}")));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target_exe, fs::Permissions::from_mode(0o755));
    }

    if let Err(probe_err) = probe_binary_version(
        target_exe,
        expected_version,
        DEFAULT_VERSION_PROBE_TIMEOUT_MS,
    ) {
        return Err(rollback(&probe_err));
    }

    let pre_handoff_ms = now_epoch_ms();
    let mut cmd = std::process::Command::new(target_exe);
    cmd.args(spawn_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if systemd_exec_handoff {
        cmd.env(crate::service::ENV_UPGRADE_PROBE, "1")
            .env_remove("NOTIFY_SOCKET")
            .env_remove("WATCHDOG_USEC");
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return Err(rollback(&format!("spawn_replacement:{e}")));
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

    if systemd_exec_handoff {
        let _ = child.kill();
        let _ = child.wait();
    }

    if !healthy {
        if !systemd_exec_handoff {
            let _ = child.kill();
            let _ = child.wait();
        }
        return Err(rollback(fail_reason));
    }

    let previous_manifest = manifest_to_write
        .as_ref()
        .and_then(|(path, _)| fs::read(path).ok());
    if let Some((manifest_path, manifest)) = manifest_to_write {
        let _ = atomic_write_json(manifest_path, manifest);
    }

    {
        let _guard = result_lock.map(|m| m.lock().unwrap_or_else(|e| e.into_inner()));
        let _ = atomic_write_json(
            upgrade_result_path,
            &UpgradeResultRecord {
                version: expected_version.to_string(),
                ok: true,
                rolled_back: false,
                acknowledged: false,
                failure_id: None,
                reason: None,
                updated_at: now_epoch_ms(),
            },
        );
    }

    if systemd_exec_handoff {
        if let Some(dir) = staging_dir_to_clean {
            let _ = fs::remove_dir_all(dir);
        }
        let exec_err = exec_fn(target_exe, spawn_args);
        if let Some((manifest_path, _)) = manifest_to_write {
            restore_manifest_snapshot(manifest_path, previous_manifest.as_deref());
        }
        return Err(rollback(&exec_err));
    }

    Ok(())
}

#[allow(dead_code)]
pub fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[allow(dead_code)]
pub fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[allow(dead_code)]
fn escape_xml_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[allow(dead_code)]
pub fn encode_utf16_le_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + text.len() * 2);
    out.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

#[allow(dead_code)]
pub fn render_windows_upgrade_task_xml(script_path: &Path) -> String {
    let script_arg = format!(
        "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{}\"",
        script_path.display()
    );
    let ps_exe = r"%WINDIR%\System32\WindowsPowerShell\v1.0\powershell.exe";
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n\
<Task version=\"1.4\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n\
  <RegistrationInfo><Description>IM.codes controlled node one-shot upgrade</Description></RegistrationInfo>\r\n\
  <Principals><Principal id=\"System\"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>\r\n\
  <Settings>\r\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n\
    <AllowHardTerminate>false</AllowHardTerminate>\r\n\
    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n\
    <StartWhenAvailable>true</StartWhenAvailable>\r\n\
    <Enabled>true</Enabled>\r\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n\
  </Settings>\r\n\
  <Actions Context=\"System\"><Exec><Command>{ps_exe}</Command><Arguments>{}</Arguments></Exec></Actions>\r\n\
</Task>\r\n",
        escape_xml_text(&script_arg),
    )
}

#[allow(dead_code)]
pub struct WindowsUpgradeScriptInput<'a> {
    pub target_exe: &'a Path,
    pub staged_bin: &'a Path,
    pub manifest_path: &'a Path,
    pub staged_manifest_path: &'a Path,
    pub health_lease_path: &'a Path,
    pub liveness_lease_path: &'a Path,
    pub upgrade_result_path: &'a Path,
    pub staging_dir: &'a Path,
    pub credential_path: &'a Path,
    pub state_dir: &'a Path,
    pub target_version: &'a str,
    pub expected_sha256: &'a str,
    pub expected_signer_sha256: Option<&'a str>,
    pub task_name: &'a str,
    pub watchdog_task_name: &'a str,
    pub transient_task_name: &'a str,
    pub health_timeout_ms: u64,
    pub old_pid: u32,
}

#[allow(dead_code)]
pub fn render_windows_upgrade_script(input: &WindowsUpgradeScriptInput<'_>) -> String {
    let backup_exe = format!(
        "{}{}",
        input.target_exe.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    );
    let expected_signer = input.expected_signer_sha256.unwrap_or("");
    let lines = [
        "$ErrorActionPreference = 'Stop'".to_string(),
        "$utf8NoBom = [Text.UTF8Encoding]::new($false)".to_string(),
        "[Console]::InputEncoding = $utf8NoBom".to_string(),
        "[Console]::OutputEncoding = $utf8NoBom".to_string(),
        "$OutputEncoding = $utf8NoBom".to_string(),
        "Start-Sleep -Seconds 2".to_string(),
        format!("$dst = {}", ps_single_quote(&input.target_exe.to_string_lossy())),
        format!("$src = {}", ps_single_quote(&input.staged_bin.to_string_lossy())),
        format!("$backupDst = {}", ps_single_quote(&backup_exe)),
        format!("$dstManifest = {}", ps_single_quote(&input.manifest_path.to_string_lossy())),
        format!("$srcManifest = {}", ps_single_quote(&input.staged_manifest_path.to_string_lossy())),
        format!("$healthLease = {}", ps_single_quote(&input.health_lease_path.to_string_lossy())),
        format!("$livenessLease = {}", ps_single_quote(&input.liveness_lease_path.to_string_lossy())),
        format!("$upgradeResult = {}", ps_single_quote(&input.upgrade_result_path.to_string_lossy())),
        format!("$stagingDir = {}", ps_single_quote(&input.staging_dir.to_string_lossy())),
        format!("$credPath = {}", ps_single_quote(&input.credential_path.to_string_lossy())),
        format!("$stateDir = {}", ps_single_quote(&input.state_dir.to_string_lossy())),
        format!("$targetVersion = {}", ps_single_quote(input.target_version)),
        format!("$expectedSha256 = {}", ps_single_quote(&input.expected_sha256.to_ascii_lowercase())),
        format!("$expectedSigner = {}", ps_single_quote(&expected_signer.to_ascii_lowercase())),
        format!("$taskName = {}", ps_single_quote(input.task_name)),
        format!("$watchdogTaskName = {}", ps_single_quote(input.watchdog_task_name)),
        format!("$transientTaskName = {}", ps_single_quote(input.transient_task_name)),
        format!("$healthTimeoutMs = [int64]{}", input.health_timeout_ms),
        format!("$oldPid = [int]{}", input.old_pid),
        "$schtasksExe = Join-Path $env:WINDIR 'System32\\schtasks.exe'".to_string(),
        "$icaclsExe = Join-Path $env:WINDIR 'System32\\icacls.exe'".to_string(),
        "$useTask = $false".to_string(),
        "$watchdogPaused = $false".to_string(),
        "$mainBackedUp = $false".to_string(),
        "$standaloneChild = $null".to_string(),
        r#"function Write-UpgradeResultRecord { param([bool]$ok, [bool]$rolledBack, [string]$reason, [string]$failureId)
  $obj = [ordered]@{
    version = $targetVersion
    ok = $ok
    rolledBack = $rolledBack
    acknowledged = $false
    updatedAt = [int64][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }
  if ($failureId) { $obj.failureId = $failureId }
  if ($reason) {
    if ($reason.Length -gt 240) { $reason = $reason.Substring(0, 240) }
    $obj.reason = $reason
  }
  $json = $obj | ConvertTo-Json -Compress -Depth 4
  $tmp = "$upgradeResult.pending-$PID"
  try {
    [IO.File]::WriteAllText($tmp, $json, $utf8NoBom)
    Move-Item -Force -LiteralPath $tmp -Destination $upgradeResult
  } finally {
    Remove-Item -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
  }
}
function Invoke-WithIoRetry { param([scriptblock]$action, [int]$attempts = 8, [int]$delayMs = 250)
  for ($i = 1; $i -le $attempts; $i++) {
    try { return (& $action) }
    catch [IO.IOException], [UnauthorizedAccessException] {
      if ($i -ge $attempts) { throw }
      [GC]::Collect(); [GC]::WaitForPendingFinalizers()
      Start-Sleep -Milliseconds $delayMs
    }
  }
}
function Set-ExecutableAcl { param([string]$path)
  if (-not (Test-Path -LiteralPath $path)) { return }
  & $icaclsExe $path /reset /Q | Out-Null
  & $icaclsExe $path /grant:r '*S-1-5-18:F' /Q | Out-Null
  & $icaclsExe $path /grant:r '*S-1-5-32-544:F' /Q | Out-Null
  & $icaclsExe $path /grant:r '*S-1-5-11:RX' /Q | Out-Null
  & $icaclsExe $path /inheritance:r /Q | Out-Null
  & $icaclsExe $path /setowner '*S-1-5-18' /Q | Out-Null
}
function Get-ExactExeProcesses { param([string]$exePath)
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and [string]::Equals($_.Path, $exePath, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
  })
}
function Stop-ExactExeAndWait { param([string]$exePath, [int]$timeoutMs = 15000)
  $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $timeoutMs
  $graceUntil = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 3000
  do {
    $procs = Get-ExactExeProcesses $exePath
    if ($procs.Count -gt 0 -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $graceUntil) {
      foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    }
    try {
      if (Test-Path -LiteralPath $exePath -PathType Leaf) {
        $fs = [IO.File]::Open($exePath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $fs.Dispose()
      }
      if ((Get-ExactExeProcesses $exePath).Count -eq 0) { return }
    } catch [IO.IOException], [UnauthorizedAccessException] { }
    Start-Sleep -Milliseconds 250
  } while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline)
  throw 'controlled node executable remained locked after stop'
}
function Start-NodeProcess {
  if ($useTask) {
    & $schtasksExe /Run /TN $taskName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "schtasks run failed with exit $LASTEXITCODE" }
  } else {
    $script:standaloneChild = Start-Process -FilePath $dst -ArgumentList @('--headless', '--credential', $credPath, '--state-dir', $stateDir) -WindowStyle Hidden -PassThru
  }
}
function Wait-NodeHealthy { param([int64]$swapMs)
  $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $healthTimeoutMs
  while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {
    if (Test-Path -LiteralPath $healthLease -PathType Leaf) {
      try {
        $lease = Get-Content -LiteralPath $healthLease -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([int]$lease.version -eq 1 -and [int64]$lease.updatedAt -ge $swapMs -and [int]$lease.pid -gt 0) {
          $lp = Get-Process -Id ([int]$lease.pid) -ErrorAction SilentlyContinue
          $pathOk = $false
          if ($lp) {
            try { $pathOk = $lp.Path -and [string]::Equals($lp.Path, $dst, [StringComparison]::OrdinalIgnoreCase) } catch { $pathOk = $false }
            if (-not $pathOk -and $standaloneChild -and [int]$lp.Id -eq [int]$standaloneChild.Id) { $pathOk = $true }
          }
          if ($pathOk) {
            Start-Sleep -Seconds 2
            $lp2 = Get-Process -Id ([int]$lease.pid) -ErrorAction SilentlyContinue
            if ($lp2) { return $true }
            throw 'new_node_exited_during_stability_window'
          }
        }
      } catch { }
    }
    Start-Sleep -Milliseconds 250
  }
  return $false
}
try {
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw 'staged_binary_missing' }
  $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $src).Hash.ToLowerInvariant()
  if ($actualSha -cne $expectedSha256) { throw 'staged_sha256_mismatch' }
  if ($expectedSigner) {
    $sig = Get-AuthenticodeSignature -LiteralPath $src
    if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { throw 'staged_authenticode_invalid' }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $signerHash = [BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
    if ($signerHash -cne $expectedSigner) { throw 'staged_signer_mismatch' }
  }
  $probeOut = (& $src --version 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or ($targetVersion -ne 'latest' -and $probeOut -cne $targetVersion)) {
    throw "version_probe_failed:$probeOut"
  }
  try { & $schtasksExe /Query /TN $taskName *> $null; if ($LASTEXITCODE -eq 0) { $useTask = $true } } catch { }
  if ($useTask) {
    try {
      & $schtasksExe /Query /TN $watchdogTaskName *> $null
      if ($LASTEXITCODE -eq 0) {
        & $schtasksExe /Change /TN $watchdogTaskName /DISABLE *> $null
        & $schtasksExe /End /TN $watchdogTaskName *> $null
        $watchdogPaused = $true
      }
    } catch { }
    & $schtasksExe /End /TN $taskName *> $null
  } elseif ($oldPid -gt 0) {
    $oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($oldProc) {
      $matchOld = $false
      try { $matchOld = $oldProc.Path -and [string]::Equals($oldProc.Path, $dst, [StringComparison]::OrdinalIgnoreCase) } catch { }
      if ($matchOld) { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue }
    }
  }
  Stop-ExactExeAndWait $dst 15000
  if (Test-Path -LiteralPath $backupDst) { Invoke-WithIoRetry { Remove-Item -Force -LiteralPath $backupDst } }
  if (Test-Path -LiteralPath $dst -PathType Leaf) {
    Invoke-WithIoRetry { Move-Item -Force -LiteralPath $dst -Destination $backupDst }
    $mainBackedUp = $true
  }
  Invoke-WithIoRetry { Move-Item -Force -LiteralPath $src -Destination $dst }
  Set-ExecutableAcl $dst
  Remove-Item -Force -LiteralPath $healthLease,$livenessLease -ErrorAction SilentlyContinue
  $swapMs = [int64][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Start-NodeProcess
  if (-not (Wait-NodeHealthy $swapMs)) { throw 'health_lease_timeout' }
  $tmpManifest = "$dstManifest.pending-$PID"
  try {
    Copy-Item -Force -LiteralPath $srcManifest -Destination $tmpManifest
    Move-Item -Force -LiteralPath $tmpManifest -Destination $dstManifest
  } finally { Remove-Item -Force -LiteralPath $tmpManifest -ErrorAction SilentlyContinue }
  Write-UpgradeResultRecord $true $false '' ''
  Remove-Item -Force -LiteralPath $backupDst -ErrorAction SilentlyContinue
} catch {
  $errMsg = [string]$_.Exception.Message
  $rolledBack = $false
  try {
    if ($useTask) { & $schtasksExe /End /TN $taskName *> $null }
    elseif ($standaloneChild) { Stop-Process -Id $standaloneChild.Id -Force -ErrorAction SilentlyContinue }
    Stop-ExactExeAndWait $dst 15000
    if ($mainBackedUp -and (Test-Path -LiteralPath $backupDst -PathType Leaf)) {
      if (Test-Path -LiteralPath $dst) { Invoke-WithIoRetry { Remove-Item -Force -LiteralPath $dst } }
      Invoke-WithIoRetry { Move-Item -Force -LiteralPath $backupDst -Destination $dst }
      Set-ExecutableAcl $dst
      $rolledBack = Test-Path -LiteralPath $dst -PathType Leaf
      if ($rolledBack) { Start-NodeProcess }
    }
  } catch {
    $errMsg = "$errMsg; rollback: $($_.Exception.Message)"
  }
  Write-UpgradeResultRecord $false $rolledBack $errMsg ([guid]::NewGuid().ToString())
} finally {
  if ($watchdogPaused) {
    try { & $schtasksExe /Change /TN $watchdogTaskName /ENABLE *> $null } catch { }
  }
  try { & $schtasksExe /Delete /TN $transientTaskName /F *> $null } catch { }
  if (Test-Path -LiteralPath $stagingDir) {
    try { Remove-Item -Recurse -Force -LiteralPath $stagingDir -ErrorAction SilentlyContinue } catch { }
  }
}"#
        .to_string(),
    ];
    lines.join("\r\n") + "\r\n"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosLaunchdContext {
    pub domain: String,
    pub label: String,
    pub plist_path: PathBuf,
    pub watchdog_label: Option<String>,
    pub watchdog_plist_path: Option<PathBuf>,
    pub current_pid: u32,
}

#[allow(dead_code)]
pub fn parse_launchctl_print_pid(output: &str) -> Option<u32> {
    for raw_line in output.lines() {
        let trimmed = raw_line.trim();
        if let Some(rest) = trimmed.strip_prefix("pid = ") {
            if let Ok(pid) = rest.trim().parse::<u32>() {
                if pid > 0 {
                    return Some(pid);
                }
            }
        }
    }
    None
}

#[allow(dead_code)]
pub fn detect_macos_launchd_context_with(
    current_pid: u32,
    is_root: bool,
    uid: u32,
    home_dir: Option<&Path>,
    plist_exists: &dyn Fn(&Path) -> bool,
    run_launchctl_print: &dyn Fn(&str) -> Option<String>,
) -> Option<MacosLaunchdContext> {
    if current_pid == 0 {
        return None;
    }
    let system_plist = PathBuf::from(format!(
        "/Library/LaunchDaemons/{}.plist",
        crate::config::SERVICE_MACOS_LABEL
    ));
    let watchdog_plist = PathBuf::from(format!("/Library/LaunchDaemons/{MACOS_WATCHDOG_LABEL}.plist"));
    let mut candidates = vec![(
        "system".to_string(),
        crate::config::SERVICE_MACOS_LABEL.to_string(),
        system_plist,
        Some(MACOS_WATCHDOG_LABEL.to_string()),
        Some(watchdog_plist),
    )];
    if !is_root {
        if let Some(home) = home_dir {
            candidates.push((
                format!("gui/{uid}"),
                crate::config::SERVICE_MACOS_LABEL.to_string(),
                home.join("Library")
                    .join("LaunchAgents")
                    .join(format!("{}.plist", crate::config::SERVICE_MACOS_LABEL)),
                None,
                None,
            ));
        }
    }
    for (domain, label, plist_path, wd_label, wd_plist) in candidates {
        if !plist_exists(&plist_path) {
            continue;
        }
        let target = format!("{domain}/{label}");
        if let Some(out) = run_launchctl_print(&target) {
            if parse_launchctl_print_pid(&out) == Some(current_pid) {
                let wd_active_plist = wd_plist.filter(|p| plist_exists(p));
                let wd_active_label = if wd_active_plist.is_some() {
                    wd_label
                } else {
                    None
                };
                return Some(MacosLaunchdContext {
                    domain,
                    label,
                    plist_path,
                    watchdog_label: wd_active_label,
                    watchdog_plist_path: wd_active_plist,
                    current_pid,
                });
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn detect_macos_launchd_context() -> Option<MacosLaunchdContext> {
    let uid = unsafe { libc::geteuid() } as u32;
    let is_root = uid == 0;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    detect_macos_launchd_context_with(
        std::process::id(),
        is_root,
        uid,
        home.as_deref(),
        &|p| p.is_file(),
        &|target| {
            let out = std::process::Command::new("/bin/launchctl")
                .args(["print", target])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            Some(String::from_utf8_lossy(&out.stdout).into_owned())
        },
    )
}

#[allow(dead_code)]
pub fn render_macos_upgrader_plist(label: &str, script_path: &Path, log_path: &Path) -> String {
    let label_xml = escape_xml_text(label);
    let script_xml = escape_xml_text(&script_path.display().to_string());
    let log_xml = escape_xml_text(&log_path.display().to_string());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key><string>{label_xml}</string>\n\
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>{script_xml}</string></array>\n\
  <key>RunAtLoad</key><true/>\n\
  <key>KeepAlive</key><false/>\n\
  <key>AbandonProcessGroup</key><true/>\n\
  <key>StandardOutPath</key><string>{log_xml}</string>\n\
  <key>StandardErrorPath</key><string>{log_xml}</string>\n\
</dict>\n\
</plist>\n"
    )
}

#[allow(dead_code)]
pub struct MacosLaunchdUpgradeScriptInput<'a> {
    pub ctx: &'a MacosLaunchdContext,
    pub target_exe: &'a Path,
    pub staged_bin: &'a Path,
    pub manifest_path: &'a Path,
    pub staged_manifest_path: &'a Path,
    pub health_lease_path: &'a Path,
    pub liveness_lease_path: &'a Path,
    pub upgrade_result_path: &'a Path,
    pub staging_dir: &'a Path,
    pub helper_label: &'a str,
    pub helper_plist_path: Option<&'a Path>,
    pub target_version: &'a str,
    pub expected_sha256: &'a str,
    pub health_timeout_ms: u64,
}

#[allow(dead_code)]
pub fn render_macos_launchd_upgrade_script(input: &MacosLaunchdUpgradeScriptInput<'_>) -> String {
    let backup_exe = format!(
        "{}{}",
        input.target_exe.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    );
    let wd_label = input.ctx.watchdog_label.as_deref().unwrap_or("");
    let wd_plist = input
        .ctx
        .watchdog_plist_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let helper_plist = input
        .helper_plist_path
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let lines = [
        "#!/bin/sh".to_string(),
        "set +e".to_string(),
        format!("IMCODES_DST={}", sh_single_quote(&input.target_exe.to_string_lossy())),
        format!("IMCODES_SRC={}", sh_single_quote(&input.staged_bin.to_string_lossy())),
        format!("IMCODES_BACKUP={}", sh_single_quote(&backup_exe)),
        format!("IMCODES_MANIFEST={}", sh_single_quote(&input.manifest_path.to_string_lossy())),
        format!("IMCODES_SRC_MANIFEST={}", sh_single_quote(&input.staged_manifest_path.to_string_lossy())),
        format!("IMCODES_LEASE={}", sh_single_quote(&input.health_lease_path.to_string_lossy())),
        format!("IMCODES_LIVENESS={}", sh_single_quote(&input.liveness_lease_path.to_string_lossy())),
        format!("IMCODES_RESULT={}", sh_single_quote(&input.upgrade_result_path.to_string_lossy())),
        format!("IMCODES_STAGE={}", sh_single_quote(&input.staging_dir.to_string_lossy())),
        format!("IMCODES_DOMAIN={}", sh_single_quote(&input.ctx.domain)),
        format!("IMCODES_LABEL={}", sh_single_quote(&input.ctx.label)),
        format!("IMCODES_PLIST={}", sh_single_quote(&input.ctx.plist_path.to_string_lossy())),
        format!("IMCODES_WD_LABEL={}", sh_single_quote(wd_label)),
        format!("IMCODES_WD_PLIST={}", sh_single_quote(&wd_plist)),
        format!("IMCODES_HELPER_LABEL={}", sh_single_quote(input.helper_label)),
        format!("IMCODES_HELPER_PLIST={}", sh_single_quote(&helper_plist)),
        format!("IMCODES_VER={}", sh_single_quote(input.target_version)),
        format!("IMCODES_SHA={}", sh_single_quote(&input.expected_sha256.to_ascii_lowercase())),
        format!("IMCODES_OLD_PID={}", input.ctx.current_pid),
        format!("IMCODES_TIMEOUT_MS={}", input.health_timeout_ms),
        "IMCODES_WD_PAUSED=0".to_string(),
        "IMCODES_BACKED_UP=0".to_string(),
        r#"imcodes_wall_ms() { echo $(( $(date +%s) * 1000 )); }
imcodes_json_str() { printf '%s' "$1" | tr -d '\000-\037"\\' | cut -c1-240; }
imcodes_write_result() {
  # $1 ok (true|false)  $2 rolledBack (true|false)  $3 reason  $4 failureId
  now=$(imcodes_wall_ms)
  tmp="$IMCODES_RESULT.pending-$$"
  (
    umask 077
    printf '{"version":"%s","ok":%s,"rolledBack":%s,"acknowledged":false,"updatedAt":%s' \
      "$(imcodes_json_str "$IMCODES_VER")" "$1" "$2" "$now"
    if [ -n "$4" ]; then printf ',"failureId":"%s"' "$(imcodes_json_str "$4")"; fi
    if [ -n "$3" ]; then printf ',"reason":"%s"' "$(imcodes_json_str "$3")"; fi
    printf '}'
  ) > "$tmp" 2>/dev/null && mv -f "$tmp" "$IMCODES_RESULT" 2>/dev/null
  rc=$?
  [ "$rc" = "0" ] || rm -f "$tmp" 2>/dev/null
  return "$rc"
}
imcodes_sha256() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }
imcodes_launchd_pid() {
  launchctl print "$IMCODES_DOMAIN/$IMCODES_LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*/\1/p' | head -n 1
}
imcodes_wait_pid_exit() {
  # $1 pid
  case "$1" in ''|*[!0-9]*|0) return 0;; esac
  tries=0
  while [ "$tries" -lt 20 ]; do
    kill -0 "$1" 2>/dev/null || return 0
    sleep 0.5
    tries=$(( tries + 1 ))
  done
  kill -TERM "$1" 2>/dev/null || true
  sleep 1
  kill -0 "$1" 2>/dev/null && kill -KILL "$1" 2>/dev/null || true
  sleep 0.5
  return 0
}
imcodes_verify_staged() {
  [ -f "$IMCODES_SRC" ] || { echo "staged_binary_missing"; return 1; }
  if [ -n "$IMCODES_SHA" ] && [ "$(imcodes_sha256 "$IMCODES_SRC")" != "$IMCODES_SHA" ]; then
    echo "staged_sha256_mismatch"; return 1
  fi
  chmod 755 "$IMCODES_SRC" 2>/dev/null || true
  if file -b "$IMCODES_SRC" 2>/dev/null | grep -q 'Mach-O'; then
    codesign --verify --strict "$IMCODES_SRC" >/dev/null 2>&1 || { echo "codesign_verify_failed"; return 1; }
  fi
  ver=$("$IMCODES_SRC" --version 2>/dev/null | tr -d '\r\n')
  [ $? -eq 0 ] || { echo "version_probe_failed"; return 1; }
  if [ "$IMCODES_VER" != "latest" ] && [ "$ver" != "$IMCODES_VER" ]; then
    echo "version_probe_mismatch"; return 1
  fi
  return 0
}
imcodes_cleanup() {
  if [ "$IMCODES_WD_PAUSED" = "1" ] && [ -n "$IMCODES_WD_PLIST" ] && [ -f "$IMCODES_WD_PLIST" ]; then
    launchctl bootstrap "$IMCODES_DOMAIN" "$IMCODES_WD_PLIST" 2>/dev/null || true
  fi
  if [ -n "$IMCODES_HELPER_PLIST" ]; then
    rm -f -- "$IMCODES_HELPER_PLIST" 2>/dev/null || true
  fi
  rm -rf -- "$IMCODES_STAGE" 2>/dev/null || true
  if [ -n "$IMCODES_HELPER_LABEL" ]; then
    (sleep 1; launchctl bootout "$IMCODES_DOMAIN/$IMCODES_HELPER_LABEL" >/dev/null 2>&1 || true) &
  fi
}
imcodes_rollback() {
  # $1 reason
  launchctl bootout "$IMCODES_DOMAIN/$IMCODES_LABEL" 2>/dev/null || true
  cur_pid=$(imcodes_launchd_pid)
  imcodes_wait_pid_exit "$cur_pid"
  rolled="false"
  if [ "$IMCODES_BACKED_UP" = "1" ] && [ -f "$IMCODES_BACKUP" ]; then
    (ln -f "$IMCODES_BACKUP" "$IMCODES_DST.rollback" 2>/dev/null || cp -p "$IMCODES_BACKUP" "$IMCODES_DST.rollback") && \
      mv -f "$IMCODES_DST.rollback" "$IMCODES_DST" && rolled="true"
  fi
  if [ "$rolled" = "true" ]; then
    launchctl bootstrap "$IMCODES_DOMAIN" "$IMCODES_PLIST" 2>/dev/null || true
    launchctl kickstart -k "$IMCODES_DOMAIN/$IMCODES_LABEL" 2>/dev/null || true
  fi
  fid="rb-$(date +%s)-$$"
  imcodes_write_result false "$rolled" "$1" "$fid" || true
  imcodes_cleanup
  return 1
}

sleep 1
preflight_err=$(imcodes_verify_staged)
if [ $? -ne 0 ]; then
  fid="pf-$(date +%s)-$$"
  imcodes_write_result false false "$preflight_err" "$fid" || true
  imcodes_cleanup
  exit 1
fi

if [ -n "$IMCODES_WD_LABEL" ]; then
  if launchctl bootout "$IMCODES_DOMAIN/$IMCODES_WD_LABEL" 2>/dev/null; then
    IMCODES_WD_PAUSED=1
  fi
fi
launchctl bootout "$IMCODES_DOMAIN/$IMCODES_LABEL" 2>/dev/null || true
imcodes_wait_pid_exit "$IMCODES_OLD_PID"

if [ -f "$IMCODES_DST" ]; then
  rm -f -- "$IMCODES_BACKUP" 2>/dev/null || true
  (ln -f "$IMCODES_DST" "$IMCODES_BACKUP" 2>/dev/null || cp -p "$IMCODES_DST" "$IMCODES_BACKUP") || {
    imcodes_rollback "backup_failed"; exit 1
  }
  IMCODES_BACKED_UP=1
fi

pending="$IMCODES_DST.pending-$$"
cp -f "$IMCODES_SRC" "$pending" && chmod 755 "$pending" || {
  rm -f -- "$pending" 2>/dev/null || true
  imcodes_rollback "stage_copy_failed"; exit 1
}
if file -b "$pending" 2>/dev/null | grep -q 'Mach-O'; then
  codesign --verify --strict "$pending" >/dev/null 2>&1 || {
    rm -f -- "$pending" 2>/dev/null || true
    imcodes_rollback "pending_codesign_failed"; exit 1
  }
fi
mv -f "$pending" "$IMCODES_DST" || {
  rm -f -- "$pending" 2>/dev/null || true
  imcodes_rollback "atomic_swap_failed"; exit 1
}

rm -f -- "$IMCODES_LEASE" "$IMCODES_LIVENESS" 2>/dev/null || true
started_ms=$(imcodes_wall_ms)
launchctl bootstrap "$IMCODES_DOMAIN" "$IMCODES_PLIST" || {
  imcodes_rollback "launchctl_bootstrap_failed"; exit 1
}
launchctl kickstart -k "$IMCODES_DOMAIN/$IMCODES_LABEL" || {
  imcodes_rollback "launchctl_kickstart_failed"; exit 1
}

elapsed_ms=0
healthy=0
while [ "$elapsed_ms" -lt "$IMCODES_TIMEOUT_MS" ]; do
  new_pid=$(imcodes_launchd_pid)
  if [ -n "$new_pid" ] && kill -0 "$new_pid" 2>/dev/null && [ -f "$IMCODES_LEASE" ]; then
    lease_pid=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    lease_at=$(sed -n 's/.*"updatedAt":\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    lease_ver=$(sed -n 's/.*"version":\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    if [ "$lease_ver" = "1" ] && [ "$lease_pid" = "$new_pid" ] && [ -n "$lease_at" ] && [ "$lease_at" -ge "$started_ms" ]; then
      sleep 2
      if kill -0 "$new_pid" 2>/dev/null; then
        healthy=1
        break
      fi
      imcodes_rollback "new_node_exited_during_stability_window"
      exit 1
    fi
  fi
  sleep 0.25
  elapsed_ms=$(( elapsed_ms + 250 ))
done

if [ "$healthy" != "1" ]; then
  imcodes_rollback "health_lease_timeout"
  exit 1
fi

if [ -f "$IMCODES_SRC_MANIFEST" ]; then
  tmp_man="$IMCODES_MANIFEST.pending-$$"
  cp -f "$IMCODES_SRC_MANIFEST" "$tmp_man" && mv -f "$tmp_man" "$IMCODES_MANIFEST" || rm -f -- "$tmp_man" 2>/dev/null || true
fi
imcodes_write_result true false "" "" || true
rm -f -- "$IMCODES_BACKUP" 2>/dev/null || true
imcodes_cleanup
exit 0"#
            .to_string(),
    ];
    lines.join("\n") + "\n"
}

#[cfg(target_os = "windows")]
fn launch_windows_self_upgrade(
    cfg: &EdgeConfig,
    current_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
    expected_signer_sha256: Option<&str>,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let staged_manifest_path = staging_dir.join("manifest.json");
    atomic_write_json(&staged_manifest_path, manifest)?;

    let short_id = Uuid::new_v4().simple().to_string();
    let transient_task_name = format!("imcodes-node-upgrader-{}", &short_id[..12]);
    let script_path = staging_dir.join("upgrade.ps1");
    let health_lease_path = cfg.health_lease_path();
    let liveness_lease_path = cfg.liveness_lease_path();
    let upgrade_result_path = cfg.upgrade_result_path();
    let ps_script = render_windows_upgrade_script(&WindowsUpgradeScriptInput {
        target_exe: current_exe,
        staged_bin,
        manifest_path,
        staged_manifest_path: &staged_manifest_path,
        health_lease_path: &health_lease_path,
        liveness_lease_path: &liveness_lease_path,
        upgrade_result_path: &upgrade_result_path,
        staging_dir,
        credential_path: &cfg.credential_path,
        state_dir: &cfg.state_dir,
        target_version,
        expected_sha256,
        expected_signer_sha256,
        task_name: crate::config::SERVICE_WINDOWS_TASK,
        watchdog_task_name: WINDOWS_WATCHDOG_TASK,
        transient_task_name: &transient_task_name,
        health_timeout_ms: WINDOWS_HEALTH_VERIFY_TIMEOUT_MS,
        old_pid: std::process::id(),
    });
    let mut ps_bytes = vec![0xEF, 0xBB, 0xBF];
    ps_bytes.extend_from_slice(ps_script.as_bytes());
    atomic_write_bytes(&script_path, &ps_bytes, false)?;

    let win_dir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_string());
    let schtasks_exe = PathBuf::from(&win_dir).join("System32").join("schtasks.exe");
    let powershell_exe = PathBuf::from(&win_dir)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");

    let task_exists = cfg.binary_path.is_none()
        && std::process::Command::new(&schtasks_exe)
            .args(["/Query", "/TN", crate::config::SERVICE_WINDOWS_TASK])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());

    if task_exists {
        let task_xml_path = staging_dir.join("upgrade-task.xml");
        let xml = render_windows_upgrade_task_xml(&script_path);
        atomic_write_bytes(&task_xml_path, &encode_utf16_le_bom(&xml), false)?;
        let create_out = std::process::Command::new(&schtasks_exe)
            .args([
                "/Create",
                "/TN",
                &transient_task_name,
                "/XML",
                &task_xml_path.to_string_lossy(),
                "/F",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("schtasks_create:{e}"))?;
        if !create_out.status.success() {
            return Err(format!(
                "schtasks_create_failed:{}",
                String::from_utf8_lossy(&create_out.stderr).trim()
            ));
        }
        let run_out = std::process::Command::new(&schtasks_exe)
            .args(["/Run", "/TN", &transient_task_name])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("schtasks_run:{e}"))?;
        if !run_out.status.success() {
            let _ = std::process::Command::new(&schtasks_exe)
                .args(["/Delete", "/TN", &transient_task_name, "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            return Err(format!(
                "schtasks_run_failed:{}",
                String::from_utf8_lossy(&run_out.stderr).trim()
            ));
        }
        return Ok(());
    }

    std::process::Command::new(&powershell_exe)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script_path.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("windows_upgrader_spawn:{e}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_macos_launchd_upgrade(
    ctx: &MacosLaunchdContext,
    cfg: &EdgeConfig,
    current_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;

    let staged_manifest_path = staging_dir.join("manifest.json");
    atomic_write_json(&staged_manifest_path, manifest)?;

    let short_id = Uuid::new_v4().simple().to_string();
    let helper_label = format!("{}.upgrader.{}", ctx.label, &short_id[..12]);
    let helper_plist_path = cfg.state_dir.join(format!("{helper_label}.plist"));
    let script_path = staging_dir.join("upgrade.sh");
    let log_path = cfg.state_dir.join("edge-upgrade.log");
    let health_lease_path = cfg.health_lease_path();
    let liveness_lease_path = cfg.liveness_lease_path();
    let upgrade_result_path = cfg.upgrade_result_path();

    let script = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
        ctx,
        target_exe: current_exe,
        staged_bin,
        manifest_path,
        staged_manifest_path: &staged_manifest_path,
        health_lease_path: &health_lease_path,
        liveness_lease_path: &liveness_lease_path,
        upgrade_result_path: &upgrade_result_path,
        staging_dir,
        helper_label: &helper_label,
        helper_plist_path: Some(&helper_plist_path),
        target_version,
        expected_sha256,
        health_timeout_ms: MACOS_LAUNCHD_HEALTH_VERIFY_TIMEOUT_MS,
    });
    atomic_write_bytes(&script_path, script.as_bytes(), true)?;
    let plist_body = render_macos_upgrader_plist(&helper_label, &script_path, &log_path);
    atomic_write_bytes(&helper_plist_path, plist_body.as_bytes(), false)?;

    let boot_ok = std::process::Command::new("/bin/launchctl")
        .args(["bootstrap", &ctx.domain, &helper_plist_path.to_string_lossy()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if boot_ok {
        let _ = std::process::Command::new("/bin/launchctl")
            .args(["kickstart", "-k", &format!("{}/{}", ctx.domain, helper_label)])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        return Ok(());
    }

    let _ = fs::remove_file(&helper_plist_path);
    // Fallback: detached session outside caller's wait tree
    let fallback_script = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
        ctx,
        target_exe: current_exe,
        staged_bin,
        manifest_path,
        staged_manifest_path: &staged_manifest_path,
        health_lease_path: &health_lease_path,
        liveness_lease_path: &liveness_lease_path,
        upgrade_result_path: &upgrade_result_path,
        staging_dir,
        helper_label: "",
        helper_plist_path: None,
        target_version,
        expected_sha256,
        health_timeout_ms: MACOS_LAUNCHD_HEALTH_VERIFY_TIMEOUT_MS,
    });
    atomic_write_bytes(&script_path, fallback_script.as_bytes(), true)?;
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg(&script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            let _ = libc::setsid();
            Ok(())
        });
    }
    cmd.spawn()
        .map_err(|e| format!("macos_upgrader_spawn:{e}"))?;
    Ok(())
}

enum ExecuteUpgradeError {
    SessionRevoked,
    Blocked {
        target_version: String,
        reason: String,
        rolled_back: bool,
        persisted_failure_id: Option<String>,
    },
}

enum RedirectAttemptOutcome {
    Success((NodeArtifactHeaders, Vec<u8>)),
    ExternalFallback(String),
    Fatal {
        reason: String,
        parsed_version: Option<String>,
    },
    SessionRevoked,
}

fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}

fn build_artifact_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|e| format!("http_client:{e}"))
}

async fn sleep_or_auth_revoked(delay: Duration, auth_rx: &mut watch::Receiver<bool>) -> bool {
    if !*auth_rx.borrow() {
        return false;
    }
    tokio::select! {
        _ = wait_auth_revoked(auth_rx) => false,
        _ = tokio::time::sleep(delay) => *auth_rx.borrow(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_external_redirect_target(
    client: &reqwest::Client,
    origin_url: &str,
    initial_location: &str,
    hdrs: &NodeArtifactHeaders,
    os: &str,
    allow_insecure_http_for_test: bool,
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<Vec<u8>, String> {
    let base = url::Url::parse(origin_url).map_err(|_| "invalid_origin_url".to_string())?;
    let mut current_url = base
        .join(initial_location)
        .map_err(|_| "invalid_redirect_url".to_string())?;

    for hop in 0..MAX_EXTERNAL_REDIRECTS {
        if !*auth_rx.borrow() {
            return Err("session_revoked".to_string());
        }
        let scheme_ok = current_url.scheme() == "https"
            || (allow_insecure_http_for_test && current_url.scheme() == "http");
        if !scheme_ok {
            return Err("insecure_external_redirect_scheme".to_string());
        }

        // Send external CDN requests strictly without auth/server headers.
        let dl_resp = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => return Err("session_revoked".to_string()),
            r = client.get(current_url.as_str()).send() => {
                r.map_err(|e| format!("external_artifact_fetch:{e}"))?
            }
        };

        let status = dl_resp.status();
        if status.is_redirection() {
            if hop + 1 >= MAX_EXTERNAL_REDIRECTS {
                return Err("external_artifact_too_many_redirects".to_string());
            }
            let next_loc = dl_resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "missing_redirect_location".to_string())?;
            current_url = current_url
                .join(&next_loc)
                .map_err(|_| "invalid_redirect_url".to_string())?;
            continue;
        }

        if !status.is_success() {
            return Err(format!("external_artifact_http_{}", status.as_u16()));
        }

        let bytes = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => return Err("session_revoked".to_string()),
            b = dl_resp.bytes() => b.map_err(|e| format!("external_artifact_read:{e}"))?,
        };
        let bytes_vec = bytes.to_vec();
        verify_downloaded_artifact_bytes(hdrs, &bytes_vec, os, None)?;
        return Ok(bytes_vec);
    }

    Err("external_artifact_too_many_redirects".to_string())
}

#[allow(clippy::too_many_arguments)]
async fn fetch_origin_attempt_with_retries(
    client: &reqwest::Client,
    artifact_url: &str,
    cred: &ControlledNodeCredential,
    os: &str,
    arch: &str,
    expected_file: &str,
    target_version: &str,
    allow_external_redirect: bool,
    allow_insecure_http_for_test: bool,
    retry_delays_ms: &[u64],
    auth_rx: &mut watch::Receiver<bool>,
) -> RedirectAttemptOutcome {
    let max_attempts = retry_delays_ms.len() + 1;
    let mut last_parsed_version: Option<String> = None;

    for attempt in 0..max_attempts {
        if !*auth_rx.borrow() {
            return RedirectAttemptOutcome::SessionRevoked;
        }

        let mut req = client
            .get(artifact_url)
            .bearer_auth(&cred.token)
            .header("X-Server-Id", &cred.server_id)
            .header("x-imcodes-node-runtime-arch", arch);
        if allow_external_redirect {
            req = req.header(EXTERNAL_REDIRECT_HEADER, EXTERNAL_REDIRECT_OPT_IN);
        }

        let resp = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => return RedirectAttemptOutcome::SessionRevoked,
            r = req.send() => match r {
                Ok(resp) => resp,
                Err(e) => {
                    let msg = format!("artifact_fetch:{e}");
                    if attempt < retry_delays_ms.len() {
                        if !sleep_or_auth_revoked(
                            Duration::from_millis(retry_delays_ms[attempt]),
                            auth_rx,
                        ).await {
                            return RedirectAttemptOutcome::SessionRevoked;
                        }
                        continue;
                    }
                    return RedirectAttemptOutcome::Fatal {
                        reason: msg,
                        parsed_version: last_parsed_version,
                    };
                }
            }
        };

        let status = resp.status();
        // Check HTTP status before validating artifact metadata headers so 404/5xx errors
        // report `artifact_http_<status>` instead of `missing_artifact_abi_profile`.
        if !status.is_success() && !status.is_redirection() {
            let reason = format!("artifact_http_{}", status.as_u16());
            if is_retryable_http_status(status) && attempt < retry_delays_ms.len() {
                if !sleep_or_auth_revoked(
                    Duration::from_millis(retry_delays_ms[attempt]),
                    auth_rx,
                )
                .await
                {
                    return RedirectAttemptOutcome::SessionRevoked;
                }
                continue;
            }
            return RedirectAttemptOutcome::Fatal {
                reason,
                parsed_version: last_parsed_version,
            };
        }

        let hdrs = match parse_and_validate_artifact_headers(
            resp.headers(),
            os,
            expected_file,
            Some(target_version),
        ) {
            Ok(h) => {
                last_parsed_version = Some(h.version.clone());
                h
            }
            Err(e) => {
                return RedirectAttemptOutcome::Fatal {
                    reason: e,
                    parsed_version: last_parsed_version,
                };
            }
        };

        if status.is_redirection() {
            let Some(location) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            else {
                return RedirectAttemptOutcome::ExternalFallback(
                    "missing_redirect_location".to_string(),
                );
            };
            match fetch_external_redirect_target(
                client,
                artifact_url,
                &location,
                &hdrs,
                os,
                allow_insecure_http_for_test,
                auth_rx,
            )
            .await
            {
                Ok(bytes) => return RedirectAttemptOutcome::Success((hdrs, bytes)),
                Err(e) if e == "session_revoked" => {
                    return RedirectAttemptOutcome::SessionRevoked;
                }
                Err(e) => return RedirectAttemptOutcome::ExternalFallback(e),
            }
        }

        let body_res = tokio::select! {
            _ = wait_auth_revoked(auth_rx) => return RedirectAttemptOutcome::SessionRevoked,
            b = resp.bytes() => b,
        };
        match body_res {
            Ok(bytes) => return RedirectAttemptOutcome::Success((hdrs, bytes.to_vec())),
            Err(e) => {
                let reason = format!("artifact_read:{e}");
                if attempt < retry_delays_ms.len() {
                    if !sleep_or_auth_revoked(
                        Duration::from_millis(retry_delays_ms[attempt]),
                        auth_rx,
                    )
                    .await
                    {
                        return RedirectAttemptOutcome::SessionRevoked;
                    }
                    continue;
                }
                return RedirectAttemptOutcome::Fatal {
                    reason,
                    parsed_version: last_parsed_version,
                };
            }
        }
    }

    RedirectAttemptOutcome::Fatal {
        reason: "artifact_fetch:exhausted".to_string(),
        parsed_version: last_parsed_version,
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_verified_artifact(
    client: &reqwest::Client,
    artifact_url: &str,
    cred: &ControlledNodeCredential,
    os: &str,
    arch: &str,
    expected_file: &str,
    target_version: &str,
    allow_insecure_http_for_test: bool,
    retry_delays_ms: &[u64],
    auth_rx: &mut watch::Receiver<bool>,
) -> Result<(NodeArtifactHeaders, Vec<u8>), (String, Option<String>)> {
    match fetch_origin_attempt_with_retries(
        client,
        artifact_url,
        cred,
        os,
        arch,
        expected_file,
        target_version,
        true,
        allow_insecure_http_for_test,
        retry_delays_ms,
        auth_rx,
    )
    .await
    {
        RedirectAttemptOutcome::Success(ok) => Ok(ok),
        RedirectAttemptOutcome::SessionRevoked => Err(("session_revoked".to_string(), None)),
        RedirectAttemptOutcome::Fatal {
            reason,
            parsed_version,
        } => Err((reason, parsed_version)),
        RedirectAttemptOutcome::ExternalFallback(ext_err) => {
            eprintln!(
                "imcodes-edge: external artifact fetch failed ({ext_err}); falling back to direct origin stream"
            );
            match fetch_origin_attempt_with_retries(
                client,
                artifact_url,
                cred,
                os,
                arch,
                expected_file,
                target_version,
                false,
                allow_insecure_http_for_test,
                retry_delays_ms,
                auth_rx,
            )
            .await
            {
                RedirectAttemptOutcome::Success(ok) => Ok(ok),
                RedirectAttemptOutcome::SessionRevoked => {
                    Err(("session_revoked".to_string(), None))
                }
                RedirectAttemptOutcome::Fatal {
                    reason,
                    parsed_version,
                } => Err((reason, parsed_version)),
                RedirectAttemptOutcome::ExternalFallback(e) => Err((e, None)),
            }
        }
    }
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
    result_lock: Arc<std::sync::Mutex<()>>,
    ack_fifo: Arc<std::sync::Mutex<VecDeque<String>>>,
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
            result_lock: Arc::new(std::sync::Mutex::new(())),
            ack_fifo: Arc::new(std::sync::Mutex::new(VecDeque::new())),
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

        if self.bridge.is_upgrade_blocked() && !force {
            *self.deferred_target.lock().await = Some(target_version.clone());
            let _ = outbound_tx.send(build_upgrade_blocked_message(
                "session_busy",
                Some(&target_version),
            ));
            return;
        }

        self.start_upgrade(target_version, outbound_tx, shutdown_tx, auth_rx)
            .await;
    }

    pub fn replay_unacked_result_on_connect(
        &self,
        outbound_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let _guard = self.result_lock.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut fifo = self.ack_fifo.lock().unwrap_or_else(|e| e.into_inner());
            fifo.clear();
        }
        let path = self.cfg.upgrade_result_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return;
        };
        let mut record = match serde_json::from_str::<UpgradeResultRecord>(&raw) {
            Ok(r) => r,
            Err(_) => {
                // Handle TS controlled-node `last-upgrade-result.json` format
                // (`{ "schemaVersion": 1, "status": "success" | "in_progress" | ..., "targetVersion": ... }`).
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(ts_status) = val.get("status").and_then(|v| v.as_str()) {
                        if ts_status == "success" {
                            let _ = fs::remove_file(&path);
                        }
                    }
                }
                return;
            }
        };
        if record.ok || record.acknowledged {
            return;
        }
        if record.version == crate::DAEMON_VERSION {
            record.ok = true;
            record.acknowledged = true;
            record.reason = None;
            record.updated_at = now_epoch_ms();
            let _ = atomic_write_json(&path, &record);
            return;
        }
        let failure_id = match record.failure_id.clone() {
            Some(id) if !id.is_empty() => id,
            _ => {
                let id = Uuid::new_v4().to_string();
                record.failure_id = Some(id.clone());
                let _ = atomic_write_json(&path, &record);
                id
            }
        };
        let reason = record
            .reason
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("upgrade_failed");
        if outbound_tx
            .send(build_upgrade_blocked_message(reason, Some(&record.version)))
            .is_ok()
        {
            let mut fifo = self.ack_fifo.lock().unwrap_or_else(|e| e.into_inner());
            fifo.push_back(failure_id);
        }
    }

    pub fn mark_upgrade_blocked_acknowledged(&self, ack_msg: &Value) {
        let disposition = ack_msg.get("disposition").and_then(|v| v.as_str());
        if !is_valid_upgrade_blocked_ack_disposition(disposition) {
            return;
        }
        let _guard = self.result_lock.lock().unwrap_or_else(|e| e.into_inner());
        let expected_failure_id = {
            let mut fifo = self.ack_fifo.lock().unwrap_or_else(|e| e.into_inner());
            fifo.pop_front()
        };
        let Some(acked_id) = expected_failure_id else {
            return;
        };
        let path = self.cfg.upgrade_result_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return;
        };
        let mut record = match serde_json::from_str::<UpgradeResultRecord>(&raw) {
            Ok(r) => r,
            Err(_) => {
                // Handle TS controlled-node `last-upgrade-result.json` format
                // (`{ "schemaVersion": 1, "status": "success" | "in_progress" | ..., "targetVersion": ... }`).
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(ts_status) = val.get("status").and_then(|v| v.as_str()) {
                        if ts_status == "success" {
                            let _ = fs::remove_file(&path);
                        }
                    }
                }
                return;
            }
        };
        if !record.ok
            && !record.acknowledged
            && record.failure_id.as_deref() == Some(acked_id.as_str())
        {
            record.acknowledged = true;
            record.updated_at = now_epoch_ms();
            let _ = atomic_write_json(&path, &record);
        }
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
                    let _ = outbound_tx.send(build_upgrade_blocked_message(
                        "already_in_progress",
                        Some(&target_version),
                    ));
                }
                return;
            }
            *lock = true;
            let _ = self.in_flight_tx.send_replace(true);
        }

        let this = self.clone();
        tokio::spawn(async move {
            let auth_check = auth_rx.clone();
            let res = this
                .execute_upgrade(&target_version, &outbound_tx, &shutdown_tx, auth_rx)
                .await;
            match res {
                Ok(()) | Err(ExecuteUpgradeError::SessionRevoked) => {}
                Err(ExecuteUpgradeError::Blocked {
                    target_version: failed_version,
                    reason,
                    rolled_back,
                    persisted_failure_id,
                }) => {
                    let _guard = this.result_lock.lock().unwrap_or_else(|e| e.into_inner());
                    let failure_id = if let Some(fid) = persisted_failure_id {
                        fid
                    } else {
                        let fid = Uuid::new_v4().to_string();
                        let _ = atomic_write_json(
                            &this.cfg.upgrade_result_path(),
                            &UpgradeResultRecord {
                                version: failed_version.clone(),
                                ok: false,
                                rolled_back,
                                acknowledged: false,
                                failure_id: Some(fid.clone()),
                                reason: Some(reason.clone()),
                                updated_at: now_epoch_ms(),
                            },
                        );
                        fid
                    };
                    if *auth_check.borrow()
                        && outbound_tx
                            .send(build_upgrade_blocked_message(&reason, Some(&failed_version)))
                            .is_ok()
                    {
                        let mut fifo = this.ack_fifo.lock().unwrap_or_else(|e| e.into_inner());
                        fifo.push_back(failure_id);
                    }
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
    ) -> Result<(), ExecuteUpgradeError> {
        let block = |reason: String, ver: Option<&str>| ExecuteUpgradeError::Blocked {
            target_version: ver.unwrap_or(target_version).to_string(),
            reason,
            rolled_back: false,
            persisted_failure_id: None,
        };

        if !*auth_rx.borrow() {
            return Err(ExecuteUpgradeError::SessionRevoked);
        }

        let cred = self.cred.lock().await.clone();
        let origin = normalize_server_origin(&cred.server_url)
            .map_err(|e| block(e, None))?;
        let os = runtime_os();
        let arch = runtime_arch();
        let (expected_file, artifact_arch) = expected_edge_artifact(os, arch)
            .map_err(|e| block(e.to_string(), None))?;

        let client = build_artifact_http_client().map_err(|e| block(e, None))?;

        let artifact_url = format!(
            "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
            cred.server_id
        );
        let (hdrs, bytes) = download_verified_artifact(
            &client,
            &artifact_url,
            &cred,
            os,
            arch,
            expected_file,
            target_version,
            false,
            ORIGIN_TRANSIENT_RETRY_DELAYS_MS,
            &mut auth_rx,
        )
        .await
        .map_err(|(reason, parsed_ver)| {
            if reason == "session_revoked" {
                ExecuteUpgradeError::SessionRevoked
            } else {
                block(reason, parsed_ver.as_deref())
            }
        })?;
        let resolved_version = hdrs.version.clone();

        if !*auth_rx.borrow() {
            return Err(ExecuteUpgradeError::SessionRevoked);
        }

        let staging_dir = std::env::temp_dir().join(format!("imcodes-edge-upgrade-{}", Uuid::new_v4()));
        fs::create_dir_all(&staging_dir)
            .map_err(|e| block(format!("mkdir_stage:{e}"), Some(&resolved_version)))?;
        let staged_bin = staging_dir.join(expected_file);
        if let Err(e) = atomic_write_bytes(&staged_bin, &bytes, true) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(block(e, Some(&resolved_version)));
        }

        if let Err(e) = verify_downloaded_artifact_bytes(
            &hdrs,
            &bytes,
            os,
            if os == "win" { Some(&staged_bin) } else { None },
        ) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(block(e, Some(&resolved_version)));
        }

        let current_exe = self
            .cfg
            .binary_path
            .clone()
            .or_else(|| std::env::current_exe().ok())
            .ok_or_else(|| {
                let _ = fs::remove_dir_all(&staging_dir);
                block("missing_current_exe".to_string(), Some(&resolved_version))
            })?;

        if !*auth_rx.borrow() {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(ExecuteUpgradeError::SessionRevoked);
        }

        struct NodeUpgradeCommitGuard<'a>(&'a dyn RemoteDesktopBridge);
        impl Drop for NodeUpgradeCommitGuard<'_> {
            fn drop(&mut self) {
                self.0.end_node_upgrade_commit();
            }
        }

        if !self.bridge.try_begin_node_upgrade_commit() {
            let _ = fs::remove_dir_all(&staging_dir);
            *self.deferred_target.lock().await = Some(resolved_version.clone());
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(build_upgrade_blocked_message(
                    "session_busy",
                    Some(&resolved_version),
                ));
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

        // Close old WS loop and synchronously stop any warm/idle RD worker child
        // before spawning the replacement or handing off to the OS service manager.
        let _ = shutdown_tx.send(true);
        self.bridge.shutdown_for_upgrade().await;

        let target_ver = hdrs.version.clone();
        let target_ver_for_err = target_ver.clone();
        let manifest_path = manifest_path_for_executable(&current_exe);

        #[cfg(target_os = "windows")]
        {
            let cfg_clone = self.cfg.clone();
            let signer_sha = hdrs.authenticode_signer_sha256.clone();
            let sha_expected = hdrs.sha256.clone();
            let launch_res = tokio::task::spawn_blocking(move || {
                launch_windows_self_upgrade(
                    &cfg_clone,
                    &current_exe,
                    &staged_bin,
                    &staging_dir,
                    &manifest_path,
                    &manifest,
                    &target_ver,
                    &sha_expected,
                    signer_sha.as_deref(),
                )
                .map_err(|e| {
                    let _ = fs::remove_dir_all(&staging_dir);
                    e
                })
            })
            .await
            .map_err(|e| ExecuteUpgradeError::Blocked {
                target_version: target_ver_for_err.clone(),
                reason: format!("upgrade_join:{e}"),
                rolled_back: false,
                persisted_failure_id: None,
            })?;
            return launch_res.map_err(|reason| ExecuteUpgradeError::Blocked {
                target_version: target_ver_for_err,
                reason,
                rolled_back: false,
                persisted_failure_id: None,
            });
        }

        #[cfg(target_os = "macos")]
        if self.cfg.binary_path.is_none() {
            if let Some(ctx) = detect_macos_launchd_context() {
                let cfg_clone = self.cfg.clone();
                let sha_expected = hdrs.sha256.clone();
                let launch_res = tokio::task::spawn_blocking(move || {
                    launch_macos_launchd_upgrade(
                        &ctx,
                        &cfg_clone,
                        &current_exe,
                        &staged_bin,
                        &staging_dir,
                        &manifest_path,
                        &manifest,
                        &target_ver,
                        &sha_expected,
                    )
                    .map_err(|e| {
                        let _ = fs::remove_dir_all(&staging_dir);
                        e
                    })
                })
                .await
                .map_err(|e| ExecuteUpgradeError::Blocked {
                    target_version: target_ver_for_err.clone(),
                    reason: format!("upgrade_join:{e}"),
                    rolled_back: false,
                    persisted_failure_id: None,
                })?;
                return launch_res.map_err(|reason| ExecuteUpgradeError::Blocked {
                    target_version: target_ver_for_err,
                    reason,
                    rolled_back: false,
                    persisted_failure_id: None,
                });
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            let cred_arg = self.cfg.credential_path.to_string_lossy().to_string();
            let state_arg = self.cfg.state_dir.to_string_lossy().to_string();
            let health_path = self.cfg.health_lease_path();
            let res_path = self.cfg.upgrade_result_path();
            let systemd_exec_handoff =
                self.cfg.binary_path.is_none() && crate::service::is_running_under_linux_systemd();
            let spawn_args_owned = [
                "--headless".to_string(),
                "--credential".to_string(),
                cred_arg,
                "--state-dir".to_string(),
                state_arg,
            ];

            let result_lock = self.result_lock.clone();
            let handle_res = tokio::task::spawn_blocking(move || {
                let refs: Vec<&str> = spawn_args_owned.iter().map(|s| s.as_str()).collect();
                let res = replace_relaunch_and_verify_health_with_mode(
                    &current_exe,
                    &staged_bin,
                    &target_ver,
                    &health_path,
                    &res_path,
                    &refs,
                    DEFAULT_HEALTH_VERIFY_TIMEOUT_MS,
                    true,
                    systemd_exec_handoff,
                    Some(&staging_dir),
                    Some((&manifest_path, &manifest)),
                    Some(&result_lock),
                    &exec_linux_systemd_handoff,
                );
                let _ = fs::remove_dir_all(&staging_dir);
                res
            })
            .await
            .map_err(|e| ExecuteUpgradeError::Blocked {
                target_version: target_ver_for_err.clone(),
                reason: format!("upgrade_join:{e}"),
                rolled_back: false,
                persisted_failure_id: None,
            })?;
            handle_res.map_err(|failure| ExecuteUpgradeError::Blocked {
                target_version: target_ver_for_err,
                reason: failure.reason,
                rolled_back: failure.rolled_back,
                persisted_failure_id: Some(failure.failure_id),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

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

    #[test]
    fn unknown_os_fails_closed_on_expected_edge_artifact() {
        assert_eq!(expected_edge_artifact("solaris", "sparc"), Err("unsupported_platform"));
        assert_eq!(expected_edge_artifact("win", "x64"), Ok(("imcodes-edge.exe", "x64")));
        assert_eq!(expected_edge_artifact("mac", "arm64"), Ok(("imcodes-edge-macos", "universal")));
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

    struct AllowUpgradeBridge;
    impl RemoteDesktopBridge for AllowUpgradeBridge {}

    async fn spawn_http_mock_server<F, Fut>(
        handler: F,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>)
    where
        F: Fn(String, std::collections::HashMap<String, String>) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Vec<u8>> + Send + 'static,
    {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let handler = handler.clone();
                tokio::spawn(async move {
                    let (read_half, mut write_half) = stream.into_split();
                    let mut reader = BufReader::new(read_half);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).await.is_err() {
                        return;
                    }
                    let mut headers = std::collections::HashMap::new();
                    loop {
                        let mut line = String::new();
                        match reader.read_line(&mut line).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    break;
                                }
                                if let Some((k, v)) = trimmed.split_once(':') {
                                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                                }
                            }
                        }
                    }
                    let resp = handler(req_line, headers).await;
                    let _ = write_half.write_all(&resp).await;
                    let _ = write_half.shutdown().await;
                });
            }
        });
        (addr, handle)
    }

    fn http_artifact_headers_block(
        os: &str,
        file_name: &str,
        version: &str,
        payload: &[u8],
    ) -> String {
        let sha = sha256_hex(payload);
        let mut s = format!(
            "x-imcodes-node-artifact-abi-profile: {ABI_PROFILE_EDGE}\r\n\
             x-imcodes-node-artifact-sha256: {sha}\r\n\
             x-imcodes-node-artifact-filename: {file_name}\r\n\
             x-imcodes-node-artifact-size-bytes: {}\r\n\
             x-imcodes-node-artifact-version: {version}\r\n",
            payload.len()
        );
        if os == "win" {
            s.push_str(&format!(
                "x-imcodes-node-artifact-authenticode-signer-sha256: {sha}\r\n"
            ));
        }
        s
    }

    fn make_test_edge_config(dir: &Path, exe: Option<PathBuf>) -> EdgeConfig {
        EdgeConfig {
            credential_path: dir.join("credential.json"),
            state_dir: dir.to_path_buf(),
            binary_path: exe,
            log_level: "info".into(),
            headless: true,
        }
    }

    fn make_test_cred(server_url: String) -> ControlledNodeCredential {
        ControlledNodeCredential {
            version: 2,
            server_id: "srv_test".into(),
            server_url,
            node_id: Some("1234567890".into()),
            token: "tok_secret".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
        }
    }

    #[test]
    fn manifest_path_preserves_dots_and_upgrade_blocked_wire_schema_is_strict() {
        assert_eq!(
            manifest_path_for_executable(Path::new("/usr/local/bin/imcodes-edge-v2026.12.linux")),
            PathBuf::from("/usr/local/bin/imcodes-edge-v2026.12.linux.manifest.json")
        );

        let latest_msg = build_upgrade_blocked_message("artifact_http_502", Some("latest"));
        assert_eq!(latest_msg["type"], "daemon.upgrade_blocked");
        assert_eq!(latest_msg["reason"], "artifact_http_502");
        assert!(latest_msg.get("targetVersion").is_none());

        let concrete_msg = build_upgrade_blocked_message("version_probe_failed", Some("2026.12.8346-dev.7376"));
        assert_eq!(concrete_msg["targetVersion"], "2026.12.8346-dev.7376");
        assert_eq!(concrete_msg.as_object().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn download_checks_non_2xx_status_before_artifact_headers() {
        let (addr, handle) = spawn_http_mock_server(|_req, _hdrs| async {
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found".to_vec()
        })
        .await;
        let client = build_artifact_http_client().unwrap();
        let cred = make_test_cred(format!("http://{addr}"));
        let (_tx, mut auth_rx) = watch::channel(true);
        let err = download_verified_artifact(
            &client,
            &format!("http://{addr}/api/enroll/v2/node-artifact"),
            &cred,
            "linux",
            "x64",
            "imcodes-edge-linux",
            "latest",
            true,
            &[1, 1],
            &mut auth_rx,
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, "artifact_http_404");
        handle.abort();
    }

    #[tokio::test]
    async fn download_follows_external_redirect_without_auth_headers_and_falls_back_on_cdn_failure() {
        use std::sync::atomic::Ordering;
        let payload = b"clean-edge-artifact-binary";
        let payload_len = payload.len();
        let hdrs_block = http_artifact_headers_block("linux", "imcodes-edge-linux", "2026.12.9001", payload);

        // Scenario 1: 302 redirect to CDN succeeds without auth headers
        let origin_saw_redirect_opt_in = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cdn_received_auth = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag_opt = origin_saw_redirect_opt_in.clone();
        let flag_auth = cdn_received_auth.clone();
        let hdrs_clone = hdrs_block.clone();
        let (cdn_addr, cdn_handle) = spawn_http_mock_server(move |_req, hdrs| {
            let flag_auth = flag_auth.clone();
            async move {
                if hdrs.contains_key("authorization") || hdrs.contains_key("x-server-id") {
                    flag_auth.store(true, Ordering::Release);
                }
                let mut out = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {payload_len}\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
                out.extend_from_slice(payload);
                out
            }
        })
        .await;
        let (origin_addr, origin_handle) = spawn_http_mock_server(move |_req, hdrs| {
            let flag_opt = flag_opt.clone();
            let hdrs_clone = hdrs_clone.clone();
            async move {
                if hdrs.get(EXTERNAL_REDIRECT_HEADER).map(|s| s.as_str()) == Some("1")
                    && hdrs.contains_key("authorization")
                    && hdrs.contains_key("x-server-id")
                {
                    flag_opt.store(true, Ordering::Release);
                }
                format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/artifact\r\n{hdrs_clone}Content-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .into_bytes()
            }
        })
        .await;

        let client = build_artifact_http_client().unwrap();
        let cred = make_test_cred(format!("http://{origin_addr}"));
        let (_tx, mut auth_rx) = watch::channel(true);
        let (hdrs, bytes) = download_verified_artifact(
            &client,
            &format!("http://{origin_addr}/api/enroll/v2/node-artifact"),
            &cred,
            "linux",
            "x64",
            "imcodes-edge-linux",
            "latest",
            true,
            &[1, 1],
            &mut auth_rx,
        )
        .await
        .unwrap();
        assert_eq!(bytes, payload);
        assert_eq!(hdrs.version, "2026.12.9001");
        assert!(origin_saw_redirect_opt_in.load(Ordering::Acquire));
        assert!(!cdn_received_auth.load(Ordering::Acquire));
        cdn_handle.abort();
        origin_handle.abort();

        // Scenario 2: CDN returns corrupted bytes (sha256 mismatch) -> falls back once to direct origin stream
        let (bad_cdn_addr, bad_cdn_handle) = spawn_http_mock_server(|_req, _hdrs| async {
            b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ncorrupted".to_vec()
        })
        .await;
        let fallback_calls = Arc::new(AtomicUsize::new(0));
        let fb_calls = fallback_calls.clone();
        let (fb_origin_addr, fb_origin_handle) = spawn_http_mock_server(move |_req, hdrs| {
            let fb_calls = fb_calls.clone();
            let hdrs_block = hdrs_block.clone();
            async move {
                fb_calls.fetch_add(1, Ordering::AcqRel);
                if hdrs.get(EXTERNAL_REDIRECT_HEADER).map(|s| s.as_str()) == Some("1") {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{bad_cdn_addr}/bad\r\n{hdrs_block}Content-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .into_bytes()
                } else {
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\n{hdrs_block}Content-Length: {payload_len}\r\nConnection: close\r\n\r\n"
                    )
                    .into_bytes();
                    out.extend_from_slice(payload);
                    out
                }
            }
        })
        .await;

        let cred_fb = make_test_cred(format!("http://{fb_origin_addr}"));
        let (_hdrs2, bytes2) = download_verified_artifact(
            &client,
            &format!("http://{fb_origin_addr}/api/enroll/v2/node-artifact"),
            &cred_fb,
            "linux",
            "x64",
            "imcodes-edge-linux",
            "2026.12.9001",
            true,
            &[1, 1],
            &mut auth_rx,
        )
        .await
        .unwrap();
        assert_eq!(bytes2, payload);
        assert_eq!(fallback_calls.load(Ordering::Acquire), 2);
        bad_cdn_handle.abort();
        fb_origin_handle.abort();
    }

    #[tokio::test]
    async fn download_retries_transient_503_before_succeeding() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let payload = b"recovered-after-503";
        let payload_len = payload.len();
        let hdrs_block = http_artifact_headers_block("linux", "imcodes-edge-linux", "2026.12.9002", payload);
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let (addr, handle) = spawn_http_mock_server(move |_req, _hdrs| {
            let hits_srv = hits_srv.clone();
            let hdrs_block = hdrs_block.clone();
            async move {
                let n = hits_srv.fetch_add(1, Ordering::AcqRel);
                if n < 2 {
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbusy".to_vec()
                } else {
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\n{hdrs_block}Content-Length: {payload_len}\r\nConnection: close\r\n\r\n"
                    )
                    .into_bytes();
                    out.extend_from_slice(payload);
                    out
                }
            }
        })
        .await;
        let client = build_artifact_http_client().unwrap();
        let cred = make_test_cred(format!("http://{addr}"));
        let (_tx, mut auth_rx) = watch::channel(true);
        let (_hdrs, bytes) = download_verified_artifact(
            &client,
            &format!("http://{addr}/api/enroll/v2/node-artifact"),
            &cred,
            "linux",
            "x64",
            "imcodes-edge-linux",
            "2026.12.9002",
            true,
            &[1, 1],
            &mut auth_rx,
        )
        .await
        .unwrap();
        assert_eq!(bytes, payload);
        assert_eq!(hits.load(Ordering::Acquire), 3);
        handle.abort();
    }

    #[tokio::test]
    async fn live_download_failure_emits_upgrade_blocked_and_writes_result() {
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return;
        }
        let dir = std::env::temp_dir().join(format!("imcodes_dl_fail_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let (addr, handle) = spawn_http_mock_server(|_req, _hdrs| async {
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\nConnection: close\r\n\r\ngone".to_vec()
        })
        .await;
        let cfg = make_test_edge_config(&dir, Some(dir.join("edge-bin")));
        let cred = make_test_cred(format!("http://{addr}"));
        let bridge = Arc::new(AllowUpgradeBridge);
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), bridge);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "latest" }),
                out_tx,
                shutdown_tx,
                auth_rx,
            )
            .await;

        let msg = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["type"], "daemon.upgrade_blocked");
        assert_eq!(msg["reason"], "artifact_http_404");
        assert!(msg.get("targetVersion").is_none());

        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(!rec.ok);
        assert!(!rec.rolled_back);
        assert!(!rec.acknowledged);
        assert_eq!(rec.reason.as_deref(), Some("artifact_http_404"));
        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rollback_preserves_rolled_back_true_and_replays_once_until_ack() {
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return;
        }
        let dir = std::env::temp_dir().join(format!("imcodes_rb_ack_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-edge-linux");
        fs::write(&fake_exe, b"#!/bin/sh\necho old-backup\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&fake_exe, fs::Permissions::from_mode(0o755));
        }

        // Valid shell script payload whose `--version` outputs wrong version -> triggers rollback!
        let bad_payload = b"#!/bin/sh\necho 0.0.0-bad\n";
        let payload_len = bad_payload.len();
        let (expected_file, _) = expected_edge_artifact(runtime_os(), runtime_arch()).unwrap();
        let hdrs_block = http_artifact_headers_block(runtime_os(), expected_file, "9.9.9", bad_payload);
        let (addr, handle) = spawn_http_mock_server(move |_req, _hdrs| {
            let hdrs_block = hdrs_block.clone();
            async move {
                let mut out = format!(
                    "HTTP/1.1 200 OK\r\n{hdrs_block}Content-Length: {payload_len}\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
                out.extend_from_slice(bad_payload);
                out
            }
        })
        .await;

        let cfg = make_test_edge_config(&dir, Some(fake_exe.clone()));
        let cred = make_test_cred(format!("http://{addr}"));
        let bridge = Arc::new(AllowUpgradeBridge);
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), bridge);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "9.9.9" }),
                out_tx.clone(),
                shutdown_tx,
                auth_rx.clone(),
            )
            .await;

        // Wait until in_flight settles back to false
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while *coord.in_flight_rx.borrow() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!*coord.in_flight_rx.borrow());

        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(!rec.ok);
        assert!(rec.rolled_back, "rolled_back: true must be preserved after rollback");
        assert!(!rec.acknowledged);
        assert_eq!(rec.reason.as_deref(), Some("version_probe_failed"));

        // Drain upgrading message and simulate reconnect replay
        while out_rx.try_recv().is_ok() {}
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        let replayed = out_rx.try_recv().unwrap();
        assert_eq!(replayed["type"], "daemon.upgrade_blocked");
        assert_eq!(replayed["reason"], "version_probe_failed");
        assert_eq!(replayed["targetVersion"], "9.9.9");

        // ACK marks acknowledged=true so future reconnect does not replay again
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "accepted" }));
        let rec_acked: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(rec_acked.acknowledged);
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        assert!(out_rx.try_recv().is_err());

        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_failure_persists_rolled_back_false_and_keeps_original_file() {
        if cfg!(not(unix)) {
            return;
        }
        let dir = std::env::temp_dir().join(format!("imcodes_bk_fail_{}", Uuid::new_v4()));
        let bin_dir = dir.join("readonly_bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_exe = bin_dir.join("imcodes-edge-linux");
        let staged_bin = dir.join("staged");
        fs::write(&target_exe, b"original-exe").unwrap();
        fs::write(&staged_bin, b"new-exe").unwrap();

        let health_path = dir.join("health-lease.json");
        let res_path = dir.join("last-upgrade-result.json");

        // Pre-create backup path as a non-empty directory so removing/overwriting it fails cleanly even as root!
        let backup_dir = PathBuf::from(format!("{}.upgrade-old", target_exe.display()));
        fs::create_dir_all(backup_dir.join("nested")).unwrap();
        fs::write(backup_dir.join("nested/lock"), b"x").unwrap();

        let err = replace_relaunch_and_verify_health_with_mode(
            &target_exe,
            &staged_bin,
            "9.9.9",
            &health_path,
            &res_path,
            &[],
            500,
            false,
            false,
            None,
            None,
            None,
            &|_p, _a| "unused".into(),
        )
        .unwrap_err();
        assert!(!err.rolled_back, "backup failure did not replace or roll back");
        assert!(err.reason.starts_with("backup_current:"));
        assert_eq!(fs::read(&target_exe).unwrap(), b"original-exe");

        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(&res_path).unwrap()).unwrap();
        assert!(!rec.ok);
        assert!(!rec.rolled_back);
        assert!(!rec.acknowledged);
        assert!(rec.reason.as_deref().unwrap().starts_with("backup_current:"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rollback_restore_failure_persists_rolled_back_false() {
        let dir = std::env::temp_dir().join(format!("imcodes_rb_fail_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target_exe = dir.join("imcodes-edge-linux");
        let staged_bin = dir.join("staged");
        // No initial target_exe exists -> backup_path never exists -> restore_backup_binary returns false!
        fs::write(&staged_bin, b"#!/bin/sh\necho bad\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staged_bin, fs::Permissions::from_mode(0o755));
        }
        let health_path = dir.join("health-lease.json");
        let res_path = dir.join("last-upgrade-result.json");

        let err = replace_relaunch_and_verify_health_with_mode(
            &target_exe,
            &staged_bin,
            "9.9.9",
            &health_path,
            &res_path,
            &[],
            500,
            false,
            false,
            None,
            None,
            None,
            &|_p, _a| "unused".into(),
        )
        .unwrap_err();
        assert!(!err.rolled_back);
        assert!(err.reason.contains("rollback_restore_failed"));

        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(&res_path).unwrap()).unwrap();
        assert!(!rec.ok);
        assert!(!rec.rolled_back);
        assert!(rec.reason.as_deref().unwrap().contains("rollback_restore_failed"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_exec_handoff_failure_rolls_back_binary_manifest_and_result() {
        let dir = std::env::temp_dir().join(format!("imcodes_exec_rb_{}", Uuid::new_v4()));
        let stage_dir = dir.join("stage");
        fs::create_dir_all(&stage_dir).unwrap();
        let target_exe = dir.join("imcodes-edge-linux");
        let staged_bin = stage_dir.join("imcodes-edge-linux");
        let health_path = dir.join("health-lease.json");
        let res_path = dir.join("last-upgrade-result.json");
        let manifest_path = manifest_path_for_executable(&target_exe);
        let probe_env_file = dir.join("probe_env.txt");

        fs::write(&target_exe, b"#!/bin/sh\necho 1.0.0\n").unwrap();
        fs::write(&manifest_path, b"{\"old\":true}").unwrap();
        // Healthy replacement script: outputs 2.0.0 on --version, else writes health lease with its PID + captures env
        let new_script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 2.0.0; exit 0; fi\n\
             printf '%s|%s' \"$IMCODES_EDGE_UPGRADE_PROBE\" \"$NOTIFY_SOCKET\" > \"{}\"\n\
             printf '{{\"version\":1,\"pid\":%s,\"updatedAt\":%s}}' \"$$\" \"$(($(date +%s)*1000 + 2000))\" > \"{}\"\n\
             sleep 5\n",
            probe_env_file.display(),
            health_path.display()
        );
        fs::write(&staged_bin, new_script.as_bytes()).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target_exe, fs::Permissions::from_mode(0o755));
            let _ = fs::set_permissions(&staged_bin, fs::Permissions::from_mode(0o755));
        }

        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: "2.0.0".into(),
                source: None,
            },
            artifact: ArtifactMetadata {
                file_name: "imcodes-edge-linux".into(),
                os: "linux".into(),
                arch: "x64".into(),
                abi_profile: ABI_PROFILE_EDGE.into(),
                size: 10,
                sha256: "a".repeat(64),
                authenticode_signer_sha256: None,
            },
        };

        let exec_calls = std::sync::Mutex::new(Vec::<Vec<u8>>::new());
        let err = replace_relaunch_and_verify_health_with_mode(
            &target_exe,
            &staged_bin,
            "2.0.0",
            &health_path,
            &res_path,
            &["--headless"],
            5_000,
            true,
            true,
            Some(&stage_dir),
            Some((&manifest_path, &manifest)),
            None,
            &|exe, _args| {
                exec_calls.lock().unwrap().push(fs::read(exe).unwrap());
                "systemd_exec_handoff:EACCES".to_string()
            },
        )
        .unwrap_err();

        assert!(err.rolled_back);
        assert_eq!(err.reason, "systemd_exec_handoff:EACCES");
        // Verify probe child received IMCODES_EDGE_UPGRADE_PROBE=1 and no NOTIFY_SOCKET
        assert_eq!(fs::read_to_string(&probe_env_file).unwrap(), "1|");
        // Verify target binary and old manifest were rolled back faithfully
        assert_eq!(fs::read(&target_exe).unwrap(), b"#!/bin/sh\necho 1.0.0\n");
        assert_eq!(fs::read(&manifest_path).unwrap(), b"{\"old\":true}");
        // Second exec call attempted to re-exec the restored old binary
        let calls = exec_calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1], b"#!/bin/sh\necho 1.0.0\n");
        // Result file overwritten from ok:true to ok:false + rolledBack:true
        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(&res_path).unwrap()).unwrap();
        assert!(!rec.ok);
        assert!(rec.rolled_back);
        assert_eq!(rec.reason.as_deref(), Some("systemd_exec_handoff:EACCES"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_timeout_kills_hung_binary() {
        let dir = std::env::temp_dir().join(format!("imcodes_probe_to_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("hung-edge");
        fs::write(&exe, b"#!/bin/sh\nsleep 10\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&exe, fs::Permissions::from_mode(0o755));
        }
        let started = std::time::Instant::now();
        let err = probe_binary_version(&exe, "1.0.0", 150).unwrap_err();
        assert_eq!(err, "version_probe_timeout");
        assert!(started.elapsed() < Duration::from_secs(2));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn consecutive_failures_and_invalid_ack_dispositions_never_ack_newer_failure() {
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return;
        }
        let dir = std::env::temp_dir().join(format!("imcodes_ack_fifo_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let (addr, handle) = spawn_http_mock_server(move |_req, _hdrs| {
            let hits_srv = hits_srv.clone();
            async move {
                let n = hits_srv.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                if n == 0 {
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 1\r\nConnection: close\r\n\r\na".to_vec()
                } else {
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 1\r\nConnection: close\r\n\r\nb".to_vec()
                }
            }
        })
        .await;

        let cfg = make_test_edge_config(&dir, Some(dir.join("edge-bin")));
        let cred = make_test_cred(format!("http://{addr}"));
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), Arc::new(AllowUpgradeBridge));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Failure A (404) sent live on WS -> pushed to FIFO (fid_A), ACK delayed
        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "2.0.1" }),
                out_tx.clone(),
                shutdown_tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let msg_a = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg_a["reason"], "artifact_http_404");
        coord.wait_idle().await;

        // Failure B (403) sent live on SAME WS -> overwrites file with fid_B, pushes fid_B to FIFO
        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "2.0.2" }),
                out_tx.clone(),
                shutdown_tx,
                auth_rx.clone(),
            )
            .await;
        let msg_b = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg_b["reason"], "artifact_http_403");
        coord.wait_idle().await;

        // Unknown / empty disposition ACKs must NOT consume FIFO or clear B
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "" }));
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "bogus" }));
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack" }));
        let rec_still_unacked: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(!rec_still_unacked.acknowledged);
        assert_eq!(rec_still_unacked.reason.as_deref(), Some("artifact_http_403"));

        // Delayed ACK for A arrives: pops fid_A != fid_B -> MUST NOT mark B acknowledged!
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "accepted" }));
        let rec_after_a_ack: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(!rec_after_a_ack.acknowledged);
        assert_eq!(rec_after_a_ack.reason.as_deref(), Some("artifact_http_403"));

        // Reconnect replays B (clears old FIFO and sends B with fid_B), then valid ACK for B clears B
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        let replayed_b = out_rx.try_recv().unwrap();
        assert_eq!(replayed_b["reason"], "artifact_http_403");
        assert_eq!(replayed_b["targetVersion"], "2.0.2");

        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "accepted" }));
        let rec_done: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(rec_done.acknowledged);
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        assert!(out_rx.try_recv().is_err());

        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn handoff_write_respects_result_lock_so_older_ack_never_overwrites_newer_handoff_failure() {
        let dir = std::env::temp_dir().join(format!("imcodes_lock_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target_exe = dir.join("imcodes-edge-linux");
        let staged_bin = dir.join("staged-bad");
        fs::write(&target_exe, b"#!/bin/sh\necho 1.0.0\n").unwrap();
        fs::write(&staged_bin, b"#!/bin/sh\necho 0.0.0-bad\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target_exe, fs::Permissions::from_mode(0o755));
            let _ = fs::set_permissions(&staged_bin, fs::Permissions::from_mode(0o755));
        }
        let cfg = make_test_edge_config(&dir, Some(target_exe.clone()));
        let cred = make_test_cred("http://127.0.0.1:1".into());
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), Arc::new(AllowUpgradeBridge));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Seed Failure A (`fid_a`) and queue it in `ack_fifo` via replay
        atomic_write_json(
            &cfg.upgrade_result_path(),
            &UpgradeResultRecord {
                version: "2.0.1".into(),
                ok: false,
                rolled_back: false,
                acknowledged: false,
                failure_id: Some("fid_a".into()),
                reason: Some("artifact_http_404".into()),
                updated_at: now_epoch_ms(),
            },
        )
        .unwrap();
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        let _ = out_rx.try_recv().unwrap();

        // Hold `result_lock` cleanly to simulate A's ACK handler mid-critical-section while
        // handoff B starts on a background thread; probe runs without blocking, then B's persistence
        // must wait for A's critical section to release rather than racing and getting overwritten by A!
        let guard = coord.result_lock.lock().unwrap();
        let coord_bg = coord.clone();
        let res_path = cfg.upgrade_result_path();
        let health_path = cfg.health_lease_path();
        let handle = std::thread::spawn(move || {
            replace_relaunch_and_verify_health_with_mode(
                &target_exe,
                &staged_bin,
                "2.0.2",
                &health_path,
                &res_path,
                &[],
                500,
                false,
                false,
                None,
                None,
                Some(&coord_bg.result_lock),
                &|_p, _a| "unused".into(),
            )
            .unwrap_err()
        });

        // Simulate A's ACK finishing inside its held lock before releasing `guard`
        atomic_write_json(
            &cfg.upgrade_result_path(),
            &UpgradeResultRecord {
                version: "2.0.1".into(),
                ok: false,
                rolled_back: false,
                acknowledged: true,
                failure_id: Some("fid_a".into()),
                reason: Some("artifact_http_404".into()),
                updated_at: now_epoch_ms(),
            },
        )
        .unwrap();
        let _ = coord.ack_fifo.lock().unwrap().pop_front();
        drop(guard);

        let err_b = handle.join().unwrap();
        assert_eq!(err_b.reason, "version_probe_failed");
        assert!(err_b.rolled_back);

        // Even if another delayed ACK arrives now, `fid_b` must stay unacknowledged and replay cleanly!
        coord.mark_upgrade_blocked_acknowledged(&json!({ "type": "daemon.upgrade_blocked_ack", "disposition": "accepted" }));
        let rec: UpgradeResultRecord =
            serde_json::from_str(&fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert_eq!(rec.version, "2.0.2");
        assert_eq!(rec.failure_id.as_deref(), Some(err_b.failure_id.as_str()));
        assert!(!rec.acknowledged);

        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        let replayed = out_rx.try_recv().unwrap();
        assert_eq!(replayed["reason"], "version_probe_failed");
        assert_eq!(replayed["targetVersion"], "2.0.2");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ts_upgrade_result_formats_do_not_trigger_false_replay() {
        let dir = std::env::temp_dir().join(format!("imcodes_ts_res_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = make_test_edge_config(&dir, None);
        let cred = make_test_cred("https://im.example.com".into());
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), Arc::new(AllowUpgradeBridge));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Legacy TS success record uses { "schemaVersion": 1, "status": "success", ... }
        fs::write(
            cfg.upgrade_result_path(),
            r#"{"schemaVersion":1,"status":"success","targetVersion":"0.1.3","updatedAt":1700000000000}"#,
        )
        .unwrap();
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        assert!(out_rx.try_recv().is_err(), "TS success result must never emit daemon.upgrade_blocked");
        assert!(!cfg.upgrade_result_path().exists(), "TS success result should be cleaned up");

        // Legacy TS in_progress record must not emit false replay or be deleted mid-upgrade
        fs::write(
            cfg.upgrade_result_path(),
            r#"{"schemaVersion":1,"status":"in_progress","targetVersion":"0.1.4","updatedAt":1700000000000}"#,
        )
        .unwrap();
        coord.replay_unacked_result_on_connect(&out_tx, &auth_rx);
        assert!(out_rx.try_recv().is_err(), "TS in_progress result must not emit daemon.upgrade_blocked");
        assert!(cfg.upgrade_result_path().exists(), "TS in_progress result should stay intact");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_upgrade_script_and_task_xml_render_with_safe_quoting_and_rollback() {
        assert_eq!(ps_single_quote("C:\\Program Files\\IM's\\bin.exe"), "'C:\\Program Files\\IM''s\\bin.exe'");

        let script_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\upgrade & \"temp\"\\upgrade.ps1");
        let xml = render_windows_upgrade_task_xml(&script_path);
        assert!(xml.contains("powershell.exe"));
        assert!(xml.contains("upgrade &amp; &quot;temp&quot;\\upgrade.ps1"));
        assert!(xml.contains("<UserId>S-1-5-18</UserId>"));

        let utf16 = encode_utf16_le_bom(&xml);
        assert_eq!(&utf16[..2], &[0xFF, 0xFE]);

        let target_exe = PathBuf::from("C:\\Program Files (x86)\\IM's\\imcodes-node.exe");
        let staged_bin = PathBuf::from("C:\\ProgramData\\imcodes-node\\staging\\imcodes-edge.exe");
        let manifest_path = PathBuf::from("C:\\Program Files (x86)\\IM's\\imcodes-edge.manifest.json");
        let staged_manifest_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\staging\\imcodes-edge.manifest.json");
        let health_lease_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\health-lease.json");
        let liveness_lease_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\liveness-lease.json");
        let upgrade_result_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\last-upgrade-result.json");
        let staging_dir = PathBuf::from("C:\\ProgramData\\imcodes-node\\staging");
        let credential_path = PathBuf::from("C:\\ProgramData\\imcodes-node\\node-credential.json");
        let state_dir = PathBuf::from("C:\\ProgramData\\imcodes-node");

        let ps = render_windows_upgrade_script(&WindowsUpgradeScriptInput {
            target_exe: &target_exe,
            staged_bin: &staged_bin,
            manifest_path: &manifest_path,
            staged_manifest_path: &staged_manifest_path,
            health_lease_path: &health_lease_path,
            liveness_lease_path: &liveness_lease_path,
            upgrade_result_path: &upgrade_result_path,
            staging_dir: &staging_dir,
            credential_path: &credential_path,
            state_dir: &state_dir,
            target_version: "0.2.0",
            expected_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            expected_signer_sha256: Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"),
            task_name: "imcodes-node",
            watchdog_task_name: "imcodes-node-watchdog",
            transient_task_name: "imcodes-node-upgrade-test",
            health_timeout_ms: 90_000,
            old_pid: 4242,
        });

        assert!(ps.contains("'C:\\Program Files (x86)\\IM''s\\imcodes-node.exe'"));
        assert!(ps.contains("Get-AuthenticodeSignature"));
        assert!(ps.contains("icacls"));
        assert!(ps.contains("health-lease.json"));
        assert!(ps.contains("last-upgrade-result.json"));
        assert!(ps.contains("Move-Item -Force -LiteralPath $backupDst -Destination $dst"));
        assert!(ps.contains("imcodes-node-watchdog"));
        assert!(ps.contains("Start-Process -FilePath $dst"));
        assert!(ps.contains("/Delete /TN $transientTaskName"));
    }

    #[test]
    fn macos_launchd_detection_and_script_generation_with_mocked_runner_and_paths_with_spaces() {
        assert_eq!(parse_launchctl_print_pid("system/cc.imcodes.node = {\n\tpid = 4812\n}\n"), Some(4812));
        assert_eq!(parse_launchctl_print_pid("state = waiting\n"), None);

        let system_plist = PathBuf::from(format!("/Library/LaunchDaemons/{}.plist", crate::config::SERVICE_MACOS_LABEL));
        let wd_plist = PathBuf::from("/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist");
        let detected = detect_macos_launchd_context_with(
            4812,
            true,
            0,
            None,
            &|p| p == system_plist || p == wd_plist,
            &|target| {
                if target == "system/cc.imcodes.node" {
                    Some("pid = 4812\n".to_string())
                } else {
                    None
                }
            },
        )
        .expect("system LaunchDaemon context should be detected");
        assert_eq!(detected.domain, "system");
        assert_eq!(detected.label, "cc.imcodes.node");
        assert_eq!(detected.watchdog_label.as_deref(), Some("cc.imcodes.node.watchdog"));

        let mismatch = detect_macos_launchd_context_with(
            9999,
            true,
            0,
            None,
            &|p| p == system_plist,
            &|_target| Some("pid = 4812\n".to_string()),
        );
        assert!(mismatch.is_none(), "PID mismatch must fall back to standalone mode");

        let plist_xml = render_macos_upgrader_plist(
            "cc.imcodes.node.upgrade.123",
            Path::new("/Library/Application Support/imcodes-node/upgrade.sh"),
            Path::new("/Library/Application Support/imcodes-node/upgrade.log"),
        );
        assert!(plist_xml.contains("<key>AbandonProcessGroup</key>"));
        assert!(plist_xml.contains("<true/>"));

        let sh = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
            ctx: &detected,
            target_exe: Path::new("/Library/Application Support/imcodes-node/imcodes-node-macos"),
            staged_bin: Path::new("/Library/Application Support/imcodes-node/staging/imcodes-edge-macos"),
            manifest_path: Path::new("/Library/Application Support/imcodes-node/imcodes-edge.manifest.json"),
            staged_manifest_path: Path::new("/Library/Application Support/imcodes-node/staging/imcodes-edge.manifest.json"),
            health_lease_path: Path::new("/Library/Application Support/imcodes-node/health-lease.json"),
            liveness_lease_path: Path::new("/Library/Application Support/imcodes-node/liveness-lease.json"),
            upgrade_result_path: Path::new("/Library/Application Support/imcodes-node/last-upgrade-result.json"),
            staging_dir: Path::new("/Library/Application Support/imcodes-node/staging"),
            helper_label: "cc.imcodes.node.upgrade.123",
            helper_plist_path: Some(Path::new("/tmp/cc.imcodes.node.upgrade.123.plist")),
            target_version: "0.2.0",
            expected_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            health_timeout_ms: 90_000,
        });

        assert!(sh.contains("'/Library/Application Support/imcodes-node/imcodes-node-macos'"));
        assert!(sh.contains("codesign --verify --strict"));
        assert!(sh.contains("launchctl bootout"));
        assert!(sh.contains("launchctl bootstrap"));
        assert!(sh.contains("launchctl kickstart -k"));
        assert!(sh.contains("health-lease.json"));
        assert!(sh.contains("imcodes_rollback"));
        assert!(sh.contains("cc.imcodes.node.watchdog"));
    }
}
