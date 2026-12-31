/**
 * Canonical shared contract for local desktop automation:
 * - Paired Bluetooth proximity lock/unlock + PC lock/unlock actions
 * - Phone screen custom keyword triggers + custom actions
 * - PC App IPC channel names & renderer-safe state snapshots
 *
 * Strictly neutral, general-purpose terminology («custom keyword» + «custom action»).
 * Sensitive secrets (proximity unlock authorizationGrant / bearer token) are NEVER
 * part of any renderer-facing state type.
 */

export const PC_APP_LOCAL_AUTOMATION_CHANNELS = Object.freeze({
  getState: 'imcodes:pc-local-automation:get-state',
  updateConfig: 'imcodes:pc-local-automation:update-config',
  upsertRule: 'imcodes:pc-local-automation:upsert-rule',
  deleteRule: 'imcodes:pc-local-automation:delete-rule',
  refreshDevices: 'imcodes:pc-local-automation:refresh-devices',
  setProximityUnlockEnabled: 'imcodes:pc-local-automation:set-proximity-unlock-enabled',
  getProximityPairQr: 'imcodes:pc-local-automation:get-proximity-pair-qr',
  clearProximityPairSecret: 'imcodes:pc-local-automation:clear-proximity-pair-secret',
  openBluetoothSettings: 'imcodes:pc-local-automation:open-bluetooth-settings',
  testAction: 'imcodes:pc-local-automation:test-action',
  pairIosWifi: 'imcodes:pc-local-automation:pair-ios-wifi',
  getPhoneForegroundApp: 'imcodes:pc-local-automation:get-phone-foreground-app',
  changed: 'imcodes:pc-local-automation:changed',
  notifySession: 'imcodes:pc-local-automation:notify-session',
} as const);

export const LOCAL_AUTOMATION_IOS_WIFI_PAIR_MODES = Object.freeze(['auto', 'usb', 'wireless'] as const);
export type LocalAutomationIosWifiPairMode = (typeof LOCAL_AUTOMATION_IOS_WIFI_PAIR_MODES)[number];

export const LOCAL_AUTOMATION_IOS_WIFI_PAIRING_PHASES = Object.freeze([
  'started',
  'pin_ready',
  'paired',
  'failed',
] as const);
export type LocalAutomationIosWifiPairingPhase = (typeof LOCAL_AUTOMATION_IOS_WIFI_PAIRING_PHASES)[number];

export const LOCAL_AUTOMATION_PHONE_STATUS = Object.freeze({
  coredeviceReady: 'coredevice_ready',
  wdaReady: 'wda_ready',
  wifiPairingRequired: 'wifi_pairing_required',
  wifiUnreachable: 'wifi_unreachable',
  usbRequiredForTouch: 'usb_required_for_touch',
} as const);
export type LocalAutomationPhoneStatus =
  (typeof LOCAL_AUTOMATION_PHONE_STATUS)[keyof typeof LOCAL_AUTOMATION_PHONE_STATUS];

export const LOCAL_AUTOMATION_APP_FILTER_STATUS = Object.freeze({
  foregroundUnavailable: 'app_filter_foreground_unavailable',
  blocked: 'blocked',
  notAllowed: 'not_allowed',
} as const);
export type LocalAutomationAppFilterStatus =
  (typeof LOCAL_AUTOMATION_APP_FILTER_STATUS)[keyof typeof LOCAL_AUTOMATION_APP_FILTER_STATUS];

export const LOCAL_AUTOMATION_OPEN_EVENT = 'imcodes:open-local-automation' as const;
export const LOCAL_AUTOMATION_OPEN_PENDING_KEY = '__imcodes_pending_open_local_automation__' as const;
export const BLE_COMPANION_DEVICE_ID = 'ble:imcodes-companion' as const;

export const LOCAL_AUTOMATION_DEFAULTS = Object.freeze({
  configVersion: 1,
  btPollIntervalMs: 2000,
  minBtPollIntervalMs: 1000,
  maxBtPollIntervalMs: 15_000,
  btLockThresholdDbm: -90,
  btUnlockThresholdDbm: -58,
  btConsecutiveWeakCount: 3,
  btConsecutiveNearCount: 2,
  btCooldownSeconds: 30,
  deviceUnlockProofTimeoutMs: 4000,
  minDeviceUnlockProofTimeoutMs: 1000,
  maxDeviceUnlockProofTimeoutMs: 10_000,
  phoneCheckIntervalSec: 3.0,
  minPhoneCheckIntervalSec: 0.5,
  maxPhoneCheckIntervalSec: 30.0,
  phoneCooldownSec: 3.0,
  scanPercent: 15,
  actionTimeoutSec: 10,
  maxActionTimeoutSec: 120,
  iosWifiPairDefaultTimeoutSec: 60,
  iosWifiPairMinTimeoutSec: 5,
  iosWifiPairMaxTimeoutSec: 300,
  iosWifiPairRpcTimeoutBufferSec: 15,
  maxAppFilterEntries: 64,
  maxAppFilterEntryChars: 128,
} as const);

