use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use imcodes_local_automation::bluetooth::PairedBluetoothDevice;
use imcodes_local_automation::config::{
    BluetoothProximityConfig, PhonePlatform, DEFAULT_DEVICE_UNLOCK_PROOF_TIMEOUT_MS,
    MAX_DEVICE_UNLOCK_PROOF_TIMEOUT_MS, MIN_DEVICE_UNLOCK_PROOF_TIMEOUT_MS,
};
use imcodes_local_automation::phone::PhoneDeviceInfo;
use imcodes_local_automation::unlock_proof::{
    build_challenge, build_proof_signed_payload, parse_android_lock_state, parse_secret_base64url,
    sign_proof, verify_device_unlocked, verify_proof, BleUnlockProofVerifier, BoxFuture,
    ProofError, UnlockGateResult, UnlockProofOutcome, UsbUnlockVerifier,
    PROXIMITY_PROOF_MAX_SKEW_MS, PROXIMITY_SECRET_LEN,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn test_secret() -> [u8; PROXIMITY_SECRET_LEN] {
    let v = hex_to_bytes("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    v.try_into().unwrap()
}

fn test_nonce() -> [u8; 16] {
    let v = hex_to_bytes("101112131415161718191a1b1c1d1e1f");
    v.try_into().unwrap()
}

const TEST_TIMESTAMP_MS: u64 = 1_700_000_000_000;

struct MockUsbVerifier {
    result: Option<bool>,
    calls: Arc<AtomicUsize>,
}

impl UsbUnlockVerifier for MockUsbVerifier {
    fn check_phone_unlocked<'a>(
        &'a self,
        _phone: &'a PhoneDeviceInfo,
        _timeout: Duration,
    ) -> BoxFuture<'a, Option<bool>> {
        let calls = self.calls.clone();
        let res = self.result;
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            res
        })
    }
}

struct MockBleVerifier {
    outcome: UnlockProofOutcome,
    calls: Arc<AtomicUsize>,
}

impl BleUnlockProofVerifier for MockBleVerifier {
    fn verify_unlocked<'a>(
        &'a self,
        _secret: &'a [u8; PROXIMITY_SECRET_LEN],
        _timeout: Duration,
    ) -> BoxFuture<'a, UnlockProofOutcome> {
        let calls = self.calls.clone();
        let outcome = self.outcome.clone();
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            outcome
        })
    }
}

#[test]
fn cross_language_test_vector_matches_shared_contract() {
    let secret = test_secret();
    let nonce = test_nonce();

    let challenge = build_challenge(&nonce, TEST_TIMESTAMP_MS);
    assert_eq!(challenge.len(), 25);
    assert_eq!(
        bytes_to_hex(&challenge),
        "01101112131415161718191a1b1c1d1e1f0000018bcfe56800"
    );

    let unlocked_payload = build_proof_signed_payload(true, &nonce, TEST_TIMESTAMP_MS);
    assert_eq!(
        bytes_to_hex(&unlocked_payload),
        "0101101112131415161718191a1b1c1d1e1f0000018bcfe56800"
    );

    let locked_payload = build_proof_signed_payload(false, &nonce, TEST_TIMESTAMP_MS);
    assert_eq!(
        bytes_to_hex(&locked_payload),
        "0100101112131415161718191a1b1c1d1e1f0000018bcfe56800"
    );

    let unlocked_proof = sign_proof(&secret, true, &nonce, TEST_TIMESTAMP_MS);
    assert_eq!(unlocked_proof.len(), 58);
    assert_eq!(
        verify_proof(
            &secret,
            &unlocked_proof,
            &nonce,
            TEST_TIMESTAMP_MS + 1_000,
            PROXIMITY_PROOF_MAX_SKEW_MS,
        ),
        Ok(TEST_TIMESTAMP_MS)
    );

    // Locked phone with valid HMAC and exact nonce MUST be rejected as PhoneLocked.
    let locked_proof = sign_proof(&secret, false, &nonce, TEST_TIMESTAMP_MS);
    assert_eq!(
        verify_proof(
            &secret,
            &locked_proof,
            &nonce,
            TEST_TIMESTAMP_MS + 500,
            PROXIMITY_PROOF_MAX_SKEW_MS,
        ),
        Err(ProofError::PhoneLocked)
    );
}

