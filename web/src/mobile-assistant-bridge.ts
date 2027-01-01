/**
 * Optional native bridge for personal mobile device assistant capabilities.
 *
 * Uses the existing optional Capacitor native plugin slot and silently
 * degrades on web, desktop, and builds without the native assistant methods.
 */

import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT,
  MOBILE_ASSISTANT_PLUGIN_NAME,
  normalizeCachedLocation,
  normalizeCapabilities,
  normalizeCommandId,
  normalizeDeviceId,
  normalizeDeviceName,
  normalizeLocationPlaceText,
  normalizePlatform,
  type MobileAssistantCachedLocation,
  type MobileAssistantCapabilities,
  type MobileAssistantCapability,
  type MobileAssistantCommand,
  type MobileAssistantCommandPendingWsMessage,
  type MobileAssistantPendingCommand,
  type MobileAssistantPlatform,
} from '@shared/mobile-assistant.js';
import type { MobileAssistantSmsFilterConfig } from '@shared/mobile-assistant-sms.js';
import type { MobileAssistantActionSettings } from '@shared/mobile-assistant-actions.js';
import { apiFetch } from './api.js';
import { isNative } from './native.js';
import { IMCODES_PRO_PLUGIN_NAME } from './pro-extension.js';

export interface NativePersonalAssistantPermissionInfo {
  enabled: boolean;
  permission: string;
}

export interface NativePersonalAssistantStatus {
  supported: boolean;
  deviceId?: string;
  platform?: MobileAssistantPlatform;
  deviceName?: string;
  defaultDeviceName?: string;
  customDeviceName?: string | null;
  osVersion?: string;
  capabilities?: Partial<MobileAssistantCapabilities>;
  permissions?: Partial<Record<MobileAssistantCapability, NativePersonalAssistantPermissionInfo>>;
  exactAlarmAllowed?: boolean;
  notificationsAllowed?: boolean;
  pushToken?: string | null;
  pushBundleId?: string | null;
  cachedLocation?: MobileAssistantCachedLocation | null;
  smsFilter?: MobileAssistantSmsFilterConfig;
}

