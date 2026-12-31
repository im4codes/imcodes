//! iOS foreground app detection helpers:
//! - Cached `AppServiceClient::list_apps` metadata (60s TTL) mapping executable names
//!   and bundle IDs to user-facing display names (including localized names).
//! - DVT `SysmontapClient` sample extraction (`isForegroundRunning` / `foregroundRunning`)
//!   supporting both positional array and dictionary process rows.
//! - WDA `/wda/activeAppInfo` HTTP fallback over an existing `IdeviceProvider`.

use crate::phone::ForegroundAppInfo;
use idevice::provider::IdeviceProvider;
use idevice::services::core_device::AppListEntry;
use idevice::services::dvt::sysmontap::SysmontapSample;
use idevice::services::wda::DEFAULT_WDA_PORT;
use plist::Value as PlistValue;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const APP_METADATA_CACHE_TTL: Duration = Duration::from_secs(60);
pub const WDA_ACTIVE_APP_TIMEOUT: Duration = Duration::from_millis(1200);
pub const SYSMONTAP_SAMPLE_DEADLINE: Duration = Duration::from_millis(2500);
pub const SYSMONTAP_STOP_TIMEOUT: Duration = Duration::from_millis(500);
pub const SYSMONTAP_INTERVAL_MS: u32 = 250;
pub const SYSMONTAP_MAX_SAMPLES: usize = 3;
pub const NOTIFICATIONS_BURST_DEADLINE: Duration = Duration::from_millis(2000);
pub const NOTIFICATIONS_IDLE_TIMEOUT: Duration = Duration::from_millis(250);
pub const NOTIFICATIONS_MAX_MESSAGES: usize = 256;
pub const NOTIFICATIONS_STOP_TIMEOUT: Duration = Duration::from_millis(500);

const PREFERRED_SYSMON_ATTRS: &[&str] = &[
    "pid",
    "name",
    "realAppName",
    "execName",
    "comm",
    "isApplication",
    "isForegroundRunning",
    "foregroundRunning",
    "bundleIdentifier",
    "appBundleID",
    "isRunning",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IosAppMetadata {
    pub bundle_id: String,
    pub name: String,
    pub bundle_path: String,
    pub exec_names: Vec<String>,
    pub is_removable: bool,
    pub is_internal: bool,
    pub is_hidden: bool,
}

/// Normalize an iOS `.app` bundle or executable path so `/private/var/.../Foo.app/Foo`
/// and `/var/.../Foo.app` produce the exact same lookup key.
pub fn normalize_ios_app_bundle_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let without_private = trimmed
        .strip_prefix("/private/")
        .map(|rest| format!("/{rest}"))
        .unwrap_or_else(|| trimmed.to_string());
    let lower = without_private.to_lowercase();
    if let Some(idx) = lower.find(".app") {
        let end = idx + 4;
        if end == lower.len() || lower.as_bytes().get(end) == Some(&b'/') {
            return Some(lower[..end].to_string());
        }
    }
    None
}

impl IosAppMetadata {
    pub fn from_app_list_entry(entry: &AppListEntry) -> Self {
        let mut exec_names = Vec::new();
        let trimmed_path = entry.path.trim_end_matches('/');
        if let Some(bundle_dir) = trimmed_path.rsplit('/').next() {
            if let Some(stem) = bundle_dir.strip_suffix(".app") {
                push_unique_lower(&mut exec_names, stem);
            } else {
                push_unique_lower(&mut exec_names, bundle_dir);
            }
        }
        push_unique_lower(&mut exec_names, &entry.name);
        if let Some(last_segment) = entry.bundle_identifier.rsplit('.').next() {
            if last_segment.len() >= 3 {
                push_unique_lower(&mut exec_names, last_segment);
            }
        }
        Self {
            bundle_id: entry.bundle_identifier.trim().to_string(),
            name: entry.name.trim().to_string(),
            bundle_path: normalize_ios_app_bundle_path(&entry.path).unwrap_or_default(),
            exec_names,
            is_removable: entry.is_removable,
            is_internal: entry.is_internal,
            is_hidden: entry.is_hidden,
        }
    }
}

fn push_unique_lower(target: &mut Vec<String>, raw: &str) {
    let trimmed = raw.trim().to_lowercase();
    if !trimmed.is_empty() && !target.contains(&trimmed) {
        target.push(trimmed);
    }
}

