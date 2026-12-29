use crate::computer_use::ComputerUseManager;
#[allow(deprecated)]
use ring::constant_time::verify_slices_are_equal;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

pub const LOCAL_PROXIMITY_UNLOCK_FILE: &str = "local-proximity-unlock.json";
pub const LOCAL_PROXIMITY_UNLOCK_GRANT_FILE: &str = "local-proximity-unlock-grant.json";
pub const LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION: u32 = 1;
pub const LOCAL_PROXIMITY_UNLOCK_GRANT_TTL_MS: u64 = 60_000;
pub const LOCAL_PROXIMITY_UNLOCK_COOLDOWN_MS: u64 = 1_500;
pub const LOCAL_PROXIMITY_UNLOCK_TIMEOUT_MS: u64 = 30_000;
pub const LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS: u64 = 5_000;
pub const LOCAL_PROXIMITY_UNLOCK_REFRESH_INTERVAL_MS: u64 = 15_000;
const MAX_CONFIG_BYTES: u64 = 4096;

pub type RemoteControlActiveProbe =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProximityUnlockState {
    pub supported: bool,
    pub enabled: bool,
    pub auto_unlock_configured: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProximityUnlockEnableResult {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProximityUnlockGrantResult {
    pub grant: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProximityUnlockTriggerResult {
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedProximityUnlockConfig {
    version: u32,
    enabled: bool,
    token_hash_sha256: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEnableGrant {
    version: u32,
    grant_hash_sha256: String,
    expires_at_ms: u64,
}

pub fn is_platform_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

pub fn sanitize_proximity_unlock_error(err: &str) -> &'static str {
    let trimmed = err.trim();
    if trimmed == "unsupported_platform" {
        "unsupported_platform"
    } else if trimmed == "unsupported_in_edge_build" {
        "unsupported_in_edge_build"
    } else if trimmed == "screen_locked" {
        "screen_locked"
    } else if trimmed == "remote_control_locked" {
        "remote_control_locked"
    } else if trimmed == "proximity_unlock_disabled" {
        "proximity_unlock_disabled"
    } else if trimmed == "proximity_authorization_required" {
        "proximity_authorization_required"
    } else if trimmed == "invalid_proximity_token" {
        "invalid_proximity_token"
    } else if trimmed == "proximity_unlock_cooldown" {
        "proximity_unlock_cooldown"
    } else if trimmed == "proximity_config_untrusted" {
        "proximity_config_untrusted"
    } else if trimmed == "proximity_config_corrupt" {
        "proximity_config_corrupt"
    } else if trimmed == "auto_unlock_not_configured"
        || trimmed.starts_with("auto_unlock_not_configured:")
    {
        "auto_unlock_not_configured"
    } else if trimmed == "unlock_rate_limited" || trimmed == "unlock_locked_out" {
        "unlock_locked_out"
    } else if trimmed == "auto_unlock_session_inactive" {
        "auto_unlock_session_inactive"
    } else if trimmed == "auto_unlock_accessibility_unavailable" {
        "auto_unlock_accessibility_unavailable"
    } else if trimmed == "unlock_timeout" {
        "unlock_timeout"
    } else if trimmed == "unlock_worker_unsupported"
        || trimmed.starts_with("unlock_worker_unsupported:")
    {
        "unlock_worker_unsupported"
    } else if trimmed == "authority_revoked" {
        "authority_revoked"
    } else if trimmed == "unlock_state_dir_unavailable" {
        "unlock_state_dir_unavailable"
    } else {
        "unlock_failed"
    }
}

pub fn proximity_unlock_error_http_status(code: &str) -> u16 {
    match code {
        "remote_control_locked"
        | "screen_locked"
        | "proximity_config_untrusted"
        | "proximity_config_corrupt" => 409,
        "proximity_unlock_disabled"
        | "proximity_authorization_required"
        | "invalid_proximity_token" => 403,
        "proximity_unlock_cooldown" | "unlock_locked_out" => 429,
        "auto_unlock_not_configured"
        | "auto_unlock_session_inactive"
        | "auto_unlock_accessibility_unavailable" => 412,
        "unsupported_platform" | "unsupported_in_edge_build" | "unlock_worker_unsupported" => 501,
        "unlock_timeout" => 504,
        _ => 500,
    }
}

/// Evaluates whether a Windows Security Descriptor satisfies the proximity unlock
/// trusted-state contract (protected non-inherited DACL, owner in `{SYSTEM, Administrators}`,
/// zero deny ACEs, zero unexpected principals, privileged FullControl + `OI|CI` for directories).
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn evaluate_windows_state_acl(
    owner_sid: Option<&str>,
    dacl_present: bool,
    dacl_protected: bool,
    aces: &[crate::windows_file_transfer::WindowsAclAce],
    is_directory: bool,
) -> Result<(), &'static str> {
    crate::windows_file_transfer::evaluate_windows_acl_report(
        owner_sid,
        dacl_present,
        dacl_protected,
        aces,
        None,
        is_directory,
    )
}

/// Mint a single-use, short-lived authorization grant allowing the desktop user's
/// trusted elevated/owner settings action to enable or rotate proximity unlock.
pub fn mint_enable_grant(state_dir: &Path) -> Result<LocalProximityUnlockGrantResult, String> {
    if !is_platform_supported() {
        return Err("unsupported_platform".to_string());
    }
    mint_enable_grant_with_elevation(
        state_dir,
        crate::install_report::is_process_elevated(),
        LOCAL_PROXIMITY_UNLOCK_GRANT_TTL_MS,
    )
}

pub(crate) fn mint_enable_grant_with_elevation(
    state_dir: &Path,
    caller_elevated: bool,
    ttl_ms: u64,
) -> Result<LocalProximityUnlockGrantResult, String> {
    if !caller_elevated {
        return Err("proximity_authorization_required".to_string());
    }
    mint_enable_grant_unchecked_platform(state_dir, ttl_ms)
}

fn mint_enable_grant_unchecked_platform(
    state_dir: &Path,
    ttl_ms: u64,
) -> Result<LocalProximityUnlockGrantResult, String> {
    let grant = generate_bearer_token()?;
    let expires_at_ms = now_unix_ms().saturating_add(ttl_ms);
    let record = PersistedEnableGrant {
        version: LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION,
        grant_hash_sha256: hex::encode(sha256_bytes(&grant)),
        expires_at_ms,
    };
    write_grant_atomic(state_dir, &record)?;
    Ok(LocalProximityUnlockGrantResult {
        grant,
        expires_at_ms,
    })
}

pub struct LocalProximityUnlockService {
    state_dir: PathBuf,
    computer_use: Arc<ComputerUseManager>,
    config_mutex: Arc<Mutex<()>>,
    cooldown: Arc<Mutex<Option<Instant>>>,
    cooldown_duration: Duration,
    generation: Arc<AtomicU64>,
    revocation_tx: watch::Sender<u64>,
    cached_auto_unlock_configured: Arc<AtomicBool>,
    refresh_in_flight: Arc<AtomicBool>,
    last_refresh_at: Arc<std::sync::Mutex<Option<Instant>>>,
    remote_control_probe: Option<RemoteControlActiveProbe>,
    remote_desktop_bridge: Option<Arc<dyn crate::extension::RemoteDesktopBridge>>,
    #[cfg(test)]
    support_override: Option<bool>,
}

impl LocalProximityUnlockService {
    pub fn new(state_dir: PathBuf, computer_use: Arc<ComputerUseManager>) -> Self {
        let (revocation_tx, _rx) = watch::channel(0u64);
        Self {
            state_dir,
            computer_use,
            config_mutex: Arc::new(Mutex::new(())),
            cooldown: Arc::new(Mutex::new(None)),
            cooldown_duration: Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_COOLDOWN_MS),
            generation: Arc::new(AtomicU64::new(0)),
            revocation_tx,
            cached_auto_unlock_configured: Arc::new(AtomicBool::new(false)),
            refresh_in_flight: Arc::new(AtomicBool::new(false)),
            last_refresh_at: Arc::new(std::sync::Mutex::new(None)),
            remote_control_probe: None,
            remote_desktop_bridge: None,
            #[cfg(test)]
            support_override: None,
        }
    }

    pub fn with_remote_control_probe(mut self, probe: RemoteControlActiveProbe) -> Self {
        self.remote_control_probe = Some(probe);
        self
    }

    pub fn with_remote_desktop_bridge(
        mut self,
        bridge: Arc<dyn crate::extension::RemoteDesktopBridge>,
    ) -> Self {
        self.remote_desktop_bridge = Some(bridge);
        self
    }

    #[cfg(test)]
    pub(crate) fn with_support_override(mut self, supported: bool) -> Self {
        self.support_override = Some(supported);
        self
    }

    #[cfg(test)]
    pub(crate) fn with_cooldown(mut self, cooldown: Duration) -> Self {
        self.cooldown_duration = cooldown;
        self
    }

    #[cfg(test)]
    pub(crate) fn mint_test_enable_grant(&self, ttl_ms: u64) -> Result<LocalProximityUnlockGrantResult, String> {
        mint_enable_grant_unchecked_platform(&self.state_dir, ttl_ms)
    }

    fn is_supported(&self) -> bool {
        #[cfg(test)]
        if let Some(supported) = self.support_override {
            return supported;
        }
        is_platform_supported()
    }

    async fn is_remote_control_active(&self) -> bool {
        match &self.remote_control_probe {
            Some(probe) => probe().await,
            None => false,
        }
    }

    fn notify_revocation(&self) {
        let next = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let _ = self.revocation_tx.send(next);
    }

    /// Non-blocking snapshot safe for frequent `GET /api/state` polling.
    /// Never waits on `ComputerUseManager::unlock_mutex` or external unlock workers;
    /// triggers a single-flight, rate-limited background refresh when stale.
    pub fn snapshot(&self) -> LocalProximityUnlockState {
        if !self.is_supported() {
            return LocalProximityUnlockState {
                supported: false,
                enabled: false,
                auto_unlock_configured: false,
            };
        }
        let enabled = matches!(read_config(&self.state_dir), Ok(Some(cfg)) if cfg.enabled);
        self.spawn_background_refresh_if_stale();
        LocalProximityUnlockState {
            supported: true,
            enabled,
            auto_unlock_configured: self.cached_auto_unlock_configured.load(Ordering::Acquire),
        }
    }

    fn spawn_background_refresh_if_stale(&self) {
        let min_interval = Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_REFRESH_INTERVAL_MS);
        let now = Instant::now();
        {
            let Ok(guard) = self.last_refresh_at.lock() else {
                return;
            };
            if let Some(prev) = *guard {
                if now.saturating_duration_since(prev) < min_interval {
                    return;
                }
            }
        }
        if self
            .refresh_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        if let Ok(mut guard) = self.last_refresh_at.lock() {
            *guard = Some(now);
        }
        let computer_use = Arc::clone(&self.computer_use);
        let cached = Arc::clone(&self.cached_auto_unlock_configured);
        let in_flight = Arc::clone(&self.refresh_in_flight);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                struct ResetFlag(Arc<AtomicBool>);
                impl Drop for ResetFlag {
                    fn drop(&mut self) {
                        self.0.store(false, Ordering::Release);
                    }
                }
                let _reset = ResetFlag(in_flight);
                let deadline =
                    Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS);
                if let Ok(configured) = computer_use.probe_auto_unlock_configured(deadline).await {
                    cached.store(configured, Ordering::Release);
                }
            });
        } else {
            self.refresh_in_flight.store(false, Ordering::Release);
        }
    }

    pub async fn state(&self) -> LocalProximityUnlockState {
        if !self.is_supported() {
            return LocalProximityUnlockState {
                supported: false,
                enabled: false,
                auto_unlock_configured: false,
            };
        }
        let enabled = matches!(read_config(&self.state_dir), Ok(Some(cfg)) if cfg.enabled);
        let probe_deadline =
            Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS);
        let configured = self
            .computer_use
            .probe_auto_unlock_configured(probe_deadline)
            .await
            .unwrap_or(false);
        self.cached_auto_unlock_configured
            .store(configured, Ordering::Release);
        if let Ok(mut guard) = self.last_refresh_at.lock() {
            *guard = Some(Instant::now());
        }
        LocalProximityUnlockState {
            supported: true,
            enabled,
            auto_unlock_configured: configured,
        }
    }

    pub async fn set_enabled(
        &self,
        enabled: bool,
        authorization_grant: Option<&str>,
    ) -> Result<LocalProximityUnlockEnableResult, String> {
        if !self.is_supported() {
            return Err("unsupported_platform".to_string());
        }
        if self.is_remote_control_active().await {
            return Err("remote_control_locked".to_string());
        }

        // Strict read-before-write validation on BOTH enable and disable paths so
        // corrupt or untrusted-permission configs are never overwritten.
        let _ = read_config(&self.state_dir)?;

        if !enabled {
            // Wake & cancel any in-flight unlock or enable commit probe immediately.
            self.notify_revocation();
            let _cfg_guard = self.config_mutex.lock().await;
            if self.is_remote_control_active().await {
                return Err("remote_control_locked".to_string());
            }
            let _ = read_config(&self.state_dir)?;
            let cfg = PersistedProximityUnlockConfig {
                version: LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION,
                enabled: false,
                token_hash_sha256: String::new(),
                updated_at_ms: now_unix_ms(),
            };
            write_config_atomic(&self.state_dir, &cfg)?;
            self.notify_revocation();
            return Ok(LocalProximityUnlockEnableResult {
                enabled: false,
                token: None,
            });
        }

        // Issuing or rotating a proximity unlock bearer token requires a single-use,
        // short-lived authorization grant created by the desktop user's trusted elevated flow.
        let expected_gen = self.generation.load(Ordering::Acquire);
        verify_enable_grant(&self.state_dir, authorization_grant)?;

        let probe_deadline =
            Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS);
        let initial_cancel_rx = self.revocation_tx.subscribe();
        match self
            .computer_use
            .probe_screen_locked_with_cancel(probe_deadline, initial_cancel_rx)
            .await
        {
            Ok(false) => {}
            Ok(true) => return Err("screen_locked".to_string()),
            Err(err) => return Err(sanitize_proximity_unlock_error(&err).to_string()),
        }

        // Serialize commit phase so concurrent disable/enable cannot interleave or resurrect
        // a disabled config, and re-check live remote control, generation, config, grant,
        // AND final screen-lock state immediately before consuming the grant and writing config.
        let _cfg_guard = self.config_mutex.lock().await;
        if self.is_remote_control_active().await {
            return Err("remote_control_locked".to_string());
        }
        if self.generation.load(Ordering::Acquire) != expected_gen {
            return Err("authority_revoked".to_string());
        }
        let _ = read_config(&self.state_dir)?;
        verify_enable_grant(&self.state_dir, authorization_grant)?;

        let commit_probe_deadline =
            Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS);
        let commit_cancel_rx = self.revocation_tx.subscribe();
        match self
            .computer_use
            .probe_screen_locked_with_cancel(commit_probe_deadline, commit_cancel_rx)
            .await
        {
            Ok(false) => {}
            Ok(true) => return Err("screen_locked".to_string()),
            Err(err) => return Err(sanitize_proximity_unlock_error(&err).to_string()),
        }

        // Final commit: execute generation check, synchronous desktop lock-state check,
        // config integrity check, single-use grant consumption, token generation, atomic
        // persist, and revocation notification synchronously inside RemoteDesktopBridge's
        // idle admission fence so BOTH invariants (unlocked AND zero active remote control)
        // hold simultaneously with zero await gap at commit time.
        let state_dir = self.state_dir.clone();
        let grant_owned = authorization_grant.map(str::to_string);
        let gen_arc = Arc::clone(&self.generation);
        let rev_tx = self.revocation_tx.clone();
        let computer_use_for_commit = Arc::clone(&self.computer_use);
        let minted_token = Arc::new(std::sync::Mutex::new(None::<String>));
        let minted_token_out = Arc::clone(&minted_token);

        let commit_action = move || -> Result<(), crate::extension::TryRunIdleError> {
            let map_err = crate::extension::TryRunIdleError::ActionFailed;
            if gen_arc.load(Ordering::Acquire) != expected_gen {
                return Err(map_err("authority_revoked".to_string()));
            }
            match computer_use_for_commit.probe_screen_locked_sync() {
                Ok(Some(false)) => {}
                Ok(Some(true)) => return Err(map_err("screen_locked".to_string())),
                Ok(None) => {
                    // Only non-interactive macOS root LaunchDaemon session 0 cannot inspect
                    // Aqua's CGSession dictionary synchronously (already probed above).
                    if !(cfg!(target_os = "macos") && crate::config::is_effective_root()) {
                        return Err(map_err("auto_unlock_session_inactive".to_string()));
                    }
                }
                Err(err) => return Err(map_err(sanitize_proximity_unlock_error(&err).to_string())),
            }
            read_config(&state_dir).map_err(map_err)?;
            verify_and_consume_enable_grant(&state_dir, grant_owned.as_deref()).map_err(map_err)?;
            let token = generate_bearer_token().map_err(map_err)?;
            let token_hash_sha256 = hex::encode(sha256_bytes(&token));
            let cfg = PersistedProximityUnlockConfig {
                version: LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION,
                enabled: true,
                token_hash_sha256,
                updated_at_ms: now_unix_ms(),
            };
            write_config_atomic(&state_dir, &cfg).map_err(map_err)?;
            let next = gen_arc.fetch_add(1, Ordering::AcqRel) + 1;
            let _ = rev_tx.send(next);
            if let Ok(mut slot) = minted_token_out.lock() {
                *slot = Some(token);
            }
            Ok(())
        };

        if let Some(ref bridge) = self.remote_desktop_bridge {
            match bridge.try_run_when_idle_sync(Box::new(commit_action)).await {
                Ok(()) => {}
                Err(crate::extension::TryRunIdleError::ActiveSession) => {
                    return Err("remote_control_locked".to_string());
                }
                Err(crate::extension::TryRunIdleError::Cancelled) => {
                    return Err("authority_revoked".to_string());
                }
                Err(crate::extension::TryRunIdleError::ActionFailed(msg)) => {
                    return Err(msg);
                }
            }
        } else {
            if self.is_remote_control_active().await {
                return Err("remote_control_locked".to_string());
            }
            match commit_action() {
                Ok(()) => {}
                Err(crate::extension::TryRunIdleError::ActiveSession) => {
                    return Err("remote_control_locked".to_string());
                }
                Err(crate::extension::TryRunIdleError::Cancelled) => {
                    return Err("authority_revoked".to_string());
                }
                Err(crate::extension::TryRunIdleError::ActionFailed(msg)) => {
                    return Err(msg);
                }
            }
        }

        let token = minted_token
            .lock()
            .ok()
            .and_then(|mut s| s.take())
            .ok_or_else(|| "unlock_failed".to_string())?;
        Ok(LocalProximityUnlockEnableResult {
            enabled: true,
            token: Some(token),
        })
    }

    pub async fn trigger_unlock(
        &self,
        token: Option<&str>,
    ) -> Result<LocalProximityUnlockTriggerResult, String> {
        if !self.is_supported() {
            return Err("unsupported_platform".to_string());
        }
        if self.is_remote_control_active().await {
            return Err("remote_control_locked".to_string());
        }

        // Capture generation & subscribe BEFORE initial validation so any disable or
        // rotation occurring while queued on `unlock_mutex` wakes and invalidates this call.
        let expected_gen = self.generation.load(Ordering::Acquire);
        let cancel_rx = self.revocation_tx.subscribe();
        let raw_token = token.unwrap_or("").to_string();
        verify_active_token(&self.state_dir, &raw_token)?;

        let state_dir = self.state_dir.clone();
        let generation = Arc::clone(&self.generation);
        let cooldown = Arc::clone(&self.cooldown);
        let cooldown_duration = self.cooldown_duration;
        let remote_probe = self.remote_control_probe.clone();

        let admit_token = raw_token.clone();
        let admit_state_dir = state_dir.clone();
        let admit_gen = Arc::clone(&generation);
        let admit_remote = remote_probe.clone();
        let admit_hook: crate::computer_use::UnlockPrePerformHook = Arc::new(move || {
            let state_dir = admit_state_dir.clone();
            let token = admit_token.clone();
            let generation = Arc::clone(&admit_gen);
            let cooldown = Arc::clone(&cooldown);
            let remote_probe = admit_remote.clone();
            Box::pin(async move {
                if let Some(ref probe) = remote_probe {
                    if probe().await {
                        return Err("remote_control_locked");
                    }
                }
                if generation.load(Ordering::Acquire) != expected_gen {
                    return Err(classify_revoked_reason(&state_dir, &token));
                }
                verify_active_token_static(&state_dir, &token)?;
                if !cooldown_duration.is_zero() {
                    let mut last = cooldown.lock().await;
                    let now = Instant::now();
                    if let Some(prev) = *last {
                        if now.saturating_duration_since(prev) < cooldown_duration {
                            return Err("proximity_unlock_cooldown");
                        }
                    }
                    *last = Some(now);
                }
                Ok(())
            })
        });

        let pre_perform_token = raw_token.clone();
        let pre_perform_state_dir = state_dir.clone();
        let pre_perform_gen = Arc::clone(&generation);
        let pre_perform_remote = remote_probe;
        let pre_perform_hook: crate::computer_use::UnlockPrePerformHook = Arc::new(move || {
            let state_dir = pre_perform_state_dir.clone();
            let token = pre_perform_token.clone();
            let generation = Arc::clone(&pre_perform_gen);
            let remote_probe = pre_perform_remote.clone();
            Box::pin(async move {
                if let Some(ref probe) = remote_probe {
                    if probe().await {
                        return Err("remote_control_locked");
                    }
                }
                if generation.load(Ordering::Acquire) != expected_gen {
                    return Err(classify_revoked_reason(&state_dir, &token));
                }
                verify_active_token_static(&state_dir, &token)?;
                Ok(())
            })
        });

        let deadline = Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_TIMEOUT_MS);
        let payload = self
            .computer_use
            .run_unlock_screen_with_admission(
                deadline,
                cancel_rx,
                Some(admit_hook),
                Some(pre_perform_hook),
            )
            .await;
        if payload.ok {
            let status = parse_unlock_success_status(&payload.content);
            Ok(LocalProximityUnlockTriggerResult {
                status: status.to_string(),
            })
        } else {
            let raw_err = payload.error.as_deref().unwrap_or("unlock_failed");
            if raw_err == "authority_revoked" {
                return Err(classify_revoked_reason(&self.state_dir, &raw_token).to_string());
            }
            Err(sanitize_proximity_unlock_error(raw_err).to_string())
        }
    }
}

