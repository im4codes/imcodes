use crate::config::{now_epoch_ms, runtime_arch, ABI_PROFILE_EDGE, DAEMON_VERSION, EdgeConfig};
use crate::enrollment::{
    is_valid_node_id, normalize_server_origin, persist_credential_and_identity,
    persist_server_endpoints, ControlledNodeCredential,
};
use crate::exec::MachineExecWorker;
use crate::extension::RemoteDesktopBridge;
use crate::file_transfer::{handle_file_message, FileTransferState};
use crate::service::{write_health_lease, write_liveness_lease};
use crate::upgrade::UpgradeCoordinator;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::protocol::Message;
use url::Url;

pub const HEARTBEAT_INTERVAL_MS: u64 = 5_000;
pub const SILENCE_TIMEOUT_MS: u64 = 30_000;
pub const INITIAL_BACKOFF_MS: u64 = 500;
pub const MAX_BACKOFF_MS: u64 = 30_000;
pub const MAX_AUTH_CAPABILITIES: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionExitReason {
    Shutdown,
    PermanentClose { code: u16, reason: &'static str },
}

pub fn build_ws_url(server_url: &str, server_id: &str) -> Result<String, String> {
    let origin = normalize_server_origin(server_url)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("invalid_ws_origin:{e}"))?;
    let ws_scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        other => return Err(format!("unsupported_ws_scheme:{other}")),
    };
    let host = parsed.host_str().ok_or("missing_ws_host")?;
    let host_fmt = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Ok(format!("{ws_scheme}://{host_fmt}{port_part}/api/server/{server_id}/ws"))
}

pub fn build_advertised_capabilities(bridge: &dyn RemoteDesktopBridge) -> Vec<String> {
    let mut caps = vec![
        "file.transfer.upload_fetch.v1".to_string(),
        "file.transfer.download_stream.v1".to_string(),
        "file.transfer.path_handle.v1".to_string(),
        "file.transfer.directory.v1".to_string(),
        "file.transfer.directory.query.v1".to_string(),
        "file.transfer.machine_direct.v1".to_string(),
        "file.transfer.machine_direct_fetch.v1".to_string(),
        "controlled-node.safe-self-upgrade.v2".to_string(),
    ];
    for extra in bridge.capabilities() {
        if !caps.contains(&extra) && caps.len() < MAX_AUTH_CAPABILITIES {
            caps.push(extra);
        }
    }
    caps
}

pub fn build_auth_frame(cred: &ControlledNodeCredential, bridge: &dyn RemoteDesktopBridge) -> Value {
    json!({
        "type": "auth",
        "serverId": cred.server_id,
        "token": cred.token,
        "daemonVersion": DAEMON_VERSION,
        "abiProfile": ABI_PROFILE_EDGE,
        "runtimeArch": runtime_arch(),
        "capabilities": build_advertised_capabilities(bridge),
    })
}

