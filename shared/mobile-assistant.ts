/**
 * Generic, platform-agnostic contract for personal mobile device assistant
 * capabilities (location, system alarms, calendar, and reminders).
 *
 * All protocol constants, paths, capability keys, command types, error codes,
 * WS/push identifiers, MCP tool names, and bounded payload validators live here
 * so server, daemon, and web never duplicate literals across boundaries.
 */

import { normalizeClientTimezone } from './client-timezone.js';

export const MOBILE_ASSISTANT_API_PREFIX = '/api/mobile-assistant' as const;

export const MOBILE_ASSISTANT_SUBPATH = Object.freeze({
  DEVICES_REGISTER: '/devices/register',
  DEVICES: '/devices',
  DEVICES_LOCATION: '/devices/location',
  INVOKE: '/invoke',
  COMMANDS_PENDING: '/commands/pending',
  COMMAND_BY_ID: '/commands/:commandId',
  COMMAND_RESULT: '/commands/:commandId/result',
} as const);

export const MOBILE_ASSISTANT_API_PATH = Object.freeze({
  DEVICES_REGISTER: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SUBPATH.DEVICES_REGISTER}`,
  DEVICES: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SUBPATH.DEVICES}`,
  DEVICES_LOCATION: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SUBPATH.DEVICES_LOCATION}`,
  INVOKE: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SUBPATH.INVOKE}`,
  COMMANDS_PENDING: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SUBPATH.COMMANDS_PENDING}`,
  commandById: (commandId: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/commands/${encodeURIComponent(commandId)}`,
  commandResult: (commandId: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/commands/${encodeURIComponent(commandId)}/result`,
} as const);

export const MOBILE_ASSISTANT_CAPABILITY = Object.freeze({
  LOCATION: 'location',
  BACKGROUND_LOCATION: 'backgroundLocation',
  ALARM: 'alarm',
  CALENDAR: 'calendar',
  REMINDERS: 'reminders',
  SMS: 'sms',
  APP_NOTIFICATIONS: 'appNotifications',
  ACTIONS: 'actions',
} as const);

export type MobileAssistantCapability =
  (typeof MOBILE_ASSISTANT_CAPABILITY)[keyof typeof MOBILE_ASSISTANT_CAPABILITY];

export const MOBILE_ASSISTANT_CAPABILITY_LIST: readonly MobileAssistantCapability[] = Object.freeze([
  MOBILE_ASSISTANT_CAPABILITY.LOCATION,
  MOBILE_ASSISTANT_CAPABILITY.BACKGROUND_LOCATION,
  MOBILE_ASSISTANT_CAPABILITY.ALARM,
  MOBILE_ASSISTANT_CAPABILITY.CALENDAR,
  MOBILE_ASSISTANT_CAPABILITY.REMINDERS,
  MOBILE_ASSISTANT_CAPABILITY.SMS,
  MOBILE_ASSISTANT_CAPABILITY.APP_NOTIFICATIONS,
  MOBILE_ASSISTANT_CAPABILITY.ACTIONS,
]);

export type MobileAssistantCapabilities = Record<MobileAssistantCapability, boolean>;

export const MOBILE_ASSISTANT_COMMAND = Object.freeze({
  LOCATION_GET_CURRENT: 'location.get_current',
  ALARM_LIST: 'alarm.list',
  ALARM_CREATE: 'alarm.create',
  ALARM_CANCEL: 'alarm.cancel',
  CALENDAR_LIST_EVENTS: 'calendar.list_events',
  CALENDAR_CREATE_EVENT: 'calendar.create_event',
  CALENDAR_UPDATE_EVENT: 'calendar.update_event',
  CALENDAR_DELETE_EVENT: 'calendar.delete_event',
  REMINDERS_LIST: 'reminders.list',
  REMINDERS_CREATE: 'reminders.create',
  REMINDERS_COMPLETE: 'reminders.complete',
  REMINDERS_DELETE: 'reminders.delete',
  SMS_LIST: 'sms.list',
} as const);

export type MobileAssistantCommand =
  (typeof MOBILE_ASSISTANT_COMMAND)[keyof typeof MOBILE_ASSISTANT_COMMAND];

export const MOBILE_ASSISTANT_COMMAND_LIST: readonly MobileAssistantCommand[] = Object.freeze([
  MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
  MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
  MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
  MOBILE_ASSISTANT_COMMAND.ALARM_CANCEL,
  MOBILE_ASSISTANT_COMMAND.CALENDAR_LIST_EVENTS,
  MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT,
  MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT,
  MOBILE_ASSISTANT_COMMAND.CALENDAR_DELETE_EVENT,
  MOBILE_ASSISTANT_COMMAND.REMINDERS_LIST,
  MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE,
  MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE,
  MOBILE_ASSISTANT_COMMAND.REMINDERS_DELETE,
  MOBILE_ASSISTANT_COMMAND.SMS_LIST,
]);

export const MOBILE_ASSISTANT_COMMAND_CAPABILITY: Readonly<
  Record<MobileAssistantCommand, MobileAssistantCapability>
> = Object.freeze({
  [MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT]: MOBILE_ASSISTANT_CAPABILITY.LOCATION,
  [MOBILE_ASSISTANT_COMMAND.ALARM_LIST]: MOBILE_ASSISTANT_CAPABILITY.ALARM,
  [MOBILE_ASSISTANT_COMMAND.ALARM_CREATE]: MOBILE_ASSISTANT_CAPABILITY.ALARM,
  [MOBILE_ASSISTANT_COMMAND.ALARM_CANCEL]: MOBILE_ASSISTANT_CAPABILITY.ALARM,
  [MOBILE_ASSISTANT_COMMAND.CALENDAR_LIST_EVENTS]: MOBILE_ASSISTANT_CAPABILITY.CALENDAR,
  [MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT]: MOBILE_ASSISTANT_CAPABILITY.CALENDAR,
  [MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT]: MOBILE_ASSISTANT_CAPABILITY.CALENDAR,
  [MOBILE_ASSISTANT_COMMAND.CALENDAR_DELETE_EVENT]: MOBILE_ASSISTANT_CAPABILITY.CALENDAR,
  [MOBILE_ASSISTANT_COMMAND.REMINDERS_LIST]: MOBILE_ASSISTANT_CAPABILITY.REMINDERS,
  [MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE]: MOBILE_ASSISTANT_CAPABILITY.REMINDERS,
  [MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE]: MOBILE_ASSISTANT_CAPABILITY.REMINDERS,
  [MOBILE_ASSISTANT_COMMAND.REMINDERS_DELETE]: MOBILE_ASSISTANT_CAPABILITY.REMINDERS,
  [MOBILE_ASSISTANT_COMMAND.SMS_LIST]: MOBILE_ASSISTANT_CAPABILITY.SMS,
});

export const MOBILE_ASSISTANT_COMMAND_STATUS = Object.freeze({
  PENDING: 'pending',
  COMPLETED: 'completed',
  FAILED: 'failed',
  EXPIRED: 'expired',
} as const);

export type MobileAssistantCommandStatus =
  (typeof MOBILE_ASSISTANT_COMMAND_STATUS)[keyof typeof MOBILE_ASSISTANT_COMMAND_STATUS];

export const MOBILE_ASSISTANT_PLATFORM = Object.freeze({
  IOS: 'ios',
  ANDROID: 'android',
  OTHER: 'other',
} as const);

export type MobileAssistantPlatform =
  (typeof MOBILE_ASSISTANT_PLATFORM)[keyof typeof MOBILE_ASSISTANT_PLATFORM];

export const MOBILE_ASSISTANT_PLUGIN_NAME = 'MobileAssistant' as const;

export const MOBILE_ASSISTANT_WAKE_PUSH_TYPE = 'mobile_assistant.command' as const;

export const MOBILE_ASSISTANT_WS_MSG = Object.freeze({
  COMMAND_PENDING: 'mobile_assistant.command_pending',
} as const);

export const MOBILE_ASSISTANT_DEVICE_TIMEZONE_PREF_PREFIX = 'mobile_assistant.device_timezone.v1.' as const;

export function mobileAssistantDeviceTimezonePrefKey(deviceId: string): string {
  return `${MOBILE_ASSISTANT_DEVICE_TIMEZONE_PREF_PREFIX}${deviceId}`;
}

export const MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT = 'imcodes:mobile-assistant-location-updated' as const;

const SNAKE_CASE_PERMISSION_KEY_MAP: Readonly<Record<string, string>> = Object.freeze({
  authorized_always: 'authorizedAlways',
  authorized_when_in_use: 'authorizedWhenInUse',
  write_only: 'writeOnly',
  not_determined: 'notDetermined',
});

/**
 * Normalize platform-specific snake_case permission states (e.g. iOS
 * `authorized_always`) onto the canonical camelCase keys shared across UI
 * checks and i18n locale files.
 */
export function normalizeMobileAssistantPermissionKey(permission?: string | null): string {
  if (!permission) return '';
  return SNAKE_CASE_PERMISSION_KEY_MAP[permission] ?? permission;
}

export const MOBILE_ASSISTANT_PUBSUB_CHANNEL = 'imcodes_mobile_assistant_result' as const;
export const MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL = 'imcodes_mobile_assistant_wake' as const;

export const MOBILE_ASSISTANT_MCP_GROUP_ID = 'mobile-assistant' as const;

export const MOBILE_ASSISTANT_MCP_TOOLS = Object.freeze({
  STATUS: 'mobile_assistant_status',
  LOCATION_GET: 'mobile_location_get',
  ALARM_MANAGE: 'mobile_alarm_manage',
  CALENDAR_MANAGE: 'mobile_calendar_manage',
  SMS_READ: 'mobile_sms_read',
  ACTION_TRIGGER: 'mobile_action_trigger',
} as const);

export type MobileAssistantMcpToolName =
  (typeof MOBILE_ASSISTANT_MCP_TOOLS)[keyof typeof MOBILE_ASSISTANT_MCP_TOOLS];

export const MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST: readonly MobileAssistantMcpToolName[] = Object.freeze([
  MOBILE_ASSISTANT_MCP_TOOLS.STATUS,
  MOBILE_ASSISTANT_MCP_TOOLS.LOCATION_GET,
  MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE,
  MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE,
  MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ,
  MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER,
]);

export const MOBILE_ASSISTANT_ALARM_ACTION = Object.freeze({
  LIST: 'list',
  CREATE: 'create',
  CANCEL: 'cancel',
} as const);

export type MobileAssistantAlarmAction =
  (typeof MOBILE_ASSISTANT_ALARM_ACTION)[keyof typeof MOBILE_ASSISTANT_ALARM_ACTION];

export const MOBILE_ASSISTANT_CALENDAR_ACTION = Object.freeze({
  LIST_EVENTS: 'list_events',
  CREATE_EVENT: 'create_event',
  UPDATE_EVENT: 'update_event',
  DELETE_EVENT: 'delete_event',
  LIST_REMINDERS: 'list_reminders',
  CREATE_REMINDER: 'create_reminder',
  COMPLETE_REMINDER: 'complete_reminder',
  DELETE_REMINDER: 'delete_reminder',
} as const);

export type MobileAssistantCalendarAction =
  (typeof MOBILE_ASSISTANT_CALENDAR_ACTION)[keyof typeof MOBILE_ASSISTANT_CALENDAR_ACTION];

export const MOBILE_ASSISTANT_ALARM_KIND = Object.freeze({
  FIXED: 'fixed',
  RELATIVE: 'relative',
  COUNTDOWN: 'countdown',
} as const);

export type MobileAssistantAlarmKind =
  (typeof MOBILE_ASSISTANT_ALARM_KIND)[keyof typeof MOBILE_ASSISTANT_ALARM_KIND];

export const MOBILE_ASSISTANT_ERROR = Object.freeze({
  NO_DEVICE_REGISTERED: 'no_device_registered',
  CAPABILITY_DISABLED: 'capability_disabled',
  ALARMKIT_UNAVAILABLE: 'alarmkit_unavailable',
  PERMISSION_DENIED: 'permission_denied',
  DEVICE_TIMEOUT: 'device_timeout',
  INVALID_REQUEST: 'invalid_request',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  COMMAND_EXPIRED: 'command_expired',
  COMMAND_IN_FLIGHT: 'command_in_flight',
  ACCOUNT_MISMATCH: 'account_mismatch',
  LIMIT_REACHED: 'limit_reached',
  EXECUTION_FAILED: 'execution_failed',
  UNSUPPORTED_PLATFORM: 'unsupported_platform',
} as const);

export type MobileAssistantErrorCode =
  (typeof MOBILE_ASSISTANT_ERROR)[keyof typeof MOBILE_ASSISTANT_ERROR];

export const MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION = 26 as const;

export const MOBILE_ASSISTANT_ALARM_FALLBACK_KIND = Object.freeze({
  REMINDER: 'reminder',
  CALENDAR_EVENT: 'calendar_event',
} as const);

export type MobileAssistantAlarmFallbackKind =
  (typeof MOBILE_ASSISTANT_ALARM_FALLBACK_KIND)[keyof typeof MOBILE_ASSISTANT_ALARM_FALLBACK_KIND];

export const MOBILE_ASSISTANT_ALARM_FALLBACK_ERROR_CODES: readonly MobileAssistantErrorCode[] = Object.freeze([
  MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
  MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
  MOBILE_ASSISTANT_ERROR.UNSUPPORTED_PLATFORM,
  MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED,
]);

const ALARM_FALLBACK_ERROR_CODE_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_ALARM_FALLBACK_ERROR_CODES);
const IOS_MAJOR_VERSION_RE = /^(\d+)(?:[.\s_-]|$)/;
const ALARM_FALLBACK_DEFAULT_TITLE = 'Alarm Reminder';
const ALARM_FALLBACK_CALENDAR_DURATION_MS = 15 * 60_000;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;
const WEEKDAY_LABELS: readonly string[] = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

function toSafeIsoString(epochMs: number): string | null {
  if (!Number.isFinite(epochMs) || epochMs < 0 || epochMs > MAX_SAFE_DATE_MS) return null;
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toISOString();
  } catch {
    return null;
  }
}

function getZonedWallParts(
  epochMs: number,
  formatter: Intl.DateTimeFormat,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatter.formatToParts(new Date(epochMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number.parseInt(parts.find((part) => part.type === type)?.value ?? '0', 10);
  const rawHour = read('hour');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: read('minute'),
    second: read('second'),
  };
}

const DST_SAMPLE_OFFSETS_MS: readonly number[] = Object.freeze([-18 * 3_600_000, 0, 18 * 3_600_000]);

function wallClockKey(parts: { year: number; month: number; day: number; hour: number; minute: number }): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
}

/**
 * Resolve a local wall-clock `(year, month, day, hour, minute)` in an IANA timezone
 * to a UTC epoch ms strictly after `nowMs`.
 *
 * - Normal days: returns the unique matching instant if `> nowMs`.
 * - DST fall-back (ambiguous): returns the earliest exact matching instant `> nowMs`.
 * - DST spring-forward (skipped gap, e.g. 02:30 when 02:00 jumps to 03:00):
 *   shifts forward past the gap (never earlier than the requested wall-clock time).
 */
function resolveZonedWallClockMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  nowMs: number,
  formatter: Intl.DateTimeFormat,
): number | null {
  const targetWallKey = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  if (!Number.isFinite(targetWallKey) || targetWallKey < -MAX_SAFE_DATE_MS || targetWallKey > MAX_SAFE_DATE_MS) {
    return null;
  }

  const candidates = new Set<number>();
  for (const deltaMs of DST_SAMPLE_OFFSETS_MS) {
    const sampleMs = targetWallKey + deltaMs;
    if (!Number.isFinite(sampleMs) || sampleMs < -MAX_SAFE_DATE_MS || sampleMs > MAX_SAFE_DATE_MS) {
      continue;
    }
    const sampleWall = getZonedWallParts(sampleMs, formatter);
    const sampleOffsetMs = Date.UTC(
      sampleWall.year,
      sampleWall.month - 1,
      sampleWall.day,
      sampleWall.hour,
      sampleWall.minute,
      sampleWall.second,
      0,
    ) - sampleMs;
    const candidateMs = targetWallKey - sampleOffsetMs;
    if (toSafeIsoString(candidateMs)) {
      candidates.add(candidateMs);
    }
  }

  const sorted = [...candidates].sort((a, b) => a - b);
  // First pass: exact wall-clock matches (covers normal days and fall-back ambiguous hours).
  for (const candidateMs of sorted) {
    if (candidateMs <= nowMs) continue;
    const resolvedWall = getZonedWallParts(candidateMs, formatter);
    if (
      resolvedWall.year === year
      && resolvedWall.month === month
      && resolvedWall.day === day
      && resolvedWall.hour === hour
      && resolvedWall.minute === minute
    ) {
      return candidateMs;
    }
  }

  // Second pass: skipped spring-forward wall time shifts forward to >= requested wall clock.
  for (const candidateMs of sorted) {
    if (candidateMs <= nowMs) continue;
    const resolvedWall = getZonedWallParts(candidateMs, formatter);
    if (wallClockKey(resolvedWall) >= targetWallKey) {
      return candidateMs;
    }
  }

  return null;
}

export function isMobileAssistantAlarmFallbackError(errorCode: unknown): boolean {
  return typeof errorCode === 'string' && ALARM_FALLBACK_ERROR_CODE_SET.has(errorCode);
}

/**
 * Check whether a registered device is running an iOS version older than iOS 26
 * (the minimum OS version required for Apple AlarmKit).
 */
export function isIosVersionBelowAlarmKit(platform: unknown, osVersion: unknown): boolean {
  if (normalizePlatform(platform) !== MOBILE_ASSISTANT_PLATFORM.IOS) return false;
  if (typeof osVersion !== 'string') return false;
  const match = IOS_MAJOR_VERSION_RE.exec(osVersion.trim());
  if (!match?.[1]) return false;
  const major = Number.parseInt(match[1], 10);
  return Number.isInteger(major) && major > 0 && major < MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION;
}

/**
 * Resolve a concrete target timestamp (epoch ms) from an `alarm.create` payload
 * so unavailable system alarms can fall back to a timed reminder or calendar event.
 *
 * Relative (`hour` + `minute`) alarms require an explicit valid IANA `timeZone`
 * so the caller's phone-local schedule is never silently interpreted in the daemon's
 * own timezone.
 */
export function resolveMobileAssistantAlarmTargetMs(
  payload: Record<string, unknown>,
  nowMs: number = Date.now(),
  timeZone?: string | null,
): number | null {
  if (typeof payload.fireAtMs === 'number' && Number.isFinite(payload.fireAtMs)) {
    const candidate = Math.trunc(payload.fireAtMs);
    return toSafeIsoString(candidate) ? candidate : null;
  }
  if (!Number.isFinite(nowMs) || nowMs < 0 || nowMs > MAX_SAFE_DATE_MS) {
    return null;
  }
  if (
    typeof payload.durationSeconds === 'number'
    && Number.isFinite(payload.durationSeconds)
    && payload.durationSeconds > 0
    && payload.durationSeconds <= MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS
  ) {
    const candidate = Math.trunc(nowMs + payload.durationSeconds * 1000);
    return toSafeIsoString(candidate) ? candidate : null;
  }
  if (
    typeof payload.hour === 'number'
    && Number.isInteger(payload.hour)
    && payload.hour >= 0
    && payload.hour <= 23
    && typeof payload.minute === 'number'
    && Number.isInteger(payload.minute)
    && payload.minute >= 0
    && payload.minute <= 59
  ) {
    const normalizedTz = normalizeClientTimezone(timeZone);
    if (!normalizedTz) return null;
    const rawWeekdays = payload.weekdays;
    let allowedDays: Set<number> | null = null;
    if (Array.isArray(rawWeekdays) && rawWeekdays.length > 0) {
      allowedDays = new Set<number>();
      for (const day of rawWeekdays) {
        if (typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6) {
          allowedDays.add(day);
        }
      }
      if (allowedDays.size === 0) return null;
    }
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: normalizedTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const nowParts = getZonedWallParts(nowMs, formatter);
    for (let offset = 0; offset <= 7; offset += 1) {
      const dayRef = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + offset));
      if (allowedDays && !allowedDays.has(dayRef.getUTCDay())) continue;
      const candidateMs = resolveZonedWallClockMs(
        dayRef.getUTCFullYear(),
        dayRef.getUTCMonth() + 1,
        dayRef.getUTCDate(),
        payload.hour,
        payload.minute,
        nowMs,
        formatter,
      );
      if (candidateMs !== null) {
        return candidateMs;
      }
    }
    return null;
  }
  return null;
}

function buildAlarmFallbackTitle(payload: Record<string, unknown>): string {
  const raw = typeof payload.label === 'string' ? payload.label.trim() : '';
  return raw ? raw.slice(0, MOBILE_ASSISTANT_LIMITS.MAX_TITLE_CHARS) : ALARM_FALLBACK_DEFAULT_TITLE;
}

function buildAlarmFallbackNotes(
  payload: Record<string, unknown>,
  fallbackReason?: string,
  timeZone?: string | null,
): string {
  const parts = [
    fallbackReason
      ? `Created automatically as a fallback because system alarm was unavailable (${fallbackReason}).`
      : 'Created automatically as a fallback because system alarm was unavailable.',
  ];
  const normalizedTz = normalizeClientTimezone(timeZone);
  if (normalizedTz && typeof payload.hour === 'number' && typeof payload.minute === 'number') {
    parts.push(`Timezone: ${normalizedTz}.`);
  }
  if (Array.isArray(payload.weekdays) && payload.weekdays.length > 0) {
    const labels: string[] = [];
    for (const day of payload.weekdays) {
      if (typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6) {
        const name = WEEKDAY_LABELS[day]!;
        if (!labels.includes(name)) labels.push(name);
      }
    }
    if (labels.length > 0) {
      parts.push(`Requested repeat weekdays: ${labels.join(', ')}.`);
    }
  }
  return parts.join(' ').slice(0, MOBILE_ASSISTANT_LIMITS.MAX_NOTES_CHARS);
}

/**
 * Build a validated `reminders.create` payload from an `alarm.create` payload
 * when the system alarm cannot be created. Returns null if the target timestamp
 * cannot be resolved safely (e.g. missing timezone for relative alarms or out-of-range Date).
 */
export function buildAlarmFallbackReminderPayload(
  payload: Record<string, unknown>,
  opts: { nowMs?: number; fallbackReason?: string; timeZone?: string | null } = {},
): Record<string, unknown> | null {
  const targetMs = resolveMobileAssistantAlarmTargetMs(payload, opts.nowMs ?? Date.now(), opts.timeZone);
  if (targetMs === null) return null;
  const dueIso = toSafeIsoString(targetMs);
  if (!dueIso) return null;
  const out: Record<string, unknown> = {
    title: buildAlarmFallbackTitle(payload),
    dueIso,
    priority: 1,
    notes: buildAlarmFallbackNotes(payload, opts.fallbackReason, opts.timeZone),
  };
  const validUrl = normalizeMobileAssistantDeepLinkUrl(payload.url);
  if (validUrl) out.url = validUrl;
  return out;
}

/**
 * Build a validated `calendar.create_event` payload with an on-time alert from an
 * `alarm.create` payload when neither system alarm nor reminder can be created.
 * Returns null if start or end timestamp cannot be represented as a valid ISO string.
 */
export function buildAlarmFallbackCalendarEventPayload(
  payload: Record<string, unknown>,
  opts: { nowMs?: number; fallbackReason?: string; timeZone?: string | null } = {},
): Record<string, unknown> | null {
  const targetMs = resolveMobileAssistantAlarmTargetMs(payload, opts.nowMs ?? Date.now(), opts.timeZone);
  if (targetMs === null) return null;
  const startIso = toSafeIsoString(targetMs);
  const endIso = toSafeIsoString(targetMs + ALARM_FALLBACK_CALENDAR_DURATION_MS);
  if (!startIso || !endIso) return null;
  const out: Record<string, unknown> = {
    title: buildAlarmFallbackTitle(payload),
    startIso,
    endIso,
    alarmOffsetMinutes: 0,
    notes: buildAlarmFallbackNotes(payload, opts.fallbackReason, opts.timeZone),
  };
  const validUrl = normalizeMobileAssistantDeepLinkUrl(payload.url);
  if (validUrl) out.url = validUrl;
  return out;
}

export const MOBILE_ASSISTANT_LIMITS = Object.freeze({
  MIN_TIMEOUT_MS: 2_000,
  MAX_TIMEOUT_MS: 25_000,
  DEFAULT_TIMEOUT_MS: 15_000,
  MAX_DEVICE_ID_CHARS: 128,
  MAX_DEVICE_NAME_CHARS: 120,
  MAX_OS_VERSION_CHARS: 64,
  MAX_PUSH_TOKEN_CHARS: 512,
  MAX_BUNDLE_ID_CHARS: 200,
  MAX_COMMAND_ID_CHARS: 128,
  MAX_ITEM_ID_CHARS: 256,
  MAX_LABEL_CHARS: 200,
  MAX_TITLE_CHARS: 300,
  MAX_LOCATION_TEXT_CHARS: 300,
  MAX_NOTES_CHARS: 2_000,
  MAX_URL_CHARS: 512,
  MAX_DEEP_LINK_ID_CHARS: 256,
  MAX_ISO_CHARS: 64,
  MAX_ERROR_CODE_CHARS: 64,
  MAX_ERROR_MESSAGE_CHARS: 500,
  MAX_RESULT_JSON_BYTES: 32_768,
  MAX_PAYLOAD_JSON_BYTES: 16_384,
  MAX_LIST_LIMIT: 100,
  DEFAULT_LIST_LIMIT: 20,
  MAX_PENDING_LIMIT: 50,
  DEFAULT_PENDING_LIMIT: 20,
  MAX_COUNTDOWN_SECONDS: 7 * 24 * 3600,
  MAX_ALARM_OFFSET_MINUTES: 7 * 24 * 60,
  MAX_PRIORITY: 9,
} as const);

export interface MobileAssistantCachedLocation {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  altitudeMeters?: number;
  speedMps?: number;
  headingDegrees?: number;
  floor?: number;
  timestampMs: number;
  source?: string;
  locality?: string;
  address?: string;
}

export function normalizeLocationPlaceText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS);
}

/**
 * Prefer the full street address over the coarse city/locality label when
 * presenting a resolved location to the user.
 */
export function resolveMobileAssistantPlace(
  location?: { address?: string | null; locality?: string | null } | null,
): string | undefined {
  if (!location) return undefined;
  return normalizeLocationPlaceText(location.address) ?? normalizeLocationPlaceText(location.locality);
}

/**
 * Check whether two cached locations represent the exact same fix
 * (`timestampMs`, `latitude`, and `longitude` all match).
 */
export function isSameCachedLocationFix(
  a: Pick<MobileAssistantCachedLocation, 'timestampMs' | 'latitude' | 'longitude'>,
  b: Pick<MobileAssistantCachedLocation, 'timestampMs' | 'latitude' | 'longitude'>,
): boolean {
  return a.timestampMs === b.timestampMs
    && a.latitude === b.latitude
    && a.longitude === b.longitude;
}

/**
 * Merge cached location updates for the same fix without dropping already
 * resolved `address` or `locality` fields when the incoming payload omits them
 * or carries empty/invalid values. Genuinely different fixes never inherit old
 * place metadata.
 */
export function mergeCachedLocationSameFix(
  existing: MobileAssistantCachedLocation | null | undefined,
  incoming: MobileAssistantCachedLocation,
): MobileAssistantCachedLocation {
  const incomingAddress = normalizeLocationPlaceText(incoming.address);
  const incomingLocality = normalizeLocationPlaceText(incoming.locality);
  if (!existing || !isSameCachedLocationFix(existing, incoming)) {
    const cleaned: MobileAssistantCachedLocation = { ...incoming };
    if (incomingAddress) cleaned.address = incomingAddress;
    else delete cleaned.address;
    if (incomingLocality) cleaned.locality = incomingLocality;
    else delete cleaned.locality;
    return cleaned;
  }
  const mergedAddress = incomingAddress ?? normalizeLocationPlaceText(existing.address);
  const mergedLocality = incomingLocality ?? normalizeLocationPlaceText(existing.locality);
  const merged: MobileAssistantCachedLocation = { ...incoming };
  if (mergedAddress) merged.address = mergedAddress;
  else delete merged.address;
  if (mergedLocality) merged.locality = mergedLocality;
  else delete merged.locality;
  return merged;
}

export interface MobileAssistantDeviceSummary {
  deviceId: string;
  platform: MobileAssistantPlatform;
  deviceName: string;
  osVersion: string | null;
  capabilities: MobileAssistantCapabilities;
  hasPushToken: boolean;
  pushBundleId: string | null;
  cachedLocation: MobileAssistantCachedLocation | null;
  cachedLocationAt: number | null;
  lastSeenAt: number;
  updatedAt: number;
}

export interface MobileAssistantPendingCommand {
  commandId: string;
  deviceId: string;
  command: MobileAssistantCommand;
  payload: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

export interface MobileAssistantCommandPendingWsMessage {
  type: typeof MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING;
  commandId: string;
  deviceId: string;
  command: MobileAssistantCommand;
  expiresAt: number;
}

export interface MobileAssistantResultPubSubMessage {
  commandId: string;
  userId: string;
  deviceId: string;
  ok: boolean;
  data?: unknown;
  errorCode?: string;
  errorMessage?: string;
  completedAt: number;
}

export interface MobileAssistantWakePubSubMessage {
  originPodId: string;
  userId: string;
  commandId: string;
  deviceId: string;
  command: MobileAssistantCommand;
  expiresAt: number;
}

export interface MobileAssistantInvokeResponse {
  ok: boolean;
  commandId: string;
  deviceId?: string;
  stale?: boolean;
  data?: unknown;
  cachedAt?: number | null;
  errorCode?: string;
  error?: string;
}

const COMMAND_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_COMMAND_LIST);
const ALARM_KIND_SET: ReadonlySet<string> = new Set(Object.values(MOBILE_ASSISTANT_ALARM_KIND));
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const ANY_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const ANY_WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1F\x7F]/;
const HIERARCHICAL_DEEP_LINK_PREFIX_RE = /^(?:imcodes|https):\/\//i;
const RAW_AUTHORITY_USERINFO_RE = /^(?:imcodes|https):\/\/[^/?#]*@/i;
const ALLOWED_DEEP_LINK_PROTOCOLS: ReadonlySet<string> = new Set(['imcodes:', 'https:']);

/**
 * Strictly validate an optional deep-link URL for mobile calendar events and reminders.
 * Allows only hierarchical `imcodes://` and `https://` URLs with no credentials, whitespace,
 * or control characters (no implicit trimming).
 */
export function normalizeMobileAssistantDeepLinkUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MOBILE_ASSISTANT_LIMITS.MAX_URL_CHARS) return null;
  if (ANY_WHITESPACE_OR_CONTROL_RE.test(value)) return null;
  if (!HIERARCHICAL_DEEP_LINK_PREFIX_RE.test(value)) return null;
  if (RAW_AUTHORITY_USERINFO_RE.test(value)) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_DEEP_LINK_PROTOCOLS.has(protocol)) return null;
  if (parsed.username || parsed.password) return null;
  if (protocol === 'https:') {
    if (!parsed.hostname) return null;
  } else {
    const hasPath = parsed.pathname.replace(/^\/+/, '').length > 0;
    if (!parsed.hostname && !hasPath) return null;
  }
  return value;
}

