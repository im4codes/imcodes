//! Non-blocking JSON-RPC `serve` event loop with single-flight background
//! device discovery and deterministic dependency injection for tests.

use crate::actions::{execute_actions, ActionContext, DefaultActionHost, NotifySessionEvent};
use crate::ble_proof_client::{
    merge_ble_companion_device, BleCompanionSnapshot, BlePresenceMonitor, BleScannerState,
    BtleplugProofClient,
};
use crate::bluetooth::{
    effective_proximity_actions, list_paired_bluetooth_devices, should_keep_awake_while_near,
    PairedBluetoothDevice, ProximityEvaluation, ProximityEvent, ProximityEventKind,
    ProximityLastEvent, ProximityStateMachine, ProximityStatus, ProximityUnlockSource,
};
use crate::config::{
    load_config, save_config_atomic, BluetoothProximityConfig, DetectionMode, PhoneKeywordRule,
    PhonePlatform,
};
use crate::keyword_watcher::{
    KeywordWatcherState, RuleEvaluation, APP_FILTER_FOREGROUND_UNAVAILABLE,
};
use crate::ocr::{default_ocr_engine, BoxFuture, OcrEngine};
use crate::phone::android::AndroidBackend;
use crate::phone::ios::IosBackend;
use crate::phone::ios_remote_pairing::{IosWifiPairMode, DEFAULT_PAIRING_TIMEOUT};
use crate::phone::{
    has_unmatched_enabled_rule, should_refresh_phones, PhoneBackend, PhoneDeviceInfo,
};
use crate::protocol::{RpcCommand, RpcEvent, RuleStatus};
use crate::screen_lock;
use crate::startup_probe::{
    should_apply_probe_result, should_defer_unmatched_rule, should_evaluate_phone_rules,
    should_spawn_startup_bt_probe, PendingRefreshWaiters,
};
use crate::unlock_proof::{
    verify_device_unlocked_for_source, DefaultUsbUnlockVerifier, UnlockGateResult,
    UNLOCK_BLOCKED_PHONE_LOCKED, UNLOCK_BLOCKED_PROOF_FAILED,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

pub type BtDeviceLister = Arc<
    dyn Fn() -> BoxFuture<'static, Result<Vec<PairedBluetoothDevice>, String>> + Send + Sync,
>;

pub struct ServeOptions {
    pub cfg_path: PathBuf,
    pub data_dir: PathBuf,
    pub ocr_bin: Option<PathBuf>,
    pub edge_panel_url: String,
    pub unlock_token: Option<String>,
    pub unlock_proof_secret: Option<[u8; 32]>,
    pub android_backend_override: Option<Arc<dyn PhoneBackend>>,
    pub ios_backend_override: Option<Arc<dyn PhoneBackend>>,
    pub bt_lister_override: Option<BtDeviceLister>,
    pub ocr_override: Option<Arc<dyn OcrEngine>>,
    pub phone_refresh_interval: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BtProbeKind {
    Startup,
    Tick,
    Refresh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhoneProbeKind {
    Startup,
    Background,
    Refresh,
}

struct ProbeSlot<T> {
    kind: T,
    handle: JoinHandle<()>,
}

struct BtProbeResult {
    generation: u64,
    kind: BtProbeKind,
    res: Result<Vec<PairedBluetoothDevice>, String>,
}

struct PhoneProbeResult {
    generation: u64,
    kind: PhoneProbeKind,
    devices: Vec<PhoneDeviceInfo>,
}

pub async fn list_all_phones(
    android: &Arc<dyn PhoneBackend>,
    ios: &Arc<dyn PhoneBackend>,
) -> Vec<PhoneDeviceInfo> {
    let mut out = Vec::new();
    if let Ok(list) = ios.list_devices().await {
        out.extend(list);
    }
    if let Ok(list) = android.list_devices().await {
        out.extend(list);
    }
    out
}

fn emit_event(tx: &mpsc::UnboundedSender<RpcEvent>, event: RpcEvent) {
    let _ = tx.send(event);
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn pair_mode_label(mode: IosWifiPairMode) -> &'static str {
    match mode {
        IosWifiPairMode::Auto => "auto",
        IosWifiPairMode::Usb => "usb",
        IosWifiPairMode::Wireless => "wireless",
    }
}

fn sync_keep_awake(
    controller: &Arc<screen_lock::KeepAwakeController>,
    ev_tx: &mpsc::UnboundedSender<RpcEvent>,
    cfg: &BluetoothProximityConfig,
    pc_locked: bool,
    bt_devices: &[PairedBluetoothDevice],
    ble_snapshot: &BleCompanionSnapshot,
    classic_poll_ok: bool,
) -> bool {
    let want_when_unlocked = should_keep_awake_while_near(
        cfg,
        false,
        bt_devices,
        Some(ble_snapshot.as_presence()),
        classic_poll_ok,
    );
    let (active, res) = controller.sync(want_when_unlocked, pc_locked, now_epoch_ms());
    if let Err(err) = res {
        emit_event(
            ev_tx,
            RpcEvent::Log {
                level: "warn".into(),
                message: format!("keep-awake assertion update failed: {err}"),
            },
        );
    }
    active
}

fn fast_handle_lock_rpc_line(
    line: &str,
    controller: &Arc<screen_lock::KeepAwakeController>,
    ev_tx: &mpsc::UnboundedSender<RpcEvent>,
) -> Option<u64> {
    if !line.contains("notify_pc_lock_state") {
        return None;
    }
    let Ok(RpcCommand::NotifyPcLockState { locked, .. }) =
        serde_json::from_str::<RpcCommand>(line.trim())
    else {
        return None;
    };
    let (seq, res) = controller.note_external_lock_signal(locked);
    if let Err(err) = res {
        emit_event(
            ev_tx,
            RpcEvent::Log {
                level: "warn".into(),
                message: format!("keep-awake release (external_notify_locked) failed: {err}"),
            },
        );
    }
    Some(seq)
}

fn update_proximity_status(
    tx: &mpsc::UnboundedSender<RpcEvent>,
    last: &mut Option<ProximityStatus>,
    next: ProximityStatus,
) {
    if last.as_ref() != Some(&next) {
        *last = Some(next.clone());
        emit_event(tx, RpcEvent::ProximityStatus { status: next });
    }
}

#[allow(clippy::too_many_arguments)]
fn build_live_proximity_status(
    proximity: &ProximityStateMachine,
    cfg: &BluetoothProximityConfig,
    bt_devices: &[PairedBluetoothDevice],
    pc_locked: bool,
    now: Instant,
    ble: &BleCompanionSnapshot,
    last_event: &Option<ProximityLastEvent>,
    keep_awake_active: bool,
) -> ProximityStatus {
    let mut status = proximity.build_status(
        cfg,
        bt_devices,
        pc_locked,
        now,
        ble.ble_state.as_str(),
        ble.ble_error.clone(),
        ble.seen,
        ble.rssi,
        ble.last_seen_ms,
        ble.verified,
        ble.peripheral_name.clone(),
        last_event.clone(),
    );
    status.keep_awake_active = keep_awake_active;
    status
}

fn update_rule_status(
    tx: &mpsc::UnboundedSender<RpcEvent>,
    map: &mut HashMap<String, RuleStatus>,
    next: RuleStatus,
) {
    let changed = map.get(&next.rule_id) != Some(&next);
    if changed {
        map.insert(next.rule_id.clone(), next.clone());
        emit_event(tx, RpcEvent::RuleStatus { status: next });
    }
}

fn effective_runtime_rule(rule: &PhoneKeywordRule, dev: &PhoneDeviceInfo) -> PhoneKeywordRule {
    if dev.platform == PhonePlatform::Ios
        && rule.detection_mode == DetectionMode::UiText
        && !dev.capabilities.iter().any(|c| c == "ui_text")
    {
        let mut copy = rule.clone();
        copy.detection_mode = DetectionMode::Ocr;
        copy
    } else {
        rule.clone()
    }
}

fn abort_probe<T>(slot: &mut Option<ProbeSlot<T>>, rx: &mut Option<oneshot::Receiver<impl Sized>>) {
    *rx = None;
    if let Some(s) = slot.take() {
        s.handle.abort();
    }
}

fn spawn_bt_probe(
    bt_lister: &BtDeviceLister,
    generation: u64,
    kind: BtProbeKind,
) -> (ProbeSlot<BtProbeKind>, oneshot::Receiver<BtProbeResult>) {
    let (tx, rx) = oneshot::channel::<BtProbeResult>();
    let lister = Arc::clone(bt_lister);
    let handle = tokio::spawn(async move {
        let res = (lister)().await;
        let _ = tx.send(BtProbeResult {
            generation,
            kind,
            res,
        });
    });
    (
        ProbeSlot {
            kind,
            handle,
        },
        rx,
    )
}

fn spawn_phone_probe(
    android: &Arc<dyn PhoneBackend>,
    ios: &Arc<dyn PhoneBackend>,
    generation: u64,
    kind: PhoneProbeKind,
) -> (
    ProbeSlot<PhoneProbeKind>,
    oneshot::Receiver<PhoneProbeResult>,
) {
    let (tx, rx) = oneshot::channel::<PhoneProbeResult>();
    let android_task = Arc::clone(android);
    let ios_task = Arc::clone(ios);
    let handle = tokio::spawn(async move {
        let devices = list_all_phones(&android_task, &ios_task).await;
        let _ = tx.send(PhoneProbeResult {
            generation,
            kind,
            devices,
        });
    });
    (
        ProbeSlot {
            kind,
            handle,
        },
        rx,
    )
}

pub async fn run_serve_loop<R, W>(
    opts: ServeOptions,
    stdin: R,
    mut stdout: W,
) -> Result<(), String>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let usb_unlock_verifier = DefaultUsbUnlockVerifier::default();
    let ble_unlock_verifier = BtleplugProofClient::default();

    let mut cfg = load_config(&opts.cfg_path).map_err(|e| e.to_string())?;
    let ocr: Arc<dyn OcrEngine> = opts
        .ocr_override
        .unwrap_or_else(|| default_ocr_engine(opts.ocr_bin.as_deref()));
    let android: Arc<dyn PhoneBackend> = opts
        .android_backend_override
        .unwrap_or_else(|| Arc::new(AndroidBackend::default()));
    let owned_ios = if opts.ios_backend_override.is_none() {
        Some(Arc::new(IosBackend::with_data_dir(opts.data_dir)))
    } else {
        None
    };
    let ios: Arc<dyn PhoneBackend> = opts
        .ios_backend_override
        .unwrap_or_else(|| owned_ios.as_ref().expect("ios backend").clone());
    let bt_lister: BtDeviceLister = opts
        .bt_lister_override
        .unwrap_or_else(|| Arc::new(|| Box::pin(list_paired_bluetooth_devices())));

    let mut phones: HashMap<PhonePlatform, Arc<dyn PhoneBackend>> = HashMap::new();
    phones.insert(PhonePlatform::Android, android.clone());
    phones.insert(PhonePlatform::Ios, ios.clone());

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<RpcEvent>();
    let writer_task = tokio::spawn(async move {
        while let Some(ev) = ev_rx.recv().await {
            if let Ok(mut line) = serde_json::to_vec(&ev) {
                line.push(b'\n');
                if stdout.write_all(&line).await.is_err() {
                    break;
                }
                let _ = stdout.flush().await;
            }
        }
    });

    let mut pc_locked = screen_lock::is_pc_locked().unwrap_or(false);
    let keep_awake = Arc::new(screen_lock::KeepAwakeController::new(pc_locked));
    let host_keep_awake = Arc::clone(&keep_awake);
    let host_lock_tx = ev_tx.clone();
    let notify_tx = ev_tx.clone();
    let host = DefaultActionHost {
        edge_panel_url: opts.edge_panel_url,
        unlock_token: opts.unlock_token,
        phones,
        on_notify: Arc::new(move |payload: NotifySessionEvent| {
            emit_event(&notify_tx, RpcEvent::NotifySession { payload });
        }),
        on_pc_locked: Some(Arc::new(move || {
            if let Err(err) = host_keep_awake.record_lock_request(now_epoch_ms()) {
                emit_event(
                    &host_lock_tx,
                    RpcEvent::Log {
                        level: "warn".into(),
                        message: format!("keep-awake release (lock_pc_action) failed: {err}"),
                    },
                );
            }
        })),
    };

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<(String, Option<u64>)>();
    let reader_keep_awake = Arc::clone(&keep_awake);
    let reader_ev_tx = ev_tx.clone();
    let reader_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stdin).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let lock_seq = fast_handle_lock_rpc_line(&line, &reader_keep_awake, &reader_ev_tx);
            if cmd_tx.send((line, lock_seq)).is_err() {
                break;
            }
        }
    });

    let mut ble_monitor = BlePresenceMonitor::new();
    let has_pair_secret = opts.unlock_proof_secret.is_some();
    let mut last_ble_snapshot = BleCompanionSnapshot {
        ble_state: if cfg.bluetooth.enabled {
            BleScannerState::Ready
        } else {
            BleScannerState::Disabled
        },
        ..Default::default()
    };
    let mut classic_poll_ok = false;
    let mut bt_devices: Vec<PairedBluetoothDevice> =
        merge_ble_companion_device(Vec::new(), &last_ble_snapshot, has_pair_secret);
    let mut phone_devices: Vec<PhoneDeviceInfo> = Vec::new();
    let mut initial_phone_discovery_done = false;
    let mut bt_poll_gen: u64 = 0;
    let mut phone_poll_gen: u64 = 0;
    let mut active_bt_probe: Option<ProbeSlot<BtProbeKind>> = None;
    let mut active_bt_rx: Option<oneshot::Receiver<BtProbeResult>> = None;
    let mut active_phone_probe: Option<ProbeSlot<PhoneProbeKind>>;
    let mut active_phone_rx: Option<oneshot::Receiver<PhoneProbeResult>>;
    let mut pending_refreshes = PendingRefreshWaiters::default();

    let mut proximity = ProximityStateMachine::new();
    let mut watcher = KeywordWatcherState::new();
    let mut last_bt_poll = Instant::now() - Duration::from_secs(60);
    let mut last_phone_refresh = Instant::now();
    let mut last_lock_check = Instant::now();
    let mut last_rule_poll: HashMap<String, Instant> = HashMap::new();
    let mut rule_statuses: HashMap<String, RuleStatus> = HashMap::new();
    let (pair_done_tx, mut pair_done_rx) = mpsc::unbounded_channel::<(
        Option<String>,
        String,
        Result<crate::phone::ios_remote_pairing::IosWifiPairingResult, String>,
    )>();
    let mut active_pair_task: Option<JoinHandle<()>> = None;
    let mut last_proximity_event: Option<ProximityLastEvent> = None;
    let init_keep_awake = sync_keep_awake(
        &keep_awake,
        &ev_tx,
        &cfg.bluetooth,
        pc_locked,
        &bt_devices,
        &last_ble_snapshot,
        classic_poll_ok,
    );
    let init_status = build_live_proximity_status(
        &proximity,
        &cfg.bluetooth,
        &bt_devices,
        pc_locked,
        Instant::now(),
        &last_ble_snapshot,
        &last_proximity_event,
        init_keep_awake,
    );
    let mut last_proximity_status: Option<ProximityStatus> = Some(init_status.clone());
    const PHONE_REFRESH_INTERVAL: Duration = Duration::from_secs(10);
    const PC_LOCK_POLL_INTERVAL: Duration = Duration::from_secs(1);
    let phone_refresh_interval = opts.phone_refresh_interval.unwrap_or(PHONE_REFRESH_INTERVAL);

    emit_event(
        &ev_tx,
        RpcEvent::StateSnapshot {
            id: None,
            config: cfg.clone(),
            pc_locked,
            bluetooth_devices: bt_devices.clone(),
            phone_devices: phone_devices.clone(),
            rule_statuses: rule_statuses.values().cloned().collect(),
            proximity_status: Some(init_status),
        },
    );

    if should_spawn_startup_bt_probe(cfg.bluetooth.enabled) {
        let (slot, rx) = spawn_bt_probe(&bt_lister, bt_poll_gen, BtProbeKind::Startup);
        active_bt_probe = Some(slot);
        active_bt_rx = Some(rx);
    }
    {
        let (slot, rx) =
            spawn_phone_probe(&android, &ios, phone_poll_gen, PhoneProbeKind::Startup);
        active_phone_probe = Some(slot);
        active_phone_rx = Some(rx);
    }

    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            biased;
            maybe_line = cmd_rx.recv() => {
                let Some((line, lock_signal_seq)) = maybe_line else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let cmd: RpcCommand = match serde_json::from_str(trimmed) {
                    Ok(c) => c,
                    Err(e) => {
                        emit_event(&ev_tx, RpcEvent::Ack { id: None, ok: false, error: Some(format!("invalid command: {e}")) });
                        continue;
                    }
                };
                match cmd {
                    RpcCommand::GetState { id } => {
                        let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                        let status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                        last_proximity_status = Some(status.clone());
                        emit_event(&ev_tx, RpcEvent::StateSnapshot {
                            id,
                            config: cfg.clone(),
                            pc_locked,
                            bluetooth_devices: bt_devices.clone(),
                            phone_devices: phone_devices.clone(),
                            rule_statuses: rule_statuses.values().cloned().collect(),
                            proximity_status: Some(status),
                        });
                    }
                    RpcCommand::UpdateConfig { id, mut config } => {
                        match config.validate_and_normalize().and_then(|_| save_config_atomic(&opts.cfg_path, &config)) {
                            Ok(()) => {
                                let bt_enabled_changed = config.bluetooth.enabled != cfg.bluetooth.enabled;
                                let keep_awake_turned_on = config.bluetooth.keep_awake_while_near && !cfg.bluetooth.keep_awake_while_near;
                                proximity.reset_streaks_on_config_change(&cfg.bluetooth, &config.bluetooth);
                                cfg = config;
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                if bt_enabled_changed {
                                    bt_poll_gen = bt_poll_gen.saturating_add(1);
                                    abort_probe(&mut active_bt_probe, &mut active_bt_rx);
                                    if cfg.bluetooth.enabled {
                                        ble_monitor.reset_pause();
                                    } else {
                                        ble_monitor.stop().await;
                                        last_ble_snapshot = BleCompanionSnapshot {
                                            ble_state: BleScannerState::Disabled,
                                            ..Default::default()
                                        };
                                    }
                                    // Preserve any in-flight refresh_devices waiters by spawning a
                                    // fresh BT refresh under the new Bluetooth enabled state.
                                    if pending_refreshes.needs_bt() {
                                        last_bt_poll = Instant::now();
                                        let (slot, rx) = spawn_bt_probe(&bt_lister, bt_poll_gen, BtProbeKind::Refresh);
                                        active_bt_probe = Some(slot);
                                        active_bt_rx = Some(rx);
                                    } else {
                                        last_bt_poll = Instant::now() - Duration::from_secs(60);
                                    }
                                } else if keep_awake_turned_on && cfg.bluetooth.enabled {
                                    last_bt_poll = Instant::now() - Duration::from_secs(60);
                                }
                                let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                                if has_unmatched_enabled_rule(&cfg.phone_keyword_rules, &phone_devices)
                                    && active_phone_probe.as_ref().map(|s| s.kind != PhoneProbeKind::Refresh).unwrap_or(true)
                                {
                                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                                    abort_probe(&mut active_phone_probe, &mut active_phone_rx);
                                    last_phone_refresh = Instant::now();
                                    let (slot, rx) = spawn_phone_probe(&android, &ios, phone_poll_gen, PhoneProbeKind::Background);
                                    active_phone_probe = Some(slot);
                                    active_phone_rx = Some(rx);
                                }
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                            }
                            Err(e) => {
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(e.to_string()) });
                            }
                        }
                    }
                    RpcCommand::UpsertRule { id, mut rule } => {
                        if let Err(e) = rule.validate_and_normalize() {
                            emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(e.to_string()) });
                            continue;
                        }
                        let mut next = cfg.clone();
                        if let Some(slot) = next.phone_keyword_rules.iter_mut().find(|r| r.id == rule.id) {
                            *slot = rule;
                        } else {
                            next.phone_keyword_rules.push(rule);
                        }
                        match save_config_atomic(&opts.cfg_path, &next) {
                            Ok(()) => {
                                cfg = next;
                                if has_unmatched_enabled_rule(&cfg.phone_keyword_rules, &phone_devices)
                                    && active_phone_probe.as_ref().map(|s| s.kind != PhoneProbeKind::Refresh).unwrap_or(true)
                                {
                                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                                    abort_probe(&mut active_phone_probe, &mut active_phone_rx);
                                    last_phone_refresh = Instant::now();
                                    let (slot, rx) = spawn_phone_probe(&android, &ios, phone_poll_gen, PhoneProbeKind::Background);
                                    active_phone_probe = Some(slot);
                                    active_phone_rx = Some(rx);
                                }
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                            }
                            Err(e) => {
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(e.to_string()) });
                            }
                        }
                    }
                    RpcCommand::DeleteRule { id, rule_id } => {
                        let mut next = cfg.clone();
                        next.phone_keyword_rules.retain(|r| r.id != rule_id);
                        match save_config_atomic(&opts.cfg_path, &next) {
                            Ok(()) => {
                                cfg = next;
                                last_rule_poll.remove(&rule_id);
                                rule_statuses.remove(&rule_id);
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                            }
                            Err(e) => {
                                emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(e.to_string()) });
                            }
                        }
                    }
                    RpcCommand::RefreshDevices { id } => {
                        pending_refreshes.push(id);
                        ble_monitor.reset_pause();
                        if active_bt_probe.as_ref().map(|s| s.kind != BtProbeKind::Refresh).unwrap_or(true) {
                            bt_poll_gen = bt_poll_gen.saturating_add(1);
                            abort_probe(&mut active_bt_probe, &mut active_bt_rx);
                            last_bt_poll = Instant::now();
                            let (bt_slot, bt_rx) = spawn_bt_probe(&bt_lister, bt_poll_gen, BtProbeKind::Refresh);
                            active_bt_probe = Some(bt_slot);
                            active_bt_rx = Some(bt_rx);
                        }
                        if active_phone_probe.as_ref().map(|s| s.kind != PhoneProbeKind::Refresh).unwrap_or(true) {
                            phone_poll_gen = phone_poll_gen.saturating_add(1);
                            abort_probe(&mut active_phone_probe, &mut active_phone_rx);
                            pending_refreshes.invalidate_phone_ready();
                            last_phone_refresh = Instant::now();
                            let (phone_slot, phone_rx) = spawn_phone_probe(&android, &ios, phone_poll_gen, PhoneProbeKind::Refresh);
                            active_phone_probe = Some(phone_slot);
                            active_phone_rx = Some(phone_rx);
                        }
                    }
                    RpcCommand::NotifyPcLockState { id, locked } => {
                        let seq = lock_signal_seq.unwrap_or_else(|| keep_awake.current_signal_seq());
                        let _ = keep_awake.reconcile_observed_lock(locked, seq);
                        let changed = locked != pc_locked;
                        pc_locked = locked;
                        if changed {
                            let ctx = ActionContext {
                                trigger: if locked { "pc_locked" } else { "pc_unlocked" }.to_string(),
                                ..Default::default()
                            };
                            if locked {
                                proximity.notify_screen_locked();
                                let _ = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                let results = execute_actions(&cfg.pc_lock_actions, &ctx, &host).await;
                                if !results.is_empty() {
                                    emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: ctx.trigger, results });
                                }
                            } else {
                                proximity.notify_screen_unlocked_at(Instant::now());
                                let results = execute_actions(&cfg.pc_unlock_actions, &ctx, &host).await;
                                if !results.is_empty() {
                                    emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: ctx.trigger, results });
                                }
                            }
                            let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                            let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                            update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                        }
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                    }
                    RpcCommand::TriggerActionTest { id, actions } => {
                        let ctx = ActionContext {
                            trigger: "manual_test".into(),
                            device_name: "test".into(),
                            keyword: "test".into(),
                            matched_text: "test".into(),
                            matched_bbox: Some([0.4, 0.4, 0.2, 0.1]),
                        };
                        let results = execute_actions(&actions, &ctx, &host).await;
                        let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                        if let Some(unlock_res) = results.iter().find(|r| r.action_type == "unlock_pc") {
                            last_proximity_event = Some(ProximityLastEvent {
                                kind: if unlock_res.ok { ProximityEventKind::UnlockTriggered } else { ProximityEventKind::UnlockError },
                                at_ms: now_epoch_ms(),
                                ok: unlock_res.ok,
                                detail: format!("manual_test: {}", unlock_res.detail),
                            });
                        } else if let Some(lock_res) = results.iter().find(|r| r.action_type == "lock_pc") {
                            last_proximity_event = Some(ProximityLastEvent {
                                kind: if lock_res.ok { ProximityEventKind::LockTriggered } else { ProximityEventKind::LockError },
                                at_ms: now_epoch_ms(),
                                ok: lock_res.ok,
                                detail: format!("manual_test: {}", lock_res.detail),
                            });
                        }
                        if results.iter().any(|r| r.action_type == "unlock_pc" || r.action_type == "lock_pc") {
                            let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                            update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                        }
                        emit_event(&ev_tx, RpcEvent::ActionResult { id, trigger: "manual_test".into(), results });
                    }
                    RpcCommand::PairIosWifi { id, device_id, mode, timeout_sec, host_name } => {
                        let Some(ios_pair) = owned_ios.clone() else {
                            emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some("ios_wifi_pairing_unavailable".into()) });
                            continue;
                        };
                        if active_pair_task.as_ref().map(|h| !h.is_finished()).unwrap_or(false) {
                            emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some("ios_wifi_pairing_in_progress".into()) });
                            continue;
                        }
                        let mode_str = pair_mode_label(mode).to_string();
                        let timeout = Duration::from_secs(
                            timeout_sec.unwrap_or_else(|| DEFAULT_PAIRING_TIMEOUT.as_secs()).clamp(5, 300),
                        );
                        emit_event(&ev_tx, RpcEvent::IosWifiPairingStatus {
                            id: id.clone(),
                            udid: device_id.clone(),
                            mode: mode_str.clone(),
                            status: "started".into(),
                            pin: None,
                            error: None,
                        });
                        let ev_pin = ev_tx.clone();
                        let done_tx = pair_done_tx.clone();
                        let id_task = id.clone();
                        let udid_task = device_id.clone();
                        let mode_pin = mode_str.clone();
                        let mode_done = mode_str.clone();
                        active_pair_task = Some(tokio::spawn(async move {
                            let id_pin = id_task.clone();
                            let udid_pin = udid_task.clone();
                            let res = ios_pair
                                .pair_ios_wifi(
                                    udid_task.as_deref(),
                                    mode,
                                    timeout,
                                    host_name.as_deref(),
                                    move |pin| {
                                        emit_event(&ev_pin, RpcEvent::IosWifiPairingStatus {
                                            id: id_pin,
                                            udid: udid_pin,
                                            mode: mode_pin,
                                            status: "pin_ready".into(),
                                            pin: Some(pin),
                                            error: None,
                                        });
                                    },
                                )
                                .await;
                            let _ = done_tx.send((id_task, mode_done, res));
                        }));
                    }
                    RpcCommand::GetForegroundApp { id, device_id } => {
                        let target_id = device_id.trim().to_string();
                        if target_id.is_empty() {
                            emit_event(&ev_tx, RpcEvent::ForegroundAppResult {
                                id,
                                device_id: target_id,
                                ok: false,
                                foreground_app: None,
                                error: Some("device_id_required".into()),
                            });
                            continue;
                        }
                        let connected_match = phone_devices
                            .iter()
                            .find(|d| d.connected && d.id == target_id)
                            .cloned();
                        let disconnected_match = if connected_match.is_none() {
                            phone_devices
                                .iter()
                                .find(|d| d.id == target_id)
                                .cloned()
                        } else {
                            None
                        };
                        if let Some(dev) = disconnected_match {
                            emit_event(&ev_tx, RpcEvent::ForegroundAppResult {
                                id,
                                device_id: target_id,
                                ok: false,
                                foreground_app: None,
                                error: Some(dev.status.unwrap_or_else(|| "device_disconnected".into())),
                            });
                            continue;
                        }
                        let ev_fg = ev_tx.clone();
                        let android_fg = Arc::clone(&android);
                        let ios_fg = Arc::clone(&ios);
                        tokio::spawn(async move {
                            let timeout = Duration::from_secs(8);
                            let res = tokio::time::timeout(timeout, async {
                                let dev = match connected_match {
                                    Some(existing) => existing,
                                    None => {
                                        let discovered = list_all_phones(&android_fg, &ios_fg).await;
                                        match discovered.into_iter().find(|d| d.id == target_id) {
                                            Some(found) if found.connected => found,
                                            Some(found) => {
                                                return Err(
                                                    found
                                                        .status
                                                        .unwrap_or_else(|| "device_disconnected".into()),
                                                );
                                            }
                                            None => return Err("device_not_connected".into()),
                                        }
                                    }
                                };
                                let backend = match dev.platform {
                                    PhonePlatform::Android => android_fg.as_ref(),
                                    PhonePlatform::Ios => ios_fg.as_ref(),
                                };
                                backend.foreground_app(&dev.id).await
                            })
                            .await;
                            match res {
                                Ok(Ok(Some(raw))) => {
                                    let bundle_id = raw
                                        .bundle_id
                                        .map(|s| s.trim().to_string())
                                        .filter(|s| !s.is_empty());
                                    let name = raw
                                        .name
                                        .map(|s| s.trim().to_string())
                                        .filter(|s| !s.is_empty());
                                    if bundle_id.is_none() && name.is_none() {
                                        emit_event(&ev_fg, RpcEvent::ForegroundAppResult {
                                            id,
                                            device_id: target_id,
                                            ok: false,
                                            foreground_app: None,
                                            error: Some("foreground_app_unavailable".into()),
                                        });
                                    } else {
                                        emit_event(&ev_fg, RpcEvent::ForegroundAppResult {
                                            id,
                                            device_id: target_id,
                                            ok: true,
                                            foreground_app: Some(crate::phone::ForegroundAppInfo {
                                                bundle_id,
                                                name,
                                            }),
                                            error: None,
                                        });
                                    }
                                }
                                Ok(Ok(None)) => {
                                    emit_event(&ev_fg, RpcEvent::ForegroundAppResult {
                                        id,
                                        device_id: target_id,
                                        ok: false,
                                        foreground_app: None,
                                        error: Some("foreground_app_unavailable".into()),
                                    });
                                }
                                Ok(Err(err)) => {
                                    emit_event(&ev_fg, RpcEvent::ForegroundAppResult {
                                        id,
                                        device_id: target_id,
                                        ok: false,
                                        foreground_app: None,
                                        error: Some(err),
                                    });
                                }
                                Err(_) => {
                                    emit_event(&ev_fg, RpcEvent::ForegroundAppResult {
                                        id,
                                        device_id: target_id,
                                        ok: false,
                                        foreground_app: None,
                                        error: Some("foreground_app_timeout".into()),
                                    });
                                }
                            }
                        });
                    }
                    RpcCommand::Shutdown { id } => {
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                        break;
                    }
                }
            }
            Some((id, mode_str, pair_res)) = pair_done_rx.recv() => {
                active_pair_task = None;
                match pair_res {
                    Ok(res) => {
                        emit_event(&ev_tx, RpcEvent::IosWifiPairingStatus {
                            id: id.clone(),
                            udid: Some(res.udid),
                            mode: res.mode,
                            status: "paired".into(),
                            pin: res.pin,
                            error: None,
                        });
                        phone_poll_gen = phone_poll_gen.saturating_add(1);
                        abort_probe(&mut active_phone_probe, &mut active_phone_rx);
                        pending_refreshes.invalidate_phone_ready();
                        let phone_kind = if pending_refreshes.needs_phone() {
                            PhoneProbeKind::Refresh
                        } else {
                            PhoneProbeKind::Background
                        };
                        last_phone_refresh = Instant::now();
                        let (slot, rx) = spawn_phone_probe(&android, &ios, phone_poll_gen, phone_kind);
                        active_phone_probe = Some(slot);
                        active_phone_rx = Some(rx);
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                    }
                    Err(err) => {
                        emit_event(&ev_tx, RpcEvent::IosWifiPairingStatus {
                            id: id.clone(),
                            udid: None,
                            mode: mode_str,
                            status: "failed".into(),
                            pin: None,
                            error: Some(err.clone()),
                        });
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(err) });
                    }
                }
            }
            bt_done = async {
                match active_bt_rx.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            }, if active_bt_rx.is_some() => {
                active_bt_rx = None;
                active_bt_probe = None;
                if let Ok(outcome) = bt_done {
                    if should_apply_probe_result(outcome.generation, bt_poll_gen) {
                        let now = Instant::now();
                        match outcome.kind {
                            BtProbeKind::Startup => {
                                classic_poll_ok = outcome.res.is_ok();
                                let merged = merge_ble_companion_device(
                                    outcome.res.unwrap_or_default(),
                                    &last_ble_snapshot,
                                    has_pair_secret,
                                );
                                if merged != bt_devices {
                                    bt_devices = merged;
                                    emit_event(&ev_tx, RpcEvent::BluetoothDevices { id: None, devices: bt_devices.clone() });
                                }
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, now, &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                            }
                            BtProbeKind::Refresh => {
                                classic_poll_ok = outcome.res.is_ok();
                                let classic = outcome.res.unwrap_or_default();
                                let verify_timeout = Duration::from_millis(
                                    cfg.bluetooth.device_unlock_proof_timeout_ms.clamp(1_000, 10_000),
                                );
                                ble_monitor
                                    .poll(cfg.bluetooth.enabled, opts.unlock_proof_secret.as_ref(), verify_timeout, now_epoch_ms())
                                    .await;
                                last_ble_snapshot = ble_monitor.last_snapshot(now_epoch_ms());
                                bt_devices = merge_ble_companion_device(classic, &last_ble_snapshot, has_pair_secret);
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, now, &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                                let (bt_ids, phone_ids) = pending_refreshes.on_bt_done();
                                for req_id in bt_ids {
                                    emit_event(&ev_tx, RpcEvent::BluetoothDevices { id: req_id, devices: bt_devices.clone() });
                                }
                                for req_id in phone_ids {
                                    emit_event(&ev_tx, RpcEvent::PhoneDevices { id: req_id, devices: phone_devices.clone() });
                                }
                            }
                            BtProbeKind::Tick => {
                                classic_poll_ok = outcome.res.is_ok();
                                let classic = match outcome.res {
                                    Ok(list) => list,
                                    Err(err) => {
                                        emit_event(&ev_tx, RpcEvent::Log { level: "warn".into(), message: err });
                                        bt_devices
                                            .iter()
                                            .filter(|d| {
                                                d.id.trim().to_ascii_lowercase()
                                                    != crate::bluetooth::BLE_COMPANION_DEVICE_ID
                                            })
                                            .cloned()
                                            .collect()
                                    }
                                };
                                let verify_timeout = Duration::from_millis(
                                    cfg.bluetooth.device_unlock_proof_timeout_ms.clamp(1_000, 10_000),
                                );
                                ble_monitor
                                    .poll(true, opts.unlock_proof_secret.as_ref(), verify_timeout, now_epoch_ms())
                                    .await;
                                last_ble_snapshot = ble_monitor.last_snapshot(now_epoch_ms());
                                let merged = merge_ble_companion_device(classic, &last_ble_snapshot, has_pair_secret);
                                if merged != bt_devices {
                                    bt_devices = merged;
                                    emit_event(&ev_tx, RpcEvent::BluetoothDevices { id: None, devices: bt_devices.clone() });
                                }
                                let ble_presence = Some(last_ble_snapshot.as_presence());
                                let user_idle_sec = tokio::task::spawn_blocking(screen_lock::user_idle_seconds)
                                    .await
                                    .ok()
                                    .flatten();
                                if let Some(eval_res) = proximity.evaluate_poll_with_idle(&cfg.bluetooth, &bt_devices, classic_poll_ok, pc_locked, now, ble_presence, user_idle_sec) {
                                    let (ev, triggering_bt_id, allow_usb_fast_path, is_ble_unlock) = match eval_res {
                                        ProximityEvaluation::Lock => (ProximityEvent::Lock, None, false, false),
                                        ProximityEvaluation::Unlock(ProximityUnlockSource::BleCompanion) => (ProximityEvent::Unlock, None, false, true),
                                        ProximityEvaluation::Unlock(ProximityUnlockSource::Classic(dev_id)) => (ProximityEvent::Unlock, Some(dev_id), true, false),
                                    };
                                    let mut blocked_unlock = false;
                                    if ev == ProximityEvent::Unlock && cfg.bluetooth.require_device_unlocked {
                                        match verify_device_unlocked_for_source(
                                            &cfg.bluetooth,
                                            &bt_devices,
                                            &phone_devices,
                                            opts.unlock_proof_secret.as_ref(),
                                            &usb_unlock_verifier,
                                            &ble_unlock_verifier,
                                            triggering_bt_id.as_deref(),
                                            allow_usb_fast_path,
                                        )
                                        .await
                                        {
                                            UnlockGateResult::Allowed => {}
                                            UnlockGateResult::BlockedPhoneLocked => {
                                                blocked_unlock = true;
                                                last_proximity_event = Some(ProximityLastEvent {
                                                    kind: ProximityEventKind::UnlockBlocked,
                                                    at_ms: now_epoch_ms(),
                                                    ok: false,
                                                    detail: UNLOCK_BLOCKED_PHONE_LOCKED.into(),
                                                });
                                                emit_event(&ev_tx, RpcEvent::ProximityUnlockBlocked { reason: "phone_locked".into(), detail: UNLOCK_BLOCKED_PHONE_LOCKED.into() });
                                                emit_event(&ev_tx, RpcEvent::Log { level: "info".into(), message: UNLOCK_BLOCKED_PHONE_LOCKED.into() });
                                            }
                                            UnlockGateResult::BlockedProofFailed(reason) => {
                                                blocked_unlock = true;
                                                let detail = format!("{UNLOCK_BLOCKED_PROOF_FAILED}:{reason}");
                                                last_proximity_event = Some(ProximityLastEvent {
                                                    kind: ProximityEventKind::UnlockBlocked,
                                                    at_ms: now_epoch_ms(),
                                                    ok: false,
                                                    detail: detail.clone(),
                                                });
                                                emit_event(&ev_tx, RpcEvent::ProximityUnlockBlocked { reason: "proof_failed".into(), detail: detail.clone() });
                                                emit_event(&ev_tx, RpcEvent::Log { level: "warn".into(), message: detail });
                                            }
                                        }
                                    }
                                    if !blocked_unlock && is_ble_unlock {
                                        let pre_exec_ble = ble_monitor.last_snapshot(now_epoch_ms());
                                        if !crate::ble_proof_client::ble_snapshot_allows_unlock(&pre_exec_ble, cfg.bluetooth.unlock_threshold_dbm) {
                                            blocked_unlock = true;
                                            last_ble_snapshot = pre_exec_ble;
                                            let detail = format!("{UNLOCK_BLOCKED_PROOF_FAILED}:ble_observation_stale");
                                            last_proximity_event = Some(ProximityLastEvent {
                                                kind: ProximityEventKind::UnlockBlocked,
                                                at_ms: now_epoch_ms(),
                                                ok: false,
                                                detail: detail.clone(),
                                            });
                                            emit_event(&ev_tx, RpcEvent::ProximityUnlockBlocked { reason: "proof_failed".into(), detail: detail.clone() });
                                            emit_event(&ev_tx, RpcEvent::Log { level: "warn".into(), message: detail });
                                        }
                                    }
                                    if !blocked_unlock {
                                        let trigger = match ev {
                                            ProximityEvent::Lock => "bluetooth_away",
                                            ProximityEvent::Unlock => "bluetooth_near",
                                        };
                                        let actions = effective_proximity_actions(ev, &cfg.bluetooth);
                                        let ctx = ActionContext { trigger: trigger.to_string(), ..Default::default() };
                                        let results = execute_actions(&actions, &ctx, &host).await;
                                        let failed = results.iter().find(|r| !r.ok);
                                        let detail = failed
                                            .map(|r| format!("{}: {}", r.action_type, r.detail))
                                            .or_else(|| results.first().map(|r| r.detail.clone()))
                                            .unwrap_or_else(|| trigger.to_string());
                                        let kind = match (ev, failed.is_none()) {
                                            (ProximityEvent::Lock, true) => ProximityEventKind::LockTriggered,
                                            (ProximityEvent::Lock, false) => ProximityEventKind::LockError,
                                            (ProximityEvent::Unlock, true) => ProximityEventKind::UnlockTriggered,
                                            (ProximityEvent::Unlock, false) => ProximityEventKind::UnlockError,
                                        };
                                        last_proximity_event = Some(ProximityLastEvent { kind, at_ms: now_epoch_ms(), ok: failed.is_none(), detail });
                                        emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: trigger.to_string(), results });
                                    }
                                }
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, now, &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                            }
                        }
                    }
                }
            }
            phone_done = async {
                match active_phone_rx.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            }, if active_phone_rx.is_some() => {
                active_phone_rx = None;
                active_phone_probe = None;
                if let Ok(outcome) = phone_done {
                    if should_apply_probe_result(outcome.generation, phone_poll_gen) {
                        initial_phone_discovery_done = true;
                        // Anchor periodic phone refreshes to completion time so slow or
                        // timed-out probes never immediately restart and starve unmatched rules.
                        last_phone_refresh = Instant::now();
                        let changed = outcome.devices != phone_devices;
                        if changed {
                            phone_devices = outcome.devices;
                        }
                        match outcome.kind {
                            PhoneProbeKind::Refresh => {
                                let phone_ids = pending_refreshes.on_phone_done();
                                for req_id in phone_ids {
                                    emit_event(&ev_tx, RpcEvent::PhoneDevices { id: req_id, devices: phone_devices.clone() });
                                }
                            }
                            PhoneProbeKind::Startup | PhoneProbeKind::Background => {
                                if changed {
                                    emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
                                }
                            }
                        }
                    }
                }
            }
            _ = tick.tick() => {
                let now = Instant::now();
                if now.saturating_duration_since(last_lock_check) >= PC_LOCK_POLL_INTERVAL {
                    last_lock_check = now;
                    let lock_seq_before_poll = keep_awake.current_signal_seq();
                    if let Ok(Ok(live_locked)) = tokio::task::spawn_blocking(screen_lock::is_pc_locked).await {
                        if live_locked != pc_locked && keep_awake.reconcile_observed_lock(live_locked, lock_seq_before_poll) {
                            pc_locked = live_locked;
                            let ctx = ActionContext {
                                trigger: if pc_locked { "pc_locked" } else { "pc_unlocked" }.to_string(),
                                ..Default::default()
                            };
                            if pc_locked {
                                proximity.notify_screen_locked();
                                let _ = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                let results = execute_actions(&cfg.pc_lock_actions, &ctx, &host).await;
                                if !results.is_empty() {
                                    emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: ctx.trigger, results });
                                }
                            } else {
                                proximity.notify_screen_unlocked_at(now);
                                let results = execute_actions(&cfg.pc_unlock_actions, &ctx, &host).await;
                                if !results.is_empty() {
                                    emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: ctx.trigger, results });
                                }
                            }
                            let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                            let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, now, &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                            update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                        }
                    }
                }

                // Single-flight Bluetooth proximity poll: never block the RPC loop or spawn duplicates.
                if cfg.bluetooth.enabled
                    && active_bt_probe.is_none()
                    && now.saturating_duration_since(last_bt_poll) >= Duration::from_millis(cfg.bluetooth.poll_interval_ms)
                {
                    last_bt_poll = now;
                    bt_poll_gen = bt_poll_gen.saturating_add(1);
                    let (slot, rx) = spawn_bt_probe(&bt_lister, bt_poll_gen, BtProbeKind::Tick);
                    active_bt_probe = Some(slot);
                    active_bt_rx = Some(rx);
                } else if !cfg.bluetooth.enabled && keep_awake.is_active() {
                    let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                    if let Some(mut next_status) = last_proximity_status.clone() {
                        next_status.keep_awake_active = keep_awake_active;
                        update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                    }
                }

                // Phone keyword rule polling runs BEFORE periodic phone refresh so due
                // rules always observe a just-completed probe snapshot (including reporting
                // real offline status) before the next background refresh can start.
                // Initial empty state is still gated until first discovery completes.
                if should_evaluate_phone_rules(initial_phone_discovery_done) {
                    let mut tick_foreground_cache: HashMap<
                        (PhonePlatform, String),
                        Result<Option<crate::phone::ForegroundAppInfo>, String>,
                    > = HashMap::new();
                    for rule in &cfg.phone_keyword_rules {
                        if !rule.enabled {
                            continue;
                        }
                        let interval = Duration::from_secs_f64(rule.check_interval_sec);
                        let due = last_rule_poll
                            .get(&rule.id)
                            .map(|t| now.saturating_duration_since(*t) >= interval)
                            .unwrap_or(true);
                        if !due {
                            continue;
                        }
                        let target = phone_devices.iter().find(|d| {
                            d.connected
                                && rule.device_platform.map(|p| p == d.platform).unwrap_or(true)
                                && rule.device_id.as_deref().map(|id| id == d.id).unwrap_or(true)
                        });
                        // Defer unmatched rules while any phone refresh is in flight so
                        // newly added/updated rules never flash false offline status or
                        // consume their first `check_interval_sec` window.
                        if target.is_none()
                            && should_defer_unmatched_rule(
                                initial_phone_discovery_done,
                                active_phone_probe.is_some(),
                            )
                        {
                            continue;
                        }
                        last_rule_poll.insert(rule.id.clone(), now);
                        let Some(dev) = target else {
                            let disconnected_match = phone_devices.iter().find(|d| {
                                !d.connected
                                    && rule.device_platform.map(|p| p == d.platform).unwrap_or(true)
                                    && rule.device_id.as_deref().map(|id| id == d.id).unwrap_or(true)
                            });
                            let err_msg = match disconnected_match {
                                Some(d) => d.status.clone().unwrap_or_else(|| "device_disconnected".to_string()),
                                None => "device_not_connected".to_string(),
                            };
                            let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                rule_id: rule.id.clone(),
                                ..Default::default()
                            });
                            next_status.last_error = Some(err_msg);
                            update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            continue;
                        };
                        let backend = match dev.platform {
                            PhonePlatform::Android => android.as_ref(),
                            PhonePlatform::Ios => ios.as_ref(),
                        };
                        let effective_rule = effective_runtime_rule(rule, dev);
                        let prefetched_fg = if effective_rule.has_app_filter() {
                            let cache_key = (dev.platform, dev.id.clone());
                            let entry = match tick_foreground_cache.get(&cache_key) {
                                Some(existing) => existing.clone(),
                                None => {
                                    let fetched = backend.foreground_app(&dev.id).await;
                                    tick_foreground_cache.insert(cache_key, fetched.clone());
                                    fetched
                                }
                            };
                            Some(entry)
                        } else {
                            None
                        };
                        let scan_ts = now_epoch_ms();
                        match watcher
                            .evaluate_rule_once_with_app_context(
                                &effective_rule,
                                &dev.id,
                                backend,
                                ocr.as_ref(),
                                pc_locked,
                                now,
                                prefetched_fg.as_ref(),
                            )
                            .await
                        {
                            Ok((RuleEvaluation::Matched(matched), dbg, fg_app)) => {
                                let orientation = backend.last_orientation(&dev.id);
                                emit_event(&ev_tx, RpcEvent::RuleTriggered {
                                    rule_id: rule.id.clone(),
                                    device_id: dev.id.clone(),
                                    matched: matched.clone(),
                                });
                                let ctx = ActionContext {
                                    trigger: format!("phone_keyword:{}", rule.id),
                                    device_name: dev.name.clone(),
                                    keyword: matched.keyword.clone(),
                                    matched_text: matched.matched_text.clone(),
                                    matched_bbox: Some(matched.bbox),
                                };
                                let results = execute_actions(&rule.actions, &ctx, &host).await;
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                if last_proximity_status.as_ref().map(|s| s.keep_awake_active) != Some(keep_awake_active) {
                                    let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                    update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                                }
                                let failed_detail = results.iter().find(|r| !r.ok).map(|r| format!("{}: {}", r.action_type, r.detail));
                                let all_ok = failed_detail.is_none();
                                let detail = failed_detail.clone().or_else(|| results.last().map(|r| r.detail.clone()));
                                let (last_source, last_scan_total_hits, last_recognized_texts) = dbg
                                    .map(|d| (d.source, d.total_hits, d.hits))
                                    .unwrap_or((Some(matched.source), 0, Vec::new()));
                                update_rule_status(&ev_tx, &mut rule_statuses, RuleStatus {
                                    rule_id: rule.id.clone(),
                                    last_error: failed_detail,
                                    last_triggered_at_ms: Some(scan_ts),
                                    last_matched_text: Some(matched.matched_text),
                                    last_action_ok: if results.is_empty() { None } else { Some(all_ok) },
                                    last_action_detail: detail,
                                    last_scan_at_ms: Some(scan_ts),
                                    last_source,
                                    last_orientation: orientation,
                                    last_scan_total_hits,
                                    last_recognized_texts,
                                    foreground_app: fg_app,
                                    app_filter_status: None,
                                });
                                emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: ctx.trigger, results });
                            }
                            Ok((RuleEvaluation::NoMatch, dbg, fg_app)) => {
                                let orientation = backend.last_orientation(&dev.id);
                                let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                                next_status.last_error = None;
                                next_status.last_scan_at_ms = Some(scan_ts);
                                next_status.last_orientation = orientation.or(next_status.last_orientation);
                                next_status.foreground_app = fg_app;
                                next_status.app_filter_status = None;
                                if let Some(d) = dbg {
                                    next_status.last_source = d.source;
                                    next_status.last_scan_total_hits = d.total_hits;
                                    next_status.last_recognized_texts = d.hits;
                                }
                                update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            }
                            Ok((RuleEvaluation::SkippedAppBlocked { app, .. }, _, _)) => {
                                let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                                next_status.last_error = None;
                                next_status.last_scan_at_ms = Some(scan_ts);
                                next_status.foreground_app = app;
                                next_status.app_filter_status = Some("blocked".into());
                                update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            }
                            Ok((RuleEvaluation::SkippedAppNotAllowed { app }, _, _)) => {
                                let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                                next_status.last_error = None;
                                next_status.last_scan_at_ms = Some(scan_ts);
                                next_status.foreground_app = app;
                                next_status.app_filter_status = Some("not_allowed".into());
                                update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            }
                            Ok((RuleEvaluation::SkippedAppForegroundUnavailable, _, _)) => {
                                let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                                next_status.last_error = None;
                                next_status.last_scan_at_ms = Some(scan_ts);
                                next_status.foreground_app = None;
                                next_status.app_filter_status = Some(APP_FILTER_FOREGROUND_UNAVAILABLE.into());
                                update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            }
                            Ok(_) => {}
                            Err(err) => {
                                let orientation = backend.last_orientation(&dev.id);
                                let mut next_status = rule_statuses.get(&rule.id).cloned().unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                                next_status.last_error = Some(err.clone());
                                next_status.last_scan_at_ms = Some(scan_ts);
                                if orientation.is_some() {
                                    next_status.last_orientation = orientation;
                                }
                                update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                                emit_event(&ev_tx, RpcEvent::Log { level: "warn".into(), message: format!("rule '{}' failed: {err}", rule.id) });
                            }
                        }
                    }
                }

                // Single-flight periodic phone refresh when at least one keyword rule is enabled.
                // Runs after rule evaluation so slow probes never starve unmatched rules.
                let refresh_now = Instant::now();
                if active_phone_probe.is_none()
                    && should_refresh_phones(&cfg.phone_keyword_rules, last_phone_refresh, refresh_now, phone_refresh_interval)
                {
                    last_phone_refresh = refresh_now;
                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                    let (slot, rx) = spawn_phone_probe(&android, &ios, phone_poll_gen, PhoneProbeKind::Background);
                    active_phone_probe = Some(slot);
                    active_phone_rx = Some(rx);
                }
            }
        }
    }

    if let Some(slot) = active_bt_probe.take() {
        slot.handle.abort();
        let _ = slot.handle.await;
    }
    if let Some(slot) = active_phone_probe.take() {
        slot.handle.abort();
        let _ = slot.handle.await;
    }
    if let Some(handle) = active_pair_task.take() {
        handle.abort();
        let _ = handle.await;
    }
    reader_task.abort();
    let _ = reader_task.await;
    keep_awake.force_release();
    drop(keep_awake);
    ble_monitor.stop().await;
    if let Some(ios_raw) = owned_ios {
        ios_raw.shutdown().await;
    }
    drop(host);
    drop(ev_tx);
    let _ = writer_task.await;
    Ok(())
}
