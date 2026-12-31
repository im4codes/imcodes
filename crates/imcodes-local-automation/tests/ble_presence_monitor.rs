use imcodes_local_automation::ble_proof_client::{
    ble_snapshot_allows_unlock, run_bounded_challenge_with_cleanup, BleAdvObservation,
    BlePresenceMonitor, BleScanBackend, BleScannerState, ChallengeOutcome,
    BLE_COMPANION_FRESHNESS_MS,
};
use imcodes_local_automation::bluetooth::{
    PairedBluetoothDevice, ProximityStateMachine, BLE_COMPANION_DEVICE_ID,
};
use imcodes_local_automation::config::BluetoothProximityConfig;
use imcodes_local_automation::unlock_proof::{BoxFuture, UnlockProofOutcome, PROXIMITY_SECRET_LEN};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use uuid::Uuid;

#[derive(Default)]
struct FakeBleState {
    auth_denied: bool,
    ensure_scan_calls: usize,
    stop_scan_calls: usize,
    drain_calls: usize,
    queued_advs: VecDeque<Vec<BleAdvObservation>>,
    challenge_results: HashMap<String, ChallengeOutcome>,
    challenge_calls: Vec<String>,
}

#[derive(Clone)]
struct FakeBleBackend(Arc<Mutex<FakeBleState>>);

impl BleScanBackend for FakeBleBackend {
    fn check_authorization(&self) -> Option<(BleScannerState, String)> {
        if self.0.lock().unwrap().auth_denied {
            Some((
                BleScannerState::Unauthorized,
                "bluetooth_permission_denied".to_string(),
            ))
        } else {
            None
        }
    }

    fn ensure_scanning<'a>(
        &'a mut self,
        _service_uuid: Uuid,
    ) -> BoxFuture<'a, Result<(), (BleScannerState, String)>> {
        self.0.lock().unwrap().ensure_scan_calls += 1;
        Box::pin(async { Ok(()) })
    }

    fn stop_scan<'a>(&'a mut self) -> BoxFuture<'a, ()> {
        self.0.lock().unwrap().stop_scan_calls += 1;
        Box::pin(async {})
    }

    fn drain_advertisements<'a>(
        &'a mut self,
    ) -> BoxFuture<'a, Result<Vec<BleAdvObservation>, (BleScannerState, String)>> {
        let mut st = self.0.lock().unwrap();
        st.drain_calls += 1;
        let next = st.queued_advs.pop_front().unwrap_or_default();
        Box::pin(async move { Ok(next) })
    }

    fn challenge_peripheral<'a>(
        &'a mut self,
        peripheral_id: &'a str,
        _service_uuid: Uuid,
        _char_uuid: Uuid,
        _secret: &'a [u8; PROXIMITY_SECRET_LEN],
        _timeout: Duration,
    ) -> BoxFuture<'a, ChallengeOutcome> {
        let mut st = self.0.lock().unwrap();
        st.challenge_calls.push(peripheral_id.to_string());
        let outcome = st
            .challenge_results
            .get(peripheral_id)
            .cloned()
            .unwrap_or(ChallengeOutcome {
                outcome: UnlockProofOutcome::ProofFailed("invalid_hmac".to_string()),
                hmac_verified: false,
            });
        Box::pin(async move { outcome })
    }
}