/**
 * Build a canonical `imcodes://session/<sessionName>?serverId=<serverId>` deep link
 * matching `web/src/native-deep-link.ts` round-trip parsing. Returns null if either
 * identifier is missing, has leading/trailing whitespace, exceeds 256 chars, contains
 * control characters or lone surrogates, cannot survive path normalization (`.` / `..`),
 * or produces a URL exceeding `MAX_URL_CHARS`.
 */
export function buildMobileAssistantSessionDeepLink(args: {
  serverId?: string | null;
  sessionName?: string | null;
}): string | null {
  const serverId = typeof args.serverId === 'string' ? args.serverId : '';
  const sessionName = typeof args.sessionName === 'string' ? args.sessionName : '';
  if (!serverId || !sessionName) return null;
  if (serverId !== serverId.trim() || sessionName !== sessionName.trim()) return null;
  if (
    serverId.length > MOBILE_ASSISTANT_LIMITS.MAX_DEEP_LINK_ID_CHARS
    || sessionName.length > MOBILE_ASSISTANT_LIMITS.MAX_DEEP_LINK_ID_CHARS
  ) {
    return null;
  }
  if (ANY_CONTROL_CHAR_RE.test(serverId) || ANY_CONTROL_CHAR_RE.test(sessionName)) return null;
  if (sessionName === '.' || sessionName === '..') return null;

  let candidate: string;
  try {
    candidate = `imcodes://session/${encodeURIComponent(sessionName)}?serverId=${encodeURIComponent(serverId)}`;
  } catch {
    // Reject lone UTF-16 surrogates that throw URIError.
    return null;
  }
  return normalizeMobileAssistantDeepLinkUrl(candidate);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readBoundedTrimmedString(value: unknown, maxLen: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

export function isMobileAssistantCommand(value: unknown): value is MobileAssistantCommand {
  return typeof value === 'string' && COMMAND_SET.has(value);
}

export function isMobileAssistantCommandPendingWsMessage(
  value: unknown,
): value is MobileAssistantCommandPendingWsMessage {
  if (!isPlainRecord(value)) return false;
  if (value.type !== MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING) return false;
  const commandId = normalizeCommandId(value.commandId);
  const deviceId = normalizeDeviceId(value.deviceId);
  return Boolean(
    commandId
    && deviceId
    && isMobileAssistantCommand(value.command)
    && typeof value.expiresAt === 'number'
    && Number.isFinite(value.expiresAt),
  );
}

export function clampMobileAssistantTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS;
  }
  const rounded = Math.trunc(value);
  if (rounded < MOBILE_ASSISTANT_LIMITS.MIN_TIMEOUT_MS) {
    return MOBILE_ASSISTANT_LIMITS.MIN_TIMEOUT_MS;
  }
  if (rounded > MOBILE_ASSISTANT_LIMITS.MAX_TIMEOUT_MS) {
    return MOBILE_ASSISTANT_LIMITS.MAX_TIMEOUT_MS;
  }
  return rounded;
}

