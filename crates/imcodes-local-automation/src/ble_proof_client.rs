//! Pure-Rust cross-platform BLE GATT central client for offline Phone Unlocked-State Verification.
//!
//! Uses `btleplug` (CoreBluetooth on macOS, WinRT on Windows, BlueZ on Linux)
//! strictly inside `imcodes-local-automation` so `imcodes-edge` stays free of BLE dependencies.

use crate::unlock_proof::{
    build_challenge, current_timestamp_ms, generate_nonce, verify_proof, BleUnlockProofVerifier,
    BoxFuture, ProofError, UnlockProofOutcome, PROXIMITY_PRESENCE_CHAR_UUID,
    PROXIMITY_PRESENCE_SERVICE_UUID, PROXIMITY_PROOF_MAX_SKEW_MS, PROXIMITY_SECRET_LEN,
};
use btleplug::api::{Central, Manager as _, Peripheral as _, ScanFilter, WriteType};
use btleplug::platform::Manager;
use std::time::Duration;
use uuid::Uuid;

const MAX_READ_ATTEMPTS_PER_PERIPHERAL: usize = 4;

#[derive(Default)]
pub struct BtleplugProofClient;

impl BtleplugProofClient {
    async fn run_challenge_response(
        secret: &[u8; PROXIMITY_SECRET_LEN],
    ) -> UnlockProofOutcome {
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
            return UnlockProofOutcome::ProofFailed(format!("ble_scan_failed: {e}"));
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
                let outcome = Self::challenge_peripheral(&peripheral, service_uuid, char_uuid, secret).await;
                let _ = peripheral.disconnect().await;
                match outcome {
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

    async fn challenge_peripheral<P: btleplug::api::Peripheral>(
        peripheral: &P,
        service_uuid: Uuid,
        char_uuid: Uuid,
        secret: &[u8; PROXIMITY_SECRET_LEN],
    ) -> UnlockProofOutcome {
        if let Err(e) = peripheral.connect().await {
            return UnlockProofOutcome::ProofFailed(format!("ble_connect_failed: {e}"));
        }
        if let Err(e) = peripheral.discover_services().await {
            return UnlockProofOutcome::ProofFailed(format!("ble_discover_failed: {e}"));
        }
        let Some(characteristic) = peripheral
            .characteristics()
            .into_iter()
            .find(|c| c.uuid == char_uuid && c.service_uuid == service_uuid)
        else {
            return UnlockProofOutcome::ProofFailed("ble_characteristic_missing".to_string());
        };

        let nonce = match generate_nonce() {
            Ok(n) => n,
            Err(e) => return UnlockProofOutcome::ProofFailed(e),
        };
        let challenge_ts = current_timestamp_ms();
        let challenge = build_challenge(&nonce, challenge_ts);

        if let Err(e) = peripheral
            .write(&characteristic, &challenge, WriteType::WithResponse)
            .await
        {
            return UnlockProofOutcome::ProofFailed(format!("ble_write_failed: {e}"));
        }

        let mut last_err = ProofError::InvalidHmac;
        // Support phones paired with multiple PCs: the peripheral may cycle through
        // each paired PC's proof for this challenge across sequential reads.
        for read_idx in 0..MAX_READ_ATTEMPTS_PER_PERIPHERAL {
            if read_idx > 0 {
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
            let raw = match peripheral.read(&characteristic).await {
                Ok(bytes) => bytes,
                Err(e) => return UnlockProofOutcome::ProofFailed(format!("ble_read_failed: {e}")),
            };
            let now_ms = current_timestamp_ms();
            match verify_proof(secret, &raw, &nonce, now_ms, PROXIMITY_PROOF_MAX_SKEW_MS) {
                Ok(_) => return UnlockProofOutcome::Unlocked,
                Err(ProofError::PhoneLocked) => return UnlockProofOutcome::PhoneLocked,
                Err(ProofError::InvalidLength) if raw.is_empty() => {
                    last_err = ProofError::InvalidLength;
                    continue;
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }
        UnlockProofOutcome::ProofFailed(last_err.to_string())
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
