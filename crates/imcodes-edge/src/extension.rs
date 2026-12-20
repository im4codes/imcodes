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

    /// Attach an optional KVM plugin so headless KVM nodes without an external desktop
    /// worker can expose canonical `remote.desktop.*` WebRTC sessions.
    fn attach_kvm_plugin(&self, _kvm: std::sync::Arc<crate::kvm::KvmPlugin>) {}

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

/// Read-only runtime context delivered to an [`EdgeExtension`] once WS authentication succeeds.
#[derive(Clone)]
pub struct EdgeExtensionContext {
    pub config: crate::config::EdgeConfig,
    pub server_url: String,
    pub server_id: String,
    pub node_id: Option<String>,
    pub out_tx: mpsc::UnboundedSender<Value>,
    pub auth_rx: watch::Receiver<bool>,
    pub shutdown_rx: watch::Receiver<bool>,
}

/// Validates a capability string supplied by an extension before including it in the `auth` frame.
pub fn is_valid_extension_capability(cap: &str) -> bool {
    !cap.is_empty() && cap.len() <= 128 && cap.bytes().all(|b| b.is_ascii_graphic())
}

/// Optional neutral extension hook allowing external crates to extend `imcodes-edge`
/// with custom CLI subcommands, advertised capabilities, authenticated session hooks,
/// inbound message routing, and self-upgrade fencing.
pub trait EdgeExtension: Send + Sync {
    /// Additional capabilities to advertise in the WS `auth` frame (validated and capped by `MAX_AUTH_CAPABILITIES`).
    fn extra_capabilities(&self) -> Vec<String> {
        Vec::new()
    }

    /// Invoked once per authenticated WS session after the server confirms `heartbeat_ack`.
    fn on_authenticated(&self, _ctx: EdgeExtensionContext) {}

    /// Invoked when the WS connection disconnects.
    fn on_disconnected(&self) {}

    /// Invoked when server authority is revoked (`heartbeat_ack` mismatch or permanent close).
    fn on_auth_revoked(&self) {
        self.on_disconnected();
    }

    /// Dispatches an authenticated inbound message not handled by built-in handlers or `RemoteDesktopBridge`.
    /// Returns `true` when consumed by the extension.
    fn dispatch_message(
        &self,
        _msg_type: &str,
        _payload: &Value,
        _out_tx: &mpsc::UnboundedSender<Value>,
        _auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        false
    }

    /// Handles an extension-owned CLI subcommand when built-in subcommands do not match.
    /// Returns `Some(exit_code)` when handled, or `None` to continue standard CLI parsing.
    fn handle_cli_subcommand(&self, _args: &[String]) -> Option<i32> {
        None
    }

    /// Returns `true` while an active extension workload requires deferring self-upgrade.
    fn is_upgrade_blocked(&self) -> bool {
        false
    }

    /// Graceful shutdown hook invoked before process exit.
    fn shutdown(&self) {}
}

/// Default no-op [`EdgeExtension`] used by the standalone `imcodes-edge` binary.
#[derive(Debug, Default)]
pub struct NoopEdgeExtension;

impl EdgeExtension for NoopEdgeExtension {}

/// Composes a [`RemoteDesktopBridge`] with an [`EdgeExtension`] so upgrade fencing,
/// capability collection, disconnect/revocation, and shutdown hooks apply uniformly.
pub(crate) struct CompositeRemoteDesktopBridge {
    inner: std::sync::Arc<dyn RemoteDesktopBridge>,
    ext: std::sync::Arc<dyn EdgeExtension>,
}

impl CompositeRemoteDesktopBridge {
    pub(crate) fn new(
        inner: std::sync::Arc<dyn RemoteDesktopBridge>,
        ext: std::sync::Arc<dyn EdgeExtension>,
    ) -> Self {
        Self { inner, ext }
    }
}

impl RemoteDesktopBridge for CompositeRemoteDesktopBridge {
    fn capabilities(&self) -> Vec<String> {
        let mut caps = self.inner.capabilities();
        for cap in self.ext.extra_capabilities() {
            if is_valid_extension_capability(&cap) && !caps.contains(&cap) {
                caps.push(cap);
            }
        }
        caps
    }

    fn attach_kvm_plugin(&self, kvm: std::sync::Arc<crate::kvm::KvmPlugin>) {
        self.inner.attach_kvm_plugin(kvm);
    }

    fn is_upgrade_blocked(&self) -> bool {
        self.inner.is_upgrade_blocked() || self.ext.is_upgrade_blocked()
    }

    fn installed_worker_telemetry(&self) -> (Option<String>, Option<String>) {
        self.inner.installed_worker_telemetry()
    }

    fn handle_command(&self, msg_type: &str, payload: &Value) -> Option<Value> {
        self.inner.handle_command(msg_type, payload)
    }

    fn dispatch_command(
        &self,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        self.inner.dispatch_command(msg_type, payload, out_tx, auth_rx)
    }

    fn on_authenticated(
        &self,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        self.inner.on_authenticated(out_tx, auth_rx);
    }

    fn on_disconnected(&self) {
        self.inner.on_disconnected();
        self.ext.on_disconnected();
    }

    fn on_auth_revoked(&self) {
        self.inner.on_auth_revoked();
        self.ext.on_auth_revoked();
    }

    fn try_begin_node_upgrade_commit(&self) -> bool {
        if self.ext.is_upgrade_blocked() {
            return false;
        }
        self.inner.try_begin_node_upgrade_commit()
    }