#[test]
fn verify_proof_rejects_tampered_replayed_and_skewed_proofs() {
    let secret = test_secret();
    let nonce = test_nonce();
    let proof = sign_proof(&secret, true, &nonce, TEST_TIMESTAMP_MS);

    // Wrong length
    assert_eq!(
        verify_proof(&secret, &proof[..57], &nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::InvalidLength)
    );

    // Wrong version
    let mut bad_ver = proof;
    bad_ver[0] = 0x02;
    assert_eq!(
        verify_proof(&secret, &bad_ver, &nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::InvalidVersion)
    );

    // Invalid state byte (not 0 or 1)
    let mut bad_state = proof;
    bad_state[1] = 0x02;
    assert_eq!(
        verify_proof(&secret, &bad_state, &nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::InvalidState)
    );

    // Flipped state byte without re-signing fails HMAC before exposing lock state
    let mut flipped = proof;
    flipped[1] = 0x00;
    assert_eq!(
        verify_proof(&secret, &flipped, &nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::InvalidHmac)
    );

    // Wrong secret fails HMAC
    let mut wrong_secret = secret;
    wrong_secret[0] ^= 0xff;
    assert_eq!(
        verify_proof(&wrong_secret, &proof, &nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::InvalidHmac)
    );

    // Replayed valid proof with different expected nonce fails NonceMismatch
    let mut other_nonce = nonce;
    other_nonce[15] ^= 0x01;
    assert_eq!(
        verify_proof(&secret, &proof, &other_nonce, TEST_TIMESTAMP_MS, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::NonceMismatch)
    );

    // Timestamp skew beyond 30s (past and future) fails TimestampSkew
    assert_eq!(
        verify_proof(&secret, &proof, &nonce, TEST_TIMESTAMP_MS + 30_001, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::TimestampSkew)
    );
    assert_eq!(
        verify_proof(&secret, &proof, &nonce, TEST_TIMESTAMP_MS - 30_001, PROXIMITY_PROOF_MAX_SKEW_MS),
        Err(ProofError::TimestampSkew)
    );
}

#[test]
fn parse_secret_base64url_enforces_canonical_32_bytes() {
    let secret = test_secret();
    let encoded = URL_SAFE_NO_PAD.encode(secret);
    assert_eq!(parse_secret_base64url(&encoded), Ok(secret));
    assert_eq!(parse_secret_base64url(&format!("{encoded}=")), Err(ProofError::InvalidSecret));
    assert_eq!(parse_secret_base64url(&URL_SAFE_NO_PAD.encode([1u8; 31])), Err(ProofError::InvalidSecret));
    assert_eq!(parse_secret_base64url(""), Err(ProofError::InvalidSecret));
}

#[test]
fn parse_android_lock_state_is_fail_closed() {
    // Explicitly unlocked across both outputs
    assert_eq!(
        parse_android_lock_state("mShowingLockscreen=false\nisStatusBarKeyguard=false", "deviceLocked=0"),
        Some(true)
    );
    // Explicitly locked in window dump even if trust dump says unlocked
    assert_eq!(
        parse_android_lock_state("mShowingLockscreen=true", "deviceLocked=0"),
        Some(false)
    );
    // Explicitly locked in trust dump even if window dump says unlocked
    assert_eq!(
        parse_android_lock_state("mShowingLockscreen=false", "deviceLocked=1"),
        Some(false)
    );
    assert_eq!(
        parse_android_lock_state("mDreamingLockscreen=true", ""),
        Some(false)
    );
    // Ambiguous/empty output returns None
    assert_eq!(parse_android_lock_state("", ""), None);
    assert_eq!(parse_android_lock_state("unrelated output", "nothing here"), None);
}

#[test]
fn config_defaults_and_clamps_unlock_proof_timeout() {
    let mut cfg = BluetoothProximityConfig::default();
    assert!(!cfg.require_device_unlocked);
    assert_eq!(cfg.device_unlock_proof_timeout_ms, DEFAULT_DEVICE_UNLOCK_PROOF_TIMEOUT_MS);

    cfg.device_unlock_proof_timeout_ms = 50;
    cfg.validate_and_normalize().unwrap();
    assert_eq!(cfg.device_unlock_proof_timeout_ms, MIN_DEVICE_UNLOCK_PROOF_TIMEOUT_MS);

    cfg.device_unlock_proof_timeout_ms = 99_999;
    cfg.validate_and_normalize().unwrap();
    assert_eq!(cfg.device_unlock_proof_timeout_ms, MAX_DEVICE_UNLOCK_PROOF_TIMEOUT_MS);
}