fn classify_revoked_reason(state_dir: &Path, raw_token: &str) -> &'static str {
    match verify_active_token_static(state_dir, raw_token) {
        Ok(()) => "authority_revoked",
        Err(code) => code,
    }
}

fn verify_active_token(state_dir: &Path, raw_token: &str) -> Result<(), String> {
    verify_active_token_static(state_dir, raw_token).map_err(str::to_string)
}

fn verify_active_token_static(state_dir: &Path, raw_token: &str) -> Result<(), &'static str> {
    let Some(cfg) = read_config(state_dir).map_err(sanitize_proximity_unlock_error_owned)? else {
        return Err("proximity_unlock_disabled");
    };
    if !cfg.enabled {
        return Err("proximity_unlock_disabled");
    }
    let expected_hash =
        decode_expected_hash(&cfg.token_hash_sha256).map_err(|_| "proximity_config_corrupt")?;
    if raw_token.is_empty() || raw_token.trim() != raw_token {
        return Err("invalid_proximity_token");
    }
    let actual_hash = sha256_bytes(raw_token);
    #[allow(deprecated)]
    if verify_slices_are_equal(&actual_hash, &expected_hash).is_err() {
        return Err("invalid_proximity_token");
    }
    Ok(())
}

fn sanitize_proximity_unlock_error_owned(err: String) -> &'static str {
    sanitize_proximity_unlock_error(&err)
}

