//! CLI and JSON-RPC stdio server entrypoint for `imcodes-local-automation`.

use imcodes_local_automation::actions::{
    execute_actions, ActionContext, DefaultActionHost, NotifySessionEvent,
};
use imcodes_local_automation::ble_proof_client::{
    merge_ble_companion_device, BleCompanionSnapshot, BlePresenceMonitor, BleScannerState,
    BtleplugProofClient,
};
use imcodes_local_automation::bluetooth::{
    effective_proximity_actions, list_paired_bluetooth_devices, should_keep_awake_while_near,
    PairedBluetoothDevice, ProximityEvaluation, ProximityEvent, ProximityEventKind,
    ProximityLastEvent, ProximityStateMachine, ProximityStatus, ProximityUnlockSource,
};
use imcodes_local_automation::config::{
    load_config, save_config_atomic, DetectionMode, LocalAutomationConfig, PhoneKeywordRule,
    PhonePlatform,
};
use imcodes_local_automation::edge_unlock::DEFAULT_EDGE_PANEL_BASE_URL;
use imcodes_local_automation::keyword_watcher::{
    KeywordWatcherState, RuleEvaluation, APP_FILTER_FOREGROUND_UNAVAILABLE,
};
use imcodes_local_automation::ocr::default_ocr_engine;
use imcodes_local_automation::phone::android::AndroidBackend;
use imcodes_local_automation::phone::ios::IosBackend;
use imcodes_local_automation::phone::ios_remote_pairing::{
    default_pairing_data_dir, probe_remotepairing_handshake, IosWifiPairMode,
    IosWifiPairingResult, DEFAULT_HOST_NAME, DEFAULT_PAIRING_TIMEOUT,
};
use imcodes_local_automation::phone::{
    has_unmatched_enabled_rule, should_refresh_phones, PhoneBackend, PhoneDeviceInfo,
};
use imcodes_local_automation::protocol::{RpcCommand, RpcEvent, RuleStatus};
use imcodes_local_automation::screen_lock;
use imcodes_local_automation::startup_probe::{
    should_apply_startup_probe_result, should_spawn_startup_bt_probe,
};
use imcodes_local_automation::unlock_proof::{
    parse_secret_base64url, verify_device_unlocked_for_source, DefaultUsbUnlockVerifier,
    UnlockGateResult, UNLOCK_BLOCKED_PHONE_LOCKED, UNLOCK_BLOCKED_PROOF_FAILED,
};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

fn print_usage() {
    eprintln!(
        "Usage:\n  \
         imcodes-local-automation devices bluetooth --json\n  \
         imcodes-local-automation devices phones [--data-dir <path>] --json\n  \
         imcodes-local-automation pair ios-wifi [--device <udid>] [--mode auto|usb|wireless] [--timeout-sec 60] [--data-dir <path>] [--host-name <name>] [--probe-addr <ip:port>] [--json]\n  \
         imcodes-local-automation config get --config <path>\n  \
         imcodes-local-automation config set --config <path> --stdin\n  \
         imcodes-local-automation rule upsert --config <path> --stdin\n  \
         imcodes-local-automation rule delete --config <path> --id <ruleId>\n  \
         imcodes-local-automation lock-pc\n  \
         imcodes-local-automation serve --config <path> [--data-dir <path>] [--ocr-bin <path>] [--unlock-token-env <ENV>] [--unlock-proof-secret-env <ENV>] [--edge-url <url>]"
    );
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    let mut i = 0usize;
    while i < args.len() {
        if args[i] == name {
            return args.get(i + 1).cloned();
        }
        i += 1;
    }
    None
}

fn read_stdin_all() -> Result<String, String> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("failed to read stdin: {e}"))?;
    Ok(buf)
}