export function clampMobileAssistantListLimit(value: unknown, max: number = MOBILE_ASSISTANT_LIMITS.MAX_LIST_LIMIT): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.min(MOBILE_ASSISTANT_LIMITS.DEFAULT_LIST_LIMIT, max);
  }
  const rounded = Math.trunc(value);
  if (rounded < 1) return 1;
  if (rounded > max) return max;
  return rounded;
}

export function normalizeDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_ID_CHARS) return null;
  if (!SAFE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeCommandId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_COMMAND_ID_CHARS) return null;
  if (!SAFE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizePlatform(value: unknown): MobileAssistantPlatform | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === MOBILE_ASSISTANT_PLATFORM.IOS) return MOBILE_ASSISTANT_PLATFORM.IOS;
  if (lower === MOBILE_ASSISTANT_PLATFORM.ANDROID) return MOBILE_ASSISTANT_PLATFORM.ANDROID;
  if (lower === MOBILE_ASSISTANT_PLATFORM.OTHER) return MOBILE_ASSISTANT_PLATFORM.OTHER;
  return null;
}

export function emptyMobileAssistantCapabilities(): MobileAssistantCapabilities {
  return {
    location: false,
    backgroundLocation: false,
    alarm: false,
    calendar: false,
    reminders: false,
    sms: false,
    appNotifications: false,
    actions: false,
  };
}

