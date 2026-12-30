//! Pure-Rust cross-platform BLE GATT central client for offline Phone Unlocked-State
//! Verification and live BLE companion proximity monitoring.
//!
//! Uses `btleplug` (CoreBluetooth on macOS, WinRT on Windows, BlueZ on Linux)
//! strictly inside `imcodes-local-automation` so `imcodes-edge` stays free of BLE dependencies.

use crate::bluetooth::{BleCompanionPresence, PairedBluetoothDevice, BLE_COMPANION_DEVICE_ID};
use crate::unlock_proof::{
    build_challenge, current_timestamp_ms, generate_nonce, verify_proof, BleUnlockProofVerifier,
    BoxFuture, ProofError, UnlockProofOutcome, PROXIMITY_PRESENCE_CHAR_UUID,
    PROXIMITY_PRESENCE_SERVICE_UUID, PROXIMITY_PROOF_MAX_SKEW_MS, PROXIMITY_SECRET_LEN,
};
use btleplug::api::{
    Central, CentralEvent, CentralState, Manager as _, Peripheral as _, ScanFilter, WriteType,
};
use btleplug::platform::{Adapter, Manager};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

const MAX_READ_ATTEMPTS_PER_PERIPHERAL: usize = 4;
pub const BLE_COMPANION_FRESHNESS_MS: u64 = 12_000;
pub const BLE_COMPANION_VERIFY_CACHE_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BleScannerState {
    Ready,
    Scanning,
    Unauthorized,
    PoweredOff,
    Unavailable,
    Disabled,
}

impl BleScannerState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Scanning => "scanning",
            Self::Unauthorized => "unauthorized",
            Self::PoweredOff => "powered_off",
            Self::Unavailable => "unavailable",
            Self::Disabled => "disabled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BleCompanionSnapshot {
    pub ble_state: BleScannerState,
    pub ble_error: Option<String>,
    pub seen: bool,
    pub rssi: Option<i32>,
    pub last_seen_ms: Option<u64>,
    pub peripheral_name: Option<String>,
    /// Strictly `true` only when a challenge-response HMAC signature matched our local secret.
    pub verified: bool,
    pub verified_unlocked: Option<bool>,
}

impl Default for BleCompanionSnapshot {
    fn default() -> Self {
        Self {
            ble_state: BleScannerState::Disabled,
            ble_error: None,
            seen: false,
            rssi: None,
            last_seen_ms: None,
            peripheral_name: None,
            verified: false,
            verified_unlocked: None,
        }
    }
}

/// Bound for detached BLE disconnect cleanup so CoreBluetooth disconnects never
/// stall the proximity poll loop or settings IPC beyond the verification budget.
pub const BLE_DISCONNECT_TIMEOUT: Duration = Duration::from_millis(500);

/// Return `true` only when a live BLE companion snapshot is currently fresh,
/// HMAC-verified, and strong enough to satisfy the configured unlock threshold.
pub fn ble_snapshot_allows_unlock(
    snapshot: &BleCompanionSnapshot,
    unlock_threshold_dbm: i32,
) -> bool {
    snapshot.seen
        && snapshot.verified
        && snapshot
            .rssi
            .map(|r| r >= unlock_threshold_dbm)
            .unwrap_or(false)
}

/// Execute a BLE peripheral lookup/challenge under a single `timeout` budget while
/// running cleanup (`disconnect`) in a detached bounded task so slow teardowns
/// never push the caller past `timeout`.
pub async fn run_bounded_challenge_with_cleanup<F, C>(
    timeout: Duration,
    op: F,
    cleanup: C,
) -> ChallengeOutcome
where
    F: std::future::Future<Output = ChallengeOutcome>,
    C: std::future::Future<Output = ()> + Send + 'static,
{
    let res = tokio::time::timeout(timeout, op).await;
    tokio::spawn(async move {
        let _ = tokio::time::timeout(BLE_DISCONNECT_TIMEOUT, cleanup).await;
    });
    match res {
        Ok(outcome) => outcome,
        Err(_) => ChallengeOutcome {
            outcome: UnlockProofOutcome::ProofFailed("ble_proof_timeout".to_string()),
            hmac_verified: false,
        },
    }
}

