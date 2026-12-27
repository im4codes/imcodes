//! Generic local External MCP discovery and IPC bridge for `imcodes-edge`.
//!
//! Discovers authorized local desktop providers through bounded JSON descriptors
//! (`%LOCALAPPDATA%\imcodes\external-mcp\*.json` on Windows,
//! `$XDG_DATA_HOME/imcodes/external-mcp/*.json` or
//! `$HOME/.local/share/imcodes/external-mcp/*.json` on Unix), queries their
//! bounded `tools/list` catalog over a derived local IPC endpoint
//! (`\\.\pipe\imcodes-ext-mcp-<sourceId>` on Windows, `<dir>/<sourceId>.sock`
//! on Unix), publishes changes to the connected server as
//! `external_mcp.catalog`, and proxies authenticated `external_mcp.invoke`
//! requests to `external_mcp.result`.
//!
//! Security invariants:
//! - IPC endpoint names are always derived from a validated `sourceId` and are
//!   never read from descriptor JSON.
//! - Symlinks / reparse points are rejected fail-closed on directory,
//!   descriptor, and Unix socket checks.
//! - Windows `LocalSystem` (Session 0) resolves only an active interactive
//!   console session user's `LocalAppData` (never Winlogon or arbitrary
//!   profiles) and verifies `GetNamedPipeServerProcessId` matches the verified
//!   interactive user PID before writing any request bytes.
//! - Unix verifies file ownership UID, PID liveness/UID, and socket peer
//!   credentials (`SO_PEERCRED` / `LOCAL_PEERCRED` via `UnixStream::peer_cred`).
//! - All reads, writes, catalogs, content blocks, concurrency, and timeouts are
//!   strictly bounded and cancel cleanly on disconnect or authority revocation.

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha2::{Digest as _, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex, RwLock, Semaphore};
use uuid::Uuid;

pub const EXTERNAL_MCP_PROTOCOL_VERSION: u32 = 1;
pub const EXTERNAL_MCP_CATALOG_MSG: &str = "external_mcp.catalog";
pub const EXTERNAL_MCP_INVOKE_MSG: &str = "external_mcp.invoke";
pub const EXTERNAL_MCP_RESULT_MSG: &str = "external_mcp.result";
pub const EXTERNAL_MCP_ENV_DIR_OVERRIDE: &str = "IMCODES_EXTERNAL_MCP_DIR";

pub const EXTERNAL_MCP_MAX_SOURCES: usize = 4;
pub const EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE: usize = 64;
pub const EXTERNAL_MCP_MAX_TOOLS_PER_NODE: usize = 128;
pub const EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES: usize = 8 * 1024;
pub const EXTERNAL_MCP_MAX_REQUEST_BYTES: usize = 256 * 1024;
pub const EXTERNAL_MCP_MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_IMAGE_BASE64_BYTES: usize = 2 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_CONTENT_BLOCKS: usize = 32;
pub const EXTERNAL_MCP_MAX_CATALOG_BYTES: usize = 256 * 1024;
pub const EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES: usize = 256;
pub const EXTERNAL_MCP_MAX_GROUP_ALIASES: usize = 8;
pub const EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES: usize = 64;
pub const EXTERNAL_MCP_MAX_TOOL_DESCRIPTION_BYTES: usize = 1024;
pub const EXTERNAL_MCP_MAX_ERROR_BYTES: usize = 8 * 1024;
pub const EXTERNAL_MCP_MAX_CORRELATION_ID_BYTES: usize = 128;
pub const EXTERNAL_MCP_MAX_CONCURRENT_INVOKES: usize = 16;

pub const EXTERNAL_MCP_DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const EXTERNAL_MCP_MIN_TIMEOUT_MS: u64 = 1_000;
pub const EXTERNAL_MCP_MAX_TIMEOUT_MS: u64 = 120_000;
pub const EXTERNAL_MCP_LIST_TIMEOUT_MS: u64 = 5_000;
pub const EXTERNAL_MCP_CONNECT_TIMEOUT_MS: u64 = 2_000;
pub const EXTERNAL_MCP_REFRESH_INTERVAL: Duration = Duration::from_secs(5);

pub const EXTERNAL_MCP_PIPE_PREFIX: &str = r"\\.\pipe\imcodes-ext-mcp-";
const EXTERNAL_MCP_SUBDIR_PARTS: [&str; 2] = ["imcodes", "external-mcp"];

/// Validated local provider descriptor read from `*.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalMcpDescriptor {
    pub version: u32,
    pub source_id: String,
    pub pid: u32,
    pub group_id: String,
    pub group_summary: String,
    pub group_aliases: Vec<String>,
}

/// Validated tool definition exposed by a local provider.
#[derive(Debug, Clone, PartialEq)]
pub struct ExternalMcpToolDef {
    pub name: String,
    pub description: String,
    pub input_schema: Map<String, Value>,
    pub access_class: String,
}

impl ExternalMcpToolDef {
    pub fn to_wire_json(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "inputSchema": Value::Object(self.input_schema.clone()),
            "accessClass": self.access_class,
        })
    }
}

/// Validated catalog for one discovered local provider.
#[derive(Debug, Clone, PartialEq)]
pub struct ExternalMcpSourceCatalog {
    pub source_id: String,
    pub group_id: String,
    pub group_summary: String,
    pub group_aliases: Vec<String>,
    pub tools: Vec<ExternalMcpToolDef>,
}

impl ExternalMcpSourceCatalog {
    pub fn to_wire_json(&self) -> Value {
        json!({
            "sourceId": self.source_id,
            "group": {
                "id": self.group_id,
                "summary": self.group_summary,
                "aliases": self.group_aliases,
            },
            "tools": self.tools.iter().map(ExternalMcpToolDef::to_wire_json).collect::<Vec<_>>(),
        })
    }
}

/// Validated `tools/call` outcome from a local provider.
#[derive(Debug, Clone, PartialEq)]
pub enum ExternalMcpCallOutcome {
    Success {
        content: Vec<Value>,
        structured_content: Option<Map<String, Value>>,
        is_error: bool,
    },
    Error {
        code: String,
        message: String,
    },
}

/// Validated inbound `external_mcp.invoke` command.
#[derive(Debug, Clone, PartialEq)]
pub struct ExternalMcpInvokeRequest {
    pub correlation_id: String,
    pub source_id: String,
    pub tool_name: String,
    pub arguments: Map<String, Value>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
struct VerifiedEndpoint {
    dir: PathBuf,
    descriptor: ExternalMcpDescriptor,
    #[cfg(unix)]
    owner_uid: u32,
    #[cfg(windows)]
    expected_session_id: u32,
    #[cfg(windows)]
    expected_user_sid: Vec<u8>,
}

#[derive(Debug, Clone)]
struct CachedSource {
    endpoint: VerifiedEndpoint,
    tool_names: HashSet<String>,
}

// ---------------------------------------------------------------------------
// Pure validation, sanitization, derivation, and framing helpers
// ---------------------------------------------------------------------------

/// `^[a-z0-9_-]{1,48}$`
pub fn is_valid_source_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 48
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// `^[a-z0-9_-]{1,48}$`
pub fn is_valid_group_id(value: &str) -> bool {
    is_valid_source_id(value)
}

/// `^[a-z][a-z0-9_]{1,63}$`
pub fn is_valid_tool_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

/// Derive the Windows Named Pipe path strictly from a validated `sourceId`.
pub fn derive_pipe_name(source_id: &str) -> Option<String> {
    if !is_valid_source_id(source_id) {
        return None;
    }
    Some(format!("{EXTERNAL_MCP_PIPE_PREFIX}{source_id}"))
}

/// Derive the Unix domain socket path strictly from `dir` and a validated `sourceId`.
pub fn derive_unix_socket_path(dir: &Path, source_id: &str) -> Option<PathBuf> {
    if !is_valid_source_id(source_id) {
        return None;
    }
    Some(dir.join(format!("{source_id}.sock")))
}

/// Clamp requested timeout to `[1_000, 120_000]` ms (default `30_000`).
pub fn clamp_timeout_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(EXTERNAL_MCP_DEFAULT_TIMEOUT_MS)
        .clamp(EXTERNAL_MCP_MIN_TIMEOUT_MS, EXTERNAL_MCP_MAX_TIMEOUT_MS)
}

/// Strip ASCII control characters (turning tabs/newlines into single spaces),
/// trim surrounding spaces, and truncate on a valid UTF-8 boundary.
pub fn sanitize_utf8_text(raw: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_bytes));
    for ch in raw.chars() {
        let code = ch as u32;
        if code < 0x20 || code == 0x7F {
            if matches!(ch, '\t' | '\r' | '\n') && !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }
        if ch == ' ' && out.is_empty() {
            continue;
        }
        if out.len() + ch.len_utf8() > max_bytes {
            break;
        }
        out.push(ch);
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

fn sanitize_error_code(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return "provider_error".to_string();
    };
    let cleaned: String = s
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "provider_error".to_string()
    } else {
        cleaned
    }
}

fn is_valid_image_mime_type(mime: &str) -> bool {
    let Some(subtype) = mime.strip_prefix("image/") else {
        return false;
    };
    !subtype.is_empty()
        && mime.len() <= 64
        && subtype
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.'))
}

fn is_valid_correlation_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= EXTERNAL_MCP_MAX_CORRELATION_ID_BYTES
        && !s.bytes().any(|b| b < 0x20 || b == 0x7F)
}

fn check_allowed_keys(obj: &Map<String, Value>, required: &[&str], optional: &[&str]) -> bool {
    for &key in required {
        if !obj.contains_key(key) {
            return false;
        }
    }
    obj.keys()
        .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
}

/// Strictly parse and validate a local provider descriptor JSON document.
pub fn parse_descriptor(json_bytes: &[u8]) -> Result<ExternalMcpDescriptor, String> {
    if json_bytes.is_empty() {
        return Err("empty_descriptor".to_string());
    }
    if json_bytes.len() > EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES {
        return Err("descriptor_too_large".to_string());
    }
    let root: Value =
        serde_json::from_slice(json_bytes).map_err(|_| "invalid_descriptor_json".to_string())?;
    let Some(obj) = root.as_object() else {
        return Err("descriptor_not_object".to_string());
    };
    if !check_allowed_keys(
        obj,
        &["version", "sourceId", "pid", "groupId", "groupSummary"],
        &["groupAliases"],
    ) {
        return Err("descriptor_invalid_keys".to_string());
    }
    let version = obj
        .get("version")
        .and_then(Value::as_u64)
        .filter(|&v| v == EXTERNAL_MCP_PROTOCOL_VERSION as u64)
        .ok_or_else(|| "descriptor_invalid_version".to_string())? as u32;

    let source_id = obj
        .get("sourceId")
        .and_then(Value::as_str)
        .filter(|s| is_valid_source_id(s))
        .ok_or_else(|| "descriptor_invalid_source_id".to_string())?
        .to_string();

    let raw_pid = obj
        .get("pid")
        .and_then(Value::as_u64)
        .filter(|&p| p > 0 && p <= u32::MAX as u64)
        .ok_or_else(|| "descriptor_invalid_pid".to_string())?;
    let pid = raw_pid as u32;

    let group_id = obj
        .get("groupId")
        .and_then(Value::as_str)
        .filter(|s| is_valid_group_id(s))
        .ok_or_else(|| "descriptor_invalid_group_id".to_string())?
        .to_string();

    let raw_summary = obj
        .get("groupSummary")
        .and_then(Value::as_str)
        .ok_or_else(|| "descriptor_invalid_group_summary".to_string())?;
    if raw_summary.len() > EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES {
        return Err("descriptor_group_summary_too_large".to_string());
    }
    let group_summary = sanitize_utf8_text(raw_summary, EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES);
    if group_summary.is_empty() {
        return Err("descriptor_empty_group_summary".to_string());
    }

    let mut group_aliases = Vec::new();
    if let Some(aliases_val) = obj.get("groupAliases") {
        let Some(arr) = aliases_val.as_array() else {
            return Err("descriptor_invalid_group_aliases".to_string());
        };
        if arr.len() > EXTERNAL_MCP_MAX_GROUP_ALIASES {
            return Err("descriptor_too_many_group_aliases".to_string());
        }
        let mut seen = HashSet::new();
        for item in arr {
            let Some(raw_alias) = item.as_str() else {
                return Err("descriptor_invalid_group_alias".to_string());
            };
            if raw_alias.len() > EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES {
                return Err("descriptor_group_alias_too_large".to_string());
            }
            let alias = sanitize_utf8_text(raw_alias, EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES);
            if alias.is_empty() {
                return Err("descriptor_empty_group_alias".to_string());
            }
            if seen.insert(alias.clone()) {
                group_aliases.push(alias);
            }
        }
    }

    Ok(ExternalMcpDescriptor {
        version,
        source_id,
        pid,
        group_id,
        group_summary,
        group_aliases,
    })
}

