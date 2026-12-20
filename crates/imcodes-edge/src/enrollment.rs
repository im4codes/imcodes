use crate::config::{
    now_epoch_ms, runtime_arch, runtime_os, ABI_PROFILE_EDGE, EdgeConfig,
};
use crate::hardware_id::{enrollment_hostname_for_host, HardwareSerialProbeContext};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::Path;
use url::Url;
use uuid::Uuid;

pub const ENROLLMENT_BLOB_MAGIC: &[u8] = b"IMCODESENROLLv1";
pub const ENROLLMENT_BLOB_VERSION: u8 = 1;
pub const ENROLLMENT_BLOB_MAX_BODY_BYTES: usize = 32 * 1024;
pub const ENROLLMENT_TOKEN_MAX_BYTES: usize = 4096;
pub const WINDOWS_ENROLLMENT_CERTIFICATE_TYPE: u16 = 0x0ef1;
pub const WINDOWS_CERTIFICATE_REVISION: u16 = 0x0200;
pub const DEFAULT_ANONYMOUS_SERVER_URL: &str = "https://app.im.codes";
pub const QR_AUTH_MODE_CLAIM_ONLY: &str = "claim_only";

fn default_credential_version() -> u32 {
    1
}

fn default_credential_abi_profile() -> String {
    ABI_PROFILE_EDGE.to_string()
}