#[tokio::test]
async fn freshness_expires_without_real_ads_and_rssi_never_bleeds_across_candidates() {
    let secret = [7u8; PROXIMITY_SECRET_LEN];
    let state = Arc::new(Mutex::new(FakeBleState::default()));
    let t0 = 1_000_000u64;
    {
        let mut st = state.lock().unwrap();
        // Candidate A has strong RSSI (-45) but fails HMAC; Candidate B has NO RSSI and passes HMAC.
        st.queued_advs.push_back(vec![
            BleAdvObservation {
                id: "stranger-a".into(),
                rssi: Some(-45),
                name: Some("Stranger".into()),
                observed_at_ms: t0,
            },
            BleAdvObservation {
                id: "paired-b".into(),
                rssi: None,
                name: Some("My iPhone".into()),
                observed_at_ms: t0,
            },
        ]);
        st.challenge_results.insert(
            "paired-b".into(),
            ChallengeOutcome {
                outcome: UnlockProofOutcome::Unlocked,
                hmac_verified: true,
            },
        );
    }

    let mut monitor = BlePresenceMonitor::with_backend(FakeBleBackend(state.clone()));
    let snap1 = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0)
        .await;
    assert_eq!(snap1.ble_state, BleScannerState::Scanning);
    assert!(snap1.seen);
    assert!(snap1.verified);
    assert_eq!(snap1.peripheral_name.as_deref(), Some("My iPhone"));
    // CRITICAL: Must NOT bleed Stranger A's -45 RSSI into Paired B!
    assert_eq!(snap1.rssi, None);

    // No new advertisement arrives; advance past freshness window (12s) while verify cache (60s) is still valid.
    let snap2 = monitor
        .poll(
            true,
            Some(&secret),
            Duration::from_secs(2),
            t0 + BLE_COMPANION_FRESHNESS_MS + 1_000,
        )
        .await;
    assert!(!snap2.seen);
    assert!(!snap2.verified);
    assert_eq!(snap2.rssi, None);

    // Delayed dequeue: observation stamped at t0 dequeued at t0 + 13s MUST be treated as expired.
    state.lock().unwrap().queued_advs.push_back(vec![BleAdvObservation {
        id: "paired-b".into(),
        rssi: Some(-40),
        name: Some("My iPhone".into()),
        observed_at_ms: t0,
    }]);
    let snap_delayed = monitor
        .poll(
            true,
            Some(&secret),
            Duration::from_secs(2),
            t0 + BLE_COMPANION_FRESHNESS_MS + 1_000,
        )
        .await;
    assert!(!snap_delayed.seen);
    assert_eq!(snap_delayed.rssi, None);

    // Fresh RSSI at t1, followed by an RSSI-less observation at t1 + 10s:
    // At t1 + 13s, sighting is still fresh (seen=true) but old RSSI MUST be expired (rssi=None).
    let t1 = 2_000_000u64;
    state.lock().unwrap().queued_advs.push_back(vec![BleAdvObservation {
        id: "paired-b".into(),
        rssi: Some(-48),
        name: Some("My iPhone".into()),
        observed_at_ms: t1,
    }]);
    let snap_t1 = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t1)
        .await;
    assert!(snap_t1.seen && snap_t1.verified);
    assert_eq!(snap_t1.rssi, Some(-48));

    state.lock().unwrap().queued_advs.push_back(vec![BleAdvObservation {
        id: "paired-b".into(),
        rssi: None,
        name: Some("My iPhone".into()),
        observed_at_ms: t1 + 10_000,
    }]);
    let snap_no_rssi = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t1 + 13_000)
        .await;
    assert!(snap_no_rssi.seen);
    assert_eq!(snap_no_rssi.rssi, None, "RSSI-less observation must not extend older RSSI freshness");
}

#[tokio::test]
async fn unauthorized_stops_scanning_clears_observations_pauses_and_resumes_on_reset() {
    let secret = [9u8; PROXIMITY_SECRET_LEN];
    let state = Arc::new(Mutex::new(FakeBleState::default()));
    let t0 = 2_000_000u64;
    {
        let mut st = state.lock().unwrap();
        st.queued_advs.push_back(vec![BleAdvObservation {
            id: "paired-b".into(),
            rssi: Some(-50),
            name: Some("My iPhone".into()),
            observed_at_ms: t0,
        }]);
        st.challenge_results.insert(
            "paired-b".into(),
            ChallengeOutcome {
                outcome: UnlockProofOutcome::Unlocked,
                hmac_verified: true,
            },
        );
    }

    let mut monitor = BlePresenceMonitor::with_backend(FakeBleBackend(state.clone()));
    let ok_snap = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0)
        .await;
    assert!(ok_snap.seen && ok_snap.verified);
    assert_eq!(ok_snap.rssi, Some(-50));

    // Permission denied: must stop scanning, clear stale observations, and NOT call ensure_scanning again.
    state.lock().unwrap().auth_denied = true;
    let scans_before = state.lock().unwrap().ensure_scan_calls;
    let denied_snap = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0 + 2_000)
        .await;
    assert_eq!(denied_snap.ble_state, BleScannerState::Unauthorized);
    assert!(!denied_snap.seen);
    assert!(!denied_snap.verified);
    assert_eq!(denied_snap.rssi, None);
    assert_eq!(state.lock().unwrap().ensure_scan_calls, scans_before);
    assert!(state.lock().unwrap().stop_scan_calls >= 1);

    // Subsequent poll while paused makes zero backend calls (even if auth flag flips until reset_pause).
    state.lock().unwrap().auth_denied = false;
    let drains_before = state.lock().unwrap().drain_calls;
    let paused_snap = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0 + 4_000)
        .await;
    assert_eq!(paused_snap.ble_state, BleScannerState::Unauthorized);
    assert_eq!(state.lock().unwrap().ensure_scan_calls, scans_before);
    assert_eq!(state.lock().unwrap().drain_calls, drains_before);

    // Clicking Refresh calls reset_pause() and resumes scanning cleanly.
    monitor.reset_pause();
    let resumed_snap = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0 + 6_000)
        .await;
    assert_eq!(resumed_snap.ble_state, BleScannerState::Scanning);
    assert!(state.lock().unwrap().ensure_scan_calls > scans_before);
}

