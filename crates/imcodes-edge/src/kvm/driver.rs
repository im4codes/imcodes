use super::jetkvm_driver::JetKvmDriver;
use super::kvmd_driver::KvmdCompatDriver;
use super::nanokvm_driver::NanoKvmDriver;
use super::v4l2_hid_driver::{
    is_valid_gpiochip_device_path, AtxGpioActiveLevel, AutoKvmDriver, V4l2HidDriver,
};
use super::{
    truncate_utf16_units, KvmError, KVM_BACKEND_AUTO, KVM_BACKEND_BLIKVM, KVM_BACKEND_CUSTOM,
    KVM_BACKEND_JETKVM, KVM_BACKEND_KVMD, KVM_BACKEND_NANOKVM, KVM_BACKEND_ONEKVM,
    KVM_BACKEND_PIKVM, KVM_BACKEND_V4L2_HID, KVM_CAPABILITY_AIKVM, KVM_CAPABILITY_ATX,
    KVM_CAPABILITY_HID, KVM_CAPABILITY_MSD, KVM_CAPABILITY_VIDEO_H264,
    KVM_CAPABILITY_VIDEO_MJPEG, KVM_DIAG_LIMIT_MAX_DETAIL_CHARS, KVM_DIAG_LIMIT_MAX_HINTS,
    KVM_DIAG_LIMIT_MAX_MODE_CHARS, KVM_ERROR_AUTH_FAILED, KVM_ERROR_BACKEND_UNREACHABLE,
    KVM_ERROR_DRIVER_NOT_IMPLEMENTED, KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_URL,
    KVM_ERROR_INVALID_URL_SCHEME, KVM_ERROR_SSRF_BLOCKED, KVM_ERROR_TIMEOUT,
};
use futures_util::future::BoxFuture;
use reqwest::redirect::Policy;
use reqwest::{Client, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::fmt;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use url::Url;

pub const AIKVM_CONFIG_FILENAME: &str = "aikvm.json";
pub const LEGACY_ONEKVM_CONFIG_FILENAME: &str = "onekvm.json";
pub const DEFAULT_ONEKVM_DB_PATH: &str = "/etc/one-kvm/one-kvm.db";
const ONEKVM_ATX_QUERY_TIMEOUT: Duration = Duration::from_secs(2);
const ONEKVM_ATX_MAX_JSON_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct OneKvmAtxGpioConfig {
    pub power: Option<String>,
    pub reset: Option<String>,
    pub power_led: Option<String>,
    pub hdd_led: Option<String>,
}

fn parse_onekvm_pin_spec(entry: Option<&Value>) -> Option<String> {
    let obj = entry?.as_object()?;
    if obj.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let device = obj.get("device").and_then(|v| v.as_str())?.trim();
    if !is_valid_gpiochip_device_path(device) {
        return None;
    }
    let pin = obj.get("pin").and_then(|v| v.as_u64())?;
    let pin_u32 = u32::try_from(pin).ok()?;
    // One-KVM DB records must specify an explicit `low` or `high` string; never guess on missing/null/non-string.
    let active_level = AtxGpioActiveLevel::parse(obj.get("active_level")?.as_str()?)?;
    Some(format!("gpiochip:{device}:{pin_u32}:{}", active_level.as_str()))
}

/// Parses strictly the `atx` JSON object (or `{ "atx": { ... } }` wrapper) from One-KVM config.
/// Ignores all unrelated/secret fields.
pub(crate) fn parse_onekvm_atx_config_json(raw_json: &str) -> Option<OneKvmAtxGpioConfig> {
    if raw_json.len() > ONEKVM_ATX_MAX_JSON_BYTES {
        return None;
    }
    let parsed: Value = serde_json::from_str(raw_json).ok()?;
    let atx_obj = parsed
        .get("atx")
        .and_then(|v| v.as_object())
        .or_else(|| parsed.as_object())?;
    if atx_obj.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let driver = atx_obj
        .get("driver")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())?;
    if driver != "gpio" {
        return None;
    }
    let cfg = OneKvmAtxGpioConfig {
        power: parse_onekvm_pin_spec(atx_obj.get("power")),
        reset: parse_onekvm_pin_spec(atx_obj.get("reset")),
        power_led: parse_onekvm_pin_spec(atx_obj.get("led")),
        hdd_led: parse_onekvm_pin_spec(atx_obj.get("hdd")),
    };
    if cfg.power.is_none() && cfg.reset.is_none() {
        return None;
    }
    Some(cfg)
}

fn default_onekvm_db_candidates() -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if let Some(dir) = read_first_env(&["ONE_KVM_DATA_DIR"]) {
        paths.push(std::path::PathBuf::from(dir).join("one-kvm.db"));
    }
    paths.push(std::path::PathBuf::from(DEFAULT_ONEKVM_DB_PATH));
    paths
}