fn default_credential_node_role() -> String {
    "controlled".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlledNodeCredential {
    #[serde(default = "default_credential_version")]
    pub version: u32,
    pub server_id: String,
    pub server_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub token: String,
    #[serde(default)]
    pub install_id: String,
    #[serde(default = "default_credential_abi_profile")]
    pub abi_profile: String,
    #[serde(default = "default_credential_node_role")]
    pub node_role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enrolled_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_state: Option<String>,
}

impl ControlledNodeCredential {
    pub fn normalized_claim_state(&self) -> &str {
        match self.claim_state.as_deref() {
            Some("unclaimed") => "unclaimed",
            _ => "claimed",
        }
    }

    pub fn is_unclaimed(&self) -> bool {
        self.normalized_claim_state() == "unclaimed"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QrAuthCreateResult {
    pub session_id: String,
    pub qr_secret: String,
    pub poll_secret: String,
    pub qr_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_deep_link: Option<String>,
    pub expires_at: u64,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QrAuthPollResult {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublicIdentity {
    pub version: u32,
    pub node_id: String,
    pub server_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerEndpoints {
    pub version: u32,
    pub urls: Vec<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnrollmentPayload {
    pub server_url: String,
    pub enroll_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abi_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub with_remote_desktop: Option<bool>,
}

/// Normalizes a server origin (`https://...`, or loopback `http://127.0.0.1` / `localhost` / `[::1]`).
pub fn normalize_server_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid_server_url: {e}"))?;
    let host = parsed.host_str().ok_or("missing_server_host")?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]";
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        other => return Err(format!("disallowed_server_scheme:{other}")),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("credentials_in_url_forbidden".to_string());
    }
    let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    let host_part = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    Ok(format!("{}://{}{}", parsed.scheme(), host_part, port_part))
}

pub fn is_valid_node_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 10
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes[1..].iter().all(|b| b.is_ascii_digit())
}

pub fn validate_enrollment_payload(payload: &EnrollmentPayload) -> Result<EnrollmentPayload, String> {
    let server_url = normalize_server_origin(&payload.server_url)?;
    let enroll_token = payload.enroll_token.trim().to_string();
    if enroll_token.is_empty() || enroll_token.len() > ENROLLMENT_TOKEN_MAX_BYTES {
        return Err("invalid_enroll_token".to_string());
    }
    if let Some(ref abi) = payload.abi_profile {
        if abi != ABI_PROFILE_EDGE && abi != "modern" && abi != "linux-glibc217" {
            return Err(format!("unsupported_abi_profile:{abi}"));
        }
    }
    Ok(EnrollmentPayload {
        server_url,
        enroll_token,
        abi_profile: payload.abi_profile.clone(),
        owner_name: payload.owner_name.clone(),
        with_remote_desktop: payload.with_remote_desktop,
    })
}

/// Encodes `EnrollmentPayload` into the canonical `IMCODESENROLLv1` binary trailer format:
/// `[JSON bytes | u32LE(body_len) | "IMCODESENROLLv1" (15 bytes) | u8(1)]`.
#[allow(dead_code)]
pub fn encode_enrollment_trailer(payload: &EnrollmentPayload) -> Result<Vec<u8>, String> {
    let validated = validate_enrollment_payload(payload)?;
    let json_bytes = serde_json::to_vec(&validated).map_err(|e| format!("encode_json:{e}"))?;
    if json_bytes.len() > ENROLLMENT_BLOB_MAX_BODY_BYTES {
        return Err("enrollment_payload_too_large".to_string());
    }
    let mut out = Vec::with_capacity(json_bytes.len() + 4 + ENROLLMENT_BLOB_MAGIC.len() + 1);
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(ENROLLMENT_BLOB_MAGIC);
    out.push(ENROLLMENT_BLOB_VERSION);
    Ok(out)
}

/// Decodes a trailing `IMCODESENROLLv1` footer from arbitrary host bytes (executable tail or raw trailer).
pub fn decode_enrollment_trailer(bytes: &[u8]) -> Result<Option<(EnrollmentPayload, usize)>, String> {
    let footer_len = 4 + ENROLLMENT_BLOB_MAGIC.len() + 1;
    if bytes.len() < footer_len {
        return Ok(None);
    }
    let footer_start = bytes.len() - footer_len;
    let body_len = u32::from_le_bytes(
        bytes[footer_start..footer_start + 4]
            .try_into()
            .map_err(|_| "invalid_footer")?,
    ) as usize;
    let magic = &bytes[footer_start + 4..footer_start + 4 + ENROLLMENT_BLOB_MAGIC.len()];
    let version = bytes[bytes.len() - 1];
    if magic != ENROLLMENT_BLOB_MAGIC {
        return Ok(None);
    }
    if version != ENROLLMENT_BLOB_VERSION {
        return Err(format!("unsupported_trailer_version:{version}"));
    }
    if body_len == 0 || body_len > ENROLLMENT_BLOB_MAX_BODY_BYTES || body_len > footer_start {
        return Err("invalid_trailer_body_length".to_string());
    }
    let body_start = footer_start - body_len;
    let payload: EnrollmentPayload = serde_json::from_slice(&bytes[body_start..footer_start])
        .map_err(|e| format!("invalid_trailer_json:{e}"))?;
    let validated = validate_enrollment_payload(&payload)?;
    Ok(Some((validated, body_start)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeEnrollmentExtraction {
    pub payload: EnrollmentPayload,
    pub clean_size: usize,
    pub size_field_offset: usize,
    pub updated_cert_table_size: u32,
}

/// Inspects a Windows PE image's Attribute Certificate Table (`DataDirectory[4]`) for a custom
/// `WIN_CERTIFICATE` entry with `wCertificateType == 0x0ef1` and `wRevision == 0x0200`.
pub fn inspect_pe_enrollment_certificate(pe_bytes: &[u8]) -> Result<Option<PeEnrollmentExtraction>, String> {
    if pe_bytes.len() < 0x40 || &pe_bytes[0..2] != b"MZ" {
        return Ok(None);
    }
    let lfanew = u32::from_le_bytes(pe_bytes[0x3c..0x40].try_into().unwrap()) as usize;
    if pe_bytes.len() < lfanew + 24 || &pe_bytes[lfanew..lfanew + 4] != b"PE\0\0" {
        return Ok(None);
    }
    let opt_size = u16::from_le_bytes(pe_bytes[lfanew + 20..lfanew + 22].try_into().unwrap()) as usize;
    let opt_start = lfanew + 24;
    if pe_bytes.len() < opt_start + opt_size || opt_size < 96 {
        return Ok(None);
    }
    let magic = u16::from_le_bytes(pe_bytes[opt_start..opt_start + 2].try_into().unwrap());
    let dd_start = match magic {
        0x010b => opt_start + 96,
        0x020b => opt_start + 112,
        _ => return Ok(None),
    };
    let cert_dd = dd_start + 4 * 8;
    if opt_start + opt_size < cert_dd + 8 || pe_bytes.len() < cert_dd + 8 {
        return Ok(None);
    }
    let cert_offset = u32::from_le_bytes(pe_bytes[cert_dd..cert_dd + 4].try_into().unwrap()) as usize;
    let cert_size = u32::from_le_bytes(pe_bytes[cert_dd + 4..cert_dd + 8].try_into().unwrap()) as usize;
    let size_field_offset = cert_dd + 4;
    if cert_offset == 0 || cert_size == 0 {
        return Ok(None);
    }
    if cert_offset.checked_add(cert_size).map_or(true, |end| end > pe_bytes.len()) {
        return Err("invalid_pe_certificate_table_bounds".to_string());
    }

    let mut cursor = cert_offset;
    let table_end = cert_offset + cert_size;
    while cursor + 8 <= table_end {
        let dw_len = u32::from_le_bytes(pe_bytes[cursor..cursor + 4].try_into().unwrap()) as usize;
        let w_rev = u16::from_le_bytes(pe_bytes[cursor + 4..cursor + 6].try_into().unwrap());
        let w_type = u16::from_le_bytes(pe_bytes[cursor + 6..cursor + 8].try_into().unwrap());
        if dw_len < 8 || cursor + dw_len > table_end {
            return Err("invalid_win_certificate_entry".to_string());
        }
        let aligned_len = (dw_len + 7) & !7;
        let next = cursor.saturating_add(aligned_len).min(table_end);
        if w_type == WINDOWS_ENROLLMENT_CERTIFICATE_TYPE && w_rev == WINDOWS_CERTIFICATE_REVISION {
            let inner = &pe_bytes[cursor + 8..cursor + dw_len];
            let payload = if let Some((decoded, _)) = decode_enrollment_trailer(inner)? {
                decoded
            } else {
                let parsed: EnrollmentPayload = serde_json::from_slice(inner)
                    .map_err(|e| format!("invalid_pe_enrollment_json:{e}"))?;
                validate_enrollment_payload(&parsed)?
            };
            return Ok(Some(PeEnrollmentExtraction {
                payload,
                clean_size: cursor,
                size_field_offset,
                updated_cert_table_size: (cursor - cert_offset) as u32,
            }));
        }
        cursor = next;
    }
    Ok(None)
}

/// Extracts enrollment payload embedded either in a Windows PE Authenticode container or POSIX trailer.
pub fn extract_enrollment_from_executable(path: &Path) -> Result<Option<(EnrollmentPayload, Option<usize>, Option<PeEnrollmentExtraction>)>, String> {
    let bytes = fs::read(path).map_err(|e| format!("read_executable:{e}"))?;
    if let Some(pe) = inspect_pe_enrollment_certificate(&bytes)? {
        let payload = pe.payload.clone();
        return Ok(Some((payload, Some(pe.clean_size), Some(pe))));
    }
    if let Some((payload, clean_len)) = decode_enrollment_trailer(&bytes)? {
        return Ok(Some((payload, Some(clean_len), None)));
    }
    Ok(None)
}

/// Copies `src_exe` to `dst_exe`, stripping any embedded enrollment trailer / PE enrollment cert.
pub fn copy_clean_executable(src_exe: &Path, dst_exe: &Path) -> Result<(), String> {
    let mut bytes = fs::read(src_exe).map_err(|e| format!("read_src_exe:{e}"))?;
    if let Some(pe) = inspect_pe_enrollment_certificate(&bytes)? {
        bytes[pe.size_field_offset..pe.size_field_offset + 4]
            .copy_from_slice(&pe.updated_cert_table_size.to_le_bytes());
        bytes.truncate(pe.clean_size);
    } else if let Some((_, clean_len)) = decode_enrollment_trailer(&bytes)? {
        bytes.truncate(clean_len);
    }
    atomic_write_bytes(dst_exe, &bytes, true)
}

pub fn generate_random_hex_token(num_bytes: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| "random_generation_failed".to_string())?;
    Ok(hex::encode(buf))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Redeems an enrollment payload against `<serverUrl>/api/enroll/v2/redeem`.
pub async fn redeem_enrollment_v2(payload: &EnrollmentPayload) -> Result<ControlledNodeCredential, String> {
    redeem_enrollment_v2_in_state_dir(payload, &crate::config::default_state_dir()).await
}

/// Redeems an enrollment payload using the specified instance `state_dir` for AIKVM detection.
pub async fn redeem_enrollment_v2_in_state_dir(
    payload: &EnrollmentPayload,
    state_dir: &Path,
) -> Result<ControlledNodeCredential, String> {
    let base_hostname = crate::config::host_name_fallback();
    let ctx = HardwareSerialProbeContext::host_default_with_state_dir(Some(state_dir));
    redeem_enrollment_v2_with_context(payload, &base_hostname, &ctx).await
}

pub(crate) async fn redeem_enrollment_v2_with_context(
    payload: &EnrollmentPayload,
    base_hostname: &str,
    ctx: &HardwareSerialProbeContext,
) -> Result<ControlledNodeCredential, String> {
    let hostname = enrollment_hostname_for_host(base_hostname, ctx);
    redeem_enrollment_v2_with_hostname(payload, &hostname).await
}

pub(crate) async fn redeem_enrollment_v2_with_hostname(
    payload: &EnrollmentPayload,
    hostname: &str,
) -> Result<ControlledNodeCredential, String> {
    let validated = validate_enrollment_payload(payload)?;
    let node_token = generate_random_hex_token(32)?;
    let node_token_hash = sha256_hex(node_token.as_bytes());
    let install_id = Uuid::new_v4().to_string();

    let redeem_url = format!("{}/api/enroll/v2/redeem", validated.server_url);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("http_client_build:{e}"))?;

    let body = json!({
        "version": 2,
        "enrollToken": validated.enroll_token,
        "installId": install_id,
        "nodeTokenHash": node_token_hash,
        "hostname": hostname,
        "os": runtime_os(),
        "arch": runtime_arch(),
        "abiProfile": ABI_PROFILE_EDGE,
    });

    let resp = client
        .post(&redeem_url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("redeem_request_failed:{e}"))?;

    if resp.status().is_redirection() {
        return Err("redeem_redirect_forbidden".to_string());
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("redeem_http_{status}:{text}"));
    }
    let resp_origin = normalize_server_origin(resp.url().as_str())?;
    if resp_origin != validated.server_url {
        return Err("redeem_origin_mismatch".to_string());
    }

    let parsed: Value = resp
        .json()
        .await
        .map_err(|e| format!("redeem_response_json:{e}"))?;

    if parsed.get("token").is_some() {
        return Err("redeem_unexpected_plaintext_token".to_string());
    }
    if let Some(abi) = parsed.get("abiProfile").and_then(|v| v.as_str()) {
        if abi != ABI_PROFILE_EDGE {
            return Err(format!("redeem_abi_mismatch:{abi}"));
        }
    }
    let server_id = parsed
        .get("serverId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("redeem_missing_server_id")?
        .to_string();
    let node_id = parsed
        .get("nodeId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_node_id(s))
        .ok_or("redeem_invalid_node_id")?
        .to_string();
    let node_role = parsed
        .get("nodeRole")
        .and_then(|v| v.as_str())
        .filter(|s| *s == "controlled")
        .unwrap_or("controlled")
        .to_string();

    Ok(ControlledNodeCredential {
        version: 2,
        server_id,
        server_url: validated.server_url,
        node_id: Some(node_id),
        token: node_token,
        install_id,
        abi_profile: ABI_PROFILE_EDGE.to_string(),
        node_role,
        ref_name: parsed.get("refName").and_then(|v| v.as_str()).map(String::from),
        display_name: parsed
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(String::from),
        enrolled_at: Some(now_epoch_ms()),
        bound_user: None,
        claim_state: Some("claimed".to_string()),
    })
}

fn sanitize_anonymous_device_name_with_fallback<F>(raw: Option<&str>, fallback: F) -> Option<String>
where
    F: FnOnce() -> String,
{
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(fallback);
    let trimmed: String = candidate.trim().chars().take(64).collect();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Enrolls an unclaimed node anonymously against `<serverUrl>/api/enroll/anonymous`.
pub async fn anonymous_enroll(
    server_url: &str,
    node_role: Option<&str>,
    device_name: Option<&str>,
    install_id: Option<&str>,
) -> Result<ControlledNodeCredential, String> {
    anonymous_enroll_in_state_dir(
        server_url,
        node_role,
        device_name,
        install_id,
        &crate::config::default_state_dir(),
    )
    .await
}

/// Enrolls an unclaimed node anonymously using the specified instance `state_dir`
/// for AIKVM detection when no explicit `device_name` is supplied.
pub async fn anonymous_enroll_in_state_dir(
    server_url: &str,
    node_role: Option<&str>,
    device_name: Option<&str>,
    install_id: Option<&str>,
    state_dir: &Path,
) -> Result<ControlledNodeCredential, String> {
    let base_hostname = crate::config::host_name_fallback();
    let ctx = HardwareSerialProbeContext::host_default_with_state_dir(Some(state_dir));
    anonymous_enroll_with_context(
        server_url,
        node_role,
        device_name,
        install_id,
        &base_hostname,
        &ctx,
    )
    .await
}

pub(crate) async fn anonymous_enroll_with_context(
    server_url: &str,
    node_role: Option<&str>,
    device_name: Option<&str>,
    install_id: Option<&str>,
    base_hostname: &str,
    ctx: &HardwareSerialProbeContext,
) -> Result<ControlledNodeCredential, String> {
    let resolved_device_name = sanitize_anonymous_device_name_with_fallback(device_name, || {
        enrollment_hostname_for_host(base_hostname, ctx)
    });
    anonymous_enroll_with_resolved_name(server_url, node_role, resolved_device_name, install_id).await
}

async fn anonymous_enroll_with_resolved_name(
    server_url: &str,
    node_role: Option<&str>,
    resolved_device_name: Option<String>,
    install_id: Option<&str>,
) -> Result<ControlledNodeCredential, String> {
    let origin = normalize_server_origin(server_url)?;
    let role = node_role
        .map(str::trim)
        .filter(|s| *s == "controlled" || *s == "full")
        .unwrap_or("controlled");
    let resolved_install_id = install_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(128).collect::<String>())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut body = json!({
        "os": runtime_os(),
        "arch": runtime_arch(),
        "abiProfile": ABI_PROFILE_EDGE,
        "nodeRole": role,
        "installId": resolved_install_id,
    });
    if let Some(ref name) = resolved_device_name {
        body["deviceName"] = Value::String(name.clone());
    }

    let endpoint = format!("{origin}/api/enroll/anonymous");
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("http_client_build:{e}"))?;
    let resp = client
        .post(&endpoint)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("anonymous_enroll_request_failed:{e}"))?;

    if resp.status().is_redirection() {
        return Err("anonymous_enroll_redirect_forbidden".to_string());
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("anonymous_enroll_http_{status}:{text}"));
    }
    let resp_origin = normalize_server_origin(resp.url().as_str())?;
    if resp_origin != origin {
        return Err("anonymous_enroll_origin_mismatch".to_string());
    }

    let parsed: Value = resp
        .json()
        .await
        .map_err(|e| format!("anonymous_enroll_response_json:{e}"))?;
    let server_id = parsed
        .get("serverId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("anonymous_enroll_missing_server_id")?
        .to_string();
    let token = parsed
        .get("token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("anonymous_enroll_missing_token")?
        .to_string();
    let node_id = parsed
        .get("nodeId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_node_id(s))
        .ok_or("anonymous_enroll_invalid_node_id")?
        .to_string();
    let claim_state = match parsed.get("claimState").and_then(|v| v.as_str()) {
        Some("claimed") => "claimed".to_string(),
        _ => "unclaimed".to_string(),
    };
    let resp_role = parsed
        .get("nodeRole")
        .and_then(|v| v.as_str())
        .filter(|s| *s == "controlled" || *s == "full")
        .unwrap_or(role)
        .to_string();
    let persisted_origin = parsed
        .get("serverUrl")
        .and_then(|v| v.as_str())
        .and_then(|s| normalize_server_origin(s).ok())
        .unwrap_or(origin);

    Ok(ControlledNodeCredential {
        version: 2,
        server_id,
        server_url: persisted_origin,
        node_id: Some(node_id),
        token,
        install_id: resolved_install_id,
        abi_profile: ABI_PROFILE_EDGE.to_string(),
        node_role: resp_role,
        ref_name: None,
        display_name: resolved_device_name,
        enrolled_at: Some(now_epoch_ms()),
        bound_user: None,
        claim_state: Some(claim_state),
    })
}

/// Creates a server-backed QR auth session using the daemon's credential.
pub async fn create_qr_auth_session(
    cred: &ControlledNodeCredential,
    mode: &str,
) -> Result<QrAuthCreateResult, String> {
    let origin = normalize_server_origin(&cred.server_url)?;
    let endpoint = format!("{origin}/api/qr-auth/create");
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("http_client_build:{e}"))?;
    let resp = client
        .post(&endpoint)
        .header("X-Server-Id", &cred.server_id)
        .bearer_auth(&cred.token)
        .json(&json!({ "mode": mode }))
        .send()
        .await
        .map_err(|e| format!("qr_create_request_failed:{e}"))?;

    if resp.status().is_redirection() {
        return Err("qr_create_redirect_forbidden".to_string());
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("qr_create_http_{status}:{text}"));
    }
    let resp_origin = normalize_server_origin(resp.url().as_str())?;
    if resp_origin != origin {
        return Err("qr_create_origin_mismatch".to_string());
    }
    let parsed: QrAuthCreateResult = resp
        .json()
        .await
        .map_err(|e| format!("qr_create_response_json:{e}"))?;
    if parsed.session_id.trim().is_empty()
        || parsed.qr_secret.trim().is_empty()
        || parsed.poll_secret.trim().is_empty()
        || parsed.qr_url.trim().is_empty()
    {
        return Err("qr_create_incomplete_response".to_string());
    }
    Ok(parsed)
}

/// Polls a server-backed QR auth session without daemon bearer credentials.
pub async fn poll_qr_auth_session(
    server_url: &str,
    session_id: &str,
    poll_secret: &str,
) -> Result<QrAuthPollResult, String> {
    let origin = normalize_server_origin(server_url)?;
    let endpoint = format!("{origin}/api/qr-auth/poll");
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("http_client_build:{e}"))?;
    let resp = client
        .post(&endpoint)
        .json(&json!({
            "sessionId": session_id,
            "pollSecret": poll_secret,
        }))
        .send()
        .await
        .map_err(|e| format!("qr_poll_request_failed:{e}"))?;

    if resp.status().is_redirection() {
        return Err("qr_poll_redirect_forbidden".to_string());
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("qr_poll_http_{status}:{text}"));
    }
    let resp_origin = normalize_server_origin(resp.url().as_str())?;
    if resp_origin != origin {
        return Err("qr_poll_origin_mismatch".to_string());
    }
    let parsed: QrAuthPollResult = resp
        .json()
        .await
        .map_err(|e| format!("qr_poll_response_json:{e}"))?;
    if parsed.status.trim().is_empty() {
        return Err("qr_poll_missing_status".to_string());
    }
    Ok(parsed)
}

fn normalize_non_root_binding_user(raw: Option<&str>) -> Option<String> {
    crate::user_context::normalize_non_root_binding_user(raw)
}

/// Pure helper determining which non-root user bound/installed the controlled node.
pub fn detect_binding_user_with(
    is_root: bool,
    sudo_user: Option<&str>,
    doas_user: Option<&str>,
    current_user: Option<&str>,
    env_user: Option<&str>,
    logname: Option<&str>,
) -> Option<String> {
    if is_root {
        normalize_non_root_binding_user(sudo_user)
            .or_else(|| normalize_non_root_binding_user(doas_user))
    } else {
        normalize_non_root_binding_user(current_user)
            .or_else(|| normalize_non_root_binding_user(env_user))
            .or_else(|| normalize_non_root_binding_user(logname))
    }
}

#[cfg(unix)]
fn current_unix_username(uid: libc::uid_t) -> Option<String> {
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buf = vec![0u8; 4096];
    loop {
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE {
            if buf.len() >= 1024 * 1024 {
                return None;
            }
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        let name_ptr = unsafe { (*result).pw_name };
        if name_ptr.is_null() {
            return None;
        }
        let cstr = unsafe { std::ffi::CStr::from_ptr(name_ptr) };
        return cstr.to_str().ok().map(String::from);
    }
}

#[cfg(unix)]
pub fn detect_binding_user() -> Option<String> {
    let euid = unsafe { libc::geteuid() };
    let is_root = euid == 0;
    let sudo_user = std::env::var("SUDO_USER").ok();
    let doas_user = std::env::var("DOAS_USER").ok();
    let current_user = if is_root {
        None
    } else {
        current_unix_username(euid)
    };
    let env_user = std::env::var("USER").ok();
    let logname = std::env::var("LOGNAME").ok();
    detect_binding_user_with(
        is_root,
        sudo_user.as_deref(),
        doas_user.as_deref(),
        current_user.as_deref(),
        env_user.as_deref(),
        logname.as_deref(),
    )
}

#[cfg(windows)]
pub fn detect_binding_user() -> Option<String> {
    crate::user_context::detect_windows_binding_user(true)
}

#[cfg(not(any(unix, windows)))]
pub fn detect_binding_user() -> Option<String> {
    None
}

/// Pure enrollment binding-user resolver supporting explicit `IMCODES_BIND_USER` overrides
/// and root binding for headless Linux AIKVM appliances without sudo/active non-root sessions.
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn resolve_binding_user_for_enrollment_with(
    is_root: bool,
    explicit_bind_user: Option<&str>,
    detected: Option<String>,
    active_systemd_user: Option<String>,
    is_aikvm_appliance: bool,
    host_fallback: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if let Some(raw) = explicit_bind_user.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(valid) = normalize_persisted_bound_user(Some(raw)) {
            return Some(valid);
        }
    }
    if let Some(u) = detected {
        return Some(u);
    }
    if is_root {
        if let Some(u) = active_systemd_user {
            return Some(u);
        }
        if is_aikvm_appliance {
            return Some("root".to_string());
        }
    }
    host_fallback()
}

/// Resolves a binding user during initial enrollment, falling back to an unambiguous
/// primary non-root account on the host when `SUDO_USER`/`DOAS_USER` is absent (or `"root"`
/// on headless Linux AIKVM appliances without sudo or an active non-root session).
pub fn resolve_binding_user_for_enrollment() -> Option<String> {
    #[cfg(unix)]
    {
        let is_root = unsafe { libc::geteuid() } == 0;
        let explicit_bind_user = std::env::var("IMCODES_BIND_USER").ok();
        let detected = detect_binding_user();
        #[cfg(target_os = "linux")]
        let active_systemd_user = if is_root && detected.is_none() {
            crate::user_context::detect_active_systemd_session_binding_user()
        } else {
            None
        };
        #[cfg(not(target_os = "linux"))]
        let active_systemd_user = None;
        #[cfg(target_os = "linux")]
        let is_appliance = if is_root && detected.is_none() && active_systemd_user.is_none() {
            crate::user_context::is_linux_aikvm_appliance()
        } else {
            false
        };
        #[cfg(not(target_os = "linux"))]
        let is_appliance = false;
        resolve_binding_user_for_enrollment_with(
            is_root,
            explicit_bind_user.as_deref(),
            detected,
            active_systemd_user,
            is_appliance,
            crate::user_context::detect_unambiguous_host_binding_user,
        )
    }
    #[cfg(not(unix))]
    {
        detect_binding_user()
    }
}

fn normalize_persisted_bound_user(raw: Option<&str>) -> Option<String> {
    #[cfg(windows)]
    {
        crate::user_context::normalize_windows_binding_user(raw)
    }
    #[cfg(not(windows))]
    {
        let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
        if trimmed == "root" {
            return Some("root".to_string());
        }
        normalize_non_root_binding_user(Some(trimmed))
    }
}

fn backfill_bound_user_with(
    cred: &mut ControlledNodeCredential,
    detector: impl FnOnce() -> Option<String>,
) -> bool {
    if let Some(existing) = cred.bound_user.as_deref() {
        if !existing.trim().is_empty() {
            return false;
        }
    }
    let Some(detected) = detector().and_then(|u| normalize_persisted_bound_user(Some(&u))) else {
        return false;
    };
    cred.bound_user = Some(detected);
    true
}

/// Ensures legacy/upgraded `credential.json` entries with missing `boundUser` backfill
/// an unambiguous non-root primary user at startup (and best-effort persists to disk).
pub fn resolve_or_backfill_bound_user(
    cfg: &EdgeConfig,
    cred: &mut ControlledNodeCredential,
) -> bool {
    let changed = backfill_bound_user_with(cred, resolve_binding_user_for_enrollment);
    if changed {
        let _ = persist_credential_and_identity(cfg, cred);
    }
    changed
}

pub fn persist_credential_and_identity(
    cfg: &EdgeConfig,
    cred: &ControlledNodeCredential,
) -> Result<(), String> {
    atomic_write_json(&cfg.credential_path, cred)?;
    if let Some(ref node_id) = cred.node_id {
        if is_valid_node_id(node_id) {
            let public_id = PublicIdentity {
                version: 1,
                node_id: node_id.clone(),
                server_url: cred.server_url.clone(),
            };
            atomic_write_json(&cfg.public_identity_path(), &public_id)?;
        }
    }
    Ok(())
}

/// Persists a credential and its public identity atomically while holding the shared
/// credential lock so explicit replacement/re-enrollment is mutually exclusive with concurrent
/// anonymous enrollment and conditional QR claim confirmation updates.
pub async fn persist_credential_and_identity_under_lock(
    cfg: &EdgeConfig,
    cred: &ControlledNodeCredential,
) -> Result<(), String> {
    let _enroll_lock =
        crate::instance_lock::acquire_credential_enroll_lock(&cfg.credential_path).await?;
    persist_credential_and_identity(cfg, cred)
}

/// Conditionally updates `claimState` (and optional `nodeId`/`displayName`) on disk ONLY when
/// the credential currently on disk exists, parses cleanly, and matches `expected_server_id`
/// (and `expected_node_id` when both sides specify one), serialized under the credential lock.
pub async fn update_claimed_credential_under_lock(
    cfg: &EdgeConfig,
    expected_server_id: &str,
    expected_node_id: Option<&str>,
    next_claim_state: &str,
    next_display_name: Option<&str>,
) -> Result<ControlledNodeCredential, String> {
    let _enroll_lock =
        crate::instance_lock::acquire_credential_enroll_lock(&cfg.credential_path).await?;
    if !cfg.credential_path.exists() {
        return Err("qr_auth_credential_changed: credential missing on disk".to_string());
    }
    let mut disk = load_credential(&cfg.credential_path)
        .map_err(|e| format!("qr_auth_credential_changed: failed to reload credential: {e}"))?;
    if disk.server_id != expected_server_id {
        return Err(format!(
            "qr_auth_credential_changed: active credential {} differs from expected {}",
            disk.server_id, expected_server_id
        ));
    }
    if let (Some(disk_nid), Some(exp_nid)) = (disk.node_id.as_deref(), expected_node_id) {
        if disk_nid != exp_nid {
            return Err(format!(
                "qr_auth_credential_changed: active nodeId {} differs from expected {}",
                disk_nid, exp_nid
            ));
        }
    } else if disk.node_id.is_none() {
        if let Some(exp_nid) = expected_node_id {
            disk.node_id = Some(exp_nid.to_string());
        }
    }
    disk.claim_state = Some(next_claim_state.to_string());
    if let Some(name) = next_display_name {
        disk.display_name = Some(name.to_string());
    }
    persist_credential_and_identity(cfg, &disk)?;
    Ok(disk)
}

pub fn load_credential(path: &Path) -> Result<ControlledNodeCredential, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read_credential:{e}"))?;
    let mut cred: ControlledNodeCredential =
        serde_json::from_str(&raw).map_err(|e| format!("parse_credential:{e}"))?;
    if cred.server_id.trim().is_empty() || cred.token.trim().is_empty() {
        return Err("invalid_credential_fields".to_string());
    }
    if cred.node_role.trim().is_empty() {
        cred.node_role = default_credential_node_role();
    }
    let _ = normalize_server_origin(&cred.server_url)?;
    Ok(cred)
}

pub fn persist_server_endpoints(cfg: &EdgeConfig, raw_urls: &[String]) -> Result<(), String> {
    let mut normalized = Vec::new();
    for raw in raw_urls {
        if let Ok(origin) = normalize_server_origin(raw) {
            if !normalized.contains(&origin) {
                normalized.push(origin);
            }
        }
    }
    if normalized.is_empty() {
        return Ok(());
    }
    let data = ServerEndpoints {
        version: 1,
        urls: normalized,
        updated_at: now_epoch_ms(),
    };
    atomic_write_json(&cfg.endpoints_path(), &data)
}

pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    atomic_write_json_impl(path, value, true)
}