/// Strictly parse and validate a `tools/list` NDJSON reply from a local provider.
pub fn parse_tools_list_response(
    json_bytes: &[u8],
    expected_id: &str,
    descriptor: &ExternalMcpDescriptor,
    remaining_node_budget: usize,
) -> Result<ExternalMcpSourceCatalog, String> {
    if json_bytes.is_empty() {
        return Err("empty_tools_list_response".to_string());
    }
    if json_bytes.len() > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
        return Err("tools_list_response_too_large".to_string());
    }
    let root: Value =
        serde_json::from_slice(json_bytes).map_err(|_| "invalid_tools_list_json".to_string())?;
    let Some(obj) = root.as_object() else {
        return Err("tools_list_not_object".to_string());
    };
    if obj.get("version").and_then(Value::as_u64) != Some(EXTERNAL_MCP_PROTOCOL_VERSION as u64) {
        return Err("tools_list_invalid_version".to_string());
    }
    if obj.get("id").and_then(Value::as_str) != Some(expected_id) {
        return Err("tools_list_id_mismatch".to_string());
    }
    if obj.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err("tools_list_not_ok".to_string());
    }
    let Some(result) = obj.get("result").and_then(Value::as_object) else {
        return Err("tools_list_missing_result".to_string());
    };

    let mut group_id = descriptor.group_id.clone();
    let mut group_summary = descriptor.group_summary.clone();
    let mut group_aliases = descriptor.group_aliases.clone();

    if let Some(group_val) = result.get("group") {
        let Some(group_obj) = group_val.as_object() else {
            return Err("tools_list_invalid_group".to_string());
        };
        if let Some(id_val) = group_obj.get("id") {
            let Some(id_str) = id_val.as_str() else {
                return Err("tools_list_invalid_group_id".to_string());
            };
            if !is_valid_group_id(id_str) || id_str != descriptor.group_id {
                return Err("tools_list_group_id_mismatch".to_string());
            }
            group_id = id_str.to_string();
        }
        if let Some(sum_val) = group_obj.get("summary") {
            let Some(raw_sum) = sum_val.as_str() else {
                return Err("tools_list_invalid_group_summary".to_string());
            };
            if raw_sum.len() > EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES {
                return Err("tools_list_group_summary_too_large".to_string());
            }
            let cleaned = sanitize_utf8_text(raw_sum, EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES);
            if !cleaned.is_empty() {
                group_summary = cleaned;
            }
        }
        if let Some(aliases_val) = group_obj.get("aliases") {
            let Some(arr) = aliases_val.as_array() else {
                return Err("tools_list_invalid_group_aliases".to_string());
            };
            if arr.len() > EXTERNAL_MCP_MAX_GROUP_ALIASES {
                return Err("tools_list_too_many_group_aliases".to_string());
            }
            let mut next_aliases = Vec::new();
            let mut seen = HashSet::new();
            for item in arr {
                let Some(raw_alias) = item.as_str() else {
                    return Err("tools_list_invalid_group_alias".to_string());
                };
                if raw_alias.len() > EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES {
                    return Err("tools_list_group_alias_too_large".to_string());
                }
                let cleaned = sanitize_utf8_text(raw_alias, EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES);
                if !cleaned.is_empty() && seen.insert(cleaned.clone()) {
                    next_aliases.push(cleaned);
                }
            }
            group_aliases = next_aliases;
        }
    }

    let Some(tools_arr) = result.get("tools").and_then(Value::as_array) else {
        return Err("tools_list_missing_tools".to_string());
    };
    if tools_arr.len() > EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE {
        return Err("tools_list_exceeds_source_cap".to_string());
    }
    if tools_arr.len() > remaining_node_budget {
        return Err("tools_list_exceeds_node_cap".to_string());
    }

    let mut tools = Vec::with_capacity(tools_arr.len());
    let mut seen_names = HashSet::with_capacity(tools_arr.len());
    for entry in tools_arr {
        let Some(t_obj) = entry.as_object() else {
            return Err("tools_list_tool_not_object".to_string());
        };
        let Some(name) = t_obj.get("name").and_then(Value::as_str) else {
            return Err("tools_list_missing_tool_name".to_string());
        };
        if !is_valid_tool_name(name) {
            return Err("tools_list_invalid_tool_name".to_string());
        }
        if !seen_names.insert(name.to_string()) {
            return Err("tools_list_duplicate_tool_name".to_string());
        }
        let Some(raw_desc) = t_obj.get("description").and_then(Value::as_str) else {
            return Err("tools_list_missing_tool_description".to_string());
        };
        let description = sanitize_utf8_text(raw_desc, EXTERNAL_MCP_MAX_TOOL_DESCRIPTION_BYTES);
        if description.is_empty() {
            return Err("tools_list_empty_tool_description".to_string());
        }
        let Some(schema_obj) = t_obj.get("inputSchema").and_then(Value::as_object) else {
            return Err("tools_list_invalid_input_schema".to_string());
        };
        let access_class = match t_obj.get("accessClass") {
            None => "execute".to_string(),
            Some(v) => match v.as_str() {
                Some("view") => "view".to_string(),
                Some("execute") => "execute".to_string(),
                _ => return Err("tools_list_invalid_access_class".to_string()),
            },
        };
        tools.push(ExternalMcpToolDef {
            name: name.to_string(),
            description,
            input_schema: schema_obj.clone(),
            access_class,
        });
    }
    tools.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(ExternalMcpSourceCatalog {
        source_id: descriptor.source_id.clone(),
        group_id,
        group_summary,
        group_aliases,
        tools,
    })
}

/// Build the wire `external_mcp.catalog` payload.
pub fn build_catalog_message(sources: &[ExternalMcpSourceCatalog]) -> Value {
    json!({
        "type": EXTERNAL_MCP_CATALOG_MSG,
        "version": EXTERNAL_MCP_PROTOCOL_VERSION,
        "sources": sources.iter().map(ExternalMcpSourceCatalog::to_wire_json).collect::<Vec<_>>(),
    })
}

/// Sort sources deterministically and enforce per-node source, tool, and byte caps.
pub fn enforce_catalog_limits(
    mut sources: Vec<ExternalMcpSourceCatalog>,
) -> Vec<ExternalMcpSourceCatalog> {
    sources.sort_by(|a, b| a.source_id.cmp(&b.source_id));
    let mut kept = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut total_tools = 0usize;

    for source in sources {
        if kept.len() >= EXTERNAL_MCP_MAX_SOURCES {
            break;
        }
        if !seen_ids.insert(source.source_id.clone()) {
            continue;
        }
        if source.tools.len() > EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE {
            continue;
        }
        if total_tools + source.tools.len() > EXTERNAL_MCP_MAX_TOOLS_PER_NODE {
            continue;
        }
        kept.push(source);
        let size = serde_json::to_vec(&build_catalog_message(&kept))
            .map(|b| b.len())
            .unwrap_or(usize::MAX);
        if size > EXTERNAL_MCP_MAX_CATALOG_BYTES {
            kept.pop();
            continue;
        }
        total_tools += kept.last().map(|s| s.tools.len()).unwrap_or(0);
    }

    kept
}

/// Compute a stable SHA-256 hex digest for a normalized source catalog slice.
pub fn compute_catalog_digest(sources: &[ExternalMcpSourceCatalog]) -> String {
    let payload = serde_json::to_vec(&build_catalog_message(sources)).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(payload);
    hex::encode(hasher.finalize())
}

/// Strictly validate and sanitize a `tools/call` NDJSON reply from a local provider.
pub fn sanitize_and_validate_call_result(
    json_bytes: &[u8],
    expected_id: &str,
) -> Result<ExternalMcpCallOutcome, String> {
    if json_bytes.is_empty() {
        return Err("empty_call_response".to_string());
    }
    if json_bytes.len() > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
        return Err("response_too_large".to_string());
    }
    let root: Value =
        serde_json::from_slice(json_bytes).map_err(|_| "invalid_call_response_json".to_string())?;
    let Some(obj) = root.as_object() else {
        return Err("call_response_not_object".to_string());
    };
    if obj.get("version").and_then(Value::as_u64) != Some(EXTERNAL_MCP_PROTOCOL_VERSION as u64) {
        return Err("call_response_invalid_version".to_string());
    }
    if obj.get("id").and_then(Value::as_str) != Some(expected_id) {
        return Err("call_response_id_mismatch".to_string());
    }
    let Some(ok) = obj.get("ok").and_then(Value::as_bool) else {
        return Err("call_response_missing_ok".to_string());
    };
    if !ok {
        let err_obj = obj.get("error").and_then(Value::as_object);
        let code = sanitize_error_code(err_obj.and_then(|e| e.get("code")).and_then(Value::as_str));
        let raw_msg = err_obj
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("External MCP tool call failed");
        let message = sanitize_utf8_text(raw_msg, EXTERNAL_MCP_MAX_ERROR_BYTES);
        let message = if message.is_empty() {
            "External MCP tool call failed".to_string()
        } else {
            message
        };
        return Ok(ExternalMcpCallOutcome::Error { code, message });
    }

    let Some(result) = obj.get("result").and_then(Value::as_object) else {
        return Err("call_response_missing_result".to_string());
    };
    let Some(content_arr) = result.get("content").and_then(Value::as_array) else {
        return Err("call_response_missing_content".to_string());
    };
    if content_arr.len() > EXTERNAL_MCP_MAX_CONTENT_BLOCKS {
        return Err("call_response_too_many_content_blocks".to_string());
    }

    let mut content = Vec::with_capacity(content_arr.len());
    for block in content_arr {
        let Some(b_obj) = block.as_object() else {
            return Err("call_response_content_block_not_object".to_string());
        };
        match b_obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                let Some(text) = b_obj.get("text").and_then(Value::as_str) else {
                    return Err("call_response_invalid_text_block".to_string());
                };
                content.push(json!({
                    "type": "text",
                    "text": text,
                }));
            }
            Some("image") => {
                let Some(data) = b_obj.get("data").and_then(Value::as_str) else {
                    return Err("call_response_invalid_image_data".to_string());
                };
                if data.is_empty() || data.len() > EXTERNAL_MCP_MAX_IMAGE_BASE64_BYTES {
                    return Err("call_response_image_too_large".to_string());
                }
                if BASE64_STANDARD.decode(data.as_bytes()).is_err() {
                    return Err("call_response_invalid_image_base64".to_string());
                }
                let Some(mime) = b_obj.get("mimeType").and_then(Value::as_str) else {
                    return Err("call_response_missing_image_mime".to_string());
                };
                if !is_valid_image_mime_type(mime) {
                    return Err("call_response_invalid_image_mime".to_string());
                }
                content.push(json!({
                    "type": "image",
                    "data": data,
                    "mimeType": mime,
                }));
            }
            _ => return Err("call_response_unsupported_content_type".to_string()),
        }
    }

    let structured_content = match result.get("structuredContent") {
        None | Some(Value::Null) => None,
        Some(Value::Object(m)) => Some(m.clone()),
        Some(_) => return Err("call_response_invalid_structured_content".to_string()),
    };

    let is_error = match result.get("isError") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("call_response_invalid_is_error".to_string()),
    };

    let mut check_obj = Map::new();
    check_obj.insert("content".to_string(), Value::Array(content.clone()));
    if let Some(ref sc) = structured_content {
        check_obj.insert("structuredContent".to_string(), Value::Object(sc.clone()));
    }
    check_obj.insert("isError".to_string(), Value::Bool(is_error));
    let encoded_len = serde_json::to_vec(&Value::Object(check_obj))
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if encoded_len > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
        return Err("response_too_large".to_string());
    }

    Ok(ExternalMcpCallOutcome::Success {
        content,
        structured_content,
        is_error,
    })
}