fn run_command_bounded_stdout(
    mut cmd: std::process::Command,
    timeout: Duration,
    max_bytes: usize,
) -> Option<String> {
    use std::io::Read;
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if buf.len().saturating_add(n) > max_bytes {
                        return None;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Err(_) => return None,
            }
        }
        String::from_utf8(buf).ok()
    });
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    reader_handle.join().ok().flatten()
}

fn sql_atx_pin_projection(col: &str, base: &str, name: &str) -> String {
    let p = format!("{base}.{name}");
    format!(
        "json_object(\
            'enabled', CASE json_type({col}, '{p}.enabled') WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') END,\
            'device', CASE json_type({col}, '{p}.device') WHEN 'text' THEN json_extract({col}, '{p}.device') END,\
            'pin', CASE json_type({col}, '{p}.pin') WHEN 'integer' THEN json_extract({col}, '{p}.pin') END,\
            'active_level', CASE json_type({col}, '{p}.active_level') WHEN 'text' THEN json_extract({col}, '{p}.active_level') END\
        )"
    )
}

fn sql_atx_object_projection(col: &str, base: &str) -> String {
    format!(
        "json_object(\
            'enabled', CASE json_type({col}, '{base}.enabled') WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') END,\
            'driver', CASE json_type({col}, '{base}.driver') WHEN 'text' THEN json_extract({col}, '{base}.driver') END,\
            'power', {},\
            'reset', {},\
            'led', {},\
            'hdd', {}\
        )",
        sql_atx_pin_projection(col, base, "power"),
        sql_atx_pin_projection(col, base, "reset"),
        sql_atx_pin_projection(col, base, "led"),
        sql_atx_pin_projection(col, base, "hdd"),
    )
}

/// Pure SQL fallback query for `config(key, value)` One-KVM SQLite tables.
/// Keeps strict allowlist projection inside SQLite, guards `json_type` with
/// `json_valid(value) = 1`, and applies precedence:
/// `key = 'atx'` -> `key = 'app_config'` (`$.atx`) -> generic `$.atx`.
pub(crate) fn onekvm_sql_kv_projection() -> String {
    let root_proj = sql_atx_object_projection("value", "$");
    let nested_proj = sql_atx_object_projection("value", "$.atx");
    format!(
        "SELECT atx_out FROM (\
            SELECT 0 AS prio, '' AS k, {root_proj} AS atx_out \
            FROM config WHERE key = 'atx' AND CASE WHEN json_valid(value) = 1 THEN json_type(value, '$') END = 'object' \
            UNION ALL \
            SELECT 1 AS prio, '' AS k, {nested_proj} AS atx_out \
            FROM config WHERE key = 'app_config' AND CASE WHEN json_valid(value) = 1 THEN json_type(value, '$.atx') END = 'object' \
            UNION ALL \
            SELECT 2 AS prio, key AS k, {nested_proj} AS atx_out \
            FROM config WHERE CASE WHEN json_valid(value) = 1 THEN json_type(value, '$.atx') END = 'object'\
        ) ORDER BY prio ASC, k ASC LIMIT 1;"
    )
}

