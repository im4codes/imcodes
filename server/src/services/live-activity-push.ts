import {
  buildLiveActivityActiveItems,
  MAX_LIVE_ACTIVITY_LABEL_LENGTH,
  MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH,
  type LiveActivityActiveMainSessionLike,
  type LiveActivityActiveSubSessionLike,
  type LiveActivityActiveTaskLike,
  type LiveActivityContentState,
  type LiveActivityPendingQuestionLike,
} from '../../../shared/live-activity.js';
import {
  isPushEnabledForServer,
  isValidLiveActivityToken,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
  LIVE_ACTIVITY_STALE_SECONDS,
  LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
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
import type { Database } from '../db/client.js';
import {
  listGlobalTaskSnapshotForUser,
  resolveGlobalTaskAccessDetailsForUser,
} from '../db/global-task-summaries.js';
import type { Env } from '../env.js';
import logger from '../util/logger.js';

export interface LiveActivityTokenRow {
  user_status?: string | null;
  push_enabled_server_ids?: string[] | null;
  token: string;
  token_kind: LiveActivityTokenKind | string;
  bundle_id: string;
  locale?: string | null;
}

export interface BridgeLiveActivityServerSnapshot {
  serverId: string;
  mainSessions: Array<LiveActivityActiveMainSessionLike & { state: string }>;
  subSessions: Array<LiveActivityActiveSubSessionLike & { state?: string }>;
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
  ): Promise<void>;
}

export interface LiveActivityPushEventInput {
  userId: string;
  serverId?: string;
  type?: PushNotificationType;
  title?: string;
  body?: string;
  data?: Record<string, string>;
  attachAlert?: boolean;
}

const DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS = 400;
const DIGEST_TTL_MS = 5 * 60 * 1000;
const MAX_DIGEST_ENTRIES = 10_000;

let liveActivityDebounceMs = DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS;
let bridgeProvider: LiveActivityBridgeProvider | null = null;
const pendingDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastDispatchedDigests = new Map<string, { digest: string; at: number }>();

export function registerLiveActivityBridgeProvider(provider: LiveActivityBridgeProvider | null): void {
  bridgeProvider = provider;
}

export function setLiveActivityDebounceMsForTesting(ms: number): void {
  liveActivityDebounceMs = Math.max(0, ms);
}

export function resetLiveActivityPushForTesting(): void {
  liveActivityDebounceMs = DEFAULT_LIVE_ACTIVITY_DEBOUNCE_MS;
  for (const timer of pendingDebounceTimers.values()) {
    clearTimeout(timer);
  }
  pendingDebounceTimers.clear();
  lastDispatchedDigests.clear();
}

