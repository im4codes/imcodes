//! Cryptographic Phone Unlocked-State Verification (`requireDeviceUnlocked`).
//!
//! Pure-Rust HMAC-SHA256 challenge-response protocol matching
//! `shared/proximity-unlock-proof.ts`, iOS `ProximityPresencePlugin.swift`,
//! and Android `ProximityPresencePlugin.java` byte-for-byte.
//!
//! Security properties:
//! - Fresh 16-byte CSPRNG nonce per unlock attempt (zero replay)
//! - Timestamp skew strictly bounded to `±30_000 ms`
//! - Constant-time HMAC-SHA256 verification via `ring::hmac::verify`
//! - Fail-closed: locked (`0x00`), missing proof, timeout, invalid HMAC,
//!   or ambiguous USB lock state NEVER triggers PC unlock
//! - Pairing secret is never logged or serialized into config files

use crate::bluetooth::PairedBluetoothDevice;
use crate::config::{BluetoothProximityConfig, PhonePlatform};
use crate::phone::PhoneDeviceInfo;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PROXIMITY_PRESENCE_SERVICE_UUID: &str = "8c4b6a10-3e2d-4f81-9a55-1c0de5000001";
pub const PROXIMITY_PRESENCE_CHAR_UUID: &str = "8c4b6a10-3e2d-4f81-9a55-1c0de5000002";

pub const PROXIMITY_PROOF_VERSION: u8 = 0x01;
pub const PROXIMITY_NONCE_LEN: usize = 16;
pub const PROXIMITY_TIMESTAMP_LEN: usize = 8;
pub const PROXIMITY_HMAC_LEN: usize = 32;
pub const PROXIMITY_SECRET_LEN: usize = 32;
pub const PROXIMITY_CHALLENGE_LEN: usize = 25; // 1 + 16 + 8
pub const PROXIMITY_PROOF_SIGNED_LEN: usize = 26; // 1 + 1 + 16 + 8
pub const PROXIMITY_PROOF_LEN: usize = 58; // 26 + 32
pub const PROXIMITY_PROOF_MAX_SKEW_MS: u64 = 30_000;

pub const UNLOCK_BLOCKED_PHONE_LOCKED: &str = "unlock_blocked_phone_locked";
pub const UNLOCK_BLOCKED_PROOF_FAILED: &str = "unlock_blocked_proof_failed";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProofError {
    InvalidLength,
    InvalidVersion,
    InvalidState,
    InvalidHmac,
    NonceMismatch,
    TimestampSkew,
    PhoneLocked,
    InvalidSecret,
}

impl std::fmt::Display for ProofError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidLength => f.write_str("invalid_length"),
            Self::InvalidVersion => f.write_str("invalid_version"),
            Self::InvalidState => f.write_str("invalid_state"),
            Self::InvalidHmac => f.write_str("invalid_hmac"),
            Self::NonceMismatch => f.write_str("nonce_mismatch"),
            Self::TimestampSkew => f.write_str("timestamp_skew"),
            Self::PhoneLocked => f.write_str("phone_locked"),
            Self::InvalidSecret => f.write_str("invalid_secret"),
        }
    }
}

