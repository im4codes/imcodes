use crate::port_forward::crypto::{
    compute_key_confirmation_mac, verify_key_confirmation_mac, E2eIdentityContext,
    E2eTransportKeys,
};
use crate::port_forward::{
    PortForwardRole, PortForwardTransport, MAX_CONCURRENT_STREAMS_PER_TUNNEL, MAX_DATA_CHUNK_BYTES,
    MAX_STREAM_RECV_BUFFER_BYTES, PORT_FORWARD_MUX_HEADER_BYTES, PORT_FORWARD_MUX_VERSION,
    STREAM_WINDOW_BYTES, STREAM_WINDOW_REFILL_THRESHOLD_BYTES,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Notify};
use tokio::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum MuxFrameType {
    Open = 1,
    OpenOk = 2,
    OpenErr = 3,
    Data = 4,
    Eof = 5,
    Rst = 6,
    WindowUpdate = 7,
    Ping = 8,
    Pong = 9,
    KeyConfirm = 10,
    KeyConfirmAck = 11,
}

impl MuxFrameType {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Open),
            2 => Some(Self::OpenOk),
            3 => Some(Self::OpenErr),
            4 => Some(Self::Data),
            5 => Some(Self::Eof),
            6 => Some(Self::Rst),
            7 => Some(Self::WindowUpdate),
            8 => Some(Self::Ping),
            9 => Some(Self::Pong),
            10 => Some(Self::KeyConfirm),
            11 => Some(Self::KeyConfirmAck),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MuxFrame {
    pub frame_type: MuxFrameType,
    pub stream_id: u32,
    pub payload: Vec<u8>,
}

pub fn encode_mux_frame(
    frame_type: MuxFrameType,
    stream_id: u32,
    payload: &[u8],
) -> Result<Vec<u8>, &'static str> {
    if payload.len() > MAX_DATA_CHUNK_BYTES + 64 {
        return Err("mux_payload_too_large");
    }
    let mut frame = Vec::with_capacity(PORT_FORWARD_MUX_HEADER_BYTES + payload.len());
    frame.push(PORT_FORWARD_MUX_VERSION);
    frame.push(frame_type as u8);
    frame.extend_from_slice(&stream_id.to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    Ok(frame)
}

#[derive(Debug, Default)]
pub struct MuxAccumulator {
    buffer: Vec<u8>,
}

impl MuxAccumulator {
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<MuxFrame>, &'static str> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut offset = 0usize;
        while self.buffer.len() - offset >= PORT_FORWARD_MUX_HEADER_BYTES {
            let slice = &self.buffer[offset..];
            let version = slice[0];
            let frame_type = MuxFrameType::from_u8(slice[1]).ok_or("invalid_mux_header")?;
            if version != PORT_FORWARD_MUX_VERSION {
                return Err("invalid_mux_header");
            }
            let stream_id = u32::from_be_bytes(slice[2..6].try_into().unwrap());
            let payload_len = u32::from_be_bytes(slice[6..10].try_into().unwrap()) as usize;
            if payload_len > MAX_DATA_CHUNK_BYTES + 64 {
                return Err("mux_frame_too_large");
            }
            let total_len = PORT_FORWARD_MUX_HEADER_BYTES + payload_len;
            if slice.len() < total_len {
                break;
            }
            let payload = slice[PORT_FORWARD_MUX_HEADER_BYTES..total_len].to_vec();
            frames.push(MuxFrame {
                frame_type,
                stream_id,
                payload,
            });
            offset += total_len;
        }
        if offset > 0 {
            self.buffer.drain(0..offset);
        }
        Ok(frames)
    }

    pub fn reset(&mut self) {
        self.buffer.clear();
    }
}

pub trait PortForwardCarrier: Send + Sync {
    fn mode(&self) -> PortForwardTransport;
    fn send_mux_frame(&self, frame: Vec<u8>) -> bool;
    fn is_writable(&self) -> bool;
    fn close(&self, reason: &str);
}

#[derive(Debug)]
enum WriterCmd {
    Data(Vec<u8>),
    Eof,
}

