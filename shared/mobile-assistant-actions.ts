/**
 * Shared, platform-agnostic contract for IM.codes bidirectional Super-Assistant
 * reverse phone actions (`push_tap` notification tap execution + `queue` Pull-to-Run
 * automation queue) and dynamic Shortcuts endpoints.
 *
 * Pure JS only (no Node imports) so daemon, server, and web share the exact
 * same paths, constants, allowlist policy checks, and strict validators.
 */

import { MOBILE_ASSISTANT_API_PREFIX, normalizeDeviceId } from './mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES,
  MOBILE_ASSISTANT_SMS_DAEMON_SEND_TYPE,
  MOBILE_ASSISTANT_SMS_SKIP_INLINE_ROUTING_FIELD,
  type SmsRuleTriggerAttachmentSummary,
} from './mobile-assistant-sms.js';

export const MOBILE_ASSISTANT_ACTION_SUBPATH = Object.freeze({
  SETTINGS: '/actions/settings',
  TRIGGER: '/actions/trigger',
  LIST: '/actions',
  BY_ID: '/actions/:id',
  CANCEL: '/actions/:id/cancel',
  CLAIM: '/actions/claim',
  ACK: '/actions/:id/ack',
  SHORTCUTS_TARGETS: '/shortcuts/targets',
  SHORTCUTS_SEND: '/shortcuts/send',
  SHORTCUTS_BRIEF: '/shortcuts/brief',
} as const);

export const MOBILE_ASSISTANT_ACTION_API_PATH = Object.freeze({
  SETTINGS: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.SETTINGS}`,
  TRIGGER: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.TRIGGER}`,
  LIST: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.LIST}`,
  byId: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/actions/${encodeURIComponent(id)}`,
  cancel: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/actions/${encodeURIComponent(id)}/cancel`,
  CLAIM: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.CLAIM}`,
  ack: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/actions/${encodeURIComponent(id)}/ack`,
  SHORTCUTS_TARGETS: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_TARGETS}`,
  SHORTCUTS_SEND: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_SEND}`,
  SHORTCUTS_BRIEF: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_BRIEF}`,
} as const);

export const MOBILE_ASSISTANT_ACTION_PUSH_TYPE = 'mobile_assistant.action' as const;

export const MOBILE_ASSISTANT_ACTION_TYPE = Object.freeze({
  RUN_SHORTCUT: 'run_shortcut',
  OPEN_NAVIGATION: 'open_navigation',
  DIAL_PHONE: 'dial_phone',
  COMPOSE_SMS: 'compose_sms',
  COMPOSE_EMAIL: 'compose_email',
  OPEN_URL: 'open_url',
  COPY_CLIPBOARD: 'copy_clipboard',
  ANDROID_BROADCAST: 'android_broadcast',
} as const);

export type MobileAssistantActionType =
  (typeof MOBILE_ASSISTANT_ACTION_TYPE)[keyof typeof MOBILE_ASSISTANT_ACTION_TYPE];

export const MOBILE_ASSISTANT_ACTION_TYPE_LIST: readonly MobileAssistantActionType[] = Object.freeze([
  MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT,
  MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION,
  MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE,
  MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_SMS,
  MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_EMAIL,
  MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL,
  MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD,
  MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST,
]);

/**
 * Determine whether a reverse action type should be exposed in platform-specific
 * settings and test UIs. Server and daemon validation always accept all types.
 * Web and unknown platforms fall back to cross-device management (show all).
 */
export function isMobileAssistantActionTypeVisibleOnPlatform(
  actionType: MobileAssistantActionType,
  platform: string | null | undefined,
): boolean {
  const normalized = (platform ?? '').trim().toLowerCase();
  if (normalized === 'android') {
    return actionType !== MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT;
  }
  if (normalized === 'ios') {
    return actionType !== MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST;
  }
  return true;
}

export function getVisibleMobileAssistantActionTypes(
  platform: string | null | undefined,
): readonly MobileAssistantActionType[] {
  return MOBILE_ASSISTANT_ACTION_TYPE_LIST.filter((actionType) =>
    isMobileAssistantActionTypeVisibleOnPlatform(actionType, platform),
  );
}

