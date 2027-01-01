#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::extension::NoopRemoteDesktopBridge;

struct WorkerTelemetryBridge {
    telemetry: std::sync::Mutex<(Option<String>, Option<String>)>,
}

impl RemoteDesktopBridge for WorkerTelemetryBridge {
    fn installed_worker_telemetry(&self) -> (Option<String>, Option<String>) {
        self.telemetry.lock().unwrap().clone()
    }
}

#[cfg(unix)]
struct WritePauseGate {
    paused: std::sync::atomic::AtomicBool,
    in_flush_wait: Arc<tokio::sync::Notify>,
    waker: std::sync::Mutex<Option<std::task::Waker>>,
}

#[cfg(unix)]
impl WritePauseGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            paused: std::sync::atomic::AtomicBool::new(false),
            in_flush_wait: Arc::new(tokio::sync::Notify::new()),
            waker: std::sync::Mutex::new(None),
        })
    }

    fn pause(&self) {
        self.paused.store(true, std::sync::atomic::Ordering::Release);
    }

    fn resume(&self) {
        self.paused.store(false, std::sync::atomic::Ordering::Release);
        if let Some(w) = self.waker.lock().unwrap().take() {
            w.wake();
        }
    }

    fn is_paused(&self) -> bool {
        self.paused.load(std::sync::atomic::Ordering::Acquire)
    }
}

#[cfg(unix)]
struct PausableWsSink<S> {
    inner: S,
    gate: Arc<WritePauseGate>,
    pause_current_flush: bool,
}

#[cfg(unix)]
impl<S> PausableWsSink<S> {
    fn new(inner: S, gate: Arc<WritePauseGate>) -> Self {
        Self {
            inner,
            gate,
            pause_current_flush: false,
        }
    }
}

#[cfg(unix)]
impl<S> futures_util::Sink<Message> for PausableWsSink<S>
where
    S: futures_util::Sink<Message> + Unpin,
{
    type Error = S::Error;

    fn poll_ready(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::pin::Pin::new(&mut self.inner).poll_ready(cx)
    }

    fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
        let is_pausable_data = match &item {
            Message::Text(txt) => {
                txt.contains("\"machine.terminal.output\"")
                    || txt.contains("\"kvm.frame\"")
            }
            _ => false,
        };
        self.pause_current_flush = is_pausable_data && self.gate.is_paused();
        std::pin::Pin::new(&mut self.inner).start_send(item)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        if self.pause_current_flush && self.gate.is_paused() {
            *self.gate.waker.lock().unwrap() = Some(cx.waker().clone());
            if self.gate.is_paused() {
                self.gate.in_flush_wait.notify_waiters();
                return std::task::Poll::Pending;
            }
        }
        self.pause_current_flush = false;
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_close(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::pin::Pin::new(&mut self.inner).poll_close(cx)
    }
}

#[cfg(unix)]
async fn spawn_pausable_ws_loop(
    ws_write_timeout: Duration,
) -> (
    tokio::task::JoinHandle<ConnectedLoopOutcome>,
    tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    Arc<WritePauseGate>,
    Arc<MachineTerminalManager>,
    watch::Sender<bool>,
    std::path::PathBuf,
) {
    let kvm = Arc::new(KvmPlugin::from_config(
        crate::kvm::driver::KvmConfig::with_explicit_url("http://127.0.0.1:0"),
    ));
    spawn_pausable_ws_loop_with_kvm(ws_write_timeout, kvm).await
}

#[cfg(unix)]
async fn spawn_pausable_ws_loop_with_kvm(
    ws_write_timeout: Duration,
    kvm_for_task: Arc<KvmPlugin>,
) -> (
    tokio::task::JoinHandle<ConnectedLoopOutcome>,
    tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    Arc<WritePauseGate>,
    Arc<MachineTerminalManager>,
    watch::Sender<bool>,
    std::path::PathBuf,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let dir = std::env::temp_dir().join(format!(
        "imcodes_ws_pausable_sink_{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_pausable_1".into(),
        server_url: format!("http://{addr}"),
        node_id: Some("5287571499".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let exec_worker = MachineExecWorker::new();
    let terminal_manager = Arc::new(MachineTerminalManager::with_bound_user(
        cred.bound_user.clone(),
    ));
    let file_state = Arc::new(FileTransferState::new(
        cred.server_id.clone(),
        cred.server_url.clone(),
        cfg.clone(),
    ));
    let (out_tx, out_rx) = mpsc::unbounded_channel::<Value>();
    let (pty_out_tx, pty_out_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
    let ws_buffered_bytes = Arc::new(AtomicUsize::new(0));
    let pf_manager = Arc::new(
        PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::clone(&ws_buffered_bytes),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(false);
    let sent_caps = if kvm_for_task.is_kvm_enabled() {
        build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_for_task.as_ref()))
    } else {
        build_advertised_capabilities(bridge.as_ref())
    };

    let connect_fut = tokio_tungstenite::connect_async(format!("ws://{addr}"));
    let accept_fut = async {
        let (tcp, _) = listener.accept().await.unwrap();
        tokio_tungstenite::accept_async(tcp).await.unwrap()
    };
    let (client_res, mut srv_ws) = tokio::join!(connect_fut, accept_fut);
    let (client_ws, _) = client_res.unwrap();

    let (ws_sink, ws_read) = client_ws.split();
    let gate = WritePauseGate::new();
    let pausable_sink = PausableWsSink::new(ws_sink, Arc::clone(&gate));

    srv_ws
        .send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_pausable_1",
                "nodeId": "5287571499",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let tm_for_task = Arc::clone(&terminal_manager);
    let cu_for_task = Arc::new(ComputerUseManager::new());
    let ext_for_task: Arc<dyn EdgeExtension> = Arc::new(NoopEdgeExtension);
    let ext_mcp_for_task = Arc::new(ExternalMcpManager::with_dir_override(Some(
        std::path::PathBuf::new(),
    )));
    let shutdown_tx_for_task = shutdown_tx.clone();
    let loop_handle = tokio::spawn(async move {
        let mut backoff_ms = INITIAL_BACKOFF_MS;
        let outcome = run_connected_ws_loop(
            pausable_sink,
            ws_read,
            &cfg,
            &cred_shared,
            &bridge,
            &exec_worker,
            &cu_for_task,
            &tm_for_task,
            &file_state,
            &pf_manager,
            &upgrader,
            &kvm_for_task,
            &ext_for_task,
            &ext_mcp_for_task,
            &Arc::new(crate::live_control_p2p::LiveControlP2pManager::new()),
            &mut shutdown_rx,
            &shutdown_tx_for_task,
            None,
            (
                "srv_pausable_1".to_string(),
                format!("http://{addr}"),
                "tok".to_string(),
            ),
            None,
            None,
            None,
            &auth_tx,
            &auth_rx,
            &out_tx,
            out_rx,
            &pty_out_tx,
            pty_out_rx,
            &ws_buffered_bytes,
            &sent_caps,
            HEARTBEAT_INTERVAL_MS,
            ws_write_timeout,
            &mut backoff_ms,
        )
        .await;
        let _ = tm_for_task.close_all("test_cleanup").await;
        exec_worker.cancel_all().await;
        pf_manager.close_all("test_cleanup").await;
        outcome
    });

    (loop_handle, srv_ws, gate, terminal_manager, shutdown_tx, dir)
}

mod part1;
mod part2;
mod part3;
mod part4;