impl BleCompanionSnapshot {
    pub fn as_presence(&self) -> BleCompanionPresence {
        BleCompanionPresence {
            seen: self.seen,
            verified: self.verified,
            rssi: self.rssi,
        }
    }
}

/// A real advertisement observation stamped at producer receipt time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BleAdvObservation {
    pub id: String,
    pub rssi: Option<i32>,
    pub name: Option<String>,
    pub observed_at_ms: u64,
}

/// Per-device observation state so RSSI freshness, sighting freshness, and identity
/// verification each expire independently and never bleed across peripherals.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ObservedPeripheral {
    rssi: Option<i32>,
    rssi_at_ms: Option<u64>,
    last_seen_ms: u64,
    name: Option<String>,
}

/// Merge the paired IM.codes BLE companion beacon as a first-class Bluetooth device entry.
///
/// Security boundary: only exposes `connected: true` and live `rssi` when the beacon has
/// been cryptographically HMAC-verified against our local pairing secret.
pub fn merge_ble_companion_device(
    mut classic: Vec<PairedBluetoothDevice>,
    ble: &BleCompanionSnapshot,
    has_pair_secret: bool,
) -> Vec<PairedBluetoothDevice> {
    classic.retain(|d| d.id.trim().to_ascii_lowercase() != BLE_COMPANION_DEVICE_ID);
    if has_pair_secret {
        let verified_seen = ble.seen && ble.verified;
        classic.push(PairedBluetoothDevice {
            id: BLE_COMPANION_DEVICE_ID.to_string(),
            name: ble
                .peripheral_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "IM.codes BLE Companion".to_string()),
            paired: true,
            connected: verified_seen,
            rssi: if verified_seen { ble.rssi } else { None },
            minor_type: Some("BLE Companion".to_string()),
        });
    }
    classic
}

/// Result of a single HMAC challenge-response attempt.
/// `hmac_verified` is `true` for BOTH `Unlocked` and `PhoneLocked` because `verify_proof`
/// checks constant-time HMAC, nonce, and timestamp skew before checking the lock bit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChallengeOutcome {
    pub outcome: UnlockProofOutcome,
    pub hmac_verified: bool,
}

#[derive(Default)]
pub struct BtleplugProofClient;

