use crate::terminal_screen::{TerminalScreen, DEFAULT_MAX_SNAPSHOT_BYTES};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use tokio::sync::{mpsc, oneshot, watch, Mutex};
use tokio::time::Duration;

pub const MACHINE_TERMINAL_CAPABILITY: &str = "machine.terminal.v1";
pub const MACHINE_TERMINAL_REATTACH_CAPABILITY: &str = "machine.terminal.reattach.v1";
pub const TERMINAL_REPLAY_MAX_BYTES_PER_SESSION: usize = 256 * 1024;
pub const TERMINAL_REPLAY_MAX_BYTES_TOTAL: usize = 2 * 1024 * 1024;
const SNAPSHOT_CHUNK_RAW_BYTES: usize = 16 * 1024;
const MAX_SNAPSHOT_CHUNKS: usize = 64;
const MAX_SNAPSHOT_BYTES: usize = DEFAULT_MAX_SNAPSHOT_BYTES;
const MAX_EXITED_TOMBSTONES: usize = 16;
const EXITED_TOMBSTONE_TTL: Duration = Duration::from_secs(300);

pub const MAX_CONCURRENT_TERMINALS: usize = 8;
pub const PTY_HOST_DEFAULT_MAX_TERMINALS: usize = 64;
pub const PTY_HOST_MAX_TERMINALS_CAP: usize = 512;
const PTY_HOST_CMD_QUEUE_CAPACITY: usize = 256;
const PTY_HOST_MAX_ID_LEN: usize = 256;
const PTY_HOST_MAX_ARGS: usize = 64;
const PTY_HOST_MAX_ARG_BYTES: usize = 4_096;
const PTY_HOST_MAX_ENV_ENTRIES: usize = 128;
const PTY_HOST_MAX_ENV_KEY_BYTES: usize = 256;
const PTY_HOST_MAX_ENV_VAL_BYTES: usize = 8_192;
pub const TERMINAL_MIN_COLS: u16 = 1;
pub const TERMINAL_MAX_COLS: u16 = 500;
pub const TERMINAL_MIN_ROWS: u16 = 1;
pub const TERMINAL_MAX_ROWS: u16 = 200;
pub const TERMINAL_MAX_INPUT_BYTES: usize = 16_384;
pub const TERMINAL_OUTPUT_CHUNK_BYTES: usize = 16_384;
pub const TERMINAL_INPUT_QUEUE_CAPACITY: usize = 256;
pub const TERMINAL_MAX_ID_LEN: usize = 64;
pub const TERMINAL_MAX_CWD_BYTES: usize = 4_096;
pub const POST_EXIT_READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
pub const TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_PER_SESSION: usize = 512 * 1024;
pub const TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_TOTAL: usize = 2 * 1024 * 1024;
pub const TERMINAL_BACKPRESSURE_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_ALL_JOIN_TIMEOUT: Duration = Duration::from_secs(4);
const TEARDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const WRITER_JOIN_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug)]
pub struct MeteredTerminalFrame {
    pub payload: Value,
    _permit: Option<OutputPermit>,
    output_session_gen: Option<u64>,
}

impl MeteredTerminalFrame {
    pub fn control(payload: Value) -> Self {
        Self {
            payload,
            _permit: None,
            output_session_gen: None,
        }
    }

    fn opened(payload: Value, session_gen: u64) -> Self {
        Self {
            payload,
            _permit: None,
            output_session_gen: Some(session_gen),
        }
    }

    fn output(payload: Value, permit: OutputPermit, session_gen: u64) -> Self {
        Self {
            payload,
            _permit: Some(permit),
            output_session_gen: Some(session_gen),
        }
    }

    pub fn output_session_gen(&self) -> Option<u64> {
        self.output_session_gen
    }
}

const MAX_SUPPRESSED_SESSIONS: usize = 1024;

#[derive(Debug)]
struct OutboundGateState {
    total_bytes: usize,
    per_session: HashMap<String, usize>,
    suppressed_sessions: HashSet<u64>,
    suppressed_order: VecDeque<u64>,
    waiting_count: usize,
}

#[derive(Debug)]
struct TerminalOutboundGate {
    session_limit: usize,
    total_limit: usize,
    wait_timeout: Duration,
    ws_buffered_bytes: StdMutex<Option<Arc<AtomicUsize>>>,
    state: StdMutex<OutboundGateState>,
    cvar: Condvar,
}

impl TerminalOutboundGate {
    fn new(session_limit: usize, total_limit: usize, wait_timeout: Duration) -> Self {
        Self {
            session_limit,
            total_limit,
            wait_timeout,
            ws_buffered_bytes: StdMutex::new(None),
            state: StdMutex::new(OutboundGateState {
                total_bytes: 0,
                per_session: HashMap::new(),
                suppressed_sessions: HashSet::new(),
                suppressed_order: VecDeque::new(),
                waiting_count: 0,
            }),
            cvar: Condvar::new(),
        }
    }

    #[cfg(test)]
    fn waiter_count(&self) -> usize {
        self.state.lock().map(|g| g.waiting_count).unwrap_or(0)
    }

    fn set_ws_buffered_bytes(&self, ws_buffered: Option<Arc<AtomicUsize>>) {
        if let Ok(mut guard) = self.ws_buffered_bytes.lock() {
            *guard = ws_buffered;
        }
        self.cvar.notify_all();
    }

    fn current_ws_buffered(&self) -> usize {
        self.ws_buffered_bytes
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|a| a.load(Ordering::Acquire)))
            .unwrap_or(0)
    }

    fn wake_all(&self) {
        self.cvar.notify_all();
    }

    fn mark_session_suppressed(&self, session_gen: u64) {
        if let Ok(mut guard) = self.state.lock() {
            if guard.suppressed_sessions.insert(session_gen) {
                guard.suppressed_order.push_back(session_gen);
                while guard.suppressed_order.len() > MAX_SUPPRESSED_SESSIONS {
                    if let Some(evicted) = guard.suppressed_order.pop_front() {
                        guard.suppressed_sessions.remove(&evicted);
                    }
                }
            }
        }
        self.cvar.notify_all();
    }

    fn is_session_suppressed(&self, session_gen: u64) -> bool {
        self.state
            .lock()
            .map(|g| g.suppressed_sessions.contains(&session_gen))
            .unwrap_or(false)
    }

    fn reserve_or_wait(
        self: &Arc<Self>,
        terminal_id: &str,
        bytes: usize,
        stop_reader: &AtomicBool,
        suppress_output: Option<&AtomicBool>,
        auth_rx: &watch::Receiver<bool>,
        attached_flag: Option<&AtomicBool>,
    ) -> Result<OutputPermit, ReserveError> {
        let deadline = std::time::Instant::now() + self.wait_timeout;
        let mut guard = match self.state.lock() {
            Ok(g) => g,
            Err(_) => return Err(ReserveError::Stopped),
        };
        loop {
            if stop_reader.load(Ordering::Acquire) {
                return Err(ReserveError::Stopped);
            }
            if suppress_output.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return Err(ReserveError::Suppressed);
            }
            if let Some(flag) = attached_flag {
                if !flag.load(Ordering::Acquire) {
                    return Err(ReserveError::Detached);
                }
            } else if !*auth_rx.borrow() {
                return Err(ReserveError::Stopped);
            }
            let session_cur = guard.per_session.get(terminal_id).copied().unwrap_or(0);
            let ws_cur = self.current_ws_buffered();
            let would_exceed_session = session_cur.saturating_add(bytes) > self.session_limit;
            let would_exceed_total =
                guard.total_bytes.saturating_add(ws_cur).saturating_add(bytes) > self.total_limit;
            if !would_exceed_session && !would_exceed_total {
                guard.total_bytes = guard.total_bytes.saturating_add(bytes);
                guard
                    .per_session
                    .insert(terminal_id.to_string(), session_cur.saturating_add(bytes));
                return Ok(OutputPermit {
                    gate: Arc::clone(self),
                    terminal_id: terminal_id.to_string(),
                    bytes,
                });
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err(ReserveError::Backpressure);
            }
            let step = (deadline - now).min(Duration::from_millis(50));
            guard.waiting_count = guard.waiting_count.saturating_add(1);
            let (mut next_guard, _) = match self.cvar.wait_timeout(guard, step) {
                Ok(pair) => pair,
                Err(poisoned) => {
                    let mut g = poisoned.into_inner().0;
                    g.waiting_count = g.waiting_count.saturating_sub(1);
                    return Err(ReserveError::Stopped);
                }
            };
            next_guard.waiting_count = next_guard.waiting_count.saturating_sub(1);
            guard = next_guard;
        }
    }
}

#[derive(Debug)]
struct OutputPermit {
    gate: Arc<TerminalOutboundGate>,
    terminal_id: String,
    bytes: usize,
}

impl Drop for OutputPermit {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.gate.state.lock() {
            guard.total_bytes = guard.total_bytes.saturating_sub(self.bytes);
            if let Some(cur) = guard.per_session.get_mut(&self.terminal_id) {
                *cur = cur.saturating_sub(self.bytes);
                if *cur == 0 {
                    guard.per_session.remove(&self.terminal_id);
                }
            }
        }
        self.gate.cvar.notify_all();
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
enum ReserveError {
    Stopped,
    Suppressed,
    Detached,
    Backpressure,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
enum ReaderStopReason {
    Eof,
    IoError,
    Backpressure,
}

#[derive(Debug, Default, Clone)]
struct TransportSink {
    generation: u64,
    authenticated: bool,
    ctrl_tx: Option<mpsc::UnboundedSender<Value>>,
    pty_tx: Option<mpsc::UnboundedSender<MeteredTerminalFrame>>,
    auth_rx: Option<watch::Receiver<bool>>,
}

#[derive(Debug, Clone)]
struct ReplayChunk {
    seq: u64,
    raw: Vec<u8>,
}

#[derive(Debug)]
struct TerminalSessionLiveState {
    cols: u16,
    rows: u16,
    shell: String,
    pid: Option<u32>,
    next_seq: u64,
    last_live_sent_seq: u64,
    attached: bool,
    attach_epoch: u64,
    attached_sink_gen: u64,
    replay_trimmed: bool,
    replay_bytes: usize,
    replay_chunks: VecDeque<ReplayChunk>,
    screen: TerminalScreen,
    active_replay_flag: Option<Arc<AtomicBool>>,
}

#[derive(Debug, Clone)]
struct ExitedSessionTombstone {
    terminal_id: String,
    owner_id: Option<String>,
    shell: String,
    cols: u16,
    rows: u16,
    pid: Option<u32>,
    exit_code: Option<i32>,
    signal: Option<String>,
    reason: Option<String>,
    final_seq: u64,
    replay_trimmed: bool,
    replay_chunks: Vec<ReplayChunk>,
    snapshot_ansi: Option<Vec<u8>>,
    exited_at: tokio::time::Instant,
}

#[derive(Debug, Clone)]
pub struct MachineTerminalManager {
    sessions: Arc<Mutex<HashMap<String, SessionSlot>>>,
    tasks: Arc<Mutex<HashMap<String, tokio::task::JoinHandle<()>>>>,
    exited_tombstones: Arc<StdMutex<VecDeque<ExitedSessionTombstone>>>,
    metered_sink: Arc<StdMutex<Option<mpsc::UnboundedSender<MeteredTerminalFrame>>>>,
    transport_sink: Arc<StdMutex<TransportSink>>,
    outbound_gate: Arc<TerminalOutboundGate>,
    next_session_gen: Arc<AtomicU64>,
    total_replay_bytes: Arc<AtomicUsize>,
    replay_session_limit: usize,
    replay_total_limit: usize,
    teardown_delay: Duration,
    inner_join_timeout_override: Option<Duration>,
    max_sessions: usize,
    allow_custom_launch: bool,
    bound_user: Option<String>,
    #[cfg(test)]
    simulate_root: bool,
    #[cfg(test)]
    active_replay_workers: Arc<AtomicUsize>,
}

#[cfg(test)]
struct ReplayWorkerGuard(Arc<AtomicUsize>);

#[cfg(test)]
impl ReplayWorkerGuard {
    fn enter(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self(Arc::clone(counter))
    }
}

#[cfg(test)]
impl Drop for ReplayWorkerGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

type PtySpawner = Box<
    dyn FnOnce(&ShellSpec, Option<&str>, u16, u16) -> Result<SpawnedPty, (&'static str, String)>
        + Send,
>;

#[derive(Debug, Clone)]
enum SessionSlot {
    Opening {
        cancel_tx: watch::Sender<bool>,
        owner_id: Option<String>,
        resumable: bool,
        detached: Arc<AtomicBool>,
        ready_rx: watch::Receiver<bool>,
    },
    Active(Arc<TerminalSessionHandle>),
    Closing,
}

#[derive(Debug)]
struct TerminalSessionHandle {
    input_tx: mpsc::Sender<Vec<u8>>,
    close_tx: watch::Sender<Option<String>>,
    resizer: Arc<PtyResizer>,
    resumable: bool,
    owner_id: Option<String>,
    attached_flag: Arc<AtomicBool>,
    suppress_output: Arc<AtomicBool>,
    session_gen: u64,
    state: Arc<StdMutex<TerminalSessionLiveState>>,
}

impl Default for MachineTerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl MachineTerminalManager {
    pub fn new() -> Self {
        Self::with_limits(
            TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_PER_SESSION,
            TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_TOTAL,
            TERMINAL_BACKPRESSURE_WAIT_TIMEOUT,
        )
    }

    pub fn with_bound_user(bound_user: Option<String>) -> Self {
        let mut mgr = Self::new();
        mgr.bound_user = bound_user;
        mgr
    }

    pub fn with_limits(
        session_limit: usize,
        total_limit: usize,
        backpressure_timeout: Duration,
    ) -> Self {
        Self::with_replay_limits(
            session_limit,
            total_limit,
            backpressure_timeout,
            TERMINAL_REPLAY_MAX_BYTES_PER_SESSION,
            TERMINAL_REPLAY_MAX_BYTES_TOTAL,
        )
    }

    pub fn with_replay_limits(
        session_limit: usize,
        total_limit: usize,
        backpressure_timeout: Duration,
        replay_session_limit: usize,
        replay_total_limit: usize,
    ) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            exited_tombstones: Arc::new(StdMutex::new(VecDeque::new())),
            metered_sink: Arc::new(StdMutex::new(None)),
            transport_sink: Arc::new(StdMutex::new(TransportSink::default())),
            outbound_gate: Arc::new(TerminalOutboundGate::new(
                session_limit,
                total_limit,
                backpressure_timeout,
            )),
            next_session_gen: Arc::new(AtomicU64::new(1)),
            total_replay_bytes: Arc::new(AtomicUsize::new(0)),
            replay_session_limit: replay_session_limit.max(1024),
            replay_total_limit: replay_total_limit.max(1024),
            teardown_delay: Duration::ZERO,
            inner_join_timeout_override: None,
            max_sessions: MAX_CONCURRENT_TERMINALS,
            allow_custom_launch: false,
            bound_user: None,
            #[cfg(test)]
            simulate_root: false,
            #[cfg(test)]
            active_replay_workers: Arc::new(AtomicUsize::new(0)),
        }
    }

    #[cfg(test)]
    fn outbound_gate_waiter_count_for_test(&self) -> usize {
        self.outbound_gate.waiter_count()
    }

    #[cfg(test)]
    fn active_replay_workers_for_test(&self) -> usize {
        self.active_replay_workers.load(Ordering::Acquire)
    }

    /// Create a manager dedicated to local daemon `--pty-host` stdio multiplexing.
    /// Remote WebSocket `MachineTerminalManager::new()` remains locked to 8 sessions
    /// and strict shell allowlists without caller env/args.
    pub fn for_pty_host(max_sessions: usize) -> Self {
        let clamped = max_sessions.clamp(1, PTY_HOST_MAX_TERMINALS_CAP);
        let total_limit = TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_TOTAL
            .max(clamped.saturating_mul(256 * 1024));
        Self::with_pty_host_limits(
            clamped,
            TERMINAL_OUTPUT_MAX_BUFFERED_BYTES_PER_SESSION,
            total_limit,
            TERMINAL_BACKPRESSURE_WAIT_TIMEOUT,
        )
    }

    pub fn with_pty_host_limits(
        max_sessions: usize,
        session_limit: usize,
        total_limit: usize,
        backpressure_timeout: Duration,
    ) -> Self {
        let clamped = max_sessions.clamp(1, PTY_HOST_MAX_TERMINALS_CAP);
        let mut mgr = Self::with_limits(session_limit, total_limit, backpressure_timeout);
        mgr.max_sessions = clamped;
        mgr.allow_custom_launch = true;
        mgr
    }

    fn validate_terminal_id(&self, id: &str) -> bool {
        if !self.allow_custom_launch {
            return is_valid_terminal_id(id);
        }
        !id.is_empty()
            && id.len() <= PTY_HOST_MAX_ID_LEN
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    }

    #[cfg(test)]
    pub fn set_teardown_delay(&mut self, delay: Duration) {
        self.teardown_delay = delay;
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub fn set_inner_join_timeout(&mut self, timeout: Duration) {
        self.inner_join_timeout_override = Some(timeout);
    }

    fn resolve_join_timeout(&self, default: Duration) -> Duration {
        self.inner_join_timeout_override.unwrap_or(default)
    }

    pub fn bind_metered_sink(
        &self,
        pty_tx: mpsc::UnboundedSender<MeteredTerminalFrame>,
        ws_buffered_bytes: Arc<AtomicUsize>,
    ) {
        if let Ok(mut guard) = self.metered_sink.lock() {
            *guard = Some(pty_tx);
        }
        self.outbound_gate.set_ws_buffered_bytes(Some(ws_buffered_bytes));
    }

    pub fn clear_metered_sink(&self) {
        if let Ok(mut guard) = self.metered_sink.lock() {
            *guard = None;
        }
        self.outbound_gate.set_ws_buffered_bytes(None);
    }

    pub fn is_session_output_suppressed(&self, session_gen: u64) -> bool {
        self.outbound_gate.is_session_suppressed(session_gen)
    }

    fn current_metered_sink(&self) -> Option<mpsc::UnboundedSender<MeteredTerminalFrame>> {
        self.metered_sink.lock().ok().and_then(|g| g.clone())
    }

    /// Rebind live outbound channels ONLY after `auth_ack` succeeds, and emit `machine.terminal.sync`
    /// so the server bridge can reconcile/reconstruct routes for surviving resumable sessions.
    pub async fn on_ws_authenticated(
        &self,
        ctrl_tx: mpsc::UnboundedSender<Value>,
        pty_tx: mpsc::UnboundedSender<MeteredTerminalFrame>,
        ws_buffered_bytes: Arc<AtomicUsize>,
        auth_rx: watch::Receiver<bool>,
    ) {
        self.bind_metered_sink(pty_tx.clone(), ws_buffered_bytes);
        let gen = {
            let mut guard = self.transport_sink.lock().unwrap();
            guard.generation = guard.generation.saturating_add(1);
            guard.authenticated = *auth_rx.borrow();
            guard.ctrl_tx = Some(ctrl_tx.clone());
            guard.pty_tx = Some(pty_tx);
            guard.auth_rx = Some(auth_rx.clone());
            guard.generation
        };
        self.outbound_gate.wake_all();

        let sync = self.build_sync_frame().await;
        if *auth_rx.borrow() && gen > 0 {
            let has_entries = sync
                .get("sessions")
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty())
                || sync
                    .get("exited")
                    .and_then(|v| v.as_array())
                    .is_some_and(|a| !a.is_empty());
            if has_entries {
                let _ = ctrl_tx.send(sync);
            }
        }
    }

