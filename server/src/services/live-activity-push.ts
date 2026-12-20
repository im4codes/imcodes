import {
  buildLiveActivityProjection,
  cleanLiveActivityServerName,
  findFirstNonQueuedLiveActivityItem,
  MAX_LIVE_ACTIVITY_LABEL_LENGTH,
  MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH,
  normalizeLiveActivityCount,
  sliceUtf16Safe,
  type LiveActivityActiveMainSessionLike,
  type LiveActivityActiveSubSessionLike,
  type LiveActivityActiveTaskLike,
  type LiveActivityContentState,
  type LiveActivityPendingQuestionLike,
} from '../../../shared/live-activity.js';
import {
  isPushEnabledForServer,
  isPushTypeAllowedForUserAndTokens,
  isSubSessionName,
  isSubSessionPushEvent,
  isValidLiveActivityToken,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
  LIVE_ACTIVITY_STALE_SECONDS,
  LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  resolveEffectivePushEnabledServerIds,
  shouldBypassServerPushMute,
  type LiveActivityApnsAlert,
  type LiveActivityApnsPayload,
  type LiveActivityTokenKind,
  type PushNotificationType,
} from '../../../shared/push-notifications.js';
import { isWorkingSessionState } from '../../../shared/session-activity-types.js';
import {
  isAutoCreatedSubSessionName,
  TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION,
} from '../../../shared/task-pair.js';
import type { Database } from '../db/client.js';
import {
  listGlobalTaskSnapshotForUser,
  resolveGlobalTaskAccessDetailsForUser,
  type ResolvedGlobalTaskServerAccess,
} from '../db/global-task-summaries.js';
import type { Env } from '../env.js';
import logger from '../util/logger.js';
import { computeLiveActivityRelayDeadlineMs } from '../util/push-relay-config.js';

export interface LiveActivityTokenRow {
  user_status?: string | null;
  push_enabled_server_ids?: string[] | null;
  push_notification_types?: string[] | null;
  push_token_notification_type_lists?: Array<string[] | null> | null;
  token: string;
  token_kind: LiveActivityTokenKind | string;
  bundle_id: string;
  locale?: string | null;
}

export interface BridgeLiveActivityServerSnapshot {
  serverId: string;
  mainSessions: Array<LiveActivityActiveMainSessionLike & { state: string }>;
  subSessions: Array<LiveActivityActiveSubSessionLike & { state?: string; parentSession?: string | null; suppressedAuto?: boolean }>;
  pendingQuestions?: Array<LiveActivityPendingQuestionLike & {
    serverId?: string | null;
    suppressedAuto?: boolean;
    waitToken?: string;
  }>;
}

export interface LiveActivityBridgeProvider {
  getUserServerSnapshots(userId: string, allowedServerIds: ReadonlySet<string>): BridgeLiveActivityServerSnapshot[];
  hasActiveMobileSocketForUser(userId: string): boolean;
}