/// Read-only raw ATX projection query for One-KVM SQLite databases.
/// Uses SQLite `json_extract`/`json_object` directly inside SQL so non-ATX/auth/secret
/// fields never enter the Python decoder or subprocess stdout.
pub(crate) fn query_onekvm_atx_raw_json_from_db(db_path: &Path) -> Option<String> {
    if !db_path.is_file() {
        return None;
    }
    let db_arg = db_path.to_str()?;
    const PY_QUERY_ATX: &str = r#"
import json, sqlite3, sys, urllib.parse
def jbool(col, path):
    return f"CASE json_type({col}, '{path}') WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') END"
def jstr(col, path):
    return f"CASE json_type({col}, '{path}') WHEN 'text' THEN json_extract({col}, '{path}') END"
def jint(col, path):
    return f"CASE json_type({col}, '{path}') WHEN 'integer' THEN json_extract({col}, '{path}') END"
def pin_expr(base, col, name):
    p = f"{base}.{name}"
    return (
        f"json_object("
        f"'enabled', {jbool(col, p + '.enabled')}, "
        f"'device', {jstr(col, p + '.device')}, "
        f"'pin', {jint(col, p + '.pin')}, "
        f"'active_level', {jstr(col, p + '.active_level')}"
        f")"
    )
def atx_proj(col, base):
    return (
        f"json_object("
        f"'enabled', {jbool(col, base + '.enabled')}, "
        f"'driver', {jstr(col, base + '.driver')}, "
        f"'power', {pin_expr(base, col, 'power')}, "
        f"'reset', {pin_expr(base, col, 'reset')}, "
        f"'led', {pin_expr(base, col, 'led')}, "
        f"'hdd', {pin_expr(base, col, 'hdd')}"
        f")"
    )
def valid_obj(col, path):
    return f"CASE WHEN json_valid({col}) = 1 THEN json_type({col}, '{path}') END = 'object'"
def query_kv(conn, key_col):
    for sql in (
        f"SELECT {atx_proj('value', '$')} FROM config WHERE {key_col} = 'atx' AND {valid_obj('value', '$')} LIMIT 1",
        f"SELECT {atx_proj('value', '$.atx')} FROM config WHERE {key_col} = 'app_config' AND {valid_obj('value', '$.atx')} LIMIT 1",
        f"SELECT {atx_proj('value', '$.atx')} FROM config WHERE {valid_obj('value', '$.atx')} ORDER BY {key_col} ASC LIMIT 1",
    ):
        row = conn.execute(sql).fetchone()
        if row and row[0]:
            return row[0]
    return None
uri = "file:" + urllib.parse.quote(sys.argv[1], safe="/") + "?mode=ro"
conn = sqlite3.connect(uri, uri=True, timeout=1.0)
try:
    cols = [r[1] for r in conn.execute("PRAGMA table_info(config)").fetchall()]
    colset = set(cols)
    raw = None
    if "key" in colset and "value" in colset:
        raw = query_kv(conn, "key")
    elif "name" in colset and "value" in colset:
        raw = query_kv(conn, "name")
    elif "atx" in colset:
        row = conn.execute(f"SELECT {atx_proj('atx', '$')} FROM config WHERE {valid_obj('atx', '$')} LIMIT 1").fetchone()
        raw = row[0] if row else None
    else:
        for candidate in ("data", "config", "value"):
            if candidate in colset:
                row = conn.execute(f"SELECT {atx_proj(candidate, '$.atx')} FROM config WHERE {valid_obj(candidate, '$.atx')} LIMIT 1").fetchone()
                if row and row[0]:
                    raw = row[0]
                    break
    if raw:
        parsed = json.loads(raw)
        if isinstance(parsed, dict) and parsed.get("enabled") is not None:
            sys.stdout.write(json.dumps(parsed))
except sqlite3.OperationalError:
    pass
finally:
    conn.close()
"#;
    let mut py_cmd = std::process::Command::new("python3");
    py_cmd.args(["-c", PY_QUERY_ATX, db_arg]);
    if let Some(raw) = run_command_bounded_stdout(py_cmd, ONEKVM_ATX_QUERY_TIMEOUT, ONEKVM_ATX_MAX_JSON_BYTES) {
        if !raw.trim().is_empty() {
            return Some(raw);
        }
    }
    let sql_kv_projection = onekvm_sql_kv_projection();
    let mut sql_cmd = std::process::Command::new("sqlite3");
    sql_cmd.args(["-readonly", db_arg, &sql_kv_projection]);
    let raw = run_command_bounded_stdout(sql_cmd, ONEKVM_ATX_QUERY_TIMEOUT, ONEKVM_ATX_MAX_JSON_BYTES)?;
    if raw.trim().is_empty() {
        None
    } else {
        Some(raw)
    }
}

/// Read-only lookup of strictly the `atx` config fields from a One-KVM SQLite database.
pub(crate) fn read_onekvm_atx_config_from_db(db_path: &Path) -> Option<OneKvmAtxGpioConfig> {
    let raw = query_onekvm_atx_raw_json_from_db(db_path)?;
    parse_onekvm_atx_config_json(raw.trim())
}

#[derive(Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KvmFileConfig {
    #[serde(alias = "backend")]
    pub driver: Option<String>,
    #[serde(alias = "baseUrl")]
    pub url: Option<String>,
    #[serde(alias = "user")]
    pub username: Option<String>,
    #[serde(alias = "passwd")]
    pub password: Option<String>,
    #[serde(alias = "token")]
    pub auth_token: Option<String>,
    #[serde(alias = "cookie")]
    pub auth_cookie: Option<String>,
    #[serde(default, alias = "insecureTls")]
    pub allow_insecure_tls: bool,
    #[serde(default)]
    pub allow_non_loopback: bool,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    pub auto_discover: Option<bool>,
    pub ffmpeg_path: Option<String>,
    #[serde(default, alias = "allow1080pSoftware", alias = "h264AllowConstrained1080p")]
    pub allow_constrained_1080p: bool,
    pub video_device: Option<String>,
    pub msd_dir: Option<String>,
    pub gadget_path: Option<String>,
    pub auto_create_gadget: Option<bool>,
    pub ui_serial_dev: Option<String>,
    pub enable_ui_serial: Option<bool>,
    pub hid_serial_device: Option<String>,
    pub hid_serial_baud: Option<u32>,
    pub atx_power_gpio: Option<String>,
    pub atx_reset_gpio: Option<String>,
    pub atx_power_led: Option<String>,
    pub atx_hdd_led: Option<String>,
}

