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

/// Defer evaluating an enabled rule whose target phone is not currently matched
/// while either initial discovery or any phone refresh probe is still in flight.
#[inline]
pub fn should_defer_unmatched_rule(
    initial_phone_discovery_done: bool,
    phone_probe_in_flight: bool,
) -> bool {
    !initial_phone_discovery_done || phone_probe_in_flight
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

/// Tracks all concurrent `RefreshDevices` waiters independently of probe
/// generations so coalescing refreshes, toggling Bluetooth, or restarting the
/// phone probe after pairing never drops an accepted RPC `id`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PendingRefreshWaiters {
    waiters: Vec<PendingRefresh>,
}

impl PendingRefreshWaiters {
    pub fn push(&mut self, id: Option<String>) {
        self.waiters.push(PendingRefresh::new(id));
    }

    pub fn is_empty(&self) -> bool {
        self.waiters.is_empty()
    }

    pub fn needs_bt(&self) -> bool {
        self.waiters.iter().any(|w| !w.bt_emitted)
    }

    pub fn needs_phone(&self) -> bool {
        self.waiters.iter().any(|w| !w.phone_ready)
    }

    /// Invalidate cached `phone_ready` flags when the phone probe is replaced
    /// before BT has emitted, ensuring waiters observe the fresh phone list.
    pub fn invalidate_phone_ready(&mut self) {
        for w in &mut self.waiters {
            w.phone_ready = false;
        }
    }

    /// Record Bluetooth probe completion. Returns `(bt_ids, phone_ids)` in
    /// insertion order and removes completed waiters.
    pub fn on_bt_done(&mut self) -> (Vec<Option<String>>, Vec<Option<String>>) {
        let mut emit_bt = Vec::new();
        let mut emit_phone = Vec::new();
        for w in &mut self.waiters {
            if !w.bt_emitted {
                let (eb, ep) = w.on_bt_done();
                if eb {
                    emit_bt.push(w.id.clone());
                }
                if ep {
                    emit_phone.push(w.id.clone());
                }
            }
        }
        self.waiters.retain(|w| !w.is_complete());
        (emit_bt, emit_phone)
    }

    /// Record phone probe completion. Returns `phone_ids` in insertion order
    /// and removes completed waiters.
    pub fn on_phone_done(&mut self) -> Vec<Option<String>> {
        let mut emit_phone = Vec::new();
        for w in &mut self.waiters {
            if !w.phone_ready && w.on_phone_done() {
                emit_phone.push(w.id.clone());
            }
        }
        self.waiters.retain(|w| !w.is_complete());
        emit_phone
    }
}
