use serde::{Deserialize, Serialize};
use std::fmt;

pub const PROTOCOL_VERSION: u32 = 1;
pub const BRIDGE_BINARY_NAME: &str = "imcodes-aikvm-bridge";
pub const BRIDGE_DISPLAY_NAME: &str = "IM.codes AIKVM Bridge";
pub const BRIDGE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Default Linux ConfigFS composite gadget VID/PID used by IM.codes standalone `v4l2_hid` gadgets.
pub const DEFAULT_USB_VID: u16 = 0x1d6b;
pub const DEFAULT_USB_PID: u16 = 0x0104;

pub const OP_PING: &str = "ping";
pub const OP_GET_UI_TREE: &str = "get_ui_tree";
pub const OP_TYPE_TEXT: &str = "type_text";
pub const OP_SET_CLIPBOARD: &str = "set_clipboard";

pub const CAP_UI_TREE: &str = "ui_tree";
pub const CAP_TYPE_TEXT: &str = "type_text";
pub const CAP_SET_CLIPBOARD: &str = "set_clipboard";

pub const MAX_TYPE_TEXT_BYTES: usize = 4_096;
pub const VK_TAB: u16 = 0x09;
pub const VK_RETURN: u16 = 0x0D;

pub const SCOPE_FOREGROUND: &str = "foreground";
pub const SCOPE_DESKTOP: &str = "desktop";

pub const DEFAULT_MAX_DEPTH: u32 = 6;
pub const MIN_MAX_DEPTH: u32 = 1;
pub const MAX_MAX_DEPTH: u32 = 12;

pub const DEFAULT_MAX_NODES: usize = 200;
pub const MIN_MAX_NODES: usize = 1;
pub const MAX_MAX_NODES: usize = 500;

/// Conservative default byte cap so serialized UIA JSON fits well inside OCU text limits
/// and transfers rapidly over USB CDC-ACM serial.
pub const DEFAULT_MAX_BYTES: usize = 96 * 1024;
pub const MIN_MAX_BYTES: usize = 4 * 1024;
pub const MAX_MAX_BYTES: usize = 224 * 1024;

/// Hard upper bound for a single NDJSON line frame (including trailing `\n`).
pub const MAX_FRAME_BYTES: usize = 256 * 1024;
pub const MAX_NODE_STRING_CHARS: usize = 256;
pub const MAX_REQUEST_ID_CHARS: usize = 128;

pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 5_000;
pub const MAX_REQUEST_TIMEOUT_MS: u64 = 5_000;

pub const ERR_INVALID_REQUEST: &str = "invalid_request";
pub const ERR_UNSUPPORTED_OP: &str = "unsupported_op";
pub const ERR_UIA_UNAVAILABLE: &str = "uia_unavailable";
pub const ERR_UIA_FAILED: &str = "uia_failed";
pub const ERR_INPUT_BLOCKED: &str = "input_blocked";
pub const ERR_CLIPBOARD_BUSY: &str = "clipboard_busy";
pub const ERR_PARTIAL_DELIVERY: &str = "direct_input_partial_delivery";
pub const ERR_FRAME_TOO_LARGE: &str = "frame_too_large";
pub const ERR_TIMEOUT: &str = "timeout";

/// Validates `OP_TYPE_TEXT` payloads (non-empty UTF-8 bounded by `MAX_TYPE_TEXT_BYTES`).
pub fn validate_type_text(text: &str) -> Result<&str, &'static str> {
    if text.is_empty() {
        return Err("type_text payload must not be empty");
    }
    if text.len() > MAX_TYPE_TEXT_BYTES {
        return Err("type_text payload exceeds maximum byte length");
    }
    Ok(text)
}