    /// Detach the transport on transient WebSocket disconnect:
    /// - Immediately marks transport unauthenticated and clears sinks so no buffered data leaks pre-auth.
    /// - Marks all resumable sessions detached (keeps PTYs running and draining into bounded ring+screen).
    /// - Closes only non-resumable sessions with `ws_disconnected`.
    pub async fn detach_transport(&self, reason: &str) {
        if let Ok(mut guard) = self.transport_sink.lock() {
            guard.authenticated = false;
            guard.ctrl_tx = None;
            guard.pty_tx = None;
            guard.auth_rx = None;
        }
        self.clear_metered_sink();

        let slots: Vec<(String, SessionSlot)> = {
            let map = self.sessions.lock().await;
            map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let mut non_resumable_ids = Vec::new();
        for (tid, slot) in slots {
            match slot {
                SessionSlot::Opening {
                    cancel_tx,
                    resumable,
                    detached,
                    ..
                } => {
                    if resumable {
                        detached.store(true, Ordering::Release);
                    } else {
                        let _ = cancel_tx.send(true);
                        non_resumable_ids.push(tid);
                    }
                }
                SessionSlot::Active(handle) => {
                    if handle.resumable {
                        if let Ok(mut st) = handle.state.lock() {
                            st.attached = false;
                            handle.attached_flag.store(false, Ordering::Release);
                            if let Some(flag) = st.active_replay_flag.take() {
                                flag.store(false, Ordering::Release);
                            }
                        } else {
                            handle.attached_flag.store(false, Ordering::Release);
                        }
                    } else {
                        handle.suppress_output.store(true, Ordering::Release);
                        self.outbound_gate.mark_session_suppressed(handle.session_gen);
                        let _ = handle.close_tx.send(Some(reason.to_string()));
                        non_resumable_ids.push(tid);
                    }
                }
                SessionSlot::Closing => {}
            }
        }
        self.outbound_gate.wake_all();

        for tid in non_resumable_ids {
            let maybe_handle = { self.tasks.lock().await.remove(&tid) };
            if let Some(mut handle) = maybe_handle {
                if tokio::time::timeout(Duration::from_secs(2), &mut handle)
                    .await
                    .is_err()
                    && !handle.is_finished()
                {
                    self.tasks.lock().await.insert(tid, handle);
                }
            }
        }
    }

    async fn build_sync_frame(&self) -> Value {
        let slots: Vec<(String, SessionSlot)> = {
            let map = self.sessions.lock().await;
            map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let mut live = Vec::new();
        for (tid, slot) in slots {
            if let SessionSlot::Active(handle) = slot {
                if !handle.resumable {
                    continue;
                }
                let Some(owner_id) = handle.owner_id.clone() else {
                    continue;
                };
                if let Ok(st) = handle.state.lock() {
                    let mut entry = json!({
                        "terminalId": tid,
                        "ownerId": owner_id,
                        "shell": st.shell,
                        "cols": st.cols,
                        "rows": st.rows,
                    });
                    if let Some(pid) = st.pid {
                        entry["pid"] = json!(pid);
                    }
                    live.push(entry);
                }
            }
        }
        let now = tokio::time::Instant::now();
        let mut exited = Vec::new();
        if let Ok(mut tombstones) = self.exited_tombstones.lock() {
            tombstones.retain(|t| now.duration_since(t.exited_at) < EXITED_TOMBSTONE_TTL);
            for t in tombstones.iter() {
                let Some(ref owner_id) = t.owner_id else {
                    continue;
                };
                let mut entry = json!({
                    "terminalId": t.terminal_id,
                    "ownerId": owner_id,
                    "exitCode": t.exit_code,
                });
                if let Some(ref sig) = t.signal {
                    entry["signal"] = json!(sig);
                }
                if let Some(ref rsn) = t.reason {
                    entry["reason"] = json!(rsn);
                }
                exited.push(entry);
            }
        }
        json!({
            "type": "machine.terminal.sync",
            "sessions": live,
            "exited": exited,
        })
    }

    fn resolve_live_delivery(
        &self,
        fallback_ctrl: &mpsc::UnboundedSender<Value>,
        fallback_auth: &watch::Receiver<bool>,
    ) -> Option<(
        u64,
        mpsc::UnboundedSender<Value>,
        Option<mpsc::UnboundedSender<MeteredTerminalFrame>>,
        watch::Receiver<bool>,
    )> {
        if let Ok(guard) = self.transport_sink.lock() {
            if guard.generation > 0 {
                let auth_ok = guard.authenticated
                    && guard
                        .auth_rx
                        .as_ref()
                        .is_some_and(|rx| *rx.borrow());
                if !auth_ok {
                    return None;
                }
                let ctrl = guard.ctrl_tx.clone()?;
                let auth = guard.auth_rx.clone()?;
                let pty = guard.pty_tx.clone();
                return Some((guard.generation, ctrl, pty, auth));
            }
        }
        if !*fallback_auth.borrow() {
            return None;
        }
        Some((
            0,
            fallback_ctrl.clone(),
            self.current_metered_sink(),
            fallback_auth.clone(),
        ))
    }

    fn resolve_live_transport_ctrl(&self) -> Option<mpsc::UnboundedSender<Value>> {
        let guard = self.transport_sink.lock().ok()?;
        if guard.generation > 0
            && guard.authenticated
            && guard.auth_rx.as_ref().is_some_and(|rx| *rx.borrow())
        {
            guard.ctrl_tx.clone()
        } else {
            None
        }
    }

    fn send_terminal_exit_frame(
        &self,
        prioritize_ctrl: bool,
        exit_frame: Value,
        metered_sink: Option<&mpsc::UnboundedSender<MeteredTerminalFrame>>,
        fallback_tx: &mpsc::UnboundedSender<Value>,
    ) {
        if prioritize_ctrl {
            if let Some(ctrl_tx) = self.resolve_live_transport_ctrl() {
                let _ = ctrl_tx.send(exit_frame);
                return;
            }
        }
        if let Some(pty_tx) = metered_sink {
            let _ = pty_tx.send(MeteredTerminalFrame::control(exit_frame));
        } else {
            let _ = fallback_tx.send(exit_frame);
        }
    }

    #[cfg(test)]
    pub fn total_replay_bytes(&self) -> usize {
        self.total_replay_bytes.load(Ordering::Acquire)
    }

    #[allow(dead_code)]
    pub fn notify_ws_flushed(&self) {
        self.outbound_gate.wake_all();
    }

    #[allow(dead_code)]
    pub async fn active_count(&self) -> usize {
        self.sessions.lock().await.len()
    }

    #[cfg(test)]
    pub async fn is_session_active(&self, terminal_id: &str) -> bool {
        matches!(
            self.sessions.lock().await.get(terminal_id),
            Some(SessionSlot::Active(_))
        )
    }

    #[cfg(test)]
    pub async fn is_resumable_attached(&self, terminal_id: &str) -> bool {
        let map = self.sessions.lock().await;
        match map.get(terminal_id) {
            Some(SessionSlot::Active(handle)) => {
                handle.resumable && handle.state.lock().map(|st| st.attached).unwrap_or(false)
            }
            _ => false,
        }
    }

    #[cfg(test)]
    pub async fn unfinished_task_count(&self) -> usize {
        self.tasks.lock().await.len()
    }

    pub async fn close_all(&self, reason: &str) -> usize {
        self.close_all_with_timeout(reason, CLOSE_ALL_JOIN_TIMEOUT)
            .await
    }

    pub async fn close_all_with_timeout(&self, reason: &str, timeout: Duration) -> usize {
        let slots: Vec<SessionSlot> = {
            let map = self.sessions.lock().await;
            map.values().cloned().collect()
        };
        for slot in slots {
            match slot {
                SessionSlot::Opening { cancel_tx, .. } => {
                    let _ = cancel_tx.send(true);
                }
                SessionSlot::Active(handle) => {
                    if let Ok(mut st) = handle.state.lock() {
                        st.attached = false;
                        handle.attached_flag.store(false, Ordering::Release);
                        if let Some(flag) = st.active_replay_flag.take() {
                            flag.store(false, Ordering::Release);
                        }
                    } else {
                        handle.attached_flag.store(false, Ordering::Release);
                    }
                    handle.suppress_output.store(true, Ordering::Release);
                    self.outbound_gate.mark_session_suppressed(handle.session_gen);
                    let _ = handle.close_tx.send(Some(reason.to_string()));
                }
                SessionSlot::Closing => {}
            }
        }
        if let Ok(mut tombstones) = self.exited_tombstones.lock() {
            tombstones.clear();
        }
        self.outbound_gate.wake_all();

        let drained: Vec<(String, tokio::task::JoinHandle<()>)> =
            { self.tasks.lock().await.drain().collect() };
        let deadline = tokio::time::Instant::now() + timeout;
        let unfinished = futures_util::future::join_all(drained.into_iter().map(
            |(tid, mut handle)| async move {
                if tokio::time::timeout_at(deadline, &mut handle).await.is_err()
                    && !handle.is_finished()
                {
                    Some((tid, handle))
                } else {
                    None
                }
            },
        ))
        .await;
        let mut tasks = self.tasks.lock().await;
        for (tid, handle) in unfinished.into_iter().flatten() {
            tasks.insert(tid, handle);
        }
        tasks.len()
    }

    pub async fn dispatch(
        &self,
        msg_type: &str,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        match msg_type {
            "machine.terminal.open" => {
                self.handle_open(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.attach" => {
                self.handle_attach(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.detach" => {
                self.handle_detach(cmd).await;
            }
            "machine.terminal.input" => {
                self.handle_input(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.resize" => {
                self.handle_resize(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.close" => {
                self.handle_close(cmd, outbound_tx, auth_rx).await;
            }
            _ => {}
        }
    }

    async fn handle_open(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        self.open_with_spawner(cmd, outbound_tx, auth_rx, Box::new(spawn_pty_session))
            .await;
    }

    async fn open_with_spawner(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
        spawner: PtySpawner,
    ) {
        let request_id = cmd
            .get("requestId")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .map(String::from);
        let raw_terminal_id = cmd.get("terminalId").and_then(|v| v.as_str());
        let terminal_id = match raw_terminal_id {
            Some(id) if self.validate_terminal_id(id) => id.to_string(),
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };

        let cols = match parse_bounded_u16(cmd.get("cols"), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid cols"),
                );
                return;
            }
        };
        let rows = match parse_bounded_u16(cmd.get("rows"), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid rows"),
                );
                return;
            }
        };

        let custom_args = match cmd.get("args") {
            None | Some(Value::Null) => None,
            Some(Value::Array(items)) if self.allow_custom_launch => {
                if items.len() > PTY_HOST_MAX_ARGS {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "invalid_request",
                        Some("too many args"),
                    );
                    return;
                }
                let mut parsed = Vec::with_capacity(items.len());
                for item in items {
                    let Some(s) = item.as_str() else {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(&terminal_id),
                            request_id.as_deref(),
                            "invalid_request",
                            Some("invalid arg entry"),
                        );
                        return;
                    };
                    if s.contains('\0') || s.len() > PTY_HOST_MAX_ARG_BYTES {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(&terminal_id),
                            request_id.as_deref(),
                            "invalid_request",
                            Some("invalid arg entry"),
                        );
                        return;
                    }
                    parsed.push(s.to_string());
                }
                Some(parsed)
            }
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some(if self.allow_custom_launch {
                        "invalid args"
                    } else {
                        "args is not allowed"
                    }),
                );
                return;
            }
        };

        let custom_env = match cmd.get("env") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Object(map)) if self.allow_custom_launch => {
                if map.len() > PTY_HOST_MAX_ENV_ENTRIES {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "invalid_request",
                        Some("too many env entries"),
                    );
                    return;
                }
                let mut parsed = Vec::with_capacity(map.len());
                for (k, v) in map {
                    let Some(val) = v.as_str() else {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(&terminal_id),
                            request_id.as_deref(),
                            "invalid_request",
                            Some("invalid env value"),
                        );
                        return;
                    };
                    if k.is_empty()
                        || k.len() > PTY_HOST_MAX_ENV_KEY_BYTES
                        || k.contains('\0')
                        || k.contains('=')
                        || val.len() > PTY_HOST_MAX_ENV_VAL_BYTES
                        || val.contains('\0')
                    {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(&terminal_id),
                            request_id.as_deref(),
                            "invalid_request",
                            Some("invalid env entry"),
                        );
                        return;
                    }
                    parsed.push((k.clone(), val.to_string()));
                }
                parsed
            }
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some(if self.allow_custom_launch {
                        "invalid env"
                    } else {
                        "env is not allowed"
                    }),
                );
                return;
            }
        };

        let cwd = match cmd.get("cwd") {
            None | Some(Value::Null) => None,
            Some(Value::String(s))
                if !s.is_empty() && !s.contains('\0') && s.len() <= TERMINAL_MAX_CWD_BYTES =>
            {
                if !Path::new(s).is_dir() {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "invalid_cwd",
                        Some("working directory does not exist"),
                    );
                    return;
                }
                Some(s.clone())
            }
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_cwd",
                    Some("invalid cwd"),
                );
                return;
            }
        };

        #[cfg(unix)]
        let resolved_target_user = {
            #[cfg(test)]
            let is_root = self.simulate_root || unsafe { libc::geteuid() } == 0;
            #[cfg(not(test))]
            let is_root = unsafe { libc::geteuid() } == 0;
            match resolve_bound_user_for_spawn_with(is_root, self.bound_user.as_deref()) {
                Ok(user) => user,
                Err((code, msg)) => {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        code,
                        Some(&msg),
                    );
                    return;
                }
            }
        };

        #[cfg(unix)]
        let current_unix_user = current_unix_user_info();

        #[cfg(unix)]
        let cwd = match resolved_target_user.as_ref() {
            Some(user) => match resolve_target_user_cwd(cwd, user) {
                Ok(dir) => Some(dir),
                Err((code, msg)) => {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        code,
                        Some(&msg),
                    );
                    return;
                }
            },
            None => cwd.or_else(|| {
                let home = current_unix_user.home_dir.trim();
                if !home.is_empty() && Path::new(home).is_dir() {
                    Some(home.to_string())
                } else {
                    None
                }
            }),
        };

        #[cfg(windows)]
        let (cwd, win_default_env, win_launch_token) = {
            let win_ctx = crate::user_context::resolve_windows_terminal_launch_context(
                self.bound_user.as_deref(),
                cwd.as_deref(),
            );
            (
                cwd.or(win_ctx.env_plan.default_cwd),
                win_ctx.env_plan.env,
                win_ctx.launch_token,
            )
        };

        let mut resolved_shell = match cmd.get("shell") {
            None | Some(Value::Null) => {
                #[cfg(unix)]
                {
                    resolve_shell_spec_for_user_with(
                        "default",
                        resolved_target_user.as_ref(),
                        Some(&current_unix_user),
                    )
                }
                #[cfg(not(unix))]
                {
                    resolve_shell_spec("default")
                }
            }
            Some(Value::String(s)) if is_valid_shell_hint(s) => {
                #[cfg(unix)]
                {
                    resolve_shell_spec_for_user_with(
                        s,
                        resolved_target_user.as_ref(),
                        Some(&current_unix_user),
                    )
                }
                #[cfg(not(unix))]
                {
                    resolve_shell_spec(s)
                }
            }
            Some(Value::String(s))
                if self.allow_custom_launch
                    && !s.trim().is_empty()
                    && !s.contains('\0')
                    && s.len() <= TERMINAL_MAX_CWD_BYTES =>
            {
                let label = Path::new(s)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|n| !n.is_empty())
                    .unwrap_or(s.as_str())
                    .to_string();
                Ok(ShellSpec {
                    executable: s.clone(),
                    args: Vec::new(),
                    label,
                    env: Vec::new(),
                    #[cfg(unix)]
                    target_user: resolved_target_user.clone(),
                    #[cfg(windows)]
                    windows_user_token: None,
                })
            }
            _ => Err(("invalid_request", "invalid shell".to_string())),
        };
        if let Ok(ref mut spec) = resolved_shell {
            if let Some(args) = custom_args {
                spec.args = args;
            }
            #[cfg(windows)]
            {
                let mut merged = win_default_env;
                merged.extend(custom_env);
                spec.env = merged;
                spec.windows_user_token = win_launch_token;
            }
            #[cfg(not(windows))]
            {
                spec.env = custom_env;
            }
        }
        let resolved_shell = match resolved_shell {
            Ok(spec) => spec,
            Err((code, msg)) => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    code,
                    Some(&msg),
                );
                return;
            }
        };

        let resumable = !self.allow_custom_launch
            && cmd.get("resumable").and_then(|v| v.as_bool()) == Some(true);
        let owner_id = cmd
            .get("ownerId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.contains('\0'))
            .map(String::from);

        let (cancel_open_tx, cancel_open_rx) = watch::channel(false);
        let opening_detached = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = watch::channel(false);
        {
            let mut map = self.sessions.lock().await;
            if map.contains_key(&terminal_id) {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "duplicate_terminal_id",
                    Some("terminal session already exists"),
                );
                return;
            }
            if map.len() >= self.max_sessions {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "busy",
                    Some("maximum concurrent terminal sessions reached"),
                );
                return;
            }
            map.insert(
                terminal_id.clone(),
                SessionSlot::Opening {
                    cancel_tx: cancel_open_tx,
                    owner_id: owner_id.clone(),
                    resumable,
                    detached: Arc::clone(&opening_detached),
                    ready_rx,
                },
            );
        }
        if let Ok(mut tombstones) = self.exited_tombstones.lock() {
            tombstones.retain(|t| t.terminal_id != terminal_id);
        }

        let manager = self.clone();
        let tid = terminal_id.clone();
        let tid_task = terminal_id.clone();
        let req_id_clone = request_id.clone();
        let shell_label = resolved_shell.label.clone();
        let metered_sink = self.current_metered_sink();
        let gate = Arc::clone(&self.outbound_gate);

        let mut tasks_guard = self.tasks.lock().await;
        let supervisor = tokio::spawn(async move {
            let spawn_res = tokio::task::spawn_blocking(move || {
                spawner(&resolved_shell, cwd.as_deref(), cols, rows)
            })
            .await;

            let mut spawned = match spawn_res {
                Ok(Ok(s)) => s,
                Ok(Err((code, msg))) => {
                    manager.sessions.lock().await.remove(&tid);
                    manager.tasks.lock().await.remove(&tid);
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&tid),
                        req_id_clone.as_deref(),
                        code,
                        Some(&msg),
                    );
                    return;
                }
                Err(e) => {
                    manager.sessions.lock().await.remove(&tid);
                    manager.tasks.lock().await.remove(&tid);
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&tid),
                        req_id_clone.as_deref(),
                        "spawn_failed",
                        Some(&format!("pty spawn task error: {e}")),
                    );
                    return;
                }
            };

            if *cancel_open_rx.borrow() || (!resumable && !*auth_rx.borrow()) {
                let send_cancel_exit = manager.allow_custom_launch && *cancel_open_rx.borrow() && *auth_rx.borrow();
                if let Some(slot) = manager.sessions.lock().await.get_mut(&tid) {
                    *slot = SessionSlot::Closing;
                }
                let _ = ready_tx.send(true);
                let _ = tokio::task::spawn_blocking(move || spawned.terminate_sync()).await;
                if send_cancel_exit {
                    let exit_frame = json!({
                        "type": "machine.terminal.exit",
                        "terminalId": tid,
                        "reason": "cancelled_during_open",
                    });
                    manager.send_terminal_exit_frame(
                        true,
                        exit_frame,
                        metered_sink.as_ref(),
                        &outbound_tx,
                    );
                }
                manager.sessions.lock().await.remove(&tid);
                manager.tasks.lock().await.remove(&tid);
                return;
            }

            let initial_delivery = if !opening_detached.load(Ordering::Acquire) {
                manager.resolve_live_delivery(&outbound_tx, &auth_rx)
            } else {
                None
            };
            let initial_attached = !resumable || initial_delivery.is_some();
            let initial_sink_gen = initial_delivery.as_ref().map(|d| d.0).unwrap_or(0);
            let attached_flag = Arc::new(AtomicBool::new(resumable && initial_attached));
            let live_state = Arc::new(StdMutex::new(TerminalSessionLiveState {
                cols,
                rows,
                shell: shell_label.clone(),
                pid: spawned.pid,
                next_seq: 0,
                last_live_sent_seq: 0,
                attached: initial_attached,
                attach_epoch: 1,
                attached_sink_gen: initial_sink_gen,
                replay_trimmed: false,
                replay_bytes: 0,
                replay_chunks: VecDeque::new(),
                screen: TerminalScreen::new(cols, rows),
                active_replay_flag: None,
            }));

            let session_gen = manager.next_session_gen.fetch_add(1, Ordering::Relaxed);
            let suppress_output = Arc::new(AtomicBool::new(false));
            let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(TERMINAL_INPUT_QUEUE_CAPACITY);
            let (close_tx, mut close_rx) = watch::channel::<Option<String>>(None);
            let handle = Arc::new(TerminalSessionHandle {
                input_tx,
                close_tx,
                resizer: Arc::clone(&spawned.resizer),
                resumable,
                owner_id: owner_id.clone(),
                attached_flag: Arc::clone(&attached_flag),
                suppress_output: Arc::clone(&suppress_output),
                session_gen,
                state: Arc::clone(&live_state),
            });

            {
                let mut map = manager.sessions.lock().await;
                if *cancel_open_rx.borrow() || (!resumable && !*auth_rx.borrow()) || !map.contains_key(&tid) {
                    let send_cancel_exit = manager.allow_custom_launch && *cancel_open_rx.borrow() && *auth_rx.borrow();
                    if let Some(slot) = map.get_mut(&tid) {
                        *slot = SessionSlot::Closing;
                    }
                    drop(map);
                    let _ = ready_tx.send(true);
                    let _ = tokio::task::spawn_blocking(move || spawned.terminate_sync()).await;
                    if send_cancel_exit {
                        let exit_frame = json!({
                            "type": "machine.terminal.exit",
                            "terminalId": tid,
                            "reason": "cancelled_during_open",
                        });
                        manager.send_terminal_exit_frame(
                            true,
                            exit_frame,
                            metered_sink.as_ref(),
                            &outbound_tx,
                        );
                    }
                    manager.sessions.lock().await.remove(&tid);
                    manager.tasks.lock().await.remove(&tid);
                    return;
                }
                map.insert(tid.clone(), SessionSlot::Active(handle));
            }

            let mut opened = json!({
                "type": "machine.terminal.opened",
                "terminalId": tid,
                "shell": shell_label,
                "cols": cols,
                "rows": rows,
            });
            if resumable {
                opened["resumable"] = json!(true);
                opened["attachEpoch"] = json!(1);
            }
            if let Some(pid) = spawned.pid {
                opened["pid"] = json!(pid);
            }
            if let Some(ref req) = req_id_clone {
                opened["requestId"] = json!(req);
            }
            let send_opened_ok = if !resumable {
                if !*auth_rx.borrow() {
                    true
                } else if let Some(ref pty_tx) = metered_sink {
                    pty_tx
                        .send(MeteredTerminalFrame::opened(opened, session_gen))
                        .is_ok()
                } else {
                    outbound_tx.send(opened).is_ok()
                }
            } else if let Some((_, ref ctrl_tx, ref pty_tx_opt, _)) = initial_delivery {
                if let Some(ref pty_tx) = pty_tx_opt {
                    pty_tx
                        .send(MeteredTerminalFrame::opened(opened, session_gen))
                        .is_ok()
                } else {
                    ctrl_tx.send(opened).is_ok()
                }
            } else {
                true
            };
            let _ = ready_tx.send(true);
            if !send_opened_ok {
                if !resumable {
                    if let Some(slot) = manager.sessions.lock().await.get_mut(&tid) {
                        *slot = SessionSlot::Closing;
                    }
                    let _ = tokio::task::spawn_blocking(move || spawned.terminate_sync()).await;
                    manager.sessions.lock().await.remove(&tid);
                    manager.tasks.lock().await.remove(&tid);
                    return;
                } else {
                    attached_flag.store(false, Ordering::Release);
                    if let Ok(mut st) = live_state.lock() {
                        st.attached = false;
                    }
                }
            }

            // Start I/O workers strictly AFTER sending `machine.terminal.opened`
            // so initial prompt output never races ahead of `opened`.
            let reader_file = spawned.reader.take().expect("pty reader present");
            let mut writer_file = spawned.writer.take().expect("pty writer present");
            let mut child_wait = spawned.waiter.take().expect("pty child waiter present");
            let resizer_for_kill = Arc::clone(&spawned.resizer);
            let kill_handle = spawned.killer.take().expect("pty killer present");

            let mut writer_task = Some(tokio::task::spawn_blocking(move || {
                while let Some(chunk) = input_rx.blocking_recv() {
                    if writer_file.write_all(&chunk).is_err() {
                        break;
                    }
                    let _ = writer_file.flush();
                }
                drop(writer_file);
            }));

            let stop_reader = Arc::new(AtomicBool::new(false));
            let stop_reader_flag = Arc::clone(&stop_reader);
            let suppress_output_flag = Arc::clone(&suppress_output);
            let tid_out = tid.clone();
            let out_tx_reader = outbound_tx.clone();
            let metered_reader = metered_sink.clone();
            let gate_reader = Arc::clone(&gate);
            let auth_rx_reader = auth_rx.clone();
            let attached_flag_reader = Arc::clone(&attached_flag);
            let live_state_reader = Arc::clone(&live_state);
            let manager_reader = manager.clone();
            let (reader_done_tx, mut reader_done_rx) = oneshot::channel::<ReaderStopReason>();

            let mut reader_task = Some(tokio::task::spawn_blocking(move || {
                let mut reader = reader_file;
                let mut buf = vec![0u8; TERMINAL_OUTPUT_CHUNK_BYTES];
                let reason = loop {
                    if stop_reader_flag.load(Ordering::Acquire) || (!resumable && !*auth_rx_reader.borrow()) {
                        break ReaderStopReason::Eof;
                    }
                    match reader.read(&mut buf) {
                        Ok(0) => break ReaderStopReason::Eof,
                        Ok(n) => {
                            if stop_reader_flag.load(Ordering::Acquire) || (!resumable && !*auth_rx_reader.borrow())
                            {
                                break ReaderStopReason::Eof;
                            }
                            if suppress_output_flag.load(Ordering::Acquire) {
                                // Drain and discard remaining PTY bytes while CloseRequested
                                // tears down descendants/handle (avoids ConPTY deadlock without
                                // queuing stale flood output into pty_out_tx).
                                continue;
                            }
                            let chunk_bytes = buf[..n].to_vec();
                            let encoded = BASE64.encode(&chunk_bytes);
                            if !resumable {
                                let seq = {
                                    let mut st = live_state_reader.lock().unwrap();
                                    st.next_seq += 1;
                                    st.next_seq
                                };
                                let frame = json!({
                                    "type": "machine.terminal.output",
                                    "terminalId": tid_out,
                                    "data": encoded,
                                    "seq": seq,
                                });
                                if let Some(ref pty_tx) = metered_reader {
                                    let charge = encoded.len().saturating_add(96);
                                    match gate_reader.reserve_or_wait(
                                        &tid_out,
                                        charge,
                                        &stop_reader_flag,
                                        Some(&suppress_output_flag),
                                        &auth_rx_reader,
                                        None,
                                    ) {
                                        Ok(permit) => {
                                            if pty_tx
                                                .send(MeteredTerminalFrame::output(frame, permit, session_gen))
                                                .is_err()
                                            {
                                                break ReaderStopReason::IoError;
                                            }
                                        }
                                        Err(ReserveError::Backpressure) => {
                                            break ReaderStopReason::Backpressure;
                                        }
                                        Err(ReserveError::Suppressed) => continue,
                                        Err(ReserveError::Stopped) | Err(ReserveError::Detached) => {
                                            break ReaderStopReason::Eof;
                                        }
                                    }
                                } else if out_tx_reader.send(frame).is_err() {
                                    break ReaderStopReason::IoError;
                                }
                                continue;
                            }

                            // Resumable session: always update bounded replay ring & shadow screen,
                            // and only forward live when transport is authenticated and viewer attached.
                            let (seq, is_attached, epoch, expected_sink_gen) = {
                                let mut st = live_state_reader.lock().unwrap();
                                st.next_seq += 1;
                                let seq = st.next_seq;
                                st.screen.process(&chunk_bytes);
                                manager_reader.record_replay_chunk_locked(&mut st, seq, chunk_bytes);
                                (seq, st.attached, st.attach_epoch, st.attached_sink_gen)
                            };

                            if !is_attached || !attached_flag_reader.load(Ordering::Acquire) {
                                continue;
                            }
                            let Some((cur_gen, ctrl_tx, pty_tx_opt, cur_auth_rx)) =
                                manager_reader.resolve_live_delivery(&out_tx_reader, &auth_rx_reader)
                            else {
                                if let Ok(mut st) = live_state_reader.lock() {
                                    if st.attach_epoch == epoch
                                        && (expected_sink_gen == 0
                                            || st.attached_sink_gen == expected_sink_gen)
                                    {
                                        st.attached = false;
                                        attached_flag_reader.store(false, Ordering::Release);
                                    }
                                }
                                continue;
                            };
                            if expected_sink_gen != 0 && cur_gen != expected_sink_gen {
                                if let Ok(mut st) = live_state_reader.lock() {
                                    if st.attach_epoch == epoch
                                        && st.attached_sink_gen == expected_sink_gen
                                    {
                                        st.attached = false;
                                        attached_flag_reader.store(false, Ordering::Release);
                                    }
                                }
                                continue;
                            }
                            let frame = json!({
                                "type": "machine.terminal.output",
                                "terminalId": tid_out,
                                "data": encoded,
                                "seq": seq,
                            });
                            if let Some(ref pty_tx) = pty_tx_opt {
                                let charge = encoded.len().saturating_add(96);
                                match gate_reader.reserve_or_wait(
                                    &tid_out,
                                    charge,
                                    &stop_reader_flag,
                                    Some(&suppress_output_flag),
                                    &cur_auth_rx,
                                    Some(&attached_flag_reader),
                                ) {
                                    Ok(permit) => {
                                        let mut st = live_state_reader.lock().unwrap();
                                        if st.attached
                                            && st.attach_epoch == epoch
                                            && st.attached_sink_gen == cur_gen
                                            && st.last_live_sent_seq < seq
                                        {
                                            if pty_tx
                                                .send(MeteredTerminalFrame::output(frame, permit, session_gen))
                                                .is_ok()
                                            {
                                                st.last_live_sent_seq = seq;
                                            } else {
                                                st.attached = false;
                                                attached_flag_reader.store(false, Ordering::Release);
                                            }
                                        }
                                    }
                                    Err(ReserveError::Backpressure) => {
                                        let should_send_bp = if let Ok(mut st) = live_state_reader.lock() {
                                            if st.attached
                                                && st.attach_epoch == epoch
                                                && st.attached_sink_gen == cur_gen
                                            {
                                                st.attached = false;
                                                attached_flag_reader.store(false, Ordering::Release);
                                                true
                                            } else {
                                                false
                                            }
                                        } else {
                                            false
                                        };
                                        if should_send_bp {
                                            send_error(
                                                &ctrl_tx,
                                                &cur_auth_rx,
                                                Some(&tid_out),
                                                None,
                                                "output_backpressure",
                                                Some("terminal output backpressure limit exceeded"),
                                            );
                                        }
                                    }
                                    Err(ReserveError::Detached) | Err(ReserveError::Suppressed) => continue,
                                    Err(ReserveError::Stopped) => break ReaderStopReason::Eof,
                                }
                            } else {
                                let mut st = live_state_reader.lock().unwrap();
                                if st.attached
                                    && st.attach_epoch == epoch
                                    && st.attached_sink_gen == cur_gen
                                    && st.last_live_sent_seq < seq
                                {
                                    if ctrl_tx.send(frame).is_ok() {
                                        st.last_live_sent_seq = seq;
                                    } else {
                                        st.attached = false;
                                        attached_flag_reader.store(false, Ordering::Release);
                                    }
                                }
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break ReaderStopReason::IoError,
                    }
                };
                let _ = reader_done_tx.send(reason);
            }));

            auth_rx.mark_unchanged();
            let mut wait_task = Some(tokio::task::spawn_blocking(move || child_wait.wait()));

            enum TerminationOrigin {
                ChildExited(ExitStatusInfo),
                ReaderEnded(ReaderStopReason),
                CloseRequested(Option<String>),
                AuthChanged(bool),
            }

            let origin = tokio::select! {
                wait_res = async {
                    match wait_task.as_mut() {
                        Some(h) => h.await,
                        None => std::future::pending().await,
                    }
                } => {
                    wait_task = None;
                    TerminationOrigin::ChildExited(wait_res.unwrap_or_default())
                }
                reader_res = &mut reader_done_rx => {
                    TerminationOrigin::ReaderEnded(reader_res.unwrap_or(ReaderStopReason::IoError))
                }
                changed = close_rx.changed() => {
                    let reason = if changed.is_ok() {
                        close_rx.borrow().clone()
                    } else {
                        Some("closed".to_string())
                    };
                    TerminationOrigin::CloseRequested(reason)
                }
                revoked = wait_for_auth_loss(&mut auth_rx), if !resumable => {
                    TerminationOrigin::AuthChanged(revoked)
                }
            };

            attached_flag.store(false, Ordering::Release);
            if let Ok(mut st) = live_state.lock() {
                if !resumable {
                    st.attached = false;
                }
            }

            // Transition to Closing BEFORE teardown: drops Active's `input_tx`
            // (waking writer_task) while keeping the concurrency slot occupied until
            // all OS resources and workers have actually exited.
            if let Some(slot) = manager.sessions.lock().await.get_mut(&tid) {
                *slot = SessionSlot::Closing;
            }

            if !manager.teardown_delay.is_zero() {
                tokio::time::sleep(manager.teardown_delay).await;
            }

            let suppress_wait_exit = matches!(origin, TerminationOrigin::AuthChanged(_));
            let was_explicit_close = matches!(origin, TerminationOrigin::CloseRequested(_));
            let (mut exit_status, close_reason): (Option<ExitStatusInfo>, Option<String>) =
                match origin {
                    TerminationOrigin::ChildExited(info) => {
                        // Briefly drain trailing buffered PTY bytes before reaping descendants/PTY handle.
                        let _ = join_with_timeout(
                            &mut reader_task,
                            manager.resolve_join_timeout(POST_EXIT_READER_DRAIN_TIMEOUT),
                        )
                        .await;
                        let r_kill = Arc::clone(&resizer_for_kill);
                        let _ = tokio::task::spawn_blocking(move || {
                            kill_handle.kill(&r_kill);
                            r_kill.close_handle();
                        })
                        .await;
                        gate.wake_all();
                        let _ = join_with_timeout(
                            &mut writer_task,
                            manager.resolve_join_timeout(WRITER_JOIN_TIMEOUT),
                        )
                        .await;
                        stop_reader.store(true, Ordering::Release);
                        gate.wake_all();
                        let _ = join_with_timeout(
                            &mut reader_task,
                            manager.resolve_join_timeout(POST_EXIT_READER_DRAIN_TIMEOUT),
                        )
                        .await;
                        (Some(info), None)
                    }
                    TerminationOrigin::ReaderEnded(stop_why) => {
                        if stop_why == ReaderStopReason::Backpressure {
                            stop_reader.store(true, Ordering::Release);
                            gate.wake_all();
                            send_error(
                                &outbound_tx,
                                &auth_rx,
                                Some(&tid),
                                None,
                                "output_backpressure",
                                Some("terminal output backpressure limit exceeded"),
                            );
                        }
                        let r_kill = Arc::clone(&resizer_for_kill);
                        let _ = tokio::task::spawn_blocking(move || {
                            kill_handle.kill(&r_kill);
                            r_kill.close_handle();
                        })
                        .await;
                        let _ = join_with_timeout(
                            &mut writer_task,
                            manager.resolve_join_timeout(WRITER_JOIN_TIMEOUT),
                        )
                        .await;
                        let info = join_with_timeout(
                            &mut wait_task,
                            manager.resolve_join_timeout(TEARDOWN_WAIT_TIMEOUT),
                        )
                        .await;
                        stop_reader.store(true, Ordering::Release);
                        gate.wake_all();
                        let _ = join_with_timeout(
                            &mut reader_task,
                            manager.resolve_join_timeout(POST_EXIT_READER_DRAIN_TIMEOUT),
                        )
                        .await;
                        let reason = match stop_why {
                            ReaderStopReason::Backpressure => {
                                Some("output_backpressure".to_string())
                            }
                            ReaderStopReason::Eof => Some("eof".to_string()),
                            ReaderStopReason::IoError => Some("io_error".to_string()),
                        };
                        (info, reason)
                    }
                    TerminationOrigin::CloseRequested(reason) => {
                        suppress_output.store(true, Ordering::Release);
                        gate.mark_session_suppressed(session_gen);
                        gate.wake_all();
                        let r_kill = Arc::clone(&resizer_for_kill);
                        // Kill descendants FIRST and close PTY handle on a blocking thread while
                        // reader_task is still able to drain/discard (avoids ConPTY ClosePseudoConsole deadlock).
                        let _ = tokio::task::spawn_blocking(move || {
                            kill_handle.kill(&r_kill);
                            r_kill.close_handle();
                        })
                        .await;
                        stop_reader.store(true, Ordering::Release);
                        gate.wake_all();
                        let _ = join_with_timeout(
                            &mut writer_task,
                            manager.resolve_join_timeout(WRITER_JOIN_TIMEOUT),
                        )
                        .await;
                        let info = join_with_timeout(
                            &mut wait_task,
                            manager.resolve_join_timeout(TEARDOWN_WAIT_TIMEOUT),
                        )
                        .await;
                        let _ = join_with_timeout(
                            &mut reader_task,
                            manager.resolve_join_timeout(Duration::from_millis(100)),
                        )
                        .await;
                        (info, reason)
                    }
                    TerminationOrigin::AuthChanged(revoked) => {
                        stop_reader.store(true, Ordering::Release);
                        gate.wake_all();
                        let r_kill = Arc::clone(&resizer_for_kill);
                        let _ = tokio::task::spawn_blocking(move || {
                            kill_handle.kill(&r_kill);
                            r_kill.close_handle();
                        })
                        .await;
                        let _ = join_with_timeout(
                            &mut writer_task,
                            manager.resolve_join_timeout(WRITER_JOIN_TIMEOUT),
                        )
                        .await;
                        let _ = join_with_timeout(
                            &mut wait_task,
                            manager.resolve_join_timeout(TEARDOWN_WAIT_TIMEOUT),
                        )
                        .await;
                        let _ = join_with_timeout(
                            &mut reader_task,
                            manager.resolve_join_timeout(POST_EXIT_READER_DRAIN_TIMEOUT),
                        )
                        .await;
                        (
                            None,
                            Some(
                                if revoked {
                                    "authority_revoked"
                                } else {
                                    "auth_channel_closed"
                                }
                                .to_string(),
                            ),
                        )
                    }
                };

            // Retain SessionSlot::Closing and manager.tasks[&tid] until every internal worker
            // has actually exited; never release concurrency or drop unfinished JoinHandles early.
            if wait_task.is_some() || writer_task.is_some() || reader_task.is_some() {
                eprintln!(
                    "imcodes-edge: terminal {tid} teardown waiting on remaining worker(s) (wait={}, writer={}, reader={})",
                    wait_task.is_some(),
                    writer_task.is_some(),
                    reader_task.is_some(),
                );
                if let Some(h) = wait_task.take() {
                    if let Ok(info) = h.await {
                        if !suppress_wait_exit && exit_status.is_none() {
                            exit_status = Some(info);
                        }
                    }
                }
                if let Some(h) = writer_task.take() {
                    let _ = h.await;
                }
                if let Some(h) = reader_task.take() {
                    let _ = h.await;
                }
            }

            let suppress_exit_for_revocation = suppress_wait_exit
                || (was_explicit_close
                    && matches!(
                        close_reason.as_deref(),
                        Some("authority_revoked") | Some("shutdown")
                    ));
            if !resumable {
                if *auth_rx.borrow() && !suppress_exit_for_revocation {
                    let mut exit_frame = json!({
                        "type": "machine.terminal.exit",
                        "terminalId": tid,
                        "exitCode": exit_status.as_ref().and_then(|s| s.exit_code),
                    });
                    if let Some(sig) = exit_status.as_ref().and_then(|s| s.signal.as_ref()) {
                        exit_frame["signal"] = json!(sig);
                    }
                    if let Some(reason) = close_reason {
                        exit_frame["reason"] = json!(reason);
                    }
                    manager.send_terminal_exit_frame(
                        was_explicit_close,
                        exit_frame,
                        metered_sink.as_ref(),
                        &outbound_tx,
                    );
                }
            } else if !suppress_exit_for_revocation {
                let mut delivered_exit = false;
                let (was_attached, expected_sink_gen, st_snapshot) = {
                    let mut st = live_state.lock().unwrap();
                    let was_attached = st.attached;
                    let expected_gen = st.attached_sink_gen;
                    let snap = if !was_explicit_close {
                        let chunks: Vec<ReplayChunk> = st.replay_chunks.iter().cloned().collect();
                        let ansi = if st.replay_trimmed {
                            Some(st.screen.serialize_restore_ansi())
                        } else {
                            None
                        };
                        Some((
                            st.shell.clone(),
                            st.cols,
                            st.rows,
                            st.pid,
                            st.next_seq,
                            st.replay_trimmed,
                            chunks,
                            ansi,
                        ))
                    } else {
                        None
                    };
                    st.attached = false;
                    (was_attached, expected_gen, snap)
                };
                let mut exit_frame = json!({
                    "type": "machine.terminal.exit",
                    "terminalId": tid,
                    "exitCode": exit_status.as_ref().and_then(|s| s.exit_code),
                });
                if let Some(sig) = exit_status.as_ref().and_then(|s| s.signal.as_ref()) {
                    exit_frame["signal"] = json!(sig);
                }
                if let Some(ref reason) = close_reason {
                    exit_frame["reason"] = json!(reason);
                }
                if let Some((cur_gen, ctrl_tx, pty_tx_opt, _)) =
                    manager.resolve_live_delivery(&outbound_tx, &auth_rx)
                {
                    if was_attached && (expected_sink_gen == 0 || cur_gen == expected_sink_gen) {
                        delivered_exit = if was_explicit_close && cur_gen > 0 {
                            ctrl_tx.send(exit_frame).is_ok()
                        } else if let Some(ref pty_tx) = pty_tx_opt {
                            pty_tx.send(MeteredTerminalFrame::control(exit_frame)).is_ok()
                        } else {
                            ctrl_tx.send(exit_frame).is_ok()
                        };
                    }
                }
                if !delivered_exit {
                    if let Some((shell, cols, rows, pid, final_seq, replay_trimmed, replay_chunks, snapshot_ansi)) = st_snapshot {
                        manager.store_exited_tombstone(ExitedSessionTombstone {
                            terminal_id: tid.clone(),
                            owner_id: owner_id.clone(),
                            shell,
                            cols,
                            rows,
                            pid,
                            exit_code: exit_status.as_ref().and_then(|s| s.exit_code),
                            signal: exit_status.as_ref().and_then(|s| s.signal.clone()),
                            reason: close_reason.clone(),
                            final_seq,
                            replay_trimmed,
                            replay_chunks,
                            snapshot_ansi,
                            exited_at: tokio::time::Instant::now(),
                        });
                    }
                }
            }

            {
                let mut st = live_state.lock().unwrap();
                manager.release_replay_bytes_locked(&mut st);
            }
            manager.sessions.lock().await.remove(&tid);
            manager.tasks.lock().await.remove(&tid);
        });
        tasks_guard.insert(tid_task, supervisor);
    }

    fn record_replay_chunk_locked(
        &self,
        st: &mut TerminalSessionLiveState,
        seq: u64,
        raw: Vec<u8>,
    ) {
        let len = raw.len();
        if len == 0 {
            return;
        }
        if len > self.replay_session_limit || len > self.replay_total_limit {
            self.release_replay_bytes_locked(st);
            st.replay_trimmed = true;
            return;
        }
        while st.replay_bytes.saturating_add(len) > self.replay_session_limit {
            let Some(dropped) = st.replay_chunks.pop_front() else {
                break;
            };
            st.replay_bytes = st.replay_bytes.saturating_sub(dropped.raw.len());
            self.total_replay_bytes
                .fetch_sub(dropped.raw.len(), Ordering::AcqRel);
            st.replay_trimmed = true;
        }
        loop {
            let cur_total = self.total_replay_bytes.load(Ordering::Acquire);
            if cur_total.saturating_add(len) <= self.replay_total_limit {
                break;
            }
            let Some(dropped) = st.replay_chunks.pop_front() else {
                break;
            };
            st.replay_bytes = st.replay_bytes.saturating_sub(dropped.raw.len());
            self.total_replay_bytes
                .fetch_sub(dropped.raw.len(), Ordering::AcqRel);
            st.replay_trimmed = true;
        }
        if self.total_replay_bytes.load(Ordering::Acquire).saturating_add(len) <= self.replay_total_limit {
            st.replay_bytes = st.replay_bytes.saturating_add(len);
            self.total_replay_bytes.fetch_add(len, Ordering::AcqRel);
            st.replay_chunks.push_back(ReplayChunk { seq, raw });
        } else {
            st.replay_trimmed = true;
        }
    }

    fn release_replay_bytes_locked(&self, st: &mut TerminalSessionLiveState) {
        st.replay_chunks.clear();
        if st.replay_bytes > 0 {
            self.total_replay_bytes
                .fetch_sub(st.replay_bytes, Ordering::AcqRel);
            st.replay_bytes = 0;
        }
    }

    fn store_exited_tombstone(&self, tombstone: ExitedSessionTombstone) {
        let now = tokio::time::Instant::now();
        if let Ok(mut guard) = self.exited_tombstones.lock() {
            guard.retain(|t| {
                t.terminal_id != tombstone.terminal_id
                    && now.duration_since(t.exited_at) < EXITED_TOMBSTONE_TTL
            });
            while guard.len() >= MAX_EXITED_TOMBSTONES {
                guard.pop_front();
            }
            guard.push_back(tombstone);
        }
    }

    async fn handle_attach(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let request_id = cmd
            .get("requestId")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .map(String::from);
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if self.validate_terminal_id(id) => id.to_string(),
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let cols = match parse_bounded_u16(cmd.get("cols"), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid cols"),
                );
                return;
            }
        };
        let rows = match parse_bounded_u16(cmd.get("rows"), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid rows"),
                );
                return;
            }
        };
        let after_seq = match cmd.get("afterSeq") {
            None | Some(Value::Null) => 0,
            Some(v) => match v.as_u64() {
                Some(n) => n,
                None => {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "invalid_request",
                        Some("invalid afterSeq"),
                    );
                    return;
                }
            },
        };
        let force_snapshot = cmd
            .get("forceSnapshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let caller_owner_id = cmd
            .get("ownerId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.contains('\0'))
            .map(String::from);

        let mut slot = { self.sessions.lock().await.get(&terminal_id).cloned() };
        if let Some(SessionSlot::Opening {
            ref owner_id,
            resumable,
            ref detached,
            mut ready_rx,
            ..
        }) = slot
        {
            if !resumable {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "unsupported",
                    Some("terminal session does not support reattach"),
                );
                return;
            }
            if let Some(ref expected) = owner_id {
                if caller_owner_id.as_deref() != Some(expected.as_str()) {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "target_forbidden",
                        Some("terminal session belongs to another user"),
                    );
                    return;
                }
            }
            detached.store(false, Ordering::Release);
            let _ = tokio::time::timeout(Duration::from_secs(5), ready_rx.wait_for(|ready| *ready)).await;
            slot = self.sessions.lock().await.get(&terminal_id).cloned();
        }

        let Some((sink_gen, ctrl_tx, pty_tx_opt, cur_auth_rx)) =
            self.resolve_live_delivery(&outbound_tx, &auth_rx)
        else {
            return;
        };

        match slot {
            Some(SessionSlot::Active(handle)) => {
                if handle.suppress_output.load(Ordering::Acquire) {
                    send_error(
                        &ctrl_tx,
                        &cur_auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "closing",
                        Some("terminal session is closing"),
                    );
                    return;
                }
                if !handle.resumable {
                    send_error(
                        &ctrl_tx,
                        &cur_auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "unsupported",
                        Some("terminal session does not support reattach"),
                    );
                    return;
                }
                if let Some(ref expected) = handle.owner_id {
                    if caller_owner_id.as_deref() != Some(expected.as_str()) {
                        send_error(
                            &ctrl_tx,
                            &cur_auth_rx,
                            Some(&terminal_id),
                            request_id.as_deref(),
                            "target_forbidden",
                            Some("terminal session belongs to another user"),
                        );
                        return;
                    }
                }
                let need_resize = {
                    let st = handle.state.lock().unwrap();
                    st.cols != cols || st.rows != rows
                };
                if need_resize {
                    let _ = handle.resizer.resize(cols, rows);
                }

                let replay_flag = Arc::new(AtomicBool::new(true));
                let (epoch, replay_frames, sent_seq) = {
                    let mut st = handle.state.lock().unwrap();
                    if need_resize {
                        st.cols = cols;
                        st.rows = rows;
                        st.screen.resize(cols, rows);
                    }
                    if let Some(prev_flag) = st.active_replay_flag.take() {
                        prev_flag.store(false, Ordering::Release);
                    }
                    handle.attached_flag.store(false, Ordering::Release);
                    st.attach_epoch = st.attach_epoch.saturating_add(1);
                    let attach_epoch = st.attach_epoch;
                    st.attached = true;
                    st.attached_sink_gen = sink_gen;

                    let (replay_mode, snapshot_seq, delta_frames, snapshot_frames) =
                        build_attach_replay(&terminal_id, &st, after_seq, force_snapshot);
                    let mut frames =
                        Vec::with_capacity(snapshot_frames.len() + delta_frames.len());
                    frames.extend(snapshot_frames);
                    frames.extend(delta_frames);

                    let mut opened = json!({
                        "type": "machine.terminal.opened",
                        "terminalId": terminal_id,
                        "shell": st.shell,
                        "cols": st.cols,
                        "rows": st.rows,
                        "resumable": true,
                        "resumed": true,
                        "attachEpoch": attach_epoch,
                        "replayMode": replay_mode,
                        "snapshotSeq": snapshot_seq,
                    });
                    if let Some(pid) = st.pid {
                        opened["pid"] = json!(pid);
                    }
                    if let Some(ref req) = request_id {
                        opened["requestId"] = json!(req);
                    }
                    // Enqueue OPENED while holding `st` lock so no stale replay worker
                    // or live reader frame from another epoch can interleave around OPENED.
                    if !send_opened_terminal_frame(&ctrl_tx, pty_tx_opt.as_ref(), opened, handle.session_gen) {
                        st.attached = false;
                        handle.attached_flag.store(false, Ordering::Release);
                        drop(st);
                        self.outbound_gate.wake_all();
                        return;
                    }
                    if frames.is_empty() {
                        st.last_live_sent_seq = st.next_seq;
                        handle.attached_flag.store(true, Ordering::Release);
                        drop(st);
                        self.outbound_gate.wake_all();
                        return;
                    }
                    st.active_replay_flag = Some(Arc::clone(&replay_flag));
                    (attach_epoch, frames, snapshot_seq)
                };
                self.outbound_gate.wake_all();

                let handle_replay = Arc::clone(&handle);
                let gate_replay = Arc::clone(&self.outbound_gate);
                let tid_replay = terminal_id.clone();
                #[cfg(test)]
                let replay_guard = ReplayWorkerGuard::enter(&self.active_replay_workers);
                tokio::task::spawn_blocking(move || {
                    #[cfg(test)]
                    let _replay_guard = replay_guard;
                    let never_stop = AtomicBool::new(false);
                    let detach_if_owner = |send_bp: bool| -> bool {
                        if let Ok(mut st) = handle_replay.state.lock() {
                            if st.attach_epoch == epoch
                                && st.attached_sink_gen == sink_gen
                                && st
                                    .active_replay_flag
                                    .as_ref()
                                    .is_some_and(|f| Arc::ptr_eq(f, &replay_flag))
                            {
                                st.attached = false;
                                st.active_replay_flag = None;
                                handle_replay.attached_flag.store(false, Ordering::Release);
                                return send_bp;
                            }
                        }
                        false
                    };
                    let send_batch = |batch: Vec<Value>| -> Result<(), bool> {
                        for frame in batch {
                            if !replay_flag.load(Ordering::Acquire) || !*cur_auth_rx.borrow() {
                                return Err(false);
                            }
                            if let Some(ref pty_tx) = pty_tx_opt {
                                let charge = frame
                                    .get("data")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.len())
                                    .unwrap_or(0)
                                    .saturating_add(96);
                                match gate_replay.reserve_or_wait(
                                    &tid_replay,
                                    charge,
                                    &never_stop,
                                    Some(&handle_replay.suppress_output),
                                    &cur_auth_rx,
                                    Some(&replay_flag),
                                ) {
                                    Ok(permit) => {
                                        let st = handle_replay.state.lock().unwrap();
                                        let still_valid = st.attached
                                            && st.attach_epoch == epoch
                                            && st.attached_sink_gen == sink_gen
                                            && replay_flag.load(Ordering::Acquire)
                                            && st
                                                .active_replay_flag
                                                .as_ref()
                                                .is_some_and(|f| Arc::ptr_eq(f, &replay_flag));
                                        if !still_valid {
                                            return Err(false);
                                        }
                                        if pty_tx
                                            .send(MeteredTerminalFrame::output(
                                                frame,
                                                permit,
                                                handle_replay.session_gen,
                                            ))
                                            .is_err()
                                        {
                                            return Err(false);
                                        }
                                    }
                                    Err(ReserveError::Backpressure) => return Err(true),
                                    Err(ReserveError::Detached)
                                    | Err(ReserveError::Stopped)
                                    | Err(ReserveError::Suppressed) => {
                                        return Err(false);
                                    }
                                }
                            } else {
                                let st = handle_replay.state.lock().unwrap();
                                let still_valid = st.attached
                                    && st.attach_epoch == epoch
                                    && st.attached_sink_gen == sink_gen
                                    && replay_flag.load(Ordering::Acquire)
                                    && st
                                        .active_replay_flag
                                        .as_ref()
                                        .is_some_and(|f| Arc::ptr_eq(f, &replay_flag));
                                if !still_valid {
                                    return Err(false);
                                }
                                if ctrl_tx.send(frame).is_err() {
                                    return Err(false);
                                }
                            }
                        }
                        Ok(())
                    };

                    if let Err(is_backpressure) = send_batch(replay_frames) {
                        if detach_if_owner(is_backpressure) {
                            send_error(
                                &ctrl_tx,
                                &cur_auth_rx,
                                Some(&tid_replay),
                                None,
                                "output_backpressure",
                                Some("replay backpressure; session preserved"),
                            );
                        }
                        return;
                    }

                    let mut cur_sent_seq = sent_seq;
                    for _ in 0..4 {
                        let catchup = {
                            let mut st = handle_replay.state.lock().unwrap();
                            if !st.attached
                                || st.attach_epoch != epoch
                                || st.attached_sink_gen != sink_gen
                                || !replay_flag.load(Ordering::Acquire)
                                || !st
                                    .active_replay_flag
                                    .as_ref()
                                    .is_some_and(|f| Arc::ptr_eq(f, &replay_flag))
                            {
                                return;
                            }
                            if st.next_seq <= cur_sent_seq {
                                st.last_live_sent_seq = st.next_seq;
                                st.active_replay_flag = None;
                                handle_replay.attached_flag.store(true, Ordering::Release);
                                return;
                            }
                            let first_seq = st.replay_chunks.front().map(|c| c.seq);
                            if first_seq.is_some_and(|first| cur_sent_seq.saturating_add(1) >= first)
                            {
                                let next_target = st.next_seq;
                                let frames: Vec<Value> = st
                                    .replay_chunks
                                    .iter()
                                    .filter(|c| c.seq > cur_sent_seq)
                                    .map(|c| {
                                        json!({
                                            "type": "machine.terminal.output",
                                            "terminalId": tid_replay,
                                            "data": BASE64.encode(&c.raw),
                                            "seq": c.seq,
                                        })
                                    })
                                    .collect();
                                Ok((next_target, frames))
                            } else {
                                Err(())
                            }
                        };
                        match catchup {
                            Ok((next_target, frames)) => {
                                if let Err(is_backpressure) = send_batch(frames) {
                                    if detach_if_owner(is_backpressure) {
                                        send_error(
                                            &ctrl_tx,
                                            &cur_auth_rx,
                                            Some(&tid_replay),
                                            None,
                                            "output_backpressure",
                                            Some("replay backpressure; session preserved"),
                                        );
                                    }
                                    return;
                                }
                                cur_sent_seq = next_target;
                            }
                            Err(()) => {
                                if detach_if_owner(true) {
                                    send_error(
                                        &ctrl_tx,
                                        &cur_auth_rx,
                                        Some(&tid_replay),
                                        None,
                                        "output_backpressure",
                                        Some("replay ring overflowed during attach; session preserved"),
                                    );
                                }
                                return;
                            }
                        }
                    }

                    // Final check after bounded catch-up iterations
                    let mut detach_bp = false;
                    if let Ok(mut st) = handle_replay.state.lock() {
                        if st.attached
                            && st.attach_epoch == epoch
                            && st.attached_sink_gen == sink_gen
                            && replay_flag.load(Ordering::Acquire)
                            && st
                                .active_replay_flag
                                .as_ref()
                                .is_some_and(|f| Arc::ptr_eq(f, &replay_flag))
                        {
                            if st.next_seq <= cur_sent_seq {
                                st.last_live_sent_seq = st.next_seq;
                                st.active_replay_flag = None;
                                handle_replay.attached_flag.store(true, Ordering::Release);
                            } else {
                                st.attached = false;
                                st.active_replay_flag = None;
                                handle_replay.attached_flag.store(false, Ordering::Release);
                                detach_bp = true;
                            }
                        }
                    }
                    if detach_bp {
                        send_error(
                            &ctrl_tx,
                            &cur_auth_rx,
                            Some(&tid_replay),
                            None,
                            "output_backpressure",
                            Some("replay backpressure; session preserved"),
                        );
                    }
                });
            }
            Some(SessionSlot::Opening { .. }) | Some(SessionSlot::Closing) => {
                send_error(
                    &ctrl_tx,
                    &cur_auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "not_found",
                    Some("terminal session is not available"),
                );
            }
            None => {
                let tombstone = {
                    let now = tokio::time::Instant::now();
                    let mut guard = self.exited_tombstones.lock().unwrap();
                    guard.retain(|t| now.duration_since(t.exited_at) < EXITED_TOMBSTONE_TTL);
                    let pos = guard.iter().position(|t| t.terminal_id == terminal_id);
                    match pos {
                        Some(idx) => {
                            let matches_owner = match (&guard[idx].owner_id, &caller_owner_id) {
                                (Some(exp), got) => got.as_deref() == Some(exp.as_str()),
                                (None, _) => true,
                            };
                            if !matches_owner {
                                drop(guard);
                                send_error(
                                    &ctrl_tx,
                                    &cur_auth_rx,
                                    Some(&terminal_id),
                                    request_id.as_deref(),
                                    "target_forbidden",
                                    Some("terminal session belongs to another user"),
                                );
                                return;
                            }
                            guard.get(idx).cloned()
                        }
                        None => None,
                    }
                };
                if let Some(t) = tombstone {
                    let (replay_mode, snapshot_frames, delta_frames) =
                        build_tombstone_replay(&t, after_seq, force_snapshot);
                    let mut opened = json!({
                        "type": "machine.terminal.opened",
                        "terminalId": t.terminal_id,
                        "shell": t.shell,
                        "cols": t.cols,
                        "rows": t.rows,
                        "resumable": true,
                        "resumed": true,
                        "attachEpoch": 1,
                        "replayMode": replay_mode,
                        "snapshotSeq": t.final_seq,
                    });
                    if let Some(pid) = t.pid {
                        opened["pid"] = json!(pid);
                    }
                    if let Some(ref req) = request_id {
                        opened["requestId"] = json!(req);
                    }
                    let mut exit_frame = json!({
                        "type": "machine.terminal.exit",
                        "terminalId": t.terminal_id,
                        "exitCode": t.exit_code,
                    });
                    if let Some(sig) = t.signal {
                        exit_frame["signal"] = json!(sig);
                    }
                    if let Some(reason) = t.reason {
                        exit_frame["reason"] = json!(reason);
                    }
                    if !send_terminal_frame(&ctrl_tx, pty_tx_opt.as_ref(), opened) {
                        return;
                    }
                    let mut replay_frames =
                        Vec::with_capacity(snapshot_frames.len() + delta_frames.len());
                    replay_frames.extend(snapshot_frames);
                    replay_frames.extend(delta_frames);
                    if replay_frames.is_empty() {
                        if send_terminal_frame(&ctrl_tx, pty_tx_opt.as_ref(), exit_frame) {
                            if let Ok(mut guard) = self.exited_tombstones.lock() {
                                guard.retain(|x| x.terminal_id != t.terminal_id);
                            }
                        }
                        return;
                    }
                    let gate_replay = Arc::clone(&self.outbound_gate);
                    let tombstones_ref = Arc::clone(&self.exited_tombstones);
                    let tid_tomb = t.terminal_id.clone();
                    tokio::task::spawn_blocking(move || {
                        let never_stop = AtomicBool::new(false);
                        for frame in replay_frames {
                            if !*cur_auth_rx.borrow() {
                                return;
                            }
                            if let Some(ref pty_tx) = pty_tx_opt {
                                let charge = frame
                                    .get("data")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.len())
                                    .unwrap_or(0)
                                    .saturating_add(96);
                                match gate_replay.reserve_or_wait(
                                    &tid_tomb,
                                    charge,
                                    &never_stop,
                                    None,
                                    &cur_auth_rx,
                                    None,
                                ) {
                                    Ok(permit) => {
                                        if pty_tx
                                            .send(MeteredTerminalFrame {
                                                payload: frame,
                                                _permit: Some(permit),
                                                output_session_gen: None,
                                            })
                                            .is_err()
                                        {
                                            return;
                                        }
                                    }
                                    Err(ReserveError::Backpressure) => {
                                        send_error(
                                            &ctrl_tx,
                                            &cur_auth_rx,
                                            Some(&tid_tomb),
                                            None,
                                            "output_backpressure",
                                            Some("replay backpressure; session preserved"),
                                        );
                                        return;
                                    }
                                    Err(ReserveError::Detached)
                                    | Err(ReserveError::Stopped)
                                    | Err(ReserveError::Suppressed) => {
                                        return;
                                    }
                                }
                            } else if ctrl_tx.send(frame).is_err() {
                                return;
                            }
                        }
                        if send_terminal_frame(&ctrl_tx, pty_tx_opt.as_ref(), exit_frame) {
                            if let Ok(mut guard) = tombstones_ref.lock() {
                                guard.retain(|x| x.terminal_id != tid_tomb);
                            }
                        }
                    });
                } else {
                    send_error(
                        &ctrl_tx,
                        &cur_auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "not_found",
                        Some("terminal session not found"),
                    );
                }
            }
        }
    }

    async fn handle_detach(&self, cmd: Value) {
        let Some(terminal_id) = cmd.get("terminalId").and_then(|v| v.as_str()) else {
            return;
        };
        if !self.validate_terminal_id(terminal_id) {
            return;
        }
        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Opening {
                resumable: true,
                detached,
                ..
            }) => {
                detached.store(true, Ordering::Release);
            }
            Some(SessionSlot::Active(handle)) if handle.resumable => {
                if let Ok(mut st) = handle.state.lock() {
                    st.attached = false;
                    handle.attached_flag.store(false, Ordering::Release);
                    if let Some(flag) = st.active_replay_flag.take() {
                        flag.store(false, Ordering::Release);
                    }
                } else {
                    handle.attached_flag.store(false, Ordering::Release);
                }
                self.outbound_gate.wake_all();
            }
            _ => {}
        }
    }

    async fn handle_input(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if self.validate_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let encoded = match cmd.get("data").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() && s.len() <= 24_576 => s,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid input data"),
                );
                return;
            }
        };
        let decoded = match BASE64.decode(encoded.as_bytes()) {
            Ok(bytes) if !bytes.is_empty() && bytes.len() <= TERMINAL_MAX_INPUT_BYTES => bytes,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid base64 input chunk"),
                );
                return;
            }
        };

        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Active(handle)) => {
                match handle.input_tx.try_send(decoded) {
                    Ok(()) => {}
                    Err(mpsc::error::TrySendError::Full(_)) => {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(terminal_id),
                            None,
                            "busy",
                            Some("terminal input queue is saturated"),
                        );
                    }
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        send_error(
                            &outbound_tx,
                            &auth_rx,
                            Some(terminal_id),
                            None,
                            "io_error",
                            Some("terminal input channel closed"),
                        );
                    }
                }
            }
            Some(SessionSlot::Opening { .. }) => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "busy",
                    Some("terminal is still opening"),
                );
            }
            Some(SessionSlot::Closing) => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "io_error",
                    Some("terminal session is closing"),
                );
            }
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "not_found",
                    Some("terminal session not found"),
                );
            }
        }
    }

    async fn handle_resize(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if self.validate_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let cols = match parse_bounded_u16(cmd.get("cols"), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid cols"),
                );
                return;
            }
        };
        let rows = match parse_bounded_u16(cmd.get("rows"), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid rows"),
                );
                return;
            }
        };

        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Active(handle)) => {
                if let Err(err) = handle.resizer.resize(cols, rows) {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(terminal_id),
                        None,
                        "io_error",
                        Some(&err),
                    );
                } else if let Ok(mut st) = handle.state.lock() {
                    st.cols = cols;
                    st.rows = rows;
                    st.screen.resize(cols, rows);
                }
            }
            Some(SessionSlot::Opening { .. }) | Some(SessionSlot::Closing) => {}
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "not_found",
                    Some("terminal session not found"),
                );
            }
        }
    }

    async fn handle_close(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if self.validate_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let reason = cmd
            .get("reason")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .unwrap_or("closed")
            .to_string();

        if let Ok(mut tombstones) = self.exited_tombstones.lock() {
            tombstones.retain(|t| t.terminal_id != terminal_id);
        }
        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Opening { cancel_tx, .. }) => {
                let _ = cancel_tx.send(true);
            }
            Some(SessionSlot::Active(handle)) => {
                if let Ok(mut st) = handle.state.lock() {
                    // Keep `st.attached` intact until teardown reads `was_attached` so
                    // attached resumable sessions still emit `machine.terminal.exit`.
                    handle.attached_flag.store(false, Ordering::Release);
                    if let Some(flag) = st.active_replay_flag.take() {
                        flag.store(false, Ordering::Release);
                    }
                } else {
                    handle.attached_flag.store(false, Ordering::Release);
                }
                handle.suppress_output.store(true, Ordering::Release);
                self.outbound_gate.mark_session_suppressed(handle.session_gen);
                let _ = handle.close_tx.send(Some(reason));
                self.outbound_gate.wake_all();
            }
            Some(SessionSlot::Closing) | None => {}
        }
    }
}