async fn list_all_phones(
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

fn sync_keep_awake(
    controller: &Arc<screen_lock::KeepAwakeController>,
    ev_tx: &mpsc::UnboundedSender<RpcEvent>,
    cfg: &imcodes_local_automation::config::BluetoothProximityConfig,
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

/// Fast-path handler executed in the stdin reader task before slow event-loop
/// actions can delay external lock signals. Returns the monotonic lock-signal
/// sequence when `line` is `NotifyPcLockState`.
fn fast_handle_lock_rpc_line(
    line: &str,
    controller: &Arc<screen_lock::KeepAwakeController>,
    ev_tx: &mpsc::UnboundedSender<RpcEvent>,
) -> Option<u64> {
    if !line.contains("notify_pc_lock_state") {
        return None;
    }
    let Ok(RpcCommand::NotifyPcLockState { locked, .. }) = serde_json::from_str::<RpcCommand>(line.trim()) else {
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
    cfg: &imcodes_local_automation::config::BluetoothProximityConfig,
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

/// Resolve the effective runtime rule for a target phone without weakening
/// `KeywordWatcherState`'s strict `DetectionMode` unit semantics: when an iOS rule
/// selects `ui_text` on a device lacking WDA `ui_text` capability, fall back to `ocr`.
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

#[tokio::main]
async fn main() {
    // Pure-Rust ring provider keeps TLS free of OpenSSL / C-toolchain dependencies.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        print_usage();
        std::process::exit(if args.is_empty() { 2 } else { 0 });
    }

    let result = match args[0].as_str() {
        "devices" => handle_devices(&args[1..]).await,
        "pair" => handle_pair(&args[1..]).await,
        "config" => handle_config(&args[1..]),
        "rule" => handle_rule(&args[1..]),
        "lock-pc" => screen_lock::lock_pc(),
        "serve" => handle_serve(&args[1..]).await,
        other => {
            print_usage();
            Err(format!("unknown subcommand '{other}'"))
        }
    };

    if let Err(err) = result {
        eprintln!("{{\"ok\":false,\"error\":{}}}", serde_json::to_string(&err).unwrap_or_else(|_| "\"error\"".into()));
        std::process::exit(1);
    }
}

async fn handle_devices(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "bluetooth" => {
            let devices = list_paired_bluetooth_devices().await?;
            println!("{}", serde_json::to_string_pretty(&devices).map_err(|e| e.to_string())?);
            Ok(())
        }
        "phones" => {
            let data_dir = flag_value(args, "--data-dir")
                .map(PathBuf::from)
                .unwrap_or_else(default_pairing_data_dir);
            let android: Arc<dyn PhoneBackend> = Arc::new(AndroidBackend::default());
            let ios: Arc<dyn PhoneBackend> = Arc::new(IosBackend::with_data_dir(data_dir));
            let devices = list_all_phones(&android, &ios).await;
            println!("{}", serde_json::to_string_pretty(&devices).map_err(|e| e.to_string())?);
            Ok(())
        }
        other => Err(format!("unknown devices target '{other}'")),
    }
}

fn parse_ios_wifi_pair_mode(raw: &str) -> Result<IosWifiPairMode, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Ok(IosWifiPairMode::Auto),
        "usb" => Ok(IosWifiPairMode::Usb),
        "wireless" => Ok(IosWifiPairMode::Wireless),
        other => Err(format!("invalid --mode '{other}' (expected auto|usb|wireless)")),
    }
}

fn pair_mode_label(mode: IosWifiPairMode) -> &'static str {
    match mode {
        IosWifiPairMode::Auto => "auto",
        IosWifiPairMode::Usb => "usb",
        IosWifiPairMode::Wireless => "wireless",
    }
}

async fn handle_pair(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    if sub != "ios-wifi" {
        return Err(format!("unknown pair target '{sub}' (expected ios-wifi)"));
    }
    let json_mode = args.iter().any(|a| a == "--json");
    let host_name = flag_value(args, "--host-name");
    if let Some(raw_addr) = flag_value(args, "--probe-addr") {
        let addr: std::net::SocketAddr = raw_addr
            .parse()
            .map_err(|e| format!("invalid --probe-addr '{raw_addr}': {e}"))?;
        let host = host_name.as_deref().unwrap_or(DEFAULT_HOST_NAME);
        let info = probe_remotepairing_handshake(addr, host).await?;
        println!("{}", serde_json::to_string_pretty(&info).map_err(|e| e.to_string())?);
        return Ok(());
    }

    let device_id = flag_value(args, "--device");
    let mode = match flag_value(args, "--mode") {
        Some(raw) => parse_ios_wifi_pair_mode(&raw)?,
        None => IosWifiPairMode::Auto,
    };
    let timeout_sec = match flag_value(args, "--timeout-sec") {
        Some(raw) => raw
            .parse::<u64>()
            .map_err(|e| format!("invalid --timeout-sec '{raw}': {e}"))?
            .clamp(5, 300),
        None => DEFAULT_PAIRING_TIMEOUT.as_secs(),
    };
    let data_dir = flag_value(args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_pairing_data_dir);

    let ios = IosBackend::with_data_dir(data_dir);
    let res = ios
        .pair_ios_wifi(
            device_id.as_deref(),
            mode,
            Duration::from_secs(timeout_sec),
            host_name.as_deref(),
            move |pin| {
                if json_mode {
                    let line = serde_json::json!({
                        "event": "pin",
                        "pin": pin,
                    });
                    println!("{line}");
                } else {
                    eprintln!("Enter this pairing PIN on your iPhone: {pin}");
                }
            },
        )
        .await?;

    if json_mode {
        println!("{}", serde_json::to_string(&res).map_err(|e| e.to_string())?);
    } else {
        println!(
            "Paired iOS device {} via {} ({})",
            res.udid, res.mode, res.pairing_file
        );
    }
    Ok(())
}

