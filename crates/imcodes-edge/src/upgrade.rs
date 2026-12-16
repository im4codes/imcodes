use crate::config::{
    macos_app_bundle_root_for_executable, macos_node_app_bundle_executable,
    macos_node_app_config, now_epoch_ms, runtime_arch,
    runtime_os, ABI_PROFILE_EDGE, CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX, EdgeConfig,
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
const POST_UPGRADE_HARD_EXIT_TIMEOUT: Duration = Duration::from_secs(3);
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
            "arm64" | "aarch64" => Ok(("imcodes-edge-linux-arm64", "arm64")),
            "armv7" | "arm" => Ok(("imcodes-edge-linux-armv7", "armv7")),
            "x64" | "x86_64" => Ok(("imcodes-edge-linux", "x64")),
            _ => Err("unsupported_platform"),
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
    if let Some(bundle_root) = macos_app_bundle_root_for_executable(exe) {
        if let Some(parent) = bundle_root.parent() {
            return parent.join(format!(
                "{}.manifest.json",
                macos_node_app_config().executable_name
            ));
        }
    }
    PathBuf::from(format!("{}.manifest.json", exe.display()))
}

fn is_superseded_upgrade_backup_name(file_name: &str) -> bool {
    file_name.contains(CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX)
}

fn base_executable_name_for_cleanup(exe: &Path) -> Option<String> {
    let name = exe.file_name()?.to_string_lossy();
    let trimmed = name.strip_suffix(" (deleted)").unwrap_or(&name);
    let base = match trimmed.find(CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX) {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    };
    if base.is_empty() {
        None
    } else {
        Some(base.to_string())
    }
}

fn is_stale_deleted_upgrade_artifact_name(file_name: &str, base_exe_name: &str) -> bool {
    let prefix = format!("{base_exe_name}{CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX}");
    file_name.starts_with(&prefix) && file_name.contains(" (deleted)")
}