impl BtleplugProofClient {
    async fn run_challenge_response(
        secret: &[u8; PROXIMITY_SECRET_LEN],
    ) -> UnlockProofOutcome {
        if let Some((BleScannerState::Unauthorized, msg)) = check_os_bluetooth_authorization() {
            return UnlockProofOutcome::ProofFailed(msg);
        }
        let Ok(service_uuid) = Uuid::parse_str(PROXIMITY_PRESENCE_SERVICE_UUID) else {
            return UnlockProofOutcome::ProofFailed("invalid_service_uuid".to_string());
        };
        let Ok(char_uuid) = Uuid::parse_str(PROXIMITY_PRESENCE_CHAR_UUID) else {
            return UnlockProofOutcome::ProofFailed("invalid_char_uuid".to_string());
        };

        let manager = match Manager::new().await {
            Ok(m) => m,
            Err(e) => return UnlockProofOutcome::ProofFailed(format!("ble_manager_error: {e}")),
        };
        let adapters = match manager.adapters().await {
            Ok(a) => a,
            Err(e) => return UnlockProofOutcome::ProofFailed(format!("ble_adapters_error: {e}")),
        };
        let Some(adapter) = adapters.into_iter().next() else {
            return UnlockProofOutcome::ProofFailed("ble_adapter_missing".to_string());
        };

        if let Err(e) = adapter
            .start_scan(ScanFilter {
                services: vec![service_uuid],
            })
            .await
        {
            return UnlockProofOutcome::ProofFailed(classify_ble_error(&e).1);
        }

        let mut last_error = "ble_presence_device_not_found".to_string();
        let mut scanned_count = 0usize;

        for attempt in 0..8 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            let peripherals = match adapter.peripherals().await {
                Ok(list) => list,
                Err(e) => {
                    last_error = format!("ble_peripherals_error: {e}");
                    continue;
                }
            };
            let mut matching = Vec::new();
            for p in peripherals {
                if let Ok(Some(props)) = p.properties().await {
                    if props.services.iter().any(|u| *u == service_uuid) {
                        matching.push(p);
                    }
                }
            }
            if matching.is_empty() {
                continue;
            }
            scanned_count = matching.len();
            let _ = adapter.stop_scan().await;

            for peripheral in matching {
                let res =
                    Self::challenge_peripheral(&peripheral, service_uuid, char_uuid, secret).await;
                let p_cleanup = peripheral.clone();
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(BLE_DISCONNECT_TIMEOUT, p_cleanup.disconnect()).await;
                });
                match res.outcome {
                    UnlockProofOutcome::Unlocked => return UnlockProofOutcome::Unlocked,
                    UnlockProofOutcome::PhoneLocked => return UnlockProofOutcome::PhoneLocked,
                    UnlockProofOutcome::ProofFailed(err) => {
                        last_error = err;
                    }
                }
            }
            break;
        }

        let _ = adapter.stop_scan().await;
        if scanned_count == 0 {
            UnlockProofOutcome::ProofFailed("ble_presence_device_not_found".to_string())
        } else {
            UnlockProofOutcome::ProofFailed(last_error)
        }
    }

    pub async fn challenge_peripheral<P: btleplug::api::Peripheral>(
        peripheral: &P,
        service_uuid: Uuid,
        char_uuid: Uuid,
        secret: &[u8; PROXIMITY_SECRET_LEN],
    ) -> ChallengeOutcome {
        if let Err(e) = peripheral.connect().await {
            return ChallengeOutcome {
                outcome: UnlockProofOutcome::ProofFailed(format!("ble_connect_failed: {e}")),
                hmac_verified: false,
            };
        }
        if let Err(e) = peripheral.discover_services().await {
            return ChallengeOutcome {
                outcome: UnlockProofOutcome::ProofFailed(format!("ble_discover_failed: {e}")),
                hmac_verified: false,
            };
        }
        let Some(characteristic) = peripheral
            .characteristics()
            .into_iter()
            .find(|c| c.uuid == char_uuid && c.service_uuid == service_uuid)
        else {
            return ChallengeOutcome {
                outcome: UnlockProofOutcome::ProofFailed("ble_characteristic_missing".to_string()),
                hmac_verified: false,
            };
        };

        let nonce = match generate_nonce() {
            Ok(n) => n,
            Err(e) => {
                return ChallengeOutcome {
                    outcome: UnlockProofOutcome::ProofFailed(e),
                    hmac_verified: false,
                }
            }
        };
        let challenge_ts = current_timestamp_ms();
        let challenge = build_challenge(&nonce, challenge_ts);

        if let Err(e) = peripheral
            .write(&characteristic, &challenge, WriteType::WithResponse)
            .await
        {
            return ChallengeOutcome {
                outcome: UnlockProofOutcome::ProofFailed(format!("ble_write_failed: {e}")),
                hmac_verified: false,
            };
        }

        let mut last_err = ProofError::InvalidHmac;
        for read_idx in 0..MAX_READ_ATTEMPTS_PER_PERIPHERAL {
            if read_idx > 0 {
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
            let raw = match peripheral.read(&characteristic).await {
                Ok(bytes) => bytes,
                Err(e) => {
                    return ChallengeOutcome {
                        outcome: UnlockProofOutcome::ProofFailed(format!("ble_read_failed: {e}")),
                        hmac_verified: false,
                    }
                }
            };
            let now_ms = current_timestamp_ms();
            match verify_proof(secret, &raw, &nonce, now_ms, PROXIMITY_PROOF_MAX_SKEW_MS) {
                Ok(_) => {
                    return ChallengeOutcome {
                        outcome: UnlockProofOutcome::Unlocked,
                        hmac_verified: true,
                    }
                }
                Err(ProofError::PhoneLocked) => {
                    return ChallengeOutcome {
                        outcome: UnlockProofOutcome::PhoneLocked,
                        hmac_verified: true,
                    }
                }
                Err(ProofError::InvalidLength) if raw.is_empty() => {
                    last_err = ProofError::InvalidLength;
                    continue;
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }
        ChallengeOutcome {
            outcome: UnlockProofOutcome::ProofFailed(last_err.to_string()),
            hmac_verified: false,
        }
    }
}

impl BleUnlockProofVerifier for BtleplugProofClient {
    fn verify_unlocked<'a>(
        &'a self,
        secret: &'a [u8; PROXIMITY_SECRET_LEN],
        timeout: Duration,
    ) -> BoxFuture<'a, UnlockProofOutcome> {
        Box::pin(async move {
            match tokio::time::timeout(timeout, Self::run_challenge_response(secret)).await {
                Ok(outcome) => outcome,
                Err(_) => UnlockProofOutcome::ProofFailed("ble_proof_timeout".to_string()),
            }
        })
    }
}