struct StreamEntry {
    open_confirmed: Arc<AtomicBool>,
    open_notify: Arc<Notify>,
    send_credit: Arc<AtomicUsize>,
    credit_notify: Arc<Notify>,
    remote_available_credit: AtomicI64,
    recv_buffered_bytes: Arc<AtomicUsize>,
    eof_sent: Arc<AtomicBool>,
    eof_received: Arc<AtomicBool>,
    local_write_finished: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    writer_tx: mpsc::UnboundedSender<WriterCmd>,
    abort_tx: tokio::sync::watch::Sender<bool>,
}

pub struct PortForwardMuxSession {
    role: PortForwardRole,
    carrier: Arc<dyn PortForwardCarrier>,
    transport_keys: E2eTransportKeys,
    identity: E2eIdentityContext,
    target_host: Option<String>,
    target_port: Option<u16>,
    handshake_ms: u64,
    key_confirmed: AtomicBool,
    closed: AtomicBool,
    next_stream_id: AtomicU64,
    pub bytes_sent: AtomicU64,
    pub bytes_received: AtomicU64,
    streams: Mutex<HashMap<u32, Arc<StreamEntry>>>,
    drain_notify: Arc<Notify>,
    on_confirmed: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    on_closed: Mutex<Option<Box<dyn FnOnce(String) + Send>>>,
    on_stats: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    confirm_timer_abort: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
}

