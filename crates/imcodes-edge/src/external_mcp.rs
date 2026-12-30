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
//! - Symlinks / reparse points are rejected fail-closed on directory (including
//!   trailing `/` or `/.` forms), descriptor (opened with `O_NONBLOCK | O_NOFOLLOW`
//!   via `openat`), and Unix socket checks.
//! - Windows `LocalSystem` (Session 0) resolves only the active interactive
//!   console session user's `LocalAppData` (never Winlogon, disconnected, or
//!   remote sessions) and verifies `GetNamedPipeServerProcessId` matches the
//!   verified interactive user PID before writing any request bytes.
//! - Windows Named Pipe writes and reads use cancellable overlapped I/O sharing
//!   one absolute deadline and cancelling pending kernel I/O before dropping
//!   buffers.
//! - Unix verifies file ownership UID, PID liveness/UID, and socket peer
//!   credentials (`SO_PEERCRED` / `LOCAL_PEERCRED` via `UnixStream::peer_cred`).
//! - Wire frames match v1 contracts exactly (`result` object on success, short
//!   non-empty string `error` on failure, cross-source tool name deduplication,
//!   strict root-object JSON Schema validation, and 4 MiB total frame cap).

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
pub const EXTERNAL_MCP_MAX_SCAN_ENTRIES: usize = 256;
pub const EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES: usize = 8 * 1024;
pub const EXTERNAL_MCP_MAX_REQUEST_BYTES: usize = 256 * 1024;
pub const EXTERNAL_MCP_MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_LOCAL_IMAGE_BYTES: usize = 2 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_TOTAL_IMAGE_BYTES: usize = 16 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_TEXT_UTF16_UNITS: usize = 2 * 1024 * 1024;
pub const EXTERNAL_MCP_MAX_CONTENT_BLOCKS: usize = 32;
pub const EXTERNAL_MCP_MAX_CATALOG_BYTES: usize = 256 * 1024;
pub const EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES: usize = 256;
pub const EXTERNAL_MCP_MAX_WIRE_SUMMARY_UTF16_UNITS: usize = 240;
pub const EXTERNAL_MCP_MAX_GROUP_ALIASES: usize = 12;
pub const EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES: usize = 64;
pub const EXTERNAL_MCP_MAX_GROUP_ALIAS_UTF16_UNITS: usize = 64;
pub const EXTERNAL_MCP_MAX_TOOL_DESCRIPTION_UTF16_UNITS: usize = 1024;
pub const EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS: usize = 512;
pub const EXTERNAL_MCP_MAX_SCHEMA_DEPTH: usize = 16;
pub const EXTERNAL_MCP_MAX_SCHEMA_NODES: usize = 512;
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

const INLINE_IMAGE_MIME_ALLOWLIST: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/bmp",
];

const VALID_JSON_SCHEMA_TYPES: &[&str] = &[
    "object", "array", "string", "integer", "number", "boolean", "null",
];

const NON_NEGATIVE_INT_KEYWORDS: &[&str] = &[
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
];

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
        let mut group = Map::new();
        group.insert("id".to_string(), Value::String(self.group_id.clone()));
        group.insert(
            "summary".to_string(),
            Value::String(self.group_summary.clone()),
        );
        if !self.group_aliases.is_empty() {
            group.insert(
                "aliases".to_string(),
                Value::Array(
                    self.group_aliases
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            );
        }
        json!({
            "sourceId": self.source_id,
            "group": Value::Object(group),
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
// Pure validation, sanitization, derivation, schema & framing helpers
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

/// `^[a-zA-Z0-9._:-]{1,128}$` (matching shared v1 `EXTERNAL_MCP_CORRELATION_ID_PATTERN`).
pub fn is_valid_correlation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= EXTERNAL_MCP_MAX_CORRELATION_ID_BYTES
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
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
    Some(normalize_discovery_dir_path(dir).join(format!("{source_id}.sock")))
}

/// Strip semantically inert trailing path separators and trailing `.` components so
/// symlink checks (`O_NOFOLLOW` / `symlink_metadata`) always inspect the link itself
/// instead of following `link/` or `link/.` to its target directory.
pub fn normalize_discovery_dir_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let mut s = raw.as_ref();
    loop {
        if s.len() > 1 && (s.ends_with('/') || s.ends_with('\\')) {
            s = &s[..s.len() - 1];
            continue;
        }
        if s.ends_with("/.") || s.ends_with("\\.") {
            let trimmed = &s[..s.len() - 2];
            s = if trimmed.is_empty() { "/" } else { trimmed };
            continue;
        }
        break;
    }
    if s.is_empty() {
        path.to_path_buf()
    } else {
        PathBuf::from(s)
    }
}

/// Clamp requested timeout to `[1_000, 120_000]` ms (default `30_000`).
pub fn clamp_timeout_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(EXTERNAL_MCP_DEFAULT_TIMEOUT_MS)
        .clamp(EXTERNAL_MCP_MIN_TIMEOUT_MS, EXTERNAL_MCP_MAX_TIMEOUT_MS)
}

/// Strip ASCII control characters (turning tabs/newlines into single spaces),
/// trim surrounding spaces, and truncate cleanly to `max_utf16_units` (matching
/// JS `string.length`).
pub fn sanitize_utf16_text(raw: &str, max_utf16_units: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_utf16_units.saturating_mul(2)));
    let mut units = 0usize;
    for ch in raw.chars() {
        let code = ch as u32;
        if code < 0x20 || code == 0x7F {
            if matches!(ch, '\t' | '\r' | '\n') && !out.is_empty() && !out.ends_with(' ') {
                if units + 1 > max_utf16_units {
                    break;
                }
                out.push(' ');
                units += 1;
            }
            continue;
        }
        if ch == ' ' && out.is_empty() {
            continue;
        }
        let ch_units = ch.len_utf16();
        if units + ch_units > max_utf16_units {
            break;
        }
        out.push(ch);
        units += ch_units;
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

fn normalize_inline_image_mime(raw: &str) -> Option<&'static str> {
    let bare = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    INLINE_IMAGE_MIME_ALLOWLIST
        .iter()
        .copied()
        .find(|allowed| *allowed == bare)
}