#[derive(Debug, Clone)]
pub struct IosAppMetadataCache {
    fetched_at: Instant,
    by_bundle_id: HashMap<String, IosAppMetadata>,
    by_path: HashMap<String, IosAppMetadata>,
    by_exec_name: HashMap<String, IosAppMetadata>,
}

impl IosAppMetadataCache {
    pub fn from_entries(entries: &[AppListEntry], fetched_at: Instant) -> Self {
        let metas: Vec<IosAppMetadata> = entries
            .iter()
            .filter(|e| !e.bundle_identifier.trim().is_empty())
            .map(IosAppMetadata::from_app_list_entry)
            .collect();
        Self::from_metadata(metas, fetched_at)
    }

    pub fn from_metadata(metas: Vec<IosAppMetadata>, fetched_at: Instant) -> Self {
        let mut by_bundle_id: HashMap<String, IosAppMetadata> = HashMap::new();
        let mut by_path: HashMap<String, IosAppMetadata> = HashMap::new();
        let mut by_exec_name: HashMap<String, IosAppMetadata> = HashMap::new();
        for meta in metas {
            let bid_key = meta.bundle_id.to_lowercase();
            if !bid_key.is_empty() {
                by_bundle_id.insert(bid_key, meta.clone());
            }
            if !meta.bundle_path.is_empty() {
                by_path.insert(meta.bundle_path.clone(), meta.clone());
            }
            for exec in &meta.exec_names {
                // Prefer removable / non-hidden user apps when multiple entries share a basename.
                let replace = match by_exec_name.get(exec) {
                    None => true,
                    Some(prev) => {
                        (meta.is_removable && !prev.is_removable)
                            || (!meta.is_hidden && prev.is_hidden)
                            || (!meta.is_internal && prev.is_internal)
                    }
                };
                if replace {
                    by_exec_name.insert(exec.clone(), meta.clone());
                }
            }
        }
        Self {
            fetched_at,
            by_bundle_id,
            by_path,
            by_exec_name,
        }
    }

    pub fn is_fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.fetched_at) < APP_METADATA_CACHE_TTL
    }

    pub fn lookup(&self, bundle_id: Option<&str>, exec_or_name: Option<&str>) -> Option<&IosAppMetadata> {
        if let Some(bid) = bundle_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(found) = self.by_bundle_id.get(&bid.to_lowercase()) {
                return Some(found);
            }
        }
        if let Some(raw) = exec_or_name.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(norm_path) = normalize_ios_app_bundle_path(raw) {
                if let Some(found) = self.by_path.get(&norm_path) {
                    return Some(found);
                }
            }
            let base = raw.rsplit('/').next().unwrap_or(raw).trim();
            let stem = base.strip_suffix(".app").unwrap_or(base).trim();
            if let Some(found) = self.by_exec_name.get(&stem.to_lowercase()) {
                return Some(found);
            }
        }
        None
    }
}

/// Lightweight parsed view of a DVT `applicationStateNotification:` event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppStateNotification {
    pub pid: u32,
    pub mach_absolute_time: i64,
    pub exec_name: String,
    pub app_name: String,
    pub state_description: String,
}