fn send_opened_terminal_frame(
    ctrl_tx: &mpsc::UnboundedSender<Value>,
    pty_tx: Option<&mpsc::UnboundedSender<MeteredTerminalFrame>>,
    payload: Value,
    session_gen: u64,
) -> bool {
    if let Some(tx) = pty_tx {
        tx.send(MeteredTerminalFrame::opened(payload, session_gen))
            .is_ok()
    } else {
        ctrl_tx.send(payload).is_ok()
    }
}

fn send_terminal_frame(
    ctrl_tx: &mpsc::UnboundedSender<Value>,
    pty_tx: Option<&mpsc::UnboundedSender<MeteredTerminalFrame>>,
    payload: Value,
) -> bool {
    if let Some(tx) = pty_tx {
        tx.send(MeteredTerminalFrame::control(payload)).is_ok()
    } else {
        ctrl_tx.send(payload).is_ok()
    }
}

fn build_snapshot_frames(terminal_id: &str, snapshot_seq: u64, ansi: &[u8]) -> Vec<Value> {
    if ansi.is_empty() {
        return Vec::new();
    }
    let bounded = if ansi.len() > MAX_SNAPSHOT_BYTES {
        &ansi[ansi.len() - MAX_SNAPSHOT_BYTES..]
    } else {
        ansi
    };
    let chunks: Vec<&[u8]> = bounded.chunks(SNAPSHOT_CHUNK_RAW_BYTES).collect();
    debug_assert!(chunks.len() <= MAX_SNAPSHOT_CHUNKS);
    let total = chunks.len().min(MAX_SNAPSHOT_CHUNKS);
    chunks
        .into_iter()
        .take(total)
        .enumerate()
        .map(|(idx, part)| {
            json!({
                "type": "machine.terminal.snapshot",
                "terminalId": terminal_id,
                "data": BASE64.encode(part),
                "seq": snapshot_seq,
                "chunkIndex": idx,
                "totalChunks": total,
            })
        })
        .collect()
}

fn build_attach_replay(
    terminal_id: &str,
    st: &TerminalSessionLiveState,
    after_seq: u64,
    force_snapshot: bool,
) -> (&'static str, u64, Vec<Value>, Vec<Value>) {
    if !force_snapshot && after_seq >= st.next_seq {
        return ("none", st.next_seq, Vec::new(), Vec::new());
    }
    let earliest_seq = st.replay_chunks.front().map(|c| c.seq);
    let can_delta = !force_snapshot
        && ((after_seq == 0 && !st.replay_trimmed && earliest_seq == Some(1))
            || (after_seq > 0
                && earliest_seq.is_some_and(|first| after_seq.saturating_add(1) >= first)));
    if can_delta {
        let delta: Vec<Value> = st
            .replay_chunks
            .iter()
            .filter(|c| c.seq > after_seq)
            .map(|c| {
                json!({
                    "type": "machine.terminal.output",
                    "terminalId": terminal_id,
                    "data": BASE64.encode(&c.raw),
                    "seq": c.seq,
                })
            })
            .collect();
        return ("delta", st.next_seq, delta, Vec::new());
    }
    let ansi = st.screen.serialize_restore_ansi_bounded(MAX_SNAPSHOT_BYTES);
    let snapshots = build_snapshot_frames(terminal_id, st.next_seq, &ansi);
    if snapshots.is_empty() {
        return ("none", st.next_seq, Vec::new(), Vec::new());
    }
    ("snapshot", st.next_seq, Vec::new(), snapshots)
}

fn build_tombstone_replay(
    t: &ExitedSessionTombstone,
    after_seq: u64,
    force_snapshot: bool,
) -> (&'static str, Vec<Value>, Vec<Value>) {
    if !force_snapshot && after_seq >= t.final_seq {
        return ("none", Vec::new(), Vec::new());
    }
    let earliest_seq = t.replay_chunks.first().map(|c| c.seq);
    let can_delta = !force_snapshot
        && ((after_seq == 0 && !t.replay_trimmed && earliest_seq == Some(1))
            || (after_seq > 0
                && earliest_seq.is_some_and(|first| after_seq.saturating_add(1) >= first)));
    if can_delta {
        let delta: Vec<Value> = t
            .replay_chunks
            .iter()
            .filter(|c| c.seq > after_seq)
            .map(|c| {
                json!({
                    "type": "machine.terminal.output",
                    "terminalId": t.terminal_id,
                    "data": BASE64.encode(&c.raw),
                    "seq": c.seq,
                })
            })
            .collect();
        return ("delta", Vec::new(), delta);
    }
    if let Some(ref ansi) = t.snapshot_ansi {
        let snapshots = build_snapshot_frames(&t.terminal_id, t.final_seq, ansi);
        if !snapshots.is_empty() {
            return ("snapshot", snapshots, Vec::new());
        }
    }
    ("none", Vec::new(), Vec::new())
}

async fn wait_for_auth_loss(auth_rx: &mut watch::Receiver<bool>) -> bool {
    if !*auth_rx.borrow_and_update() {
        return true;
    }
    loop {
        match auth_rx.changed().await {
            Ok(()) => {
                if !*auth_rx.borrow_and_update() {
                    return true;
                }
            }
            Err(_) => return false,
        }
    }
}

async fn join_with_timeout<T>(
    slot: &mut Option<tokio::task::JoinHandle<T>>,
    dur: Duration,
) -> Option<T> {
    let handle = slot.as_mut()?;
    match tokio::time::timeout(dur, handle).await {
        Ok(res) => {
            *slot = None;
            res.ok()
        }
        Err(_) => None,
    }
}

fn send_error(
    outbound_tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    terminal_id: Option<&str>,
    request_id: Option<&str>,
    code: &str,
    message: Option<&str>,
) {
    if !*auth_rx.borrow() {
        return;
    }
    let mut payload = json!({
        "type": "machine.terminal.error",
        "code": code,
    });
    if let Some(tid) = terminal_id {
        payload["terminalId"] = json!(tid);
    }
    if let Some(req) = request_id {
        payload["requestId"] = json!(req);
    }
    if let Some(msg) = message {
        let truncated: String = msg.chars().take(512).collect();
        payload["message"] = json!(truncated);
    }
    let _ = outbound_tx.send(payload);
}

pub fn is_valid_terminal_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= TERMINAL_MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn parse_bounded_u16(val: Option<&Value>, min: u16, max: u16) -> Option<u16> {
    let n = val?.as_u64()?;
    if n < min as u64 || n > max as u64 {
        return None;
    }
    Some(n as u16)
}

fn is_valid_shell_hint(shell: &str) -> bool {
    matches!(
        shell,
        "default" | "bash" | "sh" | "zsh" | "powershell" | "cmd"
    )
}

#[cfg(unix)]
use crate::user_context::{
    current_unix_user_info, is_nologin_shell, lookup_unix_user, resolve_bound_user_for_spawn_with,
    resolve_target_user_cwd, resolve_unix_runtime_env_and_cwd, resolve_user_home_dir,
    validate_non_root_target_uid, UnixCurrentUser, UnixTargetUser,
};

#[derive(Debug, Clone)]
struct ShellSpec {
    executable: String,
    args: Vec<String>,
    label: String,
    env: Vec<(String, String)>,
    #[cfg(unix)]
    target_user: Option<UnixTargetUser>,
    #[cfg(windows)]
    windows_user_token: Option<crate::user_context::WindowsLaunchToken>,
}

#[cfg(unix)]
fn build_target_user_env<'a>(
    user: &'a UnixTargetUser,
    shell_executable: &'a str,
) -> [(&'static str, &'a str); 4] {
    [
        ("HOME", user.home_dir.as_str()),
        ("USER", user.username.as_str()),
        ("LOGNAME", user.username.as_str()),
        ("SHELL", shell_executable),
    ]
}

#[cfg(unix)]
fn should_skip_login_shell_for_first_login_wizard_at(
    is_root: bool,
    marker_path: &Path,
    profile_d_dir: &Path,
) -> bool {
    if !is_root || !marker_path.is_file() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(profile_d_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with("armbian-check-first-login")
            && name_str.ends_with(".sh")
            && entry.path().is_file()
        {
            return true;
        }
    }
    false
}

#[cfg(unix)]
fn interactive_shell_args(shell_label: &str, skip_login: bool) -> Vec<String> {
    match (shell_label, skip_login) {
        ("powershell" | "pwsh", _) => vec!["-NoLogo".to_string()],
        ("csh" | "tcsh", true) => Vec::new(),
        ("csh" | "tcsh", false) => vec!["-l".to_string()],
        (_, true) => vec!["-i".to_string()],
        (_, false) => vec!["-l".to_string(), "-i".to_string()],
    }
}

#[cfg(unix)]
#[cfg_attr(not(test), allow(dead_code))]
fn interactive_login_args_for_shell(shell_label: &str) -> Vec<String> {
    interactive_shell_args(shell_label, false)
}

#[cfg(unix)]
#[cfg_attr(not(test), allow(dead_code))]
fn resolve_shell_spec_for_user(
    hint: &str,
    target_user: Option<&UnixTargetUser>,
) -> Result<ShellSpec, (&'static str, String)> {
    let current = if target_user.is_none() {
        Some(current_unix_user_info())
    } else {
        None
    };
    resolve_shell_spec_for_user_with(hint, target_user, current.as_ref())
}

#[cfg(unix)]
fn resolve_shell_spec_for_user_with(
    hint: &str,
    target_user: Option<&UnixTargetUser>,
    effective_user: Option<&UnixCurrentUser>,
) -> Result<ShellSpec, (&'static str, String)> {
    #[cfg(target_os = "linux")]
    {
        resolve_shell_spec_for_user_with_wizard_paths(
            hint,
            target_user,
            effective_user,
            Some(Path::new("/root/.not_logged_in_yet")),
            Some(Path::new("/etc/profile.d")),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        resolve_shell_spec_for_user_with_wizard_paths(hint, target_user, effective_user, None, None)
    }
}

#[cfg(unix)]
fn resolve_shell_spec_for_user_with_wizard_paths(
    hint: &str,
    target_user: Option<&UnixTargetUser>,
    effective_user: Option<&UnixCurrentUser>,
    marker_path: Option<&Path>,
    profile_d_dir: Option<&Path>,
) -> Result<ShellSpec, (&'static str, String)> {
    let is_effective_root = target_user
        .map_or_else(|| effective_user.is_some_and(|u| u.uid == 0), |u| u.uid == 0);
    let skip_login = match (marker_path, profile_d_dir) {
        (Some(marker), Some(profile_d)) => {
            should_skip_login_shell_for_first_login_wizard_at(is_effective_root, marker, profile_d)
        }
        _ => false,
    };
    resolve_shell_spec_for_user_with_login_policy(hint, target_user, effective_user, skip_login)
}

#[cfg(unix)]
fn resolve_shell_spec_for_user_with_login_policy(
    hint: &str,
    target_user: Option<&UnixTargetUser>,
    effective_user: Option<&UnixCurrentUser>,
    skip_login: bool,
) -> Result<ShellSpec, (&'static str, String)> {
    let usable_shell = |raw: &str| -> Option<(String, String)> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || is_nologin_shell(trimmed) || !Path::new(trimmed).is_file() {
            return None;
        }
        let label = Path::new(trimmed)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("sh")
            .to_string();
        Some((trimmed.to_string(), label))
    };

    match hint {
        "default" => {
            if let Some(user) = target_user {
                if let Some((exec_path, label)) = usable_shell(&user.login_shell) {
                    return Ok(ShellSpec {
                        args: interactive_shell_args(&label, skip_login),
                        executable: exec_path,
                        label,
                        env: Vec::new(),
                        target_user: Some(user.clone()),
                    });
                }
            } else {
                let is_root = effective_user.is_some_and(|u| u.uid == 0);
                if !is_root {
                    if let Ok(env_shell) = std::env::var("SHELL") {
                        if let Some((exec_path, label)) = usable_shell(&env_shell) {
                            return Ok(ShellSpec {
                                args: interactive_shell_args(&label, skip_login),
                                executable: exec_path,
                                label,
                                env: Vec::new(),
                                target_user: None,
                            });
                        }
                    }
                }
                if let Some(eff) = effective_user {
                    if let Some((exec_path, label)) = usable_shell(&eff.login_shell) {
                        #[cfg(target_os = "macos")]
                        let skip_root_sh =
                            is_root && exec_path == "/bin/sh" && Path::new("/bin/zsh").is_file();
                        #[cfg(not(target_os = "macos"))]
                        let skip_root_sh = false;
                        if !skip_root_sh {
                            return Ok(ShellSpec {
                                args: interactive_shell_args(&label, skip_login),
                                executable: exec_path,
                                label,
                                env: Vec::new(),
                                target_user: None,
                            });
                        }
                    }
                }
                if is_root {
                    if let Ok(env_shell) = std::env::var("SHELL") {
                        if let Some((exec_path, label)) = usable_shell(&env_shell) {
                            return Ok(ShellSpec {
                                args: interactive_shell_args(&label, skip_login),
                                executable: exec_path,
                                label,
                                env: Vec::new(),
                                target_user: None,
                            });
                        }
                    }
                }
            }
            #[cfg(target_os = "macos")]
            let fallbacks = [("/bin/zsh", "zsh"), ("/bin/bash", "bash"), ("/bin/sh", "sh")];
            #[cfg(not(target_os = "macos"))]
            let fallbacks = [("/bin/bash", "bash"), ("/bin/zsh", "zsh"), ("/bin/sh", "sh")];
            for (path, label) in fallbacks {
                if Path::new(path).is_file() {
                    return Ok(ShellSpec {
                        executable: path.to_string(),
                        args: interactive_shell_args(label, skip_login),
                        label: label.to_string(),
                        env: Vec::new(),
                        target_user: target_user.cloned(),
                    });
                }
            }
            Ok(ShellSpec {
                executable: "sh".to_string(),
                args: interactive_shell_args("sh", skip_login),
                label: "sh".to_string(),
                env: Vec::new(),
                target_user: target_user.cloned(),
            })
        }
        "bash" => Ok(ShellSpec {
            executable: "bash".to_string(),
            args: interactive_shell_args("bash", skip_login),
            label: "bash".to_string(),
            env: Vec::new(),
            target_user: target_user.cloned(),
        }),
        "sh" => Ok(ShellSpec {
            executable: "sh".to_string(),
            args: interactive_shell_args("sh", skip_login),
            label: "sh".to_string(),
            env: Vec::new(),
            target_user: target_user.cloned(),
        }),
        "zsh" => Ok(ShellSpec {
            executable: "zsh".to_string(),
            args: interactive_shell_args("zsh", skip_login),
            label: "zsh".to_string(),
            env: Vec::new(),
            target_user: target_user.cloned(),
        }),
        "powershell" => Ok(ShellSpec {
            executable: "pwsh".to_string(),
            args: interactive_shell_args("powershell", skip_login),
            label: "powershell".to_string(),
            env: Vec::new(),
            target_user: target_user.cloned(),
        }),
        "cmd" => Err((
            "unsupported_shell",
            "cmd shell is only supported on Windows".to_string(),
        )),
        other => Err(("invalid_request", format!("invalid shell: {other}"))),
    }
}