#[tokio::test]
async fn decision_time_freshness_blocks_stale_unlock_and_cleanup_never_exceeds_budget() {
    let secret = [11u8; PROXIMITY_SECRET_LEN];
    let state = Arc::new(Mutex::new(FakeBleState::default()));
    let t0 = 3_000_000u64;
    {
        let mut st = state.lock().unwrap();
        st.queued_advs.push_back(vec![BleAdvObservation {
            id: "paired-b".into(),
            rssi: Some(-46),
            name: Some("My iPhone".into()),
            observed_at_ms: t0,
        }]);
        st.challenge_results.insert(
            "paired-b".into(),
            ChallengeOutcome {
                outcome: UnlockProofOutcome::Unlocked,
                hmac_verified: true,
            },
        );
    }

    let mut monitor = BlePresenceMonitor::with_backend(FakeBleBackend(state.clone()));
    let fresh = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), t0)
        .await;
    assert!(ble_snapshot_allows_unlock(&fresh, -58));

    // Simulate Classic enumeration or unlock proof running 13s past the observation timestamp:
    // re-snapshotting at decision/pre-execute time MUST refuse to unlock.
    let stale_now = t0 + BLE_COMPANION_FRESHNESS_MS + 1_000;
    let decision_snap = monitor.last_snapshot(stale_now);
    assert!(!decision_snap.seen);
    assert!(!decision_snap.verified);
    assert_eq!(decision_snap.rssi, None);
    assert!(!ble_snapshot_allows_unlock(&decision_snap, -58));

    let cfg = BluetoothProximityConfig {
        enabled: true,
        unlock_device_ids: vec![BLE_COMPANION_DEVICE_ID.into()],
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        consecutive_near_count: 1,
        cooldown_seconds: 0,
        ..Default::default()
    };
    let merged: Vec<PairedBluetoothDevice> = if decision_snap.seen {
        vec![PairedBluetoothDevice {
            id: BLE_COMPANION_DEVICE_ID.into(),
            name: decision_snap
                .peripheral_name
                .clone()
                .unwrap_or_else(|| "IM.codes BLE Companion".into()),
            paired: true,
            connected: decision_snap.verified,
            rssi: decision_snap.rssi,
            minor_type: Some("Phone".into()),
        }]
    } else {
        Vec::new()
    };
    let mut sm = ProximityStateMachine::new();
    let instant_now = std::time::Instant::now();
    assert_eq!(
        sm.evaluate_poll(
            &cfg,
            &merged,
            false,
            true,
            instant_now,
            Some(decision_snap.as_presence()),
        ),
        None,
        "stale BLE snapshot after slow Classic/proof wait must not trigger unlock"
    );

    // Hanging disconnect MUST NOT stall the caller past the verification budget,
    // and subsequent polls continue working normally.
    let start = std::time::Instant::now();
    let outcome = run_bounded_challenge_with_cleanup(
        Duration::from_millis(80),
        async {
            ChallengeOutcome {
                outcome: UnlockProofOutcome::Unlocked,
                hmac_verified: true,
            }
        },
        std::future::pending(),
    )
    .await;
    assert!(outcome.hmac_verified);
    assert!(
        start.elapsed() < Duration::from_millis(350),
        "hanging disconnect blocked caller for {:?}",
        start.elapsed()
    );

    let timeout_start = std::time::Instant::now();
    let timed_out = run_bounded_challenge_with_cleanup(
        Duration::from_millis(60),
        std::future::pending(),
        std::future::pending(),
    )
    .await;
    assert!(!timed_out.hmac_verified);
    assert!(matches!(
        timed_out.outcome,
        UnlockProofOutcome::ProofFailed(ref msg) if msg == "ble_proof_timeout"
    ));
    assert!(timeout_start.elapsed() < Duration::from_millis(300));

    // Subsequent monitor poll with fresh advertisement succeeds immediately.
    state.lock().unwrap().queued_advs.push_back(vec![BleAdvObservation {
        id: "paired-b".into(),
        rssi: Some(-44),
        name: Some("My iPhone".into()),
        observed_at_ms: stale_now + 1_000,
    }]);
    let next_snap = monitor
        .poll(true, Some(&secret), Duration::from_secs(2), stale_now + 1_000)
        .await;
    assert!(ble_snapshot_allows_unlock(&next_snap, -58));
}
