import { TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION } from './task-pair.js';

export const LIVE_ACTIVITY_STAGE_WORKING = 'working' as const;
export const LIVE_ACTIVITY_STAGE_AUDITING = 'auditing' as const;
export const LIVE_ACTIVITY_STAGE_REWORK = 'rework' as const;
export const LIVE_ACTIVITY_STAGE_BLOCKED = 'blocked' as const;
export const LIVE_ACTIVITY_STAGE_WAITING = 'waiting' as const;
export const LIVE_ACTIVITY_STAGE_QUEUED = 'queued' as const;

export type LiveActivityStage =
  | typeof LIVE_ACTIVITY_STAGE_WORKING
  | typeof LIVE_ACTIVITY_STAGE_AUDITING
  | typeof LIVE_ACTIVITY_STAGE_REWORK
  | typeof LIVE_ACTIVITY_STAGE_BLOCKED
  | typeof LIVE_ACTIVITY_STAGE_WAITING
  | typeof LIVE_ACTIVITY_STAGE_QUEUED;

export const VALID_LIVE_ACTIVITY_STAGES = new Set<LiveActivityStage>([
  LIVE_ACTIVITY_STAGE_WORKING,
  LIVE_ACTIVITY_STAGE_AUDITING,
  LIVE_ACTIVITY_STAGE_REWORK,
  LIVE_ACTIVITY_STAGE_BLOCKED,
  LIVE_ACTIVITY_STAGE_WAITING,
  LIVE_ACTIVITY_STAGE_QUEUED,
]);

export interface LiveActivityItem {
  key?: string;
  label: string;
  badge?: string;
  colorHex?: string;
  state: 'running' | 'waiting';
  stage?: LiveActivityStage;
  round?: number;
  startedAt?: number;
  detail?: string;
  isAbnormal?: boolean;
  taskId?: string;
  serverId?: string;
  serverName?: string;
  sessionName?: string;
}

export interface LiveActivityPendingAsk {
  serverId: string;
  sessionName: string;
  toolUseId: string;
  userId: string;
  serverOrigin: string;
  replyAuth: string;
  recommendedAnswer: string;
  recommendedLabel?: string;
  question?: string;
  title?: string;
}

export interface LiveActivityContentState {
  runningCount: number;
  totalCount?: number;
  waitingCount: number;
  completedCount?: number;
  activeLabel?: string;
  urgentPrompt?: string;
  pendingAsk?: LiveActivityPendingAsk;
  locale?: string;
  featuredIndex?: number;
  activeItems?: LiveActivityItem[];
  focusedServerId?: string;
  focusedSessionName?: string;
  suppressCompletionAlert?: boolean;
  updatedAt: number;
}

export const TIMELINE_SUPPRESS_PUSH_FIELD = 'suppressPush';
export const PUSH_TIMELINE_EVENT_MAX_AGE_MS = 2 * 60 * 1000;

export const LIVE_ACTIVITY_TOKEN_KIND_UPDATE = 'update' as const;
export const LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START = 'push_to_start' as const;
export const LIVE_ACTIVITY_TOKEN_KINDS = [
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
] as const;
export type LiveActivityTokenKind = (typeof LIVE_ACTIVITY_TOKEN_KINDS)[number];

export function isLiveActivityTokenKind(value: unknown): value is LiveActivityTokenKind {
  return typeof value === 'string' && (LIVE_ACTIVITY_TOKEN_KINDS as readonly string[]).includes(value);
}

export const LIVE_ACTIVITY_TOKEN_RE = /^[0-9a-f]{64,512}$/i;

export function isValidLiveActivityToken(token: unknown): token is string {
  return typeof token === 'string' && LIVE_ACTIVITY_TOKEN_RE.test(token);
}

export const LIVE_ACTIVITY_OP_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const LIVE_ACTIVITY_MAX_FENCED_OP_IDS = 32;
export const LIVE_ACTIVITY_FENCE_TTL_MS = 24 * 60 * 60 * 1000;

export function normalizeLiveActivityOpId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return LIVE_ACTIVITY_OP_ID_RE.test(trimmed) ? trimmed : null;
}

export function normalizeLiveActivityFencedOpIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIVE_ACTIVITY_MAX_FENCED_OP_IDS) {
    return null;
  }
  const seen = new Set<string>();
  for (const item of value) {
    const normalized = normalizeLiveActivityOpId(item);
    if (!normalized) return null;
    seen.add(normalized);
  }
  return [...seen];
}

export function isLiveActivityFenceConfirmed(payload: unknown, requiredOpIds: readonly string[]): boolean {
  if (requiredOpIds.length === 0) return true;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const rawList = (payload as { fencedOpIds?: unknown }).fencedOpIds;
  if (!Array.isArray(rawList)) return false;
  const echoed = new Set<string>();
  for (const item of rawList) {
    const normalized = normalizeLiveActivityOpId(item);
    if (normalized) echoed.add(normalized);
  }
  return requiredOpIds.every((id) => echoed.has(id));
}

export const DEFAULT_LIVE_ACTIVITY_BUNDLE_ID = 'com.im.codes' as const;
export const ALLOWED_APNS_BUNDLE_IDS = ['com.im.codes', 'app.imcodes'] as const;
export const APNS_BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,200}$/;
export const LIVE_ACTIVITY_APNS_TOPIC_SUFFIX = '.push-type.liveactivity' as const;
export const APNS_PUSH_TYPE_ALERT = 'alert' as const;
export const APNS_PUSH_TYPE_BACKGROUND = 'background' as const;
export const APNS_PUSH_TYPE_LIVE_ACTIVITY = 'liveactivity' as const;
export const PUSH_RELAY_KIND_LIVE_ACTIVITY = 'liveactivity' as const;
export const PUSH_RELAY_KIND_ASK_RESOLVED_SILENT = 'ask_resolved_silent' as const;
export const PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE = 'mobile_assistant_wake' as const;
export const LIVE_ACTIVITY_ATTRIBUTES_TYPE = 'IMCodesProLiveAttributes' as const;
export const LIVE_ACTIVITY_STALE_SECONDS = 3600 as const;
export const LIVE_ACTIVITY_END_DISMISSAL_SECONDS = 120 as const;
export const LIVE_ACTIVITY_REGISTER_PATH = '/api/push/live-activity/register' as const;
export const LIVE_ACTIVITY_UNREGISTER_PATH = '/api/push/live-activity/unregister' as const;
export const PUSH_RELAY_PATH = '/api/push/relay' as const;

export function resolveAllowedApnsBundleIds(configuredBundleId?: string | null): string[] {
  const allowed = new Set<string>(ALLOWED_APNS_BUNDLE_IDS);
  const trimmed = typeof configuredBundleId === 'string' ? configuredBundleId.trim() : '';
  if (trimmed && APNS_BUNDLE_ID_RE.test(trimmed)) {
    allowed.add(trimmed);
  }
  return [...allowed];
}

export function resolveDefaultLiveActivityBundleId(configuredBundleId?: string | null): string {
  const trimmed = typeof configuredBundleId === 'string' ? configuredBundleId.trim() : '';
  if (trimmed && APNS_BUNDLE_ID_RE.test(trimmed)) return trimmed;
  return DEFAULT_LIVE_ACTIVITY_BUNDLE_ID;
}

export function normalizeAndValidateLiveActivityBundleId(
  rawBundleId: unknown,
  configuredBundleId?: string | null,
): string | null {
  if (rawBundleId === undefined || rawBundleId === null) {
    return resolveDefaultLiveActivityBundleId(configuredBundleId);
  }
  if (typeof rawBundleId !== 'string') return null;
  const trimmed = rawBundleId.trim();
  if (!trimmed) return resolveDefaultLiveActivityBundleId(configuredBundleId);
  return resolveAllowedApnsBundleIds(configuredBundleId).includes(trimmed) ? trimmed : null;
}

export interface LiveActivityApnsAlert {
  title: string;
  body: string;
  sound?: string;
}

export interface LiveActivityApnsAps {
  timestamp: number;
  event: 'start' | 'update' | 'end';
  'content-state': LiveActivityContentState;
  'stale-date'?: number;
  'dismissal-date'?: number;
  'attributes-type'?: string;
  attributes?: Record<string, unknown>;
  alert?: LiveActivityApnsAlert;
}

export interface LiveActivityApnsPayload {
  aps: LiveActivityApnsAps;
}