fn parse_unlock_success_status(content: &[serde_json::Value]) -> &'static str {
    for item in content {
        if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(text) {
                if parsed
                    .get("alreadyUnlocked")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    return "already_unlocked";
                }
            }
        }
    }
    "unlocked"
}

/// On Windows, store proximity unlock config & grant in a dedicated protected
/// subdirectory (`<state_dir>\proximity-unlock`) with a `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`
/// DACL so existing `ProgramData\IM.codes\node` installs are never mutated or weakened.
fn protected_storage_dir(state_dir: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        return state_dir.join("proximity-unlock");
    }
    #[cfg(not(target_os = "windows"))]
    {
        state_dir.to_path_buf()
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn config_path(state_dir: &Path) -> PathBuf {
    protected_storage_dir(state_dir).join(LOCAL_PROXIMITY_UNLOCK_FILE)
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn grant_path(state_dir: &Path) -> PathBuf {
    protected_storage_dir(state_dir).join(LOCAL_PROXIMITY_UNLOCK_GRANT_FILE)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn generate_bearer_token() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 32];
    rng.fill(&mut buf)
        .map_err(|_| "unlock_failed".to_string())?;
    Ok(hex::encode(buf))
}

fn sha256_bytes(input: &str) -> [u8; 32] {
    Sha256::digest(input.as_bytes()).into()
}

fn decode_expected_hash(hex_str: &str) -> Result<[u8; 32], String> {
    let bytes = hex::decode(hex_str).map_err(|_| "proximity_config_corrupt".to_string())?;
    if bytes.len() != 32 {
        return Err("proximity_config_corrupt".to_string());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

#[cfg(all(test, target_os = "windows"))]
fn test_relaxed_acl_dirs() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    static DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    DIRS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

#[cfg(all(test, target_os = "windows"))]
pub(crate) fn enable_test_relaxed_acl_for_dir(state_dir: &Path) {
    if let Ok(mut guard) = test_relaxed_acl_dirs().lock() {
        guard.insert(state_dir.to_path_buf());
    }
}

#[cfg(all(test, target_os = "windows"))]
fn is_test_relaxed_acl_state_dir(state_dir: &Path) -> bool {
    test_relaxed_acl_dirs()
        .lock()
        .map(|g| g.contains(state_dir))
        .unwrap_or(false)
}

#[cfg(all(test, target_os = "windows"))]
fn is_test_relaxed_acl_file(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    let Some(state_dir) = parent.parent() else {
        return false;
    };
    parent.file_name().and_then(|n| n.to_str()) == Some("proximity-unlock")
        && is_test_relaxed_acl_state_dir(state_dir)
}

#[cfg(test)]
pub(crate) fn write_test_bytes_atomic(
    state_dir: &Path,
    filename: &str,
    bytes: &[u8],
) -> Result<(), String> {
    use std::io::Write;
    let dir = ensure_protected_storage_dir(state_dir)?;
    let path = dir.join(filename);
    let _ = check_file_not_symlink(&path)?;
    let tmp_path = dir.join(format!(".{}.tmp.{}", filename, Uuid::new_v4().simple()));
    #[cfg(target_os = "windows")]
    let mut file = if is_test_relaxed_acl_state_dir(state_dir) {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|_| "unlock_failed".to_string())?
    } else {
        crate::windows_file_transfer::win32::create_protected_temp_file_win(&tmp_path).map_err(
            |code| {
                if code == "create_failed" {
                    "unlock_failed".to_string()
                } else {
                    "proximity_config_untrusted".to_string()
                }
            },
        )?
    };
    #[cfg(not(target_os = "windows"))]
    let mut file = {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        opts.open(&tmp_path)
            .map_err(|_| "unlock_failed".to_string())?
    };
    if file.write_all(bytes).is_err() || file.sync_all().is_err() {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err("unlock_failed".to_string());
    }
    drop(file);
    std::fs::rename(&tmp_path, &path).map_err(|_| {
        let _ = std::fs::remove_file(&tmp_path);
        "unlock_failed".to_string()
    })
}

fn check_state_dir_trusted(state_dir: &Path) -> Result<(), String> {
    let target = protected_storage_dir(state_dir);
    #[cfg(target_os = "windows")]
    {
        crate::windows_file_transfer::win32::assert_no_reparse_points_from_root_win(&target, false)
            .map_err(|_| "proximity_config_untrusted".to_string())?;
        if !target.exists() {
            return Ok(());
        }
        #[cfg(test)]
        if is_test_relaxed_acl_state_dir(state_dir) {
            return Ok(());
        }
        crate::windows_file_transfer::win32::verify_protected_dir_acl_win(&target)
            .map_err(|_| "proximity_config_untrusted".to_string())?;
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        match std::fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                    return Err("proximity_config_untrusted".to_string());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::{MetadataExt, PermissionsExt};
                    if meta.permissions().mode() & 0o022 != 0 {
                        return Err("proximity_config_untrusted".to_string());
                    }
                    let euid = unsafe { libc::geteuid() };
                    if meta.uid() != euid && meta.uid() != 0 {
                        return Err("proximity_config_untrusted".to_string());
                    }
                }
                Ok(())
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("proximity_config_untrusted".to_string()),
        }
    }
}

