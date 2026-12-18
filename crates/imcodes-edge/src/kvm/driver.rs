use super::kvmd_driver::KvmdCompatDriver;
use super::v4l2_hid_driver::{AutoKvmDriver, V4l2HidDriver};
use super::{
    KvmError, KVM_BACKEND_AUTO, KVM_BACKEND_BLIKVM, KVM_BACKEND_CUSTOM, KVM_BACKEND_JETKVM,
    KVM_BACKEND_KVMD, KVM_BACKEND_NANOKVM, KVM_BACKEND_ONEKVM, KVM_BACKEND_PIKVM,
    KVM_BACKEND_V4L2_HID, KVM_CAPABILITY_AIKVM, KVM_CAPABILITY_ATX, KVM_CAPABILITY_HID,
    KVM_CAPABILITY_MSD, KVM_CAPABILITY_VIDEO_H264, KVM_CAPABILITY_VIDEO_MJPEG,
    KVM_ERROR_DRIVER_NOT_IMPLEMENTED, KVM_ERROR_INVALID_URL, KVM_ERROR_INVALID_URL_SCHEME,
    KVM_ERROR_SSRF_BLOCKED,
};
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::Value;
use std::fmt;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{mpsc, watch};
use url::Url;

pub const AIKVM_CONFIG_FILENAME: &str = "aikvm.json";
pub const LEGACY_ONEKVM_CONFIG_FILENAME: &str = "onekvm.json";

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
    #[serde(default)]
    pub auto_create_gadget: bool,
    pub ui_serial_dev: Option<String>,
    pub enable_ui_serial: Option<bool>,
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
            allow_insecure_tls: false,
            allow_non_loopback: false,
            allowed_hosts: Vec::new(),
            auto_discover: cfg!(target_os = "linux"),
            ffmpeg_path: None,
            allow_constrained_1080p: false,
            video_device: None,
            msd_dir: None,
            gadget_path: None,
            auto_create_gadget: false,
            ui_serial_dev: None,
            enable_ui_serial: true,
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
                    if parsed.auto_create_gadget {
                        cfg.auto_create_gadget = true;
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

#[derive(Debug, Clone)]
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
        other @ (KVM_BACKEND_JETKVM | KVM_BACKEND_NANOKVM | KVM_BACKEND_CUSTOM) => {
            Arc::new(UnimplementedKvmDriver::new(other))
        }
        unknown => Arc::new(UnimplementedKvmDriver::new(unknown)),
    }
}
