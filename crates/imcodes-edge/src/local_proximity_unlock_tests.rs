use crate::computer_use::{
    ComputerUseManager, TestUnlockBackend, UnlockPerformOutcome, UnlockPlatformState,
};
use crate::config::EdgeConfig;
use crate::enrollment::ControlledNodeCredential;
use crate::extension::{
    EdgeExtension, EdgeExtensionContext, LocalRemoteDesktopStatusSnapshot, NoopRemoteDesktopBridge,
    RemoteDesktopBridge,
};
use crate::local_panel::{
    start_local_panel, EdgeLocalPanelCallbacks, LocalPanelCallbacks, LOCAL_PANEL_ACTION_PATH,
    LOCAL_PANEL_CSRF_HEADER, LOCAL_PANEL_STATE_PATH,
};
use crate::local_proximity_unlock::{
    evaluate_windows_state_acl, mint_enable_grant_with_elevation, LocalProximityUnlockService,
    RemoteControlActiveProbe, LOCAL_PROXIMITY_UNLOCK_FILE, LOCAL_PROXIMITY_UNLOCK_GRANT_FILE,
};
use crate::windows_file_transfer::{
    WindowsAclAce, ACE_FLAG_CONTAINER_INHERIT, ACE_FLAG_INHERITED, ACE_FLAG_OBJECT_INHERIT,
    WINDOWS_ADMINISTRATORS_SID, WINDOWS_REQUIRED_FULL_CONTROL, WINDOWS_SYSTEM_SID,
};
use crate::remote_desktop::LocalPanelConnection;
use crate::ws_client::build_shared_runtime_media;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex, Notify};
use uuid::Uuid;

struct MockUnlockState {
    screen_locked: AtomicBool,
    unlock_transitions_to_unlocked: AtomicBool,
    configured: AtomicBool,
    perform_fails: AtomicBool,
    perform_calls: AtomicUsize,
    probe_entered: Arc<Notify>,
    probe_release: Arc<Notify>,
    gate_probe: AtomicBool,
    gate_probe_on_call: AtomicUsize,
    probe_calls: AtomicUsize,
    lock_after_probe_call: AtomicUsize,
}

impl MockUnlockState {
    fn new(locked: bool, configured: bool) -> Arc<Self> {
        Arc::new(Self {
            screen_locked: AtomicBool::new(locked),
            unlock_transitions_to_unlocked: AtomicBool::new(true),
            configured: AtomicBool::new(configured),
            perform_fails: AtomicBool::new(false),
            perform_calls: AtomicUsize::new(0),
            probe_entered: Arc::new(Notify::new()),
            probe_release: Arc::new(Notify::new()),
            gate_probe: AtomicBool::new(false),
            gate_probe_on_call: AtomicUsize::new(0),
            probe_calls: AtomicUsize::new(0),
            lock_after_probe_call: AtomicUsize::new(0),
        })
    }
}

struct MockUnlockBackend(Arc<MockUnlockState>);

impl TestUnlockBackend for MockUnlockBackend {
    fn probe_state<'a>(
        &'a self,
        _deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> Pin<Box<dyn Future<Output = UnlockPlatformState> + Send + 'a>> {
        let state = Arc::clone(&self.0);
        Box::pin(async move {
            let call_num = state.probe_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let gate_on = state.gate_probe_on_call.load(Ordering::SeqCst);
            let should_gate = state.gate_probe.load(Ordering::SeqCst)
                && (gate_on == 0 || gate_on == call_num);
            if should_gate {
                state.probe_entered.notify_waiters();
                tokio::select! {
                    _ = state.probe_release.notified() => {}
                    _ = cancel_rx.changed() => {
                        return UnlockPlatformState::Unavailable("authority_revoked".to_string());
                    }
                }
            }
            let locked = state.screen_locked.load(Ordering::SeqCst);
            if state.lock_after_probe_call.load(Ordering::SeqCst) == call_num {
                state.screen_locked.store(true, Ordering::SeqCst);
            }
            if locked {
                UnlockPlatformState::Locked
            } else {
                UnlockPlatformState::Unlocked
            }
        })
    }

    fn is_configured<'a>(
        &'a self,
        _deadline: Instant,
        _cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> Pin<Box<dyn Future<Output = Result<bool, String>> + Send + 'a>> {
        let configured = self.0.configured.load(Ordering::SeqCst);
        Box::pin(async move { Ok(configured) })
    }

    fn perform_unlock<'a>(
        &'a self,
        _deadline: Instant,
        _cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> Pin<Box<dyn Future<Output = UnlockPerformOutcome> + Send + 'a>> {
        let state = Arc::clone(&self.0);
        Box::pin(async move {
            state.perform_calls.fetch_add(1, Ordering::SeqCst);
            if !state.configured.load(Ordering::SeqCst) {
                return UnlockPerformOutcome::NotConfigured;
            }
            if state.perform_fails.load(Ordering::SeqCst) {
                return UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string());
            }
            if state.unlock_transitions_to_unlocked.load(Ordering::SeqCst) {
                state.screen_locked.store(false, Ordering::SeqCst);
            }
            UnlockPerformOutcome::Dispatched
        })
    }
}

struct ActiveControlBridge(AtomicBool);