export type LocalAutomationBtLockMode = 'any' | 'all';
export type LocalAutomationDetectionMode = 'ui_text' | 'ocr' | 'ui_text_then_ocr';
export type LocalAutomationMatchMode = 'any' | 'all' | 'regex';
export type LocalAutomationPhonePlatform = 'ios' | 'android';

export type LocalAutomationPhoneGestureKind =
  | 'swipe_up'
  | 'swipe_down'
  | 'swipe_left'
  | 'swipe_right'
  | 'tap_matched'
  | 'tap_xy'
  | 'key_home'
  | 'key_back';

export type LocalAutomationScanRegion =
  | { kind: 'bottom_percent'; percent: number }
  | { kind: 'top_percent'; percent: number }
  | { kind: 'full' }
  | { kind: 'rect'; x: number; y: number; w: number; h: number };

export type LocalAutomationAction =
  | { type: 'lock_pc' }
  | { type: 'unlock_pc' }
  | { type: 'lock_phone'; devicePlatform: LocalAutomationPhonePlatform; deviceId: string }
  | {
    type: 'phone_gesture';
    devicePlatform: LocalAutomationPhonePlatform;
    deviceId: string;
    gesture: LocalAutomationPhoneGestureKind;
    x?: number | null;
    y?: number | null;
  }
  | { type: 'run_command'; command: string; args?: string[]; timeoutSec?: number }
  | {
    type: 'webhook';
    url: string;
    headers?: Record<string, string>;
    bodyTemplate?: string;
    timeoutSec?: number;
  }
  | {
    type: 'notify_session';
    sessionName?: string | null;
    serverId?: string | null;
    messageTemplate: string;
  };

export interface LocalAutomationBluetoothConfig {
  enabled: boolean;
  pollIntervalMs: number;
  lockDeviceIds: string[];
  unlockDeviceIds: string[];
  lockMode: LocalAutomationBtLockMode;
  lockThresholdDbm: number;
  unlockThresholdDbm: number;
  triggerOnSignalLost: boolean;
  consecutiveWeakCount: number;
  consecutiveNearCount: number;
  cooldownSeconds: number;
  autoUnlockEnabled: boolean;
  requireDeviceUnlocked: boolean;
  keepAwakeWhileNear: boolean;
  deviceUnlockProofTimeoutMs: number;
  lockActions: LocalAutomationAction[];
  unlockActions: LocalAutomationAction[];
}

export interface LocalAutomationPhoneKeywordRule {
  id: string;
  name: string;
  enabled: boolean;
  devicePlatform: LocalAutomationPhonePlatform | null;
  deviceId: string | null;
  detectionMode: LocalAutomationDetectionMode;
  checkIntervalSec: number;
  cooldownSec: number;
  pauseWhenPcLocked: boolean;
  scanRegion: LocalAutomationScanRegion;
  matchMode: LocalAutomationMatchMode;
  keywords: string[];
  excludeKeywords: string[];
  allowedApps?: string[];
  blockedApps?: string[];
  actions: LocalAutomationAction[];
}

export interface LocalAutomationConfig {
  version: number;
  bluetooth: LocalAutomationBluetoothConfig;
  pcLockActions: LocalAutomationAction[];
  pcUnlockActions: LocalAutomationAction[];
  phoneKeywordRules: LocalAutomationPhoneKeywordRule[];
}

export interface PairedBluetoothDeviceInfo {
  id: string;
  name: string;
  paired: boolean;
  connected: boolean;
  rssi?: number | null;
  minorType?: string | null;
}

export interface ConnectedPhoneDeviceInfo {
  platform: LocalAutomationPhonePlatform;
  id: string;
  name: string;
  connected: boolean;
  status?: string | null;
  osVersion?: string | null;
  capabilities: string[];
}

export interface LocalAutomationRecognizedTextEntry {
  text: string;
  bbox: [number, number, number, number];
  confidence?: number;
  matched?: boolean;
}

export type LocalAutomationDetectionSource = 'ui_text' | 'ocr';

export type LocalAutomationScreenOrientation =
  | 'portrait'
  | 'landscape_left'
  | 'landscape_right'
  | 'portrait_upside_down';

export interface LocalAutomationForegroundAppInfo {
  bundleId?: string | null;
  name?: string | null;
}

