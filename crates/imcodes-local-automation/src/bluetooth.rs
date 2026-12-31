//! Strictly OS-paired Bluetooth device discovery and proximity hysteresis state machine.
//!
//! Unpaired devices are excluded during discovery and rejected inside the state
//! machine even if passed directly with RSSI values.

use crate::config::{AutomationAction, BluetoothProximityConfig, BtLockMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// Stable virtual device identifier for the paired IM.codes BLE companion beacon.
/// Must match `BLE_COMPANION_DEVICE_ID` in `shared/local-automation.ts`.
pub const BLE_COMPANION_DEVICE_ID: &str = "ble:imcodes-companion";

/// Minimum consecutive healthy polls required before arming away-lock so a single
/// transient Classic BT Handoff blip cannot trigger a false lock.
pub const ARM_HEALTHY_CONSECUTIVE_POLLS: u32 = 2;

/// Suppress proximity away-locks while the local human user produced keyboard or
/// mouse input more recently than this many seconds ago.
pub const USER_ACTIVE_LOCK_SUPPRESS_SECONDS: f64 = 15.0;

/// Minimum sustained duration for a `signal_lost` condition (`rssi: None` on a
/// disconnected Classic BT device or missing beacon) before away-lock fires.
/// Explicit weak RSSI readings (`Some(rssi < lock_threshold_dbm)`) continue to
/// lock promptly at `consecutive_weak_count`.
pub const DEFAULT_SIGNAL_LOST_GRACE_SECONDS: u64 = 25;

/// Minimal decoupled view of the paired BLE companion state for `ProximityStateMachine`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BleCompanionPresence {
    pub seen: bool,
    pub verified: bool,
    pub rssi: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProximityUnlockSource {
    Classic(String),
    BleCompanion,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProximityEvaluation {
    Lock,
    Unlock(ProximityUnlockSource),
}

/// Restrict BLE companion fallback strictly to:
/// - explicit `ble:imcodes-companion` selection, OR
/// - a known Classic Bluetooth phone entry (legacy iPhone compatibility).
/// Unrelated devices (watches, headphones, keyboards, missing arbitrary IDs) are never overridden.
pub fn device_allows_ble_companion_fallback(
    selected_id: &str,
    classic_dev: Option<&PairedBluetoothDevice>,
) -> bool {
    let norm = selected_id.trim().to_ascii_lowercase();
    if norm == BLE_COMPANION_DEVICE_ID {
        return true;
    }
    let Some(dev) = classic_dev else {
        return false;
    };
    // Check OS minorType strictly: only explicit phone categories qualify.
    // Non-phone categories (e.g. Headphones, Earphones, Speakerphone, Watch) never qualify.
    if let Some(minor) = dev.minor_type.as_deref() {
        let m = minor.trim().to_ascii_lowercase();
        if matches!(
            m.as_str(),
            "phone" | "smartphone" | "cell phone" | "mobile phone" | "iphone"
        ) {
            return true;
        }
        if !m.is_empty() {
            return false;
        }
    }
    // Narrow legacy fallback only when OS minorType is absent: explicit "iphone" only.
    dev.name.to_ascii_lowercase().contains("iphone")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProximityDeviceVerdict {
    Healthy,
    Near,
    Weak,
    Lost,
    IdleNoRssi,
    Unpaired,
    Ignored,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityDeviceStatus {
    pub id: String,
    pub name: String,
    pub source: String,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rssi: Option<i32>,
    pub verdict: ProximityDeviceVerdict,
    pub in_lock_list: bool,
    pub in_unlock_list: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProximityEventKind {
    LockTriggered,
    UnlockTriggered,
    UnlockBlocked,
    LockError,
    UnlockError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityLastEvent {
    pub kind: ProximityEventKind,
    pub at_ms: u64,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityStatus {
    pub pc_locked: bool,
    pub ble_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ble_error: Option<String>,
    pub ble_companion_seen: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ble_companion_rssi: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ble_companion_last_seen_ms: Option<u64>,
    pub ble_companion_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ble_companion_name: Option<String>,
    pub armed_for_lock: bool,
    pub weak_streak: u32,
    pub weak_threshold_count: u32,
    pub near_streak: u32,
    pub near_threshold_count: u32,
    pub cooldown_remaining_sec: u64,
    #[serde(default)]
    pub keep_awake_active: bool,
    pub devices: Vec<ProximityDeviceStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event: Option<ProximityLastEvent>,
}

/// Resolve the effective action list for a Bluetooth proximity event, ensuring
/// the core `LockPc` / `UnlockPc` action always runs without duplicating it if
/// the user already included it in `lock_actions` / `unlock_actions`.
pub fn effective_proximity_actions(
    event: ProximityEvent,
    cfg: &BluetoothProximityConfig,
) -> Vec<AutomationAction> {
    let (default_action, configured) = match event {
        ProximityEvent::Lock => (AutomationAction::LockPc, &cfg.lock_actions),
        ProximityEvent::Unlock => (AutomationAction::UnlockPc, &cfg.unlock_actions),
    };
    let already_present = configured.iter().any(|a| {
        matches!(
            (event, a),
            (ProximityEvent::Lock, AutomationAction::LockPc)
                | (ProximityEvent::Unlock, AutomationAction::UnlockPc)
        )
    });
    let mut actions = Vec::with_capacity(configured.len() + usize::from(!already_present));
    if !already_present {
        actions.push(default_action);
    }
    actions.extend(configured.iter().cloned());
    actions
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedBluetoothDevice {
    /// Normalized lowercase hardware address or OS stable identifier.
    pub id: String,
    pub name: String,
    /// Must always be `true` for devices permitted to trigger automation.
    pub paired: bool,
    pub connected: bool,
    #[serde(default)]
    pub rssi: Option<i32>,
    #[serde(default)]
    pub minor_type: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProximityEvent {
    Lock,
    Unlock,
}

#[derive(Debug, Clone)]
pub struct ProximityStateMachine {
    was_healthy_since_unlock: bool,
    healthy_arm_streak: u32,
    has_observed_rssi_by_id: HashMap<String, bool>,
    weak_streak: u32,
    explicit_weak_streak: u32,
    near_streak: u32,
    signal_lost_since: Option<Instant>,
    last_lock_at: Option<Instant>,
    last_unlock_at: Option<Instant>,
    last_unlocked_at: Option<Instant>,
}

impl Default for ProximityStateMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl ProximityStateMachine {
    pub fn new() -> Self {
        Self {
            was_healthy_since_unlock: false,
            healthy_arm_streak: 0,
            has_observed_rssi_by_id: HashMap::new(),
            weak_streak: 0,
            explicit_weak_streak: 0,
            near_streak: 0,
            signal_lost_since: None,
            last_lock_at: None,
            last_unlock_at: None,
            last_unlocked_at: None,
        }
    }

    /// Reset away-lock tracking (streaks, loss grace timer, and arming state)
    /// without clearing cooldown timestamps.
    pub fn reset_lock_tracking(&mut self) {
        self.weak_streak = 0;
        self.explicit_weak_streak = 0;
        self.healthy_arm_streak = 0;
        self.was_healthy_since_unlock = false;
        self.has_observed_rssi_by_id.clear();
        self.signal_lost_since = None;
    }

    /// Reset away-lock tracking whenever Bluetooth enablement or any field that
    /// affects lock detection changes, while preserving state across unrelated
    /// edits such as `keep_awake_while_near`.
    pub fn reset_streaks_on_config_change(
        &mut self,
        prev: &BluetoothProximityConfig,
        next: &BluetoothProximityConfig,
    ) {
        let norm_ids = |ids: &[String]| -> HashSet<String> {
            ids.iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        };
        let lock_cfg_changed = prev.enabled != next.enabled
            || prev.lock_mode != next.lock_mode
            || prev.lock_threshold_dbm != next.lock_threshold_dbm
            || prev.trigger_on_signal_lost != next.trigger_on_signal_lost
            || prev.consecutive_weak_count != next.consecutive_weak_count
            || norm_ids(&prev.lock_device_ids) != norm_ids(&next.lock_device_ids);
        if lock_cfg_changed {
            self.reset_lock_tracking();
        }
        if !next.enabled {
            self.near_streak = 0;
        }
    }

    pub fn notify_screen_locked(&mut self) {
        self.weak_streak = 0;
        self.explicit_weak_streak = 0;
        self.near_streak = 0;
        self.healthy_arm_streak = 0;
        self.was_healthy_since_unlock = false;
        self.has_observed_rssi_by_id.clear();
        self.signal_lost_since = None;
        self.last_unlocked_at = None;
    }

    pub fn notify_screen_unlocked(&mut self) {
        self.notify_screen_unlocked_at(Instant::now());
    }

    /// Record an unlocked-screen transition at `now`, resetting streaks and
    /// starting the post-unlock grace cooldown (`cooldown_seconds`) for away-locks.
    pub fn notify_screen_unlocked_at(&mut self, now: Instant) {
        self.weak_streak = 0;
        self.explicit_weak_streak = 0;
        self.near_streak = 0;
        self.healthy_arm_streak = 0;
        self.was_healthy_since_unlock = false;
        self.has_observed_rssi_by_id.clear();
        self.signal_lost_since = None;
        self.last_unlocked_at = Some(now);
    }

    fn away_lock_cooldown_anchor(&self) -> Option<Instant> {
        match (self.last_lock_at, self.last_unlocked_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        }
    }

    pub fn is_armed_for_lock(&self) -> bool {
        self.was_healthy_since_unlock
    }

    pub fn cooldown_remaining_sec(
        &self,
        cfg: &BluetoothProximityConfig,
        screen_locked: bool,
        now: Instant,
    ) -> u64 {
        let cooldown = Duration::from_secs(cfg.cooldown_seconds);
        let last = if screen_locked {
            self.last_unlock_at
        } else {
            self.away_lock_cooldown_anchor()
        };
        let Some(ts) = last else { return 0 };
        let elapsed = now.saturating_duration_since(ts);
        if elapsed >= cooldown {
            0
        } else {
            let rem = cooldown - elapsed;
            rem.as_secs() + u64::from(rem.subsec_nanos() > 0)
        }
    }

    /// Evaluate one poll snapshot of OS Bluetooth devices without a BLE companion beacon.
    pub fn evaluate(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        screen_locked: bool,
        now: Instant,
    ) -> Option<ProximityEvent> {
        self.evaluate_with_idle(cfg, devices, screen_locked, now, None)
    }

    /// Evaluate one poll snapshot of OS Bluetooth devices with local user idle time
    /// so active keyboard/mouse use suppresses proximity away-locks.
    pub fn evaluate_with_idle(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        screen_locked: bool,
        now: Instant,
        user_idle_sec: Option<f64>,
    ) -> Option<ProximityEvent> {
        self.evaluate_poll_with_idle(cfg, devices, true, screen_locked, now, None, user_idle_sec)
            .map(|res| match res {
                ProximityEvaluation::Lock => ProximityEvent::Lock,
                ProximityEvaluation::Unlock(_) => ProximityEvent::Unlock,
            })
    }

    /// Evaluate one poll snapshot of OS Bluetooth devices plus an optional verified
    /// BLE companion beacon.
    pub fn evaluate_with_ble(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        screen_locked: bool,
        now: Instant,
        ble: Option<BleCompanionPresence>,
    ) -> Option<ProximityEvent> {
        self.evaluate_poll_with_idle(cfg, devices, true, screen_locked, now, ble, None)
            .map(|res| match res {
                ProximityEvaluation::Lock => ProximityEvent::Lock,
                ProximityEvaluation::Unlock(_) => ProximityEvent::Unlock,
            })
    }

    /// Evaluate one poll snapshot while preserving the exact unlock trigger source and
    /// avoiding advancing Classic Bluetooth streaks when Classic enumeration failed.
    pub fn evaluate_poll(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        classic_poll_ok: bool,
        screen_locked: bool,
        now: Instant,
        ble: Option<BleCompanionPresence>,
    ) -> Option<ProximityEvaluation> {
        self.evaluate_poll_with_idle(cfg, devices, classic_poll_ok, screen_locked, now, ble, None)
    }

    /// Evaluate one poll snapshot with optional local user idle time (`user_idle_sec`).
    /// Active users (`< USER_ACTIVE_LOCK_SUPPRESS_SECONDS`) never get proximity-locked,
    /// and `signal_lost` conditions (`rssi: None` on disconnected Classic devices or
    /// missing BLE beacons) must persist for `DEFAULT_SIGNAL_LOST_GRACE_SECONDS`.
    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_poll_with_idle(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        classic_poll_ok: bool,
        screen_locked: bool,
        now: Instant,
        ble: Option<BleCompanionPresence>,
        user_idle_sec: Option<f64>,
    ) -> Option<ProximityEvaluation> {
        if !cfg.enabled || cfg.unlock_threshold_dbm <= cfg.lock_threshold_dbm {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.near_streak = 0;
            self.healthy_arm_streak = 0;
            self.signal_lost_since = None;
            return None;
        }

        let paired_by_id: HashMap<String, &PairedBluetoothDevice> = devices
            .iter()
            .filter(|d| d.paired)
            .map(|d| (d.id.trim().to_ascii_lowercase(), d))
            .collect();

        // Fail-closed: only a cryptographically verified fresh companion beacon may
        // suppress Classic-BT idle locks or trigger near-unlock.
        let ble_verified_rssi = ble
            .filter(|b| b.seen && b.verified)
            .and_then(|b| b.rssi);

        let cooldown = Duration::from_secs(cfg.cooldown_seconds);

        if screen_locked {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.healthy_arm_streak = 0;
            self.signal_lost_since = None;
            if !cfg.auto_unlock_enabled || cfg.unlock_device_ids.is_empty() {
                self.near_streak = 0;
                return None;
            }
            let mut unlock_source: Option<ProximityUnlockSource> = None;
            for raw_id in &cfg.unlock_device_ids {
                let id = raw_id.trim().to_ascii_lowercase();
                let dev_opt = paired_by_id.get(&id).copied();
                if classic_poll_ok && id != BLE_COMPANION_DEVICE_ID {
                    if let Some(dev) = dev_opt {
                        if is_device_near(dev, cfg.unlock_threshold_dbm) {
                            unlock_source = Some(ProximityUnlockSource::Classic(dev.id.clone()));
                            break;
                        }
                    }
                }
                if device_allows_ble_companion_fallback(&id, dev_opt)
                    && ble_verified_rssi
                        .map(|rssi| rssi >= cfg.unlock_threshold_dbm)
                        .unwrap_or(false)
                {
                    unlock_source = Some(ProximityUnlockSource::BleCompanion);
                }
            }
            let cooled_down = self
                .last_unlock_at
                .map(|t| now.saturating_duration_since(t) >= cooldown)
                .unwrap_or(true);
            if !cooled_down {
                self.near_streak = 0;
                return None;
            }
            if let Some(source) = unlock_source {
                self.near_streak = self.near_streak.saturating_add(1);
                if self.near_streak >= cfg.consecutive_near_count.max(1) {
                    self.near_streak = 0;
                    self.weak_streak = 0;
                    self.explicit_weak_streak = 0;
                    self.healthy_arm_streak = 0;
                    self.was_healthy_since_unlock = false;
                    self.has_observed_rssi_by_id.clear();
                    self.signal_lost_since = None;
                    self.last_unlock_at = Some(now);
                    return Some(ProximityEvaluation::Unlock(source));
                }
            } else {
                self.near_streak = 0;
            }
            return None;
        }

        // Screen is unlocked: evaluate lock allowlist.
        self.near_streak = 0;
        if cfg.lock_device_ids.is_empty() {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.healthy_arm_streak = 0;
            self.signal_lost_since = None;
            return None;
        }

        let ble_companion_healthy = ble_verified_rssi
            .map(|rssi| rssi >= cfg.lock_threshold_dbm)
            .unwrap_or(false);
        let ble_companion_weak = ble
            .filter(|b| b.seen && b.verified)
            .and_then(|b| b.rssi)
            .map(|rssi| rssi < cfg.lock_threshold_dbm)
            .unwrap_or(false);

        let mut healthy_count = 0usize;
        let mut explicit_weak_count = 0usize;
        let mut signal_lost_count = 0usize;
        let mut considered = 0usize;
        for raw_id in &cfg.lock_device_ids {
            let id = raw_id.trim().to_ascii_lowercase();
            let dev_opt = paired_by_id.get(&id).copied();
            let ble_eligible = device_allows_ble_companion_fallback(&id, dev_opt);
            // Always retain every selected device in `considered` so All-mode never
            // shrinks its denominator when a Classic enumeration fails.
            considered += 1;

            if !classic_poll_ok && !ble_eligible {
                // Unknown Classic state this poll: neither healthy nor weak.
                continue;
            }

            if id == BLE_COMPANION_DEVICE_ID {
                if ble_companion_healthy {
                    healthy_count += 1;
                } else if ble_companion_weak {
                    explicit_weak_count += 1;
                } else if !ble.map(|b| b.seen && b.verified).unwrap_or(false) && cfg.trigger_on_signal_lost {
                    signal_lost_count += 1;
                }
                continue;
            }

            if !classic_poll_ok {
                // Classic failed, but this selected phone is eligible for independent fresh BLE.
                if ble_companion_healthy {
                    healthy_count += 1;
                } else if ble_companion_weak {
                    explicit_weak_count += 1;
                }
                continue;
            }

            match dev_opt {
                Some(dev) => {
                    if dev.rssi.is_some() {
                        self.has_observed_rssi_by_id.insert(id.clone(), true);
                    }
                    if is_device_healthy(dev, cfg.lock_threshold_dbm) {
                        healthy_count += 1;
                    } else if ble_eligible && ble_companion_healthy {
                        // Scoped to selected Classic phones only: suppress transient
                        // Classic BT idle/disconnect false locks when verified BLE is healthy.
                        healthy_count += 1;
                    } else if is_device_weak_or_lost(
                        dev,
                        cfg.lock_threshold_dbm,
                        cfg.trigger_on_signal_lost,
                    ) {
                        if dev.rssi.is_some() {
                            explicit_weak_count += 1;
                        } else {
                            signal_lost_count += 1;
                        }
                    }
                }
                None => {
                    if cfg.trigger_on_signal_lost {
                        signal_lost_count += 1;
                    }
                }
            }
        }

        let weak_count = explicit_weak_count + signal_lost_count;
        let explicit_weak_lock_condition = match cfg.lock_mode {
            BtLockMode::Any => explicit_weak_count > 0,
            BtLockMode::All => considered > 0 && explicit_weak_count == considered,
        };
        let lock_condition = match cfg.lock_mode {
            BtLockMode::Any => weak_count > 0,
            BtLockMode::All => considered > 0 && weak_count == considered,
        };

        if healthy_count > 0 && !lock_condition {
            self.healthy_arm_streak = self.healthy_arm_streak.saturating_add(1);
            if self.healthy_arm_streak >= ARM_HEALTHY_CONSECUTIVE_POLLS {
                self.was_healthy_since_unlock = true;
            }
        } else {
            // Any poll that fails the arming condition resets consecutive arming count.
            self.healthy_arm_streak = 0;
        }

        if !self.was_healthy_since_unlock {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.signal_lost_since = None;
            return None;
        }

        let cooled_down = self
            .away_lock_cooldown_anchor()
            .map(|t| now.saturating_duration_since(t) >= cooldown)
            .unwrap_or(true);
        if !cooled_down {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.signal_lost_since = None;
            return None;
        }

        let user_is_active = user_idle_sec
            .is_some_and(|s| s.is_finite() && s >= 0.0 && s < USER_ACTIVE_LOCK_SUPPRESS_SECONDS);
        if user_is_active {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.signal_lost_since = None;
            return None;
        }

        if lock_condition {
            self.weak_streak = self.weak_streak.saturating_add(1);
            let threshold = cfg.consecutive_weak_count.max(1);
            if explicit_weak_lock_condition {
                self.explicit_weak_streak = self.explicit_weak_streak.saturating_add(1);
            } else {
                self.explicit_weak_streak = 0;
                self.signal_lost_since.get_or_insert(now);
            }
            let explicit_fast_ready = explicit_weak_lock_condition && self.explicit_weak_streak >= threshold;
            let grace_ready = self.weak_streak >= threshold
                && self.signal_lost_since.is_some_and(|lost_since| {
                    now.saturating_duration_since(lost_since)
                        >= Duration::from_secs(DEFAULT_SIGNAL_LOST_GRACE_SECONDS)
                });
            if explicit_fast_ready || grace_ready {
                self.weak_streak = 0;
                self.explicit_weak_streak = 0;
                self.near_streak = 0;
                self.healthy_arm_streak = 0;
                self.was_healthy_since_unlock = false;
                self.has_observed_rssi_by_id.clear();
                self.signal_lost_since = None;
                self.last_lock_at = Some(now);
                return Some(ProximityEvaluation::Lock);
            }
        } else {
            self.weak_streak = 0;
            self.explicit_weak_streak = 0;
            self.signal_lost_since = None;
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_status(
        &self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        pc_locked: bool,
        now: Instant,
        ble_state: &str,
        ble_error: Option<String>,
        ble_seen: bool,
        ble_rssi: Option<i32>,
        ble_last_seen_ms: Option<u64>,
        ble_verified: bool,
        ble_name: Option<String>,
        last_event: Option<ProximityLastEvent>,
    ) -> ProximityStatus {
        let lock_set: HashSet<String> = cfg
            .lock_device_ids
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .collect();
        let unlock_set: HashSet<String> = cfg
            .unlock_device_ids
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .collect();
        let by_id: HashMap<String, &PairedBluetoothDevice> = devices
            .iter()
            .map(|d| (d.id.trim().to_ascii_lowercase(), d))
            .collect();

        let mut selected_ids: Vec<String> = Vec::new();
        let mut seen_ids = HashSet::new();
        for id in cfg.lock_device_ids.iter().chain(cfg.unlock_device_ids.iter()) {
            let norm = id.trim().to_ascii_lowercase();
            if !norm.is_empty() && seen_ids.insert(norm.clone()) {
                selected_ids.push(norm);
            }
        }

        let mut device_rows = Vec::with_capacity(selected_ids.len());
        for id in selected_ids {
            let in_lock = lock_set.contains(&id);
            let in_unlock = unlock_set.contains(&id);
            let source = if id == BLE_COMPANION_DEVICE_ID {
                "ble_companion"
            } else {
                "classic"
            };
            let ble_verified_rssi = if ble_seen && ble_verified { ble_rssi } else { None };
            match by_id.get(&id) {
                Some(dev) => {
                    let ble_eligible = device_allows_ble_companion_fallback(&id, Some(dev));
                    let ble_near = ble_eligible
                        && ble_verified_rssi
                            .map(|r| r >= cfg.unlock_threshold_dbm)
                            .unwrap_or(false);
                    let ble_healthy = ble_eligible
                        && ble_verified_rssi
                            .map(|r| r >= cfg.lock_threshold_dbm)
                            .unwrap_or(false);
                    let verdict = if !dev.paired {
                        ProximityDeviceVerdict::Unpaired
                    } else if is_device_near(dev, cfg.unlock_threshold_dbm) || ble_near {
                        ProximityDeviceVerdict::Near
                    } else if dev.connected && dev.rssi.is_none() {
                        ProximityDeviceVerdict::IdleNoRssi
                    } else if is_device_healthy(dev, cfg.lock_threshold_dbm) || ble_healthy {
                        ProximityDeviceVerdict::Healthy
                    } else if dev.rssi.is_some() {
                        ProximityDeviceVerdict::Weak
                    } else {
                        ProximityDeviceVerdict::Lost
                    };
                    let effective_rssi = dev.rssi.or(if ble_eligible { ble_verified_rssi } else { None });
                    device_rows.push(ProximityDeviceStatus {
                        id: dev.id.clone(),
                        name: dev.name.clone(),
                        source: source.to_string(),
                        connected: dev.connected || (ble_eligible && ble_seen && ble_verified),
                        rssi: effective_rssi,
                        verdict,
                        in_lock_list: in_lock,
                        in_unlock_list: in_unlock,
                    });
                }
                None => {
                    device_rows.push(ProximityDeviceStatus {
                        id,
                        name: if source == "ble_companion" {
                            ble_name.clone().unwrap_or_else(|| "IM.codes BLE Companion".to_string())
                        } else {
                            "Unavailable device".to_string()
                        },
                        source: source.to_string(),
                        connected: false,
                        rssi: None,
                        verdict: ProximityDeviceVerdict::Lost,
                        in_lock_list: in_lock,
                        in_unlock_list: in_unlock,
                    });
                }
            }
        }

        ProximityStatus {
            pc_locked,
            ble_state: ble_state.to_string(),
            ble_error,
            ble_companion_seen: ble_seen,
            ble_companion_rssi: ble_rssi,
            ble_companion_last_seen_ms: ble_last_seen_ms,
            ble_companion_verified: ble_verified,
            ble_companion_name: ble_name,
            armed_for_lock: self.was_healthy_since_unlock,
            weak_streak: self.weak_streak,
            weak_threshold_count: cfg.consecutive_weak_count.max(1),
            near_streak: self.near_streak,
            near_threshold_count: cfg.consecutive_near_count.max(1),
            cooldown_remaining_sec: self.cooldown_remaining_sec(cfg, pc_locked, now),
            keep_awake_active: false,
            devices: device_rows,
            last_event,
        }
    }
}

/// Return `true` iff the native display keep-awake assertion should be held:
/// Bluetooth proximity and `keep_awake_while_near` are enabled, the PC is unlocked,
/// and at least one monitored device across `lock_device_ids` union `unlock_device_ids`
/// is currently present/healthy via Classic Bluetooth or a verified BLE companion beacon.
pub fn should_keep_awake_while_near(
    cfg: &BluetoothProximityConfig,
    pc_locked: bool,
    devices: &[PairedBluetoothDevice],
    ble: Option<BleCompanionPresence>,
    classic_poll_ok: bool,
) -> bool {
    if !cfg.enabled || !cfg.keep_awake_while_near || pc_locked {
        return false;
    }
    if cfg.lock_device_ids.is_empty() && cfg.unlock_device_ids.is_empty() {
        return false;
    }
    let paired_by_id: HashMap<String, &PairedBluetoothDevice> = devices
        .iter()
        .filter(|d| d.paired)
        .map(|d| (d.id.trim().to_ascii_lowercase(), d))
        .collect();
    let ble_companion_healthy = ble
        .filter(|b| b.seen && b.verified)
        .and_then(|b| b.rssi)
        .map(|rssi| rssi >= cfg.lock_threshold_dbm)
        .unwrap_or(false);
    for raw_id in cfg.lock_device_ids.iter().chain(cfg.unlock_device_ids.iter()) {
        let id = raw_id.trim().to_ascii_lowercase();
        if id.is_empty() {
            continue;
        }
        let dev_opt = paired_by_id.get(&id).copied();
        let ble_eligible = device_allows_ble_companion_fallback(&id, dev_opt);
        if ble_eligible && ble_companion_healthy {
            return true;
        }
        if classic_poll_ok && id != BLE_COMPANION_DEVICE_ID {
            if let Some(dev) = dev_opt {
                if is_device_healthy(dev, cfg.lock_threshold_dbm) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_device_near(dev: &PairedBluetoothDevice, unlock_threshold_dbm: i32) -> bool {
    // macOS places paired iPhones/Watches under device_not_connected while still reporting live RSSI.
    dev.paired
        && dev
            .rssi
            .map(|rssi| rssi >= unlock_threshold_dbm)
            .unwrap_or(false)
}

fn is_device_healthy(dev: &PairedBluetoothDevice, lock_threshold_dbm: i32) -> bool {
    if !dev.paired {
        return false;
    }
    match dev.rssi {
        Some(rssi) => rssi >= lock_threshold_dbm,
        // Connected paired device without RSSI telemetry counts as present/healthy.
        None => dev.connected,
    }
}

fn is_device_weak_or_lost(
    dev: &PairedBluetoothDevice,
    lock_threshold_dbm: i32,
    trigger_on_signal_lost: bool,
) -> bool {
    if !dev.paired {
        return false;
    }
    match dev.rssi {
        Some(rssi) => rssi < lock_threshold_dbm,
        None => !dev.connected && trigger_on_signal_lost,
    }
}

/// Parse macOS `/usr/sbin/system_profiler SPBluetoothDataType -json` output.
///
/// Only entries inside `device_connected` and `device_not_connected` (OS-paired
/// devices) are returned, all marked `paired: true`.
pub fn parse_macos_sp_bluetooth_json(raw: &str) -> Result<Vec<PairedBluetoothDevice>, String> {
    let root: Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid SPBluetoothDataType JSON: {e}"))?;
    let Some(entries) = root.get("SPBluetoothDataType").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut devices = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        for (field, connected) in [("device_connected", true), ("device_not_connected", false)] {
            let Some(list) = entry.get(field).and_then(Value::as_array) else {
                continue;
            };
            for item in list {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                for (name, props) in obj {
                    let Some(addr_raw) = props.get("device_address").and_then(Value::as_str) else {
                        continue;
                    };
                    let id = addr_raw.trim().to_ascii_lowercase();
                    if id.is_empty() || !seen.insert(id.clone()) {
                        continue;
                    }
                    let rssi = parse_rssi_value(props.get("device_rssi"));
                    let minor_type = props
                        .get("device_minorType")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    devices.push(PairedBluetoothDevice {
                        id,
                        name: name.trim().to_string(),
                        paired: true,
                        connected,
                        rssi,
                        minor_type,
                    });
                }
            }
        }
    }
    Ok(devices)
}

fn parse_rssi_value(value: Option<&Value>) -> Option<i32> {
    match value? {
        Value::Number(n) => n.as_i64().and_then(|v| i32::try_from(v).ok()),
        Value::String(s) => s.trim().parse::<i32>().ok(),
        _ => None,
    }
}

/// Parse Linux `bluetoothctl devices Paired` output into device `(id, name)` pairs.
pub fn parse_linux_paired_devices(raw: &str) -> Vec<PairedBluetoothDevice> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("Device ") else {
            continue;
        };
        let mut parts = rest.splitn(2, ' ');
        let Some(addr) = parts.next() else {
            continue;
        };
        let id = addr.trim().to_ascii_lowercase();
        if id.is_empty() {
            continue;
        }
        let name = parts.next().unwrap_or(addr).trim().to_string();
        out.push(PairedBluetoothDevice {
            id,
            name,
            paired: true,
            connected: false,
            rssi: None,
            minor_type: None,
        });
    }
    out
}

/// Parse Linux `bluetoothctl info <addr>` output to populate `connected`, `rssi`, and `paired`.
pub fn apply_linux_device_info(dev: &mut PairedBluetoothDevice, info: &str) {
    for line in info.lines() {
        let t = line.trim();
        if let Some(val) = t.strip_prefix("Paired:") {
            dev.paired = val.trim().eq_ignore_ascii_case("yes");
        } else if let Some(val) = t.strip_prefix("Connected:") {
            dev.connected = val.trim().eq_ignore_ascii_case("yes");
        } else if let Some(val) = t.strip_prefix("RSSI:") {
            let first = val.trim().split_whitespace().next().unwrap_or("");
            dev.rssi = first.parse::<i32>().ok();
        }
    }
}

/// Finalize a Linux `bluetoothctl` paired-device poll, failing closed whenever
/// any device's `info` query could not be completed so unqueried rows (initialized
/// with `connected: false`) are never treated as genuinely disconnected.
pub fn finalize_linux_paired_poll(
    mut devices: Vec<PairedBluetoothDevice>,
    incomplete_reason: Option<String>,
) -> Result<Vec<PairedBluetoothDevice>, String> {
    if let Some(reason) = incomplete_reason {
        return Err(reason);
    }
    devices.retain(|d| d.paired);
    Ok(devices)
}

/// Upper bound for OS paired-device enumeration so slow Classic BT tools never
/// stall the proximity loop or let stale BLE snapshots survive past freshness.
pub const CLASSIC_BT_POLL_TIMEOUT: Duration = Duration::from_secs(5);

async fn run_command_with_timeout(
    mut cmd: tokio::process::Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    cmd.kill_on_drop(true);
    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(e)) => Err(format!("failed to run {label}: {e}")),
        Err(_) => Err(format!("{label} timed out after {}ms", timeout.as_millis())),
    }
}

/// Parse Windows WinRT paired Bluetooth JSON (accepting both single-object and
/// array output emitted by PowerShell `ConvertTo-Json`) while dropping unpaired rows.
pub fn parse_windows_bluetooth_json(raw: &str) -> Result<Vec<PairedBluetoothDevice>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.starts_with('[') {
        let list: Vec<PairedBluetoothDevice> = serde_json::from_str(trimmed)
            .map_err(|e| format!("invalid windows bluetooth JSON: {e}"))?;
        Ok(list.into_iter().filter(|d| d.paired).collect())
    } else {
        let one: PairedBluetoothDevice = serde_json::from_str(trimmed)
            .map_err(|e| format!("invalid windows bluetooth JSON: {e}"))?;
        Ok(if one.paired { vec![one] } else { Vec::new() })
    }
}

/// List OS-paired Bluetooth devices on the current platform.
pub async fn list_paired_bluetooth_devices() -> Result<Vec<PairedBluetoothDevice>, String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = tokio::process::Command::new("/usr/sbin/system_profiler");
        cmd.args(["SPBluetoothDataType", "-json"]);
        let output = run_command_with_timeout(cmd, CLASSIC_BT_POLL_TIMEOUT, "system_profiler").await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("system_profiler failed: {}", stderr.trim()));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_macos_sp_bluetooth_json(&stdout)
    }

    #[cfg(target_os = "windows")]
    {
        // Query OS-paired Classic Bluetooth devices and real WinRT connection status
        // using the same device identity (no unpaired scanning).
        let script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$findAll = $asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection])
$pairedSelector = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($true)
$pairedOp = [Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($pairedSelector)
$devices = $findAll.Invoke($null, @($pairedOp)).GetAwaiter().GetResult()
$connectedIds = New-Object 'System.Collections.Generic.HashSet[string]'
$connSelector = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromConnectionStatus([Windows.Devices.Bluetooth.BluetoothConnectionStatus]::Connected)
$connOp = [Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($connSelector)
$connected = $findAll.Invoke($null, @($connOp)).GetAwaiter().GetResult()
foreach ($c in $connected) {
  [void]$connectedIds.Add($c.Id.ToLowerInvariant())
}
$rows = @()
foreach ($d in $devices) {
  $id = $d.Id.ToLowerInvariant()
  $rows += [PSCustomObject]@{
    id = $id
    name = $d.Name
    paired = $true
    connected = $connectedIds.Contains($id)
    rssi = $null
    minorType = $null
  }
}
$rows | ConvertTo-Json -Compress
"#;
        let mut cmd = tokio::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
        let output = run_command_with_timeout(
            cmd,
            CLASSIC_BT_POLL_TIMEOUT,
            "windows paired Bluetooth query",
        )
        .await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "windows paired Bluetooth query failed: {}",
                stderr.trim()
            ));
        }
        let raw = String::from_utf8_lossy(&output.stdout);
        parse_windows_bluetooth_json(&raw)
    }

    #[cfg(target_os = "linux")]
    {
        let deadline = Instant::now() + CLASSIC_BT_POLL_TIMEOUT;
        let mut list_cmd = tokio::process::Command::new("bluetoothctl");
        list_cmd.args(["devices", "Paired"]);
        let output = run_command_with_timeout(list_cmd, CLASSIC_BT_POLL_TIMEOUT, "bluetoothctl").await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("bluetoothctl failed: {}", stderr.trim()));
        }
        let mut devices = parse_linux_paired_devices(&String::from_utf8_lossy(&output.stdout));
        let mut incomplete_reason: Option<String> = None;
        for dev in &mut devices {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                incomplete_reason = Some(format!(
                    "bluetoothctl info timed out before querying paired device {}",
                    dev.id
                ));
                break;
            }
            let mut info_cmd = tokio::process::Command::new("bluetoothctl");
            info_cmd.args(["info", &dev.id]);
            match run_command_with_timeout(info_cmd, remaining, "bluetoothctl info").await {
                Ok(info) if info.status.success() => {
                    apply_linux_device_info(dev, &String::from_utf8_lossy(&info.stdout));
                }
                Ok(info) => {
                    let stderr = String::from_utf8_lossy(&info.stderr);
                    incomplete_reason = Some(format!(
                        "bluetoothctl info failed for {}: {}",
                        dev.id,
                        stderr.trim()
                    ));
                    break;
                }
                Err(err) => {
                    incomplete_reason = Some(format!(
                        "bluetoothctl info incomplete for {}: {err}",
                        dev.id
                    ));
                    break;
                }
            }
        }
        finalize_linux_paired_poll(devices, incomplete_reason)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(Vec::new())
    }
}