export interface LiveActivityTransport {
  sendApnsLiveActivity(token: string, bundleId: string, livePayload: LiveActivityApnsPayload, env: Env): Promise<void>;
  relayLiveActivityPush(
    relayBaseUrl: string,
    token: string,
    bundleId: string,
    liveActivityPayload: LiveActivityApnsPayload,
    relaySecret?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>;
}

export interface LiveActivityPushEventInput {
  userId: string;
  serverId?: string;
  type?: PushNotificationType;
  title?: string;
  body?: string;
  data?: Record<string, string>;
  tokenNotificationTypeLists?: ReadonlyArray<readonly string[] | null | undefined>;
  attachAlert?: boolean;
  /** Suppresses `event: "start"` (including post-410 fallback) when interactive iOS APNs already alerts this event. */
  suppressPushToStart?: boolean;
  liveActivityBridgeOrigin?: boolean;
  liveActivityWaitToken?: string;
}

const DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS = 400;
const DEFAULT_LIVE_ACTIVITY_TRANSPORT_TIMEOUT_MS = 15_000;
const DEFAULT_LIVE_ACTIVITY_ROTATION_INTERVAL_MS = 15_000;
const MAX_LIVE_ACTIVITY_ROTATION_TICKS = 24;
const DIGEST_TTL_MS = 5 * 60 * 1000;
const PENDING_WAIT_TTL_MS = 24 * 60 * 60 * 1000;
const START_FLIGHT_TTL_MS = LIVE_ACTIVITY_STALE_SECONDS * 1000;
const MAX_DIGEST_ENTRIES = 10_000;

interface UnresolvedWaitEntry {
  serverId: string;
  sessionName: string;
  header?: string;
  question?: string;
  suppressedAuto?: boolean;
  waitToken?: string;
  toolUseId?: string;
  eventId?: string;
  updatedAt: number;
}

export interface LiveActivityWaitIdentityMatch {
  waitToken?: string;
  toolUseId?: string;
  eventId?: string;
}

function matchesLiveActivityWaitIdentity(
  existing: { waitToken?: string; toolUseId?: string; eventId?: string },
  match: LiveActivityWaitIdentityMatch,
): boolean {
  if (match.waitToken && existing.waitToken && match.waitToken !== existing.waitToken) {
    return false;
  }
  if (match.eventId && existing.eventId && match.eventId !== existing.eventId) {
    return false;
  }
  if (match.toolUseId) {
    if (existing.toolUseId) {
      if (existing.toolUseId !== match.toolUseId) return false;
    } else if (!match.eventId || !existing.eventId || existing.eventId !== match.eventId) {
      return false;
    }
  }
  if (match.eventId) {
    if (existing.eventId) {
      if (existing.eventId !== match.eventId) return false;
    } else if (!match.toolUseId || !existing.toolUseId || existing.toolUseId !== match.toolUseId) {
      return false;
    }
  }
  return true;
}

interface RotationCursorEntry {
  index: number;
  itemCount: number;
  lastAdvancedAt: number;
}

let liveActivityDebounceMs = DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS;
let liveActivityTransportTimeoutMs = DEFAULT_LIVE_ACTIVITY_TRANSPORT_TIMEOUT_MS;
let liveActivityTransportTimeoutMsOverridden = false;
let liveActivityRotationIntervalMs = DEFAULT_LIVE_ACTIVITY_ROTATION_INTERVAL_MS;
let liveActivityGlobalEpoch = 0;
let bridgeProvider: LiveActivityBridgeProvider | null = null;
export type LiveActivityUpdateReason = 'event' | 'preferences' | 'state' | 'internal' | 'rotation' | 'handoff';

const pendingDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingDebounceReasons = new Map<string, LiveActivityUpdateReason>();
const pendingDebounceHandoffSeed = new Set<string>();
const lastDispatchedDigests = new Map<string, { digest: string; at: number }>();
const pendingStartFlightByUser = new Map<string, { startedAt: number; tokenKey: string }>();
const unresolvedWaitByServerSession = new Map<string, UnresolvedWaitEntry>();
const userDispatchQueues = new Map<string, Promise<unknown>>();
const rotationCursorByUser = new Map<string, RotationCursorEntry>();
const pendingRotationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rotationTicksByUser = new Map<string, number>();
const rotationEpochByUser = new Map<string, number>();

export function registerLiveActivityBridgeProvider(provider: LiveActivityBridgeProvider | null): void {
  bridgeProvider = provider;
}

export function setLiveActivityDebounceMsForTesting(ms: number): void {
  liveActivityDebounceMs = Math.max(0, ms);
}

export function setLiveActivityTransportTimeoutMsForTesting(ms: number): void {
  liveActivityTransportTimeoutMs = Math.max(5, ms);
  liveActivityTransportTimeoutMsOverridden = true;
}

export function setLiveActivityRotationIntervalMsForTesting(ms: number): void {
  liveActivityRotationIntervalMs = Math.max(5, ms);
}

export const _setLiveActivityRotationIntervalMsForTests = setLiveActivityRotationIntervalMsForTesting;

function cancelRotationTimerForUser(userId: string): void {
  const existing = pendingRotationTimers.get(userId);
  if (existing) {
    clearTimeout(existing);
    pendingRotationTimers.delete(userId);
  }
}

function bumpRotationEpochForUser(userId: string): void {
  cancelRotationTimerForUser(userId);
  const nextEpoch = (rotationEpochByUser.get(userId) ?? 0) + 1;
  rotationEpochByUser.delete(userId);
  rotationEpochByUser.set(userId, nextEpoch);
  trimBoundedMap(rotationEpochByUser);
}

export function cancelLiveActivityRotationForUser(userId: string): void {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return;
  bumpRotationEpochForUser(cleanUserId);
}

function clearRotationStateForUser(userId: string): void {
  bumpRotationEpochForUser(userId);
  rotationCursorByUser.delete(userId);
  rotationTicksByUser.delete(userId);
}

function trimBoundedMap<K, V>(map: Map<K, V>): void {
  while (map.size > MAX_DIGEST_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function resetLiveActivityPushForTesting(): void {
  liveActivityGlobalEpoch += 1;
  liveActivityDebounceMs = DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS;
  liveActivityTransportTimeoutMs = DEFAULT_LIVE_ACTIVITY_TRANSPORT_TIMEOUT_MS;
  liveActivityTransportTimeoutMsOverridden = false;
  liveActivityRotationIntervalMs = DEFAULT_LIVE_ACTIVITY_ROTATION_INTERVAL_MS;
  for (const timer of pendingDebounceTimers.values()) {
    clearTimeout(timer);
  }
  pendingDebounceTimers.clear();
  pendingDebounceReasons.clear();
  pendingDebounceHandoffSeed.clear();
  for (const timer of pendingRotationTimers.values()) {
    clearTimeout(timer);
  }
  pendingRotationTimers.clear();
  rotationCursorByUser.clear();
  rotationTicksByUser.clear();
  rotationEpochByUser.clear();
  lastDispatchedDigests.clear();
  pendingStartFlightByUser.clear();
  unresolvedWaitByServerSession.clear();
  userDispatchQueues.clear();
}

export function cancelPendingLiveActivityTimers(): void {
  liveActivityGlobalEpoch += 1;
  for (const timer of pendingDebounceTimers.values()) {
    clearTimeout(timer);
  }
  pendingDebounceTimers.clear();
  pendingDebounceReasons.clear();
  pendingDebounceHandoffSeed.clear();
  for (const timer of pendingRotationTimers.values()) {
    clearTimeout(timer);
  }
  pendingRotationTimers.clear();
}

export function clearLiveActivityPendingStartForUser(userId: string): void {
  const cleanUserId = userId.trim();
  if (cleanUserId) {
    pendingStartFlightByUser.delete(cleanUserId);
  }
}

/** Catch up newly registered Live Activity update tokens with the latest snapshot while honoring suppression policies. */
export function onLiveActivityUpdateTokenRegistered(
  db: Database,
  env: Env,
  userId: string,
  options?: { transport?: LiveActivityTransport },
): void {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return;
  pendingStartFlightByUser.delete(cleanUserId);
  if (bridgeProvider?.hasActiveMobileSocketForUser(cleanUserId)) {
    return;
  }
  scheduleLiveActivityStateUpdate(db, env, cleanUserId, options);
}

export function recordPendingLiveActivityWait(
  serverId: string,
  sessionName: string,
  opts?: {
    header?: string;
    question?: string;
    suppressedAuto?: boolean;
    waitToken?: string;
    toolUseId?: string;
    eventId?: string;
    nowMs?: number;
  },
): void {
  const sid = serverId.trim();
  const sname = sessionName.trim();
  if (!sid || !sname) return;
  const key = `${sid}\u0000${sname}`;
  unresolvedWaitByServerSession.delete(key);
  unresolvedWaitByServerSession.set(key, {
    serverId: sid,
    sessionName: sname,
    ...(opts?.header?.trim() ? { header: opts.header.trim() } : {}),
    ...(opts?.question?.trim() ? { question: opts.question.trim() } : {}),
    ...(opts?.suppressedAuto ? { suppressedAuto: true } : {}),
    ...(opts?.waitToken?.trim() ? { waitToken: opts.waitToken.trim() } : {}),
    ...(opts?.toolUseId?.trim() ? { toolUseId: opts.toolUseId.trim() } : {}),
    ...(opts?.eventId?.trim() ? { eventId: opts.eventId.trim() } : {}),
    updatedAt: opts?.nowMs ?? Date.now(),
  });
  while (unresolvedWaitByServerSession.size > MAX_DIGEST_ENTRIES) {
    const oldest = unresolvedWaitByServerSession.keys().next().value;
    if (oldest === undefined) break;
    unresolvedWaitByServerSession.delete(oldest);
  }
}

export function clearPendingLiveActivityWait(
  serverId: string,
  sessionName: string,
  match?: LiveActivityWaitIdentityMatch,
): boolean {
  const sid = serverId.trim();
  const sname = sessionName.trim();
  if (!sid || !sname) return false;
  const key = `${sid}\u0000${sname}`;
  if (match && (match.waitToken || match.toolUseId || match.eventId)) {
    const existing = unresolvedWaitByServerSession.get(key);
    if (!existing || !matchesLiveActivityWaitIdentity(existing, match)) {
      return false;
    }
  }
  return unresolvedWaitByServerSession.delete(key);
}

export function clearPendingLiveActivityWaitsForServer(serverId: string): void {
  const sid = serverId.trim();
  if (!sid) return;
  const prefix = `${sid}\u0000`;
  for (const key of [...unresolvedWaitByServerSession.keys()]) {
    if (key.startsWith(prefix)) {
      unresolvedWaitByServerSession.delete(key);
    }
  }
}

function resolveRelayTransportDeadlineMs(): number {
  if (liveActivityTransportTimeoutMsOverridden) return liveActivityTransportTimeoutMs;
  return computeLiveActivityRelayDeadlineMs(DEFAULT_LIVE_ACTIVITY_TRANSPORT_TIMEOUT_MS);
}

function runWithTransportDeadline(
  promiseOrTask: Promise<void> | ((signal: AbortSignal) => Promise<void>),
  timeoutMs = liveActivityTransportTimeoutMs,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new Error(`Live Activity transport timed out after ${timeoutMs}ms`);
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
  });
  const taskPromise = typeof promiseOrTask === 'function'
    ? promiseOrTask(controller.signal)
    : promiseOrTask;
  return Promise.race([taskPromise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function enqueueUserDispatch<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const prev = userDispatchQueues.get(userId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const cleanup = run.finally(() => {
    if (userDispatchQueues.get(userId) === cleanup) {
      userDispatchQueues.delete(userId);
    }
  });
  userDispatchQueues.set(userId, cleanup);
  return run;
}

function recordDigest(userId: string, digest: string, nowMs: number): void {
  lastDispatchedDigests.set(userId, { digest, at: nowMs });
  while (lastDispatchedDigests.size > MAX_DIGEST_ENTRIES) {
    const oldest = lastDispatchedDigests.keys().next().value;
    if (oldest === undefined) break;
    lastDispatchedDigests.delete(oldest);
  }
}

function wasRecentlyDispatched(userId: string, digest: string, nowMs: number): boolean {
  const prev = lastDispatchedDigests.get(userId);
  if (!prev) return false;
  if (nowMs - prev.at > DIGEST_TTL_MS) {
    lastDispatchedDigests.delete(userId);
    return false;
  }
  return prev.digest === digest;
}

function cleanLabel(raw: string | undefined): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed ? trimmed.slice(0, MAX_LIVE_ACTIVITY_LABEL_LENGTH) : undefined;
}

function cleanUrgentPrompt(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact ? compact.slice(0, MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH) : undefined;
}

function isUnregisteredPushError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { unregistered?: unknown }).unregistered === true);
}

type LiveActivityStartAlertState = Pick<
  LiveActivityContentState,
  'activeLabel' | 'urgentPrompt' | 'runningCount' | 'waitingCount'
> & { serverName?: string };

function extractAttentionAlert(
  event?: LiveActivityPushEventInput,
  userNotificationTypes?: readonly string[] | null,
  tokenNotificationTypeLists: ReadonlyArray<readonly string[] | null | undefined> = [],
): LiveActivityApnsAlert | undefined {
  if (!event?.attachAlert || !event.title?.trim()) return undefined;
  if (!isPushTypeAllowedForUserAndTokens(userNotificationTypes, tokenNotificationTypeLists, event)) {
    return undefined;
  }
  return {
    title: event.title.trim(),
    body: (event.body ?? '').trim(),
    sound: 'default',
  };
}

function buildStartAlert(
  startState: LiveActivityStartAlertState,
  locale: string | undefined,
  attentionAlert: LiveActivityApnsAlert | undefined,
): LiveActivityApnsAlert {
  if (attentionAlert) return attentionAlert;
  const isZh = typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
  const activeLabel = cleanLabel(startState.activeLabel);
  const serverName = cleanLiveActivityServerName(startState.serverName);
  const title = activeLabel
    ? (serverName && !activeLabel.toLowerCase().includes(serverName.toLowerCase())
        ? sliceUtf16Safe(`${activeLabel} · ${serverName}`, 120)
        : activeLabel)
    : 'IM.codes';
  let body = cleanUrgentPrompt(startState.urgentPrompt);
  if (!body) {
    if (startState.waitingCount > 0) {
      body = isZh ? `${startState.waitingCount} 项等待处理` : `${startState.waitingCount} waiting`;
    } else if (startState.runningCount > 0) {
      body = isZh ? `${startState.runningCount} 项运行中` : `${startState.runningCount} running`;
    } else {
      body = isZh ? '会话活动中' : 'Session active';
    }
  }
  return { title, body };
}