fn classify_ble_error(err: &btleplug::Error) -> (BleScannerState, String) {
    match err {
        btleplug::Error::PermissionDenied => (
            BleScannerState::Unauthorized,
            "bluetooth_permission_denied".to_string(),
        ),
        other => {
            let msg = other.to_string();
            let lower = msg.to_ascii_lowercase();
            if lower.contains("permission") || lower.contains("unauthoriz") || lower.contains("denied") {
                (BleScannerState::Unauthorized, msg)
            } else if lower.contains("powered off") || lower.contains("poweredoff") {
                (BleScannerState::PoweredOff, msg)
            } else {
                (BleScannerState::Unavailable, format!("ble_scan_failed: {msg}"))
            }
        }
    }
}

/// Read the OS Bluetooth TCC authorization state directly on macOS because
/// `btleplug 0.13.7` maps `CBManagerState::Unauthorized` to `CentralState::Unknown`
/// and resolves `start_scan` as soon as the command is enqueued.
pub fn check_os_bluetooth_authorization() -> Option<(BleScannerState, String)> {
    #[cfg(target_os = "macos")]
    {
        use objc2_core_bluetooth::{CBManager, CBManagerAuthorization};
        let auth = unsafe { CBManager::authorization_class() };
        if auth == CBManagerAuthorization::Denied || auth == CBManagerAuthorization::Restricted {
            return Some((
                BleScannerState::Unauthorized,
                "bluetooth_permission_denied".to_string(),
            ));
        }
    }
    None
}

/// Testable backend boundary for `BlePresenceMonitor`.
pub trait BleScanBackend: Send {
    fn check_authorization(&self) -> Option<(BleScannerState, String)>;
    fn ensure_scanning<'a>(
        &'a mut self,
        service_uuid: Uuid,
    ) -> BoxFuture<'a, Result<(), (BleScannerState, String)>>;
    fn stop_scan<'a>(&'a mut self) -> BoxFuture<'a, ()>;
    fn drain_advertisements<'a>(&'a mut self) -> BoxFuture<'a, Result<Vec<BleAdvObservation>, (BleScannerState, String)>>;
    fn challenge_peripheral<'a>(
        &'a mut self,
        peripheral_id: &'a str,
        service_uuid: Uuid,
        char_uuid: Uuid,
        secret: &'a [u8; PROXIMITY_SECRET_LEN],
        timeout: Duration,
    ) -> BoxFuture<'a, ChallengeOutcome>;
}

/// Real `btleplug` backend driven strictly by live `CentralEvent` advertisements
/// (never treating stale registry entries from `adapter.peripherals()` as fresh sightings).
pub struct BtleplugScanBackend {
    adapter: Option<Adapter>,
    scanning: bool,
    event_rx: Option<mpsc::UnboundedReceiver<BleAdvObservation>>,
    event_task: Option<JoinHandle<()>>,
}

impl Default for BtleplugScanBackend {
    fn default() -> Self {
        Self {
            adapter: None,
            scanning: false,
            event_rx: None,
            event_task: None,
        }
    }
}

impl BtleplugScanBackend {
    async fn ensure_adapter(&mut self) -> Result<Adapter, (BleScannerState, String)> {
        if let Some(existing) = self.adapter.clone() {
            return Ok(existing);
        }
        let manager = Manager::new().await.map_err(|e| classify_ble_error(&e))?;
        let adapters = manager.adapters().await.map_err(|e| classify_ble_error(&e))?;
        let Some(adapter) = adapters.into_iter().next() else {
            return Err((BleScannerState::Unavailable, "ble_adapter_missing".to_string()));
        };
        self.adapter = Some(adapter.clone());
        Ok(adapter)
    }