// ── Device platform values stored in push_tokens.platform ──────────────────
// Each value identifies BOTH the device OS and the push transport channel,
// because Android in Mainland China can't reliably reach FCM and must go
// through a third-party aggregator (JPush 极光推送) that fans out to the
// on-device vendor channels (Xiaomi / Huawei / OPPO / vivo / Honor / Meizu).
//
// - 'ios'           — Apple devices, dispatched via APNs HTTP/2
// - 'android'       — Android devices reachable via Firebase FCM
//                     (International edition APK)
// - 'android-jpush' — Android devices registered through the JPush SDK
//                     (Mainland China edition APK); token is the JPush
//                     registration_id, dispatch via JPush v3 REST API

export const PUSH_PLATFORM_IOS = 'ios';
export const PUSH_PLATFORM_ANDROID_FCM = 'android';
export const PUSH_PLATFORM_ANDROID_JPUSH = 'android-jpush';

export type PushPlatform =
  | typeof PUSH_PLATFORM_IOS
  | typeof PUSH_PLATFORM_ANDROID_FCM
  | typeof PUSH_PLATFORM_ANDROID_JPUSH;

export const PUSH_PLATFORMS: readonly PushPlatform[] = [
  PUSH_PLATFORM_IOS,
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
] as const;

export function isPushPlatform(value: unknown): value is PushPlatform {
  return typeof value === 'string' && (PUSH_PLATFORMS as readonly string[]).includes(value);
}

// ── Push notification types and user preferences ─────────────────────────────
export const PUSH_NOTIFICATION_TYPE_TASK_COMPLETE = 'task_complete';
export const PUSH_NOTIFICATION_TYPE_WAITING_INPUT = 'waiting_input';
export const PUSH_NOTIFICATION_TYPE_SESSION_ERROR = 'session_error';
export const PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE = 'task_pair_done';
export const PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED = 'task_pair_paused';
export const PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT = 'task_pair_audit';
export const PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP = 'remote_desktop';
export const PUSH_NOTIFICATION_TYPE_DEVICE_BIND = 'device_bind';
export const PUSH_NOTIFICATION_TYPE_SUBSESSION = 'subsession';
export const PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION = 'live_activity_subsession';

export type PushNotificationType =
  | typeof PUSH_NOTIFICATION_TYPE_TASK_COMPLETE
  | typeof PUSH_NOTIFICATION_TYPE_WAITING_INPUT
  | typeof PUSH_NOTIFICATION_TYPE_SESSION_ERROR
  | typeof PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE
  | typeof PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED
  | typeof PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT
  | typeof PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
  | typeof PUSH_NOTIFICATION_TYPE_DEVICE_BIND
  | typeof PUSH_NOTIFICATION_TYPE_SUBSESSION
  | typeof PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION;

export const PUSH_NOTIFICATION_TYPES: readonly PushNotificationType[] = [
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
] as const;

export function isPushNotificationType(value: unknown): value is PushNotificationType {
  return typeof value === 'string' && (PUSH_NOTIFICATION_TYPES as readonly string[]).includes(value as PushNotificationType);
}

/** True when a session identifier represents a sub-session (`deck_sub_*`). */
export function isSubSessionName(sessionName?: string | null): boolean {
  return typeof sessionName === 'string' && sessionName.trim().startsWith('deck_sub_');
}

/**
 * True when a push payload represents a session-level notification originating
 * from a sub-session (`deck_sub_*`), excluding lifecycle/security alerts.
 */
export function isSubSessionPushEvent(payload: {
  type?: PushNotificationType | string | null;
  data?: Record<string, string> | null;
  session?: string | null;
  eventType?: string | null;
}): boolean {
  const sessionName = typeof payload.session === 'string' && payload.session.trim()
    ? payload.session
    : payload.data?.session;
  if (!isSubSessionName(sessionName) && payload.data?.isSubSession !== '1') return false;

  const rawEventType = payload.eventType ?? payload.data?.type;
  if (rawEventType === 'task_pair.event') return false;

  if (
    payload.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE
    || payload.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED
    || payload.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT
    || payload.type === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
    || payload.type === PUSH_NOTIFICATION_TYPE_DEVICE_BIND
  ) {
    return false;
  }

  return true;
}