/// Logical keystroke unit emitted by `encode_type_text_events`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeTextEvent {
    /// A single UTF-16 code unit sent with `KEYEVENTF_UNICODE`.
    UnicodeUnit(u16),
    /// A Windows virtual-key code (`VK_RETURN`, `VK_TAB`).
    VirtualKey(u16),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeTextSendError {
    /// Backend does not support `OP_TYPE_TEXT` (safe to fall back to HID).
    Unsupported(String),
    /// Rejected before the first event was posted (e.g., UIPI / access denied; safe to fall back to HID).
    Blocked(String),
    /// Failed after at least one event was already posted (MUST NOT replay via HID).
    PartialDelivery(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetClipboardError {
    /// Backend does not support `OP_SET_CLIPBOARD` (safe to fall back).
    Unsupported(String),
    /// Clipboard is temporarily held by another process (safe to fall back before any paste).
    Busy(String),
    /// Clipboard write failed after opening/emptying (fail closed, do not replay).
    Failed(String),
}

/// Encodes UTF-8 text as Windows `CF_UNICODETEXT` UTF-16LE with CRLF line endings and a trailing NUL.
/// Preserves UTF-16 surrogate pairs (e.g., emoji) intact.
pub fn encode_clipboard_utf16_nul(text: &str) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len() + 1);
    let mut chars = text.chars().peekable();
    let mut utf16_buf = [0u16; 2];
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(b'\r' as u16);
                out.push(b'\n' as u16);
            }
            '\n' => {
                out.push(b'\r' as u16);
                out.push(b'\n' as u16);
            }
            other => {
                for unit in other.encode_utf16(&mut utf16_buf) {
                    out.push(*unit);
                }
            }
        }
    }
    out.push(0);
    out
}

/// Encodes UTF-8 text into Windows `SendInput` units:
/// - `\r\n`, `\r`, `\n` -> single `VirtualKey(VK_RETURN)`
/// - `\t` -> `VirtualKey(VK_TAB)`
/// - all other chars -> UTF-16 code units (preserving surrogate pairs intact)
pub fn encode_type_text_events(text: &str) -> Vec<TypeTextEvent> {
    let mut out = Vec::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut utf16_buf = [0u16; 2];
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(TypeTextEvent::VirtualKey(VK_RETURN));
            }
            '\n' => out.push(TypeTextEvent::VirtualKey(VK_RETURN)),
            '\t' => out.push(TypeTextEvent::VirtualKey(VK_TAB)),
            other => {
                for unit in other.encode_utf16(&mut utf16_buf) {
                    out.push(TypeTextEvent::UnicodeUnit(*unit));
                }
            }
        }
    }
    out
}