fn ensure_protected_storage_dir(state_dir: &Path) -> Result<PathBuf, String> {
    let target = protected_storage_dir(state_dir);
    #[cfg(target_os = "windows")]
    {
        crate::windows_file_transfer::win32::assert_no_reparse_points_from_root_win(
            state_dir, false,
        )
        .map_err(|_| "proximity_config_untrusted".to_string())?;
        if !state_dir.exists() {
            std::fs::create_dir_all(state_dir).map_err(|_| "unlock_failed".to_string())?;
        }
        crate::windows_file_transfer::win32::assert_no_reparse_points_from_root_win(
            state_dir, true,
        )
        .map_err(|_| "proximity_config_untrusted".to_string())?;
        #[cfg(test)]
        if is_test_relaxed_acl_state_dir(state_dir) {
            std::fs::create_dir_all(&target).map_err(|_| "unlock_failed".to_string())?;
            return Ok(target);
        }
        let sddl = crate::windows_file_transfer::build_windows_privileged_only_dir_sddl();
        crate::windows_file_transfer::win32::ensure_secured_directory_win(&target, sddl, None)
            .map_err(|code| {
                if code == "mkdir_failed" {
                    "unlock_failed".to_string()
                } else {
                    "proximity_config_untrusted".to_string()
                }
            })?;
        return Ok(target);
    }
    #[cfg(not(target_os = "windows"))]
    {
        check_state_dir_trusted(state_dir)?;
        if !target.exists() {
            std::fs::create_dir_all(&target).map_err(|_| "unlock_failed".to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o700));
            }
        }
        check_state_dir_trusted(state_dir)?;
        Ok(target)
    }
}