impl RemoteDesktopBridge for ActiveControlBridge {
    fn local_status_snapshot(
        &self,
    ) -> Pin<Box<dyn Future<Output = LocalRemoteDesktopStatusSnapshot> + Send + '_>> {
        let active = self.0.load(Ordering::SeqCst);
        Box::pin(async move {
            LocalRemoteDesktopStatusSnapshot {
                connections: if active {
                    vec![LocalPanelConnection {
                        id: "rd-conn-1".to_string(),
                        label: "Remote".to_string(),
                        connected_at: 1,
                        mode: "control".to_string(),
                        traffic: None,
                    }]
                } else {
                    vec![]
                },
                ..Default::default()
            }
        })
    }

    fn set_local_access_paused(
        &self,
        _paused: bool,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn stop_all_local_sessions(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn disconnect_local_session(
        &self,
        _id: &str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, String>> + Send + '_>> {
        Box::pin(async { Ok(false) })
    }
}

struct RecordingEdgeExtension {
    authenticated_calls: AtomicUsize,
    dispatched_calls: AtomicUsize,
}

impl RecordingEdgeExtension {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            authenticated_calls: AtomicUsize::new(0),
            dispatched_calls: AtomicUsize::new(0),
        })
    }
}

impl EdgeExtension for RecordingEdgeExtension {
    fn on_authenticated(&self, _ctx: EdgeExtensionContext) {
        self.authenticated_calls.fetch_add(1, Ordering::SeqCst);
    }

    fn dispatch_message(
        &self,
        msg_type: &str,
        _payload: &serde_json::Value,
        _out_tx: &mpsc::UnboundedSender<serde_json::Value>,
        _auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        if msg_type == "ext.custom.ping" {
            self.dispatched_calls.fetch_add(1, Ordering::SeqCst);
            return true;
        }
        false
    }
}

fn make_temp_state_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("imcodes-prox-unlock-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn make_cred() -> ControlledNodeCredential {
    ControlledNodeCredential {
        version: 1,
        node_id: Some("1234567890".to_string()),
        server_id: "srv-1".to_string(),
        server_url: "https://app.im.codes".to_string(),
        token: "edge-token".to_string(),
        install_id: String::new(),
        abi_profile: String::new(),
        node_role: "controlled_node".to_string(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    }
}

fn make_cu(state_dir: &std::path::Path, mock: Arc<MockUnlockState>) -> Arc<ComputerUseManager> {
    let cred = Arc::new(Mutex::new(make_cred()));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    Arc::new(
        ComputerUseManager::with_provisioning(state_dir.to_path_buf(), cred)
            .with_remote_desktop_bridge(bridge)
            .with_test_unlock_backend(Arc::new(MockUnlockBackend(mock))),
    )
}

fn make_remote_probe(bridge: Arc<ActiveControlBridge>) -> RemoteControlActiveProbe {
    Arc::new(move || {
        let bridge = Arc::clone(&bridge);
        Box::pin(async move {
            let snap = bridge.local_status_snapshot().await;
            snap.connections.iter().any(|c| c.mode == "control")
                || snap
                    .local_password
                    .as_ref()
                    .is_some_and(|lp| lp.remote_control_locked)
        })
    })
}

async fn http_raw(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, String, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Length: {}\r\n",
        addr.port(),
        body.len()
    );
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(body);
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let text = String::from_utf8_lossy(&resp).to_string();
    let (head, resp_body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status, head.to_string(), resp_body.to_string())
}

async fn bootstrap_panel_session(addr: SocketAddr) -> (String, String) {
    let (status, head, body) = http_raw(addr, "GET", "/", &[], "").await;
    assert_eq!(status, 200, "GET / failed: {body}");
    let cookie = head
        .lines()
        .find_map(|l| {
            let lower = l.to_ascii_lowercase();
            lower
                .strip_prefix("set-cookie:")
                .map(|_| l["set-cookie:".len()..].trim())
        })
        .and_then(|v| v.split(';').next())
        .unwrap()
        .to_string();
    let marker = "var B=";
    let start = body.find(marker).unwrap() + marker.len();
    let end = body[start..].find(';').unwrap() + start;
    let boot: serde_json::Value = serde_json::from_str(&body[start..end]).unwrap();
    let csrf = boot["csrf"].as_str().unwrap().to_string();
    (cookie, csrf)
}

async fn post_action(
    addr: SocketAddr,
    cookie: &str,
    csrf: &str,
    payload: serde_json::Value,
) -> (u16, serde_json::Value) {
    let origin = format!("http://127.0.0.1:{}", addr.port());
    let body = serde_json::to_string(&payload).unwrap();
    let (status, _, resp_body) = http_raw(
        addr,
        "POST",
        LOCAL_PANEL_ACTION_PATH,
        &[
            ("Content-Type", "application/json"),
            ("Cookie", cookie),
            ("Origin", &origin),
            (LOCAL_PANEL_CSRF_HEADER, csrf),
        ],
        &body,
    )
    .await;
    let json: serde_json::Value = serde_json::from_str(&resp_body).unwrap_or_else(|_| {
        panic!("expected JSON response (status={status}), got: {resp_body}");
    });
    (status, json)
}