/// Sends encoded `TypeTextEvent` pairs in bounded batches without splitting UTF-16 surrogate pairs.
/// Returns `Blocked` only when zero events have been dispatched; returns `PartialDelivery` once
/// any event has been posted so callers never replay via HID.
pub fn send_type_text_events<F>(
    events: &[TypeTextEvent],
    max_events_per_batch: usize,
    mut send_batch: F,
) -> Result<(), TypeTextSendError>
where
    F: FnMut(&[(TypeTextEvent, bool)]) -> Result<usize, String>,
{
    if events.is_empty() {
        return Ok(());
    }
    let batch_cap = max_events_per_batch.max(2);
    let mut idx = 0usize;
    let mut total_sent = 0usize;
    let mut batch: Vec<(TypeTextEvent, bool)> = Vec::new();
    while idx < events.len() {
        batch.clear();
        while idx < events.len() {
            let ev = events[idx];
            let is_high_surrogate = matches!(ev, TypeTextEvent::UnicodeUnit(u) if (0xD800..=0xDBFF).contains(&u));
            let need_units = if is_high_surrogate && idx + 1 < events.len() {
                2
            } else {
                1
            };
            let need_inputs = need_units * 2;
            if !batch.is_empty() && batch.len() + need_inputs > batch_cap {
                break;
            }
            batch.push((ev, false));
            batch.push((ev, true));
            idx += 1;
            if need_units == 2 {
                let lo = events[idx];
                batch.push((lo, false));
                batch.push((lo, true));
                idx += 1;
            }
        }
        match send_batch(&batch) {
            Ok(sent) if sent == batch.len() => {
                total_sent += sent;
            }
            Ok(sent) => {
                if total_sent == 0 && sent == 0 {
                    return Err(TypeTextSendError::Blocked(
                        "SendInput dispatched 0 events (possibly blocked by UIPI)".to_string(),
                    ));
                }
                // Best-effort release if SendInput stopped right after a key-down.
                if sent > 0 && sent % 2 == 1 {
                    if let Some((ev, false)) = batch.get(sent - 1).copied() {
                        let _ = send_batch(&[(ev, true)]);
                    }
                }
                return Err(TypeTextSendError::PartialDelivery(format!(
                    "SendInput stopped after {} of {} inputs",
                    total_sent + sent,
                    events.len() * 2
                )));
            }
            Err(msg) => {
                if total_sent == 0 {
                    return Err(TypeTextSendError::Blocked(msg));
                }
                return Err(TypeTextSendError::PartialDelivery(format!(
                    "SendInput failed after {total_sent} inputs: {msg}"
                )));
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    FrameTooLarge { len: usize, max: usize },
    Serialize(String),
    Deserialize(String),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FrameTooLarge { len, max } => {
                write!(f, "Bridge frame size {len} exceeds maximum {max} bytes")
            }
            Self::Serialize(msg) => write!(f, "Bridge frame serialize failed: {msg}"),
            Self::Deserialize(msg) => write!(f, "Bridge frame deserialize failed: {msg}"),
        }
    }
}

impl std::error::Error for ProtocolError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TreeLimits {
    pub max_depth: u32,
    pub max_nodes: usize,
    pub max_bytes: usize,
}

impl Default for TreeLimits {
    fn default() -> Self {
        Self {
            max_depth: DEFAULT_MAX_DEPTH,
            max_nodes: DEFAULT_MAX_NODES,
            max_bytes: DEFAULT_MAX_BYTES,
        }
    }
}

pub fn clamp_tree_limits(
    max_depth: Option<u32>,
    max_nodes: Option<usize>,
    max_bytes: Option<usize>,
) -> TreeLimits {
    TreeLimits {
        max_depth: max_depth
            .unwrap_or(DEFAULT_MAX_DEPTH)
            .clamp(MIN_MAX_DEPTH, MAX_MAX_DEPTH),
        max_nodes: max_nodes
            .unwrap_or(DEFAULT_MAX_NODES)
            .clamp(MIN_MAX_NODES, MAX_MAX_NODES),
        max_bytes: max_bytes
            .unwrap_or(DEFAULT_MAX_BYTES)
            .clamp(MIN_MAX_BYTES, MAX_MAX_BYTES),
    }
}

pub fn normalize_scope(scope: Option<&str>) -> &'static str {
    match scope.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some(SCOPE_DESKTOP) => SCOPE_DESKTOP,
        _ => SCOPE_FOREGROUND,
    }
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            break;
        }
        out.push(ch);
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBounds {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNode {
    pub role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub class_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub automation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub focused: bool,
    #[serde(default)]
    pub offscreen: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<UiBounds>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<UiNode>,
}

fn default_true() -> bool {
    true
}

impl UiNode {
    pub fn sanitize_strings(&mut self) {
        self.role = truncate_chars(self.role.trim(), 64);
        if self.role.is_empty() {
            self.role = "unknown".to_string();
        }
        self.name = truncate_chars(&self.name, MAX_NODE_STRING_CHARS);
        self.class_name = truncate_chars(&self.class_name, MAX_NODE_STRING_CHARS);
        self.automation_id = truncate_chars(&self.automation_id, MAX_NODE_STRING_CHARS);
        for child in &mut self.children {
            child.sanitize_strings();
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRequest {
    pub v: u32,
    pub id: String,
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_nodes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl BridgeRequest {
    pub fn ping(id: impl Into<String>) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: truncate_chars(&id.into(), MAX_REQUEST_ID_CHARS),
            op: OP_PING.to_string(),
            max_depth: None,
            max_nodes: None,
            max_bytes: None,
            scope: None,
            text: None,
        }
    }

    pub fn get_ui_tree(
        id: impl Into<String>,
        limits: TreeLimits,
        scope: impl Into<String>,
    ) -> Self {
        let clamped = clamp_tree_limits(
            Some(limits.max_depth),
            Some(limits.max_nodes),
            Some(limits.max_bytes),
        );
        Self {
            v: PROTOCOL_VERSION,
            id: truncate_chars(&id.into(), MAX_REQUEST_ID_CHARS),
            op: OP_GET_UI_TREE.to_string(),
            max_depth: Some(clamped.max_depth),
            max_nodes: Some(clamped.max_nodes),
            max_bytes: Some(clamped.max_bytes),
            scope: Some(normalize_scope(Some(&scope.into())).to_string()),
            text: None,
        }
    }

    pub fn type_text(id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: truncate_chars(&id.into(), MAX_REQUEST_ID_CHARS),
            op: OP_TYPE_TEXT.to_string(),
            max_depth: None,
            max_nodes: None,
            max_bytes: None,
            scope: None,
            text: Some(text.into()),
        }
    }

    pub fn set_clipboard(id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: truncate_chars(&id.into(), MAX_REQUEST_ID_CHARS),
            op: OP_SET_CLIPBOARD.to_string(),
            max_depth: None,
            max_nodes: None,
            max_bytes: None,
            scope: None,
            text: Some(text.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeResponse {
    pub v: u32,
    pub id: String,
    pub ok: bool,
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_access: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elevated: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_count: Option<usize>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub partial: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<UiNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl BridgeResponse {
    pub fn ok_ping(id: String, os: &str, ui_access: bool, elevated: bool) -> Self {
        Self::ok_ping_with_caps(id, os, ui_access, elevated, Vec::new())
    }

    pub fn ok_ping_with_caps(
        id: String,
        os: &str,
        ui_access: bool,
        elevated: bool,
        capabilities: Vec<String>,
    ) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id,
            ok: true,
            op: OP_PING.to_string(),
            version: Some(BRIDGE_VERSION.to_string()),
            os: Some(os.to_string()),
            ui_access: Some(ui_access),
            elevated: Some(elevated),
            capabilities,
            app: None,
            window_title: None,
            pid: None,
            node_count: None,
            truncated: false,
            partial: false,
            tree: None,
            error: None,
            message: None,
        }
    }

    pub fn ok_type_text(id: String, ui_access: bool) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id,
            ok: true,
            op: OP_TYPE_TEXT.to_string(),
            version: Some(BRIDGE_VERSION.to_string()),
            os: None,
            ui_access: Some(ui_access),
            elevated: None,
            capabilities: Vec::new(),
            app: None,
            window_title: None,
            pid: None,
            node_count: None,
            truncated: false,
            partial: false,
            tree: None,
            error: None,
            message: None,
        }
    }

    pub fn ok_set_clipboard(id: String, ui_access: bool) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id,
            ok: true,
            op: OP_SET_CLIPBOARD.to_string(),
            version: Some(BRIDGE_VERSION.to_string()),
            os: None,
            ui_access: Some(ui_access),
            elevated: None,
            capabilities: Vec::new(),
            app: None,
            window_title: None,
            pid: None,
            node_count: None,
            truncated: false,
            partial: false,
            tree: None,
            error: None,
            message: None,
        }
    }

    pub fn has_capability(&self, cap: &str) -> bool {
        self.capabilities.iter().any(|c| c == cap)
    }

    pub fn ok_tree(
        id: String,
        ui_access: bool,
        app: Option<String>,
        window_title: Option<String>,
        pid: Option<u32>,
        tree: UiNode,
        limits: TreeLimits,
        mut truncated: bool,
    ) -> Self {
        let mut root = tree;
        root.sanitize_strings();
        let (bounded, count, cap_hit) = truncate_ui_tree_to_budget(root, limits);
        truncated |= cap_hit;
        Self {
            v: PROTOCOL_VERSION,
            id,
            ok: true,
            op: OP_GET_UI_TREE.to_string(),
            version: Some(BRIDGE_VERSION.to_string()),
            os: None,
            ui_access: Some(ui_access),
            elevated: None,
            capabilities: Vec::new(),
            app: app.map(|s| truncate_chars(&s, MAX_NODE_STRING_CHARS)),
            window_title: window_title.map(|s| truncate_chars(&s, MAX_NODE_STRING_CHARS)),
            pid,
            node_count: Some(count),
            truncated,
            partial: false,
            tree: Some(bounded),
            error: None,
            message: None,
        }
    }

    pub fn err(
        id: String,
        op: String,
        code: &str,
        message: impl Into<String>,
    ) -> Self {
        Self::err_inner(id, op, code, message, false)
    }

    pub fn err_partial(
        id: String,
        op: String,
        code: &str,
        message: impl Into<String>,
    ) -> Self {
        Self::err_inner(id, op, code, message, true)
    }

    fn err_inner(
        id: String,
        op: String,
        code: &str,
        message: impl Into<String>,
        partial: bool,
    ) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id,
            ok: false,
            op,
            version: None,
            os: None,
            ui_access: None,
            elevated: None,
            capabilities: Vec::new(),
            app: None,
            window_title: None,
            pid: None,
            node_count: None,
            truncated: false,
            partial,
            tree: None,
            error: Some(code.to_string()),
            message: Some(truncate_chars(&message.into(), 512)),
        }
    }
}