export interface LocalAutomationRuleStatus {
  ruleId: string;
  lastError?: string | null;
  lastTriggeredAtMs?: number | null;
  lastMatchedText?: string | null;
  lastActionOk?: boolean | null;
  lastActionDetail?: string | null;
  lastScanAtMs?: number | null;
  lastSource?: LocalAutomationDetectionSource | null;
  lastOrientation?: LocalAutomationScreenOrientation | string | null;
  lastScanTotalHits?: number;
  lastRecognizedTexts?: LocalAutomationRecognizedTextEntry[];
  foregroundApp?: LocalAutomationForegroundAppInfo | null;
  appFilterStatus?: LocalAutomationAppFilterStatus | string | null;
}

export interface LocalAutomationActionResult {
  index: number;
  actionType: string;
  ok: boolean;
  detail: string;
}

export interface LocalAutomationNotifySessionEvent {
  sessionName?: string | null;
  serverId?: string | null;
  message: string;
}

export interface LocalProximityUnlockReadiness {
  supported: boolean;
  enabled: boolean;
  autoUnlockConfigured: boolean;
  edgeReachable: boolean;
}

export type LocalAutomationUnavailableReason =
  | 'binary_missing'
  | 'helper_exited'
  | 'spawn_failed'
  | 'unsupported_platform';

export type LocalAutomationProximityErrorCode =
  | 'edge_unreachable'
  | 'edge_binary_missing'
  | 'elevation_declined'
  | 'admin_required'
  | 'grant_failed'
  | 'screen_locked'
  | 'remote_control_locked'
  | 'proximity_authorization_required'
  | 'unsupported_platform'
  | 'auto_unlock_not_configured'
  | 'request_failed';

export type LocalAutomationUnlockBlockReason = 'phone_locked' | 'proof_failed';

export type LocalAutomationBleState =
  | 'ready'
  | 'scanning'
  | 'unauthorized'
  | 'powered_off'
  | 'unavailable'
  | 'disabled';

export type LocalAutomationProximityDeviceVerdict =
  | 'healthy'
  | 'near'
  | 'weak'
  | 'lost'
  | 'idle_no_rssi'
  | 'unpaired'
  | 'ignored';

export interface LocalAutomationProximityDeviceStatus {
  id: string;
  name: string;
  source: 'classic' | 'ble_companion';
  connected: boolean;
  rssi?: number | null;
  verdict: LocalAutomationProximityDeviceVerdict;
  inLockList: boolean;
  inUnlockList: boolean;
}

export type LocalAutomationProximityEventKind =
  | 'lock_triggered'
  | 'unlock_triggered'
  | 'unlock_blocked'
  | 'lock_error'
  | 'unlock_error';

export interface LocalAutomationProximityLastEvent {
  kind: LocalAutomationProximityEventKind;
  atMs: number;
  ok: boolean;
  detail: string;
}

export interface LocalAutomationProximityStatus {
  pcLocked: boolean;
  bleState: LocalAutomationBleState;
  bleError?: string | null;
  bleCompanionSeen: boolean;
  bleCompanionRssi?: number | null;
  bleCompanionLastSeenMs?: number | null;
  bleCompanionVerified: boolean;
  bleCompanionName?: string | null;
  armedForLock: boolean;
  weakStreak: number;
  weakThresholdCount: number;
  nearStreak: number;
  nearThresholdCount: number;
  cooldownRemainingSec: number;
  keepAwakeActive?: boolean;
  devices: LocalAutomationProximityDeviceStatus[];
  lastEvent?: LocalAutomationProximityLastEvent | null;
}

export type LocalAutomationProximityPairQrResult =
  | { ok: true; uri: string; pcId: string; pcName: string }
  | { ok: false; error: string };

export interface LocalAutomationIosWifiPairingState {
  active: boolean;
  udid?: string | null;
  mode: LocalAutomationIosWifiPairMode | string;
  status: LocalAutomationIosWifiPairingPhase;
  pin?: string | null;
  error?: string | null;
  updatedAtMs: number;
}

export interface LocalAutomationPairIosWifiOptions {
  deviceId?: string | null;
  mode?: LocalAutomationIosWifiPairMode;
  timeoutSec?: number;
  hostName?: string | null;
}