export const MOBILE_ASSISTANT_ACTION_DELIVERY = Object.freeze({
  PUSH_TAP: 'push_tap',
  QUEUE: 'queue',
} as const);

export type MobileAssistantActionDelivery =
  (typeof MOBILE_ASSISTANT_ACTION_DELIVERY)[keyof typeof MOBILE_ASSISTANT_ACTION_DELIVERY];

export const MOBILE_ASSISTANT_ACTION_DELIVERY_LIST: readonly MobileAssistantActionDelivery[] = Object.freeze([
  MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP,
  MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE,
]);

export const MOBILE_ASSISTANT_ACTION_STATUS = Object.freeze({
  PENDING: 'pending',
  QUEUED: 'queued',
  CLAIMED: 'claimed',
  EXECUTED: 'executed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
} as const);

export type MobileAssistantActionStatus =
  (typeof MOBILE_ASSISTANT_ACTION_STATUS)[keyof typeof MOBILE_ASSISTANT_ACTION_STATUS];

export const MOBILE_ASSISTANT_ACTION_STATUS_LIST: readonly MobileAssistantActionStatus[] = Object.freeze([
  MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
  MOBILE_ASSISTANT_ACTION_STATUS.QUEUED,
  MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED,
  MOBILE_ASSISTANT_ACTION_STATUS.EXECUTED,
  MOBILE_ASSISTANT_ACTION_STATUS.FAILED,
  MOBILE_ASSISTANT_ACTION_STATUS.CANCELLED,
  MOBILE_ASSISTANT_ACTION_STATUS.EXPIRED,
]);

export const MOBILE_ASSISTANT_ACTION_NAV_MODE = Object.freeze({
  DRIVING: 'driving',
  WALKING: 'walking',
  TRANSIT: 'transit',
  BICYCLING: 'bicycling',
} as const);

export type MobileAssistantActionNavMode =
  (typeof MOBILE_ASSISTANT_ACTION_NAV_MODE)[keyof typeof MOBILE_ASSISTANT_ACTION_NAV_MODE];

export const MOBILE_ASSISTANT_ACTION_LIMITS = Object.freeze({
  MIN_TTL_SECONDS: 60,
  MAX_TTL_SECONDS: 7 * 24 * 3600,
  DEFAULT_TTL_SECONDS: 24 * 3600,
  MAX_ALLOWLIST_ENTRIES: 100,
  MAX_ID_CHARS: 128,
  MAX_TITLE_CHARS: 120,
  MAX_BODY_CHARS: 500,
  MAX_TAG_CHARS: 64,
  MAX_SHORTCUT_NAME_CHARS: 120,
  MAX_SHORTCUT_INPUT_BYTES: 4_096,
  MAX_URL_CHARS: 2_048,
  MAX_PHONE_CHARS: 32,
  MAX_RECIPIENTS: 20,
  MAX_EMAIL_CHARS: 320,
  MAX_EMAIL_SUBJECT_CHARS: 200,
  MAX_EMAIL_BODY_CHARS: 4_000,
  MAX_SMS_BODY_CHARS: 2_000,
  MAX_DESTINATION_CHARS: 300,
  MAX_CLIPBOARD_CHARS: 4_096,
  MAX_BROADCAST_ACTION_CHARS: 128,
  MAX_EXTRAS_BYTES: 2_048,
  MAX_PAYLOAD_BYTES: 8_192,
  MAX_RESULT_BYTES: 8_192,
  MAX_ERROR_CHARS: 500,
  MAX_LIST_LIMIT: 100,
  DEFAULT_LIST_LIMIT: 20,
  MAX_CLAIM_LIMIT: 20,
  DEFAULT_CLAIM_LIMIT: 5,
  MAX_SHORTCUTS_PROMPT_CHARS: 8_000,
  MAX_SHORTCUTS_TARGETS: 100,
  MAX_SHORTCUTS_BRIEF_REPORTS: 5,
} as const);