export interface PushTypeFilterPayload {
  type?: PushNotificationType | string | null;
  mandatory?: boolean | null;
  data?: Record<string, string> | null;
  session?: string | null;
  eventType?: string | null;
}

/** True when a push payload is a non-dismissible mandatory security alert. */
export function isMandatorySecurityPush(payload: {
  type?: PushNotificationType | string | null;
  mandatory?: boolean | null;
}): boolean {
  return payload.mandatory === true || payload.type === PUSH_NOTIFICATION_TYPE_DEVICE_BIND;
}

/** Evaluate whether `allowedTypes` permits dispatching `payload` (type + sub-session opt-in). */
export function isPushTypeAllowedForPayload(
  allowedTypes: readonly string[],
  payload: PushTypeFilterPayload,
): boolean {
  if (isMandatorySecurityPush(payload)) return true;
  if (payload.type && !allowedTypes.includes(payload.type)) return false;
  if (isSubSessionPushEvent(payload) && !allowedTypes.includes(PUSH_NOTIFICATION_TYPE_SUBSESSION)) {
    return false;
  }
  return true;
}

/**
 * Resolve the effective notification types for a user across registration,
 * preference reads, push dispatch, and Live Activity filtering:
 * - Explicit `userTypes` (`Array.isArray(userTypes)`) always governs globally across all devices
 *   (including if the user explicitly re-enabled all 6 legacy types).
 * - Legacy `userTypes == null` rows fall back to `newestTokenTypes`, EXCEPT when that token
 *   still carries the exact unmodified 6-type migration-104 default — in that case apply the
 *   quiet `DEFAULT_PUSH_NOTIFICATION_TYPES` default instead.
 * - Customized pre-112 `newestTokenTypes` arrays are preserved as-is.
 */
export function resolveEffectiveUserPushTypes(
  userTypes: readonly string[] | null | undefined,
  newestTokenTypes: readonly string[] | null | undefined,
): readonly string[] {
  if (Array.isArray(userTypes)) return userTypes;
  if (Array.isArray(newestTokenTypes)) {
    return isLegacyDefaultPushNotificationTypes(newestTokenTypes)
      ? DEFAULT_PUSH_NOTIFICATION_TYPES
      : newestTokenTypes;
  }
  return DEFAULT_PUSH_NOTIFICATION_TYPES;
}

/**
 * Evaluate user-global notification preferences identically across
 * dispatchPush and Live Activity push filtering.
 */
export function isPushTypeAllowedForUserAndTokens(
  userTypes: readonly string[] | null | undefined,
  tokenTypeLists: ReadonlyArray<readonly string[] | null | undefined>,
  payload: PushTypeFilterPayload,
): boolean {
  const effectiveTypes = resolveEffectiveUserPushTypes(userTypes, tokenTypeLists[0]);
  return isPushTypeAllowedForPayload(effectiveTypes, payload);
}

/** APNs interactive notification category IDs and action identifiers for ask.question. */
export const PUSH_DATA_TYPE_ASK_QUESTION = 'ask.question' as const;
export const PUSH_DATA_TYPE_DEVICE_BIND = 'security.device_bind' as const;
export const PUSH_DATA_ASK_TS_FIELD = 'askTs' as const;
export const PUSH_DATA_NON_BLOCKING_FIELD = 'nonBlocking' as const;
export const PUSH_DATA_QUESTION_EVENT_ID_FIELD = 'questionEventId' as const;
export const PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD = 'questionEventIdHash' as const;
export const APNS_CATEGORY_ASK_QUESTION = 'IMCODES_ASK_QUESTION' as const;
export const APNS_CATEGORY_ASK_QUESTION_REPLY = 'IMCODES_ASK_QUESTION_REPLY' as const;
export const APNS_ACTION_APPROVE_RECOMMENDED = 'IMCODES_APPROVE_RECOMMENDED' as const;
export const APNS_ACTION_DIRECT_REPLY = 'IMCODES_DIRECT_REPLY' as const;

