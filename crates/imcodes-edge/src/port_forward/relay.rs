use crate::port_forward::crypto::{decrypt_aes_gcm, encrypt_aes_gcm, E2eTransportKeys};
use crate::port_forward::mux::{MuxAccumulator, MuxFrame, PortForwardCarrier};
use crate::port_forward::{
    PortForwardRole, PortForwardTransport, RELAY_WS_HARD_CAP_BYTES, RELAY_WS_HIGH_WATER_BYTES,
    RELAY_WS_LOW_WATER_BYTES,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tokio::time::Duration;

pub const RELAY_DIR_L2T: u32 = 0x524c4c54;
pub const RELAY_DIR_T2L: u32 = 0x524c544c;
pub const RELAY_HEADER_BYTES: usize = 8;
pub const RELAY_MAX_REORDER_BUFFER: usize = 64;
pub const RELAY_SEQ_GAP_TIMEOUT_MS: u64 = 10_000;

pub type RelayFrameHandler = Arc<dyn Fn(Vec<MuxFrame>) + Send + Sync>;
pub type RelayCloseHandler = Arc<dyn Fn(&str) + Send + Sync>;
pub type RelayDrainHandler = Arc<dyn Fn() + Send + Sync>;

struct RxState {
    expected_rx_seq: u64,
    reorder: BTreeMap<u64, Vec<u8>>,
    accumulator: MuxAccumulator,
    gap_timer_abort: Option<tokio::sync::watch::Sender<bool>>,
}

pub struct RelayTransport {
    tunnel_id: String,
    role: PortForwardRole,
    keys: E2eTransportKeys,
    ws_tx: mpsc::UnboundedSender<Value>,
    ws_buffered_bytes: Arc<AtomicUsize>,
    next_tx_seq: Mutex<u64>,
    cluster_paused: AtomicBool,
    ws_backpressured: AtomicBool,
    closed: AtomicBool,
    rx_state: Mutex<RxState>,
    on_frames: Mutex<Option<RelayFrameHandler>>,
    on_close: Mutex<Option<RelayCloseHandler>>,
    on_drain: Mutex<Option<RelayDrainHandler>>,
}

impl RelayTransport {
    pub fn new(
        tunnel_id: String,
        role: PortForwardRole,
        keys: E2eTransportKeys,
        ws_tx: mpsc::UnboundedSender<Value>,
        ws_buffered_bytes: Arc<AtomicUsize>,
    ) -> Arc<Self> {
        Arc::new(Self {
            tunnel_id,
            role,
            keys,
            ws_tx,
            ws_buffered_bytes,
            next_tx_seq: Mutex::new(1),
            cluster_paused: AtomicBool::new(false),
            ws_backpressured: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            rx_state: Mutex::new(RxState {
                expected_rx_seq: 1,
                reorder: BTreeMap::new(),
                accumulator: MuxAccumulator::default(),
                gap_timer_abort: None,
            }),
            on_frames: Mutex::new(None),
            on_close: Mutex::new(None),
            on_drain: Mutex::new(None),
        })
    }

    pub fn set_handlers(
        &self,
        on_frames: RelayFrameHandler,
        on_close: RelayCloseHandler,
        on_drain: RelayDrainHandler,
    ) {
        *self.on_frames.lock().unwrap() = Some(on_frames);
        *self.on_close.lock().unwrap() = Some(on_close);
        *self.on_drain.lock().unwrap() = Some(on_drain);
    }

    pub fn set_cluster_paused(&self, paused: bool) {
        let was_writable = self.is_writable();
        self.cluster_paused.store(paused, Ordering::Release);
        if !paused && !was_writable && self.is_writable() {
            self.notify_drain();
        }
    }

    pub fn notify_ws_flushed(&self) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let buffered = self.ws_buffered_bytes.load(Ordering::Relaxed);
        if self.ws_backpressured.load(Ordering::Acquire) && buffered <= RELAY_WS_LOW_WATER_BYTES {
            self.ws_backpressured.store(false, Ordering::Release);
            if self.is_writable() {
                self.notify_drain();
            }
        }
    }

    fn notify_drain(&self) {
        let cb = self.on_drain.lock().unwrap().as_ref().cloned();
        if let Some(cb) = cb {
            cb();
        }
    }

    pub fn handle_inbound_relay_frame(self: &Arc<Self>, data_b64: &str) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let Ok(raw) = STANDARD.decode(data_b64) else {
            return false;
        };
        if raw.len() <= RELAY_HEADER_BYTES + 16 {
            return false;
        }
        let seq = u64::from_be_bytes(raw[0..RELAY_HEADER_BYTES].try_into().unwrap());
        {
            let state = self.rx_state.lock().unwrap();
            if seq == 0
                || seq < state.expected_rx_seq
                || seq >= state.expected_rx_seq + RELAY_MAX_REORDER_BUFFER as u64
                || state.reorder.contains_key(&seq)
            {
                return false;
            }
        }

        let (dir_tag, rx_key) = match self.role {
            PortForwardRole::Listen => (RELAY_DIR_T2L, &self.keys.target_to_listen_key),
            PortForwardRole::Target => (RELAY_DIR_L2T, &self.keys.listen_to_target_key),
        };
        let aad = format!("{}:relay:{}", self.tunnel_id, seq);
        let Some(plaintext) = decrypt_aes_gcm(
            rx_key,
            dir_tag,
            seq,
            aad.as_bytes(),
            &raw[RELAY_HEADER_BYTES..],
        ) else {
            return false;
        };

        let mut decoded_frames = Vec::new();
        let mut need_start_gap_timer = false;
        let mut overflow = false;
        let mut parse_err = false;

        {
            let mut state = self.rx_state.lock().unwrap();
            if seq < state.expected_rx_seq || state.reorder.contains_key(&seq) {
                return false;
            }
            if seq == state.expected_rx_seq {
                match state.accumulator.push(&plaintext) {
                    Ok(mut frames) => decoded_frames.append(&mut frames),
                    Err(_) => parse_err = true,
                }
                if !parse_err {
                    state.expected_rx_seq += 1;
                    loop {
                        let next_seq = state.expected_rx_seq;
                        let Some(buffered_plain) = state.reorder.remove(&next_seq) else {
                            break;
                        };
                        match state.accumulator.push(&buffered_plain) {
                            Ok(mut frames) => decoded_frames.append(&mut frames),
                            Err(_) => {
                                parse_err = true;
                                break;
                            }
                        }
                        state.expected_rx_seq += 1;
                    }
                }
                if state.reorder.is_empty() {
                    if let Some(tx) = state.gap_timer_abort.take() {
                        let _ = tx.send(true);
                    }
                }
            } else if state.reorder.len() >= RELAY_MAX_REORDER_BUFFER {
                overflow = true;
            } else {
                state.reorder.insert(seq, plaintext);
                if state.gap_timer_abort.is_none() {
                    need_start_gap_timer = true;
                }
            }
        }

        if parse_err {
            self.close("relay_mux_parse_error");
            return false;
        }
        if overflow {
            self.close("relay_reorder_overflow");
            return false;
        }

        if need_start_gap_timer {
            let expected_at_start = self.rx_state.lock().unwrap().expected_rx_seq;
            let (abort_tx, mut abort_rx) = tokio::sync::watch::channel(false);
            let mut state = self.rx_state.lock().unwrap();
            if !state.reorder.is_empty() && state.gap_timer_abort.is_none() {
                state.gap_timer_abort = Some(abort_tx);
                let me = Arc::clone(self);
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(RELAY_SEQ_GAP_TIMEOUT_MS)) => {
                            if !me.closed.load(Ordering::Acquire) {
                                let stuck = {
                                    let guard = me.rx_state.lock().unwrap();
                                    !guard.reorder.is_empty() && guard.expected_rx_seq == expected_at_start
                                };
                                if stuck {
                                    me.close("relay_seq_gap_timeout");
                                }
                            }
                        }
                        _ = abort_rx.changed() => {}
                    }
                });
            }
        }

        if !decoded_frames.is_empty() {
            let cb = self.on_frames.lock().unwrap().as_ref().cloned();
            if let Some(cb) = cb {
                cb(decoded_frames);
            }
        }
        true
    }
}

