/**
 * Shared, platform-agnostic contract for personal mobile assistant SMS inbox,
 * per-user iPhone Shortcuts / webhook ingest, Android batch ingest, OTP
 * filtering, deduplication, and optional automation rules.
 *
 * Pure JS only (no node:crypto imports) so daemon, server, and web share the
 * exact same validation, limits, and OTP classification logic.
 */

import {
  AUTOMATION_WEBHOOK_CLUSTER_MAX_ENVELOPE_BYTES,
  AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN,
  AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD,
} from './automation-webhook-providers.js';
import {
  MOBILE_ASSISTANT_API_PREFIX,
  normalizeDeviceId,
} from './mobile-assistant.js';
import { SHARE_BROWSER_COMMANDS } from './tab-sharing.js';
import { sanitizeUploadFilename } from './upload-filename.js';

export const MOBILE_ASSISTANT_SMS_SUBPATH = Object.freeze({
  WEBHOOKS: '/sms/webhooks',
  WEBHOOK_BY_ID: '/sms/webhooks/:id',
  WEBHOOK_ROTATE: '/sms/webhooks/:id/rotate',
  WEBHOOK_INGEST: '/sms/webhook/:token',
  INGEST: '/sms/ingest',
  FILTER: '/sms/filter',
  MESSAGES: '/sms/messages',
  MESSAGE_BY_ID: '/sms/messages/:id',
  ATTACHMENT_BY_ID: '/sms/attachments/:id',
  RULES: '/sms/rules',
  RULE_BY_ID: '/sms/rules/:id',
} as const);