impl std::error::Error for ProofError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnlockProofOutcome {
    Unlocked,
    PhoneLocked,
    ProofFailed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnlockGateResult {
    Allowed,
    BlockedPhoneLocked,
    BlockedProofFailed(String),
}

/// Generate a fresh 16-byte cryptographic nonce.
pub fn generate_nonce() -> Result<[u8; PROXIMITY_NONCE_LEN], String> {
    let rng = SystemRandom::new();
    let mut nonce = [0u8; PROXIMITY_NONCE_LEN];
    rng.fill(&mut nonce)
        .map_err(|_| "failed to generate cryptographic nonce".to_string())?;
    Ok(nonce)
}

/// Current UNIX epoch timestamp in milliseconds.
pub fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Strictly decode an unpadded canonical base64url 32-byte pairing secret.
pub fn parse_secret_base64url(raw: &str) -> Result<[u8; PROXIMITY_SECRET_LEN], ProofError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('=') {
        return Err(ProofError::InvalidSecret);
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(trimmed.as_bytes())
        .map_err(|_| ProofError::InvalidSecret)?;
    if decoded.len() != PROXIMITY_SECRET_LEN {
        return Err(ProofError::InvalidSecret);
    }
    if URL_SAFE_NO_PAD.encode(&decoded) != trimmed {
        return Err(ProofError::InvalidSecret);
    }
    let mut out = [0u8; PROXIMITY_SECRET_LEN];
    out.copy_from_slice(&decoded);
    Ok(out)
}

/// Build the 25-byte challenge sent from PC to Phone.
pub fn build_challenge(
    nonce: &[u8; PROXIMITY_NONCE_LEN],
    timestamp_ms: u64,
) -> [u8; PROXIMITY_CHALLENGE_LEN] {
    let mut out = [0u8; PROXIMITY_CHALLENGE_LEN];
    out[0] = PROXIMITY_PROOF_VERSION;
    out[1..1 + PROXIMITY_NONCE_LEN].copy_from_slice(nonce);
    out[1 + PROXIMITY_NONCE_LEN..].copy_from_slice(&timestamp_ms.to_be_bytes());
    out
}

/// Build the 26-byte HMAC-SHA256 input signed by the phone.
pub fn build_proof_signed_payload(
    unlocked: bool,
    nonce: &[u8; PROXIMITY_NONCE_LEN],
    timestamp_ms: u64,
) -> [u8; PROXIMITY_PROOF_SIGNED_LEN] {
    let mut out = [0u8; PROXIMITY_PROOF_SIGNED_LEN];
    out[0] = PROXIMITY_PROOF_VERSION;
    out[1] = if unlocked { 0x01 } else { 0x00 };
    out[2..2 + PROXIMITY_NONCE_LEN].copy_from_slice(nonce);
    out[2 + PROXIMITY_NONCE_LEN..].copy_from_slice(&timestamp_ms.to_be_bytes());
    out
}

/// Sign a 58-byte proof (used in cross-language tests and verification tooling).
pub fn sign_proof(
    secret: &[u8; PROXIMITY_SECRET_LEN],
    unlocked: bool,
    nonce: &[u8; PROXIMITY_NONCE_LEN],
    timestamp_ms: u64,
) -> [u8; PROXIMITY_PROOF_LEN] {
    let payload = build_proof_signed_payload(unlocked, nonce, timestamp_ms);
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let tag = hmac::sign(&key, &payload);
    let mut out = [0u8; PROXIMITY_PROOF_LEN];
    out[..PROXIMITY_PROOF_SIGNED_LEN].copy_from_slice(&payload);
    out[PROXIMITY_PROOF_SIGNED_LEN..].copy_from_slice(tag.as_ref());
    out
}

/// Verify a 58-byte proof against `secret`, `expected_nonce`, and `now_ms`.
///
/// Order of checks avoids leaking lock state on forged packets:
/// length -> version -> state byte domain -> constant-time HMAC -> nonce -> skew -> unlocked bit.
pub fn verify_proof(
    secret: &[u8; PROXIMITY_SECRET_LEN],
    proof: &[u8],
    expected_nonce: &[u8; PROXIMITY_NONCE_LEN],
    now_ms: u64,
    max_skew_ms: u64,
) -> Result<u64, ProofError> {
    if proof.len() != PROXIMITY_PROOF_LEN {
        return Err(ProofError::InvalidLength);
    }
    if proof[0] != PROXIMITY_PROOF_VERSION {
        return Err(ProofError::InvalidVersion);
    }
    let state = proof[1];
    if state != 0x00 && state != 0x01 {
        return Err(ProofError::InvalidState);
    }
    let signed_payload = &proof[..PROXIMITY_PROOF_SIGNED_LEN];
    let tag = &proof[PROXIMITY_PROOF_SIGNED_LEN..];
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    hmac::verify(&key, signed_payload, tag).map_err(|_| ProofError::InvalidHmac)?;

    let nonce = &proof[2..2 + PROXIMITY_NONCE_LEN];
    if nonce != expected_nonce {
        return Err(ProofError::NonceMismatch);
    }

    let mut ts_bytes = [0u8; 8];
    ts_bytes.copy_from_slice(&proof[2 + PROXIMITY_NONCE_LEN..PROXIMITY_PROOF_SIGNED_LEN]);
    let timestamp_ms = u64::from_be_bytes(ts_bytes);
    if now_ms.abs_diff(timestamp_ms) > max_skew_ms {
        return Err(ProofError::TimestampSkew);
    }

    if state != 0x01 {
        return Err(ProofError::PhoneLocked);
    }
    Ok(timestamp_ms)
}

/// Parse Android `dumpsys window` and `dumpsys trust` output into a strict lock state.
///
/// Returns:
/// - `Some(false)` when ANY authoritative locked indicator is true
/// - `Some(true)` only when at least one explicit unlocked indicator is true and zero locked indicators are true
/// - `None` when output is missing or ambiguous (caller must fail closed or fall back to BLE)
pub fn parse_android_lock_state(dumpsys_window: &str, dumpsys_trust: &str) -> Option<bool> {
    let mut saw_locked = false;
    let mut saw_unlocked = false;

    for raw_line in dumpsys_window.lines().chain(dumpsys_trust.lines()) {
        let line = raw_line.trim();
        for key in [
            "mShowingLockscreen=",
            "isStatusBarKeyguard=",
            "mDreamingLockscreen=",
            "showing=",
            "deviceLocked=",
            "isDeviceLocked=",
        ] {
            let mut rest = line;
            while let Some(idx) = rest.find(key) {
                let after = &rest[idx + key.len()..];
                let token = after
                    .split(|c: char| !c.is_ascii_alphanumeric())
                    .next()
                    .unwrap_or("");
                if token.eq_ignore_ascii_case("true") || token == "1" {
                    saw_locked = true;
                } else if token.eq_ignore_ascii_case("false") || token == "0" {
                    saw_unlocked = true;
                }
                rest = after;
            }
        }
    }

    if saw_locked {
        Some(false)
    } else if saw_unlocked {
        Some(true)
    } else {
        None
    }
}

/// Abstraction for USB lock-state verification (Android ADB / iOS idevice).
pub trait UsbUnlockVerifier: Send + Sync {
    fn check_phone_unlocked<'a>(
        &'a self,
        phone: &'a PhoneDeviceInfo,
        timeout: Duration,
    ) -> BoxFuture<'a, Option<bool>>;
}