export interface MobileAssistantActionSettings {
  enabled: boolean;
  allowedActionTypes: MobileAssistantActionType[];
  allowedShortcuts: string[];
  allowUnlistedShortcuts: boolean;
  allowedBroadcastActions: string[];
  defaultTtlSeconds: number;
}

export interface MobileAssistantAction {
  id: string;
  deviceId: string | null;
  delivery: MobileAssistantActionDelivery;
  status: MobileAssistantActionStatus;
  actionType: MobileAssistantActionType;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  tag: string | null;
  originServerId: string | null;
  originSessionName: string | null;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: number;
  expiresAt: number;
  claimedAt: number | null;
  completedAt: number | null;
}

export interface MobileAssistantShortcutSessionTarget {
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  projectName: string;
  role: string;
  orgUnitName: string | null;
  online: boolean;
  state: string;
  isDefault: boolean;
}

export interface MobileAssistantShortcutRemoteDesktopTarget {
  nodeId: string;
  displayName: string;
  online: boolean;
  role: string;
}

export interface MobileAssistantShortcutTargetsResponse {
  ok: true;
  servers: Array<{ serverId: string; serverName: string; online: boolean }>;
  sessions: MobileAssistantShortcutSessionTarget[];
  remoteDesktops: MobileAssistantShortcutRemoteDesktopTarget[];
}

export interface MobileAssistantShortcutBriefReport {
  id: string;
  title: string;
  summary: string;
  category: string;
  outcome: string;
  reportedAt: number;
}

export interface MobileAssistantShortcutBriefResponse {
  ok: true;
  summary: string;
  activeTasksCount: number;
  pendingApprovalsCount: number;
  unreadReportsCount: number;
  recentReports: MobileAssistantShortcutBriefReport[];
}

export const MOBILE_ASSISTANT_SHORTCUTS_TRIGGER_SOURCE = 'mobile_assistant_shortcuts' as const;

const ACTION_TYPE_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_ACTION_TYPE_LIST);
const DELIVERY_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_ACTION_DELIVERY_LIST);
const STATUS_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_ACTION_STATUS_LIST);
const NAV_MODE_SET: ReadonlySet<string> = new Set(Object.values(MOBILE_ASSISTANT_ACTION_NAV_MODE));
const ALLOWED_ACTION_URL_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:', 'imcodes:']);
const SAFE_ACTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_PHONE_RE = /^[0-9+*#() -]{1,32}$/;
const SAFE_BROADCAST_ACTION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1F\x7F]/;
const ACTION_URL_SCHEME_PREFIX_RE = /^(?:https?|imcodes):\/\//i;
const ACTION_URL_USERINFO_RE = /^(?:https?|imcodes):\/\/[^/?#]*@/i;
const utf8Encoder = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jsonByteLength(value: unknown): number {
  try {
    const raw = JSON.stringify(value);
    return raw === undefined ? Number.POSITIVE_INFINITY : utf8Encoder.encode(raw).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function isMobileAssistantActionType(value: unknown): value is MobileAssistantActionType {
  return typeof value === 'string' && ACTION_TYPE_SET.has(value);
}

export function isMobileAssistantActionDelivery(value: unknown): value is MobileAssistantActionDelivery {
  return typeof value === 'string' && DELIVERY_SET.has(value);
}

export function isMobileAssistantActionStatus(value: unknown): value is MobileAssistantActionStatus {
  return typeof value === 'string' && STATUS_SET.has(value);
}

export function normalizeMobileAssistantActionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ID_CHARS) return null;
  return SAFE_ACTION_ID_RE.test(trimmed) ? trimmed : null;
}

export function clampMobileAssistantActionTtlSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_TTL_SECONDS;
  }
  const rounded = Math.trunc(value);
  if (rounded < MOBILE_ASSISTANT_ACTION_LIMITS.MIN_TTL_SECONDS) {
    return MOBILE_ASSISTANT_ACTION_LIMITS.MIN_TTL_SECONDS;
  }
  if (rounded > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TTL_SECONDS) {
    return MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TTL_SECONDS;
  }
  return rounded;
}