/// Writes single-line compact JSON followed by a newline atomically so legacy
/// POSIX `sed` lease matchers that require `":<digits>` keep working across upgrades.
pub fn atomic_write_compact_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    atomic_write_json_impl(path, value, false)
}

fn atomic_write_json_impl<T: Serialize>(path: &Path, value: &T, pretty: bool) -> Result<(), String> {
    let mut bytes = if pretty {
        serde_json::to_vec_pretty(value)
    } else {
        serde_json::to_vec(value)
    }
    .map_err(|e| format!("serialize:{e}"))?;
    bytes.push(b'\n');
    atomic_write_bytes(path, &bytes, false)
}

#[cfg(all(unix, test))]
fn atomic_write_bytes_with_mode_hook(
    path: &Path,
    bytes: &[u8],
    mode: u32,
    before_rename: Option<&dyn Fn(&Path)>,
) -> Result<(), String> {
    atomic_write_bytes_with_mode_inner(path, bytes, mode, before_rename)
}

fn atomic_write_bytes_with_mode_inner(
    path: &Path,
    bytes: &[u8],
    mode: u32,
    before_rename: Option<&dyn Fn(&Path)>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir:{e}"))?;
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_name = format!(
        "{file_name}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let write_res: Result<(), String> = (|| {
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut opts = fs::OpenOptions::new();
            opts.write(true)
                .create_new(true)
                .mode(mode)
                .custom_flags(libc::O_NOFOLLOW);
            let f = opts.open(&tmp_path).map_err(|e| format!("create_tmp:{e}"))?;
            // Tighten or align fd mode (via fchmod on the open fd) before writing any bytes
            // so even under an arbitrary umask neither secret restriction nor explicit 0644 fails.
            f.set_permissions(fs::Permissions::from_mode(mode))
                .map_err(|e| format!("chmod_tmp:{e}"))?;
            f
        };
        #[cfg(not(unix))]
        let mut f = {
            let _ = mode;
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|e| format!("create_tmp:{e}"))?
        };
        f.write_all(bytes).map_err(|e| format!("write_tmp:{e}"))?;
        f.sync_all().map_err(|e| format!("sync_tmp:{e}"))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Some(hook) = before_rename {
        hook(&tmp_path);
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("rename_tmp:{e}"));
    }
    Ok(())
}