fn check_file_not_symlink(path: &Path) -> Result<Option<std::fs::Metadata>, String> {
    #[cfg(target_os = "windows")]
    {
        crate::windows_file_transfer::win32::verify_file_no_reparse_win(path, false)
            .map_err(|_| "proximity_config_untrusted".to_string())?;
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err("proximity_config_untrusted".to_string());
            }
            Ok(Some(meta))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("proximity_config_untrusted".to_string()),
    }
}

fn read_protected_json_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    #[cfg(target_os = "windows")]
    {
        #[cfg(test)]
        if is_test_relaxed_acl_file(path) {
            let Some(meta) = check_file_not_symlink(path)? else {
                return Ok(None);
            };
            if meta.len() > MAX_CONFIG_BYTES {
                return Err("proximity_config_corrupt".to_string());
            }
            let file = std::fs::OpenOptions::new()
                .read(true)
                .open(path)
                .map_err(|_| "proximity_config_untrusted".to_string())?;
            let mut buf = Vec::new();
            file.take(MAX_CONFIG_BYTES + 1)
                .read_to_end(&mut buf)
                .map_err(|_| "proximity_config_corrupt".to_string())?;
            if buf.len() as u64 > MAX_CONFIG_BYTES {
                return Err("proximity_config_corrupt".to_string());
            }
            return Ok(Some(buf));
        }
        let file = match crate::windows_file_transfer::win32::open_and_verify_protected_file_win(
            path,
        ) {
            Ok(f) => f,
            Err("not_found") => return Ok(None),
            Err(_) => return Err("proximity_config_untrusted".to_string()),
        };
        let meta = file
            .metadata()
            .map_err(|_| "proximity_config_untrusted".to_string())?;
        if meta.len() > MAX_CONFIG_BYTES {
            return Err("proximity_config_corrupt".to_string());
        }
        let mut buf = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|_| "proximity_config_corrupt".to_string())?;
        if buf.len() as u64 > MAX_CONFIG_BYTES {
            return Err("proximity_config_corrupt".to_string());
        }
        return Ok(Some(buf));
    }
    #[cfg(not(target_os = "windows"))]
    {
        let Some(meta) = check_file_not_symlink(path)? else {
            return Ok(None);
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if meta.permissions().mode() & 0o022 != 0 {
                return Err("proximity_config_untrusted".to_string());
            }
            let euid = unsafe { libc::geteuid() };
            if meta.uid() != euid {
                return Err("proximity_config_untrusted".to_string());
            }
        }
        if meta.len() > MAX_CONFIG_BYTES {
            return Err("proximity_config_corrupt".to_string());
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let file = opts
            .open(path)
            .map_err(|_| "proximity_config_untrusted".to_string())?;
        let mut buf = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|_| "proximity_config_corrupt".to_string())?;
        if buf.len() as u64 > MAX_CONFIG_BYTES {
            return Err("proximity_config_corrupt".to_string());
        }
        Ok(Some(buf))
    }
}