function isUrgentPromptEventType(type?: PushNotificationType): boolean {
  return type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT;
}

function isInternalOnlyLiveActivityAlertTask(task: LiveActivityActiveTaskLike): boolean {
  const status = (typeof task.status === 'string' ? task.status : '').trim().toLowerCase();
  if (
    status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
    || status === 'blocked'
    || status === 'needs_input'
    || status === 'needs_decision'
    || status === 'rework'
  ) {
    return true;
  }
  const flags = Array.isArray(task.flags) ? task.flags : [];
  return flags.some((flag) => {
    const normalized = typeof flag === 'string' ? flag.trim().toLowerCase() : '';
    return normalized === 'blocked' || normalized === 'needs_input' || normalized === 'needs_decision';
  });
}

function isSessionAllowedByAccess(
  access: ResolvedGlobalTaskServerAccess | undefined,
  sessionName: string,
  parentSession?: string | null,
): boolean {
  if (!access) return false;
  if (access.scope !== 'sessions') return true;
  const allowed = access.allowedBrainSessions;
  if (!allowed || allowed.size === 0) return false;
  if (allowed.has(sessionName)) return true;
  if (parentSession && allowed.has(parentSession)) return true;
  return false;
}

async function resolveTransport(overrides?: LiveActivityTransport): Promise<LiveActivityTransport> {
  if (overrides) return overrides;
  const pushMod = await import('../routes/push.js');
  return {
    sendApnsLiveActivity: pushMod.sendApnsLiveActivity,
    relayLiveActivityPush: pushMod.relayLiveActivityPush,
  };
}