#[derive(Clone)]
pub struct KvmConfig {
    pub driver: String,
    pub explicit_url: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub auth_token: Option<String>,
    pub auth_cookie: Option<String>,
    pub allow_insecure_tls: bool,
    pub allow_non_loopback: bool,
    pub allowed_hosts: Vec<String>,
    pub auto_discover: bool,
    pub ffmpeg_path: Option<String>,
    pub allow_constrained_1080p: bool,
    pub video_device: Option<String>,
    pub msd_dir: Option<String>,
    pub gadget_path: Option<String>,
    pub auto_create_gadget: bool,
    pub ui_serial_dev: Option<String>,
    pub enable_ui_serial: bool,
    pub hid_serial_device: Option<String>,
    pub hid_serial_baud: Option<u32>,
    pub atx_power_gpio: Option<String>,
    pub atx_reset_gpio: Option<String>,
    pub atx_power_led: Option<String>,
    pub atx_hdd_led: Option<String>,
}

impl Default for KvmConfig {
    fn default() -> Self {
        Self {
            driver: KVM_BACKEND_AUTO.to_string(),
            explicit_url: None,
            username: None,
            password: None,
            auth_token: None,
            auth_cookie: None,
            allow_insecure_tls: false,
            allow_non_loopback: false,
            allowed_hosts: Vec::new(),
            auto_discover: cfg!(target_os = "linux"),
            ffmpeg_path: None,
            allow_constrained_1080p: false,
            video_device: None,
            msd_dir: None,
            gadget_path: None,
            auto_create_gadget: cfg!(target_os = "linux"),
            ui_serial_dev: None,
            enable_ui_serial: true,
            hid_serial_device: None,
            hid_serial_baud: None,
            atx_power_gpio: None,
            atx_reset_gpio: None,
            atx_power_led: None,
            atx_hdd_led: None,
        }
    }
}

impl fmt::Debug for KvmConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KvmConfig")
            .field("driver", &self.driver)
            .field("explicit_url", &self.explicit_url)
            .field("username", &self.username.as_ref().map(|_| "[REDACTED]"))
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("auth_token", &self.auth_token.as_ref().map(|_| "[REDACTED]"))
            .field("auth_cookie", &self.auth_cookie.as_ref().map(|_| "[REDACTED]"))
            .field("allow_insecure_tls", &self.allow_insecure_tls)
            .field("allow_non_loopback", &self.allow_non_loopback)
            .field("allowed_hosts", &self.allowed_hosts)
            .field("auto_discover", &self.auto_discover)
            .field("ffmpeg_path", &self.ffmpeg_path)
            .field("allow_constrained_1080p", &self.allow_constrained_1080p)
            .finish()
    }
}

