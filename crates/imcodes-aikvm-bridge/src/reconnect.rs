use crate::protocol::{
    clamp_tree_limits, decode_frame, encode_frame, normalize_scope, validate_type_text,
    BridgeRequest, BridgeResponse, SetClipboardError, TreeLimits, TypeTextSendError, UiNode,
    CAP_UI_TREE, ERR_CLIPBOARD_BUSY, ERR_INPUT_BLOCKED, ERR_INVALID_REQUEST, ERR_PARTIAL_DELIVERY,
    ERR_UIA_FAILED, ERR_UNSUPPORTED_OP, OP_GET_UI_TREE, OP_PING, OP_SET_CLIPBOARD, OP_TYPE_TEXT,
    PROTOCOL_VERSION,
};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiTreeSnapshot {
    pub app: Option<String>,
    pub window_title: Option<String>,
    pub pid: Option<u32>,
    pub tree: UiNode,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BridgeRuntimeInfo {
    pub os: &'static str,
    pub ui_access: bool,
    pub elevated: bool,
}

pub trait UiTreeProvider {
    fn runtime_info(&self) -> BridgeRuntimeInfo;
    fn capabilities(&self) -> &'static [&'static str] {
        &[CAP_UI_TREE]
    }
    fn capture_ui_tree(
        &self,
        limits: TreeLimits,
        scope: &str,
        deadline: Duration,
    ) -> Result<UiTreeSnapshot, String>;
    fn type_text(&self, _text: &str) -> Result<(), TypeTextSendError> {
        Err(TypeTextSendError::Unsupported(
            "type_text is not supported on this backend".to_string(),
        ))
    }
    fn set_clipboard(&self, _text: &str) -> Result<(), SetClipboardError> {
        Err(SetClipboardError::Unsupported(
            "set_clipboard is not supported on this backend".to_string(),
        ))
    }
}

/// Pure request dispatcher shared by Windows USB serial mode, `--stdio`, and unit tests.
pub fn handle_bridge_request(req: &BridgeRequest, provider: &dyn UiTreeProvider) -> BridgeResponse {
    if req.v != PROTOCOL_VERSION {
        return BridgeResponse::err(
            req.id.clone(),
            req.op.clone(),
            ERR_INVALID_REQUEST,
            format!("Unsupported protocol version: {}", req.v),
        );
    }
    let info = provider.runtime_info();
    match req.op.as_str() {
        OP_PING => BridgeResponse::ok_ping_with_caps(
            req.id.clone(),
            info.os,
            info.ui_access,
            info.elevated,
            provider.capabilities().iter().map(|s| (*s).to_string()).collect(),
        ),
        OP_GET_UI_TREE => {
            let limits = clamp_tree_limits(req.max_depth, req.max_nodes, req.max_bytes);
            let scope = normalize_scope(req.scope.as_deref());
            match provider.capture_ui_tree(limits, scope, Duration::from_millis(4_000)) {
                Ok(snap) => BridgeResponse::ok_tree(
                    req.id.clone(),
                    info.ui_access,
                    snap.app,
                    snap.window_title,
                    snap.pid,
                    snap.tree,
                    limits,
                    snap.truncated,
                ),
                Err(msg) => BridgeResponse::err(req.id.clone(), req.op.clone(), ERR_UIA_FAILED, msg),
            }
        }
        OP_TYPE_TEXT => {
            let text = match req.text.as_deref().ok_or("Missing text field").and_then(validate_type_text) {
                Ok(t) => t,
                Err(msg) => {
                    return BridgeResponse::err(
                        req.id.clone(),
                        req.op.clone(),
                        ERR_INVALID_REQUEST,
                        msg,
                    );
                }
            };
            match provider.type_text(text) {
                Ok(()) => BridgeResponse::ok_type_text(req.id.clone(), info.ui_access),
                Err(TypeTextSendError::Unsupported(msg)) => {
                    BridgeResponse::err(req.id.clone(), req.op.clone(), ERR_UNSUPPORTED_OP, msg)
                }
                Err(TypeTextSendError::Blocked(msg)) => {
                    BridgeResponse::err(req.id.clone(), req.op.clone(), ERR_INPUT_BLOCKED, msg)
                }
                Err(TypeTextSendError::PartialDelivery(msg)) => BridgeResponse::err_partial(
                    req.id.clone(),
                    req.op.clone(),
                    ERR_PARTIAL_DELIVERY,
                    msg,
                ),
            }
        }
        OP_SET_CLIPBOARD => {
            let text = match req.text.as_deref().ok_or("Missing text field").and_then(validate_type_text) {
                Ok(t) => t,
                Err(msg) => {
                    return BridgeResponse::err(
                        req.id.clone(),
                        req.op.clone(),
                        ERR_INVALID_REQUEST,
                        msg,
                    );
                }
            };
            match provider.set_clipboard(text) {
                Ok(()) => BridgeResponse::ok_set_clipboard(req.id.clone(), info.ui_access),
                Err(SetClipboardError::Unsupported(msg)) => {
                    BridgeResponse::err(req.id.clone(), req.op.clone(), ERR_UNSUPPORTED_OP, msg)
                }
                Err(SetClipboardError::Busy(msg)) => {
                    BridgeResponse::err(req.id.clone(), req.op.clone(), ERR_CLIPBOARD_BUSY, msg)
                }
                Err(SetClipboardError::Failed(msg)) => BridgeResponse::err_partial(
                    req.id.clone(),
                    req.op.clone(),
                    ERR_PARTIAL_DELIVERY,
                    msg,
                ),
            }
        }
        other => BridgeResponse::err(
            req.id.clone(),
            other.to_string(),
            ERR_UNSUPPORTED_OP,
            format!("Unsupported bridge op: {other}"),
        ),
    }
}

