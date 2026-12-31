//! JSON-RPC stdio protocol types shared with `apps/pc-app`.

use crate::actions::{ActionExecutionResult, NotifySessionEvent};
use crate::bluetooth::{PairedBluetoothDevice, ProximityStatus};
use crate::config::{AutomationAction, LocalAutomationConfig, PhoneKeywordRule};
use crate::keyword_watcher::{DetectionSource, KeywordMatch, RecognizedTextEntry};
use crate::phone::ios_remote_pairing::IosWifiPairMode;
use crate::phone::{ForegroundAppInfo, PhoneDeviceInfo};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum RpcCommand {
    GetState {
        #[serde(default)]
        id: Option<String>,
    },
    UpdateConfig {
        #[serde(default)]
        id: Option<String>,
        config: LocalAutomationConfig,
    },
    UpsertRule {
        #[serde(default)]
        id: Option<String>,
        rule: PhoneKeywordRule,
    },
    DeleteRule {
        #[serde(default)]
        id: Option<String>,
        #[serde(alias = "ruleId")]
        rule_id: String,
    },
    RefreshDevices {
        #[serde(default)]
        id: Option<String>,
    },
    NotifyPcLockState {
        #[serde(default)]
        id: Option<String>,
        locked: bool,
    },
    TriggerActionTest {
        #[serde(default)]
        id: Option<String>,
        actions: Vec<AutomationAction>,
    },
    PairIosWifi {
        #[serde(default)]
        id: Option<String>,
        #[serde(default, alias = "deviceId")]
        device_id: Option<String>,
        #[serde(default)]
        mode: IosWifiPairMode,
        #[serde(default, alias = "timeoutSec")]
        timeout_sec: Option<u64>,
        #[serde(default, alias = "hostName")]
        host_name: Option<String>,
    },
    GetForegroundApp {
        #[serde(default)]
        id: Option<String>,
        #[serde(alias = "deviceId")]
        device_id: String,
    },
    Shutdown {
        #[serde(default)]
        id: Option<String>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuleStatus {
    pub rule_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_triggered_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_matched_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_action_ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_action_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scan_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_source: Option<DetectionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_orientation: Option<String>,
    #[serde(default)]
    pub last_scan_total_hits: usize,
    #[serde(default)]
    pub last_recognized_texts: Vec<RecognizedTextEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground_app: Option<ForegroundAppInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_filter_status: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum RpcEvent {
    StateSnapshot {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        config: LocalAutomationConfig,
        pc_locked: bool,
        bluetooth_devices: Vec<PairedBluetoothDevice>,
        phone_devices: Vec<PhoneDeviceInfo>,
        #[serde(default)]
        rule_statuses: Vec<RuleStatus>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proximity_status: Option<ProximityStatus>,
    },
    ProximityStatus {
        status: ProximityStatus,
    },
    RuleStatus {
        status: RuleStatus,
    },
    BluetoothDevices {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        devices: Vec<PairedBluetoothDevice>,
    },
    PhoneDevices {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        devices: Vec<PhoneDeviceInfo>,
    },
    RuleTriggered {
        rule_id: String,
        device_id: String,
        matched: KeywordMatch,
    },
    ActionResult {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        trigger: String,
        results: Vec<ActionExecutionResult>,
    },
    NotifySession {
        payload: NotifySessionEvent,
    },
    ProximityUnlockBlocked {
        reason: String,
        detail: String,
    },
    IosWifiPairingStatus {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        udid: Option<String>,
        mode: String,
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        pin: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    ForegroundAppResult {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        device_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        foreground_app: Option<ForegroundAppInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Ack {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Log {
        level: String,
        message: String,
    },
}