/// Encodes a protocol message as a single bounded NDJSON line ending with `\n`.
pub fn encode_frame<T: Serialize>(msg: &T) -> Result<Vec<u8>, ProtocolError> {
    let mut bytes = serde_json::to_vec(msg)
        .map_err(|e| ProtocolError::Serialize(e.to_string()))?;
    bytes.push(b'\n');
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            len: bytes.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    Ok(bytes)
}

/// Incremental NDJSON frame decoder that protects against unbounded lines and USB serial noise.
pub struct LineFrameDecoder {
    buf: Vec<u8>,
    max_frame_bytes: usize,
    dropping_oversize: bool,
}

impl Default for LineFrameDecoder {
    fn default() -> Self {
        Self::new(MAX_FRAME_BYTES)
    }
}

impl LineFrameDecoder {
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            buf: Vec::new(),
            max_frame_bytes: max_frame_bytes.max(16),
            dropping_oversize: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<Result<Vec<u8>, ProtocolError>> {
        let mut frames = Vec::new();
        for &b in chunk {
            if b == b'\n' {
                if self.dropping_oversize {
                    self.dropping_oversize = false;
                    self.buf.clear();
                    frames.push(Err(ProtocolError::FrameTooLarge {
                        len: self.max_frame_bytes + 1,
                        max: self.max_frame_bytes,
                    }));
                } else {
                    while self.buf.last() == Some(&b'\r') {
                        self.buf.pop();
                    }
                    if !self.buf.is_empty() {
                        frames.push(Ok(std::mem::take(&mut self.buf)));
                    }
                }
                continue;
            }
            if self.dropping_oversize {
                continue;
            }
            if self.buf.len() + 1 >= self.max_frame_bytes {
                self.buf.clear();
                self.dropping_oversize = true;
                continue;
            }
            self.buf.push(b);
        }
        frames
    }
}