export const MOBILE_ASSISTANT_SMS_API_PATH = Object.freeze({
  WEBHOOKS: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS}`,
  webhookById: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS}/${encodeURIComponent(id)}`,
  webhookRotate: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS}/${encodeURIComponent(id)}/rotate`,
  webhookIngest: (token: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/sms/webhook/${encodeURIComponent(token)}`,
  INGEST: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.INGEST}`,
  FILTER: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.FILTER}`,
  MESSAGES: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES}`,
  messageById: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES}/${encodeURIComponent(id)}`,
  attachmentById: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}/sms/attachments/${encodeURIComponent(id)}`,
  RULES: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.RULES}`,
  ruleById: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.RULES}/${encodeURIComponent(id)}`,
} as const);

export const MOBILE_ASSISTANT_SMS_FILTER_MODE = Object.freeze({
  BLACKLIST: 'blacklist',
  WHITELIST: 'whitelist',
} as const);

export type MobileAssistantSmsFilterMode =
  (typeof MOBILE_ASSISTANT_SMS_FILTER_MODE)[keyof typeof MOBILE_ASSISTANT_SMS_FILTER_MODE];

export const MOBILE_ASSISTANT_SMS_FILTER_REASON = Object.freeze({
  OK: 'ok',
  OTP: 'otp',
  DENY_SENDER: 'deny_sender',
  DENY_KEYWORD: 'deny_keyword',
  DENY_APP: 'deny_app',
  WHITELIST_MISS: 'whitelist_miss',
} as const);

export type MobileAssistantSmsFilterReason =
  (typeof MOBILE_ASSISTANT_SMS_FILTER_REASON)[keyof typeof MOBILE_ASSISTANT_SMS_FILTER_REASON];

export const MOBILE_ASSISTANT_SMS_DEFAULT_FILTER_SCOPE = 'default' as const;

export const MOBILE_ASSISTANT_SMS_SOURCE = Object.freeze({
  ANDROID_PUSH: 'android_push',
  ANDROID_PULL: 'android_pull',
  ANDROID_NOTIFICATION: 'android_notification',
  IOS_SHORTCUT: 'ios_shortcut',
  WEBHOOK: 'webhook',
} as const);

export type MobileAssistantSmsSource =
  (typeof MOBILE_ASSISTANT_SMS_SOURCE)[keyof typeof MOBILE_ASSISTANT_SMS_SOURCE];

export const MOBILE_ASSISTANT_SMS_SOURCE_LIST: readonly MobileAssistantSmsSource[] = Object.freeze([
  MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
  MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
  MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
  MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
  MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK,
]);

export const MOBILE_ASSISTANT_EVENT_CATEGORY = Object.freeze({
  SMS: 'sms',
  EMAIL: 'email',
  TRANSACTION: 'transaction',
  APP_NOTIFICATION: 'app_notification',
  SHORTCUT_EVENT: 'shortcut_event',
  WEBHOOK: 'webhook',
} as const);

export type MobileAssistantEventCategory =
  (typeof MOBILE_ASSISTANT_EVENT_CATEGORY)[keyof typeof MOBILE_ASSISTANT_EVENT_CATEGORY];

export const MOBILE_ASSISTANT_EVENT_CATEGORY_LIST: readonly MobileAssistantEventCategory[] = Object.freeze([
  MOBILE_ASSISTANT_EVENT_CATEGORY.SMS,
  MOBILE_ASSISTANT_EVENT_CATEGORY.EMAIL,
  MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
  MOBILE_ASSISTANT_EVENT_CATEGORY.APP_NOTIFICATION,
  MOBILE_ASSISTANT_EVENT_CATEGORY.SHORTCUT_EVENT,
  MOBILE_ASSISTANT_EVENT_CATEGORY.WEBHOOK,
]);

export const MOBILE_ASSISTANT_SMS_READ_SOURCE = Object.freeze({
  ALL: 'all',
  CLOUD: 'cloud',
  DEVICE: 'device',
} as const);

export type MobileAssistantSmsReadSource =
  (typeof MOBILE_ASSISTANT_SMS_READ_SOURCE)[keyof typeof MOBILE_ASSISTANT_SMS_READ_SOURCE];

export const MOBILE_ASSISTANT_SMS_READ_SOURCE_LIST: readonly MobileAssistantSmsReadSource[] = Object.freeze([
  MOBILE_ASSISTANT_SMS_READ_SOURCE.ALL,
  MOBILE_ASSISTANT_SMS_READ_SOURCE.CLOUD,
  MOBILE_ASSISTANT_SMS_READ_SOURCE.DEVICE,
]);

export const MOBILE_ASSISTANT_SMS_RULE_STATUS = Object.freeze({
  DISPATCHED: 'dispatched',
  DAEMON_OFFLINE: 'daemon_offline',
  SKIPPED_OTP: 'skipped_otp',
  INVALID_TARGET: 'invalid_target',
} as const);

export type MobileAssistantSmsRuleStatus =
  (typeof MOBILE_ASSISTANT_SMS_RULE_STATUS)[keyof typeof MOBILE_ASSISTANT_SMS_RULE_STATUS];

export const MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS = Object.freeze({
  SKIPPED: 'skipped',
  SYNCED: 'synced',
  NO_DEVICE: 'no_device',
  CAPABILITY_DISABLED: 'capability_disabled',
  TIMEOUT: 'timeout',
  FAILED: 'failed',
} as const);

export type MobileAssistantSmsLiveSyncStatus =
  (typeof MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS)[keyof typeof MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS];

export const MOBILE_ASSISTANT_SMS_TRIGGER_SOURCE = 'mobile_assistant_sms' as const;
export const MOBILE_ASSISTANT_SMS_DAEMON_SEND_TYPE = SHARE_BROWSER_COMMANDS.SESSION_SEND;
export const MOBILE_ASSISTANT_SMS_SKIP_INLINE_ROUTING_FIELD = AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD;
export const MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES = AUTOMATION_WEBHOOK_CLUSTER_MAX_ENVELOPE_BYTES;
export const MOBILE_ASSISTANT_SMS_SESSION_NAME_PATTERN = AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN;

export const MOBILE_ASSISTANT_SMS_LIMITS = Object.freeze({
  MAX_WEBHOOKS_PER_USER: 20,
  MAX_RULES_PER_USER: 30,
  MAX_INGEST_BATCH: 100,
  MAX_BODY_CHARS: 2_000,
  MAX_SENDER_CHARS: 128,
  MAX_TITLE_CHARS: 200,
  MAX_APP_NAME_CHARS: 128,
  MAX_PACKAGE_NAME_CHARS: 128,
  MAX_METADATA_BYTES: 2_048,
  MAX_SOURCE_MSG_ID_CHARS: 128,
  MAX_DEVICE_LABEL_CHARS: 120,
  MAX_WEBHOOK_NAME_CHARS: 80,
  MAX_WEBHOOK_BODY_BYTES: 16_384,
  MAX_ATTACHMENTS_PER_MESSAGE: 5,
  MAX_ATTACHMENT_BYTES: 15 * 1024 * 1024,
  MAX_MULTIPART_INGEST_BYTES: 25 * 1024 * 1024,
  MAX_ATTACHMENT_FILENAME_CHARS: 180,
  MAX_ATTACHMENT_MIME_CHARS: 128,
  MAX_STORED_MESSAGES_PER_USER: 5_000,
  MAX_LIST_LIMIT: 100,
  DEFAULT_LIST_LIMIT: 20,
  MAX_QUERY_CHARS: 200,
  MAX_RULE_NAME_CHARS: 80,
  MAX_FILTER_CHARS: 512,
  MAX_FILTER_ENTRIES: 100,
  MAX_FILTER_ENTRY_CHARS: 64,
  MAX_PROMPT_CHARS: 1_000,
  MAX_ID_CHARS: 128,
  MAX_SERVER_ID_CHARS: 128,
  MAX_SESSION_NAME_CHARS: 128,
  WEBHOOK_RATE_LIMIT_PER_MIN: 60,
  WEBHOOK_DEDUP_BUCKET_MS: 60_000,
  WEBHOOK_TOKEN_PREFIX: 'imsms_',
  WEBHOOK_TOKEN_DISPLAY_LEN: 12,
  WEBHOOK_TOKEN_MIN_CHARS: 16,
  WEBHOOK_TOKEN_MAX_CHARS: 160,
} as const);

export interface MobileAssistantSmsFilterConfig {
  filterMode: MobileAssistantSmsFilterMode;
  blockOtp: boolean;
  allowSenders: string[];
  allowKeywords: string[];
  denySenders: string[];
  denyKeywords: string[];
  allowApps?: string[];
  denyApps?: string[];
}

export interface MobileAssistantSmsFilterResult {
  allow: boolean;
  reason: MobileAssistantSmsFilterReason;
}

export interface MobileAssistantSmsWebhook {
  id: string;
  name: string;
  tokenPrefix: string;
  deviceLabel: string | null;
  blockOtp: boolean;
  filterConfig: MobileAssistantSmsFilterConfig | null;
  enabled: boolean;
  lastReceivedAt: number | null;
  receiveCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface MobileAssistantSmsAttachment {
  id: string;
  messageId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  downloadPath: string;
  createdAt: number;
}

export interface MobileAssistantSmsMessage {
  seq: number;
  id: string;
  source: MobileAssistantSmsSource;
  category?: MobileAssistantEventCategory;
  title?: string | null;
  appName?: string | null;
  packageName?: string | null;
  metadata?: Record<string, string | number | boolean | null> | null;
  deviceId: string | null;
  deviceName: string | null;
  webhookId: string | null;
  sourceMsgId: string | null;
  sender: string;
  body: string;
  receivedAt: number;
  createdAt: number;
  attachments?: MobileAssistantSmsAttachment[];
}

export interface MobileAssistantSmsRule {
  id: string;
  name: string;
  enabled: boolean;
  deviceId: string | null;
  webhookId: string | null;
  categories?: MobileAssistantEventCategory[] | null;
  titleContains?: string | null;
  appContains?: string | null;
  senderContains: string | null;
  bodyContains: string | null;
  skipOtp: boolean;
  targetServerId: string;
  targetSessionName: string;
  prompt: string;
  lastTriggeredAt: number | null;
  lastStatus: MobileAssistantSmsRuleStatus | string | null;
  triggerCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface NormalizedSmsIngestItem {
  sourceMsgId: string | null;
  sender: string;
  body: string;
  receivedAt: number;
  deviceName: string | null;
  category?: MobileAssistantEventCategory;
  title?: string | null;
  appName?: string | null;
  packageName?: string | null;
  metadata?: Record<string, string | number | boolean | null> | null;
}

const SOURCE_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_SMS_SOURCE_LIST);
const EVENT_CATEGORY_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_EVENT_CATEGORY_LIST);
const READ_SOURCE_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_SMS_READ_SOURCE_LIST);
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_WEBHOOK_TOKEN_RE = /^[A-Za-z0-9_-]{16,160}$/;
const utf8Encoder = new TextEncoder();

// Strip generic anti-fraud disclaimer footers so bank transaction alerts like
// "尾号1234入账50000元。切勿向陌生人泄露短信验证码。" are never misclassified as OTPs.
const OTP_DISCLAIMER_CLAUSE_RE = /(?:请勿|切勿|不要)(?:向(?:他人|陌生人|任何人|旁人))?(?:泄露|告知|告诉|转发|提供)[^。！!；;\n]{0,24}(?:验证码|校验码|动态码|动态密码|短信码|安全码|密码|口令)/g;
const EN_OTP_DISCLAIMER_CLAUSE_RE = /(?:do\s+not|never)\s+share\s+(?:this|your)\s+(?:code|otp|verification\s+code|passcode|password)[^.\n]{0,40}/gi;

// Strong explicit authentication / login / payment OTP phrasing.
const STRONG_OTP_CUE_RE = /(?:验证码|校验码|动态码|动态密码|登录码|确认码|安全码|口令码|短信码|一次性密码|認証コード|確認コード|ワンタイムパスワード|セキュリティコード|인증번호|인증코드|일회용\s*비밀번호|보안코드)|\b(?:verification\s+code|verif(?:y|ication)\s+otp|one[- ]time\s+(?:password|passcode|code)|otp|security\s+code|login\s+code|sign[- ]?in\s+code|passcode|2fa(?:\s+code)?|mfa(?:\s+code)?|auth(?:entication)?\s+code|confirm(?:ation)?\s+code)\b/i;

// 4-8 digit numeric code OR alphanumeric code attached to an explicit OTP label
// across common CN/EN/JA/KO connectors (requires at least one digit in mixed codes
// so plain words like "expires" or "will" never false-positive).
const NUMERIC_CODE_TOKEN_RE = /(?<![\dA-Za-z])\d{4,8}(?![\dA-Za-z])/;
const LABELED_ALNUM_CODE_RE = /(?:验证码|校验码|动态码|动态密码|登录码|确认码|安全码|口令码|短信码|一次性密码|認証コード|確認コード|セキュリティコード|인증번호|인증코드|보안코드|\b(?:verification\s+code|verif(?:y|ication)\s+otp|one[- ]time\s+(?:password|passcode|code)|otp|security\s+code|login\s+code|sign[- ]?in\s+code|passcode|2fa(?:\s+code)?|mfa(?:\s+code)?|auth(?:entication)?\s+code|confirm(?:ation)?\s+code)\b)(?:(?:\s+(?:is|was|are)\b)?[\s:：=是为は는은\[\(（\-]{1,6})(?=[A-Za-z0-9]{4,8}(?![\dA-Za-z]))[A-Za-z0-9]*\d[A-Za-z0-9]*/i;
const PREFIX_ALNUM_OTP_RE = /(?<![\dA-Za-z])(?=[A-Za-z0-9-]{4,10}(?![\dA-Za-z-]))[A-Za-z0-9]*\d[A-Za-z0-9-]*\s+is\s+(?:your\s+)?(?:[A-Za-z0-9-]+\s+){0,3}(?:verification\s+code|one[- ]time\s+(?:password|passcode|code)|otp|security\s+code|login\s+code|sign[- ]?in\s+code|passcode|2fa(?:\s+code)?|mfa(?:\s+code)?|auth(?:entication)?\s+code|confirm(?:ation)?\s+code)\b/i;
const OTP_EXPIRY_PHRASE_RE = /(?:切勿|请勿|不要)(?:向?(?:他人|陌生人|任何人))?(?:泄露|告知|告诉|转发)|(?:分钟|秒|分間|분)(?:内|以内)?有效|有效期|expires?\s+in\s+\d+\s*(?:min|minute|sec|second)|valid\s+for\s+\d+\s*(?:min|minute|sec|second)|do\s+not\s+share|never\s+share/i;

// Parcel/pickup notifications MUST pass unless they also contain a real login/auth OTP cue.
const PARCEL_PICKUP_RE = /(?:取件码|提货码|取货码|提取码|快递柜|菜鸟驿站|菜鸟|丰巢|驿站|自提柜|代收点|parcel\s+pickup|pickup\s+code|locker\s+code)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Classify login, 2FA, and payment OTP messages while allowing parcel pickup
 * codes (`取件码` / `提货码`) and bank transaction alerts (`入账` / `转入` / `余额`).
 */
export function isLikelyOtpSms(sender: string, body: string): boolean {
  const rawCombined = `${sender ?? ''}\n${body ?? ''}`;
  if (!rawCombined.trim()) return false;

  const strippedForCue = rawCombined
    .replace(OTP_DISCLAIMER_CLAUSE_RE, ' ')
    .replace(EN_OTP_DISCLAIMER_CLAUSE_RE, ' ');

  const hasOtpCue = STRONG_OTP_CUE_RE.test(strippedForCue);
  if (!hasOtpCue) {
    // Parcel pickup codes and normal bank/itinerary alerts never trigger without an explicit OTP cue.
    return false;
  }

  // Real OTP SMS containing both a parcel mention and an explicit auth OTP cue are still blocked.
  const hasCodeToken =
    NUMERIC_CODE_TOKEN_RE.test(strippedForCue)
    || LABELED_ALNUM_CODE_RE.test(strippedForCue)
    || PREFIX_ALNUM_OTP_RE.test(strippedForCue);
  if (hasCodeToken) return true;

  // Even without a numeric token, explicit auth-only OTP phrasing (e.g. "登录验证码，请勿告知他人")
  // is filtered unless it is strictly a parcel pickup notice without expiry/share warnings.
  if (OTP_EXPIRY_PHRASE_RE.test(rawCombined) && !PARCEL_PICKUP_RE.test(strippedForCue)) {
    return true;
  }
  return false;
}

export function defaultMobileAssistantSmsFilterConfig(): MobileAssistantSmsFilterConfig {
  return {
    filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST,
    blockOtp: true,
    allowSenders: [],
    allowKeywords: [],
    denySenders: [],
    denyKeywords: [],
    allowApps: [],
    denyApps: [],
  };
}

/**
 * Normalize a sender phone number or display label for matching:
 * strips whitespace/dashes/parens, lowercases text, and strips leading
 * China country code prefixes (`+86`, `0086`, or `86` before >=5 digits).
 */
export function normalizeSmsSenderForMatch(sender: string): string {
  const compact = String(sender ?? '')
    .trim()
    .replace(/[\s\-()（）]/g, '')
    .toLowerCase();
  if (!compact) return '';
  const explicitIntl = /^(?:\+86|0086)(\d+)$/.exec(compact);
  if (explicitIntl) return explicitIntl[1]!;
  const bareIntl = /^86(\d{5,})$/.exec(compact);
  if (bareIntl) return bareIntl[1]!;
  return compact;
}

/**
 * Parse multi-value SMS match tokens from a string or string array.
 *
 * Unquoted text splits on ALL of: ASCII comma `,`, Chinese comma `，`,
 * ASCII/Chinese semicolon `;` / `；`, newlines `\r`/`\n`, and whitespace.
 * Paired single or double quotes (`"verification code"`, `'bank alert'`)
 * preserve internal whitespace as a single phrase with outer quotes stripped.
 * Returns trimmed, case-insensitively deduplicated non-empty tokens.
 */
export function parseSmsMatchTokens(
  input: string | readonly string[] | null | undefined,
): string[] {
  if (input === null || input === undefined) return [];
  const rawList = typeof input === 'string' ? [input] : Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const out: string[] = [];

  const pushToken = (rawToken: string) => {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    const dedupKey = trimmed.toLowerCase();
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    out.push(trimmed);
  };

  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    let i = 0;
    const len = entry.length;
    while (i < len) {
      // Skip separators and whitespace between tokens.
      while (i < len && /[,，;；\s]/.test(entry[i]!)) {
        i += 1;
      }
      if (i >= len) break;

      const ch = entry[i]!;
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const closeIdx = entry.indexOf(quote, i + 1);
        if (closeIdx !== -1) {
          pushToken(entry.slice(i + 1, closeIdx));
          i = closeIdx + 1;
          continue;
        }
      }

      const start = i;
      while (i < len && !/[,，;；\s]/.test(entry[i]!)) {
        i += 1;
      }
      pushToken(entry.slice(start, i));
    }
  }

  return out;
}

function normalizeFilterEntryList(
  raw: unknown,
  fieldName: string,
  options?: { preserveArrayEntries?: boolean },
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (typeof raw !== 'string' && !Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be a string or array of strings` };
  }
  let tokens: string[];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') {
        return { ok: false, error: `${fieldName} entries must be strings` };
      }
    }
    if (options?.preserveArrayEntries) {
      const seen = new Set<string>();
      tokens = [];
      for (const item of raw) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const dedupKey = trimmed.toLowerCase();
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        tokens.push(trimmed);
      }
    } else {
      tokens = parseSmsMatchTokens(raw);
    }
  } else {
    tokens = parseSmsMatchTokens(raw);
  }
  if (tokens.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRIES) {
    return { ok: false, error: `${fieldName} exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRIES} entries` };
  }
  for (const token of tokens) {
    if (token.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRY_CHARS) {
      return { ok: false, error: `${fieldName} entry exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRY_CHARS} chars` };
    }
  }
  return { ok: true, value: tokens };
}