#[tokio::test]
async fn local_proximity_unlock_full_http_security_contract() {
    let state_dir = make_temp_state_dir();
    let mock = MockUnlockState::new(true, true);
    let cu = make_cu(&state_dir, Arc::clone(&mock));
    let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
    let svc = Arc::new(
        LocalProximityUnlockService::new(state_dir.clone(), Arc::clone(&cu))
            .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );
    // Warm the cached auto-unlock state explicitly (snapshot() is intentionally non-blocking).
    let _ = svc.state().await;

    let (_cred_tx, cred_rx) = watch::channel(make_cred());
    let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
    let callbacks: Arc<dyn LocalPanelCallbacks> = Arc::new(
        EdgeLocalPanelCallbacks::new(
            state_dir.clone(),
            cred_rx,
            bridge.clone(),
            ws_rx,
        )
        .with_proximity_unlock_service(Arc::clone(&svc)),
    );
    let (stop_tx, stop_rx) = watch::channel(false);
    let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, stop_rx)
        .await
        .unwrap();
    let addr = server.local_addr();
    let (cookie, csrf) = bootstrap_panel_session(addr).await;

    // 1. GET /api/state exposes additive localProximityUnlock without breaking existing fields.
    let (st_status, _, st_body) = http_raw(
        addr,
        "GET",
        LOCAL_PANEL_STATE_PATH,
        &[("Cookie", &cookie)],
        "",
    )
    .await;
    assert_eq!(st_status, 200);
    let st_json: serde_json::Value = serde_json::from_str(&st_body).unwrap();
    assert_eq!(st_json["publicNodeId"], "1234567890");
    assert_eq!(
        st_json["localProximityUnlock"],
        serde_json::json!({
            "supported": true,
            "enabled": false,
            "autoUnlockConfigured": true
        })
    );

    // 2. Disabled state fails closed.
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": "anything" }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_unlock_disabled");
    assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);

    // 3. Plain loopback panel session WITHOUT a valid authorizationGrant cannot enable (403).
    mock.screen_locked.store(false, Ordering::SeqCst);
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "set_local_proximity_unlock", "enabled": true }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_authorization_required");
    assert!(!state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE).exists());

    // Wrong and expired grants also fail closed with 403.
    let _live = svc.mint_test_enable_grant(60_000).unwrap();
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": "wrong-grant"
        }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_authorization_required");
    assert!(!state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE).exists());

    let expired = svc.mint_test_enable_grant(0).unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": expired.grant
        }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_authorization_required");
    assert!(!state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE).exists());

    // 4. Enabling while screen is locked (even with valid grant) fails closed (409 screen_locked).
    mock.screen_locked.store(true, Ordering::SeqCst);
    let grant_locked = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": grant_locked
        }),
    )
    .await;
    assert_eq!(s, 409);
    assert_eq!(j["error"], "screen_locked");
    assert!(!state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE).exists());

    // 5. Enabling while unlocked with valid grant mints random token and stores ONLY SHA-256 hash (mode 0600).
    mock.screen_locked.store(false, Ordering::SeqCst);
    let grant_v1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": grant_v1
        }),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(j["ok"], true);
    assert_eq!(j["enabled"], true);
    let token_v1 = j["token"].as_str().unwrap().to_string();
    assert_eq!(token_v1.len(), 64);

    // Grant is single-use: replaying grant_v1 fails closed with 403.
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": grant_v1
        }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_authorization_required");

    let cfg_path = state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE);
    let cfg_text = std::fs::read_to_string(&cfg_path).unwrap();
    assert!(!cfg_text.contains(&token_v1), "plaintext token must never be persisted");
    let expected_hash = hex::encode(Sha256::digest(token_v1.as_bytes()));
    let cfg_json: serde_json::Value = serde_json::from_str(&cfg_text).unwrap();
    assert_eq!(cfg_json["version"], 1);
    assert_eq!(cfg_json["enabled"], true);
    assert_eq!(cfg_json["tokenHashSha256"], expected_hash);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    // 6. Missing / wrong / whitespace-padded tokens fail closed with 403 without leaking secrets.
    for bad in [
        serde_json::json!({ "action": "proximity_unlock" }),
        serde_json::json!({ "action": "proximity_unlock", "token": "" }),
        serde_json::json!({ "action": "proximity_unlock", "token": "wrong" }),
        serde_json::json!({ "action": "proximity_unlock", "token": format!(" {token_v1} ") }),
    ] {
        let (s, j) = post_action(addr, &cookie, &csrf, bad).await;
        assert_eq!(s, 403);
        assert_eq!(j["error"], "invalid_proximity_token");
        let serialized = j.to_string();
        assert!(!serialized.contains(&token_v1));
        assert!(!serialized.contains(&expected_hash));
    }

    // 7. Active remote-control session locks both set_local_proximity_unlock and proximity_unlock.
    bridge.0.store(true, Ordering::SeqCst);
    for payload in [
        serde_json::json!({ "action": "set_local_proximity_unlock", "enabled": false }),
        serde_json::json!({ "action": "proximity_unlock", "token": token_v1 }),
    ] {
        let (s, j) = post_action(addr, &cookie, &csrf, payload).await;
        assert_eq!(s, 409);
        assert_eq!(j["error"], "remote_control_locked");
    }
    bridge.0.store(false, Ordering::SeqCst);

    // 8. Valid token when already unlocked returns already_unlocked without invoking perform_unlock.
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v1 }),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(j, serde_json::json!({ "ok": true, "status": "already_unlocked" }));
    assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);

    // 9. Valid token when locked delegates to run_unlock_screen and unlocks.
    mock.screen_locked.store(true, Ordering::SeqCst);
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v1 }),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(j, serde_json::json!({ "ok": true, "status": "unlocked" }));
    assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 1);
    assert!(!mock.screen_locked.load(Ordering::SeqCst));

    // 10. Re-enabling with a new grant rotates the token and invalidates token_v1 immediately.
    let grant_v2 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({
            "action": "set_local_proximity_unlock",
            "enabled": true,
            "authorizationGrant": grant_v2
        }),
    )
    .await;
    assert_eq!(s, 200);
    let token_v2 = j["token"].as_str().unwrap().to_string();
    assert_ne!(token_v2, token_v1);
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v1 }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "invalid_proximity_token");

    // 11. auto_unlock_not_configured returns 412 cleanly.
    mock.screen_locked.store(true, Ordering::SeqCst);
    mock.configured.store(false, Ordering::SeqCst);
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v2 }),
    )
    .await;
    assert_eq!(s, 412);
    assert_eq!(j["error"], "auto_unlock_not_configured");
    mock.configured.store(true, Ordering::SeqCst);

    // 12. Persistent 3-attempt lockout ledger blocks the 4th attempt with 429 unlock_locked_out.
    mock.perform_fails.store(true, Ordering::SeqCst);
    for _ in 0..3 {
        let (s, j) = post_action(
            addr,
            &cookie,
            &csrf,
            serde_json::json!({ "action": "proximity_unlock", "token": token_v2 }),
        )
        .await;
        assert_eq!(s, 500);
        assert_eq!(j["error"], "unlock_failed");
    }
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v2 }),
    )
    .await;
    assert_eq!(s, 429);
    assert_eq!(j["error"], "unlock_locked_out");
    mock.perform_fails.store(false, Ordering::SeqCst);

    // 13. Disabling wipes tokenHashSha256 and revokes token_v2 immediately (no grant needed to disable).
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "set_local_proximity_unlock", "enabled": false }),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(j, serde_json::json!({ "ok": true, "enabled": false }));
    let disabled_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(disabled_json["enabled"], false);
    assert_eq!(disabled_json["tokenHashSha256"], "");
    let (s, j) = post_action(
        addr,
        &cookie,
        &csrf,
        serde_json::json!({ "action": "proximity_unlock", "token": token_v2 }),
    )
    .await;
    assert_eq!(s, 403);
    assert_eq!(j["error"], "proximity_unlock_disabled");

    let _ = stop_tx.send(true);
    server.shutdown().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn local_proximity_unlock_fail_closed_config_and_grant_tampering() {
    // Cooldown rejects rapid repeat attempts.
    let cd_dir = make_temp_state_dir();
    let cd_mock = MockUnlockState::new(false, true);
    let cd_cu = make_cu(&cd_dir, Arc::clone(&cd_mock));
    let cd_svc = LocalProximityUnlockService::new(cd_dir.clone(), cd_cu)
        .with_support_override(true)
        .with_cooldown(Duration::from_secs(60));
    let g = cd_svc.mint_test_enable_grant(60_000).unwrap().grant;
    let enabled = cd_svc.set_enabled(true, Some(&g)).await.unwrap();
    let tok = enabled.token.unwrap();
    assert_eq!(cd_svc.trigger_unlock(Some(&tok)).await.unwrap().status, "already_unlocked");
    assert_eq!(
        cd_svc.trigger_unlock(Some(&tok)).await.unwrap_err(),
        "proximity_unlock_cooldown"
    );
    let _ = std::fs::remove_dir_all(&cd_dir);

    // P0 #1: Corrupt JSON, bad version, bad hash hex preserve exact bytes and mode on both enable & disable.
    for (label, body, expected_err) in [
        ("corrupt_json", "{not-json", "proximity_config_corrupt"),
        (
            "bad_version",
            r#"{"version":99,"enabled":false,"tokenHashSha256":"","updatedAtMs":1}"#,
            "proximity_config_corrupt",
        ),
        (
            "bad_hash_hex",
            r#"{"version":1,"enabled":true,"tokenHashSha256":"zzzz","updatedAtMs":1}"#,
            "proximity_config_corrupt",
        ),
    ] {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, mock);
        let svc = LocalProximityUnlockService::new(dir.clone(), cu).with_support_override(true);
        let cfg_path = dir.join(LOCAL_PROXIMITY_UNLOCK_FILE);
        std::fs::write(&cfg_path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let grant = svc.mint_test_enable_grant(60_000).unwrap().grant;
        assert_eq!(
            svc.trigger_unlock(Some("abc")).await.unwrap_err(),
            expected_err,
            "{label} trigger_unlock"
        );
        assert_eq!(
            svc.set_enabled(true, Some(&grant)).await.unwrap_err(),
            expected_err,
            "{label} set_enabled(true)"
        );
        assert_eq!(
            svc.set_enabled(false, None).await.unwrap_err(),
            expected_err,
            "{label} set_enabled(false)"
        );
        assert_eq!(
            std::fs::read_to_string(&cfg_path).unwrap(),
            body,
            "{label} must preserve exact original bytes"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777,
                0o600,
                "{label} must preserve exact mode"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // P0 #1 + P0 #2: World-writable config, symlink config, world-writable grant, and symlink grant fail closed.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode_dir = make_temp_state_dir();
        let mode_mock = MockUnlockState::new(false, true);
        let mode_cu = make_cu(&mode_dir, mode_mock);
        let mode_svc =
            LocalProximityUnlockService::new(mode_dir.clone(), mode_cu).with_support_override(true);
        let mode_path = mode_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE);
        std::fs::write(&mode_path, "{}").unwrap();
        std::fs::set_permissions(&mode_path, std::fs::Permissions::from_mode(0o666)).unwrap();
        let grant = mode_svc.mint_test_enable_grant(60_000).unwrap().grant;
        assert_eq!(
            mode_svc.trigger_unlock(Some("abc")).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            mode_svc.set_enabled(true, Some(&grant)).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            mode_svc.set_enabled(false, None).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(std::fs::read_to_string(&mode_path).unwrap(), "{}");
        assert_eq!(
            std::fs::metadata(&mode_path).unwrap().permissions().mode() & 0o777,
            0o666
        );
        let _ = std::fs::remove_dir_all(&mode_dir);

        let sym_dir = make_temp_state_dir();
        let sym_mock = MockUnlockState::new(false, true);
        let sym_cu = make_cu(&sym_dir, sym_mock);
        let sym_svc =
            LocalProximityUnlockService::new(sym_dir.clone(), sym_cu).with_support_override(true);
        let decoy = sym_dir.join("decoy.json");
        std::fs::write(&decoy, "KEEP_ME").unwrap();
        std::os::unix::fs::symlink(&decoy, sym_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE)).unwrap();
        let grant = sym_svc.mint_test_enable_grant(60_000).unwrap().grant;
        assert_eq!(
            sym_svc.trigger_unlock(Some("abc")).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            sym_svc.set_enabled(true, Some(&grant)).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            sym_svc.set_enabled(false, None).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(std::fs::read_to_string(&decoy).unwrap(), "KEEP_ME");
        let _ = std::fs::remove_dir_all(&sym_dir);

        // Tampered grant file (0o666 and symlink) must fail closed.
        let g_dir = make_temp_state_dir();
        let g_mock = MockUnlockState::new(false, true);
        let g_cu = make_cu(&g_dir, g_mock);
        let g_svc =
            LocalProximityUnlockService::new(g_dir.clone(), g_cu).with_support_override(true);
        let minted = g_svc.mint_test_enable_grant(60_000).unwrap().grant;
        let g_path = g_dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE);
        std::fs::set_permissions(&g_path, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert_eq!(
            g_svc.set_enabled(true, Some(&minted)).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            g_svc.mint_test_enable_grant(60_000).unwrap_err(),
            "proximity_config_untrusted"
        );
        std::fs::remove_file(&g_path).unwrap();
        let g_decoy = g_dir.join("grant-decoy.json");
        std::fs::write(&g_decoy, "KEEP_GRANT").unwrap();
        std::os::unix::fs::symlink(&g_decoy, &g_path).unwrap();
        assert_eq!(
            g_svc.set_enabled(true, Some(&minted)).await.unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(
            g_svc.mint_test_enable_grant(60_000).unwrap_err(),
            "proximity_config_untrusted"
        );
        assert_eq!(std::fs::read_to_string(&g_decoy).unwrap(), "KEEP_GRANT");
        let _ = std::fs::remove_dir_all(&g_dir);
    }

    // Unsupported platform returns supported=false and unsupported_platform.
    let unsup_dir = make_temp_state_dir();
    let unsup_mock = MockUnlockState::new(false, true);
    let unsup_cu = make_cu(&unsup_dir, unsup_mock);
    let unsup_svc = LocalProximityUnlockService::new(unsup_dir.clone(), unsup_cu)
        .with_support_override(false);
    let st = unsup_svc.state().await;
    assert!(!st.supported && !st.enabled && !st.auto_unlock_configured);
    assert_eq!(
        unsup_svc.set_enabled(true, None).await.unwrap_err(),
        "unsupported_platform"
    );
    assert_eq!(
        unsup_svc.trigger_unlock(Some("abc")).await.unwrap_err(),
        "unsupported_platform"
    );
    let _ = std::fs::remove_dir_all(&unsup_dir);
}

#[tokio::test]
async fn queued_and_in_flight_unlock_rechecks_revocation_rotation_and_remote_control() {
    // 1. Queued trigger_unlock invalidated by disable while waiting on unlock_mutex.
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g = svc.mint_test_enable_grant(60_000).unwrap().grant;
        let tok = svc.set_enabled(true, Some(&g)).await.unwrap().token.unwrap();
        mock.screen_locked.store(true, Ordering::SeqCst);

        let guard = cu.unlock_mutex().lock().await;
        let svc_task = Arc::clone(&svc);
        let tok_task = tok.clone();
        let handle = tokio::spawn(async move { svc_task.trigger_unlock(Some(&tok_task)).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        svc.set_enabled(false, None).await.unwrap();
        drop(guard);

        assert_eq!(handle.await.unwrap().unwrap_err(), "proximity_unlock_disabled");
        assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 2. Queued trigger_unlock invalidated by token rotation while waiting on unlock_mutex.
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
        let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();
        mock.screen_locked.store(true, Ordering::SeqCst);

        let guard = cu.unlock_mutex().lock().await;
        let svc_task = Arc::clone(&svc);
        let tok_task = tok_v1.clone();
        let handle = tokio::spawn(async move { svc_task.trigger_unlock(Some(&tok_task)).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        // Replace config atomically with a rotated token hash (mode 0600) while unlock_mutex is held.
        let rotated_hash = hex::encode(Sha256::digest(b"rotated-token-v2"));
        let rotated_cfg = serde_json::json!({
            "version": 1,
            "enabled": true,
            "tokenHashSha256": rotated_hash,
            "updatedAtMs": 9_999_999_999u64
        });
        let cfg_path = dir.join(LOCAL_PROXIMITY_UNLOCK_FILE);
        let tmp_path = dir.join(".rotated.tmp");
        std::fs::write(&tmp_path, serde_json::to_vec(&rotated_cfg).unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        std::fs::rename(&tmp_path, &cfg_path).unwrap();
        drop(guard);

        assert_eq!(handle.await.unwrap().unwrap_err(), "invalid_proximity_token");
        assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 3. In-flight trigger_unlock blocked inside probe_state is rejected by pre_perform_hook
    //    when remote control activates mid-flight (ZERO perform_calls).
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
        let tok = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

        mock.screen_locked.store(true, Ordering::SeqCst);
        mock.gate_probe.store(true, Ordering::SeqCst);
        let svc_task = Arc::clone(&svc);
        let tok_task = tok.clone();
        let handle = tokio::spawn(async move { svc_task.trigger_unlock(Some(&tok_task)).await });
        mock.probe_entered.notified().await;
        bridge.0.store(true, Ordering::SeqCst);
        mock.probe_release.notify_waiters();

        assert_eq!(handle.await.unwrap().unwrap_err(), "remote_control_locked");
        assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 4. In-flight trigger_unlock blocked inside probe_state is rejected when disabled mid-flight.
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
        let tok = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

        mock.screen_locked.store(true, Ordering::SeqCst);
        mock.gate_probe.store(true, Ordering::SeqCst);
        let svc_task = Arc::clone(&svc);
        let tok_task = tok.clone();
        let handle = tokio::spawn(async move { svc_task.trigger_unlock(Some(&tok_task)).await });
        mock.probe_entered.notified().await;
        svc.set_enabled(false, None).await.unwrap();
        mock.probe_release.notify_waiters();

        assert_eq!(handle.await.unwrap().unwrap_err(), "proximity_unlock_disabled");
        assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 5. In-flight set_enabled(true, grant) blocked inside probe_state is rejected when remote
    //    control activates mid-flight, preserving config and grant.
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
        mock.gate_probe.store(true, Ordering::SeqCst);
        let svc_task = Arc::clone(&svc);
        let g_task = g1.clone();
        let handle = tokio::spawn(async move { svc_task.set_enabled(true, Some(&g_task)).await });
        mock.probe_entered.notified().await;
        bridge.0.store(true, Ordering::SeqCst);
        mock.probe_release.notify_waiters();

        assert_eq!(handle.await.unwrap().unwrap_err(), "remote_control_locked");
        assert!(!dir.join(LOCAL_PROXIMITY_UNLOCK_FILE).exists());
        assert!(dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 6. Queued trigger_unlock blocked on unlock_mutex is rejected when remote control activates
    //    before unlock_mutex is released (ZERO perform_calls).
    {
        let dir = make_temp_state_dir();
        let mock = MockUnlockState::new(false, true);
        let cu = make_cu(&dir, Arc::clone(&mock));
        let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
        let svc = Arc::new(
            LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
                .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
                .with_support_override(true)
                .with_cooldown(Duration::from_millis(0)),
        );
        let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
        let tok = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();
        mock.screen_locked.store(true, Ordering::SeqCst);

        let guard = cu.unlock_mutex().lock().await;
        let svc_task = Arc::clone(&svc);
        let tok_task = tok.clone();
        let handle = tokio::spawn(async move { svc_task.trigger_unlock(Some(&tok_task)).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        bridge.0.store(true, Ordering::SeqCst);
        drop(guard);

        assert_eq!(handle.await.unwrap().unwrap_err(), "remote_control_locked");
        assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn set_enabled_concurrent_disable_aborts_enable_without_resurrecting_config() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );
    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    mock.gate_probe.store(true, Ordering::SeqCst);

    let svc_enable = Arc::clone(&svc);
    let g_task = g1.clone();
    let enable_handle =
        tokio::spawn(async move { svc_enable.set_enabled(true, Some(&g_task)).await });
    mock.probe_entered.notified().await;
    svc.set_enabled(false, None).await.unwrap();
    mock.probe_release.notify_waiters();

    assert_eq!(enable_handle.await.unwrap().unwrap_err(), "authority_revoked");
    let cfg_json: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join(LOCAL_PROXIMITY_UNLOCK_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(cfg_json["enabled"], false);
    assert_eq!(cfg_json["tokenHashSha256"], "");
    assert!(dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn local_panel_state_and_actions_do_not_block_on_unlock_mutex() {
    let state_dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&state_dir, Arc::clone(&mock));
    let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
    let svc = Arc::new(
        LocalProximityUnlockService::new(state_dir.clone(), Arc::clone(&cu))
            .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );
    let g = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok = svc.set_enabled(true, Some(&g)).await.unwrap().token.unwrap();
    let (_cred_tx, cred_rx) = watch::channel(make_cred());
    let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
    let callbacks: Arc<dyn LocalPanelCallbacks> = Arc::new(
        EdgeLocalPanelCallbacks::new(
            state_dir.clone(),
            cred_rx,
            bridge.clone(),
            ws_rx,
        )
        .with_proximity_unlock_service(Arc::clone(&svc)),
    );
    let (stop_tx, stop_rx) = watch::channel(false);
    let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, stop_rx)
        .await
        .unwrap();
    let addr = server.local_addr();
    let (cookie, csrf) = bootstrap_panel_session(addr).await;

    // Hold unlock_mutex continuously to simulate a long-running remote unlock.
    let _guard = cu.unlock_mutex().lock().await;
    let start = Instant::now();

    let (s, _, _) = http_raw(addr, "GET", LOCAL_PANEL_STATE_PATH, &[("Cookie", &cookie)], "").await;
    assert_eq!(s, 200);

    bridge.0.store(true, Ordering::SeqCst);
    for payload in [
        serde_json::json!({ "action": "pause" }),
        serde_json::json!({ "action": "local_password_reveal" }),
        serde_json::json!({ "action": "proximity_unlock", "token": tok }),
    ] {
        let (s, j) = post_action(addr, &cookie, &csrf, payload).await;
        assert_eq!(s, 409);
        assert_eq!(j["error"], "remote_control_locked");
    }
    assert!(
        start.elapsed() < Duration::from_millis(500),
        "GET /api/state and unrelated actions must not wait on unlock_mutex (took {:?})",
        start.elapsed()
    );

    let _ = stop_tx.send(true);
    server.shutdown().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn shared_computer_use_manager_serializes_with_local_proximity_unlock() {
    let state_dir = make_temp_state_dir();
    let mock = MockUnlockState::new(true, true);
    let cu = make_cu(&state_dir, Arc::clone(&mock));
    let svc = LocalProximityUnlockService::new(state_dir.clone(), Arc::clone(&cu))
        .with_support_override(true)
        .with_cooldown(Duration::from_millis(0));

    let probe_err = {
        let _remote_guard = cu.unlock_mutex().lock().await;
        cu.probe_screen_locked(Instant::now() + Duration::from_millis(40))
            .await
            .unwrap_err()
    };
    assert_eq!(probe_err, "unlock_timeout");

    mock.screen_locked.store(false, Ordering::SeqCst);
    let g = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok = svc.set_enabled(true, Some(&g)).await.unwrap().token.unwrap();
    mock.screen_locked.store(true, Ordering::SeqCst);
    assert_eq!(svc.trigger_unlock(Some(&tok)).await.unwrap().status, "unlocked");
    assert_eq!(mock.perform_calls.load(Ordering::SeqCst), 1);
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn build_shared_runtime_media_preserves_edge_extension() {
    let state_dir = make_temp_state_dir();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&state_dir),
        state_dir: state_dir.clone(),
        binary_path: None,
        log_level: "info".to_string(),
        headless: true,
    };
    let cred_shared = Arc::new(Mutex::new(make_cred()));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let ext = RecordingEdgeExtension::new();
    let ext_trait: Arc<dyn EdgeExtension> = ext.clone();
    let media = build_shared_runtime_media(&cfg, cred_shared, bridge, None, ext_trait);

    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);
    media.edge_ext.on_authenticated(EdgeExtensionContext {
        config: cfg,
        node_id: Some("1234567890".to_string()),
        server_id: "srv-1".to_string(),
        server_url: "https://app.im.codes".to_string(),
        out_tx: out_tx.clone(),
        auth_rx: auth_rx.clone(),
        shutdown_rx,
    });
    assert!(media.edge_ext.dispatch_message(
        "ext.custom.ping",
        &serde_json::json!({}),
        &out_tx,
        &auth_rx,
    ));
    assert_eq!(ext.authenticated_calls.load(Ordering::SeqCst), 1);
    assert_eq!(ext.dispatched_calls.load(Ordering::SeqCst), 1);
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[test]
fn mint_enable_grant_requires_elevated_caller() {
    let dir = make_temp_state_dir();
    assert_eq!(
        mint_enable_grant_with_elevation(&dir, false, 60_000).unwrap_err(),
        "proximity_authorization_required"
    );
    assert!(!dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());

    let ok = mint_enable_grant_with_elevation(&dir, true, 60_000).unwrap();
    assert_eq!(ok.grant.len(), 64);
    assert!(dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn unix_writable_state_dir_fails_closed() {
    use std::os::unix::fs::PermissionsExt;
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = LocalProximityUnlockService::new(dir.clone(), cu).with_support_override(true);
    let grant = svc.mint_test_enable_grant(60_000).unwrap().grant;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();

    assert_eq!(
        svc.trigger_unlock(Some("abc")).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.set_enabled(true, Some(&grant)).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.set_enabled(false, None).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.mint_test_enable_grant(60_000).unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o777
    );
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn windows_state_acl_policy_rejects_untrusted_principals_and_inheritance() {
    let dir_flags = ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT;
    let valid_dir_aces = vec![
        WindowsAclAce {
            sid: WINDOWS_SYSTEM_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        },
        WindowsAclAce {
            sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        },
    ];
    let valid_file_aces = vec![
        WindowsAclAce {
            sid: WINDOWS_SYSTEM_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: 0,
        },
        WindowsAclAce {
            sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: 0,
        },
    ];

    // Valid SYSTEM / Administrators protected DACLs pass for both dirs and files.
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &valid_dir_aces, true),
        Ok(())
    );
    assert_eq!(
        evaluate_windows_state_acl(
            Some(WINDOWS_ADMINISTRATORS_SID),
            true,
            true,
            &valid_file_aces,
            false
        ),
        Ok(())
    );

    // Standard user, Users, Authenticated Users, and Everyone ACEs fail closed.
    for extra_sid in ["S-1-5-21-100-200-300-1001", "S-1-5-32-545", "S-1-5-11", "S-1-1-0"] {
        let mut aces = valid_dir_aces.clone();
        aces.push(WindowsAclAce {
            sid: extra_sid.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        });
        assert_eq!(
            evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &aces, true),
            Err("unexpected_principal"),
            "principal {extra_sid} must be rejected"
        );
    }

    // Standard-user owner fails closed.
    assert_eq!(
        evaluate_windows_state_acl(
            Some("S-1-5-21-100-200-300-1001"),
            true,
            true,
            &valid_dir_aces,
            true
        ),
        Err("unauthorized_owner")
    );

    // Missing or unprotected (inherited) DACL fails closed.
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), false, true, &valid_dir_aces, true),
        Err("dacl_inheritance_enabled")
    );
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, false, &valid_dir_aces, true),
        Err("dacl_inheritance_enabled")
    );

    // Inherited ACE flag fails closed.
    let mut inherited = valid_file_aces.clone();
    inherited[0].flags |= ACE_FLAG_INHERITED;
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &inherited, false),
        Err("inherited_ace_present")
    );

    // Deny ACE fails closed.
    let mut with_deny = valid_file_aces.clone();
    with_deny.push(WindowsAclAce {
        sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
        is_deny: true,
        access_mask: 0x0002,
        flags: 0,
    });
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &with_deny, false),
        Err("deny_ace_present")
    );

    // Missing privileged FullControl fails closed.
    let mut missing_admin = valid_file_aces.clone();
    missing_admin.pop();
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &missing_admin, false),
        Err("missing_privileged_full_control")
    );

    // Directory missing OI|CI inheritance flags fails closed.
    let no_inherit = valid_file_aces.clone();
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &no_inherit, true),
        Err("missing_inheritance_flags")
    );
}

