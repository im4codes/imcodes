use crate::remote_desktop::{
    LocalPanelConnection, LocalPanelConsentRequest, LocalPanelPasswordState, LocalTrafficBytes,
    LocalTrafficHistory,
};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalRemoteDesktopStatusSnapshot {
    pub paused: bool,
    pub connections: Vec<LocalPanelConnection>,
    pub traffic: LocalTrafficHistory,
    pub pending_consents: Vec<LocalPanelConsentRequest>,
    pub local_password: Option<LocalPanelPasswordState>,
}

impl Default for LocalRemoteDesktopStatusSnapshot {
    fn default() -> Self {
        Self {
            paused: false,
            connections: Vec::new(),
            traffic: LocalTrafficHistory {
                total: LocalTrafficBytes {
                    bytes_sent: 0,
                    bytes_received: 0,
                },
                connections: Vec::new(),
                persistence_error: None,
            },
            pending_consents: Vec::new(),
            local_password: None,
        }
    }
}

/// Reserved extension bridge for optional Remote Desktop / interactive host capabilities.
/// Headless builds wire `NoopRemoteDesktopBridge`, keeping proprietary RD implementations out
/// of this binary while preserving protocol compatibility and upgrade fencing hooks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TryRunIdleError {
    ActiveSession,
    Cancelled,
    ActionFailed(String),
}

pub trait RemoteDesktopBridge: Send + Sync {
    /// Additional adapter capabilities to include in the WSS `auth` frame (must fit within server caps).
    fn capabilities(&self) -> Vec<String> {
        Vec::new()
    }

    /// Returns true when an active RD session or atomic commit fence must defer self-upgrade.
    fn is_upgrade_blocked(&self) -> bool {
        false
    }

    /// Currently installed remote-desktop worker `(version, artifact_sha256)`, if known.
    fn installed_worker_telemetry(&self) -> (Option<String>, Option<String>) {
        (None, None)
    }

    /// Dispatches reserved `remote_desktop.*` / interactive host messages if supported.
    /// Returns `Some(reply)` if a response should be sent back over WSS.
    fn handle_command(&self, _msg_type: &str, _payload: &Value) -> Option<Value> {
        None
    }

    /// Dispatches an inbound authenticated message asynchronously/sequentially to the bridge.
    /// Default implementation preserves synchronous `handle_command` semantics.
    fn dispatch_command(
        &self,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        if let Some(reply) = self.handle_command(msg_type, payload) {
            if *auth_rx.borrow() {
                let _ = out_tx.send(reply);
            }
            true
        } else {
            false
        }
    }

    fn on_authenticated(
        &self,
        _out_tx: mpsc::UnboundedSender<Value>,
        _auth_rx: watch::Receiver<bool>,
    ) {
    }

    fn on_disconnected(&self) {}

    fn on_auth_revoked(&self) {
        self.on_disconnected();
    }

    fn try_begin_node_upgrade_commit(&self) -> bool {
        !self.is_upgrade_blocked()
    }

    fn end_node_upgrade_commit(&self) {}

    fn capability_watch(&self) -> Option<watch::Receiver<u64>> {
        None
    }

    fn upgrade_fence_watch(&self) -> Option<watch::Receiver<u64>> {
        None
    }

    fn shutdown(&self) {}

    fn shutdown_for_upgrade(&self) -> BoxFuture<'_, Result<(), String>> {
        self.shutdown();
        Box::pin(async { Ok(()) })
    }

    fn cancel_upgrade_shutdown(&self) {}

    fn local_status_snapshot(&self) -> BoxFuture<'_, LocalRemoteDesktopStatusSnapshot> {
        Box::pin(async { LocalRemoteDesktopStatusSnapshot::default() })
    }

    /// Runs `action` synchronously only while zero remote-desktop connections or pending
    /// admissions are active, returning `ActiveSession` otherwise.
    fn try_run_when_idle_sync(
        &self,
        action: Box<dyn FnOnce() -> Result<(), TryRunIdleError> + Send>,
    ) -> BoxFuture<'_, Result<(), TryRunIdleError>> {
        Box::pin(async move {
            let snap = self.local_status_snapshot().await;
            if !snap.connections.is_empty() {
                return Err(TryRunIdleError::ActiveSession);
            }
            action()
        })
    }

    fn set_local_access_paused(&self, _paused: bool) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn stop_all_local_sessions(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn disconnect_local_session(&self, _public_id: &str) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn record_local_ui_poll(&self) {}

    fn respond_local_consent(
        &self,
        _approval_id: &str,
        _decision: &str,
    ) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn set_local_password(
        &self,
        _password: String,
        _policy: String,
    ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn clear_local_password(&self) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn reveal_local_password(&self) -> BoxFuture<'_, Result<(String, Option<u64>), String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }
}

/// Default headless implementation of `RemoteDesktopBridge`.
#[allow(dead_code)]
#[derive(Debug, Default)]
pub struct NoopRemoteDesktopBridge;

impl RemoteDesktopBridge for NoopRemoteDesktopBridge {
    fn handle_command(&self, msg_type: &str, payload: &Value) -> Option<Value> {
        if !msg_type.starts_with("remote_desktop.") {
            return None;
        }
        let session_id = payload.get("sessionId").and_then(|v| v.as_str());
        let request_id = payload.get("requestId").and_then(|v| v.as_str());
        match msg_type {
            "remote_desktop.prepare"
            | "remote_desktop.lease"
            | "remote_desktop.install"
            | "remote_desktop.consent.request" => {
                let mut reply = json!({
                    "type": "remote_desktop.error",
                    "reason": "unsupported_in_edge_build",
                    "code": "not_installed"
                });
                if let Some(obj) = reply.as_object_mut() {
                    if let Some(sid) = session_id {
                        obj.insert("sessionId".into(), Value::String(sid.to_string()));
                    }
                    if let Some(rid) = request_id {
                        obj.insert("requestId".into(), Value::String(rid.to_string()));
                    }
                }
                Some(reply)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noop_bridge_exposes_empty_caps_and_no_upgrade_fence() {
        let bridge = NoopRemoteDesktopBridge;
        assert!(bridge.capabilities().is_empty());
        assert!(!bridge.is_upgrade_blocked());
        let reply = bridge
            .handle_command(
                "remote_desktop.prepare",
                &json!({ "type": "remote_desktop.prepare", "sessionId": "s1" }),
            )
            .expect("expected structured error reply");
        assert_eq!(reply["type"], "remote_desktop.error");
        assert_eq!(reply["reason"], "unsupported_in_edge_build");
        assert_eq!(reply["sessionId"], "s1");
    }

    #[test]
    fn noop_bridge_ignores_non_rd_commands() {
        let bridge = NoopRemoteDesktopBridge;
        assert!(bridge.handle_command("machine.exec", &json!({})).is_none());
    }
}