/// Parse an inbound `external_mcp.invoke` command frame.
/// Returns `Ok(None)` if `correlationId` is missing/invalid (cannot reply).
pub fn parse_invoke_request(
    payload: &Value,
) -> Result<Option<ExternalMcpInvokeRequest>, (String, String, String)> {
    let correlation_id = match payload.get("correlationId").and_then(Value::as_str) {
        Some(id) if is_valid_correlation_id(id) => id.to_string(),
        _ => return Ok(None),
    };
    let source_id = match payload.get("sourceId").and_then(Value::as_str) {
        Some(s) if is_valid_source_id(s) => s.to_string(),
        _ => {
            return Err((
                correlation_id,
                "invalid_source_id".to_string(),
                "Invalid or missing sourceId".to_string(),
            ));
        }
    };
    let tool_name = match payload.get("toolName").and_then(Value::as_str) {
        Some(t) if is_valid_tool_name(t) => t.to_string(),
        _ => {
            return Err((
                correlation_id,
                "invalid_tool_name".to_string(),
                "Invalid or missing toolName".to_string(),
            ));
        }
    };
    let arguments = match payload.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => {
            return Err((
                correlation_id,
                "invalid_arguments".to_string(),
                "arguments must be a JSON object".to_string(),
            ));
        }
    };
    let timeout_ms = clamp_timeout_ms(payload.get("timeoutMs").and_then(Value::as_u64));
    Ok(Some(ExternalMcpInvokeRequest {
        correlation_id,
        source_id,
        tool_name,
        arguments,
        timeout_ms,
    }))
}

/// Build an error `external_mcp.result` frame.
pub fn build_error_result(correlation_id: &str, code: &str, message: &str) -> Value {
    json!({
        "type": EXTERNAL_MCP_RESULT_MSG,
        "correlationId": correlation_id,
        "ok": false,
        "error": {
            "code": sanitize_error_code(Some(code)),
            "message": sanitize_utf8_text(message, EXTERNAL_MCP_MAX_ERROR_BYTES),
        },
    })
}

/// Build a success `external_mcp.result` frame.
pub fn build_success_result(
    correlation_id: &str,
    content: Vec<Value>,
    structured_content: Option<Map<String, Value>>,
    is_error: bool,
) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), Value::String(EXTERNAL_MCP_RESULT_MSG.to_string()));
    obj.insert("correlationId".to_string(), Value::String(correlation_id.to_string()));
    obj.insert("ok".to_string(), Value::Bool(true));
    obj.insert("content".to_string(), Value::Array(content));
    if let Some(sc) = structured_content {
        obj.insert("structuredContent".to_string(), Value::Object(sc));
    }
    obj.insert("isError".to_string(), Value::Bool(is_error));
    Value::Object(obj)
}

/// Pure discovery directory resolution helper.
/// An explicit empty/whitespace `env_override` disables discovery completely.
pub fn resolve_discovery_dir_from_inputs(
    env_override: Option<&str>,
    windows_base_dir: Option<&str>,
    xdg_data_home: Option<&str>,
    home_dir: Option<&str>,
) -> Option<PathBuf> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        return Some(PathBuf::from(trimmed));
    }
    #[cfg(windows)]
    {
        let _ = (xdg_data_home, home_dir);
        let base = windows_base_dir?.trim();
        if base.is_empty() {
            return None;
        }
        return Some(
            PathBuf::from(base)
                .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
        );
    }
    #[cfg(not(windows))]
    {
        let _ = windows_base_dir;
        if let Some(xdg) = xdg_data_home.map(str::trim).filter(|s| !s.is_empty()) {
            return Some(
                PathBuf::from(xdg)
                    .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                    .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
            );
        }
        let home = home_dir?.trim();
        if home.is_empty() {
            return None;
        }
        Some(
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
        )
    }
}

fn encode_ndjson_request(payload: &Value) -> Result<Vec<u8>, String> {
    let mut bytes = serde_json::to_vec(payload).map_err(|_| "request_serialize_failed".to_string())?;
    bytes.push(b'\n');
    if bytes.len() > EXTERNAL_MCP_MAX_REQUEST_BYTES {
        return Err("request_too_large".to_string());
    }
    Ok(bytes)
}

fn resolve_effective_dir_override(configured: Option<&Path>) -> Option<Option<String>> {
    if let Some(path) = configured {
        return Some(Some(path.to_string_lossy().to_string()));
    }
    std::env::var_os(EXTERNAL_MCP_ENV_DIR_OVERRIDE)
        .map(|v| Some(v.to_string_lossy().to_string()))
}

// ---------------------------------------------------------------------------
// Unix discovery & Unix Domain Socket transport
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod unix_impl {
    use super::*;
    use std::fs::{self, File};
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::os::unix::io::FromRawFd;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    fn current_euid() -> u32 {
        unsafe { libc::geteuid() as u32 }
    }

    fn resolve_dir(configured_override: Option<&Path>) -> Option<PathBuf> {
        let env_raw = match resolve_effective_dir_override(configured_override) {
            Some(Some(s)) => Some(s),
            _ => None,
        };
        let xdg = std::env::var("XDG_DATA_HOME").ok();
        let home = std::env::var("HOME").ok();
        resolve_discovery_dir_from_inputs(
            env_raw.as_deref(),
            None,
            xdg.as_deref(),
            home.as_deref(),
        )
    }

    fn verify_dir_no_symlink(dir: &Path) -> Result<std::fs::Metadata, String> {
        let meta = fs::symlink_metadata(dir).map_err(|_| "discovery_dir_missing".to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("discovery_dir_invalid_or_symlink".to_string());
        }
        Ok(meta)
    }

    fn open_descriptor_no_follow(path: &Path) -> Result<(Vec<u8>, u32), String> {
        let c_path =
            std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| "invalid_path")?;
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err("descriptor_open_failed".to_string());
        }
        let mut file = unsafe { File::from_raw_fd(fd) };
        let meta = file
            .metadata()
            .map_err(|_| "descriptor_stat_failed".to_string())?;
        if !meta.file_type().is_file() {
            return Err("descriptor_not_regular_file".to_string());
        }
        if meta.len() == 0 || meta.len() > EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES as u64 {
            return Err("descriptor_size_invalid".to_string());
        }
        let file_uid = meta.uid();
        let euid = current_euid();
        if euid != 0 {
            if file_uid != euid {
                return Err("descriptor_owner_mismatch".to_string());
            }
        } else if file_uid == 0 {
            return Err("descriptor_root_owner_rejected".to_string());
        }
        let mut buf = Vec::with_capacity((meta.len() as usize).saturating_add(1));
        file.by_ref()
            .take((EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES as u64) + 1)
            .read_to_end(&mut buf)
            .map_err(|_| "descriptor_read_failed".to_string())?;
        if buf.is_empty() || buf.len() > EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES {
            return Err("descriptor_size_invalid".to_string());
        }
        Ok((buf, file_uid))
    }

    #[cfg(target_os = "linux")]
    fn verify_pid_owner_linux(pid: u32, expected_uid: u32) -> bool {
        let Ok(status) = fs::read_to_string(format!("/proc/{pid}/status")) else {
            return false;
        };
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Uid:") {
                let mut parts = rest.split_whitespace();
                if let Some(real_uid_str) = parts.next() {
                    return real_uid_str.parse::<u32>().ok() == Some(expected_uid);
                }
                return false;
            }
        }
        false
    }

    pub fn verify_unix_pid_alive_and_owned(pid: u32, expected_uid: u32) -> bool {
        if pid == 0 || pid > i32::MAX as u32 {
            return false;
        }
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if rc != 0 {
            return false;
        }
        #[cfg(target_os = "linux")]
        {
            verify_pid_owner_linux(pid, expected_uid)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = expected_uid;
            true
        }
    }

    fn verify_socket_file(sock_path: &Path, expected_uid: u32) -> Result<(), String> {
        let meta =
            fs::symlink_metadata(sock_path).map_err(|_| "socket_missing".to_string())?;
        if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
            return Err("socket_invalid_or_symlink".to_string());
        }
        if meta.uid() != expected_uid {
            return Err("socket_owner_mismatch".to_string());
        }
        Ok(())
    }

    pub fn discover_endpoints(configured_override: Option<&Path>) -> Vec<VerifiedEndpoint> {
        let Some(dir) = resolve_dir(configured_override) else {
            return Vec::new();
        };
        let Ok(_dir_meta) = verify_dir_no_symlink(&dir) else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut paths = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("json") {
                paths.push(p);
            }
        }
        paths.sort();

        let mut seen = HashSet::new();
        let mut found = Vec::new();
        for path in paths {
            if found.len() >= EXTERNAL_MCP_MAX_SOURCES {
                break;
            }
            let Ok((bytes, owner_uid)) = open_descriptor_no_follow(&path) else {
                continue;
            };
            let Ok(desc) = parse_descriptor(&bytes) else {
                continue;
            };
            if seen.contains(&desc.source_id) {
                continue;
            }
            if !verify_unix_pid_alive_and_owned(desc.pid, owner_uid) {
                continue;
            }
            let Some(sock_path) = derive_unix_socket_path(&dir, &desc.source_id) else {
                continue;
            };
            if verify_socket_file(&sock_path, owner_uid).is_err() {
                continue;
            }
            seen.insert(desc.source_id.clone());
            found.push(VerifiedEndpoint {
                dir: dir.clone(),
                descriptor: desc,
                owner_uid,
            });
        }
        found
    }

    pub async fn verify_endpoint_live(endpoint: &VerifiedEndpoint) -> Result<PathBuf, String> {
        verify_dir_no_symlink(&endpoint.dir)?;
        if !verify_unix_pid_alive_and_owned(endpoint.descriptor.pid, endpoint.owner_uid) {
            return Err("provider_pid_not_alive".to_string());
        }
        let sock_path = derive_unix_socket_path(&endpoint.dir, &endpoint.descriptor.source_id)
            .ok_or_else(|| "invalid_source_id".to_string())?;
        verify_socket_file(&sock_path, endpoint.owner_uid)?;
        Ok(sock_path)
    }

    pub async fn send_ndjson_rpc(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        timeout_ms: u64,
        auth_rx: &mut watch::Receiver<bool>,
        cancel_rx: &mut watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        let sock_path = verify_endpoint_live(endpoint).await?;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        let connect_deadline =
            (tokio::time::Instant::now() + Duration::from_millis(EXTERNAL_MCP_CONNECT_TIMEOUT_MS))
                .min(deadline);

        let mut stream = tokio::select! {
            biased;
            res = tokio::time::timeout_at(connect_deadline, UnixStream::connect(&sock_path)) => {
                match res {
                    Ok(Ok(s)) => s,
                    Ok(Err(_)) => return Err("connect_failed".to_string()),
                    Err(_) => return Err("timeout".to_string()),
                }
            }
            changed = auth_rx.changed() => {
                if changed.is_ok() && !*auth_rx.borrow() {
                    return Err("auth_revoked".to_string());
                }
                return Err("cancelled".to_string());
            }
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() != initial_cancel_gen {
                    return Err("cancelled".to_string());
                }
                return Err("cancelled".to_string());
            }
        };

        let peer = stream
            .peer_cred()
            .map_err(|_| "peer_cred_failed".to_string())?;
        if peer.uid() != endpoint.owner_uid {
            return Err("peer_uid_mismatch".to_string());
        }
        if let Some(peer_pid) = peer.pid() {
            if peer_pid <= 0 || peer_pid as u32 != endpoint.descriptor.pid {
                return Err("peer_pid_mismatch".to_string());
            }
        }

        // Write NDJSON request line
        tokio::select! {
            biased;
            res = tokio::time::timeout_at(deadline, async {
                stream.write_all(request_bytes).await?;
                stream.flush().await
            }) => {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => return Err("write_failed".to_string()),
                    Err(_) => return Err("timeout".to_string()),
                }
            }
            _ = auth_rx.changed() => return Err("auth_revoked".to_string()),
            _ = cancel_rx.changed() => return Err("cancelled".to_string()),
        }

        // Read bounded single NDJSON response line
        let mut resp = Vec::with_capacity(1024);
        let mut chunk = [0u8; 8192];
        loop {
            let n = tokio::select! {
                biased;
                res = tokio::time::timeout_at(deadline, stream.read(&mut chunk)) => {
                    match res {
                        Ok(Ok(n)) => n,
                        Ok(Err(_)) => return Err("read_failed".to_string()),
                        Err(_) => return Err("timeout".to_string()),
                    }
                }
                changed = auth_rx.changed() => {
                    if changed.is_err() || !*auth_rx.borrow() {
                        return Err("auth_revoked".to_string());
                    }
                    continue;
                }
                changed = cancel_rx.changed() => {
                    if changed.is_err() || *cancel_rx.borrow() != initial_cancel_gen {
                        return Err("cancelled".to_string());
                    }
                    continue;
                }
            };
            if n == 0 {
                break;
            }
            if let Some(pos) = chunk[..n].iter().position(|&b| b == b'\n') {
                if resp.len() + pos > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
                    return Err("response_too_large".to_string());
                }
                resp.extend_from_slice(&chunk[..pos]);
                return Ok(resp);
            }
            if resp.len() + n > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
                return Err("response_too_large".to_string());
            }
            resp.extend_from_slice(&chunk[..n]);
        }
        if resp.is_empty() {
            Err("eof_before_response".to_string())
        } else {
            Ok(resp)
        }
    }
}