fn read_config(state_dir: &Path) -> Result<Option<PersistedProximityUnlockConfig>, String> {
    check_state_dir_trusted(state_dir)?;
    let Some(buf) = read_protected_json_bytes(&config_path(state_dir))? else {
        return Ok(None);
    };
    let cfg: PersistedProximityUnlockConfig =
        serde_json::from_slice(&buf).map_err(|_| "proximity_config_corrupt".to_string())?;
    if cfg.version != LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION {
        return Err("proximity_config_corrupt".to_string());
    }
    if cfg.enabled {
        let _ = decode_expected_hash(&cfg.token_hash_sha256)?;
    }
    Ok(Some(cfg))
}

fn read_grant(state_dir: &Path) -> Result<Option<PersistedEnableGrant>, String> {
    check_state_dir_trusted(state_dir)?;
    let Some(buf) = read_protected_json_bytes(&grant_path(state_dir))? else {
        return Ok(None);
    };
    let grant: PersistedEnableGrant =
        serde_json::from_slice(&buf).map_err(|_| "proximity_authorization_required".to_string())?;
    if grant.version != LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION {
        return Err("proximity_authorization_required".to_string());
    }
    let _ = decode_expected_hash(&grant.grant_hash_sha256)
        .map_err(|_| "proximity_authorization_required".to_string())?;
    Ok(Some(grant))
}