export function cancelPendingLiveActivityTimers(): void {
  for (const timer of pendingDebounceTimers.values()) {
    clearTimeout(timer);
  }
  pendingDebounceTimers.clear();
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

function extractAttentionAlert(event?: LiveActivityPushEventInput): LiveActivityApnsAlert | undefined {
  if (!event?.attachAlert || !event.title?.trim()) return undefined;
  return {
    title: event.title.trim(),
    body: (event.body ?? '').trim(),
    sound: 'default',
  };
}

function isUrgentPromptEventType(type?: PushNotificationType): boolean {
  return type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
    || type === PUSH_NOTIFICATION_TYPE_SESSION_ERROR
    || type === PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED
    || type === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP;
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
  locale: string | undefined,
  pushEvent: LiveActivityPushEventInput | undefined,
  nowMs: number,
): Promise<{
  contentState: LiveActivityContentState;
  oldestActiveStartedAt: number;
  skippedByServerMute: boolean;
}> {
  const accesses = await resolveGlobalTaskAccessDetailsForUser(db, userId, nowMs).catch(() => ({
    accesses: [],
    earliestExpiresAt: null,
  }));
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
        oldestActiveStartedAt: nowMs,
        skippedByServerMute: true,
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
  const bridgeByServerId = new Map(bridgeSnapshots.map((entry) => [entry.serverId, entry]));

  type ScopedMainSession = LiveActivityActiveMainSessionLike & { serverId: string; state: string };
  type ScopedSubSession = LiveActivityActiveSubSessionLike & { serverId: string; state?: string };

  const visibleMainSessions: ScopedMainSession[] = [];
  const mainByServerAndName = new Map<string, ScopedMainSession>();
  for (const brain of snapshot?.brains ?? []) {
    if (!enabledServerSet.has(brain.serverId)) continue;
    const key = `${brain.serverId}\u0000${brain.sessionName}`;
    const entry: ScopedMainSession = {
      serverId: brain.serverId,
      name: brain.sessionName,
      label: brain.label,
      project: brain.projectName,
      agentType: brain.agentType,
      state: brain.state,
    };
    mainByServerAndName.set(key, entry);
  }
  for (const bridgeSnap of bridgeSnapshots) {
    if (!enabledServerSet.has(bridgeSnap.serverId)) continue;
    for (const liveMain of bridgeSnap.mainSessions) {
      const key = `${bridgeSnap.serverId}\u0000${liveMain.name}`;
      const existing = mainByServerAndName.get(key);
      mainByServerAndName.set(key, {
        serverId: bridgeSnap.serverId,
        name: liveMain.name,
        label: liveMain.label ?? existing?.label,
        project: liveMain.project ?? existing?.project,
        agentType: liveMain.agentType ?? existing?.agentType,
        state: liveMain.state,
      });
    }
  }
  for (const session of mainByServerAndName.values()) {
    visibleMainSessions.push(session);
  }

  const subSessions: ScopedSubSession[] = [];
  for (const [serverId, bridgeSnap] of bridgeByServerId) {
    if (!enabledServerSet.has(serverId)) continue;
    for (const sub of bridgeSnap.subSessions) {
      subSessions.push({
        serverId,
        sessionName: sub.sessionName,
        label: sub.label,
        type: sub.type,
        state: sub.state,
      });
    }
  }

  const runningMain = visibleMainSessions.filter((s) => isWorkingSessionState(s.state));
  const runningSubs = subSessions.filter((s) => isWorkingSessionState(s.state));

  const pendingQuestions: Array<LiveActivityPendingQuestionLike & { serverId?: string | null }> = [];
  if (pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT && pushEvent.data?.session) {
    pendingQuestions.push({
      serverId: pushEvent.serverId ?? null,
      sessionName: pushEvent.data.session,
      questions: pushEvent.body ? [{ header: pushEvent.title, question: pushEvent.body }] : undefined,
    });
  }

  const activeTasks: LiveActivityActiveTaskLike[] = snapshot?.tasks ?? [];
  const activeItems = buildLiveActivityActiveItems(
    {
      visibleMainSessions,
      subSessions,
      runningMain,
      runningSubs,
      pendingQuestions,
      activeTasks,
      globalBrains: snapshot?.brains,
    },
    { includeKey: true },
  );

  const nonTerminalTasks = activeItems.filter((item) => Boolean(item.taskId));
  const activeRunningTaskItems = nonTerminalTasks.filter((item) => item.state === 'running').length;
  const blockedTaskItems = activeItems.filter((item) => item.state === 'waiting').length;

  const sessionRunningCount = runningMain.length + runningSubs.length;
  const runningCount = Math.max(sessionRunningCount, activeRunningTaskItems);
  const waitingCount = pushEvent?.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
    ? Math.max(1, blockedTaskItems)
    : blockedTaskItems;
  const totalCount = Math.max(
    runningCount + waitingCount,
    visibleMainSessions.length + subSessions.length,
    nonTerminalTasks.length,
  );

  const attentionItem = activeItems.find((item) => item.state === 'waiting' || item.isAbnormal);
  const activeLabel = cleanLabel(attentionItem?.label)
    ?? cleanLabel(runningMain[0]?.label ?? runningMain[0]?.project ?? runningMain[0]?.name)
    ?? cleanLabel(activeItems[0]?.label)
    ?? cleanLabel(pushEvent?.title);

  const urgentPrompt = isUrgentPromptEventType(pushEvent?.type)
    ? (cleanUrgentPrompt(pushEvent?.body) ?? cleanUrgentPrompt(attentionItem?.detail))
    : cleanUrgentPrompt(attentionItem?.detail);

  let oldestActiveStartedAt = nowMs;
  for (const item of activeItems) {
    if (typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0 && item.startedAt < oldestActiveStartedAt) {
      oldestActiveStartedAt = item.startedAt;
    }
  }

  return {
    contentState: {
      runningCount,
      totalCount,
      waitingCount,
      ...(activeLabel ? { activeLabel } : {}),
      ...(urgentPrompt ? { urgentPrompt } : {}),
      ...(locale ? { locale } : {}),
      activeItems,
      updatedAt: nowMs,
    },
    oldestActiveStartedAt,
    skippedByServerMute: false,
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
  },
): Promise<{ dispatched: number; skipped?: string }> {
  const userId = input.userId.trim();
  if (!userId) return { dispatched: 0, skipped: 'empty_user' };

  let tokenRows: LiveActivityTokenRow[] = [];
  try {
    tokenRows = await db.query<LiveActivityTokenRow>(
      `SELECT usr.status AS user_status,
              usr.push_enabled_server_ids,
              la.token,
              la.token_kind,
              la.bundle_id,
              la.locale
         FROM live_activity_tokens la
         JOIN users usr ON usr.id = la.user_id
        WHERE la.user_id = $1`,
      [userId],
    );
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to query live_activity_tokens');
    return { dispatched: 0, skipped: 'db_error' };
  }

  if (!Array.isArray(tokenRows) || tokenRows.length === 0) {
    return { dispatched: 0, skipped: 'no_tokens' };
  }
  const userStatus = tokenRows[0]!.user_status;
  if (userStatus !== undefined && userStatus !== null && userStatus !== 'active') {
    return { dispatched: 0, skipped: 'inactive_user' };
  }

  const validRows = tokenRows.filter((r) => isValidLiveActivityToken(r.token) && typeof r.bundle_id === 'string' && r.bundle_id.trim());
  if (validRows.length === 0) {
    return { dispatched: 0, skipped: 'no_valid_tokens' };
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const locale = validRows.find((r) => typeof r.locale === 'string' && r.locale.trim())?.locale?.trim() || undefined;
  const rawEnabledServerIds = tokenRows[0]!.push_enabled_server_ids;

  const { contentState, oldestActiveStartedAt, skippedByServerMute } = await buildContentStateForUser(
    db,
    userId,
    rawEnabledServerIds,
    locale,
    input.pushEvent,
    nowMs,
  );
  if (skippedByServerMute) {
    return { dispatched: 0, skipped: 'muted_server' };
  }

  const alert = extractAttentionAlert(input.pushEvent);
  const isActive =
    contentState.runningCount > 0
    || contentState.waitingCount > 0
    || (contentState.activeItems?.length ?? 0) > 0;

  const updateTokens = validRows.filter((r) => r.token_kind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE);
  const pushToStartTokens = validRows.filter((r) => r.token_kind === LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START);

  // Only push-to-start when there is active/alerting content AND no active update token.
  const targets = updateTokens.length > 0
    ? updateTokens
    : (isActive || Boolean(alert) ? pushToStartTokens : []);

  if (targets.length === 0) {
    return { dispatched: 0, skipped: 'idle_no_update_token' };
  }

  const eventKind: 'start' | 'update' | 'end' = updateTokens.length > 0
    ? (isActive ? 'update' : 'end')
    : 'start';

  const { updatedAt: _omitUpdatedAt, ...digestState } = contentState;
  const digest = JSON.stringify({
    eventKind,
    digestState,
    tokens: targets.map((t) => `${t.token_kind}:${t.bundle_id}:${t.token}`).sort(),
  });
  if (!alert && wasRecentlyDispatched(userId, digest, nowMs)) {
    return { dispatched: 0, skipped: 'unchanged' };
  }

  const livePayload: LiveActivityApnsPayload = {
    aps: {
      timestamp: nowSec,
      event: eventKind,
      'content-state': contentState,
      'stale-date': nowSec + LIVE_ACTIVITY_STALE_SECONDS,
      ...(eventKind === 'end' ? { 'dismissal-date': nowSec + LIVE_ACTIVITY_END_DISMISSAL_SECONDS } : {}),
      ...(eventKind === 'start'
        ? {
            'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
            attributes: { startedAt: oldestActiveStartedAt },
          }
        : {}),
      ...(alert ? { alert } : {}),
    },
  };

  const hasApns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
  const configuredRelayUrl = env.PUSH_RELAY_URL?.trim();
  const relayUrl = !hasApns ? (configuredRelayUrl || 'https://app.im.codes') : null;
  const relayClientSecret = configuredRelayUrl ? (env.PUSH_RELAY_CLIENT_SECRET?.trim() || undefined) : undefined;
  const transport = await resolveTransport(input.transport);

  let dispatched = 0;
  for (const target of targets) {
    try {
      if (hasApns) {
        await transport.sendApnsLiveActivity(target.token, target.bundle_id, livePayload, env);
      } else if (relayUrl) {
        await transport.relayLiveActivityPush(relayUrl, target.token, target.bundle_id, livePayload, relayClientSecret);
      }
      dispatched += 1;
    } catch (err) {
      logger.warn(
        { token: target.token.slice(0, 10) + '...', tokenKind: target.token_kind, err: err instanceof Error ? err.message : err },
        'Live Activity dispatch failed',
      );
      if (isUnregisteredPushError(err)) {
        await db.execute(
          'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2',
          [userId, target.token],
        ).catch(() => {});
      }
    }
  }

  if (dispatched > 0) {
    recordDigest(userId, digest, nowMs);
  }
  return { dispatched };
}

export async function dispatchLiveActivityForPushEvent(
  db: Database,
  env: Env,
  pushEvent: LiveActivityPushEventInput,
  transport?: LiveActivityTransport,
): Promise<{ dispatched: number; skipped?: string }> {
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
  options?: { transport?: LiveActivityTransport },
): void {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return;
  const existing = pendingDebounceTimers.get(cleanUserId);
  if (existing) clearTimeout(existing);

  const flush = () => {
    pendingDebounceTimers.delete(cleanUserId);
    if (bridgeProvider?.hasActiveMobileSocketForUser(cleanUserId)) {
      return;
    }
    void dispatchLiveActivityForUser(db, env, {
      userId: cleanUserId,
      transport: options?.transport,
    }).catch((err) => {
      logger.warn({ err, userId: cleanUserId }, 'Debounced Live Activity update failed');
    });
  };

  if (liveActivityDebounceMs <= 0) {
    const timer = setTimeout(flush, 0);
    pendingDebounceTimers.set(cleanUserId, timer);
    return;
  }

  const timer = setTimeout(flush, liveActivityDebounceMs);
  pendingDebounceTimers.set(cleanUserId, timer);
}