#[cfg(not(unix))]
fn resolve_shell_spec(hint: &str) -> Result<ShellSpec, (&'static str, String)> {
    match hint {
        "default" | "powershell" => Ok(ShellSpec {
            executable: crate::user_context::trusted_windows_powershell_path(),
            args: vec!["-NoLogo".to_string()],
            label: "powershell".to_string(),
            env: Vec::new(),
            #[cfg(windows)]
            windows_user_token: None,
        }),
        "cmd" => Ok(ShellSpec {
            executable: crate::user_context::trusted_windows_cmd_path(),
            args: Vec::new(),
            label: "cmd".to_string(),
            env: Vec::new(),
            #[cfg(windows)]
            windows_user_token: None,
        }),
        "bash" | "sh" | "zsh" => Err((
            "unsupported_shell",
            format!("shell '{hint}' is not supported natively on Windows"),
        )),
        other => Err(("invalid_request", format!("invalid shell: {other}"))),
    }
}

#[derive(Debug, Default)]
struct ExitStatusInfo {
    exit_code: Option<i32>,
    signal: Option<String>,
}

struct SpawnedPty {
    pid: Option<u32>,
    reader: Option<Box<dyn Read + Send>>,
    writer: Option<Box<dyn Write + Send>>,
    waiter: Option<Box<dyn ChildWaiter + Send>>,
    killer: Option<Box<dyn ChildKiller + Send>>,
    resizer: Arc<PtyResizer>,
}

impl SpawnedPty {
    fn terminate_sync(&mut self) {
        if let Some(killer) = self.killer.take() {
            killer.kill(&self.resizer);
        }
        self.resizer.close_handle();
        if let Some(mut waiter) = self.waiter.take() {
            let _ = waiter.wait();
        }
    }
}

trait ChildWaiter: Send {
    fn wait(&mut self) -> ExitStatusInfo;
}

trait ChildKiller: Send {
    fn kill(self: Box<Self>, resizer: &PtyResizer);
}

#[cfg(unix)]
mod platform_pty {
    use super::*;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::{Child, Command, Stdio};

    #[derive(Debug)]
    pub struct PtyResizer {
        fd: std::sync::Mutex<Option<OwnedFd>>,
    }

    impl PtyResizer {
        pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            let guard = self.fd.lock().map_err(|_| "resizer_lock_poisoned".to_string())?;
            let fd = guard
                .as_ref()
                .ok_or_else(|| "terminal closed".to_string())?
                .as_raw_fd();
            let ws = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            let rc = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
            if rc != 0 {
                return Err(format!("ioctl TIOCSWINSZ failed: {}", std::io::Error::last_os_error()));
            }
            Ok(())
        }

        pub fn foreground_pgid(&self) -> Option<libc::pid_t> {
            let guard = self.fd.lock().ok()?;
            let fd = guard.as_ref()?.as_raw_fd();
            let pgid = unsafe { libc::tcgetpgrp(fd) };
            if pgid > 0 {
                Some(pgid)
            } else {
                None
            }
        }

        pub fn close_handle(&self) {
            if let Ok(mut guard) = self.fd.lock() {
                let _ = guard.take();
            }
        }