async function buildContentStateForUser(
  db: Database,
  userId: string,
  rawEnabledServerIds: readonly string[] | null | undefined,
  userNotificationTypes: readonly string[] | null | undefined,
  tokenNotificationTypeLists: ReadonlyArray<readonly string[] | null | undefined>,
  locale: string | undefined,
  pushEvent: LiveActivityPushEventInput | undefined,
  attentionAlert: LiveActivityApnsAlert | undefined,
  nowMs: number,
): Promise<{
  contentState: LiveActivityContentState;
  startAlertState: LiveActivityStartAlertState;
  startEligible: boolean;
  oldestActiveStartedAt: number;
  skippedByServerMute: boolean;
  accessLookupFailed: boolean;
  onlineEnabledServerCount: number;
  localBridgeCount: number;
  hasUnobservedOnlineServer: boolean;
  includeSubSessionsInLiveActivity: boolean;
  pushEventStaleBridgeWait: boolean;
}> {
  let accessLookupFailed = false;
  const accesses = await resolveGlobalTaskAccessDetailsForUser(db, userId, nowMs).catch(() => {
    accessLookupFailed = true;
    return {
      accesses: [],
      earliestExpiresAt: null,
    };
  });
  const accessByServerId = new Map(accesses.accesses.map((a) => [a.server.id, a]));
  const allServerIds = accesses.accesses.map((a) => a.server.id);
  const enabledServerIds = resolveEffectivePushEnabledServerIds(rawEnabledServerIds, allServerIds);
  const enabledServerSet = new Set(enabledServerIds);
  const bypassMute = shouldBypassServerPushMute(pushEvent?.type);

  if (pushEvent?.serverId && !bypassMute) {
    const allowed = Array.isArray(rawEnabledServerIds)
      ? isPushEnabledForServer(rawEnabledServerIds, pushEvent.serverId, [])
      : enabledServerSet.has(pushEvent.serverId);
    if (!allowed) {
      return {
        contentState: {
          runningCount: 0,
          totalCount: 0,
          waitingCount: 0,
          ...(locale ? { locale } : {}),
          activeItems: [],
          updatedAt: nowMs,
        },
        startAlertState: {
          runningCount: 0,
          waitingCount: 0,
        },
        startEligible: false,
        oldestActiveStartedAt: nowMs,
        skippedByServerMute: true,
        accessLookupFailed: false,
        onlineEnabledServerCount: 0,
        localBridgeCount: 0,
        hasUnobservedOnlineServer: false,
        includeSubSessionsInLiveActivity: false,
        pushEventStaleBridgeWait: false,
      };
    }
  }

  const mutedServerIds = allServerIds.filter((id) => !enabledServerSet.has(id));
  const snapshot = enabledServerIds.length > 0
    ? await listGlobalTaskSnapshotForUser(db, userId, mutedServerIds).catch(() => null)
    : null;

  const bridgeSnapshots = bridgeProvider && enabledServerIds.length > 0
    ? bridgeProvider.getUserServerSnapshots(userId, enabledServerSet)
    : [];
  const localBridgeServerIds = new Set(bridgeSnapshots.map((s) => s.serverId));
  const snapshotOnlineByServerId = new Map((snapshot?.servers ?? []).map((s) => [s.id, Boolean(s.online)]));
  let onlineEnabledServerCount = 0;
  let hasUnobservedOnlineServer = false;
  for (const serverId of enabledServerSet) {
    const access = accessByServerId.get(serverId);
    const isOnline = access?.server.status === 'online'
      || (access?.server.status === undefined && snapshotOnlineByServerId.get(serverId) === true);
    if (isOnline) {
      onlineEnabledServerCount += 1;
      if (!localBridgeServerIds.has(serverId)) {
        hasUnobservedOnlineServer = true;
      }
    }
  }

  type ScopedMainSession = LiveActivityActiveMainSessionLike & { serverId: string; state: string };
  type ScopedSubSession = LiveActivityActiveSubSessionLike & {
    serverId: string;
    state?: string;
    parentSession?: string | null;
    suppressedAuto?: boolean;
  };

  const visibleMainSessions: ScopedMainSession[] = [];
  const mainByServerAndName = new Map<string, ScopedMainSession>();
  for (const brain of snapshot?.brains ?? []) {
    if (!enabledServerSet.has(brain.serverId)) continue;
    const access = accessByServerId.get(brain.serverId);
    if (access && !isSessionAllowedByAccess(access, brain.sessionName)) continue;
    const key = `${brain.serverId}\u0000${brain.sessionName}`;
    mainByServerAndName.set(key, {
      serverId: brain.serverId,
      name: brain.sessionName,
      label: brain.label,
      project: brain.projectName,
      agentType: brain.agentType,
      state: brain.state,
    });
  }

  const subSessions: ScopedSubSession[] = [];
  const subParentByKey = new Map<string, string | null>();
  const suppressedAutoSubKeys = new Set<string>();
  const rawPendingQuestionMap = new Map<
    string,
    LiveActivityPendingQuestionLike & { serverId: string; suppressedAuto?: boolean }
  >();

  for (const bridgeSnap of bridgeSnapshots) {
    if (!enabledServerSet.has(bridgeSnap.serverId)) continue;
    const access = accessByServerId.get(bridgeSnap.serverId);
    if (!access) continue;

    for (const sub of bridgeSnap.subSessions) {
      const parentSession = sub.parentSession ?? null;
      const subKey = `${bridgeSnap.serverId}\u0000${sub.sessionName}`;
      subParentByKey.set(subKey, parentSession);
      const suppressedAuto = Boolean(sub.suppressedAuto || isAutoCreatedSubSessionName(sub.sessionName));
      if (suppressedAuto) {
        suppressedAutoSubKeys.add(subKey);
      }
      if (access.scope === 'sessions') {
        if (!parentSession || !access.allowedBrainSessions?.has(parentSession)) continue;
      }
      subSessions.push({
        serverId: bridgeSnap.serverId,
        sessionName: sub.sessionName,
        label: sub.label,
        type: sub.type,
        state: sub.state,
        parentSession,
        ...(suppressedAuto ? { suppressedAuto } : {}),
      });
    }

    for (const liveMain of bridgeSnap.mainSessions) {
      if (access.scope === 'sessions' && !access.allowedBrainSessions?.has(liveMain.name)) continue;
      const key = `${bridgeSnap.serverId}\u0000${liveMain.name}`;
      const existing = mainByServerAndName.get(key);
      mainByServerAndName.set(key, {
        serverId: bridgeSnap.serverId,
        name: liveMain.name,
        label: liveMain.label ?? existing?.label,
        project: liveMain.project ?? existing?.project,
        agentType: liveMain.agentType ?? existing?.agentType,
        state: liveMain.state,
        ...(liveMain.detail ? { detail: liveMain.detail } : {}),
        ...(liveMain.detailKind ? { detailKind: liveMain.detailKind } : {}),
        ...(liveMain.startedAt !== undefined && liveMain.startedAt !== null
          ? { startedAt: liveMain.startedAt }
          : existing?.startedAt !== undefined
            ? { startedAt: existing.startedAt }
            : {}),
      });
    }

    for (const q of bridgeSnap.pendingQuestions ?? []) {
      const sessionName = q.sessionName?.trim();
      if (!sessionName) continue;
      const qServerId = q.serverId?.trim() || bridgeSnap.serverId;
      if (qServerId !== bridgeSnap.serverId) continue;
      const parent = subParentByKey.get(`${qServerId}\u0000${sessionName}`) ?? null;
      if (!isSessionAllowedByAccess(access, sessionName, parent)) continue;
      const suppressedAuto = Boolean(
        q.suppressedAuto
        || isAutoCreatedSubSessionName(sessionName)
        || suppressedAutoSubKeys.has(`${qServerId}\u0000${sessionName}`),
      );
      if (suppressedAuto) {
        suppressedAutoSubKeys.add(`${qServerId}\u0000${sessionName}`);
      }
      rawPendingQuestionMap.set(`${qServerId}\u0000${sessionName}`, {
        serverId: qServerId,
        sessionName,
        ...(suppressedAuto ? { suppressedAuto: true } : {}),
        ...(q.questions ? { questions: q.questions } : {}),
      });
    }
  }

  for (const session of mainByServerAndName.values()) {
    visibleMainSessions.push(session);
  }

  const includeSubSessionsInLiveActivity = isPushTypeAllowedForUserAndTokens(
    userNotificationTypes,
    tokenNotificationTypeLists,
    { type: PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION },
  );
  const waitingInputAllowed = isPushTypeAllowedForUserAndTokens(
    userNotificationTypes,
    tokenNotificationTypeLists,
    { type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT },
  );
  const isKnownOrPrefixedSub = (serverId: string | null | undefined, sessionName: string): boolean => {
    const sid = serverId?.trim() || '';
    const key = `${sid}\u0000${sessionName}`;
    return isSubSessionName(sessionName)
      || (!mainByServerAndName.has(key) && subParentByKey.has(key));
  };
  const pushEventSession = pushEvent?.data?.session?.trim() || '';
  const isTaskOrSecurityPushEvent =
    pushEvent?.data?.type === 'task_pair.event'
    || pushEvent?.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE
    || pushEvent?.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED
    || pushEvent?.type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT
    || pushEvent?.type === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP;

  // Merge unresolved persistent waiting prompts for enabled & authorized sessions.
  for (const [key, entry] of unresolvedWaitByServerSession.entries()) {
    if (nowMs - entry.updatedAt > PENDING_WAIT_TTL_MS) {
      unresolvedWaitByServerSession.delete(key);
      continue;
    }
    if (!enabledServerSet.has(entry.serverId)) continue;
    const access = accessByServerId.get(entry.serverId);
    if (!access) continue;
    const parent = subParentByKey.get(key) ?? null;
    if (!isSessionAllowedByAccess(access, entry.sessionName, parent)) continue;
    if (!includeSubSessionsInLiveActivity && isKnownOrPrefixedSub(entry.serverId, entry.sessionName)) continue;
    const suppressedAuto = Boolean(
      entry.suppressedAuto
      || isAutoCreatedSubSessionName(entry.sessionName)
      || suppressedAutoSubKeys.has(key),
    );
    if (suppressedAuto) {
      unresolvedWaitByServerSession.delete(key);
      continue;
    }
    if (!rawPendingQuestionMap.has(key)) {
      rawPendingQuestionMap.set(key, {
        serverId: entry.serverId,
        sessionName: entry.sessionName,
        ...(entry.header || entry.question
          ? {
              questions: [
                {
                  ...(entry.header ? { header: entry.header } : {}),
                  ...(entry.question ? { question: entry.question } : {}),
                },
              ],
            }
          : {}),
      });
    }
  }

  // Also ensure an immediate waiting pushEvent with authorized scope enters pendingQuestions.
  let pushEventMatchesAccess = true;
  if (pushEvent?.serverId) {
    const pushAccess = accessByServerId.get(pushEvent.serverId);
    if (!pushAccess) {
      pushEventMatchesAccess = false;
    } else if (pushEvent.data?.session) {
      const parent = subParentByKey.get(`${pushEvent.serverId}\u0000${pushEvent.data.session}`) ?? null;
      pushEventMatchesAccess = isSessionAllowedByAccess(pushAccess, pushEvent.data.session, parent);
    }
  }
  const pushEventExcludedBySubFilter =
    !includeSubSessionsInLiveActivity
    && (
      isSubSessionPushEvent({
        type: pushEvent?.type,
        data: pushEvent?.data,
        eventType: pushEvent?.data?.type,
      })
      || (Boolean(pushEventSession) && !isTaskOrSecurityPushEvent && isKnownOrPrefixedSub(pushEvent?.serverId, pushEventSession))
    );
  const pushEventWaitAutoSuppressed = Boolean(
    pushEventSession
    && (
      isAutoCreatedSubSessionName(pushEventSession)
      || suppressedAutoSubKeys.has(`${pushEvent?.serverId?.trim() || ''}\u0000${pushEventSession}`)
    ),
  );
  let pushEventStaleBridgeWait = false;
  if (
    pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
    && pushEvent.liveActivityBridgeOrigin === true
    && pushEventSession
  ) {
    const qServerId = pushEvent.serverId?.trim() || '';
    const bridgeSnap = qServerId && localBridgeServerIds.has(qServerId)
      ? bridgeSnapshots.find((s) => s.serverId === qServerId)
      : undefined;
    const matchingPending = bridgeSnap?.pendingQuestions?.find(
      (q) => q.sessionName === pushEventSession && (!q.serverId || q.serverId === qServerId),
    );
    if (
      !matchingPending
      || (
        pushEvent.liveActivityWaitToken
        && matchingPending.waitToken !== pushEvent.liveActivityWaitToken
      )
    ) {
      pushEventStaleBridgeWait = true;
    }
  }
  const pushEventAllowedInContentState =
    pushEventMatchesAccess
    && !pushEventExcludedBySubFilter
    && !pushEventWaitAutoSuppressed
    && !pushEventStaleBridgeWait;
  if (
    pushEventAllowedInContentState
    && waitingInputAllowed
    && pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
    && pushEvent.data?.session
  ) {
    const qServerId = pushEvent.serverId?.trim() || '';
    const key = `${qServerId}\u0000${pushEvent.data.session}`;
    if (qServerId && enabledServerSet.has(qServerId)) {
      const waitToolUseId = typeof pushEvent.data.toolUseId === 'string' && pushEvent.data.toolUseId.trim()
        ? pushEvent.data.toolUseId.trim()
        : undefined;
      const waitEventId = typeof pushEvent.data.eventId === 'string' && pushEvent.data.eventId.trim()
        ? pushEvent.data.eventId.trim()
        : undefined;
      const waitToken = pushEvent.liveActivityWaitToken?.trim()
        || (waitEventId ? `evt:${waitEventId}` : undefined)
        || (waitToolUseId ? `tool:${waitToolUseId}` : undefined);
      recordPendingLiveActivityWait(qServerId, pushEvent.data.session, {
        header: pushEvent.title,
        question: pushEvent.body,
        ...(waitToken ? { waitToken } : {}),
        ...(waitToolUseId ? { toolUseId: waitToolUseId } : {}),
        ...(waitEventId ? { eventId: waitEventId } : {}),
        nowMs,
      });
      rawPendingQuestionMap.set(key, {
        serverId: qServerId,
        sessionName: pushEvent.data.session,
        questions: pushEvent.body || pushEvent.title
          ? [{ header: pushEvent.title, question: pushEvent.body }]
          : undefined,
      });
    } else if (!qServerId) {
      rawPendingQuestionMap.set(key, {
        serverId: null as unknown as string,
        sessionName: pushEvent.data.session,
        questions: pushEvent.body || pushEvent.title
          ? [{ header: pushEvent.title, question: pushEvent.body }]
          : undefined,
      });
    }
  }

  const pendingQuestions = [...rawPendingQuestionMap.values()];
  const pendingQuestionKeys = new Set(
    pendingQuestions.map((q) => `${q.serverId ?? ''}\u0000${q.sessionName}`),
  );
  const nonSuppressedPendingQuestionKeys = new Set(
    pendingQuestions
      .filter((q) => !q.suppressedAuto && !isAutoCreatedSubSessionName(q.sessionName))
      .map((q) => `${q.serverId ?? ''}\u0000${q.sessionName}`),
  );

  const runningMain = visibleMainSessions.filter(
    (s) =>
      isWorkingSessionState(s.state)
      && s.state !== 'permission'
      && !pendingQuestionKeys.has(`${s.serverId}\u0000${s.name}`),
  );
  const runningSubs = subSessions.filter(
    (s) =>
      isWorkingSessionState(s.state)
      && s.state !== 'permission'
      && !nonSuppressedPendingQuestionKeys.has(`${s.serverId}\u0000${s.sessionName}`),
  );

  const activeTasks: LiveActivityActiveTaskLike[] = (snapshot?.tasks ?? []).filter((t) => {
    if (!t.serverId) return true;
    const access = accessByServerId.get(t.serverId);
    return access ? isSessionAllowedByAccess(access, t.brainSession ?? '') : false;
  });

  const serverNamesById = new Map<string, string>();
  for (const srv of snapshot?.servers ?? []) {
    const cleanName = cleanLiveActivityServerName(srv.name);
    if (srv.id && cleanName) {
      serverNamesById.set(srv.id, cleanName);
    }
  }
  for (const access of accesses.accesses) {
    const cleanName = cleanLiveActivityServerName(access.server.name);
    if (access.server.id && cleanName) {
      serverNamesById.set(access.server.id, cleanName);
    }
  }

  const projection = buildLiveActivityProjection(
    {
      visibleMainSessions,
      subSessions,
      runningMain,
      runningSubs,
      pendingQuestions,
      activeTasks,
      globalBrains: snapshot?.brains,
      serverNamesById,
    },
    {
      includeKey: true,
      includeSubSessions: includeSubSessionsInLiveActivity,
      ...(locale ? { locale } : {}),
    },
  );

  const runningCount = projection.runningCount;
  const waitingCount =
    pushEventAllowedInContentState && pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
      ? Math.max(1, projection.waitingCount)
      : projection.waitingCount;
  const totalCount = Math.max(runningCount + waitingCount, projection.totalCount);
  const completedCount = normalizeLiveActivityCount(snapshot?.stats?.h24?.completedCount);

  const activeLabel = cleanLabel(projection.attentionItem?.label)
    ?? cleanLabel(runningMain[0]?.label ?? runningMain[0]?.project ?? runningMain[0]?.name)
    ?? cleanLabel(findFirstNonQueuedLiveActivityItem(projection.activeItems)?.label)
    ?? (pushEventAllowedInContentState ? cleanLabel(pushEvent?.title) : undefined);

  const urgentPrompt = pushEventAllowedInContentState && isUrgentPromptEventType(pushEvent?.type)
    ? (cleanUrgentPrompt(pushEvent?.body) ?? cleanUrgentPrompt(projection.urgentPrompt))
    : cleanUrgentPrompt(projection.urgentPrompt);

  const oldestActiveStartedAt = projection.oldestActiveStartedAt ?? nowMs;

  const isSuppressedAutoSub = (serverId: string | null | undefined, sessionName: string): boolean =>
    isAutoCreatedSubSessionName(sessionName)
    || (serverId ? suppressedAutoSubKeys.has(`${serverId}\u0000${sessionName}`) : false);

  const subAlertSessionRef = (sessionName: string): string =>
    isSubSessionName(sessionName) ? sessionName : `deck_sub_${sessionName}`;

  const isSubRunningStartAllowed = (serverId: string | null | undefined, sessionName: string): boolean =>
    includeSubSessionsInLiveActivity
    && !isSuppressedAutoSub(serverId, sessionName)
    && isPushTypeAllowedForUserAndTokens(userNotificationTypes, tokenNotificationTypeLists, {
      session: subAlertSessionRef(sessionName),
    });

  const isSubWaitingAlertAllowed = (serverId: string | null | undefined, sessionName: string): boolean =>
    includeSubSessionsInLiveActivity
    && !isSuppressedAutoSub(serverId, sessionName)
    && isPushTypeAllowedForUserAndTokens(userNotificationTypes, tokenNotificationTypeLists, {
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      session: subAlertSessionRef(sessionName),
    });

  const alertSubSessions = subSessions.map((sub) => (
    sub.state === 'permission' && (sub.suppressedAuto || !isSubWaitingAlertAllowed(sub.serverId, sub.sessionName))
      ? { ...sub, state: 'idle' }
      : sub
  ));
  const alertRunningSubs = runningSubs.filter(
    (sub) => !sub.suppressedAuto && isSubRunningStartAllowed(sub.serverId, sub.sessionName),
  );
  const alertPendingQuestions = pendingQuestions.filter(
    (q) =>
      !q.suppressedAuto
      && (!isKnownOrPrefixedSub(q.serverId, q.sessionName)
        || isSubWaitingAlertAllowed(q.serverId, q.sessionName)),
  );

  const alertActiveTasks = activeTasks.filter((task) => !isInternalOnlyLiveActivityAlertTask(task));

  const alertProjection = buildLiveActivityProjection(
    {
      visibleMainSessions,
      subSessions: alertSubSessions,
      runningMain,
      runningSubs: alertRunningSubs,
      pendingQuestions: alertPendingQuestions,
      activeTasks: alertActiveTasks,
      globalBrains: snapshot?.brains,
      serverNamesById,
    },
    {
      includeKey: true,
      includeSubSessions: includeSubSessionsInLiveActivity,
      ...(locale ? { locale } : {}),
    },
  );

  const alertWaitingCount =
    pushEventAllowedInContentState && attentionAlert && pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
      ? Math.max(1, alertProjection.waitingCount)
      : alertProjection.waitingCount;
  const startAttentionLabel = cleanLabel(alertProjection.attentionItem?.label);
  const startRunningMainLabel = !startAttentionLabel
    ? cleanLabel(runningMain[0]?.label ?? runningMain[0]?.project ?? runningMain[0]?.name)
    : undefined;
  const startFirstActiveItem = !startAttentionLabel && !startRunningMainLabel
    ? findFirstNonQueuedLiveActivityItem(alertProjection.activeItems)
    : undefined;
  const startFirstActiveLabel = cleanLabel(startFirstActiveItem?.label);
  const startPushEventLabel =
    !startAttentionLabel && !startRunningMainLabel && !startFirstActiveLabel && pushEventAllowedInContentState && attentionAlert
      ? cleanLabel(pushEvent?.title)
      : undefined;
  const startActiveLabel =
    startAttentionLabel
    ?? startRunningMainLabel
    ?? startFirstActiveLabel
    ?? startPushEventLabel;
  const startServerName = startAttentionLabel
    ? alertProjection.attentionItem?.serverName
    : startRunningMainLabel
      ? cleanLiveActivityServerName(runningMain[0]?.serverId ? serverNamesById.get(runningMain[0].serverId) : undefined)
      : startFirstActiveLabel
        ? startFirstActiveItem?.serverName
        : startPushEventLabel
          ? cleanLiveActivityServerName(pushEvent?.data?.serverName ?? (pushEvent?.serverId ? serverNamesById.get(pushEvent.serverId) : undefined))
          : undefined;
  const startUrgentPrompt =
    pushEventAllowedInContentState && attentionAlert && isUrgentPromptEventType(pushEvent?.type)
      ? (cleanUrgentPrompt(pushEvent?.body) ?? cleanUrgentPrompt(alertProjection.urgentPrompt))
      : cleanUrgentPrompt(alertProjection.urgentPrompt);
  const startEligible =
    alertProjection.runningCount > 0
    || alertWaitingCount > 0
    || alertProjection.nonTerminalTaskCount > 0
    || (pushEventAllowedInContentState && Boolean(attentionAlert) && pushEvent?.type !== PUSH_NOTIFICATION_TYPE_TASK_COMPLETE);

  return {
    contentState: {
      runningCount,
      totalCount,
      waitingCount,
      ...(completedCount !== undefined ? { completedCount } : {}),
      ...(activeLabel ? { activeLabel } : {}),
      ...(urgentPrompt ? { urgentPrompt } : {}),
      ...(locale ? { locale } : {}),
      activeItems: projection.activeItems,
      updatedAt: nowMs,
    },
    startAlertState: {
      runningCount: alertProjection.runningCount,
      waitingCount: alertWaitingCount,
      ...(startActiveLabel ? { activeLabel: startActiveLabel } : {}),
      ...(startServerName ? { serverName: startServerName } : {}),
      ...(startUrgentPrompt ? { urgentPrompt: startUrgentPrompt } : {}),
    },
    startEligible,
    oldestActiveStartedAt,
    skippedByServerMute: false,
    accessLookupFailed,
    onlineEnabledServerCount,
    localBridgeCount: localBridgeServerIds.size,
    hasUnobservedOnlineServer,
    includeSubSessionsInLiveActivity,
    pushEventStaleBridgeWait,
  };
}