// ---------------------------------------------------------------------------
// Windows discovery & Named Pipe transport
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use crate::remote_desktop::windows_session::{
        select_console_session_plan, ConsoleSessionPlan, WtsSessionCandidate, WtsSessionState,
    };
    use std::ffi::c_void;
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    type BOOL = i32;
    type DWORD = u32;
    type HANDLE = *mut c_void;
    type HRESULT = i32;
    type LPCWSTR = *const u16;
    type LPWSTR = *mut u16;
    type LPVOID = *mut c_void;
    type PVOID = *mut c_void;

    const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
    const GENERIC_READ: DWORD = 0x8000_0000;
    const GENERIC_WRITE: DWORD = 0x4000_0000;
    const FILE_SHARE_READ: DWORD = 0x0000_0001;
    const FILE_SHARE_WRITE: DWORD = 0x0000_0002;
    const FILE_SHARE_DELETE: DWORD = 0x0000_0004;
    const OPEN_EXISTING: DWORD = 3;
    const FILE_READ_ATTRIBUTES: DWORD = 0x0000_0080;
    const FILE_ATTRIBUTE_DIRECTORY: DWORD = 0x0000_0010;
    const FILE_ATTRIBUTE_NORMAL: DWORD = 0x0000_0080;
    const FILE_ATTRIBUTE_REPARSE_POINT: DWORD = 0x0000_0400;
    const FILE_FLAG_BACKUP_SEMANTICS: DWORD = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: DWORD = 0x0020_0000;
    const SECURITY_SQOS_PRESENT: DWORD = 0x0010_0000;
    const SECURITY_IDENTIFICATION: DWORD = 0x0001_0000;
    const TOKEN_QUERY: DWORD = 0x0008;
    const TOKEN_USER_CLASS: i32 = 1;
    const WIN_LOCAL_SYSTEM_SID: i32 = 22;
    const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
    const STILL_ACTIVE: DWORD = 259;

    #[repr(C)]
    struct GUID {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    // FOLDERID_LocalAppData: {F1B32785-6FBA-4FCF-9D55-7B8E7F157091}
    const FOLDERID_LOCAL_APP_DATA: GUID = GUID {
        data1: 0xF1B3_2785,
        data2: 0x6FBA,
        data3: 0x4FCF,
        data4: [0x9D, 0x55, 0x7B, 0x8E, 0x7F, 0x15, 0x70, 0x91],
    };

    #[repr(C)]
    #[derive(Default)]
    struct FILETIME {
        dw_low_date_time: DWORD,
        dw_high_date_time: DWORD,
    }

    #[repr(C)]
    #[derive(Default)]
    struct BY_HANDLE_FILE_INFORMATION {
        dw_file_attributes: DWORD,
        ft_creation_time: FILETIME,
        ft_last_access_time: FILETIME,
        ft_last_write_time: FILETIME,
        dw_volume_serial_number: DWORD,
        n_file_size_high: DWORD,
        n_file_size_low: DWORD,
        n_number_of_links: DWORD,
        n_file_index_high: DWORD,
        n_file_index_low: DWORD,
    }

    #[repr(C)]
    struct SID_AND_ATTRIBUTES {
        sid: PVOID,
        attributes: DWORD,
    }

    #[repr(C)]
    struct TOKEN_USER {
        user: SID_AND_ATTRIBUTES,
    }

    #[repr(C)]
    struct WTS_SESSION_INFOW {
        session_id: DWORD,
        win_station_name: LPWSTR,
        state: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn GetCurrentProcessId() -> DWORD;
        fn CloseHandle(h: HANDLE) -> BOOL;
        fn ProcessIdToSessionId(pid: DWORD, session_id: *mut DWORD) -> BOOL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
        fn OpenProcess(desired_access: DWORD, inherit_handle: BOOL, pid: DWORD) -> HANDLE;
        fn GetExitCodeProcess(process: HANDLE, exit_code: *mut DWORD) -> BOOL;
        // Matches Win32 CreateFileW ABI; windows_session.rs keeps its own private SECURITY_ATTRIBUTES type.
        #[allow(clashing_extern_declarations)]
        fn CreateFileW(
            file_name: LPCWSTR,
            desired_access: DWORD,
            share_mode: DWORD,
            security_attributes: *const c_void,
            creation_disposition: DWORD,
            flags_and_attributes: DWORD,
            template_file: HANDLE,
        ) -> HANDLE;
        fn GetFileInformationByHandle(
            file: HANDLE,
            file_information: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> BOOL;
        fn ReadFile(
            file: HANDLE,
            buffer: LPVOID,
            bytes_to_read: DWORD,
            bytes_read: *mut DWORD,
            overlapped: *mut c_void,
        ) -> BOOL;
        fn WriteFile(
            file: HANDLE,
            buffer: *const c_void,
            bytes_to_write: DWORD,
            bytes_written: *mut DWORD,
            overlapped: *mut c_void,
        ) -> BOOL;
        fn WaitNamedPipeW(named_pipe_name: LPCWSTR, time_out: DWORD) -> BOOL;
        fn PeekNamedPipe(
            named_pipe: HANDLE,
            buffer: LPVOID,
            buffer_size: DWORD,
            bytes_read: *mut DWORD,
            total_bytes_avail: *mut DWORD,
            bytes_left_this_message: *mut DWORD,
        ) -> BOOL;
        fn GetNamedPipeServerProcessId(pipe: HANDLE, server_process_id: *mut DWORD) -> BOOL;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(process: HANDLE, desired_access: DWORD, token: *mut HANDLE) -> BOOL;
        fn GetTokenInformation(
            token: HANDLE,
            info_class: i32,
            info: LPVOID,
            info_len: DWORD,
            return_len: *mut DWORD,
        ) -> BOOL;
        fn IsWellKnownSid(sid: PVOID, well_known_sid_type: i32) -> BOOL;
        fn EqualSid(sid1: PVOID, sid2: PVOID) -> BOOL;
        fn GetLengthSid(sid: PVOID) -> DWORD;
    }

    #[link(name = "wtsapi32")]
    extern "system" {
        fn WTSEnumerateSessionsW(
            server: HANDLE,
            reserved: DWORD,
            version: DWORD,
            session_info: *mut *mut WTS_SESSION_INFOW,
            count: *mut DWORD,
        ) -> BOOL;
        fn WTSFreeMemory(memory: PVOID);
        fn WTSQueryUserToken(session_id: DWORD, token: *mut HANDLE) -> BOOL;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHGetKnownFolderPath(
            rfid: *const GUID,
            flags: DWORD,
            token: HANDLE,
            path: *mut LPWSTR,
        ) -> HRESULT;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(pv: PVOID);
    }

    struct ScopedHandle(HANDLE);
    impl ScopedHandle {
        fn is_valid(&self) -> bool {
            !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE
        }
    }
    impl Drop for ScopedHandle {
        fn drop(&mut self) {
            if self.is_valid() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide_null(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    fn str_to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    fn query_token_user_sid(token: HANDLE) -> Option<Vec<u8>> {
        let mut needed: DWORD = 0;
        unsafe {
            GetTokenInformation(token, TOKEN_USER_CLASS, ptr::null_mut(), 0, &mut needed);
        }
        if needed < std::mem::size_of::<TOKEN_USER>() as DWORD || needed > 4096 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr() as LPVOID,
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return None;
        }
        let tu = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
        if tu.user.sid.is_null() {
            return None;
        }
        let sid_len = unsafe { GetLengthSid(tu.user.sid) } as usize;
        if sid_len == 0 || sid_len > 256 {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(tu.user.sid as *const u8, sid_len) };
        Some(slice.to_vec())
    }

    fn sids_equal(a: &[u8], b: &[u8]) -> bool {
        if a.is_empty() || b.is_empty() {
            return false;
        }
        unsafe { EqualSid(a.as_ptr() as PVOID, b.as_ptr() as PVOID) != 0 }
    }

    fn current_process_session_and_sid() -> Option<(u32, Vec<u8>, bool)> {
        let mut session_id: DWORD = 0;
        if unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id) } == 0 {
            return None;
        }
        let mut raw_token: HANDLE = ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) } == 0 {
            return None;
        }
        let token = ScopedHandle(raw_token);
        if !token.is_valid() {
            return None;
        }
        let sid = query_token_user_sid(token.0)?;
        let is_system =
            unsafe { IsWellKnownSid(sid.as_ptr() as PVOID, WIN_LOCAL_SYSTEM_SID) != 0 };
        Some((session_id, sid, is_system))
    }

    fn query_session_user_token(session_id: u32) -> Option<ScopedHandle> {
        if session_id == 0 || session_id == 0xFFFF_FFFF {
            return None;
        }
        let mut raw_token: HANDLE = ptr::null_mut();
        if unsafe { WTSQueryUserToken(session_id, &mut raw_token) } == 0 {
            return None;
        }
        let handle = ScopedHandle(raw_token);
        handle.is_valid().then_some(handle)
    }

    fn resolve_interactive_session_id(self_session_id: u32) -> Option<u32> {
        if self_session_id > 0 && self_session_id != 0xFFFF_FFFF {
            return Some(self_session_id);
        }
        let mut ptr_info: *mut WTS_SESSION_INFOW = ptr::null_mut();
        let mut count: DWORD = 0;
        let ok = unsafe {
            WTSEnumerateSessionsW(ptr::null_mut(), 0, 1, &mut ptr_info, &mut count)
        };
        if ok == 0 || ptr_info.is_null() {
            return None;
        }
        let mut candidates = Vec::with_capacity(count as usize);
        let slice = unsafe { std::slice::from_raw_parts(ptr_info, count as usize) };
        for entry in slice {
            let sid = entry.session_id;
            let state = WtsSessionState::from_raw(entry.state);
            let has_user_token = query_session_user_token(sid).is_some();
            candidates.push(WtsSessionCandidate {
                session_id: sid,
                state,
                has_user_token,
            });
        }
        unsafe {
            WTSFreeMemory(ptr_info as PVOID);
        }
        let active_console = unsafe { WTSGetActiveConsoleSessionId() };
        match select_console_session_plan(&candidates, active_console) {
            Ok(ConsoleSessionPlan::InteractiveDefault { session_id }) => Some(session_id),
            // Never fall back to Winlogon or run tscon from passive MCP discovery.
            _ => None,
        }
    }

    fn query_user_local_app_data(user_token: HANDLE) -> Option<String> {
        let mut known_path: LPWSTR = ptr::null_mut();
        let hr = unsafe {
            SHGetKnownFolderPath(&FOLDERID_LOCAL_APP_DATA, 0, user_token, &mut known_path)
        };
        let result = if hr >= 0 && !known_path.is_null() {
            let mut len = 0usize;
            unsafe {
                while *known_path.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(known_path, len);
                let s = String::from_utf16_lossy(slice);
                (!s.is_empty()).then_some(s)
            }
        } else {
            None
        };
        if !known_path.is_null() {
            unsafe {
                CoTaskMemFree(known_path as PVOID);
            }
        }
        result
    }

    struct ResolvedContext {
        dir: PathBuf,
        expected_session_id: u32,
        expected_user_sid: Vec<u8>,
    }

    fn resolve_context(configured_override: Option<&Path>) -> Option<ResolvedContext> {
        let env_raw = match resolve_effective_dir_override(configured_override) {
            Some(Some(s)) => Some(s),
            _ => None,
        };
        if env_raw.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return None;
        }
        let (self_session_id, self_sid, is_system) = current_process_session_and_sid()?;
        let (expected_session_id, expected_user_sid, base_local_app_data) = if is_system {
            let interactive_sid = resolve_interactive_session_id(self_session_id)?;
            let user_token = query_session_user_token(interactive_sid)?;
            let user_sid = query_token_user_sid(user_token.0)?;
            let local_app_data = if env_raw.is_some() {
                None
            } else {
                Some(query_user_local_app_data(user_token.0)?)
            };
            (interactive_sid, user_sid, local_app_data)
        } else {
            let local_app_data = if env_raw.is_some() {
                None
            } else {
                std::env::var("LOCALAPPDATA").ok()
            };
            (self_session_id, self_sid, local_app_data)
        };
        let dir = resolve_discovery_dir_from_inputs(
            env_raw.as_deref(),
            base_local_app_data.as_deref(),
            None,
            None,
        )?;
        Some(ResolvedContext {
            dir,
            expected_session_id,
            expected_user_sid,
        })
    }

    fn verify_dir_no_reparse(dir: &Path) -> Result<(), String> {
        let wide = to_wide_null(dir);
        let handle = ScopedHandle(unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        });
        if !handle.is_valid() {
            return Err("discovery_dir_missing".to_string());
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
            return Err("discovery_dir_info_failed".to_string());
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0
            || (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return Err("discovery_dir_invalid_or_reparse".to_string());
        }
        Ok(())
    }

    fn read_descriptor_no_reparse(path: &Path) -> Result<Vec<u8>, String> {
        let wide = to_wide_null(path);
        let handle = ScopedHandle(unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT | FILE_ATTRIBUTE_NORMAL,
                ptr::null_mut(),
            )
        });
        if !handle.is_valid() {
            return Err("descriptor_open_failed".to_string());
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
            return Err("descriptor_info_failed".to_string());
        }
        if (info.dw_file_attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
            != 0
        {
            return Err("descriptor_invalid_or_reparse".to_string());
        }
        if info.n_file_size_high != 0
            || info.n_file_size_low == 0
            || info.n_file_size_low as usize > EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES
        {
            return Err("descriptor_size_invalid".to_string());
        }
        let max_len = info.n_file_size_low as usize + 1;
        let mut buf = vec![0u8; max_len];
        let mut total = 0usize;
        while total < buf.len() {
            let mut read = 0u32;
            let to_read = (buf.len() - total) as DWORD;
            if unsafe {
                ReadFile(
                    handle.0,
                    buf.as_mut_ptr().add(total) as LPVOID,
                    to_read,
                    &mut read,
                    ptr::null_mut(),
                )
            } == 0
            {
                return Err("descriptor_read_failed".to_string());
            }
            if read == 0 {
                break;
            }
            total += read as usize;
        }
        if total == 0 || total > EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES {
            return Err("descriptor_size_invalid".to_string());
        }
        buf.truncate(total);
        Ok(buf)
    }

    pub fn verify_process_identity(
        pid: u32,
        expected_session_id: u32,
        expected_user_sid: &[u8],
    ) -> Result<(), String> {
        if pid == 0 {
            return Err("invalid_pid".to_string());
        }
        let mut target_session_id: DWORD = 0;
        if unsafe { ProcessIdToSessionId(pid, &mut target_session_id) } == 0 {
            return Err("pid_session_query_failed".to_string());
        }
        if target_session_id != expected_session_id {
            return Err("pid_session_mismatch".to_string());
        }
        let proc_handle = ScopedHandle(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        });
        if !proc_handle.is_valid() {
            return Err("pid_open_failed".to_string());
        }
        let mut exit_code: DWORD = 0;
        if unsafe { GetExitCodeProcess(proc_handle.0, &mut exit_code) } == 0
            || exit_code != STILL_ACTIVE
        {
            return Err("pid_not_active".to_string());
        }
        let mut raw_token: HANDLE = ptr::null_mut();
        if unsafe { OpenProcessToken(proc_handle.0, TOKEN_QUERY, &mut raw_token) } == 0 {
            return Err("pid_token_open_failed".to_string());
        }
        let token = ScopedHandle(raw_token);
        if !token.is_valid() {
            return Err("pid_token_invalid".to_string());
        }
        let proc_sid =
            query_token_user_sid(token.0).ok_or_else(|| "pid_sid_query_failed".to_string())?;
        if !sids_equal(&proc_sid, expected_user_sid) {
            return Err("pid_sid_mismatch".to_string());
        }
        Ok(())
    }

    pub fn discover_endpoints(configured_override: Option<&Path>) -> Vec<VerifiedEndpoint> {
        let Some(ctx) = resolve_context(configured_override) else {
            return Vec::new();
        };
        if verify_dir_no_reparse(&ctx.dir).is_err() {
            return Vec::new();
        }
        let Ok(entries) = fs::read_dir(&ctx.dir) else {
            return Vec::new();
        };
        let mut paths = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("json"))
            {
                paths.push(p);
            }
        }
        paths.sort();

        let mut seen = HashSet::new();
        let mut found = Vec::new();
        for path in paths {
            if found.len() >= EXTERNAL_MCP_MAX_SOURCES {
                break;
            }
            let Ok(bytes) = read_descriptor_no_reparse(&path) else {
                continue;
            };
            let Ok(desc) = parse_descriptor(&bytes) else {
                continue;
            };
            if seen.contains(&desc.source_id) {
                continue;
            }
            if verify_process_identity(
                desc.pid,
                ctx.expected_session_id,
                &ctx.expected_user_sid,
            )
            .is_err()
            {
                continue;
            }
            seen.insert(desc.source_id.clone());
            found.push(VerifiedEndpoint {
                dir: ctx.dir.clone(),
                descriptor: desc,
                expected_session_id: ctx.expected_session_id,
                expected_user_sid: ctx.expected_user_sid.clone(),
            });
        }
        found
    }

    fn send_ndjson_rpc_blocking(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        timeout_ms: u64,
        auth_rx: &watch::Receiver<bool>,
        cancel_rx: &watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        verify_dir_no_reparse(&endpoint.dir)?;
        verify_process_identity(
            endpoint.descriptor.pid,
            endpoint.expected_session_id,
            &endpoint.expected_user_sid,
        )?;
        let pipe_name = derive_pipe_name(&endpoint.descriptor.source_id)
            .ok_or_else(|| "invalid_source_id".to_string())?;
        let wide_pipe = str_to_wide_null(&pipe_name);
        let start = std::time::Instant::now();
        let deadline = start + Duration::from_millis(timeout_ms);
        let connect_deadline =
            (start + Duration::from_millis(EXTERNAL_MCP_CONNECT_TIMEOUT_MS)).min(deadline);

        let is_cancelled = || -> Option<&'static str> {
            if !*auth_rx.borrow() {
                return Some("auth_revoked");
            }
            if *cancel_rx.borrow() != initial_cancel_gen {
                return Some("cancelled");
            }
            None
        };

        let pipe = loop {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            let handle = ScopedHandle(unsafe {
                CreateFileW(
                    wide_pipe.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    ptr::null(),
                    OPEN_EXISTING,
                    SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    ptr::null_mut(),
                )
            });
            if handle.is_valid() {
                break handle;
            }
            let now = std::time::Instant::now();
            if now >= connect_deadline {
                return Err("connect_failed".to_string());
            }
            let wait_ms = connect_deadline
                .duration_since(now)
                .as_millis()
                .clamp(1, 200) as DWORD;
            let _ = unsafe { WaitNamedPipeW(wide_pipe.as_ptr(), wait_ms) };
            std::thread::sleep(Duration::from_millis(15));
        };

        // Verify the connected Named Pipe server PID matches the verified descriptor PID
        // and re-check its session + SID BEFORE writing a single request byte.
        let mut server_pid: DWORD = 0;
        if unsafe { GetNamedPipeServerProcessId(pipe.0, &mut server_pid) } == 0
            || server_pid != endpoint.descriptor.pid
        {
            return Err("pipe_server_pid_mismatch".to_string());
        }
        verify_process_identity(
            server_pid,
            endpoint.expected_session_id,
            &endpoint.expected_user_sid,
        )?;
        if let Some(reason) = is_cancelled() {
            return Err(reason.to_string());
        }

        // Write bounded NDJSON line.
        let mut written_total = 0usize;
        while written_total < request_bytes.len() {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("timeout".to_string());
            }
            let mut written: DWORD = 0;
            let remaining = (request_bytes.len() - written_total) as DWORD;
            if unsafe {
                WriteFile(
                    pipe.0,
                    request_bytes.as_ptr().add(written_total) as *const c_void,
                    remaining,
                    &mut written,
                    ptr::null_mut(),
                )
            } == 0
                || written == 0
            {
                return Err("write_failed".to_string());
            }
            written_total += written as usize;
        }

        // Read bounded NDJSON reply line using PeekNamedPipe so timeout/cancel never hangs.
        let mut resp = Vec::with_capacity(1024);
        let mut chunk = [0u8; 8192];
        loop {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("timeout".to_string());
            }
            let mut avail: DWORD = 0;
            if unsafe {
                PeekNamedPipe(
                    pipe.0,
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    &mut avail,
                    ptr::null_mut(),
                )
            } == 0
            {
                if resp.is_empty() {
                    return Err("read_failed".to_string());
                }
                return Ok(resp);
            }
            if avail == 0 {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            let to_read = (avail as usize).min(chunk.len()) as DWORD;
            let mut n: DWORD = 0;
            if unsafe {
                ReadFile(
                    pipe.0,
                    chunk.as_mut_ptr() as LPVOID,
                    to_read,
                    &mut n,
                    ptr::null_mut(),
                )
            } == 0
                || n == 0
            {
                if resp.is_empty() {
                    return Err("read_failed".to_string());
                }
                return Ok(resp);
            }
            let n = n as usize;
            if let Some(pos) = chunk[..n].iter().position(|&b| b == b'\n') {
                if resp.len() + pos > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
                    return Err("response_too_large".to_string());
                }
                resp.extend_from_slice(&chunk[..pos]);
                return Ok(resp);
            }
            if resp.len() + n > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
                return Err("response_too_large".to_string());
            }
            resp.extend_from_slice(&chunk[..n]);
        }
    }

    pub async fn send_ndjson_rpc(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        timeout_ms: u64,
        auth_rx: &mut watch::Receiver<bool>,
        cancel_rx: &mut watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        let ep = endpoint.clone();
        let req = request_bytes.to_vec();
        let auth = auth_rx.clone();
        let cancel = cancel_rx.clone();
        tokio::task::spawn_blocking(move || {
            send_ndjson_rpc_blocking(&ep, &req, timeout_ms, &auth, &cancel, initial_cancel_gen)
        })
        .await
        .map_err(|_| "ipc_task_failed".to_string())?
    }
}