fn read_first_env(keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn read_first_env_raw(keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Ok(val) = std::env::var(key) {
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

fn parse_env_bool(raw: Option<String>) -> Option<bool> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

impl KvmConfig {
    /// Loads AIKVM configuration from `<state_dir>/aikvm.json` (falling back to
    /// `<state_dir>/onekvm.json`), then overlays `IMCODES_KVM_*` env vars (falling
    /// back to `IMCODES_ONEKVM_*`).
    pub fn load(state_dir: Option<&Path>) -> Self {
        let candidates = if cfg!(target_os = "linux") {
            default_onekvm_db_candidates()
        } else {
            Vec::new()
        };
        Self::load_with_onekvm_db_paths(state_dir, &candidates)
    }

    pub(crate) fn load_with_onekvm_db_paths(
        state_dir: Option<&Path>,
        onekvm_db_paths: &[std::path::PathBuf],
    ) -> Self {
        let mut cfg = Self::default();
        if let Some(dir) = state_dir {
            let raw_opt = std::fs::read_to_string(dir.join(AIKVM_CONFIG_FILENAME))
                .ok()
                .or_else(|| std::fs::read_to_string(dir.join(LEGACY_ONEKVM_CONFIG_FILENAME)).ok());
            if let Some(raw) = raw_opt {
                if let Ok(parsed) = serde_json::from_str::<KvmFileConfig>(&raw) {
                    if let Some(d) = parsed
                        .driver
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.driver = d;
                    }
                    if let Some(u) = parsed
                        .url
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.explicit_url = Some(u);
                    }
                    if let Some(u) = parsed
                        .username
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.username = Some(u);
                    }
                    if let Some(p) = parsed.password.filter(|s| !s.is_empty()) {
                        cfg.password = Some(p);
                    }
                    if let Some(t) = parsed.auth_token.filter(|s| !s.trim().is_empty()) {
                        cfg.auth_token = Some(t.trim().to_string());
                    }
                    if let Some(c) = parsed.auth_cookie.filter(|s| !s.trim().is_empty()) {
                        cfg.auth_cookie = Some(c.trim().to_string());
                    }
                    cfg.allow_insecure_tls = parsed.allow_insecure_tls;
                    cfg.allow_non_loopback = parsed.allow_non_loopback;
                    cfg.allowed_hosts = parsed
                        .allowed_hosts
                        .into_iter()
                        .map(|h| h.trim().to_ascii_lowercase())
                        .filter(|h| !h.is_empty())
                        .collect();
                    if let Some(ad) = parsed.auto_discover {
                        cfg.auto_discover = ad;
                    }
                    if let Some(fp) = parsed
                        .ffmpeg_path
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.ffmpeg_path = Some(fp);
                    }
                    cfg.allow_constrained_1080p = parsed.allow_constrained_1080p;
                    if let Some(vd) = parsed
                        .video_device
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.video_device = Some(vd);
                    }
                    if let Some(md) = parsed
                        .msd_dir
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.msd_dir = Some(md);
                    }
                    if let Some(gp) = parsed
                        .gadget_path
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.gadget_path = Some(gp);
                    }
                    if let Some(ag) = parsed.auto_create_gadget {
                        cfg.auto_create_gadget = ag;
                    }
                    if let Some(usd) = parsed
                        .ui_serial_dev
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.ui_serial_dev = Some(usd);
                    }
                    if let Some(eus) = parsed.enable_ui_serial {
                        cfg.enable_ui_serial = eus;
                    }
                    if let Some(hsd) = parsed
                        .hid_serial_device
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        cfg.hid_serial_device = Some(hsd);
                    }
                    if let Some(baud) = parsed.hid_serial_baud {
                        cfg.hid_serial_baud = Some(baud);
                    }
                    cfg.atx_power_gpio = parsed.atx_power_gpio.filter(|s| !s.trim().is_empty());
                    cfg.atx_reset_gpio = parsed.atx_reset_gpio.filter(|s| !s.trim().is_empty());
                    cfg.atx_power_led = parsed.atx_power_led.filter(|s| !s.trim().is_empty());
                    cfg.atx_hdd_led = parsed.atx_hdd_led.filter(|s| !s.trim().is_empty());
                }
            }
        }
        if let Some(d) = read_first_env(&["IMCODES_KVM_DRIVER", "IMCODES_KVM_BACKEND"]) {
            cfg.driver = d.to_ascii_lowercase();
        }
        if let Some(u) = read_first_env(&["IMCODES_KVM_URL", "IMCODES_ONEKVM_URL"]) {
            cfg.explicit_url = Some(u);
        }
        if let Some(u) = read_first_env(&["IMCODES_KVM_USER", "IMCODES_ONEKVM_USER"]) {
            cfg.username = Some(u);
        }
        if let Some(p) = read_first_env_raw(&[
            "IMCODES_KVM_PASSWD",
            "IMCODES_KVM_PASSWORD",
            "IMCODES_ONEKVM_PASSWD",
            "IMCODES_ONEKVM_PASSWORD",
        ]) {
            cfg.password = Some(p);
        }
        if let Some(t) = read_first_env(&["IMCODES_KVM_TOKEN", "IMCODES_KVM_AUTH_TOKEN"]) {
            cfg.auth_token = Some(t);
        }
        if let Some(c) = read_first_env(&["IMCODES_KVM_COOKIE", "IMCODES_KVM_AUTH_COOKIE"]) {
            cfg.auth_cookie = Some(c);
        }
        if let Some(b) = parse_env_bool(read_first_env(&[
            "IMCODES_KVM_INSECURE_TLS",
            "IMCODES_ONEKVM_INSECURE_TLS",
        ])) {
            if b {
                cfg.allow_insecure_tls = true;
            }
        }
        if let Some(b) = parse_env_bool(read_first_env(&[
            "IMCODES_KVM_ALLOW_NON_LOOPBACK",
            "IMCODES_ONEKVM_ALLOW_NON_LOOPBACK",
        ])) {
            if b {
                cfg.allow_non_loopback = true;
            }
        }
        if let Some(hosts) =
            read_first_env(&["IMCODES_KVM_ALLOWED_HOSTS", "IMCODES_ONEKVM_ALLOWED_HOSTS"])
        {
            for h in hosts.split(',') {
                let normalized = h.trim().to_ascii_lowercase();
                if !normalized.is_empty() && !cfg.allowed_hosts.contains(&normalized) {
                    cfg.allowed_hosts.push(normalized);
                }
            }
        }
        if let Some(ad) = parse_env_bool(read_first_env(&[
            "IMCODES_KVM_AUTODISCOVER",
            "IMCODES_ONEKVM_AUTODISCOVER",
        ])) {
            cfg.auto_discover = ad;
        }
        if let Some(fp) = read_first_env(&["IMCODES_KVM_FFMPEG_PATH"]) {
            cfg.ffmpeg_path = Some(fp);
        }
        if let Some(vd) = read_first_env(&["IMCODES_KVM_VIDEO_DEVICE"]) {
            cfg.video_device = Some(vd);
        }
        if let Some(md) = read_first_env(&["IMCODES_KVM_MSD_DIR"]) {
            cfg.msd_dir = Some(md);
        }
        if let Some(gp) = read_first_env(&["IMCODES_KVM_GADGET_PATH"]) {
            cfg.gadget_path = Some(gp);
        }
        if let Some(ag) = parse_env_bool(read_first_env(&["IMCODES_KVM_AUTO_GADGET"])) {
            cfg.auto_create_gadget = ag;
        }
        if let Some(usd) = read_first_env(&[super::usb_ui_bridge::ENV_KVM_UI_SERIAL_DEV]) {
            cfg.ui_serial_dev = Some(usd);
        }
        if let Some(eus) = parse_env_bool(read_first_env(&["IMCODES_KVM_ENABLE_UI_SERIAL"])) {
            cfg.enable_ui_serial = eus;
        }
        if let Some(hsd) = read_first_env(&[super::ch9329::ENV_KVM_HID_SERIAL_DEV]) {
            cfg.hid_serial_device = Some(hsd);
        }
        if let Some(baud) = read_first_env(&[super::ch9329::ENV_KVM_HID_SERIAL_BAUD])
            .and_then(|v| v.parse::<u32>().ok())
        {
            cfg.hid_serial_baud = Some(baud);
        }
        if let Some(p) = read_first_env(&["IMCODES_KVM_ATX_POWER_GPIO"]) {
            cfg.atx_power_gpio = Some(p);
        }
        if let Some(p) = read_first_env(&["IMCODES_KVM_ATX_RESET_GPIO"]) {
            cfg.atx_reset_gpio = Some(p);
        }
        if let Some(p) = read_first_env(&["IMCODES_KVM_ATX_POWER_LED"]) {
            cfg.atx_power_led = Some(p);
        }
        if let Some(p) = read_first_env(&["IMCODES_KVM_ATX_HDD_LED"]) {
            cfg.atx_hdd_led = Some(p);
        }
        // Only auto-discover One-KVM ATX GPIO when ALL explicit atx_* fields are unset.
        if cfg.atx_power_gpio.is_none()
            && cfg.atx_reset_gpio.is_none()
            && cfg.atx_power_led.is_none()
            && cfg.atx_hdd_led.is_none()
        {
            for db_path in onekvm_db_paths {
                if let Some(discovered) = read_onekvm_atx_config_from_db(db_path) {
                    cfg.atx_power_gpio = discovered.power;
                    cfg.atx_reset_gpio = discovered.reset;
                    cfg.atx_power_led = discovered.power_led;
                    cfg.atx_hdd_led = discovered.hdd_led;
                    break;
                }
            }
        }
        cfg
    }

    pub fn with_explicit_url(url: impl Into<String>) -> Self {
        Self {
            explicit_url: Some(url.into()),
            auto_discover: false,
            ..Self::default()
        }
    }
}