/// Extract the active foreground app from a DVT `mobilenotifications` snapshot.
/// Keeps only the latest state per PID and requires a `"foreground"` state description
/// (never confuses background `"Running"` daemons or `"Suspended"` apps with foreground).
pub fn extract_foreground_app_from_notifications(
    notifications: &[AppStateNotification],
    metadata: Option<&IosAppMetadataCache>,
) -> Option<ForegroundAppInfo> {
    let mut latest_by_pid: HashMap<u32, (usize, &AppStateNotification)> = HashMap::new();
    for (idx, n) in notifications.iter().enumerate() {
        let replace = match latest_by_pid.get(&n.pid) {
            None => true,
            Some((prev_idx, prev)) => {
                n.mach_absolute_time > prev.mach_absolute_time
                    || (n.mach_absolute_time == prev.mach_absolute_time && idx >= *prev_idx)
            }
        };
        if replace {
            latest_by_pid.insert(n.pid, (idx, n));
        }
    }

    let mut best: Option<(i32, i64, ForegroundAppInfo)> = None;
    for (_, n) in latest_by_pid.into_values() {
        if !n.state_description.to_lowercase().contains("foreground") {
            continue;
        }
        let meta = metadata.and_then(|c| {
            c.lookup(None, Some(&n.exec_name))
                .or_else(|| c.lookup(None, Some(&n.app_name)))
        });
        let score = if n.exec_name.to_lowercase().contains("springboard")
            || n.app_name.eq_ignore_ascii_case("SpringBoard")
        {
            10
        } else if let Some(m) = meta {
            if m.bundle_id.eq_ignore_ascii_case("com.apple.springboard") {
                10
            } else {
                50 + i32::from(m.is_removable) * 30
                    + i32::from(!m.is_internal) * 10
                    + i32::from(!m.is_hidden) * 10
            }
        } else {
            40
        };
        let info = if let Some(m) = meta {
            ForegroundAppInfo {
                bundle_id: Some(m.bundle_id.clone()),
                name: if m.name.is_empty() {
                    Some(n.app_name.clone()).filter(|s| !s.trim().is_empty())
                } else {
                    Some(m.name.clone())
                },
            }
        } else {
            let clean_name = n
                .exec_name
                .rsplit('/')
                .next()
                .and_then(|seg| seg.strip_suffix(".app").or(Some(seg)))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    let trimmed = n.app_name.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_string())
                });
            let bundle_id = clean_name
                .as_deref()
                .filter(|s| s.eq_ignore_ascii_case("SpringBoard"))
                .map(|_| "com.apple.springboard".to_string());
            ForegroundAppInfo {
                bundle_id,
                name: clean_name,
            }
        };
        if info.bundle_id.is_none() && info.name.is_none() {
            continue;
        }
        let better = match &best {
            None => true,
            Some((best_score, best_ts, _)) => {
                score > *best_score || (score == *best_score && n.mach_absolute_time >= *best_ts)
            }
        };
        if better {
            best = Some((score, n.mach_absolute_time, info));
        }
    }
    best.map(|(_, _, info)| info)
}

/// Select the minimal set of process attributes supported by the device for `sysmontap`.
pub fn select_sysmon_process_attrs(device_attrs: &[String]) -> Vec<String> {
    if device_attrs.is_empty() {
        return PREFERRED_SYSMON_ATTRS.iter().map(|s| (*s).to_string()).collect();
    }
    let selected: Vec<String> = device_attrs
        .iter()
        .filter(|attr| {
            PREFERRED_SYSMON_ATTRS
                .iter()
                .any(|want| attr.eq_ignore_ascii_case(want))
        })
        .cloned()
        .collect();
    if selected.is_empty() {
        device_attrs.to_vec()
    } else {
        selected
    }
}

#[derive(Debug, Default)]
struct ProcessRowFields {
    name: Option<String>,
    real_app_name: Option<String>,
    exec_name: Option<String>,
    comm: Option<String>,
    bundle_id: Option<String>,
    is_application: Option<bool>,
    is_foreground: bool,
}