async fn discover_endpoints_async(configured_override: Option<PathBuf>) -> Vec<VerifiedEndpoint> {
    tokio::task::spawn_blocking(move || {
        #[cfg(unix)]
        {
            unix_impl::discover_endpoints(configured_override.as_deref())
        }
        #[cfg(windows)]
        {
            windows_impl::discover_endpoints(configured_override.as_deref())
        }
    })
    .await
    .unwrap_or_default()
}

async fn send_ndjson_rpc(
    endpoint: &VerifiedEndpoint,
    request_bytes: &[u8],
    timeout_ms: u64,
    auth_rx: &mut watch::Receiver<bool>,
    cancel_rx: &mut watch::Receiver<u64>,
    initial_cancel_gen: u64,
) -> Result<Vec<u8>, String> {
    #[cfg(unix)]
    {
        unix_impl::send_ndjson_rpc(
            endpoint,
            request_bytes,
            timeout_ms,
            auth_rx,
            cancel_rx,
            initial_cancel_gen,
        )
        .await
    }
    #[cfg(windows)]
    {
        windows_impl::send_ndjson_rpc(
            endpoint,
            request_bytes,
            timeout_ms,
            auth_rx,
            cancel_rx,
            initial_cancel_gen,
        )
        .await
    }
}

// ---------------------------------------------------------------------------
// ExternalMcpManager
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ManagerState {
    sources: HashMap<String, CachedSource>,
    last_digest: Option<String>,
    last_emitted_non_empty: bool,
}