pub async fn run_ws_loop(
    cfg: EdgeConfig,
    initial_cred: ControlledNodeCredential,
    bridge: Arc<dyn RemoteDesktopBridge>,
    mut shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
) -> ConnectionExitReason {
    #[allow(deprecated)] // ring avoids aws-lc-rs CMake/NASM build requirements across musl/Windows targets
    let _ = rustls::crypto::ring::default_provider().install_default();

    let cred_shared = Arc::new(Mutex::new(initial_cred.clone()));
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        initial_cred.server_id.clone(),
        initial_cred.server_url.clone(),
        cfg.clone(),
    ));
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());

    let mut backoff_ms = INITIAL_BACKOFF_MS;
    let mut _clock_offset_ms: i64 = 0;

    loop {
        if *shutdown_rx.borrow() {
            exec_worker.cancel_all().await;
            return ConnectionExitReason::Shutdown;
        }

        let cred_snapshot = cred_shared.lock().await.clone();
        let ws_url = match build_ws_url(&cred_snapshot.server_url, &cred_snapshot.server_id) {
            Ok(u) => u,
            Err(err) => {
                eprintln!("imcodes-edge: invalid ws url: {err}");
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                continue;
            }
        };

        let _ = write_liveness_lease(&cfg);

        match tokio_tungstenite::connect_async(&ws_url).await {
            Ok((ws_stream, _)) => {
                let (mut ws_sink, mut ws_read) = ws_stream.split();
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                let auth_frame = build_auth_frame(&cred_snapshot, bridge.as_ref());
                if ws_sink
                    .send(Message::Text(auth_frame.to_string().into()))
                    .await
                    .is_err()
                {
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                    continue;
                }

                let mut hb_interval = tokio::time::interval(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
                hb_interval.tick().await;
                let mut last_inbound = Instant::now();
                let mut server_answered = false;
                let mut permanent_close: Option<ConnectionExitReason> = None;

                loop {
                    tokio::select! {
                        changed = shutdown_rx.changed() => {
                            if changed.is_ok() && *shutdown_rx.borrow() {
                                let _ = ws_sink.close().await;
                                exec_worker.cancel_all().await;
                                return ConnectionExitReason::Shutdown;
                            }
                        }
                        Some(outbound) = out_rx.recv() => {
                            if ws_sink.send(Message::Text(outbound.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        _ = hb_interval.tick() => {
                            let _ = write_liveness_lease(&cfg);
                            if last_inbound.elapsed() > Duration::from_millis(SILENCE_TIMEOUT_MS) {
                                eprintln!("imcodes-edge: ws silence timeout, reconnecting");
                                break;
                            }
                            let hb = json!({
                                "type": "heartbeat",
                                "daemonVersion": DAEMON_VERSION,
                                "sentAt": now_epoch_ms(),
                            });
                            if ws_sink.send(Message::Text(hb.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        inbound = ws_read.next() => {
                            match inbound {
                                Some(Ok(Message::Text(txt))) => {
                                    last_inbound = Instant::now();
                                    let parsed: Value = match serde_json::from_str(&txt) {
                                        Ok(v) => v,
                                        Err(_) => continue,
                                    };
                                    let msg_type = match parsed.get("type").and_then(|v| v.as_str()) {
                                        Some(t) => t,
                                        None => continue,
                                    };

                                    if msg_type == "heartbeat_ack" {
                                        if let Some(abi) = parsed.get("abiProfile").and_then(|v| v.as_str()) {
                                            if abi != ABI_PROFILE_EDGE {
                                                eprintln!("imcodes-edge: abi mismatch in heartbeat_ack: {abi}");
                                                break;
                                            }
                                        }
                                        if let Some(ack_srv) = parsed.get("serverId").and_then(|v| v.as_str()) {
                                            if ack_srv != cred_snapshot.server_id {
                                                eprintln!("imcodes-edge: serverId mismatch in heartbeat_ack");
                                                break;
                                            }
                                        }
                                        if !server_answered {
                                            server_answered = true;
                                            backoff_ms = INITIAL_BACKOFF_MS;
                                        }
                                        if let (Some(sent_at), Some(server_time)) = (
                                            parsed.get("sentAt").and_then(|v| v.as_u64()),
                                            parsed.get("serverTime").and_then(|v| v.as_u64()),
                                        ) {
                                            let rtt_mid = (sent_at as i64 + now_epoch_ms() as i64) / 2;
                                            _clock_offset_ms = (server_time as i64) - rtt_mid;
                                        }
                                        if let Some(node_id) = parsed.get("nodeId").and_then(|v| v.as_str()) {
                                            if is_valid_node_id(node_id) {
                                                let mut guard = cred_shared.lock().await;
                                                if guard.node_id.as_deref() != Some(node_id) {
                                                    guard.node_id = Some(node_id.to_string());
                                                    let _ = persist_credential_and_identity(&cfg, &guard);
                                                }
                                            }
                                        }
                                        if let Some(urls_arr) = parsed.get("serverUrls").and_then(|v| v.as_array()) {
                                            let urls: Vec<String> = urls_arr
                                                .iter()
                                                .filter_map(|v| v.as_str().map(String::from))
                                                .collect();
                                            let _ = persist_server_endpoints(&cfg, &urls);
                                        }
                                        let _ = write_health_lease(&cfg);
                                        let _ = write_liveness_lease(&cfg);
                                        upgrader.retry_deferred_if_ready(out_tx.clone(), shutdown_tx.clone()).await;
                                        continue;
                                    }

                                    if msg_type == "machine.exec" {
                                        exec_worker.dispatch(parsed, out_tx.clone()).await;
                                    } else if msg_type.starts_with("file.") {
                                        handle_file_message(file_state.clone(), parsed, out_tx.clone()).await;
                                    } else if msg_type == "daemon.upgrade" {
                                        upgrader.handle_command(&parsed, out_tx.clone(), shutdown_tx.clone()).await;
                                    } else if let Some(reply) = bridge.handle_command(msg_type, &parsed) {
                                        let _ = out_tx.send(reply);
                                    }
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    last_inbound = Instant::now();
                                    let _ = ws_sink.send(Message::Pong(p)).await;
                                }
                                Some(Ok(Message::Close(frame))) => {
                                    if let Some(cf) = frame {
                                        let code = u16::from(cf.code);
                                        if code == 4002 {
                                            permanent_close = Some(ConnectionExitReason::PermanentClose {
                                                code,
                                                reason: "capabilities_rejected",
                                            });
                                        } else if code == 4003 {
                                            permanent_close = Some(ConnectionExitReason::PermanentClose {
                                                code,
                                                reason: "credential_revoked",
                                            });
                                        }
                                    }
                                    break;
                                }
                                Some(Err(_)) | None => break,
                                _ => {}
                            }
                        }
                    }
                }

                exec_worker.cancel_all().await;
                if let Some(exit) = permanent_close {
                    return exit;
                }
            }
            Err(err) => {
                eprintln!("imcodes-edge: ws connect failed: {err}");
            }
        }

        // Jittered exponential backoff (0.75..1.25 factor via epoch nanos)
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos();
        let jitter_pct = 75 + (nanos % 51) as u64;
        let sleep_ms = (backoff_ms * jitter_pct) / 100;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    return ConnectionExitReason::Shutdown;
                }
            }
        }
        backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extension::NoopRemoteDesktopBridge;

    #[test]
    fn builds_ws_url_and_bounded_auth_frame() {
        assert_eq!(
            build_ws_url("https://im.example.com/", "srv_1").unwrap(),
            "wss://im.example.com/api/server/srv_1/ws"
        );
        assert_eq!(
            build_ws_url("http://127.0.0.1:3000", "srv_2").unwrap(),
            "ws://127.0.0.1:3000/api/server/srv_2/ws"
        );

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
        let auth = build_auth_frame(&cred, &NoopRemoteDesktopBridge);
        assert_eq!(auth["type"], "auth");
        assert_eq!(auth["abiProfile"], "edge");
        assert!(auth["capabilities"].as_array().unwrap().len() <= MAX_AUTH_CAPABILITIES);
    }
}
