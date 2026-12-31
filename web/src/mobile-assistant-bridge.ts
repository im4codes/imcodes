/**
 * Optional native bridge for personal mobile device assistant capabilities.
 *
 * Uses the existing optional Capacitor native plugin slot and silently
 * degrades on web, desktop, and builds without the native assistant methods.
 */

import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_PLUGIN_NAME,
  normalizeCachedLocation,
  normalizeCapabilities,
  normalizeCommandId,
  normalizeDeviceId,
  normalizeDeviceName,
  normalizePlatform,
  type MobileAssistantCachedLocation,
  type MobileAssistantCapabilities,
  type MobileAssistantCapability,
  type MobileAssistantCommand,
  type MobileAssistantCommandPendingWsMessage,
  type MobileAssistantPendingCommand,
  type MobileAssistantPlatform,
} from '@shared/mobile-assistant.js';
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
}

export interface NativePersonalAssistantCommandResult {
  ok: boolean;
  data?: unknown;
  errorCode?: string;
  errorMessage?: string;
  duplicate?: boolean;
  skipReport?: boolean;
}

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
let bridgeAuthGeneration = 0;
let activeBridgeAuth: { serverOrigin: string; userId: string } | null = null;
let syncInFlight: Promise<boolean> | null = null;
let resyncPending = false;
let pendingResyncOptions: MobileAssistantBridgeOptions | null = null;
let lifecycleCleanup: (() => void) | null = null;

function normalizeBridgeOrigin(raw: string): string {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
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
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.configureAuth !== 'function') return false;
  try {
    const res = await plugin.configureAuth(args);
    return res?.ok !== false;
  } catch {
    return false;
  }
}

export async function clearNativePersonalAssistantAuth(): Promise<void> {
  bridgeAuthGeneration += 1;
  activeBridgeAuth = null;
  inFlightCommands.clear();
  completedCommands.clear();
  cachedLocalDeviceId = null;
  cachedLocalPushToken = null;
  cachedLocalPushBundleId = null;
  resyncPending = false;
  pendingResyncOptions = null;
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.clearAuth !== 'function') return;
  try {
    await plugin.clearAuth();
  } catch {
    // Best-effort native cleanup.
  }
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

export async function getNativePersonalAssistantStatus(): Promise<NativePersonalAssistantStatus | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.getPersonalAssistantStatus !== 'function') return null;
  try {
    const status = await plugin.getPersonalAssistantStatus();
    if (!status || typeof status !== 'object' || status.supported === false) return null;
    return status;
  } catch {
    return null;
  }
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

type FetchLike = <T = unknown>(path: string, init?: RequestInit) => Promise<T>;

export function hasNativePersonalAssistantDeviceName(): boolean {
  const plugin = getOptionalAssistantPlugin();
  return Boolean(plugin && typeof plugin.setPersonalAssistantDeviceName === 'function');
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
}

function normalizeOptionalBridgeToken(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mergeBridgeSyncOptions(
  prev: MobileAssistantBridgeOptions | null,
  next: MobileAssistantBridgeOptions,
): MobileAssistantBridgeOptions {
  return {
    ...(next.apiFetchImpl ?? prev?.apiFetchImpl ? { apiFetchImpl: next.apiFetchImpl ?? prev?.apiFetchImpl } : {}),
    ...(next.pushToken !== undefined
      ? { pushToken: next.pushToken }
      : (prev?.pushToken !== undefined ? { pushToken: prev.pushToken } : {})),
    ...(next.pushBundleId !== undefined
      ? { pushBundleId: next.pushBundleId }
      : (prev?.pushBundleId !== undefined ? { pushBundleId: prev.pushBundleId } : {})),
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
  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);

  const explicitPushToken = normalizeOptionalBridgeToken(options.pushToken);
  const explicitPushBundleId = normalizeOptionalBridgeToken(options.pushBundleId);
  if (explicitPushToken !== undefined && capturedGen === bridgeAuthGeneration) {
    cachedLocalPushToken = explicitPushToken;
  }
  if (explicitPushBundleId !== undefined && capturedGen === bridgeAuthGeneration) {
    cachedLocalPushBundleId = explicitPushBundleId;
  }

  const pluginSyncArgs: { pushToken?: string | null; pushBundleId?: string | null } = {};
  const preSyncToken = explicitPushToken !== undefined
    ? explicitPushToken
    : (cachedLocalPushToken !== null ? cachedLocalPushToken : undefined);
  const preSyncBundleId = explicitPushBundleId !== undefined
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
  if (capturedGen !== bridgeAuthGeneration) return false;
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

  const statusPushToken = normalizeOptionalBridgeToken(status.pushToken);
  const statusPushBundleId = normalizeOptionalBridgeToken(status.pushBundleId);
  const effectivePushToken = explicitPushToken !== undefined
    ? explicitPushToken
    : (statusPushToken !== undefined
      ? statusPushToken
      : (cachedLocalPushToken !== null ? cachedLocalPushToken : undefined));
  const effectivePushBundleId = explicitPushBundleId !== undefined
    ? explicitPushBundleId
    : (statusPushBundleId !== undefined
      ? statusPushBundleId
      : (cachedLocalPushBundleId !== null ? cachedLocalPushBundleId : undefined));
  if (effectivePushToken !== undefined) {
    cachedLocalPushToken = effectivePushToken;
  }
  if (effectivePushBundleId !== undefined) {
    cachedLocalPushBundleId = effectivePushBundleId;
  }

  const cachedLocation = status.cachedLocation
    ? normalizeCachedLocation(status.cachedLocation)
    : undefined;

  await fetchFn(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

  if (capturedGen !== bridgeAuthGeneration) return false;
  await drainPendingMobileAssistantCommands(deviceId, options, capturedGen, capturedAuth);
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
  if (syncInFlight) {
    resyncPending = true;
    pendingResyncOptions = mergeBridgeSyncOptions(pendingResyncOptions, options);
    return syncInFlight;
  }

  syncInFlight = (async () => {
    let lastResult = false;
    let currentOptions = options;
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
  bridgeAuthGeneration = 0;
  activeBridgeAuth = null;
  syncInFlight = null;
  resyncPending = false;
  pendingResyncOptions = null;
}