export function clampMobileAssistantActionListLimit(
  value: unknown,
  max: number = MOBILE_ASSISTANT_ACTION_LIMITS.MAX_LIST_LIMIT,
  fallback: number = MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_LIST_LIMIT,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return Math.min(fallback, max);
  const rounded = Math.trunc(value);
  if (rounded < 1) return 1;
  if (rounded > max) return max;
  return rounded;
}

export function defaultMobileAssistantActionSettings(): MobileAssistantActionSettings {
  return {
    enabled: false,
    allowedActionTypes: [...MOBILE_ASSISTANT_ACTION_TYPE_LIST],
    allowedShortcuts: [],
    allowUnlistedShortcuts: false,
    allowedBroadcastActions: [],
    defaultTtlSeconds: MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_TTL_SECONDS,
  };
}

function normalizeStringAllowlist(
  raw: unknown,
  fieldName: string,
  maxEntryLen: number,
  validator?: (entry: string) => boolean,
  caseSensitive = false,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array of strings` };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `${fieldName} entries must be strings` };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxEntryLen || CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, error: `invalid ${fieldName} entry` };
    }
    if (validator && !validator(trimmed)) {
      return { ok: false, error: `invalid ${fieldName} entry` };
    }
    const key = caseSensitive ? trimmed : trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES) {
    return {
      ok: false,
      error: `${fieldName} exceeds max ${MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES} entries`,
    };
  }
  return { ok: true, value: out };
}

export function normalizeMobileAssistantActionSettings(
  raw: unknown,
  base: MobileAssistantActionSettings = defaultMobileAssistantActionSettings(),
): { ok: true; value: MobileAssistantActionSettings } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: 'settings must be an object' };
  }
  let enabled = base.enabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    enabled = raw.enabled;
  }

  let allowedActionTypes = [...base.allowedActionTypes];
  if (raw.allowedActionTypes !== undefined) {
    if (!Array.isArray(raw.allowedActionTypes)) {
      return { ok: false, error: 'allowedActionTypes must be an array' };
    }
    const next: MobileAssistantActionType[] = [];
    for (const entry of raw.allowedActionTypes) {
      if (!isMobileAssistantActionType(entry)) {
        return { ok: false, error: `unsupported actionType: ${String(entry)}` };
      }
      if (!next.includes(entry)) next.push(entry);
    }
    allowedActionTypes = next;
  }

  let allowedShortcuts = [...base.allowedShortcuts];
  if (raw.allowedShortcuts !== undefined) {
    const parsed = normalizeStringAllowlist(
      raw.allowedShortcuts,
      'allowedShortcuts',
      MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUT_NAME_CHARS,
    );
    if (!parsed.ok) return parsed;
    allowedShortcuts = parsed.value;
  }

  let allowUnlistedShortcuts = base.allowUnlistedShortcuts;
  if (raw.allowUnlistedShortcuts !== undefined) {
    if (typeof raw.allowUnlistedShortcuts !== 'boolean') {
      return { ok: false, error: 'allowUnlistedShortcuts must be a boolean' };
    }
    allowUnlistedShortcuts = raw.allowUnlistedShortcuts;
  }

  let allowedBroadcastActions = [...base.allowedBroadcastActions];
  if (raw.allowedBroadcastActions !== undefined) {
    const parsed = normalizeStringAllowlist(
      raw.allowedBroadcastActions,
      'allowedBroadcastActions',
      MOBILE_ASSISTANT_ACTION_LIMITS.MAX_BROADCAST_ACTION_CHARS,
      (entry) => SAFE_BROADCAST_ACTION_RE.test(entry),
      true,
    );
    if (!parsed.ok) return parsed;
    allowedBroadcastActions = parsed.value;
  }

  let defaultTtlSeconds = base.defaultTtlSeconds;
  if (raw.defaultTtlSeconds !== undefined) {
    if (typeof raw.defaultTtlSeconds !== 'number' || !Number.isFinite(raw.defaultTtlSeconds)) {
      return { ok: false, error: 'defaultTtlSeconds must be a finite number' };
    }
    defaultTtlSeconds = clampMobileAssistantActionTtlSeconds(raw.defaultTtlSeconds);
  }

  return {
    ok: true,
    value: {
      enabled,
      allowedActionTypes,
      allowedShortcuts,
      allowUnlistedShortcuts,
      allowedBroadcastActions,
      defaultTtlSeconds,
    },
  };
}

/**
 * Strictly validate an action URL. Permits ONLY hierarchical `https://`, `http://`,
 * and `imcodes://` URLs with no whitespace, control characters, or userinfo credentials.
 */
export function validateMobileAssistantActionUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_URL_CHARS) return null;
  if (WHITESPACE_OR_CONTROL_RE.test(value)) return null;
  if (!ACTION_URL_SCHEME_PREFIX_RE.test(value)) return null;
  if (ACTION_URL_USERINFO_RE.test(value)) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_ACTION_URL_PROTOCOLS.has(protocol)) return null;
  if (parsed.username || parsed.password) return null;
  if (protocol === 'https:' || protocol === 'http:') {
    if (!parsed.hostname) return null;
  } else {
    const hasPath = parsed.pathname.replace(/^\/+/, '').length > 0;
    if (!parsed.hostname && !hasPath) return null;
  }
  return value;
}

