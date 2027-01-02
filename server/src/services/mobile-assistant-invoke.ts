import crypto from 'node:crypto';
import {
  MOBILE_ASSISTANT_CAPABILITY,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_CAPABILITY,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION,
  clampMobileAssistantTimeoutMs,
  emptyMobileAssistantCapabilities,
  isIosVersionBelowAlarmKit,
  isMobileAssistantAlarmFallbackError,
  normalizeCachedLocation,
  normalizeCapabilities,
  normalizePlatform,
  type MobileAssistantCachedLocation,
  type MobileAssistantCapabilities,
  type MobileAssistantCommand,
  type MobileAssistantPlatform,
} from '../../../shared/mobile-assistant.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import {
  publishMobileAssistantWake,
  registerMobileAssistantWaiter,
} from './mobile-assistant-hub.js';
import { loadMobileAssistantDeviceTimezone } from '../util/client-timezone.js';
import logger from '../util/logger.js';

export interface MobileAssistantInvokeDeviceRow {
  user_id: string;
  device_id: string;
  platform: string;
  device_name: string;
  os_version: string | null;
  capabilities_json: string;
  push_token: string | null;
  push_bundle_id: string | null;
  cached_location_json: string | null;
  cached_location_at: number | string | null;
  last_seen_at: number | string;
  created_at: number | string;
  updated_at: number | string;
}

interface CommandRow {
  id: string;
  user_id: string;
  device_id: string;
  command: string;
  payload_json: string;
  status: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number | string;
  expires_at: number | string;
  completed_at: number | string | null;
}

export type WakePushDispatcher = (
  params: {
    userId: string;
    deviceId: string;
    platform: MobileAssistantPlatform;
    commandId: string;
    command: MobileAssistantCommand;
    pushToken: string | null;
    pushBundleId: string | null;
    expiresAt: number;
  },
  env: Env,
) => Promise<unknown>;

export interface InvokeDeviceCommandInput {
  db: Database;
  env: Env;
  userId: string;
  command: MobileAssistantCommand;
  payload: Record<string, unknown>;
  deviceId?: string | null;
  timeoutMs?: number;
  allowCached?: boolean;
  dispatchWakePush: WakePushDispatcher;
}

export interface MobileAssistantFallbackTarget {
  deviceId: string;
  deviceName: string;
  timeZone?: string;
}

export interface MobileAssistantFallbackTargets {
  reminder?: MobileAssistantFallbackTarget;
  calendar_event?: MobileAssistantFallbackTarget;
}

export interface InvokeDeviceCommandOutcome {
  httpStatus: 200 | 403 | 404 | 422;
  body: {
    ok: boolean;
    commandId?: string;
    deviceId?: string;
    deviceName?: string;
    timeZone?: string;
    fallbackTargets?: MobileAssistantFallbackTargets;
    stale?: boolean;
    data?: unknown;
    cachedAt?: number | null;
    errorCode?: string;
    error?: string;
  };
}