    fn stop_event_task(&mut self) {
        if let Some(task) = self.event_task.take() {
            task.abort();
        }
        self.event_rx = None;
    }

    async fn start_event_task(&mut self, adapter: &Adapter, service_uuid: Uuid) {
        if self.event_task.is_some() {
            return;
        }
        let Ok(mut stream) = adapter.events().await else {
            return;
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let adapter_clone = adapter.clone();
        self.event_rx = Some(rx);
        self.event_task = Some(tokio::spawn(async move {
            while let Some(ev) = stream.next().await {
                let (pid, explicit_rssi, services_hint) = match ev {
                    CentralEvent::DeviceDiscovered(id) | CentralEvent::DeviceUpdated(id) => {
                        (id, None, None)
                    }
                    CentralEvent::ServicesAdvertisement { id, services } => {
                        (id, None, Some(services))
                    }
                    CentralEvent::RssiUpdate { id, rssi } => (id, Some(i32::from(rssi)), None),
                    _ => continue,
                };
                let peripheral = match adapter_clone.peripheral(&pid).await {
                    Ok(p) => p,
                    Err(_) => continue,
                };
                let props = peripheral.properties().await.ok().flatten();
                let matches_service = services_hint
                    .as_ref()
                    .map(|svcs| svcs.iter().any(|u| *u == service_uuid))
                    .unwrap_or(false)
                    || props
                        .as_ref()
                        .map(|pr| pr.services.iter().any(|u| *u == service_uuid))
                        .unwrap_or(false);
                if !matches_service {
                    continue;
                }
                let rssi = explicit_rssi.or_else(|| props.as_ref().and_then(|pr| pr.rssi.map(i32::from)));
                let name = props.and_then(|pr| pr.local_name);
                if tx
                    .send(BleAdvObservation {
                        id: pid.to_string(),
                        rssi,
                        name,
                        observed_at_ms: current_timestamp_ms(),
                    })
                    .is_err()
                {
                    break;
                }
            }
        }));
    }
}

impl Drop for BtleplugScanBackend {
    fn drop(&mut self) {
        self.stop_event_task();
    }
}

impl BleScanBackend for BtleplugScanBackend {
    fn check_authorization(&self) -> Option<(BleScannerState, String)> {
        check_os_bluetooth_authorization()
    }

    fn ensure_scanning<'a>(
        &'a mut self,
        service_uuid: Uuid,
    ) -> BoxFuture<'a, Result<(), (BleScannerState, String)>> {
        Box::pin(async move {
            let adapter = self.ensure_adapter().await?;
            if let Ok(CentralState::PoweredOff) = adapter.adapter_state().await {
                self.scanning = false;
                return Err((BleScannerState::PoweredOff, "bluetooth_powered_off".to_string()));
            }
            self.start_event_task(&adapter, service_uuid).await;
            if !self.scanning {
                adapter
                    .start_scan(ScanFilter {
                        services: vec![service_uuid],
                    })
                    .await
                    .map_err(|e| classify_ble_error(&e))?;
                self.scanning = true;
            }
            Ok(())
        })
    }

    fn stop_scan<'a>(&'a mut self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.stop_event_task();
            if let Some(adapter) = self.adapter.as_ref() {
                if self.scanning {
                    let _ = adapter.stop_scan().await;
                }
            }
            self.scanning = false;
        })
    }

    fn drain_advertisements<'a>(
        &'a mut self,
    ) -> BoxFuture<'a, Result<Vec<BleAdvObservation>, (BleScannerState, String)>> {
        Box::pin(async move {
            let mut out = Vec::new();
            if let Some(rx) = self.event_rx.as_mut() {
                while let Ok(obs) = rx.try_recv() {
                    out.push(obs);
                }
            }
            Ok(out)
        })
    }

    fn challenge_peripheral<'a>(
        &'a mut self,
        peripheral_id: &'a str,
        service_uuid: Uuid,
        char_uuid: Uuid,
        secret: &'a [u8; PROXIMITY_SECRET_LEN],
        timeout: Duration,
    ) -> BoxFuture<'a, ChallengeOutcome> {
        Box::pin(async move {
            let Some(adapter) = self.adapter.clone() else {
                return ChallengeOutcome {
                    outcome: UnlockProofOutcome::ProofFailed("ble_adapter_missing".to_string()),
                    hmac_verified: false,
                };
            };
            let peripheral_id_owned = peripheral_id.to_string();
            let secret_copy = *secret;
            let peripheral_slot = std::sync::Arc::new(std::sync::Mutex::new(None));
            let slot_for_op = peripheral_slot.clone();
            run_bounded_challenge_with_cleanup(
                timeout,
                async move {
                    let peripherals = match adapter.peripherals().await {
                        Ok(list) => list,
                        Err(e) => {
                            return ChallengeOutcome {
                                outcome: UnlockProofOutcome::ProofFailed(format!(
                                    "ble_peripherals_error: {e}"
                                )),
                                hmac_verified: false,
                            }
                        }
                    };
                    let Some(peripheral) = peripherals
                        .into_iter()
                        .find(|p| p.id().to_string() == peripheral_id_owned)
                    else {
                        return ChallengeOutcome {
                            outcome: UnlockProofOutcome::ProofFailed(
                                "ble_presence_device_not_found".to_string(),
                            ),
                            hmac_verified: false,
                        };
                    };
                    *slot_for_op.lock().unwrap() = Some(peripheral.clone());
                    BtleplugProofClient::challenge_peripheral(
                        &peripheral,
                        service_uuid,
                        char_uuid,
                        &secret_copy,
                    )
                    .await
                },
                async move {
                    let maybe_p = peripheral_slot.lock().unwrap().take();
                    if let Some(p) = maybe_p {
                        let _ = p.disconnect().await;
                    }
                },
            )
            .await
        })
    }
}

