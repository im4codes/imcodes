//! JSON-RPC stdio protocol types shared with `apps/pc-app`.

use crate::actions::{ActionExecutionResult, NotifySessionEvent};
use crate::bluetooth::PairedBluetoothDevice;
use crate::config::{AutomationAction, LocalAutomationConfig, PhoneKeywordRule};
use crate::keyword_watcher::KeywordMatch;
use crate::phone::PhoneDeviceInfo;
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
    Shutdown {
        #[serde(default)]
        id: Option<String>,
    },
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