export function normalizeCapabilities(value: unknown): MobileAssistantCapabilities | null {
  if (!isPlainRecord(value)) return null;
  const out = emptyMobileAssistantCapabilities();
  for (const key of MOBILE_ASSISTANT_CAPABILITY_LIST) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'boolean') return null;
    out[key] = raw;
  }
  return out;
}

export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_NAME_CHARS) return null;
  return trimmed;
}

export function normalizeOptionalOsVersion(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_OS_VERSION_CHARS) return null;
  return trimmed;
}

export function normalizeCachedLocation(
  value: unknown,
  fallbackTimestampMs = Date.now(),
): MobileAssistantCachedLocation | null {
  if (!isPlainRecord(value)) return null;
  const lat = value.latitude;
  const lng = value.longitude;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  const rawTs = value.timestampMs;
  const timestampMs =
    typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs >= 0
      ? Math.trunc(rawTs)
      : Math.trunc(fallbackTimestampMs);
  const out: MobileAssistantCachedLocation = {
    latitude: lat,
    longitude: lng,
    timestampMs,
  };
  if (typeof value.accuracyMeters === 'number' && Number.isFinite(value.accuracyMeters) && value.accuracyMeters >= 0) {
    out.accuracyMeters = value.accuracyMeters;
  }
  if (typeof value.altitudeMeters === 'number' && Number.isFinite(value.altitudeMeters)) {
    out.altitudeMeters = value.altitudeMeters;
  }
  if (typeof value.speedMps === 'number' && Number.isFinite(value.speedMps) && value.speedMps >= 0) {
    out.speedMps = value.speedMps;
  }
  if (typeof value.headingDegrees === 'number' && Number.isFinite(value.headingDegrees) && value.headingDegrees >= 0 && value.headingDegrees <= 360) {
    out.headingDegrees = value.headingDegrees;
  }
  if (typeof value.floor === 'number' && Number.isFinite(value.floor) && Number.isInteger(value.floor)) {
    out.floor = value.floor;
  }
  if (typeof value.source === 'string' && value.source.trim().length > 0 && value.source.trim().length <= 64) {
    out.source = value.source.trim();
  }
  const locality = normalizeLocationPlaceText(value.locality);
  if (locality) out.locality = locality;
  const address = normalizeLocationPlaceText(value.address);
  if (address) out.address = address;
  return out;
}