/// Manages discovery, catalog refresh/emission, and bounded async invocation
/// for local External MCP providers on one controlled node.
pub struct ExternalMcpManager {
    dir_override: Option<PathBuf>,
    state: Arc<RwLock<ManagerState>>,
    in_flight: Arc<Semaphore>,
    cancel_tx: watch::Sender<u64>,
    watcher: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Default for ExternalMcpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ExternalMcpManager {
    pub fn new() -> Self {
        Self::with_dir_override(None)
    }

    pub fn with_dir_override(dir_override: Option<PathBuf>) -> Self {
        let (cancel_tx, _cancel_rx) = watch::channel(0u64);
        Self {
            dir_override,
            state: Arc::new(RwLock::new(ManagerState::default())),
            in_flight: Arc::new(Semaphore::new(EXTERNAL_MCP_MAX_CONCURRENT_INVOKES)),
            cancel_tx,
            watcher: Mutex::new(None),
        }
    }

    /// Start (or restart) the background discovery/catalog watcher on WS authentication.
    pub async fn on_authenticated(
        self: &Arc<Self>,
        out_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        self.stop_watcher().await;
        {
            let mut st = self.state.write().await;
            st.last_digest = None;
            st.last_emitted_non_empty = false;
        }
        let mgr = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(EXTERNAL_MCP_REFRESH_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    changed = auth_rx.changed() => {
                        if changed.is_err() || !*auth_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        if !*auth_rx.borrow() || *shutdown_rx.borrow() {
                            break;
                        }
                        let _ = mgr.refresh_and_emit(&out_tx, &auth_rx).await;
                    }
                }
            }
        });
        *self.watcher.lock().await = Some(handle);
    }

    async fn stop_watcher(&self) {
        if let Some(handle) = self.watcher.lock().await.take() {
            handle.abort();
            let _ = handle.await;
        }
    }

    /// Cancel the catalog watcher and all in-flight invocations.
    pub async fn cancel_all(&self) {
        self.stop_watcher().await;
        let next = self.cancel_tx.borrow().wrapping_add(1);
        let _ = self.cancel_tx.send(next);
    }

    /// Discover local providers, query `tools/list`, update cache, and emit
    /// `external_mcp.catalog` if needed. Returns the emitted frame if one was sent.
    pub async fn refresh_and_emit(
        &self,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> Option<Value> {
        if !*auth_rx.borrow() {
            return None;
        }
        let endpoints = discover_endpoints_async(self.dir_override.clone()).await;
        let mut cancel_rx = self.cancel_tx.subscribe();
        let cancel_gen = *cancel_rx.borrow();
        let mut auth_local = auth_rx.clone();

        let mut catalogs = Vec::new();
        let mut endpoint_by_id: HashMap<String, VerifiedEndpoint> = HashMap::new();
        let mut remaining_budget = EXTERNAL_MCP_MAX_TOOLS_PER_NODE;

        for ep in endpoints {
            if !*auth_rx.borrow() || *cancel_rx.borrow() != cancel_gen {
                return None;
            }
            if remaining_budget == 0 {
                break;
            }
            let req_id = Uuid::new_v4().to_string();
            let req_payload = json!({
                "version": EXTERNAL_MCP_PROTOCOL_VERSION,
                "id": req_id,
                "method": "tools/list",
            });
            let Ok(req_bytes) = encode_ndjson_request(&req_payload) else {
                continue;
            };
            let Ok(reply_bytes) = send_ndjson_rpc(
                &ep,
                &req_bytes,
                EXTERNAL_MCP_LIST_TIMEOUT_MS,
                &mut auth_local,
                &mut cancel_rx,
                cancel_gen,
            )
            .await
            else {
                continue;
            };
            let Ok(catalog) = parse_tools_list_response(
                &reply_bytes,
                &req_id,
                &ep.descriptor,
                remaining_budget,
            ) else {
                continue;
            };
            remaining_budget = remaining_budget.saturating_sub(catalog.tools.len());
            endpoint_by_id.insert(catalog.source_id.clone(), ep);
            catalogs.push(catalog);
        }

        let bounded_catalogs = enforce_catalog_limits(catalogs);
        let digest = compute_catalog_digest(&bounded_catalogs);
        let is_non_empty = !bounded_catalogs.is_empty();

        let mut next_sources = HashMap::with_capacity(bounded_catalogs.len());
        for cat in &bounded_catalogs {
            if let Some(ep) = endpoint_by_id.get(&cat.source_id) {
                let tool_names = cat.tools.iter().map(|t| t.name.clone()).collect();
                next_sources.insert(
                    cat.source_id.clone(),
                    CachedSource {
                        endpoint: ep.clone(),
                        tool_names,
                    },
                );
            }
        }

        let should_emit = {
            let mut st = self.state.write().await;
            st.sources = next_sources;
            match st.last_digest.as_deref() {
                None => {
                    st.last_digest = Some(digest);
                    st.last_emitted_non_empty = is_non_empty;
                    is_non_empty
                }
                Some(prev) if prev != digest => {
                    let emit = is_non_empty || st.last_emitted_non_empty;
                    st.last_digest = Some(digest);
                    st.last_emitted_non_empty = is_non_empty;
                    emit
                }
                Some(_) => false,
            }
        };

        if should_emit && *auth_rx.borrow() {
            let msg = build_catalog_message(&bounded_catalogs);
            let _ = out_tx.send(msg.clone());
            return Some(msg);
        }
        None
    }

    /// Handle an authenticated inbound `external_mcp.invoke` command without blocking
    /// the WebSocket control loop.
    pub async fn dispatch(
        self: &Arc<Self>,
        payload: Value,
        out_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
    ) {
        let req = match parse_invoke_request(&payload) {
            Ok(Some(r)) => r,
            Ok(None) => return,
            Err((corr_id, code, msg)) => {
                if *auth_rx.borrow() {
                    let _ = out_tx.send(build_error_result(&corr_id, &code, &msg));
                }
                return;
            }
        };

        let permit = match Arc::clone(&self.in_flight).try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                if *auth_rx.borrow() {
                    let _ = out_tx.send(build_error_result(
                        &req.correlation_id,
                        "concurrency_limit",
                        "Too many concurrent external MCP calls",
                    ));
                }
                return;
            }
        };

        let state = Arc::clone(&self.state);
        let mut cancel_rx = self.cancel_tx.subscribe();
        let cancel_gen = *cancel_rx.borrow();
        let dir_override = self.dir_override.clone();

        tokio::spawn(async move {
            let _permit = permit;
            let reply = Self::execute_invoke(
                state,
                dir_override,
                req,
                &mut auth_rx,
                &mut cancel_rx,
                cancel_gen,
            )
            .await;
            if let Some(frame) = reply {
                if *auth_rx.borrow() && *cancel_rx.borrow() == cancel_gen {
                    let _ = out_tx.send(frame);
                }
            }
        });
    }

    async fn execute_invoke(
        state: Arc<RwLock<ManagerState>>,
        dir_override: Option<PathBuf>,
        req: ExternalMcpInvokeRequest,
        auth_rx: &mut watch::Receiver<bool>,
        cancel_rx: &mut watch::Receiver<u64>,
        cancel_gen: u64,
    ) -> Option<Value> {
        let cached = {
            let st = state.read().await;
            st.sources.get(&req.source_id).cloned()
        };
        let Some(cached) = cached else {
            return Some(build_error_result(
                &req.correlation_id,
                "unknown_source",
                "Requested external MCP source is not available",
            ));
        };
        if !cached.tool_names.contains(&req.tool_name) {
            return Some(build_error_result(
                &req.correlation_id,
                "unknown_tool",
                "Requested tool is not exposed by this external MCP source",
            ));
        }

        // Re-verify descriptor/PID still matches the cached source before sending bytes.
        let live_endpoints = discover_endpoints_async(dir_override).await;
        let Some(live_ep) = live_endpoints
            .into_iter()
            .find(|ep| {
                ep.descriptor.source_id == cached.endpoint.descriptor.source_id
                    && ep.descriptor.pid == cached.endpoint.descriptor.pid
            })
        else {
            return Some(build_error_result(
                &req.correlation_id,
                "source_unavailable",
                "External MCP source process is no longer available",
            ));
        };

        let rpc_id = Uuid::new_v4().to_string();
        let rpc_payload = json!({
            "version": EXTERNAL_MCP_PROTOCOL_VERSION,
            "id": rpc_id,
            "method": "tools/call",
            "params": {
                "toolName": req.tool_name,
                "arguments": Value::Object(req.arguments),
                "timeoutMs": req.timeout_ms,
            },
        });
        let req_bytes = match encode_ndjson_request(&rpc_payload) {
            Ok(b) => b,
            Err(code) => {
                return Some(build_error_result(
                    &req.correlation_id,
                    &code,
                    "External MCP request payload rejected",
                ));
            }
        };

        let resp_bytes = match send_ndjson_rpc(
            &live_ep,
            &req_bytes,
            req.timeout_ms,
            auth_rx,
            cancel_rx,
            cancel_gen,
        )
        .await
        {
            Ok(b) => b,
            Err(code) if code == "auth_revoked" || code == "cancelled" => return None,
            Err(code) => {
                let message = match code.as_str() {
                    "timeout" => "External MCP tool call timed out",
                    "response_too_large" => "External MCP response exceeded size limit",
                    "peer_pid_mismatch" | "pipe_server_pid_mismatch" | "peer_uid_mismatch" => {
                        "External MCP peer identity verification failed"
                    }
                    _ => "External MCP transport error",
                };
                return Some(build_error_result(&req.correlation_id, &code, message));
            }
        };

        match sanitize_and_validate_call_result(&resp_bytes, &rpc_id) {
            Ok(ExternalMcpCallOutcome::Success {
                content,
                structured_content,
                is_error,
            }) => Some(build_success_result(
                &req.correlation_id,
                content,
                structured_content,
                is_error,
            )),
            Ok(ExternalMcpCallOutcome::Error { code, message }) => {
                Some(build_error_result(&req.correlation_id, &code, &message))
            }
            Err(code) => Some(build_error_result(
                &req.correlation_id,
                &code,
                "External MCP provider returned an invalid response",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_descriptor() -> ExternalMcpDescriptor {
        ExternalMcpDescriptor {
            version: 1,
            source_id: "sample-source".to_string(),
            pid: 4242,
            group_id: "sample_group".to_string(),
            group_summary: "Sample tools".to_string(),
            group_aliases: vec!["sample".to_string()],
        }
    }

    #[test]
    fn validates_ids_and_derives_safe_ipc_names() {
        assert!(is_valid_source_id("abc_123-xyz"));
        assert!(!is_valid_source_id(""));
        assert!(!is_valid_source_id("Upper"));
        assert!(!is_valid_source_id("../escape"));
        assert!(!is_valid_source_id("has space"));
        assert!(!is_valid_source_id(&"a".repeat(49)));

        assert!(is_valid_group_id("grp_1-2"));
        assert!(!is_valid_group_id("GRP"));

        assert!(is_valid_tool_name("ab"));
        assert!(is_valid_tool_name("list_items_2"));
        assert!(!is_valid_tool_name("a"));
        assert!(!is_valid_tool_name("1tool"));
        assert!(!is_valid_tool_name("BadTool"));
        assert!(!is_valid_tool_name("bad-tool"));
        assert!(!is_valid_tool_name(&format!("a{}", "b".repeat(64))));

        assert_eq!(
            derive_pipe_name("sample-1").as_deref(),
            Some(r"\\.\pipe\imcodes-ext-mcp-sample-1")
        );
        assert_eq!(derive_pipe_name("../evil"), None);
        assert_eq!(
            derive_unix_socket_path(Path::new("/tmp/ext"), "sample-1"),
            Some(PathBuf::from("/tmp/ext/sample-1.sock"))
        );
        assert_eq!(derive_unix_socket_path(Path::new("/tmp/ext"), "Bad"), None);
    }

    #[test]
    fn resolves_discovery_dir_and_disables_on_empty_override() {
        assert_eq!(
            resolve_discovery_dir_from_inputs(Some(""), Some(r"C:\L"), Some("/xdg"), Some("/h")),
            None
        );
        assert_eq!(
            resolve_discovery_dir_from_inputs(Some("   "), Some(r"C:\L"), Some("/xdg"), Some("/h")),
            None
        );
        assert_eq!(
            resolve_discovery_dir_from_inputs(
                Some("/custom/ext"),
                Some(r"C:\L"),
                Some("/xdg"),
                Some("/h")
            ),
            Some(PathBuf::from("/custom/ext"))
        );
        #[cfg(not(windows))]
        {
            assert_eq!(
                resolve_discovery_dir_from_inputs(None, None, Some("/xdg"), Some("/h")),
                Some(PathBuf::from("/xdg/imcodes/external-mcp"))
            );
            assert_eq!(
                resolve_discovery_dir_from_inputs(None, None, None, Some("/h")),
                Some(PathBuf::from("/h/.local/share/imcodes/external-mcp"))
            );
        }
        #[cfg(windows)]
        {
            assert_eq!(
                resolve_discovery_dir_from_inputs(None, Some(r"C:\Users\u\AppData\Local"), None, None),
                Some(PathBuf::from(r"C:\Users\u\AppData\Local\imcodes\external-mcp"))
            );
        }
    }

    #[test]
    fn parses_descriptor_strictly_and_rejects_unknown_keys_and_bounds() {
        let valid = json!({
            "version": 1,
            "sourceId": "sample-1",
            "pid": 1234,
            "groupId": "sample_group",
            "groupSummary": "Sample\tprovider\n",
            "groupAliases": ["alias-one", "alias-one", "alias-two"],
        });
        let desc = parse_descriptor(valid.to_string().as_bytes()).unwrap();
        assert_eq!(desc.source_id, "sample-1");
        assert_eq!(desc.pid, 1234);
        assert_eq!(desc.group_summary, "Sample provider");
        assert_eq!(desc.group_aliases, vec!["alias-one", "alias-two"]);

        // Reject pipe/socket path fields in JSON
        let with_pipe = json!({
            "version": 1,
            "sourceId": "sample-1",
            "pid": 1234,
            "groupId": "sample_group",
            "groupSummary": "Sample",
            "pipeName": r"\\.\pipe\attacker",
        });
        assert!(parse_descriptor(with_pipe.to_string().as_bytes()).is_err());

        // Reject version != 1, pid == 0, oversized descriptor, too many aliases
        let bad_ver = json!({
            "version": 2, "sourceId": "s", "pid": 1, "groupId": "g", "groupSummary": "S"
        });
        assert!(parse_descriptor(bad_ver.to_string().as_bytes()).is_err());
        let bad_pid = json!({
            "version": 1, "sourceId": "s", "pid": 0, "groupId": "g", "groupSummary": "S"
        });
        assert!(parse_descriptor(bad_pid.to_string().as_bytes()).is_err());
        let too_many_aliases = json!({
            "version": 1, "sourceId": "s", "pid": 1, "groupId": "g", "groupSummary": "S",
            "groupAliases": ["a1","a2","a3","a4","a5","a6","a7","a8","a9"]
        });
        assert!(parse_descriptor(too_many_aliases.to_string().as_bytes()).is_err());
        assert!(parse_descriptor(&vec![b' '; EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES + 1]).is_err());
    }

    #[test]
    fn validates_tools_list_access_class_default_and_caps() {
        let desc = sample_descriptor();
        let resp = json!({
            "version": 1,
            "id": "req-1",
            "ok": true,
            "result": {
                "group": { "id": "sample_group", "summary": "Updated summary", "aliases": ["a1"] },
                "tools": [
                    {
                        "name": "write_item",
                        "description": "Writes an item",
                        "inputSchema": { "type": "object", "properties": {} }
                    },
                    {
                        "name": "read_item",
                        "description": "Reads an item",
                        "inputSchema": { "type": "object" },
                        "accessClass": "view"
                    }
                ]
            }
        });
        let cat = parse_tools_list_response(resp.to_string().as_bytes(), "req-1", &desc, 128).unwrap();
        assert_eq!(cat.group_summary, "Updated summary");
        assert_eq!(cat.tools.len(), 2);
        // Sorted deterministically by name
        assert_eq!(cat.tools[0].name, "read_item");
        assert_eq!(cat.tools[0].access_class, "view");
        assert_eq!(cat.tools[1].name, "write_item");
        assert_eq!(cat.tools[1].access_class, "execute");

        // Reject invalid accessClass, duplicate tool, over node budget, ID mismatch
        assert!(parse_tools_list_response(resp.to_string().as_bytes(), "wrong", &desc, 128).is_err());
        assert!(parse_tools_list_response(resp.to_string().as_bytes(), "req-1", &desc, 1).is_err());

        let bad_access = json!({
            "version": 1, "id": "req-2", "ok": true,
            "result": { "tools": [{ "name": "do_it", "description": "d", "inputSchema": {}, "accessClass": "admin" }] }
        });
        assert!(parse_tools_list_response(bad_access.to_string().as_bytes(), "req-2", &desc, 128).is_err());

        // Enforce 4-source cap & 128-tool cap
        let mk_source = |idx: usize, count: usize| ExternalMcpSourceCatalog {
            source_id: format!("src-{idx}"),
            group_id: "grp".to_string(),
            group_summary: "Group".to_string(),
            group_aliases: vec![],
            tools: (0..count)
                .map(|i| ExternalMcpToolDef {
                    name: format!("tool_{i:02}"),
                    description: "desc".to_string(),
                    input_schema: Map::new(),
                    access_class: "view".to_string(),
                })
                .collect(),
        };
        let limited = enforce_catalog_limits(vec![
            mk_source(0, 60),
            mk_source(1, 60),
            mk_source(2, 10), // exceeds 128 -> skipped
            mk_source(3, 8),  // fits (128)
            mk_source(4, 1),  // exceeds 128
        ]);
        assert_eq!(
            limited.iter().map(|s| s.source_id.as_str()).collect::<Vec<_>>(),
            vec!["src-0", "src-1", "src-3"]
        );
        let limited_sources = enforce_catalog_limits((0..6).map(|i| mk_source(i, 1)).collect());
        assert_eq!(limited_sources.len(), EXTERNAL_MCP_MAX_SOURCES);
    }

    #[test]
    fn validates_call_results_content_blocks_and_clamps_timeout() {
        assert_eq!(clamp_timeout_ms(None), 30_000);
        assert_eq!(clamp_timeout_ms(Some(10)), 1_000);
        assert_eq!(clamp_timeout_ms(Some(999_999)), 120_000);

        let img_b64 = BASE64_STANDARD.encode(b"\x89PNG\r\n\x1a\n");
        let ok_resp = json!({
            "version": 1,
            "id": "call-1",
            "ok": true,
            "result": {
                "content": [
                    { "type": "text", "text": "hello" },
                    { "type": "image", "data": img_b64, "mimeType": "image/png" }
                ],
                "structuredContent": { "count": 2 },
                "isError": false
            }
        });
        match sanitize_and_validate_call_result(ok_resp.to_string().as_bytes(), "call-1").unwrap() {
            ExternalMcpCallOutcome::Success {
                content,
                structured_content,
                is_error,
            } => {
                assert_eq!(content.len(), 2);
                assert_eq!(structured_content.unwrap()["count"], 2);
                assert!(!is_error);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }

        // Invalid base64, invalid mime, unsupported block type, >32 blocks
        let bad_b64 = json!({
            "version": 1, "id": "c", "ok": true,
            "result": { "content": [{ "type": "image", "data": "!!!not-base64!!!", "mimeType": "image/png" }] }
        });
        assert!(sanitize_and_validate_call_result(bad_b64.to_string().as_bytes(), "c").is_err());

        let bad_mime = json!({
            "version": 1, "id": "c", "ok": true,
            "result": { "content": [{ "type": "image", "data": img_b64, "mimeType": "text/html" }] }
        });
        assert!(sanitize_and_validate_call_result(bad_mime.to_string().as_bytes(), "c").is_err());

        let bad_type = json!({
            "version": 1, "id": "c", "ok": true,
            "result": { "content": [{ "type": "resource", "uri": "file:///etc/passwd" }] }
        });
        assert!(sanitize_and_validate_call_result(bad_type.to_string().as_bytes(), "c").is_err());

        let too_many = json!({
            "version": 1, "id": "c", "ok": true,
            "result": { "content": vec![json!({ "type": "text", "text": "x" }); EXTERNAL_MCP_MAX_CONTENT_BLOCKS + 1] }
        });
        assert!(sanitize_and_validate_call_result(too_many.to_string().as_bytes(), "c").is_err());

        let err_resp = json!({
            "version": 1, "id": "call-e", "ok": false,
            "error": { "code": "bad input!", "message": "failed\nline2" }
        });
        match sanitize_and_validate_call_result(err_resp.to_string().as_bytes(), "call-e").unwrap() {
            ExternalMcpCallOutcome::Error { code, message } => {
                assert_eq!(code, "badinput");
                assert_eq!(message, "failed line2");
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    #[cfg(unix)]
    mod unix_integration_tests {
        use super::*;
        use std::os::unix::fs::symlink;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        struct MockProvider {
            dir: PathBuf,
            descriptor_path: PathBuf,
            sock_path: PathBuf,
            task: tokio::task::JoinHandle<()>,
        }

        impl MockProvider {
            async fn start(
                dir: &Path,
                source_id: &str,
                delay_call_ms: u64,
            ) -> Self {
                let sock_path = derive_unix_socket_path(dir, source_id).unwrap();
                let _ = std::fs::remove_file(&sock_path);
                let listener = UnixListener::bind(&sock_path).unwrap();
                let sid = source_id.to_string();
                let task = tokio::spawn(async move {
                    loop {
                        let Ok((stream, _)) = listener.accept().await else {
                            break;
                        };
                        let sid = sid.clone();
                        tokio::spawn(async move {
                            let (read_half, mut write_half) = stream.into_split();
                            let mut reader = BufReader::new(read_half);
                            let mut line = String::new();
                            if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                                return;
                            }
                            let Ok(req) = serde_json::from_str::<Value>(&line) else {
                                return;
                            };
                            let id = req["id"].as_str().unwrap_or("").to_string();
                            let method = req["method"].as_str().unwrap_or("");
                            let resp = match method {
                                "tools/list" => json!({
                                    "version": 1,
                                    "id": id,
                                    "ok": true,
                                    "result": {
                                        "group": {
                                            "id": "demo_tools",
                                            "summary": "Demo provider",
                                            "aliases": ["demo"]
                                        },
                                        "tools": [
                                            {
                                                "name": "echo_data",
                                                "description": "Echo text and sample image",
                                                "inputSchema": {
                                                    "type": "object",
                                                    "properties": { "msg": { "type": "string" } }
                                                },
                                                "accessClass": "view"
                                            },
                                            {
                                                "name": "slow_op",
                                                "description": "Sleeps before responding",
                                                "inputSchema": { "type": "object" }
                                            },
                                            {
                                                "name": "huge_reply",
                                                "description": "Returns oversized reply",
                                                "inputSchema": { "type": "object" }
                                            }
                                        ]
                                    }
                                }),
                                "tools/call" => {
                                    let tool = req["params"]["toolName"].as_str().unwrap_or("");
                                    if tool == "slow_op" {
                                        tokio::time::sleep(Duration::from_millis(delay_call_ms)).await;
                                        json!({
                                            "version": 1, "id": id, "ok": true,
                                            "result": { "content": [{ "type": "text", "text": "done" }] }
                                        })
                                    } else if tool == "huge_reply" {
                                        let big = "a".repeat(EXTERNAL_MCP_MAX_RESPONSE_BYTES + 1024);
                                        json!({
                                            "version": 1, "id": id, "ok": true,
                                            "result": { "content": [{ "type": "text", "text": big }] }
                                        })
                                    } else {
                                        let msg = req["params"]["arguments"]["msg"]
                                            .as_str()
                                            .unwrap_or("default");
                                        let img = BASE64_STANDARD.encode(b"\x89PNG\r\n\x1a\nfake");
                                        json!({
                                            "version": 1,
                                            "id": id,
                                            "ok": true,
                                            "result": {
                                                "content": [
                                                    { "type": "text", "text": format!("{sid}:{msg}") },
                                                    { "type": "image", "data": img, "mimeType": "image/png" }
                                                ],
                                                "structuredContent": { "echo": msg },
                                                "isError": false
                                            }
                                        })
                                    }
                                }
                                _ => json!({
                                    "version": 1, "id": id, "ok": false,
                                    "error": { "code": "unknown_method", "message": "unsupported" }
                                }),
                            };
                            let mut bytes = serde_json::to_vec(&resp).unwrap();
                            bytes.push(b'\n');
                            let _ = write_half.write_all(&bytes).await;
                            let _ = write_half.flush().await;
                        });
                    }
                });

                let descriptor_path = dir.join(format!("{source_id}.json"));
                let descriptor = json!({
                    "version": 1,
                    "sourceId": source_id,
                    "pid": std::process::id(),
                    "groupId": "demo_tools",
                    "groupSummary": "Demo provider",
                    "groupAliases": ["demo"],
                });
                std::fs::write(&descriptor_path, serde_json::to_vec(&descriptor).unwrap()).unwrap();
                Self {
                    dir: dir.to_path_buf(),
                    descriptor_path,
                    sock_path,
                    task,
                }
            }

            fn stop(self) {
                self.task.abort();
                let _ = std::fs::remove_file(&self.descriptor_path);
                let _ = std::fs::remove_file(&self.sock_path);
            }
        }

        fn temp_dir(prefix: &str) -> PathBuf {
            let p = std::env::temp_dir().join(format!("{prefix}_{}", Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            p
        }

        #[tokio::test]
        async fn end_to_end_discovery_catalog_invoke_timeout_oversized_and_clear() {
            let dir = temp_dir("imcodes_ext_mcp_e2e");
            let provider = MockProvider::start(&dir, "mock-prov-1", 2_500).await;
            let mgr = Arc::new(ExternalMcpManager::with_dir_override(Some(dir.clone())));
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let (auth_tx, auth_rx) = watch::channel(true);

            // 1. Initial discovery emits catalog; repeat unchanged emits nothing
            let emitted = mgr.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            assert_eq!(emitted["type"], EXTERNAL_MCP_CATALOG_MSG);
            assert_eq!(emitted["sources"].as_array().unwrap().len(), 1);
            assert_eq!(emitted["sources"][0]["sourceId"], "mock-prov-1");
            assert!(mgr.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            // 2. Round-trip text + base64 image call
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-ok",
                    "sourceId": "mock-prov-1",
                    "toolName": "echo_data",
                    "arguments": { "msg": "ping" },
                    "timeoutMs": 5000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let _cat = out_rx.recv().await.unwrap();
            let res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(res["type"], EXTERNAL_MCP_RESULT_MSG);
            assert_eq!(res["correlationId"], "corr-ok");
            assert_eq!(res["ok"], true, "{res}");
            assert_eq!(res["content"][0]["text"], "mock-prov-1:ping");
            assert_eq!(res["content"][1]["type"], "image");
            assert_eq!(res["content"][1]["mimeType"], "image/png");
            assert_eq!(res["structuredContent"]["echo"], "ping");

            // 3. Unknown sourceId / toolName rejected cleanly
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-bad-src",
                    "sourceId": "missing-src",
                    "toolName": "echo_data",
                    "arguments": {},
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let bad_src = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(bad_src["ok"], false);
            assert_eq!(bad_src["error"]["code"], "unknown_source");

            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-bad-tool",
                    "sourceId": "mock-prov-1",
                    "toolName": "no_such_tool",
                    "arguments": {},
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let bad_tool = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(bad_tool["ok"], false);
            assert_eq!(bad_tool["error"]["code"], "unknown_tool");

            // 4. Oversized provider reply rejected cleanly
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-huge",
                    "sourceId": "mock-prov-1",
                    "toolName": "huge_reply",
                    "arguments": {},
                    "timeoutMs": 5000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let huge_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(huge_res["ok"], false);
            assert_eq!(huge_res["error"]["code"], "response_too_large");

            // 5. Timeout enforced (minimum 1000ms vs 2500ms slow_op)
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-timeout",
                    "sourceId": "mock-prov-1",
                    "toolName": "slow_op",
                    "arguments": {},
                    "timeoutMs": 1000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let timeout_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(timeout_res["ok"], false);
            assert_eq!(timeout_res["error"]["code"], "timeout");

            // 6. Auth revocation cancels in-flight call and suppresses reply
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "correlationId": "corr-revoked",
                    "sourceId": "mock-prov-1",
                    "toolName": "slow_op",
                    "arguments": {},
                    "timeoutMs": 5000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = auth_tx.send(false);
            mgr.cancel_all().await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(out_rx.try_recv().is_err(), "revoked call must emit no result");

            // 7. Re-auth and provider exit emits cleared sources: []
            let _ = auth_tx.send(true);
            provider.stop();
            let cleared = mgr.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            assert_eq!(cleared["type"], EXTERNAL_MCP_CATALOG_MSG);
            assert_eq!(cleared["sources"].as_array().unwrap().len(), 0);
            // Subsequent empty refresh emits nothing
            assert!(mgr.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn rejects_symlinks_and_empty_override_emits_no_catalog() {
            let real_dir = temp_dir("imcodes_ext_mcp_real");
            let sym_dir_parent = temp_dir("imcodes_ext_mcp_sym_parent");
            let sym_dir = sym_dir_parent.join("link");
            symlink(&real_dir, &sym_dir).unwrap();

            let provider = MockProvider::start(&real_dir, "sym-prov", 10).await;
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);

            // Symlinked directory rejected
            let mgr_sym_dir = ExternalMcpManager::with_dir_override(Some(sym_dir));
            assert!(mgr_sym_dir.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            // Symlinked descriptor rejected
            let other_dir = temp_dir("imcodes_ext_mcp_other");
            symlink(&provider.descriptor_path, other_dir.join("sym-prov.json")).unwrap();
            symlink(&provider.sock_path, other_dir.join("sym-prov.sock")).unwrap();
            let mgr_sym_file = ExternalMcpManager::with_dir_override(Some(other_dir.clone()));
            assert!(mgr_sym_file.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            // Real descriptor pointing at symlinked socket rejected
            let sock_sym_dir = temp_dir("imcodes_ext_mcp_sock_sym");
            std::fs::copy(&provider.descriptor_path, sock_sym_dir.join("sym-prov.json")).unwrap();
            symlink(&provider.sock_path, sock_sym_dir.join("sym-prov.sock")).unwrap();
            let mgr_sym_sock = ExternalMcpManager::with_dir_override(Some(sock_sym_dir.clone()));
            assert!(mgr_sym_sock.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            // Empty override disables discovery completely
            let mgr_empty = ExternalMcpManager::with_dir_override(Some(PathBuf::new()));
            assert!(mgr_empty.refresh_and_emit(&out_tx, &auth_rx).await.is_none());
            assert!(out_rx.try_recv().is_err());

            // Suppress unused warning on MockProvider::dir field
            assert!(provider.dir.exists());
            provider.stop();
            let _ = std::fs::remove_dir_all(&real_dir);
            let _ = std::fs::remove_dir_all(&sym_dir_parent);
            let _ = std::fs::remove_dir_all(&other_dir);
            let _ = std::fs::remove_dir_all(&sock_sym_dir);
        }
    }
}