export function normalizeSmsFilterConfig(
  raw: unknown,
  options?: { preserveArrayEntries?: boolean },
): { ok: true; value: MobileAssistantSmsFilterConfig } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: 'filter config must be an object' };
  }
  const defaults = defaultMobileAssistantSmsFilterConfig();
  let filterMode: MobileAssistantSmsFilterMode = defaults.filterMode;
  if (raw.filterMode !== undefined) {
    if (
      raw.filterMode !== MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST
      && raw.filterMode !== MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST
    ) {
      return { ok: false, error: 'filterMode must be "blacklist" or "whitelist"' };
    }
    filterMode = raw.filterMode;
  }
  let blockOtp = defaults.blockOtp;
  if (raw.blockOtp !== undefined) {
    if (typeof raw.blockOtp !== 'boolean') {
      return { ok: false, error: 'blockOtp must be a boolean' };
    }
    blockOtp = raw.blockOtp;
  }
  const allowSenders = normalizeFilterEntryList(raw.allowSenders, 'allowSenders', options);
  if (!allowSenders.ok) return allowSenders;
  const allowKeywords = normalizeFilterEntryList(raw.allowKeywords, 'allowKeywords', options);
  if (!allowKeywords.ok) return allowKeywords;
  const denySenders = normalizeFilterEntryList(raw.denySenders, 'denySenders', options);
  if (!denySenders.ok) return denySenders;
  const denyKeywords = normalizeFilterEntryList(raw.denyKeywords, 'denyKeywords', options);
  if (!denyKeywords.ok) return denyKeywords;
  const allowApps = normalizeFilterEntryList(raw.allowApps, 'allowApps', options);
  if (!allowApps.ok) return allowApps;
  const denyApps = normalizeFilterEntryList(raw.denyApps, 'denyApps', options);
  if (!denyApps.ok) return denyApps;

  return {
    ok: true,
    value: {
      filterMode,
      blockOtp,
      allowSenders: allowSenders.value,
      allowKeywords: allowKeywords.value,
      denySenders: denySenders.value,
      denyKeywords: denyKeywords.value,
      allowApps: allowApps.value,
      denyApps: denyApps.value,
    },
  };
}

