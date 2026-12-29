#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::remote_desktop::{
    REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
    REMOTE_DESKTOP_WORKER_CRASH_TYPE,
};
#[allow(unused_imports)]
use crate::remote_desktop::ipc::{
    frame_jsonl, read_bounded_jsonl_line, WorkerSessionHandle,
    REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
};
#[allow(unused_imports)]
use crate::upgrade::UpgradeCoordinator;
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::sync::atomic::AtomicUsize;
#[allow(unused_imports)]
use tokio::io::BufReader;

fn sample_cap() -> &'static str {
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}

fn make_prepare(sid: &str) -> Value {
    json!({
        "type": REMOTE_DESKTOP_MSG_PREPARE,
        "requestId": "req_1",
        "sessionId": sid,
        "capability": sample_cap(),
        "expiresAt": 9_999_999_999_999u64,
        "leaseExpiresAt": 9_999_999_999_999u64,
        "daemonGeneration": 1,
        "mode": "control",
        "inputEpoch": 1,
        "iceServers": []
    })
}

fn test_cfg(dir: &PathBuf) -> EdgeConfig {
    EdgeConfig {
        credential_path: crate::config::default_credential_path(dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    }
}

fn test_cred() -> ControlledNodeCredential {
    ControlledNodeCredential {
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
    }
}

struct DuplexTestLauncher {
    seen_order: Arc<StdMutex<Vec<String>>>,
    capabilities: Arc<StdMutex<Vec<String>>>,
    spawn_count: Arc<AtomicUsize>,
    auto_emit_terminal_on_stop: bool,
    hold_close_rx: Option<watch::Receiver<bool>>,
    recorded_commands: Option<Arc<StdMutex<Vec<Value>>>>,
}

impl DuplexTestLauncher {
    fn new(
        seen_order: Arc<StdMutex<Vec<String>>>,
        capabilities: Arc<StdMutex<Vec<String>>>,
        spawn_count: Arc<AtomicUsize>,
    ) -> Self {
        Self {
            seen_order,
            capabilities,
            spawn_count,
            auto_emit_terminal_on_stop: true,
            hold_close_rx: None,
            recorded_commands: None,
        }
    }

    fn with_recorded_commands(
        mut self,
        recorded_commands: Arc<StdMutex<Vec<Value>>>,
    ) -> Self {
        self.recorded_commands = Some(recorded_commands);
        self
    }

    fn clone_with_hold(&self, hold_rx: watch::Receiver<bool>) -> Self {
        Self {
            seen_order: Arc::clone(&self.seen_order),
            capabilities: Arc::clone(&self.capabilities),
            spawn_count: Arc::clone(&self.spawn_count),
            auto_emit_terminal_on_stop: self.auto_emit_terminal_on_stop,
            hold_close_rx: Some(hold_rx),
            recorded_commands: self.recorded_commands.clone(),
        }
    }

    fn clone_with_recorded(&self, rec: Arc<StdMutex<Vec<Value>>>) -> Self {
        Self {
            seen_order: Arc::clone(&self.seen_order),
            capabilities: Arc::clone(&self.capabilities),
            spawn_count: Arc::clone(&self.spawn_count),
            auto_emit_terminal_on_stop: self.auto_emit_terminal_on_stop,
            hold_close_rx: self.hold_close_rx.clone(),
            recorded_commands: Some(rec),
        }
    }
}

impl WorkerLauncher for DuplexTestLauncher {
    fn start_worker(
        &self,
        connection_generation: u64,
        event_tx: mpsc::UnboundedSender<WorkerEvent>,
    ) -> crate::remote_desktop::ipc::BoxFuture<
        '_,
        Result<(WorkerSessionHandle, Option<String>), String>,
    > {
        self.spawn_count.fetch_add(1, Ordering::AcqRel);
        let seen = Arc::clone(&self.seen_order);
        let recorded_commands = self.recorded_commands.clone();
        let auto_term = self.auto_emit_terminal_on_stop;
        let hold_close = self.hold_close_rx.clone();
        Box::pin(async move {
            let (daemon_stream, worker_stream) = tokio::io::duplex(64 * 1024);
            let (d_read, mut d_write) = tokio::io::split(daemon_stream);
            let (w_read, mut w_write) = tokio::io::split(worker_stream);
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
            let closed = Arc::new(StdMutex::new(false));
            let closed_pump = Arc::clone(&closed);
            let (closed_tx, closed_rx) = watch::channel(false);
            let ev_tx = event_tx.clone();

            tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                let mut reader = BufReader::new(d_read);
                loop {
                    tokio::select! {
                        cmd = out_rx.recv() => {
                            match cmd {
                                Some(v) => {
                                    let bytes = frame_jsonl(&v, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap();
                                    if d_write.write_all(&bytes).await.is_err() {
                                        break;
                                    }
                                }
                                None => break,
                            }
                        }
                        line = read_bounded_jsonl_line(&mut reader, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) => {
                            match line {
                                Ok(Some(l)) => { let _ = ev_tx.send(WorkerEvent::Line(l)); }
                                _ => {
                                    *closed_pump.lock().unwrap() = true;
                                    let _ = ev_tx.send(WorkerEvent::Disconnected("duplex_eof".into()));
                                    break;
                                }
                            }
                        }
                    }
                }
                if let Some(mut release_rx) = hold_close {
                    while !*release_rx.borrow() {
                        if release_rx.changed().await.is_err() {
                            break;
                        }
                    }
                }
                *closed_pump.lock().unwrap() = true;
                let _ = closed_tx.send(true);
            });

            tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                let mut wr = BufReader::new(w_read);
                while let Ok(Some(line)) =
                    read_bounded_jsonl_line(&mut wr, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).await
                {
                    let val: Value = serde_json::from_str(&line).unwrap();
                    let t = val["type"].as_str().unwrap_or("").to_string();
                    if let Some(rec) = recorded_commands.as_ref() {
                        rec.lock().unwrap().push(val.clone());
                    }
                    seen.lock().unwrap().push(format!("{t}:{}", val["sessionId"].as_str().unwrap_or("")));
                    match t.as_str() {
                        REMOTE_DESKTOP_MSG_PREPARE => {
                            let reply = json!({
                                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                "requestId": val["requestId"],
                                "sessionId": val["sessionId"],
                                "capability": val["capability"],
                                "mode": val["mode"],
                                "inputEpoch": val["inputEpoch"],
                                "reason": "initial"
                            });
                            let _ = w_write
                                .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                .await;
                        }
                        "remote_desktop.offer" => {
                            let reply = json!({
                                "type": REMOTE_DESKTOP_MSG_ANSWER,
                                "requestId": val["requestId"],
                                "sessionId": val["sessionId"],
                                "capability": val["capability"],
                                "sdp": "v=0-answer"
                            });
                            let _ = w_write
                                .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                .await;
                        }
                        REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL if auto_term => {
                            let reply = json!({
                                "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                "requestId": val["requestId"],
                                "sessionId": val["sessionId"],
                                "capability": val["capability"],
                                "reason": "stopped_by_controller"
                            });
                            let _ = w_write
                                .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                .await;
                        }
                        _ => {}
                    }
                }
            });

            Ok((
                WorkerSessionHandle::from_raw_with_close_for_test(
                    out_tx,
                    connection_generation,
                    None,
                    closed,
                    closed_rx,
                    None,
                ),
                None,
            ))
        })
    }

    fn runtime_capabilities(&self) -> Vec<String> {
        self.capabilities.lock().unwrap().clone()
    }
}

async fn wait_for_worker_handle_cleared_with_timeout(
    inner: &BridgeInner,
    require_fence_idle: bool,
    context: &str,
    timeout: Duration,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    let waited = tokio::time::timeout_at(deadline, async {
        loop {
            let worker_none = inner.worker_handle.lock().await.is_none();
            let fence_idle = !require_fence_idle
                || inner.fence.lock().unwrap().is_completely_idle();
            if worker_none && fence_idle && tokio::time::Instant::now() <= deadline {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if waited.is_err() {
        panic!("timed out waiting for worker cleanup ({context}) within {timeout:?}");
    }
}

async fn wait_for_worker_handle_cleared(
    inner: &BridgeInner,
    require_fence_idle: bool,
    context: &str,
) {
    wait_for_worker_handle_cleared_with_timeout(
        inner,
        require_fence_idle,
        context,
        Duration::from_secs(2),
    )
    .await;
}

mod part1;
mod part2;
mod part3;
mod part4;
mod part5;
mod part6;