    fn end_node_upgrade_commit(&self) {
        self.inner.end_node_upgrade_commit();
    }

    fn capability_watch(&self) -> Option<watch::Receiver<u64>> {
        self.inner.capability_watch()
    }

    fn upgrade_fence_watch(&self) -> Option<watch::Receiver<u64>> {
        self.inner.upgrade_fence_watch()
    }

    fn shutdown(&self) {
        self.inner.shutdown();
        self.ext.shutdown();
    }

    fn shutdown_for_upgrade(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let res = self.inner.shutdown_for_upgrade().await;
            self.ext.shutdown();
            res
        })
    }

    fn cancel_upgrade_shutdown(&self) {
        self.inner.cancel_upgrade_shutdown();
    }

    fn local_status_snapshot(&self) -> BoxFuture<'_, LocalRemoteDesktopStatusSnapshot> {
        self.inner.local_status_snapshot()
    }

    fn try_run_when_idle_sync(
        &self,
        action: Box<dyn FnOnce() -> Result<(), TryRunIdleError> + Send>,
    ) -> BoxFuture<'_, Result<(), TryRunIdleError>> {
        self.inner.try_run_when_idle_sync(action)
    }

    fn set_local_access_paused(&self, paused: bool) -> BoxFuture<'_, Result<(), String>> {
        self.inner.set_local_access_paused(paused)
    }

    fn stop_all_local_sessions(&self) -> BoxFuture<'_, Result<(), String>> {
        self.inner.stop_all_local_sessions()
    }

    fn disconnect_local_session(&self, public_id: &str) -> BoxFuture<'_, Result<bool, String>> {
        self.inner.disconnect_local_session(public_id)
    }

    fn record_local_ui_poll(&self) {
        self.inner.record_local_ui_poll();
    }

    fn respond_local_consent(
        &self,
        approval_id: &str,
        decision: &str,
    ) -> BoxFuture<'_, Result<bool, String>> {
        self.inner.respond_local_consent(approval_id, decision)
    }

    fn set_local_password(
        &self,
        password: String,
        policy: String,
    ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        self.inner.set_local_password(password, policy)
    }

    fn clear_local_password(&self) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        self.inner.clear_local_password()
    }

    fn reveal_local_password(&self) -> BoxFuture<'_, Result<(String, Option<u64>), String>> {
        self.inner.reveal_local_password()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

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

    #[test]
    fn noop_extension_preserves_empty_defaults() {
        let ext = NoopEdgeExtension;
        assert!(ext.extra_capabilities().is_empty());
        assert!(!ext.is_upgrade_blocked());
        assert_eq!(ext.handle_cli_subcommand(&["custom".into()]), None);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        assert!(!ext.dispatch_message("custom.ping", &json!({}), &out_tx, &auth_rx));
    }

    #[test]
    fn valid_extension_capability_rejects_empty_whitespace_control_and_oversized() {
        assert!(is_valid_extension_capability("ext.feature.v1"));
        assert!(is_valid_extension_capability("ext-cap_123:ok"));
        assert!(!is_valid_extension_capability(""));
        assert!(!is_valid_extension_capability("bad cap"));
        assert!(!is_valid_extension_capability("bad\ncap"));
        assert!(!is_valid_extension_capability("non_ascii_能力"));
        assert!(!is_valid_extension_capability(&"a".repeat(129)));
    }

    #[tokio::test]
    async fn composite_bridge_forwards_upgrade_fence_caps_and_lifecycle() {
        struct MockExt {
            blocked: AtomicBool,
            disconnects: AtomicUsize,
            revokes: AtomicUsize,
            shutdowns: AtomicUsize,
        }
        impl EdgeExtension for MockExt {
            fn extra_capabilities(&self) -> Vec<String> {
                vec![
                    "ext.valid.v1".into(),
                    "".into(),
                    "bad space".into(),
                    "ext.valid.v1".into(),
                ]
            }
            fn on_disconnected(&self) {
                self.disconnects.fetch_add(1, Ordering::AcqRel);
            }
            fn on_auth_revoked(&self) {
                self.revokes.fetch_add(1, Ordering::AcqRel);
            }
            fn is_upgrade_blocked(&self) -> bool {
                self.blocked.load(Ordering::Acquire)
            }
            fn shutdown(&self) {
                self.shutdowns.fetch_add(1, Ordering::AcqRel);
            }
        }

        let inner: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let ext = Arc::new(MockExt {
            blocked: AtomicBool::new(true),
            disconnects: AtomicUsize::new(0),
            revokes: AtomicUsize::new(0),
            shutdowns: AtomicUsize::new(0),
        });
        let composite = CompositeRemoteDesktopBridge::new(inner, ext.clone());

        assert_eq!(composite.capabilities(), vec!["ext.valid.v1".to_string()]);
        assert!(composite.is_upgrade_blocked());
        assert!(!composite.try_begin_node_upgrade_commit());

        ext.blocked.store(false, Ordering::Release);
        assert!(!composite.is_upgrade_blocked());
        assert!(composite.try_begin_node_upgrade_commit());

        composite.on_disconnected();
        composite.on_auth_revoked();
        let _ = composite.shutdown_for_upgrade().await;
        assert_eq!(ext.disconnects.load(Ordering::Acquire), 1);
        assert_eq!(ext.revokes.load(Ordering::Acquire), 1);
        assert_eq!(ext.shutdowns.load(Ordering::Acquire), 1);
    }
}