/// Reusable stateful BLE companion scanner that tracks live advertisement freshness
/// strictly per device, enforces OS TCC authorization state, and caches verified
/// paired-phone HMAC identity independently of proximity freshness.
pub struct BlePresenceMonitor<B: BleScanBackend = BtleplugScanBackend> {
    backend: B,
    unauthorized_paused: bool,
    ble_state: BleScannerState,
    ble_error: Option<String>,
    observed_by_id: HashMap<String, ObservedPeripheral>,
    verified_peripheral_id: Option<String>,
    verified_at_ms: Option<u64>,
    verified_unlocked: Option<bool>,
}

impl Default for BlePresenceMonitor<BtleplugScanBackend> {
    fn default() -> Self {
        Self::new()
    }
}

impl BlePresenceMonitor<BtleplugScanBackend> {
    pub fn new() -> Self {
        Self::with_backend(BtleplugScanBackend::default())
    }
}

impl<B: BleScanBackend> BlePresenceMonitor<B> {
    pub fn with_backend(backend: B) -> Self {
        Self {
            backend,
            unauthorized_paused: false,
            ble_state: BleScannerState::Disabled,
            ble_error: None,
            observed_by_id: HashMap::new(),
            verified_peripheral_id: None,
            verified_at_ms: None,
            verified_unlocked: None,
        }
    }

    /// Clear any TCC authorization pause (e.g. after user grants Bluetooth permission
    /// and clicks Refresh Devices) so the next poll retries BLE scanning cleanly.
    pub fn reset_pause(&mut self) {
        self.unauthorized_paused = false;
        self.ble_error = None;
        if self.ble_state == BleScannerState::Unauthorized {
            self.ble_state = BleScannerState::Ready;
        }
    }

    fn clear_verification(&mut self) {
        self.verified_peripheral_id = None;
        self.verified_at_ms = None;
        self.verified_unlocked = None;
    }

    fn clear_actionable_state(&mut self) {
        self.observed_by_id.clear();
        self.clear_verification();
    }