export interface LocalAutomationState {
  available: boolean;
  running: boolean;
  reason: LocalAutomationUnavailableReason | null;
  helperPath: string | null;
  configPath: string | null;
  config: LocalAutomationConfig;
  pcLocked: boolean;
  bluetoothDevices: PairedBluetoothDeviceInfo[];
  phoneDevices: ConnectedPhoneDeviceInfo[];
  iosWifiPairing?: LocalAutomationIosWifiPairingState | null;
  ruleStatuses?: LocalAutomationRuleStatus[];
  proximityStatus?: LocalAutomationProximityStatus | null;
  proximityUnlockEnabled: boolean;
  proximityUnlock: LocalProximityUnlockReadiness;
  proximityUnlockProofPaired: boolean;
  lastUnlockBlockReason: LocalAutomationUnlockBlockReason | null;
  lastUnlockBlockDetail: string | null;
  lastError: string | null;
}

export type LocalAutomationCommandResult =
  | { ok: true; state?: LocalAutomationState; results?: LocalAutomationActionResult[] }
  | { ok: false; error: string };

export type LocalAutomationForegroundAppResult =
  | { ok: true; foregroundApp: LocalAutomationForegroundAppInfo }
  | { ok: false; error: string };

export const APP_FILTER_DELIMITER_RE = /[\n,，;；]+/u;

export function parseAppFilterList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(APP_FILTER_DELIMITER_RE)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Append a detected foreground app's `bundleId` and `name` as separate lines
 * (never space-joined), deduplicating each entry case-insensitively against
 * existing lines/entries.
 */
export function appendForegroundAppToFilterText(
  currentText: string,
  app: LocalAutomationForegroundAppInfo,
): { nextText: string; added: boolean; addedEntries: string[] } {
  const candidates: string[] = [];
  const candidateSeen = new Set<string>();
  for (const raw of [app.bundleId, app.name]) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (candidateSeen.has(key)) continue;
    candidateSeen.add(key);
    candidates.push(trimmed);
  }
  if (candidates.length === 0) {
    return { nextText: currentText, added: false, addedEntries: [] };
  }

  const existingKeys = new Set(parseAppFilterList(currentText).map((entry) => entry.toLowerCase()));
  const addedEntries = candidates.filter((entry) => !existingKeys.has(entry.toLowerCase()));
  if (addedEntries.length === 0) {
    return { nextText: currentText, added: false, addedEntries: [] };
  }

  const trimmedCurrent = currentText.trim();
  const nextText = trimmedCurrent
    ? `${trimmedCurrent}\n${addedEntries.join('\n')}`
    : addedEntries.join('\n');
  return { nextText, added: true, addedEntries };
}

export function createDefaultBluetoothConfig(): LocalAutomationBluetoothConfig {
  return {
    enabled: false,
    pollIntervalMs: LOCAL_AUTOMATION_DEFAULTS.btPollIntervalMs,
    lockDeviceIds: [],
    unlockDeviceIds: [],
    lockMode: 'any',
    lockThresholdDbm: LOCAL_AUTOMATION_DEFAULTS.btLockThresholdDbm,
    unlockThresholdDbm: LOCAL_AUTOMATION_DEFAULTS.btUnlockThresholdDbm,
    triggerOnSignalLost: true,
    consecutiveWeakCount: LOCAL_AUTOMATION_DEFAULTS.btConsecutiveWeakCount,
    consecutiveNearCount: LOCAL_AUTOMATION_DEFAULTS.btConsecutiveNearCount,
    cooldownSeconds: LOCAL_AUTOMATION_DEFAULTS.btCooldownSeconds,
    autoUnlockEnabled: false,
    requireDeviceUnlocked: false,
    keepAwakeWhileNear: false,
    deviceUnlockProofTimeoutMs: LOCAL_AUTOMATION_DEFAULTS.deviceUnlockProofTimeoutMs,
    lockActions: [],
    unlockActions: [],
  };
}

export function createDefaultLocalAutomationConfig(): LocalAutomationConfig {
  return {
    version: LOCAL_AUTOMATION_DEFAULTS.configVersion,
    bluetooth: createDefaultBluetoothConfig(),
    pcLockActions: [],
    pcUnlockActions: [],
    phoneKeywordRules: [],
  };
}

export function createDefaultPhoneKeywordRule(id: string, name = ''): LocalAutomationPhoneKeywordRule {
  return {
    id,
    name,
    enabled: true,
    devicePlatform: null,
    deviceId: null,
    detectionMode: 'ui_text',
    checkIntervalSec: LOCAL_AUTOMATION_DEFAULTS.phoneCheckIntervalSec,
    cooldownSec: LOCAL_AUTOMATION_DEFAULTS.phoneCooldownSec,
    pauseWhenPcLocked: true,
    scanRegion: { kind: 'bottom_percent', percent: LOCAL_AUTOMATION_DEFAULTS.scanPercent },
    matchMode: 'any',
    keywords: [],
    excludeKeywords: [],
    allowedApps: [],
    blockedApps: [],
    actions: [],
  };
}