pub fn validate_kvm_endpoint_url(
    raw: &str,
    allow_non_loopback: bool,
    allowed_hosts: &[String],
) -> Result<Url, KvmError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(KvmError::new(KVM_ERROR_INVALID_URL, "Invalid KVM endpoint URL"));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Malformed KVM endpoint URL"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL_SCHEME,
            "KVM endpoint URL must use http or https",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "KVM endpoint URL must not embed credentials",
        ));
    }
    let Some(host) = parsed.host_str() else {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "KVM endpoint URL missing host",
        ));
    };
    let host_lc = host.trim_matches(['[', ']']).to_ascii_lowercase();
    let is_loopback = host_lc == "localhost"
        || host_lc
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    let is_allowlisted = allowed_hosts.iter().any(|h| h == &host_lc);
    if !is_loopback && !allow_non_loopback && !is_allowlisted {
        return Err(KvmError::new(
            KVM_ERROR_SSRF_BLOCKED,
            "Non-loopback KVM host blocked by SSRF policy",
        ));
    }
    Ok(parsed)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KvmSubsystemDiagnostic {
    pub status: String,
    pub mode: Option<String>,
    pub code: Option<String>,
    pub detail: Option<String>,
}

impl KvmSubsystemDiagnostic {
    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("status".to_string(), json!(self.status));
        if let Some(ref mode) = self.mode {
            let t = truncate_utf16_units(mode.trim(), KVM_DIAG_LIMIT_MAX_MODE_CHARS);
            if !t.is_empty() {
                obj.insert("mode".to_string(), json!(t));
            }
        }
        if let Some(ref code) = self.code {
            let t = code.trim();
            if !t.is_empty() {
                obj.insert("code".to_string(), json!(t));
            }
        }
        if let Some(ref detail) = self.detail {
            let t = truncate_utf16_units(detail.trim(), KVM_DIAG_LIMIT_MAX_DETAIL_CHARS);
            if !t.is_empty() {
                obj.insert("detail".to_string(), json!(t));
            }
        }
        Value::Object(obj)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KvmDiagnostics {
    pub video: Option<KvmSubsystemDiagnostic>,
    pub hid: Option<KvmSubsystemDiagnostic>,
    pub msd: Option<KvmSubsystemDiagnostic>,
    pub atx: Option<KvmSubsystemDiagnostic>,
    pub backend: Option<KvmSubsystemDiagnostic>,
    pub hints: Vec<String>,
}

impl KvmDiagnostics {
    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        if let Some(ref v) = self.video {
            obj.insert("video".to_string(), v.to_json());
        }
        if let Some(ref h) = self.hid {
            obj.insert("hid".to_string(), h.to_json());
        }
        if let Some(ref m) = self.msd {
            obj.insert("msd".to_string(), m.to_json());
        }
        if let Some(ref a) = self.atx {
            obj.insert("atx".to_string(), a.to_json());
        }
        if let Some(ref b) = self.backend {
            obj.insert("backend".to_string(), b.to_json());
        }
        if !self.hints.is_empty() {
            let capped: Vec<String> = self
                .hints
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(KVM_DIAG_LIMIT_MAX_HINTS)
                .collect();
            if !capped.is_empty() {
                obj.insert("hints".to_string(), json!(capped));
            }
        }
        Value::Object(obj)
    }
}

