//! Pure helpers for non-blocking startup discovery gating.

/// Spawn the one-shot startup Classic Bluetooth probe only when active proximity
/// polling is disabled. When `bluetooth.enabled` is true, `last_bt_poll` starts
/// in the past so the first tick runs the combined BT+BLE poll without issuing
/// a duplicate concurrent `system_profiler` invocation.
#[inline]
pub fn should_spawn_startup_bt_probe(bt_enabled: bool) -> bool {
    !bt_enabled
}

/// Apply a background startup probe result only if no newer refresh, live poll,
/// or config toggle has advanced the corresponding generation counter.
#[inline]
pub fn should_apply_startup_probe_result(current_gen: u64) -> bool {
    current_gen == 0
}