export interface NativePersonalAssistantSmsSyncResult {
  ok: boolean;
  accepted?: number;
  synced?: number;
  skipped?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface NativePersonalAssistantCommandResult {
  ok: boolean;
  data?: unknown;
  errorCode?: string;
  errorMessage?: string;
  duplicate?: boolean;
  skipReport?: boolean;
}

/** Maximum age for a native location fix to be treated as live rather than cached fallback. */
export const MAX_LIVE_LOCATION_AGE_MS = 60_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;
const CACHED_LOCATION_SOURCE_RE = /cache|last[_-]?known/i;

export function isNativeLocationStale(
  location: Pick<MobileAssistantCachedLocation, 'timestampMs' | 'source'>,
  nowMs = Date.now(),
): boolean {
  if (typeof location.source === 'string' && CACHED_LOCATION_SOURCE_RE.test(location.source)) {
    return true;
  }
  if (typeof location.timestampMs !== 'number' || !Number.isFinite(location.timestampMs) || location.timestampMs <= 0) {
    return true;
  }
  const ageMs = nowMs - location.timestampMs;
  return ageMs > MAX_LIVE_LOCATION_AGE_MS || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS;
}

export type NativeCurrentLocationResult =
  | {
      ok: true;
      location: MobileAssistantCachedLocation;
      stale: boolean;
      locality?: string;
      address?: string;
    }
  | {
      ok: false;
      errorCode: string;
      errorMessage?: string;
    };

interface NativePersonalAssistantPluginContract {
  getPersonalAssistantStatus?: () => Promise<NativePersonalAssistantStatus>;
  setPersonalAssistantCapability?: (args: {
    capability: MobileAssistantCapability;
    enabled: boolean;
  }) => Promise<{
    ok?: boolean;
    enabled?: boolean;
    capabilities?: Partial<MobileAssistantCapabilities>;
    permissions?: Partial<Record<MobileAssistantCapability, NativePersonalAssistantPermissionInfo>>;
    exactAlarmAllowed?: boolean;
    notificationsAllowed?: boolean;
  }>;
  executePersonalAssistantCommand?: (args: {
    commandId: string;
    command: MobileAssistantCommand;
    payload: Record<string, unknown>;
    expiresAt?: number;
    userId?: string;
    serverOrigin?: string;
  }) => Promise<NativePersonalAssistantCommandResult>;
  setPersonalAssistantDeviceName?: (args: {
    deviceName: string;
  }) => Promise<{
    ok?: boolean;
    deviceName?: string;
    defaultDeviceName?: string;
    customDeviceName?: string | null;
  }>;
  syncPersonalAssistantDevice?: (args?: {
    serverOrigin?: string;
    userId?: string;
    apiKey?: string;
    pushToken?: string | null;
    pushBundleId?: string | null;
  }) => Promise<NativePersonalAssistantStatus>;
  configureAuth?: (args: {
    serverOrigin: string;
    userId: string;
    apiKey: string;
  }) => Promise<{ ok?: boolean }>;
  clearAuth?: () => Promise<{ ok?: boolean }>;
  openSystemSettings?: (args?: { section?: string }) => Promise<{ ok?: boolean }>;
  runPermissionSelfCheck?: () => Promise<NativePersonalAssistantStatus>;
  setPersonalAssistantSmsOptions?: (args: MobileAssistantSmsFilterConfig) => Promise<{
    ok?: boolean;
    smsBlockOtp?: boolean;
    smsFilter?: MobileAssistantSmsFilterConfig;
    errorCode?: string;
  }>;
  syncPersonalAssistantSmsNow?: () => Promise<{
    ok?: boolean;
    accepted?: number;
    synced?: number;
    skipped?: number;
    errorCode?: string;
    errorMessage?: string;
  }>;
  setPersonalAssistantActionOptions?: (args: Partial<MobileAssistantActionSettings>) => Promise<{
    ok?: boolean;
    errorCode?: string;
  }>;
  openNotificationListenerSettings?: () => Promise<{ ok?: boolean }>;
}

const MAX_RECENT_COMPLETED_COMMANDS = 128;
const SKIP_REPORT_ERROR_CODES = new Set<string>([
  MOBILE_ASSISTANT_ERROR.COMMAND_IN_FLIGHT,
  MOBILE_ASSISTANT_ERROR.ACCOUNT_MISMATCH,
  MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
]);
const inFlightCommands = new Set<string>();
const completedCommands = new Map<string, number>();
let cachedLocalDeviceId: string | null = null;
let cachedLocalPushToken: string | null = null;
let cachedLocalPushBundleId: string | null = null;
let pushTokenUpdateSeq = 0;
let pushBundleIdUpdateSeq = 0;
let bridgeAuthGeneration = 0;
let activeBridgeAuth: { serverOrigin: string; userId: string } | null = null;
let authOpChain: Promise<void> = Promise.resolve();
let syncInFlight: Promise<boolean> | null = null;
let resyncPending = false;
let pendingResyncOptions: MobileAssistantBridgeOptions | null = null;
let lifecycleCleanup: (() => void) | null = null;

export interface BridgeAuthIdentity {
  serverOrigin: string;
  userId: string;
}

function normalizeBridgeOrigin(raw: string): string {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
}

function normalizeBridgeAuthIdentity(auth: BridgeAuthIdentity | null | undefined): BridgeAuthIdentity | null {
  if (!auth) return null;
  const serverOrigin = normalizeBridgeOrigin(auth.serverOrigin);
  const userId = auth.userId.trim();
  if (!serverOrigin || !userId) return null;
  return { serverOrigin, userId };
}

function isBridgeAuthMatching(expectedAuth: BridgeAuthIdentity | null | undefined): boolean {
  if (expectedAuth === undefined) return true;
  const normalized = normalizeBridgeAuthIdentity(expectedAuth);
  if (!normalized || !activeBridgeAuth) return false;
  return activeBridgeAuth.serverOrigin === normalized.serverOrigin
    && activeBridgeAuth.userId === normalized.userId;
}

function getOptionalAssistantPlugin(): NativePersonalAssistantPluginContract | null {
  try {
    if (!isNative()) return null;
    const cap = (globalThis as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor;
    const plugins = cap?.Plugins;
    if (!plugins || typeof plugins !== 'object') return null;
    const primary = plugins[IMCODES_PRO_PLUGIN_NAME];
    if (
      primary
      && typeof primary === 'object'
      && typeof (primary as NativePersonalAssistantPluginContract).getPersonalAssistantStatus === 'function'
    ) {
      return primary as NativePersonalAssistantPluginContract;
    }
    const androidPlugin = plugins[MOBILE_ASSISTANT_PLUGIN_NAME];
    if (androidPlugin && typeof androidPlugin === 'object') {
      return androidPlugin as NativePersonalAssistantPluginContract;
    }
    if (primary && typeof primary === 'object') {
      return primary as NativePersonalAssistantPluginContract;
    }
    return null;
  } catch {
    return null;
  }
}

export function getNativePersonalAssistantPlatform(): string {
  try {
    const cap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    const platform = cap?.getPlatform?.();
    return typeof platform === 'string' && platform ? platform : 'web';
  } catch {
    return 'web';
  }
}

export function isAndroidNativePersonalAssistantAvailable(): boolean {
  return isNative() && getNativePersonalAssistantPlatform() === 'android' && hasNativePersonalAssistant();
}

function enqueueAuthOp<T>(task: () => Promise<T>): Promise<T> {
  const run = authOpChain.then(task, task);
  authOpChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function configureNativePersonalAssistantAuth(args: {
  serverOrigin: string;
  userId: string;
  apiKey: string;
}): Promise<boolean> {
  const nextOrigin = normalizeBridgeOrigin(args.serverOrigin);
  const nextUserId = args.userId.trim();
  const changed = !activeBridgeAuth
    || activeBridgeAuth.serverOrigin !== nextOrigin
    || activeBridgeAuth.userId !== nextUserId;
  if (changed) {
    bridgeAuthGeneration += 1;
    inFlightCommands.clear();
    completedCommands.clear();
    cachedLocalDeviceId = null;
    cachedLocalPushToken = null;
    cachedLocalPushBundleId = null;
    resyncPending = false;
    pendingResyncOptions = null;
    activeBridgeAuth = nextOrigin && nextUserId
      ? { serverOrigin: nextOrigin, userId: nextUserId }
      : null;
  }
  const opGen = bridgeAuthGeneration;
  return enqueueAuthOp(async () => {
    if (opGen !== bridgeAuthGeneration) return false;
    const plugin = getOptionalAssistantPlugin();
    if (!plugin || typeof plugin.configureAuth !== 'function') return false;
    try {
      const res = await plugin.configureAuth(args);
      return opGen === bridgeAuthGeneration && res?.ok !== false;
    } catch {
      return false;
    }
  });
}

export async function clearNativePersonalAssistantAuth(): Promise<void> {
  const opGen = ++bridgeAuthGeneration;
  activeBridgeAuth = null;
  inFlightCommands.clear();
  completedCommands.clear();
  cachedLocalDeviceId = null;
  cachedLocalPushToken = null;
  cachedLocalPushBundleId = null;
  resyncPending = false;
  pendingResyncOptions = null;
  await enqueueAuthOp(async () => {
    if (opGen !== bridgeAuthGeneration) return;
    const plugin = getOptionalAssistantPlugin();
    if (!plugin || typeof plugin.clearAuth !== 'function') return;
    try {
      await plugin.clearAuth();
    } catch {
      // Best-effort native cleanup.
    }
  });
}

export function attachNativePersonalAssistantLifecycleListeners(): () => void {
  if (lifecycleCleanup) return lifecycleCleanup;
  if (!isNative()) return () => {};

  const triggerSync = (): void => {
    void syncNativePersonalAssistantDevice();
  };
  const onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerSync();
    }
  };
  const onOnline = (): void => {
    triggerSync();
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline);
  }

