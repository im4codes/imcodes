use crate::computer_use::ComputerUseManager;
#[allow(deprecated)]
use ring::constant_time::verify_slices_are_equal;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

pub const LOCAL_PROXIMITY_UNLOCK_FILE: &str = "local-proximity-unlock.json";
pub const LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION: u32 = 1;
pub const LOCAL_PROXIMITY_UNLOCK_COOLDOWN_MS: u64 = 1_500;
pub const LOCAL_PROXIMITY_UNLOCK_TIMEOUT_MS: u64 = 30_000;
pub const LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS: u64 = 5_000;
const MAX_CONFIG_BYTES: u64 = 4096;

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
        "proximity_unlock_disabled" | "invalid_proximity_token" => 403,
        "proximity_unlock_cooldown" | "unlock_locked_out" => 429,
        "auto_unlock_not_configured"
        | "auto_unlock_session_inactive"
        | "auto_unlock_accessibility_unavailable" => 412,
        "unsupported_platform" | "unsupported_in_edge_build" | "unlock_worker_unsupported" => 501,
        "unlock_timeout" => 504,
        _ => 500,
    }
}

pub struct LocalProximityUnlockService {
    state_dir: PathBuf,
    computer_use: Arc<ComputerUseManager>,
    cooldown: Mutex<Option<Instant>>,
    cooldown_duration: Duration,
    #[cfg(test)]
    support_override: Option<bool>,
}

impl LocalProximityUnlockService {
    pub fn new(state_dir: PathBuf, computer_use: Arc<ComputerUseManager>) -> Self {
        Self {
            state_dir,
            computer_use,
            cooldown: Mutex::new(None),
            cooldown_duration: Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_COOLDOWN_MS),
            #[cfg(test)]
            support_override: None,
        }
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

    fn is_supported(&self) -> bool {
        #[cfg(test)]
        if let Some(supported) = self.support_override {
            return supported;
        }
        is_platform_supported()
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
        let auto_unlock_configured = self
            .computer_use
            .probe_auto_unlock_configured(probe_deadline)
            .await
            .unwrap_or(false);
        LocalProximityUnlockState {
            supported: true,
            enabled,
            auto_unlock_configured,
        }
    }

    pub async fn set_enabled(
        &self,
        enabled: bool,
    ) -> Result<LocalProximityUnlockEnableResult, String> {
        if !self.is_supported() {
            return Err("unsupported_platform".to_string());
        }
        if !enabled {
            let cfg = PersistedProximityUnlockConfig {
                version: LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION,
                enabled: false,
                token_hash_sha256: String::new(),
                updated_at_ms: now_unix_ms(),
            };
            write_config_atomic(&self.state_dir, &cfg)?;
            return Ok(LocalProximityUnlockEnableResult {
                enabled: false,
                token: None,
            });
        }

        // Fail closed before mutating config if the state file/dir is symlinked or untrusted.
        ensure_target_writable_not_symlink(&self.state_dir)?;

        let probe_deadline =
            Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_PROBE_TIMEOUT_MS);
        match self.computer_use.probe_screen_locked(probe_deadline).await {
            Ok(false) => {}
            Ok(true) => return Err("screen_locked".to_string()),
            Err(err) => return Err(sanitize_proximity_unlock_error(&err).to_string()),
        }

        let token = generate_bearer_token()?;
        let token_hash_sha256 = hex::encode(sha256_bytes(&token));
        let cfg = PersistedProximityUnlockConfig {
            version: LOCAL_PROXIMITY_UNLOCK_CONFIG_VERSION,
            enabled: true,
            token_hash_sha256,
            updated_at_ms: now_unix_ms(),
        };
        write_config_atomic(&self.state_dir, &cfg)?;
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
        let Some(cfg) = read_config(&self.state_dir)? else {
            return Err("proximity_unlock_disabled".to_string());
        };
        if !cfg.enabled {
            return Err("proximity_unlock_disabled".to_string());
        }
        let expected_hash = decode_expected_hash(&cfg.token_hash_sha256)?;
        let raw_token = token.unwrap_or("");
        if raw_token.is_empty() || raw_token.trim() != raw_token {
            return Err("invalid_proximity_token".to_string());
        }
        let actual_hash = sha256_bytes(raw_token);
        #[allow(deprecated)]
        if verify_slices_are_equal(&actual_hash, &expected_hash).is_err() {
            return Err("invalid_proximity_token".to_string());
        }