        #[cfg(test)]
        pub fn noop() -> Self {
            Self {
                fd: std::sync::Mutex::new(None),
            }
        }
    }

    struct UnixChildWaiter(Child);

    impl ChildWaiter for UnixChildWaiter {
        fn wait(&mut self) -> ExitStatusInfo {
            match self.0.wait() {
                Ok(status) => ExitStatusInfo {
                    exit_code: status.code(),
                    signal: status.signal().map(|s| format!("SIG{s}")),
                },
                Err(_) => ExitStatusInfo::default(),
            }
        }
    }

    struct UnixChildKiller {
        pid: u32,
    }

    #[cfg(target_os = "linux")]
    fn collect_session_pids_linux(session_id: i32) -> Vec<i32> {
        let mut pids = Vec::new();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return pids;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Ok(pid) = name_str.parse::<i32>() else {
                continue;
            };
            let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            // `/proc/<pid>/stat`: `pid (comm with spaces) state ppid pgrp session ...`
            let Some(rparen) = stat.rfind(')') else {
                continue;
            };
            let after = stat.get(rparen + 2..).unwrap_or("");
            let mut fields = after.split_whitespace();
            let _state = fields.next();
            let _ppid = fields.next();
            let _pgrp = fields.next();
            if let Some(Ok(sid)) = fields.next().map(|s| s.parse::<i32>()) {
                if sid == session_id {
                    pids.push(pid);
                }
            }
        }
        pids
    }

    #[cfg(target_os = "macos")]
    pub(super) fn collect_session_pids_macos(session_id: libc::pid_t) -> Vec<libc::pid_t> {
        if session_id <= 0 {
            return Vec::new();
        }
        // `PROC_ALL_PIDS` from <sys/proc_info.h>; `proc_listpids` returns byte count.
        const PROC_ALL_PIDS: u32 = 1;
        let bytes_needed = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
        if bytes_needed <= 0 {
            return Vec::new();
        }
        let pid_size = std::mem::size_of::<libc::pid_t>();
        let capacity = (bytes_needed as usize / pid_size).saturating_add(64);
        let mut pids = vec![0 as libc::pid_t; capacity];
        let buf_bytes = (pids.len() * pid_size).min(libc::c_int::MAX as usize) as libc::c_int;
        let actual_bytes = unsafe {
            libc::proc_listpids(
                PROC_ALL_PIDS,
                0,
                pids.as_mut_ptr().cast::<libc::c_void>(),
                buf_bytes,
            )
        };
        if actual_bytes <= 0 {
            return Vec::new();
        }
        let count = (actual_bytes as usize / pid_size).min(pids.len());
        let self_pid = std::process::id() as libc::pid_t;
        pids[..count]
            .iter()
            .copied()
            .filter(|&pid| pid > 1 && pid != self_pid && unsafe { libc::getsid(pid) } == session_id)
            .collect()
    }

    impl ChildKiller for UnixChildKiller {
        fn kill(self: Box<Self>, resizer: &PtyResizer) {
            let sid = self.pid as libc::pid_t;
            if sid <= 0 {
                return;
            }
            // Capture the PTY foreground job-control PGID before closing master fd.
            let fg_pgid = resizer.foreground_pgid();
            #[cfg(target_os = "linux")]
            let session_pids = collect_session_pids_linux(sid as i32);
            #[cfg(target_os = "macos")]
            let session_pids = collect_session_pids_macos(sid);

            unsafe {
                if let Some(fg) = fg_pgid {
                    if fg > 0 && fg != sid {
                        libc::kill(-fg, libc::SIGKILL);
                    }
                }
                libc::kill(-sid, libc::SIGKILL);
                libc::kill(sid, libc::SIGKILL);
            }

            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                for p in session_pids {
                    if p > 0 {
                        unsafe {
                            libc::kill(p as libc::pid_t, libc::SIGKILL);
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn open_pty_pair_cloexec(ws: &libc::winsize) -> Result<(OwnedFd, OwnedFd), (&'static str, String)> {
        let master_raw = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
        if master_raw < 0 {
            return Err((
                "spawn_failed",
                format!("posix_openpt failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
        if unsafe { libc::grantpt(master_fd.as_raw_fd()) } != 0 {
            return Err((
                "spawn_failed",
                format!("grantpt failed: {}", std::io::Error::last_os_error()),
            ));
        }
        if unsafe { libc::unlockpt(master_fd.as_raw_fd()) } != 0 {
            return Err((
                "spawn_failed",
                format!("unlockpt failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let mut name_buf = [0 as libc::c_char; 256];
        if unsafe { libc::ptsname_r(master_fd.as_raw_fd(), name_buf.as_mut_ptr(), name_buf.len()) } != 0 {
            return Err((
                "spawn_failed",
                format!("ptsname_r failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let slave_raw = unsafe {
            libc::open(
                name_buf.as_ptr(),
                libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
            )
        };
        if slave_raw < 0 {
            return Err((
                "spawn_failed",
                format!("open slave pty failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };
        let _ = unsafe { libc::ioctl(master_fd.as_raw_fd(), libc::TIOCSWINSZ as _, ws) };
        Ok((master_fd, slave_fd))
    }

    #[cfg(not(target_os = "linux"))]
    pub(super) fn open_pty_pair_cloexec(ws: &libc::winsize) -> Result<(OwnedFd, OwnedFd), (&'static str, String)> {
        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        // BSD/macOS libc::openpty declares `*mut libc::winsize` (Linux uses `*const`).
        let mut ws_mut = *ws;
        let rc = unsafe {
            libc::openpty(
                &mut master_raw,
                &mut slave_raw,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut ws_mut,
            )
        };
        if rc != 0 {
            return Err((
                "spawn_failed",
                format!("openpty failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
        let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };
        unsafe {
            for fd in [master_fd.as_raw_fd(), slave_fd.as_raw_fd()] {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags >= 0 {
                    let _ = libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
                }
            }
        }
        Ok((master_fd, slave_fd))
    }

    pub(super) fn build_pty_command_spec(
        shell: &ShellSpec,
        resolved_target_cwd: Option<&str>,
        scope: Option<&crate::service::SystemdTransientScopeConfig>,
    ) -> (String, Vec<String>, bool) {
        build_pty_command_spec_with_env(shell, resolved_target_cwd, scope, None)
    }

    pub(super) fn build_pty_command_spec_with_env(
        shell: &ShellSpec,
        resolved_target_cwd: Option<&str>,
        scope: Option<&crate::service::SystemdTransientScopeConfig>,
        runtime_plan: Option<&crate::user_context::UnixRuntimeEnvPlan>,
    ) -> (String, Vec<String>, bool) {
        build_pty_command_spec_with_env_and_cwd_support(
            shell,
            resolved_target_cwd,
            scope,
            runtime_plan,
            crate::service::systemd_run_supports_working_directory(),
        )
    }

    pub(super) fn build_pty_command_spec_with_env_and_cwd_support(
        shell: &ShellSpec,
        resolved_target_cwd: Option<&str>,
        scope: Option<&crate::service::SystemdTransientScopeConfig>,
        runtime_plan: Option<&crate::user_context::UnixRuntimeEnvPlan>,
        supports_working_directory: bool,
    ) -> (String, Vec<String>, bool) {
        let scope_spec = crate::service::prepare_unix_systemd_scope_with_cwd_support(
            shell.target_user.as_ref(),
            resolved_target_cwd,
            scope,
            supports_working_directory,
        );
        let (inner_prog, inner_args) = crate::service::compose_unix_delegated_child_command(
            &shell.executable,
            &shell.args,
            scope_spec.delegate_priv_drop,
            scope_spec.wrapper_cwd.as_deref(),
            runtime_plan,
            &shell.env,
        );
        let (program, args) = crate::service::wrap_command_with_systemd_scope(
            scope,
            &inner_prog,
            &inner_args,
            &scope_spec.extra_scope_args,
        );
        (program, args, scope_spec.delegate_priv_drop)
    }

    pub(super) fn apply_unix_pty_command_env(
        cmd: &mut Command,
        shell: &ShellSpec,
        delegate_priv_drop: bool,
        effective_user: &super::UnixCurrentUser,
        runtime_plan: &crate::user_context::UnixRuntimeEnvPlan,
    ) {
        for key in &runtime_plan.env_remove {
            cmd.env_remove(key);
        }
        if delegate_priv_drop {
            for (k, v) in crate::user_context::trusted_unix_wrapper_env(effective_user) {
                cmd.env(k, v);
            }
        } else {
            for (k, v) in &runtime_plan.env {
                cmd.env(k, v);
            }
            if let Some(ref user) = shell.target_user {
                for (k, v) in super::build_target_user_env(user, &shell.executable) {
                    cmd.env(k, v);
                }
            }
            for (k, v) in &shell.env {
                cmd.env(k, v);
            }
        }
    }

    pub fn spawn(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        spawn_inner(shell, cwd, cols, rows, false)
    }

    pub(super) fn spawn_inner(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
        force_pre_exec_chdir: bool,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        spawn_inner_with_scope(
            shell,
            cwd,
            cols,
            rows,
            force_pre_exec_chdir,
            crate::service::systemd_transient_scope_config(),
        )
    }

    pub(super) fn spawn_inner_with_scope(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
        force_pre_exec_chdir: bool,
        scope: Option<&crate::service::SystemdTransientScopeConfig>,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let (master_fd, slave_fd) = open_pty_pair_cloexec(&ws)?;

        let reader_fd = master_fd
            .try_clone()
            .map_err(|e| ("spawn_failed", format!("dup master reader failed: {e}")))?;
        let writer_fd = master_fd
            .try_clone()
            .map_err(|e| ("spawn_failed", format!("dup master writer failed: {e}")))?;

        let effective_user = super::current_unix_user_info();
        let is_root = unsafe { libc::geteuid() == 0 };
        let env_path = std::env::var("PATH").ok();
        let env_home = std::env::var("HOME").ok();
        let env_user = std::env::var("USER").ok();
        let env_logname = std::env::var("LOGNAME").ok();
        let env_shell = std::env::var("SHELL").ok();
        let env_xdg = std::env::var("XDG_RUNTIME_DIR").ok();
        let runtime_plan = super::resolve_unix_runtime_env_and_cwd(
            is_root,
            shell.target_user.as_ref(),
            &effective_user,
            cwd,
            &shell.executable,
            env_path.as_deref(),
            env_home.as_deref(),
            env_user.as_deref(),
            env_logname.as_deref(),
            env_shell.as_deref(),
            env_xdg.as_deref(),
            cfg!(target_os = "macos"),
        )?;

        let resolved_target_cwd = if shell.target_user.is_some() {
            runtime_plan.cwd.clone()
        } else {
            None
        };
        let effective_non_target_cwd = if shell.target_user.is_none() {
            runtime_plan.cwd.as_deref()
        } else {
            None
        };
        let (effective_prog, effective_args, delegate_priv_drop) = build_pty_command_spec_with_env(
            shell,
            resolved_target_cwd.as_deref(),
            scope,
            Some(&runtime_plan),
        );

        let mut cmd = Command::new(&effective_prog);
        cmd.args(&effective_args);
        let pre_exec_cwd = if let Some(resolved_dir) = resolved_target_cwd {
            if delegate_priv_drop {
                None
            } else {
                let c_dir = std::ffi::CString::new(resolved_dir).map_err(|_| {
                    ("spawn_failed", "invalid working directory".to_string())
                })?;
                Some(c_dir)
            }
        } else if force_pre_exec_chdir {
            match effective_non_target_cwd {
                Some(dir) => Some(
                    std::ffi::CString::new(dir)
                        .map_err(|_| ("spawn_failed", "invalid working directory".to_string()))?,
                ),
                None => None,
            }
        } else {
            if let Some(dir) = effective_non_target_cwd {
                cmd.current_dir(dir);
            }
            None
        };
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::null());
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "C.UTF-8");
        }
        let fchown_ids = shell
            .target_user
            .as_ref()
            .map(|user| (user.uid, user.gid));
        apply_unix_pty_command_env(
            &mut cmd,
            shell,
            delegate_priv_drop,
            &effective_user,
            &runtime_plan,
        );
        let drop_privs = if let Some(ref user) = shell.target_user {
            if delegate_priv_drop {
                None
            } else {
                Some((user.uid, user.gid, user.supplementary_gids.clone()))
            }
        } else {
            None
        };

        let slave_fd_num = slave_fd.as_raw_fd();
        unsafe {
            cmd.pre_exec(move || {
                if let Some((uid, gid)) = fchown_ids {
                    if libc::fchown(slave_fd_num, uid, gid) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(slave_fd_num, libc::TIOCSCTTY as _, 0 as libc::c_int) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::dup2(slave_fd_num, 0) == -1
                    || libc::dup2(slave_fd_num, 1) == -1
                    || libc::dup2(slave_fd_num, 2) == -1
                {
                    return Err(std::io::Error::last_os_error());
                }
                if slave_fd_num > 2 {
                    libc::close(slave_fd_num);
                }
                #[cfg(target_os = "linux")]
                {
                    // Keep PTY shells (400) above host services (0) and daemon (~200),
                    // but strictly below agent workloads (700) and exec_remote (800).
                    const PATH: &[u8] = b"/proc/self/oom_score_adj\0";
                    const VAL: &[u8] = b"400";
                    let fd = libc::open(
                        PATH.as_ptr().cast::<libc::c_char>(),
                        libc::O_WRONLY | libc::O_CLOEXEC,
                    );
                    if fd >= 0 {
                        let _ = libc::write(fd, VAL.as_ptr().cast::<libc::c_void>(), VAL.len());
                        let _ = libc::close(fd);
                    }
                }
                if let Some((uid, gid, ref supplementary_gids)) = drop_privs {
                    if libc::setgroups(
                        supplementary_gids.len() as _,
                        supplementary_gids.as_ptr(),
                    ) == -1
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setgid(gid) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setuid(uid) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                if let Some(ref c_dir) = pre_exec_cwd {
                    if libc::chdir(c_dir.as_ptr()) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }

        let child = cmd
            .spawn()
            .map_err(|e| ("spawn_failed", format!("failed to spawn shell '{}': {e}", shell.executable)))?;
        drop(slave_fd);

        let pid = child.id();
        Ok(SpawnedPty {
            pid: Some(pid),
            reader: Some(Box::new(std::fs::File::from(reader_fd))),
            writer: Some(Box::new(std::fs::File::from(writer_fd))),
            waiter: Some(Box::new(UnixChildWaiter(child))),
            killer: Some(Box::new(UnixChildKiller { pid })),
            resizer: Arc::new(PtyResizer {
                fd: std::sync::Mutex::new(Some(master_fd)),
            }),
        })
    }
}

/// Transactional JobObject + CREATE_SUSPENDED + Assign + Resume helper so Windows
/// process ownership failures ALWAYS roll back and terminate the child process.
#[cfg(any(windows, test))]
mod win_job_tx {
    #[derive(Debug, PartialEq, Eq)]
    pub struct JobTxHandles<H> {
        pub job: H,
        pub process: H,
    }

    pub fn run_job_transaction<H, E, Cj, Sj, Sp, Asg, Res, Term, Cls>(
        mut create_and_configure_job: Cj,
        mut set_job_limits: Sj,
        mut spawn_suspended: Sp,
        mut assign_job: Asg,
        mut resume_thread: Res,
        mut terminate_process: Term,
        mut close_handle: Cls,
    ) -> Result<JobTxHandles<H>, E>
    where
        H: Copy,
        Cj: FnMut() -> Result<H, E>,
        Sj: FnMut(H) -> Result<(), E>,
        Sp: FnMut() -> Result<(H, H), E>,
        Asg: FnMut(H, H) -> Result<(), E>,
        Res: FnMut(H) -> Result<(), E>,
        Term: FnMut(H),
        Cls: FnMut(H),
    {
        let job = create_and_configure_job()?;
        if let Err(err) = set_job_limits(job) {
            close_handle(job);
            return Err(err);
        }
        let (process, thread) = match spawn_suspended() {
            Ok(pair) => pair,
            Err(err) => {
                close_handle(job);
                return Err(err);
            }
        };
        if let Err(err) = assign_job(job, process) {
            terminate_process(process);
            close_handle(thread);
            close_handle(process);
            close_handle(job);
            return Err(err);
        }
        if let Err(err) = resume_thread(thread) {
            terminate_process(process);
            close_handle(thread);
            close_handle(process);
            close_handle(job);
            return Err(err);
        }
        close_handle(thread);
        Ok(JobTxHandles { job, process })
    }
}

/// Shared ref-counted ownership for Windows `process` + `job` handles so neither
/// `WinChildWaiter` completion nor `WinChildKiller::kill` can invalidate the other's handle.
#[cfg(any(windows, test))]
mod shared_win_handles {
    use std::sync::Arc;

    #[derive(Debug)]
    pub struct SharedHandlePair<H: Copy, F: Fn(H)> {
        pub process: H,
        pub job: H,
        closer: F,
    }

    impl<H: Copy, F: Fn(H)> Drop for SharedHandlePair<H, F> {
        fn drop(&mut self) {
            (self.closer)(self.process);
            (self.closer)(self.job);
        }
    }

    pub fn make_shared_handles<H: Copy, F: Fn(H)>(
        process: H,
        job: H,
        closer: F,
    ) -> (Arc<SharedHandlePair<H, F>>, Arc<SharedHandlePair<H, F>>) {
        let shared = Arc::new(SharedHandlePair {
            process,
            job,
            closer,
        });
        (Arc::clone(&shared), shared)
    }
}

#[cfg(any(windows, test))]
mod win_conpty_startup {
    use std::ffi::c_void;
    use std::ptr;

    pub const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    pub const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    pub const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    pub const CREATE_SUSPENDED: u32 = 0x0000_0004;
    #[allow(dead_code)]
    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    /// Creation flags for ConPTY child `CreateProcessW`: intentionally excludes
    /// `CREATE_NEW_PROCESS_GROUP` so Windows does not set `IgnoreCtrlC` on the shell.
    pub fn conpty_creation_flags() -> u32 {
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
    }

    /// Clears any inherited `CONSOLE_IGNORE_CTRL_C` (`IgnoreCtrlC`) attribute via
    /// `SetConsoleCtrlHandler(NULL, FALSE)` before ConPTY `CreateProcessW` so child shells
    /// (`powershell.exe`, `cmd.exe`) and their foreground commands handle `Ctrl+C` (`\x03`).
    pub fn clear_inherited_ignore_ctrl_c_with<F>(set_ctrl_handler: F) -> bool
    where
        F: FnOnce(*const c_void, i32) -> i32,
    {
        set_ctrl_handler(ptr::null(), 0) != 0
    }

    #[repr(C)]
    pub struct STARTUPINFOW {
        pub cb: u32,
        pub lp_reserved: *mut u16,
        pub lp_desktop: *mut u16,
        pub lp_title: *mut u16,
        pub dw_x: u32,
        pub dw_y: u32,
        pub dw_x_size: u32,
        pub dw_y_size: u32,
        pub dw_x_count_chars: u32,
        pub dw_y_count_chars: u32,
        pub dw_fill_attribute: u32,
        pub dw_flags: u32,
        pub w_show_window: u16,
        pub cb_reserved2: u16,
        pub lp_reserved2: *mut u8,
        pub h_std_input: *mut c_void,
        pub h_std_output: *mut c_void,
        pub h_std_error: *mut c_void,
    }

    #[repr(C)]
    pub struct STARTUPINFOEXW {
        pub startup_info: STARTUPINFOW,
        pub lp_attribute_list: *mut c_void,
    }

    /// Build `STARTUPINFOEXW` for ConPTY `CreateProcessW`: setting `STARTF_USESTDHANDLES`
    /// with null standard handles stops Windows from inheriting a parent's redirected
    /// stdin/stdout/stderr pipes so the child binds cleanly to the ConPTY pseudo-console.
    pub fn build_conpty_startup_info(attr_ptr: *mut c_void) -> STARTUPINFOEXW {
        let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        si.startup_info.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si.startup_info.dw_flags = STARTF_USESTDHANDLES;
        si.startup_info.h_std_input = ptr::null_mut();
        si.startup_info.h_std_output = ptr::null_mut();
        si.startup_info.h_std_error = ptr::null_mut();
        si.lp_attribute_list = attr_ptr;
        si
    }
}

#[cfg(windows)]
mod platform_pty {
    use super::shared_win_handles::{make_shared_handles, SharedHandlePair};
    use super::win_conpty_startup::{
        build_conpty_startup_info, clear_inherited_ignore_ctrl_c_with, conpty_creation_flags,
        STARTUPINFOEXW, STARTUPINFOW,
    };
    use super::win_job_tx::run_job_transaction;
    use super::*;
    use std::collections::BTreeMap;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::ptr;

    type HANDLE = *mut c_void;
    type HPCON = *mut c_void;
    type HRESULT = i32;
    type BOOL = i32;
    type DWORD = u32;

    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const INFINITE: DWORD = 0xFFFF_FFFF;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct COORD {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct SECURITY_ATTRIBUTES {
        n_length: DWORD,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: BOOL,
    }

    #[repr(C)]
    struct PROCESS_INFORMATION {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: DWORD,
        dw_thread_id: DWORD,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IO_COUNTERS {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: DWORD,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: DWORD,
        affinity: usize,
        priority_class: DWORD,
        scheduling_class: DWORD,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        basic_limit_information: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        io_info: IO_COUNTERS,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreatePipe(
            h_read_pipe: *mut HANDLE,
            h_write_pipe: *mut HANDLE,
            lp_pipe_attributes: *const SECURITY_ATTRIBUTES,
            n_size: DWORD,
        ) -> BOOL;
        fn CloseHandle(h_object: HANDLE) -> BOOL;
        fn CreatePseudoConsole(
            size: COORD,
            h_input: HANDLE,
            h_output: HANDLE,
            dw_flags: DWORD,
            ph_pc: *mut HPCON,
        ) -> HRESULT;
        fn ResizePseudoConsole(h_pc: HPCON, size: COORD) -> HRESULT;
        fn ClosePseudoConsole(h_pc: HPCON);
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: DWORD,
            dw_flags: DWORD,
            lp_size: *mut usize,
        ) -> BOOL;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: DWORD,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> BOOL;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const SECURITY_ATTRIBUTES,
            lp_thread_attributes: *const SECURITY_ATTRIBUTES,
            b_inherit_handles: BOOL,
            dw_creation_flags: DWORD,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const STARTUPINFOW,
            lp_process_information: *mut PROCESS_INFORMATION,
        ) -> BOOL;
        fn ResumeThread(h_thread: HANDLE) -> DWORD;
        fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: DWORD) -> DWORD;
        fn GetExitCodeProcess(h_process: HANDLE, lp_exit_code: *mut DWORD) -> BOOL;
        fn CreateJobObjectW(
            lp_job_attributes: *const SECURITY_ATTRIBUTES,
            lp_name: *const u16,
        ) -> HANDLE;
        fn SetInformationJobObject(
            h_job: HANDLE,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: DWORD,
        ) -> BOOL;
        fn AssignProcessToJobObject(h_job: HANDLE, h_process: HANDLE) -> BOOL;
        fn TerminateJobObject(h_job: HANDLE, u_exit_code: u32) -> BOOL;
        fn TerminateProcess(h_process: HANDLE, u_exit_code: u32) -> BOOL;
        fn SetConsoleCtrlHandler(handler_routine: *const c_void, add: BOOL) -> BOOL;
    }

    #[derive(Debug)]
    struct OwnedHandle(HANDLE);
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    #[derive(Debug)]
    struct OwnedHpcon(HPCON);
    unsafe impl Send for OwnedHpcon {}
    unsafe impl Sync for OwnedHpcon {}
    impl Drop for OwnedHpcon {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ClosePseudoConsole(self.0);
                }
            }
        }
    }

    #[derive(Debug)]
    pub struct PtyResizer {
        hpcon: std::sync::Mutex<Option<OwnedHpcon>>,
    }

    impl PtyResizer {
        pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            let guard = self
                .hpcon
                .lock()
                .map_err(|_| "resizer_lock_poisoned".to_string())?;
            let hpc = guard
                .as_ref()
                .ok_or_else(|| "terminal closed".to_string())?;
            let size = COORD {
                x: cols.min(i16::MAX as u16) as i16,
                y: rows.min(i16::MAX as u16) as i16,
            };
            let hr = unsafe { ResizePseudoConsole(hpc.0, size) };
            if hr != 0 {
                return Err(format!("ResizePseudoConsole failed: 0x{hr:08x}"));
            }
            Ok(())
        }

        pub fn close_handle(&self) {
            if let Ok(mut guard) = self.hpcon.lock() {
                let _ = guard.take();
            }
        }

        #[cfg(test)]
        pub fn noop() -> Self {
            Self {
                hpcon: std::sync::Mutex::new(None),
            }
        }
    }

    #[derive(Copy, Clone, Debug)]
    struct SendHandle(HANDLE);
    unsafe impl Send for SendHandle {}
    unsafe impl Sync for SendHandle {}

    fn close_win_handle(handle: SendHandle) {
        if !handle.0.is_null() {
            unsafe {
                CloseHandle(handle.0);
            }
        }
    }

    type SharedWinHandles = SharedHandlePair<SendHandle, fn(SendHandle)>;

    struct WinChildWaiter(Arc<SharedWinHandles>);

    impl ChildWaiter for WinChildWaiter {
        fn wait(&mut self) -> ExitStatusInfo {
            unsafe {
                WaitForSingleObject(self.0.process.0, INFINITE);
                let mut code: DWORD = 0;
                if GetExitCodeProcess(self.0.process.0, &mut code) != 0 {
                    ExitStatusInfo {
                        exit_code: Some(code as i32),
                        signal: None,
                    }
                } else {
                    ExitStatusInfo::default()
                }
            }
        }
    }

    struct WinChildKiller(Arc<SharedWinHandles>);

    impl ChildKiller for WinChildKiller {
        fn kill(self: Box<Self>, _resizer: &PtyResizer) {
            unsafe {
                if !self.0.job.0.is_null() {
                    TerminateJobObject(self.0.job.0, 1);
                }
                if !self.0.process.0.is_null() {
                    TerminateProcess(self.0.process.0, 1);
                }
            }
        }
    }

    pub(super) fn build_unicode_env_block(extra_env: &[(String, String)]) -> Vec<u16> {
        let mut merged: BTreeMap<String, (String, String)> = BTreeMap::new();
        for (k, v) in std::env::vars_os() {
            let ks = k.to_string_lossy().into_owned();
            let vs = v.to_string_lossy().into_owned();
            merged.insert(ks.to_ascii_uppercase(), (ks, vs));
        }
        merged
            .entry("TERM".to_string())
            .or_insert_with(|| ("TERM".to_string(), "xterm-256color".to_string()));
        merged
            .entry("COLORTERM".to_string())
            .or_insert_with(|| ("COLORTERM".to_string(), "truecolor".to_string()));
        merged.insert(
            "PYTHONUTF8".to_string(),
            ("PYTHONUTF8".to_string(), "1".to_string()),
        );
        merged.insert(
            "PYTHONIOENCODING".to_string(),
            ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        );
        for (k, v) in extra_env {
            merged.insert(k.to_ascii_uppercase(), (k.clone(), v.clone()));
        }

        let mut block = Vec::<u16>::new();
        for (_, (k, v)) in merged {
            block.extend(std::ffi::OsStr::new(&k).encode_wide());
            block.push(b'=' as u16);
            block.extend(std::ffi::OsStr::new(&v).encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    fn quote_windows_arg(arg: &str) -> String {
        if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
            return arg.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes = 0usize;
        for ch in arg.chars() {
            if ch == '\\' {
                backslashes += 1;
            } else if ch == '"' {
                out.extend(std::iter::repeat('\\').take(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            } else {
                out.extend(std::iter::repeat('\\').take(backslashes));
                out.push(ch);
                backslashes = 0;
            }
        }
        out.extend(std::iter::repeat('\\').take(backslashes * 2));
        out.push('"');
        out
    }

    pub fn spawn(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        unsafe {
            let mut in_read: HANDLE = ptr::null_mut();
            let mut in_write: HANDLE = ptr::null_mut();
            let mut out_read: HANDLE = ptr::null_mut();
            let mut out_write: HANDLE = ptr::null_mut();

            if CreatePipe(&mut in_read, &mut in_write, ptr::null(), 0) == 0 {
                return Err((
                    "spawn_failed",
                    format!("CreatePipe input failed: {}", std::io::Error::last_os_error()),
                ));
            }
            let in_read_guard = OwnedHandle(in_read);
            let in_write_guard = OwnedHandle(in_write);

            if CreatePipe(&mut out_read, &mut out_write, ptr::null(), 0) == 0 {
                return Err((
                    "spawn_failed",
                    format!("CreatePipe output failed: {}", std::io::Error::last_os_error()),
                ));
            }
            let out_read_guard = OwnedHandle(out_read);
            let out_write_guard = OwnedHandle(out_write);

            let mut hpcon: HPCON = ptr::null_mut();
            let size = COORD {
                x: cols.min(i16::MAX as u16) as i16,
                y: rows.min(i16::MAX as u16) as i16,
            };
            let hr = CreatePseudoConsole(size, in_read_guard.0, out_write_guard.0, 0, &mut hpcon);
            if hr != 0 || hpcon.is_null() {
                return Err((
                    "spawn_failed",
                    format!("CreatePseudoConsole failed: 0x{hr:08x}"),
                ));
            }
            let hpcon_guard = OwnedHpcon(hpcon);

            // Close pipe ends owned by ConPTY in this process once CreatePseudoConsole succeeded.
            drop(in_read_guard);
            drop(out_write_guard);

            let mut attr_size: usize = 0;
            InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_size);
            if attr_size == 0 {
                return Err(("spawn_failed", "InitializeProcThreadAttributeList returned 0".into()));
            }
            let mut attr_buf = vec![0u8; attr_size];
            let attr_ptr = attr_buf.as_mut_ptr() as *mut c_void;
            if InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) == 0 {
                return Err((
                    "spawn_failed",
                    format!(
                        "InitializeProcThreadAttributeList failed: {}",
                        std::io::Error::last_os_error()
                    ),
                ));
            }
            struct AttrListGuard(*mut c_void);
            impl Drop for AttrListGuard {
                fn drop(&mut self) {
                    unsafe {
                        DeleteProcThreadAttributeList(self.0);
                    }
                }
            }
            let _attr_guard = AttrListGuard(attr_ptr);

            if UpdateProcThreadAttribute(
                attr_ptr,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hpcon_guard.0,
                std::mem::size_of::<HPCON>(),
                ptr::null_mut(),
                ptr::null_mut(),
            ) == 0
            {
                return Err((
                    "spawn_failed",
                    format!(
                        "UpdateProcThreadAttribute failed: {}",
                        std::io::Error::last_os_error()
                    ),
                ));
            }

            let app_w: Option<Vec<u16>> = if std::path::Path::new(&shell.executable).is_absolute() {
                Some(
                    std::ffi::OsStr::new(&shell.executable)
                        .encode_wide()
                        .chain(Some(0))
                        .collect(),
                )
            } else {
                None
            };
            let mut cmdline = quote_windows_arg(&shell.executable);
            for arg in &shell.args {
                cmdline.push(' ');
                cmdline.push_str(&quote_windows_arg(arg));
            }
            let mut cmdline_w: Vec<u16> = std::ffi::OsStr::new(&cmdline)
                .encode_wide()
                .chain(Some(0))
                .collect();
            let cwd_w: Option<Vec<u16>> = cwd.map(|d| {
                std::ffi::OsStr::new(d)
                    .encode_wide()
                    .chain(Some(0))
                    .collect()
            });
            let env_block = build_unicode_env_block(&shell.env);

            let mut si = build_conpty_startup_info(attr_ptr);
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let mut spawned_pid: DWORD = 0;

            let tx = run_job_transaction(
                || {
                    let job = CreateJobObjectW(ptr::null(), ptr::null());
                    if job.is_null() {
                        Err((
                            "spawn_failed",
                            format!("CreateJobObjectW failed: {}", std::io::Error::last_os_error()),
                        ))
                    } else {
                        Ok(job)
                    }
                },
                |job| {
                    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                    limits.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    if SetInformationJobObject(
                        job,
                        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                        &limits as *const _ as *const c_void,
                        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
                    ) == 0
                    {
                        Err((
                            "spawn_failed",
                            format!(
                                "SetInformationJobObject failed: {}",
                                std::io::Error::last_os_error()
                            ),
                        ))
                    } else {
                        Ok(())
                    }
                },
                || {
                    // Best-effort clear of inherited IgnoreCtrlC so ConPTY shells receive Ctrl+C
                    // even when imcodes-edge was spawned headless or with CREATE_NEW_PROCESS_GROUP.
                    let _ = clear_inherited_ignore_ctrl_c_with(|handler, add| {
                        SetConsoleCtrlHandler(handler, add)
                    });
                    if let Some(ref launch_token) = shell.windows_user_token {
                        match crate::remote_desktop::windows_session::create_process_as_user_raw(
                            launch_token.as_raw(),
                            app_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                            cmdline_w.as_mut_ptr(),
                            0,
                            conpty_creation_flags(),
                            env_block.as_ptr() as *const c_void,
                            cwd_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                            (&mut si.startup_info as *mut STARTUPINFOW).cast::<c_void>(),
                        ) {
                            Err(err) => Err((
                                "spawn_failed",
                                format!("CreateProcessAsUserW failed: {err}"),
                            )),
                            Ok((h_process, h_thread, pid)) => {
                                spawned_pid = pid;
                                Ok((h_process, h_thread))
                            }
                        }
                    } else if CreateProcessW(
                        app_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                        cmdline_w.as_mut_ptr(),
                        ptr::null(),
                        ptr::null(),
                        0,
                        conpty_creation_flags(),
                        env_block.as_ptr() as *const c_void,
                        cwd_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                        &si.startup_info,
                        &mut pi,
                    ) == 0
                    {
                        Err((
                            "spawn_failed",
                            format!("CreateProcessW failed: {}", std::io::Error::last_os_error()),
                        ))
                    } else {
                        spawned_pid = pi.dw_process_id;
                        Ok((pi.h_process, pi.h_thread))
                    }
                },
                |job, process| {
                    if AssignProcessToJobObject(job, process) == 0 {
                        Err((
                            "spawn_failed",
                            format!(
                                "AssignProcessToJobObject failed: {}",
                                std::io::Error::last_os_error()
                            ),
                        ))
                    } else {
                        Ok(())
                    }
                },
                |thread| {
                    if ResumeThread(thread) == u32::MAX {
                        Err((
                            "spawn_failed",
                            format!("ResumeThread failed: {}", std::io::Error::last_os_error()),
                        ))
                    } else {
                        Ok(())
                    }
                },
                |process| {
                    TerminateProcess(process, 1);
                    WaitForSingleObject(process, 2_000);
                },
                |handle| {
                    if !handle.is_null() {
                        CloseHandle(handle);
                    }
                },
            )?;

            let out_read_raw = out_read_guard.0;
            std::mem::forget(out_read_guard);
            let in_write_raw = in_write_guard.0;
            std::mem::forget(in_write_guard);

            let (wait_handles, kill_handles) = make_shared_handles(
                SendHandle(tx.process),
                SendHandle(tx.job),
                close_win_handle as fn(SendHandle),
            );

            Ok(SpawnedPty {
                pid: Some(spawned_pid),
                reader: Some(Box::new(std::fs::File::from_raw_handle(out_read_raw))),
                writer: Some(Box::new(std::fs::File::from_raw_handle(in_write_raw))),
                waiter: Some(Box::new(WinChildWaiter(wait_handles))),
                killer: Some(Box::new(WinChildKiller(kill_handles))),
                resizer: Arc::new(PtyResizer {
                    hpcon: std::sync::Mutex::new(Some(hpcon_guard)),
                }),
            })
        }
    }
}

use platform_pty::{spawn as spawn_pty_session, PtyResizer};

pub async fn run_pty_host_metered_channel(
    manager: MachineTerminalManager,
    mut cmd_rx: mpsc::Receiver<String>,
    frame_tx: mpsc::UnboundedSender<MeteredTerminalFrame>,
    outbound_buffered: Arc<AtomicUsize>,
) {
    manager.bind_metered_sink(frame_tx.clone(), outbound_buffered);
    let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<Value>();
    let frame_tx_ctrl = frame_tx.clone();
    let ctrl_fwd = tokio::spawn(async move {
        while let Some(v) = ctrl_rx.recv().await {
            if frame_tx_ctrl.send(MeteredTerminalFrame::control(v)).is_err() {
                break;
            }
        }
    });
    let (_auth_tx, auth_rx) = watch::channel(true);

    while let Some(raw_line) = cmd_rx.recv().await {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                send_error(
                    &ctrl_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid JSON line"),
                );
                continue;
            }
        };
        let req_id = cmd
            .get("requestId")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .map(String::from);
        let Some(msg_type) = cmd.get("type").and_then(|v| v.as_str()).map(String::from) else {
            send_error(
                &ctrl_tx,
                &auth_rx,
                None,
                req_id.as_deref(),
                "invalid_request",
                Some("missing message type"),
            );
            continue;
        };
        if msg_type == "pty.ping" {
            let mut pong = json!({ "type": "pty.pong" });
            if let Some(req) = req_id {
                pong["requestId"] = json!(req);
            }
            let _ = ctrl_tx.send(pong);
            continue;
        }
        manager
            .dispatch(&msg_type, cmd, ctrl_tx.clone(), auth_rx.clone())
            .await;
    }

    let _ = manager.close_all("pty_host_eof").await;
    manager.clear_metered_sink();
    drop(ctrl_tx);
    let _ = ctrl_fwd.await;
    drop(frame_tx);
}

#[cfg(test)]
pub async fn run_pty_host_channel(
    cmd_rx: mpsc::UnboundedReceiver<String>,
    outbound_tx: mpsc::UnboundedSender<Value>,
    max_sessions: usize,
) {
    let (bounded_tx, bounded_rx) = mpsc::channel::<String>(PTY_HOST_CMD_QUEUE_CAPACITY);
    let fwd_cmd = tokio::spawn(async move {
        let mut rx = cmd_rx;
        while let Some(line) = rx.recv().await {
            if bounded_tx.send(line).await.is_err() {
                break;
            }
        }
    });
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
    let fwd_out = tokio::spawn(async move {
        while let Some(frame) = frame_rx.recv().await {
            if outbound_tx.send(frame.payload).is_err() {
                break;
            }
        }
    });
    let manager = MachineTerminalManager::for_pty_host(max_sessions);
    let outbound_buffered = Arc::new(AtomicUsize::new(0));
    run_pty_host_metered_channel(manager, bounded_rx, frame_tx, outbound_buffered).await;
    let _ = fwd_cmd.await;
    let _ = fwd_out.await;
}

pub async fn run_pty_host_stdio(max_sessions: usize) {
    let (cmd_tx, cmd_rx) = mpsc::channel::<String>(PTY_HOST_CMD_QUEUE_CAPACITY);
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
    let manager = MachineTerminalManager::for_pty_host(max_sessions);
    let manager_writer = manager.clone();
    let outbound_buffered = Arc::new(AtomicUsize::new(0));
    let outbound_buffered_writer = Arc::clone(&outbound_buffered);

    let _stdin_thread = std::thread::Builder::new()
        .name("imcodes-pty-host-stdin".to_string())
        .spawn(move || {
            use std::io::BufRead;
            let stdin = std::io::stdin();
            let mut reader = std::io::BufReader::new(stdin.lock());
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if cmd_tx.blocking_send(std::mem::take(&mut line)).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

    let writer_handle = tokio::task::spawn_blocking(move || {
        let stdout = std::io::stdout();
        let mut out = std::io::BufWriter::new(stdout.lock());
        while let Some(first) = frame_rx.blocking_recv() {
            // Keep OutputPermits in `batch` alive across write_all + flush so
            // TerminalOutboundGate bounds bytes until stdout actually flushes.
            let mut batch = vec![first];
            while let Ok(next) = frame_rx.try_recv() {
                batch.push(next);
            }
            let mut total_bytes = 0usize;
            let mut write_ok = true;
            for frame in &batch {
                match serde_json::to_vec(&frame.payload) {
                    Ok(encoded) => {
                        total_bytes = total_bytes.saturating_add(encoded.len() + 1);
                        outbound_buffered_writer.store(total_bytes, Ordering::Release);
                        if out.write_all(&encoded).is_err() || out.write_all(b"\n").is_err() {
                            write_ok = false;
                            break;
                        }
                    }
                    Err(_) => {
                        write_ok = false;
                        break;
                    }
                }
            }
            if write_ok && out.flush().is_err() {
                write_ok = false;
            }
            outbound_buffered_writer.store(0, Ordering::Release);
            drop(batch);
            manager_writer.notify_ws_flushed();
            if !write_ok {
                break;
            }
        }
        let _ = out.flush();
        outbound_buffered_writer.store(0, Ordering::Release);
        manager_writer.notify_ws_flushed();
    });

    run_pty_host_metered_channel(manager, cmd_rx, frame_tx, outbound_buffered).await;
    let _ = writer_handle.await;
}

#[cfg(test)]
mod tests {
    use super::shared_win_handles::make_shared_handles;
    use super::win_conpty_startup::{
        build_conpty_startup_info, clear_inherited_ignore_ctrl_c_with, conpty_creation_flags,
        CREATE_NEW_PROCESS_GROUP, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        EXTENDED_STARTUPINFO_PRESENT, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };
    use super::win_job_tx::run_job_transaction;
    use super::*;

    #[test]
    fn conpty_startup_info_sets_usestdhandles_with_null_std_handles() {
        let sentinel = 0x1234usize as *mut std::ffi::c_void;
        let si = build_conpty_startup_info(sentinel);
        assert_eq!(si.startup_info.cb, std::mem::size_of::<STARTUPINFOEXW>() as u32);
        assert_eq!(si.startup_info.dw_flags, STARTF_USESTDHANDLES);
        assert!(si.startup_info.h_std_input.is_null());
        assert!(si.startup_info.h_std_output.is_null());
        assert!(si.startup_info.h_std_error.is_null());
        assert_eq!(si.lp_attribute_list, sentinel);
    }

    #[test]
    fn conpty_creation_flags_preserve_required_flags_and_omit_new_process_group() {
        let flags = conpty_creation_flags();
        assert_ne!(flags & EXTENDED_STARTUPINFO_PRESENT, 0);
        assert_ne!(flags & CREATE_UNICODE_ENVIRONMENT, 0);
        assert_ne!(flags & CREATE_SUSPENDED, 0);
        assert_eq!(
            flags & CREATE_NEW_PROCESS_GROUP,
            0,
            "CREATE_NEW_PROCESS_GROUP would re-enable IgnoreCtrlC on the ConPTY shell"
        );
    }

    #[test]
    fn clear_inherited_ignore_ctrl_c_calls_null_false_and_handles_both_results() {
        let mut recorded = Vec::new();
        assert!(clear_inherited_ignore_ctrl_c_with(|handler, add| {
            recorded.push((handler.is_null(), add));
            1
        }));
        assert!(!clear_inherited_ignore_ctrl_c_with(|handler, add| {
            recorded.push((handler.is_null(), add));
            0
        }));
        assert_eq!(recorded, vec![(true, 0), (true, 0)]);
    }

    async fn recv_until<F>(rx: &mut mpsc::UnboundedReceiver<Value>, mut pred: F) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = tokio::time::Instant::now()
            + if cfg!(windows) {
                Duration::from_secs(10)
            } else {
                Duration::from_secs(5)
            };
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let msg = tokio::time::timeout(rem, rx.recv())
                .await
                .expect("timed out waiting for terminal message")
                .expect("terminal channel closed");
            if pred(&msg) {
                return msg;
            }
        }
    }

    async fn recv_metered_until<F>(
        ctrl_rx: &mut mpsc::UnboundedReceiver<Value>,
        pty_rx: &mut mpsc::UnboundedReceiver<MeteredTerminalFrame>,
        mut pred: F,
    ) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = tokio::time::Instant::now()
            + if cfg!(windows) {
                Duration::from_secs(10)
            } else {
                Duration::from_secs(5)
            };
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let msg = tokio::time::timeout(rem, async {
                tokio::select! {
                    biased;
                    Some(v) = ctrl_rx.recv() => v,
                    Some(m) = pty_rx.recv() => m.payload,
                }
            })
            .await
            .expect("timed out waiting for terminal message");
            if pred(&msg) {
                return msg;
            }
        }
    }

    #[test]
    fn win_job_transaction_rolls_back_and_terminates_unassigned_process_on_failure() {
        // 1. SetInformationJobObject fails -> aborts BEFORE CreateProcessW, closes job handle.
        let mut spawned = false;
        let mut closed = Vec::new();
        let res = run_job_transaction(
            || Ok::<usize, &'static str>(10),
            |_| Err("set_info_failed"),
            || {
                spawned = true;
                Ok((20, 30))
            },
            |_, _| Ok(()),
            |_| Ok(()),
            |_| {},
            |h| closed.push(h),
        );
        assert_eq!(res, Err("set_info_failed"));
        assert!(!spawned);
        assert_eq!(closed, vec![10]);

        // 2. AssignProcessToJobObject fails -> terminates suspended process, closes thread/proc/job, NEVER resumes!
        let mut terminated = Vec::new();
        let mut resumed = false;
        let mut closed = Vec::new();
        let res = run_job_transaction(
            || Ok::<usize, &'static str>(10),
            |_| Ok(()),
            || Ok((20, 30)),
            |_, _| Err("assign_failed"),
            |_| {
                resumed = true;
                Ok(())
            },
            |p| terminated.push(p),
            |h| closed.push(h),
        );
        assert_eq!(res, Err("assign_failed"));
        assert!(!resumed);
        assert_eq!(terminated, vec![20]);
        assert_eq!(closed, vec![30, 20, 10]);

        // 3. ResumeThread fails -> terminates process and closes handles cleanly.
        let mut terminated = Vec::new();
        let mut closed = Vec::new();
        let res = run_job_transaction(
            || Ok::<usize, &'static str>(10),
            |_| Ok(()),
            || Ok((20, 30)),
            |_, _| Ok(()),
            |_| Err("resume_failed"),
            |p| terminated.push(p),
            |h| closed.push(h),
        );
        assert_eq!(res, Err("resume_failed"));
        assert_eq!(terminated, vec![20]);
        assert_eq!(closed, vec![30, 20, 10]);

        // 4. Success returns job + process and closes only the thread handle.
        let mut closed = Vec::new();
        let ok = run_job_transaction(
            || Ok::<usize, &'static str>(10),
            |_| Ok(()),
            || Ok((20, 30)),
            |_, _| Ok(()),
            |_| Ok(()),
            |_| {},
            |h| closed.push(h),
        )
        .unwrap();
        assert_eq!(ok.job, 10);
        assert_eq!(ok.process, 20);
        assert_eq!(closed, vec![30]);
    }

    #[tokio::test]
    async fn rejects_invalid_and_oversized_requests() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Bad terminalId
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "bad id", "cols": 80, "rows": 24 }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["type"], "machine.terminal.error");
        assert_eq!(err["code"], "invalid_request");

        // Out-of-bounds cols/rows
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "t-bounds", "cols": 501, "rows": 24, "requestId": "r1" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["code"], "invalid_request");
        assert_eq!(err["requestId"], "r1");

        // Nonexistent cwd
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "t-cwd", "cols": 80, "rows": 24, "cwd": "/nonexistent_imcodes_dir_xyz" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["code"], "invalid_cwd");

        // Invalid base64 input / oversized input
        mgr.dispatch(
            "machine.terminal.input",
            json!({ "type": "machine.terminal.input", "terminalId": "t-missing", "data": "!!not-b64!!" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        assert_eq!(rx.recv().await.unwrap()["code"], "invalid_request");

        let huge = BASE64.encode(vec![b'a'; TERMINAL_MAX_INPUT_BYTES + 1]);
        mgr.dispatch(
            "machine.terminal.input",
            json!({ "type": "machine.terminal.input", "terminalId": "t-missing", "data": huge }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        assert_eq!(rx.recv().await.unwrap()["code"], "invalid_request");
        assert_eq!(mgr.active_count().await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interactive_pty_read_write_resize_utf8_and_exit() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "term-unix-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
                "cwd": "/tmp",
                "requestId": "open-1"
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let opened = rx.recv().await.unwrap();
        assert_eq!(opened["type"], "machine.terminal.opened");
        assert_eq!(opened["terminalId"], "term-unix-1");
        assert_eq!(opened["shell"], "sh");
        assert_eq!(opened["cols"], 80);
        assert_eq!(opened["rows"], 24);
        assert_eq!(opened["requestId"], "open-1");

        // Resize to 112x38 before checking stty size
        mgr.dispatch(
            "machine.terminal.resize",
            json!({
                "type": "machine.terminal.resize",
                "terminalId": "term-unix-1",
                "cols": 112,
                "rows": 38,
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let script = "stty size; pwd; printf '__UTF8_\\344\\270\\255\\346\\226\\207__\\n'; exit 7\n";
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "term-unix-1",
                "data": BASE64.encode(script.as_bytes()),
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let mut collected = Vec::<u8>::new();
        let mut last_seq = 0u64;
        let exit_msg = recv_until(&mut rx, |m| {
            if m["type"] == "machine.terminal.output" {
                let seq = m["seq"].as_u64().unwrap();
                assert!(seq > last_seq, "output seq must increase monotonically");
                last_seq = seq;
                let chunk = BASE64.decode(m["data"].as_str().unwrap()).unwrap();
                collected.extend_from_slice(&chunk);
                return false;
            }
            m["type"] == "machine.terminal.exit"
        })
        .await;

        let out_str = String::from_utf8_lossy(&collected);
        assert_eq!(exit_msg["terminalId"], "term-unix-1");
        assert_eq!(exit_msg["exitCode"], 7);
        assert!(out_str.contains("38 112"), "expected resized stty size in output: {out_str:?}");
        assert!(out_str.contains("__UTF8_中文__"), "expected UTF-8 output: {out_str:?}");
        assert!(out_str.contains("/tmp"), "expected cwd /tmp in output: {out_str:?}");

        for _ in 0..40 {
            if mgr.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(mgr.active_count().await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enforces_concurrent_cap_duplicate_id_close_and_auth_revoked() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);

        for i in 0..MAX_CONCURRENT_TERMINALS {
            let tid = format!("cap-{i}");
            mgr.dispatch(
                "machine.terminal.open",
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": tid,
                    "cols": 80,
                    "rows": 24,
                    "shell": "sh",
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let _ = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == tid
            })
            .await;
        }
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);

        // Duplicate ID rejected
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "cap-0",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let dup = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "cap-0"
        })
        .await;
        assert_eq!(dup["code"], "duplicate_terminal_id");

        // 9th concurrent session rejected as busy
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "cap-overflow",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let busy = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "cap-overflow"
        })
        .await;
        assert_eq!(busy["code"], "busy");

        // Spawn a background descendant process inside cap-0 and verify close kills it
        // (keep `$!` followed by newline outside quotes so macOS `/bin/sh -i` / bash 3.2
        // does not trigger history expansion on `!"`).
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "cap-0",
                "data": BASE64.encode(b"sleep 60 &\nprintf '__CPID__:%s:__END__\\n' $!\n"),
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let mut out_buf = Vec::new();
        let _ = recv_until(&mut rx, |m| {
            if m["type"] == "machine.terminal.output" && m["terminalId"] == "cap-0" {
                let bytes = BASE64.decode(m["data"].as_str().unwrap()).unwrap();
                out_buf.extend_from_slice(&bytes);
                let text = String::from_utf8_lossy(&out_buf);
                return text.split("__CPID__:").skip(1).any(|after| {
                    after
                        .split_once(":__END__")
                        .is_some_and(|(num, _)| !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()))
                });
            }
            false
        })
        .await;
        let child_pid: i32 = String::from_utf8_lossy(&out_buf)
            .split("__CPID__:")
            .skip(1)
            .find_map(|after| {
                let (num, _) = after.split_once(":__END__")?;
                if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                    num.parse::<i32>().ok()
                } else {
                    None
                }
            })
            .expect("captured child pid");

        mgr.dispatch(
            "machine.terminal.close",
            json!({
                "type": "machine.terminal.close",
                "terminalId": "cap-0",
                "reason": "user_closed",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let closed_exit = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.exit" && m["terminalId"] == "cap-0"
        })
        .await;
        assert_eq!(closed_exit["reason"], "user_closed");

        // Verify background descendant process in PTY session was actually killed.
        for _ in 0..30 {
            if unsafe { libc::kill(child_pid, 0) } != 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            unsafe { libc::kill(child_pid, 0) },
            -1,
            "descendant sleep pid {child_pid} should be reaped after terminal close"
        );

        // Repeated auth_tx.send(true) (simulating periodic heartbeat_ack) must keep terminal alive
        let _ = auth_tx.send(true);
        let _ = auth_tx.send(true);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS - 1);

        // close_all awaits complete teardown of all remaining sessions before returning
        let _ = auth_tx.send(false);
        mgr.close_all("authority_revoked").await;
        assert_eq!(
            mgr.active_count().await,
            0,
            "close_all must finish teardown synchronously before returning"
        );
        while let Ok(msg) = rx.try_recv() {
            assert_ne!(
                msg["type"], "machine.terminal.exit",
                "no exit frame should emit after auth revocation"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn metered_backpressure_closes_stalled_pty_cleanly_without_unbounded_buffering() {
        // Tiny budget (4 KiB) and short wait timeout (200ms) for deterministic test
        let mgr = MachineTerminalManager::with_limits(
            4 * 1024,
            8 * 1024,
            Duration::from_millis(200),
        );
        let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel();
        let (pty_tx, mut pty_rx) = mpsc::unbounded_channel();
        let ws_buffered = Arc::new(AtomicUsize::new(0));
        mgr.bind_metered_sink(pty_tx, Arc::clone(&ws_buffered));
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "bp-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            ctrl_tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let opened = pty_rx.recv().await.unwrap().payload;
        assert_eq!(opened["type"], "machine.terminal.opened");

        // Flood output while holding frames in pty_rx WITHOUT dropping them (stalled consumer!)
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "bp-1",
                "data": BASE64.encode(b"i=0; while [ $i -lt 50 ]; do printf '%02000d\\n' $i; i=$((i+1)); done; sleep 10\n"),
            }),
            ctrl_tx.clone(),
            auth_rx.clone(),
        )
        .await;

        // Deliberately do NOT drop pty_rx frames; wait for supervisor backpressure error on ctrl_rx
        let mut retained = Vec::new();
        let bp_err = tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                tokio::select! {
                    Some(ctrl) = ctrl_rx.recv() => {
                        if ctrl["type"] == "machine.terminal.error" && ctrl["code"] == "output_backpressure" {
                            return ctrl;
                        }
                    }
                    Some(frame) = pty_rx.recv() => {
                        retained.push(frame);
                    }
                }
            }
        })
        .await
        .expect("expected output_backpressure termination when outbound frames are held");

        assert_eq!(bp_err["terminalId"], "bp-1");
        let retained_bytes: usize = retained
            .iter()
            .filter_map(|f| f.payload.get("data").and_then(|v| v.as_str()))
            .map(|s| s.len() + 96)
            .sum();
        assert!(
            retained_bytes <= 4 * 1024,
            "buffered bytes must never exceed session budget (4096), got {retained_bytes}"
        );
        drop(retained);

        // Expect exit with output_backpressure and zero leaked sessions
        let exit_msg = recv_metered_until(&mut ctrl_rx, &mut pty_rx, |m| {
            m["type"] == "machine.terminal.exit" && m["terminalId"] == "bp-1"
        })
        .await;
        assert_eq!(exit_msg["reason"], "output_backpressure");
        mgr.close_all("done").await;
        assert_eq!(mgr.active_count().await, 0);
    }

    #[test]
    fn shared_win_handles_close_only_once_after_both_waiter_and_killer_release() {
        let closed = Arc::new(StdMutex::new(Vec::<usize>::new()));

        // Case 1: Waiter drops first; killer still sees unclosed handles and closes once on drop.
        {
            let closed_c = Arc::clone(&closed);
            let (waiter, killer) = make_shared_handles(101usize, 202usize, move |h| {
                closed_c.lock().unwrap().push(h);
            });
            drop(waiter);
            assert!(
                closed.lock().unwrap().is_empty(),
                "dropping waiter must not close handles while killer is alive"
            );
            assert_eq!(killer.process, 101);
            assert_eq!(killer.job, 202);
            drop(killer);
            assert_eq!(*closed.lock().unwrap(), vec![101, 202]);
        }

        // Case 2: Killer drops first; waiter still sees unclosed handles and closes once on drop.
        closed.lock().unwrap().clear();
        {
            let closed_c = Arc::clone(&closed);
            let (waiter, killer) = make_shared_handles(303usize, 404usize, move |h| {
                closed_c.lock().unwrap().push(h);
            });
            drop(killer);
            assert!(
                closed.lock().unwrap().is_empty(),
                "dropping killer must not close handles while waiter is alive"
            );
            assert_eq!(waiter.process, 303);
            assert_eq!(waiter.job, 404);
            drop(waiter);
            assert_eq!(*closed.lock().unwrap(), vec![303, 404]);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_slot_blocks_reuse_and_close_all_timeout_preserves_tracking() {
        let mut mgr = MachineTerminalManager::new();
        mgr.set_teardown_delay(Duration::from_millis(250));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Fill all MAX_CONCURRENT_TERMINALS slots
        for i in 0..MAX_CONCURRENT_TERMINALS {
            let tid = format!("slot-{i}");
            mgr.dispatch(
                "machine.terminal.open",
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": tid,
                    "cols": 80,
                    "rows": 24,
                    "shell": "sh",
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let _ = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == tid
            })
            .await;
        }
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);

        // Request close of slot-0, wait 30ms so supervisor transitions into SessionSlot::Closing teardown delay
        mgr.dispatch(
            "machine.terminal.close",
            json!({
                "type": "machine.terminal.close",
                "terminalId": "slot-0",
                "reason": "test_delay",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(30)).await;

        // While slot-0 is still tearing down (Closing), concurrency slot MUST remain occupied
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "slot-extra",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let busy = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "slot-extra"
        })
        .await;
        assert_eq!(busy["code"], "busy");

        // close_all with a short timeout (40ms < 250ms teardown_delay) MUST preserve tracking of unfinished tasks
        let remaining = mgr
            .close_all_with_timeout("short_timeout", Duration::from_millis(40))
            .await;
        assert!(remaining > 0, "unfinished supervisors must remain tracked after timeout");
        assert_eq!(mgr.unfinished_task_count().await, remaining);
        assert!(mgr.active_count().await > 0);

        // Calling close_all again with normal deadline completes remaining teardown cleanly
        let final_remaining = mgr.close_all("final_drain").await;
        assert_eq!(final_remaining, 0);
        assert_eq!(mgr.unfinished_task_count().await, 0);
        assert_eq!(mgr.active_count().await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn inner_worker_join_timeout_retains_closing_slot_and_task_until_worker_exits() {
        #[derive(Clone)]
        struct GateSignal(Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>);
        impl GateSignal {
            fn new() -> Self {
                Self(Arc::new((
                    std::sync::Mutex::new(true),
                    std::sync::Condvar::new(),
                )))
            }
            fn wait_until_released(&self) {
                let (lock, cvar) = &*self.0;
                let mut open = lock.lock().unwrap();
                while *open {
                    open = cvar.wait(open).unwrap();
                }
            }
            fn release(&self) {
                let (lock, cvar) = &*self.0;
                if let Ok(mut open) = lock.lock() {
                    *open = false;
                    cvar.notify_all();
                }
            }
        }

        struct MockReader(GateSignal);
        impl Read for MockReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                self.0.wait_until_released();
                Ok(0)
            }
        }

        struct MockWaiter {
            signal: GateSignal,
            exit_code: i32,
        }
        impl ChildWaiter for MockWaiter {
            fn wait(&mut self) -> ExitStatusInfo {
                self.signal.wait_until_released();
                ExitStatusInfo {
                    exit_code: Some(self.exit_code),
                    signal: None,
                }
            }
        }

        struct MockKiller {
            targets: Vec<GateSignal>,
        }
        impl ChildKiller for MockKiller {
            fn kill(self: Box<Self>, resizer: &PtyResizer) {
                for target in self.targets {
                    target.release();
                }
                resizer.close_handle();
            }
        }

        let mut mgr = MachineTerminalManager::new();
        mgr.set_inner_join_timeout(Duration::from_millis(25));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        struct SignalReleaseGuard(Vec<GateSignal>);
        impl Drop for SignalReleaseGuard {
            fn drop(&mut self) {
                for sig in &self.0 {
                    sig.release();
                }
            }
        }

        // Slot 0 keeps BOTH wait_task (slot0_wait_sig) and reader_task (slot0_read_sig)
        // blocked past the 25ms inner join timeout even after kill() runs.
        let slot0_wait_sig = GateSignal::new();
        let slot0_read_sig = GateSignal::new();
        let mut cleanup_signals = vec![slot0_wait_sig.clone(), slot0_read_sig.clone()];
        let slot0_wait_clone = slot0_wait_sig.clone();
        let slot0_read_clone = slot0_read_sig.clone();

        mgr.open_with_spawner(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "slot-0",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
            Box::new(move |_, _, _, _| {
                Ok(SpawnedPty {
                    pid: None,
                    reader: Some(Box::new(MockReader(slot0_read_clone))),
                    writer: Some(Box::new(std::io::sink())),
                    waiter: Some(Box::new(MockWaiter {
                        signal: slot0_wait_clone,
                        exit_code: 42,
                    })),
                    killer: Some(Box::new(MockKiller { targets: vec![] })),
                    resizer: Arc::new(PtyResizer::noop()),
                })
            }),
        )
        .await;
        let _ = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.opened" && m["terminalId"] == "slot-0"
        })
        .await;

        // Fill remaining MAX_CONCURRENT_TERMINALS - 1 slots with mock sessions whose
        // killer releases both waiter and reader cleanly on close.
        for i in 1..MAX_CONCURRENT_TERMINALS {
            let tid = format!("slot-{i}");
            let wait_sig = GateSignal::new();
            let read_sig = GateSignal::new();
            cleanup_signals.push(wait_sig.clone());
            cleanup_signals.push(read_sig.clone());
            let killer_targets = vec![wait_sig.clone(), read_sig.clone()];
            mgr.open_with_spawner(
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": tid,
                    "cols": 80,
                    "rows": 24,
                    "shell": "sh",
                }),
                tx.clone(),
                auth_rx.clone(),
                Box::new(move |_, _, _, _| {
                    Ok(SpawnedPty {
                        pid: None,
                        reader: Some(Box::new(MockReader(read_sig))),
                        writer: Some(Box::new(std::io::sink())),
                        waiter: Some(Box::new(MockWaiter {
                            signal: wait_sig,
                            exit_code: 0,
                        })),
                        killer: Some(Box::new(MockKiller {
                            targets: killer_targets,
                        })),
                        resizer: Arc::new(PtyResizer::noop()),
                    })
                }),
            )
            .await;
            let _ = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == tid
            })
            .await;
        }
        let _signal_guard = SignalReleaseGuard(cleanup_signals);
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);

        // Request close of slot-0 and wait well past the 25ms inner join timeout.
        mgr.dispatch(
            "machine.terminal.close",
            json!({
                "type": "machine.terminal.close",
                "terminalId": "slot-0",
                "reason": "slow_workers",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(80)).await;

        // While inner wait_task and reader_task are still blocked past 25ms:
        // 1) No premature exit frame was emitted for slot-0
        // 2) Closing slot & task tracking remain occupied
        // 3) Opening an extra session still fails with "busy"
        while let Ok(msg) = rx.try_recv() {
            assert!(
                !(msg["type"] == "machine.terminal.exit" && msg["terminalId"] == "slot-0"),
                "slot-0 emitted premature exit before inner workers finished: {msg:?}"
            );
        }
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);
        assert_eq!(mgr.unfinished_task_count().await, MAX_CONCURRENT_TERMINALS);

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "slot-extra",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let busy = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "slot-extra"
        })
        .await;
        assert_eq!(busy["code"], "busy");

        // Unblock wait_task while reader_task STILL blocks -> slot-0 must STILL stay Closing!
        slot0_wait_sig.release();
        tokio::time::sleep(Duration::from_millis(50)).await;
        while let Ok(msg) = rx.try_recv() {
            assert!(
                !(msg["type"] == "machine.terminal.exit" && msg["terminalId"] == "slot-0"),
                "slot-0 emitted premature exit while reader_task was still running: {msg:?}"
            );
        }

        // Fast slots drain under close_all_with_timeout(40ms), while slot-0 remains tracked.
        let remaining = mgr
            .close_all_with_timeout("drain_fast", Duration::from_millis(40))
            .await;
        assert_eq!(remaining, 1);
        assert_eq!(mgr.unfinished_task_count().await, 1);
        assert_eq!(mgr.active_count().await, 1);

        // Unblock reader_task -> exitCode 42 from wait_task is preserved and slot/task release cleanly.
        slot0_read_sig.release();
        let exit = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.exit" && m["terminalId"] == "slot-0"
        })
        .await;
        assert_eq!(exit["exitCode"], 42);
        assert_eq!(exit["reason"], "slow_workers");

        let final_remaining = mgr.close_all("final_drain").await;
        assert_eq!(final_remaining, 0);
        assert_eq!(mgr.unfinished_task_count().await, 0);
        assert_eq!(mgr.active_count().await, 0);

        // Reopening now succeeds.
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "slot-reopened",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let reopened = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.opened" && m["terminalId"] == "slot-reopened"
        })
        .await;
        assert_eq!(reopened["terminalId"], "slot-reopened");
        let _ = mgr.close_all("cleanup").await;
    }

    #[cfg(unix)]
    #[test]
    fn unix_open_pty_pair_sets_cloexec_and_initial_winsize() {
        use std::os::fd::AsRawFd;

        let ws = libc::winsize {
            ws_row: 31,
            ws_col: 97,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let (master, slave) = platform_pty::open_pty_pair_cloexec(&ws).expect("openpty pair");
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            assert!(flags >= 0, "F_GETFD failed: {}", std::io::Error::last_os_error());
            assert_ne!(
                flags & libc::FD_CLOEXEC,
                0,
                "expected FD_CLOEXEC on pty fd {fd}"
            );
        }
        let mut actual_ws = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            libc::ioctl(
                master.as_raw_fd(),
                libc::TIOCGWINSZ as _,
                &mut actual_ws,
            )
        };
        assert_eq!(rc, 0, "TIOCGWINSZ failed: {}", std::io::Error::last_os_error());
        assert_eq!(actual_ws.ws_col, 97);
        assert_eq!(actual_ws.ws_row, 31);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_collect_session_pids_excludes_self_and_nonexistent_session() {
        assert!(platform_pty::collect_session_pids_macos(0).is_empty());
        assert!(platform_pty::collect_session_pids_macos(-1).is_empty());
        assert!(platform_pty::collect_session_pids_macos(i32::MAX).is_empty());
        let current_sid = unsafe { libc::getsid(0) };
        if current_sid > 0 {
            let pids = platform_pty::collect_session_pids_macos(current_sid);
            let self_pid = std::process::id() as libc::pid_t;
            assert!(
                !pids.contains(&self_pid),
                "session killer must never collect current process pid {self_pid}"
            );
        }
    }

    #[tokio::test]
    async fn pty_host_allows_more_than_8_sessions_while_remote_caps_at_8() {
        let remote = MachineTerminalManager::new();
        let (r_tx, mut r_rx) = mpsc::unbounded_channel();
        let (_r_auth_tx, r_auth_rx) = watch::channel(true);

        // Remote manager must still reject env/args and cap at 8.
        remote
            .dispatch(
                "machine.terminal.open",
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": "remote-env-blocked",
                    "cols": 80,
                    "rows": 24,
                    "env": { "FOO": "bar" }
                }),
                r_tx.clone(),
                r_auth_rx.clone(),
            )
            .await;
        let err = recv_until(&mut r_rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "remote-env-blocked"
        })
        .await;
        assert_eq!(err["code"], "invalid_request");

        let host = MachineTerminalManager::for_pty_host(16);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        for i in 0..12 {
            let tid = format!("host_slot_{i}");
            host.open_with_spawner(
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": tid,
                    "cols": 80,
                    "rows": 24,
                    "shell": "/bin/custom-sh",
                    "args": ["-i"],
                    "env": { "IMCODES_SESSION": tid }
                }),
                tx.clone(),
                auth_rx.clone(),
                Box::new(move |spec, _, _, _| {
                    assert_eq!(spec.executable, "/bin/custom-sh");
                    assert_eq!(spec.args, vec!["-i".to_string()]);
                    assert!(spec.env.iter().any(|(k, v)| k == "IMCODES_SESSION" && v == &format!("host_slot_{i}")));
                    let (r_tx, r_rx) = mpsc::channel::<Vec<u8>>(4);
                    let r_tx_slot = Arc::new(StdMutex::new(Some(r_tx)));
                    let killed = Arc::new(AtomicBool::new(false));
                    let killed_wait = Arc::clone(&killed);
                    let killed_kill = Arc::clone(&killed);
                    let r_tx_kill = Arc::clone(&r_tx_slot);
                    struct MockWaiter(Arc<AtomicBool>);
                    impl ChildWaiter for MockWaiter {
                        fn wait(&mut self) -> ExitStatusInfo {
                            while !self.0.load(Ordering::Acquire) {
                                std::thread::sleep(std::time::Duration::from_millis(10));
                            }
                            ExitStatusInfo::default()
                        }
                    }
                    struct MockKiller {
                        killed: Arc<AtomicBool>,
                        r_tx: Arc<StdMutex<Option<mpsc::Sender<Vec<u8>>>>>,
                    }
                    impl ChildKiller for MockKiller {
                        fn kill(self: Box<Self>, _resizer: &PtyResizer) {
                            self.killed.store(true, Ordering::Release);
                            if let Ok(mut guard) = self.r_tx.lock() {
                                let _ = guard.take();
                            }
                        }
                    }
                    struct MockReader(mpsc::Receiver<Vec<u8>>);
                    impl Read for MockReader {
                        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                            match self.0.blocking_recv() {
                                Some(data) => {
                                    let n = data.len().min(buf.len());
                                    buf[..n].copy_from_slice(&data[..n]);
                                    Ok(n)
                                }
                                None => Ok(0),
                            }
                        }
                    }
                    struct MockWriter;
                    impl Write for MockWriter {
                        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                            Ok(buf.len())
                        }
                        fn flush(&mut self) -> std::io::Result<()> {
                            Ok(())
                        }
                    }
                    Ok(SpawnedPty {
                        pid: Some(1000 + i as u32),
                        reader: Some(Box::new(MockReader(r_rx))),
                        writer: Some(Box::new(MockWriter)),
                        waiter: Some(Box::new(MockWaiter(killed_wait))),
                        killer: Some(Box::new(MockKiller {
                            killed: killed_kill,
                            r_tx: r_tx_kill,
                        })),
                        resizer: Arc::new(PtyResizer::noop()),
                    })
                }),
            )
            .await;
            let opened = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == format!("host_slot_{i}")
            })
            .await;
            assert_eq!(opened["shell"], "custom-sh");
        }
        assert_eq!(host.active_count().await, 12);
        let remaining = host.close_all("test_cleanup").await;
        assert_eq!(remaining, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_host_channel_runs_real_shell_with_env_input_output_and_exit() {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();

        let task = tokio::spawn(run_pty_host_channel(cmd_rx, out_tx, 16));

        cmd_tx
            .send(r#"{"type":"pty.ping","requestId":"p1"}"#.to_string())
            .unwrap();
        let pong = recv_until(&mut out_rx, |m| m["type"] == "pty.pong").await;
        assert_eq!(pong["requestId"], "p1");

        let open_cmd = json!({
            "type": "machine.terminal.open",
            "terminalId": "deck_test_shell_1",
            "requestId": "o1",
            "cols": 80,
            "rows": 24,
            "shell": "/bin/sh",
            "args": ["-i"],
            "env": { "IMCODES_SESSION": "deck_test_shell_1", "IMCODES_CUSTOM_TAG": "pty-host-ok" }
        });
        cmd_tx.send(open_cmd.to_string()).unwrap();

        let opened = recv_until(&mut out_rx, |m| {
            m["type"] == "machine.terminal.opened" && m["terminalId"] == "deck_test_shell_1"
        })
        .await;
        assert_eq!(opened["requestId"], "o1");

        let input_b64 = BASE64.encode(b"printf '%s:%s\\n' \"$IMCODES_SESSION\" \"$IMCODES_CUSTOM_TAG\"; exit 0\n");
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.input",
                    "terminalId": "deck_test_shell_1",
                    "data": input_b64,
                })
                .to_string(),
            )
            .unwrap();

        let mut collected = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let msg = tokio::time::timeout_at(deadline, out_rx.recv())
                .await
                .expect("timed out waiting for shell output/exit")
                .expect("outbound channel closed");
            if msg["type"] == "machine.terminal.output" && msg["terminalId"] == "deck_test_shell_1" {
                let raw = BASE64
                    .decode(msg["data"].as_str().unwrap())
                    .unwrap();
                collected.extend_from_slice(&raw);
            } else if msg["type"] == "machine.terminal.exit" && msg["terminalId"] == "deck_test_shell_1" {
                assert_eq!(msg["exitCode"], 0);
                break;
            }
        }
        let text = String::from_utf8_lossy(&collected);
        assert!(
            text.contains("deck_test_shell_1:pty-host-ok"),
            "expected env vars echoed in output, got: {text:?}"
        );

        drop(cmd_tx);
        task.await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_host_metered_backpressure_bounds_slow_consumer_while_keeping_other_session_controllable() {
        let manager = MachineTerminalManager::with_pty_host_limits(
            16,
            2048,
            4096,
            Duration::from_millis(250),
        );
        let (cmd_tx, cmd_rx) = mpsc::channel(PTY_HOST_CMD_QUEUE_CAPACITY);
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
        let buffered = Arc::new(AtomicUsize::new(0));

        let host_task = tokio::spawn(run_pty_host_metered_channel(
            manager.clone(),
            cmd_rx,
            frame_tx,
            Arc::clone(&buffered),
        ));

        // Open flood session A and idle control session B
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": "flood-a",
                    "requestId": "oa",
                    "cols": 80,
                    "rows": 24,
                    "shell": "/bin/sh",
                    "args": ["-i"],
                })
                .to_string(),
            )
            .await
            .unwrap();
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": "ctrl-b",
                    "requestId": "ob",
                    "cols": 80,
                    "rows": 24,
                    "shell": "/bin/sh",
                    "args": ["-i"],
                })
                .to_string(),
            )
            .await
            .unwrap();

        let mut opened_a = false;
        let mut opened_b = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !(opened_a && opened_b) {
            let frame = tokio::time::timeout_at(deadline, frame_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if frame.payload["type"] == "machine.terminal.opened" {
                if frame.payload["terminalId"] == "flood-a" {
                    opened_a = true;
                } else if frame.payload["terminalId"] == "ctrl-b" {
                    opened_b = true;
                }
            }
        }

        // Trigger a sustained burst in flood-a without draining frame_rx quickly
        let cmd = "i=0; while [ $i -lt 500 ]; do printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\\n'; i=$((i+1)); done\n";
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.input",
                    "terminalId": "flood-a",
                    "data": BASE64.encode(cmd.as_bytes()),
                })
                .to_string(),
            )
            .await
            .unwrap();

        // Pause draining briefly (> backpressure wait timeout) while permits remain held!
        tokio::time::sleep(Duration::from_millis(400)).await;

        // Session B can still be resized and closed cleanly even while flood-a hits backpressure
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.resize",
                    "terminalId": "ctrl-b",
                    "cols": 100,
                    "rows": 30,
                })
                .to_string(),
            )
            .await
            .unwrap();
        cmd_tx
            .send(
                json!({
                    "type": "machine.terminal.close",
                    "terminalId": "ctrl-b",
                    "reason": "ctrl_close",
                })
                .to_string(),
            )
            .await
            .unwrap();

        let mut saw_a_backpressure = false;
        let mut saw_b_exit = false;
        let mut buffered_bytes_for_a = 0usize;
        let mut retained_a_frames = Vec::new();
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !(saw_a_backpressure && saw_b_exit) {
            let frame = tokio::time::timeout_at(drain_deadline, frame_rx.recv())
                .await
                .expect("timed out waiting for backpressure error and ctrl-b exit")
                .expect("frame_rx closed");
            if frame.payload["type"] == "machine.terminal.output" && frame.payload["terminalId"] == "flood-a" {
                let raw = BASE64
                    .decode(
                        frame.payload["data"]
                            .as_str()
                            .expect("flood-a output data must be a base64 string"),
                    )
                    .expect("flood-a output data must be valid base64");
                buffered_bytes_for_a += raw.len();
                retained_a_frames.push(frame);
            } else if frame.payload["type"] == "machine.terminal.error"
                && frame.payload["terminalId"] == "flood-a"
                && frame.payload["code"] == "output_backpressure"
            {
                saw_a_backpressure = true;
            } else if frame.payload["type"] == "machine.terminal.exit"
                && frame.payload["terminalId"] == "ctrl-b"
            {
                saw_b_exit = true;
            }
        }
        drop(retained_a_frames);
        assert!(saw_a_backpressure);
        assert!(saw_b_exit);
        // Output for flood-a was bounded by session_limit (2048 bytes) instead of queuing all 500 lines
        // (may be 0 if a single read chunk > 2048 bytes hits the limit immediately).
        assert!(
            buffered_bytes_for_a <= 2048,
            "expected bounded output bytes <= 2048, got {buffered_bytes_for_a}"
        );

        drop(cmd_tx);
        host_task.await.unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bound_user_privilege_drop_gate_and_shell_resolution_work() {
        let current = current_unix_user_info();
        assert_eq!(resolve_bound_user_for_spawn_with(false, None).unwrap(), None);
        if !current.username.is_empty() && current.uid != 0 {
            assert_eq!(
                resolve_bound_user_for_spawn_with(false, Some(&current.username)).unwrap(),
                None
            );
        }
        if unsafe { libc::geteuid() } != 0 {
            for mismatched in ["", "   ", "root", "imcodes_nonexistent_bound_user_999999"] {
                let err = resolve_bound_user_for_spawn_with(false, Some(mismatched)).unwrap_err();
                assert_eq!(err.0, "spawn_failed", "expected spawn_failed for {mismatched:?}");
            }
        }
        assert_eq!(resolve_bound_user_for_spawn_with(true, None).unwrap(), None);
        assert_eq!(
            resolve_bound_user_for_spawn_with(true, Some("root")).unwrap(),
            None
        );

        // Explicit invalid/empty/nonexistent/uid-0 boundUser on root MUST fail closed with spawn_failed.
        for bad in [
            "",
            "   ",
            " ai",
            "ai ",
            "bad/user",
            "user:0",
            "user\0x",
            "imcodes_nonexistent_bound_user_999999",
        ] {
            let err = resolve_bound_user_for_spawn_with(true, Some(bad)).unwrap_err();
            assert_eq!(err.0, "spawn_failed", "expected spawn_failed for {bad:?}");
        }
        assert_eq!(
            validate_non_root_target_uid("toor", 0).unwrap_err().0,
            "spawn_failed"
        );

        // with_bound_user preserves explicit Some("") instead of erasing it to None.
        assert_eq!(
            MachineTerminalManager::with_bound_user(Some(String::new())).bound_user,
            Some(String::new())
        );

        // Resolve shell & HOME/cwd handling across accessible, inaccessible, and missing home cases.
        let fake_target = UnixTargetUser {
            username: "ai".to_string(),
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000, 27],
            home_dir: "/home/ai".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let resolved_default = resolve_shell_spec_for_user("default", Some(&fake_target)).unwrap();
        assert_eq!(resolved_default.executable, "/bin/sh");
        assert_eq!(resolved_default.target_user.as_ref(), Some(&fake_target));

        let fake_missing_shell = UnixTargetUser {
            username: "ai".to_string(),
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000],
            home_dir: "/home/ai".to_string(),
            login_shell: "/nonexistent/custom/shell_xyz".to_string(),
        };
        let resolved_fallback =
            resolve_shell_spec_for_user("default", Some(&fake_missing_shell)).unwrap();
        assert!(
            matches!(
                resolved_fallback.executable.as_str(),
                "/bin/bash" | "/bin/zsh" | "/bin/sh" | "sh"
            ),
            "expected standard fallback shell, got {}",
            resolved_fallback.executable
        );
        assert_eq!(
            resolved_fallback.target_user.as_ref(),
            Some(&fake_missing_shell)
        );

        // Use the actual current process UID/GID and private temp dir so the fixture
        // never assumes UID 1000 or public /tmp permissions (e.g. 0700 private TMPDIR).
        use std::os::unix::fs::PermissionsExt;
        let current_uid = unsafe { libc::geteuid() };
        let current_gid = unsafe { libc::getegid() };
        let (fixture_uid, fixture_gid, base_tmp) = if current_uid == 0 {
            let root_tmp = std::path::PathBuf::from(format!(
                "/tmp/imcodes-bound-user-home-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root_tmp);
            std::fs::create_dir_all(&root_tmp).unwrap();
            std::fs::set_permissions(&root_tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
            (1000 as libc::uid_t, 1000 as libc::gid_t, root_tmp)
        } else {
            let user_tmp = std::env::temp_dir().join(format!(
                "imcodes-bound-user-home-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&user_tmp);
            std::fs::create_dir_all(&user_tmp).unwrap();
            (current_uid, current_gid, user_tmp)
        };
        let ok_home = base_tmp.join("ok-home");
        let blocked_home = base_tmp.join("blocked-home");
        std::fs::create_dir_all(&ok_home).unwrap();
        std::fs::create_dir_all(&blocked_home).unwrap();
        std::fs::set_permissions(&ok_home, std::fs::Permissions::from_mode(0o700)).unwrap();
        if current_uid == 0 {
            let c_ok = std::ffi::CString::new(ok_home.to_string_lossy().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::chown(c_ok.as_ptr(), fixture_uid, fixture_gid) }, 0);
        }
        std::fs::set_permissions(&blocked_home, std::fs::Permissions::from_mode(0o000)).unwrap();

        let ok_home_str = ok_home.to_string_lossy().into_owned();
        let blocked_home_str = blocked_home.to_string_lossy().into_owned();

        // Accessible private user home succeeds and preserves user's own HOME/cwd.
        assert_eq!(
            resolve_user_home_dir(&ok_home_str, fixture_uid, fixture_gid, &[fixture_gid]).unwrap(),
            ok_home_str
        );
        // Another non-root UID cannot enter 0700 ok_home.
        assert_eq!(
            resolve_user_home_dir(&ok_home_str, fixture_uid + 1, fixture_gid + 1, &[])
                .unwrap_err()
                .0,
            "spawn_failed"
        );
        // Missing, empty, or inaccessible home MUST fail closed (never use shared /tmp as HOME).
        for bad_home in ["/nonexistent_imcodes_home_xyz", "", "   ", &blocked_home_str] {
            let err = resolve_user_home_dir(bad_home, fixture_uid, fixture_gid, &[fixture_gid])
                .unwrap_err();
            assert_eq!(err.0, "spawn_failed", "expected spawn_failed for {bad_home:?}");
        }

        let target_with_home = UnixTargetUser {
            username: "ai".to_string(),
            uid: fixture_uid,
            gid: fixture_gid,
            supplementary_gids: vec![fixture_gid],
            home_dir: ok_home_str.clone(),
            login_shell: "/bin/bash".to_string(),
        };
        assert_eq!(
            resolve_target_user_cwd(None, &target_with_home).unwrap(),
            ok_home_str
        );
        assert_eq!(
            resolve_target_user_cwd(Some("/tmp".to_string()), &target_with_home).unwrap(),
            "/tmp"
        );
        assert_eq!(
            build_target_user_env(&target_with_home, "/bin/bash"),
            [
                ("HOME", ok_home_str.as_str()),
                ("USER", "ai"),
                ("LOGNAME", "ai"),
                ("SHELL", "/bin/bash"),
            ]
        );
        let _ = std::fs::set_permissions(&blocked_home, std::fs::Permissions::from_mode(0o755));
        let _ = std::fs::remove_dir_all(&base_tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_bound_user_for_spawn_with_non_root_keeps_default_target_and_pty_host_unaffected() {
        let host = MachineTerminalManager::for_pty_host(8);
        assert_eq!(host.bound_user, None);

        // When running as non-root: matching bound_user succeeds as same uid; nonexistent fails closed.
        if unsafe { libc::geteuid() } != 0 {
            let current = current_unix_user_info();
            let same_mgr = MachineTerminalManager::with_bound_user(Some(current.username.clone()));
            let (tx, mut rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);
            same_mgr
                .open_with_spawner(
                    json!({
                        "type": "machine.terminal.open",
                        "terminalId": "non-root-same-bound",
                        "cols": 80,
                        "rows": 24,
                        "shell": "sh",
                    }),
                    tx.clone(),
                    auth_rx.clone(),
                    Box::new(|spec, _, _, _| {
                        assert_eq!(spec.target_user, None);
                        let (r_tx, r_rx) = mpsc::channel::<Vec<u8>>(1);
                        drop(r_tx);
                        struct ImmediateReader(mpsc::Receiver<Vec<u8>>);
                        impl std::io::Read for ImmediateReader {
                            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                                match self.0.blocking_recv() {
                                    Some(_) => Ok(0),
                                    None => Ok(0),
                                }
                            }
                        }
                        struct ImmediateWaiter;
                        impl ChildWaiter for ImmediateWaiter {
                            fn wait(&mut self) -> ExitStatusInfo {
                                ExitStatusInfo {
                                    exit_code: Some(0),
                                    signal: None,
                                }
                            }
                        }
                        struct NoopKiller;
                        impl ChildKiller for NoopKiller {
                            fn kill(self: Box<Self>, _resizer: &PtyResizer) {}
                        }
                        Ok(SpawnedPty {
                            pid: None,
                            reader: Some(Box::new(ImmediateReader(r_rx))),
                            writer: Some(Box::new(std::io::sink())),
                            waiter: Some(Box::new(ImmediateWaiter)),
                            killer: Some(Box::new(NoopKiller)),
                            resizer: Arc::new(PtyResizer::noop()),
                        })
                    }),
                )
                .await;
            let opened = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == "non-root-same-bound"
            })
            .await;
            assert_eq!(opened["type"], "machine.terminal.opened");

            let bad_mgr = MachineTerminalManager::with_bound_user(Some(
                "imcodes_nonexistent_bound_user_999999".to_string(),
            ));
            let spawner_called = Arc::new(AtomicBool::new(false));
            let spawner_called_ref = Arc::clone(&spawner_called);
            bad_mgr
                .open_with_spawner(
                    json!({
                        "type": "machine.terminal.open",
                        "terminalId": "non-root-bad-bound",
                        "cols": 80,
                        "rows": 24,
                        "shell": "sh",
                    }),
                    tx,
                    auth_rx,
                    Box::new(move |_, _, _, _| {
                        spawner_called_ref.store(true, Ordering::SeqCst);
                        Err(("spawn_failed", "must not spawn".to_string()))
                    }),
                )
                .await;
            let err = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.error" && m["terminalId"] == "non-root-bad-bound"
            })
            .await;
            assert_eq!(err["code"], "spawn_failed");
            assert!(!spawner_called.load(Ordering::SeqCst));
        }
    }

    #[cfg(unix)]
    #[test]
    fn shell_spec_uses_login_and_interactive_flags_and_prefers_effective_user_shell() {
        let target = UnixTargetUser {
            username: "k".to_string(),
            uid: 501,
            gid: 20,
            supplementary_gids: vec![20],
            home_dir: "/Users/k".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let default_spec = resolve_shell_spec_for_user("default", Some(&target)).unwrap();
        assert_eq!(default_spec.args, vec!["-l", "-i"]);
        for hint in ["bash", "sh", "zsh"] {
            let spec = resolve_shell_spec_for_user(hint, Some(&target)).unwrap();
            assert_eq!(spec.args, vec!["-l", "-i"], "expected -l -i for {hint}");
        }
        let pwsh = resolve_shell_spec_for_user("powershell", Some(&target)).unwrap();
        assert_eq!(pwsh.args, vec!["-NoLogo"]);
        assert_eq!(interactive_login_args_for_shell("tcsh"), vec!["-l"]);

        // Root effective user with pw_shell=/bin/sh (or custom valid shell) never leaves args non-login
        // when no first-login wizard hook is active.
        let eff_root = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let root_spec = resolve_shell_spec_for_user_with_wizard_paths(
            "default",
            None,
            Some(&eff_root),
            None,
            None,
        )
        .unwrap();
        assert!(root_spec.args.contains(&"-l".to_string()));
        assert!(root_spec.args.contains(&"-i".to_string()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn simulated_root_open_fails_closed_for_invalid_or_missing_user_and_resolves_valid_bound_user() {
        // 1. Explicit invalid/empty/nonexistent boundUser as root must fail closed with spawn_failed.
        for bad_user in [
            "",
            "   ",
            "bad/user",
            "imcodes_nonexistent_bound_user_999999",
        ] {
            let mut missing_mgr =
                MachineTerminalManager::with_bound_user(Some(bad_user.to_string()));
            missing_mgr.simulate_root = true;
            let (tx, mut rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);
            let spawner_called = Arc::new(AtomicBool::new(false));
            let spawner_called_ref = Arc::clone(&spawner_called);
            let tid = format!("bad-user-{}", bad_user.len());
            missing_mgr
                .open_with_spawner(
                    json!({
                        "type": "machine.terminal.open",
                        "terminalId": tid,
                        "cols": 80,
                        "rows": 24,
                    }),
                    tx,
                    auth_rx,
                    Box::new(move |_, _, _, _| {
                        spawner_called_ref.store(true, Ordering::SeqCst);
                        Err(("spawn_failed", "should never be called".to_string()))
                    }),
                )
                .await;
            let err = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.error" && m["terminalId"] == tid
            })
            .await;
            assert_eq!(err["code"], "spawn_failed", "failed for {bad_user:?}");
            assert!(!spawner_called.load(Ordering::SeqCst));
        }

        // 2. Valid non-root user resolved via getpwnam_r + getgrouplist sets target_user, groups, and cwd.
        let current_euid = unsafe { libc::geteuid() };
        let pw_ptr = unsafe { libc::getpwuid(current_euid) };
        if !pw_ptr.is_null() {
            let username = unsafe { std::ffi::CStr::from_ptr((*pw_ptr).pw_name) }
                .to_str()
                .unwrap()
                .to_string();
            if username != "root" {
                let mut valid_mgr = MachineTerminalManager::with_bound_user(Some(username.clone()));
                valid_mgr.simulate_root = true;
                let (tx, mut rx) = mpsc::unbounded_channel();
                let (_auth_tx, auth_rx) = watch::channel(true);
                match lookup_unix_user(&username) {
                    Ok(expected) => {
                        assert!(
                            expected.supplementary_gids.contains(&expected.gid),
                            "supplementary_gids must include primary gid"
                        );
                        let expected_clone = expected.clone();
                        valid_mgr
                            .open_with_spawner(
                                json!({
                                    "type": "machine.terminal.open",
                                    "terminalId": "valid-user-term",
                                    "cols": 80,
                                    "rows": 24,
                                }),
                                tx,
                                auth_rx,
                                Box::new(move |spec, cwd, _, _| {
                                    assert_eq!(spec.target_user.as_ref(), Some(&expected_clone));
                                    assert_eq!(cwd, Some(expected_clone.home_dir.as_str()));
                                    let (r_tx, r_rx) = mpsc::channel::<Vec<u8>>(1);
                                    drop(r_tx);
                                    struct ImmediateReader(mpsc::Receiver<Vec<u8>>);
                                    impl std::io::Read for ImmediateReader {
                                        fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                                            match self.0.blocking_recv() {
                                                Some(_) => Ok(0),
                                                None => Ok(0),
                                            }
                                        }
                                    }
                                    struct ImmediateWaiter;
                                    impl ChildWaiter for ImmediateWaiter {
                                        fn wait(&mut self) -> ExitStatusInfo {
                                            ExitStatusInfo {
                                                exit_code: Some(0),
                                                signal: None,
                                            }
                                        }
                                    }
                                    struct NoopKiller;
                                    impl ChildKiller for NoopKiller {
                                        fn kill(self: Box<Self>, _resizer: &PtyResizer) {}
                                    }
                                    Ok(SpawnedPty {
                                        pid: None,
                                        reader: Some(Box::new(ImmediateReader(r_rx))),
                                        writer: Some(Box::new(std::io::sink())),
                                        waiter: Some(Box::new(ImmediateWaiter)),
                                        killer: Some(Box::new(NoopKiller)),
                                        resizer: Arc::new(PtyResizer::noop()),
                                    })
                                }),
                            )
                            .await;
                        let opened = recv_until(&mut rx, |m| {
                            m["type"] == "machine.terminal.opened"
                                && m["terminalId"] == "valid-user-term"
                        })
                        .await;
                        assert_eq!(opened["type"], "machine.terminal.opened");
                    }
                    Err((code, _)) => {
                        assert_eq!(code, "spawn_failed");
                        valid_mgr
                            .open_with_spawner(
                                json!({
                                    "type": "machine.terminal.open",
                                    "terminalId": "missing-home-user-term",
                                    "cols": 80,
                                    "rows": 24,
                                }),
                                tx,
                                auth_rx,
                                Box::new(|_, _, _, _| {
                                    Err(("spawn_failed", "should not spawn without valid home".into()))
                                }),
                            )
                            .await;
                        let err = recv_until(&mut rx, |m| {
                            m["type"] == "machine.terminal.error"
                                && m["terminalId"] == "missing-home-user-term"
                        })
                        .await;
                        assert_eq!(err["code"], "spawn_failed");
                    }
                }
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_pty_post_exec_chdir_and_privileged_bound_user_spawn_work() {
        use std::os::unix::fs::PermissionsExt;

        let base_tmp = std::env::temp_dir().join(format!(
            "imcodes-pty-cwd-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base_tmp);
        let ok_dir = base_tmp.join("ok");
        let denied_dir = base_tmp.join("denied");
        std::fs::create_dir_all(&ok_dir).unwrap();
        std::fs::create_dir_all(&denied_dir).unwrap();
        std::fs::set_permissions(&base_tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&ok_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&denied_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

        let shell = ShellSpec {
            executable: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "pwd".to_string()],
            label: "sh".to_string(),
            env: Vec::new(),
            target_user: None,
        };

        // Accessible cwd succeeds through pre_exec chdir.
        let mut spawned =
            platform_pty::spawn_inner(&shell, ok_dir.to_str(), 80, 24, true).unwrap();
        let mut reader = spawned.reader.take().unwrap();
        let mut waiter = spawned.waiter.take().unwrap();
        let out = tokio::task::spawn_blocking(move || {
            let mut buf = Vec::new();
            let _ = reader.read_to_end(&mut buf);
            let exit = waiter.wait();
            (String::from_utf8_lossy(&buf).into_owned(), exit)
        })
        .await
        .unwrap();
        assert_eq!(out.1.exit_code, Some(0));
        let canonical_ok = std::fs::canonicalize(&ok_dir).unwrap();
        assert!(
            out.0.contains(&canonical_ok.to_string_lossy().into_owned())
                || out.0.contains(&ok_dir.to_string_lossy().into_owned()),
            "expected pwd output containing ok_dir, got {:?}",
            out.0
        );

        // Inaccessible dir must fail closed inside pre_exec chdir on non-root processes.
        if unsafe { libc::geteuid() } != 0 {
            let err = platform_pty::spawn_inner(&shell, denied_dir.to_str(), 80, 24, true);
            assert!(err.is_err());
            assert_eq!(err.err().unwrap().0, "spawn_failed");
        } else {
            // If running in a privileged root test container, verify real root -> bound_user drop
            // (and verify a user with missing home like `nobody` -> /nonexistent fails closed).
            if let Err((code, _)) = lookup_unix_user("nobody") {
                assert_eq!(code, "spawn_failed");
            }
            let candidate = ["daemon", "bin", "sys", "www-data", "games"]
                .into_iter()
                .find_map(|u| lookup_unix_user(u).ok());
            if let Some(target) = candidate {
                let err = platform_pty::spawn(
                    &ShellSpec {
                        executable: "/bin/sh".to_string(),
                        args: vec!["-c".to_string(), "id".to_string()],
                        label: "sh".to_string(),
                        env: Vec::new(),
                        target_user: Some(target.clone()),
                    },
                    denied_dir.to_str(),
                    80,
                    24,
                );
                // 0o000 directory fails chdir after dropping to non-root uid.
                assert!(err.is_err());
                assert_eq!(err.err().unwrap().0, "spawn_failed");

                let mgr = MachineTerminalManager::with_bound_user(Some(target.username.clone()));
                let (tx, mut rx) = mpsc::unbounded_channel();
                let (_auth_tx, auth_rx) = watch::channel(true);
                mgr.dispatch(
                    "machine.terminal.open",
                    json!({
                        "type": "machine.terminal.open",
                        "terminalId": "priv-drop-e2e",
                        "cols": 80,
                        "rows": 24,
                        "shell": "sh",
                    }),
                    tx.clone(),
                    auth_rx.clone(),
                )
                .await;
                let opened = recv_until(&mut rx, |m| {
                    m["type"] == "machine.terminal.opened" && m["terminalId"] == "priv-drop-e2e"
                })
                .await;
                assert_eq!(opened["type"], "machine.terminal.opened");

                let cmd_str = "id -u; id -g; id -G; (stat -c '%u:%g' \"$(tty)\" 2>/dev/null || stat -f '%u:%g' \"$(tty)\"); printf '%s|%s\\n' \"$HOME\" \"$USER\"; exit 0\n";
                let encoded = BASE64.encode(cmd_str.as_bytes());
                mgr.dispatch(
                    "machine.terminal.input",
                    json!({
                        "type": "machine.terminal.input",
                        "terminalId": "priv-drop-e2e",
                        "data": encoded,
                    }),
                    tx.clone(),
                    auth_rx.clone(),
                )
                .await;

                let mut collected = String::new();
                let mut exit_code = None;
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                while exit_code.is_none() {
                    let msg = tokio::time::timeout_at(deadline, rx.recv())
                        .await
                        .expect("timed out waiting for priv-drop PTY exit")
                        .expect("rx closed");
                    if msg["type"] == "machine.terminal.output"
                        && msg["terminalId"] == "priv-drop-e2e"
                    {
                        if let Some(d) = msg["data"].as_str() {
                            if let Ok(raw) = BASE64.decode(d) {
                                collected.push_str(&String::from_utf8_lossy(&raw));
                            }
                        }
                    } else if msg["type"] == "machine.terminal.exit"
                        && msg["terminalId"] == "priv-drop-e2e"
                    {
                        exit_code = msg["exitCode"].as_i64();
                    }
                }
                assert_eq!(exit_code, Some(0), "output: {collected}");
                assert!(collected.contains(&format!("{}", target.uid)), "output: {collected}");
                assert!(collected.contains(&format!("{}:{}", target.uid, target.gid)), "output: {collected}");
                assert!(
                    collected.contains(&format!("{}|{}", target.home_dir, target.username)),
                    "output: {collected}"
                );
            }
        }

        let _ = std::fs::set_permissions(&denied_dir, std::fs::Permissions::from_mode(0o755));
        let _ = std::fs::remove_dir_all(&base_tmp);
    }

    // The fixtures exercise the real platform PTY, not a substitute spawner.
    fn resumable_shell() -> &'static str {
        if cfg!(windows) {
            "powershell"
        } else {
            "sh"
        }
    }

    fn resumable_command(unix: &str, windows: &str) -> String {
        if cfg!(windows) {
            format!("{windows}\r")
        } else {
            format!("{unix}\n")
        }
    }

    async fn recv_resumable_opened(
        ctrl_rx: &mut mpsc::UnboundedReceiver<Value>,
        pty_rx: &mut mpsc::UnboundedReceiver<MeteredTerminalFrame>,
        terminal_id: &str,
        request_id: &str,
    ) -> Value {
        let reply = recv_metered_until(ctrl_rx, pty_rx, |m| {
            m["terminalId"] == terminal_id
                && m["requestId"] == request_id
                && (m["type"] == "machine.terminal.opened" || m["type"] == "machine.terminal.error")
        })
        .await;
        assert_eq!(reply["type"], "machine.terminal.opened", "terminal open failed: {reply}");
        reply
    }

    fn resumable_io_timeout() -> Duration {
        if cfg!(windows) {
            Duration::from_secs(20)
        } else if cfg!(target_os = "macos") {
            Duration::from_secs(10)
        } else {
            Duration::from_secs(3)
        }
    }

    fn resumable_ready_timeout() -> Duration {
        if cfg!(any(windows, target_os = "macos")) {
            Duration::from_secs(15)
        } else {
            Duration::from_secs(5)
        }
    }

    // Wait until the spawned shell finishes booting (including PowerShell CLR/PSReadLine
    // cold startup on Windows ConPTY) and actually evaluates stdin before detaching or
    // starting timed commands.
    async fn wait_resumable_shell_ready(
        mgr: &MachineTerminalManager,
        terminal_id: &str,
        ctrl_tx: &mpsc::UnboundedSender<Value>,
        pty_rx: &mut mpsc::UnboundedReceiver<MeteredTerminalFrame>,
        auth_rx: &watch::Receiver<bool>,
    ) -> u64 {
        let ready_prefix = "__SHELL_READY_";
        let ready_suffix = "OK__";
        let ready_marker = format!("{ready_prefix}{ready_suffix}");
        let probe = resumable_command(
            &format!("printf '%s%s\\n' '{ready_prefix}' '{ready_suffix}'"),
            &format!("[Console]::WriteLine(('{ready_prefix}' + '{ready_suffix}'))"),
        );

        let mut max_seq = 0u64;
        let mut live_text = String::new();
        let deadline = tokio::time::Instant::now() + resumable_ready_timeout();

        if cfg!(windows) {
            // Wait for PowerShell's initial prompt ("PS ") so stdin is not discarded
            // while PSReadLine / ConPTY initializes its console input mode.
            let prompt_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
            while !live_text.contains("PS ") && tokio::time::Instant::now() < prompt_deadline {
                let rem = prompt_deadline.saturating_duration_since(tokio::time::Instant::now());
                match tokio::time::timeout(rem, pty_rx.recv()).await {
                    Ok(Some(item)) => {
                        let frame = item.payload;
                        if frame["type"] == "machine.terminal.output" {
                            if let Some(s) = frame["seq"].as_u64() {
                                max_seq = max_seq.max(s);
                            }
                            if let Some(data) = frame["data"].as_str() {
                                live_text.push_str(&String::from_utf8_lossy(
                                    &BASE64.decode(data).unwrap(),
                                ));
                            }
                        }
                    }
                    Ok(None) => panic!("pty_rx closed before {terminal_id} shell became ready"),
                    Err(_) => break,
                }
            }
        }

        loop {
            mgr.dispatch(
                "machine.terminal.input",
                json!({
                    "type": "machine.terminal.input",
                    "terminalId": terminal_id,
                    "data": BASE64.encode(probe.as_bytes()),
                }),
                ctrl_tx.clone(),
                auth_rx.clone(),
            )
            .await;

            let probe_deadline =
                (tokio::time::Instant::now() + Duration::from_secs(3)).min(deadline);
            while !live_text.contains(&ready_marker) {
                let rem = probe_deadline.saturating_duration_since(tokio::time::Instant::now());
                if rem.is_zero() {
                    break;
                }
                match tokio::time::timeout(rem, pty_rx.recv()).await {
                    Ok(Some(item)) => {
                        let frame = item.payload;
                        if frame["type"] == "machine.terminal.output" {
                            if let Some(s) = frame["seq"].as_u64() {
                                max_seq = max_seq.max(s);
                            }
                            if let Some(data) = frame["data"].as_str() {
                                live_text.push_str(&String::from_utf8_lossy(
                                    &BASE64.decode(data).unwrap(),
                                ));
                            }
                        }
                    }
                    Ok(None) => {
                        panic!("pty_rx closed while waiting for {terminal_id} ready marker")
                    }
                    Err(_) => break,
                }
            }

            if live_text.contains(&ready_marker) {
                return max_seq;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!(
                    "timed out waiting for shell readiness on {terminal_id}; output={live_text:?}"
                );
            }
        }
    }

    // Wait for actual detached output (never a command echo) instead of assuming
    // how quickly a platform shell and its PTY render a command.
    async fn wait_detached_output(
        mgr: &MachineTerminalManager,
        terminal_id: &str,
        marker: &str,
        tui: bool,
    ) {
        let handle = match mgr.sessions.lock().await.get(terminal_id).cloned() {
            Some(SessionSlot::Active(handle)) => handle,
            _ => panic!("expected active resumable session {terminal_id}"),
        };
        tokio::time::timeout(resumable_io_timeout(), async {
            loop {
                {
                    let state = handle.state.lock().unwrap();
                    let ready = if tui {
                        // The old ConPTY in Server 2022 projects console buffer
                        // changes onto the visible stream rather than exposing
                        // every alternate-buffer transition. Verify the actual
                        // TUI cell coordinates, not an unobservable mode bit.
                        state.replay_trimmed
                            && state.screen.visible_line_text(3)
                                .starts_with(&format!("       {marker}"))
                            && (cfg!(windows) || state.screen.is_alternate_screen())
                    } else {
                        let bytes: Vec<u8> = state.replay_chunks.iter()
                            .flat_map(|chunk| chunk.raw.iter().copied())
                            .collect();
                        String::from_utf8_lossy(&bytes).contains(marker)
                    };
                    if ready {
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap_or_else(|_| {
            let state = handle.state.lock().unwrap();
            panic!(
                "expected detached output {marker} for {terminal_id}; replay_trimmed={}, alternate={}, row4={:?}",
                state.replay_trimmed,
                state.screen.is_alternate_screen(),
                state.screen.visible_line_text(3),
            );
        });
    }

    // Keep each single snapshot chunk (up to SNAPSHOT_CHUNK_RAW_BYTES base64 + 96 byte charge)
    // deliverable at zero congestion across Unix/macOS/Windows shells, while saturating
    // total_limit below to exercise the real backpressure failure rather than an oversized frame.
    fn resumable_pressure_limits() -> (usize, usize) {
        (32 * 1024, 64 * 1024)
    }

    async fn recv_resumable_snapshot(
        ctrl_rx: &mut mpsc::UnboundedReceiver<Value>,
        pty_rx: &mut mpsc::UnboundedReceiver<MeteredTerminalFrame>,
        terminal_id: &str,
        snapshot_seq: u64,
    ) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut index = 0;
        let mut total = None;
        // Keep the existing five-second receive deadline for the entire snapshot.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = recv_metered_until(ctrl_rx, pty_rx, |m| {
                    m["terminalId"] == terminal_id
                        && (m["type"] == "machine.terminal.snapshot"
                            || m["type"] == "machine.terminal.error")
                }).await;
                assert_eq!(frame["type"], "machine.terminal.snapshot", "snapshot failed: {frame}");
                assert_eq!(frame["seq"], snapshot_seq);
                assert_eq!(frame["chunkIndex"], index);
                let frame_total = frame["totalChunks"].as_u64().unwrap();
                assert!(frame_total > 0 && frame_total <= MAX_SNAPSHOT_CHUNKS as u64);
                assert_eq!(*total.get_or_insert(frame_total), frame_total);
                bytes.extend(BASE64.decode(frame["data"].as_str().unwrap()).unwrap());
                index += 1;
                if index == frame_total {
                    break;
                }
            }
        }).await.expect("expected complete terminal snapshot");
        bytes
    }

    // A resumable PTY intentionally outlives its transport. If a test assertion
    // fails, explicitly close the session before dropping the test runtime.
    // Otherwise the persistent reader/waiter can mask the original panic by
    // preventing tokio from shutting down its blocking pool.
    fn run_resumable_case(
        mgr: &MachineTerminalManager,
        case: impl std::future::Future<Output = ()>,
    ) {
        use futures_util::FutureExt;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (result, remaining) = runtime.block_on(async {
            let result = std::panic::AssertUnwindSafe(case).catch_unwind().await;
            let remaining = mgr.close_all("test_done").await;
            (result, remaining)
        });
        if result.is_err() || remaining != 0 {
            // Failure remains a failure; bound shutdown if a native PTY worker
            // is itself stuck so CI can report the original assertion.
            runtime.shutdown_timeout(Duration::from_secs(2));
        } else {
            drop(runtime);
        }
        if let Err(payload) = result {
            std::panic::resume_unwind(payload);
        }
        assert_eq!(remaining, 0, "test must release all PTY tasks");
    }

    #[test]
    fn resumable_pty_survives_detach_double_disconnect_and_recovers_delta_tui_and_tombstone() {
        let mgr = MachineTerminalManager::with_replay_limits(
            64 * 1024,
            128 * 1024,
            Duration::from_secs(2),
            16 * 1024,
            32 * 1024,
        );
        run_resumable_case(&mgr, resumable_pty_survives_detach_double_disconnect_and_recovers_delta_tui_and_tombstone_case(&mgr));
    }

    async fn resumable_pty_survives_detach_double_disconnect_and_recovers_delta_tui_and_tombstone_case(mgr: &MachineTerminalManager) {
        let (ctrl1_tx, mut ctrl1_rx) = mpsc::unbounded_channel();
        let (pty1_tx, mut pty1_rx) = mpsc::unbounded_channel();
        let ws_buf1 = Arc::new(AtomicUsize::new(0));
        let (_auth1_tx, auth1_rx) = watch::channel(true);
        mgr.on_ws_authenticated(ctrl1_tx.clone(), pty1_tx.clone(), ws_buf1, auth1_rx.clone())
            .await;

        let tmp_cwd = std::env::temp_dir().join(format!("imcodes reattach cwd {}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_cwd).unwrap();
        let tmp_cwd_canon = std::fs::canonicalize(&tmp_cwd).unwrap();
        let canonical_text = tmp_cwd_canon.to_string_lossy();
        // Win32 canonicalize uses a verbatim prefix, unlike Get-Location.
        let expected_cwd = if cfg!(windows) {
            canonical_text.strip_prefix(r"\\?\").unwrap_or(&canonical_text)
        } else {
            &canonical_text
        };
        let cols = if cfg!(windows) { 400 } else { 80 };

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "res-1",
                "cols": cols,
                "rows": 24,
                "shell": resumable_shell(),
                "resumable": true,
                "ownerId": "usr-alice",
                "requestId": "open-res-1",
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;

        let opened = recv_resumable_opened(&mut ctrl1_rx, &mut pty1_rx, "res-1", "open-res-1").await;
        assert_eq!(opened["resumable"], true);
        let initial_pid = opened["pid"].as_u64().unwrap();
        let mut max_seq =
            wait_resumable_shell_ready(mgr, "res-1", &ctrl1_tx, &mut pty1_rx, &auth1_rx).await;

        // Capture shell PID & change cwd
        let unix_path = expected_cwd.replace('\'', "'\\''");
        let ps_path = expected_cwd.replace('\'', "''");
        let cmd1 = resumable_command(
            &format!("cd '{unix_path}'; printf 'PRE:%s:%s\\n' \"$$\" \"$(pwd)\""),
            &format!("Set-Location -LiteralPath '{ps_path}'; [Console]::WriteLine(('PRE:' + $PID + ':' + (Get-Location).Path))"),
        );
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-1",
                "data": BASE64.encode(cmd1.as_bytes()),
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;

        let mut live_text = String::new();
        tokio::time::timeout(resumable_io_timeout(), async {
            while !live_text.contains(&format!("PRE:{initial_pid}:{}", expected_cwd)) {
                let frame = pty1_rx.recv().await.unwrap().payload;
                if frame["type"] == "machine.terminal.output" {
                    let s = frame["seq"].as_u64().unwrap();
                    assert!(s > max_seq, "seq must strictly advance");
                    max_seq = s;
                    live_text.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(frame["data"].as_str().unwrap()).unwrap(),
                    ));
                }
            }
        })
        .await
        .expect("expected initial prompt output");

        // Trigger a command that writes AFTER detach #1
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-1",
                "data": BASE64.encode(resumable_command(
                    "(sleep 0.15; printf '%s%s\\n' DETACH1_ BG_OK) &",
                    "Start-Sleep -Milliseconds 150; [Console]::WriteLine(('DETACH1_' + 'BG_OK'))",
                )),
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;

        // Disconnect #1
        mgr.detach_transport("ws_disconnected").await;
        drop(pty1_rx);
        assert_eq!(mgr.active_count().await, 1);

        // Wait for background child output while detached
        wait_detached_output(mgr, "res-1", "DETACH1_BG_OK", false).await;

        // Pre-auth connect must NOT emit any frames before on_ws_authenticated
        let (ctrl2_tx, mut ctrl2_rx) = mpsc::unbounded_channel();
        let (pty2_tx, mut pty2_rx) = mpsc::unbounded_channel();
        let ws_buf2 = Arc::new(AtomicUsize::new(0));
        let (auth2_tx, auth2_rx) = watch::channel(false);
        assert!(ctrl2_rx.try_recv().is_err());
        assert!(pty2_rx.try_recv().is_err());

        // Complete auth -> emits machine.terminal.sync on ctrl2_tx
        let _ = auth2_tx.send(true);
        mgr.on_ws_authenticated(ctrl2_tx.clone(), pty2_tx.clone(), ws_buf2, auth2_rx.clone())
            .await;
        let sync = recv_until(&mut ctrl2_rx, |m| m["type"] == "machine.terminal.sync").await;
        assert_eq!(sync["sessions"][0]["terminalId"], "res-1");
        assert_eq!(sync["sessions"][0]["ownerId"], "usr-alice");

        // Reject cross-user attach
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-1",
                "ownerId": "usr-bob",
                "cols": cols,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "att-bad",
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let forbid = recv_until(&mut ctrl2_rx, |m| m["type"] == "machine.terminal.error").await;
        assert_eq!(forbid["code"], "target_forbidden");

        // Owner attaches with afterSeq -> delta replay recovers DETACH1_BG_OK without duplicates
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-1",
                "ownerId": "usr-alice",
                "cols": cols,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "att-1",
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let att1 = recv_resumable_opened(&mut ctrl2_rx, &mut pty2_rx, "res-1", "att-1").await;
        assert_eq!(att1["resumed"], true);
        assert_eq!(att1["replayMode"], "delta");

        let mut delta_text = String::new();
        tokio::time::timeout(resumable_io_timeout(), async {
            while !delta_text.contains("DETACH1_BG_OK") {
                let frame = pty2_rx.recv().await.unwrap().payload;
                if frame["type"] == "machine.terminal.output" {
                    let s = frame["seq"].as_u64().unwrap();
                    assert!(s > max_seq, "must not duplicate seq <= afterSeq ({s} <= {max_seq})");
                    max_seq = s;
                    delta_text.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(frame["data"].as_str().unwrap()).unwrap(),
                    ));
                }
            }
        })
        .await
        .expect("expected delta replay after detach #1");

        // Verify same shell PID & cwd still active after attach #1, then trigger high-output + alt-screen TUI during detach #2
        mgr.dispatch(
            "machine.terminal.detach",
            json!({ "type": "machine.terminal.detach", "terminalId": "res-1" }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;

        // Emit > 16 KiB replay cap, then draw the TUI at row 4, column 8.
        // Unix receives an alternate-screen switch; Server 2022 ConPTY presents
        // a projected screen (see microsoft/terminal#381 and #12561). Use the
        // native console drawing operations on Windows to test that projection.
        let flood_tui = resumable_command(
            "i=0; while [ $i -lt 400 ]; do printf 'LINE-%04d-0123456789abcdefghijklmnopqrstuvwxyz0123456789\\n' $i; i=$((i+1)); done; printf '\\033[?1049h\\033[2J\\033[4;8H%s%s' TUI_SURVIVED_ REATTACH",
            "for ($i=0; $i -lt 400; $i++) {[Console]::WriteLine(('LINE-{0:D4}-0123456789abcdefghijklmnopqrstuvwxyz0123456789' -f $i)); if (($i % 20) -eq 19) {Start-Sleep -Milliseconds 25}}; [Console]::Clear(); [Console]::SetCursorPosition(7,3); [Console]::Write(('TUI_SURVIVED_' + 'REATTACH'))",
        );
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-1",
                "data": BASE64.encode(flood_tui),
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;

        // Wait until TUI finished drawing while detached
        wait_detached_output(mgr, "res-1", "TUI_SURVIVED_REATTACH", true).await;
        assert!(
            mgr.total_replay_bytes() <= 32 * 1024,
            "replay bytes must remain strictly bounded ({})",
            mgr.total_replay_bytes()
        );

        // Attach #2 -> must restore via chunked snapshot containing TUI screen!
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-1",
                "ownerId": "usr-alice",
                "cols": cols,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "att-2",
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let att2 = recv_resumable_opened(&mut ctrl2_rx, &mut pty2_rx, "res-1", "att-2").await;
        assert_eq!(att2["replayMode"], "snapshot");
        let snap_seq = att2["snapshotSeq"].as_u64().unwrap();

        let snap_bytes = recv_resumable_snapshot(&mut ctrl2_rx, &mut pty2_rx, "res-1", snap_seq).await;
        let snap_str = String::from_utf8_lossy(&snap_bytes);
        if !cfg!(windows) {
            assert!(snap_str.contains("\x1b[?1049h"), "snapshot must preserve alt-screen mode");
        }
        assert!(snap_str.contains("TUI_SURVIVED_REATTACH"), "snapshot must recover TUI text");
        // Decode the actual snapshot into a fresh screen, as a reconnecting
        // client would. Looking for text anywhere in scrollback is insufficient.
        let mut restored = TerminalScreen::new(cols, 24);
        restored.process(&snap_bytes);
        assert!(
            restored.visible_line_text(3).starts_with("       TUI_SURVIVED_REATTACH"),
            "snapshot must recover TUI text at row 4, column 8: {:?}",
            restored.visible_line_text(3),
        );
        if !cfg!(windows) {
            assert!(restored.is_alternate_screen(), "restored screen must be alternate");
        }
        max_seq = snap_seq;

        // Leave TUI and check same shell PID & cwd & detach exit tombstone
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-1",
                "data": BASE64.encode(resumable_command(
                    "printf '\\033[?1049lPOST:%s:%s\\n' \"$$\" \"$(pwd)\"",
                    "[Console]::Clear(); [Console]::WriteLine(('POST:' + $PID + ':' + (Get-Location).Path))",
                )),
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let mut post_text = String::new();
        tokio::time::timeout(resumable_io_timeout(), async {
            while !post_text.contains(&format!("POST:{initial_pid}:{}", expected_cwd)) {
                let frame = pty2_rx.recv().await.unwrap().payload;
                if frame["type"] == "machine.terminal.output" {
                    let s = frame["seq"].as_u64().unwrap();
                    assert!(s > max_seq);
                    max_seq = s;
                    post_text.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(frame["data"].as_str().unwrap()).unwrap(),
                    ));
                }
            }
        })
        .await
        .expect("expected same PID and cwd after double reattach");

        // Detach and exit shell naturally while offline -> tombstone must deliver EXIT(7) on next attach, never respawn
        mgr.detach_transport("ws_disconnected").await;
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-1",
                "data": BASE64.encode(resumable_command("exit 7", "exit 7")),
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let max_exit_polls = if cfg!(windows) { 200 } else { 40 };
        for _ in 0..max_exit_polls {
            if mgr.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(mgr.active_count().await, 0);
        assert_eq!(mgr.total_replay_bytes(), 0);

        let (ctrl3_tx, mut ctrl3_rx) = mpsc::unbounded_channel();
        let (pty3_tx, mut pty3_rx) = mpsc::unbounded_channel();
        let ws_buf3 = Arc::new(AtomicUsize::new(0));
        let (_auth3_tx, auth3_rx) = watch::channel(true);
        mgr.on_ws_authenticated(ctrl3_tx.clone(), pty3_tx.clone(), ws_buf3, auth3_rx.clone())
            .await;

        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-1",
                "ownerId": "usr-alice",
                "cols": cols,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "att-exit",
            }),
            ctrl3_tx.clone(),
            auth3_rx.clone(),
        )
        .await;
        let tomb_exit = recv_metered_until(&mut ctrl3_rx, &mut pty3_rx, |m| {
            m["type"] == "machine.terminal.exit" && m["terminalId"] == "res-1"
        })
        .await;
        assert_eq!(tomb_exit["exitCode"], 7);

        // Second attach after tombstone delivered must return not_found
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-1",
                "ownerId": "usr-alice",
                "cols": cols,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "att-gone",
            }),
            ctrl3_tx.clone(),
            auth3_rx.clone(),
        )
        .await;
        let not_found = recv_until(&mut ctrl3_rx, |m| m["type"] == "machine.terminal.error").await;
        assert_eq!(not_found["code"], "not_found");

        let _ = std::fs::remove_dir_all(&tmp_cwd);
    }

    #[test]
    fn resumable_pty_replay_backpressure_detaches_without_killing_pty() {
        let (session_limit, total_limit) = resumable_pressure_limits();
        let mgr = MachineTerminalManager::with_replay_limits(
            session_limit,
            total_limit,
            Duration::from_millis(120),
            16 * 1024,
            32 * 1024,
        );
        run_resumable_case(&mgr, resumable_pty_replay_backpressure_detaches_without_killing_pty_case(&mgr, total_limit));
    }

    async fn resumable_pty_replay_backpressure_detaches_without_killing_pty_case(mgr: &MachineTerminalManager, total_limit: usize) {
        let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel();
        let (pty_tx, mut pty_rx) = mpsc::unbounded_channel();
        let ws_buf = Arc::new(AtomicUsize::new(0));
        let (_auth_tx, auth_rx) = watch::channel(true);
        mgr.on_ws_authenticated(ctrl_tx.clone(), pty_tx.clone(), Arc::clone(&ws_buf), auth_rx.clone())
            .await;

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "res-bp",
                "cols": 80,
                "rows": 24,
                "shell": resumable_shell(),
                "resumable": true,
                "ownerId": "usr-bob",
                "requestId": "open-bp",
            }),
            ctrl_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let opened = recv_resumable_opened(&mut ctrl_rx, &mut pty_rx, "res-bp", "open-bp").await;
        let pid = opened["pid"].as_u64().unwrap();
        let _ = wait_resumable_shell_ready(mgr, "res-bp", &ctrl_tx, &mut pty_rx, &auth_rx).await;

        mgr.detach_transport("browser_detached").await;
        drop(pty_rx);
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-bp",
                "data": BASE64.encode(resumable_command("printf '%s%s\\n' BP_LINE_A_ 0123456789abcdefghijklmnopqrstuvwxyz", "[Console]::WriteLine(('BP_LINE_A_' + '0123456789abcdefghijklmnopqrstuvwxyz'))")),
            }),
            ctrl_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        wait_detached_output(mgr, "res-bp", "BP_LINE_A_0123456789", false).await;

        // Re-auth with congested ws_buffered_bytes so metered replay hits Backpressure
        let (ctrl2_tx, mut ctrl2_rx) = mpsc::unbounded_channel();
        let (pty2_tx, mut pty2_rx) = mpsc::unbounded_channel();
        let ws_buf2 = Arc::new(AtomicUsize::new(total_limit - 1));
        mgr.on_ws_authenticated(ctrl2_tx.clone(), pty2_tx.clone(), Arc::clone(&ws_buf2), auth_rx.clone())
            .await;
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-bp",
                "ownerId": "usr-bob",
                "cols": 80,
                "rows": 24,
                "afterSeq": 0,
                "forceSnapshot": true,
                "requestId": "att-bp-fail",
            }),
            ctrl2_tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let bp_err = recv_until(&mut ctrl2_rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "res-bp"
        })
        .await;
        assert_eq!(bp_err["code"], "output_backpressure");
        assert_eq!(mgr.active_count().await, 1, "PTY must stay alive after replay backpressure");

        // Wait for the failed attach's replay worker to unwind, drain any queued frames/errors,
        // and clear congestion -> subsequent attach must recover cleanly.
        tokio::time::timeout(resumable_io_timeout(), async {
            while mgr.active_replay_workers_for_test() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("backpressure replay worker must unwind before recovery attach");
        while pty2_rx.try_recv().is_ok() {}
        while ctrl2_rx.try_recv().is_ok() {}
        ws_buf2.store(0, Ordering::Release);
        mgr.notify_ws_flushed();

        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-bp",
                "ownerId": "usr-bob",
                "cols": 80,
                "rows": 24,
                "afterSeq": 0,
                "forceSnapshot": true,
                "requestId": "att-bp-ok",
            }),
            ctrl2_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let ok_open = recv_resumable_opened(&mut ctrl2_rx, &mut pty2_rx, "res-bp", "att-bp-ok").await;
        assert_eq!(ok_open["replayMode"], "snapshot");
        let snap_seq = ok_open["snapshotSeq"].as_u64().unwrap();
        let snap_bytes = recv_resumable_snapshot(&mut ctrl2_rx, &mut pty2_rx, "res-bp", snap_seq).await;
        let snap_text = String::from_utf8_lossy(&snap_bytes);
        assert!(snap_text.contains("BP_LINE_A_0123456789"));

        // Verify shell PID still alive & interactive
        tokio::time::sleep(Duration::from_millis(80)).await;
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-bp",
                "data": BASE64.encode(resumable_command("printf 'AFTER_BP=%s\\n' \"$$\"", "[Console]::WriteLine(('AFTER_BP=' + $PID))")),
            }),
            ctrl2_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let mut out_after = String::new();
        tokio::time::timeout(resumable_io_timeout(), async {
            while !out_after.contains(&format!("AFTER_BP={pid}")) {
                let frame = pty2_rx.recv().await.unwrap().payload;
                if frame["type"] == "machine.terminal.output" {
                    out_after.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(frame["data"].as_str().unwrap()).unwrap(),
                    ));
                }
            }
        })
        .await
        .unwrap_or_else(|e| panic!("interactive input after replay backpressure recovery: {e}; output={out_after:?}"));

    }

    #[test]
    fn resumable_pty_superseding_attach_ignores_stale_replay_worker_cleanup() {
        // Use a generous backpressure timeout so slow CI runners cannot expire epoch 1
        // before epoch 2 supersedes it, then let epoch 1 unwind AFTER epoch 2 is live.
        let (session_limit, total_limit) = resumable_pressure_limits();
        let mgr = MachineTerminalManager::with_replay_limits(
            session_limit,
            total_limit,
            Duration::from_secs(2),
            16 * 1024,
            32 * 1024,
        );
        run_resumable_case(&mgr, resumable_pty_superseding_attach_ignores_stale_replay_worker_cleanup_case(&mgr, total_limit));
    }

    async fn resumable_pty_superseding_attach_ignores_stale_replay_worker_cleanup_case(mgr: &MachineTerminalManager, total_limit: usize) {
        let (ctrl1_tx, mut ctrl1_rx) = mpsc::unbounded_channel();
        let (pty1_tx, mut pty1_rx) = mpsc::unbounded_channel();
        let ws_buf1 = Arc::new(AtomicUsize::new(0));
        let (_auth1_tx, auth1_rx) = watch::channel(true);
        mgr.on_ws_authenticated(ctrl1_tx.clone(), pty1_tx.clone(), Arc::clone(&ws_buf1), auth1_rx.clone())
            .await;

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "res-sup",
                "cols": 80,
                "rows": 24,
                "shell": resumable_shell(),
                "resumable": true,
                "ownerId": "usr-sup",
                "requestId": "open-sup",
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;
        let opened = recv_resumable_opened(&mut ctrl1_rx, &mut pty1_rx, "res-sup", "open-sup").await;
        let pid = opened["pid"].as_u64().unwrap();
        let _ =
            wait_resumable_shell_ready(mgr, "res-sup", &ctrl1_tx, &mut pty1_rx, &auth1_rx).await;

        mgr.detach_transport("browser_detached").await;
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-sup",
                "data": BASE64.encode(resumable_command("printf '%s%s\\n' SUP_PRE_ OUTPUT_0123456789", "[Console]::WriteLine(('SUP_PRE_' + 'OUTPUT_0123456789'))")),
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;
        wait_detached_output(mgr, "res-sup", "SUP_PRE_OUTPUT_0123456789", false).await;

        // Grab handle directly so we can inspect attached_flag and next_seq deterministically
        let handle = match mgr.sessions.lock().await.get("res-sup").cloned() {
            Some(SessionSlot::Active(h)) => h,
            _ => panic!("expected active resumable session"),
        };
        let cur_seq = { handle.state.lock().unwrap().next_seq };

        // Epoch 1 attach starts on re-authenticated congested transport so replay worker blocks in reserve_or_wait
        ws_buf1.store(total_limit - 1, Ordering::Release);
        mgr.on_ws_authenticated(ctrl1_tx.clone(), pty1_tx.clone(), Arc::clone(&ws_buf1), auth1_rx.clone())
            .await;
        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-sup",
                "ownerId": "usr-sup",
                "cols": 80,
                "rows": 24,
                "afterSeq": 0,
                "forceSnapshot": true,
                "requestId": "att-epoch-1",
            }),
            ctrl1_tx.clone(),
            auth1_rx.clone(),
        )
        .await;
        let att1_open = recv_resumable_opened(&mut ctrl1_rx, &mut pty1_rx, "res-sup", "att-epoch-1").await;
        assert_eq!(att1_open["attachEpoch"], 2);
        // Wait deterministically until epoch 1 spawn_blocking enters reserve_or_wait.
        tokio::time::timeout(resumable_io_timeout(), async {
            while mgr.outbound_gate_waiter_count_for_test() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("epoch 1 replay worker must enter reserve_or_wait before supersession");

        // Keep ws_buf2 congested across on_ws_authenticated so epoch 1 stays blocked until
        // epoch 2 attaches with afterSeq = cur_seq (empty replay -> immediate live).
        let epoch1_replay_flag = handle
            .state
            .lock()
            .unwrap()
            .active_replay_flag
            .clone()
            .expect("epoch 1 replay flag must still be active right before supersession");
        assert!(
            epoch1_replay_flag.load(Ordering::Acquire),
            "epoch 1 replay flag must remain true before epoch 2 attaches"
        );
        let (ctrl2_tx, mut ctrl2_rx) = mpsc::unbounded_channel();
        let (pty2_tx, mut pty2_rx) = mpsc::unbounded_channel();
        let ws_buf2 = Arc::new(AtomicUsize::new(total_limit - 1));
        let (_auth2_tx, auth2_rx) = watch::channel(true);
        mgr.on_ws_authenticated(ctrl2_tx.clone(), pty2_tx.clone(), Arc::clone(&ws_buf2), auth2_rx.clone())
            .await;

        mgr.dispatch(
            "machine.terminal.attach",
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "res-sup",
                "ownerId": "usr-sup",
                "cols": 80,
                "rows": 24,
                "afterSeq": cur_seq,
                "requestId": "att-epoch-2",
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let att2_open = recv_resumable_opened(&mut ctrl2_rx, &mut pty2_rx, "res-sup", "att-epoch-2").await;
        assert_eq!(att2_open["attachEpoch"], 3);
        assert!(
            !epoch1_replay_flag.load(Ordering::Acquire),
            "epoch 2 attach must supersede and cancel epoch 1 replay flag"
        );

        // Unblock congested counter and wait deterministically for epoch 1 replay worker to finish unwinding.
        ws_buf2.store(0, Ordering::Release);
        mgr.outbound_gate.wake_all();
        tokio::time::timeout(resumable_io_timeout(), async {
            while mgr.active_replay_workers_for_test() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("superseded epoch 1 replay worker must unwind cleanly");
        assert!(
            handle.attached_flag.load(Ordering::Acquire),
            "stale epoch 1 worker cleanup must never clear epoch 2 attached_flag"
        );
        while let Ok(err) = ctrl2_rx.try_recv() {
            assert_ne!(
                err["type"], "machine.terminal.error",
                "stale epoch 1 worker must not emit errors to epoch 2"
            );
        }

        // Real PTY output after supersession must keep streaming live in exact order on epoch 2
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "res-sup",
                "data": BASE64.encode(resumable_command("printf 'LIVE_AFTER_SUPERSEDE=%s\\n' \"$$\"", "[Console]::WriteLine(('LIVE_AFTER_SUPERSEDE=' + $PID))")),
            }),
            ctrl2_tx.clone(),
            auth2_rx.clone(),
        )
        .await;
        let mut live_out = String::new();
        tokio::time::timeout(resumable_io_timeout(), async {
            while !live_out.contains(&format!("LIVE_AFTER_SUPERSEDE={pid}")) {
                let frame = pty2_rx.recv().await.unwrap().payload;
                assert_ne!(
                    frame["type"], "machine.terminal.snapshot",
                    "stale epoch 1 snapshot frames must never leak into epoch 2 sink"
                );
                if frame["type"] == "machine.terminal.output" {
                    live_out.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(frame["data"].as_str().unwrap()).unwrap(),
                    ));
                }
            }
        })
        .await
        .unwrap_or_else(|e| panic!("live PTY output continued cleanly after epoch 1 supersession: {e}; output={live_out:?}"));

    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_spawn_wraps_with_transient_systemd_scope_and_preserves_tty_and_priv_drop() {
        let plain_shell = ShellSpec {
            executable: "/bin/sh".to_string(),
            args: vec!["-l".to_string()],
            label: "sh".to_string(),
            env: Vec::new(),
            target_user: None,
        };
        let sys_scope = crate::service::SystemdTransientScopeConfig {
            is_user: false,
            expand_environment_no: true,
            exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
        };
        let user_scope = crate::service::SystemdTransientScopeConfig {
            is_user: true,
            expand_environment_no: true,
            exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
        };

        assert_eq!(
            platform_pty::build_pty_command_spec(&plain_shell, None, None),
            ("/bin/sh".to_string(), vec!["-l".to_string()], false)
        );
        assert_eq!(
            platform_pty::build_pty_command_spec(&plain_shell, None, Some(&user_scope)),
            (
                crate::service::trusted_systemd_run_path().to_string(),
                vec![
                    "--user".to_string(),
                    "--scope".to_string(),
                    "--quiet".to_string(),
                    "--collect".to_string(),
                    "--expand-environment=no".to_string(),
                    "--".to_string(),
                    "/bin/sh".to_string(),
                    "-l".to_string(),
                ],
                false,
            )
        );

        let target_user = UnixTargetUser {
            uid: 1000,
            gid: 1000,
            username: "op".to_string(),
            home_dir: "/home/op".to_string(),
            supplementary_gids: vec![1000],
            login_shell: "/bin/sh".to_string(),
        };
        let target_shell = ShellSpec {
            target_user: Some(target_user.clone()),
            ..plain_shell.clone()
        };
        assert_eq!(
            platform_pty::build_pty_command_spec_with_env_and_cwd_support(
                &target_shell,
                Some("/home/op"),
                Some(&sys_scope),
                None,
                true,
            ),
            (
                crate::service::trusted_systemd_run_path().to_string(),
                vec![
                    "--scope".to_string(),
                    "--quiet".to_string(),
                    "--collect".to_string(),
                    "--expand-environment=no".to_string(),
                    "--uid=op".to_string(),
                    "--gid=1000".to_string(),
                    "--working-directory=/home/op".to_string(),
                    "--".to_string(),
                    "/bin/sh".to_string(),
                    "-l".to_string(),
                ],
                true,
            )
        );

        // Old systemd (219): no --working-directory in argv; uses positional /bin/sh wrapper.
        assert_eq!(
            platform_pty::build_pty_command_spec_with_env_and_cwd_support(
                &target_shell,
                Some("/home/op dir 'q'"),
                Some(&sys_scope),
                None,
                false,
            ),
            (
                crate::service::trusted_systemd_run_path().to_string(),
                vec![
                    "--scope".to_string(),
                    "--quiet".to_string(),
                    "--collect".to_string(),
                    "--expand-environment=no".to_string(),
                    "--uid=op".to_string(),
                    "--gid=1000".to_string(),
                    "--".to_string(),
                    crate::user_context::trusted_unix_shell_path("sh").to_string(),
                    "-c".to_string(),
                    crate::service::UNIX_CWD_WRAPPER_SCRIPT.to_string(),
                    "sh".to_string(),
                    "/home/op dir 'q'".to_string(),
                    "/bin/sh".to_string(),
                    "-l".to_string(),
                ],
                true,
            )
        );

        // Two-stage separation when runtime_plan is provided for delegated priv-drop:
        // parent systemd-run receives trusted root PATH/HOME; child payload receives user env via env.
        let eff_root = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let target_plan = crate::user_context::UnixRuntimeEnvPlan {
            env: vec![
                ("HOME", "/home/op".to_string()),
                ("USER", "op".to_string()),
                ("LOGNAME", "op".to_string()),
                ("SHELL", "/bin/sh".to_string()),
                (
                    "PATH",
                    "/home/op/.local/bin:/usr/local/bin:/usr/bin:/bin".to_string(),
                ),
            ],
            env_remove: vec!["XDG_RUNTIME_DIR"],
            cwd: Some("/home/op".to_string()),
        };
        let (delegated_prog, delegated_args, is_delegated) =
            platform_pty::build_pty_command_spec_with_env_and_cwd_support(
                &target_shell,
                Some("/home/op"),
                Some(&sys_scope),
                Some(&target_plan),
                true,
            );
        assert!(is_delegated);
        assert_eq!(
            delegated_prog,
            crate::service::trusted_systemd_run_path().to_string()
        );
        assert!(delegated_args.contains(&crate::user_context::trusted_unix_env_bin().to_string()));
        assert!(delegated_args.iter().any(|a| a == "HOME=/home/op"));
        assert!(delegated_args
            .iter()
            .any(|a| a == "PATH=/home/op/.local/bin:/usr/local/bin:/usr/bin:/bin"));

        let (pty_219_prog, pty_219_args, pty_219_delegated) =
            platform_pty::build_pty_command_spec_with_env_and_cwd_support(
                &target_shell,
                Some("/home/op/$SPACE dir"),
                Some(&sys_scope),
                Some(&target_plan),
                false,
            );
        assert!(pty_219_delegated);
        assert_eq!(
            pty_219_prog,
            crate::service::trusted_systemd_run_path().to_string()
        );
        assert!(pty_219_args.iter().all(|a| !a.starts_with("--working-directory")));
        assert!(pty_219_args.contains(&"--uid=op".to_string()));
        assert!(pty_219_args.contains(&"--gid=1000".to_string()));
        assert!(pty_219_args.contains(&crate::user_context::trusted_unix_env_bin().to_string()));
        assert!(pty_219_args.ends_with(&[
            crate::user_context::trusted_unix_shell_path("sh").to_string(),
            "-c".to_string(),
            crate::service::UNIX_CWD_WRAPPER_SCRIPT.to_string(),
            "sh".to_string(),
            "/home/op/$SPACE dir".to_string(),
            "/bin/sh".to_string(),
            "-l".to_string(),
        ]));

        // --user scope ignores target_user delegation and neither sets --working-directory nor wraps cwd.
        let (user_scope_prog, user_scope_args, user_scope_delegated) =
            platform_pty::build_pty_command_spec_with_env_and_cwd_support(
                &target_shell,
                Some("/home/op"),
                Some(&user_scope),
                Some(&target_plan),
                false,
            );
        assert!(!user_scope_delegated);
        assert_eq!(
            user_scope_prog,
            crate::service::trusted_systemd_run_path().to_string()
        );
        assert!(user_scope_args
            .iter()
            .all(|a| !a.starts_with("--working-directory") && !a.starts_with("--uid=")));
        assert!(user_scope_args.ends_with(&["/bin/sh".to_string(), "-l".to_string()]));
        let mut pty_cmd = std::process::Command::new(&delegated_prog);
        pty_cmd.args(&delegated_args);
        platform_pty::apply_unix_pty_command_env(
            &mut pty_cmd,
            &target_shell,
            true,
            &eff_root,
            &target_plan,
        );
        let pty_envs: std::collections::HashMap<String, Option<String>> = pty_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            pty_envs.get("PATH").and_then(|v| v.as_deref()),
            Some(crate::user_context::TRUSTED_UNIX_ROOT_PATH)
        );
        assert_eq!(pty_envs.get("HOME").and_then(|v| v.as_deref()), Some("/root"));
        assert_eq!(pty_envs.get("XDG_RUNTIME_DIR"), Some(&None));

        #[cfg(target_os = "linux")]
        {
            let probe_ok = std::process::Command::new("systemd-run")
                .args([
                    "--user",
                    "--scope",
                    "--quiet",
                    "--collect",
                    "--expand-environment=no",
                    "--",
                    "/bin/sh",
                    "-c",
                    ":",
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if probe_ok {
                let parent_cgroup = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
                let scoped_shell = ShellSpec {
                    executable: "/bin/sh".to_string(),
                    args: vec![
                        "-c".to_string(),
                        r#"tty; cat /proc/self/cgroup; printf 'LIT=[%s]\n' '${IMCODES_PTY_DOLLAR}'"#.to_string(),
                    ],
                    label: "sh".to_string(),
                    env: vec![(
                        "IMCODES_PTY_DOLLAR".to_string(),
                        "mutated_by_env".to_string(),
                    )],
                    target_user: None,
                };
                let mut spawned = platform_pty::spawn_inner_with_scope(
                    &scoped_shell,
                    None,
                    80,
                    24,
                    false,
                    Some(&user_scope),
                )
                .expect("spawn scoped PTY");
                let mut reader = spawned.reader.take().unwrap();
                let mut waiter = spawned.waiter.take().unwrap();
                let (output, status) = tokio::task::spawn_blocking(move || {
                    let mut buf = Vec::new();
                    let _ = reader.read_to_end(&mut buf);
                    let exit = waiter.wait();
                    (String::from_utf8_lossy(&buf).into_owned(), exit)
                })
                .await
                .unwrap();
                assert_eq!(status.exit_code, Some(0), "pty output: {output:?}");
                assert!(output.contains("/dev/pts/"), "expected TIOCSCTTY tty: {output:?}");
                assert!(
                    output.contains(".scope"),
                    "expected transient .scope cgroup in PTY output: {output:?}"
                );
                assert!(
                    output.contains("LIT=[${IMCODES_PTY_DOLLAR}]"),
                    "scoped PTY expanded literal dollar variable: {output:?}"
                );
                assert_ne!(output.trim(), parent_cgroup.trim());
            }
        }

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let hang_dir =
                std::env::temp_dir().join(format!("imcodes_pty_hang_ctl_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&hang_dir).unwrap();
            let hang_ctl = hang_dir.join("mock-hanging-systemctl");
            std::fs::write(&hang_ctl, "#!/bin/sh\nsleep 30\n").unwrap();
            let mut perms = std::fs::metadata(&hang_ctl).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&hang_ctl, perms).unwrap();

            let started = std::time::Instant::now();
            let scope = crate::service::probe_systemd_transient_scope_with_systemctl_for_test(
                &hang_ctl,
                std::time::Duration::from_millis(120),
            );
            assert_eq!(scope, None);
            assert!(started.elapsed() < std::time::Duration::from_secs(2));
            assert_eq!(
                platform_pty::build_pty_command_spec(&plain_shell, None, scope.as_ref()),
                ("/bin/sh".to_string(), vec!["-l".to_string()], false)
            );
            let _ = std::fs::remove_dir_all(&hang_dir);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_pty_open_without_cwd_populates_home_path_and_home_cwd() {
        let current = crate::user_context::current_unix_user_info();
        if current.home_dir.is_empty() || !std::path::Path::new(&current.home_dir).is_dir() {
            return;
        }
        let mgr = MachineTerminalManager::with_bound_user(None);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let tid = "e2e-default-env-cwd";
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": tid,
                "cols": 120,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let opened = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.opened" && m["terminalId"] == tid
        })
        .await;
        assert_eq!(opened["type"], "machine.terminal.opened");

        let probe_cmd = "printf 'RES=%s|%s|%s|%s\\n' \"$HOME\" \"$USER\" \"$PWD\" \"$PATH\"; exit 0\n";
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": tid,
                "data": BASE64.encode(probe_cmd.as_bytes()),
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let mut collected = String::new();
        let mut exited = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !exited {
            let msg = tokio::time::timeout_at(deadline, rx.recv())
                .await
                .expect("timed out waiting for PTY exit")
                .expect("channel closed");
            if msg["terminalId"] == tid && msg["type"] == "machine.terminal.output" {
                if let Some(data) = msg["data"].as_str() {
                    if let Ok(bytes) = BASE64.decode(data) {
                        collected.push_str(&String::from_utf8_lossy(&bytes));
                    }
                }
            } else if msg["terminalId"] == tid && msg["type"] == "machine.terminal.exit" {
                exited = true;
            }
        }
        let res_line = collected
            .lines()
            .filter(|line| !line.contains("printf"))
            .find_map(|line| line.split_once("RES=").map(|(_, rest)| rest.trim()))
            .unwrap_or_else(|| panic!("missing RES= line in PTY output: {collected:?}"));
        let parts: Vec<&str> = res_line.splitn(4, '|').collect();
        assert_eq!(parts.len(), 4, "unexpected RES payload: {res_line:?}");
        assert_eq!(parts[0], current.home_dir);
        assert_eq!(parts[1], current.username);
        let canonical_home = std::fs::canonicalize(&current.home_dir)
            .unwrap_or_else(|_| std::path::PathBuf::from(&current.home_dir));
        let canonical_pwd = std::fs::canonicalize(parts[2].trim())
            .unwrap_or_else(|_| std::path::PathBuf::from(parts[2].trim()));
        assert_eq!(canonical_pwd, canonical_home);
        assert!(
            parts[3].contains(&format!("{}/.local/bin", current.home_dir)),
            "expected ~/.local/bin in PATH, got {:?}",
            parts[3]
        );
    }

    #[cfg(unix)]
    #[test]
    fn armbian_first_login_wizard_detection_respects_root_marker_and_hooks() {
        let dir =
            std::env::temp_dir().join(format!("imcodes_armbian_wizard_{}", uuid::Uuid::new_v4()));
        let profile_d = dir.join("profile.d");
        std::fs::create_dir_all(&profile_d).unwrap();
        let marker = dir.join(".not_logged_in_yet");

        // Missing marker and empty profile.d -> false even for root.
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));

        // Marker present, only unrelated .sh hook -> false.
        std::fs::write(&marker, "").unwrap();
        std::fs::write(profile_d.join("99-unrelated.sh"), "#!/bin/sh\n").unwrap();
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));

        // Directory with matching name must not trigger skip_login.
        let fake_dir_hook = profile_d.join("armbian-check-first-login-dir.sh");
        std::fs::create_dir(&fake_dir_hook).unwrap();
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));
        std::fs::remove_dir(&fake_dir_hook).unwrap();

        // Standard Armbian hook triggers skip_login for root, never for non-root.
        let hook = profile_d.join("armbian-check-first-login.sh");
        std::fs::write(&hook, "#!/bin/sh\n").unwrap();
        assert!(should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            false,
            &marker,
            &profile_d
        ));

        // SSH variant also triggers skip_login for root, never for non-root.
        std::fs::remove_file(&hook).unwrap();
        let ssh_hook = profile_d.join("armbian-check-first-login-ssh.sh");
        std::fs::write(&ssh_hook, "#!/bin/sh\n").unwrap();
        assert!(should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            false,
            &marker,
            &profile_d
        ));

        // Once the marker is removed (after setup), login shell resumes.
        std::fs::remove_file(&marker).unwrap();
        assert!(!should_skip_login_shell_for_first_login_wizard_at(
            true,
            &marker,
            &profile_d
        ));
        // Files created by this test are cleaned up; the helper itself never mutates real files.
        assert!(ssh_hook.is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn shell_spec_skip_login_policy_covers_all_hints_and_non_root_boundary() {
        let eff_root = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let non_root_target = UnixTargetUser {
            username: "alice".to_string(),
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000],
            home_dir: "/home/alice".to_string(),
            login_shell: "/bin/sh".to_string(),
        };

        // skip_login = true: drops -l for POSIX shells, preserves -i / -NoLogo / empty for csh/tcsh.
        let default_root_skip =
            resolve_shell_spec_for_user_with_login_policy("default", None, Some(&eff_root), true)
                .unwrap();
        assert_eq!(default_root_skip.args, vec!["-i"]);
        for hint in ["bash", "sh", "zsh"] {
            let spec =
                resolve_shell_spec_for_user_with_login_policy(hint, None, Some(&eff_root), true)
                    .unwrap();
            assert_eq!(spec.args, vec!["-i"], "expected [-i] for {hint} skip_login=true");
        }
        let pwsh_skip = resolve_shell_spec_for_user_with_login_policy(
            "powershell",
            None,
            Some(&eff_root),
            true,
        )
        .unwrap();
        assert_eq!(pwsh_skip.args, vec!["-NoLogo"]);
        assert!(interactive_shell_args("csh", true).is_empty());
        assert!(interactive_shell_args("tcsh", true).is_empty());
        assert_eq!(interactive_shell_args("csh", false), vec!["-l"]);
        assert_eq!(interactive_shell_args("tcsh", false), vec!["-l"]);
        assert_eq!(interactive_shell_args("pwsh", true), vec!["-NoLogo"]);
        assert_eq!(interactive_shell_args("pwsh", false), vec!["-NoLogo"]);

        // skip_login = false: retains exact existing login args across all hints & non-root target.
        let default_non_root = resolve_shell_spec_for_user_with_login_policy(
            "default",
            Some(&non_root_target),
            Some(&eff_root),
            false,
        )
        .unwrap();
        assert_eq!(default_non_root.args, vec!["-l", "-i"]);
        for hint in ["bash", "sh", "zsh"] {
            let spec = resolve_shell_spec_for_user_with_login_policy(
                hint,
                Some(&non_root_target),
                Some(&eff_root),
                false,
            )
            .unwrap();
            assert_eq!(
                spec.args,
                vec!["-l", "-i"],
                "expected [-l, -i] for {hint} skip_login=false"
            );
        }
        let pwsh_login = resolve_shell_spec_for_user_with_login_policy(
            "powershell",
            Some(&non_root_target),
            Some(&eff_root),
            false,
        )
        .unwrap();
        assert_eq!(pwsh_login.args, vec!["-NoLogo"]);
        assert_eq!(interactive_login_args_for_shell("bash"), vec!["-l", "-i"]);
        assert_eq!(interactive_login_args_for_shell("tcsh"), vec!["-l"]);

        // Exercise the shared production decision entrypoint (uid precedence + wizard paths)
        // against an isolated temp marker + profile.d directory.
        let wizard_dir =
            std::env::temp_dir().join(format!("imcodes_wizard_policy_{}", uuid::Uuid::new_v4()));
        let profile_d = wizard_dir.join("profile.d");
        std::fs::create_dir_all(&profile_d).unwrap();
        let marker = wizard_dir.join(".not_logged_in_yet");
        std::fs::write(&marker, "").unwrap();
        std::fs::write(profile_d.join("armbian-check-first-login.sh"), "#!/bin/sh\n").unwrap();

        let root_target = UnixTargetUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            supplementary_gids: vec![0],
            home_dir: "/root".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let non_root_eff = UnixCurrentUser {
            username: "alice".to_string(),
            uid: 1000,
            gid: 1000,
            home_dir: "/home/alice".to_string(),
            login_shell: "/bin/sh".to_string(),
        };

        // Effective root with active marker + hook skips -l across default and explicit POSIX hints.
        for hint in ["default", "bash", "sh", "zsh"] {
            let spec = resolve_shell_spec_for_user_with_wizard_paths(
                hint,
                None,
                Some(&eff_root),
                Some(&marker),
                Some(&profile_d),
            )
            .unwrap();
            assert_eq!(spec.args, vec!["-i"], "expected [-i] for effective root hint={hint}");
        }
        // Explicit root target overrides non-root effective user.
        let root_override = resolve_shell_spec_for_user_with_wizard_paths(
            "default",
            Some(&root_target),
            Some(&non_root_eff),
            Some(&marker),
            Some(&profile_d),
        )
        .unwrap();
        assert_eq!(root_override.args, vec!["-i"]);
        // Explicit non-root target (uid 1000) overrides root effective user and keeps -l -i.
        for hint in ["default", "bash", "sh", "zsh"] {
            let spec = resolve_shell_spec_for_user_with_wizard_paths(
                hint,
                Some(&non_root_target),
                Some(&eff_root),
                Some(&marker),
                Some(&profile_d),
            )
            .unwrap();
            assert_eq!(
                spec.args,
                vec!["-l", "-i"],
                "expected [-l, -i] for non-root target overriding root hint={hint}"
            );
        }
        // Once marker is removed, effective root resumes -l -i.
        std::fs::remove_file(&marker).unwrap();
        let resumed = resolve_shell_spec_for_user_with_wizard_paths(
            "default",
            None,
            Some(&eff_root),
            Some(&marker),
            Some(&profile_d),
        )
        .unwrap();
        assert_eq!(resumed.args, vec!["-l", "-i"]);
        let _ = std::fs::remove_dir_all(&wizard_dir);
    }

    #[cfg(unix)]
    async fn run_pty_with_timeout(
        spec: ShellSpec,
        cwd: Option<String>,
        input: String,
        timeout: Duration,
    ) -> Result<(String, ExitStatusInfo), String> {
        use std::io::{Read, Write};

        let mut spawned =
            platform_pty::spawn_inner_with_scope(&spec, cwd.as_deref(), 120, 24, false, None)
                .map_err(|e| format!("spawn failed: {e:?}"))?;
        let mut reader = spawned.reader.take().unwrap();
        let mut writer = spawned.writer.take().unwrap();
        let mut waiter = spawned.waiter.take().unwrap();
        let killer = spawned.killer.take().unwrap();
        let resizer = spawned.resizer;

        if !input.is_empty() {
            let _ = writer.write_all(input.as_bytes());
            let _ = writer.flush();
        }

        let (read_tx, read_rx) = tokio::sync::oneshot::channel();
        let read_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = reader.read_to_end(&mut buf);
            let _ = read_tx.send(String::from_utf8_lossy(&buf).into_owned());
        });

        let (wait_tx, wait_rx) = tokio::sync::oneshot::channel();
        let wait_handle = std::thread::spawn(move || {
            let exit = waiter.wait();
            let _ = wait_tx.send(exit);
        });

        let done = async {
            let output = read_rx
                .await
                .map_err(|_| "pty reader thread exited unexpectedly".to_string())?;
            let exit = wait_rx
                .await
                .map_err(|_| "pty waiter thread exited unexpectedly".to_string())?;
            Ok::<_, String>((output, exit))
        };

        match tokio::time::timeout(timeout, done).await {
            Ok(res) => {
                drop(writer);
                drop(killer);
                drop(resizer);
                let _ = read_handle.join();
                let _ = wait_handle.join();
                res
            }
            Err(_) => {
                killer.kill(&resizer);
                drop(writer);
                drop(resizer);
                let join_res = tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio::task::spawn_blocking(move || {
                        let _ = wait_handle.join();
                        let _ = read_handle.join();
                    }),
                )
                .await;
                let suffix = if join_res.is_err() {
                    " (reap join exceeded 2s)"
                } else {
                    ""
                };
                Err(format!("pty timed out after {timeout:?}{suffix}"))
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_pty_skip_login_bypasses_poisoned_login_profiles_and_keeps_baseline_env() {
        let eff_root = UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/bash".to_string(),
        };

        // Empty and minimal parent PATH still resolve to a usable baseline environment for root.
        for parent_path in [None, Some(""), Some("/usr/bin")] {
            let plan = crate::user_context::resolve_unix_runtime_env_and_cwd_with(
                true,
                None,
                &eff_root,
                None,
                "/bin/bash",
                parent_path,
                None,
                None,
                None,
                None,
                None,
                false,
                |_| true,
            )
            .expect("resolve root runtime env");
            let get = |key: &str| {
                plan.env
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("")
            };
            assert_eq!(get("HOME"), "/root");
            assert_eq!(get("USER"), "root");
            assert_eq!(get("LOGNAME"), "root");
            assert_eq!(get("SHELL"), "/bin/bash");
            let resolved_path = get("PATH");
            for required in ["/usr/local/bin", "/usr/bin", "/bin"] {
                assert!(
                    resolved_path.split(':').any(|p| p == required),
                    "expected {required} in baseline PATH {resolved_path:?} for parent={parent_path:?}"
                );
            }
            assert_eq!(plan.cwd.as_deref(), Some("/root"));
        }

        let tmp_home =
            std::env::temp_dir().join(format!("imcodes_pty_skip_login_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_home).unwrap();
        let tmp_home_str = tmp_home.to_string_lossy().into_owned();
        let poisoned = "echo FIRST_LOGIN_WIZARD_HIJACK\nexit 99\n";
        std::fs::write(tmp_home.join(".profile"), poisoned).unwrap();
        std::fs::write(tmp_home.join(".bash_profile"), poisoned).unwrap();

        let mut hints = vec![("sh", ". \"$HOME/.profile\"\n")];
        if Path::new("/bin/bash").is_file() {
            hints.push(("bash", ". \"$HOME/.bash_profile\"\n"));
        }
        for (hint, source_cmd) in hints {
            // Confirm login argv would include -l without launching host /etc/profile.
            let login_spec =
                resolve_shell_spec_for_user_with_login_policy(hint, None, Some(&eff_root), false)
                    .unwrap();
            assert_eq!(login_spec.args, vec!["-l", "-i"], "expected login argv for {hint}");

            // Both PTY runs stay non-login (-i) so host global login hooks cannot hang the test.
            let mut control_spec =
                resolve_shell_spec_for_user_with_login_policy(hint, None, Some(&eff_root), true)
                    .unwrap();
            assert!(
                !control_spec.args.iter().any(|a| a == "-l"),
                "control PTY must not pass -l for {hint}: {:?}",
                control_spec.args
            );
            control_spec
                .env
                .push(("HOME".to_string(), tmp_home_str.clone()));
            let (control_out, control_exit) = run_pty_with_timeout(
                control_spec,
                Some(tmp_home_str.clone()),
                source_cmd.to_string(),
                Duration::from_secs(5),
            )
            .await
            .unwrap_or_else(|e| panic!("control PTY {hint} failed: {e}"));
            assert!(
                control_out.contains("FIRST_LOGIN_WIZARD_HIJACK"),
                "expected control {hint} sourcing temp login profile to print hijack marker: {control_out:?}"
            );
            assert_eq!(
                control_exit.exit_code,
                Some(99),
                "expected control {hint} exit 99 from temp login profile: {control_out:?}"
            );

            let mut skip_spec =
                resolve_shell_spec_for_user_with_login_policy(hint, None, Some(&eff_root), true)
                    .unwrap();
            assert!(
                !skip_spec.args.iter().any(|a| a == "-l"),
                "skip_login PTY must not pass -l for {hint}: {:?}",
                skip_spec.args
            );
            skip_spec
                .env
                .push(("HOME".to_string(), tmp_home_str.clone()));
            let (skip_out, skip_exit) = run_pty_with_timeout(
                skip_spec,
                Some(tmp_home_str.clone()),
                "printf 'ENV_CHECK=%s|%s|%s|%s|%s\\n' \"$PATH\" \"$HOME\" \"$USER\" \"$LOGNAME\" \"$SHELL\"\necho SHELL_OK\nexit 0\n".to_string(),
                Duration::from_secs(5),
            )
            .await
            .unwrap_or_else(|e| panic!("skip_login PTY {hint} failed: {e}"));
            assert_eq!(
                skip_exit.exit_code,
                Some(0),
                "expected skip_login {hint} exit 0: {skip_out:?}"
            );
            assert!(
                !skip_out.contains("FIRST_LOGIN_WIZARD_HIJACK"),
                "skip_login {hint} must bypass poisoned login profiles: {skip_out:?}"
            );
            assert!(
                skip_out.contains("SHELL_OK"),
                "expected SHELL_OK from skip_login {hint}: {skip_out:?}"
            );
            let env_line = skip_out
                .lines()
                .filter(|line| !line.contains("printf"))
                .find_map(|line| line.split_once("ENV_CHECK=").map(|(_, rest)| rest.trim()))
                .unwrap_or_else(|| panic!("missing ENV_CHECK line for {hint}: {skip_out:?}"));
            let parts: Vec<&str> = env_line.splitn(5, '|').collect();
            assert_eq!(parts.len(), 5, "unexpected ENV_CHECK for {hint}: {env_line:?}");
            assert!(
                parts[0].split(':').any(|p| p == "/usr/bin")
                    && parts[0].split(':').any(|p| p == "/bin"),
                "expected usable PATH for {hint}, got {:?}",
                parts[0]
            );
            assert_eq!(parts[1], tmp_home_str, "unexpected HOME for {hint}");
            for (idx, name) in [(2, "USER"), (3, "LOGNAME"), (4, "SHELL")] {
                assert!(
                    !parts[idx].trim().is_empty(),
                    "expected non-empty {name} for {hint}, got {env_line:?}"
                );
            }
        }

        // Bounded blocking-stub proof: timeout kills child process group and reaps reader/waiter promptly.
        let stub_spec = ShellSpec {
            executable: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "sleep 30".to_string()],
            label: "sh".to_string(),
            env: Vec::new(),
            target_user: None,
        };
        let started = std::time::Instant::now();
        let timeout_err = run_pty_with_timeout(
            stub_spec,
            Some(tmp_home_str.clone()),
            String::new(),
            Duration::from_millis(200),
        )
        .await
        .expect_err("expected blocking PTY stub to time out");
        assert!(
            timeout_err.contains("timed out") && !timeout_err.contains("reap join exceeded"),
            "unexpected timeout result: {timeout_err}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "timeout kill/reap took too long: {:?}",
            started.elapsed()
        );

        let _ = std::fs::remove_dir_all(&tmp_home);
    }

    #[cfg(windows)]
    #[test]
    fn windows_system_terminal_uses_trusted_launchers_and_disables_cwd_implicit_search() {
        let cmd_spec = resolve_shell_spec("cmd").unwrap();
        assert_eq!(
            cmd_spec.executable,
            crate::user_context::trusted_windows_cmd_path()
        );
        let ps_spec = resolve_shell_spec("powershell").unwrap();
        assert_eq!(
            ps_spec.executable,
            crate::user_context::trusted_windows_powershell_path()
        );

        let fallback_plan = crate::user_context::plan_windows_user_env(
            true,
            false,
            Some("k"),
            Some(r"C:\Users\k"),
            &[],
            Some(r"C:\Windows\system32\config\systemprofile"),
            None,
            Some(r"C:\Windows\system32;C:\Windows"),
            Some(r"C:\Users\k\project"),
            |_| true,
        );
        assert!(fallback_plan.env.contains(&(
            "NoDefaultCurrentDirectoryInExePath".to_string(),
            "1".to_string()
        )));
        let env_block = platform_pty::build_unicode_env_block(&fallback_plan.env);
        let decoded = String::from_utf16_lossy(&env_block);
        assert!(decoded.contains("NoDefaultCurrentDirectoryInExePath=1"));
    }
}