function matchesAnySender(sender: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const normSender = normalizeSmsSenderForMatch(sender);
  if (!normSender) return false;
  for (const rawPattern of patterns) {
    const normPattern = normalizeSmsSenderForMatch(rawPattern);
    if (!normPattern) continue;
    if (normSender === normPattern || normSender.includes(normPattern)) {
      return true;
    }
  }
  return false;
}

function matchesAnyKeyword(body: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false;
  const lowerBody = String(body ?? '').toLowerCase();
  if (!lowerBody) return false;
  for (const kw of keywords) {
    const needle = kw.trim().toLowerCase();
    if (needle && lowerBody.includes(needle)) return true;
  }
  return false;
}

function joinSmsKeywordText(
  body: string,
  attachmentFilenames?: readonly string[],
): string {
  const names = (attachmentFilenames ?? []).filter((name) => Boolean(name && name.trim()));
  if (names.length === 0) return body;
  return body ? `${body}\n${names.join('\n')}` : names.join('\n');
}

function matchesAnyApp(
  appName: string | null | undefined,
  packageName: string | null | undefined,
  patterns: readonly string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const candidates = [appName, packageName]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
  if (candidates.length === 0) return false;
  for (const rawPattern of patterns) {
    const needle = rawPattern.trim().toLowerCase();
    if (!needle) continue;
    if (candidates.some((c) => c === needle || c.includes(needle))) return true;
  }
  return false;
}

/**
 * Evaluate the unified SMS/event filter policy with strict precedence:
 *   1. `blockOtp` (always blocks detected login/2FA/payment OTPs first, inspecting sender + body only)
 *   2. `denySenders` / `denyKeywords` / `denyApps` (blacklist always overrides whitelist; checks body + attachment filenames)
 *   3. `whitelist` mode requires matching `allowSenders`, `allowKeywords`, OR `allowApps`
 *      (empty whitelist fails closed; keyword matching checks body + attachment filenames)
 *   4. Otherwise allow.
 */