  lifecycleCleanup = () => {
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', onOnline);
    }
    lifecycleCleanup = null;
  };
  return lifecycleCleanup;
}

export function detachNativePersonalAssistantLifecycleListeners(): void {
  if (lifecycleCleanup) {
    lifecycleCleanup();
  }
}

export function hasNativePersonalAssistantOpenSettings(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.openSystemSettings === 'function');
}

export function hasNativePersonalAssistantSelfCheck(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.runPermissionSelfCheck === 'function');
}

export async function openNativePersonalAssistantSettings(section?: string): Promise<boolean> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.openSystemSettings !== 'function') return false;
  try {
    const res = await plugin.openSystemSettings(section ? { section } : undefined);
    return res?.ok !== false;
  } catch {
    return false;
  }
}

export async function runNativePersonalAssistantSelfCheck(): Promise<NativePersonalAssistantStatus | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin) return null;
  if (typeof plugin.runPermissionSelfCheck === 'function') {
    try {
      const res = await plugin.runPermissionSelfCheck();
      if (!res || typeof res !== 'object' || res.supported === false) return null;
      return res;
    } catch {
      return null;
    }
  }
  return getNativePersonalAssistantStatus();
}

async function resolveLocalDeviceId(
  plugin: NativePersonalAssistantPluginContract,
): Promise<string | null> {
  if (cachedLocalDeviceId) return cachedLocalDeviceId;
  if (typeof plugin.getPersonalAssistantStatus === 'function') {
    const status = await plugin.getPersonalAssistantStatus().catch(() => null);
    if (status && status.supported !== false) {
      const id = normalizeDeviceId(status.deviceId);
      if (id) {
        cachedLocalDeviceId = id;
        return id;
      }
    }
  }
  return null;
}

function isCommandExpired(expiresAt: unknown): boolean {
  return typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now();
}

function recordCompletedCommand(commandId: string): void {
  if (completedCommands.size >= MAX_RECENT_COMPLETED_COMMANDS) {
    const oldestKey = completedCommands.keys().next().value;
    if (oldestKey !== undefined) completedCommands.delete(oldestKey);
  }
  completedCommands.set(commandId, Date.now());
}

export function hasNativePersonalAssistant(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.getPersonalAssistantStatus === 'function');
}

export function notifyMobileAssistantLocationUpdated(
  location?: MobileAssistantCachedLocation | null,
  deviceId?: string | null,
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(
      new CustomEvent(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, {
        detail: {
          location: location ?? null,
          ...(deviceId ? { deviceId } : {}),
        },
      }),
    );
  } catch {
    // Ignore environments where CustomEvent is unavailable.
  }
}

export async function getNativePersonalAssistantStatus(): Promise<NativePersonalAssistantStatus | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.getPersonalAssistantStatus !== 'function') return null;
  try {
    const status = await plugin.getPersonalAssistantStatus();
    if (!status || typeof status !== 'object' || status.supported === false) return null;
    if (status.cachedLocation && typeof status.cachedLocation === 'object') {
      const normalized = normalizeCachedLocation(status.cachedLocation);
      return { ...status, cachedLocation: normalized ?? null };
    }
    return status;
  } catch {
    return null;
  }
}

/**
 * Fetch a live GPS fix directly from the native mobile assistant plugin
 * (`location.get_current`). Returns null when the plugin or command method is
 * unavailable or when auth changed while the request was in flight.
 */
