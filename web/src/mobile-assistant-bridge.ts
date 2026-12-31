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

export interface NativePersonalAssistantStatus {
  supported: boolean;
  deviceId?: string;
  platform?: MobileAssistantPlatform;
  deviceName?: string;
  osVersion?: string;
  capabilities?: Partial<MobileAssistantCapabilities>;
  pushToken?: string | null;
  pushBundleId?: string | null;
  cachedLocation?: MobileAssistantCachedLocation | null;
}

export interface NativePersonalAssistantCommandResult {
  ok: boolean;
  data?: unknown;
  errorCode?: string;
  errorMessage?: string;
}

interface NativePersonalAssistantPluginContract {
  getPersonalAssistantStatus?: () => Promise<NativePersonalAssistantStatus>;
  setPersonalAssistantCapability?: (args: {
    capability: MobileAssistantCapability;
    enabled: boolean;
  }) => Promise<{ ok?: boolean; enabled?: boolean; capabilities?: Partial<MobileAssistantCapabilities> }>;
  executePersonalAssistantCommand?: (args: {
    commandId: string;
    command: MobileAssistantCommand;
    payload: Record<string, unknown>;
  }) => Promise<NativePersonalAssistantCommandResult>;
  syncPersonalAssistantDevice?: () => Promise<NativePersonalAssistantStatus>;
}

const MAX_RECENT_COMPLETED_COMMANDS = 128;
const inFlightCommands = new Set<string>();
const completedCommands = new Map<string, number>();
let cachedLocalDeviceId: string | null = null;

function getOptionalAssistantPlugin(): NativePersonalAssistantPluginContract | null {
  try {
    if (!isNative()) return null;
    const cap = (globalThis as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor;
    const plugin = cap?.Plugins?.[IMCODES_PRO_PLUGIN_NAME];
    if (!plugin || typeof plugin !== 'object') return null;
    return plugin as NativePersonalAssistantPluginContract;
  } catch {
    return null;
  }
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
): Promise<{ ok: boolean; capabilities?: Partial<MobileAssistantCapabilities> } | null> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.setPersonalAssistantCapability !== 'function') return null;
  try {
    const res = await plugin.setPersonalAssistantCapability({ capability, enabled });
    return {
      ok: res?.ok !== false,
      ...(res?.capabilities ? { capabilities: res.capabilities } : {}),
    };
  } catch {
    return { ok: false };
  }
}

type FetchLike = <T = unknown>(path: string, init?: RequestInit) => Promise<T>;

export interface MobileAssistantBridgeOptions {
  apiFetchImpl?: FetchLike;
}

async function executeAndReportCommand(
  plugin: NativePersonalAssistantPluginContract,
  command: MobileAssistantPendingCommand,
  fetchFn: FetchLike,
  expectedLocalDeviceId: string,
): Promise<boolean> {
  const commandId = normalizeCommandId(command.commandId);
  const targetDeviceId = normalizeDeviceId(command.deviceId);
  if (!commandId || !targetDeviceId || !expectedLocalDeviceId) return false;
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
      });
    } catch (err) {
      outcome = {
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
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

/**
 * Sync the local native device registration/capabilities with the server and
 * drain any pending commands waiting for this device. Silent no-op when the
 * optional native plugin is absent.
 */
export async function syncNativePersonalAssistantDevice(
  options: MobileAssistantBridgeOptions = {},
): Promise<boolean> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin) return false;
  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);

  let status: NativePersonalAssistantStatus | null = null;
  if (typeof plugin.syncPersonalAssistantDevice === 'function') {
    status = await plugin.syncPersonalAssistantDevice().catch(() => null);
  } else if (typeof plugin.getPersonalAssistantStatus === 'function') {
    status = await plugin.getPersonalAssistantStatus().catch(() => null);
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
      ...(status.pushToken !== undefined ? { pushToken: status.pushToken } : {}),
      ...(status.pushBundleId !== undefined ? { pushBundleId: status.pushBundleId } : {}),
      ...(cachedLocation ? { cachedLocation } : {}),
    }),
  }).catch(() => undefined);

  await drainPendingMobileAssistantCommands(deviceId, options);
  return true;
}

export async function drainPendingMobileAssistantCommands(
  deviceId: string,
  options: MobileAssistantBridgeOptions = {},
): Promise<number> {
  const plugin = getOptionalAssistantPlugin();
  if (!plugin || typeof plugin.executePersonalAssistantCommand !== 'function') return 0;
  const cleanDeviceId = normalizeDeviceId(deviceId);
  if (!cleanDeviceId) return 0;
  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);

  const res = await fetchFn<{ ok?: boolean; commands?: MobileAssistantPendingCommand[] }>(
    `${MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING}?deviceId=${encodeURIComponent(cleanDeviceId)}`,
  ).catch(() => null);
  const commands = Array.isArray(res?.commands) ? res.commands : [];
  let executed = 0;
  for (const cmd of commands) {
    if (await executeAndReportCommand(plugin, cmd, fetchFn, cleanDeviceId)) {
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
  const commandId = normalizeCommandId(msg.commandId);
  const deviceId = normalizeDeviceId(msg.deviceId);
  if (!commandId || !deviceId) return false;
  if (isCommandExpired(msg.expiresAt)) return false;
  if (inFlightCommands.has(commandId) || completedCommands.has(commandId)) return false;

  const localDeviceId = await resolveLocalDeviceId(plugin);
  if (!localDeviceId || localDeviceId !== deviceId) return false;

  const fetchFn = options.apiFetchImpl ?? (apiFetch as FetchLike);
  const detail = await fetchFn<{ ok?: boolean; command?: MobileAssistantPendingCommand & { status?: string } }>(
    MOBILE_ASSISTANT_API_PATH.commandById(commandId),
  ).catch(() => null);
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
  );
}

export function resetMobileAssistantBridgeForTests(): void {
  inFlightCommands.clear();
  completedCommands.clear();
  cachedLocalDeviceId = null;
}