pub(crate) fn build_kvm_http_client(
    allow_insecure_tls: bool,
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Client {
    Client::builder()
        .redirect(Policy::none())
        .danger_accept_invalid_certs(allow_insecure_tls)
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .build()
        .unwrap_or_else(|_| Client::new())
}

/// Builds a streaming HTTP client with bounded connect and idle read timeouts
/// and no total-body deadline, so long-lived MJPEG streams are never cut off mid-stream.
pub(crate) fn build_kvm_stream_http_client(
    allow_insecure_tls: bool,
    connect_timeout: Duration,
    idle_read_timeout: Duration,
) -> Client {
    Client::builder()
        .redirect(Policy::none())
        .danger_accept_invalid_certs(allow_insecure_tls)
        .connect_timeout(connect_timeout)
        .read_timeout(idle_read_timeout)
        .build()
        .unwrap_or_else(|_| Client::new())
}

pub(crate) fn map_kvm_http_connect_error(err: &reqwest::Error, context: &str) -> KvmError {
    if err.is_timeout() {
        KvmError::new(KVM_ERROR_TIMEOUT, format!("{context} timed out: {err}"))
    } else if err.is_connect() {
        KvmError::new(
            KVM_ERROR_BACKEND_UNREACHABLE,
            format!("{context} unreachable: {err}"),
        )
    } else {
        KvmError::new(KVM_ERROR_HTTP_ERROR, format!("{context} failed: {err}"))
    }
}

pub(crate) fn map_kvm_http_status_error(
    status: StatusCode,
    detail: &str,
    context: &str,
) -> KvmError {
    let suffix = if detail.trim().is_empty() {
        String::new()
    } else {
        format!(": {}", detail.trim())
    };
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            format!("{context} authentication failed (HTTP {}){suffix}", status.as_u16()),
        )
    } else {
        KvmError::new(
            KVM_ERROR_HTTP_ERROR,
            format!("{context} HTTP {}{suffix}", status.as_u16()),
        )
    }
}