    pub fn last_snapshot(&self, now_ms: u64) -> BleCompanionSnapshot {
        let cache_valid = self
            .verified_at_ms
            .map(|t| now_ms.saturating_sub(t) < BLE_COMPANION_VERIFY_CACHE_MS)
            .unwrap_or(false);

        if cache_valid {
            if let Some(vid) = self.verified_peripheral_id.as_deref() {
                let obs = self.observed_by_id.get(vid);
                let fresh = obs
                    .map(|o| now_ms.saturating_sub(o.last_seen_ms) <= BLE_COMPANION_FRESHNESS_MS)
                    .unwrap_or(false);
                let fresh_rssi = obs.and_then(|o| {
                    let t = o.rssi_at_ms?;
                    if now_ms.saturating_sub(t) <= BLE_COMPANION_FRESHNESS_MS {
                        o.rssi
                    } else {
                        None
                    }
                });
                return BleCompanionSnapshot {
                    ble_state: self.ble_state,
                    ble_error: self.ble_error.clone(),
                    seen: fresh,
                    rssi: if fresh { fresh_rssi } else { None },
                    last_seen_ms: obs.map(|o| o.last_seen_ms),
                    peripheral_name: obs.and_then(|o| o.name.clone()),
                    verified: fresh,
                    verified_unlocked: if fresh { self.verified_unlocked } else { None },
                };
            }
        }

        // Unverified: surface freshest observed peripheral strictly with `verified: false`.
        let freshest = self
            .observed_by_id
            .values()
            .filter(|o| now_ms.saturating_sub(o.last_seen_ms) <= BLE_COMPANION_FRESHNESS_MS)
            .max_by_key(|o| o.last_seen_ms);
        let freshest_rssi = freshest.and_then(|o| {
            let t = o.rssi_at_ms?;
            if now_ms.saturating_sub(t) <= BLE_COMPANION_FRESHNESS_MS {
                o.rssi
            } else {
                None
            }
        });
        BleCompanionSnapshot {
            ble_state: self.ble_state,
            ble_error: self.ble_error.clone(),
            seen: freshest.is_some(),
            rssi: freshest_rssi,
            last_seen_ms: freshest.map(|o| o.last_seen_ms),
            peripheral_name: freshest.and_then(|o| o.name.clone()),
            verified: false,
            verified_unlocked: None,
        }
    }

    pub async fn stop(&mut self) {
        self.backend.stop_scan().await;
    }

    pub async fn poll(
        &mut self,
        enabled: bool,
        unlock_proof_secret: Option<&[u8; PROXIMITY_SECRET_LEN]>,
        verify_timeout: Duration,
        now_ms: u64,
    ) -> BleCompanionSnapshot {
        if !enabled {
            self.stop().await;
            self.ble_state = BleScannerState::Disabled;
            self.ble_error = None;
            return self.last_snapshot(now_ms);
        }
        if self.unauthorized_paused {
            self.ble_state = BleScannerState::Unauthorized;
            return self.last_snapshot(now_ms);
        }
        if let Some((BleScannerState::Unauthorized, msg)) = self.backend.check_authorization() {
            self.backend.stop_scan().await;
            self.unauthorized_paused = true;
            self.ble_state = BleScannerState::Unauthorized;
            self.ble_error = Some(msg);
            self.clear_actionable_state();
            return self.last_snapshot(now_ms);
        }

        let Ok(service_uuid) = Uuid::parse_str(PROXIMITY_PRESENCE_SERVICE_UUID) else {
            self.ble_state = BleScannerState::Unavailable;
            self.ble_error = Some("invalid_service_uuid".to_string());
            return self.last_snapshot(now_ms);
        };
        let Ok(char_uuid) = Uuid::parse_str(PROXIMITY_PRESENCE_CHAR_UUID) else {
            self.ble_state = BleScannerState::Unavailable;
            self.ble_error = Some("invalid_char_uuid".to_string());
            return self.last_snapshot(now_ms);
        };

        if let Err((state, msg)) = self.backend.ensure_scanning(service_uuid).await {
            if state == BleScannerState::Unauthorized {
                self.backend.stop_scan().await;
                self.unauthorized_paused = true;
                self.clear_actionable_state();
            }
            self.ble_state = state;
            self.ble_error = Some(msg);
            return self.last_snapshot(now_ms);
        }
        self.ble_state = BleScannerState::Scanning;
        self.ble_error = None;

        let poll_start = std::time::Instant::now();
        let eval_now = |base: u64| base.saturating_add(poll_start.elapsed().as_millis() as u64);

        // Merge REAL advertisement observations using their producer timestamps (never dequeue time).
        // Observations without RSSI MUST NOT extend an older RSSI's validity window.
        let advs = match self.backend.drain_advertisements().await {
            Ok(list) => list,
            Err((state, msg)) => {
                if state == BleScannerState::Unauthorized {
                    self.backend.stop_scan().await;
                    self.unauthorized_paused = true;
                    self.clear_actionable_state();
                }
                self.ble_state = state;
                self.ble_error = Some(msg);
                return self.last_snapshot(eval_now(now_ms));
            }
        };
        for obs in advs {
            let entry = self
                .observed_by_id
                .entry(obs.id)
                .or_insert(ObservedPeripheral {
                    rssi: None,
                    rssi_at_ms: None,
                    last_seen_ms: obs.observed_at_ms,
                    name: None,
                });
            if obs.observed_at_ms >= entry.last_seen_ms {
                entry.last_seen_ms = obs.observed_at_ms;
            }
            if obs.rssi.is_some()
                && entry
                    .rssi_at_ms
                    .map(|prev| obs.observed_at_ms >= prev)
                    .unwrap_or(true)
            {
                entry.rssi = obs.rssi;
                entry.rssi_at_ms = Some(obs.observed_at_ms);
            }
            if obs.name.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                entry.name = obs.name;
            }
        }