impl PortForwardCarrier for RelayTransport {
    fn mode(&self) -> PortForwardTransport {
        PortForwardTransport::Relay
    }

    fn send_mux_frame(&self, frame: Vec<u8>) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let buffered = self.ws_buffered_bytes.load(Ordering::Relaxed);
        if buffered >= RELAY_WS_HARD_CAP_BYTES {
            self.close("relay_ws_buffer_overflow");
            return false;
        }

        let ws_send_ok = {
            let mut tx_seq = self.next_tx_seq.lock().unwrap();
            let seq = *tx_seq;
            *tx_seq += 1;
            let (dir_tag, tx_key) = match self.role {
                PortForwardRole::Listen => (RELAY_DIR_L2T, &self.keys.listen_to_target_key),
                PortForwardRole::Target => (RELAY_DIR_T2L, &self.keys.target_to_listen_key),
            };
            let aad = format!("{}:relay:{}", self.tunnel_id, seq);
            let Ok(encrypted) = encrypt_aes_gcm(tx_key, dir_tag, seq, aad.as_bytes(), &frame)
            else {
                return false;
            };

            let mut packet = Vec::with_capacity(RELAY_HEADER_BYTES + encrypted.len());
            packet.extend_from_slice(&seq.to_be_bytes());
            packet.extend_from_slice(&encrypted);
            let data_b64 = STANDARD.encode(packet);

            let msg = json!({
                "type": "port_forward.relay_frame",
                "tunnelId": self.tunnel_id,
                "data": data_b64,
            });
            let estimated_len = msg.to_string().len();
            self.ws_buffered_bytes
                .fetch_add(estimated_len, Ordering::Relaxed);
            if self.ws_tx.send(msg).is_err() {
                self.ws_buffered_bytes
                    .fetch_sub(estimated_len, Ordering::Relaxed);
                false
            } else {
                true
            }
        };
        if !ws_send_ok {
            self.close("relay_ws_closed");
            return false;
        }
        if self.ws_buffered_bytes.load(Ordering::Relaxed) >= RELAY_WS_HIGH_WATER_BYTES {
            self.ws_backpressured.store(true, Ordering::Release);
        }
        self.is_writable()
    }

    fn is_writable(&self) -> bool {
        if self.closed.load(Ordering::Acquire) || self.cluster_paused.load(Ordering::Acquire) {
            return false;
        }
        let buffered = self.ws_buffered_bytes.load(Ordering::Relaxed);
        if self.ws_backpressured.load(Ordering::Acquire) {
            buffered <= RELAY_WS_LOW_WATER_BYTES
        } else {
            buffered < RELAY_WS_HIGH_WATER_BYTES
        }
    }

    fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        {
            let mut state = self.rx_state.lock().unwrap();
            if let Some(tx) = state.gap_timer_abort.take() {
                let _ = tx.send(true);
            }
            state.reorder.clear();
            state.accumulator.reset();
        }
        let cb = self.on_close.lock().unwrap().take();
        if let Some(cb) = cb {
            cb(reason);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::port_forward::crypto::{
        compute_ecdh_shared_secret, derive_e2e_transport_keys, generate_ephemeral_ecdh_keypair,
        E2eIdentityContext,
    };
    use crate::port_forward::mux::{encode_mux_frame, MuxFrameType};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;

    fn test_keys_and_ctx() -> E2eTransportKeys {
        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([9u8; 32]);
        let ctx = E2eIdentityContext {
            tunnel_id: "tun-relay-1234567890".to_string(),
            listen_server_id: "l1".to_string(),
            target_server_id: "t1".to_string(),
            listen_public_key: a.public_key_b64,
            target_public_key: b.public_key_b64,
            listen_identity_public_key: "id1".to_string(),
            target_identity_public_key: "id2".to_string(),
            transport_mode: PortForwardTransport::Relay,
        };
        derive_e2e_transport_keys(&ecdh, &cap, &ctx, "").unwrap()
    }

    #[tokio::test]
    async fn relay_transport_encrypts_reorders_and_delivers_frames() {
        let keys = test_keys_and_ctx();
        let (tx_a, mut rx_a) = mpsc::unbounded_channel();
        let (tx_b, _rx_b) = mpsc::unbounded_channel();
        let listen = RelayTransport::new(
            "tun-relay-1234567890".to_string(),
            PortForwardRole::Listen,
            keys.clone(),
            tx_a,
            Arc::new(AtomicUsize::new(0)),
        );
        let target = RelayTransport::new(
            "tun-relay-1234567890".to_string(),
            PortForwardRole::Target,
            keys,
            tx_b,
            Arc::new(AtomicUsize::new(0)),
        );

        let received = Arc::new(Mutex::new(Vec::<MuxFrame>::new()));
        let rec_clone = Arc::clone(&received);
        target.set_handlers(
            Arc::new(move |frames| {
                rec_clone.lock().unwrap().extend(frames);
            }),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );

        let f1 = encode_mux_frame(MuxFrameType::Ping, 0, b"one").unwrap();
        let f2 = encode_mux_frame(MuxFrameType::Ping, 0, b"two").unwrap();
        assert!(listen.send_mux_frame(f1));
        assert!(listen.send_mux_frame(f2));

        let m1 = rx_a.recv().await.unwrap();
        let m2 = rx_a.recv().await.unwrap();
        assert!(m1.get("seq").is_none());

        assert!(target.handle_inbound_relay_frame(m2["data"].as_str().unwrap()));
        assert!(received.lock().unwrap().is_empty());

        assert!(target.handle_inbound_relay_frame(m1["data"].as_str().unwrap()));
        let got = received.lock().unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].payload, b"one");
        assert_eq!(got[1].payload, b"two");
    }

    #[tokio::test]
    async fn relay_transport_rejects_tampered_ciphertext() {
        let keys = test_keys_and_ctx();
        let (tx_a, mut rx_a) = mpsc::unbounded_channel();
        let (tx_b, _rx_b) = mpsc::unbounded_channel();
        let listen = RelayTransport::new(
            "tun-relay-1234567890".to_string(),
            PortForwardRole::Listen,
            keys.clone(),
            tx_a,
            Arc::new(AtomicUsize::new(0)),
        );
        let target = RelayTransport::new(
            "tun-relay-1234567890".to_string(),
            PortForwardRole::Target,
            keys,
            tx_b,
            Arc::new(AtomicUsize::new(0)),
        );
        let received = Arc::new(Mutex::new(Vec::<MuxFrame>::new()));
        let rec_clone = Arc::clone(&received);
        target.set_handlers(
            Arc::new(move |frames| rec_clone.lock().unwrap().extend(frames)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        let f1 = encode_mux_frame(MuxFrameType::Ping, 0, b"ok").unwrap();
        assert!(listen.send_mux_frame(f1));
        let m1 = rx_a.recv().await.unwrap();
        let mut raw = STANDARD.decode(m1["data"].as_str().unwrap()).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        assert!(!target.handle_inbound_relay_frame(&STANDARD.encode(raw)));
        assert!(received.lock().unwrap().is_empty());
    }
}