export async function getNativePersonalAssistantCurrentLocation(): Promise<NativeCurrentLocationResult | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.executePersonalAssistantCommand !== 'function') return null;

  const capturedGen = bridgeAuthGeneration;
  const capturedAuth = activeBridgeAuth ? { ...activeBridgeAuth } : null;
  let outcome: NativePersonalAssistantCommandResult;
  try {
    outcome = await plugin.executePersonalAssistantCommand({
      commandId: '',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      payload: {},
      ...(capturedAuth ? { userId: capturedAuth.userId, serverOrigin: capturedAuth.serverOrigin } : {}),
    });
  } catch (err) {
    if (capturedGen !== bridgeAuthGeneration) return null;
    return {
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  if (capturedGen !== bridgeAuthGeneration) return null;

  if (outcome?.ok !== true) {
    return {
      ok: false,
      errorCode: typeof outcome?.errorCode === 'string' && outcome.errorCode.trim()
        ? outcome.errorCode.trim()
        : MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      ...(typeof outcome?.errorMessage === 'string' && outcome.errorMessage.trim()
        ? { errorMessage: outcome.errorMessage.trim() }
        : {}),
    };
  }

  const location = normalizeCachedLocation(outcome.data);
  if (!location) {
    return {
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      errorMessage: 'Invalid location payload',
    };
  }

  const dataRecord = outcome.data && typeof outcome.data === 'object' && !Array.isArray(outcome.data)
    ? (outcome.data as Record<string, unknown>)
    : null;
  const hasExplicitTimestamp = typeof dataRecord?.timestampMs === 'number'
    && Number.isFinite(dataRecord.timestampMs)
    && dataRecord.timestampMs > 0;
  const stale = !hasExplicitTimestamp || isNativeLocationStale(location);
  const locality = location.locality ?? (dataRecord ? normalizeLocationPlaceText(dataRecord.locality) : undefined);
  const address = location.address ?? (dataRecord ? normalizeLocationPlaceText(dataRecord.address) : undefined);

  if (!stale) {
    void syncNativePersonalAssistantDevice().catch(() => undefined);
  }

  return {
    ok: true,
    location,
    stale,
    ...(locality ? { locality } : {}),
    ...(address ? { address } : {}),
  };
}

export async function setNativePersonalAssistantCapability(
  capability: MobileAssistantCapability,
  enabled: boolean,
): Promise<{
  ok: boolean;
  capabilities?: Partial<MobileAssistantCapabilities>;
  permissions?: Partial<Record<MobileAssistantCapability, NativePersonalAssistantPermissionInfo>>;
  exactAlarmAllowed?: boolean;
  notificationsAllowed?: boolean;
} | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.setPersonalAssistantCapability !== 'function') return null;
  try {
    const res = await plugin.setPersonalAssistantCapability({ capability, enabled });
    return {
      ok: res?.ok !== false,
      ...(res?.capabilities ? { capabilities: res.capabilities } : {}),
      ...(res?.permissions ? { permissions: res.permissions } : {}),
      ...(res?.exactAlarmAllowed !== undefined ? { exactAlarmAllowed: res.exactAlarmAllowed } : {}),
      ...(res?.notificationsAllowed !== undefined ? { notificationsAllowed: res.notificationsAllowed } : {}),
    };
  } catch {
    return { ok: false };
  }
}

type BridgeRequestInit = RequestInit & { expectedUserId?: string | null };
type FetchLike = <T = unknown>(path: string, init?: BridgeRequestInit) => Promise<T>;

export function hasNativePersonalAssistantDeviceName(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.setPersonalAssistantDeviceName === 'function');
}

export function hasNativePersonalAssistantSmsOptions(): boolean {
  if (getNativePersonalAssistantPlatform() !== 'android') return false;
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.setPersonalAssistantSmsOptions === 'function');
}

export function hasNativePersonalAssistantSmsSync(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.syncPersonalAssistantSmsNow === 'function');
}

export function hasNativePersonalAssistantActionOptions(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.setPersonalAssistantActionOptions === 'function');
}

export function hasNativeNotificationListenerSettings(): boolean {
  if (getNativePersonalAssistantPlatform() !== 'android') return false;
  const plugin = getOptionalAssistantPlugin();
  return Boolean(
    plugin
    && (typeof plugin.openNotificationListenerSettings === 'function'
      || typeof plugin.openSystemSettings === 'function'),
  );
}

export async function setNativePersonalAssistantActionOptions(
  settings: Partial<MobileAssistantActionSettings>,
): Promise<{ ok: boolean; errorCode?: string } | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.setPersonalAssistantActionOptions !== 'function') return null;
  try {
    const res = await plugin.setPersonalAssistantActionOptions({
      ...(settings.enabled !== undefined ? { enabled: settings.enabled } : {}),
      ...(settings.allowedActionTypes ? { allowedActionTypes: [...settings.allowedActionTypes] } : {}),
      ...(settings.allowedShortcuts ? { allowedShortcuts: [...settings.allowedShortcuts] } : {}),
      ...(settings.allowUnlistedShortcuts !== undefined ? { allowUnlistedShortcuts: settings.allowUnlistedShortcuts } : {}),
      ...(settings.allowedBroadcastActions ? { allowedBroadcastActions: [...settings.allowedBroadcastActions] } : {}),
      ...(settings.defaultTtlSeconds !== undefined ? { defaultTtlSeconds: settings.defaultTtlSeconds } : {}),
    });
    return {
      ok: res?.ok !== false,
      ...(typeof res?.errorCode === 'string' && res.errorCode.trim() ? { errorCode: res.errorCode.trim() } : {}),
    };
  } catch {
    return { ok: false };
  }
}

export async function openNativeNotificationListenerSettings(): Promise<boolean> {
  if (getNativePersonalAssistantPlatform() !== 'android') return false;
  const plugin = getOptionalAssistantPlugin();
  if (!plugin) return false;
  try {
    if (typeof plugin.openNotificationListenerSettings === 'function') {
      const res = await plugin.openNotificationListenerSettings();
      return res?.ok !== false;
    }
    if (typeof plugin.openSystemSettings === 'function') {
      const res = await plugin.openSystemSettings({ section: 'appNotifications' });
      return res?.ok !== false;
    }
    return false;
  } catch {
    return false;
  }
}