pub fn atomic_write_bytes_with_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    atomic_write_bytes_with_mode_inner(path, bytes, mode, None)
}

pub fn atomic_write_bytes(path: &Path, bytes: &[u8], executable: bool) -> Result<(), String> {
    let mode = if executable { 0o755 } else { 0o600 };
    atomic_write_bytes_with_mode(path, bytes, mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload() -> EnrollmentPayload {
        EnrollmentPayload {
            server_url: "https://im.example.com/".to_string(),
            enroll_token: "tok_abc123".to_string(),
            abi_profile: Some("edge".to_string()),
            owner_name: Some("owner".to_string()),
            with_remote_desktop: None,
        }
    }

    #[test]
    fn trailer_encode_decode_roundtrip_even_after_binary_prefix() {
        let trailer = encode_enrollment_trailer(&sample_payload()).unwrap();
        let mut fake_bin = b"\x7fELF_FAKE_EDGE_BINARY_DATA".to_vec();
        let clean_len = fake_bin.len();
        fake_bin.extend_from_slice(&trailer);

        let (decoded, extracted_clean) = decode_enrollment_trailer(&fake_bin).unwrap().unwrap();
        assert_eq!(extracted_clean, clean_len);
        assert_eq!(decoded.server_url, "https://im.example.com");
        assert_eq!(decoded.enroll_token, "tok_abc123");
        assert_eq!(decoded.abi_profile.as_deref(), Some("edge"));
    }

    #[test]
    fn rejects_non_https_remote_origin_allows_loopback_http() {
        assert!(normalize_server_origin("http://evil.example.com").is_err());
        assert_eq!(
            normalize_server_origin("http://127.0.0.1:8787/").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            normalize_server_origin("https://Host.Example.com:8443/path").unwrap(),
            "https://host.example.com:8443"
        );
    }

    #[test]
    fn pe_authenticode_enrollment_extraction_and_clean_strip() {
        // Minimal synthetic PE32+ image with DataDirectory[4] pointing to a WIN_CERTIFICATE list
        let mut pe = vec![0u8; 512];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes()); // e_lfanew = 0x80
        let lfanew = 0x80usize;
        pe[lfanew..lfanew + 4].copy_from_slice(b"PE\0\0");
        pe[lfanew + 20..lfanew + 22].copy_from_slice(&240u16.to_le_bytes()); // SizeOfOptionalHeader
        let opt = lfanew + 24;
        pe[opt..opt + 2].copy_from_slice(&0x020bu16.to_le_bytes()); // PE32+
        let dd_cert = opt + 112 + 4 * 8;

        let cert_offset = 512u32;
        // Entry 1: dummy authenticode entry (len 16, aligned 16)
        let mut cert_table = Vec::new();
        cert_table.extend_from_slice(&16u32.to_le_bytes());
        cert_table.extend_from_slice(&0x0200u16.to_le_bytes());
        cert_table.extend_from_slice(&0x0002u16.to_le_bytes()); // WIN_CERT_TYPE_PKCS_SIGNED_DATA
        cert_table.extend_from_slice(&[0xaa; 8]);
        let clean_entry_end = 512 + cert_table.len();

        // Entry 2: IMCODES enrollment cert (0x0ef1)
        let trailer = encode_enrollment_trailer(&sample_payload()).unwrap();
        let entry2_len = 8 + trailer.len();
        cert_table.extend_from_slice(&(entry2_len as u32).to_le_bytes());
        cert_table.extend_from_slice(&0x0200u16.to_le_bytes());
        cert_table.extend_from_slice(&WINDOWS_ENROLLMENT_CERTIFICATE_TYPE.to_le_bytes());
        cert_table.extend_from_slice(&trailer);
        while cert_table.len() % 8 != 0 {
            cert_table.push(0);
        }

        pe[dd_cert..dd_cert + 4].copy_from_slice(&cert_offset.to_le_bytes());
        pe[dd_cert + 4..dd_cert + 8].copy_from_slice(&(cert_table.len() as u32).to_le_bytes());
        pe.extend_from_slice(&cert_table);

        let extracted = inspect_pe_enrollment_certificate(&pe).unwrap().unwrap();
        assert_eq!(extracted.clean_size, clean_entry_end);
        assert_eq!(extracted.updated_cert_table_size, 16);
        assert_eq!(extracted.payload.server_url, "https://im.example.com");

        // Write temp PE and copy_clean_executable
        let dir = std::env::temp_dir().join(format!("imcodes_pe_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("signed-enrolled.exe");
        let dst = dir.join("clean.exe");
        fs::write(&src, &pe).unwrap();
        copy_clean_executable(&src, &dst).unwrap();
        let cleaned = fs::read(&dst).unwrap();
        assert_eq!(cleaned.len(), clean_entry_end);
        assert!(inspect_pe_enrollment_certificate(&cleaned).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn valid_node_id_check() {
        assert!(is_valid_node_id("1234567890"));
        assert!(!is_valid_node_id("0123456789"));
        assert!(!is_valid_node_id("123456789"));
        assert!(!is_valid_node_id("123456789a"));
    }

    #[test]
    fn loads_legacy_ts_credential_without_version_install_id_or_abi_profile() {
        let dir = std::env::temp_dir().join(format!("imcodes_cred_legacy_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("credential.json");

        // Exact 6-key layout written by TS `install --enroll-stdin` on Linux VM.
        fs::write(
            &path,
            r#"{"displayName":"edge-vm","nodeId":"5287571491","nodeRole":"controlled","serverId":"srv_legacy_1","serverUrl":"https://im.example.com","token":"tok_secret_123"}"#,
        )
        .unwrap();

        let cred = load_credential(&path).unwrap();
        assert_eq!(cred.version, 1);
        assert_eq!(cred.install_id, "");
        assert_eq!(cred.abi_profile, ABI_PROFILE_EDGE);
        assert_eq!(cred.node_role, "controlled");
        assert_eq!(cred.server_id, "srv_legacy_1");
        assert_eq!(cred.server_url, "https://im.example.com");
        assert_eq!(cred.node_id.as_deref(), Some("5287571491"));
        assert_eq!(cred.token, "tok_secret_123");
        assert_eq!(cred.display_name.as_deref(), Some("edge-vm"));
        assert_eq!(cred.ref_name, None);
        assert_eq!(cred.enrolled_at, None);

        // Serialization round-trip preserves camelCase schema keys.
        let serialized: Value = serde_json::to_value(&cred).unwrap();
        assert_eq!(serialized["version"], 1);
        assert_eq!(serialized["serverId"], "srv_legacy_1");
        assert_eq!(serialized["serverUrl"], "https://im.example.com");
        assert_eq!(serialized["token"], "tok_secret_123");
        assert_eq!(serialized["installId"], "");
        assert_eq!(serialized["abiProfile"], ABI_PROFILE_EDGE);
        assert_eq!(serialized["nodeRole"], "controlled");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn loads_legacy_ts_credential_without_node_role_or_node_id_and_ignores_unknown_fields() {
        let dir = std::env::temp_dir().join(format!("imcodes_cred_min_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("credential.json");

        fs::write(
            &path,
            r#"{"serverId":"srv_min","serverUrl":"https://im.example.com","token":"tok_min","extraFutureField":"ignored"}"#,
        )
        .unwrap();

        let cred = load_credential(&path).unwrap();
        assert_eq!(cred.version, 1);
        assert_eq!(cred.install_id, "");
        assert_eq!(cred.abi_profile, ABI_PROFILE_EDGE);
        assert_eq!(cred.node_role, "controlled");
        assert_eq!(cred.node_id, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_credential_rejects_missing_or_empty_required_fields_and_invalid_url() {
        let dir = std::env::temp_dir().join(format!("imcodes_cred_bad_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("credential.json");

        for bad_json in [
            r#"{"serverUrl":"https://im.example.com","token":"tok_ok"}"#,
            r#"{"serverId":"  ","serverUrl":"https://im.example.com","token":"tok_ok"}"#,
            r#"{"serverId":"srv_ok","serverUrl":"https://im.example.com"}"#,
            r#"{"serverId":"srv_ok","serverUrl":"https://im.example.com","token":""}"#,
            r#"{"serverId":"srv_ok","serverUrl":"http://evil.example.com","token":"tok_ok"}"#,
        ] {
            fs::write(&path, bad_json).unwrap();
            assert!(
                load_credential(&path).is_err(),
                "expected failure for payload {bad_json}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_secures_secret_temp_and_replaced_modes_from_creation_in_readable_dir() {
        use std::cell::Cell;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_atomic_mode_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();

        let cred_path = dir.join("credential.json");
        let observed_tmp_mode = Cell::new(None);
        atomic_write_bytes_with_mode_hook(
            &cred_path,
            b"{\"token\":\"dummy-1\"}\n",
            0o600,
            Some(&|tmp_path| {
                let m = fs::symlink_metadata(tmp_path).unwrap().permissions().mode() & 0o777;
                observed_tmp_mode.set(Some(m));
            }),
        )
        .unwrap();
        assert_eq!(observed_tmp_mode.get(), Some(0o600));
        assert_eq!(
            fs::symlink_metadata(&cred_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // Replacing an existing secret file also keeps tmp and final strictly 0600 inside 0755 dir
        let observed_replace_mode = Cell::new(None);
        atomic_write_bytes_with_mode_hook(
            &cred_path,
            b"{\"token\":\"dummy-2\"}\n",
            0o600,
            Some(&|tmp_path| {
                let m = fs::symlink_metadata(tmp_path).unwrap().permissions().mode() & 0o777;
                observed_replace_mode.set(Some(m));
            }),
        )
        .unwrap();
        assert_eq!(observed_replace_mode.get(), Some(0o600));
        assert_eq!(
            fs::symlink_metadata(&cred_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // Non-secret selector uses explicit 0o644 without affecting credential.json
        let selector_path = dir.join("current");
        atomic_write_bytes_with_mode(&selector_path, b"sha256-test\n", 0o644).unwrap();
        assert_eq!(
            fs::symlink_metadata(&selector_path).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(
            fs::symlink_metadata(&cred_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // Rename failure (destination is an existing directory) cleans up tmp file and preserves dir
        let bad_target = dir.join("dir_target");
        fs::create_dir_all(&bad_target).unwrap();
        assert!(atomic_write_bytes(&bad_target, b"nope", false).is_err());
        let leftover_tmps: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty(), "leftover tmp files found: {leftover_tmps:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enrollment_payload_with_remote_desktop_is_optional_and_preserved_across_validation_and_trailer() {
        let legacy_json = r#"{"serverUrl":"https://im.example.com","enrollToken":"tok_legacy"}"#;
        let legacy: EnrollmentPayload = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(legacy.with_remote_desktop, None);
        let validated_legacy = validate_enrollment_payload(&legacy).unwrap();
        assert_eq!(validated_legacy.with_remote_desktop, None);
        let reserialized = serde_json::to_value(&validated_legacy).unwrap();
        assert!(reserialized.get("withRemoteDesktop").is_none());

        for flag in [true, false] {
            let mut payload = sample_payload();
            payload.with_remote_desktop = Some(flag);
            let validated = validate_enrollment_payload(&payload).unwrap();
            assert_eq!(validated.with_remote_desktop, Some(flag));

            let serialized = serde_json::to_value(&validated).unwrap();
            assert_eq!(serialized["withRemoteDesktop"], serde_json::Value::Bool(flag));

            let trailer = encode_enrollment_trailer(&validated).unwrap();
            let mut bin = b"\x7fELF_RD_PAYLOAD_TEST".to_vec();
            bin.extend_from_slice(&trailer);
            let (decoded, _) = decode_enrollment_trailer(&bin).unwrap().unwrap();
            assert_eq!(decoded.with_remote_desktop, Some(flag));
        }
    }

    #[test]
    fn detect_binding_user_with_handles_sudo_direct_root_and_non_root() {
        // Sudo install captures SUDO_USER.
        assert_eq!(
            detect_binding_user_with(true, Some("ai"), None, Some("root"), Some("root"), None),
            Some("ai".to_string())
        );
        // DOAS_USER fallback when SUDO_USER is absent.
        assert_eq!(
            detect_binding_user_with(true, None, Some("alice"), Some("root"), None, None),
            Some("alice".to_string())
        );
        // Direct root install (SUDO_USER absent/empty/root) stays None.
        assert_eq!(
            detect_binding_user_with(true, None, None, Some("root"), Some("root"), None),
            None
        );
        assert_eq!(
            detect_binding_user_with(true, Some(""), Some("root"), Some("root"), None, None),
            None
        );
        // Non-root install prefers passwd username, falling back to USER/LOGNAME.
        assert_eq!(
            detect_binding_user_with(false, None, None, Some("bob"), Some("ignored"), None),
            Some("bob".to_string())
        );
        assert_eq!(
            detect_binding_user_with(false, None, None, None, Some("carol"), Some("dave")),
            Some("carol".to_string())
        );
        // Invalid/unsafe values are rejected.
        assert_eq!(
            detect_binding_user_with(true, Some("bad/user"), None, None, None, None),
            None
        );
    }

    #[test]
    fn aikvm_appliance_enrollment_resolves_and_preserves_root_bound_user() {
        // 1. Headless root AIKVM appliance (no sudo, no active systemd session) -> "root",
        //    never invokes /etc/passwd host fallback.
        assert_eq!(
            resolve_binding_user_for_enrollment_with(true, None, None, None, true, || {
                panic!("AIKVM appliance must not scan /etc/passwd for fallback user")
            }),
            Some("root".to_string())
        );

        // 2. Normal Linux host (not an appliance) keeps existing /etc/passwd fallback.
        assert_eq!(
            resolve_binding_user_for_enrollment_with(true, None, None, None, false, || {
                Some("alice".to_string())
            }),
            Some("alice".to_string())
        );

        // 3. Explicit SUDO_USER / DOAS_USER still wins even on an appliance.
        assert_eq!(
            resolve_binding_user_for_enrollment_with(
                true,
                None,
                Some("k1".to_string()),
                None,
                true,
                || Some("admin".to_string()),
            ),
            Some("k1".to_string())
        );

        // 4. Active non-root systemd session still wins over appliance root fallback.
        assert_eq!(
            resolve_binding_user_for_enrollment_with(
                true,
                None,
                None,
                Some("ubuntu".to_string()),
                true,
                || Some("admin".to_string()),
            ),
            Some("ubuntu".to_string())
        );

        // 5. Explicit IMCODES_BIND_USER=root override is accepted and normalized.
        assert_eq!(
            resolve_binding_user_for_enrollment_with(
                true,
                Some("root"),
                Some("ignored".to_string()),
                None,
                false,
                || Some("admin".to_string()),
            ),
            Some("root".to_string())
        );

        // 6. Backfill persists "root" when unset and preserves existing "root" untouched.
        let mut empty_cred: ControlledNodeCredential = serde_json::from_str(
            r#"{
                "version": 2,
                "serverId": "srv_kvm",
                "serverUrl": "https://im.example.com",
                "token": "tok"
            }"#,
        )
        .unwrap();
        assert!(backfill_bound_user_with(&mut empty_cred, || Some("root".to_string())));
        assert_eq!(empty_cred.bound_user.as_deref(), Some("root"));
        assert!(!backfill_bound_user_with(&mut empty_cred, || Some("admin".to_string())));
        assert_eq!(empty_cred.bound_user.as_deref(), Some("root"));
    }

    #[test]
    fn controlled_node_credential_bound_user_serde_is_backward_compatible() {
        let legacy_json = r#"{
            "version": 2,
            "serverId": "srv_1",
            "serverUrl": "https://im.example.com",
            "token": "tok_1"
        }"#;
        let legacy: ControlledNodeCredential = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(legacy.bound_user, None);
        let serialized_legacy = serde_json::to_value(&legacy).unwrap();
        assert!(serialized_legacy.get("boundUser").is_none());

        let mut with_user = legacy;
        with_user.bound_user = Some("ai".to_string());
        let serialized = serde_json::to_value(&with_user).unwrap();
        assert_eq!(serialized["boundUser"], serde_json::json!("ai"));
        let roundtrip: ControlledNodeCredential = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip.bound_user.as_deref(), Some("ai"));
    }

    #[test]
    fn resolve_or_backfill_bound_user_persists_unambiguous_user_and_preserves_explicit() {
        let dir = std::env::temp_dir().join(format!("imcodes_backfill_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: state_dir.join("credential.json"),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".to_string(),
            headless: false,
        };

        let mut cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".to_string(),
            server_url: "https://im.example.com".to_string(),
            node_id: Some("node_1".to_string()),
            token: "tok_1".to_string(),
            install_id: "inst_1".to_string(),
            abi_profile: ABI_PROFILE_EDGE.to_string(),
            node_role: default_credential_node_role(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        assert!(backfill_bound_user_with(&mut cred, || Some("k".to_string())));
        assert_eq!(cred.bound_user.as_deref(), Some("k"));
        persist_credential_and_identity(&cfg, &cred).unwrap();

        let loaded = load_credential(&cfg.credential_path).unwrap();
        assert_eq!(loaded.bound_user.as_deref(), Some("k"));

        // Existing valid explicit bound_user is preserved without running fallback.
        let mut explicit = loaded;
        assert!(!backfill_bound_user_with(&mut explicit, || {
            panic!("detector must not run when valid bound_user already exists")
        }));
        assert!(!resolve_or_backfill_bound_user(&cfg, &mut explicit));
        assert_eq!(explicit.bound_user.as_deref(), Some("k"));

        // Invalid legacy "root" or empty bound_user triggers backfill, while None detector leaves None.
        let mut legacy_root = explicit.clone();
        legacy_root.bound_user = Some("root".to_string());
        assert!(!backfill_bound_user_with(&mut legacy_root, || None));

        // Ambiguous/root-only returns None and makes no change.
        let mut root_only = explicit;
        root_only.bound_user = None;
        assert!(!backfill_bound_user_with(&mut root_only, || None));
        assert_eq!(root_only.bound_user, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn credential_claim_state_defaults_to_claimed_for_legacy_json() {
        let legacy_json = r#"{
            "version": 2,
            "serverId": "srv_legacy",
            "serverUrl": "https://app.im.codes",
            "nodeId": "1234567890",
            "token": "tok_legacy"
        }"#;
        let legacy: ControlledNodeCredential = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(legacy.claim_state, None);
        assert_eq!(legacy.normalized_claim_state(), "claimed");
        assert!(!legacy.is_unclaimed());

        let unclaimed_json = r#"{
            "version": 2,
            "serverId": "srv_anon",
            "serverUrl": "https://app.im.codes",
            "nodeId": "1234567890",
            "token": "tok_anon",
            "claimState": "unclaimed"
        }"#;
        let unclaimed: ControlledNodeCredential = serde_json::from_str(unclaimed_json).unwrap();
        assert_eq!(unclaimed.normalized_claim_state(), "unclaimed");
        assert!(unclaimed.is_unclaimed());
    }

    #[tokio::test]
    async fn anonymous_enroll_and_qr_create_and_poll_work_against_mock_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let origin_srv = origin.clone();

        let server_task = tokio::spawn(async move {
            for idx in 0..3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = if idx == 0 {
                    assert!(req.starts_with("POST /api/enroll/anonymous "), "{req}");
                    assert!(req.contains("\"nodeRole\":\"controlled\""), "{req}");
                    (
                        "201 Created",
                        json!({
                            "serverId": "srv_anon_1",
                            "token": "tok_anon_secret",
                            "nodeId": "2345678901",
                            "serverUrl": origin_srv,
                            "claimState": "unclaimed",
                            "nodeRole": "controlled",
                            "anonymousExpiresAt": 9999999999999u64,
                        }),
                    )
                } else if idx == 1 {
                    assert!(req.starts_with("POST /api/qr-auth/create "), "{req}");
                    let lower = req.to_ascii_lowercase();
                    assert!(lower.contains("x-server-id: srv_anon_1"), "{req}");
                    assert!(lower.contains("authorization: bearer tok_anon_secret"), "{req}");
                    (
                        "201 Created",
                        json!({
                            "sessionId": "qr_sess_1234567890abcdef",
                            "qrSecret": "qr_sec_abcdefghijklmnopqrstuvwxyz",
                            "pollSecret": "poll_sec_abcdefghijklmnopqrstuvwxyz",
                            "qrUrl": format!("{origin_srv}/qr-auth?s=qr_sess_1234567890abcdef&k=qr_sec_abcdefghijklmnopqrstuvwxyz"),
                            "qrDeepLink": "imcodes://qr-auth?s=qr_sess_1234567890abcdef&k=qr_sec_abcdefghijklmnopqrstuvwxyz",
                            "expiresAt": 9999999999999u64,
                            "mode": "claim_only",
                        }),
                    )
                } else {
                    assert!(req.starts_with("POST /api/qr-auth/poll "), "{req}");
                    assert!(req.contains("poll_sec_abcdefghijklmnopqrstuvwxyz"), "{req}");
                    (
                        "200 OK",
                        json!({
                            "ok": true,
                            "status": "confirmed",
                            "claimed": true,
                            "serverId": "srv_anon_1",
                            "nodeId": "2345678901",
                            "teamId": "team_1",
                        }),
                    )
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let cred = anonymous_enroll(&origin, None, Some("Test Box"), Some("inst_anon_1"))
            .await
            .unwrap();
        assert_eq!(cred.server_id, "srv_anon_1");
        assert_eq!(cred.node_id.as_deref(), Some("2345678901"));
        assert_eq!(cred.token, "tok_anon_secret");
        assert_eq!(cred.claim_state.as_deref(), Some("unclaimed"));
        assert!(cred.is_unclaimed());

        let created = create_qr_auth_session(&cred, QR_AUTH_MODE_CLAIM_ONLY)
            .await
            .unwrap();
        assert_eq!(created.session_id, "qr_sess_1234567890abcdef");
        assert_eq!(created.mode, "claim_only");

        let polled = poll_qr_auth_session(&origin, &created.session_id, &created.poll_secret)
            .await
            .unwrap();
        assert_eq!(polled.status, "confirmed");
        assert_eq!(polled.claimed, Some(true));
        assert_eq!(polled.node_id.as_deref(), Some("2345678901"));

        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn redeem_and_anonymous_enroll_send_aikvm_serial_hostname_and_preserve_explicit_name() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let tmp_dir =
            std::env::temp_dir().join(format!("imcodes_enroll_hwid_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(tmp_dir.join("etc/one-kvm")).unwrap();
        std::fs::create_dir_all(tmp_dir.join("proc")).unwrap();
        std::fs::create_dir_all(tmp_dir.join("sys/block/mmcblk1/device")).unwrap();
        std::fs::write(tmp_dir.join("etc/one-kvm/one-kvm.db"), b"sqlite").unwrap();
        std::fs::write(
            tmp_dir.join("proc/cpuinfo"),
            b"Serial\t\t: 0000000000000000\n",
        )
        .unwrap();
        std::fs::write(tmp_dir.join("sys/block/mmcblk1/device/type"), b"MMC\n").unwrap();
        std::fs::write(
            tmp_dir.join("sys/block/mmcblk1/device/serial"),
            b"0x016f41b1\n",
        )
        .unwrap();

        let ctx = crate::hardware_id::HardwareSerialProbeContext::isolated(&tmp_dir);
        let aikvm_hostname = crate::hardware_id::enrollment_hostname_for_host("onecloud", &ctx);
        assert_eq!(aikvm_hostname, "onecloud-016f41b1");

        // Explicit device_name must win over fallback; None / blank must use the AIKVM serial name.
        assert_eq!(
            sanitize_anonymous_device_name_with_fallback(None, || aikvm_hostname.clone()),
            Some("onecloud-016f41b1".to_string())
        );
        assert_eq!(
            sanitize_anonymous_device_name_with_fallback(Some("   "), || aikvm_hostname.clone()),
            Some("onecloud-016f41b1".to_string())
        );
        assert_eq!(
            sanitize_anonymous_device_name_with_fallback(
                Some("Custom Lab Box"),
                || aikvm_hostname.clone()
            ),
            Some("Custom Lab Box".to_string())
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let origin_srv = origin.clone();

        let server_task = tokio::spawn(async move {
            let mut captured = Vec::new();
            for idx in 0..3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: Value = serde_json::from_str(body_part).unwrap();
                captured.push(parsed);
                let (status, resp_body) = if idx == 0 {
                    assert!(req.starts_with("POST /api/enroll/v2/redeem "), "{req}");
                    (
                        "200 OK",
                        json!({
                            "serverId": "srv_redeem_1",
                            "nodeId": "3456789012",
                            "nodeRole": "controlled",
                            "abiProfile": ABI_PROFILE_EDGE,
                            "displayName": "onecloud-016f41b1 (linux)",
                        }),
                    )
                } else {
                    assert!(req.starts_with("POST /api/enroll/anonymous "), "{req}");
                    (
                        "201 Created",
                        json!({
                            "serverId": format!("srv_anon_{idx}"),
                            "token": "tok_anon_secret",
                            "nodeId": "3456789012",
                            "serverUrl": origin_srv,
                            "claimState": "unclaimed",
                            "nodeRole": "controlled",
                        }),
                    )
                };
                let body_str = serde_json::to_string(&resp_body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            captured
        });

        let payload = EnrollmentPayload {
            server_url: origin.clone(),
            enroll_token: "enr_test_token_1234567890abcdef".to_string(),
            abi_profile: Some(ABI_PROFILE_EDGE.to_string()),
            owner_name: None,
            with_remote_desktop: None,
        };
        let redeemed = redeem_enrollment_v2_with_hostname(&payload, &aikvm_hostname)
            .await
            .unwrap();
        assert_eq!(redeemed.display_name.as_deref(), Some("onecloud-016f41b1 (linux)"));

        let anon_default = anonymous_enroll_with_resolved_name(
            &origin,
            None,
            sanitize_anonymous_device_name_with_fallback(None, || aikvm_hostname.clone()),
            Some("inst_anon_default"),
        )
        .await
        .unwrap();
        assert_eq!(anon_default.display_name.as_deref(), Some("onecloud-016f41b1"));

        let anon_explicit = anonymous_enroll_with_resolved_name(
            &origin,
            None,
            sanitize_anonymous_device_name_with_fallback(
                Some("Custom Lab Box"),
                || aikvm_hostname.clone(),
            ),
            Some("inst_anon_explicit"),
        )
        .await
        .unwrap();
        assert_eq!(anon_explicit.display_name.as_deref(), Some("Custom Lab Box"));

        let captured = server_task.await.unwrap();
        assert_eq!(captured[0]["hostname"], json!("onecloud-016f41b1"));
        assert_eq!(captured[1]["deviceName"], json!("onecloud-016f41b1"));
        assert_eq!(captured[2]["deviceName"], json!("Custom Lab Box"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[tokio::test]
    async fn enrollment_naming_uses_instance_state_dir_not_default_dir() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let tmp_dir = std::env::temp_dir().join(format!(
            "imcodes_enroll_state_dir_{}",
            uuid::Uuid::new_v4()
        ));
        let default_dir = tmp_dir.join("default_state");
        let enabled_dir = tmp_dir.join("instance_enabled");
        let plain_dir = tmp_dir.join("instance_plain");
        let disabled_dir = tmp_dir.join("instance_disabled");
        std::fs::create_dir_all(&default_dir).unwrap();
        std::fs::create_dir_all(&enabled_dir).unwrap();
        std::fs::create_dir_all(&plain_dir).unwrap();
        std::fs::create_dir_all(&disabled_dir).unwrap();
        std::fs::create_dir_all(tmp_dir.join("etc")).unwrap();
        std::fs::write(
            tmp_dir.join("etc/machine-id"),
            b"1111222233334444555566667777aaaa\n",
        )
        .unwrap();
        std::fs::write(
            enabled_dir.join(crate::kvm::driver::AIKVM_CONFIG_FILENAME),
            br#"{"baseUrl":"http://127.0.0.1:8080"}"#,
        )
        .unwrap();
        std::fs::write(
            disabled_dir.join(crate::kvm::driver::AIKVM_CONFIG_FILENAME),
            br#"{"driver":"none"}"#,
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let origin_srv = origin.clone();

        let server_task = tokio::spawn(async move {
            let mut captured = Vec::new();
            for idx in 0..11 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: Value = serde_json::from_str(body_part).unwrap();
                let is_redeem = req.starts_with("POST /api/enroll/v2/redeem ");
                captured.push((is_redeem, parsed));
                let (status, resp_body) = if is_redeem {
                    (
                        "200 OK",
                        json!({
                            "serverId": format!("srv_r_{idx}"),
                            "nodeId": "3456789012",
                            "nodeRole": "controlled",
                            "abiProfile": ABI_PROFILE_EDGE,
                        }),
                    )
                } else {
                    (
                        "201 Created",
                        json!({
                            "serverId": format!("srv_a_{idx}"),
                            "token": "tok_anon_secret",
                            "nodeId": "3456789012",
                            "serverUrl": origin_srv,
                            "claimState": "unclaimed",
                            "nodeRole": "controlled",
                        }),
                    )
                };
                let body_str = serde_json::to_string(&resp_body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            captured
        });

        let payload = EnrollmentPayload {
            server_url: origin.clone(),
            enroll_token: "enr_test_token_1234567890abcdef".to_string(),
            abi_profile: Some(ABI_PROFILE_EDGE.to_string()),
            owner_name: None,
            with_remote_desktop: None,
        };

        // 1. Default dir empty, instance dir has baseUrl alias -> must append serial.
        let mut ctx_enabled = HardwareSerialProbeContext::isolated(&tmp_dir);
        ctx_enabled.state_dir = Some(enabled_dir.clone());
        redeem_enrollment_v2_with_context(&payload, "box", &ctx_enabled)
            .await
            .unwrap();
        anonymous_enroll_with_context(&origin, None, None, Some("i1"), "box", &ctx_enabled)
            .await
            .unwrap();
        anonymous_enroll_with_context(
            &origin,
            None,
            Some("Manual Name"),
            Some("i2"),
            "box",
            &ctx_enabled,
        )
        .await
        .unwrap();

        // 2. Default dir enables AIKVM, plain instance dir is empty -> must NOT leak serial.
        std::fs::write(
            default_dir.join(crate::kvm::driver::AIKVM_CONFIG_FILENAME),
            br#"{"driver":"v4l2_hid"}"#,
        )
        .unwrap();
        let mut ctx_plain = HardwareSerialProbeContext::isolated(&tmp_dir);
        ctx_plain.state_dir = Some(plain_dir.clone());
        redeem_enrollment_v2_with_context(&payload, "box", &ctx_plain)
            .await
            .unwrap();
        anonymous_enroll_with_context(&origin, None, None, Some("i3"), "box", &ctx_plain)
            .await
            .unwrap();

        // 3. Default dir enables AIKVM, instance dir disables -> must NOT append serial.
        let mut ctx_disabled = HardwareSerialProbeContext::isolated(&tmp_dir);
        ctx_disabled.state_dir = Some(disabled_dir.clone());
        redeem_enrollment_v2_with_context(&payload, "box", &ctx_disabled)
            .await
            .unwrap();
        anonymous_enroll_with_context(&origin, None, None, Some("i4"), "box", &ctx_disabled)
            .await
            .unwrap();

        // 4. Env alias IMCODES_KVM_HID_SERIAL_DEVICE and independent boolean flags
        // (IMCODES_KVM_AUTO_GADGET=0 + IMCODES_KVM_ENABLE_UI_SERIAL=1) must both
        // enable serial naming on both redeem and anonymous default paths.
        let mut ctx_hid_alias = HardwareSerialProbeContext::isolated(&tmp_dir);
        ctx_hid_alias.state_dir = Some(plain_dir.clone());
        ctx_hid_alias.env_overrides = Some(vec![(
            "IMCODES_KVM_HID_SERIAL_DEVICE".to_string(),
            "/dev/ttyUSB0".to_string(),
        )]);
        redeem_enrollment_v2_with_context(&payload, "box", &ctx_hid_alias)
            .await
            .unwrap();
        anonymous_enroll_with_context(&origin, None, None, Some("i5"), "box", &ctx_hid_alias)
            .await
            .unwrap();

        let mut ctx_bool_flags = HardwareSerialProbeContext::isolated(&tmp_dir);
        ctx_bool_flags.state_dir = Some(plain_dir.clone());
        ctx_bool_flags.env_overrides = Some(vec![
            ("IMCODES_KVM_AUTO_GADGET".to_string(), "0".to_string()),
            ("IMCODES_KVM_ENABLE_UI_SERIAL".to_string(), "1".to_string()),
        ]);
        redeem_enrollment_v2_with_context(&payload, "box", &ctx_bool_flags)
            .await
            .unwrap();
        anonymous_enroll_with_context(&origin, None, None, Some("i6"), "box", &ctx_bool_flags)
            .await
            .unwrap();

        let captured = server_task.await.unwrap();
        assert_eq!(captured[0].1["hostname"], json!("box-7777aaaa"));
        assert_eq!(captured[1].1["deviceName"], json!("box-7777aaaa"));
        assert_eq!(captured[2].1["deviceName"], json!("Manual Name"));
        assert_eq!(captured[3].1["hostname"], json!("box"));
        assert_eq!(captured[4].1["deviceName"], json!("box"));
        assert_eq!(captured[5].1["hostname"], json!("box"));
        assert_eq!(captured[6].1["deviceName"], json!("box"));
        assert_eq!(captured[7].1["hostname"], json!("box-7777aaaa"));
        assert_eq!(captured[8].1["deviceName"], json!("box-7777aaaa"));
        assert_eq!(captured[9].1["hostname"], json!("box-7777aaaa"));
        assert_eq!(captured[10].1["deviceName"], json!("box-7777aaaa"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