export async function dispatchLiveActivityForUser(
  db: Database,
  env: Env,
  input: {
    userId: string;
    pushEvent?: LiveActivityPushEventInput;
    nowMs?: number;
    transport?: LiveActivityTransport;
    reason?: LiveActivityUpdateReason;
    handoffSeed?: boolean;
    rotationEpoch?: number;
    globalEpoch?: number;
  },
): Promise<{ dispatched: number; alertDelivered: boolean; skipped?: string }> {
  const userId = input.userId.trim();
  if (!userId) return { dispatched: 0, alertDelivered: false, skipped: 'empty_user' };

  const effectiveReason = input.reason;
  let handoffSeed = Boolean(input.handoffSeed) || effectiveReason === 'handoff';
  if (input.pushEvent) {
    const pendingTimer = pendingDebounceTimers.get(userId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingDebounceTimers.delete(userId);
    }
    const prevDebouncedReason = pendingDebounceReasons.get(userId);
    pendingDebounceReasons.delete(userId);
    const hadHandoffSeed = pendingDebounceHandoffSeed.delete(userId);
    if (hadHandoffSeed || prevDebouncedReason === 'handoff') {
      handoffSeed = true;
    }
    rotationTicksByUser.delete(userId);
    if (
      input.pushEvent.serverId
      && input.pushEvent.data?.session
      && (
        input.pushEvent.type === PUSH_NOTIFICATION_TYPE_TASK_COMPLETE
        || input.pushEvent.type === PUSH_NOTIFICATION_TYPE_SESSION_ERROR
      )
    ) {
      clearPendingLiveActivityWait(input.pushEvent.serverId, input.pushEvent.data.session);
    }
  }

  if (effectiveReason === 'handoff' && !input.pushEvent && input.rotationEpoch === undefined) {
    bumpRotationEpochForUser(userId);
    rotationCursorByUser.delete(userId);
    rotationTicksByUser.delete(userId);
  }

  const capturedGlobalEpoch = input.globalEpoch ?? liveActivityGlobalEpoch;
  const capturedRotationEpoch = input.rotationEpoch ?? (rotationEpochByUser.get(userId) ?? 0);

  return enqueueUserDispatch(userId, () => dispatchLiveActivityForUserSerialized(db, env, userId, {
    ...input,
    ...(effectiveReason ? { reason: effectiveReason } : {}),
    ...(handoffSeed ? { handoffSeed: true } : {}),
    globalEpoch: capturedGlobalEpoch,
    rotationEpoch: capturedRotationEpoch,
  }));
}

