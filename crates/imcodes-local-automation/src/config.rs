//! Canonical configuration schema, strict validation, and atomic persistence.
//!
//! All naming is neutral and general-purpose (custom keyword triggers and
//! custom actions). Config files are written atomically with `0600` permissions
//! on Unix and symlinks are rejected on both load and save.

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use url::Url;

pub const DEFAULT_BT_POLL_INTERVAL_MS: u64 = 2000;
pub const MIN_BT_POLL_INTERVAL_MS: u64 = 1000;
pub const MAX_BT_POLL_INTERVAL_MS: u64 = 15_000;
pub const DEFAULT_BT_LOCK_THRESHOLD_DBM: i32 = -90;
pub const DEFAULT_BT_UNLOCK_THRESHOLD_DBM: i32 = -58;
pub const DEFAULT_BT_CONSECUTIVE_WEAK: u32 = 3;
pub const DEFAULT_BT_CONSECUTIVE_NEAR: u32 = 2;
pub const DEFAULT_BT_COOLDOWN_SECONDS: u64 = 30;
pub const DEFAULT_DEVICE_UNLOCK_PROOF_TIMEOUT_MS: u64 = 4_000;
pub const MIN_DEVICE_UNLOCK_PROOF_TIMEOUT_MS: u64 = 1_000;
pub const MAX_DEVICE_UNLOCK_PROOF_TIMEOUT_MS: u64 = 10_000;