export const ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES = 512;
export const ASK_QUESTION_PUSH_RECOMMENDED_LABEL_MAX_CHARS = 80;
export const ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS = 512;
export const ASK_QUESTION_EVENT_ID_MAX_BYTES = 512;
export const APNS_MAX_PAYLOAD_BYTES = 4096;
export const PUSH_REPLY_ACTION_JWT_TYPE = 'ask-reply-action' as const;

/** High-priority security alerts that must bypass per-server mute allowlists. */
export function shouldBypassServerPushMute(
  type?: PushNotificationType | string | null,
  mandatory?: boolean | null,
): boolean {
  return mandatory === true
    || type === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
    || type === PUSH_NOTIFICATION_TYPE_DEVICE_BIND;
}

/**
 * Default enabled notification types (quiet by default):
 * - Interactive questions: waiting_input (`ask.question`)
 * - Security alerts: remote_desktop (device_bind is also mandatory)
 *
 * NOTE: task_complete, session_error, task_pair_done, task_pair_paused,
 * task_pair_audit, subsession, and live_activity_subsession are DISABLED
 * by default and can be opted back in from push notification settings.
 */
export const DEFAULT_PUSH_NOTIFICATION_TYPES: readonly PushNotificationType[] = [
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
] as const;

/**
 * Legacy 6-type default written by migration 104 into `push_tokens.notification_types`
 * before `users.push_notification_types` (migration 112) existed.
 */
export const LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES: readonly PushNotificationType[] = [
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
] as const;

const LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPE_SET = new Set<string>(LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES);

/**
 * Returns true when `types` matches the exact unmodified migration-104 default 6-type set
 * (unique elements, order-independent).
 */
export function isLegacyDefaultPushNotificationTypes(
  types: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(types) || types.length !== LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPE_SET.size) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of types) {
    if (!LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPE_SET.has(item) || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

export const DEFAULT_PUSH_ENABLED_SERVER_IDS: readonly string[] | null = null;
export const MAX_PUSH_ENABLED_SERVER_IDS = 500;
export const MAX_PUSH_SERVER_ID_LENGTH = 128;

export interface PushNotificationPreferences {
  types: PushNotificationType[];
  enabledServerIds: string[] | null;
}

export interface PushNotificationPreferencesResponse extends PushNotificationPreferences {
  ok: boolean;
  defaultTypes: readonly PushNotificationType[];
}

/**
 * Sanitize an allowlist of server IDs: non-empty trimmed unique strings within bounds.
 * Preserves first-seen order and drops invalid, empty, or overlong entries.
 */
export function sanitizePushEnabledServerIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_PUSH_SERVER_ID_LENGTH || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_PUSH_ENABLED_SERVER_IDS) break;
  }
  return result;
}

/**
 * Resolve the effective allowlist of server IDs permitted to send push notifications.
 * - Explicit array (`string[]`): returns sanitized allowlist (including `[]` when manually muted).
 * - Untouched (`null` / `undefined`): auto-enables when there is exactly 1 accessible server;
 *   when there are 0 or > 1 accessible servers, defaults to disabled (`[]`).
 */
export function resolveEffectivePushEnabledServerIds(
  enabledServerIds: readonly string[] | null | undefined,
  accessibleServerIds: readonly string[],
): string[] {
  if (Array.isArray(enabledServerIds)) {
    return sanitizePushEnabledServerIds(enabledServerIds);
  }
  const sanitizedAccessible = sanitizePushEnabledServerIds(accessibleServerIds);
  return sanitizedAccessible.length === 1 ? sanitizedAccessible : [];
}

/**
 * Determine whether push dispatch is allowed for `targetServerId` given stored
 * `enabledServerIds` (`null` = auto default) and the user's accessible servers.
 */
export function isPushEnabledForServer(
  enabledServerIds: readonly string[] | null | undefined,
  targetServerId: string | null | undefined,
  accessibleServerIds: readonly string[],
): boolean {
  if (!targetServerId) return true;
  return resolveEffectivePushEnabledServerIds(enabledServerIds, accessibleServerIds).includes(targetServerId);
}

/** Extract the originating serverId from a push payload or its data map. */
export function resolvePushPayloadServerId(payload: {
  serverId?: string | null;
  data?: Record<string, string>;
}): string | null {
  const direct = typeof payload.serverId === 'string' ? payload.serverId.trim() : '';
  if (direct) return direct;
  const fromData = typeof payload.data?.serverId === 'string' ? payload.data.serverId.trim() : '';
  return fromData || null;
}