export function validateActionPhoneNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_PHONE_CHARS) return null;
  if (!SAFE_PHONE_RE.test(trimmed)) return null;
  if (!/\d/.test(trimmed)) return null;
  return trimmed;
}

function normalizeBoundedShallowObject(
  raw: unknown,
  maxBytes: number,
  fieldName: string,
): { ok: true; value: Record<string, string | number | boolean | null> } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `${fieldName} must be a plain object` };
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k.length > 64 || CONTROL_CHAR_RE.test(k)) {
      return { ok: false, error: `invalid ${fieldName} key` };
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else {
      return { ok: false, error: `${fieldName} values must be scalar primitives` };
    }
  }
  if (jsonByteLength(out) > maxBytes) {
    return { ok: false, error: `${fieldName} exceeds max ${maxBytes} bytes` };
  }
  return { ok: true, value: out };
}

export function validateMobileAssistantActionPayload(
  actionType: MobileAssistantActionType,
  rawPayload: unknown,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainRecord(rawPayload)) {
    return { ok: false, error: 'payload must be an object' };
  }

  let out: Record<string, unknown>;
  switch (actionType) {
    case MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT: {
      if (typeof rawPayload.shortcutName !== 'string') {
        return { ok: false, error: 'shortcutName is required' };
      }
      const name = rawPayload.shortcutName.trim();
      if (
        !name
        || name.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUT_NAME_CHARS
        || CONTROL_CHAR_RE.test(name)
      ) {
        return { ok: false, error: 'invalid shortcutName' };
      }
      out = { shortcutName: name };
      if (rawPayload.input !== undefined && rawPayload.input !== null) {
        if (typeof rawPayload.input === 'string') {
          if (utf8Encoder.encode(rawPayload.input).byteLength > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUT_INPUT_BYTES) {
            return { ok: false, error: 'shortcut input too large' };
          }
          out.input = rawPayload.input;
        } else if (isPlainRecord(rawPayload.input)) {
          if (jsonByteLength(rawPayload.input) > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUT_INPUT_BYTES) {
            return { ok: false, error: 'shortcut input too large' };
          }
          out.input = rawPayload.input;
        } else {
          return { ok: false, error: 'shortcut input must be a string or object' };
        }
      }
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION: {
      const hasDest = typeof rawPayload.destination === 'string' && rawPayload.destination.trim().length > 0;
      const hasLat = rawPayload.latitude !== undefined;
      const hasLng = rawPayload.longitude !== undefined;
      if (!hasDest && !(hasLat && hasLng)) {
        return { ok: false, error: 'destination or latitude+longitude is required' };
      }
      out = {};
      if (hasDest) {
        const dest = (rawPayload.destination as string).trim();
        if (dest.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_DESTINATION_CHARS || CONTROL_CHAR_RE.test(dest)) {
          return { ok: false, error: 'invalid destination' };
        }
        out.destination = dest;
      }
      if (hasLat || hasLng) {
        if (
          typeof rawPayload.latitude !== 'number'
          || !Number.isFinite(rawPayload.latitude)
          || rawPayload.latitude < -90
          || rawPayload.latitude > 90
          || typeof rawPayload.longitude !== 'number'
          || !Number.isFinite(rawPayload.longitude)
          || rawPayload.longitude < -180
          || rawPayload.longitude > 180
        ) {
          return { ok: false, error: 'invalid coordinates' };
        }
        out.latitude = rawPayload.latitude;
        out.longitude = rawPayload.longitude;
      }
      if (rawPayload.mode !== undefined) {
        if (typeof rawPayload.mode !== 'string' || !NAV_MODE_SET.has(rawPayload.mode)) {
          return { ok: false, error: 'invalid navigation mode' };
        }
        out.mode = rawPayload.mode;
      }
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE: {
      const phoneNumber = validateActionPhoneNumber(rawPayload.phoneNumber ?? rawPayload.phone);
      if (!phoneNumber) return { ok: false, error: 'valid phoneNumber is required' };
      out = { phoneNumber };
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_SMS: {
      if (typeof rawPayload.body !== 'string') {
        return { ok: false, error: 'sms body is required' };
      }
      const smsBody = rawPayload.body.replace(/\r\n?/g, '\n');
      if (smsBody.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SMS_BODY_CHARS) {
        return { ok: false, error: 'sms body too long' };
      }
      out = { body: smsBody };
      if (rawPayload.recipient !== undefined && rawPayload.recipient !== null && rawPayload.recipient !== '') {
        const phone = validateActionPhoneNumber(rawPayload.recipient);
        if (!phone) return { ok: false, error: 'invalid recipient' };
        out.recipient = phone;
      }
      if (rawPayload.recipients !== undefined) {
        if (!Array.isArray(rawPayload.recipients) || rawPayload.recipients.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_RECIPIENTS) {
          return { ok: false, error: 'invalid recipients list' };
        }
        const list: string[] = [];
        for (const r of rawPayload.recipients) {
          const phone = validateActionPhoneNumber(r);
          if (!phone) return { ok: false, error: 'invalid recipient entry' };
          list.push(phone);
        }
        out.recipients = list;
      }
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_EMAIL: {
      out = {};
      if (rawPayload.to !== undefined && rawPayload.to !== null) {
        const rawTo = Array.isArray(rawPayload.to) ? rawPayload.to : [rawPayload.to];
        if (rawTo.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_RECIPIENTS) {
          return { ok: false, error: 'too many email recipients' };
        }
        const toList: string[] = [];
        for (const entry of rawTo) {
          if (typeof entry !== 'string') return { ok: false, error: 'invalid email recipient' };
          const trimmed = entry.trim();
          if (!trimmed || trimmed.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_EMAIL_CHARS || CONTROL_CHAR_RE.test(trimmed)) {
            return { ok: false, error: 'invalid email recipient' };
          }
          toList.push(trimmed);
        }
        if (toList.length > 0) out.to = toList;
      }
      if (rawPayload.subject !== undefined && rawPayload.subject !== null) {
        if (
          typeof rawPayload.subject !== 'string'
          || rawPayload.subject.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_EMAIL_SUBJECT_CHARS
          || CONTROL_CHAR_RE.test(rawPayload.subject)
        ) {
          return { ok: false, error: 'invalid email subject' };
        }
        out.subject = rawPayload.subject.trim();
      }
      if (rawPayload.body !== undefined && rawPayload.body !== null) {
        if (
          typeof rawPayload.body !== 'string'
          || rawPayload.body.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_EMAIL_BODY_CHARS
        ) {
          return { ok: false, error: 'invalid email body' };
        }
        out.body = rawPayload.body.replace(/\r\n?/g, '\n');
      }
      if (!out.to && !out.subject && !out.body) {
        return { ok: false, error: 'email requires to, subject, or body' };
      }
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL: {
      const url = validateMobileAssistantActionUrl(rawPayload.url);
      if (!url) return { ok: false, error: 'url must use https:, http:, or imcodes: scheme' };
      out = { url };
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD: {
      if (typeof rawPayload.text !== 'string' || !rawPayload.text.length) {
        return { ok: false, error: 'clipboard text is required' };
      }
      if (rawPayload.text.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_CLIPBOARD_CHARS) {
        return { ok: false, error: 'clipboard text too long' };
      }
      out = { text: rawPayload.text };
      break;
    }

    case MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST: {
      if (typeof rawPayload.action !== 'string') {
        return { ok: false, error: 'broadcast action is required' };
      }
      const action = rawPayload.action.trim();
      if (!SAFE_BROADCAST_ACTION_RE.test(action)) {
        return { ok: false, error: 'invalid broadcast action' };
      }
      out = { action };
      if (rawPayload.packageName !== undefined && rawPayload.packageName !== null && rawPayload.packageName !== '') {
        if (typeof rawPayload.packageName !== 'string' || !SAFE_BROADCAST_ACTION_RE.test(rawPayload.packageName.trim())) {
          return { ok: false, error: 'invalid packageName' };
        }
        out.packageName = rawPayload.packageName.trim();
      }
      if (rawPayload.extras !== undefined && rawPayload.extras !== null) {
        const extras = normalizeBoundedShallowObject(
          rawPayload.extras,
          MOBILE_ASSISTANT_ACTION_LIMITS.MAX_EXTRAS_BYTES,
          'extras',
        );
        if (!extras.ok) return extras;
        out.extras = extras.value;
      }
      break;
    }
  }

  if (jsonByteLength(out) > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'action payload too large' };
  }
  return { ok: true, payload: out };
}

export function checkMobileAssistantActionPolicy(
  settings: MobileAssistantActionSettings,
  actionType: MobileAssistantActionType,
  payload: Record<string, unknown>,
): { ok: true } | { ok: false; error: string; disabled?: boolean } {
  if (!settings.enabled) {
    return { ok: false, disabled: true, error: 'mobile actions are disabled in user settings' };
  }
  if (!settings.allowedActionTypes.includes(actionType)) {
    return { ok: false, error: `action type "${actionType}" is not allowed by user settings` };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT && !settings.allowUnlistedShortcuts) {
    const name = typeof payload.shortcutName === 'string' ? payload.shortcutName.trim().toLowerCase() : '';
    const allowed = settings.allowedShortcuts.some((entry) => entry.trim().toLowerCase() === name);
    if (!allowed) {
      return { ok: false, error: 'shortcut is not in allowedShortcuts' };
    }
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST) {
    // Android IntentFilter matches action names case-sensitively.
    const act = typeof payload.action === 'string' ? payload.action.trim() : '';
    const allowed = settings.allowedBroadcastActions.some((entry) => entry.trim() === act);
    if (!allowed) {
      return { ok: false, error: 'broadcast action is not in allowedBroadcastActions' };
    }
  }
  return { ok: true };
}

export interface NormalizedActionTriggerInput {
  actionType: MobileAssistantActionType;
  delivery: MobileAssistantActionDelivery;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  deviceId: string | null;
  tag: string | null;
  ttlSeconds: number;
}

export function normalizeMobileAssistantActionTriggerInput(
  raw: unknown,
  defaultTtlSeconds: number = MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_TTL_SECONDS,
): { ok: true; value: NormalizedActionTriggerInput } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: 'request body must be an object' };
  }
  if (!isMobileAssistantActionType(raw.actionType)) {
    return { ok: false, error: 'valid actionType is required' };
  }
  const delivery: MobileAssistantActionDelivery =
    raw.delivery === undefined
      ? MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP
      : isMobileAssistantActionDelivery(raw.delivery)
        ? raw.delivery
        : (null as never);
  if (!delivery) {
    return { ok: false, error: 'delivery must be "push_tap" or "queue"' };
  }

  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!rawTitle || rawTitle.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TITLE_CHARS || CONTROL_CHAR_RE.test(rawTitle)) {
    return { ok: false, error: 'valid title is required' };
  }
  let body = '';
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== 'string' || raw.body.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_BODY_CHARS) {
      return { ok: false, error: 'invalid body' };
    }
    body = raw.body.replace(/\r\n?/g, '\n').trim();
  }

  let deviceId: string | null = null;
  if (raw.deviceId !== undefined && raw.deviceId !== null && raw.deviceId !== '') {
    deviceId = normalizeDeviceId(raw.deviceId);
    if (!deviceId) return { ok: false, error: 'invalid deviceId' };
  }

  let tag: string | null = null;
  if (raw.tag !== undefined && raw.tag !== null && raw.tag !== '') {
    if (typeof raw.tag !== 'string') return { ok: false, error: 'invalid tag' };
    const trimmed = raw.tag.trim();
    if (trimmed.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TAG_CHARS || CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, error: 'invalid tag' };
    }
    tag = trimmed || null;
  }

  const ttlSeconds = raw.ttlSeconds === undefined
    ? clampMobileAssistantActionTtlSeconds(defaultTtlSeconds)
    : clampMobileAssistantActionTtlSeconds(raw.ttlSeconds);

  const payloadCheck = validateMobileAssistantActionPayload(raw.actionType, raw.payload ?? {});
  if (!payloadCheck.ok) return payloadCheck;

  return {
    ok: true,
    value: {
      actionType: raw.actionType,
      delivery,
      title: rawTitle,
      body,
      payload: payloadCheck.payload,
      deviceId,
      tag,
      ttlSeconds,
    },
  };
}