fn verify_enable_grant(state_dir: &Path, provided: Option<&str>) -> Result<(), String> {
    let raw = provided.unwrap_or("");
    if raw.is_empty() || raw.trim() != raw {
        return Err("proximity_authorization_required".to_string());
    }
    let Some(stored) = read_grant(state_dir)? else {
        return Err("proximity_authorization_required".to_string());
    };
    if stored.expires_at_ms <= now_unix_ms() {
        let _ = std::fs::remove_file(grant_path(state_dir));
        return Err("proximity_authorization_required".to_string());
    }
    let expected = decode_expected_hash(&stored.grant_hash_sha256)
        .map_err(|_| "proximity_authorization_required".to_string())?;
    let actual = sha256_bytes(raw);
    #[allow(deprecated)]
    if verify_slices_are_equal(&actual, &expected).is_err() {
        return Err("proximity_authorization_required".to_string());
    }
    Ok(())
}

fn verify_and_consume_enable_grant(state_dir: &Path, provided: Option<&str>) -> Result<(), String> {
    verify_enable_grant(state_dir, provided)?;
    let path = grant_path(state_dir);
    let _ = check_file_not_symlink(&path)?;
    std::fs::remove_file(&path).map_err(|_| "proximity_authorization_required".to_string())?;
    Ok(())
}