async function dispatchLiveActivityForUserSerialized(
  db: Database,
  env: Env,
  userId: string,
  input: {
    userId: string;
    pushEvent?: LiveActivityPushEventInput;
    nowMs?: number;
    transport?: LiveActivityTransport;
    reason?: LiveActivityUpdateReason;
    handoffSeed?: boolean;
    rotationEpoch?: number;
    globalEpoch?: number;
  },
): Promise<{ dispatched: number; alertDelivered: boolean; skipped?: string }> {
  const myGlobalEpoch = input.globalEpoch ?? liveActivityGlobalEpoch;
  const myRotationEpoch = input.rotationEpoch ?? (rotationEpochByUser.get(userId) ?? 0);
  const isRotationDispatch = input.reason === 'rotation';
  const isPureHandoff = input.reason === 'handoff' && !input.pushEvent;
  const isInternalStateSync = input.reason === 'internal' && !input.pushEvent;
  const isAutonomousSeedOrRotation = isRotationDispatch || isPureHandoff;
  const suppressPushToStart = Boolean(input.pushEvent?.suppressPushToStart);
  const allowPushToStart = !isAutonomousSeedOrRotation && !isInternalStateSync && !suppressPushToStart;
  const isHandoffSeed = Boolean(input.handoffSeed) || isPureHandoff;

  const isCurrentGlobalGeneration = (): boolean => myGlobalEpoch === liveActivityGlobalEpoch;
  const isCurrentRotationChain = (): boolean =>
    isCurrentGlobalGeneration() && myRotationEpoch === (rotationEpochByUser.get(userId) ?? 0);

  const checkRotationCancellation = (): string | null => {
    if (!isCurrentGlobalGeneration()) return 'rotation_cancelled';
    if (isAutonomousSeedOrRotation) {
      if (myRotationEpoch !== (rotationEpochByUser.get(userId) ?? 0)) return 'rotation_cancelled';
      if (bridgeProvider?.hasActiveMobileSocketForUser(userId)) {
        clearRotationStateForUser(userId);
        return 'mobile_active';
      }
    }
    return null;
  };

  if (isAutonomousSeedOrRotation) {
    const cancelReason = checkRotationCancellation();
    if (cancelReason) return { dispatched: 0, alertDelivered: false, skipped: cancelReason };
  } else if (!isCurrentGlobalGeneration()) {
    return { dispatched: 0, alertDelivered: false, skipped: 'reset_cancelled' };
  }

  let tokenRows: LiveActivityTokenRow[] = [];
  try {
    tokenRows = await db.query<LiveActivityTokenRow>(
      `SELECT usr.status AS user_status,
              usr.push_enabled_server_ids,
              usr.push_notification_types,
              COALESCE(
                (
                  SELECT jsonb_agg(pt.notification_types ORDER BY pt.created_at DESC NULLS LAST, pt.token ASC)
                    FROM push_tokens pt
                   WHERE pt.user_id = usr.id
                ),
                '[]'::jsonb
              ) AS push_token_notification_type_lists,
              la.token,
              la.token_kind,
              la.bundle_id,
              la.locale
         FROM live_activity_tokens la
         JOIN users usr ON usr.id = la.user_id
        WHERE la.user_id = $1
        ORDER BY la.updated_at DESC, la.id DESC`,
      [userId],
    );
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to query live_activity_tokens');
    return { dispatched: 0, alertDelivered: false, skipped: 'db_error' };
  }

  if (isAutonomousSeedOrRotation) {
    const cancelReason = checkRotationCancellation();
    if (cancelReason) return { dispatched: 0, alertDelivered: false, skipped: cancelReason };
  } else if (!isCurrentGlobalGeneration()) {
    return { dispatched: 0, alertDelivered: false, skipped: 'reset_cancelled' };
  }

  if (!Array.isArray(tokenRows) || tokenRows.length === 0) {
    pendingStartFlightByUser.delete(userId);
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'no_tokens' };
  }
  const userStatus = tokenRows[0]!.user_status;
  if (userStatus !== undefined && userStatus !== null && userStatus !== 'active') {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'inactive_user' };
  }

  const validRows = tokenRows.filter((r) => isValidLiveActivityToken(r.token) && typeof r.bundle_id === 'string' && r.bundle_id.trim());
  if (validRows.length === 0) {
    pendingStartFlightByUser.delete(userId);
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'no_valid_tokens' };
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const locale = validRows.find((r) => typeof r.locale === 'string' && r.locale.trim())?.locale?.trim() || undefined;
  const rawEnabledServerIds = tokenRows[0]!.push_enabled_server_ids;

  const userNotificationTypes = tokenRows[0]!.push_notification_types;
  const tokenNotificationTypeLists: ReadonlyArray<readonly string[] | null | undefined> =
    input.pushEvent?.tokenNotificationTypeLists !== undefined
      ? input.pushEvent.tokenNotificationTypeLists
      : (Array.isArray(tokenRows[0]!.push_token_notification_type_lists)
          ? tokenRows[0]!.push_token_notification_type_lists
          : []);

  let attentionAlert = extractAttentionAlert(input.pushEvent, userNotificationTypes, tokenNotificationTypeLists);

  const {
    contentState,
    startAlertState,
    startEligible,
    oldestActiveStartedAt,
    skippedByServerMute,
    accessLookupFailed,
    onlineEnabledServerCount,
    localBridgeCount,
    hasUnobservedOnlineServer,
    includeSubSessionsInLiveActivity,
    pushEventStaleBridgeWait,
  } = await buildContentStateForUser(
    db,
    userId,
    rawEnabledServerIds,
    userNotificationTypes,
    tokenNotificationTypeLists,
    locale,
    input.pushEvent,
    attentionAlert,
    nowMs,
  );
  if (pushEventStaleBridgeWait) {
    attentionAlert = undefined;
  }

  if (isAutonomousSeedOrRotation) {
    const cancelReason = checkRotationCancellation();
    if (cancelReason) return { dispatched: 0, alertDelivered: false, skipped: cancelReason };
  } else if (!isCurrentGlobalGeneration()) {
    return { dispatched: 0, alertDelivered: false, skipped: 'reset_cancelled' };
  }

  if (skippedByServerMute) {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'muted_server' };
  }
  if (accessLookupFailed) {
    if (isAutonomousSeedOrRotation && isCurrentRotationChain()) cancelRotationTimerForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'access_error' };
  }

  // Preference-save refreshes AND autonomous background handoff/rotation ticks defer when lacking
  // relevant local bridge authority so non-holding pods / partial multi-pod observations never
  // send destructive `end` or competing partial snapshots.
  if (input.reason === 'preferences' || isAutonomousSeedOrRotation) {
    if (onlineEnabledServerCount > 0 && localBridgeCount === 0) {
      if (isAutonomousSeedOrRotation && isCurrentRotationChain()) clearRotationStateForUser(userId);
      return { dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' };
    }
    if (includeSubSessionsInLiveActivity && hasUnobservedOnlineServer) {
      if (isAutonomousSeedOrRotation && isCurrentRotationChain()) clearRotationStateForUser(userId);
      return { dispatched: 0, alertDelivered: false, skipped: 'remote_bridge_unobservable' };
    }
  }

  if (!isRotationDispatch) {
    rotationTicksByUser.delete(userId);
  }

  const isActive =
    contentState.runningCount > 0
    || contentState.waitingCount > 0
    || (contentState.activeItems?.length ?? 0) > 0;
  const activeItemCount = contentState.activeItems?.length ?? 0;
  const isMultiItemActive = isActive && activeItemCount > 1;

  if (isPureHandoff && !isMultiItemActive) {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: isActive ? 'handoff_single_item' : 'handoff_idle' };
  }

  if (!isActive) {
    pendingStartFlightByUser.delete(userId);
  }
  if (!isMultiItemActive) {
    // Clear cursor/timer/ticks now without bumping rotationEpoch mid-dispatch so a rotation
    // tick observing transition to 1-item or idle (`end`) is not aborted inside sendTargets.
    if (isCurrentRotationChain()) cancelRotationTimerForUser(userId);
    rotationCursorByUser.delete(userId);
    rotationTicksByUser.delete(userId);
  }

  const updateTokens = validRows.filter((r) => r.token_kind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE);
  const pushToStartTokens = validRows.filter((r) => r.token_kind === LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START);

  if (updateTokens.length === 0 || bridgeProvider?.hasActiveMobileSocketForUser(userId)) {
    if (isCurrentRotationChain()) cancelRotationTimerForUser(userId);
  }

  if (isPureHandoff && updateTokens.length === 0) {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'handoff_no_update_token' };
  }

  const hasApns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
  const configuredRelayUrl = env.PUSH_RELAY_URL?.trim();
  const relayUrl = !hasApns ? (configuredRelayUrl || 'https://app.im.codes') : null;
  const relayClientSecret = configuredRelayUrl ? (env.PUSH_RELAY_CLIENT_SECRET?.trim() || undefined) : undefined;
  const transport = await resolveTransport(input.transport);

  if (isAutonomousSeedOrRotation) {
    const cancelReason = checkRotationCancellation();
    if (cancelReason) return { dispatched: 0, alertDelivered: false, skipped: cancelReason };
  } else if (!isCurrentGlobalGeneration()) {
    return { dispatched: 0, alertDelivered: false, skipped: 'reset_cancelled' };
  }

  const canArmRotationTimer = (): boolean =>
    isCurrentRotationChain()
    && !bridgeProvider?.hasActiveMobileSocketForUser(userId);

  const scheduleNextRotationIfEligible = (liveUpdateTokenCount: number) => {
    if (!isCurrentRotationChain()) {
      // Never cancel another generation's or handoff chain's rotation timer when stale.
      return;
    }
    if (
      bridgeProvider?.hasActiveMobileSocketForUser(userId)
      || !isMultiItemActive
      || liveUpdateTokenCount <= 0
    ) {
      cancelRotationTimerForUser(userId);
      return;
    }
    const ticks = rotationTicksByUser.get(userId) ?? 0;
    if (ticks >= MAX_LIVE_ACTIVITY_ROTATION_TICKS) {
      cancelRotationTimerForUser(userId);
      return;
    }
    cancelRotationTimerForUser(userId);
    const timerGlobalEpoch = myGlobalEpoch;
    const timerRotationEpoch = myRotationEpoch;
    const timer = setTimeout(() => {
      if (pendingRotationTimers.get(userId) === timer) {
        pendingRotationTimers.delete(userId);
      }
      if (
        timerGlobalEpoch !== liveActivityGlobalEpoch
        || timerRotationEpoch !== (rotationEpochByUser.get(userId) ?? 0)
        || bridgeProvider?.hasActiveMobileSocketForUser(userId)
      ) {
        return;
      }
      const nextTick = (rotationTicksByUser.get(userId) ?? 0) + 1;
      rotationTicksByUser.delete(userId);
      rotationTicksByUser.set(userId, nextTick);
      trimBoundedMap(rotationTicksByUser);
      void dispatchLiveActivityForUser(db, env, {
        userId,
        reason: 'rotation',
        transport: input.transport,
        rotationEpoch: timerRotationEpoch,
        globalEpoch: timerGlobalEpoch,
      }).catch((err) => {
        logger.warn({ err, userId }, 'Scheduled Live Activity rotation update failed');
      });
    }, liveActivityRotationIntervalMs);
    timer.unref?.();
    pendingRotationTimers.set(userId, timer);
  };

  const computeFeaturedIndexForEvent = (eventKind: 'start' | 'update' | 'end'): { index: number; advanced: boolean } | undefined => {
    if (!isMultiItemActive || eventKind === 'end') return undefined;
    if (eventKind === 'start' || isHandoffSeed) {
      return { index: 0, advanced: true };
    }
    const prev = rotationCursorByUser.get(userId);
    if (!prev) {
      return { index: 0, advanced: true };
    }
    const stepWindowMs = Math.min(8000, Math.floor(liveActivityRotationIntervalMs * 0.8));
    if (isRotationDispatch || nowMs - prev.lastAdvancedAt >= stepWindowMs) {
      return { index: (prev.index + 1) % activeItemCount, advanced: true };
    }
    return { index: prev.index % activeItemCount, advanced: false };
  };

  const sendTargets = async (
    eventKind: 'start' | 'update' | 'end',
    targets: LiveActivityTokenRow[],
    bypassUnchangedCheck = false,
  ): Promise<{ dispatched: number; unregisteredCount: number; alertDelivered: boolean; skipped?: string; staleGeneration?: boolean }> => {
    if (isAutonomousSeedOrRotation) {
      const cancelReason = checkRotationCancellation();
      if (cancelReason) return { dispatched: 0, unregisteredCount: 0, alertDelivered: false, skipped: cancelReason };
    } else if (!isCurrentGlobalGeneration()) {
      return { dispatched: 0, unregisteredCount: 0, alertDelivered: false, skipped: 'reset_cancelled' };
    }

    const startAlert = eventKind === 'start' ? buildStartAlert(startAlertState, locale, attentionAlert) : undefined;
    const effectiveAlert = eventKind === 'start' ? startAlert : attentionAlert;
    const nextCursor = computeFeaturedIndexForEvent(eventKind);
    const targetContentState: LiveActivityContentState = nextCursor !== undefined
      ? { ...contentState, featuredIndex: nextCursor.index }
      : contentState;
    const { updatedAt: _omitUpdatedAt, ...digestState } = targetContentState;
    const targetKey = targets.map((t) => `${t.token_kind}:${t.bundle_id}:${t.token}`).sort().join(',');

    if (eventKind === 'start') {
      const flight = pendingStartFlightByUser.get(userId);
      if (
        flight
        && nowMs - flight.startedAt < START_FLIGHT_TTL_MS
        && flight.tokenKey === targetKey
      ) {
        return { dispatched: 0, unregisteredCount: 0, alertDelivered: false, skipped: 'start_pending_update_token' };
      }
    }

    const digest = JSON.stringify({
      eventKind,
      digestState,
      tokens: targetKey,
    });
    if (!bypassUnchangedCheck && !effectiveAlert && wasRecentlyDispatched(userId, digest, nowMs)) {
      return { dispatched: 0, unregisteredCount: 0, alertDelivered: false, skipped: 'unchanged' };
    }

    const livePayload: LiveActivityApnsPayload = {
      aps: {
        timestamp: nowSec,
        event: eventKind,
        'content-state': targetContentState,
        'stale-date': nowSec + LIVE_ACTIVITY_STALE_SECONDS,
        ...(eventKind === 'end' ? { 'dismissal-date': nowSec + LIVE_ACTIVITY_END_DISMISSAL_SECONDS } : {}),
        ...(eventKind === 'start'
          ? {
              'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
              attributes: { startedAt: oldestActiveStartedAt },
            }
          : {}),
        ...(effectiveAlert ? { alert: effectiveAlert } : {}),
      },
    };

    let dispatched = 0;
    let unregisteredCount = 0;
    for (const target of targets) {
      if (!isCurrentGlobalGeneration()) break;
      if (isAutonomousSeedOrRotation && checkRotationCancellation()) break;
      try {
        if (hasApns) {
          await runWithTransportDeadline(transport.sendApnsLiveActivity(target.token, target.bundle_id, livePayload, env));
        } else if (relayUrl) {
          const relayDeadlineMs = resolveRelayTransportDeadlineMs();
          await runWithTransportDeadline(
            (signal) => transport.relayLiveActivityPush(
              relayUrl,
              target.token,
              target.bundle_id,
              livePayload,
              relayClientSecret,
              { signal, timeoutMs: relayDeadlineMs },
            ),
            relayDeadlineMs,
          );
        }
        dispatched += 1;
        if (eventKind === 'end' && target.token_kind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE) {
          await db.execute(
            'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3',
            [userId, target.token, LIVE_ACTIVITY_TOKEN_KIND_UPDATE],
          ).catch(() => {});
        }
      } catch (err) {
        logger.warn(
          { token: target.token.slice(0, 10) + '...', tokenKind: target.token_kind, err: err instanceof Error ? err.message : err },
          'Live Activity dispatch failed',
        );
        if (isUnregisteredPushError(err)) {
          unregisteredCount += 1;
          await db.execute(
            'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2',
            [userId, target.token],
          ).catch(() => {});
        }
      }
    }

    const staleGlobalGeneration = !isCurrentGlobalGeneration();
    const staleRotationChain = isAutonomousSeedOrRotation && !isCurrentRotationChain();
    if (staleGlobalGeneration || staleRotationChain) {
      return {
        dispatched,
        unregisteredCount,
        alertDelivered: dispatched > 0 && Boolean(effectiveAlert),
        staleGeneration: true,
      };
    }

    if (dispatched > 0) {
      recordDigest(userId, digest, nowMs);
      if (eventKind === 'start') {
        pendingStartFlightByUser.set(userId, { startedAt: nowMs, tokenKey: targetKey });
        trimBoundedMap(pendingStartFlightByUser);
      } else if (eventKind === 'end' && isCurrentRotationChain()) {
        pendingStartFlightByUser.delete(userId);
        clearRotationStateForUser(userId);
      } else if (eventKind === 'end') {
        pendingStartFlightByUser.delete(userId);
      }
      if (nextCursor !== undefined && isMultiItemActive && canArmRotationTimer()) {
        const prev = rotationCursorByUser.get(userId);
        rotationCursorByUser.delete(userId);
        rotationCursorByUser.set(userId, {
          index: nextCursor.index,
          itemCount: activeItemCount,
          lastAdvancedAt: nextCursor.advanced || !prev ? nowMs : prev.lastAdvancedAt,
        });
        trimBoundedMap(rotationCursorByUser);
      }
    }
    return { dispatched, unregisteredCount, alertDelivered: dispatched > 0 && Boolean(effectiveAlert) };
  };

  if (updateTokens.length > 0) {
    const updateEventKind: 'update' | 'end' = isActive ? 'update' : 'end';
    const bypassDigestForHandoff = isHandoffSeed && isMultiItemActive && updateEventKind === 'update';
    const res = await sendTargets(updateEventKind, updateTokens, bypassDigestForHandoff);
    if (res.staleGeneration || !isCurrentGlobalGeneration() || (isAutonomousSeedOrRotation && !isCurrentRotationChain())) {
      return {
        dispatched: res.dispatched,
        alertDelivered: res.alertDelivered,
        ...(res.skipped ? { skipped: res.skipped } : {}),
      };
    }
    if (res.skipped) {
      if (res.skipped === 'unchanged' && isHandoffSeed && isMultiItemActive && updateEventKind === 'update') {
        scheduleNextRotationIfEligible(updateTokens.length);
      } else if (!isMultiItemActive && isCurrentRotationChain()) {
        clearRotationStateForUser(userId);
      }
      return { dispatched: 0, alertDelivered: false, skipped: res.skipped };
    }
    if (res.dispatched > 0) {
      if (updateEventKind === 'update' && isMultiItemActive) {
        scheduleNextRotationIfEligible(updateTokens.length - res.unregisteredCount);
      } else if (!isMultiItemActive && isCurrentRotationChain()) {
        clearRotationStateForUser(userId);
      }
      return { dispatched: res.dispatched, alertDelivered: res.alertDelivered };
    }
    // Pure handoff/rotation ticks and internal task-pair syncs must never fall back to sending a `push_to_start` alert when all update tokens 410.
    if (
      allowPushToStart
      && res.unregisteredCount === updateTokens.length
      && startEligible
      && pushToStartTokens.length > 0
    ) {
      pendingStartFlightByUser.delete(userId);
      if (isCurrentRotationChain()) cancelRotationTimerForUser(userId);
      const startRes = await sendTargets('start', pushToStartTokens, true);
      if (startRes.skipped) return { dispatched: 0, alertDelivered: false, skipped: startRes.skipped };
      return { dispatched: startRes.dispatched, alertDelivered: startRes.alertDelivered };
    }
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false };
  }

  // No update tokens remain: autonomous handoff/rotation ticks and internal task-pair syncs must stop without starting a new Activity.
  if (!allowPushToStart) {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return {
      dispatched: 0,
      alertDelivered: false,
      skipped: suppressPushToStart
        ? 'interactive_apns_no_update_token'
        : isInternalStateSync
          ? 'internal_no_update_token'
          : isPureHandoff
            ? 'handoff_no_update_token'
            : 'rotation_no_update_token',
    };
  }

  if (!startEligible || pushToStartTokens.length === 0) {
    if (isCurrentRotationChain()) clearRotationStateForUser(userId);
    return { dispatched: 0, alertDelivered: false, skipped: 'idle_no_update_token' };
  }

  const startRes = await sendTargets('start', pushToStartTokens);
  if (startRes.skipped) return { dispatched: 0, alertDelivered: false, skipped: startRes.skipped };
  return { dispatched: startRes.dispatched, alertDelivered: startRes.alertDelivered };
}