export const REMOTE_DESKTOP_ALERT_PREFIX = '🚨 [最高安全警示] ';

export interface TaskPairNotificationContext {
  verb?: string | null;
  toStatus?: string | null;
  fromStatus?: string | null;
  effect?: string | null;
  unusual?: boolean;
  scheduling?: {
    manual?: boolean;
    epoch?: number;
    dependsOn?: string[];
  } | null;
}

/** Classify a task pair marker/state event into a fine-grained push notification type. */
export function classifyTaskPairNotificationType(
  ctxOrVerb?: TaskPairNotificationContext | string | null,
  legacyToStatus?: string | null,
): PushNotificationType | null {
  let verb: string | null = null;
  let toStatus: string | null = null;
  let fromStatus: string | null = null;
  let effect: string | null = null;
  let unusual = false;
  let scheduling: { manual?: boolean; epoch?: number; dependsOn?: string[] } | null = null;

  if (typeof ctxOrVerb === 'string' || ctxOrVerb === null || ctxOrVerb === undefined) {
    verb = ctxOrVerb ?? null;
    toStatus = legacyToStatus ?? null;
  } else {
    verb = ctxOrVerb.verb ?? null;
    toStatus = ctxOrVerb.toStatus ?? null;
    fromStatus = ctxOrVerb.fromStatus ?? null;
    effect = ctxOrVerb.effect ?? null;
    unusual = Boolean(ctxOrVerb.unusual);
    scheduling = ctxOrVerb.scheduling ?? null;
  }

  // Never push for unusual, rejected, or invalid markers (e.g. premature DONE)
  if (unusual) return null;

  // Never push for no-op or duplicate effects
  if (effect === 'duplicate_ready' || effect === 'in_audit_guarded' || effect === 'none' || effect === 'recorded') {
    return null;
  }

  const v = (verb ?? '').trim().toUpperCase();
  const s = (toStatus ?? '').trim().toLowerCase();
  const fs = (fromStatus ?? '').trim().toLowerCase();

  // Internal Brain-decision wait states and participant blockers NEVER notify the user —
  // evaluated BEFORE DONE/PAUSE/AUDIT/scheduling.manual so e.g. auditor="none" DONE -> awaiting_brain_decision
  // or events carrying scheduling.manual=true are never emitted as user push/desktop notifications.
  if (
    v === 'BLOCKED'
    || v === 'NEEDS_INPUT'
    || v === 'NEEDS_DECISION'
    || s === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
    || s === 'blocked'
    || s === 'needs_input'
    || s === 'needs_decision'
  ) {
    return null;
  }

  // Task done: must transition cleanly to terminal 'done' (or legacy bare DONE with no non-'done' toStatus)
  // and not be a repeat/metadata event while already done.
  if (s === 'done' || (!s && v === 'DONE' && effect !== 'rejected' && effect !== 'none')) {
    if (fs === 'done') {
      return null;
    }
    return PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE;
  }

  // Task resume / scheduling-clear projections never trigger push notifications:
  if (v === 'RESUME') {
    return null;
  }

  // Explicit PAUSE event notifies (even when the pair is in rework or in_audit; awaiting_brain_decision/blocked already excluded above).
  if (v === 'PAUSE') {
    return PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED;
  }

  // Audit rework is an internal executor-auditor loop and must never fire user push notifications,
  // even when carrying scheduling.manual=true from an active manual pause.
  if (v === 'REWORK' || s === 'rework') {
    return null;
  }

  // Task audit & intermediate steps (before legacy scheduling.manual fallback so in-flight
  // READY_FOR_AUDIT / PASS events carrying scheduling.manual=true are never misclassified as PAUSE):
  if (
    v === 'READY_FOR_AUDIT' ||
    s === 'in_audit' ||
    v === 'PASS' ||
    s === 'passed'
  ) {
    if (s && fs && s === fs) return null;
    return PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT;
  }

  // Legacy pure-scheduling manual pause projection (no verb/transition):
  if (!v && scheduling?.manual === true && (!s || !fs || s === fs)) {
    return PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED;
  }

  return null;
}