        // Expire stale observations and stale per-device RSSI using real producer timestamps.
        let pre_challenge_now = eval_now(now_ms);
        for obs in self.observed_by_id.values_mut() {
            if obs
                .rssi_at_ms
                .map(|t| pre_challenge_now.saturating_sub(t) > BLE_COMPANION_FRESHNESS_MS)
                .unwrap_or(false)
            {
                obs.rssi = None;
                obs.rssi_at_ms = None;
            }
        }
        self.observed_by_id
            .retain(|_, o| pre_challenge_now.saturating_sub(o.last_seen_ms) <= BLE_COMPANION_FRESHNESS_MS);

        let expired_cache = self
            .verified_at_ms
            .map(|t| pre_challenge_now.saturating_sub(t) >= BLE_COMPANION_VERIFY_CACHE_MS)
            .unwrap_or(false);
        if expired_cache {
            self.clear_verification();
        }

        let Some(secret) = unlock_proof_secret else {
            self.clear_verification();
            return self.last_snapshot(pre_challenge_now);
        };

        // If our verified peripheral has a fresh observation AND valid verification cache, reuse it.
        if let Some(vid) = self.verified_peripheral_id.as_deref() {
            let has_fresh_obs = self.observed_by_id.contains_key(vid);
            let cache_valid = self
                .verified_at_ms
                .map(|t| pre_challenge_now.saturating_sub(t) < BLE_COMPANION_VERIFY_CACHE_MS)
                .unwrap_or(false);
            if has_fresh_obs && cache_valid {
                return self.last_snapshot(pre_challenge_now);
            }
        }

        // Only challenge peripherals that have a FRESH advertisement observation right now,
        // bounding total wait across all candidates to a single verify_timeout budget.
        let mut fresh_ids: Vec<(String, i32)> = self
            .observed_by_id
            .iter()
            .map(|(id, obs)| (id.clone(), obs.rssi.unwrap_or(-999)))
            .collect();
        fresh_ids.sort_by(|a, b| b.1.cmp(&a.1));

        if !fresh_ids.is_empty() {
            let deadline = std::time::Instant::now() + verify_timeout;
            let mut verified_any = false;
            for (pid, _) in fresh_ids {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let challenge = self
                    .backend
                    .challenge_peripheral(&pid, service_uuid, char_uuid, secret, remaining)
                    .await;
                if challenge.hmac_verified {
                    // Record verification strictly against this exact peripheral ID.
                    // Never refresh `rssi_at_ms` here because a GATT challenge returns no RSSI.
                    let post_now = eval_now(now_ms);
                    self.verified_peripheral_id = Some(pid);
                    self.verified_at_ms = Some(post_now);
                    self.verified_unlocked =
                        Some(challenge.outcome == UnlockProofOutcome::Unlocked);
                    verified_any = true;
                    break;
                }
            }
            if !verified_any {
                self.clear_verification();
            }
        }

        self.last_snapshot(eval_now(now_ms))
    }
}