export function evaluateSmsFilter(
  config: MobileAssistantSmsFilterConfig,
  sender: string,
  body: string,
  attachmentFilenames?: readonly string[],
  appContext?: { appName?: string | null; packageName?: string | null; title?: string | null },
): MobileAssistantSmsFilterResult {
  const otpText = appContext?.title ? `${appContext.title}\n${body}` : body;
  if (config.blockOtp && isLikelyOtpSms(sender, otpText)) {
    return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OTP };
  }
  if (matchesAnySender(sender, config.denySenders)) {
    return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_SENDER };
  }
  const keywordText = joinSmsKeywordText(otpText, attachmentFilenames);
  if (matchesAnyKeyword(keywordText, config.denyKeywords)) {
    return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_KEYWORD };
  }
  if (matchesAnyApp(appContext?.appName, appContext?.packageName, config.denyApps)) {
    return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_APP };
  }
  if (config.filterMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST) {
    const hasAnyAllow =
      config.allowSenders.length > 0
      || config.allowKeywords.length > 0
      || (config.allowApps?.length ?? 0) > 0;
    if (!hasAnyAllow) {
      return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS };
    }
    if (
      !matchesAnySender(sender, config.allowSenders)
      && !matchesAnyKeyword(keywordText, config.allowKeywords)
      && !matchesAnyApp(appContext?.appName, appContext?.packageName, config.allowApps)
    ) {
      return { allow: false, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS };
    }
  }
  return { allow: true, reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK };
}

export function normalizeSmsId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ID_CHARS) return null;
  return SAFE_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Strict attachment ID validator (no dots, slashes, colons, or whitespace) so
 * IDs are safe in URL segments, blob storage keys, and local download paths.
 */
export function normalizeSmsAttachmentId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ID_CHARS) return null;
  return SAFE_ATTACHMENT_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Sanitize an attachment basename and clamp it to `MAX_ATTACHMENT_FILENAME_CHARS`
 * while preserving the file extension whenever possible.
 */
export function clampSmsAttachmentFilename(raw: string | undefined | null): string {
  const safe = sanitizeUploadFilename(raw);
  const chars = Array.from(safe);
  const maxChars = MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_FILENAME_CHARS;
  if (chars.length <= maxChars) return safe;

  const dotIdx = safe.lastIndexOf('.');
  const rawExt = dotIdx > 0 ? safe.slice(dotIdx) : '';
  const extChars = Array.from(rawExt);
  if (extChars.length > 0 && extChars.length <= 32 && extChars.length < maxChars - 1) {
    const stemChars = Array.from(safe.slice(0, dotIdx));
    const maxStemChars = Math.max(1, maxChars - extChars.length);
    return `${stemChars.slice(0, maxStemChars).join('')}${rawExt}`;
  }
  return chars.slice(0, maxChars).join('');
}

export function normalizeSmsWebhookToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed.length < MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_TOKEN_MIN_CHARS
    || trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_TOKEN_MAX_CHARS
  ) {
    return null;
  }
  return SAFE_WEBHOOK_TOKEN_RE.test(trimmed) ? trimmed : null;
}

export function normalizeSmsSource(value: unknown): MobileAssistantSmsSource | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SOURCE_SET.has(trimmed) ? (trimmed as MobileAssistantSmsSource) : null;
}

export function normalizeMobileAssistantEventCategory(value: unknown): MobileAssistantEventCategory | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return EVENT_CATEGORY_SET.has(trimmed) ? (trimmed as MobileAssistantEventCategory) : null;
}

export function normalizeEventMetadata(
  raw: unknown,
): { ok: true; value: Record<string, string | number | boolean | null> | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'metadata must be a valid JSON object' };
    }
  }
  if (!isPlainRecord(obj)) {
    return { ok: false, error: 'metadata must be a plain object' };
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!k || k.length > 64) return { ok: false, error: 'invalid metadata key' };
    if (v === null || typeof v === 'boolean' || typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else {
      return { ok: false, error: 'metadata values must be scalar primitives' };
    }
  }
  if (utf8Encoder.encode(JSON.stringify(out)).byteLength > MOBILE_ASSISTANT_SMS_LIMITS.MAX_METADATA_BYTES) {
    return { ok: false, error: `metadata exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_METADATA_BYTES} bytes` };
  }
  return { ok: true, value: out };
}

export function normalizeSmsRuleCategories(
  raw: unknown,
): { ok: true; value: MobileAssistantEventCategory[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const list = typeof raw === 'string' ? parseSmsMatchTokens(raw) : raw;
  if (!Array.isArray(list)) {
    return { ok: false, error: 'categories must be an array of valid event categories' };
  }
  const out: MobileAssistantEventCategory[] = [];
  for (const entry of list) {
    const cat = normalizeMobileAssistantEventCategory(entry);
    if (!cat) return { ok: false, error: `invalid event category: ${String(entry)}` };
    if (!out.includes(cat)) out.push(cat);
  }
  return { ok: true, value: out.length > 0 ? out : null };
}

export function normalizeSmsReadSource(value: unknown): MobileAssistantSmsReadSource {
  if (typeof value !== 'string') return MOBILE_ASSISTANT_SMS_READ_SOURCE.ALL;
  const trimmed = value.trim().toLowerCase();
  return READ_SOURCE_SET.has(trimmed)
    ? (trimmed as MobileAssistantSmsReadSource)
    : MOBILE_ASSISTANT_SMS_READ_SOURCE.ALL;
}

export function normalizeSmsSender(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_SENDER_CHARS) return null;
  return trimmed;
}

export function normalizeSmsBody(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_BODY_CHARS) return null;
  return trimmed;
}

export function normalizeSmsTimestampMs(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    // Interpret 10-digit epoch seconds from Shortcuts/automation tools automatically.
    return value < 100_000_000_000 ? Math.trunc(value * 1_000) : Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return Math.trunc(fallbackMs);
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num >= 0) {
        return num < 100_000_000_000 ? Math.trunc(num * 1_000) : Math.trunc(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return Math.trunc(fallbackMs);
}

export type SmsOptionalTextResult =
  | { ok: true; value: string | null | undefined }
  | { ok: false; error: string };

export function validateSmsOptionalText(
  value: unknown,
  fieldName: string,
  maxLen: number,
): SmsOptionalTextResult {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, error: `${fieldName} must be a string or null` };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > maxLen) {
    return { ok: false, error: `${fieldName} exceeds max ${maxLen} characters` };
  }
  return { ok: true, value: trimmed };
}

export function normalizeSmsOptionalText(value: unknown, maxLen: number): string | null | undefined {
  const result = validateSmsOptionalText(value, 'field', maxLen);
  if (!result.ok) return typeof value === 'string' ? null : undefined;
  return result.value;
}

export function normalizeSmsRequiredText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

export function normalizeSmsServerId(value: unknown): string | null {
  return normalizeSmsRequiredText(value, MOBILE_ASSISTANT_SMS_LIMITS.MAX_SERVER_ID_CHARS);
}