function toNumberOrNull(val: number | string | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function parseCapabilitiesJson(raw: string | null | undefined): MobileAssistantCapabilities {
  if (!raw) return emptyMobileAssistantCapabilities();
  try {
    return normalizeCapabilities(JSON.parse(raw)) ?? emptyMobileAssistantCapabilities();
  } catch {
    return emptyMobileAssistantCapabilities();
  }
}

function parseCachedLocationJson(
  raw: string | null | undefined,
  fallbackAt: number | null,
): MobileAssistantCachedLocation | null {
  if (!raw) return null;
  try {
    return normalizeCachedLocation(JSON.parse(raw), fallbackAt ?? Date.now());
  } catch {
    return null;
  }
}

function parseAnyJson(raw: string | null | undefined): unknown {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Shared command dispatch path used by both `POST /api/mobile-assistant/invoke`
 * and optional live Android SMS pull inside `GET /api/mobile-assistant/sms/messages`.
 */
export async function invokeMobileAssistantDeviceCommand(
  input: InvokeDeviceCommandInput,
): Promise<InvokeDeviceCommandOutcome> {
  const requiredCapability = MOBILE_ASSISTANT_COMMAND_CAPABILITY[input.command];
  const timeoutMs = clampMobileAssistantTimeoutMs(input.timeoutMs);
  const allowCached = input.allowCached !== false;
  const requestedDeviceId = input.deviceId ?? null;

  const devices = await input.db.query<MobileAssistantInvokeDeviceRow>(
    requestedDeviceId
      ? `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
                push_token, push_bundle_id, cached_location_json, cached_location_at,
                last_seen_at, created_at, updated_at
           FROM mobile_assistant_devices
          WHERE user_id = $1 AND device_id = $2`
      : `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
                push_token, push_bundle_id, cached_location_json, cached_location_at,
                last_seen_at, created_at, updated_at
           FROM mobile_assistant_devices
          WHERE user_id = $1
          ORDER BY last_seen_at DESC`,
    requestedDeviceId ? [input.userId, requestedDeviceId] : [input.userId],
  );

  if (devices.length === 0) {
    return {
      httpStatus: 404,
      body: {
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.NO_DEVICE_REGISTERED,
        error: 'No personal mobile device registered for this user',
      },
    };
  }

  const loadAlarmFallbackTimeZoneMeta = async (
    deviceId: string | null,
    errorCode?: string | null,
  ): Promise<{ timeZone?: string }> => {
    if (requiredCapability !== MOBILE_ASSISTANT_CAPABILITY.ALARM || !deviceId) return {};
    if (errorCode !== undefined && !isMobileAssistantAlarmFallbackError(errorCode)) return {};
    const tz = await loadMobileAssistantDeviceTimezone(input.db, input.userId, deviceId).catch(() => null);
    return tz ? { timeZone: tz } : {};
  };

  const targetDevice = devices.find(
    (row) => parseCapabilitiesJson(row.capabilities_json)[requiredCapability] === true,
  );
  if (!targetDevice) {
    // When no device supports system alarms and deviceId was omitted, resolve
    // reminder and calendar fallback targets independently (ordered by last_seen_at DESC)
    // so a reminder denial on device A does not block a calendar fallback on device B.
    let targetDeviceMeta: { deviceId?: string; deviceName?: string } = {};
    let timeZoneMeta: { timeZone?: string } = {};
    let fallbackTargetsMeta: { fallbackTargets?: MobileAssistantFallbackTargets } = {};

    if (devices.length === 1) {
      const single = devices[0]!;
      targetDeviceMeta = { deviceId: single.device_id, deviceName: single.device_name };
      timeZoneMeta = await loadAlarmFallbackTimeZoneMeta(single.device_id);
    } else if (requiredCapability === MOBILE_ASSISTANT_CAPABILITY.ALARM) {
      const reminderCandidate = devices.find(
        (row) => parseCapabilitiesJson(row.capabilities_json)[MOBILE_ASSISTANT_CAPABILITY.REMINDERS] === true,
      ) ?? null;
      const calendarCandidate = devices.find(
        (row) => parseCapabilitiesJson(row.capabilities_json)[MOBILE_ASSISTANT_CAPABILITY.CALENDAR] === true,
      ) ?? null;
      const buildFallbackTarget = async (
        row: MobileAssistantInvokeDeviceRow | null,
      ): Promise<MobileAssistantFallbackTarget | undefined> => {
        if (!row) return undefined;
        const tzMeta = await loadAlarmFallbackTimeZoneMeta(row.device_id);
        return {
          deviceId: row.device_id,
          deviceName: row.device_name,
          ...tzMeta,
        };
      };
      const reminderTarget = await buildFallbackTarget(reminderCandidate);
      const calendarTarget = calendarCandidate && calendarCandidate.device_id === reminderCandidate?.device_id
        ? reminderTarget
        : await buildFallbackTarget(calendarCandidate);
      const primaryTarget = reminderTarget ?? calendarTarget;
      if (primaryTarget) {
        targetDeviceMeta = { deviceId: primaryTarget.deviceId, deviceName: primaryTarget.deviceName };
        if (primaryTarget.timeZone) timeZoneMeta = { timeZone: primaryTarget.timeZone };
      }
      if (reminderTarget || calendarTarget) {
        fallbackTargetsMeta = {
          fallbackTargets: {
            ...(reminderTarget ? { reminder: reminderTarget } : {}),
            ...(calendarTarget ? { calendar_event: calendarTarget } : {}),
          },
        };
      }
    }

    if (
      requiredCapability === MOBILE_ASSISTANT_CAPABILITY.ALARM
      && devices.every((row) => isIosVersionBelowAlarmKit(row.platform, row.os_version))
    ) {
      const versionSummary = devices
        .map((row) => row.os_version?.trim() || 'unknown')
        .join(', ');
      return {
        httpStatus: 422,
        body: {
          ok: false,
          ...targetDeviceMeta,
          ...timeZoneMeta,
          ...fallbackTargetsMeta,
          errorCode: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
          error: `System alarm requires iOS ${MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION}+ (AlarmKit); target iOS device version (${versionSummary}) is below iOS ${MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION}`,
        },
      };
    }
    return {
      httpStatus: 403,
      body: {
        ok: false,
        ...targetDeviceMeta,
        ...timeZoneMeta,
        ...fallbackTargetsMeta,
        errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
        error: `Capability "${requiredCapability}" is disabled on the target mobile device`,
      },
    };
  }

  const commandId = `macmd_${crypto.randomUUID()}`;
  const now = Date.now();
  const expiresAt = now + timeoutMs;

  await input.db.execute(
    `INSERT INTO mobile_assistant_commands (
       id, user_id, device_id, command, payload_json, status, created_at, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      commandId,
      input.userId,
      targetDevice.device_id,
      input.command,
      JSON.stringify(input.payload),
      MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
      now,
      expiresAt,
    ],
  );

  // Register waiter BEFORE waking the device so a fast foreground reply never races ahead.
  const waiter = registerMobileAssistantWaiter({
    commandId,
    userId: input.userId,
    timeoutMs,
  });

  // Wake path 1: live mobile WebSockets on this pod and peer pods via pubsub.
  void publishMobileAssistantWake({
    userId: input.userId,
    commandId,
    deviceId: targetDevice.device_id,
    command: input.command,
    expiresAt,
  }).catch((err) => {
    logger.debug({ err, commandId, userId: input.userId }, 'Mobile assistant wake broadcast error');
  });

  // Wake path 2: silent background push / SSE wake (best-effort, never blocks or fails invoke).
  void input.dispatchWakePush(
    {
      userId: input.userId,
      deviceId: targetDevice.device_id,
      platform: normalizePlatform(targetDevice.platform) ?? 'other',
      commandId,
      command: input.command,
      pushToken: targetDevice.push_token,
      pushBundleId: targetDevice.push_bundle_id,
      expiresAt,
    },
    input.env,
  ).catch((err) => {
    logger.debug({ err, commandId, userId: input.userId }, 'Mobile assistant wake push error');
  });

  const outcome = await waiter.promise;

  if (outcome) {
    // When a cross-pod pubsub message omits oversized result data, fetch the settled row from DB.
    if (outcome.ok && outcome.data === undefined) {
      const settled = await input.db.queryOne<CommandRow>(
        `SELECT id, user_id, device_id, command, payload_json, status, result_json,
                error_code, error_message, created_at, expires_at, completed_at
           FROM mobile_assistant_commands
          WHERE id = $1 AND user_id = $2`,
        [commandId, input.userId],
      );
      if (settled) {
        const ok = settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED;
        const timeZoneMeta = !ok
          ? await loadAlarmFallbackTimeZoneMeta(targetDevice.device_id, settled.error_code)
          : {};
        return {
          httpStatus: 200,
          body: {
            ok,
            commandId,
            deviceId: targetDevice.device_id,
            deviceName: targetDevice.device_name,
            ...timeZoneMeta,
            data: parseAnyJson(settled.result_json),
            ...(settled.error_code ? { errorCode: settled.error_code } : {}),
            ...(settled.error_message ? { error: settled.error_message } : {}),
          },
        };
      }
    }
    const timeZoneMeta = !outcome.ok
      ? await loadAlarmFallbackTimeZoneMeta(targetDevice.device_id, outcome.errorCode)
      : {};
    return {
      httpStatus: 200,
      body: {
        ok: outcome.ok,
        commandId,
        deviceId: targetDevice.device_id,
        deviceName: targetDevice.device_name,
        ...timeZoneMeta,
        ...(outcome.data !== undefined ? { data: outcome.data } : {}),
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.errorMessage ? { error: outcome.errorMessage } : {}),
      },
    };
  }

  // Timeout: atomically mark expired ONLY if still pending so we never overwrite a racing reply.
  const expiredRow = await input.db.queryOne<{ id: string }>(
    `UPDATE mobile_assistant_commands
        SET status = $3, completed_at = $4
      WHERE id = $1 AND user_id = $2 AND status = $5
      RETURNING id`,
    [
      commandId,
      input.userId,
      MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED,
      Date.now(),
      MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
    ],
  );
  if (!expiredRow) {
    const settled = await input.db.queryOne<CommandRow>(
      `SELECT id, user_id, device_id, command, payload_json, status, result_json,
              error_code, error_message, created_at, expires_at, completed_at
         FROM mobile_assistant_commands
        WHERE id = $1 AND user_id = $2`,
      [commandId, input.userId],
    );
    if (
      settled
      && (settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED
        || settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.FAILED)
    ) {
      const ok = settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED;
      const timeZoneMeta = !ok
        ? await loadAlarmFallbackTimeZoneMeta(targetDevice.device_id, settled.error_code)
        : {};
      return {
        httpStatus: 200,
        body: {
          ok,
          commandId,
          deviceId: targetDevice.device_id,
          deviceName: targetDevice.device_name,
          ...timeZoneMeta,
          ...(settled.result_json !== null ? { data: parseAnyJson(settled.result_json) } : {}),
          ...(settled.error_code ? { errorCode: settled.error_code } : {}),
          ...(settled.error_message ? { error: settled.error_message } : {}),
        },
      };
    }
  }

  // Cached location fallback when requested for location.get_current.
  if (input.command === MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT && allowCached) {
    const cachedAt = toNumberOrNull(targetDevice.cached_location_at);
    const cachedLocation = parseCachedLocationJson(targetDevice.cached_location_json, cachedAt);
    if (cachedLocation) {
      return {
        httpStatus: 200,
        body: {
          ok: true,
          stale: true,
          commandId,
          deviceId: targetDevice.device_id,
          deviceName: targetDevice.device_name,
          data: cachedLocation,
          cachedAt: cachedAt ?? cachedLocation.timestampMs,
        },
      };
    }
  }

  return {
    httpStatus: 200,
    body: {
      ok: false,
      commandId,
      deviceId: targetDevice.device_id,
      deviceName: targetDevice.device_name,
      errorCode: MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT,
      error: 'Mobile device did not respond before timeout',
    },
  };
}