fn value_as_non_empty_string(v: &PlistValue) -> Option<String> {
    v.as_string()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn value_as_truthy_bool(v: &PlistValue) -> bool {
    match v {
        PlistValue::Boolean(b) => *b,
        PlistValue::Integer(i) => i.as_signed().map(|n| n != 0).unwrap_or(false),
        PlistValue::Real(f) => *f != 0.0,
        _ => false,
    }
}

fn extract_fields_from_entry(entry: &PlistValue, proc_attrs: &[String]) -> Option<ProcessRowFields> {
    let mut fields = ProcessRowFields::default();
    let mut apply = |key: &str, val: &PlistValue| {
        if key.eq_ignore_ascii_case("name") {
            fields.name = value_as_non_empty_string(val);
        } else if key.eq_ignore_ascii_case("realAppName") {
            fields.real_app_name = value_as_non_empty_string(val);
        } else if key.eq_ignore_ascii_case("execName") {
            fields.exec_name = value_as_non_empty_string(val);
        } else if key.eq_ignore_ascii_case("comm") {
            fields.comm = value_as_non_empty_string(val);
        } else if key.eq_ignore_ascii_case("bundleIdentifier") || key.eq_ignore_ascii_case("appBundleID") {
            fields.bundle_id = value_as_non_empty_string(val);
        } else if key.eq_ignore_ascii_case("isApplication") {
            fields.is_application = Some(value_as_truthy_bool(val));
        } else if key.eq_ignore_ascii_case("isForegroundRunning") || key.eq_ignore_ascii_case("foregroundRunning") {
            if value_as_truthy_bool(val) {
                fields.is_foreground = true;
            }
        }
    };
    match entry {
        PlistValue::Array(vals) => {
            for (idx, val) in vals.iter().enumerate() {
                if let Some(key) = proc_attrs.get(idx) {
                    apply(key, val);
                }
            }
            Some(fields)
        }
        PlistValue::Dictionary(dict) => {
            for (key, val) in dict {
                apply(key, val);
            }
            Some(fields)
        }
        _ => None,
    }
}

fn resolve_candidate_score(fields: &ProcessRowFields, meta: Option<&IosAppMetadata>) -> i32 {
    let exec_hint = fields
        .real_app_name
        .as_deref()
        .or(fields.exec_name.as_deref())
        .or(fields.name.as_deref())
        .or(fields.comm.as_deref())
        .unwrap_or("");
    let lower_exec = exec_hint.to_lowercase();
    if lower_exec.contains("springboard") {
        return 10;
    }
    if let Some(m) = meta {
        if m.bundle_id.eq_ignore_ascii_case("com.apple.springboard") {
            return 10;
        }
        let mut score = 50;
        if m.is_removable {
            score += 30;
        }
        if !m.is_internal {
            score += 10;
        }
        if !m.is_hidden {
            score += 10;
        }
        return score;
    }
    if fields.is_application == Some(true) {
        return 40;
    }
    20
}

/// Extract the active foreground app from a DVT `SysmontapSample`, enriching with cached
/// `AppServiceClient::list_apps` metadata when available.
pub fn extract_foreground_app_from_sysmontap(
    sample: &SysmontapSample,
    proc_attrs: &[String],
    metadata: Option<&IosAppMetadataCache>,
) -> Option<ForegroundAppInfo> {
    let processes = sample.processes.as_ref()?;
    let mut best: Option<(i32, ForegroundAppInfo)> = None;

    for (_pid, entry) in processes {
        let Some(fields) = extract_fields_from_entry(entry, proc_attrs) else {
            continue;
        };
        if !fields.is_foreground {
            continue;
        }
        let exec_candidate = fields
            .real_app_name
            .as_deref()
            .or(fields.exec_name.as_deref())
            .or(fields.name.as_deref())
            .or(fields.comm.as_deref());
        let meta = metadata.and_then(|c| c.lookup(fields.bundle_id.as_deref(), exec_candidate));
        let score = resolve_candidate_score(&fields, meta);
        let info = if let Some(m) = meta {
            ForegroundAppInfo {
                bundle_id: Some(m.bundle_id.clone()),
                name: if m.name.is_empty() {
                    fields.name.clone().or_else(|| exec_candidate.map(str::to_string))
                } else {
                    Some(m.name.clone())
                },
            }
        } else {
            let name = fields
                .name
                .clone()
                .or_else(|| fields.comm.clone())
                .or_else(|| {
                    fields
                        .real_app_name
                        .as_deref()
                        .map(|p| p.rsplit('/').next().unwrap_or(p).to_string())
                })
                .or_else(|| {
                    fields
                        .exec_name
                        .as_deref()
                        .map(|p| p.rsplit('/').next().unwrap_or(p).to_string())
                });
            let bundle_id = fields.bundle_id.clone().or_else(|| {
                let candidate = name.as_deref()?;
                if candidate.eq_ignore_ascii_case("SpringBoard") {
                    Some("com.apple.springboard".to_string())
                } else {
                    None
                }
            });
            ForegroundAppInfo { bundle_id, name }
        };
        if info.bundle_id.is_none() && info.name.is_none() {
            continue;
        }
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, info));
        }
    }

    best.map(|(_, info)| info)
}