export function validateIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_ISO_CHARS) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return trimmed;
}

/** Permanent personal mobile assistant guidance injected into managed session system prompts. */
export const MOBILE_ASSISTANT_SYSTEM_GUIDANCE =
  'Personal mobile assistant (discover via `mcp_tool_search` `group:mobile-assistant` if hidden): for timed reminders, schedules, or external coordination, distinguish and combine as needed: `cron_create`/`cron_create_self` for work the AI executes (checks, monitoring, summaries, reports); `mobile_calendar_manage` (events & reminders) for things the user personally attends, reviews, follows up on, or coordinates externally (meetings, calls, errands, deadlines); `mobile_alarm_manage` (loud alarm/countdown) for time-critical alerts the user must not miss (wake-ups, timers, urgent deadlines; if system alarm is unavailable—e.g. iOS < 26 lacks AlarmKit or alarm is disabled—create auto-falls back to a high-priority reminder and then a calendar event with an on-time alert; report clearly without telling iOS < 26 users to enable Alarm permission). Calendar/reminder/alarm creates auto-attach a deep link back to this session. Combine them when helpful (e.g. cron prepares a brief + calendar/alarm alerts the user). Use `mobile_assistant_status`/`mobile_location_get`/`mobile_sms_read` for connected phones, location, and multi-source inbox, and `mobile_action_trigger` for authorized push-tap or automation-queue phone actions.';