/// Abstraction for offline BLE GATT challenge-response verification.
pub trait BleUnlockProofVerifier: Send + Sync {
    fn verify_unlocked<'a>(
        &'a self,
        secret: &'a [u8; PROXIMITY_SECRET_LEN],
        timeout: Duration,
    ) -> BoxFuture<'a, UnlockProofOutcome>;
}

/// Default USB verifier using `adb -s <serial> shell dumpsys window/trust` on Android.
/// iOS lockdownd does not reliably expose live passcode screen-lock state over USB,
/// so iOS returns `None` here and falls through to the on-device BLE GATT proof.
pub struct DefaultUsbUnlockVerifier {
    adb_bin: String,
}

impl Default for DefaultUsbUnlockVerifier {
    fn default() -> Self {
        Self {
            adb_bin: "adb".to_string(),
        }
    }
}

impl DefaultUsbUnlockVerifier {
    pub fn new(adb_bin: impl Into<String>) -> Self {
        Self {
            adb_bin: adb_bin.into(),
        }
    }

    async fn run_adb(&self, serial: &str, args: &[&str], timeout: Duration) -> Option<String> {
        let mut full_args = Vec::with_capacity(args.len() + 2);
        full_args.push("-s");
        full_args.push(serial);
        full_args.extend_from_slice(args);
        let out = tokio::time::timeout(
            timeout,
            tokio::process::Command::new(&self.adb_bin)
                .args(&full_args)
                .kill_on_drop(true)
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if !out.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }
}

impl UsbUnlockVerifier for DefaultUsbUnlockVerifier {
    fn check_phone_unlocked<'a>(
        &'a self,
        phone: &'a PhoneDeviceInfo,
        timeout: Duration,
    ) -> BoxFuture<'a, Option<bool>> {
        Box::pin(async move {
            match phone.platform {
                PhonePlatform::Android => {
                    let per_cmd = timeout.max(Duration::from_millis(500));
                    let window_out = self
                        .run_adb(&phone.id, &["shell", "dumpsys", "window"], per_cmd)
                        .await
                        .unwrap_or_default();
                    let trust_out = self
                        .run_adb(&phone.id, &["shell", "dumpsys", "trust"], per_cmd)
                        .await
                        .unwrap_or_default();
                    parse_android_lock_state(&window_out, &trust_out)
                }
                PhonePlatform::Ios => {
                    // On iOS, `isProtectedDataAvailable` on the device itself (via BLE GATT
                    // ProximityPresencePlugin) is authoritative; return None to fall through.
                    None
                }
            }
        })
    }
}