export function normalizeSmsSessionName(value: unknown): string | null {
  const trimmed = normalizeSmsRequiredText(value, MOBILE_ASSISTANT_SMS_LIMITS.MAX_SESSION_NAME_CHARS);
  if (!trimmed) return null;
  return MOBILE_ASSISTANT_SMS_SESSION_NAME_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeSmsOptionalDeviceId(
  raw: unknown,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { ok: true, value: null };
  const deviceId = normalizeDeviceId(raw);
  if (!deviceId) return { ok: false };
  return { ok: true, value: deviceId };
}

export function clampSmsListLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return MOBILE_ASSISTANT_SMS_LIMITS.DEFAULT_LIST_LIMIT;
  }
  const rounded = Math.trunc(value);
  if (rounded < 1) return 1;
  if (rounded > MOBILE_ASSISTANT_SMS_LIMITS.MAX_LIST_LIMIT) {
    return MOBILE_ASSISTANT_SMS_LIMITS.MAX_LIST_LIMIT;
  }
  return rounded;
}

function canonicalizeEventMetadata(
  metadata: Record<string, string | number | boolean | null> | null | undefined,
): string {
  if (!metadata) return '';
  const keys = Object.keys(metadata).sort();
  if (keys.length === 0) return '';
  const ordered: Record<string, string | number | boolean | null> = {};
  for (const k of keys) ordered[k] = metadata[k];
  return JSON.stringify(ordered);
}

/**
 * Build a deterministic deduplication key across push/pull and webhook retries.
 * Server persists SHA-256(key) under `UNIQUE (user_id, dedup_hash)`.
 *
 * Legacy SMS events (category omitted/'sms', non-notification source, no
 * title/app/package/metadata) keep the exact historical key format so
 * `android_push` and `android_pull` continue collapsing identically.
 * Multi-source or enriched events include category/source/app/title/metadata
 * so distinct transactions or notifications never collide.
 */
export function computeSmsDedupKey(input: {
  source: MobileAssistantSmsSource;
  category?: MobileAssistantEventCategory | null;
  deviceId?: string | null;
  webhookId?: string | null;
  sourceMsgId?: string | null;
  sender: string;
  body: string;
  title?: string | null;
  appName?: string | null;
  packageName?: string | null;
  metadata?: Record<string, string | number | boolean | null> | null;
  receivedAt: number;
  attachmentSha256s?: readonly string[];
}): string {
  const attDigests = (input.attachmentSha256s ?? [])
    .map((digest) => digest.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  const attSuffix = attDigests.length > 0 ? `\0att:${attDigests.join(',')}` : '';

  const category = input.category ?? null;
  const titleNorm = (input.title ?? '').replace(/\r\n?/g, '\n').trim().replace(/[ \t]+/g, ' ');
  const appNorm = (input.appName ?? '').trim().toLowerCase();
  const pkgNorm = (input.packageName ?? '').trim().toLowerCase();
  const metaNorm = canonicalizeEventMetadata(input.metadata);
  const isLegacySms =
    (!category || category === MOBILE_ASSISTANT_EVENT_CATEGORY.SMS)
    && input.source !== MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION
    && !titleNorm
    && !appNorm
    && !pkgNorm
    && !metaNorm;

  const sourceMsgId = input.sourceMsgId?.trim() || '';
  const deviceId = input.deviceId?.trim() || '';
  if (isLegacySms) {
    if (sourceMsgId) {
      // Collapse android_push and android_pull of the same device SMS into one row.
      if (deviceId) {
        return `dev:${deviceId}:${sourceMsgId}${attSuffix}`;
      }
      return `src:${input.source}:${sourceMsgId}${attSuffix}`;
    }
    const webhookId = input.webhookId?.trim() || '';
    const senderNorm = input.sender.trim().replace(/\s+/g, ' ').toLowerCase();
    const bodyNorm = input.body.replace(/\r\n?/g, '\n').trim().replace(/[ \t]+/g, ' ');
    const bucket = Math.floor(Math.max(0, input.receivedAt) / MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_DEDUP_BUCKET_MS);
    const scope = webhookId ? `wh:${webhookId}` : deviceId ? `dev:${deviceId}` : `src:${input.source}`;
    return `${scope}:${bucket}:${senderNorm}\0${bodyNorm}${attSuffix}`;
  }

  const effectiveCategory = category
    ?? (input.source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION
      ? MOBILE_ASSISTANT_EVENT_CATEGORY.APP_NOTIFICATION
      : MOBILE_ASSISTANT_EVENT_CATEGORY.SMS);
  const appScope = pkgNorm || appNorm;
  const senderNorm = input.sender.trim().replace(/\s+/g, ' ').toLowerCase();
  const bodyNorm = input.body.replace(/\r\n?/g, '\n').trim().replace(/[ \t]+/g, ' ');
  if (sourceMsgId) {
    // Namespace multi-source IDs by source, category, app, sender, title, body,
    // and canonical metadata so reused notification IDs with distinct payloads
    // never collide while retries with reordered metadata keys still deduplicate.
    const ownerScope = deviceId ? `dev:${deviceId}` : input.webhookId?.trim() ? `wh:${input.webhookId.trim()}` : `src:${input.source}`;
    return `evt:${ownerScope}:${input.source}:${effectiveCategory}:${appScope}:${sourceMsgId}\0${senderNorm}\0${titleNorm}\0${bodyNorm}\0${metaNorm}${attSuffix}`;
  }
  const webhookId = input.webhookId?.trim() || '';
  const bucket = Math.floor(Math.max(0, input.receivedAt) / MOBILE_ASSISTANT_SMS_LIMITS.WEBHOOK_DEDUP_BUCKET_MS);
  const scope = webhookId ? `wh:${webhookId}` : deviceId ? `dev:${deviceId}` : `src:${input.source}`;
  return `evt:${scope}:${input.source}:${effectiveCategory}:${bucket}:${appScope}\0${senderNorm}\0${titleNorm}\0${bodyNorm}\0${metaNorm}${attSuffix}`;
}

export interface NormalizeSmsPayloadOptions {
  allowEmptyBody?: boolean;
}

/**
 * Accept flat JSON from Apple Shortcuts (`Get Contents of URL`) or generic
 * webhooks using camelCase, snake_case, or common alias field names.
 */
export function normalizeSmsWebhookPayload(
  raw: unknown,
  fallbackNowMs = Date.now(),
  options?: NormalizeSmsPayloadOptions,
): { ok: true; item: NormalizedSmsIngestItem } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: 'payload must be a JSON object' };
  }
  const rawSender = raw.sender ?? raw.from;
  const rawBody = raw.body ?? raw.text ?? raw.content ?? raw.message;
  const rawTs = raw.receivedAt ?? raw.received_at ?? raw.receivedAtMs ?? raw.received_at_ms ?? raw.timestamp;
  const rawDeviceName = raw.deviceName ?? raw.device_name;
  const rawSourceMsgId = raw.sourceMsgId ?? raw.source_msg_id ?? raw.messageId ?? raw.message_id;

  const sender = normalizeSmsSender(rawSender);
  if (!sender) {
    return { ok: false, error: 'valid sender is required' };
  }
  let body: string | null;
  if (options?.allowEmptyBody) {
    if (rawBody === undefined || rawBody === null) {
      body = '';
    } else if (typeof rawBody !== 'string') {
      body = null;
    } else {
      const trimmed = rawBody.replace(/\r\n?/g, '\n').trim();
      body = trimmed.length <= MOBILE_ASSISTANT_SMS_LIMITS.MAX_BODY_CHARS ? trimmed : null;
    }
  } else {
    body = normalizeSmsBody(rawBody);
  }
  if (body === null) {
    return { ok: false, error: 'valid body is required' };
  }
  let deviceName: string | null = null;
  if (rawDeviceName !== undefined && rawDeviceName !== null) {
    if (typeof rawDeviceName !== 'string') {
      return { ok: false, error: 'invalid deviceName' };
    }
    const trimmed = rawDeviceName.trim();
    if (trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_DEVICE_LABEL_CHARS) {
      return { ok: false, error: 'deviceName too long' };
    }
    deviceName = trimmed || null;
  }
  let sourceMsgId: string | null = null;
  if (rawSourceMsgId !== undefined && rawSourceMsgId !== null) {
    if (typeof rawSourceMsgId !== 'string') {
      return { ok: false, error: 'invalid sourceMsgId' };
    }
    const trimmed = rawSourceMsgId.trim();
    if (trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_SOURCE_MSG_ID_CHARS) {
      return { ok: false, error: 'sourceMsgId too long' };
    }
    sourceMsgId = trimmed || null;
  }
  const rawCategory = raw.category;
  const rawTitle = raw.title;
  const rawAppName = raw.appName ?? raw.app_name;
  const rawPackageName = raw.packageName ?? raw.package_name;
  const rawMetadata = raw.metadata;

  let category: MobileAssistantEventCategory | undefined;
  if (rawCategory !== undefined && rawCategory !== null && rawCategory !== '') {
    const parsedCat = normalizeMobileAssistantEventCategory(rawCategory);
    if (!parsedCat) {
      return { ok: false, error: 'invalid category' };
    }
    category = parsedCat;
  }
  let title: string | null | undefined;
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== 'string') return { ok: false, error: 'invalid title' };
    const trimmed = rawTitle.trim();
    if (trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_TITLE_CHARS) {
      return { ok: false, error: 'title too long' };
    }
    title = trimmed || null;
  }
  let appName: string | null | undefined;
  if (rawAppName !== undefined && rawAppName !== null) {
    if (typeof rawAppName !== 'string') return { ok: false, error: 'invalid appName' };
    const trimmed = rawAppName.trim();
    if (trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_APP_NAME_CHARS) {
      return { ok: false, error: 'appName too long' };
    }
    appName = trimmed || null;
  }
  let packageName: string | null | undefined;
  if (rawPackageName !== undefined && rawPackageName !== null) {
    if (typeof rawPackageName !== 'string') return { ok: false, error: 'invalid packageName' };
    const trimmed = rawPackageName.trim();
    if (trimmed.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_PACKAGE_NAME_CHARS) {
      return { ok: false, error: 'packageName too long' };
    }
    packageName = trimmed || null;
  }
  const metaCheck = normalizeEventMetadata(rawMetadata);
  if (!metaCheck.ok) return metaCheck;

  const receivedAt = normalizeSmsTimestampMs(rawTs, fallbackNowMs);
  return {
    ok: true,
    item: {
      sourceMsgId,
      sender,
      body,
      receivedAt,
      deviceName,
      ...(category !== undefined ? { category } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(appName !== undefined ? { appName } : {}),
      ...(packageName !== undefined ? { packageName } : {}),
      ...(metaCheck.value !== null ? { metadata: metaCheck.value } : {}),
    },
  };
}