export type ValidateCommandPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validate and normalize the payload for any supported mobile assistant command.
 */
export function validateMobileAssistantCommandPayload(
  command: MobileAssistantCommand,
  rawPayload: unknown,
): ValidateCommandPayloadResult {
  if (rawPayload !== undefined && rawPayload !== null && !isPlainRecord(rawPayload)) {
    return { ok: false, error: 'payload must be an object' };
  }
  const input = isPlainRecord(rawPayload) ? rawPayload : {};

  switch (command) {
    case MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT:
      return { ok: true, payload: {} };

    case MOBILE_ASSISTANT_COMMAND.ALARM_LIST:
      return { ok: true, payload: {} };

    case MOBILE_ASSISTANT_COMMAND.ALARM_CANCEL:
    case MOBILE_ASSISTANT_COMMAND.CALENDAR_DELETE_EVENT:
    case MOBILE_ASSISTANT_COMMAND.REMINDERS_DELETE: {
      const id = readBoundedTrimmedString(input.id, MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS);
      if (!id) return { ok: false, error: 'id is required' };
      return { ok: true, payload: { id } };
    }

    case MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE: {
      const id = readBoundedTrimmedString(input.id, MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS);
      if (!id) return { ok: false, error: 'id is required' };
      const completed = input.completed === undefined ? true : input.completed;
      if (typeof completed !== 'boolean') return { ok: false, error: 'completed must be a boolean' };
      return { ok: true, payload: { id, completed } };
    }

    case MOBILE_ASSISTANT_COMMAND.ALARM_CREATE: {
      const out: Record<string, unknown> = {};
      if (input.label !== undefined) {
        const label = readBoundedTrimmedString(input.label, MOBILE_ASSISTANT_LIMITS.MAX_LABEL_CHARS);
        if (!label) return { ok: false, error: 'invalid label' };
        out.label = label;
      }
      if (input.kind !== undefined) {
        if (typeof input.kind !== 'string' || !ALARM_KIND_SET.has(input.kind)) {
          return { ok: false, error: 'invalid alarm kind' };
        }
        out.kind = input.kind;
      }
      if (input.hour !== undefined) {
        if (typeof input.hour !== 'number' || !Number.isInteger(input.hour) || input.hour < 0 || input.hour > 23) {
          return { ok: false, error: 'hour must be an integer between 0 and 23' };
        }
        out.hour = input.hour;
      }
      if (input.minute !== undefined) {
        if (typeof input.minute !== 'number' || !Number.isInteger(input.minute) || input.minute < 0 || input.minute > 59) {
          return { ok: false, error: 'minute must be an integer between 0 and 59' };
        }
        out.minute = input.minute;
      }
      if (input.weekdays !== undefined) {
        if (!Array.isArray(input.weekdays) || input.weekdays.length > 7) {
          return { ok: false, error: 'weekdays must be an array of up to 7 integers' };
        }
        const days: number[] = [];
        for (const day of input.weekdays) {
          if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
            return { ok: false, error: 'weekday entries must be integers between 0 and 6' };
          }
          if (!days.includes(day)) days.push(day);
        }
        out.weekdays = days;
      }
      if (input.durationSeconds !== undefined) {
        if (
          typeof input.durationSeconds !== 'number'
          || !Number.isInteger(input.durationSeconds)
          || input.durationSeconds < 1
          || input.durationSeconds > MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS
        ) {
          return { ok: false, error: 'durationSeconds must be a positive integer' };
        }
        out.durationSeconds = input.durationSeconds;
      }
      if (input.fireAtMs !== undefined) {
        if (typeof input.fireAtMs !== 'number' || !Number.isSafeInteger(input.fireAtMs) || input.fireAtMs < 0) {
          return { ok: false, error: 'invalid fireAtMs' };
        }
        out.fireAtMs = input.fireAtMs;
      }
      if (input.url !== undefined) {
        const url = normalizeMobileAssistantDeepLinkUrl(input.url);
        if (!url) return { ok: false, error: 'invalid url' };
        out.url = url;
      }
      const hasSchedule =
        (out.hour !== undefined && out.minute !== undefined)
        || out.durationSeconds !== undefined
        || out.fireAtMs !== undefined;
      if (!hasSchedule) {
        return { ok: false, error: 'alarm requires hour+minute, durationSeconds, or fireAtMs' };
      }
      if ((out.hour !== undefined) !== (out.minute !== undefined)) {
        return { ok: false, error: 'hour and minute must be provided together' };
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.CALENDAR_LIST_EVENTS: {
      const out: Record<string, unknown> = {
        limit: clampMobileAssistantListLimit(input.limit),
      };
      if (input.startIso !== undefined) {
        const startIso = validateIsoTimestamp(input.startIso);
        if (!startIso) return { ok: false, error: 'invalid startIso' };
        out.startIso = startIso;
      }
      if (input.endIso !== undefined) {
        const endIso = validateIsoTimestamp(input.endIso);
        if (!endIso) return { ok: false, error: 'invalid endIso' };
        out.endIso = endIso;
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT: {
      const title = readBoundedTrimmedString(input.title, MOBILE_ASSISTANT_LIMITS.MAX_TITLE_CHARS);
      if (!title) return { ok: false, error: 'title is required' };
      const startIso = validateIsoTimestamp(input.startIso);
      if (!startIso) return { ok: false, error: 'valid startIso is required' };
      const endIso = validateIsoTimestamp(input.endIso);
      if (!endIso) return { ok: false, error: 'valid endIso is required' };
      if (Date.parse(endIso) < Date.parse(startIso)) {
        return { ok: false, error: 'endIso must not be before startIso' };
      }
      const out: Record<string, unknown> = { title, startIso, endIso };
      if (input.allDay !== undefined) {
        if (typeof input.allDay !== 'boolean') return { ok: false, error: 'allDay must be a boolean' };
        out.allDay = input.allDay;
      }
      if (input.location !== undefined) {
        const loc = readBoundedTrimmedString(input.location, MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS);
        if (!loc) return { ok: false, error: 'invalid location' };
        out.location = loc;
      }
      if (input.notes !== undefined) {
        const notes = readBoundedTrimmedString(input.notes, MOBILE_ASSISTANT_LIMITS.MAX_NOTES_CHARS);
        if (!notes) return { ok: false, error: 'invalid notes' };
        out.notes = notes;
      }
      if (input.url !== undefined) {
        const url = normalizeMobileAssistantDeepLinkUrl(input.url);
        if (!url) return { ok: false, error: 'invalid url' };
        out.url = url;
      }
      if (input.alarmOffsetMinutes !== undefined) {
        if (
          typeof input.alarmOffsetMinutes !== 'number'
          || !Number.isInteger(input.alarmOffsetMinutes)
          || input.alarmOffsetMinutes < -MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES
          || input.alarmOffsetMinutes > MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES
        ) {
          return { ok: false, error: 'invalid alarmOffsetMinutes' };
        }
        out.alarmOffsetMinutes = input.alarmOffsetMinutes;
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT: {
      const id = readBoundedTrimmedString(input.id, MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS);
      if (!id) return { ok: false, error: 'id is required' };
      const out: Record<string, unknown> = { id };
      let hasField = false;
      if (input.title !== undefined) {
        const title = readBoundedTrimmedString(input.title, MOBILE_ASSISTANT_LIMITS.MAX_TITLE_CHARS);
        if (!title) return { ok: false, error: 'invalid title' };
        out.title = title;
        hasField = true;
      }
      let startMs: number | null = null;
      let endMs: number | null = null;
      if (input.startIso !== undefined) {
        const startIso = validateIsoTimestamp(input.startIso);
        if (!startIso) return { ok: false, error: 'invalid startIso' };
        out.startIso = startIso;
        startMs = Date.parse(startIso);
        hasField = true;
      }
      if (input.endIso !== undefined) {
        const endIso = validateIsoTimestamp(input.endIso);
        if (!endIso) return { ok: false, error: 'invalid endIso' };
        out.endIso = endIso;
        endMs = Date.parse(endIso);
        hasField = true;
      }
      if (startMs !== null && endMs !== null && endMs < startMs) {
        return { ok: false, error: 'endIso must not be before startIso' };
      }
      if (input.allDay !== undefined) {
        if (typeof input.allDay !== 'boolean') return { ok: false, error: 'allDay must be a boolean' };
        out.allDay = input.allDay;
        hasField = true;
      }
      if (input.location !== undefined) {
        const loc = readBoundedTrimmedString(input.location, MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS);
        if (!loc) return { ok: false, error: 'invalid location' };
        out.location = loc;
        hasField = true;
      }
      if (input.notes !== undefined) {
        const notes = readBoundedTrimmedString(input.notes, MOBILE_ASSISTANT_LIMITS.MAX_NOTES_CHARS);
        if (!notes) return { ok: false, error: 'invalid notes' };
        out.notes = notes;
        hasField = true;
      }
      if (input.url !== undefined) {
        if (input.url === null || input.url === '') {
          out.url = '';
        } else {
          const url = normalizeMobileAssistantDeepLinkUrl(input.url);
          if (!url) return { ok: false, error: 'invalid url' };
          out.url = url;
        }
        hasField = true;
      }
      if (input.alarmOffsetMinutes !== undefined) {
        if (
          typeof input.alarmOffsetMinutes !== 'number'
          || !Number.isInteger(input.alarmOffsetMinutes)
          || input.alarmOffsetMinutes < -MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES
          || input.alarmOffsetMinutes > MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES
        ) {
          return { ok: false, error: 'invalid alarmOffsetMinutes' };
        }
        out.alarmOffsetMinutes = input.alarmOffsetMinutes;
        hasField = true;
      }
      if (!hasField) {
        return { ok: false, error: 'at least one updatable field is required' };
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.REMINDERS_LIST: {
      const out: Record<string, unknown> = {
        limit: clampMobileAssistantListLimit(input.limit),
      };
      if (input.includeCompleted !== undefined) {
        if (typeof input.includeCompleted !== 'boolean') {
          return { ok: false, error: 'includeCompleted must be a boolean' };
        }
        out.includeCompleted = input.includeCompleted;
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE: {
      const title = readBoundedTrimmedString(input.title, MOBILE_ASSISTANT_LIMITS.MAX_TITLE_CHARS);
      if (!title) return { ok: false, error: 'title is required' };
      const out: Record<string, unknown> = { title };
      if (input.dueIso !== undefined) {
        const dueIso = validateIsoTimestamp(input.dueIso);
        if (!dueIso) return { ok: false, error: 'invalid dueIso' };
        out.dueIso = dueIso;
      }
      if (input.priority !== undefined) {
        if (
          typeof input.priority !== 'number'
          || !Number.isInteger(input.priority)
          || input.priority < 0
          || input.priority > MOBILE_ASSISTANT_LIMITS.MAX_PRIORITY
        ) {
          return { ok: false, error: 'priority must be an integer between 0 and 9' };
        }
        out.priority = input.priority;
      }
      if (input.notes !== undefined) {
        const notes = readBoundedTrimmedString(input.notes, MOBILE_ASSISTANT_LIMITS.MAX_NOTES_CHARS);
        if (!notes) return { ok: false, error: 'invalid notes' };
        out.notes = notes;
      }
      if (input.url !== undefined) {
        const url = normalizeMobileAssistantDeepLinkUrl(input.url);
        if (!url) return { ok: false, error: 'invalid url' };
        out.url = url;
      }
      return { ok: true, payload: out };
    }

    case MOBILE_ASSISTANT_COMMAND.SMS_LIST: {
      const out: Record<string, unknown> = {
        limit: clampMobileAssistantListLimit(input.limit),
      };
      if (input.sinceId !== undefined) {
        const sinceId = readBoundedTrimmedString(input.sinceId, MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS);
        if (!sinceId) return { ok: false, error: 'invalid sinceId' };
        out.sinceId = sinceId;
      }
      if (input.sinceMs !== undefined) {
        if (typeof input.sinceMs !== 'number' || !Number.isFinite(input.sinceMs) || input.sinceMs < 0) {
          return { ok: false, error: 'invalid sinceMs' };
        }
        out.sinceMs = Math.trunc(input.sinceMs);
      }
      if (input.untilMs !== undefined) {
        if (typeof input.untilMs !== 'number' || !Number.isFinite(input.untilMs) || input.untilMs < 0) {
          return { ok: false, error: 'invalid untilMs' };
        }
        out.untilMs = Math.trunc(input.untilMs);
      }
      if (typeof out.sinceMs === 'number' && typeof out.untilMs === 'number' && out.untilMs < out.sinceMs) {
        return { ok: false, error: 'untilMs must not be before sinceMs' };
      }
      if (input.sender !== undefined) {
        const sender = readBoundedTrimmedString(input.sender, 128);
        if (!sender) return { ok: false, error: 'invalid sender' };
        out.sender = sender;
      }
      if (input.query !== undefined) {
        const query = readBoundedTrimmedString(input.query, 200);
        if (!query) return { ok: false, error: 'invalid query' };
        out.query = query;
      }
      if (input.includeOtp !== undefined) {
        if (typeof input.includeOtp !== 'boolean') {
          return { ok: false, error: 'includeOtp must be a boolean' };
        }
        out.includeOtp = input.includeOtp;
      }
      return { ok: true, payload: out };
    }
  }
}

export function sanitizeMobileAssistantErrorText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function exceedsJsonByteLimit(value: unknown, maxBytes: number): boolean {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return false;
    return new TextEncoder().encode(serialized).length > maxBytes;
  } catch {
    return true;
  }
}
