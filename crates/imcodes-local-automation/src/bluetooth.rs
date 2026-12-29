//! Strictly OS-paired Bluetooth device discovery and proximity hysteresis state machine.
//!
//! Unpaired devices are excluded during discovery and rejected inside the state
//! machine even if passed directly with RSSI values.

use crate::config::{AutomationAction, BluetoothProximityConfig, BtLockMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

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
    weak_streak: u32,
    near_streak: u32,
    last_lock_at: Option<Instant>,
    last_unlock_at: Option<Instant>,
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
            weak_streak: 0,
            near_streak: 0,
            last_lock_at: None,
            last_unlock_at: None,
        }
    }

    pub fn notify_screen_locked(&mut self) {
        self.weak_streak = 0;
        self.near_streak = 0;
        self.was_healthy_since_unlock = false;
    }

    pub fn notify_screen_unlocked(&mut self) {
        self.weak_streak = 0;
        self.near_streak = 0;
        self.was_healthy_since_unlock = false;
    }

    /// Evaluate one poll snapshot of OS Bluetooth devices.
    ///
    /// Enforces:
    /// - `cfg.enabled` and `cfg.unlock_threshold_dbm > cfg.lock_threshold_dbm`
    /// - strictly `device.paired == true`
    /// - separate user-selected `lock_device_ids` vs `unlock_device_ids`
    /// - `was_healthy_since_unlock` before auto-lock
    /// - `consecutive_weak_count` / `consecutive_near_count` and cooldown
    pub fn evaluate(
        &mut self,
        cfg: &BluetoothProximityConfig,
        devices: &[PairedBluetoothDevice],
        screen_locked: bool,
        now: Instant,
    ) -> Option<ProximityEvent> {
        if !cfg.enabled || cfg.unlock_threshold_dbm <= cfg.lock_threshold_dbm {
            self.weak_streak = 0;
            self.near_streak = 0;
            return None;
        }

        let paired_by_id: HashMap<String, &PairedBluetoothDevice> = devices
            .iter()
            .filter(|d| d.paired)
            .map(|d| (d.id.trim().to_ascii_lowercase(), d))
            .collect();

        let cooldown = Duration::from_secs(cfg.cooldown_seconds);

        if screen_locked {
            self.weak_streak = 0;
            if !cfg.auto_unlock_enabled || cfg.unlock_device_ids.is_empty() {
                self.near_streak = 0;
                return None;
            }
            let any_unlock_near = cfg.unlock_device_ids.iter().any(|raw_id| {
                let id = raw_id.trim().to_ascii_lowercase();
                paired_by_id
                    .get(&id)
                    .map(|dev| is_device_near(dev, cfg.unlock_threshold_dbm))
                    .unwrap_or(false)
            });
            let cooled_down = self
                .last_unlock_at
                .map(|t| now.saturating_duration_since(t) >= cooldown)
                .unwrap_or(true);
            if !cooled_down {
                self.near_streak = 0;
                return None;
            }
            if any_unlock_near {
                self.near_streak = self.near_streak.saturating_add(1);
                if self.near_streak >= cfg.consecutive_near_count.max(1) {
                    self.near_streak = 0;
                    self.weak_streak = 0;
                    self.was_healthy_since_unlock = false;
                    self.last_unlock_at = Some(now);
                    return Some(ProximityEvent::Unlock);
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
            return None;
        }

        let mut healthy_count = 0usize;
        let mut weak_count = 0usize;
        let mut considered = 0usize;
        for raw_id in &cfg.lock_device_ids {
            let id = raw_id.trim().to_ascii_lowercase();
            considered += 1;
            match paired_by_id.get(&id) {
                Some(dev) => {
                    if is_device_healthy(dev, cfg.lock_threshold_dbm) {
                        healthy_count += 1;
                    } else if is_device_weak_or_lost(
                        dev,
                        cfg.lock_threshold_dbm,
                        cfg.trigger_on_signal_lost,
                    ) {
                        weak_count += 1;
                    }
                }
                None => {
                    if cfg.trigger_on_signal_lost {
                        weak_count += 1;
                    }
                }
            }
        }

        if healthy_count > 0 {
            self.was_healthy_since_unlock = true;
        }

        if !self.was_healthy_since_unlock {
            self.weak_streak = 0;
            return None;
        }

        let lock_condition = match cfg.lock_mode {
            BtLockMode::Any => weak_count > 0,
            BtLockMode::All => considered > 0 && weak_count == considered,
        };

        let cooled_down = self
            .last_lock_at
            .map(|t| now.saturating_duration_since(t) >= cooldown)
            .unwrap_or(true);
        if !cooled_down {
            self.weak_streak = 0;
            return None;
        }

        if lock_condition {
            self.weak_streak = self.weak_streak.saturating_add(1);
            if self.weak_streak >= cfg.consecutive_weak_count.max(1) {
                self.weak_streak = 0;
                self.near_streak = 0;
                self.was_healthy_since_unlock = false;
                self.last_lock_at = Some(now);
                return Some(ProximityEvent::Lock);
            }
        } else {
            self.weak_streak = 0;
        }
        None
    }
}

fn is_device_near(dev: &PairedBluetoothDevice, unlock_threshold_dbm: i32) -> bool {
    dev.paired
        && dev.connected
        && dev
            .rssi
            .map(|rssi| rssi >= unlock_threshold_dbm)
            .unwrap_or(false)
}

fn is_device_healthy(dev: &PairedBluetoothDevice, lock_threshold_dbm: i32) -> bool {
    if !dev.paired || !dev.connected {
        return false;
    }
    match dev.rssi {
        Some(rssi) => rssi >= lock_threshold_dbm,
        // Connected paired device without RSSI telemetry counts as present/healthy.
        None => true,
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
    if !dev.connected {
        return trigger_on_signal_lost;
    }
    match dev.rssi {
        Some(rssi) => rssi < lock_threshold_dbm,
        None => false,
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

/// List OS-paired Bluetooth devices on the current platform.
pub async fn list_paired_bluetooth_devices() -> Result<Vec<PairedBluetoothDevice>, String> {
    #[cfg(target_os = "macos")]
    {
        let output = tokio::process::Command::new("/usr/sbin/system_profiler")
            .args(["SPBluetoothDataType", "-json"])
            .output()
            .await
            .map_err(|e| format!("failed to run system_profiler: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("system_profiler failed: {}", stderr.trim()));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_macos_sp_bluetooth_json(&stdout)
    }

    #[cfg(target_os = "windows")]
    {
        // Query OS-paired Bluetooth devices via PowerShell/WinRT (no unpaired scanning).
        let script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$selector = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($true)
$op = [Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector)
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$devices = $asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection]).Invoke($null, @($op)).GetAwaiter().GetResult()
$rows = @()
foreach ($d in $devices) {
  $rows += [PSCustomObject]@{
    id = $d.Id.ToLowerInvariant()
    name = $d.Name
    paired = $true
    connected = $false
    rssi = $null
    minorType = $null
  }
}
$rows | ConvertTo-Json -Compress
"#;
        let output = tokio::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
            .await
            .map_err(|e| format!("failed to query paired Bluetooth devices on Windows: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "windows paired Bluetooth query failed: {}",
                stderr.trim()
            ));
        }
        let raw = String::from_utf8_lossy(&output.stdout);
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

    #[cfg(target_os = "linux")]
    {
        let output = tokio::process::Command::new("bluetoothctl")
            .args(["devices", "Paired"])
            .output()
            .await
            .map_err(|e| format!("failed to run bluetoothctl: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("bluetoothctl failed: {}", stderr.trim()));
        }
        let mut devices = parse_linux_paired_devices(&String::from_utf8_lossy(&output.stdout));
        for dev in &mut devices {
            if let Ok(info) = tokio::process::Command::new("bluetoothctl")
                .args(["info", &dev.id])
                .output()
                .await
            {
                if info.status.success() {
                    apply_linux_device_info(dev, &String::from_utf8_lossy(&info.stdout));
                }
            }
        }
        devices.retain(|d| d.paired);
        Ok(devices)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(Vec::new())
    }
}