pub fn decode_frame<T: for<'de> Deserialize<'de>>(line: &[u8]) -> Result<T, ProtocolError> {
    if line.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            len: line.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    serde_json::from_slice(line).map_err(|e| ProtocolError::Deserialize(e.to_string()))
}

fn trim_tree_depth_and_nodes(
    node: &UiNode,
    depth: u32,
    limits: TreeLimits,
    count: &mut usize,
    truncated: &mut bool,
) -> Option<UiNode> {
    if *count >= limits.max_nodes {
        *truncated = true;
        return None;
    }
    *count += 1;
    let mut out = UiNode {
        role: node.role.clone(),
        name: node.name.clone(),
        class_name: node.class_name.clone(),
        automation_id: node.automation_id.clone(),
        pid: node.pid,
        enabled: node.enabled,
        focused: node.focused,
        offscreen: node.offscreen,
        bounds: node.bounds.clone(),
        children: Vec::new(),
    };
    if !node.children.is_empty() {
        if depth >= limits.max_depth {
            *truncated = true;
        } else {
            for child in &node.children {
                if let Some(kept) = trim_tree_depth_and_nodes(child, depth + 1, limits, count, truncated) {
                    out.children.push(kept);
                } else {
                    break;
                }
            }
        }
    }
    Some(out)
}

fn prune_last_deep_leaf(node: &mut UiNode) -> bool {
    while let Some(last) = node.children.last_mut() {
        if !last.children.is_empty() {
            if prune_last_deep_leaf(last) {
                return true;
            }
        }
        node.children.pop();
        return true;
    }
    false
}

fn count_nodes(node: &UiNode) -> usize {
    1 + node.children.iter().map(count_nodes).sum::<usize>()
}