export async function setNativePersonalAssistantSmsOptions(
  filterConfig: MobileAssistantSmsFilterConfig,
): Promise<{ ok: boolean; smsFilter?: MobileAssistantSmsFilterConfig; errorCode?: string } | null> {
  // Native Android MobileAssistantPlugin.setPersonalAssistantSmsOptions merges
  // top-level fields directly from call.getData() into SmsFilterConfig.
  if (getNativePersonalAssistantPlatform() !== 'android') return null;
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.setPersonalAssistantSmsOptions !== 'function') return null;
  try {
    const res = await plugin.setPersonalAssistantSmsOptions({
      filterMode: filterConfig.filterMode,
      blockOtp: filterConfig.blockOtp,
      allowSenders: [...filterConfig.allowSenders],
      allowKeywords: [...filterConfig.allowKeywords],
      denySenders: [...filterConfig.denySenders],
      denyKeywords: [...filterConfig.denyKeywords],
      ...(Array.isArray(filterConfig.allowApps) ? { allowApps: [...filterConfig.allowApps] } : {}),
      ...(Array.isArray(filterConfig.denyApps) ? { denyApps: [...filterConfig.denyApps] } : {}),
    });
    return {
      ok: res?.ok !== false,
      ...(res?.smsFilter ? { smsFilter: res.smsFilter } : {}),
      ...(typeof res?.errorCode === 'string' && res.errorCode.trim() ? { errorCode: res.errorCode.trim() } : {}),
    };
  } catch {
    return { ok: false };
  }
}