fn handle_config(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    match sub {
        "get" => {
            let cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            println!("{}", serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?);
            Ok(())
        }
        "set" => {
            let raw = read_stdin_all()?;
            let mut cfg: LocalAutomationConfig =
                serde_json::from_str(&raw).map_err(|e| format!("invalid config JSON: {e}"))?;
            cfg.validate_and_normalize().map_err(|e| e.to_string())?;
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!("{}", serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?);
            Ok(())
        }
        other => Err(format!("unknown config subcommand '{other}'")),
    }
}

fn handle_rule(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    match sub {
        "upsert" => {
            let raw = read_stdin_all()?;
            let mut rule: PhoneKeywordRule =
                serde_json::from_str(&raw).map_err(|e| format!("invalid rule JSON: {e}"))?;
            rule.validate_and_normalize().map_err(|e| e.to_string())?;
            let mut cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            if let Some(existing) = cfg.phone_keyword_rules.iter_mut().find(|r| r.id == rule.id) {
                *existing = rule.clone();
            } else {
                cfg.phone_keyword_rules.push(rule.clone());
            }
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!("{}", serde_json::to_string_pretty(&rule).map_err(|e| e.to_string())?);
            Ok(())
        }
        "delete" => {
            let rule_id =
                flag_value(args, "--id").ok_or_else(|| "missing --id <ruleId>".to_string())?;
            let mut cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            let before = cfg.phone_keyword_rules.len();
            cfg.phone_keyword_rules.retain(|r| r.id != rule_id);
            if cfg.phone_keyword_rules.len() == before {
                return Err(format!("rule '{rule_id}' not found"));
            }
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!("{{\"ok\":true,\"deletedRuleId\":{}}}", serde_json::to_string(&rule_id).unwrap_or_default());
            Ok(())
        }
        other => Err(format!("unknown rule subcommand '{other}'")),
    }
}