pub(crate) async fn read_bounded_json(
    mut resp: Response,
    max_bytes: usize,
    context: &str,
) -> Result<Value, KvmError> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{context} response exceeds {max_bytes} byte limit"),
            ));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| map_kvm_http_connect_error(&e, context))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{context} response exceeds {max_bytes} byte limit"),
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|e| {
        KvmError::new(
            KVM_ERROR_HTTP_ERROR,
            format!("{context} returned invalid JSON: {e}"),
        )
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KvmProbeResult {
    pub available: bool,
    pub backend: Option<String>,
    pub video_mjpeg: bool,
    pub video_h264: bool,
    pub hid: bool,
    pub msd: bool,
    pub msd_non_otg: bool,
    pub atx: bool,
    pub diagnostic_error: Option<KvmError>,
    pub diagnostics: Option<KvmDiagnostics>,
}

impl KvmProbeResult {
    pub fn to_capability_vec(&self) -> Vec<String> {
        if !self.available {
            return Vec::new();
        }
        let mut caps = vec![KVM_CAPABILITY_AIKVM.to_string()];
        if self.video_mjpeg {
            caps.push(KVM_CAPABILITY_VIDEO_MJPEG.to_string());
        }
        if self.video_h264 {
            caps.push(KVM_CAPABILITY_VIDEO_H264.to_string());
        }
        if self.hid {
            caps.push(KVM_CAPABILITY_HID.to_string());
        }
        if self.msd && !self.msd_non_otg {
            caps.push(KVM_CAPABILITY_MSD.to_string());
        }
        if self.atx {
            caps.push(KVM_CAPABILITY_ATX.to_string());
        }
        caps
    }
}

#[derive(Debug, Clone)]
pub struct KvmCapturedFrame {
    pub jpeg_bytes: Vec<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvmInputAction {
    Pressed,
    Released,
    Click,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KvmHidCommand {
    MouseMoveAbs { x: i32, y: i32 },
    MouseMoveRel { dx: i32, dy: i32 },
    MouseButton { button: String, action: KvmInputAction },
    MouseWheel { delta_x: i32, delta_y: i32 },
    Key { key: String, action: KvmInputAction },
    TypeText { text: String },
}

#[derive(Debug, Clone)]
pub struct KvmMsdRequest {
    pub action: String,
    pub image: Option<String>,
    pub url: Option<String>,
    pub mode: Option<String>,
}

pub trait KvmDriver: Send + Sync {
    fn driver_id(&self) -> &'static str;
    fn backend_id(&self) -> String;
    fn has_explicit_configuration(&self) -> bool;
    fn probe(&self) -> BoxFuture<'_, KvmProbeResult>;
    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>>;
    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>>;
    fn supports_raw_h264_capture(&self) -> bool {
        false
    }
    fn start_h264_stream(
        &self,
        _sample_tx: mpsc::Sender<Result<Vec<u8>, KvmError>>,
        _stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async {
            Err(KvmError::new(
                KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                "Raw H.264 capture passthrough is not supported by this driver",
            ))
        })
    }
    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>>;
    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>>;
    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>>;
    fn ui_serial_dev(&self) -> Option<std::path::PathBuf> {
        None
    }
}

pub struct UnimplementedKvmDriver {
    backend: String,
}

impl UnimplementedKvmDriver {
    pub fn new(backend: &str) -> Self {
        Self {
            backend: backend.to_string(),
        }
    }

    fn err(&self) -> KvmError {
        KvmError::new(
            KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
            format!("KVM driver '{}' is not implemented in this build", self.backend),
        )
    }
}

impl KvmDriver for UnimplementedKvmDriver {
    fn driver_id(&self) -> &'static str {
        "unimplemented"
    }

    fn backend_id(&self) -> String {
        self.backend.clone()
    }

    fn has_explicit_configuration(&self) -> bool {
        false
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        let err = self.err();
        let backend = self.backend.clone();
        Box::pin(async move {
            KvmProbeResult {
                available: false,
                backend: Some(backend),
                diagnostic_error: Some(err),
                ..Default::default()
            }
        })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        let err = self.err();
        Box::pin(async move { Err(err) })
    }

    fn start_stream(
        &self,
        _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        _stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        let err = self.err();
        Box::pin(async move { Err(err) })
    }

    fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        let err = self.err();
        Box::pin(async move { Err(err) })
    }

    fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        let err = self.err();
        Box::pin(async move { Err(err) })
    }

    fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        let err = self.err();
        Box::pin(async move { Err(err) })
    }
}

pub fn create_kvm_driver(config: KvmConfig) -> Arc<dyn KvmDriver> {
    match config.driver.trim().to_ascii_lowercase().as_str() {
        "" | KVM_BACKEND_AUTO => Arc::new(AutoKvmDriver::new(config)),
        KVM_BACKEND_KVMD | KVM_BACKEND_ONEKVM | KVM_BACKEND_PIKVM | KVM_BACKEND_BLIKVM => {
            Arc::new(KvmdCompatDriver::new(config))
        }
        KVM_BACKEND_V4L2_HID => Arc::new(V4l2HidDriver::new(config)),
        KVM_BACKEND_NANOKVM => Arc::new(NanoKvmDriver::new(config)),
        KVM_BACKEND_JETKVM => Arc::new(JetKvmDriver::new(config)),
        KVM_BACKEND_CUSTOM => Arc::new(UnimplementedKvmDriver::new(KVM_BACKEND_CUSTOM)),
        unknown => Arc::new(UnimplementedKvmDriver::new(unknown)),
    }
}