/// Decodes one JSON request frame, dispatches it, and returns the encoded response frame.
/// Invalid/noisy serial lines are ignored cleanly (returns `None`).
pub fn process_raw_frame(line: &[u8], provider: &dyn UiTreeProvider) -> Option<Vec<u8>> {
    let req: BridgeRequest = match decode_frame(line) {
        Ok(r) => r,
        Err(_) => return None,
    };
    let resp = handle_bridge_request(&req, provider);
    encode_frame(&resp).ok()
}

/// Bounded exponential reconnect backoff for USB hotplug and KVM reboot recovery.
#[derive(Debug, Clone)]
pub struct ReconnectBackoff {
    min: Duration,
    max: Duration,
    current: Duration,
    consecutive_failures: u32,
}

impl Default for ReconnectBackoff {
    fn default() -> Self {
        Self::new(Duration::from_millis(500), Duration::from_secs(5))
    }
}

impl ReconnectBackoff {
    pub fn new(min: Duration, max: Duration) -> Self {
        let clamped_max = max.max(min);
        Self {
            min,
            max: clamped_max,
            current: min,
            consecutive_failures: 0,
        }
    }

    pub fn next_delay(&mut self) -> Duration {
        let delay = self.current;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.current = self.current.saturating_mul(2).min(self.max);
        delay
    }