fn write_protected_json_atomic<T: Serialize>(
    state_dir: &Path,
    filename: &str,
    value: &T,
) -> Result<(), String> {
    use std::io::Write;
    let dir = ensure_protected_storage_dir(state_dir)?;
    let path = dir.join(filename);
    let _ = check_file_not_symlink(&path)?;

    let bytes = serde_json::to_vec(value).map_err(|_| "unlock_failed".to_string())?;
    let tmp_path = dir.join(format!(".{}.tmp.{}", filename, Uuid::new_v4().simple()));

    #[cfg(target_os = "windows")]
    let mut file = {
        #[cfg(test)]
        let relaxed = is_test_relaxed_acl_state_dir(state_dir);
        #[cfg(not(test))]
        let relaxed = false;
        if relaxed {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|_| "unlock_failed".to_string())?
        } else {
            crate::windows_file_transfer::win32::create_protected_temp_file_win(&tmp_path).map_err(
                |code| {
                    if code == "create_failed" {
                        "unlock_failed".to_string()
                    } else {
                        "proximity_config_untrusted".to_string()
                    }
                },
            )?
        }
    };
    #[cfg(not(target_os = "windows"))]
    let mut file = {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        opts.open(&tmp_path)
            .map_err(|_| "unlock_failed".to_string())?
    };

    if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err("unlock_failed".to_string());
    }
    drop(file);

    if check_file_not_symlink(&path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return Err("proximity_config_untrusted".to_string());
    }
    if std::fs::rename(&tmp_path, &path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return Err("unlock_failed".to_string());
    }
    Ok(())
}

fn write_config_atomic(
    state_dir: &Path,
    cfg: &PersistedProximityUnlockConfig,
) -> Result<(), String> {
    // Only create when absent or replace an already-validated config; never overwrite
    // corrupt or untrusted-permission files.
    let _ = read_config(state_dir)?;
    write_protected_json_atomic(state_dir, LOCAL_PROXIMITY_UNLOCK_FILE, cfg)
}

fn write_grant_atomic(state_dir: &Path, grant: &PersistedEnableGrant) -> Result<(), String> {
    check_state_dir_trusted(state_dir)?;
    let _ = read_grant(state_dir).or_else(|err| {
        if err == "proximity_config_untrusted" {
            return Err(err);
        }
        // An expired/corrupt existing grant may only be replaced if it is a regular,
        // owner-owned, protected file (never a symlink/reparse point or writable by others).
        let _ = read_protected_json_bytes(&grant_path(state_dir))?;
        Ok::<Option<PersistedEnableGrant>, String>(None)
    })?;
    write_protected_json_atomic(state_dir, LOCAL_PROXIMITY_UNLOCK_GRANT_FILE, grant)
}