export function normalizeSmsBatchItem(
  raw: unknown,
  fallbackNowMs = Date.now(),
  options?: NormalizeSmsPayloadOptions,
): { ok: true; item: NormalizedSmsIngestItem } | { ok: false; error: string } {
  return normalizeSmsWebhookPayload(raw, fallbackNowMs, options);
}

/**
 * Split a rule filter field into trimmed, deduplicated match tokens
 * (OR semantics within a single field). Delegates to `parseSmsMatchTokens`.
 */
export function splitSmsRulePatterns(raw: string | null | undefined): string[] {
  return parseSmsMatchTokens(raw);
}

type SmsRuleMatchableMessage = Pick<MobileAssistantSmsMessage, 'deviceId' | 'webhookId' | 'sender' | 'body'> & {
  category?: MobileAssistantEventCategory | null;
  title?: string | null;
  appName?: string | null;
  packageName?: string | null;
  attachments?: readonly Pick<MobileAssistantSmsAttachment, 'filename'>[];
};

export function matchesSmsRuleFilter(
  rule: Pick<MobileAssistantSmsRule, 'deviceId' | 'webhookId' | 'senderContains' | 'bodyContains' | 'skipOtp'> & {
    categories?: readonly MobileAssistantEventCategory[] | null;
    titleContains?: string | null;
    appContains?: string | null;
  },
  msg: SmsRuleMatchableMessage,
): boolean {
  if (rule.deviceId && rule.deviceId !== msg.deviceId) return false;
  if (rule.webhookId && rule.webhookId !== msg.webhookId) return false;
  if (rule.categories && rule.categories.length > 0) {
    const msgCategory = msg.category ?? MOBILE_ASSISTANT_EVENT_CATEGORY.SMS;
    if (!rule.categories.includes(msgCategory)) return false;
  }
  const titlePatterns = parseSmsMatchTokens(rule.titleContains);
  if (titlePatterns.length > 0 && !matchesAnyKeyword(msg.title ?? '', titlePatterns)) {
    return false;
  }
  const appPatterns = parseSmsMatchTokens(rule.appContains);
  if (appPatterns.length > 0 && !matchesAnyApp(msg.appName, msg.packageName, appPatterns)) {
    return false;
  }
  const senderPatterns = parseSmsMatchTokens(rule.senderContains);
  if (senderPatterns.length > 0 && !matchesAnySender(msg.sender, senderPatterns)) {
    return false;
  }
  const bodyPatterns = parseSmsMatchTokens(rule.bodyContains);
  if (bodyPatterns.length > 0) {
    const haystack = joinSmsKeywordText(
      msg.body,
      msg.attachments?.map((att) => att.filename),
    );
    if (!matchesAnyKeyword(haystack, bodyPatterns)) return false;
  }
  const otpBody = msg.title ? `${msg.title}\n${msg.body}` : msg.body;
  if (rule.skipOtp && isLikelyOtpSms(msg.sender, otpBody)) return false;
  return true;
}