export async function syncNativePersonalAssistantSmsNow(): Promise<NativePersonalAssistantSmsSyncResult | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.syncPersonalAssistantSmsNow !== 'function') return null;
  try {
    const res = await plugin.syncPersonalAssistantSmsNow();
    return {
      ok: res?.ok !== false,
      ...(typeof res?.accepted === 'number' ? { accepted: res.accepted } : {}),
      ...(typeof res?.synced === 'number' ? { synced: res.synced } : {}),
      ...(typeof res?.skipped === 'number' ? { skipped: res.skipped } : {}),
      ...(typeof res?.errorCode === 'string' && res.errorCode.trim() ? { errorCode: res.errorCode.trim() } : {}),
      ...(typeof res?.errorMessage === 'string' && res.errorMessage.trim() ? { errorMessage: res.errorMessage.trim() } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function setNativePersonalAssistantDeviceName(
  deviceName: string,
): Promise<{
  ok: boolean;
  deviceName?: string;
  defaultDeviceName?: string;
  customDeviceName?: string | null;
} | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.setPersonalAssistantDeviceName !== 'function') return null;
  try {
    const res = await plugin.setPersonalAssistantDeviceName({ deviceName });
    return {
      ok: res?.ok !== false,
      ...(typeof res?.deviceName === 'string' ? { deviceName: res.deviceName } : {}),
      ...(typeof res?.defaultDeviceName === 'string' ? { defaultDeviceName: res.defaultDeviceName } : {}),
      ...(res?.customDeviceName !== undefined ? { customDeviceName: res.customDeviceName } : {}),
    };
  } catch {
    return { ok: false };
  }
}

export interface MobileAssistantBridgeOptions {
  apiFetchImpl?: FetchLike;
  pushToken?: string | null;
  pushBundleId?: string | null;
  expectedAuth?: BridgeAuthIdentity | null;
  /** Internal sequence stamps assigned when explicit updates enter syncNativePersonalAssistantDevice. */
  _pushTokenSeq?: number;
  _pushBundleIdSeq?: number;
  _pushTokenAuth?: BridgeAuthIdentity | null;
  _pushBundleIdAuth?: BridgeAuthIdentity | null;
}

/** Normalize an explicit caller-supplied token: undefined = omit, null/blank = explicit clear, string = trimmed value. */
function normalizeExplicitBridgeToken(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Normalize a passive native-status token: null/blank/undefined are all treated as absent. */
function normalizePresentBridgeToken(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function mergeBridgeSyncOptions(
  prev: MobileAssistantBridgeOptions | null,
  next: MobileAssistantBridgeOptions,
): MobileAssistantBridgeOptions {
  const keepNextToken = next.pushToken !== undefined;
  const keepNextBundleId = next.pushBundleId !== undefined;
  return {
    ...(next.apiFetchImpl ?? prev?.apiFetchImpl ? { apiFetchImpl: next.apiFetchImpl ?? prev?.apiFetchImpl } : {}),
    ...(keepNextToken
      ? {
          pushToken: next.pushToken,
          ...(next._pushTokenSeq !== undefined ? { _pushTokenSeq: next._pushTokenSeq } : {}),
          ...(next._pushTokenAuth !== undefined ? { _pushTokenAuth: next._pushTokenAuth } : {}),
        }
      : (prev?.pushToken !== undefined
        ? {
            pushToken: prev.pushToken,
            ...(prev._pushTokenSeq !== undefined ? { _pushTokenSeq: prev._pushTokenSeq } : {}),
            ...(prev._pushTokenAuth !== undefined ? { _pushTokenAuth: prev._pushTokenAuth } : {}),
          }
        : {})),
    ...(keepNextBundleId
      ? {
          pushBundleId: next.pushBundleId,
          ...(next._pushBundleIdSeq !== undefined ? { _pushBundleIdSeq: next._pushBundleIdSeq } : {}),
          ...(next._pushBundleIdAuth !== undefined ? { _pushBundleIdAuth: next._pushBundleIdAuth } : {}),
        }
      : (prev?.pushBundleId !== undefined
        ? {
            pushBundleId: prev.pushBundleId,
            ...(prev._pushBundleIdSeq !== undefined ? { _pushBundleIdSeq: prev._pushBundleIdSeq } : {}),
            ...(prev._pushBundleIdAuth !== undefined ? { _pushBundleIdAuth: prev._pushBundleIdAuth } : {}),
          }
        : {})),
    ...(next.expectedAuth !== undefined
      ? { expectedAuth: next.expectedAuth }
      : (prev?.expectedAuth !== undefined ? { expectedAuth: prev.expectedAuth } : {})),
  };
}

async function executeAndReportCommand(
  plugin: NativePersonalAssistantPluginContract,
  command: MobileAssistantPendingCommand,
  fetchFn: FetchLike,
  expectedLocalDeviceId: string,
  expectedAuthGen: number,
  expectedAuth: { serverOrigin: string; userId: string } | null,
): Promise<boolean> {
  const commandId = normalizeCommandId(command.commandId);
  const targetDeviceId = normalizeDeviceId(command.deviceId);
  if (!commandId || !targetDeviceId || !expectedLocalDeviceId) return false;
  if (expectedAuthGen !== bridgeAuthGeneration) return false;
  if (targetDeviceId !== expectedLocalDeviceId) return false;
  if (isCommandExpired(command.expiresAt)) return false;
  if (inFlightCommands.has(commandId) || completedCommands.has(commandId)) return false;
  if (typeof plugin.executePersonalAssistantCommand !== 'function') return false;

  inFlightCommands.add(commandId);
  try {
    let outcome: NativePersonalAssistantCommandResult;
    try {
      outcome = await plugin.executePersonalAssistantCommand({
        commandId,
        command: command.command,
        payload: command.payload ?? {},
        expiresAt: command.expiresAt,
        ...(expectedAuth ? { userId: expectedAuth.userId, serverOrigin: expectedAuth.serverOrigin } : {}),
      });
    } catch (err) {
      outcome = {
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    if (expectedAuthGen !== bridgeAuthGeneration) {
      return false;
    }

    const shouldSkipReport =
      outcome?.skipReport === true
      || outcome?.duplicate === true
      || (outcome?.ok !== true && typeof outcome?.errorCode === 'string' && SKIP_REPORT_ERROR_CODES.has(outcome.errorCode));

    if (shouldSkipReport) {
      if (outcome?.duplicate === true || outcome?.errorCode === MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED) {
        recordCompletedCommand(commandId);
      }
      return false;
    }

    await fetchFn(MOBILE_ASSISTANT_API_PATH.commandResult(commandId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: outcome?.ok === true,
        ...(outcome?.ok === true && outcome.data !== undefined ? { data: outcome.data } : {}),
        ...(outcome?.ok !== true && outcome?.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome?.ok !== true && outcome?.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      }),
    }).catch(() => undefined);

    recordCompletedCommand(commandId);
    return true;
  } finally {
    inFlightCommands.delete(commandId);
  }
}

async function runSingleSync(options: MobileAssistantBridgeOptions): Promise<boolean> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin) return false;
  const capturedGen = bridgeAuthGeneration;
  const capturedAuth = activeBridgeAuth ? { ...activeBridgeAuth } : null;
  const verifiedAuth = options.expectedAuth !== undefined
    ? normalizeBridgeAuthIdentity(options.expectedAuth)
    : capturedAuth;
  if (options.expectedAuth !== undefined && !isBridgeAuthMatching(options.expectedAuth)) {
    return false;
  }
  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);

  const rawExplicitPushToken = normalizeExplicitBridgeToken(options.pushToken);
  const rawExplicitPushBundleId = normalizeExplicitBridgeToken(options.pushBundleId);
  const explicitPushTokenAllowed = rawExplicitPushToken !== undefined
    && (options._pushTokenAuth === undefined || isBridgeAuthMatching(options._pushTokenAuth));
  const explicitPushBundleIdAllowed = rawExplicitPushBundleId !== undefined
    && (options._pushBundleIdAuth === undefined || isBridgeAuthMatching(options._pushBundleIdAuth));
  const explicitPushToken = explicitPushTokenAllowed ? rawExplicitPushToken : undefined;
  const explicitPushBundleId = explicitPushBundleIdAllowed ? rawExplicitPushBundleId : undefined;
  const capturedTokenSeq = options._pushTokenSeq ?? pushTokenUpdateSeq;
  const capturedBundleIdSeq = options._pushBundleIdSeq ?? pushBundleIdUpdateSeq;

  if (explicitPushToken !== undefined && capturedGen === bridgeAuthGeneration && capturedTokenSeq === pushTokenUpdateSeq) {
    cachedLocalPushToken = explicitPushToken;
  }
  if (explicitPushBundleId !== undefined && capturedGen === bridgeAuthGeneration && capturedBundleIdSeq === pushBundleIdUpdateSeq) {
    cachedLocalPushBundleId = explicitPushBundleId;
  }

  const pluginSyncArgs: { pushToken?: string | null; pushBundleId?: string | null } = {};
  const preSyncToken = explicitPushToken !== undefined && capturedTokenSeq === pushTokenUpdateSeq
    ? explicitPushToken
    : (cachedLocalPushToken !== null ? cachedLocalPushToken : undefined);
  const preSyncBundleId = explicitPushBundleId !== undefined && capturedBundleIdSeq === pushBundleIdUpdateSeq
    ? explicitPushBundleId
    : (cachedLocalPushBundleId !== null ? cachedLocalPushBundleId : undefined);
  if (preSyncToken !== undefined) pluginSyncArgs.pushToken = preSyncToken;
  if (preSyncBundleId !== undefined) pluginSyncArgs.pushBundleId = preSyncBundleId;

  let status: NativePersonalAssistantStatus | null = null;
  if (typeof plugin.syncPersonalAssistantDevice === 'function') {
    status = await (
      Object.keys(pluginSyncArgs).length > 0
        ? plugin.syncPersonalAssistantDevice(pluginSyncArgs)
        : plugin.syncPersonalAssistantDevice()
    ).catch(() => null);
  } else if (typeof plugin.getPersonalAssistantStatus === 'function') {
    status = await plugin.getPersonalAssistantStatus().catch(() => null);
  }
  if (capturedGen !== bridgeAuthGeneration || (options.expectedAuth !== undefined && !isBridgeAuthMatching(options.expectedAuth))) {
    return false;
  }
  if (!status || status.supported === false) {
    cachedLocalDeviceId = null;
    return false;
  }

  const deviceId = normalizeDeviceId(status.deviceId);
  const platform = normalizePlatform(status.platform);
  const deviceName = normalizeDeviceName(status.deviceName);
  const capabilities = normalizeCapabilities(status.capabilities ?? {});
  if (!deviceId || !platform || !deviceName || !capabilities) return false;
  cachedLocalDeviceId = deviceId;

  const statusPushToken = normalizePresentBridgeToken(status.pushToken);
  const statusPushBundleId = normalizePresentBridgeToken(status.pushBundleId);
  const tokenSeqCurrent = capturedTokenSeq === pushTokenUpdateSeq;
  const bundleIdSeqCurrent = capturedBundleIdSeq === pushBundleIdUpdateSeq;

  const effectivePushToken = tokenSeqCurrent
    ? (explicitPushToken !== undefined
      ? explicitPushToken
      : (statusPushToken !== undefined
        ? statusPushToken
        : (cachedLocalPushToken !== null ? cachedLocalPushToken : undefined)))
    : undefined;
  const effectivePushBundleId = bundleIdSeqCurrent
    ? (explicitPushBundleId !== undefined
      ? explicitPushBundleId
      : (statusPushBundleId !== undefined
        ? statusPushBundleId
        : (cachedLocalPushBundleId !== null ? cachedLocalPushBundleId : undefined)))
    : undefined;

  if (tokenSeqCurrent && effectivePushToken !== undefined) {
    cachedLocalPushToken = effectivePushToken;
  }
  if (bundleIdSeqCurrent && effectivePushBundleId !== undefined) {
    cachedLocalPushBundleId = effectivePushBundleId;
  }

  const cachedLocation = status.cachedLocation
    ? normalizeCachedLocation(status.cachedLocation)
    : undefined;

  if (capturedGen !== bridgeAuthGeneration || !isBridgeAuthMatching(verifiedAuth ?? undefined)) {
    return false;
  }

  await fetchFn(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(verifiedAuth?.userId ? { expectedUserId: verifiedAuth.userId } : {}),
    body: JSON.stringify({
      deviceId,
      platform,
      deviceName,
      ...(status.osVersion ? { osVersion: status.osVersion } : {}),
      capabilities,
      ...(effectivePushToken !== undefined ? { pushToken: effectivePushToken } : {}),
      ...(effectivePushBundleId !== undefined ? { pushBundleId: effectivePushBundleId } : {}),
      ...(cachedLocation ? { cachedLocation } : {}),
    }),
  }).catch(() => undefined);

  if (capturedGen !== bridgeAuthGeneration || (options.expectedAuth !== undefined && !isBridgeAuthMatching(options.expectedAuth))) {
    return false;
  }
  await drainPendingMobileAssistantCommands(deviceId, options, capturedGen, verifiedAuth);
  return true;
}