        if !self.cooldown_duration.is_zero() {
            let mut last = self.cooldown.lock().await;
            let now = Instant::now();
            if let Some(prev) = *last {
                if now.saturating_duration_since(prev) < self.cooldown_duration {
                    return Err("proximity_unlock_cooldown".to_string());
                }
            }
            *last = Some(now);
        }

        let deadline = Instant::now() + Duration::from_millis(LOCAL_PROXIMITY_UNLOCK_TIMEOUT_MS);
        let (_cancel_tx, cancel_rx) = watch::channel(0u64);
        let payload = self.computer_use.run_unlock_screen(deadline, cancel_rx).await;
        if payload.ok {
            let status = parse_unlock_success_status(&payload.content);
            Ok(LocalProximityUnlockTriggerResult {
                status: status.to_string(),
            })
        } else {
            let raw_err = payload.error.as_deref().unwrap_or("unlock_failed");
            Err(sanitize_proximity_unlock_error(raw_err).to_string())
        }
    }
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

fn config_path(state_dir: &Path) -> PathBuf {
    state_dir.join(LOCAL_PROXIMITY_UNLOCK_FILE)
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

fn check_state_dir_not_symlink(state_dir: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(state_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err("proximity_config_untrusted".to_string());
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("proximity_config_untrusted".to_string()),
    }
}

fn check_file_not_symlink(path: &Path) -> Result<Option<std::fs::Metadata>, String> {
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

fn ensure_target_writable_not_symlink(state_dir: &Path) -> Result<(), String> {
    check_state_dir_not_symlink(state_dir)?;
    let _ = check_file_not_symlink(&config_path(state_dir))?;
    Ok(())
}

fn read_config(state_dir: &Path) -> Result<Option<PersistedProximityUnlockConfig>, String> {
    check_state_dir_not_symlink(state_dir)?;
    let path = config_path(state_dir);
    let Some(meta) = check_file_not_symlink(&path)? else {
        return Ok(None);
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o022 != 0 {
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
        .open(&path)
        .map_err(|_| "proximity_config_untrusted".to_string())?;
    let mut buf = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "proximity_config_corrupt".to_string())?;
    if buf.len() as u64 > MAX_CONFIG_BYTES {
        return Err("proximity_config_corrupt".to_string());
    }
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

fn write_config_atomic(
    state_dir: &Path,
    cfg: &PersistedProximityUnlockConfig,
) -> Result<(), String> {
    use std::io::Write;
    ensure_target_writable_not_symlink(state_dir)?;
    if !state_dir.exists() {
        std::fs::create_dir_all(state_dir).map_err(|_| "unlock_failed".to_string())?;
    }
    check_state_dir_not_symlink(state_dir)?;
    let path = config_path(state_dir);
    let _ = check_file_not_symlink(&path)?;

    let bytes = serde_json::to_vec(cfg).map_err(|_| "unlock_failed".to_string())?;
    let tmp_path = state_dir.join(format!(
        ".{}.tmp.{}",
        LOCAL_PROXIMITY_UNLOCK_FILE,
        Uuid::new_v4().simple()
    ));

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts
        .open(&tmp_path)
        .map_err(|_| "unlock_failed".to_string())?;
    if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err("unlock_failed".to_string());
    }
    drop(file);

    // Re-check destination before atomic rename so a racing symlink cannot be clobbered.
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