/**
 * Filter a list of dispatch rules to those matching an ingested SMS/event message.
 * Uses `parseSmsMatchTokens` for string pattern fields (OR within each field,
 * AND across fields when multiple are non-empty).
 */
export function matchSmsDispatchRules<
  T extends Pick<MobileAssistantSmsRule, 'enabled' | 'deviceId' | 'webhookId' | 'senderContains' | 'bodyContains' | 'skipOtp'> & {
    categories?: readonly MobileAssistantEventCategory[] | null;
    titleContains?: string | null;
    appContains?: string | null;
  },
>(
  rules: readonly T[],
  msg: SmsRuleMatchableMessage,
  options?: { enforceSkipOtp?: boolean },
): T[] {
  const enforceSkipOtp = options?.enforceSkipOtp !== false;
  return rules.filter(
    (rule) =>
      rule.enabled
      && matchesSmsRuleFilter(
        enforceSkipOtp ? rule : { ...rule, skipOtp: false },
        msg,
      ),
  );
}

export type SmsRuleTriggerAttachmentSummary = Pick<
  MobileAssistantSmsAttachment,
  'id' | 'filename' | 'mimeType' | 'sizeBytes'
>;

export interface SmsRuleTriggerMessageInput {
  ruleName: string;
  source: MobileAssistantSmsSource;
  category?: MobileAssistantEventCategory | null;
  title?: string | null;
  appName?: string | null;
  packageName?: string | null;
  deviceName: string | null;
  sender: string;
  body: string;
  receivedAt: number;
  prompt: string;
  attachments?: readonly SmsRuleTriggerAttachmentSummary[];
}

export function formatSmsRuleTriggerMessage(
  input: SmsRuleTriggerMessageInput,
  omittedAttachmentCount = 0,
): string {
  const iso = new Date(input.receivedAt).toISOString();
  const attachments = input.attachments ?? [];
  const totalAttachments = attachments.length + omittedAttachmentCount;
  const displayBody = input.body || (totalAttachments > 0 ? '(attachment only)' : '');
  const category = input.category ?? MOBILE_ASSISTANT_EVENT_CATEGORY.SMS;
  const appLabel = [input.appName, input.packageName && input.packageName !== input.appName ? `(${input.packageName})` : '']
    .filter(Boolean)
    .join(' ');
  const lines = [
    `[SMS Rule Trigger: ${input.ruleName}]`,
    `Source: ${input.source}`,
    ...(category !== MOBILE_ASSISTANT_EVENT_CATEGORY.SMS ? [`Category: ${category}`] : []),
    ...(appLabel ? [`App: ${appLabel}`] : []),
    ...(input.title ? [`Title: ${input.title}`] : []),
    ...(input.deviceName ? [`Device: ${input.deviceName}`] : []),
    `From: ${input.sender}`,
    `Time: ${iso}`,
    `Message: ${displayBody}`,
  ];
  if (totalAttachments > 0) {
    lines.push(`Attachments (${totalAttachments}):`);
    for (const att of attachments) {
      lines.push(`- ${att.filename} (${att.mimeType}, ${att.sizeBytes} B) -> mobile_sms_read({ attachmentId: "${att.id}" })`);
    }
    if (omittedAttachmentCount > 0) {
      lines.push(`- (+${omittedAttachmentCount} more; list via mobile_sms_read)`);
    }
  }
  lines.push('', input.prompt);
  return lines.join('\n');
}

function smsUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * Build a daemon `session.send` JSON wire payload for an SMS rule trigger
 * while staying within the PostgreSQL cluster NOTIFY envelope byte budget.
 */
export function buildBoundedSmsRuleDaemonPayload(input: {
  serverId: string;
  sessionName: string;
  commandId: string;
  message: SmsRuleTriggerMessageInput;
  attachments?: readonly SmsRuleTriggerAttachmentSummary[];
  maxEnvelopeBytes?: number;
}): { payload: string; text: string; envelopeBytes: number } {
  const maxBytes = input.maxEnvelopeBytes ?? MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES;
  const baseMessage: SmsRuleTriggerMessageInput =
    input.attachments !== undefined && input.message.attachments === undefined
      ? { ...input.message, attachments: input.attachments }
      : input.message;
  const allAttachments = baseMessage.attachments ?? [];

  const encodeEnvelope = (msg: SmsRuleTriggerMessageInput, omittedAttachmentCount = 0) => {
    const text = formatSmsRuleTriggerMessage(msg, omittedAttachmentCount);
    const payload = JSON.stringify({
      type: MOBILE_ASSISTANT_SMS_DAEMON_SEND_TYPE,
      session: input.sessionName,
      sessionName: input.sessionName,
      text,
      commandId: input.commandId,
      [MOBILE_ASSISTANT_SMS_SKIP_INLINE_ROUTING_FIELD]: true,
      externalEventSource: MOBILE_ASSISTANT_SMS_TRIGGER_SOURCE,
    });
    const envelopeJson = JSON.stringify({
      originPodId: 'x'.repeat(64),
      serverId: input.serverId,
      requestId: '0'.repeat(36),
      payload,
    });
    return { payload, text, envelopeBytes: smsUtf8ByteLength(envelopeJson) };
  };

  const full = encodeEnvelope(baseMessage);
  if (full.envelopeBytes <= maxBytes) return full;

  // First truncate SMS body while preserving rule prompt and attachment manifest.
  let lo = 0;
  let hi = baseMessage.body.length;
  let bestBody: typeof full | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = encodeEnvelope({
      ...baseMessage,
      body: baseMessage.body.slice(0, mid),
    });
    if (candidate.envelopeBytes <= maxBytes) {
      bestBody = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (bestBody) return bestBody;

  // Next trim attachment manifest entries while keeping prompt intact.
  if (allAttachments.length > 0) {
    lo = 0;
    hi = allAttachments.length;
    let bestAtt: typeof full | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const omitted = allAttachments.length - mid;
      const candidate = encodeEnvelope(
        {
          ...baseMessage,
          body: '',
          attachments: allAttachments.slice(0, mid),
        },
        omitted,
      );
      if (candidate.envelopeBytes <= maxBytes) {
        bestAtt = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (bestAtt) return bestAtt;
  }

  // Finally truncate prompt without attachment manifest if still oversized.
  lo = 0;
  hi = baseMessage.prompt.length;
  let bestPrompt: typeof full | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = encodeEnvelope({
      ...baseMessage,
      body: '',
      attachments: [],
      prompt: baseMessage.prompt.slice(0, mid),
    });
    if (candidate.envelopeBytes <= maxBytes) {
      bestPrompt = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestPrompt ?? encodeEnvelope({ ...baseMessage, body: '', attachments: [], prompt: '' });
}