async fn handle_serve(args: &[String]) -> Result<(), String> {
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    let data_dir = flag_value(args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_pairing_data_dir);
    let ocr_bin = flag_value(args, "--ocr-bin").map(PathBuf::from);
    let edge_panel_url =
        flag_value(args, "--edge-url").unwrap_or_else(|| DEFAULT_EDGE_PANEL_BASE_URL.to_string());
    let unlock_token = flag_value(args, "--unlock-token-env")
        .and_then(|env_name| std::env::var(env_name).ok())
        .filter(|v| !v.trim().is_empty());
    let unlock_proof_secret = flag_value(args, "--unlock-proof-secret-env")
        .and_then(|env_name| std::env::var(env_name).ok())
        .and_then(|raw| parse_secret_base64url(&raw).ok());
    let usb_unlock_verifier = DefaultUsbUnlockVerifier::default();
    let ble_unlock_verifier = BtleplugProofClient::default();

    let mut cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
    let ocr = default_ocr_engine(ocr_bin.as_deref());
    let android: Arc<dyn PhoneBackend> = Arc::new(AndroidBackend::default());
    let ios_raw = Arc::new(IosBackend::with_data_dir(data_dir));
    let ios: Arc<dyn PhoneBackend> = ios_raw.clone();
    let mut phones: HashMap<PhonePlatform, Arc<dyn PhoneBackend>> = HashMap::new();
    phones.insert(PhonePlatform::Android, android.clone());
    phones.insert(PhonePlatform::Ios, ios.clone());

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<RpcEvent>();
    let writer_task = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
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
        edge_panel_url,
        unlock_token,
        phones,
        on_notify: Arc::new(move |payload: NotifySessionEvent| {
            emit_event(&notify_tx, RpcEvent::NotifySession { payload });
        }),
        on_pc_locked: Some(Arc::new(move || {
            // Suppress keep-awake immediately without fabricating an observed OS
            // lock transition, so pc_lock_actions still fire once when locked.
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
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let lock_seq = fast_handle_lock_rpc_line(&line, &reader_keep_awake, &reader_ev_tx);
            if cmd_tx.send((line, lock_seq)).is_err() {
                break;
            }
        }
    });

    let mut ble_monitor = BlePresenceMonitor::new();
    let has_pair_secret = unlock_proof_secret.is_some();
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
    let mut bt_poll_gen: u64 = 0;
    let mut phone_poll_gen: u64 = 0;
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
        Result<IosWifiPairingResult, String>,
    )>();
    let mut active_pair_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut last_proximity_event: Option<ProximityLastEvent> = None;
    let init_keep_awake = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
    let init_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, init_keep_awake);
    let mut last_proximity_status: Option<ProximityStatus> = Some(init_status.clone());
    const PHONE_REFRESH_INTERVAL: Duration = Duration::from_secs(10);
    const PC_LOCK_POLL_INTERVAL: Duration = Duration::from_secs(1);

    // Emit initial state immediately so RPC clients never block on slow OS/hardware discovery.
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

    // Run initial discovery in abortable background tasks returning over oneshot channels.
    // When bluetooth.enabled is true, last_bt_poll is already 60s in the past so the first
    // tick runs the regular BT+BLE poll without issuing a duplicate system_profiler call.
    let (mut init_bt_rx, mut init_bt_handle) = if should_spawn_startup_bt_probe(cfg.bluetooth.enabled) {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<PairedBluetoothDevice>, String>>();
        let handle = tokio::spawn(async move {
            let res = list_paired_bluetooth_devices().await;
            let _ = tx.send(res);
        });
        (Some(rx), Some(handle))
    } else {
        (None, None)
    };
    let (mut init_phones_rx, mut init_phones_handle) = {
        let (tx, rx) = tokio::sync::oneshot::channel::<Vec<PhoneDeviceInfo>>();
        let android_init = Arc::clone(&android);
        let ios_init = Arc::clone(&ios);
        let handle = tokio::spawn(async move {
            let devices = list_all_phones(&android_init, &ios_init).await;
            let _ = tx.send(devices);
        });
        (Some(rx), Some(handle))
    };

    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            // Prioritize interactive RPC commands and pairing completions over background
            // polling ticks so slow OCR scans (> checkIntervalSec) never starve gestures.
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
                        match config.validate_and_normalize().and_then(|_| save_config_atomic(&cfg_path, &config)) {
                            Ok(()) => {
                                let bt_enabled_changed = config.bluetooth.enabled != cfg.bluetooth.enabled;
                                let keep_awake_turned_on = config.bluetooth.keep_awake_while_near && !cfg.bluetooth.keep_awake_while_near;
                                proximity.reset_streaks_on_config_change(&cfg.bluetooth, &config.bluetooth);
                                cfg = config;
                                // Update/release keep-awake BEFORE awaiting BLE scanner teardown.
                                let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                                if bt_enabled_changed {
                                    bt_poll_gen = bt_poll_gen.saturating_add(1);
                                    init_bt_rx = None;
                                    if let Some(handle) = init_bt_handle.take() {
                                        handle.abort();
                                    }
                                    if cfg.bluetooth.enabled {
                                        ble_monitor.reset_pause();
                                    } else {
                                        ble_monitor.stop().await;
                                        last_ble_snapshot = BleCompanionSnapshot {
                                            ble_state: BleScannerState::Disabled,
                                            ..Default::default()
                                        };
                                    }
                                    last_bt_poll = Instant::now() - Duration::from_secs(60);
                                } else if keep_awake_turned_on && cfg.bluetooth.enabled {
                                    last_bt_poll = Instant::now() - Duration::from_secs(60);
                                }
                                let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                                update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                                if has_unmatched_enabled_rule(&cfg.phone_keyword_rules, &phone_devices) {
                                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                                    init_phones_rx = None;
                                    if let Some(handle) = init_phones_handle.take() {
                                        handle.abort();
                                    }
                                    let refreshed = list_all_phones(&android, &ios).await;
                                    last_phone_refresh = Instant::now();
                                    if refreshed != phone_devices {
                                        phone_devices = refreshed;
                                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
                                    }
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
                        match save_config_atomic(&cfg_path, &next) {
                            Ok(()) => {
                                cfg = next;
                                if has_unmatched_enabled_rule(&cfg.phone_keyword_rules, &phone_devices) {
                                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                                    init_phones_rx = None;
                                    if let Some(handle) = init_phones_handle.take() {
                                        handle.abort();
                                    }
                                    let refreshed = list_all_phones(&android, &ios).await;
                                    last_phone_refresh = Instant::now();
                                    if refreshed != phone_devices {
                                        phone_devices = refreshed;
                                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
                                    }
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
                        match save_config_atomic(&cfg_path, &next) {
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
                        bt_poll_gen = bt_poll_gen.saturating_add(1);
                        phone_poll_gen = phone_poll_gen.saturating_add(1);
                        init_bt_rx = None;
                        if let Some(handle) = init_bt_handle.take() {
                            handle.abort();
                        }
                        init_phones_rx = None;
                        if let Some(handle) = init_phones_handle.take() {
                            handle.abort();
                        }
                        ble_monitor.reset_pause();
                        // Enumerate Classic Bluetooth first so the BLE snapshot is captured right before merging.
                        let classic_res = list_paired_bluetooth_devices().await;
                        classic_poll_ok = classic_res.is_ok();
                        let classic = classic_res.unwrap_or_default();
                        let verify_timeout = Duration::from_millis(
                            cfg.bluetooth.device_unlock_proof_timeout_ms.clamp(1_000, 10_000),
                        );
                        ble_monitor
                            .poll(
                                cfg.bluetooth.enabled,
                                unlock_proof_secret.as_ref(),
                                verify_timeout,
                                now_epoch_ms(),
                            )
                            .await;
                        last_ble_snapshot = ble_monitor.last_snapshot(now_epoch_ms());
                        bt_devices = merge_ble_companion_device(classic, &last_ble_snapshot, has_pair_secret);
                        phone_devices = list_all_phones(&android, &ios).await;
                        let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                        let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                        update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                        emit_event(&ev_tx, RpcEvent::BluetoothDevices { id: id.clone(), devices: bt_devices.clone() });
                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id, devices: phone_devices.clone() });
                    }
                    RpcCommand::NotifyPcLockState { id, locked } => {
                        let seq = lock_signal_seq.unwrap_or_else(|| keep_awake.current_signal_seq());
                        // Keep-awake tracks only the latest external generation, while observed
                        // pc_locked transitions and configured actions stay FIFO-ordered.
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
                                kind: if unlock_res.ok {
                                    ProximityEventKind::UnlockTriggered
                                } else {
                                    ProximityEventKind::UnlockError
                                },
                                at_ms: now_epoch_ms(),
                                ok: unlock_res.ok,
                                detail: format!("manual_test: {}", unlock_res.detail),
                            });
                        } else if let Some(lock_res) = results.iter().find(|r| r.action_type == "lock_pc") {
                            last_proximity_event = Some(ProximityLastEvent {
                                kind: if lock_res.ok {
                                    ProximityEventKind::LockTriggered
                                } else {
                                    ProximityEventKind::LockError
                                },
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
                    RpcCommand::PairIosWifi {
                        id,
                        device_id,
                        mode,
                        timeout_sec,
                        host_name,
                    } => {
                        if active_pair_task.as_ref().map(|h| !h.is_finished()).unwrap_or(false) {
                            emit_event(
                                &ev_tx,
                                RpcEvent::Ack {
                                    id,
                                    ok: false,
                                    error: Some("ios_wifi_pairing_in_progress".into()),
                                },
                            );
                            continue;
                        }
                        let mode_str = pair_mode_label(mode).to_string();
                        let timeout = Duration::from_secs(
                            timeout_sec
                                .unwrap_or_else(|| DEFAULT_PAIRING_TIMEOUT.as_secs())
                                .clamp(5, 300),
                        );
                        emit_event(
                            &ev_tx,
                            RpcEvent::IosWifiPairingStatus {
                                id: id.clone(),
                                udid: device_id.clone(),
                                mode: mode_str.clone(),
                                status: "started".into(),
                                pin: None,
                                error: None,
                            },
                        );
                        let ios_pair = ios_raw.clone();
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
                                        emit_event(
                                            &ev_pin,
                                            RpcEvent::IosWifiPairingStatus {
                                                id: id_pin,
                                                udid: udid_pin,
                                                mode: mode_pin,
                                                status: "pin_ready".into(),
                                                pin: Some(pin),
                                                error: None,
                                            },
                                        );
                                    },
                                )
                                .await;
                            let _ = done_tx.send((id_task, mode_done, res));
                        }));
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
                        emit_event(
                            &ev_tx,
                            RpcEvent::IosWifiPairingStatus {
                                id: id.clone(),
                                udid: Some(res.udid),
                                mode: res.mode,
                                status: "paired".into(),
                                pin: res.pin,
                                error: None,
                            },
                        );
                        phone_poll_gen = phone_poll_gen.saturating_add(1);
                        init_phones_rx = None;
                        if let Some(handle) = init_phones_handle.take() {
                            handle.abort();
                        }
                        phone_devices = list_all_phones(&android, &ios).await;
                        last_phone_refresh = Instant::now();
                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: true, error: None });
                    }
                    Err(err) => {
                        emit_event(
                            &ev_tx,
                            RpcEvent::IosWifiPairingStatus {
                                id: id.clone(),
                                udid: None,
                                mode: mode_str,
                                status: "failed".into(),
                                pin: None,
                                error: Some(err.clone()),
                            },
                        );
                        emit_event(&ev_tx, RpcEvent::Ack { id, ok: false, error: Some(err) });
                    }
                }
            }
            init_bt_res = async {
                match init_bt_rx.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            }, if init_bt_rx.is_some() => {
                init_bt_rx = None;
                init_bt_handle = None;
                if let Ok(classic_res) = init_bt_res {
                    if should_apply_startup_probe_result(bt_poll_gen) {
                        classic_poll_ok = classic_res.is_ok();
                        let merged = merge_ble_companion_device(
                            classic_res.unwrap_or_default(),
                            &last_ble_snapshot,
                            has_pair_secret,
                        );
                        if merged != bt_devices {
                            bt_devices = merged;
                            emit_event(&ev_tx, RpcEvent::BluetoothDevices { id: None, devices: bt_devices.clone() });
                        }
                        let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                        let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, Instant::now(), &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                        update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                    }
                }
            }
            init_phones_res = async {
                match init_phones_rx.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            }, if init_phones_rx.is_some() => {
                init_phones_rx = None;
                init_phones_handle = None;
                if let Ok(refreshed) = init_phones_res {
                    if should_apply_startup_probe_result(phone_poll_gen) && refreshed != phone_devices {
                        phone_devices = refreshed;
                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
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

                // Bluetooth proximity poll (Classic BT first, then paired BLE companion scanner
                // so the BLE snapshot reflects live freshness right at evaluation time).
                if cfg.bluetooth.enabled && now.saturating_duration_since(last_bt_poll) >= Duration::from_millis(cfg.bluetooth.poll_interval_ms) {
                    last_bt_poll = now;
                    bt_poll_gen = bt_poll_gen.saturating_add(1);
                    init_bt_rx = None;
                    if let Some(handle) = init_bt_handle.take() {
                        handle.abort();
                    }
                    let classic_res = list_paired_bluetooth_devices().await;
                    classic_poll_ok = classic_res.is_ok();
                    let classic = match classic_res {
                        Ok(list) => list,
                        Err(err) => {
                            emit_event(&ev_tx, RpcEvent::Log { level: "warn".into(), message: err });
                            bt_devices
                                .iter()
                                .filter(|d| {
                                    d.id.trim().to_ascii_lowercase()
                                        != imcodes_local_automation::bluetooth::BLE_COMPANION_DEVICE_ID
                                })
                                .cloned()
                                .collect()
                        }
                    };
                    let verify_timeout = Duration::from_millis(
                        cfg.bluetooth.device_unlock_proof_timeout_ms.clamp(1_000, 10_000),
                    );
                    ble_monitor
                        .poll(
                            true,
                            unlock_proof_secret.as_ref(),
                            verify_timeout,
                            now_epoch_ms(),
                        )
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
                            ProximityEvaluation::Unlock(ProximityUnlockSource::BleCompanion) => {
                                // BLE-triggered unlock MUST verify the BLE companion's own fresh proof;
                                // never accept an unrelated unlocked USB phone plugged into the PC.
                                (ProximityEvent::Unlock, None, false, true)
                            }
                            ProximityEvaluation::Unlock(ProximityUnlockSource::Classic(dev_id)) => {
                                (ProximityEvent::Unlock, Some(dev_id), true, false)
                            }
                        };
                        let mut blocked_unlock = false;
                        if ev == ProximityEvent::Unlock && cfg.bluetooth.require_device_unlocked {
                            match verify_device_unlocked_for_source(
                                &cfg.bluetooth,
                                &bt_devices,
                                &phone_devices,
                                unlock_proof_secret.as_ref(),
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
                                    emit_event(
                                        &ev_tx,
                                        RpcEvent::ProximityUnlockBlocked {
                                            reason: "phone_locked".into(),
                                            detail: UNLOCK_BLOCKED_PHONE_LOCKED.into(),
                                        },
                                    );
                                    emit_event(
                                        &ev_tx,
                                        RpcEvent::Log {
                                            level: "info".into(),
                                            message: UNLOCK_BLOCKED_PHONE_LOCKED.into(),
                                        },
                                    );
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
                                    emit_event(
                                        &ev_tx,
                                        RpcEvent::ProximityUnlockBlocked {
                                            reason: "proof_failed".into(),
                                            detail: detail.clone(),
                                        },
                                    );
                                    emit_event(
                                        &ev_tx,
                                        RpcEvent::Log {
                                            level: "warn".into(),
                                            message: detail,
                                        },
                                    );
                                }
                            }
                        }
                        if !blocked_unlock && is_ble_unlock {
                            // Re-check BLE sighting and RSSI freshness right before executing unlock
                            // in case proof verification pushed the observation past its expiry window.
                            let pre_exec_ble = ble_monitor.last_snapshot(now_epoch_ms());
                            if !imcodes_local_automation::ble_proof_client::ble_snapshot_allows_unlock(
                                &pre_exec_ble,
                                cfg.bluetooth.unlock_threshold_dbm,
                            ) {
                                blocked_unlock = true;
                                last_ble_snapshot = pre_exec_ble;
                                let detail = format!("{UNLOCK_BLOCKED_PROOF_FAILED}:ble_observation_stale");
                                last_proximity_event = Some(ProximityLastEvent {
                                    kind: ProximityEventKind::UnlockBlocked,
                                    at_ms: now_epoch_ms(),
                                    ok: false,
                                    detail: detail.clone(),
                                });
                                emit_event(
                                    &ev_tx,
                                    RpcEvent::ProximityUnlockBlocked {
                                        reason: "proof_failed".into(),
                                        detail: detail.clone(),
                                    },
                                );
                                emit_event(
                                    &ev_tx,
                                    RpcEvent::Log {
                                        level: "warn".into(),
                                        message: detail,
                                    },
                                );
                            }
                        }
                        if !blocked_unlock {
                            let trigger = match ev {
                                ProximityEvent::Lock => "bluetooth_away",
                                ProximityEvent::Unlock => "bluetooth_near",
                            };
                            let actions = effective_proximity_actions(ev, &cfg.bluetooth);
                            let ctx = ActionContext {
                                trigger: trigger.to_string(),
                                ..Default::default()
                            };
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
                            last_proximity_event = Some(ProximityLastEvent {
                                kind,
                                at_ms: now_epoch_ms(),
                                ok: failed.is_none(),
                                detail,
                            });
                            emit_event(&ev_tx, RpcEvent::ActionResult { id: None, trigger: trigger.to_string(), results });
                        }
                    }
                    let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                    let next_status = build_live_proximity_status(&proximity, &cfg.bluetooth, &bt_devices, pc_locked, now, &last_ble_snapshot, &last_proximity_event, keep_awake_active);
                    update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                } else if !cfg.bluetooth.enabled && keep_awake.is_active() {
                    let keep_awake_active = sync_keep_awake(&keep_awake, &ev_tx, &cfg.bluetooth, pc_locked, &bt_devices, &last_ble_snapshot, classic_poll_ok);
                    if let Some(mut next_status) = last_proximity_status.clone() {
                        next_status.keep_awake_active = keep_awake_active;
                        update_proximity_status(&ev_tx, &mut last_proximity_status, next_status);
                    }
                }

                // Periodic phone refresh when at least one keyword rule is enabled.
                if should_refresh_phones(&cfg.phone_keyword_rules, last_phone_refresh, now, PHONE_REFRESH_INTERVAL) {
                    last_phone_refresh = now;
                    phone_poll_gen = phone_poll_gen.saturating_add(1);
                    init_phones_rx = None;
                    if let Some(handle) = init_phones_handle.take() {
                        handle.abort();
                    }
                    let refreshed = list_all_phones(&android, &ios).await;
                    if refreshed != phone_devices {
                        phone_devices = refreshed;
                        emit_event(&ev_tx, RpcEvent::PhoneDevices { id: None, devices: phone_devices.clone() });
                    }
                }

                // Phone keyword rule polling.
                let mut tick_foreground_cache: std::collections::HashMap<
                    (PhonePlatform, String),
                    Result<Option<imcodes_local_automation::phone::ForegroundAppInfo>, String>,
                > = std::collections::HashMap::new();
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
                    last_rule_poll.insert(rule.id.clone(), now);
                    let target = phone_devices.iter().find(|d| {
                        d.connected
                            && rule.device_platform.map(|p| p == d.platform).unwrap_or(true)
                            && rule.device_id.as_deref().map(|id| id == d.id).unwrap_or(true)
                    });
                    let Some(dev) = target else {
                        let disconnected_match = phone_devices.iter().find(|d| {
                            !d.connected
                                && rule.device_platform.map(|p| p == d.platform).unwrap_or(true)
                                && rule.device_id.as_deref().map(|id| id == d.id).unwrap_or(true)
                        });
                        let err_msg = match disconnected_match {
                            Some(d) => d
                                .status
                                .clone()
                                .unwrap_or_else(|| "device_disconnected".to_string()),
                            None => "device_not_connected".to_string(),
                        };
                        let mut next_status = rule_statuses
                            .get(&rule.id)
                            .cloned()
                            .unwrap_or_else(|| RuleStatus {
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
                            let failed_detail = results
                                .iter()
                                .find(|r| !r.ok)
                                .map(|r| format!("{}: {}", r.action_type, r.detail));
                            let all_ok = failed_detail.is_none();
                            let detail = failed_detail
                                .clone()
                                .or_else(|| results.last().map(|r| r.detail.clone()));
                            let (last_source, last_scan_total_hits, last_recognized_texts) = dbg
                                .map(|d| (d.source, d.total_hits, d.hits))
                                .unwrap_or((Some(matched.source), 0, Vec::new()));
                            update_rule_status(
                                &ev_tx,
                                &mut rule_statuses,
                                RuleStatus {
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
                                },
                            );
                            emit_event(&ev_tx, RpcEvent::ActionResult {
                                id: None,
                                trigger: ctx.trigger,
                                results,
                            });
                        }
                        Ok((RuleEvaluation::NoMatch, dbg, fg_app)) => {
                            let orientation = backend.last_orientation(&dev.id);
                            let mut next_status = rule_statuses
                                .get(&rule.id)
                                .cloned()
                                .unwrap_or_else(|| RuleStatus {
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
                            let mut next_status = rule_statuses
                                .get(&rule.id)
                                .cloned()
                                .unwrap_or_else(|| RuleStatus {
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
                            let mut next_status = rule_statuses
                                .get(&rule.id)
                                .cloned()
                                .unwrap_or_else(|| RuleStatus {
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
                            let mut next_status = rule_statuses
                                .get(&rule.id)
                                .cloned()
                                .unwrap_or_else(|| RuleStatus {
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
                            let mut next_status = rule_statuses
                                .get(&rule.id)
                                .cloned()
                                .unwrap_or_else(|| RuleStatus {
                                    rule_id: rule.id.clone(),
                                    ..Default::default()
                                });
                            next_status.last_error = Some(err.clone());
                            next_status.last_scan_at_ms = Some(scan_ts);
                            if orientation.is_some() {
                                next_status.last_orientation = orientation;
                            }
                            update_rule_status(&ev_tx, &mut rule_statuses, next_status);
                            emit_event(&ev_tx, RpcEvent::Log {
                                level: "warn".into(),
                                message: format!("rule '{}' failed: {err}", rule.id),
                            });
                        }
                    }
                }
            }
        }
    }

    if let Some(handle) = init_bt_handle.take() {
        handle.abort();
        let _ = handle.await;
    }
    if let Some(handle) = init_phones_handle.take() {
        handle.abort();
        let _ = handle.await;
    }
    if let Some(handle) = active_pair_task.take() {
        handle.abort();
        let _ = handle.await;
    }
    // Abort stdin reader first so its cloned `ev_tx` is dropped before
    // waiting for `writer_task` to flush the Shutdown ACK and exit.
    reader_task.abort();
    let _ = reader_task.await;
    // Release OS keep-awake assertion explicitly before `process::exit(0)`,
    // which bypasses stack `Drop` destructors.
    keep_awake.force_release();
    drop(keep_awake);
    ble_monitor.stop().await;
    ios_raw.shutdown().await;
    drop(host);
    drop(ev_tx);
    let _ = writer_task.await;
    // Exit immediately after flushing stdout because tokio::io::stdin() reads on a
    // blocking pool thread that would otherwise keep process shutdown waiting.
    std::process::exit(0);
}