export const MOBILE_ASSISTANT_SHORTCUTS_CLUSTER_MAX_ENVELOPE_BYTES =
  MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES;

export function formatShortcutDispatchText(input: {
  prompt: string;
  title?: string | null;
  attachments: readonly SmsRuleTriggerAttachmentSummary[];
}): string {
  const lines = [
    input.title ? `[Shortcut Dispatch: ${input.title}]` : '[Shortcut Dispatch]',
  ];
  if (input.attachments.length > 0) {
    lines.push(`Attachments (${input.attachments.length}):`);
    for (const att of input.attachments) {
      lines.push(`- ${att.filename} (${att.mimeType}, ${att.sizeBytes} B) -> mobile_sms_read({ attachmentId: "${att.id}" })`);
    }
  }
  lines.push('', input.prompt);
  return lines.join('\n');
}

/**
 * Build the Shortcuts daemon wire payload and compute its worst-case UTF-8
 * PostgreSQL cluster NOTIFY envelope size using the same framing budget as
 * SMS rules so local-pod and cross-pod delivery enforce the exact same limit.
 */
export function buildShortcutDispatchPayload(input: {
  serverId: string;
  sessionName: string;
  commandId: string;
  prompt: string;
  title?: string | null;
  attachments: readonly SmsRuleTriggerAttachmentSummary[];
}): { payload: string; text: string; envelopeBytes: number } {
  const text = formatShortcutDispatchText({
    prompt: input.prompt,
    title: input.title,
    attachments: input.attachments,
  });
  const payload = JSON.stringify({
    type: MOBILE_ASSISTANT_SMS_DAEMON_SEND_TYPE,
    session: input.sessionName,
    sessionName: input.sessionName,
    text,
    commandId: input.commandId,
    [MOBILE_ASSISTANT_SMS_SKIP_INLINE_ROUTING_FIELD]: true,
    externalEventSource: MOBILE_ASSISTANT_SHORTCUTS_TRIGGER_SOURCE,
  });
  const envelopeJson = JSON.stringify({
    originPodId: 'x'.repeat(64),
    serverId: input.serverId,
    requestId: '0'.repeat(36),
    payload,
  });
  return {
    payload,
    text,
    envelopeBytes: utf8Encoder.encode(envelopeJson).byteLength,
  };
}