/**
 * Sync the local native device registration/capabilities with the server and
 * drain any pending commands waiting for this device. Coalesces concurrent
 * callers into a single loop so resume/online/login bursts run one trailing pass.
 * Silent no-op when the optional native plugin is absent.
 */
export async function syncNativePersonalAssistantDevice(
  options: MobileAssistantBridgeOptions = {},
): Promise<boolean> {
  if (!getOptionalAssistantPlugin()) return false;
  if (options.expectedAuth !== undefined && !isBridgeAuthMatching(options.expectedAuth)) {
    return false;
  }

  const stamped: MobileAssistantBridgeOptions = { ...options };
  if (options.pushToken !== undefined) {
    const seq = ++pushTokenUpdateSeq;
    const normalizedToken = normalizeExplicitBridgeToken(options.pushToken);
    stamped._pushTokenSeq = seq;
    stamped._pushTokenAuth = options.expectedAuth !== undefined
      ? normalizeBridgeAuthIdentity(options.expectedAuth)
      : (activeBridgeAuth ? { ...activeBridgeAuth } : null);
    if (normalizedToken !== undefined) {
      cachedLocalPushToken = normalizedToken;
    }
  }
  if (options.pushBundleId !== undefined) {
    const seq = ++pushBundleIdUpdateSeq;
    const normalizedBundleId = normalizeExplicitBridgeToken(options.pushBundleId);
    stamped._pushBundleIdSeq = seq;
    stamped._pushBundleIdAuth = options.expectedAuth !== undefined
      ? normalizeBridgeAuthIdentity(options.expectedAuth)
      : (activeBridgeAuth ? { ...activeBridgeAuth } : null);
    if (normalizedBundleId !== undefined) {
      cachedLocalPushBundleId = normalizedBundleId;
    }
  }

  if (syncInFlight) {
    resyncPending = true;
    pendingResyncOptions = mergeBridgeSyncOptions(pendingResyncOptions, stamped);
    return syncInFlight;
  }

  syncInFlight = (async () => {
    let lastResult = false;
    let currentOptions = stamped;
    try {
      while (true) {
        resyncPending = false;
        pendingResyncOptions = null;
        lastResult = await runSingleSync(currentOptions);
        if (!resyncPending) {
          return lastResult;
        }
        currentOptions = pendingResyncOptions ?? {};
      }
    } finally {
      syncInFlight = null;
      resyncPending = false;
      pendingResyncOptions = null;
    }
  })();

  return syncInFlight;
}