    pub fn reset(&mut self) {
        self.current = self.min;
        self.consecutive_failures = 0;
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeConnectionState {
    SearchingPort,
    Connected(String),
    Reconnecting { port: String, reason: String },
}

/// Matches a Windows PnP Hardware ID string (case-insensitive) against a USB VID/PID pair.
pub fn hardware_id_matches_vid_pid(hardware_id: &str, vid: u16, pid: u16) -> bool {
    let upper = hardware_id.to_ascii_uppercase();
    let vid_pat = format!("VID_{vid:04X}");
    let pid_pat = format!("PID_{pid:04X}");
    upper.contains(&vid_pat) && upper.contains(&pid_pat)
}

/// Extracts `COM<n>` from a Windows Ports friendly name like `"USB Serial Device (COM5)"`.
pub fn extract_com_port_from_friendly_name(friendly_name: &str) -> Option<String> {
    let start = friendly_name.rfind("(COM")?;
    let rest = &friendly_name[start + 1..];
    let end = rest.find(')')?;
    let candidate = &rest[..end];
    if candidate.starts_with("COM")
        && candidate.len() > 3
        && candidate[3..].bytes().all(|b| b.is_ascii_digit())
    {
        Some(candidate.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ERR_UIA_FAILED;

    struct FakeProvider {
        fail: bool,
    }

    impl UiTreeProvider for FakeProvider {
        fn runtime_info(&self) -> BridgeRuntimeInfo {
            BridgeRuntimeInfo {
                os: "windows",
                ui_access: true,
                elevated: false,
            }
        }

        fn capture_ui_tree(
            &self,
            _limits: TreeLimits,
            _scope: &str,
            _deadline: Duration,
        ) -> Result<UiTreeSnapshot, String> {
            if self.fail {
                return Err("no foreground window".to_string());
            }
            Ok(UiTreeSnapshot {
                app: Some("notepad.exe".to_string()),
                window_title: Some("Notes".to_string()),
                pid: Some(42),
                tree: UiNode {
                    role: "window".to_string(),
                    name: "Notes".to_string(),
                    class_name: "Notepad".to_string(),
                    automation_id: String::new(),
                    pid: Some(42),
                    enabled: true,
                    focused: true,
                    offscreen: false,
                    bounds: None,
                    children: vec![],
                },
                truncated: false,
            })
        }
    }

    #[test]
    fn dispatcher_handles_ping_tree_error_and_unknown_op() {
        let ok_provider = FakeProvider { fail: false };
        let ping = handle_bridge_request(&BridgeRequest::ping("p1"), &ok_provider);
        assert!(ping.ok);
        assert_eq!(ping.ui_access, Some(true));
        assert_eq!(ping.elevated, Some(false));
        assert_eq!(ping.capabilities, vec![CAP_UI_TREE.to_string()]);

        let unsupported_tt =
            handle_bridge_request(&BridgeRequest::type_text("tt0", "hi"), &ok_provider);
        assert!(!unsupported_tt.ok);
        assert_eq!(unsupported_tt.error.as_deref(), Some(ERR_UNSUPPORTED_OP));

        let tree = handle_bridge_request(
            &BridgeRequest::get_ui_tree("t1", TreeLimits::default(), "foreground"),
            &ok_provider,
        );
        assert!(tree.ok);
        assert_eq!(tree.app.as_deref(), Some("notepad.exe"));
        assert_eq!(tree.node_count, Some(1));

        let bad_op = handle_bridge_request(
            &BridgeRequest {
                v: PROTOCOL_VERSION,
                id: "x".into(),
                op: "shell_exec".into(),
                max_depth: None,
                max_nodes: None,
                max_bytes: None,
                scope: None,
                text: None,
            },
            &ok_provider,
        );
        assert!(!bad_op.ok);
        assert_eq!(bad_op.error.as_deref(), Some(ERR_UNSUPPORTED_OP));

        let err_provider = FakeProvider { fail: true };
        let failed = handle_bridge_request(
            &BridgeRequest::get_ui_tree("t2", TreeLimits::default(), "foreground"),
            &err_provider,
        );
        assert!(!failed.ok);
        assert_eq!(failed.error.as_deref(), Some(ERR_UIA_FAILED));

        assert!(process_raw_frame(b"garbage usb noise", &ok_provider).is_none());
    }

    #[test]
    fn dispatcher_handles_type_text_ok_blocked_partial_and_invalid() {
        use crate::protocol::CAP_TYPE_TEXT;

        struct TextProvider(Result<(), TypeTextSendError>);
        impl UiTreeProvider for TextProvider {
            fn runtime_info(&self) -> BridgeRuntimeInfo {
                BridgeRuntimeInfo { os: "windows", ui_access: true, elevated: false }
            }
            fn capabilities(&self) -> &'static [&'static str] {
                &[CAP_UI_TREE, CAP_TYPE_TEXT]
            }
            fn capture_ui_tree(&self, _: TreeLimits, _: &str, _: Duration) -> Result<UiTreeSnapshot, String> {
                Err("unused".into())
            }
            fn type_text(&self, _text: &str) -> Result<(), TypeTextSendError> {
                self.0.clone()
            }
        }

        let ok_p = TextProvider(Ok(()));
        let ping = handle_bridge_request(&BridgeRequest::ping("p"), &ok_p);
        assert!(ping.has_capability(CAP_UI_TREE));
        assert!(ping.has_capability(CAP_TYPE_TEXT));

        let ok = handle_bridge_request(&BridgeRequest::type_text("1", "你好"), &ok_p);
        assert!(ok.ok);
        assert_eq!(ok.op, OP_TYPE_TEXT);

        let empty = handle_bridge_request(&BridgeRequest::type_text("2", ""), &ok_p);
        assert!(!empty.ok);
        assert_eq!(empty.error.as_deref(), Some(ERR_INVALID_REQUEST));

        let blocked = handle_bridge_request(
            &BridgeRequest::type_text("3", "hi"),
            &TextProvider(Err(TypeTextSendError::Blocked("uipi".into()))),
        );
        assert!(!blocked.ok);
        assert_eq!(blocked.error.as_deref(), Some(ERR_INPUT_BLOCKED));
        assert!(!blocked.partial);

        let partial = handle_bridge_request(
            &BridgeRequest::type_text("4", "hi"),
            &TextProvider(Err(TypeTextSendError::PartialDelivery("half".into()))),
        );
        assert!(!partial.ok);
        assert_eq!(partial.error.as_deref(), Some(ERR_PARTIAL_DELIVERY));
        assert!(partial.partial);
    }

    #[test]
    fn dispatcher_handles_set_clipboard_ok_unsupported_busy_failed_and_invalid() {
        use crate::protocol::{CAP_SET_CLIPBOARD, CAP_TYPE_TEXT};

        let default_provider = FakeProvider { fail: false };
        let default_res = handle_bridge_request(
            &BridgeRequest::set_clipboard("c0", "中文"),
            &default_provider,
        );
        assert!(!default_res.ok);
        assert_eq!(default_res.error.as_deref(), Some(ERR_UNSUPPORTED_OP));

        struct ClipProvider(Result<(), SetClipboardError>);
        impl UiTreeProvider for ClipProvider {
            fn runtime_info(&self) -> BridgeRuntimeInfo {
                BridgeRuntimeInfo { os: "windows", ui_access: true, elevated: false }
            }
            fn capabilities(&self) -> &'static [&'static str] {
                &[CAP_UI_TREE, CAP_TYPE_TEXT, CAP_SET_CLIPBOARD]
            }
            fn capture_ui_tree(&self, _: TreeLimits, _: &str, _: Duration) -> Result<UiTreeSnapshot, String> {
                Err("unused".into())
            }
            fn set_clipboard(&self, _text: &str) -> Result<(), SetClipboardError> {
                self.0.clone()
            }
        }

        let ok_p = ClipProvider(Ok(()));
        let ping = handle_bridge_request(&BridgeRequest::ping("p"), &ok_p);
        assert!(ping.has_capability(CAP_SET_CLIPBOARD));

        let ok = handle_bridge_request(&BridgeRequest::set_clipboard("c1", "中文🎉"), &ok_p);
        assert!(ok.ok);
        assert_eq!(ok.op, OP_SET_CLIPBOARD);

        let empty = handle_bridge_request(&BridgeRequest::set_clipboard("c2", ""), &ok_p);
        assert!(!empty.ok);
        assert_eq!(empty.error.as_deref(), Some(ERR_INVALID_REQUEST));

        let busy = handle_bridge_request(
            &BridgeRequest::set_clipboard("c3", "中文"),
            &ClipProvider(Err(SetClipboardError::Busy("locked".into()))),
        );
        assert!(!busy.ok);
        assert_eq!(busy.error.as_deref(), Some(ERR_CLIPBOARD_BUSY));
        assert!(!busy.partial);

        let failed = handle_bridge_request(
            &BridgeRequest::set_clipboard("c4", "中文"),
            &ClipProvider(Err(SetClipboardError::Failed("empty failed".into()))),
        );
        assert!(!failed.ok);
        assert_eq!(failed.error.as_deref(), Some(ERR_PARTIAL_DELIVERY));
        assert!(failed.partial);
    }

    #[test]
    fn backoff_and_usb_id_matching_work() {
        let mut backoff = ReconnectBackoff::new(Duration::from_millis(500), Duration::from_secs(4));
        assert_eq!(backoff.next_delay(), Duration::from_millis(500));
        assert_eq!(backoff.next_delay(), Duration::from_secs(1));
        assert_eq!(backoff.next_delay(), Duration::from_secs(2));
        assert_eq!(backoff.next_delay(), Duration::from_secs(4));
        assert_eq!(backoff.next_delay(), Duration::from_secs(4));
        assert_eq!(backoff.consecutive_failures(), 5);
        backoff.reset();
        assert_eq!(backoff.consecutive_failures(), 0);
        assert_eq!(backoff.next_delay(), Duration::from_millis(500));

        assert!(hardware_id_matches_vid_pid(
            r"USB\VID_1D6B&PID_0104&MI_04\6&62C43DD&0&0004",
            0x1d6b,
            0x0104
        ));
        assert!(!hardware_id_matches_vid_pid(r"USB\VID_046D&PID_C52B", 0x1d6b, 0x0104));
        assert_eq!(
            extract_com_port_from_friendly_name("USB Serial Device (COM12)"),
            Some("COM12".to_string())
        );
        assert_eq!(extract_com_port_from_friendly_name("Communications Port"), None);
    }
}