#[cfg(target_os = "windows")]
#[test]
fn windows_default_temp_dir_fails_protected_acl_check() {
    let dir = make_temp_state_dir();
    assert!(
        crate::windows_file_transfer::win32::verify_protected_dir_acl_win(&dir).is_err(),
        "default user-writable temp dir must not satisfy protected privileged-only ACL"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn set_enabled_rejects_when_screen_locks_before_commit_probe() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );

    // Enable token_v1 while unlocked.
    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

    // Prepare rotation with grant_v2. First probe sees Unlocked and then locks the screen
    // right before the commit-stage probe runs inside config_mutex.
    let g2 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let calls_before = mock.probe_calls.load(Ordering::SeqCst);
    mock.screen_locked.store(false, Ordering::SeqCst);
    mock.lock_after_probe_call.store(calls_before + 1, Ordering::SeqCst);

    let err = svc.set_enabled(true, Some(&g2)).await.unwrap_err();
    assert_eq!(err, "screen_locked");
    assert_eq!(
        mock.probe_calls.load(Ordering::SeqCst),
        calls_before + 2,
        "set_enabled must re-probe screen lock state inside commit phase"
    );
    // Grant must NOT be consumed and token_v1 must remain active (no rotation).
    assert!(dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v1)).await.unwrap().status,
        "unlocked"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn set_enabled_cancels_commit_probe_on_concurrent_disable() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );
    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;

    // Gate only the 2nd (commit-stage) probe inside config_mutex.
    mock.gate_probe_on_call.store(2, Ordering::SeqCst);
    mock.gate_probe.store(true, Ordering::SeqCst);

    let svc_enable = Arc::clone(&svc);
    let g_task = g1.clone();
    let enable_handle =
        tokio::spawn(async move { svc_enable.set_enabled(true, Some(&g_task)).await });
    mock.probe_entered.notified().await;

    // Concurrent disable cancels the commit-stage probe immediately via revocation_tx.
    svc.set_enabled(false, None).await.unwrap();
    assert_eq!(enable_handle.await.unwrap().unwrap_err(), "authority_revoked");
    let cfg_json: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join(LOCAL_PROXIMITY_UNLOCK_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(cfg_json["enabled"], false);
    assert_eq!(cfg_json["tokenHashSha256"], "");
    assert!(dir.join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE).exists());
    let _ = std::fs::remove_dir_all(&dir);
}