/// Bounds a `UiNode` tree by `max_depth`, `max_nodes`, and serialized JSON `max_bytes`.
pub fn truncate_ui_tree_to_budget(root: UiNode, limits: TreeLimits) -> (UiNode, usize, bool) {
    let clamped = clamp_tree_limits(
        Some(limits.max_depth),
        Some(limits.max_nodes),
        Some(limits.max_bytes),
    );
    let mut count = 0usize;
    let mut truncated = false;
    let mut bounded = trim_tree_depth_and_nodes(&root, 0, clamped, &mut count, &mut truncated)
        .unwrap_or(UiNode {
            role: "window".to_string(),
            name: String::new(),
            class_name: String::new(),
            automation_id: String::new(),
            pid: None,
            enabled: true,
            focused: false,
            offscreen: false,
            bounds: None,
            children: Vec::new(),
        });

    // Enforce serialized byte budget strictly by dropping rightmost leaves until it fits.
    let tree_budget = clamped.max_bytes.min(MAX_FRAME_BYTES.saturating_sub(1024));
    while serde_json::to_vec(&bounded).map(|v| v.len()).unwrap_or(usize::MAX) > tree_budget {
        if !prune_last_deep_leaf(&mut bounded) {
            bounded.name = truncate_chars(&bounded.name, 64);
            bounded.class_name = truncate_chars(&bounded.class_name, 64);
            bounded.automation_id = truncate_chars(&bounded.automation_id, 64);
            truncated = true;
            break;
        }
        truncated = true;
    }
    let final_count = count_nodes(&bounded);
    (bounded, final_count, truncated)
}

/// Maps Windows UIA `CONTROLTYPE_ID` values (`50000..=50040`) to canonical role names.
pub fn uia_control_type_role(control_type_id: i32) -> &'static str {
    match control_type_id {
        50000 => "button",
        50001 => "calendar",
        50002 => "checkbox",
        50003 => "combobox",
        50004 => "edit",
        50005 => "hyperlink",
        50006 => "image",
        50007 => "listitem",
        50008 => "list",
        50009 => "menu",
        50010 => "menubar",
        50011 => "menuitem",
        50012 => "progressbar",
        50013 => "radiobutton",
        50014 => "scrollbar",
        50015 => "slider",
        50016 => "spinner",
        50017 => "statusbar",
        50018 => "tab",
        50019 => "tabitem",
        50020 => "text",
        50021 => "toolbar",
        50022 => "tooltip",
        50023 => "tree",
        50024 => "treeitem",
        50025 => "custom",
        50026 => "group",
        50027 => "thumb",
        50028 => "datagrid",
        50029 => "dataitem",
        50030 => "document",
        50031 => "splitbutton",
        50032 => "window",
        50033 => "pane",
        50034 => "header",
        50035 => "headeritem",
        50036 => "table",
        50037 => "titlebar",
        50038 => "separator",
        50039 => "semanticzoom",
        50040 => "appbar",
        _ => "unknown",
    }
}