export async function drainPendingMobileAssistantCommands(
  deviceId: string,
  options: MobileAssistantBridgeOptions = {},
  expectedAuthGen = bridgeAuthGeneration,
  expectedAuth: { serverOrigin: string; userId: string } | null = activeBridgeAuth ? { ...activeBridgeAuth } : null,
): Promise<number> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.executePersonalAssistantCommand !== 'function') return 0;
  if (expectedAuthGen !== bridgeAuthGeneration) return 0;
  const cleanDeviceId = normalizeDeviceId(deviceId);
  if (!cleanDeviceId) return 0;
  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);

  const res = await fetchFn<{ ok?: boolean; commands?: MobileAssistantPendingCommand[] }>(
    `${MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING}?deviceId=${encodeURIComponent(cleanDeviceId)}`,
  ).catch(() => null);
  if (expectedAuthGen !== bridgeAuthGeneration) return 0;
  const commands = Array.isArray(res?.commands) ? res.commands : [];
  let executed = 0;
  for (const cmd of commands) {
    if (expectedAuthGen !== bridgeAuthGeneration) break;
    if (await executeAndReportCommand(plugin, cmd, fetchFn, cleanDeviceId, expectedAuthGen, expectedAuth)) {
      executed += 1;
    }
  }
  return executed;
}

/**
 * Handle a foreground WebSocket wake notification for a pending mobile command.
 * Deduplicates per `commandId` so WS and background push never double-execute.
 */
export async function handleMobileAssistantPendingWsMessage(
  msg: MobileAssistantCommandPendingWsMessage,
  options: MobileAssistantBridgeOptions = {},
): Promise<boolean> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.executePersonalAssistantCommand !== 'function') return false;
  const capturedGen = bridgeAuthGeneration;
  const capturedAuth = activeBridgeAuth ? { ...activeBridgeAuth } : null;
  const commandId = normalizeCommandId(msg.commandId);
  const deviceId = normalizeDeviceId(msg.deviceId);
  if (!commandId || !deviceId) return false;
  if (isCommandExpired(msg.expiresAt)) return false;
  if (inFlightCommands.has(commandId) || completedCommands.has(commandId)) return false;

  const localDeviceId = await resolveLocalDeviceId(plugin);
  if (capturedGen !== bridgeAuthGeneration) return false;
  if (!localDeviceId || localDeviceId !== deviceId) return false;

  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);
  const detail = await fetchFn<{ ok?: boolean; command?: MobileAssistantPendingCommand & { status?: string } }>(
    MOBILE_ASSISTANT_API_PATH.commandById(commandId),
  ).catch(() => null);
  if (capturedGen !== bridgeAuthGeneration) return false;
  const cmd = detail?.command;
  if (!cmd || cmd.status !== MOBILE_ASSISTANT_COMMAND_STATUS.PENDING) return false;
  if (isCommandExpired(cmd.expiresAt)) return false;

  const detailDeviceId = normalizeDeviceId(cmd.deviceId);
  if (!detailDeviceId || detailDeviceId !== localDeviceId) return false;

  return executeAndReportCommand(
    plugin,
    {
      commandId,
      deviceId: detailDeviceId,
      command: cmd.command ?? msg.command,
      payload: cmd.payload ?? {},
      createdAt: cmd.createdAt ?? Date.now(),
      expiresAt: cmd.expiresAt,
    },
    fetchFn,
    localDeviceId,
    capturedGen,
    capturedAuth,
  );
}

export function resetMobileAssistantBridgeForTests(): void {
  detachNativePersonalAssistantLifecycleListeners();
  inFlightCommands.clear();
  completedCommands.clear();
  cachedLocalDeviceId = null;
  cachedLocalPushToken = null;
  cachedLocalPushBundleId = null;
  pushTokenUpdateSeq = 0;
  pushBundleIdUpdateSeq = 0;
  bridgeAuthGeneration = 0;
  activeBridgeAuth = null;
  authOpChain = Promise.resolve();
  syncInFlight = null;
  resyncPending = false;
  pendingResyncOptions = null;
}
