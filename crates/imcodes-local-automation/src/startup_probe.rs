//! Pure helpers for non-blocking startup and background device-discovery gating.

/// Spawn the one-shot startup Classic Bluetooth probe only when active proximity
/// polling is disabled. When `bluetooth.enabled` is true, `last_bt_poll` starts
/// in the past so the first tick runs the single combined BT+BLE poll without
/// issuing a duplicate concurrent `system_profiler` invocation.
#[inline]
pub fn should_spawn_startup_bt_probe(bt_enabled: bool) -> bool {
    !bt_enabled
}

/// Apply a background probe result only if it still matches the latest
/// generation counter for that device domain.
#[inline]
pub fn should_apply_probe_result(probe_gen: u64, current_gen: u64) -> bool {
    probe_gen == current_gen
}

/// Evaluate phone keyword rules only after at least one phone discovery pass
/// has completed, preventing false `device_not_connected` errors and avoiding
/// consuming the first `check_interval_sec` window while startup discovery is
/// still in flight.
#[inline]
pub fn should_evaluate_phone_rules(initial_phone_discovery_done: bool) -> bool {
    initial_phone_discovery_done
}

/// Tracks a manual `RefreshDevices` RPC so `BluetoothDevices` is always
/// emitted strictly before `PhoneDevices` with the matching request `id`, even
/// when the phone probe finishes first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingRefresh {
    pub id: Option<String>,
    pub bt_emitted: bool,
    pub phone_ready: bool,
}

impl PendingRefresh {
    pub fn new(id: Option<String>) -> Self {
        Self {
            id,
            bt_emitted: false,
            phone_ready: false,
        }
    }

    /// Record completion of the Bluetooth half. Returns `(emit_bt_now, emit_phone_now)`.
    pub fn on_bt_done(&mut self) -> (bool, bool) {
        self.bt_emitted = true;
        (true, self.phone_ready)
    }

    /// Record completion of the phone half. Returns `true` if `PhoneDevices`
    /// should be emitted immediately (BT was already emitted).
    pub fn on_phone_done(&mut self) -> bool {
        self.phone_ready = true;
        self.bt_emitted
    }

    pub fn is_complete(&self) -> bool {
        self.bt_emitted && self.phone_ready
    }
}