fn is_valid_local_schema_ref(value: &str) -> bool {
    let rest = value
        .strip_prefix("#/$defs/")
        .or_else(|| value.strip_prefix("#/definitions/"));
    let Some(name) = rest else {
        return false;
    };
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn decimal_gt(a: &str, b: &str) -> bool {
    let a_trim = a.trim_start_matches('0');
    let b_trim = b.trim_start_matches('0');
    let a_norm = if a_trim.is_empty() { "0" } else { a_trim };
    let b_norm = if b_trim.is_empty() { "0" } else { b_trim };
    a_norm.len() > b_norm.len() || (a_norm.len() == b_norm.len() && a_norm > b_norm)
}

fn parse_quantifier_brace(units: &[u16], start: usize) -> Option<(usize, bool)> {
    // Expects units[start] == b'{' as u16. Returns Some((next_index_after_brace, valid_bounds))
    // when the brace sequence is a JS RegExp brace quantifier, or None if it is literal '{'.
    let mut i = start + 1;
    let min_start = i;
    while i < units.len() && (b'0' as u16..=b'9' as u16).contains(&units[i]) {
        i += 1;
    }
    if i == min_start {
        return None;
    }
    let min_str: String = units[min_start..i]
        .iter()
        .map(|&u| u as u8 as char)
        .collect();
    if i < units.len() && units[i] == b'}' as u16 {
        return Some((i + 1, true));
    }
    if i < units.len() && units[i] == b',' as u16 {
        i += 1;
        let max_start = i;
        while i < units.len() && (b'0' as u16..=b'9' as u16).contains(&units[i]) {
            i += 1;
        }
        if i < units.len() && units[i] == b'}' as u16 {
            if i == max_start {
                return Some((i + 1, true));
            }
            let max_str: String = units[max_start..i]
                .iter()
                .map(|&u| u as u8 as char)
                .collect();
            return Some((i + 1, !decimal_gt(&min_str, &max_str)));
        }
    }
    None
}

fn parse_hex_digits(units: &[u16], start: usize, count: usize) -> Option<u32> {
    if start + count > units.len() {
        return None;
    }
    let mut val = 0u32;
    for &u in &units[start..start + count] {
        let digit = char::from_u32(u as u32)?.to_digit(16)?;
        val = (val << 4) | digit;
    }
    Some(val)
}

fn parse_legacy_octal(units: &[u16], first_digit: u16, i: &mut usize) -> u32 {
    let mut val = (first_digit - b'0' as u16) as u32;
    let max_extra = if first_digit <= b'3' as u16 { 2 } else { 1 };
    let mut count = 0;
    while count < max_extra {
        if let Some(&u) = units.get(*i) {
            if (b'0' as u16..=b'7' as u16).contains(&u) {
                val = (val << 3) | (u - b'0' as u16) as u32;
                *i += 1;
                count += 1;
                continue;
            }
        }
        break;
    }
    val
}

fn parse_char_class_atom(
    units: &[u16],
    i: &mut usize,
    saw_k_escape: &mut bool,
) -> Result<Option<u32>, ()> {
    // Non-unicode JS RegExp character classes operate on UTF-16 code units:
    // - Astral characters appear as two separate surrogate code units.
    // - `\u{...}` is NOT a code-point escape; `\u` without 4 hex digits is literal `u`.
    let ch = *units.get(*i).ok_or(())?;
    *i += 1;
    if ch != b'\\' as u16 {
        return Ok(Some(ch as u32));
    }
    let esc = *units.get(*i).ok_or(())?;
    *i += 1;
    match esc {
        0x64 /* d */ | 0x44 /* D */ | 0x73 /* s */ | 0x53 /* S */ | 0x77 /* w */ | 0x57 /* W */ => {
            Ok(None)
        }
        0x62 /* b */ => Ok(Some(0x08)),
        0x66 /* f */ => Ok(Some(0x0C)),
        0x6E /* n */ => Ok(Some(0x0A)),
        0x72 /* r */ => Ok(Some(0x0D)),
        0x74 /* t */ => Ok(Some(0x09)),
        0x76 /* v */ => Ok(Some(0x0B)),
        0x6B /* k */ => {
            *saw_k_escape = true;
            Ok(Some(b'k' as u32))
        }
        0x30..=0x37 /* 0..=7 */ => Ok(Some(parse_legacy_octal(units, esc, i))),
        0x78 /* x */ => {
            if let Some(code) = parse_hex_digits(units, *i, 2) {
                *i += 2;
                Ok(Some(code))
            } else {
                Ok(Some(b'x' as u32))
            }
        }
        0x75 /* u */ => {
            if let Some(code) = parse_hex_digits(units, *i, 4) {
                *i += 4;
                Ok(Some(code))
            } else {
                Ok(Some(b'u' as u32))
            }
        }
        0x63 /* c */ => {
            if let Some(&ctrl) = units.get(*i) {
                if (b'A' as u16..=b'Z' as u16).contains(&ctrl)
                    || (b'a' as u16..=b'z' as u16).contains(&ctrl)
                {
                    *i += 1;
                    Ok(Some((ctrl as u32) % 32))
                } else {
                    Ok(Some(b'c' as u32))
                }
            } else {
                Ok(Some(b'c' as u32))
            }
        }
        other => Ok(Some(other as u32)),
    }
}

fn parse_unicode_escape_in_ident(units: &[u16], i: &mut usize) -> Option<char> {
    // Expects units[*i] == '\\' and units[*i + 1] == 'u'.
    // ECMAScript allows both `\uXXXX` (including surrogate pairs) and `\u{...}`
    // inside `RegExpIdentifierName` even in non-unicode mode.
    if units.get(*i) != Some(&(b'\\' as u16)) || units.get(*i + 1) != Some(&(b'u' as u16)) {
        return None;
    }
    let mut j = *i + 2;
    let code = if units.get(j) == Some(&(b'{' as u16)) {
        j += 1;
        let mut val: u32 = 0;
        let mut digits = 0usize;
        while j < units.len() && units[j] != b'}' as u16 {
            let d = char::from_u32(units[j] as u32)?.to_digit(16)?;
            val = val.saturating_mul(16).saturating_add(d);
            if val > 0x10FFFF {
                return None;
            }
            digits += 1;
            j += 1;
        }
        if digits == 0 || units.get(j) != Some(&(b'}' as u16)) {
            return None;
        }
        j += 1;
        val
    } else {
        let hi = parse_hex_digits(units, j, 4)?;
        j += 4;
        if (0xD800..=0xDBFF).contains(&hi) {
            if units.get(j) == Some(&(b'\\' as u16)) && units.get(j + 1) == Some(&(b'u' as u16)) {
                let lo = parse_hex_digits(units, j + 2, 4)?;
                if !(0xDC00..=0xDFFF).contains(&lo) {
                    return None;
                }
                j += 6;
                0x10000 + (((hi - 0xD800) << 10) | (lo - 0xDC00))
            } else {
                return None;
            }
        } else {
            hi
        }
    };
    let ch = char::from_u32(code)?;
    *i = j;
    Some(ch)
}

fn is_ident_start_char(c: char) -> bool {
    static ID_START: std::sync::OnceLock<icu_properties::CodePointSetDataBorrowed<'static>> =
        std::sync::OnceLock::new();
    let set =
        ID_START.get_or_init(icu_properties::CodePointSetData::new::<icu_properties::props::IdStart>);
    c == '_' || c == '$' || set.contains(c)
}

fn is_ident_part_char(c: char) -> bool {
    static ID_CONTINUE: std::sync::OnceLock<icu_properties::CodePointSetDataBorrowed<'static>> =
        std::sync::OnceLock::new();
    let set = ID_CONTINUE
        .get_or_init(icu_properties::CodePointSetData::new::<icu_properties::props::IdContinue>);
    c == '_' || c == '$' || c == '\u{200C}' || c == '\u{200D}' || set.contains(c)
}

fn parse_regexp_identifier_name(units: &[u16], i: &mut usize, terminator: u16) -> Option<String> {
    let mut name = String::new();
    let mut is_first = true;
    while *i < units.len() {
        let u = units[*i];
        if u == terminator {
            if name.is_empty() {
                return None;
            }
            *i += 1;
            return Some(name);
        }
        let decoded = if u == b'\\' as u16 {
            parse_unicode_escape_in_ident(units, i)?
        } else if (0xD800..=0xDBFF).contains(&u) {
            let lo = *units.get(*i + 1)?;
            if !(0xDC00..=0xDFFF).contains(&lo) {
                return None;
            }
            *i += 2;
            let code = 0x10000 + ((((u - 0xD800) as u32) << 10) | ((lo - 0xDC00) as u32));
            char::from_u32(code)?
        } else {
            *i += 1;
            char::from_u32(u as u32)?
        };
        if is_first {
            if !is_ident_start_char(decoded) {
                return None;
            }
            is_first = false;
        } else if !is_ident_part_char(decoded) {
            return None;
        }
        name.push(decoded);
    }
    None
}

fn parse_inline_modifier_group(units: &[u16], i: &mut usize) -> bool {
    // Expects units[*i] to be the first code unit after "(?".
    let mut add_mask: u8 = 0;
    let mut remove_mask: u8 = 0;
    let mut in_remove = false;
    while *i < units.len() {
        let ch = units[*i];
        *i += 1;
        match ch {
            0x69 /* i */ | 0x6D /* m */ | 0x73 /* s */ => {
                let bit = match ch {
                    0x69 => 1u8,
                    0x6D => 2u8,
                    _ => 4u8,
                };
                if ((add_mask | remove_mask) & bit) != 0 {
                    return false;
                }
                if in_remove {
                    remove_mask |= bit;
                } else {
                    add_mask |= bit;
                }
            }
            0x2D /* - */ => {
                if in_remove {
                    return false;
                }
                in_remove = true;
            }
            0x3A /* : */ => {
                return (add_mask | remove_mask) != 0;
            }
            _ => return false,
        }
    }
    false
}

struct RegexScope {
    own_name: Option<String>,
    committed_names: HashSet<String>,
    current_alt_names: HashSet<String>,
    // Whether the closing `)` produces a quantifiable atom
    // (false for lookbehind assertions `(?<=...)` and `(?<!...)`).
    quantifiable: bool,
}

/// Zero-dependency ECMAScript `new RegExp(pattern)` (Annex B non-unicode mode, ES2025)
/// syntax validator. Operates on UTF-16 code units matching non-unicode JS semantics
/// (surrogate-pair character class ranges, no `\u{...}` inside character classes,
/// ECMAScript `ID_Start`/`ID_Continue` group names via `icu_properties`, lookaheads,
/// lookbehinds, ES2025 duplicate named groups across disjunction alternatives, `\k<name>`
/// forward/backward references, inline pattern modifiers `(?ims-ims:...)`, non-capturing
/// groups, lazy quantifiers) so invalid patterns are filtered per-tool instead of causing
/// the server to reject the whole catalog via `new RegExp(...)`.
fn is_valid_ecmascript_regex(pattern: &str) -> bool {
    let units: Vec<u16> = pattern.encode_utf16().collect();
    let mut i = 0usize;
    let mut scopes: Vec<RegexScope> = vec![RegexScope {
        own_name: None,
        committed_names: HashSet::new(),
        current_alt_names: HashSet::new(),
        quantifiable: false,
    }];
    let mut all_group_names: HashSet<String> = HashSet::new();
    // Each `\k` outside a character class records Some(decoded_name) if it has valid
    // `\k<RegExpIdentifierName>` syntax, or None otherwise. When any named capturing
    // group exists in the pattern, every entry must be Some(name) in `all_group_names`,
    // and `\k` inside a character class is also a SyntaxError.
    let mut named_refs: Vec<Option<String>> = Vec::new();
    let mut saw_k_escape_in_class = false;
    let mut atom_quantifiable = false;

    while i < units.len() {
        let ch = units[i];
        match ch {
            0x5C /* \\ */ => {
                i += 1;
                let Some(&esc) = units.get(i) else {
                    return false; // trailing unescaped backslash
                };
                i += 1;
                if esc == b'k' as u16 {
                    if units.get(i) == Some(&(b'<' as u16)) {
                        let save_i = i;
                        i += 1;
                        if let Some(name) =
                            parse_regexp_identifier_name(&units, &mut i, b'>' as u16)
                        {
                            named_refs.push(Some(name));
                        } else {
                            // If the pattern has no named capturing groups, JS treats `\k`
                            // as an identity escape and continues parsing `<...>` normally.
                            named_refs.push(None);
                            i = save_i;
                        }
                    } else {
                        named_refs.push(None);
                    }
                    atom_quantifiable = true;
                } else {
                    atom_quantifiable = esc != b'b' as u16 && esc != b'B' as u16;
                }
            }
            0x5B /* [ */ => {
                i += 1;
                if units.get(i) == Some(&(b'^' as u16)) {
                    i += 1;
                }
                let mut closed = false;
                let mut prev_atom: Option<u32> = None;
                let mut expect_range_end = false;
                while i < units.len() {
                    if units[i] == b']' as u16 {
                        i += 1;
                        closed = true;
                        break;
                    }
                    if units[i] == b'-' as u16 && !expect_range_end && prev_atom.is_some() {
                        if units.get(i + 1) == Some(&(b']' as u16)) {
                            // Trailing '-' before ']' is literal.
                            i += 1;
                            prev_atom = None;
                            continue;
                        }
                        i += 1;
                        expect_range_end = true;
                        continue;
                    }
                    let Ok(atom) =
                        parse_char_class_atom(&units, &mut i, &mut saw_k_escape_in_class)
                    else {
                        return false;
                    };
                    if expect_range_end {
                        if let (Some(lo), Some(hi)) = (prev_atom, atom) {
                            if lo > hi {
                                return false; // character class range out of order
                            }
                        }
                        expect_range_end = false;
                        prev_atom = None;
                    } else {
                        prev_atom = atom;
                    }
                }
                if !closed {
                    return false;
                }
                atom_quantifiable = true;
            }
            0x28 /* ( */ => {
                i += 1;
                if units.get(i) == Some(&(b'?' as u16)) {
                    i += 1;
                    match units.get(i) {
                        Some(0x3A /* : */) | Some(0x3D /* = */) | Some(0x21 /* ! */) => {
                            i += 1;
                            scopes.push(RegexScope {
                                own_name: None,
                                committed_names: HashSet::new(),
                                current_alt_names: HashSet::new(),
                                quantifiable: true,
                            });
                        }
                        Some(0x69 /* i */)
                        | Some(0x6D /* m */)
                        | Some(0x73 /* s */)
                        | Some(0x2D /* - */) => {
                            if !parse_inline_modifier_group(&units, &mut i) {
                                return false;
                            }
                            scopes.push(RegexScope {
                                own_name: None,
                                committed_names: HashSet::new(),
                                current_alt_names: HashSet::new(),
                                quantifiable: true,
                            });
                        }
                        Some(0x3C /* < */) => {
                            i += 1;
                            match units.get(i) {
                                Some(0x3D /* = */) | Some(0x21 /* ! */) => {
                                    i += 1;
                                    scopes.push(RegexScope {
                                        own_name: None,
                                        committed_names: HashSet::new(),
                                        current_alt_names: HashSet::new(),
                                        quantifiable: false,
                                    });
                                }
                                Some(_) => {
                                    // Named capturing group (?<name>...)
                                    let Some(name) =
                                        parse_regexp_identifier_name(&units, &mut i, b'>' as u16)
                                    else {
                                        return false;
                                    };
                                    let dup = scopes.iter().any(|s| {
                                        s.own_name.as_deref() == Some(name.as_str())
                                            || s.current_alt_names.contains(&name)
                                    });
                                    if dup {
                                        return false;
                                    }
                                    all_group_names.insert(name.clone());
                                    scopes.push(RegexScope {
                                        own_name: Some(name),
                                        committed_names: HashSet::new(),
                                        current_alt_names: HashSet::new(),
                                        quantifiable: true,
                                    });
                                }
                                None => return false,
                            }
                        }
                        _ => return false,
                    }
                } else {
                    scopes.push(RegexScope {
                        own_name: None,
                        committed_names: HashSet::new(),
                        current_alt_names: HashSet::new(),
                        quantifiable: true,
                    });
                }
                atom_quantifiable = false;
            }
            0x29 /* ) */ => {
                if scopes.len() <= 1 {
                    return false;
                }
                let closed = scopes.pop().expect("len > 1 checked");
                i += 1;
                if let Some(parent) = scopes.last_mut() {
                    if let Some(name) = closed.own_name {
                        parent.current_alt_names.insert(name);
                    }
                    parent.current_alt_names.extend(closed.committed_names);
                    parent.current_alt_names.extend(closed.current_alt_names);
                }
                atom_quantifiable = closed.quantifiable;
            }
            0x7C /* | */ => {
                i += 1;
                if let Some(scope) = scopes.last_mut() {
                    scope
                        .committed_names
                        .extend(scope.current_alt_names.drain());
                }
                atom_quantifiable = false;
            }
            0x2A /* * */ | 0x2B /* + */ | 0x3F /* ? */ => {
                if !atom_quantifiable {
                    return false;
                }
                i += 1;
                if units.get(i) == Some(&(b'?' as u16)) {
                    i += 1;
                }
                atom_quantifiable = false;
            }
            0x7B /* { */ => {
                if let Some((next_i, valid_bounds)) = parse_quantifier_brace(&units, i) {
                    if !atom_quantifiable || !valid_bounds {
                        return false;
                    }
                    i = next_i;
                    if units.get(i) == Some(&(b'?' as u16)) {
                        i += 1;
                    }
                    atom_quantifiable = false;
                } else {
                    i += 1;
                    atom_quantifiable = true;
                }
            }
            0x5E /* ^ */ | 0x24 /* $ */ => {
                i += 1;
                atom_quantifiable = false;
            }
            _ => {
                i += 1;
                atom_quantifiable = true;
            }
        }
    }

    if scopes.len() != 1 {
        return false;
    }

    if !all_group_names.is_empty() {
        if saw_k_escape_in_class {
            return false;
        }
        for r in named_refs {
            let Some(name) = r else {
                return false;
            };
            if !all_group_names.contains(&name) {
                return false;
            }
        }
    }

    true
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

/// Strictly validate an external MCP JSON Schema matching shared v1
/// `validateExternalMcpJsonSchema` rules so malformed schemas are filtered out
/// per-tool instead of causing the server to reject the whole catalog frame.
pub fn validate_external_mcp_json_schema(schema: &Map<String, Value>) -> Result<(), String> {
    let mut visited_nodes = 0usize;
    let mut local_refs: Vec<String> = Vec::new();

    fn check_node(
        node: &Value,
        depth: usize,
        is_root: bool,
        visited_nodes: &mut usize,
        local_refs: &mut Vec<String>,
    ) -> Result<(), String> {
        if depth > EXTERNAL_MCP_MAX_SCHEMA_DEPTH {
            return Err("schema_too_deep".to_string());
        }
        *visited_nodes += 1;
        if *visited_nodes > EXTERNAL_MCP_MAX_SCHEMA_NODES {
            return Err("schema_too_complex".to_string());
        }
        let Some(obj) = node.as_object() else {
            return Err("schema_not_object".to_string());
        };

        if let Some(type_val) = obj.get("type") {
            match type_val {
                Value::String(s) => {
                    if !VALID_JSON_SCHEMA_TYPES.contains(&s.as_str()) {
                        return Err("schema_invalid_type".to_string());
                    }
                    if is_root && s != "object" {
                        return Err("schema_root_must_be_object".to_string());
                    }
                }
                Value::Array(arr) => {
                    if arr.is_empty() {
                        return Err("schema_invalid_type".to_string());
                    }
                    let mut seen = HashSet::new();
                    for item in arr {
                        let Some(s) = item.as_str() else {
                            return Err("schema_invalid_type".to_string());
                        };
                        if !VALID_JSON_SCHEMA_TYPES.contains(&s) || !seen.insert(s) {
                            return Err("schema_invalid_type".to_string());
                        }
                    }
                    if is_root && (arr.len() != 1 || arr[0].as_str() != Some("object")) {
                        return Err("schema_root_must_be_object".to_string());
                    }
                }
                _ => return Err("schema_invalid_type".to_string()),
            }
        }

        if let Some(props_val) = obj.get("properties") {
            let Some(props) = props_val.as_object() else {
                return Err("schema_invalid_properties".to_string());
            };
            for sub in props.values() {
                check_node(sub, depth + 1, false, visited_nodes, local_refs)?;
            }
        }

        if let Some(pat_props_val) = obj.get("patternProperties") {
            let Some(pat_props) = pat_props_val.as_object() else {
                return Err("schema_invalid_pattern_properties".to_string());
            };
            for (pat_key, sub) in pat_props {
                if !is_valid_ecmascript_regex(pat_key) {
                    return Err("schema_invalid_pattern".to_string());
                }
                check_node(sub, depth + 1, false, visited_nodes, local_refs)?;
            }
        }

        if let Some(add_props) = obj.get("additionalProperties") {
            if !add_props.is_boolean() {
                check_node(add_props, depth + 1, false, visited_nodes, local_refs)?;
            }
        }

        if let Some(req_val) = obj.get("required") {
            let Some(arr) = req_val.as_array() else {
                return Err("schema_invalid_required".to_string());
            };
            let mut seen = HashSet::new();
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err("schema_invalid_required".to_string());
                };
                if !seen.insert(s) {
                    return Err("schema_duplicate_required".to_string());
                }
            }
        }

        if let Some(items_val) = obj.get("items") {
            if let Some(arr) = items_val.as_array() {
                for sub in arr {
                    check_node(sub, depth + 1, false, visited_nodes, local_refs)?;
                }
            } else if !items_val.is_boolean() {
                check_node(items_val, depth + 1, false, visited_nodes, local_refs)?;
            }
        }

        if let Some(add_items) = obj.get("additionalItems") {
            if !add_items.is_boolean() {
                check_node(add_items, depth + 1, false, visited_nodes, local_refs)?;
            }
        }

        if let Some(enum_val) = obj.get("enum") {
            if enum_val.as_array().is_none_or(Vec::is_empty) {
                return Err("schema_invalid_enum".to_string());
            }
        }

        for kw in ["allOf", "anyOf", "oneOf"] {
            if let Some(branch) = obj.get(kw) {
                let Some(arr) = branch.as_array() else {
                    return Err("schema_invalid_combinator".to_string());
                };
                if arr.is_empty() {
                    return Err("schema_invalid_combinator".to_string());
                }
                for sub in arr {
                    check_node(sub, depth + 1, false, visited_nodes, local_refs)?;
                }
            }
        }

        if let Some(not_val) = obj.get("not") {
            check_node(not_val, depth + 1, false, visited_nodes, local_refs)?;
        }

        for defs_key in ["$defs", "definitions"] {
            if let Some(defs_val) = obj.get(defs_key) {
                let Some(defs) = defs_val.as_object() else {
                    return Err("schema_invalid_defs".to_string());
                };
                for sub in defs.values() {
                    check_node(sub, depth + 1, false, visited_nodes, local_refs)?;
                }
            }
        }

        if let Some(ref_val) = obj.get("$ref") {
            let Some(ref_str) = ref_val.as_str() else {
                return Err("schema_invalid_ref".to_string());
            };
            if !is_valid_local_schema_ref(ref_str) {
                return Err("schema_invalid_ref".to_string());
            }
            local_refs.push(ref_str.to_string());
        }

        if let Some(pat_val) = obj.get("pattern") {
            let Some(pat_str) = pat_val.as_str() else {
                return Err("schema_invalid_pattern".to_string());
            };
            if !is_valid_ecmascript_regex(pat_str) {
                return Err("schema_invalid_pattern".to_string());
            }
        }

        for kw in ["minimum", "maximum"] {
            if let Some(v) = obj.get(kw) {
                if v.as_f64().is_none_or(|n| !n.is_finite()) {
                    return Err("schema_invalid_bound".to_string());
                }
            }
        }

        for kw in ["exclusiveMinimum", "exclusiveMaximum"] {
            if let Some(v) = obj.get(kw) {
                if !v.is_boolean() && v.as_f64().is_none_or(|n| !n.is_finite()) {
                    return Err("schema_invalid_bound".to_string());
                }
            }
        }

        if let Some(v) = obj.get("multipleOf") {
            if v.as_f64().is_none_or(|n| !n.is_finite() || n <= 0.0) {
                return Err("schema_invalid_bound".to_string());
            }
        }

        for kw in NON_NEGATIVE_INT_KEYWORDS {
            if let Some(v) = obj.get(*kw) {
                if v.as_u64().is_none() {
                    return Err("schema_invalid_bound".to_string());
                }
            }
        }

        Ok(())
    }

    let val = Value::Object(schema.clone());
    check_node(&val, 0, true, &mut visited_nodes, &mut local_refs)?;

    for ref_str in local_refs {
        let (container_key, def_key) = if let Some(rest) = ref_str.strip_prefix("#/$defs/") {
            ("$defs", rest)
        } else if let Some(rest) = ref_str.strip_prefix("#/definitions/") {
            ("definitions", rest)
        } else {
            return Err("schema_invalid_ref".to_string());
        };
        let Some(defs) = schema.get(container_key).and_then(Value::as_object) else {
            return Err("schema_invalid_ref".to_string());
        };
        if !defs.contains_key(def_key) {
            return Err("schema_invalid_ref".to_string());
        }
    }

    Ok(())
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
    let group_summary = sanitize_utf16_text(raw_summary, EXTERNAL_MCP_MAX_WIRE_SUMMARY_UTF16_UNITS);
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
            if raw_alias.len() > EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES
                || raw_alias.encode_utf16().count() > EXTERNAL_MCP_MAX_GROUP_ALIAS_UTF16_UNITS
            {
                return Err("descriptor_group_alias_too_large".to_string());
            }
            let alias = sanitize_utf16_text(raw_alias, EXTERNAL_MCP_MAX_GROUP_ALIAS_UTF16_UNITS);
            if alias.is_empty() {
                return Err("descriptor_empty_group_alias".to_string());
            }
            if seen.insert(alias.to_lowercase()) {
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

/// Strictly parse a `tools/list` NDJSON reply from a local provider, filtering
/// individual v1-incompatible tools (bad schema, duplicate name, invalid access
/// class, oversized description) so one bad tool cannot poison healthy tools or
/// other sources.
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
    let mut group_summary =
        sanitize_utf16_text(&descriptor.group_summary, EXTERNAL_MCP_MAX_WIRE_SUMMARY_UTF16_UNITS);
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
            if let Some(raw_sum) = sum_val.as_str() {
                if raw_sum.len() <= EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES {
                    let cleaned =
                        sanitize_utf16_text(raw_sum, EXTERNAL_MCP_MAX_WIRE_SUMMARY_UTF16_UNITS);
                    if !cleaned.is_empty() {
                        group_summary = cleaned;
                    }
                }
            }
        }
        if let Some(aliases_val) = group_obj.get("aliases") {
            if let Some(arr) = aliases_val.as_array() {
                let mut next_aliases = Vec::new();
                let mut seen = HashSet::new();
                for item in arr.iter().take(EXTERNAL_MCP_MAX_GROUP_ALIASES) {
                    if let Some(raw_alias) = item.as_str() {
                        let cleaned = sanitize_utf16_text(
                            raw_alias,
                            EXTERNAL_MCP_MAX_GROUP_ALIAS_UTF16_UNITS,
                        );
                        if !cleaned.is_empty() && seen.insert(cleaned.to_lowercase()) {
                            next_aliases.push(cleaned);
                        }
                    }
                }
                group_aliases = next_aliases;
            }
        }
    }

    if group_summary.is_empty() {
        return Err("tools_list_empty_group_summary".to_string());
    }

    let Some(tools_arr) = result.get("tools").and_then(Value::as_array) else {
        return Err("tools_list_missing_tools".to_string());
    };
    let source_cap = EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE.min(remaining_node_budget);
    let mut tools = Vec::with_capacity(tools_arr.len().min(source_cap));
    let mut seen_names = HashSet::new();

    for entry in tools_arr {
        if tools.len() >= source_cap {
            break;
        }
        let Some(t_obj) = entry.as_object() else {
            continue;
        };
        let Some(name) = t_obj.get("name").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_tool_name(name) || seen_names.contains(name) {
            continue;
        }
        let Some(raw_desc) = t_obj.get("description").and_then(Value::as_str) else {
            continue;
        };
        let description = sanitize_utf16_text(raw_desc, EXTERNAL_MCP_MAX_TOOL_DESCRIPTION_UTF16_UNITS);
        if description.is_empty() {
            continue;
        }
        let Some(schema_obj) = t_obj.get("inputSchema").and_then(Value::as_object) else {
            continue;
        };
        if validate_external_mcp_json_schema(schema_obj).is_err() {
            continue;
        }
        let access_class = match t_obj.get("accessClass") {
            None => "execute".to_string(),
            Some(v) => match v.as_str() {
                Some("view") => "view".to_string(),
                Some("execute") => "execute".to_string(),
                _ => continue,
            },
        };
        seen_names.insert(name.to_string());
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

/// Sort sources deterministically, deduplicate tool names globally across sources,
/// enforce v1 summary/tool/schema/byte limits, and return the exact valid catalog
/// to serialize, digest, and expose for `external_mcp.invoke`.
pub fn enforce_catalog_limits(
    mut sources: Vec<ExternalMcpSourceCatalog>,
) -> Vec<ExternalMcpSourceCatalog> {
    sources.sort_by(|a, b| a.source_id.cmp(&b.source_id));
    let mut kept = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_tool_names = HashSet::new();
    let mut total_tools = 0usize;

    for mut source in sources {
        if kept.len() >= EXTERNAL_MCP_MAX_SOURCES {
            break;
        }
        if !is_valid_source_id(&source.source_id) || !seen_ids.insert(source.source_id.clone()) {
            continue;
        }
        if !is_valid_group_id(&source.group_id) {
            continue;
        }
        source.group_summary =
            sanitize_utf16_text(&source.group_summary, EXTERNAL_MCP_MAX_WIRE_SUMMARY_UTF16_UNITS);
        if source.group_summary.is_empty() {
            continue;
        }

        let remaining_node = EXTERNAL_MCP_MAX_TOOLS_PER_NODE.saturating_sub(total_tools);
        if remaining_node == 0 {
            break;
        }
        let source_cap = EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE.min(remaining_node);
        source.tools.sort_by(|a, b| a.name.cmp(&b.name));

        let mut accepted_tools = Vec::new();
        let mut claimed_here = Vec::new();
        for tool in source.tools {
            if accepted_tools.len() >= source_cap {
                break;
            }
            if !is_valid_tool_name(&tool.name) || seen_tool_names.contains(&tool.name) {
                continue;
            }
            if validate_external_mcp_json_schema(&tool.input_schema).is_err() {
                continue;
            }
            if tool.access_class != "view" && tool.access_class != "execute" {
                continue;
            }
            let desc = sanitize_utf16_text(
                &tool.description,
                EXTERNAL_MCP_MAX_TOOL_DESCRIPTION_UTF16_UNITS,
            );
            if desc.is_empty() {
                continue;
            }
            claimed_here.push(tool.name.clone());
            seen_tool_names.insert(tool.name.clone());
            accepted_tools.push(ExternalMcpToolDef {
                description: desc,
                ..tool
            });
        }
        if accepted_tools.is_empty() {
            continue;
        }
        source.tools = accepted_tools;
        kept.push(source);
        let size = serde_json::to_vec(&build_catalog_message(&kept))
            .map(|b| b.len())
            .unwrap_or(usize::MAX);
        if size > EXTERNAL_MCP_MAX_CATALOG_BYTES {
            kept.pop();
            for name in claimed_here {
                seen_tool_names.remove(&name);
            }
            continue;
        }
        total_tools += claimed_here.len();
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

/// Strictly validate and sanitize a `tools/call` NDJSON reply from a local provider,
/// matching shared v1 `normalizeRemoteMcpExtensionInvokeResponse` rules.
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
        let message = sanitize_utf16_text(raw_msg, EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS);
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
    let mut total_image_bytes = 0usize;
    for block in content_arr {
        let Some(b_obj) = block.as_object() else {
            return Err("call_response_content_block_not_object".to_string());
        };
        match b_obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                let Some(text) = b_obj.get("text").and_then(Value::as_str) else {
                    return Err("call_response_invalid_text_block".to_string());
                };
                if text.encode_utf16().count() > EXTERNAL_MCP_MAX_TEXT_UTF16_UNITS {
                    return Err("response_too_large".to_string());
                }
                content.push(json!({
                    "type": "text",
                    "text": text,
                }));
            }
            Some("image") => {
                let Some(raw_mime) = b_obj.get("mimeType").and_then(Value::as_str) else {
                    return Err("call_response_missing_image_mime".to_string());
                };
                let Some(bare_mime) = normalize_inline_image_mime(raw_mime) else {
                    return Err("call_response_invalid_image_mime".to_string());
                };
                let Some(raw_data) = b_obj.get("data").and_then(Value::as_str) else {
                    return Err("call_response_invalid_image_data".to_string());
                };
                let normalized_data: String =
                    raw_data.chars().filter(|c| !c.is_whitespace()).collect();
                if normalized_data.is_empty() || !normalized_data.len().is_multiple_of(4) {
                    return Err("call_response_invalid_image_base64".to_string());
                }
                let decoded = BASE64_STANDARD
                    .decode(normalized_data.as_bytes())
                    .map_err(|_| "call_response_invalid_image_base64".to_string())?;
                if decoded.is_empty() {
                    return Err("call_response_invalid_image_empty".to_string());
                }
                if decoded.len() > EXTERNAL_MCP_MAX_LOCAL_IMAGE_BYTES {
                    return Err("response_too_large".to_string());
                }
                total_image_bytes = total_image_bytes.saturating_add(decoded.len());
                if total_image_bytes > EXTERNAL_MCP_MAX_TOTAL_IMAGE_BYTES {
                    return Err("response_too_large".to_string());
                }
                content.push(json!({
                    "type": "image",
                    "data": normalized_data,
                    "mimeType": bare_mime,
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

    Ok(ExternalMcpCallOutcome::Success {
        content,
        structured_content,
        is_error,
    })
}

/// Strictly parse an inbound v1 `external_mcp.invoke` command frame.
/// Returns `Ok(None)` if `correlationId` is missing/invalid (cannot reply).
pub fn parse_invoke_request(
    payload: &Value,
) -> Result<Option<ExternalMcpInvokeRequest>, (String, String, String)> {
    let correlation_id = match payload.get("correlationId").and_then(Value::as_str) {
        Some(id) if is_valid_correlation_id(id) => id.to_string(),
        _ => return Ok(None),
    };
    if payload.get("version").and_then(Value::as_u64) != Some(EXTERNAL_MCP_PROTOCOL_VERSION as u64)
    {
        return Err((
            correlation_id,
            "unsupported_version".to_string(),
            "Unsupported or missing external MCP protocol version".to_string(),
        ));
    }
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
        Some(Value::Object(map)) => map.clone(),
        _ => {
            return Err((
                correlation_id,
                "invalid_arguments".to_string(),
                "arguments must be a JSON object".to_string(),
            ));
        }
    };
    let arg_bytes = serde_json::to_vec(&Value::Object(arguments.clone()))
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if arg_bytes > EXTERNAL_MCP_MAX_REQUEST_BYTES {
        return Err((
            correlation_id,
            "arguments_too_large".to_string(),
            "arguments exceed maximum request size".to_string(),
        ));
    }
    let timeout_ms = match payload.get("timeoutMs") {
        None => EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
        Some(v) => match v.as_u64() {
            Some(ms) => clamp_timeout_ms(Some(ms)),
            None => {
                return Err((
                    correlation_id,
                    "invalid_timeout_ms".to_string(),
                    "timeoutMs must be a non-negative integer".to_string(),
                ));
            }
        },
    };
    Ok(Some(ExternalMcpInvokeRequest {
        correlation_id,
        source_id,
        tool_name,
        arguments,
        timeout_ms,
    }))
}

/// Build an error `external_mcp.result` frame matching v1 (`error` is a non-empty
/// string with length `1..=512` UTF-16 code units).
pub fn build_error_result(correlation_id: &str, code: &str, message: &str) -> Value {
    let clean_code = sanitize_error_code(Some(code));
    let clean_msg = sanitize_utf16_text(message, EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS);
    let combined = if clean_msg.is_empty() || clean_msg == clean_code {
        clean_code
    } else {
        sanitize_utf16_text(
            &format!("{clean_code}: {clean_msg}"),
            EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS,
        )
    };
    let final_error = if combined.is_empty() {
        "provider_error".to_string()
    } else {
        combined
    };
    json!({
        "type": EXTERNAL_MCP_RESULT_MSG,
        "correlationId": correlation_id,
        "ok": false,
        "error": final_error,
    })
}

/// Build a success `external_mcp.result` frame matching v1 (`result` object wrapper),
/// enforcing the complete serialized 4 MiB frame cap and degrading to a valid small
/// error frame if exceeded.
pub fn build_success_result(
    correlation_id: &str,
    content: Vec<Value>,
    structured_content: Option<Map<String, Value>>,
    is_error: bool,
) -> Value {
    let mut result_obj = Map::new();
    result_obj.insert("content".to_string(), Value::Array(content));
    if let Some(sc) = structured_content {
        result_obj.insert("structuredContent".to_string(), Value::Object(sc));
    }
    result_obj.insert("isError".to_string(), Value::Bool(is_error));

    let frame = json!({
        "type": EXTERNAL_MCP_RESULT_MSG,
        "correlationId": correlation_id,
        "ok": true,
        "result": Value::Object(result_obj),
    });
    let frame_bytes = serde_json::to_vec(&frame)
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if frame_bytes > EXTERNAL_MCP_MAX_RESPONSE_BYTES {
        return build_error_result(
            correlation_id,
            "response_too_large",
            "External MCP response exceeded size limit",
        );
    }
    frame
}

/// Pure active-console-only Windows Session 0 user selector for External MCP.
/// Never falls back to disconnected, remote-only, or Winlogon sessions.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn select_active_console_user_session(
    sessions: &[crate::remote_desktop::windows_session::WtsSessionCandidate],
    active_console_session_id: u32,
) -> Option<u32> {
    use crate::remote_desktop::windows_session::WtsSessionState;
    if active_console_session_id == 0 || active_console_session_id == 0xFFFF_FFFF {
        return None;
    }
    sessions.iter().find_map(|s| {
        (s.session_id == active_console_session_id
            && s.state == WtsSessionState::Active
            && s.has_user_token)
            .then_some(s.session_id)
    })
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
        return Some(normalize_discovery_dir_path(Path::new(trimmed)));
    }
    #[cfg(windows)]
    {
        let _ = (xdg_data_home, home_dir);
        let base = windows_base_dir?.trim();
        if base.is_empty() {
            return None;
        }
        return Some(normalize_discovery_dir_path(
            &PathBuf::from(base)
                .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
        ));
    }
    #[cfg(not(windows))]
    {
        let _ = windows_base_dir;
        if let Some(xdg) = xdg_data_home.map(str::trim).filter(|s| !s.is_empty()) {
            return Some(normalize_discovery_dir_path(
                &PathBuf::from(xdg)
                    .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                    .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
            ));
        }
        let home = home_dir?.trim();
        if home.is_empty() {
            return None;
        }
        Some(normalize_discovery_dir_path(
            &PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(EXTERNAL_MCP_SUBDIR_PARTS[0])
                .join(EXTERNAL_MCP_SUBDIR_PARTS[1]),
        ))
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

fn resolve_effective_dir_override(configured: Option<&Path>) -> Option<String> {
    if let Some(path) = configured {
        return Some(path.to_string_lossy().to_string());
    }
    std::env::var_os(EXTERNAL_MCP_ENV_DIR_OVERRIDE)
        .map(|v| v.to_string_lossy().to_string())
}

/// Wait until `auth_rx` actually becomes `false` or closes; never resolves while `true`.
async fn wait_for_auth_revoked(auth_rx: &mut watch::Receiver<bool>) {
    loop {
        if !*auth_rx.borrow_and_update() {
            return;
        }
        if auth_rx.changed().await.is_err() {
            return;
        }
    }
}

/// Wait until `cancel_rx` advances past `initial_gen` or closes.
async fn wait_for_cancelled(cancel_rx: &mut watch::Receiver<u64>, initial_gen: u64) {
    loop {
        if *cancel_rx.borrow_and_update() != initial_gen {
            return;
        }
        if cancel_rx.changed().await.is_err() {
            return;
        }
    }
}

// ---------------------------------------------------------------------------
// Unix discovery & Unix Domain Socket transport
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod unix_impl {
    use super::*;
    use std::ffi::CString;
    use std::fs::{self, File};
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    fn current_euid() -> u32 {
        unsafe { libc::geteuid() as u32 }
    }

    fn resolve_dir(configured_override: Option<&Path>) -> Option<PathBuf> {
        let env_raw = resolve_effective_dir_override(configured_override);
        let xdg = std::env::var("XDG_DATA_HOME").ok();
        let home = std::env::var("HOME").ok();
        resolve_discovery_dir_from_inputs(
            env_raw.as_deref(),
            None,
            xdg.as_deref(),
            home.as_deref(),
        )
    }

    fn open_dir_no_follow(dir: &Path) -> Result<(OwnedFd, PathBuf), String> {
        let normalized = normalize_discovery_dir_path(dir);
        let c_dir = CString::new(normalized.as_os_str().as_bytes())
            .map_err(|_| "invalid_path".to_string())?;
        let fd = unsafe {
            libc::open(
                c_dir.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err("discovery_dir_invalid_or_symlink".to_string());
        }
        Ok((unsafe { OwnedFd::from_raw_fd(fd) }, normalized))
    }

    fn read_descriptor_at_no_follow(dir_fd: &OwnedFd, file_name: &str) -> Result<(Vec<u8>, u32), String> {
        if file_name.is_empty() || file_name.contains('/') || file_name.contains('\0') {
            return Err("invalid_descriptor_name".to_string());
        }
        let c_name = CString::new(file_name).map_err(|_| "invalid_descriptor_name".to_string())?;
        let fd = unsafe {
            libc::openat(
                dir_fd.as_raw_fd(),
                c_name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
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

    fn collect_json_candidates(dir: &Path) -> Vec<String> {
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut names = Vec::new();
        for (seen_entries, entry) in entries.enumerate() {
            if seen_entries >= EXTERNAL_MCP_MAX_SCAN_ENTRIES {
                break;
            }
            let Ok(entry) = entry else {
                continue;
            };
            let os_name = entry.file_name();
            let Some(name) = os_name.to_str() else {
                continue;
            };
            if name.ends_with(".json") {
                names.push(name.to_string());
            }
        }
        names.sort();
        names
    }

    pub fn discover_endpoints(configured_override: Option<&Path>) -> Vec<VerifiedEndpoint> {
        let Some(raw_dir) = resolve_dir(configured_override) else {
            return Vec::new();
        };
        let Ok((dir_fd, dir)) = open_dir_no_follow(&raw_dir) else {
            return Vec::new();
        };
        let names = collect_json_candidates(&dir);
        let mut seen = HashSet::new();
        let mut found = Vec::new();
        for name in names {
            if found.len() >= EXTERNAL_MCP_MAX_SOURCES {
                break;
            }
            let Ok((bytes, owner_uid)) = read_descriptor_at_no_follow(&dir_fd, &name) else {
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

    pub fn verify_endpoint_live_sync(endpoint: &VerifiedEndpoint) -> Result<PathBuf, String> {
        let (_dir_fd, dir) = open_dir_no_follow(&endpoint.dir)?;
        if !verify_unix_pid_alive_and_owned(endpoint.descriptor.pid, endpoint.owner_uid) {
            return Err("provider_pid_not_alive".to_string());
        }
        let sock_path = derive_unix_socket_path(&dir, &endpoint.descriptor.source_id)
            .ok_or_else(|| "invalid_source_id".to_string())?;
        verify_socket_file(&sock_path, endpoint.owner_uid)?;
        Ok(sock_path)
    }

    pub async fn send_ndjson_rpc(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        deadline: tokio::time::Instant,
        auth_rx: &mut watch::Receiver<bool>,
        cancel_rx: &mut watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        if !*auth_rx.borrow_and_update() {
            return Err("auth_revoked".to_string());
        }
        if *cancel_rx.borrow_and_update() != initial_cancel_gen {
            return Err("cancelled".to_string());
        }

        let ep_check = endpoint.clone();
        let sock_path = tokio::select! {
            biased;
            _ = wait_for_cancelled(cancel_rx, initial_cancel_gen) => {
                return Err("cancelled".to_string());
            }
            _ = wait_for_auth_revoked(auth_rx) => {
                return Err("auth_revoked".to_string());
            }
            res = tokio::time::timeout_at(
                deadline,
                tokio::task::spawn_blocking(move || verify_endpoint_live_sync(&ep_check)),
            ) => {
                match res {
                    Ok(Ok(Ok(p))) => p,
                    Ok(Ok(Err(code))) => return Err(code),
                    Ok(Err(_)) => return Err("ipc_task_failed".to_string()),
                    Err(_) => return Err("timeout".to_string()),
                }
            }
        };

        let connect_deadline =
            (tokio::time::Instant::now() + Duration::from_millis(EXTERNAL_MCP_CONNECT_TIMEOUT_MS))
                .min(deadline);

        let mut stream = tokio::select! {
            biased;
            _ = wait_for_cancelled(cancel_rx, initial_cancel_gen) => {
                return Err("cancelled".to_string());
            }
            _ = wait_for_auth_revoked(auth_rx) => {
                return Err("auth_revoked".to_string());
            }
            res = tokio::time::timeout_at(connect_deadline, UnixStream::connect(&sock_path)) => {
                match res {
                    Ok(Ok(s)) => s,
                    Ok(Err(_)) => return Err("connect_failed".to_string()),
                    Err(_) => return Err("timeout".to_string()),
                }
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

        // Re-check auth/cancellation immediately before writing any request bytes.
        if !*auth_rx.borrow_and_update() {
            return Err("auth_revoked".to_string());
        }
        if *cancel_rx.borrow_and_update() != initial_cancel_gen {
            return Err("cancelled".to_string());
        }

        // Write bounded NDJSON request line
        tokio::select! {
            biased;
            _ = wait_for_cancelled(cancel_rx, initial_cancel_gen) => {
                return Err("cancelled".to_string());
            }
            _ = wait_for_auth_revoked(auth_rx) => {
                return Err("auth_revoked".to_string());
            }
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
        }

        // Read bounded single NDJSON response line
        let mut resp = Vec::with_capacity(1024);
        let mut chunk = [0u8; 8192];
        loop {
            let n = tokio::select! {
                biased;
                _ = wait_for_cancelled(cancel_rx, initial_cancel_gen) => {
                    return Err("cancelled".to_string());
                }
                _ = wait_for_auth_revoked(auth_rx) => {
                    return Err("auth_revoked".to_string());
                }
                res = tokio::time::timeout_at(deadline, stream.read(&mut chunk)) => {
                    match res {
                        Ok(Ok(n)) => n,
                        Ok(Err(_)) => return Err("read_failed".to_string()),
                        Err(_) => return Err("timeout".to_string()),
                    }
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
// Windows discovery & cancellable overlapped Named Pipe transport
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use crate::remote_desktop::windows_session::{WtsSessionCandidate, WtsSessionState};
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
    const FILE_FLAG_OVERLAPPED: DWORD = 0x4000_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: DWORD = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: DWORD = 0x0020_0000;
    const SECURITY_SQOS_PRESENT: DWORD = 0x0010_0000;
    const SECURITY_IDENTIFICATION: DWORD = 0x0001_0000;
    const TOKEN_QUERY: DWORD = 0x0008;
    const TOKEN_USER_CLASS: i32 = 1;
    const WIN_LOCAL_SYSTEM_SID: i32 = 22;
    const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
    const STILL_ACTIVE: DWORD = 259;
    const ERROR_IO_PENDING: DWORD = 997;
    const WAIT_OBJECT_0: DWORD = 0;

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
    struct OVERLAPPED {
        internal: usize,
        internal_high: usize,
        offset: DWORD,
        offset_high: DWORD,
        h_event: HANDLE,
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
        fn GetLastError() -> DWORD;
        fn CloseHandle(h: HANDLE) -> BOOL;
        fn CreateEventW(
            security_attributes: *const c_void,
            manual_reset: BOOL,
            initial_state: BOOL,
            name: LPCWSTR,
        ) -> HANDLE;
        fn ResetEvent(h_event: HANDLE) -> BOOL;
        fn WaitForSingleObject(h: HANDLE, milliseconds: DWORD) -> DWORD;
        fn CancelIoEx(file: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
        fn GetOverlappedResult(
            file: HANDLE,
            overlapped: *mut OVERLAPPED,
            bytes_transferred: *mut DWORD,
            wait: BOOL,
        ) -> BOOL;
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
            overlapped: *mut OVERLAPPED,
        ) -> BOOL;
        fn WriteFile(
            file: HANDLE,
            buffer: *const c_void,
            bytes_to_write: DWORD,
            bytes_written: *mut DWORD,
            overlapped: *mut OVERLAPPED,
        ) -> BOOL;
        fn WaitNamedPipeW(named_pipe_name: LPCWSTR, time_out: DWORD) -> BOOL;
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

    fn resolve_interactive_console_session_id(self_session_id: u32) -> Option<u32> {
        if self_session_id > 0 && self_session_id != 0xFFFF_FFFF {
            return Some(self_session_id);
        }
        let active_console = unsafe { WTSGetActiveConsoleSessionId() };
        if active_console == 0 || active_console == 0xFFFF_FFFF {
            return None;
        }
        let mut ptr_info: *mut WTS_SESSION_INFOW = ptr::null_mut();
        let mut count: DWORD = 0;
        let ok =
            unsafe { WTSEnumerateSessionsW(ptr::null_mut(), 0, 1, &mut ptr_info, &mut count) };
        if ok == 0 || ptr_info.is_null() {
            return None;
        }
        let mut candidates = Vec::with_capacity(count as usize);
        let slice = unsafe { std::slice::from_raw_parts(ptr_info, count as usize) };
        for entry in slice {
            let sid = entry.session_id;
            let state = WtsSessionState::from_raw(entry.state);
            let has_user_token =
                sid == active_console && state == WtsSessionState::Active && query_session_user_token(sid).is_some();
            candidates.push(WtsSessionCandidate {
                session_id: sid,
                state,
                has_user_token,
            });
        }
        unsafe {
            WTSFreeMemory(ptr_info as PVOID);
        }
        select_active_console_user_session(&candidates, active_console)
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
        let env_raw = resolve_effective_dir_override(configured_override);
        if env_raw.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return None;
        }
        let (self_session_id, self_sid, is_system) = current_process_session_and_sid()?;
        let (expected_session_id, expected_user_sid, base_local_app_data) = if is_system {
            let interactive_sid = resolve_interactive_console_session_id(self_session_id)?;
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
        let normalized = normalize_discovery_dir_path(dir);
        let wide = to_wide_null(&normalized);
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
        let proc_handle =
            ScopedHandle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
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
        for (seen_entries, entry) in entries.enumerate() {
            if seen_entries >= EXTERNAL_MCP_MAX_SCAN_ENTRIES {
                break;
            }
            let Ok(entry) = entry else {
                continue;
            };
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

    /// Wait for a pending overlapped Named Pipe I/O operation, cancelling it via
    /// `CancelIoEx` and draining `GetOverlappedResult(..., TRUE)` before returning
    /// on timeout or cancellation so the kernel never writes into freed memory.
    fn await_overlapped_io(
        pipe: HANDLE,
        overlapped: &mut OVERLAPPED,
        event: HANDLE,
        deadline: std::time::Instant,
        is_cancelled: &dyn Fn() -> Option<&'static str>,
        io_err_code: &'static str,
    ) -> Result<usize, String> {
        loop {
            if let Some(reason) = is_cancelled() {
                unsafe {
                    CancelIoEx(pipe, overlapped);
                    let mut drained: DWORD = 0;
                    let _ = GetOverlappedResult(pipe, overlapped, &mut drained, 1);
                }
                return Err(reason.to_string());
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                unsafe {
                    CancelIoEx(pipe, overlapped);
                    let mut drained: DWORD = 0;
                    let _ = GetOverlappedResult(pipe, overlapped, &mut drained, 1);
                }
                return Err("timeout".to_string());
            }
            let wait_ms = deadline.duration_since(now).as_millis().clamp(1, 25) as DWORD;
            let wait_rc = unsafe { WaitForSingleObject(event, wait_ms) };
            if wait_rc == WAIT_OBJECT_0 {
                let mut transferred: DWORD = 0;
                if unsafe { GetOverlappedResult(pipe, overlapped, &mut transferred, 0) } == 0 {
                    return Err(io_err_code.to_string());
                }
                return Ok(transferred as usize);
            }
        }
    }

    fn send_ndjson_rpc_blocking(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        deadline: std::time::Instant,
        auth_rx: &watch::Receiver<bool>,
        cancel_rx: &watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        let is_cancelled = || -> Option<&'static str> {
            if !*auth_rx.borrow() {
                return Some("auth_revoked");
            }
            if *cancel_rx.borrow() != initial_cancel_gen {
                return Some("cancelled");
            }
            None
        };

        if let Some(reason) = is_cancelled() {
            return Err(reason.to_string());
        }
        verify_dir_no_reparse(&endpoint.dir)?;
        verify_process_identity(
            endpoint.descriptor.pid,
            endpoint.expected_session_id,
            &endpoint.expected_user_sid,
        )?;
        let pipe_name = derive_pipe_name(&endpoint.descriptor.source_id)
            .ok_or_else(|| "invalid_source_id".to_string())?;
        let wide_pipe = str_to_wide_null(&pipe_name);
        let connect_deadline = (std::time::Instant::now()
            + Duration::from_millis(EXTERNAL_MCP_CONNECT_TIMEOUT_MS))
        .min(deadline);

        let pipe = loop {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("timeout".to_string());
            }
            let handle = ScopedHandle(unsafe {
                CreateFileW(
                    wide_pipe.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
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
                .clamp(1, 50) as DWORD;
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

        let event = ScopedHandle(unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) });
        if !event.is_valid() {
            return Err("event_create_failed".to_string());
        }

        // Write bounded NDJSON line using cancellable overlapped I/O so a stalled
        // reader with a full pipe buffer cannot hang past deadline or revocation.
        let mut write_buf = request_bytes.to_vec();
        let mut written_total = 0usize;
        let mut overlapped = Box::new(OVERLAPPED {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: event.0,
        });
        while written_total < write_buf.len() {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("timeout".to_string());
            }
            unsafe {
                ResetEvent(event.0);
            }
            overlapped.internal = 0;
            overlapped.internal_high = 0;
            overlapped.offset = 0;
            overlapped.offset_high = 0;
            let remaining = (write_buf.len() - written_total) as DWORD;
            let mut immediate_written: DWORD = 0;
            let ok = unsafe {
                WriteFile(
                    pipe.0,
                    write_buf.as_mut_ptr().add(written_total) as *const c_void,
                    remaining,
                    &mut immediate_written,
                    overlapped.as_mut(),
                )
            };
            let n = if ok != 0 {
                immediate_written as usize
            } else if unsafe { GetLastError() } == ERROR_IO_PENDING {
                await_overlapped_io(
                    pipe.0,
                    overlapped.as_mut(),
                    event.0,
                    deadline,
                    &is_cancelled,
                    "write_failed",
                )?
            } else {
                return Err("write_failed".to_string());
            };
            if n == 0 {
                return Err("write_failed".to_string());
            }
            written_total += n;
        }

        // Read bounded NDJSON reply line using cancellable overlapped I/O.
        let mut resp = Vec::with_capacity(1024);
        let mut chunk = vec![0u8; 8192];
        loop {
            if let Some(reason) = is_cancelled() {
                return Err(reason.to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("timeout".to_string());
            }
            unsafe {
                ResetEvent(event.0);
            }
            overlapped.internal = 0;
            overlapped.internal_high = 0;
            overlapped.offset = 0;
            overlapped.offset_high = 0;
            let mut immediate_read: DWORD = 0;
            let ok = unsafe {
                ReadFile(
                    pipe.0,
                    chunk.as_mut_ptr() as LPVOID,
                    chunk.len() as DWORD,
                    &mut immediate_read,
                    overlapped.as_mut(),
                )
            };
            let n = if ok != 0 {
                immediate_read as usize
            } else if unsafe { GetLastError() } == ERROR_IO_PENDING {
                match await_overlapped_io(
                    pipe.0,
                    overlapped.as_mut(),
                    event.0,
                    deadline,
                    &is_cancelled,
                    "read_failed",
                ) {
                    Ok(bytes) => bytes,
                    Err(code) if code == "read_failed" && !resp.is_empty() => return Ok(resp),
                    Err(code) => return Err(code),
                }
            } else if !resp.is_empty() {
                return Ok(resp);
            } else {
                return Err("read_failed".to_string());
            };
            if n == 0 {
                if resp.is_empty() {
                    return Err("eof_before_response".to_string());
                }
                return Ok(resp);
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
    }

    pub async fn send_ndjson_rpc(
        endpoint: &VerifiedEndpoint,
        request_bytes: &[u8],
        deadline: tokio::time::Instant,
        auth_rx: &mut watch::Receiver<bool>,
        cancel_rx: &mut watch::Receiver<u64>,
        initial_cancel_gen: u64,
    ) -> Result<Vec<u8>, String> {
        let ep = endpoint.clone();
        let req = request_bytes.to_vec();
        let auth = auth_rx.clone();
        let cancel = cancel_rx.clone();
        let std_deadline = deadline.into_std();
        tokio::task::spawn_blocking(move || {
            send_ndjson_rpc_blocking(&ep, &req, std_deadline, &auth, &cancel, initial_cancel_gen)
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
    deadline: tokio::time::Instant,
    auth_rx: &mut watch::Receiver<bool>,
    cancel_rx: &mut watch::Receiver<u64>,
    initial_cancel_gen: u64,
) -> Result<Vec<u8>, String> {
    #[cfg(unix)]
    {
        unix_impl::send_ndjson_rpc(
            endpoint,
            request_bytes,
            deadline,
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
            deadline,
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

    #[cfg(test)]
    pub(crate) fn available_permits(&self) -> usize {
        self.in_flight.available_permits()
    }

    /// Start (or restart) the background discovery/catalog watcher on WS authentication.
    pub async fn on_authenticated(
        self: &Arc<Self>,
        out_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        self.stop_watcher().await;
        // Mark current `true` auth value as seen so `changed()` never falsely treats it as revoked.
        let _ = auth_rx.borrow_and_update();
        let _ = shutdown_rx.borrow_and_update();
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
                        if changed.is_err() || *shutdown_rx.borrow_and_update() {
                            break;
                        }
                    }
                    _ = wait_for_auth_revoked(&mut auth_rx) => {
                        break;
                    }
                    _ = interval.tick() => {
                        if !*auth_rx.borrow_and_update() || *shutdown_rx.borrow_and_update() {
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
        let mut auth_local = auth_rx.clone();
        if !*auth_local.borrow_and_update() {
            return None;
        }
        let endpoints = discover_endpoints_async(self.dir_override.clone()).await;
        let mut cancel_rx = self.cancel_tx.subscribe();
        let cancel_gen = *cancel_rx.borrow_and_update();

        let mut catalogs = Vec::new();
        let mut endpoint_by_id: HashMap<String, VerifiedEndpoint> = HashMap::new();

        for ep in endpoints {
            if !*auth_local.borrow_and_update() || *cancel_rx.borrow_and_update() != cancel_gen {
                return None;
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
            let list_deadline =
                tokio::time::Instant::now() + Duration::from_millis(EXTERNAL_MCP_LIST_TIMEOUT_MS);
            let Ok(reply_bytes) = send_ndjson_rpc(
                &ep,
                &req_bytes,
                list_deadline,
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
                EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
            ) else {
                continue;
            };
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

        if should_emit && *auth_local.borrow_and_update() {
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
        // Consume any pending auth=true update so wait_for_auth_revoked only fires on actual false/close.
        if !*auth_rx.borrow_and_update() {
            return;
        }
        let req = match parse_invoke_request(&payload) {
            Ok(Some(r)) => r,
            Ok(None) => return,
            Err((corr_id, code, msg)) => {
                let _ = out_tx.send(build_error_result(&corr_id, &code, &msg));
                return;
            }
        };

        let permit = match Arc::clone(&self.in_flight).try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                let _ = out_tx.send(build_error_result(
                    &req.correlation_id,
                    "concurrency_limit",
                    "Too many concurrent external MCP calls",
                ));
                return;
            }
        };

        let state = Arc::clone(&self.state);
        let mut cancel_rx = self.cancel_tx.subscribe();
        let cancel_gen = *cancel_rx.borrow_and_update();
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
                if *auth_rx.borrow_and_update() && *cancel_rx.borrow_and_update() == cancel_gen {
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
        let deadline = tokio::time::Instant::now() + Duration::from_millis(req.timeout_ms);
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

        // Re-verify descriptor/PID within the invoke's absolute deadline and cancel scope.
        let live_endpoints = tokio::select! {
            biased;
            _ = wait_for_cancelled(cancel_rx, cancel_gen) => return None,
            _ = wait_for_auth_revoked(auth_rx) => return None,
            res = tokio::time::timeout_at(deadline, discover_endpoints_async(dir_override)) => {
                match res {
                    Ok(eps) => eps,
                    Err(_) => {
                        return Some(build_error_result(
                            &req.correlation_id,
                            "timeout",
                            "External MCP tool call timed out during discovery",
                        ));
                    }
                }
            }
        };

        let Some(live_ep) = live_endpoints.into_iter().find(|ep| {
            ep.descriptor.source_id == cached.endpoint.descriptor.source_id
                && ep.descriptor.pid == cached.endpoint.descriptor.pid
        }) else {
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
            deadline,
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

        assert!(is_valid_correlation_id("corr_1.a:b-2"));
        assert!(!is_valid_correlation_id(""));
        assert!(!is_valid_correlation_id("has space"));
        assert!(!is_valid_correlation_id("bad/slash"));

        assert!(is_valid_tool_name("ab"));
        assert!(is_valid_tool_name("list_items_2"));
        assert!(!is_valid_tool_name("a"));
        assert!(!is_valid_tool_name("1tool"));
        assert!(!is_valid_tool_name("BadTool"));
        assert!(!is_valid_tool_name("bad-tool"));

        assert_eq!(
            derive_pipe_name("sample-1").as_deref(),
            Some(r"\\.\pipe\imcodes-ext-mcp-sample-1")
        );
        assert_eq!(derive_pipe_name("../evil"), None);
        assert_eq!(
            derive_unix_socket_path(Path::new("/tmp/ext/"), "sample-1"),
            Some(PathBuf::from("/tmp/ext/sample-1.sock"))
        );
        assert_eq!(
            normalize_discovery_dir_path(Path::new("/tmp/link/.")),
            PathBuf::from("/tmp/link")
        );
        assert_eq!(
            normalize_discovery_dir_path(Path::new("/tmp/link/././")),
            PathBuf::from("/tmp/link")
        );
        assert_eq!(
            normalize_discovery_dir_path(Path::new("/")),
            PathBuf::from("/")
        );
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
                Some("/custom/ext/."),
                Some(r"C:\L"),
                Some("/xdg"),
                Some("/h")
            ),
            Some(PathBuf::from("/custom/ext"))
        );
    }

    #[test]
    fn selects_only_active_console_user_session_for_session_zero() {
        use crate::remote_desktop::windows_session::{WtsSessionCandidate, WtsSessionState};

        // No active console -> None
        assert_eq!(
            select_active_console_user_session(
                &[WtsSessionCandidate {
                    session_id: 2,
                    state: WtsSessionState::Active,
                    has_user_token: true,
                }],
                0xFFFF_FFFF,
            ),
            None
        );
        // Only remote active session while console is session 1 with no user token -> None
        assert_eq!(
            select_active_console_user_session(
                &[
                    WtsSessionCandidate {
                        session_id: 1,
                        state: WtsSessionState::Connected,
                        has_user_token: false,
                    },
                    WtsSessionCandidate {
                        session_id: 2,
                        state: WtsSessionState::Active,
                        has_user_token: true,
                    },
                ],
                1,
            ),
            None
        );
        // Disconnected console session -> None
        assert_eq!(
            select_active_console_user_session(
                &[WtsSessionCandidate {
                    session_id: 1,
                    state: WtsSessionState::Disconnected,
                    has_user_token: true,
                }],
                1,
            ),
            None
        );
        // Active console session with user token -> Some(1)
        assert_eq!(
            select_active_console_user_session(
                &[
                    WtsSessionCandidate {
                        session_id: 1,
                        state: WtsSessionState::Active,
                        has_user_token: true,
                    },
                    WtsSessionCandidate {
                        session_id: 2,
                        state: WtsSessionState::Active,
                        has_user_token: true,
                    },
                ],
                1,
            ),
            Some(1)
        );
    }

    #[test]
    fn parses_descriptor_strictly_and_caps_summary_to_wire_240() {
        let long_summary = "x".repeat(241);
        let valid = json!({
            "version": 1,
            "sourceId": "sample-1",
            "pid": 1234,
            "groupId": "sample_group",
            "groupSummary": long_summary,
            "groupAliases": ["AliasOne", "aliasone", "alias-two"],
        });
        let desc = parse_descriptor(valid.to_string().as_bytes()).unwrap();
        assert_eq!(desc.group_summary.len(), 240);
        assert_eq!(desc.group_aliases, vec!["AliasOne", "alias-two"]);

        let with_pipe = json!({
            "version": 1, "sourceId": "sample-1", "pid": 1234,
            "groupId": "sample_group", "groupSummary": "S",
            "pipeName": r"\\.\pipe\attacker",
        });
        assert!(parse_descriptor(with_pipe.to_string().as_bytes()).is_err());
        assert!(parse_descriptor(&vec![b' '; EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES + 1]).is_err());

        // Alias UTF-8 byte cap: ASCII 64 OK / 65 ERR; multibyte (3 bytes/char) 63 OK / 66 ERR.
        let mk_alias = |alias: String| {
            json!({
                "version": 1, "sourceId": "sample-1", "pid": 1234,
                "groupId": "sample_group", "groupSummary": "S",
                "groupAliases": [alias],
            })
        };
        assert!(parse_descriptor(mk_alias("a".repeat(64)).to_string().as_bytes()).is_ok());
        assert!(parse_descriptor(mk_alias("a".repeat(65)).to_string().as_bytes()).is_err());
        let mb_63 = "中".repeat(21);
        assert_eq!(mb_63.len(), 63);
        let mb_66 = "中".repeat(22);
        assert_eq!(mb_66.len(), 66);
        assert!(parse_descriptor(mk_alias(mb_63).to_string().as_bytes()).is_ok());
        assert!(parse_descriptor(mk_alias(mb_66).to_string().as_bytes()).is_err());
    }

    #[test]
    fn filters_bad_schemas_and_deduplicates_tools_across_sources() {
        let desc = sample_descriptor();
        let resp = json!({
            "version": 1,
            "id": "req-1",
            "ok": true,
            "result": {
                "group": { "id": "sample_group", "summary": "y".repeat(241), "aliases": ["a1"] },
                "tools": [
                    {
                        "name": "bad_root_type",
                        "description": "Invalid root type",
                        "inputSchema": { "type": "string" }
                    },
                    {
                        "name": "bad_ref",
                        "description": "External ref",
                        "inputSchema": { "type": "object", "$ref": "https://example.invalid/s" }
                    },
                    {
                        "name": "dangling_ref",
                        "description": "Dangling local ref",
                        "inputSchema": {
                            "type": "object",
                            "$defs": { "other": { "type": "string" } },
                            "properties": { "x": { "$ref": "#/$defs/missing" } }
                        }
                    },
                    {
                        "name": "bad_pattern",
                        "description": "Invalid regex pattern",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "x": { "type": "string", "pattern": "[" } }
                        }
                    },
                    {
                        "name": "bad_pattern_prop",
                        "description": "Invalid regex patternProperties key",
                        "inputSchema": {
                            "type": "object",
                            "patternProperties": { "(": { "type": "string" } }
                        }
                    },
                    {
                        "name": "bad_access",
                        "description": "Bad access class",
                        "inputSchema": { "type": "object" },
                        "accessClass": "admin"
                    },
                    {
                        "name": "bad_named_backref",
                        "description": "Missing named backreference target",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "(?<id>[0-9]+)-\\k<typo>" }
                            }
                        }
                    },
                    {
                        "name": "bad_incomplete_k",
                        "description": "Incomplete \\k with named group",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "(?<id>[0-9]+)-\\k" }
                            }
                        }
                    },
                    {
                        "name": "bad_named_backref_prop",
                        "description": "Invalid named backref in patternProperties key",
                        "inputSchema": {
                            "type": "object",
                            "patternProperties": {
                                "(?<id>[a-z]+)-\\k<missing>": { "type": "string" }
                            }
                        }
                    },
                    {
                        "name": "bad_astral_range",
                        "description": "Astral character class range reversed in UTF-16",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "[😀-🙏]" }
                            }
                        }
                    },
                    {
                        "name": "bad_braced_u_range",
                        "description": "Braced unicode escape range in non-u character class",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "[\\u{1F600}-\\u{1F64F}]" }
                            }
                        }
                    },
                    {
                        "name": "bad_braced_u_range_prop",
                        "description": "Braced unicode escape range in patternProperties key",
                        "inputSchema": {
                            "type": "object",
                            "patternProperties": {
                                "[\\u{1F600}-\\u{1F64F}]": { "type": "string" }
                            }
                        }
                    },
                    {
                        "name": "bad_ident_superscript",
                        "description": "Non-ID_Continue superscript in capture group name",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "(?<m²>x)\\k<m²>" }
                            }
                        }
                    },
                    {
                        "name": "bad_ident_superscript_prop",
                        "description": "Non-ID_Continue superscript in patternProperties key",
                        "inputSchema": {
                            "type": "object",
                            "patternProperties": {
                                "(?<m²>x)\\k<m²>": { "type": "string" }
                            }
                        }
                    },
                    {
                        "name": "combining_ident_tool",
                        "description": "Healthy tool using ID_Continue combining mark and BMP range",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "x": { "type": "string", "pattern": "(?<e\u{0301}>[\\u0061-\\u007a]+)-\\k<e\u{0301}>" }
                            },
                            "patternProperties": {
                                "^(?<e\u{0301}>[a-z]+)-\\k<e\u{0301}>$": { "type": "string" }
                            }
                        }
                    },
                    {
                        "name": "inline_mod_tool",
                        "description": "Tool using valid ES2025 inline modifier and named backref",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "code": { "type": "string", "pattern": "(?i:abc)-(?<id>[0-9]+)-\\k<id>" }
                            },
                            "patternProperties": {
                                "^(?i:x_)[a-z]+$": { "type": "string" }
                            }
                        }
                    },
                    {
                        "name": "valid_tool",
                        "description": "Healthy tool",
                        "inputSchema": {
                            "type": "object",
                            "$defs": {
                                "item": {
                                    "type": "string",
                                    "pattern": "^(?=.*[a-z])[a-z0-9]+$"
                                }
                            },
                            "properties": { "q": { "$ref": "#/$defs/item" } },
                            "patternProperties": { "^x_[a-z]+$": { "type": "string" } }
                        }
                    }
                ]
            }
        });
        let cat = parse_tools_list_response(resp.to_string().as_bytes(), "req-1", &desc, 128).unwrap();
        assert_eq!(cat.group_summary.len(), 240);
        let kept_names: Vec<&str> = cat.tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(kept_names, vec!["combining_ident_tool", "inline_mod_tool", "valid_tool"]);
        assert_eq!(cat.tools[0].access_class, "execute");
        assert_eq!(cat.tools[1].access_class, "execute");
        assert_eq!(cat.tools[2].access_class, "execute");

        // Direct JS regex validator coverage (ECMAScript 2025 Annex B non-unicode)
        for good in [
            "",
            "^(?=.*[a-z])[a-z0-9]+$",
            "(?<=pre)foo(?:bar|baz)+?",
            "(?<tok>[a-f0-9]{2,4}?)",
            r"[a-z\]\\]+",
            "a{0,0}",
            "a{1,}",
            "a{not_a_quantifier}",
            // UTF-16 character class & non-unicode \u{...} literal semantics
            r"[\u0061-\u007a]",
            r"[\uD800-\uDFFF]",
            r"[\u{61}-~]",
            r"[\u{61}-}]",
            r"[\u{123456789}]",
            "😀+",
            // Named backreferences (backward, forward, escaped, Annex B without named groups)
            r"(?<id>[0-9]+)-\k<id>",
            r"\k<id>-(?<id>[0-9]+)",
            r"(?<a\u0062>x)-\k<ab>",
            r"(?<ab>x)-\k<a\u0062>",
            r"(?<a\u{62}>x)-\k<ab>",
            r"(?<a\u0031>x)-\k<a1>",
            "(?<e\u{0301}>x)\\k<e\u{0301}>",
            r"(?<e\u0301>x)\k<e\u0301>",
            r"(?<a\u200C>x)\k<a\u200C>",
            r"(?<a\u200D>x)\k<a\u200D>",
            r"(?<a·b>x)\k<a·b>",
            r"(?<𝐀>x)\k<𝐀>",
            r"(?<\uD835\uDC00>x)\k<𝐀>",
            r"(?<中文>x)\k<中文>",
            r"(?<π_1>x)\k<π_1>",
            r"\k<typo>",
            r"\k",
            r"\k<>",
            r"\k<id",
            r"\k<1bad>",
            r"[\k]",
            r"[\k<x>]",
            // ES2025 duplicate named groups across alternatives
            r"(?<a>x)|(?<a>y)",
            r"((?<a>x)|(?<a>y))-\k<a>",
            r"(?:(?<a>x)(?<b>y))|(?:(?<a>z)(?<b>w))",
            r"(?<a>x(?<b>y))|(?<b>z)",
            r"(?<a>(?<b>x))|(?<b>(?<a>y))",
            r"(?<=a(?<x>b))\k<x>",
            // ES2025 inline pattern modifiers
            "(?i:abc)",
            "(?-i:abc)",
            "(?ims:abc)",
            "(?im-s:abc)",
            "(?-ims:abc)",
            "(?i-:abc)",
            "(?i:a(?-i:b))",
            "(?i:abc)+",
            "(?m-s:^a.b$)",
            // Annex B lookahead quantifiers
            "(?=a)+",
            "(?!a)*",
        ] {
            assert!(is_valid_ecmascript_regex(good), "expected valid regex: {good}");
        }
        for bad in [
            "[",
            "(abc",
            "abc)",
            "*foo",
            "+bar",
            "?baz",
            "abc\\",
            "(?invalid)",
            "(?<bad",
            "(?<>a)",
            "(?<n>a)(?<n>b)",
            r"(?<a>x|(?<a>y))",
            r"((?<a>x)|(?<a>y))(?<a>z)",
            r"(?<a>(?<b>x))(?<b>y)",
            r"((?<a>x)|(?<b>y))((?<b>z)|(?<a>w))",
            r"(?<a\u0062>x)(?<ab>y)",
            // ECMAScript ID_Start / ID_Continue rejections
            r"(?<m²>x)\k<m²>",
            r"(?<a½>x)",
            r"(?<a①>x)",
            r"(?<·a>x)",
            r"(?<\u200C>x)",
            r"(?<\u0301>x)",
            // Invalid named backreferences when named capturing groups exist
            r"(?<id>[0-9]+)-\k<typo>",
            r"(?<id>[0-9]+)-\k",
            r"(?<id>[0-9]+)-\k<>",
            r"(?<id>[0-9]+)-\k<id",
            r"(?<id>[0-9]+)-\k<1bad>",
            r"(?<id>[0-9]+)-[\k<id>]",
            r"(?<id>[0-9]+)-[\k]",
            r"[\k<id>](?<id>a)",
            r"(?<id>[0-9]+)-\k<a-b>",
            r"(?<a-b>x)",
            r"(?<\u0031>x)",
            r"(?<\x41>x)",
            // Invalid ES2025 inline pattern modifiers
            "(?-:abc)",
            "(?ii:abc)",
            "(?i-i:abc)",
            "(?ims-ims:abc)",
            "(?i--s:abc)",
            "(?-i-m-s:x)",
            "(?g:abc)",
            "(?u:abc)",
            "(?v:abc)",
            "(?y:abc)",
            "(?d:abc)",
            "(?i)",
            "(?i:abc",
            // Quantifiers & UTF-16 character class ranges
            "a{5,2}",
            "a{9999999999999999999999,1}",
            "a++",
            "a??+",
            "a{1,2}+",
            "(?<=a)+",
            "(?<!a)?",
            r"\b+",
            r"\B?",
            "[z-a]",
            "[😀-🙏]",
            "[🙏-a]",
            r"[\u{1F600}-\u{1F64F}]",
            r"[\uD83D\uDE00-\uD83D\uDE4F]",
            r"[\uDFFF-\uD800]",
            r"[\u{61}-z]",
            r"[\u{61}-\u{62}]",
            r"[\u{61}-|]",
            r"[\u{10}-\x60]",
            r"[\08-\09]",
            r"[\77-\78]",
            r"[\100-\077]",
            r"[\u0062-a]",
            r"[\u{62}-a]",
            r"\k<a(b>",
        ] {
            assert!(!is_valid_ecmascript_regex(bad), "expected invalid regex: {bad}");
        }

        // Cross-source duplicate tool filtering keeps both sources alive with valid disjoint tools
        let mk_tool = |name: &str| ExternalMcpToolDef {
            name: name.to_string(),
            description: "desc".to_string(),
            input_schema: serde_json::from_value(json!({ "type": "object" })).unwrap(),
            access_class: "view".to_string(),
        };
        let limited = enforce_catalog_limits(vec![
            ExternalMcpSourceCatalog {
                source_id: "src-b".to_string(),
                group_id: "grp_b".to_string(),
                group_summary: "Source B".to_string(),
                group_aliases: vec![],
                tools: vec![mk_tool("shared_tool"), mk_tool("only_b")],
            },
            ExternalMcpSourceCatalog {
                source_id: "src-a".to_string(),
                group_id: "grp_a".to_string(),
                group_summary: "Source A".to_string(),
                group_aliases: vec![],
                tools: vec![mk_tool("shared_tool"), mk_tool("only_a")],
            },
        ]);
        assert_eq!(limited.len(), 2);
        assert_eq!(limited[0].source_id, "src-a");
        assert_eq!(
            limited[0].tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["only_a", "shared_tool"]
        );
        assert_eq!(limited[1].source_id, "src-b");
        assert_eq!(
            limited[1].tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["only_b"]
        );
    }

    #[test]
    fn validates_v1_invoke_and_result_wire_shapes() {
        // Inbound invoke strictly requires version=1, valid correlationId, object arguments
        assert!(parse_invoke_request(&json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "correlationId": "bad id",
            "version": 1,
            "sourceId": "src-1",
            "toolName": "do_it",
            "arguments": {},
        }))
        .unwrap()
        .is_none());
        assert!(parse_invoke_request(&json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "correlationId": "corr-1",
            "sourceId": "src-1",
            "toolName": "do_it",
            "arguments": {},
        }))
        .is_err());
        assert!(parse_invoke_request(&json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "correlationId": "corr-1",
            "version": 1,
            "sourceId": "src-1",
            "toolName": "do_it",
        }))
        .is_err());
        assert!(parse_invoke_request(&json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "correlationId": "corr-1",
            "version": 1,
            "sourceId": "src-1",
            "toolName": "do_it",
            "arguments": null,
        }))
        .is_err());
        let ok_req = parse_invoke_request(&json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "correlationId": "corr-1",
            "version": 1,
            "sourceId": "src-1",
            "toolName": "do_it",
            "arguments": { "k": "v" },
            "timeoutMs": 50,
        }))
        .unwrap()
        .unwrap();
        assert_eq!(ok_req.timeout_ms, 1_000);

        // Success wire frame wraps content inside `result`
        let img_b64 = BASE64_STANDARD.encode(b"\x89PNG\r\n\x1a\n");
        let ok_frame = build_success_result(
            "corr-1",
            vec![
                json!({ "type": "text", "text": "hello" }),
                json!({ "type": "image", "data": img_b64, "mimeType": "image/png" }),
            ],
            Some(serde_json::from_value(json!({ "count": 2 })).unwrap()),
            false,
        );
        assert_eq!(ok_frame["type"], EXTERNAL_MCP_RESULT_MSG);
        assert_eq!(ok_frame["ok"], true);
        assert_eq!(ok_frame["result"]["content"].as_array().unwrap().len(), 2);
        assert_eq!(ok_frame["result"]["structuredContent"]["count"], 2);
        assert_eq!(ok_frame["result"]["isError"], false);
        assert!(ok_frame.get("content").is_none());

        // Oversized success frame degrades to valid parseable error frame
        let huge = build_success_result(
            "corr-big",
            vec![json!({ "type": "text", "text": "a".repeat(EXTERNAL_MCP_MAX_RESPONSE_BYTES) })],
            None,
            false,
        );
        assert_eq!(huge["ok"], false);
        assert!(huge["error"].as_str().unwrap().len() <= EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS);

        // Error wire frame uses non-empty string <= 512 UTF-16 units
        let err_frame = build_error_result("corr-err", "bad_code", &"é".repeat(600));
        assert_eq!(err_frame["ok"], false);
        let err_str = err_frame["error"].as_str().unwrap();
        assert!(!err_str.is_empty());
        assert!(err_str.encode_utf16().count() <= EXTERNAL_MCP_MAX_WIRE_ERROR_UTF16_UNITS);

        // Disallowed image MIME (image/svg+xml) rejected
        let bad_svg = json!({
            "version": 1, "id": "c", "ok": true,
            "result": { "content": [{ "type": "image", "data": img_b64, "mimeType": "image/svg+xml" }] }
        });
        assert!(sanitize_and_validate_call_result(bad_svg.to_string().as_bytes(), "c").is_err());

        // Valid image/webp with params normalized to bare mime
        let ok_webp = json!({
            "version": 1, "id": "c2", "ok": true,
            "result": { "content": [{ "type": "image", "data": img_b64, "mimeType": "IMAGE/WEBP; charset=utf-8" }] }
        });
        match sanitize_and_validate_call_result(ok_webp.to_string().as_bytes(), "c2").unwrap() {
            ExternalMcpCallOutcome::Success { content, .. } => {
                assert_eq!(content[0]["mimeType"], "image/webp");
            }
            other => panic!("unexpected outcome: {other:?}"),
        }

        // Single local image cap: exactly 2 MiB decoded OK, 2 MiB + 1 byte REJECTED
        // (even though base64 + wrapper stays well below the 4 MiB full-frame cap).
        let img_ok_b64 = BASE64_STANDARD.encode(vec![0x5Au8; EXTERNAL_MCP_MAX_LOCAL_IMAGE_BYTES]);
        let img_ok_reply = json!({
            "version": 1, "id": "c-img-ok", "ok": true,
            "result": { "content": [{ "type": "image", "data": img_ok_b64, "mimeType": "image/png" }] }
        });
        let img_ok_bytes = img_ok_reply.to_string();
        assert!(img_ok_bytes.len() < EXTERNAL_MCP_MAX_RESPONSE_BYTES);
        assert!(sanitize_and_validate_call_result(img_ok_bytes.as_bytes(), "c-img-ok").is_ok());

        let img_over_b64 =
            BASE64_STANDARD.encode(vec![0x5Au8; EXTERNAL_MCP_MAX_LOCAL_IMAGE_BYTES + 1]);
        let img_over_reply = json!({
            "version": 1, "id": "c-img-over", "ok": true,
            "result": { "content": [{ "type": "image", "data": img_over_b64, "mimeType": "image/png" }] }
        });
        let img_over_bytes = img_over_reply.to_string();
        assert!(img_over_bytes.len() < EXTERNAL_MCP_MAX_RESPONSE_BYTES);
        assert!(sanitize_and_validate_call_result(img_over_bytes.as_bytes(), "c-img-over").is_err());
    }

    #[cfg(unix)]
    mod unix_integration_tests {
        use super::*;
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;
        use tokio::sync::Notify;

        type OpNotifyPair = (Arc<Notify>, Arc<Notify>);

        struct MockProvider {
            descriptor_path: PathBuf,
            sock_path: PathBuf,
            task: tokio::task::JoinHandle<()>,
            op_notifiers: Arc<Mutex<HashMap<String, OpNotifyPair>>>,
            tool_call_count: Arc<AtomicUsize>,
            slow_op_entered_count: Arc<AtomicUsize>,
        }

        impl MockProvider {
            async fn start(
                dir: &Path,
                source_id: &str,
                delay_call_ms: u64,
            ) -> Self {
                let tools = vec![
                    json!({
                        "name": "echo_data",
                        "description": "Echo text and sample image",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "msg": { "type": "string" } }
                        },
                        "accessClass": "view"
                    }),
                    json!({
                        "name": "slow_op",
                        "description": "Sleeps before responding",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "opId": { "type": "string" } }
                        }
                    }),
                    json!({
                        "name": "huge_reply",
                        "description": "Returns oversized reply",
                        "inputSchema": { "type": "object" }
                    }),
                ];
                Self::start_with_tools(dir, source_id, delay_call_ms, tools).await
            }

            async fn start_with_tools(
                dir: &Path,
                source_id: &str,
                delay_call_ms: u64,
                tools: Vec<Value>,
            ) -> Self {
                let sock_path = derive_unix_socket_path(dir, source_id).unwrap();
                let _ = std::fs::remove_file(&sock_path);
                let listener = UnixListener::bind(&sock_path).unwrap();
                let sid = source_id.to_string();
                let op_notifiers: Arc<Mutex<HashMap<String, OpNotifyPair>>> =
                    Arc::new(Mutex::new(HashMap::new()));
                let tool_call_count = Arc::new(AtomicUsize::new(0));
                let slow_op_entered_count = Arc::new(AtomicUsize::new(0));
                let notifiers_loop = op_notifiers.clone();
                let call_cnt_loop = tool_call_count.clone();
                let slow_cnt_loop = slow_op_entered_count.clone();
                let tools_arc = Arc::new(tools);
                let task = tokio::spawn(async move {
                    loop {
                        let Ok((stream, _)) = listener.accept().await else {
                            break;
                        };
                        let sid = sid.clone();
                        let notifiers = notifiers_loop.clone();
                        let call_cnt = call_cnt_loop.clone();
                        let slow_cnt = slow_cnt_loop.clone();
                        let tools_resp = tools_arc.clone();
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
                                        "tools": tools_resp.as_ref()
                                    }
                                }),
                                "tools/call" => {
                                    call_cnt.fetch_add(1, Ordering::SeqCst);
                                    let tool = req["params"]["toolName"].as_str().unwrap_or("");
                                    if tool == "slow_op" {
                                        slow_cnt.fetch_add(1, Ordering::SeqCst);
                                        let op_id = req["params"]["arguments"]["opId"]
                                            .as_str()
                                            .unwrap_or("")
                                            .to_string();
                                        let pair = {
                                            let map = notifiers.lock().await;
                                            map.get(&op_id).cloned()
                                        };
                                        if let Some((entered, _)) = &pair {
                                            entered.notify_one();
                                        }
                                        let mut drain = [0u8; 64];
                                        tokio::select! {
                                            _ = tokio::time::sleep(Duration::from_millis(delay_call_ms)) => {
                                                json!({
                                                    "version": 1, "id": id, "ok": true,
                                                    "result": { "content": [{ "type": "text", "text": "done" }] }
                                                })
                                            }
                                            _ = reader.read(&mut drain) => {
                                                if let Some((_, eof)) = &pair {
                                                    eof.notify_one();
                                                }
                                                return;
                                            }
                                        }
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
                                                    { "type": "text", "text": format!("{sid}:{tool}:{msg}") },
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
                    descriptor_path,
                    sock_path,
                    task,
                    op_notifiers,
                    tool_call_count,
                    slow_op_entered_count,
                }
            }

            async fn register_op(&self, op_id: &str) -> OpNotifyPair {
                let pair = (Arc::new(Notify::new()), Arc::new(Notify::new()));
                self.op_notifiers
                    .lock()
                    .await
                    .insert(op_id.to_string(), pair.clone());
                pair
            }

            fn stop(self) {
                self.task.abort();
                let _ = std::fs::remove_file(&self.descriptor_path);
                let _ = std::fs::remove_file(&self.sock_path);
            }
        }

        #[tokio::test]
        async fn end_to_end_unseen_auth_true_v1_wire_cancel_and_reauth() {
            let dir = short_unix_socket_test_dir("e2e");
            let provider = MockProvider::start(&dir, "mock-prov-1", 10_000).await;
            let mgr = Arc::new(ExternalMcpManager::with_dir_override(Some(dir.clone())));
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            // Simulate real WS flow: watch starts false, heartbeat_ack sends true WITHOUT consuming auth_rx.
            let (auth_tx, auth_rx) = watch::channel(false);
            let _ = auth_tx.send(true);

            // 1. Initial discovery emits catalog; repeat unchanged emits nothing
            let emitted = mgr.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            assert_eq!(emitted["type"], EXTERNAL_MCP_CATALOG_MSG);
            assert_eq!(emitted["sources"].as_array().unwrap().len(), 1);
            assert!(mgr.refresh_and_emit(&out_tx, &auth_rx).await.is_none());
            let _cat = out_rx.recv().await.unwrap();

            // 2. Round-trip text + base64 image call with UNSEEN auth=true MUST succeed with v1 `result` shape
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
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
            let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(res["type"], EXTERNAL_MCP_RESULT_MSG);
            assert_eq!(res["correlationId"], "corr-ok");
            assert_eq!(res["ok"], true, "{res}");
            assert_eq!(res["result"]["content"][0]["text"], "mock-prov-1:echo_data:ping");
            assert_eq!(res["result"]["content"][1]["type"], "image");
            assert_eq!(res["result"]["content"][1]["mimeType"], "image/png");
            assert_eq!(res["result"]["structuredContent"]["echo"], "ping");
            assert_eq!(res["result"]["isError"], false);

            // 3. Unknown source, unknown tool (blocked before reaching provider), & oversized reply
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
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
            assert!(bad_src["error"].as_str().unwrap().starts_with("unknown_source"));

            let calls_before_unknown_tool = provider.tool_call_count.load(Ordering::SeqCst);
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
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
            assert!(bad_tool["error"].as_str().unwrap().starts_with("unknown_tool"));
            assert_eq!(
                provider.tool_call_count.load(Ordering::SeqCst),
                calls_before_unknown_tool,
                "unknown_tool must be rejected by edge allowlist without calling provider"
            );

            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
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
            let huge_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(huge_res["ok"], false);
            assert!(huge_res["error"].as_str().unwrap().starts_with("response_too_large"));

            // 4. Timeout enforced (1000ms vs 10s slow_op) with its own per-RPC notifier pair
            let (timeout_entered, _timeout_eof) = provider.register_op("timeout-op").await;
            let timeout_entered_wait = timeout_entered.notified();
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
                    "correlationId": "corr-timeout",
                    "sourceId": "mock-prov-1",
                    "toolName": "slow_op",
                    "arguments": { "opId": "timeout-op" },
                    "timeoutMs": 1000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), timeout_entered_wait)
                .await
                .unwrap();
            assert_eq!(provider.slow_op_entered_count.load(Ordering::SeqCst), 1);
            let timeout_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(timeout_res["ok"], false);
            assert!(timeout_res["error"].as_str().unwrap().starts_with("timeout"));
            assert_eq!(mgr.available_permits(), EXTERNAL_MCP_MAX_CONCURRENT_INVOKES);

            // 5. Real auth revocation after RPC entered: socket drops promptly, permit released, no late reply
            let (revoke_entered, revoke_eof) = provider.register_op("revoke-op").await;
            let entered_wait = revoke_entered.notified();
            let eof_wait = revoke_eof.notified();
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
                    "correlationId": "corr-revoked",
                    "sourceId": "mock-prov-1",
                    "toolName": "slow_op",
                    "arguments": { "opId": "revoke-op" },
                    "timeoutMs": 10000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), entered_wait)
                .await
                .unwrap();
            assert_eq!(provider.slow_op_entered_count.load(Ordering::SeqCst), 2);
            let _ = auth_tx.send(false);
            tokio::time::timeout(Duration::from_secs(2), eof_wait)
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(mgr.available_permits(), EXTERNAL_MCP_MAX_CONCURRENT_INVOKES);
            assert!(out_rx.try_recv().is_err());

            // 6. Re-auth succeeds and disconnect cancel_all also drops an active RPC
            let _ = auth_tx.send(true);
            let (disc_entered, disc_eof) = provider.register_op("disconnect-op").await;
            let entered_wait2 = disc_entered.notified();
            let eof_wait2 = disc_eof.notified();
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
                    "correlationId": "corr-disc",
                    "sourceId": "mock-prov-1",
                    "toolName": "slow_op",
                    "arguments": { "opId": "disconnect-op" },
                    "timeoutMs": 10000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), entered_wait2)
                .await
                .unwrap();
            assert_eq!(provider.slow_op_entered_count.load(Ordering::SeqCst), 3);
            mgr.cancel_all().await;
            tokio::time::timeout(Duration::from_secs(2), eof_wait2)
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(mgr.available_permits(), EXTERNAL_MCP_MAX_CONCURRENT_INVOKES);
            assert!(out_rx.try_recv().is_err());

            // 7. Subsequent normal invoke after re-auth + cancel succeeds, then provider exit clears catalog
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
                    "correlationId": "corr-after-reauth",
                    "sourceId": "mock-prov-1",
                    "toolName": "echo_data",
                    "arguments": { "msg": "back" },
                    "timeoutMs": 5000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let after = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(after["ok"], true);
            assert_eq!(after["result"]["content"][0]["text"], "mock-prov-1:echo_data:back");

            provider.stop();
            let cleared = mgr.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            assert_eq!(cleared["type"], EXTERNAL_MCP_CATALOG_MSG);
            assert_eq!(cleared["sources"].as_array().unwrap().len(), 0);
            assert!(mgr.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn refresh_and_emit_deduplicates_before_global_tool_budget_and_caps_at_128() {
            let mk_tools = |prefix: &str, count: usize| -> Vec<Value> {
                (0..count)
                    .map(|i| {
                        json!({
                            "name": format!("{prefix}_{i:02}"),
                            "description": "d",
                            "inputSchema": { "type": "object" },
                        })
                    })
                    .collect()
            };

            // Case 1: 64 shared tools in src-a & src-b + 1 unique tool in src-c -> MUST publish 65 tools
            let dedup_dir = short_unix_socket_test_dir("d65");
            let prov_a =
                MockProvider::start_with_tools(&dedup_dir, "src-a", 10, mk_tools("shared", 64))
                    .await;
            let prov_b =
                MockProvider::start_with_tools(&dedup_dir, "src-b", 10, mk_tools("shared", 64))
                    .await;
            let prov_c =
                MockProvider::start_with_tools(&dedup_dir, "src-c", 10, mk_tools("only_c", 1))
                    .await;
            let mgr = Arc::new(ExternalMcpManager::with_dir_override(Some(dedup_dir.clone())));
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);

            let emitted = mgr.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            let _ = out_rx.recv().await.unwrap();
            let sources = emitted["sources"].as_array().unwrap();
            assert_eq!(sources.len(), 2, "src-b should be omitted after dedup: {sources:?}");
            assert_eq!(sources[0]["sourceId"], "src-a");
            assert_eq!(sources[0]["tools"].as_array().unwrap().len(), 64);
            assert_eq!(sources[1]["sourceId"], "src-c");
            assert_eq!(sources[1]["tools"].as_array().unwrap().len(), 1);
            assert_eq!(sources[1]["tools"][0]["name"], "only_c_00");

            // Invoking src-c's unique tool succeeds
            mgr.dispatch(
                json!({
                    "type": EXTERNAL_MCP_INVOKE_MSG,
                    "version": 1,
                    "correlationId": "corr-src-c",
                    "sourceId": "src-c",
                    "toolName": "only_c_00",
                    "arguments": { "msg": "ok" },
                    "timeoutMs": 3000,
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let c_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(c_res["ok"], true, "{c_res}");
            assert_eq!(c_res["result"]["content"][0]["text"], "src-c:only_c_00:ok");

            prov_a.stop();
            prov_b.stop();
            prov_c.stop();
            let _ = std::fs::remove_dir_all(&dedup_dir);

            // Case 2: 64 unique in src-a + 64 unique in src-b + 1 unique in src-c -> MUST cap at 128
            let cap_dir = short_unix_socket_test_dir("c128");
            let cap_a =
                MockProvider::start_with_tools(&cap_dir, "src-a", 10, mk_tools("tool_a", 64)).await;
            let cap_b =
                MockProvider::start_with_tools(&cap_dir, "src-b", 10, mk_tools("tool_b", 64)).await;
            let cap_c =
                MockProvider::start_with_tools(&cap_dir, "src-c", 10, mk_tools("tool_c", 1)).await;
            let mgr_cap = Arc::new(ExternalMcpManager::with_dir_override(Some(cap_dir.clone())));
            let cap_emitted = mgr_cap.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            let cap_sources = cap_emitted["sources"].as_array().unwrap();
            assert_eq!(cap_sources.len(), 2, "src-c must be dropped at 128-tool cap");
            assert_eq!(cap_sources[0]["sourceId"], "src-a");
            assert_eq!(cap_sources[0]["tools"].as_array().unwrap().len(), 64);
            assert_eq!(cap_sources[1]["sourceId"], "src-b");
            assert_eq!(cap_sources[1]["tools"].as_array().unwrap().len(), 64);

            cap_a.stop();
            cap_b.stop();
            cap_c.stop();
            let _ = std::fs::remove_dir_all(&cap_dir);
        }

        #[tokio::test]
        async fn rejects_symlinks_with_trailing_slashes_and_handles_fifo_without_blocking() {
            let real_dir = short_unix_socket_test_dir("real");
            let sym_parent = short_unix_socket_test_dir("symp");
            let sym_dir = sym_parent.join("link");
            symlink(&real_dir, &sym_dir).unwrap();

            // Place a writerless FIFO named aaa_trap.json alongside a healthy provider
            let fifo_path = real_dir.join("aaa_trap.json");
            let c_fifo = CString::new(fifo_path.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);

            let provider = MockProvider::start(&real_dir, "sym-prov", 10).await;
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);

            // Symlinked directory rejected in ALL forms: link, link/, link/., link/./
            for candidate in [
                sym_dir.clone(),
                PathBuf::from(format!("{}/", sym_dir.display())),
                PathBuf::from(format!("{}/.", sym_dir.display())),
                PathBuf::from(format!("{}/./", sym_dir.display())),
            ] {
                let mgr = ExternalMcpManager::with_dir_override(Some(candidate));
                assert!(mgr.refresh_and_emit(&out_tx, &auth_rx).await.is_none());
            }

            // Real directory with trailing slash / dot succeeds promptly despite writerless FIFO
            let real_slash = PathBuf::from(format!("{}/.", real_dir.display()));
            let mgr_ok = Arc::new(ExternalMcpManager::with_dir_override(Some(real_slash)));
            let emitted = tokio::time::timeout(
                Duration::from_secs(3),
                mgr_ok.refresh_and_emit(&out_tx, &auth_rx),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(emitted["sources"][0]["sourceId"], "sym-prov");

            // Symlinked descriptor and symlinked socket rejected
            let other_dir = short_unix_socket_test_dir("oth");
            symlink(&provider.descriptor_path, other_dir.join("sym-prov.json")).unwrap();
            symlink(&provider.sock_path, other_dir.join("sym-prov.sock")).unwrap();
            let mgr_sym_file = ExternalMcpManager::with_dir_override(Some(other_dir.clone()));
            assert!(mgr_sym_file.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            let sock_sym_dir = short_unix_socket_test_dir("ssym");
            std::fs::copy(&provider.descriptor_path, sock_sym_dir.join("sym-prov.json")).unwrap();
            symlink(&provider.sock_path, sock_sym_dir.join("sym-prov.sock")).unwrap();
            let mgr_sym_sock = ExternalMcpManager::with_dir_override(Some(sock_sym_dir.clone()));
            assert!(mgr_sym_sock.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            // Empty override disables discovery cleanly
            let mgr_empty = ExternalMcpManager::with_dir_override(Some(PathBuf::new()));
            assert!(mgr_empty.refresh_and_emit(&out_tx, &auth_rx).await.is_none());

            let _ = out_rx.try_recv();
            provider.stop();
            let _ = std::fs::remove_dir_all(&real_dir);
            let _ = std::fs::remove_dir_all(&sym_parent);
            let _ = std::fs::remove_dir_all(&other_dir);
            let _ = std::fs::remove_dir_all(&sock_sym_dir);
        }

        #[test]
        fn short_unix_socket_test_dir_stays_under_macos_sun_len() {
            let dir = short_unix_socket_test_dir("e2e");
            let sock = derive_unix_socket_path(&dir, "mock-prov-1").unwrap();
            let sock_len = sock.as_os_str().len();
            let _ = std::fs::remove_dir_all(&dir);
            assert!(
                sock_len < 96,
                "expected derived socket path < 96 bytes (got {sock_len}: {})",
                sock.display()
            );

            let long_macos_tmp = Path::new("/var/folders/xx/123456789012345678901234567890/T/");
            let picked_long = pick_short_unix_socket_test_base(long_macos_tmp);
            assert!(
                picked_long.as_os_str().len() <= 20,
                "expected short fallback base <= 20 bytes (got {})",
                picked_long.display()
            );
            assert_ne!(picked_long, long_macos_tmp);

            let short_tmp = Path::new("/tmp");
            assert_eq!(pick_short_unix_socket_test_base(short_tmp), short_tmp);
        }
    }
}

#[cfg(all(test, unix))]
fn pick_short_unix_socket_test_base(candidate_temp_dir: &Path) -> PathBuf {
    if candidate_temp_dir.as_os_str().len() <= 20 {
        candidate_temp_dir.to_path_buf()
    } else {
        std::fs::canonicalize(Path::new("/tmp")).unwrap_or_else(|_| PathBuf::from("/tmp"))
    }
}

#[cfg(all(test, unix))]
pub(crate) fn short_unix_socket_test_dir(tag: &str) -> PathBuf {
    let base = pick_short_unix_socket_test_base(&std::env::temp_dir());
    let short_tag: String = tag.chars().take(4).collect();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let p = base.join(format!("em_{short_tag}_{}", &id[..8]));
    std::fs::create_dir_all(&p).unwrap();
    p
}