#[tokio::test]
async fn verify_device_unlocked_enforces_usb_match_and_ble_fail_closed() {
    let secret = test_secret();
    let bt_devices = vec![PairedBluetoothDevice {
        id: "aa:bb:cc:dd:ee:ff".into(),
        name: "My Phone".into(),
        paired: true,
        connected: true,
        rssi: Some(-40),
        minor_type: None,
    }];
    let matching_phone = vec![PhoneDeviceInfo {
        platform: PhonePlatform::Android,
        id: "usb-serial-1".into(),
        name: "My Phone".into(),
        connected: true,
        status: Some("device".into()),
        os_version: None,
        capabilities: vec![],
    }];
    let other_phone = vec![PhoneDeviceInfo {
        platform: PhonePlatform::Android,
        id: "usb-serial-other".into(),
        name: "Different Phone".into(),
        connected: true,
        status: Some("device".into()),
        os_version: None,
        capabilities: vec![],
    }];

    // Disabled gate always allows
    let mut cfg = BluetoothProximityConfig::default();
    cfg.unlock_device_ids = vec!["aa:bb:cc:dd:ee:ff".into()];
    cfg.require_device_unlocked = false;
    let usb_calls = Arc::new(AtomicUsize::new(0));
    let ble_calls = Arc::new(AtomicUsize::new(0));
    let res = verify_device_unlocked(
        &cfg,
        &bt_devices,
        &matching_phone,
        None,
        &MockUsbVerifier { result: Some(false), calls: usb_calls.clone() },
        &MockBleVerifier { outcome: UnlockProofOutcome::PhoneLocked, calls: ble_calls.clone() },
    )
    .await;
    assert_eq!(res, UnlockGateResult::Allowed);
    assert_eq!(usb_calls.load(Ordering::SeqCst), 0);
    assert_eq!(ble_calls.load(Ordering::SeqCst), 0);

    // Enabled gate blocks locked USB phone immediately
    cfg.require_device_unlocked = true;
    let res = verify_device_unlocked(
        &cfg,
        &bt_devices,
        &matching_phone,
        Some(&secret),
        &MockUsbVerifier { result: Some(false), calls: usb_calls.clone() },
        &MockBleVerifier { outcome: UnlockProofOutcome::Unlocked, calls: ble_calls.clone() },
    )
    .await;
    assert_eq!(res, UnlockGateResult::BlockedPhoneLocked);
    assert_eq!(usb_calls.load(Ordering::SeqCst), 1);
    assert_eq!(ble_calls.load(Ordering::SeqCst), 0);

    // Different unlocked USB phone MUST NOT bypass verification for selected locked BT phone
    let usb_calls2 = Arc::new(AtomicUsize::new(0));
    let ble_calls2 = Arc::new(AtomicUsize::new(0));
    let res = verify_device_unlocked(
        &cfg,
        &bt_devices,
        &other_phone,
        Some(&secret),
        &MockUsbVerifier { result: Some(true), calls: usb_calls2.clone() },
        &MockBleVerifier { outcome: UnlockProofOutcome::PhoneLocked, calls: ble_calls2.clone() },
    )
    .await;
    assert_eq!(res, UnlockGateResult::BlockedPhoneLocked);
    assert_eq!(usb_calls2.load(Ordering::SeqCst), 0);
    assert_eq!(ble_calls2.load(Ordering::SeqCst), 1);

    // Missing secret fails closed
    let res = verify_device_unlocked(
        &cfg,
        &bt_devices,
        &[],
        None,
        &MockUsbVerifier { result: None, calls: Arc::new(AtomicUsize::new(0)) },
        &MockBleVerifier { outcome: UnlockProofOutcome::Unlocked, calls: Arc::new(AtomicUsize::new(0)) },
    )
    .await;
    assert!(matches!(res, UnlockGateResult::BlockedProofFailed(_)));

    // Valid BLE unlocked proof allows unlock
    let res = verify_device_unlocked(
        &cfg,
        &bt_devices,
        &[],
        Some(&secret),
        &MockUsbVerifier { result: None, calls: Arc::new(AtomicUsize::new(0)) },
        &MockBleVerifier { outcome: UnlockProofOutcome::Unlocked, calls: Arc::new(AtomicUsize::new(0)) },
    )
    .await;
    assert_eq!(res, UnlockGateResult::Allowed);
}