pub const DEFAULT_PHONE_CHECK_INTERVAL_SEC: f64 = 3.0;
pub const MIN_PHONE_CHECK_INTERVAL_SEC: f64 = 0.5;
pub const MAX_PHONE_CHECK_INTERVAL_SEC: f64 = 30.0;
pub const DEFAULT_PHONE_COOLDOWN_SEC: f64 = 3.0;
pub const DEFAULT_SCAN_PERCENT: u8 = 15;
pub const DEFAULT_ACTION_TIMEOUT_SEC: u64 = 10;
pub const MAX_ACTION_TIMEOUT_SEC: u64 = 120;
pub const MAX_REGEX_BYTES: usize = 256;
pub const MAX_REGEX_SIZE_LIMIT: usize = 100_000;
pub const MAX_APP_FILTER_ENTRIES: usize = 64;
pub const MAX_APP_FILTER_ENTRY_CHARS: usize = 128;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalAutomationConfig {
    pub version: u32,
    pub bluetooth: BluetoothProximityConfig,
    pub pc_lock_actions: Vec<AutomationAction>,
    pub pc_unlock_actions: Vec<AutomationAction>,
    pub phone_keyword_rules: Vec<PhoneKeywordRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BluetoothProximityConfig {
    pub enabled: bool,
    pub poll_interval_ms: u64,
    pub lock_device_ids: Vec<String>,
    pub unlock_device_ids: Vec<String>,
    pub lock_mode: BtLockMode,
    pub lock_threshold_dbm: i32,
    pub unlock_threshold_dbm: i32,
    pub trigger_on_signal_lost: bool,
    pub consecutive_weak_count: u32,
    pub consecutive_near_count: u32,
    pub cooldown_seconds: u64,
    pub auto_unlock_enabled: bool,
    pub require_device_unlocked: bool,
    pub keep_awake_while_near: bool,
    pub device_unlock_proof_timeout_ms: u64,
    pub lock_actions: Vec<AutomationAction>,
    pub unlock_actions: Vec<AutomationAction>,
}

impl Default for BluetoothProximityConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            poll_interval_ms: DEFAULT_BT_POLL_INTERVAL_MS,
            lock_device_ids: Vec::new(),
            unlock_device_ids: Vec::new(),
            lock_mode: BtLockMode::Any,
            lock_threshold_dbm: DEFAULT_BT_LOCK_THRESHOLD_DBM,
            unlock_threshold_dbm: DEFAULT_BT_UNLOCK_THRESHOLD_DBM,
            trigger_on_signal_lost: true,
            consecutive_weak_count: DEFAULT_BT_CONSECUTIVE_WEAK,
            consecutive_near_count: DEFAULT_BT_CONSECUTIVE_NEAR,
            cooldown_seconds: DEFAULT_BT_COOLDOWN_SECONDS,
            auto_unlock_enabled: false,
            require_device_unlocked: false,
            keep_awake_while_near: false,
            device_unlock_proof_timeout_ms: DEFAULT_DEVICE_UNLOCK_PROOF_TIMEOUT_MS,
            lock_actions: Vec::new(),
            unlock_actions: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum BtLockMode {
    #[default]
    Any,
    All,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum DetectionMode {
    #[default]
    UiText,
    Ocr,
    UiTextThenOcr,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum MatchMode {
    #[default]
    Any,
    All,
    Regex,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PhonePlatform {
    Ios,
    Android,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScanRegion {
    BottomPercent { percent: u8 },
    TopPercent { percent: u8 },
    Full,
    Rect { x: f32, y: f32, w: f32, h: f32 },
}

impl Default for ScanRegion {
    fn default() -> Self {
        Self::BottomPercent {
            percent: DEFAULT_SCAN_PERCENT,
        }
    }
}

impl ScanRegion {
    /// Convert this region into a normalized `[x, y, w, h]` rectangle in `0.0..=1.0`.
    pub fn to_normalized_rect(&self) -> [f32; 4] {
        match *self {
            Self::BottomPercent { percent } => {
                let h = (percent.clamp(1, 100) as f32) / 100.0;
                [0.0, 1.0 - h, 1.0, h]
            }
            Self::TopPercent { percent } => {
                let h = (percent.clamp(1, 100) as f32) / 100.0;
                [0.0, 0.0, 1.0, h]
            }
            Self::Full => [0.0, 0.0, 1.0, 1.0],
            Self::Rect { x, y, w, h } => [x, y, w, h],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PhoneKeywordRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub device_platform: Option<PhonePlatform>,
    pub device_id: Option<String>,
    pub detection_mode: DetectionMode,
    pub check_interval_sec: f64,
    pub cooldown_sec: f64,
    pub pause_when_pc_locked: bool,
    pub scan_region: ScanRegion,
    pub match_mode: MatchMode,
    pub keywords: Vec<String>,
    pub exclude_keywords: Vec<String>,
    #[serde(default)]
    pub allowed_apps: Vec<String>,
    #[serde(default)]
    pub blocked_apps: Vec<String>,
    pub actions: Vec<AutomationAction>,
}

impl Default for PhoneKeywordRule {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            enabled: true,
            device_platform: None,
            device_id: None,
            detection_mode: DetectionMode::UiText,
            check_interval_sec: DEFAULT_PHONE_CHECK_INTERVAL_SEC,
            cooldown_sec: DEFAULT_PHONE_COOLDOWN_SEC,
            pause_when_pc_locked: true,
            scan_region: ScanRegion::default(),
            match_mode: MatchMode::Any,
            keywords: Vec::new(),
            exclude_keywords: Vec::new(),
            allowed_apps: Vec::new(),
            blocked_apps: Vec::new(),
            actions: Vec::new(),
        }
    }
}

impl PhoneKeywordRule {
    pub fn has_app_filter(&self) -> bool {
        !self.allowed_apps.is_empty() || !self.blocked_apps.is_empty()
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PhoneGestureKind {
    SwipeUp,
    SwipeDown,
    SwipeLeft,
    SwipeRight,
    TapMatched,
    TapXy,
    KeyHome,
    KeyBack,
}

fn default_timeout_sec() -> u64 {
    DEFAULT_ACTION_TIMEOUT_SEC
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum AutomationAction {
    LockPc,
    UnlockPc,
    LockPhone {
        device_platform: PhonePlatform,
        device_id: String,
    },
    PhoneGesture {
        device_platform: PhonePlatform,
        device_id: String,
        gesture: PhoneGestureKind,
        #[serde(default)]
        x: Option<f32>,
        #[serde(default)]
        y: Option<f32>,
    },
    RunCommand {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default = "default_timeout_sec")]
        timeout_sec: u64,
    },
    Webhook {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
        #[serde(default)]
        body_template: String,
        #[serde(default = "default_timeout_sec")]
        timeout_sec: u64,
    },
    NotifySession {
        #[serde(default)]
        session_name: Option<String>,
        #[serde(default)]
        server_id: Option<String>,
        message_template: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Validate a URL for webhook actions: only `https://` or loopback `http://`.
pub fn validate_webhook_url(raw: &str) -> Result<Url, ConfigError> {
    let parsed = Url::parse(raw.trim())
        .map_err(|e| ConfigError(format!("invalid webhook url: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            let is_loopback = host.eq_ignore_ascii_case("localhost")
                || host == "127.0.0.1"
                || host == "::1"
                || host == "[::1]";
            if is_loopback {
                Ok(parsed)
            } else {
                Err(ConfigError(
                    "webhook http url is only allowed for loopback hosts; use https otherwise".into(),
                ))
            }
        }
        other => Err(ConfigError(format!(
            "unsupported webhook url scheme '{other}'; only https or loopback http is allowed"
        ))),
    }
}

/// Compile a bounded regex pattern for keyword rules.
pub fn compile_bounded_regex(pattern: &str) -> Result<regex::Regex, ConfigError> {
    if pattern.is_empty() {
        return Err(ConfigError("regex keyword pattern must not be empty".into()));
    }
    if pattern.len() > MAX_REGEX_BYTES {
        return Err(ConfigError(format!(
            "regex keyword pattern exceeds {MAX_REGEX_BYTES} bytes"
        )));
    }
    RegexBuilder::new(pattern)
        .case_insensitive(true)
        .size_limit(MAX_REGEX_SIZE_LIMIT)
        .dfa_size_limit(MAX_REGEX_SIZE_LIMIT)
        .build()
        .map_err(|e| ConfigError(format!("invalid regex keyword pattern '{pattern}': {e}")))
}

impl LocalAutomationConfig {
    /// Validate invariants and normalize clamped values.
    pub fn validate_and_normalize(&mut self) -> Result<(), ConfigError> {
        if self.version == 0 {
            self.version = 1;
        }
        self.bluetooth.validate_and_normalize()?;
        for action in &mut self.pc_lock_actions {
            validate_action(action)?;
        }
        for action in &mut self.pc_unlock_actions {
            validate_action(action)?;
        }
        let mut seen_ids = HashSet::new();
        for rule in &mut self.phone_keyword_rules {
            rule.validate_and_normalize()?;
            if !seen_ids.insert(rule.id.clone()) {
                return Err(ConfigError(format!("duplicate rule id '{}'", rule.id)));
            }
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        let mut cloned = self.clone();
        cloned.validate_and_normalize()
    }
}

impl BluetoothProximityConfig {
    pub fn validate_and_normalize(&mut self) -> Result<(), ConfigError> {
        self.poll_interval_ms = self
            .poll_interval_ms
            .clamp(MIN_BT_POLL_INTERVAL_MS, MAX_BT_POLL_INTERVAL_MS);
        self.device_unlock_proof_timeout_ms = self.device_unlock_proof_timeout_ms.clamp(
            MIN_DEVICE_UNLOCK_PROOF_TIMEOUT_MS,
            MAX_DEVICE_UNLOCK_PROOF_TIMEOUT_MS,
        );
        if !(-120..=0).contains(&self.lock_threshold_dbm) {
            return Err(ConfigError(format!(
                "lockThresholdDbm {} must be within -120..=0",
                self.lock_threshold_dbm
            )));
        }
        if !(-120..=0).contains(&self.unlock_threshold_dbm) {
            return Err(ConfigError(format!(
                "unlockThresholdDbm {} must be within -120..=0",
                self.unlock_threshold_dbm
            )));
        }
        if self.unlock_threshold_dbm <= self.lock_threshold_dbm {
            return Err(ConfigError(format!(
                "unlockThresholdDbm ({}) must be strictly greater than lockThresholdDbm ({})",
                self.unlock_threshold_dbm, self.lock_threshold_dbm
            )));
        }
        if self.consecutive_weak_count == 0 {
            return Err(ConfigError(
                "consecutiveWeakCount must be at least 1".into(),
            ));
        }
        if self.consecutive_near_count == 0 {
            return Err(ConfigError(
                "consecutiveNearCount must be at least 1".into(),
            ));
        }
        self.lock_device_ids = normalize_id_list(&self.lock_device_ids);
        self.unlock_device_ids = normalize_id_list(&self.unlock_device_ids);
        for action in &mut self.lock_actions {
            validate_action(action)?;
        }
        for action in &mut self.unlock_actions {
            validate_action(action)?;
        }
        Ok(())
    }
}

impl PhoneKeywordRule {
    pub fn validate_and_normalize(&mut self) -> Result<(), ConfigError> {
        self.id = self.id.trim().to_string();
        if self.id.is_empty() {
            return Err(ConfigError("phone keyword rule id must not be empty".into()));
        }
        self.name = self.name.trim().to_string();
        if !self.check_interval_sec.is_finite() || self.check_interval_sec <= 0.0 {
            return Err(ConfigError(
                "checkIntervalSec must be a finite positive number".into(),
            ));
        }
        self.check_interval_sec = self
            .check_interval_sec
            .clamp(MIN_PHONE_CHECK_INTERVAL_SEC, MAX_PHONE_CHECK_INTERVAL_SEC);
        if !self.cooldown_sec.is_finite() || self.cooldown_sec < 0.0 {
            return Err(ConfigError(
                "cooldownSec must be a finite non-negative number".into(),
            ));
        }
        match self.scan_region {
            ScanRegion::BottomPercent { percent } | ScanRegion::TopPercent { percent } => {
                if percent == 0 || percent > 100 {
                    return Err(ConfigError(format!(
                        "scanRegion percent {percent} must be within 1..=100"
                    )));
                }
            }
            ScanRegion::Full => {}
            ScanRegion::Rect { x, y, w, h } => {
                let finite = x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite();
                if !finite || x < 0.0 || y < 0.0 || w <= 0.0 || h <= 0.0 || x + w > 1.0001 || y + h > 1.0001 {
                    return Err(ConfigError(
                        "scanRegion rect values must be finite within 0..=1 with positive w/h".into(),
                    ));
                }
            }
        }
        self.keywords = self
            .keywords
            .iter()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect();
        if self.keywords.is_empty() {
            return Err(ConfigError(format!(
                "rule '{}' must specify at least one non-empty keyword",
                self.id
            )));
        }
        if self.match_mode == MatchMode::Regex {
            for pattern in &self.keywords {
                compile_bounded_regex(pattern)?;
            }
        }
        self.exclude_keywords = self
            .exclude_keywords
            .iter()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect();
        self.allowed_apps = normalize_app_filter_list(&self.allowed_apps, "allowedApps")?;
        self.blocked_apps = normalize_app_filter_list(&self.blocked_apps, "blockedApps")?;
        if let Some(ref mut dev_id) = self.device_id {
            let trimmed = dev_id.trim();
            if trimmed.is_empty() {
                self.device_id = None;
            } else {
                *dev_id = trimmed.to_string();
            }
        }
        for action in &mut self.actions {
            validate_action(action)?;
        }
        Ok(())
    }
}

fn validate_action(action: &mut AutomationAction) -> Result<(), ConfigError> {
    match action {
        AutomationAction::LockPc | AutomationAction::UnlockPc => Ok(()),
        AutomationAction::LockPhone { device_id, .. } => {
            *device_id = device_id.trim().to_string();
            if device_id.is_empty() {
                return Err(ConfigError("lock_phone requires a non-empty deviceId".into()));
            }
            Ok(())
        }
        AutomationAction::PhoneGesture {
            device_id,
            gesture,
            x,
            y,
            ..
        } => {
            *device_id = device_id.trim().to_string();
            if device_id.is_empty() {
                return Err(ConfigError(
                    "phone_gesture requires a non-empty deviceId".into(),
                ));
            }
            if *gesture == PhoneGestureKind::TapXy {
                let (Some(px), Some(py)) = (*x, *y) else {
                    return Err(ConfigError(
                        "tap_xy gesture requires both x and y normalized coordinates".into(),
                    ));
                };
                if !px.is_finite() || !py.is_finite() || !(0.0..=1.0).contains(&px) || !(0.0..=1.0).contains(&py) {
                    return Err(ConfigError(
                        "tap_xy coordinates must be finite values within 0.0..=1.0".into(),
                    ));
                }
            }
            Ok(())
        }
        AutomationAction::RunCommand {
            command,
            timeout_sec,
            ..
        } => {
            let trimmed = command.trim();
            if trimmed.is_empty() {
                return Err(ConfigError("run_command requires a non-empty command".into()));
            }
            if trimmed.contains('\0') {
                return Err(ConfigError("run_command command must not contain NUL bytes".into()));
            }
            *command = trimmed.to_string();
            *timeout_sec = (*timeout_sec).clamp(1, MAX_ACTION_TIMEOUT_SEC);
            Ok(())
        }
        AutomationAction::Webhook {
            url, timeout_sec, ..
        } => {
            let trimmed = url.trim().to_string();
            validate_webhook_url(&trimmed)?;
            *url = trimmed;
            *timeout_sec = (*timeout_sec).clamp(1, MAX_ACTION_TIMEOUT_SEC);
            Ok(())
        }
        AutomationAction::NotifySession {
            message_template, ..
        } => {
            if message_template.trim().is_empty() {
                return Err(ConfigError(
                    "notify_session requires a non-empty messageTemplate".into(),
                ));
            }
            Ok(())
        }
    }
}

fn normalize_id_list(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        let norm = id.trim().to_ascii_lowercase();
        if !norm.is_empty() && seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    out
}

fn normalize_app_filter_list(entries: &[String], field: &str) -> Result<Vec<String>, ConfigError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in entries {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_APP_FILTER_ENTRY_CHARS {
            return Err(ConfigError(format!(
                "{field} entry exceeds {MAX_APP_FILTER_ENTRY_CHARS} characters"
            )));
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    if out.len() > MAX_APP_FILTER_ENTRIES {
        return Err(ConfigError(format!(
            "{field} exceeds maximum of {MAX_APP_FILTER_ENTRIES} entries"
        )));
    }
    Ok(out)
}

fn reject_symlink(path: &Path) -> Result<(), ConfigError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(ConfigError(format!(
            "refusing to access symlink config path: {}",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(ConfigError(format!(
            "failed to inspect config path '{}': {err}",
            path.display()
        ))),
    }
}

/// Load and validate config from disk, returning defaults if the file does not exist.
pub fn load_config(path: &Path) -> Result<LocalAutomationConfig, ConfigError> {
    reject_symlink(path)?;
    match std::fs::read_to_string(path) {
        Ok(contents) => {
            let mut cfg: LocalAutomationConfig = serde_json::from_str(&contents)
                .map_err(|e| ConfigError(format!("invalid config JSON: {e}")))?;
            cfg.validate_and_normalize()?;
            Ok(cfg)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut cfg = LocalAutomationConfig::default();
            cfg.version = 1;
            Ok(cfg)
        }
        Err(err) => Err(ConfigError(format!(
            "failed to read config '{}': {err}",
            path.display()
        ))),
    }
}

/// Validate and atomically save config to disk with `0600` mode on Unix.
pub fn save_config_atomic(path: &Path, cfg: &LocalAutomationConfig) -> Result<(), ConfigError> {
    let mut normalized = cfg.clone();
    normalized.validate_and_normalize()?;
    reject_symlink(path)?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    reject_symlink(&parent)?;
    std::fs::create_dir_all(&parent).map_err(|e| {
        ConfigError(format!(
            "failed to create config directory '{}': {e}",
            parent.display()
        ))
    })?;
    let json = serde_json::to_vec_pretty(&normalized)
        .map_err(|e| ConfigError(format!("failed to serialize config: {e}")))?;

    let tmp_path = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("config"),
        uuid::Uuid::new_v4()
    ));

    let mut file = open_private_file(&tmp_path)?;
    file.write_all(&json)
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            ConfigError(format!("failed to write temp config: {e}"))
        })?;
    drop(file);

    std::fs::rename(&tmp_path, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        ConfigError(format!(
            "failed to replace config '{}': {e}",
            path.display()
        ))
    })?;
    Ok(())
}

#[cfg(unix)]
fn open_private_file(path: &Path) -> Result<std::fs::File, ConfigError> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| ConfigError(format!("failed to create temp config: {e}")))
}

#[cfg(not(unix))]
fn open_private_file(path: &Path) -> Result<std::fs::File, ConfigError> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| ConfigError(format!("failed to create temp config: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_rule_without_app_filters_defaults_empty_and_normalizes_lists() {
        let legacy_json = r#"{
            "id": "r1",
            "name": "legacy",
            "keywords": ["确认"],
            "excludeKeywords": [],
            "actions": []
        }"#;
        let mut rule: PhoneKeywordRule = serde_json::from_str(legacy_json).unwrap();
        assert!(rule.allowed_apps.is_empty());
        assert!(rule.blocked_apps.is_empty());
        assert!(!rule.has_app_filter());
        rule.validate_and_normalize().unwrap();

        rule.allowed_apps = vec![
            "  淘宝 ".into(),
            "".into(),
            "TAOBAO".into(),
            "taobao".into(),
            "  ".into(),
        ];
        rule.blocked_apps = vec!["IM.codes".into(), "im.codes".into()];
        rule.validate_and_normalize().unwrap();
        assert_eq!(rule.allowed_apps, vec!["淘宝", "TAOBAO"]);
        assert_eq!(rule.blocked_apps, vec!["IM.codes"]);
        assert!(rule.has_app_filter());

        // > 64 entries rejected
        rule.allowed_apps = (0..65).map(|i| format!("com.example.app{i}")).collect();
        assert!(rule.validate_and_normalize().is_err());

        // > 128 chars rejected
        rule.allowed_apps = vec!["a".repeat(129)];
        assert!(rule.validate_and_normalize().is_err());

        // Multi-word display names are preserved when trimmed.
        rule.allowed_apps = vec!["  Example App  ".into(), "App Store".into()];
        rule.blocked_apps = vec!["  com.im.codes  ".into()];
        rule.validate_and_normalize().unwrap();
        assert_eq!(rule.allowed_apps, vec!["Example App", "App Store"]);
        assert_eq!(rule.blocked_apps, vec!["com.im.codes"]);
    }
}