export async function dispatchLiveActivityForPushEvent(
  db: Database,
  env: Env,
  pushEvent: LiveActivityPushEventInput,
  transport?: LiveActivityTransport,
): Promise<{ dispatched: number; alertDelivered: boolean; skipped?: string }> {
  return dispatchLiveActivityForUser(db, env, {
    userId: pushEvent.userId,
    pushEvent,
    transport,
  });
}

export function scheduleLiveActivityStateUpdate(
  db: Database,
  env: Env,
  userId: string,
  options?: { transport?: LiveActivityTransport; reason?: LiveActivityUpdateReason },
): void {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return;
  const existing = pendingDebounceTimers.get(cleanUserId);
  if (existing) clearTimeout(existing);

  const incomingReason: LiveActivityUpdateReason = options?.reason ?? 'state';
  const prevReason = pendingDebounceReasons.get(cleanUserId);
  const nextReason: LiveActivityUpdateReason =
    incomingReason === 'state' || prevReason === 'state'
      ? 'state'
      : incomingReason === 'preferences' || prevReason === 'preferences'
        ? 'preferences'
        : incomingReason === 'internal' || prevReason === 'internal'
          ? 'internal'
          : incomingReason === 'event' || prevReason === 'event'
            ? 'event'
            : 'handoff';
  pendingDebounceReasons.set(cleanUserId, nextReason);
  if (incomingReason === 'handoff') {
    pendingDebounceHandoffSeed.add(cleanUserId);
    bumpRotationEpochForUser(cleanUserId);
    rotationCursorByUser.delete(cleanUserId);
    rotationTicksByUser.delete(cleanUserId);
  } else if (nextReason === 'state' || nextReason === 'event') {
    rotationTicksByUser.delete(cleanUserId);
  }

  const scheduledGlobalEpoch = liveActivityGlobalEpoch;
  const scheduledRotationEpoch = rotationEpochByUser.get(cleanUserId) ?? 0;

  const flush = () => {
    pendingDebounceTimers.delete(cleanUserId);
    const flushReason = pendingDebounceReasons.get(cleanUserId);
    const handoffSeed = pendingDebounceHandoffSeed.delete(cleanUserId);
    pendingDebounceReasons.delete(cleanUserId);
    if (scheduledGlobalEpoch !== liveActivityGlobalEpoch) return;
    if (flushReason === 'handoff' && scheduledRotationEpoch !== (rotationEpochByUser.get(cleanUserId) ?? 0)) {
      return;
    }
    if (bridgeProvider?.hasActiveMobileSocketForUser(cleanUserId)) {
      return;
    }
    void dispatchLiveActivityForUser(db, env, {
      userId: cleanUserId,
      transport: options?.transport,
      globalEpoch: scheduledGlobalEpoch,
      ...(flushReason === 'handoff' ? { rotationEpoch: scheduledRotationEpoch } : {}),
      ...(flushReason ? { reason: flushReason } : {}),
      ...(handoffSeed ? { handoffSeed: true } : {}),
    }).catch((err) => {
      logger.warn({ err, userId: cleanUserId }, 'Debounced Live Activity update failed');
    });
  };

  if (liveActivityDebounceMs <= 0) {
    const timer = setTimeout(flush, 0);
    timer.unref?.();
    pendingDebounceTimers.set(cleanUserId, timer);
    return;
  }

  const timer = setTimeout(flush, liveActivityDebounceMs);
  timer.unref?.();
  pendingDebounceTimers.set(cleanUserId, timer);
}