/// Extracts `(app, window_title)` for action-batch foreground guards when present.
pub fn extract_foreground_context(resp: &BridgeResponse) -> Option<(String, Option<String>)> {
    if !resp.ok {
        return None;
    }
    let app = resp
        .app
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)?;
    let title = resp
        .window_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some((app, title))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_node(name: &str, children: Vec<UiNode>) -> UiNode {
        UiNode {
            role: "button".to_string(),
            name: name.to_string(),
            class_name: String::new(),
            automation_id: String::new(),
            pid: Some(1234),
            enabled: true,
            focused: false,
            offscreen: false,
            bounds: Some(UiBounds { x: 1, y: 2, w: 30, h: 40 }),
            children,
        }
    }

    #[test]
    fn roundtrip_ping_and_ui_tree_frames() {
        let req = BridgeRequest::ping("req-1");
        let wire = encode_frame(&req).expect("encode ping");
        assert!(wire.ends_with(b"\n"));
        let mut decoder = LineFrameDecoder::default();
        let half = wire.len() / 2;
        assert!(decoder.push(&wire[..half]).is_empty());
        let frames = decoder.push(&wire[half..]);
        assert_eq!(frames.len(), 1);
        let decoded: BridgeRequest = decode_frame(frames[0].as_ref().unwrap()).unwrap();
        assert_eq!(decoded, req);
    }

    #[test]
    fn decoder_handles_crlf_blanks_and_oversized_frame() {
        let mut decoder = LineFrameDecoder::new(32);
        let out = decoder.push(b"\r\n\n{\"v\":1}\r\n");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].as_ref().unwrap(), b"{\"v\":1}");

        let long = vec![b'x'; 80];
        let mut out2 = decoder.push(&long);
        out2.extend(decoder.push(b"\n{\"ok\":true}\n"));
        assert_eq!(out2.len(), 2);
        assert!(matches!(out2[0], Err(ProtocolError::FrameTooLarge { .. })));
        assert_eq!(out2[1].as_ref().unwrap(), b"{\"ok\":true}");
    }

    #[test]
    fn truncate_enforces_depth_nodes_and_byte_budget() {
        let deep = sample_node(
            "root",
            vec![sample_node(
                "d1",
                vec![sample_node(
                    "d2",
                    vec![sample_node("d3", vec![sample_node("d4", vec![])])],
                )],
            )],
        );
        let (bounded, count, truncated) = truncate_ui_tree_to_budget(
            deep,
            TreeLimits {
                max_depth: 2,
                max_nodes: 100,
                max_bytes: DEFAULT_MAX_BYTES,
            },
        );
        assert!(truncated);
        assert_eq!(count, 3);
        assert!(bounded.children[0].children[0].children.is_empty());

        let wide = sample_node(
            "root",
            (0..500)
                .map(|i| sample_node(&format!("item-{i}-{}", "a".repeat(200)), vec![]))
                .collect(),
        );
        let (byte_bounded, byte_count, byte_trunc) = truncate_ui_tree_to_budget(
            wide,
            TreeLimits {
                max_depth: 6,
                max_nodes: 500,
                max_bytes: MIN_MAX_BYTES,
            },
        );
        assert!(byte_trunc);
        assert!(byte_count < 501);
        let encoded_len = serde_json::to_vec(&byte_bounded).unwrap().len();
        assert!(encoded_len <= MIN_MAX_BYTES);
    }

    #[test]
    fn foreground_context_requires_ok_and_nonempty_app() {
        let tree = sample_node("Win", vec![]);
        let ok = BridgeResponse::ok_tree(
            "1".into(),
            true,
            Some("notepad.exe".into()),
            Some("Untitled".into()),
            Some(99),
            tree.clone(),
            TreeLimits::default(),
            false,
        );
        assert_eq!(
            extract_foreground_context(&ok),
            Some(("notepad.exe".to_string(), Some("Untitled".to_string())))
        );
        let err = BridgeResponse::err("2".into(), OP_GET_UI_TREE.into(), ERR_UIA_FAILED, "boom");
        assert_eq!(extract_foreground_context(&err), None);
    }

    #[test]
    fn control_type_mapping_covers_core_controls() {
        assert_eq!(uia_control_type_role(50000), "button");
        assert_eq!(uia_control_type_role(50004), "edit");
        assert_eq!(uia_control_type_role(50032), "window");
        assert_eq!(uia_control_type_role(50033), "pane");
        assert_eq!(uia_control_type_role(99999), "unknown");
    }

    #[test]
    fn type_text_roundtrip_validation_and_backward_compat_ping() {
        let req = BridgeRequest::type_text("tt-1", "中文🎉\r\nline2\tcol2");
        let wire = encode_frame(&req).unwrap();
        let decoded: BridgeRequest = decode_frame(wire.strip_suffix(b"\n").unwrap()).unwrap();
        assert_eq!(decoded, req);
        assert!(validate_type_text("").is_err());
        assert!(validate_type_text(&"a".repeat(MAX_TYPE_TEXT_BYTES + 1)).is_err());
        assert!(validate_type_text(&"a".repeat(MAX_TYPE_TEXT_BYTES)).is_ok());

        // Older bridge ping omitting `capabilities` and `partial` deserializes cleanly.
        let legacy_ping = br#"{"v":1,"id":"p-0","ok":true,"op":"ping","os":"windows","uiAccess":false}"#;
        let parsed: BridgeResponse = decode_frame(legacy_ping).unwrap();
        assert!(parsed.ok);
        assert!(parsed.capabilities.is_empty());
        assert!(!parsed.has_capability(CAP_TYPE_TEXT));
        assert!(!parsed.partial);
    }

    #[test]
    fn type_text_encodes_cjk_emoji_newlines_tabs_and_handles_uipi_vs_partial() {
        let events = encode_type_text_events("A中文🎉\r\nB\rC\nD\tE");
        assert_eq!(
            events,
            vec![
                TypeTextEvent::UnicodeUnit(b'A' as u16),
                TypeTextEvent::UnicodeUnit(0x4E2D), // 中
                TypeTextEvent::UnicodeUnit(0x6587), // 文
                TypeTextEvent::UnicodeUnit(0xD83C), // 🎉 high surrogate
                TypeTextEvent::UnicodeUnit(0xDF89), // 🎉 low surrogate
                TypeTextEvent::VirtualKey(VK_RETURN),
                TypeTextEvent::UnicodeUnit(b'B' as u16),
                TypeTextEvent::VirtualKey(VK_RETURN),
                TypeTextEvent::UnicodeUnit(b'C' as u16),
                TypeTextEvent::VirtualKey(VK_RETURN),
                TypeTextEvent::UnicodeUnit(b'D' as u16),
                TypeTextEvent::VirtualKey(VK_TAB),
                TypeTextEvent::UnicodeUnit(b'E' as u16),
            ]
        );

        // Zero events dispatched -> Blocked (safe to fall back to HID).
        let zero_err = send_type_text_events(&events, 8, |_batch| Ok(0)).unwrap_err();
        assert!(matches!(zero_err, TypeTextSendError::Blocked(_)));

        // Surrogate pair must never be split across batch boundaries.
        let emoji = encode_type_text_events("a🎉b");
        let mut sizes = Vec::new();
        send_type_text_events(&emoji, 4, |batch| {
            sizes.push(batch.len());
            Ok(batch.len())
        })
        .unwrap();
        // 'a' (2), '🎉' (4 - never split), 'b' (2)
        assert_eq!(sizes, vec![2, 4, 2]);

        // Failure on second batch after >=1 dispatched -> PartialDelivery (no HID replay!).
        let mut calls = 0usize;
        let partial_err = send_type_text_events(&emoji, 4, |batch| {
            calls += 1;
            if calls == 1 {
                Ok(batch.len())
            } else {
                Ok(0)
            }
        })
        .unwrap_err();
        assert!(matches!(partial_err, TypeTextSendError::PartialDelivery(_)));

        // Odd partial count inside batch sends compensating key-up and reports PartialDelivery.
        let mut seen = Vec::new();
        let odd_err = send_type_text_events(&emoji[..1], 4, |batch| {
            seen.push(batch.to_vec());
            if seen.len() == 1 {
                Ok(1)
            } else {
                Ok(batch.len())
            }
        })
        .unwrap_err();
        assert!(matches!(odd_err, TypeTextSendError::PartialDelivery(_)));
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1], vec![(emoji[0], true)]);
    }

    #[test]
    fn set_clipboard_roundtrip_and_utf16_crlf_surrogate_encoding() {
        let req = BridgeRequest::set_clipboard("clip-1", "你好🎉\nline2\rline3\r\nline4");
        let wire = encode_frame(&req).unwrap();
        let decoded: BridgeRequest = decode_frame(wire.strip_suffix(b"\n").unwrap()).unwrap();
        assert_eq!(decoded, req);
        assert_eq!(decoded.op, OP_SET_CLIPBOARD);

        let resp = BridgeResponse::ok_set_clipboard("clip-1".into(), true);
        assert!(resp.ok);
        assert_eq!(resp.op, OP_SET_CLIPBOARD);
        assert_eq!(resp.ui_access, Some(true));

        let utf16 = encode_clipboard_utf16_nul("A中🎉\nB\rC\r\nD");
        assert_eq!(
            utf16,
            vec![
                b'A' as u16,
                0x4E2D, // 中
                0xD83C, // 🎉 high surrogate
                0xDF89, // 🎉 low surrogate
                b'\r' as u16,
                b'\n' as u16,
                b'B' as u16,
                b'\r' as u16,
                b'\n' as u16,
                b'C' as u16,
                b'\r' as u16,
                b'\n' as u16,
                b'D' as u16,
                0,
            ]
        );
    }
}