impl PortForwardMuxSession {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        role: PortForwardRole,
        carrier: Arc<dyn PortForwardCarrier>,
        transport_keys: E2eTransportKeys,
        identity: E2eIdentityContext,
        target_host: Option<String>,
        target_port: Option<u16>,
        handshake_ms: u64,
        on_confirmed: Box<dyn FnOnce() + Send>,
        on_closed: Box<dyn FnOnce(String) + Send>,
        on_stats: Option<Box<dyn Fn() + Send + Sync>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            role,
            carrier,
            transport_keys,
            identity,
            target_host,
            target_port,
            handshake_ms,
            key_confirmed: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            next_stream_id: AtomicU64::new(1),
            bytes_sent: AtomicU64::new(0),
            bytes_received: AtomicU64::new(0),
            streams: Mutex::new(HashMap::new()),
            drain_notify: Arc::new(Notify::new()),
            on_confirmed: Mutex::new(Some(on_confirmed)),
            on_closed: Mutex::new(Some(on_closed)),
            on_stats: Mutex::new(on_stats),
            confirm_timer_abort: Mutex::new(None),
        })
    }

    pub fn is_key_confirmed(&self) -> bool {
        self.key_confirmed.load(Ordering::Acquire)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub fn active_connections(&self) -> usize {
        self.streams.lock().map(|s| s.len()).unwrap_or(0)
    }

    fn notify_stats(&self) {
        if let Ok(guard) = self.on_stats.lock() {
            if let Some(ref cb) = *guard {
                cb();
            }
        }
    }

    pub fn start_key_confirmation(self: &Arc<Self>) {
        if self.is_closed() || self.is_key_confirmed() || self.role != PortForwardRole::Listen {
            return;
        }
        let mut timer_guard = self.confirm_timer_abort.lock().unwrap();
        if timer_guard.is_none() {
            let (tx, mut rx) = tokio::sync::watch::channel(false);
            *timer_guard = Some(tx);
            let me = Arc::clone(self);
            let ms = self.handshake_ms;
            tokio::spawn(async move {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(ms)) => {
                        if !me.is_key_confirmed() && !me.is_closed() {
                            me.carrier.close("key_confirm_timeout");
                        }
                    }
                    _ = rx.changed() => {}
                }
            });
        }
        drop(timer_guard);

        let tag = compute_key_confirmation_mac(
            &self.transport_keys.confirm_l2t_key,
            &self.identity,
            "l2t",
        );
        if let Ok(frame) = encode_mux_frame(MuxFrameType::KeyConfirm, 0, &tag) {
            self.carrier.send_mux_frame(frame);
        }
    }

    pub fn on_carrier_drain(&self) {
        if self.is_closed() {
            return;
        }
        self.drain_notify.notify_waiters();
        if let Ok(guard) = self.streams.lock() {
            for entry in guard.values() {
                entry.credit_notify.notify_waiters();
            }
        }
    }

    pub fn on_carrier_closed(&self, reason: &str) {
        self.close_all(reason);
    }

    pub fn close_all(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut guard) = self.confirm_timer_abort.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(true);
            }
        }
        let drained: Vec<Arc<StreamEntry>> = {
            let mut guard = self.streams.lock().unwrap();
            guard.drain().map(|(_, v)| v).collect()
        };
        for entry in drained {
            entry.closed.store(true, Ordering::Release);
            let _ = entry.abort_tx.send(true);
            entry.open_notify.notify_waiters();
            entry.credit_notify.notify_waiters();
        }
        self.drain_notify.notify_waiters();
        if let Ok(mut cb_guard) = self.on_closed.lock() {
            if let Some(cb) = cb_guard.take() {
                drop(cb_guard);
                cb(reason.to_string());
            }
        }
        self.notify_stats();
    }

    fn destroy_stream(&self, stream_id: u32) {
        let removed = {
            let mut guard = self.streams.lock().unwrap();
            guard.remove(&stream_id)
        };
        if let Some(entry) = removed {
            entry.closed.store(true, Ordering::Release);
            let _ = entry.abort_tx.send(true);
            entry.open_notify.notify_waiters();
            entry.credit_notify.notify_waiters();
            self.notify_stats();
        }
    }

    fn maybe_close_half_open_stream(self: &Arc<Self>, stream_id: u32, entry: &StreamEntry) {
        if entry.closed.load(Ordering::Acquire) {
            return;
        }
        if entry.eof_sent.load(Ordering::Acquire)
            && entry.eof_received.load(Ordering::Acquire)
            && entry.local_write_finished.load(Ordering::Acquire)
        {
            self.destroy_stream(stream_id);
        }
    }

    pub fn accept_client_socket(self: &Arc<Self>, socket: TcpStream) {
        if self.is_closed() || !self.is_key_confirmed() || self.role != PortForwardRole::Listen {
            drop(socket);
            return;
        }
        let stream_id = self.next_stream_id.fetch_add(1, Ordering::Relaxed) as u32;
        let _ = socket.set_nodelay(true);
        let (writer_tx, writer_rx) = mpsc::unbounded_channel();
        let (abort_tx, abort_rx) = tokio::sync::watch::channel(false);
        let entry = Arc::new(StreamEntry {
            open_confirmed: Arc::new(AtomicBool::new(false)),
            open_notify: Arc::new(Notify::new()),
            send_credit: Arc::new(AtomicUsize::new(STREAM_WINDOW_BYTES)),
            credit_notify: Arc::new(Notify::new()),
            remote_available_credit: AtomicI64::new(STREAM_WINDOW_BYTES as i64),
            recv_buffered_bytes: Arc::new(AtomicUsize::new(0)),
            eof_sent: Arc::new(AtomicBool::new(false)),
            eof_received: Arc::new(AtomicBool::new(false)),
            local_write_finished: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
            writer_tx,
            abort_tx,
        });

        {
            let mut guard = self.streams.lock().unwrap();
            if guard.len() >= MAX_CONCURRENT_STREAMS_PER_TUNNEL {
                drop(socket);
                return;
            }
            guard.insert(stream_id, Arc::clone(&entry));
        }

        let (read_half, write_half) = socket.into_split();
        self.spawn_stream_io_tasks(stream_id, Arc::clone(&entry), read_half, write_half, writer_rx, abort_rx);

        if let Ok(frame) = encode_mux_frame(MuxFrameType::Open, stream_id, &[]) {
            self.carrier.send_mux_frame(frame);
        }
        self.notify_stats();
    }

    fn spawn_stream_io_tasks(
        self: &Arc<Self>,
        stream_id: u32,
        entry: Arc<StreamEntry>,
        mut read_half: tokio::net::tcp::OwnedReadHalf,
        mut write_half: tokio::net::tcp::OwnedWriteHalf,
        mut writer_rx: mpsc::UnboundedReceiver<WriterCmd>,
        mut abort_rx: tokio::sync::watch::Receiver<bool>,
    ) {
        // Outgoing TCP -> MUX DATA/EOF reader task
        let me_read = Arc::clone(self);
        let entry_read = Arc::clone(&entry);
        let mut abort_read = abort_rx.clone();
        tokio::spawn(async move {
            while !entry_read.open_confirmed.load(Ordering::Acquire) {
                if entry_read.closed.load(Ordering::Acquire) || me_read.is_closed() {
                    return;
                }
                tokio::select! {
                    _ = entry_read.open_notify.notified() => {}
                    _ = abort_read.changed() => return,
                }
            }

            let mut buf = vec![0u8; MAX_DATA_CHUNK_BYTES];
            loop {
                if entry_read.closed.load(Ordering::Acquire) || me_read.is_closed() {
                    break;
                }
                while entry_read.send_credit.load(Ordering::Acquire) == 0 || !me_read.carrier.is_writable() {
                    if entry_read.closed.load(Ordering::Acquire) || me_read.is_closed() {
                        return;
                    }
                    tokio::select! {
                        _ = entry_read.credit_notify.notified() => {}
                        _ = me_read.drain_notify.notified() => {}
                        _ = abort_read.changed() => return,
                    }
                }
                let avail = entry_read
                    .send_credit
                    .load(Ordering::Acquire)
                    .min(MAX_DATA_CHUNK_BYTES);
                if avail == 0 {
                    continue;
                }
                let read_res = tokio::select! {
                    r = read_half.read(&mut buf[..avail]) => r,
                    _ = abort_read.changed() => return,
                };
                match read_res {
                    Ok(0) => {
                        if !entry_read.eof_sent.swap(true, Ordering::AcqRel) {
                            if let Ok(frame) = encode_mux_frame(MuxFrameType::Eof, stream_id, &[]) {
                                me_read.carrier.send_mux_frame(frame);
                            }
                            me_read.maybe_close_half_open_stream(stream_id, &entry_read);
                        }
                        break;
                    }
                    Ok(n) => {
                        entry_read.send_credit.fetch_sub(n, Ordering::AcqRel);
                        me_read.bytes_sent.fetch_add(n as u64, Ordering::Relaxed);
                        if let Ok(frame) = encode_mux_frame(MuxFrameType::Data, stream_id, &buf[..n]) {
                            me_read.carrier.send_mux_frame(frame);
                        }
                    }
                    Err(_) => {
                        if !entry_read.closed.load(Ordering::Acquire) {
                            if let Ok(frame) = encode_mux_frame(MuxFrameType::Rst, stream_id, &[]) {
                                me_read.carrier.send_mux_frame(frame);
                            }
                            me_read.destroy_stream(stream_id);
                        }
                        break;
                    }
                }
            }
        });

        // Incoming MUX DATA/EOF -> TCP writer task
        let me_write = Arc::clone(self);
        let entry_write = Arc::clone(&entry);
        tokio::spawn(async move {
            let mut pending_ack: usize = 0;
            loop {
                let cmd = tokio::select! {
                    c = writer_rx.recv() => c,
                    _ = abort_rx.changed() => break,
                };
                let Some(cmd) = cmd else {
                    break;
                };
                match cmd {
                    WriterCmd::Data(chunk) => {
                        let len = chunk.len();
                        let write_res = tokio::select! {
                            r = write_half.write_all(&chunk) => r,
                            _ = abort_rx.changed() => break,
                        };
                        entry_write.recv_buffered_bytes.fetch_sub(len, Ordering::AcqRel);
                        if write_res.is_err() {
                            if !entry_write.closed.load(Ordering::Acquire) {
                                if let Ok(frame) = encode_mux_frame(MuxFrameType::Rst, stream_id, &[]) {
                                    me_write.carrier.send_mux_frame(frame);
                                }
                                me_write.destroy_stream(stream_id);
                            }
                            break;
                        }
                        pending_ack += len;
                        let cur_remote_credit = entry_write
                            .remote_available_credit
                            .load(Ordering::Acquire);
                        let queue_empty = writer_rx.is_empty();
                        let should_flush = pending_ack >= STREAM_WINDOW_REFILL_THRESHOLD_BYTES
                            || (queue_empty
                                && cur_remote_credit
                                    < STREAM_WINDOW_REFILL_THRESHOLD_BYTES as i64);
                        if should_flush && pending_ack > 0 {
                            let max_refill =
                                (STREAM_WINDOW_BYTES as i64 - cur_remote_credit).max(0) as usize;
                            let credit = pending_ack.min(max_refill);
                            if credit > 0 {
                                entry_write
                                    .remote_available_credit
                                    .fetch_add(credit as i64, Ordering::AcqRel);
                                pending_ack -= credit;
                                if let Ok(frame) = encode_mux_frame(
                                    MuxFrameType::WindowUpdate,
                                    stream_id,
                                    &(credit as u32).to_be_bytes(),
                                ) {
                                    me_write.carrier.send_mux_frame(frame);
                                }
                            }
                        }
                    }
                    WriterCmd::Eof => {
                        let _ = write_half.shutdown().await;
                        entry_write.local_write_finished.store(true, Ordering::Release);
                        me_write.maybe_close_half_open_stream(stream_id, &entry_write);
                        break;
                    }
                }
            }
        });
    }

    pub fn handle_mux_frame(self: &Arc<Self>, frame: MuxFrame) {
        if self.is_closed() {
            return;
        }
        match frame.frame_type {
            MuxFrameType::KeyConfirm => {
                if self.role != PortForwardRole::Target || self.is_key_confirmed() {
                    self.carrier.close("unexpected_key_confirm");
                    return;
                }
                if !verify_key_confirmation_mac(
                    &self.transport_keys.confirm_l2t_key,
                    &self.identity,
                    "l2t",
                    &frame.payload,
                ) {
                    self.carrier.close("key_confirm_failed");
                    return;
                }
                self.key_confirmed.store(true, Ordering::Release);
                let ack = compute_key_confirmation_mac(
                    &self.transport_keys.confirm_t2l_key,
                    &self.identity,
                    "t2l",
                );
                if let Ok(f) = encode_mux_frame(MuxFrameType::KeyConfirmAck, 0, &ack) {
                    self.carrier.send_mux_frame(f);
                }
                if let Ok(mut guard) = self.on_confirmed.lock() {
                    if let Some(cb) = guard.take() {
                        drop(guard);
                        cb();
                    }
                }
            }
            MuxFrameType::KeyConfirmAck => {
                if self.role != PortForwardRole::Listen || self.is_key_confirmed() {
                    self.carrier.close("unexpected_key_confirm_ack");
                    return;
                }
                if !verify_key_confirmation_mac(
                    &self.transport_keys.confirm_t2l_key,
                    &self.identity,
                    "t2l",
                    &frame.payload,
                ) {
                    self.carrier.close("key_confirm_failed");
                    return;
                }
                if let Ok(mut guard) = self.confirm_timer_abort.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(true);
                    }
                }
                self.key_confirmed.store(true, Ordering::Release);
                if let Ok(mut guard) = self.on_confirmed.lock() {
                    if let Some(cb) = guard.take() {
                        drop(guard);
                        cb();
                    }
                }
            }
            _ => {
                if !self.is_key_confirmed() {
                    self.carrier.close("unconfirmed_mux_frame");
                    return;
                }
                self.handle_confirmed_frame(frame);
            }
        }
    }

    fn handle_confirmed_frame(self: &Arc<Self>, frame: MuxFrame) {
        let stream_id = frame.stream_id;
        match frame.frame_type {
            MuxFrameType::Ping => {
                if let Ok(pong) = encode_mux_frame(MuxFrameType::Pong, stream_id, &frame.payload) {
                    self.carrier.send_mux_frame(pong);
                }
            }
            MuxFrameType::Pong => {}
            MuxFrameType::Open => {
                if self.role != PortForwardRole::Target {
                    return;
                }
                let (Some(host), Some(port)) = (self.target_host.clone(), self.target_port) else {
                    return;
                };
                let (writer_tx, writer_rx) = mpsc::unbounded_channel();
                let (abort_tx, abort_rx) = tokio::sync::watch::channel(false);
                let entry = Arc::new(StreamEntry {
                    open_confirmed: Arc::new(AtomicBool::new(false)),
                    open_notify: Arc::new(Notify::new()),
                    send_credit: Arc::new(AtomicUsize::new(STREAM_WINDOW_BYTES)),
                    credit_notify: Arc::new(Notify::new()),
                    remote_available_credit: AtomicI64::new(STREAM_WINDOW_BYTES as i64),
                    recv_buffered_bytes: Arc::new(AtomicUsize::new(0)),
                    eof_sent: Arc::new(AtomicBool::new(false)),
                    eof_received: Arc::new(AtomicBool::new(false)),
                    local_write_finished: Arc::new(AtomicBool::new(false)),
                    closed: Arc::new(AtomicBool::new(false)),
                    writer_tx,
                    abort_tx,
                });

                {
                    let mut guard = self.streams.lock().unwrap();
                    if guard.contains_key(&stream_id)
                        || guard.len() >= MAX_CONCURRENT_STREAMS_PER_TUNNEL
                    {
                        drop(guard);
                        if let Ok(err) = encode_mux_frame(MuxFrameType::OpenErr, stream_id, &[]) {
                            self.carrier.send_mux_frame(err);
                        }
                        return;
                    }
                    guard.insert(stream_id, Arc::clone(&entry));
                }
                self.notify_stats();

                let me = Arc::clone(self);
                let mut abort_conn = abort_rx.clone();
                tokio::spawn(async move {
                    let conn_res = tokio::select! {
                        r = TcpStream::connect((host.as_str(), port)) => r,
                        _ = abort_conn.changed() => return,
                    };
                    match conn_res {
                        Ok(sock) => {
                            if me.is_closed() || entry.closed.load(Ordering::Acquire) {
                                return;
                            }
                            let _ = sock.set_nodelay(true);
                            let (read_half, write_half) = sock.into_split();
                            if let Ok(ok_frame) = encode_mux_frame(MuxFrameType::OpenOk, stream_id, &[]) {
                                me.carrier.send_mux_frame(ok_frame);
                            }
                            entry.open_confirmed.store(true, Ordering::Release);
                            entry.open_notify.notify_waiters();
                            me.spawn_stream_io_tasks(
                                stream_id,
                                Arc::clone(&entry),
                                read_half,
                                write_half,
                                writer_rx,
                                abort_rx,
                            );
                        }
                        Err(_) => {
                            if !me.is_closed() && !entry.closed.load(Ordering::Acquire) {
                                if let Ok(err_frame) = encode_mux_frame(MuxFrameType::OpenErr, stream_id, &[]) {
                                    me.carrier.send_mux_frame(err_frame);
                                }
                                me.destroy_stream(stream_id);
                            }
                        }
                    }
                });
            }
            MuxFrameType::OpenOk => {
                if self.role != PortForwardRole::Listen {
                    return;
                }
                let guard = self.streams.lock().unwrap();
                if let Some(entry) = guard.get(&stream_id) {
                    if !entry.closed.load(Ordering::Acquire)
                        && !entry.open_confirmed.swap(true, Ordering::AcqRel)
                    {
                        entry.open_notify.notify_waiters();
                    }
                }
            }
            MuxFrameType::OpenErr | MuxFrameType::Rst => {
                self.destroy_stream(stream_id);
            }
            MuxFrameType::Data => {
                let len = frame.payload.len();
                let target_entry: Option<Arc<StreamEntry>> = {
                    let guard = self.streams.lock().unwrap();
                    if let Some(entry_arc) = guard.get(&stream_id) {
                        if entry_arc.closed.load(Ordering::Acquire) {
                            None
                        } else {
                            let prev_credit = entry_arc
                                .remote_available_credit
                                .fetch_sub(len as i64, Ordering::AcqRel);
                            let next_credit = prev_credit - len as i64;
                            let next_buf = entry_arc.recv_buffered_bytes.load(Ordering::Acquire) + len;
                            if next_credit < -(MAX_DATA_CHUNK_BYTES as i64)
                                || next_buf > MAX_STREAM_RECV_BUFFER_BYTES
                            {
                                drop(guard);
                                if let Ok(rst) = encode_mux_frame(MuxFrameType::Rst, stream_id, &[]) {
                                    self.carrier.send_mux_frame(rst);
                                }
                                self.destroy_stream(stream_id);
                                return;
                            }
                            Some(Arc::clone(entry_arc))
                        }
                    } else {
                        None
                    }
                };
                if let Some(entry) = target_entry {
                    entry.recv_buffered_bytes.fetch_add(len, Ordering::AcqRel);
                    self.bytes_received.fetch_add(len as u64, Ordering::Relaxed);
                    let _ = entry.writer_tx.send(WriterCmd::Data(frame.payload));
                }
            }
            MuxFrameType::WindowUpdate => {
                if frame.payload.len() < 4 {
                    return;
                }
                let credit = u32::from_be_bytes(frame.payload[0..4].try_into().unwrap()) as usize;
                if credit == 0 {
                    return;
                }
                let guard = self.streams.lock().unwrap();
                if let Some(entry) = guard.get(&stream_id) {
                    if !entry.closed.load(Ordering::Acquire) {
                        let _ = entry.send_credit.fetch_update(
                            Ordering::AcqRel,
                            Ordering::Acquire,
                            |cur| Some((cur.saturating_add(credit)).min(STREAM_WINDOW_BYTES * 2)),
                        );
                        entry.credit_notify.notify_waiters();
                    }
                }
            }
            MuxFrameType::Eof => {
                let guard = self.streams.lock().unwrap();
                if let Some(entry) = guard.get(&stream_id).cloned() {
                    drop(guard);
                    if !entry.closed.load(Ordering::Acquire) {
                        entry.eof_received.store(true, Ordering::Release);
                        let _ = entry.writer_tx.send(WriterCmd::Eof);
                        self.maybe_close_half_open_stream(stream_id, &entry);
                    }
                }
            }
            MuxFrameType::KeyConfirm | MuxFrameType::KeyConfirmAck => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mux_frame_codec_matches_shared_10_byte_layout() {
        let encoded = encode_mux_frame(MuxFrameType::Data, 0x0102_0304, b"hello").unwrap();
        assert_eq!(encoded.len(), 15);
        assert_eq!(
            encoded,
            vec![1, 4, 0x01, 0x02, 0x03, 0x04, 0, 0, 0, 5, b'h', b'e', b'l', b'l', b'o']
        );

        let mut acc = MuxAccumulator::default();
        assert!(acc.push(&encoded[..7]).unwrap().is_empty());
        let frames = acc.push(&encoded[7..]).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].frame_type, MuxFrameType::Data);
        assert_eq!(frames[0].stream_id, 0x0102_0304);
        assert_eq!(frames[0].payload, b"hello");
    }

    #[test]
    fn mux_accumulator_rejects_bad_version_or_oversize() {
        let mut acc = MuxAccumulator::default();
        assert_eq!(
            acc.push(&[2, 4, 0, 0, 0, 1, 0, 0, 0, 0]),
            Err("invalid_mux_header")
        );
        acc.reset();
        let too_big = (MAX_DATA_CHUNK_BYTES as u32 + 65).to_be_bytes();
        let mut hdr = vec![1, 4, 0, 0, 0, 1];
        hdr.extend_from_slice(&too_big);
        assert_eq!(acc.push(&hdr), Err("mux_frame_too_large"));
    }

    struct DummyCarrier {
        frames: Mutex<Vec<Vec<u8>>>,
        closed_reason: Mutex<Option<String>>,
    }

    impl DummyCarrier {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                frames: Mutex::new(Vec::new()),
                closed_reason: Mutex::new(None),
            })
        }
    }

    impl PortForwardCarrier for DummyCarrier {
        fn mode(&self) -> PortForwardTransport {
            PortForwardTransport::Relay
        }

        fn send_mux_frame(&self, frame: Vec<u8>) -> bool {
            self.frames.lock().unwrap().push(frame);
            true
        }

        fn is_writable(&self) -> bool {
            true
        }

        fn close(&self, reason: &str) {
            *self.closed_reason.lock().unwrap() = Some(reason.to_string());
        }
    }

    #[tokio::test]
    async fn mux_session_rejects_business_frame_before_key_confirm() {
        use crate::port_forward::crypto::{
            compute_ecdh_shared_secret, compute_key_confirmation_mac, derive_e2e_transport_keys,
            generate_ephemeral_ecdh_keypair,
        };
        use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
        use base64::Engine;
        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([7u8; 32]);
        let id = E2eIdentityContext {
            tunnel_id: "tun-test-1234567890".to_string(),
            listen_server_id: "l1".to_string(),
            target_server_id: "t1".to_string(),
            listen_public_key: a.public_key_b64,
            target_public_key: b.public_key_b64,
            listen_identity_public_key: "id1".to_string(),
            target_identity_public_key: "id2".to_string(),
            transport_mode: PortForwardTransport::Relay,
        };
        let keys = derive_e2e_transport_keys(&ecdh, &cap, &id, "").unwrap();
        let carrier = DummyCarrier::new();
        let mux = PortForwardMuxSession::new(
            PortForwardRole::Target,
            carrier.clone(),
            keys.clone(),
            id.clone(),
            Some("127.0.0.1".to_string()),
            Some(8080),
            5_000,
            Box::new(|| {}),
            Box::new(|_| {}),
            None,
        );
        mux.handle_mux_frame(MuxFrame {
            frame_type: MuxFrameType::Open,
            stream_id: 1,
            payload: vec![],
        });
        assert_eq!(
            carrier.closed_reason.lock().unwrap().as_deref(),
            Some("unconfirmed_mux_frame")
        );

        let carrier2 = DummyCarrier::new();
        let mux2 = PortForwardMuxSession::new(
            PortForwardRole::Target,
            carrier2.clone(),
            keys.clone(),
            id.clone(),
            Some("127.0.0.1".to_string()),
            Some(8080),
            5_000,
            Box::new(|| {}),
            Box::new(|_| {}),
            None,
        );
        let mac = compute_key_confirmation_mac(&keys.confirm_l2t_key, &id, "l2t").to_vec();
        mux2.handle_mux_frame(MuxFrame {
            frame_type: MuxFrameType::KeyConfirm,
            stream_id: 0,
            payload: mac,
        });
        assert!(mux2.is_key_confirmed());
        assert_eq!(carrier2.frames.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn enforces_max_concurrent_streams_per_tunnel() {
        use crate::port_forward::crypto::{
            compute_ecdh_shared_secret, compute_key_confirmation_mac, derive_e2e_transport_keys,
            generate_ephemeral_ecdh_keypair,
        };
        use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
        use base64::Engine;

        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([8u8; 32]);
        let id = E2eIdentityContext {
            tunnel_id: "tun-limit-streams-12".to_string(),
            listen_server_id: "l1".to_string(),
            target_server_id: "t1".to_string(),
            listen_public_key: a.public_key_b64,
            target_public_key: b.public_key_b64,
            listen_identity_public_key: "id1".to_string(),
            target_identity_public_key: "id2".to_string(),
            transport_mode: PortForwardTransport::Relay,
        };
        let keys = derive_e2e_transport_keys(&ecdh, &cap, &id, "").unwrap();

        // Bind a dummy target listener so OPEN connects cleanly
        let srv = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        let carrier = DummyCarrier::new();
        let mux = PortForwardMuxSession::new(
            PortForwardRole::Target,
            carrier.clone(),
            keys.clone(),
            id.clone(),
            Some("127.0.0.1".to_string()),
            Some(port),
            5_000,
            Box::new(|| {}),
            Box::new(|_| {}),
            None,
        );
        let mac = compute_key_confirmation_mac(&keys.confirm_l2t_key, &id, "l2t").to_vec();
        mux.handle_mux_frame(MuxFrame {
            frame_type: MuxFrameType::KeyConfirm,
            stream_id: 0,
            payload: mac,
        });
        assert!(mux.is_key_confirmed());
        carrier.frames.lock().unwrap().clear();

        // Open MAX_CONCURRENT_STREAMS_PER_TUNNEL (64) streams
        for stream_id in 1..=(MAX_CONCURRENT_STREAMS_PER_TUNNEL as u32) {
            mux.handle_mux_frame(MuxFrame {
                frame_type: MuxFrameType::Open,
                stream_id,
                payload: vec![],
            });
        }
        assert_eq!(mux.active_connections(), MAX_CONCURRENT_STREAMS_PER_TUNNEL);

        // 65th OPEN must immediately emit OPEN_ERR for stream 65
        mux.handle_mux_frame(MuxFrame {
            frame_type: MuxFrameType::Open,
            stream_id: (MAX_CONCURRENT_STREAMS_PER_TUNNEL as u32) + 1,
            payload: vec![],
        });
        let frames = carrier.frames.lock().unwrap();
        assert!(frames.iter().any(|raw| {
            let mut acc = MuxAccumulator::default();
            acc.push(raw).unwrap().into_iter().any(|f| {
                f.frame_type == MuxFrameType::OpenErr
                    && f.stream_id == (MAX_CONCURRENT_STREAMS_PER_TUNNEL as u32) + 1
            })
        }));
        mux.close_all("test_done");
    }
}