/// Parse JSON body from WebDriverAgent `GET /wda/activeAppInfo`.
pub fn parse_wda_active_app_info_json(raw: &str) -> Option<ForegroundAppInfo> {
    let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
    let val = parsed.get("value").unwrap_or(&parsed);
    let bundle_id = val
        .get("bundleId")
        .or_else(|| val.get("bundleID"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let name = val
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if bundle_id.is_none() && name.is_none() {
        return None;
    }
    Some(ForegroundAppInfo { bundle_id, name })
}

/// Query WebDriverAgent `GET /wda/activeAppInfo` over an `IdeviceProvider` (bounded timeout).
pub async fn query_wda_foreground_app(
    provider: &dyn IdeviceProvider,
) -> Result<Option<ForegroundAppInfo>, String> {
    let idevice = tokio::time::timeout(WDA_ACTIVE_APP_TIMEOUT, provider.connect(DEFAULT_WDA_PORT))
        .await
        .map_err(|_| "ios_wda_active_app_connect_timeout".to_string())?
        .map_err(|e| format!("ios_wda_active_app_connect_failed: {e}"))?;
    let Some(mut stream) = idevice.get_socket() else {
        return Ok(None);
    };
    let req = b"GET /wda/activeAppInfo HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    let res = tokio::time::timeout(WDA_ACTIVE_APP_TIMEOUT, async move {
        stream
            .write_all(req)
            .await
            .map_err(|e| format!("ios_wda_active_app_write_failed: {e}"))?;
        let mut buf = Vec::with_capacity(2048);
        let mut chunk = [0u8; 1024];
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() >= 64 * 1024 {
                        break;
                    }
                }
                Err(e) => return Err(format!("ios_wda_active_app_read_failed: {e}")),
            }
        }
        Ok::<Vec<u8>, String>(buf)
    })
    .await
    .map_err(|_| "ios_wda_active_app_timeout".to_string())??;

    let text = String::from_utf8_lossy(&res);
    let Some((headers, body)) = text.split_once("\r\n\r\n") else {
        return Ok(None);
    };
    let status_line = headers.lines().next().unwrap_or("");
    if !status_line.contains(" 200 ") && !status_line.ends_with(" 200") {
        return Ok(None);
    }
    Ok(parse_wda_active_app_info_json(body.trim()))
}

pub(super) async fn refresh_app_metadata_if_needed(
    link: &mut super::ios_coredevice::CoreDeviceTunnelLink,
    handshake: &idevice::services::rsd::RsdHandshake,
    has_app_service: bool,
    cache: &mut Option<IosAppMetadataCache>,
) {
    if !has_app_service {
        return;
    }
    if cache.as_ref().is_some_and(|c| c.is_fresh(Instant::now())) {
        return;
    }
    let Ok(stream) = super::ios_coredevice::open_service_stream(
        link,
        handshake,
        super::ios_coredevice::SVC_APPSERVICE,
    )
    .await
    else {
        return;
    };
    let Ok(Ok(mut client)) = tokio::time::timeout(
        super::ios_coredevice::RSD_OP_TIMEOUT,
        <idevice::services::core_device::AppServiceClient<super::ios_coredevice::RsdStream> as idevice::RsdService>::from_stream(stream),
    )
    .await
    else {
        return;
    };
    if let Ok(Ok(entries)) = tokio::time::timeout(
        Duration::from_millis(2500),
        client.list_apps(true, true, true, true, true),
    )
    .await
    {
        *cache = Some(IosAppMetadataCache::from_entries(&entries, Instant::now()));
    }
}