fn find_matching_usb_phone<'a>(
    cfg: &BluetoothProximityConfig,
    bt_devices: &[PairedBluetoothDevice],
    phone_devices: &'a [PhoneDeviceInfo],
) -> Option<&'a PhoneDeviceInfo> {
    if cfg.unlock_device_ids.is_empty() {
        return None;
    }
    let unlock_ids: HashSet<String> = cfg
        .unlock_device_ids
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let unlock_names: HashSet<String> = bt_devices
        .iter()
        .filter(|d| unlock_ids.contains(&d.id.trim().to_ascii_lowercase()))
        .map(|d| d.name.trim().to_ascii_lowercase())
        .filter(|n| !n.is_empty())
        .collect();

    phone_devices.iter().find(|p| {
        if !p.connected {
            return false;
        }
        let pid = p.id.trim().to_ascii_lowercase();
        let pname = p.name.trim().to_ascii_lowercase();
        unlock_ids.contains(&pid) || (!pname.is_empty() && unlock_names.contains(&pname))
    })
}

/// Evaluate the `requireDeviceUnlocked` security gate before triggering PC unlock.
pub async fn verify_device_unlocked(
    cfg: &BluetoothProximityConfig,
    bt_devices: &[PairedBluetoothDevice],
    phone_devices: &[PhoneDeviceInfo],
    unlock_proof_secret: Option<&[u8; PROXIMITY_SECRET_LEN]>,
    usb_verifier: &dyn UsbUnlockVerifier,
    ble_verifier: &dyn BleUnlockProofVerifier,
) -> UnlockGateResult {
    verify_device_unlocked_for_source(
        cfg,
        bt_devices,
        phone_devices,
        unlock_proof_secret,
        usb_verifier,
        ble_verifier,
        None,
        true,
    )
    .await
}

/// Source-scoped unlock gate:
/// - When triggered by the BLE companion (`allow_usb_fast_path == false`), ALWAYS
///   verify the BLE companion's own fresh cryptographic proof (never bypass via an
///   unrelated unlocked USB phone plugged into the PC).
/// - When triggered by a specific Classic device (`triggering_bt_id == Some(id)`),
///   only accept a USB phone matching that specific triggering device.
#[allow(clippy::too_many_arguments)]
pub async fn verify_device_unlocked_for_source(
    cfg: &BluetoothProximityConfig,
    bt_devices: &[PairedBluetoothDevice],
    phone_devices: &[PhoneDeviceInfo],
    unlock_proof_secret: Option<&[u8; PROXIMITY_SECRET_LEN]>,
    usb_verifier: &dyn UsbUnlockVerifier,
    ble_verifier: &dyn BleUnlockProofVerifier,
    triggering_bt_id: Option<&str>,
    allow_usb_fast_path: bool,
) -> UnlockGateResult {
    if !cfg.require_device_unlocked {
        return UnlockGateResult::Allowed;
    }
    let timeout = Duration::from_millis(cfg.device_unlock_proof_timeout_ms.clamp(1_000, 10_000));

    // 1) USB fast path only when allowed and matching the triggering unlock device.
    if allow_usb_fast_path {
        let scoped_cfg;
        let match_cfg = if let Some(bt_id) = triggering_bt_id {
            scoped_cfg = BluetoothProximityConfig {
                unlock_device_ids: vec![bt_id.to_string()],
                ..cfg.clone()
            };
            &scoped_cfg
        } else {
            cfg
        };
        if let Some(phone) = find_matching_usb_phone(match_cfg, bt_devices, phone_devices) {
            match usb_verifier.check_phone_unlocked(phone, timeout).await {
                Some(true) => return UnlockGateResult::Allowed,
                Some(false) => return UnlockGateResult::BlockedPhoneLocked,
                None => {
                    // Inconclusive USB probe (e.g. iOS): fall through to BLE proof.
                }
            }
        }
    }

    // 2) Offline BLE GATT challenge-response path.
    let Some(secret) = unlock_proof_secret else {
        return UnlockGateResult::BlockedProofFailed("unlock_proof_secret_missing".to_string());
    };
    match ble_verifier.verify_unlocked(secret, timeout).await {
        UnlockProofOutcome::Unlocked => UnlockGateResult::Allowed,
        UnlockProofOutcome::PhoneLocked => UnlockGateResult::BlockedPhoneLocked,
        UnlockProofOutcome::ProofFailed(reason) => UnlockGateResult::BlockedProofFailed(reason),
    }
}