/// Removes stale `<exe>.upgrade-old (deleted)*` artifacts left by unexited legacy daemons
/// while preserving any legitimate `<exe>.upgrade-old` rollback backup intact.
pub fn cleanup_stale_deleted_upgrade_artifacts(exe: &Path) -> usize {
    let Some(parent) = exe.parent() else {
        return 0;
    };
    let Some(base_name) = base_executable_name_for_cleanup(exe) else {
        return 0;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if is_stale_deleted_upgrade_artifact_name(&name_str, &base_name)
            && fs::remove_file(entry.path()).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// Normalizes a raw `current_exe` path for self-upgrade and refuses already-superseded
/// `.upgrade-old` binaries or nested/path `" (deleted)"` markers so self-upgrade can never
/// materialize `*.upgrade-old (deleted)*` files on disk.
pub fn resolve_safe_upgrade_target_exe(raw_exe: &Path) -> Result<PathBuf, &'static str> {
    let file_name = raw_exe.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if is_superseded_upgrade_backup_name(file_name) {
        return Err("superseded_upgrade_old_binary");
    }
    let raw_str = raw_exe.to_string_lossy();
    let normalized = if let Some(stripped) = raw_str.strip_suffix(" (deleted)") {
        PathBuf::from(stripped)
    } else {
        raw_exe.to_path_buf()
    };
    let norm_str = normalized.to_string_lossy();
    let norm_name = normalized
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if norm_name.is_empty()
        || is_superseded_upgrade_backup_name(norm_name)
        || norm_str.contains(" (deleted)")
    {
        return Err("invalid_current_exe");
    }
    Ok(normalized)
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

#[cfg(any(target_os = "windows", test))]
pub(crate) fn windows_authenticode_anchor_pin(
    expected_signer_sha256: &str,
    compiled_pin: Option<&str>,
) -> Option<String> {
    let expected = expected_signer_sha256.trim();
    if !is_valid_sha256_hex(expected) {
        return None;
    }
    let pin = compiled_pin?.trim();
    if is_valid_sha256_hex(pin) && pin.eq_ignore_ascii_case(expected) {
        Some(pin.to_ascii_lowercase())
    } else {
        None
    }
}

#[cfg(any(target_os = "windows", test))]
fn build_windows_authenticode_trust_ps_script(exe_path: &Path, anchor_pin: Option<&str>) -> String {
    let escaped = exe_path.to_string_lossy().replace('\'', "''");
    match anchor_pin {
        Some(pin_lower) => format!(
            "$ErrorActionPreference = 'Stop'; \
             function Get-CertSha($cert) {{ \
               $sha = [System.Security.Cryptography.SHA256]::Create(); \
               try {{ return [BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-', '').ToLowerInvariant() }} finally {{ $sha.Dispose() }} \
             }}; \
             $pin = '{pin_lower}'; \
             $exePath = '{escaped}'; \
             $sig = Get-AuthenticodeSignature -LiteralPath $exePath; \
             if (-not $sig.SignerCertificate) {{ exit 11 }}; \
             if ($sig.Status -ne 'Valid') {{ \
               if ($sig.Status -ne 'UnknownError') {{ exit 11 }}; \
               if (-not ('IMCodes.Wvt' -as [type])) {{ \
                 Add-Type -TypeDefinition 'namespace IMCodes {{ public static class Wvt {{ [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)] struct WINTRUST_FILE_INFO {{ public uint cbStruct; public string pcwszFilePath; public System.IntPtr hFile; public System.IntPtr pgKnownSubject; }} [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)] struct WINTRUST_DATA {{ public uint cbStruct; public System.IntPtr pPolicyCallbackData; public System.IntPtr pSIPClientData; public uint dwUIChoice; public uint fdwRevocationChecks; public uint dwUnionChoice; public System.IntPtr pFile; public uint dwStateAction; public System.IntPtr hWVTStateData; public string pwszURLReference; public uint dwProvFlags; public uint dwUIContext; }} [System.Runtime.InteropServices.DllImport(\"wintrust.dll\", ExactSpelling = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)] static extern int WinVerifyTrust(System.IntPtr hwnd, ref System.Guid pgActionID, ref WINTRUST_DATA pWVTData); public static bool IsUntrustedRoot(string path) {{ var fi = new WINTRUST_FILE_INFO {{ cbStruct = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)), pcwszFilePath = path, hFile = System.IntPtr.Zero, pgKnownSubject = System.IntPtr.Zero }}; var p = System.Runtime.InteropServices.Marshal.AllocHGlobal(System.Runtime.InteropServices.Marshal.SizeOf(fi)); try {{ System.Runtime.InteropServices.Marshal.StructureToPtr(fi, p, false); var act = new System.Guid(\"00AAC56B-CD44-11d0-8CC2-00C04FC295EE\"); var wtd = new WINTRUST_DATA {{ cbStruct = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(WINTRUST_DATA)), dwUIChoice = 2, fdwRevocationChecks = 0, dwUnionChoice = 1, pFile = p, dwStateAction = 0, dwProvFlags = 0, dwUIContext = 0 }}; return WinVerifyTrust(System.IntPtr.Zero, ref act, ref wtd) == unchecked((int)0x800B0109); }} finally {{ System.Runtime.InteropServices.Marshal.DestroyStructure(p, typeof(WINTRUST_FILE_INFO)); System.Runtime.InteropServices.Marshal.FreeHGlobal(p); }} }} }} }}' \
               }}; \
               if (-not [IMCodes.Wvt]::IsUntrustedRoot($exePath)) {{ exit 11 }}; \
               $signer = $sig.SignerCertificate; \
               if ((Get-CertSha $signer) -cne $pin) {{ exit 11 }}; \
               $nowUtc = [DateTime]::UtcNow; \
               if ($nowUtc -lt $signer.NotBefore.ToUniversalTime() -or $nowUtc -gt $signer.NotAfter.ToUniversalTime()) {{ exit 11 }}; \
               $hasEku = $false; \
               foreach ($ext in $signer.Extensions) {{ \
                 if ($ext.Oid.Value -eq '2.5.29.37') {{ \
                   $eku = New-Object System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension($ext, $ext.Critical); \
                   foreach ($oid in $eku.EnhancedKeyUsages) {{ if ($oid.Value -eq '1.3.6.1.5.5.7.3.3') {{ $hasEku = $true }} }} \
                 }} \
               }}; \
               if (-not $hasEku) {{ exit 11 }}; \
               $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain; \
               $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck; \
               $null = $chain.Build($signer); \
               $nonUntrusted = @($chain.ChainStatus | Where-Object {{ $_.Status -ne [System.Security.Cryptography.X509Certificates.X509ChainStatusFlags]::UntrustedRoot }}); \
               if ($chain.ChainStatus.Count -eq 0 -or $nonUntrusted.Count -gt 0) {{ exit 11 }}; \
               $leaf = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,[byte[]]$signer.RawData); \
               try {{ \
                 function Add-Pin([System.Security.Cryptography.X509Certificates.StoreLocation]$loc) {{ \
                   foreach ($sn in @('TrustedPeople','TrustedPublisher')) {{ \
                     $st = New-Object System.Security.Cryptography.X509Certificates.X509Store($sn, $loc); \
                     try {{ \
                       $st.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite); \
                       $has = $false; \
                       foreach ($c in $st.Certificates) {{ if ((Get-CertSha $c) -ceq $pin) {{ $has = $true; break }} }}; \
                       if (-not $has) {{ $st.Add($leaf) }} \
                     }} finally {{ $st.Close() }} \
                   }} \
                 }}; \
                 try {{ Add-Pin ([System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine) }} \
                 catch {{ Add-Pin ([System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser) }} \
               }} finally {{ $leaf.Dispose() }}; \
               $sig = Get-AuthenticodeSignature -LiteralPath $exePath; \
               if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) {{ exit 11 }} \
             }}; \
             $h = Get-CertSha $sig.SignerCertificate; \
             if ($h -cne $pin) {{ exit 11 }}; \
             Write-Output $h"
        ),
        None => format!(
            "$ErrorActionPreference = 'Stop'; \
             $sig = Get-AuthenticodeSignature -LiteralPath '{escaped}'; \
             if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) {{ exit 11 }}; \
             $sha = [System.Security.Cryptography.SHA256]::Create(); \
             try {{ $h = [BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-', '').ToLowerInvariant() }} finally {{ $sha.Dispose() }}; \
             Write-Output $h"
        ),
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn windows_authenticode_trust_ps_script_with_pin(
    exe_path: &Path,
    expected_signer_sha256: &str,
    compiled_pin: Option<&str>,
) -> String {
    let anchor_pin = windows_authenticode_anchor_pin(expected_signer_sha256, compiled_pin);
    build_windows_authenticode_trust_ps_script(exe_path, anchor_pin.as_deref())
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn windows_authenticode_trust_ps_script(
    exe_path: &Path,
    expected_signer_sha256: &str,
) -> String {
    windows_authenticode_trust_ps_script_with_pin(
        exe_path,
        expected_signer_sha256,
        crate::remote_desktop::artifact::compiled_windows_signer_pin(),
    )
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn validate_windows_authenticode_output(
    stdout: &[u8],
    expected_signer_sha256: &str,
) -> Result<(), String> {
    let actual_signer = String::from_utf8_lossy(stdout).trim().to_ascii_lowercase();
    if actual_signer != expected_signer_sha256.trim().to_ascii_lowercase() {
        return Err(format!("authenticode_signer_mismatch:{actual_signer}"));
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn verify_windows_signer_der_sha256(
    der: &[u8],
    expected_signer_sha256: &str,
) -> Result<(), String> {
    if der.is_empty() {
        return Err("authenticode_cert_empty".to_string());
    }
    let actual_signer = sha256_hex(der);
    if actual_signer != expected_signer_sha256.trim().to_ascii_lowercase() {
        return Err(format!("authenticode_signer_mismatch:{actual_signer}"));
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct WinGuid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

#[cfg(any(target_os = "windows", test))]
#[repr(C)]
pub(crate) struct WinTrustFileInfo {
    pub cb_struct: u32,
    pub pcwsz_file_path: *const u16,
    pub h_file: *mut std::ffi::c_void,
    pub pg_known_subject: *const WinGuid,
}

#[cfg(any(target_os = "windows", test))]
#[repr(C)]
pub(crate) struct WinTrustData {
    pub cb_struct: u32,
    pub p_policy_callback_data: *mut std::ffi::c_void,
    pub p_sip_client_data: *mut std::ffi::c_void,
    pub dw_ui_choice: u32,
    pub fdw_revocation_checks: u32,
    pub dw_union_choice: u32,
    pub p_file: *mut WinTrustFileInfo,
    pub dw_state_action: u32,
    pub h_wvt_state_data: *mut std::ffi::c_void,
    pub pwsz_url_reference: *mut u16,
    pub dw_prov_flags: u32,
    pub dw_ui_context: u32,
}

#[cfg(target_os = "windows")]
#[repr(C)]
pub(crate) struct CryptProviderData {
    _private: [u8; 0],
}

#[cfg(target_os = "windows")]
#[repr(C)]
pub(crate) struct CryptProviderSgnr {
    _private: [u8; 0],
}

#[cfg(any(target_os = "windows", test))]
#[repr(C)]
pub(crate) struct WinCertContext {
    pub dw_cert_encoding_type: u32,
    pub pb_cert_encoded: *const u8,
    pub cb_cert_encoded: u32,
}

#[cfg(any(target_os = "windows", test))]
#[repr(C)]
pub(crate) struct CryptProviderCert {
    pub cb_struct: u32,
    pub p_cert: *const WinCertContext,
}

#[cfg(target_os = "windows")]
const WINTRUST_ACTION_GENERIC_VERIFY_V2: WinGuid = WinGuid {
    data1: 0x00AA_C56B,
    data2: 0xCD44,
    data3: 0x11D0,
    data4: [0x8C, 0xC2, 0x00, 0xC0, 0x4F, 0xC2, 0x95, 0xEE],
};
#[cfg(any(target_os = "windows", test))]
const WTD_UI_NONE: u32 = 2;
#[cfg(any(target_os = "windows", test))]
const WTD_REVOKE_NONE: u32 = 0;
#[cfg(any(target_os = "windows", test))]
const WTD_CHOICE_FILE: u32 = 1;
#[cfg(any(target_os = "windows", test))]
const WTD_STATEACTION_VERIFY: u32 = 1;
#[cfg(any(target_os = "windows", test))]
const WTD_STATEACTION_CLOSE: u32 = 2;
#[cfg(any(target_os = "windows", test))]
const CERT_E_UNTRUSTEDROOT_HRESULT: i32 = 0x800B_0109_u32 as i32;
#[cfg(target_os = "windows")]
const MAX_WIN_CERT_DER_BYTES: u32 = 4 * 1024 * 1024;

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NativeWvtOutcome {
    Verified,
    UntrustedRoot,
    Rejected(String),
}

#[cfg(target_os = "windows")]
#[link(name = "wintrust")]
extern "system" {
    fn WinVerifyTrust(
        hwnd: *mut std::ffi::c_void,
        pg_action_id: *mut WinGuid,
        p_wvt_data: *mut WinTrustData,
    ) -> i32;
    fn WTHelperProvDataFromStateData(
        h_state_data: *mut std::ffi::c_void,
    ) -> *mut CryptProviderData;
    fn WTHelperGetProvSignerFromChain(
        p_prov_data: *mut CryptProviderData,
        idx_signer: u32,
        f_counter_signer: i32,
        idx_counter_signer: u32,
    ) -> *mut CryptProviderSgnr;
    fn WTHelperGetProvCertFromChain(
        p_sgnr: *mut CryptProviderSgnr,
        idx_cert: u32,
    ) -> *mut CryptProviderCert;
}

#[cfg(target_os = "windows")]
struct WvtStateGuard {
    action: WinGuid,
    data: WinTrustData,
    needs_close: bool,
}

#[cfg(target_os = "windows")]
impl Drop for WvtStateGuard {
    fn drop(&mut self) {
        if self.needs_close && !self.data.h_wvt_state_data.is_null() {
            self.data.dw_state_action = WTD_STATEACTION_CLOSE;
            unsafe {
                let _ = WinVerifyTrust(
                    std::ptr::null_mut(),
                    &mut self.action,
                    &mut self.data,
                );
            }
            self.data.h_wvt_state_data = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn verify_windows_authenticode_native(
    exe_path: &Path,
    expected_signer_sha256: &str,
) -> NativeWvtOutcome {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = exe_path.as_os_str().encode_wide().collect();
    if wide.is_empty() || wide.contains(&0) {
        return NativeWvtOutcome::Rejected("authenticode_invalid_path".to_string());
    }
    wide.push(0);

    let mut file_info = WinTrustFileInfo {
        cb_struct: std::mem::size_of::<WinTrustFileInfo>() as u32,
        pcwsz_file_path: wide.as_ptr(),
        h_file: std::ptr::null_mut(),
        pg_known_subject: std::ptr::null(),
    };
    let mut guard = WvtStateGuard {
        action: WINTRUST_ACTION_GENERIC_VERIFY_V2,
        data: WinTrustData {
            cb_struct: std::mem::size_of::<WinTrustData>() as u32,
            p_policy_callback_data: std::ptr::null_mut(),
            p_sip_client_data: std::ptr::null_mut(),
            dw_ui_choice: WTD_UI_NONE,
            fdw_revocation_checks: WTD_REVOKE_NONE,
            dw_union_choice: WTD_CHOICE_FILE,
            p_file: &mut file_info,
            dw_state_action: WTD_STATEACTION_VERIFY,
            h_wvt_state_data: std::ptr::null_mut(),
            pwsz_url_reference: std::ptr::null_mut(),
            dw_prov_flags: 0,
            dw_ui_context: 0,
        },
        needs_close: true,
    };

    let status = unsafe {
        WinVerifyTrust(
            std::ptr::null_mut(),
            &mut guard.action,
            &mut guard.data,
        )
    };
    if status == CERT_E_UNTRUSTEDROOT_HRESULT {
        return NativeWvtOutcome::UntrustedRoot;
    }
    if status != 0 {
        return NativeWvtOutcome::Rejected("authenticode_signature_invalid".to_string());
    }
    if guard.data.h_wvt_state_data.is_null() {
        return NativeWvtOutcome::Rejected("authenticode_provider_data_missing".to_string());
    }
    let prov_data = unsafe { WTHelperProvDataFromStateData(guard.data.h_wvt_state_data) };
    if prov_data.is_null() {
        return NativeWvtOutcome::Rejected("authenticode_provider_data_missing".to_string());
    }
    let sgnr = unsafe { WTHelperGetProvSignerFromChain(prov_data, 0, 0, 0) };
    if sgnr.is_null() {
        return NativeWvtOutcome::Rejected("authenticode_signer_missing".to_string());
    }
    let prov_cert = unsafe { WTHelperGetProvCertFromChain(sgnr, 0) };
    if prov_cert.is_null() {
        return NativeWvtOutcome::Rejected("authenticode_cert_missing".to_string());
    }
    let cert_ptr = unsafe { (*prov_cert).p_cert };
    if cert_ptr.is_null() {
        return NativeWvtOutcome::Rejected("authenticode_cert_missing".to_string());
    }
    let cert_ctx = unsafe { &*cert_ptr };
    if cert_ctx.pb_cert_encoded.is_null()
        || cert_ctx.cb_cert_encoded == 0
        || cert_ctx.cb_cert_encoded > MAX_WIN_CERT_DER_BYTES
    {
        return NativeWvtOutcome::Rejected("authenticode_cert_empty".to_string());
    }
    let der = unsafe {
        std::slice::from_raw_parts(cert_ctx.pb_cert_encoded, cert_ctx.cb_cert_encoded as usize)
    };
    match verify_windows_signer_der_sha256(der, expected_signer_sha256) {
        Ok(()) => NativeWvtOutcome::Verified,
        Err(e) => NativeWvtOutcome::Rejected(e),
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn verify_windows_authenticode_with_native_and_fallback<N, F>(
    expected_signer_sha256: &str,
    compiled_pin: Option<&str>,
    native_probe: N,
    ps_anchor_fallback: F,
) -> Result<(), String>
where
    N: FnOnce() -> NativeWvtOutcome,
    F: FnOnce() -> Result<(), String>,
{
    match native_probe() {
        NativeWvtOutcome::Verified => Ok(()),
        NativeWvtOutcome::UntrustedRoot => {
            if windows_authenticode_anchor_pin(expected_signer_sha256, compiled_pin).is_some() {
                ps_anchor_fallback()
            } else {
                Err("authenticode_signature_invalid".to_string())
            }
        }
        NativeWvtOutcome::Rejected(err) => Err(err),
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn verify_windows_authenticode_trust_with_fallback<F>(
    exe_path: &Path,
    expected_signer_sha256: &str,
    ps_anchor_fallback: F,
) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String>,
{
    verify_windows_authenticode_with_native_and_fallback(
        expected_signer_sha256,
        crate::remote_desktop::artifact::compiled_windows_signer_pin(),
        || verify_windows_authenticode_native(exe_path, expected_signer_sha256),
        ps_anchor_fallback,
    )
}

/// Cryptographic Windows Authenticode + signer certificate SHA-256 verification via native WinVerifyTrust,
/// with single-use PowerShell pin-anchoring fallback only on CERT_E_UNTRUSTEDROOT.
pub fn verify_windows_authenticode_trust(exe_path: &Path, expected_signer_sha256: &str) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (exe_path, expected_signer_sha256);
        Err("windows_authenticode_verification_requires_windows_host".to_string())
    }
    #[cfg(target_os = "windows")]
    {
        verify_windows_authenticode_trust_with_fallback(exe_path, expected_signer_sha256, || {
            let ps_cmd = windows_authenticode_trust_ps_script(exe_path, expected_signer_sha256);
            let out = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .map_err(|e| format!("authenticode_exec:{e}"))?;
            if !out.status.success() {
                return Err("authenticode_signature_invalid".to_string());
            }
            validate_windows_authenticode_output(&out.stdout, expected_signer_sha256)
        })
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

    if resolve_safe_upgrade_target_exe(target_exe).as_deref() != Ok(target_exe) {
        if let Some(dir) = staging_dir_to_clean {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(persist_handoff_failure(
            upgrade_result_path,
            expected_version,
            false,
            "invalid_target_exe",
            result_lock,
        ));
    }
    let _ = cleanup_stale_deleted_upgrade_artifacts(target_exe);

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
        if let Err(e) = atomic_write_json(manifest_path, manifest) {
            if !systemd_exec_handoff {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(rollback(&format!("manifest_commit_failed:{e}")));
        }
    }

    let result_write_res = {
        let _guard = result_lock.map(|m| m.lock().unwrap_or_else(|e| e.into_inner()));
        atomic_write_json(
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
        )
    };
    if let Err(e) = result_write_res {
        if !systemd_exec_handoff {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some((manifest_path, _)) = manifest_to_write {
            restore_manifest_snapshot(manifest_path, previous_manifest.as_deref());
        }
        return Err(rollback(&format!("result_commit_failed:{e}")));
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

    let _ = fs::remove_file(&backup_path);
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
pub fn quote_windows_command_line_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .bytes()
            .any(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'\x0b' | b'"'))
    {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            out.push(ch);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[allow(dead_code)]
pub fn render_windows_standalone_args(credential_path: &Path, state_dir: &Path) -> String {
    [
        "--headless",
        "--credential",
        &credential_path.to_string_lossy(),
        "--state-dir",
        &state_dir.to_string_lossy(),
    ]
    .iter()
    .map(|arg| quote_windows_command_line_arg(arg))
    .collect::<Vec<_>>()
    .join(" ")
}

#[allow(dead_code)]
fn unescape_xml_entities(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

#[allow(dead_code)]
fn extract_xml_tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let rest = &xml[start..];
    let end = rest.find(&close)?;
    Some(unescape_xml_entities(rest[..end].trim()))
}

#[allow(dead_code)]
fn normalize_windows_path_for_compare(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    stripped.replace('/', "\\").to_ascii_lowercase()
}

#[allow(dead_code)]
fn split_windows_cmd_args(raw: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = raw.chars().peekable();
    let mut has_token = false;
    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            '\\' if matches!(chars.peek(), Some('"')) => {
                cur.push('"');
                chars.next();
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    args.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        args.push(cur);
    }
    args
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsUpgradeContext {
    pub use_scheduled_task: bool,
    pub task_name: String,
    pub watchdog_task_name: Option<String>,
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub fn detect_windows_upgrade_context_with(
    binary_path_override: bool,
    current_exe: &Path,
    state_dir: &Path,
    credential_path: &Path,
    zero_arg_default_state: &Path,
    zero_arg_default_cred: &Path,
    task_is_active: bool,
    query_task_xml: &dyn Fn(&str) -> Option<String>,
) -> WindowsUpgradeContext {
    let fail_closed = || WindowsUpgradeContext {
        use_scheduled_task: false,
        task_name: crate::config::SERVICE_WINDOWS_TASK.to_string(),
        watchdog_task_name: None,
    };

    if binary_path_override || !task_is_active {
        return fail_closed();
    }

    let Some(main_xml) = query_task_xml(crate::config::SERVICE_WINDOWS_TASK) else {
        return fail_closed();
    };

    let expected_exe = normalize_windows_path_for_compare(&current_exe.to_string_lossy());
    let Some(task_cmd) = extract_xml_tag_text(&main_xml, "Command") else {
        return fail_closed();
    };
    if normalize_windows_path_for_compare(&task_cmd) != expected_exe {
        return fail_closed();
    }

    let expected_state = normalize_windows_path_for_compare(&state_dir.to_string_lossy());
    let expected_cred = normalize_windows_path_for_compare(&credential_path.to_string_lossy());
    let default_state = normalize_windows_path_for_compare(&zero_arg_default_state.to_string_lossy());
    let default_cred = normalize_windows_path_for_compare(&zero_arg_default_cred.to_string_lossy());

    let args_raw = extract_xml_tag_text(&main_xml, "Arguments").unwrap_or_default();
    let tokens = split_windows_cmd_args(&args_raw);
    let mut task_state_arg: Option<String> = None;
    let mut task_cred_arg: Option<String> = None;
    for pair in tokens.windows(2) {
        if pair[0] == "--state-dir" && task_state_arg.is_none() {
            task_state_arg = Some(normalize_windows_path_for_compare(&pair[1]));
        } else if pair[0] == "--credential" && task_cred_arg.is_none() {
            task_cred_arg = Some(normalize_windows_path_for_compare(&pair[1]));
        }
    }

    // Zero-arg scheduled tasks invoke `current_exe` with no flags, resolving to zero_arg_default_*.
    // Ownership holds only when the task's effective (state_dir, credential_path) match THIS node.
    let effective_task_state = task_state_arg.unwrap_or_else(|| {
        if let Some(ref c) = task_cred_arg {
            Path::new(c)
                .parent()
                .map(|p| normalize_windows_path_for_compare(&p.to_string_lossy()))
                .unwrap_or(default_state)
        } else {
            default_state
        }
    });
    let effective_task_cred = task_cred_arg.unwrap_or(default_cred);
    if effective_task_state != expected_state || effective_task_cred != expected_cred {
        return fail_closed();
    }

    let watchdog_task_name = query_task_xml(WINDOWS_WATCHDOG_TASK).and_then(|wd_xml| {
        let wd_args = extract_xml_tag_text(&wd_xml, "Arguments").unwrap_or_default();
        let wd_norm = wd_args.replace('/', "\\").to_ascii_lowercase();
        let references_our_state = !expected_state.is_empty() && wd_norm.contains(&expected_state);
        let references_watchdog_script = wd_norm.contains("imcodes-node-health-watchdog.ps1");
        if references_our_state && references_watchdog_script {
            Some(WINDOWS_WATCHDOG_TASK.to_string())
        } else {
            None
        }
    });

    WindowsUpgradeContext {
        use_scheduled_task: true,
        task_name: crate::config::SERVICE_WINDOWS_TASK.to_string(),
        watchdog_task_name,
    }
}

#[cfg(target_os = "windows")]
fn decode_schtasks_xml_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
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
    pub use_scheduled_task: bool,
    pub task_name: &'a str,
    pub watchdog_task_name: Option<&'a str>,
    pub transient_task_name: &'a str,
    pub handoff_token: &'a str,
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
    let backup_manifest = format!(
        "{}{}",
        input.manifest_path.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    );
    let expected_signer = input.expected_signer_sha256.unwrap_or("");
    let standalone_args_line = render_windows_standalone_args(input.credential_path, input.state_dir);
    let watchdog_task_name = input.watchdog_task_name.unwrap_or("");
    let helper_ready_path = input.staging_dir.join("helper.ready");
    let helper_failed_path = input.staging_dir.join("helper.failed");
    let parent_confirm_path = input.staging_dir.join("parent.confirm");
    let parent_abort_path = input.staging_dir.join("parent.abort");
    let lines = [
        "$ErrorActionPreference = 'Stop'".to_string(),
        "$utf8NoBom = [Text.UTF8Encoding]::new($false)".to_string(),
        "[Console]::InputEncoding = $utf8NoBom".to_string(),
        "[Console]::OutputEncoding = $utf8NoBom".to_string(),
        "$OutputEncoding = $utf8NoBom".to_string(),
        format!("$dst = {}", ps_single_quote(&input.target_exe.to_string_lossy())),
        format!("$src = {}", ps_single_quote(&input.staged_bin.to_string_lossy())),
        format!("$backupDst = {}", ps_single_quote(&backup_exe)),
        format!("$dstManifest = {}", ps_single_quote(&input.manifest_path.to_string_lossy())),
        format!("$backupManifest = {}", ps_single_quote(&backup_manifest)),
        format!("$srcManifest = {}", ps_single_quote(&input.staged_manifest_path.to_string_lossy())),
        format!("$healthLease = {}", ps_single_quote(&input.health_lease_path.to_string_lossy())),
        format!("$livenessLease = {}", ps_single_quote(&input.liveness_lease_path.to_string_lossy())),
        format!("$upgradeResult = {}", ps_single_quote(&input.upgrade_result_path.to_string_lossy())),
        format!("$stagingDir = {}", ps_single_quote(&input.staging_dir.to_string_lossy())),
        format!("$helperReadyPath = {}", ps_single_quote(&helper_ready_path.to_string_lossy())),
        format!("$helperFailedPath = {}", ps_single_quote(&helper_failed_path.to_string_lossy())),
        format!("$parentConfirmPath = {}", ps_single_quote(&parent_confirm_path.to_string_lossy())),
        format!("$parentAbortPath = {}", ps_single_quote(&parent_abort_path.to_string_lossy())),
        format!("$handoffToken = {}", ps_single_quote(input.handoff_token)),
        format!("$standaloneArgsLine = {}", ps_single_quote(&standalone_args_line)),
        format!("$targetVersion = {}", ps_single_quote(input.target_version)),
        format!("$expectedSha256 = {}", ps_single_quote(&input.expected_sha256.to_ascii_lowercase())),
        format!("$expectedSigner = {}", ps_single_quote(&expected_signer.to_ascii_lowercase())),
        format!("$taskName = {}", ps_single_quote(input.task_name)),
        format!("$watchdogTaskName = {}", ps_single_quote(watchdog_task_name)),
        format!("$transientTaskName = {}", ps_single_quote(input.transient_task_name)),
        format!("$healthTimeoutMs = [int64]{}", input.health_timeout_ms),
        format!("$oldPid = [int]{}", input.old_pid),
        "$schtasksExe = Join-Path $env:WINDIR 'System32\\schtasks.exe'".to_string(),
        "$icaclsExe = Join-Path $env:WINDIR 'System32\\icacls.exe'".to_string(),
        format!("$useTask = {}", if input.use_scheduled_task { "$true" } else { "$false" }),
        "$handoffCommitted = $false".to_string(),
        "$watchdogPaused = $false".to_string(),
        "$mainStopped = $false".to_string(),
        "$mainBackedUp = $false".to_string(),
        "$manifestBackedUp = $false".to_string(),
        "$manifestCommitted = $false".to_string(),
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
  if (-not (Test-Path -LiteralPath $path)) { throw 'acl_target_missing' }
  foreach ($cmdArgs in @(
    @($path, '/reset', '/Q'),
    @($path, '/grant:r', '*S-1-5-18:F', '/Q'),
    @($path, '/grant:r', '*S-1-5-32-544:F', '/Q'),
    @($path, '/grant:r', '*S-1-5-11:RX', '/Q'),
    @($path, '/inheritance:r', '/Q'),
    @($path, '/setowner', '*S-1-5-18', '/Q')
  )) {
    & $icaclsExe @cmdArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls_failed:$LASTEXITCODE" }
  }
}
function Get-ExactExeProcesses { param([string]$exePath)
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and [string]::Equals($_.Path, $exePath, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
  })
}
function Stop-LingeringSidecarUi { param([string]$exePath, [int]$timeoutMs = 5000)
  $installDir = Split-Path -Parent $exePath
  if (-not $installDir) { return }
  $installDirPrefix = if ($installDir.EndsWith('\')) { $installDir } else { "$installDir\" }
  $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $timeoutMs
  do {
    $uiProcs = @(Get-Process -Name 'aidesk-local-ui' -ErrorAction SilentlyContinue | Where-Object {
      try { $_.Path -and $_.Path.StartsWith($installDirPrefix, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
    })
    if ($uiProcs.Count -eq 0) { return }
    foreach ($p in $uiProcs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 150
  } while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline)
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
    $script:standaloneChild = Start-Process -FilePath $dst -ArgumentList $standaloneArgsLine -WindowStyle Hidden -PassThru
    if (-not $script:standaloneChild) { throw 'standalone_start_failed' }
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
      } catch {
        if ([string]$_.Exception.Message -eq 'new_node_exited_during_stability_window') { throw }
      }
    }
    Start-Sleep -Milliseconds 250
  }
  return $false
}
try {
  # Phase 1: Preflight before stopping running service or creating backups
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

  # Two-way handshake: signal scoped $handoffToken readiness, then wait for parent's
  # matching $parentConfirmPath BEFORE committing takeover ($handoffCommitted = $true) or
  # touching any running service/process. On abort/timeout/unconfirmed, exit cleanly.
  $tmpReady = "$helperReadyPath.pending-$PID"
  [IO.File]::WriteAllText($tmpReady, $handoffToken, $utf8NoBom)
  Move-Item -Force -LiteralPath $tmpReady -Destination $helperReadyPath

  $confirmDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 25000
  while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $confirmDeadline) {
    if ((Test-Path -LiteralPath $parentAbortPath) -or -not (Test-Path -LiteralPath $stagingDir)) {
      return
    }
    if (Test-Path -LiteralPath $parentConfirmPath -PathType Leaf) {
      try {
        $confirmVal = (Get-Content -LiteralPath $parentConfirmPath -Raw -Encoding UTF8).Trim()
        if ($confirmVal -ceq $handoffToken) {
          $handoffCommitted = $true
          break
        }
      } catch { }
    }
    Start-Sleep -Milliseconds 25
  }
  if (-not $handoffCommitted) {
    return
  }

  # Phase 2: Stop old verified task/process
  if ($useTask) {
    if ($watchdogTaskName) {
      & $schtasksExe /Query /TN $watchdogTaskName *> $null
      if ($LASTEXITCODE -eq 0) {
        & $schtasksExe /Change /TN $watchdogTaskName /DISABLE *> $null
        if ($LASTEXITCODE -ne 0) { throw "watchdog_disable_failed:$LASTEXITCODE" }
        $watchdogPaused = $true
        & $schtasksExe /End /TN $watchdogTaskName *> $null
      }
    }
    & $schtasksExe /End /TN $taskName *> $null
  } elseif ($oldPid -gt 0) {
    $oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($oldProc) {
      $matchOld = $false
      try { $matchOld = $oldProc.Path -and [string]::Equals($oldProc.Path, $dst, [StringComparison]::OrdinalIgnoreCase) } catch { }
      if ($matchOld) { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue }
    }
  }
  $mainStopped = $true
  Stop-ExactExeAndWait $dst 15000
  Stop-LingeringSidecarUi $dst 5000

  # Phase 3: Backup binary & manifest, then swap
  if (Test-Path -LiteralPath $backupDst) { Invoke-WithIoRetry { Remove-Item -Force -LiteralPath $backupDst } }
  if (Test-Path -LiteralPath $dst -PathType Leaf) {
    Invoke-WithIoRetry { Move-Item -Force -LiteralPath $dst -Destination $backupDst }
    $mainBackedUp = $true
  }
  if (Test-Path -LiteralPath $backupManifest) { Invoke-WithIoRetry { Remove-Item -Force -LiteralPath $backupManifest } }
  if (Test-Path -LiteralPath $dstManifest -PathType Leaf) {
    Invoke-WithIoRetry { Copy-Item -Force -LiteralPath $dstManifest -Destination $backupManifest }
    $manifestBackedUp = $true
  }
  Invoke-WithIoRetry { Move-Item -Force -LiteralPath $src -Destination $dst }
  Set-ExecutableAcl $dst

  # Phase 4: Start new process & verify health
  Remove-Item -Force -LiteralPath $healthLease,$livenessLease -ErrorAction SilentlyContinue
  $swapMs = [int64][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Start-NodeProcess
  if (-not (Wait-NodeHealthy $swapMs)) { throw 'health_lease_timeout' }

  # Phase 5: Commit manifest & result BEFORE removing backups
  $tmpManifest = "$dstManifest.pending-$PID"
  try {
    Copy-Item -Force -LiteralPath $srcManifest -Destination $tmpManifest
    Move-Item -Force -LiteralPath $tmpManifest -Destination $dstManifest
    $manifestCommitted = $true
  } finally { Remove-Item -Force -LiteralPath $tmpManifest -ErrorAction SilentlyContinue }
  Write-UpgradeResultRecord $true $false '' ''
  Remove-Item -Force -LiteralPath $backupDst,$backupManifest -ErrorAction SilentlyContinue
} catch {
  $errMsg = [string]$_.Exception.Message
  $rolledBack = $false
  try {
    if ($handoffCommitted -or $mainStopped -or $mainBackedUp -or $standaloneChild) {
      # Once $handoffCommitted is true, the parent process has been told to shut down and may
      # still be finishing WS close/cleanup. Always wait for it to stop cleanly and ensure `$dst`
      # is restored/restarted rather than skipping Start-NodeProcess while parent is exiting!
      if ($useTask) { & $schtasksExe /End /TN $taskName *> $null }
      elseif ($standaloneChild) { Stop-Process -Id $standaloneChild.Id -Force -ErrorAction SilentlyContinue }
      Stop-ExactExeAndWait $dst 15000
      if ($mainBackedUp -and (Test-Path -LiteralPath $backupDst -PathType Leaf)) {
        if (Test-Path -LiteralPath $dst) { Invoke-WithIoRetry { Remove-Item -Force -LiteralPath $dst } }
        Invoke-WithIoRetry { Move-Item -Force -LiteralPath $backupDst -Destination $dst }
        Set-ExecutableAcl $dst
        $rolledBack = Test-Path -LiteralPath $dst -PathType Leaf
        if ($manifestCommitted) {
          if ($manifestBackedUp -and (Test-Path -LiteralPath $backupManifest -PathType Leaf)) {
            Invoke-WithIoRetry { Move-Item -Force -LiteralPath $backupManifest -Destination $dstManifest }
          } else {
            Remove-Item -Force -LiteralPath $dstManifest -ErrorAction SilentlyContinue
          }
        }
        if ($rolledBack) { Start-NodeProcess }
      } elseif (Test-Path -LiteralPath $dst -PathType Leaf) {
        Start-NodeProcess
      }
    } else {
      # Phase 1 preflight failed BEFORE handoffCommitted: tell parent immediately via $helperFailedPath.
      try {
        [IO.File]::WriteAllText($helperFailedPath, $errMsg, $utf8NoBom)
      } catch { }
      if (Test-Path -LiteralPath $dst -PathType Leaf) {
        $live = Get-ExactExeProcesses $dst
        $oldStillAlive = $false
        if ($oldPid -gt 0) {
          $op = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
          if ($op) {
            try { if ($op.Path -and [string]::Equals($op.Path, $dst, [StringComparison]::OrdinalIgnoreCase)) { $oldStillAlive = $true } } catch { }
          }
        }
        if (-not $oldStillAlive -and $live.Count -eq 0) {
          Start-NodeProcess
        }
      }
    }
  } catch {
    $errMsg = "$errMsg; rollback: $($_.Exception.Message)"
  }
  try {
    Write-UpgradeResultRecord $false $rolledBack $errMsg ([guid]::NewGuid().ToString())
  } catch { }
} finally {
  if ($watchdogPaused -and $watchdogTaskName) {
    try {
      & $schtasksExe /Change /TN $watchdogTaskName /ENABLE *> $null
    } catch { }
  }
  if ($useTask) {
    try { & $schtasksExe /Delete /TN $transientTaskName /F *> $null } catch { }
  }
  if (-not $handoffCommitted) {
    Start-Sleep -Seconds 2
  }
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
  <key>RunAtLoad</key><false/>\n\
  <key>KeepAlive</key><false/>\n\
  <key>AbandonProcessGroup</key><true/>\n\
  <key>StandardOutPath</key><string>{log_xml}</string>\n\
  <key>StandardErrorPath</key><string>{log_xml}</string>\n\
</dict>\n\
</plist>\n"
    )
}

#[allow(dead_code)]
pub fn rewrite_macos_plist_program_executable(
    plist_xml: &str,
    new_exe: &Path,
) -> Result<String, String> {
    let key_idx = plist_xml
        .find("<key>ProgramArguments</key>")
        .ok_or_else(|| "plist_missing_program_arguments".to_string())?;
    let after_key = &plist_xml[key_idx + "<key>ProgramArguments</key>".len()..];
    let array_rel = after_key
        .find("<array>")
        .ok_or_else(|| "plist_missing_program_arguments_array".to_string())?;
    let after_array = &after_key[array_rel + "<array>".len()..];
    let array_end_rel = after_array
        .find("</array>")
        .ok_or_else(|| "plist_missing_program_arguments_array_end".to_string())?;
    let array_body = &after_array[..array_end_rel];
    let first_start_rel = array_body
        .find("<string>")
        .ok_or_else(|| "plist_missing_program_arguments_first_string".to_string())?;
    let after_first_open = &array_body[first_start_rel + "<string>".len()..];
    let first_end_rel = after_first_open
        .find("</string>")
        .ok_or_else(|| "plist_missing_program_arguments_first_string_end".to_string())?;

    let prefix_end = key_idx
        + "<key>ProgramArguments</key>".len()
        + array_rel
        + "<array>".len()
        + first_start_rel
        + "<string>".len();
    let suffix_start = prefix_end + first_end_rel;
    let escaped_exe = escape_xml_text(&new_exe.to_string_lossy());

    let mut out = String::with_capacity(plist_xml.len() + escaped_exe.len());
    out.push_str(&plist_xml[..prefix_end]);
    out.push_str(&escaped_exe);
    out.push_str(&plist_xml[suffix_start..]);
    Ok(out)
}

fn parse_unzip_z_entry(line: &str) -> Option<(&str, &str)> {
    let mut chars = line.char_indices().peekable();
    let mut field = 0usize;
    let mut perm_token: Option<&str> = None;
    while field < 8 {
        while matches!(chars.peek(), Some((_, ch)) if ch.is_whitespace()) {
            chars.next();
        }
        let start = chars.peek()?.0;
        while matches!(chars.peek(), Some((_, ch)) if !ch.is_whitespace()) {
            chars.next();
        }
        let end = chars.peek().map(|&(idx, _)| idx).unwrap_or(line.len());
        let token = &line[start..end];
        if field == 0 {
            if token.len() < 10
                || !matches!(
                    token.as_bytes()[0],
                    b'-' | b'd' | b'l' | b'c' | b'b' | b'p' | b's' | b'?'
                )
            {
                return None;
            }
            perm_token = Some(token);
        }
        field += 1;
    }
    while matches!(chars.peek(), Some((_, ch)) if ch.is_whitespace()) {
        chars.next();
    }
    let path_start = chars.peek()?.0;
    Some((perm_token?, &line[path_start..]))
}

#[allow(dead_code)]
pub fn verify_safe_macos_node_app_zip_listing(
    zip_list_output: &str,
    expected_app_name: &str,
    expected_executable_name: &str,
) -> Result<(), String> {
    let expected_exe_rel = format!("{expected_app_name}/Contents/MacOS/{expected_executable_name}");
    let expected_plist_rel = format!("{expected_app_name}/Contents/Info.plist");
    let mut found_exe = false;
    let mut found_plist = false;
    let mut saw_any = false;

    for raw_line in zip_list_output.lines() {
        let line = raw_line.trim();
        if line.is_empty()
            || line.starts_with("Archive:")
            || line.starts_with("Zip file size:")
            || (line.contains("bytes uncompressed") && line.contains("bytes compressed"))
        {
            continue;
        }
        let (perm_token, rel_path) = if let Some((perms, path_part)) = parse_unzip_z_entry(line) {
            (Some(perms), path_part)
        } else {
            (None, line)
        };
        saw_any = true;
        if let Some(perms) = perm_token {
            if perms.starts_with('l') {
                return Err(format!("macos_app_zip_symlink_entry:{rel_path}"));
            }
            if !perms.starts_with('-') && !perms.starts_with('d') {
                return Err(format!("macos_app_zip_special_entry:{rel_path}"));
            }
        }
        let clean = rel_path.trim_end_matches('/');
        if clean.is_empty() {
            continue;
        }
        if clean.starts_with('/') || clean.contains('\\') {
            return Err(format!("macos_app_zip_unsafe_path:{rel_path}"));
        }
        let mut segments = clean.split('/');
        let first_seg = segments.next().unwrap_or("");
        if first_seg != expected_app_name {
            return Err(format!("macos_app_zip_unexpected_root:{rel_path}"));
        }
        for seg in segments {
            if seg.is_empty() || seg == "." || seg == ".." {
                return Err(format!("macos_app_zip_traversal:{rel_path}"));
            }
        }
        if clean == expected_exe_rel {
            found_exe = true;
        } else if clean == expected_plist_rel {
            found_plist = true;
        }
    }

    if !saw_any || !found_exe || !found_plist {
        return Err("macos_app_zip_missing_bundle_payload".to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn extract_and_verify_macos_node_app_archive(
    archive_path: &Path,
    extract_dir: &Path,
    expected_version: &str,
) -> Result<(PathBuf, PathBuf, String), String> {
    let app_cfg = macos_node_app_config();
    let list_out = std::process::Command::new("/usr/bin/unzip")
        .args(["-Z"])
        .arg(archive_path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("macos_app_zip_inspect_failed:{e}"))?;
    if !list_out.status.success() {
        return Err(format!(
            "macos_app_zip_inspect_status:{}",
            list_out.status
        ));
    }
    let listing = String::from_utf8_lossy(&list_out.stdout);
    verify_safe_macos_node_app_zip_listing(
        &listing,
        &app_cfg.macos_app_name,
        &app_cfg.executable_name,
    )?;

    fs::create_dir_all(extract_dir).map_err(|e| format!("mkdir_extract:{e}"))?;
    let ditto_out = std::process::Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(archive_path)
        .arg(extract_dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("macos_app_ditto_extract:{e}"))?;
    if !ditto_out.status.success() {
        return Err(format!(
            "macos_app_ditto_extract_failed:{}",
            String::from_utf8_lossy(&ditto_out.stderr).trim()
        ));
    }

    let bundle_dir = extract_dir.join(&app_cfg.macos_app_name);
    let info_plist_path = bundle_dir.join("Contents").join("Info.plist");
    let exe_path = macos_node_app_bundle_executable(&bundle_dir);
    let info_xml = fs::read_to_string(&info_plist_path)
        .map_err(|e| format!("read_extracted_info_plist:{e}"))?;
    if !info_xml.contains(&format!("<string>{}</string>", app_cfg.bundle_identifier))
        || !info_xml.contains("<key>LSUIElement</key>")
        || !info_xml.contains(&format!("<string>{}</string>", app_cfg.executable_name))
    {
        return Err("macos_app_info_plist_invalid".to_string());
    }
    if !exe_path.is_file() {
        return Err("macos_app_executable_missing".to_string());
    }

    let cs_out = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(&bundle_dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("macos_app_codesign_verify:{e}"))?;
    if !cs_out.status.success() {
        return Err("codesign_verify_failed".to_string());
    }

    probe_binary_version(&exe_path, expected_version, DEFAULT_VERSION_PROBE_TIMEOUT_MS)?;
    let exe_bytes = fs::read(&exe_path).map_err(|e| format!("read_extracted_exe:{e}"))?;
    let exe_sha256 = sha256_hex(&exe_bytes);
    Ok((bundle_dir, exe_path, exe_sha256))
}

#[allow(dead_code)]
pub struct MacosLaunchdBundleMigration<'a> {
    pub old_exe: &'a Path,
    pub target_app_bundle: &'a Path,
    pub staged_app_bundle: &'a Path,
    pub staged_plist_path: Option<&'a Path>,
    pub staged_watchdog_plist_path: Option<&'a Path>,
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
    render_macos_launchd_upgrade_script_with_bundle(input, None)
}

#[allow(dead_code)]
pub fn render_macos_launchd_upgrade_script_with_bundle(
    input: &MacosLaunchdUpgradeScriptInput<'_>,
    bundle_migration: Option<&MacosLaunchdBundleMigration<'_>>,
) -> String {
    let backup_exe = format!(
        "{}{}",
        input.target_exe.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    );
    let backup_manifest = format!(
        "{}{}",
        input.manifest_path.display(),
        CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX
    );
    let old_exe_str = bundle_migration
        .map(|m| m.old_exe.to_string_lossy().into_owned())
        .unwrap_or_else(|| input.target_exe.to_string_lossy().into_owned());
    let target_app_str = bundle_migration
        .map(|m| m.target_app_bundle.to_string_lossy().into_owned())
        .unwrap_or_default();
    let staged_app_str = bundle_migration
        .map(|m| m.staged_app_bundle.to_string_lossy().into_owned())
        .unwrap_or_default();
    let app_backup_str = bundle_migration
        .map(|m| format!("{}{}", m.target_app_bundle.display(), CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX))
        .unwrap_or_default();
    let plist_backup_str = format!("{}{}", input.ctx.plist_path.display(), CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX);
    let src_plist_str = bundle_migration
        .and_then(|m| m.staged_plist_path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let wd_label = input.ctx.watchdog_label.as_deref().unwrap_or("");
    let wd_plist = input
        .ctx
        .watchdog_plist_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let wd_plist_backup_str = if wd_plist.is_empty() {
        String::new()
    } else {
        format!("{wd_plist}{CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX}")
    };
    let src_wd_plist_str = bundle_migration
        .and_then(|m| m.staged_watchdog_plist_path)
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
        format!("IMCODES_OLD_DST={}", sh_single_quote(&old_exe_str)),
        format!("IMCODES_SRC={}", sh_single_quote(&input.staged_bin.to_string_lossy())),
        format!("IMCODES_BACKUP={}", sh_single_quote(&backup_exe)),
        format!("IMCODES_APP_DST={}", sh_single_quote(&target_app_str)),
        format!("IMCODES_APP_SRC={}", sh_single_quote(&staged_app_str)),
        format!("IMCODES_APP_BACKUP={}", sh_single_quote(&app_backup_str)),
        format!("IMCODES_MANIFEST={}", sh_single_quote(&input.manifest_path.to_string_lossy())),
        format!("IMCODES_MANIFEST_BACKUP={}", sh_single_quote(&backup_manifest)),
        format!("IMCODES_SRC_MANIFEST={}", sh_single_quote(&input.staged_manifest_path.to_string_lossy())),
        format!("IMCODES_LEASE={}", sh_single_quote(&input.health_lease_path.to_string_lossy())),
        format!("IMCODES_LIVENESS={}", sh_single_quote(&input.liveness_lease_path.to_string_lossy())),
        format!("IMCODES_RESULT={}", sh_single_quote(&input.upgrade_result_path.to_string_lossy())),
        format!("IMCODES_STAGE={}", sh_single_quote(&input.staging_dir.to_string_lossy())),
        format!("IMCODES_DOMAIN={}", sh_single_quote(&input.ctx.domain)),
        format!("IMCODES_LABEL={}", sh_single_quote(&input.ctx.label)),
        format!("IMCODES_PLIST={}", sh_single_quote(&input.ctx.plist_path.to_string_lossy())),
        format!("IMCODES_PLIST_BACKUP={}", sh_single_quote(&plist_backup_str)),
        format!("IMCODES_SRC_PLIST={}", sh_single_quote(&src_plist_str)),
        format!("IMCODES_WD_LABEL={}", sh_single_quote(wd_label)),
        format!("IMCODES_WD_PLIST={}", sh_single_quote(&wd_plist)),
        format!("IMCODES_WD_PLIST_BACKUP={}", sh_single_quote(&wd_plist_backup_str)),
        format!("IMCODES_SRC_WD_PLIST={}", sh_single_quote(&src_wd_plist_str)),
        format!("IMCODES_HELPER_LABEL={}", sh_single_quote(input.helper_label)),
        format!("IMCODES_HELPER_PLIST={}", sh_single_quote(&helper_plist)),
        format!("IMCODES_VER={}", sh_single_quote(input.target_version)),
        format!("IMCODES_SHA={}", sh_single_quote(&input.expected_sha256.to_ascii_lowercase())),
        format!("IMCODES_OLD_PID={}", input.ctx.current_pid),
        format!("IMCODES_TIMEOUT_MS={}", input.health_timeout_ms),
        "IMCODES_WD_PAUSED=0".to_string(),
        "IMCODES_MAIN_STOPPED=0".to_string(),
        "IMCODES_BACKED_UP=0".to_string(),
        "IMCODES_APP_BACKED_UP=0".to_string(),
        "IMCODES_APP_SWAPPED=0".to_string(),
        "IMCODES_PLIST_BACKED_UP=0".to_string(),
        "IMCODES_WD_PLIST_BACKED_UP=0".to_string(),
        "IMCODES_MANIFEST_BACKED_UP=0".to_string(),
        "IMCODES_MANIFEST_COMMITTED=0".to_string(),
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
imcodes_realpath() {
  (
    d=$(dirname "$1" 2>/dev/null) || exit 1
    cd "$d" 2>/dev/null || exit 1
    printf '%s/%s' "$(pwd -P)" "$(basename "$1")"
  )
}
imcodes_pid_matches_target() {
  # $1 pid: confirm either the launchd unit currently owns $1 OR ps executable comm matches $IMCODES_DST or $IMCODES_OLD_DST
  case "$1" in ''|*[!0-9]*|0|1) return 1;; esac
  unit_pid=$(imcodes_launchd_pid)
  if [ "$unit_pid" = "$1" ]; then return 0; fi
  comm_path=$(ps -p "$1" -o comm= 2>/dev/null || true)
  [ -n "$comm_path" ] || return 1
  if [ "$comm_path" = "$IMCODES_DST" ] || [ "$comm_path" = "$IMCODES_OLD_DST" ]; then return 0; fi
  real_comm=$(imcodes_realpath "$comm_path")
  real_dst=$(imcodes_realpath "$IMCODES_DST")
  real_old=$(imcodes_realpath "$IMCODES_OLD_DST")
  if [ -n "$real_comm" ]; then
    [ -n "$real_dst" ] && [ "$real_comm" = "$real_dst" ] && return 0
    [ -n "$real_old" ] && [ "$real_comm" = "$real_old" ] && return 0
  fi
  return 1
}
imcodes_wait_unit_stopped_and_pid_exit() {
  # $1 pre_bootout_pid
  tries=0
  while [ "$tries" -lt 20 ]; do
    unit_loaded=0
    launchctl print "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1 && unit_loaded=1
    pid_alive=0
    case "$1" in ''|*[!0-9]*|0|1) :;; *)
      if kill -0 "$1" 2>/dev/null && imcodes_pid_matches_target "$1"; then pid_alive=1; fi
    ;; esac
    if [ "$unit_loaded" = "0" ] && [ "$pid_alive" = "0" ]; then return 0; fi
    sleep 0.5
    tries=$(( tries + 1 ))
  done
  case "$1" in ''|*[!0-9]*|0|1) :;; *)
    if kill -0 "$1" 2>/dev/null && imcodes_pid_matches_target "$1"; then
      kill -TERM "$1" 2>/dev/null || true
      sleep 1
    fi
    if kill -0 "$1" 2>/dev/null && imcodes_pid_matches_target "$1"; then
      kill -KILL "$1" 2>/dev/null || true
      sleep 1
    fi
    if kill -0 "$1" 2>/dev/null && imcodes_pid_matches_target "$1"; then
      return 1
    fi
  ;; esac
  if launchctl print "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1; then
    return 1
  fi
  return 0
}
imcodes_bootout_main() {
  cur_pid=$(imcodes_launchd_pid)
  if [ -z "$cur_pid" ] && imcodes_pid_matches_target "$IMCODES_OLD_PID"; then
    cur_pid="$IMCODES_OLD_PID"
  fi
  if launchctl print "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1; then
    launchctl bootout "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1 || true
  fi
  imcodes_wait_unit_stopped_and_pid_exit "$cur_pid" || return 1
  IMCODES_MAIN_STOPPED=1
  return 0
}
imcodes_start_main() {
  launchctl bootstrap "$IMCODES_DOMAIN" "$IMCODES_PLIST" >/dev/null 2>&1 || return 1
  launchctl kickstart -k "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1 || return 1
  return 0
}
imcodes_verify_staged() {
  if [ -n "$IMCODES_APP_SRC" ]; then
    [ -d "$IMCODES_APP_SRC" ] || { echo "staged_app_missing"; return 1; }
    [ -f "$IMCODES_SRC" ] || { echo "staged_binary_missing"; return 1; }
    if [ -n "$IMCODES_SHA" ] && [ "$(imcodes_sha256 "$IMCODES_SRC")" != "$IMCODES_SHA" ]; then
      echo "staged_sha256_mismatch"; return 1
    fi
    [ -x "$IMCODES_SRC" ] || chmod 755 "$IMCODES_SRC" 2>/dev/null || true
    if file -b "$IMCODES_SRC" 2>/dev/null | grep -q 'Mach-O'; then
      codesign --verify --deep --strict "$IMCODES_APP_SRC" >/dev/null 2>&1 || { echo "codesign_verify_failed"; return 1; }
    fi
    if [ -n "$IMCODES_SRC_PLIST" ] && [ ! -f "$IMCODES_SRC_PLIST" ]; then
      echo "staged_plist_missing"; return 1
    fi
    if [ -n "$IMCODES_SRC_WD_PLIST" ] && [ ! -f "$IMCODES_SRC_WD_PLIST" ]; then
      echo "staged_wd_plist_missing"; return 1
    fi
  else
    case "$IMCODES_DST" in
      *.app/Contents/MacOS/*) echo "sealed_app_bare_overwrite_forbidden"; return 1;;
    esac
    [ -f "$IMCODES_SRC" ] || { echo "staged_binary_missing"; return 1; }
    if [ -n "$IMCODES_SHA" ] && [ "$(imcodes_sha256 "$IMCODES_SRC")" != "$IMCODES_SHA" ]; then
      echo "staged_sha256_mismatch"; return 1
    fi
    chmod 755 "$IMCODES_SRC" 2>/dev/null || true
    if file -b "$IMCODES_SRC" 2>/dev/null | grep -q 'Mach-O'; then
      codesign --verify --strict "$IMCODES_SRC" >/dev/null 2>&1 || { echo "codesign_verify_failed"; return 1; }
    fi
  fi
  ver=$("$IMCODES_SRC" --version 2>/dev/null | tr -d '\r\n')
  [ $? -eq 0 ] || { echo "version_probe_failed"; return 1; }
  if [ "$IMCODES_VER" != "latest" ] && [ "$ver" != "$IMCODES_VER" ]; then
    echo "version_probe_mismatch"; return 1
  fi
  return 0
}
imcodes_copy_dir_preserve() {
  if [ -x /usr/bin/ditto ]; then
    /usr/bin/ditto "$1" "$2" 2>/dev/null && return 0
  fi
  cp -Rp "$1" "$2" 2>/dev/null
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
  rb_reason="$1"
  if ! imcodes_bootout_main; then
    # Stop invariant violated: do NOT overwrite binary/bundle/plist/manifest or launchctl start while old/new process
    # may still be running; preserve backup on disk and surface failure cleanly.
    fid="rb-$(date +%s)-$$"
    imcodes_write_result false false "$rb_reason:stop_failed" "$fid" || true
    imcodes_cleanup
    return 1
  fi
  rolled="false"
  should_start=0
  if [ -n "$IMCODES_APP_DST" ]; then
    plist_ok=1
    if [ "$IMCODES_PLIST_BACKED_UP" = "1" ] && [ -f "$IMCODES_PLIST_BACKUP" ]; then
      cp -p "$IMCODES_PLIST_BACKUP" "$IMCODES_PLIST.rb.$$" 2>/dev/null && mv -f "$IMCODES_PLIST.rb.$$" "$IMCODES_PLIST" 2>/dev/null || {
        rm -f -- "$IMCODES_PLIST.rb.$$" 2>/dev/null || true
        plist_ok=0
      }
    fi
    if [ "$IMCODES_WD_PLIST_BACKED_UP" = "1" ] && [ -f "$IMCODES_WD_PLIST_BACKUP" ]; then
      cp -p "$IMCODES_WD_PLIST_BACKUP" "$IMCODES_WD_PLIST.rb.$$" 2>/dev/null && mv -f "$IMCODES_WD_PLIST.rb.$$" "$IMCODES_WD_PLIST" 2>/dev/null || {
        rm -f -- "$IMCODES_WD_PLIST.rb.$$" 2>/dev/null || true
        plist_ok=0
      }
    fi
    if [ "$IMCODES_APP_BACKED_UP" = "1" ] && [ -d "$IMCODES_APP_BACKUP" ]; then
      rm -rf -- "$IMCODES_APP_DST" 2>/dev/null || true
      if mv -f "$IMCODES_APP_BACKUP" "$IMCODES_APP_DST" 2>/dev/null && [ "$plist_ok" = "1" ]; then
        rolled="true"
        should_start=1
      fi
    elif [ "$IMCODES_APP_SWAPPED" = "1" ]; then
      rm -rf -- "$IMCODES_APP_DST" 2>/dev/null || true
      if [ -f "$IMCODES_OLD_DST" ] && [ "$plist_ok" = "1" ]; then
        rolled="true"
        should_start=1
      fi
    elif [ "$IMCODES_MAIN_STOPPED" = "1" ] && [ -f "$IMCODES_OLD_DST" ] && [ "$plist_ok" = "1" ]; then
      should_start=1
    fi
    if [ "$rolled" = "true" ] && [ "$IMCODES_MANIFEST_COMMITTED" = "1" ]; then
      if [ "$IMCODES_MANIFEST_BACKED_UP" = "1" ] && [ -f "$IMCODES_MANIFEST_BACKUP" ]; then
        mv -f "$IMCODES_MANIFEST_BACKUP" "$IMCODES_MANIFEST" 2>/dev/null || true
      else
        rm -f -- "$IMCODES_MANIFEST" 2>/dev/null || true
      fi
    fi
  elif [ "$IMCODES_BACKED_UP" = "1" ] && [ -f "$IMCODES_BACKUP" ]; then
    if (ln -f "$IMCODES_BACKUP" "$IMCODES_DST.rollback" 2>/dev/null || cp -p "$IMCODES_BACKUP" "$IMCODES_DST.rollback") && \
      mv -f "$IMCODES_DST.rollback" "$IMCODES_DST"; then
      rolled="true"
      should_start=1
      if [ "$IMCODES_MANIFEST_COMMITTED" = "1" ]; then
        if [ "$IMCODES_MANIFEST_BACKED_UP" = "1" ] && [ -f "$IMCODES_MANIFEST_BACKUP" ]; then
          mv -f "$IMCODES_MANIFEST_BACKUP" "$IMCODES_MANIFEST" 2>/dev/null || true
        else
          rm -f -- "$IMCODES_MANIFEST" 2>/dev/null || true
        fi
      fi
    fi
  elif [ "$IMCODES_BACKED_UP" = "0" ] && [ "$IMCODES_MAIN_STOPPED" = "1" ] && [ -f "$IMCODES_DST" ]; then
    # Service stopped before any backup/swap occurred; untouched binary must still be restarted
    should_start=1
  fi
  if [ "$should_start" = "1" ]; then
    imcodes_start_main || rb_reason="$rb_reason:recovery_start_failed"
  fi
  fid="rb-$(date +%s)-$$"
  imcodes_write_result false "$rolled" "$rb_reason" "$fid" || true
  imcodes_cleanup
  return 1
}

# Phase 1: Preflight before touching running service or watchdog
sleep 1
preflight_err=$(imcodes_verify_staged)
if [ $? -ne 0 ]; then
  fid="pf-$(date +%s)-$$"
  imcodes_write_result false false "$preflight_err" "$fid" || true
  if [ -n "$IMCODES_OLD_PID" ] && imcodes_pid_matches_target "$IMCODES_OLD_PID" && kill -0 "$IMCODES_OLD_PID" 2>/dev/null; then
    :
  elif [ -z "$(imcodes_launchd_pid)" ] && { [ -f "$IMCODES_OLD_DST" ] || [ -f "$IMCODES_DST" ]; }; then
    if launchctl print "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1; then
      launchctl kickstart -k "$IMCODES_DOMAIN/$IMCODES_LABEL" >/dev/null 2>&1 || imcodes_start_main || true
    else
      imcodes_start_main || true
    fi
  fi
  imcodes_cleanup
  exit 1
fi

# Phase 2: Pause watchdog if loaded, then bootout main unit and confirm exact PID exit
if [ -n "$IMCODES_WD_LABEL" ] && launchctl print "$IMCODES_DOMAIN/$IMCODES_WD_LABEL" >/dev/null 2>&1; then
  launchctl bootout "$IMCODES_DOMAIN/$IMCODES_WD_LABEL" >/dev/null 2>&1 || true
  if launchctl print "$IMCODES_DOMAIN/$IMCODES_WD_LABEL" >/dev/null 2>&1; then
    fid="wd-$(date +%s)-$$"
    imcodes_write_result false false "watchdog_bootout_failed" "$fid" || true
    imcodes_cleanup
    exit 1
  fi
  IMCODES_WD_PAUSED=1
fi
imcodes_bootout_main || {
  imcodes_rollback "main_bootout_failed"; exit 1
}

# Phase 3: Backup binary/bundle, plists & manifest before atomic swap
if [ -f "$IMCODES_MANIFEST" ]; then
  rm -f -- "$IMCODES_MANIFEST_BACKUP" 2>/dev/null || true
  cp -p "$IMCODES_MANIFEST" "$IMCODES_MANIFEST_BACKUP" || {
    imcodes_rollback "manifest_backup_failed"; exit 1
  }
  IMCODES_MANIFEST_BACKED_UP=1
fi

if [ -n "$IMCODES_APP_DST" ]; then
  if [ -d "$IMCODES_APP_DST" ]; then
    rm -rf -- "$IMCODES_APP_BACKUP" 2>/dev/null || true
    mv -f "$IMCODES_APP_DST" "$IMCODES_APP_BACKUP" || {
      imcodes_rollback "app_backup_failed"; exit 1
    }
    IMCODES_APP_BACKED_UP=1
  fi
  if [ -n "$IMCODES_SRC_PLIST" ] && [ -f "$IMCODES_PLIST" ]; then
    rm -f -- "$IMCODES_PLIST_BACKUP" 2>/dev/null || true
    cp -p "$IMCODES_PLIST" "$IMCODES_PLIST_BACKUP" || {
      imcodes_rollback "plist_backup_failed"; exit 1
    }
    IMCODES_PLIST_BACKED_UP=1
  fi
  if [ -n "$IMCODES_SRC_WD_PLIST" ] && [ -n "$IMCODES_WD_PLIST" ] && [ -f "$IMCODES_WD_PLIST" ]; then
    rm -f -- "$IMCODES_WD_PLIST_BACKUP" 2>/dev/null || true
    cp -p "$IMCODES_WD_PLIST" "$IMCODES_WD_PLIST_BACKUP" || {
      imcodes_rollback "wd_plist_backup_failed"; exit 1
    }
    IMCODES_WD_PLIST_BACKED_UP=1
  fi

  pending_app="$IMCODES_APP_DST.pending-$$"
  rm -rf -- "$pending_app" 2>/dev/null || true
  imcodes_copy_dir_preserve "$IMCODES_APP_SRC" "$pending_app" || {
    rm -rf -- "$pending_app" 2>/dev/null || true
    imcodes_rollback "stage_app_copy_failed"; exit 1
  }
  pending_app_exe="$pending_app/Contents/MacOS/$(basename "$IMCODES_DST")"
  [ -x "$pending_app_exe" ] || chmod 755 "$pending_app_exe" 2>/dev/null || true
  if file -b "$pending_app_exe" 2>/dev/null | grep -q 'Mach-O'; then
    codesign --verify --deep --strict "$pending_app" >/dev/null 2>&1 || {
      rm -rf -- "$pending_app" 2>/dev/null || true
      imcodes_rollback "pending_codesign_failed"; exit 1
    }
  fi
  mv -f "$pending_app" "$IMCODES_APP_DST" || {
    rm -rf -- "$pending_app" 2>/dev/null || true
    imcodes_rollback "atomic_app_swap_failed"; exit 1
  }
  IMCODES_APP_SWAPPED=1

  if [ -n "$IMCODES_SRC_PLIST" ]; then
    pending_plist="$IMCODES_PLIST.pending-$$"
    (cp -f "$IMCODES_SRC_PLIST" "$pending_plist" && chmod 644 "$pending_plist" && mv -f "$pending_plist" "$IMCODES_PLIST") || {
      rm -f -- "$pending_plist" 2>/dev/null || true
      imcodes_rollback "plist_swap_failed"; exit 1
    }
  fi
  if [ -n "$IMCODES_SRC_WD_PLIST" ] && [ -n "$IMCODES_WD_PLIST" ]; then
    pending_wd="$IMCODES_WD_PLIST.pending-$$"
    (cp -f "$IMCODES_SRC_WD_PLIST" "$pending_wd" && chmod 644 "$pending_wd" && mv -f "$pending_wd" "$IMCODES_WD_PLIST") || {
      rm -f -- "$pending_wd" 2>/dev/null || true
      imcodes_rollback "wd_plist_swap_failed"; exit 1
    }
  fi
else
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
fi

# Phase 4: Start updated unit & confirm launchd PID + fresh health-lease across stability window
rm -f -- "$IMCODES_LEASE" "$IMCODES_LIVENESS" 2>/dev/null || true
started_ms=$(imcodes_wall_ms)
imcodes_start_main || {
  imcodes_rollback "launchctl_start_failed"; exit 1
}

elapsed_ms=0
healthy=0
while [ "$elapsed_ms" -lt "$IMCODES_TIMEOUT_MS" ]; do
  new_pid=$(imcodes_launchd_pid)
  if [ -n "$new_pid" ] && kill -0 "$new_pid" 2>/dev/null && [ -f "$IMCODES_LEASE" ]; then
    lease_pid=$(sed -n 's/.*"pid":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    lease_at=$(sed -n 's/.*"updatedAt":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    lease_ver=$(sed -n 's/.*"version":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$IMCODES_LEASE" 2>/dev/null | head -n 1)
    if [ "$lease_ver" = "1" ] && [ "$lease_pid" = "$new_pid" ] && [ -n "$lease_at" ] && [ "$lease_at" -ge "$started_ms" ]; then
      sleep 2
      stable_pid=$(imcodes_launchd_pid)
      if [ "$stable_pid" = "$new_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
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

# Phase 5: Commit manifest & result BEFORE removing backups
if [ -f "$IMCODES_SRC_MANIFEST" ]; then
  tmp_man="$IMCODES_MANIFEST.pending-$$"
  if ! (cp -f "$IMCODES_SRC_MANIFEST" "$tmp_man" && mv -f "$tmp_man" "$IMCODES_MANIFEST"); then
    rm -f -- "$tmp_man" 2>/dev/null || true
    imcodes_rollback "manifest_commit_failed"
    exit 1
  fi
  IMCODES_MANIFEST_COMMITTED=1
fi
if ! imcodes_write_result true false "" ""; then
  imcodes_rollback "result_commit_failed"
  exit 1
fi
rm -f -- "$IMCODES_BACKUP" "$IMCODES_MANIFEST_BACKUP" "$IMCODES_PLIST_BACKUP" "$IMCODES_WD_PLIST_BACKUP" 2>/dev/null || true
if [ -n "$IMCODES_APP_BACKUP" ]; then rm -rf -- "$IMCODES_APP_BACKUP" 2>/dev/null || true; fi
if [ -n "$IMCODES_APP_DST" ] && [ -n "$IMCODES_OLD_DST" ] && [ "$IMCODES_OLD_DST" != "$IMCODES_DST" ]; then
  case "$IMCODES_OLD_DST" in
    "$IMCODES_APP_DST"/*) :;;
    *) rm -f -- "$IMCODES_OLD_DST" 2>/dev/null || true;;
  esac
fi
imcodes_cleanup
exit 0"#
            .to_string(),
    ];
    lines.join("\n") + "\n"
}

#[allow(dead_code)]
pub const WINDOWS_HELPER_HANDSHAKE_TIMEOUT_MS: u64 = 20_000;

#[allow(dead_code)]
pub struct WindowsHelperLaunch<'a> {
    pub use_scheduled_task: bool,
    pub transient_task_name: &'a str,
    pub handoff_token: &'a str,
    pub task_xml_path: &'a Path,
    pub script_path: &'a Path,
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub fn launch_windows_self_upgrade_with(
    cfg: &EdgeConfig,
    current_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
    expected_signer_sha256: Option<&str>,
    win_ctx: &WindowsUpgradeContext,
    handshake_timeout: Duration,
    start_helper: &dyn Fn(&WindowsHelperLaunch<'_>) -> Result<(), String>,
    abort_helper: &dyn Fn(&str),
) -> Result<(), String> {
    // Synchronous preflight BEFORE touching tasks or exiting the parent daemon.
    if staged_bin.is_file() {
        probe_binary_version(staged_bin, target_version, DEFAULT_VERSION_PROBE_TIMEOUT_MS)?;
    }

    let staged_manifest_path = staging_dir.join("manifest.json");
    atomic_write_json(&staged_manifest_path, manifest)?;

    let short_id = Uuid::new_v4().simple().to_string();
    let transient_task_name = format!("imcodes-node-upgrader-{}", &short_id[..12]);
    let handoff_token = Uuid::new_v4().simple().to_string();
    let script_path = staging_dir.join("upgrade.ps1");
    let task_xml_path = staging_dir.join("upgrade-task.xml");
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
        use_scheduled_task: win_ctx.use_scheduled_task,
        task_name: &win_ctx.task_name,
        watchdog_task_name: win_ctx.watchdog_task_name.as_deref(),
        transient_task_name: &transient_task_name,
        handoff_token: &handoff_token,
        health_timeout_ms: WINDOWS_HEALTH_VERIFY_TIMEOUT_MS,
        old_pid: std::process::id(),
    });
    let mut ps_bytes = vec![0xEF, 0xBB, 0xBF];
    ps_bytes.extend_from_slice(ps_script.as_bytes());
    atomic_write_bytes(&script_path, &ps_bytes, false)?;

    if win_ctx.use_scheduled_task {
        let xml = render_windows_upgrade_task_xml(&script_path);
        atomic_write_bytes(&task_xml_path, &encode_utf16_le_bom(&xml), false)?;
    }

    start_helper(&WindowsHelperLaunch {
        use_scheduled_task: win_ctx.use_scheduled_task,
        transient_task_name: &transient_task_name,
        handoff_token: &handoff_token,
        task_xml_path: &task_xml_path,
        script_path: &script_path,
    })?;

    // True two-way handshake BEFORE allowing parent daemon to shut down:
    // helper must write matching `helper.ready` before deadline AND parent confirms
    // with atomic `parent.confirm`. Any failure or timeout writes `parent.abort`,
    // never writes `parent.confirm`, and invokes `abort_helper`.
    let ready_path = staging_dir.join("helper.ready");
    let failed_path = staging_dir.join("helper.failed");
    let confirm_path = staging_dir.join("parent.confirm");
    let abort_path = staging_dir.join("parent.abort");
    let deadline = std::time::Instant::now() + handshake_timeout;
    loop {
        if let Ok(reason) = fs::read_to_string(&failed_path) {
            let _ = atomic_write_bytes(&abort_path, handoff_token.as_bytes(), false);
            abort_helper(&transient_task_name);
            let trimmed = reason.trim();
            return Err(if trimmed.is_empty() {
                "windows_helper_preflight_failed".to_string()
            } else {
                trimmed.to_string()
            });
        }
        if let Ok(token) = fs::read_to_string(&ready_path) {
            if token.trim() == handoff_token {
                if let Err(e) = atomic_write_bytes(&confirm_path, handoff_token.as_bytes(), false) {
                    let _ = atomic_write_bytes(&abort_path, handoff_token.as_bytes(), false);
                    abort_helper(&transient_task_name);
                    return Err(format!("windows_helper_confirm_write:{e}"));
                }
                return Ok(());
            }
        }
        if std::time::Instant::now() >= deadline {
            let _ = atomic_write_bytes(&abort_path, handoff_token.as_bytes(), false);
            abort_helper(&transient_task_name);
            return Err("windows_helper_handshake_timeout".to_string());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(target_os = "windows")]
#[allow(clippy::too_many_arguments)]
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

    let win_dir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_string());
    let schtasks_exe = PathBuf::from(&win_dir).join("System32").join("schtasks.exe");
    let powershell_exe = PathBuf::from(&win_dir)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");

    let (default_state_dir, default_cred_path) = crate::config::resolve_default_edge_paths(None, None);
    let task_is_active = if cfg.binary_path.is_none() {
        let task_escaped = ps_single_quote(crate::config::SERVICE_WINDOWS_TASK);
        let ps_state_cmd = format!(
            "$t = Get-ScheduledTask -TaskName {task_escaped} -ErrorAction SilentlyContinue; \
             if ($t -and [int]$t.State -eq 4) {{ exit 0 }} else {{ exit 1 }}"
        );
        std::process::Command::new(&powershell_exe)
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps_state_cmd])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    } else {
        false
    };

    let win_ctx = detect_windows_upgrade_context_with(
        cfg.binary_path.is_some(),
        current_exe,
        &cfg.state_dir,
        &cfg.credential_path,
        &default_state_dir,
        &default_cred_path,
        task_is_active,
        &|task_name| {
            let out = std::process::Command::new(&schtasks_exe)
                .args(["/Query", "/XML", "/TN", task_name])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            Some(decode_schtasks_xml_bytes(&out.stdout))
        },
    );

    let standalone_child: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);
    launch_windows_self_upgrade_with(
        cfg,
        current_exe,
        staged_bin,
        staging_dir,
        manifest_path,
        manifest,
        target_version,
        expected_sha256,
        expected_signer_sha256,
        &win_ctx,
        Duration::from_millis(WINDOWS_HELPER_HANDSHAKE_TIMEOUT_MS),
        &|launch| {
            if launch.use_scheduled_task {
                let create_out = std::process::Command::new(&schtasks_exe)
                    .args([
                        "/Create",
                        "/TN",
                        launch.transient_task_name,
                        "/XML",
                        &launch.task_xml_path.to_string_lossy(),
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
                    .args(["/Run", "/TN", launch.transient_task_name])
                    .stdin(Stdio::null())
                    .output()
                    .map_err(|e| format!("schtasks_run:{e}"))?;
                if !run_out.status.success() {
                    let _ = std::process::Command::new(&schtasks_exe)
                        .args(["/Delete", "/TN", launch.transient_task_name, "/F"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                    return Err(format!(
                        "schtasks_run_failed:{}",
                        String::from_utf8_lossy(&run_out.stderr).trim()
                    ));
                }
                Ok(())
            } else {
                let child = std::process::Command::new(&powershell_exe)
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        &launch.script_path.to_string_lossy(),
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW)
                    .spawn()
                    .map_err(|e| format!("windows_upgrader_spawn:{e}"))?;
                *standalone_child.lock().unwrap() = Some(child);
                Ok(())
            }
        },
        &|transient_task| {
            if win_ctx.use_scheduled_task {
                let _ = std::process::Command::new(&schtasks_exe)
                    .args(["/End", "/TN", transient_task])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let _ = std::process::Command::new(&schtasks_exe)
                    .args(["/Delete", "/TN", transient_task, "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            } else if let Some(mut child) = standalone_child.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        },
    )
}

#[cfg(any(target_os = "macos", test))]
fn decide_macos_app_archive_fallback(
    current_exe: Option<&Path>,
    reason: &str,
) -> Result<(), &'static str> {
    if reason != "artifact_http_404" && reason != "artifact_http_400" {
        return Err("fail_closed");
    }
    if current_exe.is_some_and(|p| macos_app_bundle_root_for_executable(p).is_some()) {
        return Err("macos_app_archive_required");
    }
    Ok(())
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub fn launch_macos_launchd_upgrade_with_bundle(
    ctx: &MacosLaunchdContext,
    cfg: &EdgeConfig,
    current_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
    bundle_migration: Option<&MacosLaunchdBundleMigration<'_>>,
    run_launchctl: &dyn Fn(&[&str]) -> Result<(), String>,
    spawn_detached: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    if bundle_migration.is_none() && macos_app_bundle_root_for_executable(current_exe).is_some() {
        return Err("macos_sealed_app_bare_overwrite_forbidden".to_string());
    }
    // Synchronous preflight BEFORE registering/starting launchd helper or exiting parent daemon
    if staged_bin.is_file() {
        probe_binary_version(staged_bin, target_version, DEFAULT_VERSION_PROBE_TIMEOUT_MS)?;
        #[cfg(target_os = "macos")]
        {
            let file_out = std::process::Command::new("/usr/bin/file")
                .args(["-b"])
                .arg(staged_bin)
                .output()
                .ok();
            if file_out
                .as_ref()
                .is_some_and(|o| String::from_utf8_lossy(&o.stdout).contains("Mach-O"))
            {
                let cs_ok = if let Some(m) = bundle_migration {
                    std::process::Command::new("/usr/bin/codesign")
                        .args(["--verify", "--deep", "--strict"])
                        .arg(m.staged_app_bundle)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                } else {
                    std::process::Command::new("/usr/bin/codesign")
                        .args(["--verify", "--strict"])
                        .arg(staged_bin)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                };
                if !cs_ok {
                    return Err("codesign_verify_failed".to_string());
                }
            }
        }
    }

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

    let script = render_macos_launchd_upgrade_script_with_bundle(
        &MacosLaunchdUpgradeScriptInput {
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
        },
        bundle_migration,
    );
    atomic_write_bytes(&script_path, script.as_bytes(), true)?;
    let plist_body = render_macos_upgrader_plist(&helper_label, &script_path, &log_path);
    atomic_write_bytes(&helper_plist_path, plist_body.as_bytes(), false)?;

    let helper_plist_str = helper_plist_path.to_string_lossy().into_owned();
    let helper_target = format!("{}/{}", ctx.domain, helper_label);
    if run_launchctl(&["bootstrap", &ctx.domain, &helper_plist_str]).is_ok() {
        // Single deterministic start (`RunAtLoad=false` in helper plist so kickstart starts it once)
        if let Err(err) = run_launchctl(&["kickstart", &helper_target]) {
            let _ = run_launchctl(&["bootout", &helper_target]);
            let _ = fs::remove_file(&helper_plist_path);
            return Err(format!("macos_helper_kickstart:{err}"));
        }
        return Ok(());
    }

    let _ = fs::remove_file(&helper_plist_path);
    // Fallback only when launchctl bootstrap failed: detached session outside caller's wait tree
    let fallback_script = render_macos_launchd_upgrade_script_with_bundle(
        &MacosLaunchdUpgradeScriptInput {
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
        },
        bundle_migration,
    );
    atomic_write_bytes(&script_path, fallback_script.as_bytes(), true)?;
    spawn_detached(&script_path)
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub fn launch_macos_launchd_upgrade_with(
    ctx: &MacosLaunchdContext,
    cfg: &EdgeConfig,
    current_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
    run_launchctl: &dyn Fn(&[&str]) -> Result<(), String>,
    spawn_detached: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    launch_macos_launchd_upgrade_with_bundle(
        ctx,
        cfg,
        current_exe,
        staged_bin,
        staging_dir,
        manifest_path,
        manifest,
        target_version,
        expected_sha256,
        None,
        run_launchctl,
        spawn_detached,
    )
}

#[cfg(target_os = "macos")]
#[allow(clippy::too_many_arguments)]
fn launch_macos_launchd_upgrade_bundle(
    ctx: &MacosLaunchdContext,
    cfg: &EdgeConfig,
    target_exe: &Path,
    staged_bin: &Path,
    staging_dir: &Path,
    manifest_path: &Path,
    manifest: &ArtifactManifest,
    target_version: &str,
    expected_sha256: &str,
    bundle_migration: Option<&MacosLaunchdBundleMigration<'_>>,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;

    launch_macos_launchd_upgrade_with_bundle(
        ctx,
        cfg,
        target_exe,
        staged_bin,
        staging_dir,
        manifest_path,
        manifest,
        target_version,
        expected_sha256,
        bundle_migration,
        &|args| {
            let out = std::process::Command::new("/bin/launchctl")
                .args(args)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("launchctl_exec:{e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(())
        },
        &|script_path| {
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.arg(script_path)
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
                .map(|_| ())
                .map_err(|e| format!("macos_upgrader_spawn:{e}"))
        },
    )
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
    post_upgrade_exit_delay: Duration,
    exit_handler: Arc<dyn Fn(i32) + Send + Sync>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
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
        #[cfg(not(test))]
        let exit_handler: Arc<dyn Fn(i32) + Send + Sync> = Arc::new(|code| std::process::exit(code));
        #[cfg(test)]
        let exit_handler: Arc<dyn Fn(i32) + Send + Sync> = Arc::new(|_code| {});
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
            post_upgrade_exit_delay: POST_UPGRADE_HARD_EXIT_TIMEOUT,
            exit_handler,
            instance_lock: None,
        }
    }

    pub fn with_instance_lock(
        mut self,
        instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
    ) -> Self {
        self.instance_lock = instance_lock;
        self
    }

    pub fn is_in_flight(&self) -> bool {
        *self.in_flight_rx.borrow()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub fn with_exit_watchdog_for_test(
        mut self,
        delay: Duration,
        handler: Arc<dyn Fn(i32) + Send + Sync>,
    ) -> Self {
        self.post_upgrade_exit_delay = delay;
        self.exit_handler = handler;
        self
    }

    fn trigger_post_upgrade_shutdown(&self, shutdown_tx: &watch::Sender<bool>) {
        if let Some(ref lock) = self.instance_lock {
            lock.release();
        }
        let _ = shutdown_tx.send(true);
        let delay = self.post_upgrade_exit_delay;
        let exit_fn = Arc::clone(&self.exit_handler);
        // Independent OS watchdog guarantees the superseded process terminates even if
        // async shutdown tasks, sockets, or spawn_blocking threads stall.
        let _ = std::thread::Builder::new()
            .name("imcodes-upgrade-exit-watchdog".to_string())
            .spawn(move || {
                std::thread::sleep(delay);
                exit_fn(0);
            });
    }

    #[cfg(not(target_os = "windows"))]
    fn reacquire_lock_on_rollback_or_yield(
        &self,
        current_exe: &Path,
        shutdown_tx: &watch::Sender<bool>,
    ) -> bool {
        let Some(ref lock) = self.instance_lock else {
            return true;
        };
        match lock.reacquire(&self.cfg, current_exe) {
            Ok(()) => true,
            Err(conflict) => {
                eprintln!(
                    "imcodes-edge: rollback failed to re-acquire state_dir instance lock (holder_pid={:?}, err={:?}); stopping networking and exiting",
                    conflict.holder.as_ref().map(|h| h.pid),
                    conflict.error,
                );
                self.trigger_post_upgrade_shutdown(shutdown_tx);
                false
            }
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

        #[cfg(target_os = "macos")]
        let current_exe_probe = self
            .cfg
            .binary_path
            .clone()
            .or_else(|| std::env::current_exe().ok())
            .and_then(|p| resolve_safe_upgrade_target_exe(&p).ok());
        #[cfg(target_os = "macos")]
        let macos_launchd_ctx = if self.cfg.binary_path.is_none() {
            tokio::task::spawn_blocking(detect_macos_launchd_context)
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        #[cfg(target_os = "macos")]
        if macos_launchd_ctx.is_none()
            && current_exe_probe
                .as_deref()
                .is_some_and(|p| macos_app_bundle_root_for_executable(p).is_some())
        {
            return Err(block(
                "macos_sealed_app_bare_overwrite_forbidden".to_string(),
                None,
            ));
        }

        #[allow(unused_mut)]
        let mut downloaded_app_archive = false;
        #[allow(unused_mut)]
        let mut download_file = expected_file;
        #[cfg(target_os = "macos")]
        let (hdrs, bytes) = if macos_launchd_ctx.is_some() {
            let app_cfg = crate::config::macos_node_app_config();
            let app_archive_name = app_cfg.app_archive_filename.as_str();
            let app_url = format!(
                "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset={}",
                cred.server_id,
                app_cfg.app_asset
            );
            match download_verified_artifact(
                &client,
                &app_url,
                &cred,
                os,
                arch,
                app_archive_name,
                target_version,
                false,
                ORIGIN_TRANSIENT_RETRY_DELAYS_MS,
                &mut auth_rx,
            )
            .await
            {
                Ok(res) => {
                    downloaded_app_archive = true;
                    download_file = app_archive_name;
                    res
                }
                Err((reason, parsed_ver)) => match decide_macos_app_archive_fallback(
                    current_exe_probe.as_deref(),
                    &reason,
                ) {
                    Ok(()) => {
                        let artifact_url = format!(
                            "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
                            cred.server_id
                        );
                        download_verified_artifact(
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
                        })?
                    }
                    Err("macos_app_archive_required") => {
                        return Err(block(
                            "macos_app_archive_required".to_string(),
                            parsed_ver.as_deref(),
                        ));
                    }
                    Err(_) => {
                        return Err(if reason == "session_revoked" {
                            ExecuteUpgradeError::SessionRevoked
                        } else {
                            block(reason, parsed_ver.as_deref())
                        });
                    }
                },
            }
        } else {
            let artifact_url = format!(
                "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
                cred.server_id
            );
            download_verified_artifact(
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
            })?
        };
        #[cfg(not(target_os = "macos"))]
        let (hdrs, bytes) = {
            let artifact_url = format!(
                "{origin}/api/enroll/v2/node-artifact?serverId={}&os={os}&arch={artifact_arch}&abiProfile={ABI_PROFILE_EDGE}&asset=node",
                cred.server_id
            );
            download_verified_artifact(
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
            })?
        };
        let resolved_version = hdrs.version.clone();

        if !*auth_rx.borrow() {
            return Err(ExecuteUpgradeError::SessionRevoked);
        }

        let staging_dir = std::env::temp_dir().join(format!("imcodes-edge-upgrade-{}", Uuid::new_v4()));
        fs::create_dir_all(&staging_dir)
            .map_err(|e| block(format!("mkdir_stage:{e}"), Some(&resolved_version)))?;
        let staged_download = staging_dir.join(download_file);
        if let Err(e) = atomic_write_bytes(&staged_download, &bytes, !downloaded_app_archive) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(block(e, Some(&resolved_version)));
        }

        if let Err(e) = verify_downloaded_artifact_bytes(
            &hdrs,
            &bytes,
            os,
            if os == "win" { Some(&staged_download) } else { None },
        ) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(block(e, Some(&resolved_version)));
        }

        #[cfg(target_os = "macos")]
        let (staged_bin, staged_app_bundle, manifest_file_name, manifest_size, manifest_sha256) =
            if downloaded_app_archive {
                let archive_for_extract = staged_download.clone();
                let extract_dir = staging_dir.join("app-extract");
                let ver_for_extract = resolved_version.clone();
                let extract_res = tokio::task::spawn_blocking(move || {
                    extract_and_verify_macos_node_app_archive(
                        &archive_for_extract,
                        &extract_dir,
                        &ver_for_extract,
                    )
                })
                .await
                .map_err(|e| {
                    let _ = fs::remove_dir_all(&staging_dir);
                    block(format!("macos_app_extract_join:{e}"), Some(&resolved_version))
                })?;
                let (bundle_dir, inner_exe, inner_sha256) = match extract_res {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = fs::remove_dir_all(&staging_dir);
                        return Err(block(e, Some(&resolved_version)));
                    }
                };
                let inner_size = fs::metadata(&inner_exe).map(|m| m.len()).unwrap_or(0);
                let _ = fs::remove_file(&staged_download);
                (
                    inner_exe,
                    Some(bundle_dir),
                    crate::config::macos_node_app_config().executable_name.as_str(),
                    inner_size,
                    inner_sha256,
                )
            } else {
                (
                    staged_download,
                    None,
                    expected_file,
                    bytes.len() as u64,
                    hdrs.sha256.clone(),
                )
            };
        #[cfg(not(target_os = "macos"))]
        let (staged_bin, manifest_file_name, manifest_size, manifest_sha256) = (
            staged_download,
            expected_file,
            bytes.len() as u64,
            hdrs.sha256.clone(),
        );

        let raw_current_exe = self
            .cfg
            .binary_path
            .clone()
            .or_else(|| std::env::current_exe().ok())
            .ok_or_else(|| {
                let _ = fs::remove_dir_all(&staging_dir);
                block("missing_current_exe".to_string(), Some(&resolved_version))
            })?;
        let _ = cleanup_stale_deleted_upgrade_artifacts(&raw_current_exe);
        let current_exe = resolve_safe_upgrade_target_exe(&raw_current_exe).map_err(|reason| {
            let _ = fs::remove_dir_all(&staging_dir);
            block(reason.to_string(), Some(&resolved_version))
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
                file_name: manifest_file_name.to_string(),
                os: os.to_string(),
                arch: artifact_arch.to_string(),
                abi_profile: ABI_PROFILE_EDGE.to_string(),
                size: manifest_size,
                sha256: manifest_sha256.clone(),
                authenticode_signer_sha256: hdrs.authenticode_signer_sha256.clone(),
            },
        };

        let _ = outbound_tx.send(json!({
            "type": "daemon.upgrading",
            "targetVersion": hdrs.version,
            "sha256": hdrs.sha256,
        }));
        tokio::time::sleep(Duration::from_millis(40)).await;

        let target_ver = hdrs.version.clone();
        let target_ver_for_err = target_ver.clone();
        let manifest_path = manifest_path_for_executable(&current_exe);

        // Synchronously stop any warm/idle RD worker child BEFORE OS handoff.
        // Do NOT assert `shutdown_tx` until handoff or helper launch succeeds, so any
        // pre-handoff failure keeps the running node connected and alive on WS.
        if let Err(reason) = self.bridge.shutdown_for_upgrade().await {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(block(reason, Some(&target_ver_for_err)));
        }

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
            .map_err(|e| {
                self.bridge.cancel_upgrade_shutdown();
                ExecuteUpgradeError::Blocked {
                    target_version: target_ver_for_err.clone(),
                    reason: format!("upgrade_join:{e}"),
                    rolled_back: false,
                    persisted_failure_id: None,
                }
            })?;
            return match launch_res {
                Ok(()) => {
                    self.trigger_post_upgrade_shutdown(shutdown_tx);
                    Ok(())
                }
                Err(reason) => {
                    self.bridge.cancel_upgrade_shutdown();
                    Err(ExecuteUpgradeError::Blocked {
                        target_version: target_ver_for_err,
                        reason,
                        rolled_back: false,
                        persisted_failure_id: None,
                    })
                }
            };
        }

        #[cfg(target_os = "macos")]
        if let Some(ctx) = macos_launchd_ctx {
            let cfg_clone = self.cfg.clone();
            let sha_expected = manifest_sha256.clone();
            let launch_res = tokio::task::spawn_blocking(move || {
                if let Some(ref staged_app) = staged_app_bundle {
                    let target_app_bundle = crate::config::resolve_macos_target_app_bundle(&current_exe);
                    let target_exe = crate::config::macos_node_app_bundle_executable(&target_app_bundle);
                    let target_manifest_path = manifest_path_for_executable(&target_exe);
                    let staged_plist_path = {
                        let orig = fs::read_to_string(&ctx.plist_path)
                            .map_err(|e| format!("read_main_plist:{e}"))?;
                        let rewritten = rewrite_macos_plist_program_executable(&orig, &target_exe)?;
                        if rewritten != orig {
                            let p = staging_dir.join("main.plist.pending");
                            atomic_write_bytes(&p, rewritten.as_bytes(), false)?;
                            Some(p)
                        } else {
                            None
                        }
                    };
                    let staged_wd_plist_path = if let Some(ref wd_path) = ctx.watchdog_plist_path {
                        if wd_path.is_file() {
                            let orig = fs::read_to_string(wd_path)
                                .map_err(|e| format!("read_wd_plist:{e}"))?;
                            let rewritten =
                                rewrite_macos_plist_program_executable(&orig, &target_exe)?;
                            if rewritten != orig {
                                let p = staging_dir.join("watchdog.plist.pending");
                                atomic_write_bytes(&p, rewritten.as_bytes(), false)?;
                                Some(p)
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    let migration = MacosLaunchdBundleMigration {
                        old_exe: &current_exe,
                        target_app_bundle: &target_app_bundle,
                        staged_app_bundle: staged_app,
                        staged_plist_path: staged_plist_path.as_deref(),
                        staged_watchdog_plist_path: staged_wd_plist_path.as_deref(),
                    };
                    launch_macos_launchd_upgrade_bundle(
                        &ctx,
                        &cfg_clone,
                        &target_exe,
                        &staged_bin,
                        &staging_dir,
                        &target_manifest_path,
                        &manifest,
                        &target_ver,
                        &sha_expected,
                        Some(&migration),
                    )
                } else {
                    launch_macos_launchd_upgrade_bundle(
                        &ctx,
                        &cfg_clone,
                        &current_exe,
                        &staged_bin,
                        &staging_dir,
                        &manifest_path,
                        &manifest,
                        &target_ver,
                        &sha_expected,
                        None,
                    )
                }
                .map_err(|e| {
                    let _ = fs::remove_dir_all(&staging_dir);
                    e
                })
            })
            .await
            .map_err(|e| {
                self.bridge.cancel_upgrade_shutdown();
                ExecuteUpgradeError::Blocked {
                    target_version: target_ver_for_err.clone(),
                    reason: format!("upgrade_join:{e}"),
                    rolled_back: false,
                    persisted_failure_id: None,
                }
            })?;
            return match launch_res {
                Ok(()) => {
                    self.trigger_post_upgrade_shutdown(shutdown_tx);
                    Ok(())
                }
                Err(reason) => {
                    self.bridge.cancel_upgrade_shutdown();
                    Err(ExecuteUpgradeError::Blocked {
                        target_version: target_ver_for_err,
                        reason,
                        rolled_back: false,
                        persisted_failure_id: None,
                    })
                }
            };
        }

        #[cfg(not(target_os = "windows"))]
        {
            #[cfg(target_os = "macos")]
            if macos_app_bundle_root_for_executable(&current_exe).is_some() {
                let _ = fs::remove_dir_all(&staging_dir);
                self.bridge.cancel_upgrade_shutdown();
                return Err(block(
                    "macos_sealed_app_bare_overwrite_forbidden".to_string(),
                    Some(&target_ver_for_err),
                ));
            }
            let cred_arg = self.cfg.credential_path.to_string_lossy().to_string();
            let state_arg = self.cfg.state_dir.to_string_lossy().to_string();
            let health_path = self.cfg.health_lease_path();
            let res_path = self.cfg.upgrade_result_path();
            let systemd_exec_handoff =
                self.cfg.binary_path.is_none() && crate::service::is_running_under_linux_systemd();
            let current_exe_for_reacquire = current_exe.clone();
            if !systemd_exec_handoff {
                if let Some(ref lock) = self.instance_lock {
                    lock.release();
                }
            }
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
                    false,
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
            .map_err(|e| {
                let can_resume = if !systemd_exec_handoff {
                    self.reacquire_lock_on_rollback_or_yield(&current_exe_for_reacquire, shutdown_tx)
                } else {
                    true
                };
                if can_resume {
                    self.bridge.cancel_upgrade_shutdown();
                }
                ExecuteUpgradeError::Blocked {
                    target_version: target_ver_for_err.clone(),
                    reason: format!("upgrade_join:{e}"),
                    rolled_back: false,
                    persisted_failure_id: None,
                }
            })?;
            match handle_res {
                Ok(()) => {
                    self.trigger_post_upgrade_shutdown(shutdown_tx);
                    Ok(())
                }
                Err(failure) => {
                    let can_resume = if !systemd_exec_handoff {
                        self.reacquire_lock_on_rollback_or_yield(
                            &current_exe_for_reacquire,
                            shutdown_tx,
                        )
                    } else {
                        true
                    };
                    if can_resume {
                        self.bridge.cancel_upgrade_shutdown();
                    }
                    Err(ExecuteUpgradeError::Blocked {
                        target_version: target_ver_for_err,
                        reason: failure.reason,
                        rolled_back: failure.rolled_back,
                        persisted_failure_id: Some(failure.failure_id),
                    })
                }
            }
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
            bound_user: None,
            claim_state: None,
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
            bound_user: None,
            claim_state: None,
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
    fn windows_authenticode_trust_ps_script_gates_pin_anchoring_and_enforces_safety_checks() {
        let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";
        let upper_pin = pin.to_ascii_uppercase();
        let other_pin = "b".repeat(64);
        let exe = Path::new("C:\\Program Files\\IM.codes\\O'Connor\\aidesk-local-ui.exe");

        // 1. Anchor pin gating: matches case-insensitively when valid 64-hex pin matches compiled pin;
        // fails closed on None, empty/malformed, or mismatched pin.
        assert_eq!(
            windows_authenticode_anchor_pin(&upper_pin, Some(pin)).as_deref(),
            Some(pin)
        );
        assert_eq!(windows_authenticode_anchor_pin(pin, None), None);
        assert_eq!(windows_authenticode_anchor_pin(pin, Some(&other_pin)), None);
        assert_eq!(windows_authenticode_anchor_pin("not-hex", Some("not-hex")), None);

        // 2. Unpinned / mismatched script stays strictly fail-closed and never touches cert stores.
        for script in [
            windows_authenticode_trust_ps_script_with_pin(exe, pin, None),
            windows_authenticode_trust_ps_script_with_pin(exe, pin, Some(&other_pin)),
        ] {
            assert!(script.contains("C:\\Program Files\\IM.codes\\O''Connor\\aidesk-local-ui.exe"));
            assert!(script.contains("$sig.Status -ne 'Valid'"));
            assert!(!script.contains("TrustedPeople"));
            assert!(!script.contains("TrustedPublisher"));
            assert!(!script.contains("X509Store"));
            assert!(!script.contains("Import-Certificate"));
        }

        // 3. Pinned matching script enforces strict prior cause check BEFORE any cert store mutation:
        //    - fast-path on Valid
        //    - rejects non-UnknownError (incl. HashMismatch)
        //    - explicitly confirms WinVerifyTrust HRESULT == CERT_E_UNTRUSTEDROOT (0x800B0109) and
        //      X509Chain fails solely with UntrustedRoot BEFORE opening any X509Store
        //    - checks SHA-256, validity window, EKU 1.3.6.1.5.5.7.3.3, strips via RawData,
        //      tries LocalMachine then CurrentUser TrustedPeople+TrustedPublisher, never Root,
        //      and re-verifies Status -ne 'Valid'.
        let anchored = windows_authenticode_trust_ps_script_with_pin(exe, &upper_pin, Some(pin));
        assert!(anchored.contains(&format!("$pin = '{pin}'")));
        assert!(anchored.contains("if ($sig.Status -ne 'Valid')"));
        assert!(anchored.contains("if ($sig.Status -ne 'UnknownError') { exit 11 }"));
        assert!(anchored.contains("0x800B0109"));
        assert!(anchored.contains("if (-not [IMCodes.Wvt]::IsUntrustedRoot($exePath)) { exit 11 }"));
        assert!(anchored.contains("X509ChainStatusFlags]::UntrustedRoot"));
        assert!(anchored.contains("if ($chain.ChainStatus.Count -eq 0 -or $nonUntrusted.Count -gt 0) { exit 11 }"));
        assert!(anchored.contains("if ((Get-CertSha $signer) -cne $pin) { exit 11 }"));
        assert!(anchored.contains("NotBefore.ToUniversalTime()"));
        assert!(anchored.contains("NotAfter.ToUniversalTime()"));
        assert!(anchored.contains("1.3.6.1.5.5.7.3.3"));
        assert!(anchored.contains("X509Certificate2(,[byte[]]$signer.RawData)"));
        assert!(anchored.contains("@('TrustedPeople','TrustedPublisher')"));
        assert!(anchored.contains("StoreLocation]::LocalMachine"));
        assert!(anchored.contains("StoreLocation]::CurrentUser"));
        assert!(!anchored.contains("'Root'"));
        assert!(!anchored.contains("Import-Certificate"));
        let store_write_pos = anchored.find("New-Object System.Security.Cryptography.X509Certificates.X509Store").unwrap();
        let wvt_pos = anchored.find("if (-not [IMCodes.Wvt]::IsUntrustedRoot($exePath)) { exit 11 }").unwrap();
        let chain_pos = anchored.find("if ($chain.ChainStatus.Count -eq 0 -or $nonUntrusted.Count -gt 0) { exit 11 }").unwrap();
        assert!(wvt_pos < store_write_pos, "WinVerifyTrust CERT_E_UNTRUSTEDROOT gate must precede store writes");
        assert!(chain_pos < store_write_pos, "X509Chain UntrustedRoot-only gate must precede store writes");
        let second_verify = anchored.rfind("Get-AuthenticodeSignature -LiteralPath").unwrap();
        assert!(second_verify > anchored.find("StoreLocation]::CurrentUser").unwrap());
        assert!(anchored[second_verify..].contains("if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { exit 11 }"));

        // 4. Compiled default helper obeys compiled_windows_signer_pin().
        let compiled_default = windows_authenticode_trust_ps_script(exe, &upper_pin);
        if crate::remote_desktop::artifact::compiled_windows_signer_pin()
            .is_some_and(|p| p.eq_ignore_ascii_case(&upper_pin))
        {
            assert!(compiled_default.contains("TrustedPeople"));
        } else {
            assert!(!compiled_default.contains("TrustedPeople"));
        }
    }

    #[test]
    fn windows_wintrust_abi_layout_matches_win64_sdk_contract() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(std::mem::size_of::<WinGuid>(), 16);
            assert_eq!(std::mem::size_of::<WinTrustFileInfo>(), 32);
            assert_eq!(std::mem::offset_of!(WinTrustFileInfo, pcwsz_file_path), 8);
            assert_eq!(std::mem::offset_of!(WinTrustFileInfo, h_file), 16);
            assert_eq!(std::mem::offset_of!(WinTrustFileInfo, pg_known_subject), 24);
            assert_eq!(std::mem::size_of::<WinTrustData>(), 80);
            assert_eq!(std::mem::offset_of!(WinTrustData, dw_ui_choice), 24);
            assert_eq!(std::mem::offset_of!(WinTrustData, fdw_revocation_checks), 28);
            assert_eq!(std::mem::offset_of!(WinTrustData, dw_union_choice), 32);
            assert_eq!(std::mem::offset_of!(WinTrustData, p_file), 40);
            assert_eq!(std::mem::offset_of!(WinTrustData, dw_state_action), 48);
            assert_eq!(std::mem::offset_of!(WinTrustData, h_wvt_state_data), 56);
            assert_eq!(std::mem::offset_of!(WinTrustData, pwsz_url_reference), 64);
            assert_eq!(std::mem::offset_of!(WinTrustData, dw_prov_flags), 72);
            assert_eq!(std::mem::offset_of!(WinTrustData, dw_ui_context), 76);
            assert_eq!(std::mem::offset_of!(CryptProviderCert, p_cert), 8);
            assert_eq!(std::mem::offset_of!(WinCertContext, pb_cert_encoded), 8);
            assert_eq!(std::mem::offset_of!(WinCertContext, cb_cert_encoded), 16);
        }
        assert_eq!(WTD_UI_NONE, 2);
        assert_eq!(WTD_REVOKE_NONE, 0);
        assert_eq!(WTD_CHOICE_FILE, 1);
        assert_eq!(WTD_STATEACTION_VERIFY, 1);
        assert_eq!(WTD_STATEACTION_CLOSE, 2);
        assert_eq!(CERT_E_UNTRUSTEDROOT_HRESULT, 0x800B_0109_u32 as i32);
    }

    #[test]
    fn windows_signer_der_sha256_and_native_fallback_preserve_fail_closed_semantics() {
        let der = b"synthetic-leaf-cert-der";
        let expected = sha256_hex(der);
        let upper = expected.to_ascii_uppercase();
        assert_eq!(verify_windows_signer_der_sha256(der, &upper), Ok(()));
        assert_eq!(
            verify_windows_signer_der_sha256(b"", &expected).unwrap_err(),
            "authenticode_cert_empty"
        );
        let wrong_pin = "b".repeat(64);
        assert_eq!(
            verify_windows_signer_der_sha256(der, &wrong_pin).unwrap_err(),
            format!("authenticode_signer_mismatch:{expected}")
        );

        let ps_calls = std::cell::Cell::new(0usize);
        // 1. Native success skips PowerShell completely.
        let ok = verify_windows_authenticode_with_native_and_fallback(
            &expected,
            Some(&expected),
            || NativeWvtOutcome::Verified,
            || {
                ps_calls.set(ps_calls.get() + 1);
                Ok(())
            },
        );
        assert_eq!(ok, Ok(()));
        assert_eq!(ps_calls.get(), 0);

        // 2. Native wrong signer / tampered rejection fails closed without invoking PowerShell.
        let mismatch = verify_windows_authenticode_with_native_and_fallback(
            &expected,
            Some(&expected),
            || NativeWvtOutcome::Rejected("authenticode_signer_mismatch:deadbeef".to_string()),
            || {
                ps_calls.set(ps_calls.get() + 1);
                Ok(())
            },
        );
        assert_eq!(
            mismatch,
            Err("authenticode_signer_mismatch:deadbeef".to_string())
        );
        assert_eq!(ps_calls.get(), 0);

        let tampered = verify_windows_authenticode_with_native_and_fallback(
            &expected,
            Some(&expected),
            || NativeWvtOutcome::Rejected("authenticode_signature_invalid".to_string()),
            || {
                ps_calls.set(ps_calls.get() + 1);
                Ok(())
            },
        );
        assert_eq!(tampered, Err("authenticode_signature_invalid".to_string()));
        assert_eq!(ps_calls.get(), 0);

        // 3. UntrustedRoot WITHOUT compiled anchor pin fails closed without PowerShell.
        let unpinned_untrusted = verify_windows_authenticode_with_native_and_fallback(
            &expected,
            None,
            || NativeWvtOutcome::UntrustedRoot,
            || {
                ps_calls.set(ps_calls.get() + 1);
                Ok(())
            },
        );
        assert_eq!(
            unpinned_untrusted,
            Err("authenticode_signature_invalid".to_string())
        );
        assert_eq!(ps_calls.get(), 0);

        // 4. UntrustedRoot WITH matching compiled pin triggers PowerShell anchor fallback once.
        let pinned_untrusted = verify_windows_authenticode_with_native_and_fallback(
            &upper,
            Some(&expected),
            || NativeWvtOutcome::UntrustedRoot,
            || {
                ps_calls.set(ps_calls.get() + 1);
                Ok(())
            },
        );
        assert_eq!(pinned_untrusted, Ok(()));
        assert_eq!(ps_calls.get(), 1);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_native_authenticode_rejects_unsigned_and_tampered_binaries() {
        let dir = std::env::temp_dir().join(format!("imcodes_wvt_neg_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let unsigned = dir.join("unsigned.bin");
        fs::write(&unsigned, b"not-a-signed-pe").unwrap();
        let err = verify_windows_authenticode_trust(&unsigned, &"a".repeat(64)).unwrap_err();
        assert_eq!(err, "authenticode_signature_invalid");

        // Also test against an embedded-signed Windows system PE + tampered copy + timing.
        let candidates = [
            Path::new(r"C:\Windows\explorer.exe"),
            Path::new(r"C:\Windows\System32\consent.exe"),
            Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            Path::new(r"C:\Windows\System32\wintrust.dll"),
        ];
        let mut tested_exe = false;
        let mut tested_dll = false;
        let mut tested_cat = false;

        let verify_real_kind = |cand: &Path, label: &str, tmp_name: &str| -> Option<(String, f64)> {
            if !cand.is_file() {
                return None;
            }
            let wrong_pin = "0".repeat(64);
            let res = verify_windows_authenticode_trust(cand, &wrong_pin);
            let Err(err_str) = res else {
                return None;
            };
            let actual_sha = err_str.strip_prefix("authenticode_signer_mismatch:")?;
            assert_eq!(actual_sha.len(), 64);
            let t0 = std::time::Instant::now();
            verify_windows_authenticode_trust(cand, actual_sha)
                .unwrap_or_else(|e| panic!("real signed {label} ({}) must pass native WVT: {e}", cand.display()));
            let native_ms = t0.elapsed().as_secs_f64() * 1000.0;

            let tampered = dir.join(tmp_name);
            fs::copy(cand, &tampered).unwrap();
            let mut raw = fs::read(&tampered).unwrap();
            let tamper_idx = (raw.len() / 2).max(0x200).min(raw.len().saturating_sub(1));
            raw[tamper_idx] ^= 0xff;
            fs::write(&tampered, &raw).unwrap();
            assert_eq!(
                verify_windows_authenticode_trust(&tampered, actual_sha).unwrap_err(),
                "authenticode_signature_invalid",
                "tampered {label} must fail native WVT"
            );
            eprintln!("WIN_NATIVE_WVT_BENCH: kind={label} path={} ms={native_ms:.3}", cand.display());
            Some((actual_sha.to_string(), native_ms))
        };

        for cand in candidates {
            if verify_real_kind(cand, "exe", "tampered_pe.exe").is_some() {
                tested_exe = true;
                break;
            }
        }
        assert!(tested_exe, "expected at least one embedded-signed Windows EXE for WVT check");

        let dll_candidates = [
            Path::new(r"C:\Program Files\Application Verifier\vrfauto.dll"),
            Path::new(r"C:\Program Files\Windows Defender\MpClient.dll"),
            Path::new(r"C:\Windows\System32\wintrust.dll"),
        ];
        for cand in dll_candidates {
            if verify_real_kind(cand, "dll", "tampered_pe.dll").is_some() {
                tested_dll = true;
                break;
            }
        }
        assert!(tested_dll, "expected at least one embedded-signed Windows DLL for WVT check");

        let cat_root = Path::new(r"C:\Windows\System32\CatRoot\{F750E6C3-38EE-11D1-85E5-00C04FC295EE}");
        if let Ok(entries) = fs::read_dir(cat_root) {
            for entry in entries.flatten().take(32) {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("cat"))
                {
                    if verify_real_kind(&p, "cat", "tampered_catalog.cat").is_some() {
                        tested_cat = true;
                        break;
                    }
                }
            }
        }
        assert!(tested_cat, "expected at least one signed Windows .cat catalog for WVT check");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[ignore]
    #[test]
    fn windows_native_wvt_vs_powershell_benchmark() {
        let dir = std::env::temp_dir().join(format!("imcodes_wvt_bench_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let extract_sha = |p: &Path| -> Option<String> {
            let Err(e) = verify_windows_authenticode_trust(p, &"0".repeat(64)) else {
                return None;
            };
            e.strip_prefix("authenticode_signer_mismatch:")
                .map(str::to_string)
        };

        let mut targets: Vec<(&'static str, std::path::PathBuf)> = Vec::new();
        for p in [
            Path::new(r"C:\Windows\explorer.exe"),
            Path::new(r"C:\Windows\System32\consent.exe"),
        ] {
            if p.is_file() && extract_sha(p).is_some() {
                targets.push(("exe", p.to_path_buf()));
                break;
            }
        }
        for p in [
            Path::new(r"C:\Program Files\Application Verifier\vrfauto.dll"),
            Path::new(r"C:\Program Files\Windows Defender\MpClient.dll"),
        ] {
            if p.is_file() && extract_sha(p).is_some() {
                targets.push(("dll", p.to_path_buf()));
                break;
            }
        }
        let cat_root = Path::new(r"C:\Windows\System32\CatRoot\{F750E6C3-38EE-11D1-85E5-00C04FC295EE}");
        if let Ok(entries) = fs::read_dir(cat_root) {
            for entry in entries.flatten().take(32) {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("cat"))
                    && extract_sha(&p).is_some()
                {
                    targets.push(("cat", p));
                    break;
                }
            }
        }
        assert_eq!(targets.len(), 3, "expected EXE, DLL, and CAT targets for benchmark");

        for (kind, src) in &targets {
            let sha = extract_sha(src).unwrap();
            let copy_rust = dir.join(format!("rust_{kind}_{}", src.file_name().unwrap().to_string_lossy()));
            let copy_ps = dir.join(format!("ps_{kind}_{}", src.file_name().unwrap().to_string_lossy()));
            fs::copy(src, &copy_rust).unwrap();
            fs::copy(src, &copy_ps).unwrap();

            let t_rust_cold = std::time::Instant::now();
            verify_windows_authenticode_trust(&copy_rust, &sha).unwrap();
            let rust_cold_ms = t_rust_cold.elapsed().as_secs_f64() * 1000.0;

            let mut rust_warm_samples = Vec::new();
            for _ in 0..3 {
                let t = std::time::Instant::now();
                verify_windows_authenticode_trust(&copy_rust, &sha).unwrap();
                rust_warm_samples.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            let rust_warm_avg = rust_warm_samples.iter().sum::<f64>() / rust_warm_samples.len() as f64;

            let ps_script = windows_authenticode_trust_ps_script_with_pin(&copy_ps, &sha, Some(&sha));
            let t_ps = std::time::Instant::now();
            let ps_out = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", &ps_script])
                .output()
                .unwrap();
            let ps_ms = t_ps.elapsed().as_secs_f64() * 1000.0;
            assert!(ps_out.status.success(), "PS failed for {kind}");
            validate_windows_authenticode_output(&ps_out.stdout, &sha).unwrap();

            eprintln!(
                "WIN_BENCH_RUST_VS_PS: kind={kind} src={} rust_cold_ms={rust_cold_ms:.3} rust_warm_avg_ms={rust_warm_avg:.3} ps_ms={ps_ms:.3} speedup_cold={:.2}x speedup_warm={:.2}x",
                src.display(),
                ps_ms / rust_cold_ms.max(0.001),
                ps_ms / rust_warm_avg.max(0.001)
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_os_fails_closed_on_expected_edge_artifact() {
        assert_eq!(expected_edge_artifact("solaris", "sparc"), Err("unsupported_platform"));
        assert_eq!(expected_edge_artifact("linux", "mips64"), Err("unsupported_platform"));
        assert_eq!(expected_edge_artifact("win", "x64"), Ok(("imcodes-edge.exe", "x64")));
        assert_eq!(expected_edge_artifact("mac", "arm64"), Ok(("imcodes-edge-macos", "universal")));
        assert_eq!(expected_edge_artifact("linux", "x64"), Ok(("imcodes-edge-linux", "x64")));
        assert_eq!(expected_edge_artifact("linux", "arm64"), Ok(("imcodes-edge-linux-arm64", "arm64")));
        assert_eq!(expected_edge_artifact("linux", "armv7"), Ok(("imcodes-edge-linux-armv7", "armv7")));
        assert_eq!(expected_edge_artifact("linux", "arm"), Ok(("imcodes-edge-linux-armv7", "armv7")));
    }

    #[test]
    fn armv7_upgrade_header_rejects_x64_filename_fallback() {
        let mut hdrs = reqwest::header::HeaderMap::new();
        hdrs.insert("x-imcodes-node-artifact-abi-profile", "edge".parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-sha256", "a".repeat(64).parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-filename", "imcodes-edge-linux".parse().unwrap());
        hdrs.insert("x-imcodes-node-artifact-version", "0.1.2".parse().unwrap());
        let err = parse_and_validate_artifact_headers(&hdrs, "linux", "imcodes-edge-linux-armv7", Some("0.1.2")).unwrap_err();
        assert_eq!(err, "artifact_filename_mismatch:imcodes-edge-linux");

        hdrs.insert("x-imcodes-node-artifact-filename", "imcodes-edge-linux-armv7".parse().unwrap());
        let ok = parse_and_validate_artifact_headers(&hdrs, "linux", "imcodes-edge-linux-armv7", Some("0.1.2")).unwrap();
        assert_eq!(ok.filename.as_deref(), Some("imcodes-edge-linux-armv7"));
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
            bound_user: None,
            claim_state: None,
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
            bound_user: None,
            claim_state: None,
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
            bound_user: None,
            claim_state: None,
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
        let credential_path = PathBuf::from("C:\\Program Files (x86)\\IM's\\credential.json");
        let state_dir = PathBuf::from("C:\\Program Files (x86)\\IM's");

        // Argv quoting preserves spaces, quotes, and trailing backslashes
        assert_eq!(
            quote_windows_command_line_arg(r#"C:\Program Files (x86)\IM's\"#),
            r#""C:\Program Files (x86)\IM's\\""#
        );
        let standalone_args = render_windows_standalone_args(&credential_path, &state_dir);
        assert_eq!(
            standalone_args,
            r#"--headless --credential "C:\Program Files (x86)\IM's\credential.json" --state-dir "C:\Program Files (x86)\IM's""#
        );

        // Task ownership checks executable path, resolved state/credential, AND active task status
        let zero_arg_default_state = PathBuf::from(r"C:\ProgramData\imcodes-node");
        let zero_arg_default_cred = zero_arg_default_state.join("credential.json");

        let owned_ctx = detect_windows_upgrade_context_with(
            false,
            &target_exe,
            &state_dir,
            &credential_path,
            &zero_arg_default_state,
            &zero_arg_default_cred,
            true,
            &|tn| match tn {
                "imcodes-node" => Some(format!(
                    r#"<Task><Actions><Exec><Command>"{}"</Command><Arguments>{}</Arguments></Exec></Actions></Task>"#,
                    target_exe.display(),
                    escape_xml_text(&standalone_args)
                )),
                "imcodes-node-watchdog" => Some(format!(
                    r#"<Task><Actions><Exec><Command>powershell.exe</Command><Arguments>-File "{}\imcodes-node-health-watchdog.ps1"</Arguments></Exec></Actions></Task>"#,
                    state_dir.display()
                )),
                _ => None,
            },
        );
        assert!(owned_ctx.use_scheduled_task);
        assert_eq!(owned_ctx.watchdog_task_name.as_deref(), Some("imcodes-node-watchdog"));

        // Zero-arg scheduled task owns a node ONLY when node runs at zero-arg defaults (not custom --state-dir!)
        let zero_arg_owned = detect_windows_upgrade_context_with(
            false,
            &target_exe,
            &zero_arg_default_state,
            &zero_arg_default_cred,
            &zero_arg_default_state,
            &zero_arg_default_cred,
            true,
            &|tn| match tn {
                "imcodes-node" => Some(format!(
                    r#"<Task><Actions><Exec><Command>"{}"</Command></Exec></Actions></Task>"#,
                    target_exe.display(),
                )),
                _ => None,
            },
        );
        assert!(zero_arg_owned.use_scheduled_task);

        let zero_arg_different_state = detect_windows_upgrade_context_with(
            false,
            &target_exe,
            Path::new(r"D:\CustomState"),
            Path::new(r"D:\CustomState\credential.json"),
            &zero_arg_default_state,
            &zero_arg_default_cred,
            true,
            &|tn| match tn {
                "imcodes-node" => Some(format!(
                    r#"<Task><Actions><Exec><Command>"{}"</Command></Exec></Actions></Task>"#,
                    target_exe.display(),
                )),
                _ => None,
            },
        );
        assert!(!zero_arg_different_state.use_scheduled_task, "zero-arg task must not claim node with custom --state-dir");

        // Inactive scheduled task must never be controlled by a manually-launched standalone process
        let inactive_task = detect_windows_upgrade_context_with(
            false,
            &target_exe,
            &state_dir,
            &credential_path,
            &zero_arg_default_state,
            &zero_arg_default_cred,
            false,
            &|tn| match tn {
                "imcodes-node" => Some(format!(
                    r#"<Task><Actions><Exec><Command>"{}"</Command><Arguments>{}</Arguments></Exec></Actions></Task>"#,
                    target_exe.display(),
                    escape_xml_text(&standalone_args)
                )),
                _ => None,
            },
        );
        assert!(!inactive_task.use_scheduled_task, "inactive task must fail closed");

        // Unrecognized watchdog (missing both our state_dir and watchdog script) must NOT be paused
        let unknown_wd = detect_windows_upgrade_context_with(
            false,
            &target_exe,
            &state_dir,
            &credential_path,
            &zero_arg_default_state,
            &zero_arg_default_cred,
            true,
            &|tn| match tn {
                "imcodes-node" => Some(format!(
                    r#"<Task><Actions><Exec><Command>"{}"</Command><Arguments>{}</Arguments></Exec></Actions></Task>"#,
                    target_exe.display(),
                    escape_xml_text(&standalone_args)
                )),
                "imcodes-node-watchdog" => Some(
                    r#"<Task><Actions><Exec><Command>powershell.exe</Command><Arguments>-File "C:\OtherApp\custom.ps1"</Arguments></Exec></Actions></Task>"#.to_string(),
                ),
                _ => None,
            },
        );
        assert!(unknown_wd.use_scheduled_task);
        assert!(unknown_wd.watchdog_task_name.is_none());

        // Unrelated default task pointing to another binary must NOT be touched (stays standalone!)
        let unrelated_ctx = detect_windows_upgrade_context_with(
            false,
            Path::new(r"D:\Scoped Node\imcodes-edge.exe"),
            Path::new(r"D:\Scoped Node\state"),
            Path::new(r"D:\Scoped Node\state\credential.json"),
            &zero_arg_default_state,
            &zero_arg_default_cred,
            true,
            &|tn| match tn {
                "imcodes-node" => Some(
                    r#"<Task><Actions><Exec><Command>"C:\Other Install\imcodes-node.exe"</Command></Exec></Actions></Task>"#.to_string(),
                ),
                "imcodes-node-watchdog" => Some(
                    r#"<Task><Actions><Exec><Command>powershell.exe</Command><Arguments>-File "C:\Other Install\imcodes-node-health-watchdog.ps1"</Arguments></Exec></Actions></Task>"#.to_string(),
                ),
                _ => None,
            },
        );
        assert!(!unrelated_ctx.use_scheduled_task);
        assert!(unrelated_ctx.watchdog_task_name.is_none());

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
            use_scheduled_task: false,
            task_name: "imcodes-node",
            watchdog_task_name: None,
            transient_task_name: "imcodes-node-upgrade-test",
            handoff_token: "tok_test_123",
            health_timeout_ms: 90_000,
            old_pid: 4242,
        });

        assert!(ps.contains("$useTask = $false"));
        assert!(!ps.contains("& $schtasksExe /Query /TN $taskName"));
        assert!(ps.contains("'C:\\Program Files (x86)\\IM''s\\imcodes-node.exe'"));
        assert!(ps.contains("-ArgumentList $standaloneArgsLine"));
        assert!(ps.contains("$backupManifest"));
        assert!(ps.contains("Get-AuthenticodeSignature"));
        assert!(ps.contains("icacls_failed"));
        assert!(ps.contains("health-lease.json"));
        assert!(ps.contains("last-upgrade-result.json"));
        assert!(ps.contains("Move-Item -Force -LiteralPath $backupDst -Destination $dst"));
        assert!(ps.contains("Start-Process -FilePath $dst"));
        assert!(ps.contains("$helperReadyPath"));
        assert!(ps.contains("$helperFailedPath"));
        assert!(ps.contains("$parentConfirmPath"));
        assert!(ps.contains("$parentAbortPath"));
        assert!(ps.contains("$confirmVal -ceq $handoffToken"));
        assert!(ps.contains("if ($handoffCommitted -or $mainStopped"));
        assert!(ps.contains("Stop-LingeringSidecarUi"));
        assert!(ps.contains("aidesk-local-ui"));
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
        assert!(plist_xml.contains("<key>RunAtLoad</key><false/>"));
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
        assert!(sh.contains("imcodes_pid_matches_target"));
        assert!(sh.contains("imcodes_bootout_main"));
        assert!(sh.contains("IMCODES_MANIFEST_BACKUP="));
        assert!(sh.contains("stable_pid=$(imcodes_launchd_pid)"));
        assert!(sh.contains("imcodes_rollback"));
    }

    #[test]
    fn macos_helper_launch_single_start_and_kickstart_failure_never_falls_back() {
        let dir = std::env::temp_dir().join(format!("imcodes_mac_launch_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = make_test_edge_config(&dir, None);
        let ctx = MacosLaunchdContext {
            domain: "system".into(),
            label: "cc.imcodes.node".into(),
            plist_path: dir.join("cc.imcodes.node.plist"),
            watchdog_label: None,
            watchdog_plist_path: None,
            current_pid: 4242,
        };
        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: "0.2.0".into(),
                source: Some("test".into()),
            },
            artifact: ArtifactMetadata {
                file_name: "imcodes-edge-macos".into(),
                os: "mac".into(),
                arch: "universal".into(),
                abi_profile: ABI_PROFILE_EDGE.into(),
                size: 12,
                sha256: "a".repeat(64),
                authenticode_signer_sha256: None,
            },
        };

        // 1. Happy path: bootstrap once + kickstart once, never detached fallback
        let stage1 = dir.join("stage1");
        fs::create_dir_all(&stage1).unwrap();
        let calls1 = std::cell::RefCell::new(Vec::<Vec<String>>::new());
        let fallback1 = std::cell::Cell::new(false);
        launch_macos_launchd_upgrade_with(
            &ctx,
            &cfg,
            &dir.join("imcodes-edge-macos"),
            &stage1.join("staged"),
            &stage1,
            &dir.join("manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            &|args| {
                calls1.borrow_mut().push(args.iter().map(|s| s.to_string()).collect());
                Ok(())
            },
            &|_p| {
                fallback1.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(!fallback1.get());
        let c1 = calls1.into_inner();
        assert_eq!(c1.len(), 2);
        assert_eq!(c1[0][0], "bootstrap");
        assert_eq!(c1[1][0], "kickstart");
        assert!(!c1[1].contains(&"-k".to_string()));

        // 2. bootstrap succeeds + kickstart fails: cleans up bootout, returns Err, never detached fallback
        let stage2 = dir.join("stage2");
        fs::create_dir_all(&stage2).unwrap();
        let calls2 = std::cell::RefCell::new(Vec::<Vec<String>>::new());
        let fallback2 = std::cell::Cell::new(false);
        let err = launch_macos_launchd_upgrade_with(
            &ctx,
            &cfg,
            &dir.join("imcodes-edge-macos"),
            &stage2.join("staged"),
            &stage2,
            &dir.join("manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            &|args| {
                calls2.borrow_mut().push(args.iter().map(|s| s.to_string()).collect());
                if args.first().copied() == Some("kickstart") {
                    Err("kickstart_err".into())
                } else {
                    Ok(())
                }
            },
            &|_p| {
                fallback2.set(true);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.contains("macos_helper_kickstart"));
        assert!(!fallback2.get());
        let c2 = calls2.into_inner();
        assert_eq!(c2.len(), 3);
        assert_eq!(c2[2][0], "bootout");

        // 3. bootstrap fails -> removes plist & falls back to detached script
        let stage3 = dir.join("stage3");
        fs::create_dir_all(&stage3).unwrap();
        let fallback3 = std::cell::Cell::new(false);
        launch_macos_launchd_upgrade_with(
            &ctx,
            &cfg,
            &dir.join("imcodes-edge-macos"),
            &stage3.join("staged"),
            &stage3,
            &dir.join("manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            &|_args| Err("bootstrap_denied".into()),
            &|_p| {
                fallback3.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(fallback3.get());

        // 4. Synchronous preflight failure BEFORE spawning helper keeps parent alive cleanly
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let stage4 = dir.join("stage4");
            fs::create_dir_all(&stage4).unwrap();
            let bad_bin = stage4.join("staged");
            fs::write(&bad_bin, b"#!/bin/sh\necho 0.0.0-bad\n").unwrap();
            fs::set_permissions(&bad_bin, fs::Permissions::from_mode(0o755)).unwrap();
            let launched = std::cell::Cell::new(false);
            let err4 = launch_macos_launchd_upgrade_with(
                &ctx,
                &cfg,
                &dir.join("imcodes-edge-macos"),
                &bad_bin,
                &stage4,
                &dir.join("manifest.json"),
                &manifest,
                "0.2.0",
                &"a".repeat(64),
                &|_args| {
                    launched.set(true);
                    Ok(())
                },
                &|_p| {
                    launched.set(true);
                    Ok(())
                },
            )
            .unwrap_err();
            assert_eq!(err4, "version_probe_failed");
            assert!(!launched.get(), "bad staged binary must fail synchronous preflight before launching helper");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rd_shutdown_timeout_aborts_upgrade_without_sending_shutdown_tx() {
        struct HangingRdBridge {
            ended: Arc<std::sync::atomic::AtomicBool>,
        }
        impl RemoteDesktopBridge for HangingRdBridge {
            fn shutdown_for_upgrade(&self) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Err("rd_worker_shutdown_timeout".to_string()) })
            }
            fn end_node_upgrade_commit(&self) {
                self.ended.store(true, std::sync::atomic::Ordering::Release);
            }
        }

        let payload = b"#!/bin/sh\necho 9.9.9\n";
        let payload_len = payload.len();
        let (expected_file, _) = expected_edge_artifact(runtime_os(), runtime_arch()).unwrap();
        let hdrs_block = http_artifact_headers_block(runtime_os(), expected_file, "9.9.9", payload);
        let (addr, handle) = spawn_http_mock_server(move |_req, _hdrs| {
            let hdrs_block = hdrs_block.clone();
            async move {
                let mut out = format!(
                    "HTTP/1.1 200 OK\r\n{hdrs_block}Content-Length: {payload_len}\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
                out.extend_from_slice(payload);
                out
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("imcodes_upg_rd_hang_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-edge-macos");
        fs::write(&fake_exe, b"old-exe").unwrap();
        let cfg = make_test_edge_config(&dir, Some(fake_exe.clone()));
        let cred = make_test_cred(format!("http://{addr}"));
        let ended = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let bridge = Arc::new(HangingRdBridge {
            ended: Arc::clone(&ended),
        });
        let coord = UpgradeCoordinator::new(cfg.clone(), Arc::new(Mutex::new(cred)), bridge);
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

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while *coord.in_flight_rx.borrow() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut saw_blocked = false;
        while let Ok(msg) = out_rx.try_recv() {
            if msg["type"] == "daemon.upgrade_blocked" {
                assert_eq!(msg["reason"], "rd_worker_shutdown_timeout");
                saw_blocked = true;
            }
        }
        assert!(saw_blocked);
        assert!(!*shutdown_rx.borrow(), "shutdown_tx must remain false when RD shutdown fails");
        assert!(ended.load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(fs::read(&fake_exe).unwrap(), b"old-exe");

        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn macos_launchd_script_exec_fault_injection_and_generational_safety() {
        use std::os::unix::fs::PermissionsExt;

        let base_dir = std::env::temp_dir().join(format!("imcodes_mac_exec_fi_{}", Uuid::new_v4()));
        fs::create_dir_all(&base_dir).unwrap();

        let write_exec = |path: &Path, body: &str| {
            fs::write(path, body).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };

        // Helper to run the generated macOS launchd script with mocked launchctl + fail hooks
        let run_scenario = |name: &str, scenario_env: &[(&str, &str)]| -> (PathBuf, String, Value) {
            let sdir = base_dir.join(name);
            let app_dir = sdir.join("Library With Spaces");
            let stage_dir = sdir.join("staging");
            let mock_bin = sdir.join("mock_bin");
            fs::create_dir_all(&app_dir).unwrap();
            fs::create_dir_all(&stage_dir).unwrap();
            fs::create_dir_all(&mock_bin).unwrap();

            let target_exe = app_dir.join("imcodes-node-macos");
            let staged_bin = stage_dir.join("imcodes-edge-macos");
            let manifest_path = app_dir.join("imcodes-edge.manifest.json");
            let staged_manifest = stage_dir.join("manifest.json");
            let health_lease = app_dir.join("health-lease.json");
            let liveness_lease = app_dir.join("liveness-lease.json");
            let result_path = app_dir.join("last-upgrade-result.json");
            let launchctl_log = sdir.join("launchctl.log");
            let loaded_flag = sdir.join("main.loaded");
            let wd_loaded_flag = sdir.join("wd.loaded");
            let state_counter = sdir.join("start_count");

            write_exec(&target_exe, "#!/bin/sh\necho 0.1.0\n");
            let staged_body = if scenario_env.iter().any(|(k, v)| *k == "BAD_VERSION" && *v == "1") {
                "#!/bin/sh\necho 0.0.0-bad\n"
            } else {
                "#!/bin/sh\necho 0.2.0\n"
            };
            write_exec(&staged_bin, staged_body);
            fs::write(&manifest_path, r#"{"version":"0.1.0"}"#).unwrap();
            fs::write(&staged_manifest, r#"{"version":"0.2.0"}"#).unwrap();
            fs::write(&loaded_flag, "1").unwrap();
            fs::write(&wd_loaded_flag, "1").unwrap();
            fs::write(&state_counter, "0").unwrap();

            // Mock `launchctl` script simulating launchd state transitions & lease writes
            let mock_launchctl = format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
sub="$1"
arg2="$2"
arg3="$3"
if [ "$sub" = "print" ]; then
  if [ "$arg2" = "system/cc.imcodes.node.watchdog" ]; then
    [ -f "{wd_flag}" ] && echo "pid = 111" && exit 0
    exit 113
  fi
  if [ "$arg2" = "system/cc.imcodes.node" ] && [ -f "{main_flag}" ]; then
    cnt=$(cat "{cnt}")
    if [ "${{FLAKY_STABILITY:-0}}" = "1" ] && [ "$cnt" -eq 1 ]; then
      # Simulate crash-and-respawn during 2s stability window: lease matches 80001, then unit switches to 80002!
      if [ -f "{sdir}/printed_once" ]; then
        echo "pid = 80002"
      else
        touch "{sdir}/printed_once"
        echo "pid = 80001"
      fi
    elif [ "$cnt" -eq 0 ]; then
      echo ""
    else
      echo "pid = 80001"
    fi
    exit 0
  fi
  exit 113
elif [ "$sub" = "bootout" ]; then
  if [ "$arg2" = "system/cc.imcodes.node.watchdog" ]; then
    [ "${{FAIL_WD_BOOTOUT:-0}}" = "1" ] && exit 1
    rm -f "{wd_flag}"
    exit 0
  fi
  if [ "$arg2" = "system/cc.imcodes.node" ]; then
    rm -f "{main_flag}"
    exit 0
  fi
  exit 0
elif [ "$sub" = "bootstrap" ]; then
  if echo "$arg3" | grep -q watchdog; then
    touch "{wd_flag}"
    exit 0
  fi
  if [ "${{FAIL_MAIN_BOOTSTRAP:-0}}" = "1" ]; then
    if grep -q "bootstrap system" "{log}" | wc -l >/dev/null 2>&1; then :; fi
    # Allow recovery bootstrap once rolled back!
    if [ ! -f "{sdir}/boot_failed_once" ]; then
      touch "{sdir}/boot_failed_once"
      exit 1
    fi
  fi
  touch "{main_flag}"
  if [ "${{MAKE_BACKUP_FAIL:-0}}" = "1" ]; then chmod 755 "{app_dir}" 2>/dev/null || true; fi
  exit 0
elif [ "$sub" = "kickstart" ]; then
  cnt=$(( $(cat "{cnt}") + 1 ))
  echo "$cnt" > "{cnt}"
  if [ "$cnt" -eq 1 ] && [ "${{WRITE_LEASE:-0}}" = "1" ]; then
    now_ms=$(( ($(date +%s) + 5) * 1000 ))
    # Use a PID that responds to kill -0 (this shell's background sleep 4)
    (sleep 4 >/dev/null 2>&1) &
    bg=$!
    sed -i.bak 's/80001/'"$bg"'/g' "{mock_bin}/launchctl" 2>/dev/null || true
    printf '{{"version":1,"pid":%s,"updatedAt":%s}}' "$bg" "$now_ms" > "{lease}"
  fi
  exit 0
fi
exit 0
"#,
                log = launchctl_log.display(),
                wd_flag = wd_loaded_flag.display(),
                main_flag = loaded_flag.display(),
                cnt = state_counter.display(),
                sdir = sdir.display(),
                app_dir = app_dir.display(),
                lease = health_lease.display(),
                mock_bin = mock_bin.display(),
            );
            write_exec(&mock_bin.join("launchctl"), &mock_launchctl);
            write_exec(&mock_bin.join("codesign"), "#!/bin/sh\nexit 0\n");
            write_exec(&mock_bin.join("file"), "#!/bin/sh\necho 'Mach-O 64-bit executable'\n");

            let ctx = MacosLaunchdContext {
                domain: "system".into(),
                label: "cc.imcodes.node".into(),
                plist_path: sdir.join("cc.imcodes.node.plist"),
                watchdog_label: Some("cc.imcodes.node.watchdog".into()),
                watchdog_plist_path: Some(sdir.join("cc.imcodes.node.watchdog.plist")),
                current_pid: 0,
            };
            fs::write(&ctx.plist_path, "plist").unwrap();
            fs::write(ctx.watchdog_plist_path.as_ref().unwrap(), "wd").unwrap();

            let expected_sha = sha256_hex(fs::read(&staged_bin).unwrap().as_slice());
            let mut sh = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
                ctx: &ctx,
                target_exe: &target_exe,
                staged_bin: &staged_bin,
                manifest_path: &manifest_path,
                staged_manifest_path: &staged_manifest,
                health_lease_path: &health_lease,
                liveness_lease_path: &liveness_lease,
                upgrade_result_path: &result_path,
                staging_dir: &stage_dir,
                helper_label: "",
                helper_plist_path: None,
                target_version: "0.2.0",
                expected_sha256: &expected_sha,
                health_timeout_ms: 2500,
            });
            // Speed up initial settle sleep for unit test
            sh = sh.replacen("sleep 1\n", "", 1);
            if scenario_env.iter().any(|(k, v)| *k == "MAKE_MANIFEST_FAIL" && *v == "1") {
                sh = sh.replace(
                    "tmp_man=\"$IMCODES_MANIFEST.pending-$$\"",
                    "tmp_man=\"/nonexistent_dir_xyz/man\"",
                );
            }
            if scenario_env.iter().any(|(k, v)| *k == "MAKE_BACKUP_FAIL" && *v == "1") {
                sh = sh.replace(
                    "(ln -f \"$IMCODES_DST\" \"$IMCODES_BACKUP\" 2>/dev/null || cp -p \"$IMCODES_DST\" \"$IMCODES_BACKUP\")",
                    "false",
                );
            }

            let script_file = sdir.join("run.sh");
            write_exec(&script_file, &sh);
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.arg(&script_file);
            let sys_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
            cmd.env("PATH", format!("{}:{sys_path}", mock_bin.display()));
            for (k, v) in scenario_env {
                cmd.env(k, v);
            }
            let out = cmd.output().unwrap();
            assert!(!out.status.success(), "scenario {name} should exit non-zero on failure");
            let log_txt = fs::read_to_string(&launchctl_log).unwrap_or_default();
            let res_json: Value = serde_json::from_str(&fs::read_to_string(&result_path).unwrap()).unwrap();
            (app_dir, log_txt, res_json)
        };

        // Case A: Preflight failure leaves running unit & watchdog completely untouched
        let (app_a, log_a, res_a) = run_scenario("preflight_fail", &[("BAD_VERSION", "1")]);
        assert_eq!(res_a["ok"], false);
        assert_eq!(res_a["rolledBack"], false);
        assert!(res_a["reason"].as_str().unwrap().contains("version_probe_mismatch"));
        assert!(!log_a.contains("bootout"), "preflight failure must not bootout running service: {log_a}");
        assert_eq!(fs::read_to_string(app_a.join("imcodes-node-macos")).unwrap(), "#!/bin/sh\necho 0.1.0\n");

        // Case B: backup_failed AFTER stopping main unit MUST restart untouched old unit + resume watchdog
        let (app_b, log_b, res_b) = run_scenario("backup_fail_restarts_old", &[("MAKE_BACKUP_FAIL", "1")]);
        assert_eq!(res_b["ok"], false);
        assert_eq!(res_b["rolledBack"], false);
        assert!(log_b.contains("bootstrap system"), "untouched old unit must be restarted after post-stop backup failure: {log_b}");
        assert!(log_b.contains("kickstart -k system/cc.imcodes.node"));
        assert!(app_b.parent().unwrap().join("main.loaded").exists(), "main unit must be loaded again");
        assert!(app_b.parent().unwrap().join("wd.loaded").exists(), "watchdog must be resumed");

        // Case C: manifest commit failure AFTER healthy check triggers full rollback of binary + manifest + restart
        let (app_c, log_c, res_c) = run_scenario("manifest_commit_fail", &[("MAKE_MANIFEST_FAIL", "1"), ("WRITE_LEASE", "1")]);
        assert_eq!(res_c["ok"], false);
        assert_eq!(res_c["rolledBack"], true);
        assert!(res_c["reason"].as_str().unwrap().contains("manifest_commit_failed"));
        assert_eq!(fs::read_to_string(app_c.join("imcodes-node-macos")).unwrap(), "#!/bin/sh\necho 0.1.0\n");
        assert_eq!(fs::read_to_string(app_c.join("imcodes-edge.manifest.json")).unwrap(), r#"{"version":"0.1.0"}"#);
        assert!(app_c.parent().unwrap().join("wd.loaded").exists());
        assert!(log_c.contains("kickstart -k system/cc.imcodes.node"));

        // Case D: PID change during stability window triggers rollback
        let (app_d, _log_d, res_d) = run_scenario("stability_pid_change", &[("FLAKY_STABILITY", "1"), ("WRITE_LEASE", "1")]);
        assert_eq!(res_d["ok"], false);
        assert_eq!(res_d["rolledBack"], true);
        assert!(res_d["reason"].as_str().unwrap().contains("new_node_exited_during_stability_window"));
        assert_eq!(fs::read_to_string(app_d.join("imcodes-node-macos")).unwrap(), "#!/bin/sh\necho 0.1.0\n");

        // Case E: Stop invariant in rollback — if imcodes_bootout_main fails inside rollback,
        // script MUST NOT overwrite $IMCODES_DST or launchctl start over live process!
        {
            let sdir = base_dir.join("rollback_stop_fail");
            let app_dir = sdir.join("Library With Spaces");
            let stage_dir = sdir.join("staging");
            let mock_bin = sdir.join("mock_bin");
            fs::create_dir_all(&app_dir).unwrap();
            fs::create_dir_all(&stage_dir).unwrap();
            fs::create_dir_all(&mock_bin).unwrap();

            let target_exe = app_dir.join("imcodes-node-macos");
            let staged_bin = stage_dir.join("imcodes-edge-macos");
            let manifest_path = app_dir.join("imcodes-edge.manifest.json");
            let staged_manifest = stage_dir.join("manifest.json");
            let health_lease = app_dir.join("health-lease.json");
            let liveness_lease = app_dir.join("liveness-lease.json");
            let result_path = app_dir.join("last-upgrade-result.json");
            let launchctl_log = sdir.join("launchctl.log");

            write_exec(&target_exe, "#!/bin/sh\necho 0.1.0\n");
            write_exec(&staged_bin, "#!/bin/sh\necho 0.2.0\n");
            fs::write(&manifest_path, r#"{"version":"0.1.0"}"#).unwrap();
            fs::write(&staged_manifest, r#"{"version":"0.2.0"}"#).unwrap();

            // After bootstrap, launchctl refuses bootout (always stays loaded, so rollback stop_failed fires!)
            let mock_launchctl = format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
sub="$1"
arg2="$2"
if [ "$sub" = "print" ]; then
  [ "$arg2" = "system/cc.imcodes.node" ] && [ -f "{sdir}/stubborn.loaded" ] && echo "" && exit 0
  exit 113
elif [ "$sub" = "bootstrap" ]; then
  touch "{sdir}/stubborn.loaded"
  exit 0
elif [ "$sub" = "kickstart" ]; then
  exit 1
fi
exit 0
"#,
                log = launchctl_log.display(),
                sdir = sdir.display(),
            );
            write_exec(&mock_bin.join("launchctl"), &mock_launchctl);
            write_exec(&mock_bin.join("codesign"), "#!/bin/sh\nexit 0\n");
            write_exec(&mock_bin.join("file"), "#!/bin/sh\necho 'Mach-O 64-bit executable'\n");

            let ctx = MacosLaunchdContext {
                domain: "system".into(),
                label: "cc.imcodes.node".into(),
                plist_path: sdir.join("cc.imcodes.node.plist"),
                watchdog_label: None,
                watchdog_plist_path: None,
                current_pid: 0,
            };
            fs::write(&ctx.plist_path, "plist").unwrap();
            let expected_sha = sha256_hex(fs::read(&staged_bin).unwrap().as_slice());
            let mut sh = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
                ctx: &ctx,
                target_exe: &target_exe,
                staged_bin: &staged_bin,
                manifest_path: &manifest_path,
                staged_manifest_path: &staged_manifest,
                health_lease_path: &health_lease,
                liveness_lease_path: &liveness_lease,
                upgrade_result_path: &result_path,
                staging_dir: &stage_dir,
                helper_label: "",
                helper_plist_path: None,
                target_version: "0.2.0",
                expected_sha256: &expected_sha,
                health_timeout_ms: 500,
            });
            sh = sh
                .replacen("sleep 1\n", "", 1)
                .replace("while [ \"$tries\" -lt 20 ]; do", "while [ \"$tries\" -lt 2 ]; do")
                .replace("sleep 0.5", "sleep 0.05");
            let script_file = sdir.join("run.sh");
            write_exec(&script_file, &sh);
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.arg(&script_file);
            let sys_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
            cmd.env("PATH", format!("{}:{sys_path}", mock_bin.display()));
            let out = cmd.output().unwrap();
            assert!(!out.status.success());
            let res_e: Value = serde_json::from_str(&fs::read_to_string(&result_path).unwrap()).unwrap();
            assert_eq!(res_e["ok"], false);
            assert_eq!(res_e["rolledBack"], false);
            assert!(res_e["reason"].as_str().unwrap().contains("stop_failed"));
            // Failed binary must NOT be overwritten and .upgrade-old backup must stay preserved!
            assert_eq!(fs::read_to_string(&target_exe).unwrap(), "#!/bin/sh\necho 0.2.0\n");
            assert!(app_dir.join("imcodes-node-macos.upgrade-old").exists());
        }

        // Case F: imcodes_pid_matches_target rejects unrelated process whose CLI args happen to contain $IMCODES_DST
        {
            let sdir = base_dir.join("pid_args_mismatch");
            fs::create_dir_all(&sdir).unwrap();
            let target_exe = sdir.join("imcodes-node-macos");
            write_exec(&target_exe, "#!/bin/sh\nexit 0\n");

            // Spawn `/bin/sh -c 'sleep 5' _ <target_exe>` -> `args` contains `target_exe`, `comm` is `/bin/sh`!
            let mut child = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg("sleep 5")
                .arg("_")
                .arg(&target_exe)
                .spawn()
                .unwrap();
            let cpid = child.id();

            let snippet = format!(
                r#"#!/bin/sh
IMCODES_DST={dst}
IMCODES_DOMAIN=system
IMCODES_LABEL=nonexistent.test.unit
imcodes_launchd_pid() {{ echo ""; }}
imcodes_realpath() {{ ( d=$(dirname "$1" 2>/dev/null) || exit 1; cd "$d" 2>/dev/null || exit 1; printf '%s/%s' "$(pwd -P)" "$(basename "$1")" ); }}
imcodes_pid_matches_target() {{
  case "$1" in ''|*[!0-9]*|0|1) return 1;; esac
  unit_pid=$(imcodes_launchd_pid)
  if [ "$unit_pid" = "$1" ]; then return 0; fi
  comm_path=$(ps -p "$1" -o comm= 2>/dev/null || true)
  [ -n "$comm_path" ] || return 1
  if [ "$comm_path" = "$IMCODES_DST" ]; then return 0; fi
  real_comm=$(imcodes_realpath "$comm_path")
  real_dst=$(imcodes_realpath "$IMCODES_DST")
  [ -n "$real_comm" ] && [ -n "$real_dst" ] && [ "$real_comm" = "$real_dst" ] && return 0
  return 1
}}
imcodes_pid_matches_target {cpid}
"#,
                dst = sh_single_quote(&target_exe.to_string_lossy()),
            );
            let check_sh = sdir.join("check_pid.sh");
            write_exec(&check_sh, &snippet);
            let out = std::process::Command::new("/bin/sh").arg(&check_sh).status().unwrap();
            let _ = child.kill();
            let _ = child.wait();
            assert!(!out.success(), "process with target_exe only in args (comm=/bin/sleep) must NOT match");
        }

        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn windows_helper_handshake_gates_parent_shutdown_on_preflight_ready_vs_failed_and_timeout() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_hs_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = make_test_edge_config(&dir, None);
        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: "0.2.0".into(),
                source: Some("test".into()),
            },
            artifact: ArtifactMetadata {
                file_name: "imcodes-edge.exe".into(),
                os: "win".into(),
                arch: "x64".into(),
                abi_profile: ABI_PROFILE_EDGE.into(),
                size: 10,
                sha256: "a".repeat(64),
                authenticode_signer_sha256: Some("b".repeat(64)),
            },
        };
        let win_ctx_standalone = WindowsUpgradeContext {
            use_scheduled_task: false,
            task_name: "imcodes-node".into(),
            watchdog_task_name: None,
        };
        let win_ctx_task = WindowsUpgradeContext {
            use_scheduled_task: true,
            task_name: "imcodes-node".into(),
            watchdog_task_name: None,
        };

        // 1. Normal `ready` -> parent writes `parent.confirm` (matching token) -> helper proceeds
        let s1 = dir.join("s1");
        fs::create_dir_all(&s1).unwrap();
        let (done_tx1, done_rx1) = std::sync::mpsc::channel();
        let aborted1 = std::cell::Cell::new(false);
        launch_windows_self_upgrade_with(
            &cfg,
            &dir.join("imcodes-node.exe"),
            &s1.join("missing_no_probe"),
            &s1,
            &dir.join("manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            Some(&"b".repeat(64)),
            &win_ctx_standalone,
            Duration::from_secs(2),
            &|launch| {
                let sdir = s1.clone();
                let tok = launch.handoff_token.to_string();
                let tx = done_tx1.clone();
                std::thread::spawn(move || {
                    let _ = fs::write(sdir.join("helper.ready"), &tok);
                    let deadline = std::time::Instant::now() + Duration::from_secs(2);
                    while std::time::Instant::now() < deadline {
                        if sdir.join("parent.abort").is_file() {
                            let _ = tx.send("aborted");
                            return;
                        }
                        if let Ok(c) = fs::read_to_string(sdir.join("parent.confirm")) {
                            if c.trim() == tok {
                                let _ = tx.send("confirmed");
                                return;
                            }
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    let _ = tx.send("timeout");
                });
                Ok(())
            },
            &|_| aborted1.set(true),
        )
        .expect("matching helper.ready should confirm takeover");
        assert!(!aborted1.get());
        assert_eq!(done_rx1.recv_timeout(Duration::from_secs(2)).unwrap(), "confirmed");

        // 2. Helper secondary preflight fails (`helper.failed`): parent writes `parent.abort`,
        // NEVER writes `parent.confirm`, invokes `abort_helper`, and stays alive cleanly
        let s2 = dir.join("s2");
        fs::create_dir_all(&s2).unwrap();
        let aborted2 = std::cell::Cell::new(false);
        let err2 = launch_windows_self_upgrade_with(
            &cfg,
            &dir.join("imcodes-node.exe"),
            &s2.join("missing_no_probe"),
            &s2,
            &dir.join("manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            Some(&"b".repeat(64)),
            &win_ctx_standalone,
            Duration::from_secs(2),
            &|_| {
                let p = s2.join("helper.failed");
                std::thread::spawn(move || {
                    let _ = fs::write(p, "staged_signer_mismatch");
                });
                Ok(())
            },
            &|_| aborted2.set(true),
        )
        .unwrap_err();
        assert_eq!(err2, "staged_signer_mismatch");
        assert!(aborted2.get(), "standalone abort_helper must run on failure too");
        assert!(s2.join("parent.abort").is_file());
        assert!(!s2.join("parent.confirm").exists());

        // 3. Late-ready-after-timeout (both task & standalone): helper writes `helper.ready` AFTER
        // parent's deadline expired; parent writes `parent.abort`, never writes `parent.confirm`,
        // calls `abort_helper`, and late helper observes abort & exits without entering stop/swap!
        for (idx, ctx_case) in [&win_ctx_task, &win_ctx_standalone].iter().enumerate() {
            let s3 = dir.join(format!("s3_{idx}"));
            fs::create_dir_all(&s3).unwrap();
            let (abort_tx, abort_rx) = std::sync::mpsc::channel::<()>();
            let (helper_res_tx, helper_res_rx) = std::sync::mpsc::channel::<&'static str>();
            let abort_rx_cell = std::sync::Mutex::new(Some(abort_rx));
            let err3 = launch_windows_self_upgrade_with(
                &cfg,
                &dir.join("imcodes-node.exe"),
                &s3.join("missing_no_probe"),
                &s3,
                &dir.join("manifest.json"),
                &manifest,
                "0.2.0",
                &"a".repeat(64),
                Some(&"b".repeat(64)),
                ctx_case,
                Duration::from_millis(60),
                &|launch| {
                    assert!(launch.script_path.is_file());
                    let sdir = s3.clone();
                    let tok = launch.handoff_token.to_string();
                    let rx = abort_rx_cell.lock().unwrap().take().unwrap();
                    let tx = helper_res_tx.clone();
                    std::thread::spawn(move || {
                        // Simulate helper finishing preflight LATE (only after parent already timed out!)
                        let _ = rx.recv_timeout(Duration::from_secs(2));
                        let _ = fs::write(sdir.join("helper.ready"), &tok);
                        let deadline = std::time::Instant::now() + Duration::from_secs(2);
                        while std::time::Instant::now() < deadline {
                            if sdir.join("parent.abort").is_file() {
                                let _ = tx.send("aborted_without_confirm");
                                return;
                            }
                            if let Ok(c) = fs::read_to_string(sdir.join("parent.confirm")) {
                                if c.trim() == tok {
                                    let _ = tx.send("confirmed_unexpectedly");
                                    return;
                                }
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        let _ = tx.send("timeout");
                    });
                    Ok(())
                },
                &|_| {
                    let _ = abort_tx.send(());
                },
            )
            .unwrap_err();
            assert_eq!(err3, "windows_helper_handshake_timeout");
            assert!(s3.join("parent.abort").is_file());
            assert!(!s3.join("parent.confirm").exists());
            assert_eq!(
                helper_res_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
                "aborted_without_confirm",
                "late helper after timeout must NOT receive confirm or proceed into stop/swap"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn macos_upgrade_script_sed_parses_both_compact_and_pretty_spaced_leases() {
        let dir = std::env::temp_dir().join(format!("imcodes_lease_sed_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let ctx = MacosLaunchdContext {
            domain: "system".into(),
            label: "cc.imcodes.node".into(),
            plist_path: dir.join("cc.imcodes.node.plist"),
            watchdog_label: None,
            watchdog_plist_path: None,
            current_pid: 0,
        };
        let sh = render_macos_launchd_upgrade_script(&MacosLaunchdUpgradeScriptInput {
            ctx: &ctx,
            target_exe: &dir.join("imcodes-node-macos"),
            staged_bin: &dir.join("staged"),
            manifest_path: &dir.join("manifest.json"),
            staged_manifest_path: &dir.join("staged-manifest.json"),
            health_lease_path: &dir.join("health-lease.json"),
            liveness_lease_path: &dir.join("liveness-lease.json"),
            upgrade_result_path: &dir.join("result.json"),
            staging_dir: &dir.join("stage"),
            helper_label: "",
            helper_plist_path: None,
            target_version: "0.2.0",
            expected_sha256: &"a".repeat(64),
            health_timeout_ms: 2500,
        });
        assert!(sh.contains(r#"sed -n 's/.*"pid":[[:space:]]*\([0-9][0-9]*\).*/\1/p'"#));
        assert!(sh.contains(r#"sed -n 's/.*"updatedAt":[[:space:]]*\([0-9][0-9]*\).*/\1/p'"#));
        assert!(sh.contains(r#"sed -n 's/.*"version":[[:space:]]*\([0-9][0-9]*\).*/\1/p'"#));

        // Extract the exact 3 sed lines emitted into upgrade.sh and execute under /bin/sh
        let lease_lines: Vec<&str> = sh
            .lines()
            .filter(|line| line.trim_start().starts_with("lease_"))
            .map(str::trim)
            .collect();
        assert_eq!(lease_lines.len(), 3);

        for (label, payload, expected_pid, expected_at) in [
            (
                "compact",
                "{\"version\":1,\"pid\":4194304,\"updatedAt\":1796671832935}\n",
                "4194304",
                "1796671832935",
            ),
            (
                "pretty_spaced",
                "{\n  \"version\": 1,\n  \"pid\": 38346,\n  \"updatedAt\": 1796671832935\n}\n",
                "38346",
                "1796671832935",
            ),
            (
                "tab_spaced",
                "{\n  \"version\":\t1,\n  \"pid\":\t987654,\n  \"updatedAt\":\t1800000000123\n}\n",
                "987654",
                "1800000000123",
            ),
        ] {
            let lease_path = dir.join(format!("lease_{label}.json"));
            fs::write(&lease_path, payload).unwrap();
            let probe_cmd = format!(
                "IMCODES_LEASE=\"{}\"\n{}\nprintf '%s:%s:%s' \"$lease_ver\" \"$lease_pid\" \"$lease_at\"",
                lease_path.display(),
                lease_lines.join("\n")
            );
            let out = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(&probe_cmd)
                .output()
                .unwrap();
            assert!(out.status.success(), "{label} failed");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout),
                format!("1:{expected_pid}:{expected_at}"),
                "mismatch for {label}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_safe_upgrade_target_exe_guards_deleted_and_upgrade_old_chaining() {
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new("/etc/imcodes/node/imcodes-node")),
            Ok(PathBuf::from("/etc/imcodes/node/imcodes-node"))
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new("/etc/imcodes/node/imcodes-node (deleted)")),
            Ok(PathBuf::from("/etc/imcodes/node/imcodes-node"))
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new(
                "/etc/imcodes/node/imcodes-node.upgrade-old"
            )),
            Err("superseded_upgrade_old_binary")
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new(
                "/etc/imcodes/node/imcodes-node.upgrade-old (deleted)"
            )),
            Err("superseded_upgrade_old_binary")
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new(
                "/etc/imcodes/node/imcodes-node.upgrade-old (deleted).upgrade-old (deleted)"
            )),
            Err("superseded_upgrade_old_binary")
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new(
                "/etc/imcodes/node/imcodes-node (deleted) (deleted)"
            )),
            Err("invalid_current_exe")
        );
        assert_eq!(
            resolve_safe_upgrade_target_exe(Path::new(
                "/etc/imcodes (deleted)/node/imcodes-node"
            )),
            Err("invalid_current_exe")
        );

        let dir = std::env::temp_dir().join(format!("imcodes_deleted_guard_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bad_target = dir.join("imcodes-node.upgrade-old (deleted)");
        let staged = dir.join("staged-bin");
        fs::write(&bad_target, b"old").unwrap();
        fs::write(&staged, b"new").unwrap();
        let err = replace_relaunch_and_verify_health(
            &bad_target,
            &staged,
            "1.2.3",
            &dir.join("health-lease.json"),
            &dir.join("last-upgrade-result.json"),
            &[],
            500,
            false,
        )
        .unwrap_err();
        assert_eq!(err, "invalid_target_exe");
        assert!(!dir.join("imcodes-node.upgrade-old (deleted).upgrade-old").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_stale_deleted_upgrade_artifacts_removes_deleted_but_keeps_valid_backup() {
        let dir = std::env::temp_dir().join(format!("imcodes_cleanup_del_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("imcodes-node");
        let valid_backup = dir.join("imcodes-node.upgrade-old");
        let valid_manifest = dir.join("imcodes-node.manifest.json");
        let stale_1 = dir.join("imcodes-node.upgrade-old (deleted)");
        let stale_2 = dir.join("imcodes-node.upgrade-old (deleted).manifest.json");
        let stale_3 = dir.join("imcodes-node.upgrade-old (deleted).upgrade-old (deleted)");
        let unrelated = dir.join("other-tool.upgrade-old (deleted)");

        for p in [
            &exe,
            &valid_backup,
            &valid_manifest,
            &stale_1,
            &stale_2,
            &stale_3,
            &unrelated,
        ] {
            fs::write(p, b"x").unwrap();
        }

        let removed = cleanup_stale_deleted_upgrade_artifacts(&exe);
        assert_eq!(removed, 3);
        assert!(exe.exists());
        assert!(valid_backup.exists(), "normal .upgrade-old rollback backup must stay intact");
        assert!(valid_manifest.exists());
        assert!(unrelated.exists());
        assert!(!stale_1.exists());
        assert!(!stale_2.exists());
        assert!(!stale_3.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn upgrade_handoff_success_triggers_shutdown_and_hard_exit_watchdog_while_failure_cancels() {
        let dir = std::env::temp_dir().join(format!("imcodes_watchdog_upg_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let target_exe = dir.join("imcodes-edge-linux");
        fs::write(&target_exe, b"#!/bin/sh\necho 0.0.1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target_exe, fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Pre-existing stale (deleted) artifact must be cleaned automatically on successful upgrade.
        let stale_deleted = dir.join("imcodes-edge-linux.upgrade-old (deleted)");
        fs::write(&stale_deleted, b"stale").unwrap();

        let ver = "2026.12.9999";
        let script = format!(
            "#!/bin/sh\n\
if [ \"$1\" = \"--version\" ]; then\n\
  echo {ver}\n\
  exit 0\n\
fi\n\
state_dir=\"\"\n\
while [ $# -gt 0 ]; do\n\
  if [ \"$1\" = \"--state-dir\" ]; then\n\
    state_dir=\"$2\"\n\
    shift 2\n\
    continue\n\
  fi\n\
  shift\n\
done\n\
ts=$(( $(date +%s) * 1000 + 2000 ))\n\
printf '{{\"version\":1,\"pid\":%s,\"updatedAt\":%s}}' \"$$\" \"$ts\" > \"$state_dir/health-lease.json\"\n\
sleep 2\n"
        );
        let payload = script.into_bytes();
        let hdrs_block = http_artifact_headers_block("linux", "imcodes-edge-linux", ver, &payload);

        let mode_404 = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let mode_srv = mode_404.clone();
        let payload_srv = payload.clone();
        let (addr, srv_handle) = spawn_http_mock_server(move |_req, _hdrs| {
            let mode_srv = mode_srv.clone();
            let hdrs_block = hdrs_block.clone();
            let payload_srv = payload_srv.clone();
            async move {
                if mode_srv.load(std::sync::atomic::Ordering::Acquire) {
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\nConnection: close\r\n\r\ngone".to_vec()
                } else {
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\n{hdrs_block}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        payload_srv.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&payload_srv);
                    out
                }
            }
        })
        .await;

        let exit_codes = Arc::new(std::sync::Mutex::new(Vec::<i32>::new()));
        let exit_codes_cb = exit_codes.clone();
        let cfg = make_test_edge_config(&dir, Some(target_exe.clone()));
        let cred = make_test_cred(format!("http://{addr}"));
        let lock_handle =
            crate::instance_lock::acquire_daemon_instance_lock(&cfg, &target_exe).unwrap();
        let coord = UpgradeCoordinator::new(
            cfg.clone(),
            Arc::new(Mutex::new(cred)),
            Arc::new(AllowUpgradeBridge),
        )
        .with_instance_lock(Some(lock_handle))
        .with_exit_watchdog_for_test(
            Duration::from_millis(40),
            Arc::new(move |code| {
                exit_codes_cb.lock().unwrap().push(code);
            }),
        );

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Failed upgrade keeps process alive and never triggers shutdown or exit watchdog.
        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": ver }),
                out_tx.clone(),
                shutdown_tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let blocked = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(blocked["type"], "daemon.upgrade_blocked");
        coord.wait_idle().await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(!*shutdown_rx.borrow());
        assert!(exit_codes.lock().unwrap().is_empty());

        // 2. Successful upgrade sends shutdown_tx AND fires the bounded hard-exit watchdog thread.
        mode_404.store(false, std::sync::atomic::Ordering::Release);
        coord
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": ver }),
                out_tx,
                shutdown_tx,
                auth_rx,
            )
            .await;
        coord.wait_idle().await;
        assert!(*shutdown_rx.borrow(), "shutdown_tx must be true on handoff success");
        assert!(!stale_deleted.exists(), "stale (deleted) artifact must be cleaned");
        // Handoff success must release the state_dir instance lock so replacement acquires cleanly.
        let lock_after =
            crate::instance_lock::acquire_daemon_instance_lock(&cfg, &target_exe).unwrap();
        lock_after.release();

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if !exit_codes.lock().unwrap().is_empty() {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "hard-exit watchdog thread failed to fire"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(*exit_codes.lock().unwrap(), vec![0]);

        srv_handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn rollback_lock_reacquire_failure_stops_networking_instead_of_running_lockless() {
        let dir = std::env::temp_dir().join(format!("imcodes_rollback_lock_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target_exe = dir.join("imcodes-edge-linux");
        fs::write(&target_exe, b"#!/bin/sh\necho 0.0.1\n").unwrap();
        let cfg = make_test_edge_config(&dir, Some(target_exe.clone()));
        let cred = make_test_cred("http://127.0.0.1:9".to_string());

        let initial_lock =
            crate::instance_lock::acquire_daemon_instance_lock(&cfg, &target_exe).unwrap();
        assert!(initial_lock.is_locked());
        // Simulate release before !systemd_exec_handoff relaunch, then replacement holds the OS lock.
        initial_lock.release();
        assert!(!initial_lock.is_locked());
        let contender_lock =
            crate::instance_lock::acquire_daemon_instance_lock(&cfg, &target_exe).unwrap();
        assert!(contender_lock.is_locked());

        let exit_codes = Arc::new(std::sync::Mutex::new(Vec::<i32>::new()));
        let exit_codes_cb = exit_codes.clone();
        let coord = UpgradeCoordinator::new(
            cfg.clone(),
            Arc::new(Mutex::new(cred)),
            Arc::new(AllowUpgradeBridge),
        )
        .with_instance_lock(Some(initial_lock.clone()))
        .with_exit_watchdog_for_test(
            Duration::from_millis(30),
            Arc::new(move |code| {
                exit_codes_cb.lock().unwrap().push(code);
            }),
        );

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let resumed = coord.reacquire_lock_on_rollback_or_yield(&target_exe, &shutdown_tx);
        assert!(!resumed, "cannot resume networking when rollback fails to reacquire lock");
        assert!(!initial_lock.is_locked());
        assert!(*shutdown_rx.borrow(), "shutdown_tx must fire immediately");

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while exit_codes.lock().unwrap().is_empty() {
            assert!(std::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(*exit_codes.lock().unwrap(), vec![0]);

        // Once contender releases, rollback reacquire succeeds cleanly without shutting down.
        contender_lock.release();
        let (shutdown_tx2, shutdown_rx2) = watch::channel(false);
        assert!(coord.reacquire_lock_on_rollback_or_yield(&target_exe, &shutdown_tx2));
        assert!(initial_lock.is_locked());
        assert!(!*shutdown_rx2.borrow());

        initial_lock.release();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn manifest_path_for_executable_places_sidecar_outside_sealed_app_bundle() {
        let app_exe = PathBuf::from(
            "/Library/Application Support/imcodes-node/IM.codes Node.app/Contents/MacOS/imcodes-node-macos",
        );
        assert_eq!(
            manifest_path_for_executable(&app_exe),
            PathBuf::from("/Library/Application Support/imcodes-node/imcodes-node-macos.manifest.json")
        );
        let bare_exe = PathBuf::from("/Library/Application Support/imcodes-node/imcodes-edge-macos");
        assert_eq!(
            manifest_path_for_executable(&bare_exe),
            PathBuf::from("/Library/Application Support/imcodes-node/imcodes-edge-macos.manifest.json")
        );
    }

    #[test]
    fn rewrite_macos_plist_program_executable_handles_single_and_multiline_and_escapes_xml() {
        let new_exe = Path::new("/tmp/a & b/IM.codes Node.app/Contents/MacOS/imcodes-node-macos");
        let single_line = concat!(
            "<dict>\n",
            "  <key>Label</key><string>cc.imcodes.node</string>\n",
            "  <key>ProgramArguments</key><array><string>/old/bin</string><string>--headless</string></array>\n",
            "</dict>\n"
        );
        let rewritten_single =
            rewrite_macos_plist_program_executable(single_line, new_exe).unwrap();
        assert!(rewritten_single.contains(
            "<key>ProgramArguments</key><array><string>/tmp/a &amp; b/IM.codes Node.app/Contents/MacOS/imcodes-node-macos</string><string>--headless</string></array>"
        ));

        let multi_line = concat!(
            "<dict>\n",
            "  <key>ProgramArguments</key>\n",
            "  <array>\n",
            "    <string>/old/bin</string>\n",
            "    <string>--watchdog</string>\n",
            "  </array>\n",
            "</dict>\n"
        );
        let rewritten_multi = rewrite_macos_plist_program_executable(multi_line, new_exe).unwrap();
        assert!(rewritten_multi.contains(
            "<string>/tmp/a &amp; b/IM.codes Node.app/Contents/MacOS/imcodes-node-macos</string>"
        ));
        assert!(rewritten_multi.contains("<string>--watchdog</string>"));
    }

    #[test]
    fn verify_safe_macos_node_app_zip_listing_rejects_symlinks_traversal_and_wrong_roots() {
        let valid = "\
Archive:  /tmp/imcodes-edge-macos-app.zip\n\
Zip file size: 2006 bytes, number of entries: 6\n\
drwxr-xr-x  2.1 unx        0 bx stor 26-Dec-15 19:23 IM.codes Node.app/\n\
drwxr-xr-x  2.1 unx        0 bx stor 26-Dec-15 19:23 IM.codes Node.app/Contents/\n\
-rw-r--r--  2.1 unx      512 bx defN 26-Dec-15 19:23 IM.codes Node.app/Contents/Info.plist\n\
drwxr-xr-x  2.1 unx        0 bx stor 26-Dec-15 19:23 IM.codes Node.app/Contents/MacOS/\n\
-rwxr-xr-x  2.1 unx   102400 bx defN 26-Dec-15 19:23 IM.codes Node.app/Contents/MacOS/imcodes-node-macos\n\
-rw-r--r--  2.1 unx      163 bX defN 26-Dec-15 19:23 IM.codes Node.app/Contents/MacOS/._imcodes-node-macos\n\
6 files, 103075 bytes uncompressed, 51200 bytes compressed:  50.3%\n";
        verify_safe_macos_node_app_zip_listing(valid, "IM.codes Node.app", "imcodes-node-macos")
            .unwrap();

        let symlink_listing = "\
lrwxr-xr-x  2.0 unx       10 bx stor 26-Jan-01 00:00 IM.codes Node.app/Contents/link\n\
-rwxr-xr-x  2.0 unx   102400 bx defN 26-Jan-01 00:00 IM.codes Node.app/Contents/MacOS/imcodes-node-macos\n";
        assert!(verify_safe_macos_node_app_zip_listing(
            symlink_listing,
            "IM.codes Node.app",
            "imcodes-node-macos"
        )
        .unwrap_err()
        .contains("symlink"));

        let traversal_listing = "\
-rw-r--r--  2.0 unx       10 bx stor 26-Jan-01 00:00 IM.codes Node.app/../evil\n\
-rwxr-xr-x  2.0 unx   102400 bx defN 26-Jan-01 00:00 IM.codes Node.app/Contents/MacOS/imcodes-node-macos\n";
        assert!(verify_safe_macos_node_app_zip_listing(
            traversal_listing,
            "IM.codes Node.app",
            "imcodes-node-macos"
        )
        .is_err());

        let wrong_root = "\
-rw-r--r--  2.0 unx       10 bx stor 26-Jan-01 00:00 Other.app/Contents/MacOS/imcodes-node-macos\n";
        assert!(verify_safe_macos_node_app_zip_listing(
            wrong_root,
            "IM.codes Node.app",
            "imcodes-node-macos"
        )
        .is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn extract_and_verify_macos_node_app_archive_handles_real_signed_ditto_zip() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_app_zip_{}", Uuid::new_v4()));
        let src_app = dir.join("src").join("IM.codes Node.app");
        let src_exe = src_app.join("Contents").join("MacOS").join("imcodes-node-macos");
        fs::create_dir_all(src_exe.parent().unwrap()).unwrap();

        let c_src = dir.join("stub.c");
        fs::write(
            &c_src,
            "#include <stdio.h>\n#include <string.h>\nint main(int argc, char **argv){ if (argc > 1 && strcmp(argv[1], \"--version\") == 0) { puts(\"0.5.0\"); return 0; } return 0; }\n",
        )
        .unwrap();
        let cc_status = std::process::Command::new("/usr/bin/cc")
            .arg(&c_src)
            .arg("-o")
            .arg(&src_exe)
            .status()
            .unwrap();
        assert!(cc_status.success());
        fs::set_permissions(&src_exe, fs::Permissions::from_mode(0o755)).unwrap();

        let info_plist = crate::service::render_macos_node_app_info_plist("0.5.0");
        fs::write(src_app.join("Contents").join("Info.plist"), info_plist).unwrap();

        let cs_status = std::process::Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&src_app)
            .status()
            .unwrap();
        assert!(cs_status.success());

        let zip_path = dir.join("imcodes-edge-macos-app.zip");
        let ditto_status = std::process::Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--keepParent"])
            .arg(&src_app)
            .arg(&zip_path)
            .status()
            .unwrap();
        assert!(ditto_status.success());

        let extract_dir = dir.join("extract");
        let (bundle, exe, exe_sha) =
            extract_and_verify_macos_node_app_archive(&zip_path, &extract_dir, "0.5.0").unwrap();
        assert!(bundle.is_dir());
        assert!(exe.is_file());
        assert_eq!(exe_sha, sha256_hex(&fs::read(&src_exe).unwrap()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_launchd_script_bare_to_app_migration_and_rollback_restores_both_plists_and_removes_app() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_app_mig_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let run_case = |case_name: &str, should_be_healthy: bool| {
            let root = dir.join(case_name);
            let bin_dir = root.join("bin");
            let state_dir = root.join("state");
            let stage_dir = root.join("stage");
            fs::create_dir_all(&bin_dir).unwrap();
            fs::create_dir_all(&state_dir).unwrap();
            fs::create_dir_all(&stage_dir).unwrap();

            let old_exe = root.join("imcodes-node");
            fs::write(&old_exe, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 0.1.0; exit 0; fi\n").unwrap();
            fs::set_permissions(&old_exe, fs::Permissions::from_mode(0o755)).unwrap();

            let target_app = root.join("IM.codes Node.app");
            let target_exe = target_app.join("Contents").join("MacOS").join("imcodes-node-macos");
            let manifest_path = manifest_path_for_executable(&target_exe);

            let staged_app = stage_dir.join("IM.codes Node.app");
            let staged_exe = staged_app.join("Contents").join("MacOS").join("imcodes-node-macos");
            fs::create_dir_all(staged_exe.parent().unwrap()).unwrap();
            fs::write(&staged_app.join("Contents").join("Info.plist"), "<plist/>").unwrap();

            let health_lease_path = state_dir.join("health-lease.json");
            let liveness_lease_path = state_dir.join("liveness-lease.json");
            let upgrade_result_path = state_dir.join("upgrade-result.json");
            let child_script = if should_be_healthy {
                format!(
                    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 0.2.0; exit 0; fi\nnow_ms=$(( $(date +%s) * 1000 ))\nprintf '{{\"version\":1,\"pid\":%s,\"updatedAt\":%s}}' \"$$\" \"$now_ms\" > '{}'\nsleep 4\n",
                    health_lease_path.display()
                )
            } else {
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 0.2.0; exit 0; fi\nsleep 4\n".to_string()
            };
            fs::write(&staged_exe, child_script).unwrap();
            fs::set_permissions(&staged_exe, fs::Permissions::from_mode(0o755)).unwrap();
            let staged_sha = sha256_hex(&fs::read(&staged_exe).unwrap());

            let main_plist = root.join("cc.imcodes.node.plist");
            let wd_plist = root.join("cc.imcodes.node.watchdog.plist");
            let orig_main_xml = format!(
                "<plist><dict><key>Label</key><string>cc.imcodes.node</string><key>ProgramArguments</key><array><string>{}</string></array></dict></plist>\n",
                old_exe.display()
            );
            let orig_wd_xml = format!(
                "<plist><dict><key>Label</key><string>cc.imcodes.node.watchdog</string><key>ProgramArguments</key><array><string>{}</string><string>--watchdog</string></array></dict></plist>\n",
                old_exe.display()
            );
            fs::write(&main_plist, &orig_main_xml).unwrap();
            fs::write(&wd_plist, &orig_wd_xml).unwrap();

            let staged_plist = stage_dir.join("main.plist.pending");
            let staged_wd_plist = stage_dir.join("watchdog.plist.pending");
            let new_main_xml = rewrite_macos_plist_program_executable(&orig_main_xml, &target_exe).unwrap();
            let new_wd_xml = rewrite_macos_plist_program_executable(&orig_wd_xml, &target_exe).unwrap();
            fs::write(&staged_plist, &new_main_xml).unwrap();
            fs::write(&staged_wd_plist, &new_wd_xml).unwrap();

            let staged_manifest = stage_dir.join("manifest.json");
            fs::write(&staged_manifest, r#"{"schemaVersion":1}"#).unwrap();

            // Mock launchctl tracking unit state + running pid
            let unit_loaded_flag = root.join("unit.loaded");
            let wd_loaded_flag = root.join("wd.loaded");
            let unit_pid_file = root.join("unit.pid");
            fs::write(&unit_loaded_flag, "1").unwrap();
            fs::write(&wd_loaded_flag, "1").unwrap();
            let mock_launchctl = bin_dir.join("launchctl");
            let mock_launchctl_body = format!(
                r#"#!/bin/sh
sub="$1"
shift
case "$sub" in
  print)
    t="$1"
    if [ "$t" = "system/cc.imcodes.node.watchdog" ]; then
      [ -f "{wd_flag}" ] && exit 0 || exit 1
    fi
    if [ "$t" = "system/cc.imcodes.node" ] && [ -f "{u_flag}" ]; then
      p=$(cat "{pid_file}" 2>/dev/null || true)
      [ -n "$p" ] && echo "  pid = $p"
      exit 0
    fi
    exit 1
    ;;
  bootstrap)
    plist="$2"
    if echo "$plist" | grep -q watchdog; then
      touch "{wd_flag}"
    else
      touch "{u_flag}"
    fi
    exit 0
    ;;
  bootout)
    t="$1"
    if echo "$t" | grep -q watchdog; then
      rm -f "{wd_flag}"
    else
      rm -f "{u_flag}"
      p=$(cat "{pid_file}" 2>/dev/null || true)
      if [ -n "$p" ]; then kill "$p" 2>/dev/null || true; fi
      rm -f "{pid_file}"
    fi
    exit 0
    ;;
  kickstart)
    prog=$(sed -n 's/.*<key>ProgramArguments<\/key><array><string>\([^<]*\)<\/string>.*/\1/p' "{main_plist}" | head -n 1)
    if [ -x "$prog" ]; then
      "$prog" --run >/dev/null 2>&1 &
      echo "$!" > "{pid_file}"
    fi
    exit 0
    ;;
esac
exit 0
"#,
                wd_flag = wd_loaded_flag.display(),
                u_flag = unit_loaded_flag.display(),
                pid_file = unit_pid_file.display(),
                main_plist = main_plist.display(),
            );
            fs::write(&mock_launchctl, mock_launchctl_body).unwrap();
            fs::set_permissions(&mock_launchctl, fs::Permissions::from_mode(0o755)).unwrap();

            let ctx = MacosLaunchdContext {
                domain: "system".into(),
                label: "cc.imcodes.node".into(),
                plist_path: main_plist.clone(),
                watchdog_label: Some("cc.imcodes.node.watchdog".into()),
                watchdog_plist_path: Some(wd_plist.clone()),
                current_pid: 999_999,
            };
            let migration = MacosLaunchdBundleMigration {
                old_exe: &old_exe,
                target_app_bundle: &target_app,
                staged_app_bundle: &staged_app,
                staged_plist_path: Some(&staged_plist),
                staged_watchdog_plist_path: Some(&staged_wd_plist),
            };
            let script = render_macos_launchd_upgrade_script_with_bundle(
                &MacosLaunchdUpgradeScriptInput {
                    ctx: &ctx,
                    target_exe: &target_exe,
                    staged_bin: &staged_exe,
                    manifest_path: &manifest_path,
                    staged_manifest_path: &staged_manifest,
                    health_lease_path: &health_lease_path,
                    liveness_lease_path: &liveness_lease_path,
                    upgrade_result_path: &upgrade_result_path,
                    staging_dir: &stage_dir,
                    helper_label: "",
                    helper_plist_path: None,
                    target_version: "0.2.0",
                    expected_sha256: &staged_sha,
                    health_timeout_ms: if should_be_healthy { 5_000 } else { 500 },
                },
                Some(&migration),
            );
            let script_path = stage_dir.join("upgrade.sh");
            fs::write(&script_path, &script).unwrap();
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();

            let path_env = format!("{}:/bin:/usr/bin", bin_dir.display());
            let out = std::process::Command::new("/bin/sh")
                .arg(&script_path)
                .env("PATH", path_env)
                .output()
                .unwrap();

            // Stop any background stub child started by mock launchctl
            if let Ok(pid_txt) = fs::read_to_string(&unit_pid_file) {
                if let Ok(pid) = pid_txt.trim().parse::<i32>() {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }

            let res_txt = fs::read_to_string(&upgrade_result_path).unwrap();
            if should_be_healthy {
                assert!(out.status.success(), "expected healthy upgrade exit 0: {res_txt}");
                assert!(res_txt.contains("\"ok\":true") && res_txt.contains("\"rolledBack\":false"), "{res_txt}");
                assert!(target_exe.is_file(), "target .app exe should exist after commit");
                assert!(!old_exe.exists(), "old bare binary should be cleaned after commit");
                assert!(manifest_path.is_file(), "manifest should be outside .app bundle");
                assert_eq!(fs::read_to_string(&main_plist).unwrap(), new_main_xml);
                assert_eq!(fs::read_to_string(&wd_plist).unwrap(), new_wd_xml);
                assert!(wd_loaded_flag.is_file(), "watchdog should be resumed");
            } else {
                assert!(!out.status.success(), "expected rollback exit != 0");
                assert!(res_txt.contains("\"ok\":false") && res_txt.contains("\"rolledBack\":true"), "{res_txt}");
                assert!(!target_app.exists(), ".app bundle must be removed on bare->app rollback");
                assert!(old_exe.is_file(), "old bare binary must survive rollback");
                assert_eq!(fs::read_to_string(&main_plist).unwrap(), orig_main_xml);
                assert_eq!(fs::read_to_string(&wd_plist).unwrap(), orig_wd_xml);
                assert!(wd_loaded_flag.is_file(), "watchdog should be resumed after rollback");
                assert!(!manifest_path.exists(), "manifest must not commit on rollback");
            }
        };

        run_case("rollback", false);
        run_case("commit", true);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sealed_macos_app_bundle_forbids_bare_fallback_and_inplace_overwrite_across_layers() {
        let dir = std::env::temp_dir().join(format!("imcodes_sealed_guard_{}", Uuid::new_v4()));
        let app_dir = dir.join("IM.codes Node.app");
        let app_exe = app_dir.join("Contents").join("MacOS").join("imcodes-node-macos");
        let bare_exe = dir.join("imcodes-edge-macos");
        let stage_dir = dir.join("stage");
        fs::create_dir_all(app_exe.parent().unwrap()).unwrap();
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(&app_exe, b"orig-app-exe").unwrap();
        fs::write(&bare_exe, b"orig-bare-exe").unwrap();

        // 1. Bare binary fallback allowed on 404/400, blocked on non-404/400.
        assert_eq!(decide_macos_app_archive_fallback(Some(&bare_exe), "artifact_http_404"), Ok(()));
        assert_eq!(decide_macos_app_archive_fallback(Some(&bare_exe), "artifact_http_400"), Ok(()));
        assert_eq!(
            decide_macos_app_archive_fallback(Some(&bare_exe), "artifact_http_500"),
            Err("fail_closed")
        );

        // 2. Running .app bundle MUST refuse bare fallback on 404/400 and fail closed on 500.
        assert_eq!(
            decide_macos_app_archive_fallback(Some(&app_exe), "artifact_http_404"),
            Err("macos_app_archive_required")
        );
        assert_eq!(
            decide_macos_app_archive_fallback(Some(&app_exe), "artifact_http_400"),
            Err("macos_app_archive_required")
        );
        assert_eq!(
            decide_macos_app_archive_fallback(Some(&app_exe), "session_revoked"),
            Err("fail_closed")
        );

        // 3. launch_macos_launchd_upgrade_with_bundle rejects bundle_migration=None for .app target BEFORE touching staging/launchd.
        let cfg = make_test_edge_config(&dir, Some(app_exe.clone()));
        let ctx = MacosLaunchdContext {
            domain: "system".into(),
            label: "cc.imcodes.node".into(),
            plist_path: dir.join("cc.imcodes.node.plist"),
            watchdog_label: None,
            watchdog_plist_path: None,
            current_pid: 4242,
        };
        let manifest = ArtifactManifest {
            schema_version: 1,
            build: ArtifactBuildInfo {
                version: "0.2.0".into(),
                source: Some("test".into()),
            },
            artifact: ArtifactMetadata {
                file_name: "imcodes-edge-macos".into(),
                os: "mac".into(),
                arch: "universal".into(),
                abi_profile: ABI_PROFILE_EDGE.into(),
                size: 12,
                sha256: "a".repeat(64),
                authenticode_signer_sha256: None,
            },
        };
        let staged_bin = stage_dir.join("imcodes-edge-macos");
        fs::write(&staged_bin, b"new-bare-bin").unwrap();
        let launchctl_called = std::cell::Cell::new(false);
        let err = launch_macos_launchd_upgrade_with_bundle(
            &ctx,
            &cfg,
            &app_exe,
            &staged_bin,
            &stage_dir,
            &dir.join("imcodes-node-macos.manifest.json"),
            &manifest,
            "0.2.0",
            &"a".repeat(64),
            None,
            &|_args| {
                launchctl_called.set(true);
                Ok(())
            },
            &|_p| {
                launchctl_called.set(true);
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(err, "macos_sealed_app_bare_overwrite_forbidden");
        assert!(!launchctl_called.get());
        assert!(!stage_dir.join("upgrade.sh").exists());
        assert_eq!(fs::read(&app_exe).unwrap(), b"orig-app-exe");

        // 4. Rendered shell script also aborts before bootout/overwrite if IMCODES_APP_DST is empty and IMCODES_DST is inside *.app/Contents/MacOS/*.
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = render_macos_launchd_upgrade_script_with_bundle(
                &MacosLaunchdUpgradeScriptInput {
                    ctx: &ctx,
                    target_exe: &app_exe,
                    staged_bin: &staged_bin,
                    manifest_path: &dir.join("imcodes-node-macos.manifest.json"),
                    staged_manifest_path: &stage_dir.join("manifest.json"),
                    health_lease_path: &cfg.health_lease_path(),
                    liveness_lease_path: &cfg.liveness_lease_path(),
                    upgrade_result_path: &cfg.upgrade_result_path(),
                    staging_dir: &stage_dir,
                    helper_label: "",
                    helper_plist_path: None,
                    target_version: "0.2.0",
                    expected_sha256: &sha256_hex(b"new-bare-bin"),
                    health_timeout_ms: 500,
                },
                None,
            );
            let script_path = stage_dir.join("guard.sh");
            fs::write(&script_path, script).unwrap();
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();
            let out = std::process::Command::new("/bin/sh").arg(&script_path).output().unwrap();
            assert!(!out.status.success());
            assert_eq!(fs::read(&app_exe).unwrap(), b"orig-app-exe");
            let res_txt = fs::read_to_string(cfg.upgrade_result_path()).unwrap();
            assert!(res_txt.contains("sealed_app_bare_overwrite_forbidden"), "{res_txt}");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn execute_upgrade_on_sealed_app_bundle_refuses_bare_overwrite_without_modifying_bundle() {
        use tokio::io::AsyncWriteExt;

        let dir = std::env::temp_dir().join(format!("imcodes_exec_sealed_{}", Uuid::new_v4()));
        let app_dir = dir.join("IM.codes Node.app");
        let app_exe = app_dir.join("Contents").join("MacOS").join("imcodes-node-macos");
        let code_res = app_dir.join("Contents").join("_CodeSignature").join("CodeResources");
        fs::create_dir_all(app_exe.parent().unwrap()).unwrap();
        fs::create_dir_all(code_res.parent().unwrap()).unwrap();
        fs::write(&app_exe, b"sealed-app-binary-bytes").unwrap();
        fs::write(&code_res, b"sealed-code-resources").unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accepted_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_srv = accepted_hits.clone();
        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                hits_srv.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await;
            }
        });

        let cfg = make_test_edge_config(&dir, Some(app_exe.clone()));
        let cred = make_test_cred(format!("http://{addr}"));
        let coord = UpgradeCoordinator::new(
            cfg,
            Arc::new(Mutex::new(cred)),
            Arc::new(AllowUpgradeBridge),
        );
        let (outbound_tx, _outbound_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (_auth_tx, auth_rx) = watch::channel(true);

        let err = coord
            .execute_upgrade("0.2.0", &outbound_tx, &shutdown_tx, auth_rx)
            .await
            .unwrap_err();
        match err {
            ExecuteUpgradeError::Blocked { reason, .. } => {
                assert_eq!(reason, "macos_sealed_app_bare_overwrite_forbidden");
            }
            ExecuteUpgradeError::SessionRevoked => {
                panic!("unexpected ExecuteUpgradeError::SessionRevoked");
            }
        }
        assert!(!*shutdown_rx.borrow());
        assert_eq!(accepted_hits.load(std::sync::atomic::Ordering::Acquire), 0);
        assert_eq!(fs::read(&app_exe).unwrap(), b"sealed-app-binary-bytes");
        assert_eq!(fs::read(&code_res).unwrap(), b"sealed-code-resources");

        srv.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