pub(super) async fn query_dvt_foreground_app(
    link: &mut super::ios_coredevice::CoreDeviceTunnelLink,
    handshake: &idevice::services::rsd::RsdHandshake,
    has_app_service: bool,
    has_dvt_servicehub: bool,
    cache: &mut Option<IosAppMetadataCache>,
) -> Result<Option<ForegroundAppInfo>, String> {
    use idevice::services::dvt::device_info::DeviceInfoClient;
    use idevice::services::dvt::notifications::NotificationsClient;
    use idevice::services::dvt::remote_server::RemoteServerClient;
    use idevice::services::dvt::sysmontap::{SysmontapClient, SysmontapConfig};
    use idevice::RsdService;

    if !has_dvt_servicehub {
        return Err("ios_coredevice_dvt_unavailable".to_string());
    }
    refresh_app_metadata_if_needed(link, handshake, has_app_service, cache).await;
    let metadata = cache.as_ref();

    // Primary path: DVT `mobilenotifications` immediately emits the live
    // `applicationStateNotification:` snapshot (~250-400ms) including `Foreground Running`.
    let stream = super::ios_coredevice::open_service_stream(
        link,
        handshake,
        super::ios_coredevice::SVC_DVT_SERVICEHUB,
    )
    .await?;
    let mut remote = tokio::time::timeout(
        super::ios_coredevice::RSD_OP_TIMEOUT,
        <RemoteServerClient<super::ios_coredevice::RsdStream> as RsdService>::from_stream(stream),
    )
    .await
    .map_err(|_| "ios_dvt_connect_timeout".to_string())?
    .map_err(|e| format!("ios_dvt_connect_failed: {e}"))?;
    tokio::time::timeout(super::ios_coredevice::RSD_OP_TIMEOUT, remote.read_message(0))
        .await
        .map_err(|_| "ios_dvt_handshake_timeout".to_string())?
        .map_err(|e| format!("ios_dvt_handshake_failed: {e}"))?;

    if let Ok(Ok(mut notif)) = tokio::time::timeout(
        super::ios_coredevice::RSD_OP_TIMEOUT,
        NotificationsClient::new(&mut remote),
    )
    .await
    {
        let burst_res: Result<Vec<AppStateNotification>, String> = async {
            tokio::time::timeout(NOTIFICATIONS_BURST_DEADLINE, notif.start_notifications())
                .await
                .map_err(|_| "ios_dvt_notif_start_timeout".to_string())?
                .map_err(|e| format!("ios_dvt_notif_start_failed: {e}"))?;
            let deadline = tokio::time::Instant::now() + NOTIFICATIONS_BURST_DEADLINE;
            let mut events = Vec::new();
            for _ in 0..NOTIFICATIONS_MAX_MESSAGES {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let wait = remaining.min(NOTIFICATIONS_IDLE_TIMEOUT);
                match tokio::time::timeout(wait, notif.get_notification()).await {
                    Ok(Ok(info)) => {
                        if info.notification_type == "applicationStateNotification:" {
                            events.push(AppStateNotification {
                                pid: info.pid,
                                mach_absolute_time: info.mach_absolute_time,
                                exec_name: info.exec_name,
                                app_name: info.app_name,
                                state_description: info.state_description,
                            });
                        }
                    }
                    Ok(Err(_)) | Err(_) => break,
                }
            }
            Ok(events)
        }
        .await;
        let _ = tokio::time::timeout(NOTIFICATIONS_STOP_TIMEOUT, notif.stop_notifications()).await;
        if let Ok(events) = burst_res {
            if let Some(fg) = extract_foreground_app_from_notifications(&events, metadata) {
                return Ok(Some(fg));
            }
            if !events.is_empty() {
                // Device responded with live state snapshot and no app is foreground (e.g. Home/Lock).
                return Ok(None);
            }
        }
    }

    // Secondary fallback: DVT `sysmontap` on iOS builds that expose `isForegroundRunning`.
    let available = {
        let mut dev_info = tokio::time::timeout(
            super::ios_coredevice::RSD_OP_TIMEOUT,
            DeviceInfoClient::new(&mut remote),
        )
        .await
        .map_err(|_| "ios_dvt_deviceinfo_timeout".to_string())?
        .map_err(|e| format!("ios_dvt_deviceinfo_failed: {e}"))?;
        tokio::time::timeout(
            super::ios_coredevice::RSD_OP_TIMEOUT,
            dev_info.sysmon_process_attributes(),
        )
        .await
        .map_err(|_| "ios_dvt_sysmon_attrs_timeout".to_string())?
        .unwrap_or_default()
    };
    let has_fg_attr = available.iter().any(|a| {
        a.eq_ignore_ascii_case("isForegroundRunning") || a.eq_ignore_ascii_case("foregroundRunning")
    });
    if !has_fg_attr {
        return Ok(None);
    }
    let proc_attrs = select_sysmon_process_attrs(&available);

    let mut tap = tokio::time::timeout(
        super::ios_coredevice::RSD_OP_TIMEOUT,
        SysmontapClient::new(&mut remote),
    )
    .await
    .map_err(|_| "ios_dvt_sysmontap_connect_timeout".to_string())?
    .map_err(|e| format!("ios_dvt_sysmontap_connect_failed: {e}"))?;

    let cfg = SysmontapConfig {
        interval_ms: SYSMONTAP_INTERVAL_MS,
        process_attributes: proc_attrs.clone(),
        system_attributes: Vec::new(),
    };
    let sample_res: Result<Option<ForegroundAppInfo>, String> = async {
        tokio::time::timeout(super::ios_coredevice::RSD_OP_TIMEOUT, tap.set_config(&cfg))
            .await
            .map_err(|_| "ios_dvt_sysmontap_config_timeout".to_string())?
            .map_err(|e| format!("ios_dvt_sysmontap_config_failed: {e}"))?;
        tokio::time::timeout(SYSMONTAP_SAMPLE_DEADLINE, tap.start())
            .await
            .map_err(|_| "ios_dvt_sysmontap_start_timeout".to_string())?
            .map_err(|e| format!("ios_dvt_sysmontap_start_failed: {e}"))?;

        let deadline = tokio::time::Instant::now() + SYSMONTAP_SAMPLE_DEADLINE;
        let mut found = None;
        for _ in 0..SYSMONTAP_MAX_SAMPLES {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let sample = tokio::time::timeout(remaining, tap.next_sample())
                .await
                .map_err(|_| "ios_dvt_sysmontap_sample_timeout".to_string())?
                .map_err(|e| format!("ios_dvt_sysmontap_sample_failed: {e}"))?;
            if sample.processes.as_ref().is_some_and(|p| !p.is_empty()) {
                found = extract_foreground_app_from_sysmontap(&sample, &proc_attrs, metadata);
                if found.is_some() {
                    break;
                }
            }
        }
        Ok(found)
    }
    .await;

    let _ = tokio::time::timeout(SYSMONTAP_STOP_TIMEOUT, tap.stop()).await;
    sample_res
}

/// Probe foreground app over USB/Wi-Fi transports without bloating `ios.rs`.
pub(crate) async fn probe_usb_foreground_app(
    coredevice: &super::ios_coredevice::CoreDeviceSessionManager,
    device_id: &str,
    usb_provider: idevice::provider::UsbmuxdProvider,
) -> Result<Option<ForegroundAppInfo>, String> {
    let provider = super::ios_coredevice::IosProvider::Usb(usb_provider.clone());
    if let Ok(Some(app)) = query_wda_foreground_app(&provider).await {
        return Ok(Some(app));
    }
    match coredevice
        .foreground_app(
            device_id.to_string(),
            super::ios_coredevice::CoreDeviceTransport::Usb(usb_provider),
        )
        .await
    {
        Ok(app) => Ok(app),
        Err(_) => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_meta(bundle_id: &str, name: &str, path: &str, removable: bool) -> IosAppMetadata {
        IosAppMetadata::from_app_list_entry(&AppListEntry {
            is_removable: removable,
            name: name.to_string(),
            is_first_party: !removable,
            path: path.to_string(),
            bundle_identifier: bundle_id.to_string(),
            is_developer_app: false,
            bundle_version: Some("1.0".into()),
            is_internal: false,
            is_hidden: false,
            is_app_clip: false,
            version: Some("1.0".into()),
        })
    }

    #[test]
    fn sysmontap_array_row_enriches_display_name_and_bundle_id() {
        let now = Instant::now();
        let cache = IosAppMetadataCache::from_metadata(
            vec![
                sample_meta("com.taobao.taobao4iphone", "淘宝", "/var/containers/Bundle/Application/1/Taobao4iPhone.app", true),
                sample_meta("codes.im.ios", "IM.codes", "/var/containers/Bundle/Application/2/App.app", true),
            ],
            now,
        );
        let attrs = vec![
            "pid".to_string(),
            "name".to_string(),
            "realAppName".to_string(),
            "isApplication".to_string(),
            "isForegroundRunning".to_string(),
        ];
        let mut procs = plist::Dictionary::new();
        procs.insert(
            "100".into(),
            PlistValue::Array(vec![
                PlistValue::Integer(100.into()),
                PlistValue::String("SpringBoard".into()),
                PlistValue::String("/System/Library/CoreServices/SpringBoard.app/SpringBoard".into()),
                PlistValue::Boolean(false),
                PlistValue::Boolean(true),
            ]),
        );
        procs.insert(
            "452".into(),
            PlistValue::Array(vec![
                PlistValue::Integer(452.into()),
                PlistValue::String("Taobao4iPhone".into()),
                PlistValue::String("/var/containers/Bundle/Application/1/Taobao4iPhone.app/Taobao4iPhone".into()),
                PlistValue::Boolean(true),
                PlistValue::Boolean(true),
            ]),
        );
        let sample = SysmontapSample {
            processes: Some(procs),
            system: None,
            system_cpu_usage: None,
        };
        let app = extract_foreground_app_from_sysmontap(&sample, &attrs, Some(&cache))
            .expect("should identify foreground Taobao app");
        assert_eq!(app.bundle_id.as_deref(), Some("com.taobao.taobao4iphone"));
        assert_eq!(app.name.as_deref(), Some("淘宝"));
    }

    #[test]
    fn sysmontap_dict_row_handles_missing_metadata() {
        let mut row = plist::Dictionary::new();
        row.insert("name".into(), PlistValue::String("Aweme".into()));
        row.insert("isForegroundRunning".into(), PlistValue::Integer(1.into()));
        row.insert("isApplication".into(), PlistValue::Boolean(true));
        row.insert("bundleIdentifier".into(), PlistValue::String("com.ss.iphone.ugc.Aweme".into()));
        let mut procs = plist::Dictionary::new();
        procs.insert("999".into(), PlistValue::Dictionary(row));
        let sample = SysmontapSample {
            processes: Some(procs),
            system: None,
            system_cpu_usage: None,
        };
        let app = extract_foreground_app_from_sysmontap(&sample, &[], None).unwrap();
        assert_eq!(app.bundle_id.as_deref(), Some("com.ss.iphone.ugc.Aweme"));
        assert_eq!(app.name.as_deref(), Some("Aweme"));
    }

    #[test]
    fn notifications_extract_foreground_running_respects_transitions_and_disambiguates_app_paths() {
        let now = Instant::now();
        let cache = IosAppMetadataCache::from_metadata(
            vec![
                sample_meta(
                    "codes.im.ios",
                    "IM.codes",
                    "/private/var/containers/Bundle/Application/AAA/App.app",
                    true,
                ),
                sample_meta(
                    "com.other.app",
                    "OtherApp",
                    "/private/var/containers/Bundle/Application/BBB/App.app",
                    true,
                ),
            ],
            now,
        );
        let events = vec![
            AppStateNotification {
                pid: 100,
                mach_absolute_time: 10,
                exec_name: "/private/var/containers/Bundle/Application/AAA/App.app".into(),
                app_name: "App".into(),
                state_description: "Foreground Running".into(),
            },
            AppStateNotification {
                pid: 100,
                mach_absolute_time: 20,
                exec_name: "/private/var/containers/Bundle/Application/AAA/App.app".into(),
                app_name: "App".into(),
                state_description: "Suspended".into(),
            },
            AppStateNotification {
                pid: 200,
                mach_absolute_time: 25,
                exec_name: "/var/containers/Bundle/Application/BBB/App.app/App".into(),
                app_name: "App".into(),
                state_description: "Foreground Running".into(),
            },
            AppStateNotification {
                pid: 300,
                mach_absolute_time: 30,
                exec_name: "/Applications/Family.app".into(),
                app_name: "Family".into(),
                state_description: "Running".into(),
            },
        ];
        let fg = extract_foreground_app_from_notifications(&events, Some(&cache)).unwrap();
        assert_eq!(fg.bundle_id.as_deref(), Some("com.other.app"));
        assert_eq!(fg.name.as_deref(), Some("OtherApp"));

        // Background "Running" daemon alone must NOT be misclassified as foreground.
        let bg_only = vec![events[3].clone()];
        assert!(extract_foreground_app_from_notifications(&bg_only, Some(&cache)).is_none());
    }

    #[test]
    fn wda_active_app_info_parses_bundle_and_name() {
        let raw = r#"{"value":{"pid":123,"name":"IM.codes","bundleId":"codes.im.ios"},"sessionId":null}"#;
        let app = parse_wda_active_app_info_json(raw).unwrap();
        assert_eq!(app.bundle_id.as_deref(), Some("codes.im.ios"));
        assert_eq!(app.name.as_deref(), Some("IM.codes"));
        assert!(parse_wda_active_app_info_json(r#"{"value":{"bundleId":"","name":"   "}}"#).is_none());
    }
}
