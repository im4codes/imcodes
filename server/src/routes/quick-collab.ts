import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import {
  canUserAccessCollabSession,
  listAuthorizedCollabServersForUser,
  loadDirectViewerDowngradedSessions,
  resolveCollabCallerContext,
  resolveCollabServerAccess,
  type CollabAuthorizedServerAccess,
  type CollabServerRecord,
} from '../security/collab-access.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../../shared/shared-machine-authority.js';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import { resolveEffectiveShareCoverage, listActiveSharesForUser } from '../db/tab-sharing.js';
import { isExecutionCloneRow } from '../db/queries.js';
import { loadUserAccess } from '../security/user-status.js';
import { COLLAB_ERRORS } from '../../../shared/cross-server-collab.js';
import {
  isNavigableMainSession,
  isSubSessionName,
  isWorkerSessionName,
} from '../../../shared/session-scope.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { SUBSESSION_NAME_PREFIX } from '../../../shared/task-pair.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  extractQuickCollabVoteIdFromPrompt,
} from '../../../shared/quick-collab-votes.js';
import { validateQuickCollabAddApprovalReason } from '../../../shared/quick-collab-approvals.js';
import {
  createOrReuseQuickCollabAddApproval,
  deliverQuickCollabAddApprovalUpdatedOnPod,
} from './quick-collab-approvals.js';
import {
  filterDefaultMcpCandidates,
  isAuthorizedOrgUnitHeadMainTarget,
  isOwnQuickCollabSubSession,
  isSameProjectMainSession,
} from './quick-collab-mcp-policy.js';
import {
  addOrUpdateQuickCollabAgentTx,
  ensureSameProjectMainQuickCollabAgents,
  removeQuickCollabAgentWithDismissal,
} from './quick-collab-auto-sync.js';
import {
  countSyncableSubordinateOrgUnitsForHost,
  getSubordinateOrgUnitNamesMap,
  syncSubordinateOrgUnitsForHost,
} from '../services/org-unit-quick-collab-sync.js';
import { ADVISORY_COUNCIL_REVIEW_KIND } from '../../../shared/advisory-council.js';
import {
  QUICK_COLLAB_COUNCIL_CORRELATION_PREFIX,
  filterOutHostAdvisorRows,
  isCouncilContextRow,
  isCouncilMessageRow,
  loadHostAdvisorSessionKeys,
  loadLiveCouncilTargetsForHost,
} from './quick-collab-council.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  daemonPodRebalancer,
  setDefaultQuickCollabNotifyHandler,
} from '../ws/daemon-pod-rebalance.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_HOST_CONTEXT_LIMITS,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_NOTIFY_KINDS,
  QUICK_COLLAB_SEND_STATUS,
  QUICK_COLLAB_TARGET_KINDS,
  QUICK_COLLAB_THREAD_STATUS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabComposerReference,
  buildQuickCollabCouncilComposerReference,
  buildQuickCollabDefaultName,
  clampUtf8Chars,
  dedupeConsecutiveRecentContextItems,
  extractQuickCollabSubSessionId,
  isQuickCollabSubSessionKey,
  parseQuickCollabWakeupMentions,
  parseStoredHostContextJson,
  quickCollabUtf8ByteLength,
  sanitizeHostContextSourceItems,
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
  type QuickCollabCandidateServerGroup,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
  type QuickCollabDeliverFrame,
  type QuickCollabDeliverPayload,
  type QuickCollabHostContextItem,
  type QuickCollabMirrorReplyFrame,
  type QuickCollabMirrorReplyPayload,
  type QuickCollabOriginAttachment,
  type QuickCollabOutboundFrame,
  type QuickCollabRecentContextItem,
  type QuickCollabRosterMember,
  type QuickCollabSendResponse,
  type QuickCollabSendStatus,
  type QuickCollabSendTargetResult,
  type QuickCollabTargetKind,
  type QuickCollabThreadClosedFrame,
  type RawQuickCollabHostHistoryItem,
} from '../../../shared/quick-collab-agents.js';
import { fetchCollabSessionHistoryRpc } from './collab.js';
import { COLLAB_ATTACHMENT_RELAY_LIMITS } from '../../../shared/cross-server-collab.js';
import { FILE_TRANSFER_PATH_MAX_BYTES } from '../../../shared/transport/file-transfer.js';

interface QuickCollabAgentRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_session_id: string | null;
  target_kind: QuickCollabTargetKind;
  custom_alias: string | null;
  sort_order: number;
  created_at: number | string;
  updated_at: number | string;
}

interface QuickCollabMessageRow {
  id: string;
  correlation_id: string;
  thread_id?: string | null;
  batch_id?: string | null;
  wake_host_on_reply?: boolean | null;
  turn_seq?: number | string | null;
  fan_in_deadline_at?: number | string | null;
  fan_in_flushed_at?: number | string | null;
  covered_reply_ids?: string[] | string | null;
  claim_token?: string | null;
  claim_expires_at?: number | string | null;
  user_id: string;
  origin_server_id: string;
  origin_server_name: string;
  origin_session_key: string;
  origin_alias: string;
  target_server_id: string;
  target_session_key: string;
  target_kind: QuickCollabTargetKind;
  target_alias: string;
  body: string;
  origin_body?: string | null;
  origin_display_text?: string | null;
  origin_attachments?: QuickCollabOriginAttachment[] | string | null;
  host_context_json?: string | null;
  reply_text: string | null;
  status: string;
  hop_count: number;
  mirrored_at: number | string | null;
  origin_reply_acked_at?: number | string | null;
  expires_at: number | string;
  created_at: number | string;
  updated_at: number | string;
}

interface QuickCollabThreadRow {
  thread_id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  status: 'active' | 'closed';
  closed_by: string | null;
  closed_reason: string | null;
  created_at: number | string;
  closed_at: number | string | null;
}

const MAX_FLUSHED_BATCH_HISTORY = 2_000;
const pendingFanInTimers = new Map<string, {
  timer: ReturnType<typeof setTimeout>;
  threadId: string;
  userId: string;
  originServerId: string;
  originSessionKey: string;
}>();
const flushedFanInBatches = new Set<string>();

function rememberFlushedBatch(batchId: string): void {
  flushedFanInBatches.add(batchId);
  while (flushedFanInBatches.size > MAX_FLUSHED_BATCH_HISTORY) {
    const oldest = flushedFanInBatches.values().next().value;
    if (oldest === undefined) break;
    flushedFanInBatches.delete(oldest);
  }
}

function cancelFanInTimer(batchId: string): void {
  const entry = pendingFanInTimers.get(batchId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingFanInTimers.delete(batchId);
}

function cancelFanInTimersForThread(threadId: string): void {
  for (const [batchId, entry] of pendingFanInTimers) {
    if (entry.threadId === threadId) {
      clearTimeout(entry.timer);
      pendingFanInTimers.delete(batchId);
    }
  }
}

export function __clearQuickCollabFanInTimersForTests(): void {
  for (const entry of pendingFanInTimers.values()) {
    clearTimeout(entry.timer);
  }
  pendingFanInTimers.clear();
  flushedFanInBatches.clear();
  stopQuickCollabFanInSweeper();
}

let fanInSweeperTimer: ReturnType<typeof setInterval> | null = null;
const DEFAULT_FAN_IN_SWEEP_INTERVAL_MS = 15_000;

export function startQuickCollabFanInSweeper(
  db: Database,
  intervalMs = DEFAULT_FAN_IN_SWEEP_INTERVAL_MS,
): void {
  if (fanInSweeperTimer) return;
  fanInSweeperTimer = setInterval(() => {
    void Promise.all([
      sweepDueQuickCollabFanInBatches(db),
      sweepExpiredQuickCollabClaims(db),
    ]).catch((err) => {
      logger.warn({ err }, 'Quick-collab sweeper failed');
    });
  }, Math.max(1_000, intervalMs));
  fanInSweeperTimer.unref?.();
}

/**
 * Recover and redeliver pending quick-collab rows whose claim lease expired
 * (e.g. dropped HTTP claim response, crash before dispatch, or failed release)
 * even when the target daemon's WebSocket never reconnected.
 */
export async function sweepExpiredQuickCollabClaims(
  db: Database,
  now = runtimeDeps.now(),
): Promise<number> {
  const expiredRows = await db.query<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE status = $1
        AND expires_at > $2
        AND claim_expires_at IS NOT NULL
        AND claim_expires_at <= $2
      ORDER BY claim_expires_at ASC, id ASC
      LIMIT 50`,
    [QUICK_COLLAB_MESSAGE_STATUS.PENDING, now],
  );
  const nextRetryAt = now + QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS;
  let recovered = 0;
  for (const row of expiredRows) {
    // Keep claim_expires_at non-null as the throttled next-retry deadline while clearing
    // claim_token so the row remains immediately claimable AND guaranteed to be re-swept
    // if this push/notify fails or the pod exits before delivery is confirmed.
    const rescheduled = await db.queryOne<QuickCollabMessageRow>(
      `UPDATE quick_collab_messages
          SET claim_token = NULL,
              claim_expires_at = $1,
              updated_at = $2
        WHERE id = $3
          AND status = $4
          AND claim_expires_at IS NOT NULL
          AND claim_expires_at <= $2
        RETURNING *`,
      [nextRetryAt, now, row.id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
    );
    if (!rescheduled) continue;
    const localSent = await deliverQuickCollabMessageOnPod(db, rescheduled.id, rescheduled.target_server_id, now);
    if (!localSent) {
      const targetServer = await db.queryOne<CollabServerRecord>(
        `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
           FROM servers
          WHERE id = $1
          LIMIT 1`,
        [rescheduled.target_server_id],
      );
      if (targetServer && await resolveServerOnline(targetServer, now)) {
        await runtimeDeps.publishNotify(db, {
          kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
          messageId: rescheduled.id,
          serverId: rescheduled.target_server_id,
          correlationId: rescheduled.correlation_id,
          ...(rescheduled.thread_id ? { threadId: rescheduled.thread_id } : {}),
        }).catch(() => false);
      }
    }
    recovered += 1;
  }
  return recovered;
}

export function stopQuickCollabFanInSweeper(): void {
  if (!fanInSweeperTimer) return;
  clearInterval(fanInSweeperTimer);
  fanInSweeperTimer = null;
}

/**
 * Recover and flush any overdue fan-in batches whose in-memory timer was lost
 * across a pod restart or failover. Safe across concurrent pods via DB claim.
 */
export async function sweepDueQuickCollabFanInBatches(
  db: Database,
  now = runtimeDeps.now(),
): Promise<number> {
  const dueRows = await db.query<{ batch_id: string }>(
    `SELECT DISTINCT batch_id
       FROM quick_collab_messages
      WHERE wake_host_on_reply = TRUE
        AND fan_in_flushed_at IS NULL
        AND fan_in_deadline_at IS NOT NULL
        AND fan_in_deadline_at <= $1
        AND batch_id IS NOT NULL
      LIMIT 50`,
    [now],
  );
  let flushed = 0;
  for (const row of dueRows) {
    if (!row.batch_id) continue;
    const ok = await flushFanInBatch(db, row.batch_id, 'timeout');
    if (ok) flushed += 1;
  }
  return flushed;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const workers: Promise<void>[] = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push((async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) break;
        await fn(items[idx]!, idx);
      }
    })());
  }
  await Promise.all(workers);
}

interface SessionLookupRow {
  id: string;
  server_id: string;
  name: string;
  project_name: string;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
}

interface SubSessionLookupRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string | null;
  closed_at: number | string | null;
  execution_clone_metadata?: string | Record<string, unknown> | null;
}

function resolveRootMainSession(
  startKey: string | null | undefined,
  subById: ReadonlyMap<string, SubSessionLookupRow>,
): string | null {
  let cur = startKey?.trim() || null;
  if (!cur) return null;
  const visited = new Set<string>();
  while (cur && isQuickCollabSubSessionKey(cur)) {
    if (visited.has(cur)) return null;
    visited.add(cur);
    const id = extractQuickCollabSubSessionId(cur);
    const row = id ? subById.get(id) : undefined;
    cur = row?.parent_session?.trim() || null;
  }
  return cur;
}

function isActiveNonCloneSubSession(sub: SubSessionLookupRow | null | undefined): sub is SubSessionLookupRow {
  return Boolean(
    sub
    && sub.closed_at == null
    && !isExecutionCloneRow({ execution_clone_metadata: sub.execution_clone_metadata ?? null }),
  );
}

/**
 * Iteratively load active, non-execution-clone ancestor sub-sessions for `serverId`
 * into `subById` so discovery, authorization, and enrichment share the exact same
 * effective parent-chain graph (cycle-safe, bounded per server).
 */
async function loadSubSessionAncestors(
  db: Database,
  serverId: string,
  subById: Map<string, SubSessionLookupRow>,
  initialSubs: readonly SubSessionLookupRow[],
): Promise<void> {
  const attempted = new Set<string>();
  for (const id of subById.keys()) attempted.add(id);

  const collectMissingIds = (rows: readonly SubSessionLookupRow[]): string[] => {
    const missing: string[] = [];
    for (const row of rows) {
      const parentKey = row.parent_session?.trim();
      if (!parentKey || !isQuickCollabSubSessionKey(parentKey)) continue;
      const parentId = extractQuickCollabSubSessionId(parentKey);
      if (!parentId || attempted.has(parentId)) continue;
      attempted.add(parentId);
      missing.push(parentId);
    }
    return missing;
  };

  let pendingIds = collectMissingIds(initialSubs);
  while (pendingIds.length > 0) {
    const rows = await db.query<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at, execution_clone_metadata
         FROM sub_sessions
        WHERE server_id = $1
          AND id = ANY($2::text[])`,
      [serverId, pendingIds],
    );
    const validAdded: SubSessionLookupRow[] = [];
    for (const row of rows) {
      if (!isActiveNonCloneSubSession(row)) continue;
      subById.set(row.id, row);
      validAdded.push(row);
    }
    pendingIds = collectMissingIds(validAdded);
  }
}

async function resolveQuickCollabServerAccess(
  db: Database,
  serverId: string,
  userId: string,
  now: number,
  targetSubId?: string | null,
): Promise<{ ok: true; access: CollabAuthorizedServerAccess } | { ok: false; status: 403 | 404; error: string; message: string }> {
  const accessRes = await resolveCollabServerAccess(db, serverId, userId, now);
  if (accessRes.ok) {
    return { ok: true, access: accessRes.access };
  }
  if (
    targetSubId
    && accessRes.status === 403
    && accessRes.error === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
  ) {
    const userAccess = await loadUserAccess(db, userId);
    if (userAccess && isUserStatusActive(userAccess.status)) {
      const server = await db.queryOne<CollabServerRecord>(
        `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
           FROM servers
          WHERE id = $1
          LIMIT 1`,
        [serverId],
      );
      if (server && server.revoked_at == null && server.node_role !== NODE_ROLE.CONTROLLED) {
        const ownerAccess = await loadUserAccess(db, server.user_id);
        if (ownerAccess && isUserStatusActive(ownerAccess.status)) {
          const directSub = await resolveEffectiveShareCoverage(db, {
            userId,
            target: { kind: 'subsession', serverId: server.id, subSessionId: targetSubId },
            now,
          });
          if (directSub?.effectiveRole === 'participant') {
            return {
              ok: true,
              access: {
                server,
                accessKind: 'session_share',
                scope: 'sessions',
                allowedSessions: new Set(),
              },
            };
          }
        }
      }
    }
  }
  return {
    ok: false,
    status: accessRes.status,
    error: accessRes.status === 403 ? QUICK_COLLAB_ERRORS.FORBIDDEN : QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND,
    message: accessRes.message,
  };
}

/**
 * List authorized servers for Quick-Collab candidates: includes every server from
 * `listAuthorizedCollabServersForUser` plus active non-controlled servers where the
 * user holds an active direct `sub_session_shares(participant)` grant (with an empty
 * `allowedSessions` set so NO main session is exposed).
 */
async function listAuthorizedQuickCollabServersForUser(
  db: Database,
  userId: string,
  now: number,
): Promise<CollabAuthorizedServerAccess[]> {
  const authorized = await listAuthorizedCollabServersForUser(db, userId, null, now);
  if (!userId) return authorized;
  const userAccess = await loadUserAccess(db, userId);
  if (!userAccess || !isUserStatusActive(userAccess.status)) return [];

  const existingIds = new Set(authorized.map((a) => a.server.id));
  const activeShares = await listActiveSharesForUser(db, userId, now);
  const subSharesByServer = new Map<string, string[]>();
  for (const share of activeShares) {
    if (share.target.kind !== 'subsession' || share.role !== 'participant') continue;
    if (existingIds.has(share.serverId)) continue;
    const arr = subSharesByServer.get(share.serverId) ?? [];
    arr.push(share.target.subSessionId);
    subSharesByServer.set(share.serverId, arr);
  }
  if (subSharesByServer.size === 0) return authorized;

  const extraServerIds = [...subSharesByServer.keys()];
  const extraServers = await db.query<CollabServerRecord>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = ANY($1::text[])
        AND revoked_at IS NULL
        AND (node_role IS NULL OR node_role <> $2)
      ORDER BY created_at ASC`,
    [extraServerIds, NODE_ROLE.CONTROLLED],
  );
  const ownerActiveCache = new Map<string, boolean>([[userId, true]]);
  const result = [...authorized];
  for (const server of extraServers) {
    if (!server || server.revoked_at != null || server.node_role === NODE_ROLE.CONTROLLED) continue;
    let ownerActive = ownerActiveCache.get(server.user_id);
    if (ownerActive === undefined) {
      const ownerAccess = await loadUserAccess(db, server.user_id);
      ownerActive = Boolean(ownerAccess && isUserStatusActive(ownerAccess.status));
      ownerActiveCache.set(server.user_id, ownerActive);
    }
    if (!ownerActive) continue;
    const subIds = subSharesByServer.get(server.id) ?? [];
    let hasValidSubShare = false;
    for (const subSessionId of subIds) {
      const coverage = await resolveEffectiveShareCoverage(db, {
        userId,
        target: { kind: 'subsession', serverId: server.id, subSessionId },
        now,
      });
      if (coverage?.effectiveRole === 'participant') {
        hasValidSubShare = true;
        break;
      }
    }
    if (!hasValidSubShare) continue;
    result.push({
      server,
      accessKind: 'session_share',
      scope: 'sessions',
      allowedSessions: new Set(),
    });
  }
  return result;
}

interface ResolvedQuickCollabSubAccess {
  allowed: boolean;
  resolvedRootMain: string | null;
  parentSession: string | null;
  parentRow: SessionLookupRow | null;
  defaultNameSessionKey: string;
}

async function resolveQuickCollabSubSessionAccess(
  db: Database,
  params: {
    access: CollabAuthorizedServerAccess;
    userId: string;
    sub: SubSessionLookupRow;
    subById: ReadonlyMap<string, SubSessionLookupRow>;
    getMainRow: (name: string) => Promise<SessionLookupRow | null>;
    allowedMainNames?: ReadonlySet<string>;
    viewerDowngrades?: ReadonlySet<string>;
    now: number;
  },
): Promise<ResolvedQuickCollabSubAccess> {
  const { access, userId, sub, subById, getMainRow, allowedMainNames, viewerDowngrades, now } = params;
  const sessionKey = `${SUBSESSION_NAME_PREFIX}${sub.id}`;
  const isFull = access.accessKind === 'owner' || access.accessKind === 'server_member';
  const resolvedRootMain = resolveRootMainSession(sub.parent_session, subById);
  const rootMainRow = resolvedRootMain && !isSubSessionName(resolvedRootMain) && !isWorkerSessionName(resolvedRootMain)
    ? await getMainRow(resolvedRootMain)
    : null;

  if (isFull) {
    return {
      allowed: true,
      resolvedRootMain,
      parentSession: rootMainRow ? resolvedRootMain : (resolvedRootMain ?? sub.parent_session),
      parentRow: rootMainRow,
      defaultNameSessionKey: resolvedRootMain ?? sub.parent_session ?? sessionKey,
    };
  }

  const parentOk = Boolean(
    rootMainRow
    && resolvedRootMain
    && (allowedMainNames
      ? allowedMainNames.has(resolvedRootMain)
      : await canUserAccessCollabSession(db, access, userId, resolvedRootMain, now, viewerDowngrades)),
  );
  if (parentOk) {
    return {
      allowed: true,
      resolvedRootMain,
      parentSession: resolvedRootMain,
      parentRow: rootMainRow,
      defaultNameSessionKey: resolvedRootMain ?? sessionKey,
    };
  }

  const direct = await resolveEffectiveShareCoverage(db, {
    userId,
    target: { kind: 'subsession', serverId: sub.server_id, subSessionId: sub.id },
    now,
  });
  if (direct?.effectiveRole === 'participant') {
    return {
      allowed: true,
      resolvedRootMain,
      parentSession: null,
      parentRow: null,
      defaultNameSessionKey: sessionKey,
    };
  }

  return {
    allowed: false,
    resolvedRootMain,
    parentSession: null,
    parentRow: null,
    defaultNameSessionKey: sessionKey,
  };
}

interface QuickCollabRuntimeDeps {
  getBridge: (serverId: string) => ReturnType<typeof WsBridge.get>;
  publishNotify: typeof daemonPodRebalancer.publishQuickCollabNotify;
  fetchHostSessionHistory: typeof fetchCollabSessionHistoryRpc;
  now: () => number;
}

let runtimeDeps: QuickCollabRuntimeDeps = {
  getBridge: (serverId) => WsBridge.get(serverId),
  publishNotify: (db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input),
  fetchHostSessionHistory: (db, targetServerId, params, timeoutMs) => fetchCollabSessionHistoryRpc(db, targetServerId, params, timeoutMs),
  now: () => Date.now(),
};

export function __setQuickCollabRuntimeDepsForTests(overrides: Partial<QuickCollabRuntimeDeps> | null): void {
  runtimeDeps = overrides
    ? {
        getBridge: overrides.getBridge ?? ((serverId) => WsBridge.get(serverId)),
        publishNotify: overrides.publishNotify ?? ((db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input)),
        fetchHostSessionHistory: overrides.fetchHostSessionHistory ?? ((db, targetServerId, params, timeoutMs) => fetchCollabSessionHistoryRpc(db, targetServerId, params, timeoutMs)),
        now: overrides.now ?? (() => Date.now()),
      }
    : {
        getBridge: (serverId) => WsBridge.get(serverId),
        publishNotify: (db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input),
        fetchHostSessionHistory: (db, targetServerId, params, timeoutMs) => fetchCollabSessionHistoryRpc(db, targetServerId, params, timeoutMs),
        now: () => Date.now(),
      };
}

async function fetchSanitizedHostContextForSend(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
  hostAlias: string,
): Promise<QuickCollabHostContextItem[]> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rpcPromise = runtimeDeps.fetchHostSessionHistory(
      db,
      hostServerId,
      {
        sessionName: hostSessionKey,
        kind: 'text',
        limit: QUICK_COLLAB_HOST_CONTEXT_LIMITS.FETCH_LIMIT,
        userId,
        ...(isQuickCollabSubSessionKey(hostSessionKey) ? { includeSubSessions: true } : {}),
      },
      QUICK_COLLAB_HOST_CONTEXT_LIMITS.RPC_TIMEOUT_MS,
    );
    const timeoutPromise = new Promise<{ ok: false; reason: string }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), QUICK_COLLAB_HOST_CONTEXT_LIMITS.RPC_TIMEOUT_MS);
      timer.unref?.();
    });
    const res = await Promise.race([rpcPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!res.ok) return [];
    const frame = 'frame' in res ? res.frame : undefined;
    if (
      !frame
      || frame.ok !== true
      || frame.kind !== 'text'
      || frame.sessionName !== hostSessionKey
      || !Array.isArray(frame.messages)
    ) {
      return [];
    }
    return sanitizeHostContextSourceItems(frame.messages as RawQuickCollabHostHistoryItem[], {
      hostAlias,
      maxItems: QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEMS,
    });
  } catch (err) {
    logger.debug({ err, hostServerId, hostSessionKey }, 'Quick-collab host context fetch failed; proceeding without host context');
    return [];
  }
}

function toNum(v: number | string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function resolveServerOnline(server: CollabServerRecord, now: number): Promise<boolean> {
  if (runtimeDeps.getBridge(server.id).isDaemonConnected()) {
    return true;
  }
  const presence = await resolveEffectivePresenceState({
    serverId: server.id,
    dbNodeId: server.node_id,
    dbStatus: server.status,
    dbLastHeartbeatAt: server.last_heartbeat_at,
    now,
  });
  return presence.online;
}

interface AuthorizedTargetInfo {
  access: CollabAuthorizedServerAccess;
  kind: QuickCollabTargetKind;
  sessionId: string | null;
  sessionKey: string;
  sessionLabel: string | null;
  projectName: string | null;
  subLabel: string | null;
  parentSession: string | null;
  defaultName: string;
}

export async function authorizeQuickCollabSession(
  db: Database,
  userId: string,
  serverId: string,
  sessionKey: string,
  now: number,
  options?: { allowMissingHost?: boolean },
): Promise<
  | { ok: true; info: AuthorizedTargetInfo }
  | { ok: false; status: 403 | 404; error: string; message: string }
> {
  const trimmedServerId = serverId.trim();
  const trimmedKey = sessionKey.trim();
  if (
    !trimmedServerId
    || !trimmedKey
    || trimmedServerId.length > QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS
    || trimmedKey.length > QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS
  ) {
    return {
      ok: false,
      status: 400 as 404,
      error: QUICK_COLLAB_ERRORS.INVALID_REQUEST,
      message: 'Invalid serverId or sessionKey',
    };
  }
  const isSubTarget = isQuickCollabSubSessionKey(trimmedKey);
  const targetSubId = isSubTarget ? extractQuickCollabSubSessionId(trimmedKey) : null;
  if (isSubTarget && !targetSubId) {
    return { ok: false, status: 404, error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Sub-session not found' };
  }
  const accessRes = await resolveQuickCollabServerAccess(db, trimmedServerId, userId, now, targetSubId);
  if (!accessRes.ok) {
    return {
      ok: false,
      status: accessRes.status,
      error: accessRes.error,
      message: accessRes.message,
    };
  }
  const access = accessRes.access;
  const isFullAccess = access.accessKind === 'owner' || access.accessKind === 'server_member';

  if (isSubTarget && targetSubId) {
    const sub = await db.queryOne<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at, execution_clone_metadata
         FROM sub_sessions
        WHERE server_id = $1 AND id = $2
        LIMIT 1`,
      [trimmedServerId, targetSubId],
    );
    if (!isActiveNonCloneSubSession(sub)) {
      if (options?.allowMissingHost && isFullAccess) {
        const defaultName = buildQuickCollabDefaultName({
          serverName: access.server.name,
          serverId: access.server.id,
          sessionKey: trimmedKey,
          targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
        });
        return {
          ok: true,
          info: {
            access,
            kind: QUICK_COLLAB_TARGET_KINDS.SUB,
            sessionId: targetSubId,
            sessionKey: trimmedKey,
            sessionLabel: null,
            projectName: null,
            subLabel: null,
            parentSession: null,
            defaultName,
          },
        };
      }
      return { ok: false, status: 404, error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Sub-session not found' };
    }
    const subById = new Map<string, SubSessionLookupRow>([[sub.id, sub]]);
    await loadSubSessionAncestors(db, trimmedServerId, subById, [sub]);
    const mainCache = new Map<string, SessionLookupRow | null>();
    const resolvedSub = await resolveQuickCollabSubSessionAccess(db, {
      access,
      userId,
      sub,
      subById,
      getMainRow: async (name) => {
        if (mainCache.has(name)) return mainCache.get(name) ?? null;
        const row = await db.queryOne<SessionLookupRow>(
          `SELECT id, server_id, name, project_name, label, role, agent_type, state
             FROM sessions
            WHERE server_id = $1 AND name = $2 AND NOT starts_with(name, $3)
            LIMIT 1`,
          [trimmedServerId, name, SUBSESSION_NAME_PREFIX],
        );
        const eligible = row && isNavigableMainSession({ name: row.name, role: row.role })
          ? row
          : null;
        mainCache.set(name, eligible);
        return eligible;
      },
      now,
    });
    if (!resolvedSub.allowed) {
      return {
        ok: false,
        status: 403,
        error: QUICK_COLLAB_ERRORS.FORBIDDEN,
        message: 'Participant access to this sub-session is required',
      };
    }
    const parentRow = resolvedSub.parentRow;
    const defaultName = buildQuickCollabDefaultName({
      serverName: access.server.name,
      serverId: access.server.id,
      sessionLabel: parentRow?.label ?? null,
      projectName: parentRow?.project_name ?? null,
      sessionKey: resolvedSub.defaultNameSessionKey,
      subLabel: sub.label ?? sub.type,
      targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
    });
    return {
      ok: true,
      info: {
        access,
        kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        sessionId: sub.id,
        sessionKey: trimmedKey,
        sessionLabel: parentRow?.label ?? null,
        projectName: parentRow?.project_name ?? null,
        subLabel: sub.label ?? sub.type,
        parentSession: resolvedSub.parentSession,
        defaultName,
      },
    };
  }

  // Main session target
  const main = await db.queryOne<SessionLookupRow>(
    `SELECT id, server_id, name, project_name, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1 AND name = $2
      LIMIT 1`,
    [trimmedServerId, trimmedKey],
  );
  if (!main || !isNavigableMainSession({ name: main.name, role: main.role })) {
    if (!main && options?.allowMissingHost && isFullAccess) {
      const defaultName = buildQuickCollabDefaultName({
        serverName: access.server.name,
        serverId: access.server.id,
        sessionKey: trimmedKey,
        targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
      });
      return {
        ok: true,
        info: {
          access,
          kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
          sessionId: null,
          sessionKey: trimmedKey,
          sessionLabel: null,
          projectName: null,
          subLabel: null,
          parentSession: null,
          defaultName,
        },
      };
    }
    return { ok: false, status: 404, error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Session not found' };
  }
  if (!isFullAccess) {
    const allowed = await canUserAccessCollabSession(db, access, userId, main.name, now);
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: QUICK_COLLAB_ERRORS.FORBIDDEN,
        message: 'Participant access to this session is required',
      };
    }
  }
  const defaultName = buildQuickCollabDefaultName({
    serverName: access.server.name,
    serverId: access.server.id,
    sessionLabel: main.label,
    projectName: main.project_name,
    sessionKey: main.name,
    targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
  });
  return {
    ok: true,
    info: {
      access,
      kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
      sessionId: main.id,
      sessionKey: main.name,
      sessionLabel: main.label,
      projectName: main.project_name,
      subLabel: null,
      parentSession: null,
      defaultName,
    },
  };
}

async function enrichQuickCollabAgents(
  db: Database,
  userId: string,
  rows: readonly QuickCollabAgentRow[],
  now: number,
): Promise<QuickCollabAgentDto[]> {
  if (rows.length === 0) return [];
  const serverIds = [...new Set(rows.map((r) => r.target_server_id))];
  const serverRows = await db.query<CollabServerRecord>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = ANY($1::text[])`,
    [serverIds],
  );
  const serverMap = new Map<string, CollabServerRecord>();
  const onlineMap = new Map<string, boolean>();
  for (const s of serverRows) {
    serverMap.set(s.id, s);
    onlineMap.set(s.id, s.revoked_at == null ? await resolveServerOnline(s, now) : false);
  }

  const sessionRows = await db.query<SessionLookupRow>(
    `SELECT id, server_id, name, project_name, label, role, agent_type, state
       FROM sessions
      WHERE server_id = ANY($1::text[])
        AND NOT starts_with(name, $2)`,
    [serverIds, SUBSESSION_NAME_PREFIX],
  );
  const sessionByKey = new Map<string, SessionLookupRow>();
  for (const s of sessionRows) {
    if (isQuickCollabSubSessionKey(s.name)) continue;
    if (!isNavigableMainSession({ name: s.name, role: s.role })) continue;
    sessionByKey.set(`${s.server_id}\0${s.name}`, s);
  }

  const subIds = rows
    .filter((r) => r.target_kind === QUICK_COLLAB_TARGET_KINDS.SUB)
    .map((r) => r.target_session_id || extractQuickCollabSubSessionId(r.target_session_key))
    .filter((id): id is string => Boolean(id));
  const subByKey = new Map<string, SubSessionLookupRow>();
  const activeSubsByServer = new Map<string, Map<string, SubSessionLookupRow>>();
  if (subIds.length > 0) {
    const subRows = await db.query<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at, execution_clone_metadata
         FROM sub_sessions
        WHERE server_id = ANY($1::text[])
          AND id = ANY($2::text[])`,
      [serverIds, subIds],
    );
    for (const sub of subRows) {
      subByKey.set(`${sub.server_id}\0${sub.id}`, sub);
      if (isActiveNonCloneSubSession(sub)) {
        let perServer = activeSubsByServer.get(sub.server_id);
        if (!perServer) {
          perServer = new Map<string, SubSessionLookupRow>();
          activeSubsByServer.set(sub.server_id, perServer);
        }
        perServer.set(sub.id, sub);
      }
    }
    for (const [serverId, perServer] of activeSubsByServer) {
      await loadSubSessionAncestors(db, serverId, perServer, [...perServer.values()]);
    }
  }

  // Re-check server AND session-level authorization so revoked/removed shares
  // flip to missing without leaking live metadata from other sessions on the same server.
  const accessCache = new Map<string, CollabAuthorizedServerAccess | null>();
  const viewerDowngradesCache = new Map<string, Set<string>>();
  let subordinateOrgUnitNames = new Map<string, string>();
  try {
    subordinateOrgUnitNames = await getSubordinateOrgUnitNamesMap(db, userId);
  } catch {
    // Non-fatal metadata enrichment.
  }
  const results: QuickCollabAgentDto[] = [];
  for (const row of rows) {
    const subId = row.target_kind === QUICK_COLLAB_TARGET_KINDS.SUB
      ? (row.target_session_id || extractQuickCollabSubSessionId(row.target_session_key))
      : null;
    let access = accessCache.get(row.target_server_id);
    if (access === undefined) {
      const res = await resolveCollabServerAccess(db, row.target_server_id, userId, now);
      access = res.ok ? res.access : null;
      accessCache.set(row.target_server_id, access);
    }
    let rowAccess: CollabAuthorizedServerAccess | null = access;
    if (!rowAccess && subId) {
      const subRes = await resolveQuickCollabServerAccess(db, row.target_server_id, userId, now, subId);
      if (subRes.ok) rowAccess = subRes.access;
    }
    const serverAuthorized = rowAccess !== null;
    const server = serverAuthorized ? serverMap.get(row.target_server_id) : undefined;
    const serverName = server && server.revoked_at == null ? server.name : row.target_server_id;
    const online = server && server.revoked_at == null ? (onlineMap.get(server.id) ?? false) : false;

    let missing = !serverAuthorized || !server || server.revoked_at != null;
    let sessionLabel: string | null = null;
    let projectName: string | null = null;
    let subLabel: string | null = null;
    let parentSession: string | null = null;
    let state: string | null = null;
    let agentType: string | null = null;

    if (!missing && rowAccess) {
      const isFull = rowAccess.accessKind === 'owner' || rowAccess.accessKind === 'server_member';
      let viewerDowngrades: Set<string> | undefined;
      if (!isFull) {
        viewerDowngrades = viewerDowngradesCache.get(row.target_server_id);
        if (!viewerDowngrades) {
          viewerDowngrades = await loadDirectViewerDowngradedSessions(db, row.target_server_id, userId, now);
          viewerDowngradesCache.set(row.target_server_id, viewerDowngrades);
        }
      }

      if (row.target_kind === QUICK_COLLAB_TARGET_KINDS.SUB) {
        const sub = subId ? subByKey.get(`${row.target_server_id}\0${subId}`) : undefined;
        if (!isActiveNonCloneSubSession(sub)) {
          missing = true;
        } else {
          const perServer = activeSubsByServer.get(row.target_server_id) ?? new Map([[sub.id, sub]]);
          const resolvedSub = await resolveQuickCollabSubSessionAccess(db, {
            access: rowAccess,
            userId,
            sub,
            subById: perServer,
            getMainRow: async (name) => sessionByKey.get(`${row.target_server_id}\0${name}`) ?? null,
            viewerDowngrades,
            now,
          });
          if (!resolvedSub.allowed) {
            missing = true;
          } else {
            subLabel = sub.label ?? sub.type;
            parentSession = resolvedSub.parentSession;
            agentType = sub.type;
            if (resolvedSub.parentRow) {
              sessionLabel = resolvedSub.parentRow.label;
              projectName = resolvedSub.parentRow.project_name;
              state = resolvedSub.parentRow.state;
            }
          }
        }
      } else {
        const main = sessionByKey.get(`${row.target_server_id}\0${row.target_session_key}`);
        if (!main) {
          missing = true;
        } else {
          const allowed = isFull
            ? true
            : await canUserAccessCollabSession(db, rowAccess, userId, main.name, now, viewerDowngrades);
          if (!allowed) {
            missing = true;
          } else {
            sessionLabel = main.label;
            projectName = main.project_name;
            state = main.state;
            agentType = main.agent_type;
          }
        }
      }
    }

    const defaultName = buildQuickCollabDefaultName({
      serverName,
      serverId: row.target_server_id,
      sessionLabel,
      projectName,
      sessionKey: parentSession ?? row.target_session_key,
      subLabel,
      targetKind: row.target_kind,
    });
    const customAlias = sanitizeQuickCollabAlias(row.custom_alias);
    const orgUnitName = subordinateOrgUnitNames.get(
      `${row.host_server_id}\0${row.host_session_key}\0${row.target_server_id}\0${row.target_session_key}`,
    ) ?? null;
    const deptAlias = orgUnitName ? sanitizeQuickCollabAlias(orgUnitName) : null;
    results.push({
      id: row.id,
      hostServerId: row.host_server_id,
      hostSessionKey: row.host_session_key,
      targetServerId: row.target_server_id,
      targetSessionKey: row.target_session_key,
      targetSessionId: row.target_session_id,
      targetKind: row.target_kind,
      customAlias,
      defaultName,
      effectiveAlias: customAlias || deptAlias || defaultName,
      serverName,
      online,
      sessionLabel,
      projectName,
      subLabel,
      parentSession,
      state,
      agentType,
      missing,
      ...(orgUnitName ? { isSubordinateOrgUnit: true, orgUnitName } : {}),
      sortOrder: row.sort_order,
      createdAt: toNum(row.created_at),
      updatedAt: toNum(row.updated_at),
    });
  }
  return results;
}

function isWakeupBatchId(batchId: string | null | undefined): boolean {
  return Boolean(
    batchId
    && (batchId.startsWith('fanin:') || batchId.startsWith('wakeup:') || batchId.startsWith('host-relay:')),
  );
}

function parseCoveredReplyIds(raw: QuickCollabMessageRow['covered_reply_ids']): string[] | undefined {
  if (raw == null) return undefined;
  const parsed = typeof raw === 'string'
    ? (() => {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          return null;
        }
      })()
    : raw;
  if (!Array.isArray(parsed)) return undefined;
  const ids = parsed
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}

function resolveWakeupCoverage(
  row: QuickCollabMessageRow,
): { coveredReplyMessageIds?: string[]; coveredOutboundCorrelationIds?: string[] } {
  const batchId = row.batch_id;
  if (!batchId) return {};
  if (batchId.startsWith('host-relay:')) {
    const sourceReplyId = batchId.slice('host-relay:'.length).trim();
    return sourceReplyId ? { coveredReplyMessageIds: [sourceReplyId] } : {};
  }
  if (batchId.startsWith('fanin:')) {
    // Only trust exact reply IDs persisted inside the flushFanInBatch transaction
    // alongside the rendered body. Legacy pre-migration rows (NULL) return {} so
    // late/unconfirmed replies remain unseen instead of being mis-marked delivered.
    const persistedReplyIds = parseCoveredReplyIds(row.covered_reply_ids);
    if (!persistedReplyIds || persistedReplyIds.length === 0) return {};
    return {
      coveredReplyMessageIds: persistedReplyIds,
      coveredOutboundCorrelationIds: [row.correlation_id],
    };
  }
  return {};
}

function parseStoredOriginAttachments(raw: QuickCollabOriginAttachment[] | string | null | undefined): QuickCollabOriginAttachment[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const out: QuickCollabOriginAttachment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const seq = typeof obj.seq === 'number' && Number.isInteger(obj.seq) && obj.seq >= 1 ? obj.seq : 0;
    const path = typeof obj.path === 'string' ? obj.path.trim() : '';
    if (!seq || !path || quickCollabUtf8ByteLength(path) > FILE_TRANSFER_PATH_MAX_BYTES) continue;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 255) : undefined;
    const attachmentId = typeof obj.attachmentId === 'string' && obj.attachmentId.trim() ? obj.attachmentId.trim().slice(0, 128) : undefined;
    out.push({
      seq,
      path,
      ...(name ? { name } : {}),
      ...(attachmentId ? { attachmentId } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeOriginAttachmentsInput(
  raw: unknown,
): { ok: true; value: QuickCollabOriginAttachment[] | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, message: 'originAttachments must be an array' };
  if (raw.length === 0) return { ok: true, value: undefined };
  if (raw.length > COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE) {
    return { ok: false, message: `originAttachments exceeds limit (${COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE})` };
  }
  const out: QuickCollabOriginAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, message: 'Invalid originAttachments entry' };
    }
    const obj = item as Record<string, unknown>;
    const seq = obj.seq;
    const rawPath = obj.path;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || seq > 1000) {
      return { ok: false, message: 'Invalid originAttachments seq' };
    }
    if (typeof rawPath !== 'string' || !rawPath.trim() || quickCollabUtf8ByteLength(rawPath.trim()) > FILE_TRANSFER_PATH_MAX_BYTES) {
      return { ok: false, message: 'Invalid originAttachments path' };
    }
    const path = rawPath.trim();
    if (/[\u0000-\u001f\u007f]/.test(path)) {
      return { ok: false, message: 'Invalid control character in originAttachments path' };
    }
    let name: string | undefined;
    if (obj.name !== undefined && obj.name !== null) {
      if (typeof obj.name !== 'string' || obj.name.length > 255 || /[\u0000-\u001f\u007f]/.test(obj.name)) {
        return { ok: false, message: 'Invalid originAttachments name' };
      }
      if (obj.name.trim()) name = obj.name.trim();
    }
    let attachmentId: string | undefined;
    if (obj.attachmentId !== undefined && obj.attachmentId !== null) {
      if (typeof obj.attachmentId !== 'string' || obj.attachmentId.length > 128 || /[\u0000-\u001f\u007f/\\]/.test(obj.attachmentId)) {
        return { ok: false, message: 'Invalid originAttachments attachmentId' };
      }
      if (obj.attachmentId.trim()) attachmentId = obj.attachmentId.trim();
    }
    out.push({
      seq,
      path,
      ...(name ? { name } : {}),
      ...(attachmentId ? { attachmentId } : {}),
    });
  }
  return { ok: true, value: out };
}

function normalizeBodyByServerMap(
  raw: unknown,
): { ok: true; map: Map<string, string> | null } | { ok: false; status: 400 | 413; error: string; message: string } {
  if (raw === undefined || raw === null) return { ok: true, map: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'bodyByServer must be an object' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND) {
    return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED, message: 'Too many bodyByServer entries' };
  }
  const map = new Map<string, string>();
  for (const [k, v] of entries) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const serverId = k.trim();
    if (!serverId || serverId.length > QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS) {
      return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid serverId in bodyByServer' };
    }
    if (typeof v !== 'string') {
      return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'bodyByServer values must be strings' };
    }
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (quickCollabUtf8ByteLength(trimmed) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: QUICK_COLLAB_ERRORS.BODY_TOO_LARGE, message: 'Per-server message body exceeds limit' };
    }
    map.set(serverId, trimmed);
  }
  return { ok: true, map: map.size > 0 ? map : null };
}

function buildDeliverPayloadFromRow(
  row: QuickCollabMessageRow,
  extras?: {
    hostServerId?: string;
    hostSessionKey?: string;
    hostLabel?: string;
    roster?: QuickCollabRosterMember[];
    hostContext?: QuickCollabHostContextItem[];
    recentContext?: QuickCollabRecentContextItem[];
    isAll?: boolean;
    isCouncil?: boolean;
    coveredReplyMessageIds?: string[];
    coveredOutboundCorrelationIds?: string[];
  },
): QuickCollabDeliverPayload {
  const turnSeq = row.turn_seq !== undefined && row.turn_seq !== null ? toNum(row.turn_seq) : undefined;
  const isWakeup = isWakeupBatchId(row.batch_id);
  const originAttachments = parseStoredOriginAttachments(row.origin_attachments);
  return {
    messageId: row.id,
    correlationId: row.correlation_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ...(row.batch_id ? { batchId: row.batch_id } : {}),
    ...(row.wake_host_on_reply ? { wakeHostOnReply: true } : {}),
    ...(extras?.isAll ? { isAll: true } : {}),
    ...(extras?.isCouncil ? { isCouncil: true } : {}),
    ...(isWakeup ? { isWakeup: true } : {}),
    ...(turnSeq && turnSeq >= 1 ? { turnSeq } : {}),
    originServerId: row.origin_server_id,
    originServerName: row.origin_server_name || row.origin_server_id,
    originSessionKey: row.origin_session_key,
    originAlias: row.origin_alias || row.origin_session_key,
    ...(extras?.hostServerId ? { hostServerId: extras.hostServerId } : {}),
    ...(extras?.hostSessionKey ? { hostSessionKey: extras.hostSessionKey } : {}),
    ...(extras?.hostLabel ? { hostLabel: extras.hostLabel } : {}),
    targetServerId: row.target_server_id,
    targetSessionKey: row.target_session_key,
    targetKind: row.target_kind,
    targetAlias: row.target_alias,
    body: row.body,
    ...(originAttachments ? { originAttachments } : {}),
    ...(extras?.roster && extras.roster.length > 0 ? { roster: extras.roster } : {}),
    ...(extras?.hostContext && extras.hostContext.length > 0 ? { hostContext: extras.hostContext } : {}),
    ...(extras?.recentContext && extras.recentContext.length > 0 ? { recentContext: extras.recentContext } : {}),
    ...(extras?.coveredReplyMessageIds && extras.coveredReplyMessageIds.length > 0
      ? { coveredReplyMessageIds: extras.coveredReplyMessageIds }
      : {}),
    ...(extras?.coveredOutboundCorrelationIds && extras.coveredOutboundCorrelationIds.length > 0
      ? { coveredOutboundCorrelationIds: extras.coveredOutboundCorrelationIds }
      : {}),
    hopCount: 1,
    expiresAt: toNum(row.expires_at),
    createdAt: toNum(row.created_at),
  };
}

function buildMirrorReplyPayloadFromRow(
  row: QuickCollabMessageRow,
  fromServerName: string,
  extras?: { wokeTargets?: string[]; threadClosed?: boolean },
): QuickCollabMirrorReplyPayload {
  const turnSeq = row.turn_seq !== undefined && row.turn_seq !== null ? toNum(row.turn_seq) : undefined;
  return {
    messageId: row.id,
    correlationId: row.correlation_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ...(row.batch_id ? { batchId: row.batch_id } : {}),
    ...(turnSeq && turnSeq >= 1 ? { turnSeq } : {}),
    originServerId: row.origin_server_id,
    originSessionKey: row.origin_session_key,
    fromServerId: row.target_server_id,
    fromServerName: fromServerName || row.target_server_id,
    fromSessionKey: row.target_session_key,
    fromKind: row.target_kind,
    fromAlias: row.target_alias,
    replyText: row.reply_text ?? '',
    ...(extras?.wokeTargets && extras.wokeTargets.length > 0 ? { wokeTargets: extras.wokeTargets } : {}),
    ...(extras?.threadClosed ? { threadClosed: true } : {}),
    hopCount: 1,
    createdAt: toNum(row.mirrored_at ?? row.updated_at),
  };
}

async function loadThreadContext(
  db: Database,
  row: QuickCollabMessageRow,
  now: number,
  options?: { targetServerName?: string | null; isCouncil?: boolean },
): Promise<{
  thread: QuickCollabThreadRow | null;
  hostLabel: string;
  roster: QuickCollabRosterMember[];
  recentContext: QuickCollabRecentContextItem[];
}> {
  if (!row.thread_id) {
    return { thread: null, hostLabel: row.origin_alias || row.origin_session_key, roster: [], recentContext: [] };
  }
  const thread = await db.queryOne<QuickCollabThreadRow>(
    `SELECT * FROM quick_collab_threads WHERE thread_id = $1 LIMIT 1`,
    [row.thread_id],
  );
  if (!thread) {
    return { thread: null, hostLabel: row.origin_alias || row.origin_session_key, roster: [], recentContext: [] };
  }
  const hostAuth = await authorizeQuickCollabSession(
    db,
    thread.user_id,
    thread.host_server_id,
    thread.host_session_key,
    now,
    { allowMissingHost: true },
  );
  const hostLabel = hostAuth.ok ? hostAuth.info.defaultName : thread.host_session_key;
  const hostServerName = hostAuth.ok ? hostAuth.info.access.server.name : thread.host_server_id;
  const isCouncilCtx = options?.isCouncil === true || await isCouncilMessageRow(db, row);
  const roster: QuickCollabRosterMember[] = [
    {
      serverId: thread.host_server_id,
      serverName: hostServerName,
      sessionKey: thread.host_session_key,
      kind: isQuickCollabSubSessionKey(thread.host_session_key)
        ? QUICK_COLLAB_TARGET_KINDS.SUB
        : QUICK_COLLAB_TARGET_KINDS.MAIN,
      alias: hostLabel,
      isHost: true,
    },
  ];
  if (isCouncilCtx) {
    const liveCouncil = await loadLiveCouncilTargetsForHost(db, thread.host_server_id, thread.host_session_key);
    for (const member of liveCouncil) {
      roster.push({
        serverId: member.serverId,
        serverName: hostServerName,
        sessionKey: member.sessionKey,
        kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        alias: member.alias,
        online: true,
      });
    }
  } else {
    const agentRows = await db.query<QuickCollabAgentRow>(
      `SELECT *
         FROM quick_collab_agents
        WHERE user_id = $1
          AND host_server_id = $2
          AND host_session_key = $3
        ORDER BY sort_order ASC, created_at ASC`,
      [thread.user_id, thread.host_server_id, thread.host_session_key],
    );
    const nonAdvisorRows = await filterOutHostAdvisorRows(db, thread.host_server_id, thread.host_session_key, agentRows);
    const enriched = await enrichQuickCollabAgents(db, thread.user_id, nonAdvisorRows, now);
    for (const a of enriched) {
      if (a.missing) continue;
      roster.push({
        serverId: a.targetServerId,
        serverName: a.serverName,
        sessionKey: a.targetSessionKey,
        kind: a.targetKind,
        alias: a.effectiveAlias,
        online: a.online,
      });
    }
  }
  if (!roster.some((m) => m.serverId === row.target_server_id && m.sessionKey === row.target_session_key)) {
    roster.push({
      serverId: row.target_server_id,
      serverName: options?.targetServerName
        ?? (row.target_server_id === thread.host_server_id ? hostServerName : row.target_server_id),
      sessionKey: row.target_session_key,
      kind: row.target_kind,
      alias: row.target_alias || row.target_session_key,
      online: true,
    });
  }

  // Fetch a bounded window larger than RECENT_CONTEXT_LIMIT so same-domain
  // messages remain visible even if the thread also carries other-domain turns.
  const fetchLimit = Math.max(QUICK_COLLAB_LIMITS.RECENT_CONTEXT_LIMIT * 4, 40);
  const recentRows = await db.query<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE thread_id = $1
        AND id <> $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [thread.thread_id, row.id, fetchLimit],
  );
  // Exclude same-correlation sibling rows (prevents @all duplicates & live vote ballot leaks).
  const candidateRows = recentRows.filter(
    (r) => !(row.correlation_id && r.correlation_id === row.correlation_id),
  );
  const referencedVoteIds = new Set<string>();
  const rowVoteIdMap = new Map<string, string>();
  for (const r of candidateRows) {
    const vid = extractQuickCollabVoteIdFromPrompt(r.origin_body ?? r.body)
      ?? (r.correlation_id?.startsWith('vote:qcv_') ? r.correlation_id.slice('vote:'.length) : null);
    if (vid) {
      referencedVoteIds.add(vid);
      rowVoteIdMap.set(r.id, vid);
    }
  }
  const openVoteIds = new Set<string>();
  const councilVoteIds = new Set<string>();
  if (referencedVoteIds.size > 0) {
    const statusRows = await db.query<{ id: string; status: string; review_kind?: string | null }>(
      `SELECT id, status, review_kind FROM quick_collab_votes WHERE id = ANY($1::text[])`,
      [[...referencedVoteIds]],
    );
    for (const sr of statusRows) {
      if (sr.status === QUICK_COLLAB_VOTE_STATUS.OPEN) openVoteIds.add(sr.id);
      if (sr.review_kind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL) councilVoteIds.add(sr.id);
    }
  }
  const openVoteCorrIds = new Set<string>();
  for (const r of candidateRows) {
    const vid = rowVoteIdMap.get(r.id);
    if (vid && openVoteIds.has(vid) && r.correlation_id) openVoteCorrIds.add(r.correlation_id);
  }
  const recentContext: QuickCollabRecentContextItem[] = [];
  for (let i = candidateRows.length - 1; i >= 0; i -= 1) {
    const r = candidateRows[i]!;
    // Strictly isolate recentContext between Advisory Council and Quick-Collab
    // domains even when both reuse the same active threadId.
    if (isCouncilContextRow(r, councilVoteIds) !== isCouncilCtx) continue;
    const vid = rowVoteIdMap.get(r.id);
    if ((vid && openVoteIds.has(vid)) || (r.correlation_id && openVoteCorrIds.has(r.correlation_id))) continue;
    if (r.reply_text && r.reply_text.trim()) {
      recentContext.push({
        senderAlias: r.target_alias || r.target_session_key,
        text: r.reply_text,
        ts: toNum(r.mirrored_at ?? r.updated_at),
        kind: 'reply',
      });
    } else {
      const hostBody = r.origin_body ?? r.body;
      if (hostBody && hostBody.trim()) {
        recentContext.push({
          senderAlias: r.origin_alias || r.origin_session_key,
          text: hostBody,
          ts: toNum(r.created_at),
          kind: 'outbound',
        });
      }
    }
  }
  const dedupedRecent = dedupeConsecutiveRecentContextItems(recentContext);
  return { thread, hostLabel, roster, recentContext: dedupedRecent.slice(-QUICK_COLLAB_LIMITS.RECENT_CONTEXT_LIMIT) };
}

export async function deliverQuickCollabMessageOnPod(
  db: Database,
  messageId: string,
  targetServerId: string,
  now = runtimeDeps.now(),
  options?: { isAll?: boolean; isCouncil?: boolean },
): Promise<boolean> {
  const bridge = runtimeDeps.getBridge(targetServerId);
  if (!bridge.isDaemonConnected()) return false;
  const row = await db.queryOne<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE id = $1
        AND target_server_id = $2
        AND status = $3
        AND expires_at > $4
      LIMIT 1`,
    [messageId, targetServerId, QUICK_COLLAB_MESSAGE_STATUS.PENDING, now],
  );
  if (!row) return false;
  if (row.claim_token && row.claim_expires_at != null && toNum(row.claim_expires_at) > now) {
    return false;
  }
  // Re-validate session-level authorization at delivery time so revoked shares
  // never receive queued or cross-pod forwarded messages.
  const targetAuth = await authorizeQuickCollabSession(
    db,
    row.user_id,
    row.target_server_id,
    row.target_session_key,
    now,
    { allowMissingHost: isWakeupBatchId(row.batch_id) },
  );
  if (!targetAuth.ok) {
    await db.execute(
      `UPDATE quick_collab_messages
          SET status = $1, updated_at = $2
        WHERE id = $3
          AND status = $4`,
      [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, row.id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
    );
    return false;
  }
  const isCouncilDelivery = options?.isCouncil === true || await isCouncilMessageRow(db, row);
  const threadCtx = await loadThreadContext(db, row, now, {
    targetServerName: targetAuth.info.access.server.name,
    isCouncil: isCouncilDelivery,
  });
  if (threadCtx.thread && threadCtx.thread.status === QUICK_COLLAB_THREAD_STATUS.CLOSED) {
    await db.execute(
      `UPDATE quick_collab_messages
          SET status = $1, updated_at = $2
        WHERE id = $3
          AND status = $4`,
      [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, row.id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
    );
    return false;
  }
  const isSelfHostWakeup = isWakeupBatchId(row.batch_id)
    && row.origin_server_id === row.target_server_id
    && row.origin_session_key === row.target_session_key;
  const coverage = isSelfHostWakeup ? resolveWakeupCoverage(row) : {};
  const hostContext = !isSelfHostWakeup ? parseStoredHostContextJson(row.host_context_json) : undefined;
  const frame: QuickCollabDeliverFrame = {
    type: QUICK_COLLAB_WS_MSG.DELIVER,
    message: buildDeliverPayloadFromRow(row, {
      ...(threadCtx.thread ? {
        hostServerId: threadCtx.thread.host_server_id,
        hostSessionKey: threadCtx.thread.host_session_key,
        hostLabel: threadCtx.hostLabel,
      } : {}),
      roster: threadCtx.roster,
      ...(hostContext ? { hostContext } : {}),
      recentContext: threadCtx.recentContext,
      isAll: isCouncilDelivery ? false : options?.isAll,
      isCouncil: isCouncilDelivery || undefined,
      ...coverage,
    }),
  };
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

async function deliverQuickCollabMirrorReplyOnPod(
  db: Database,
  messageId: string,
  originServerId: string,
  now = runtimeDeps.now(),
  extras?: { wokeTargets?: string[]; threadClosed?: boolean },
): Promise<boolean> {
  const bridge = runtimeDeps.getBridge(originServerId);
  if (!bridge.isDaemonConnected()) return false;
  const row = await db.queryOne<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE id = $1
        AND origin_server_id = $2
        AND status = $3
        AND origin_reply_acked_at IS NULL
      LIMIT 1`,
    [messageId, originServerId, QUICK_COLLAB_MESSAGE_STATUS.MIRRORED],
  );
  if (!row || !row.reply_text) return false;
  const originAuth = await authorizeQuickCollabSession(
    db,
    row.user_id,
    row.origin_server_id,
    row.origin_session_key,
    now,
    { allowMissingHost: true },
  );
  if (!originAuth.ok) {
    await db.execute(
      `UPDATE quick_collab_messages
          SET origin_reply_acked_at = $1, updated_at = $1
        WHERE id = $2
          AND origin_reply_acked_at IS NULL`,
      [now, row.id],
    );
    return false;
  }
  const fromServer = await db.queryOne<{ name: string }>(
    'SELECT name FROM servers WHERE id = $1 LIMIT 1',
    [row.target_server_id],
  );
  let threadClosed = extras?.threadClosed;
  if (threadClosed === undefined && row.thread_id) {
    const thr = await db.queryOne<{ status: string }>(
      'SELECT status FROM quick_collab_threads WHERE thread_id = $1 LIMIT 1',
      [row.thread_id],
    );
    threadClosed = thr?.status === QUICK_COLLAB_THREAD_STATUS.CLOSED;
  }
  const frame: QuickCollabMirrorReplyFrame = {
    type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
    payload: buildMirrorReplyPayloadFromRow(row, fromServer?.name ?? row.target_server_id, {
      ...(extras?.wokeTargets ? { wokeTargets: extras.wokeTargets } : {}),
      ...(threadClosed ? { threadClosed: true } : {}),
    }),
  };
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

async function deliverQuickCollabOutboundOnPod(
  db: Database,
  correlationId: string,
  originServerId: string,
): Promise<boolean> {
  const bridge = runtimeDeps.getBridge(originServerId);
  if (!bridge.isDaemonConnected()) return false;
  const rows = await db.query<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE correlation_id = $1
        AND origin_server_id = $2
      ORDER BY created_at ASC`,
    [correlationId, originServerId],
  );
  if (rows.length === 0) return false;
  const first = rows[0]!;
  const hostBody = first.origin_body ?? first.body;
  const hostDisplayText = first.origin_display_text && first.origin_display_text.trim()
    ? first.origin_display_text
    : `${rows.map((r) => buildQuickCollabComposerReference(r.target_server_id, r.target_session_key, r.target_alias)).join(' ')} ${hostBody}`.trim();
  const originAttachments = parseStoredOriginAttachments(first.origin_attachments);
  const frame: QuickCollabOutboundFrame = {
    type: QUICK_COLLAB_WS_MSG.OUTBOUND,
    payload: {
      correlationId,
      ...(first.thread_id ? { threadId: first.thread_id } : {}),
      ...(first.batch_id ? { batchId: first.batch_id } : {}),
      ...(first.wake_host_on_reply ? { wakeHostOnReply: true } : {}),
      originServerId: first.origin_server_id,
      originSessionKey: first.origin_session_key,
      displayText: hostDisplayText,
      body: hostBody,
      ...(originAttachments ? { originAttachments } : {}),
      targets: rows.map((r) => ({
        messageId: r.id,
        serverId: r.target_server_id,
        sessionKey: r.target_session_key,
        kind: r.target_kind,
        alias: r.target_alias,
        status: r.status === QUICK_COLLAB_MESSAGE_STATUS.PENDING
          ? QUICK_COLLAB_SEND_STATUS.QUEUED
          : QUICK_COLLAB_SEND_STATUS.DELIVERED,
      })),
      createdAt: toNum(first.created_at),
    },
  };
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

export async function ensureActiveQuickCollabThread(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
  requestedThreadId: string | undefined,
  now: number,
): Promise<
  | { ok: true; thread: QuickCollabThreadRow }
  | { ok: false; status: 404 | 409; error: string; message: string }
> {
  if (requestedThreadId) {
    const existing = await db.queryOne<QuickCollabThreadRow>(
      `SELECT *
         FROM quick_collab_threads
        WHERE thread_id = $1
          AND user_id = $2
          AND host_server_id = $3
          AND host_session_key = $4
        LIMIT 1`,
      [requestedThreadId, userId, hostServerId, hostSessionKey],
    );
    if (!existing) {
      return {
        ok: false,
        status: 404,
        error: QUICK_COLLAB_ERRORS.THREAD_NOT_FOUND,
        message: 'Quick-collab thread not found',
      };
    }
    if (existing.status === QUICK_COLLAB_THREAD_STATUS.CLOSED) {
      return {
        ok: false,
        status: 409,
        error: QUICK_COLLAB_ERRORS.THREAD_CLOSED,
        message: 'Quick-collab thread is already closed',
      };
    }
    return { ok: true, thread: existing };
  }
  const threadId = `qct_${randomUUID()}`;
  const inserted = await db.queryOne<QuickCollabThreadRow>(
    `INSERT INTO quick_collab_threads (
       thread_id, user_id, host_server_id, host_session_key, status, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [threadId, userId, hostServerId, hostSessionKey, QUICK_COLLAB_THREAD_STATUS.ACTIVE, now],
  );
  return { ok: true, thread: inserted! };
}

interface WakeupRowInput {
  userId: string;
  correlationId: string;
  threadId: string;
  batchId: string;
  turnSeq: number;
  originServerId: string;
  originServerName: string;
  originSessionKey: string;
  originAlias: string;
  targetServerId: string;
  targetSessionKey: string;
  targetKind: QuickCollabTargetKind;
  targetAlias: string;
  body: string;
  now: number;
}

async function insertWakeupRowInTx(
  tx: Database,
  input: WakeupRowInput,
  options?: { threadAlreadyLockedActive?: boolean },
): Promise<{ inserted: boolean; messageId: string; threadClosed?: boolean }> {
  if (!options?.threadAlreadyLockedActive) {
    const thread = await tx.queryOne<{ status: string }>(
      `SELECT status
         FROM quick_collab_threads
        WHERE thread_id = $1
        FOR UPDATE`,
      [input.threadId],
    );
    if (!thread || thread.status !== QUICK_COLLAB_THREAD_STATUS.ACTIVE) {
      return { inserted: false, messageId: '', threadClosed: true };
    }
  }
  const dedup = await tx.queryOne<{ id: string }>(
    `SELECT id
       FROM quick_collab_messages
      WHERE thread_id = $1
        AND batch_id = $2
        AND target_server_id = $3
        AND target_session_key = $4
      LIMIT 1`,
    [input.threadId, input.batchId, input.targetServerId, input.targetSessionKey],
  );
  if (dedup) {
    return { inserted: false, messageId: dedup.id };
  }
  const messageId = `qcm_${randomUUID()}`;
  const expiresAt = input.now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS;
  const insertedRow = await tx.queryOne<QuickCollabMessageRow>(
    `INSERT INTO quick_collab_messages (
       id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq, user_id,
       origin_server_id, origin_server_name, origin_session_key, origin_alias,
       target_server_id, target_session_key, target_kind, target_alias,
       body, status, hop_count, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 1, $17, $18, $18)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [
      messageId,
      input.correlationId,
      input.threadId,
      input.batchId,
      input.turnSeq,
      input.userId,
      input.originServerId,
      input.originServerName,
      input.originSessionKey,
      input.originAlias,
      input.targetServerId,
      input.targetSessionKey,
      input.targetKind,
      input.targetAlias,
      clampUtf8Chars(input.body, QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS),
      QUICK_COLLAB_MESSAGE_STATUS.PENDING,
      expiresAt,
      input.now,
    ],
  );
  if (!insertedRow) {
    return { inserted: false, messageId: '' };
  }
  return { inserted: true, messageId: insertedRow.id };
}

async function notifyDispatchedWakeupRow(
  db: Database,
  input: { messageId: string; targetServerId: string; correlationId: string; threadId: string; now: number },
): Promise<void> {
  const localSent = await deliverQuickCollabMessageOnPod(db, input.messageId, input.targetServerId, input.now);
  if (!localSent) {
    const targetServer = await db.queryOne<CollabServerRecord>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE id = $1
        LIMIT 1`,
      [input.targetServerId],
    );
    if (targetServer && await resolveServerOnline(targetServer, input.now)) {
      await runtimeDeps.publishNotify(db, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
        messageId: input.messageId,
        serverId: input.targetServerId,
        correlationId: input.correlationId,
        threadId: input.threadId,
      }).catch(() => false);
    }
  }
}

export function formatQuickCollabFanInBody(
  rows: ReadonlyArray<Pick<QuickCollabMessageRow, 'target_alias' | 'reply_text'>>,
  reason: 'complete' | 'timeout',
  originalMessage?: string | null,
): { body: string; singleOriginAlias?: string } {
  const maxTotal = QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS;
  const clampExact = (text: string, maxChars: number): string => {
    if (maxChars <= 0) return '';
    const cps = [...text];
    if (cps.length <= maxChars) return text;
    return maxChars === 1 ? '…' : `${cps.slice(0, maxChars - 1).join('')}…`;
  };
  const replied = rows.filter((r) => r.reply_text && r.reply_text.trim().length > 0);
  const pending = rows.filter((r) => !r.reply_text || r.reply_text.trim().length === 0);
  const trimmedOrig = (originalMessage ?? '').trim();

  // Single-target batch: preserve speaker attribution in originAlias.
  // When originalMessage is omitted, preserve full MAX_REPLY_CHARS reply body for backwards compatibility.
  if (rows.length === 1 && replied.length === 1) {
    const only = replied[0]!;
    const replyText = only.reply_text!.trim();
    if (!trimmedOrig) {
      return {
        body: clampExact(replyText, maxTotal),
        singleOriginAlias: only.target_alias,
      };
    }
    const origPrefix = `Original message to @${only.target_alias}: `;
    const replyPrefix = `\nReply from @${only.target_alias}: `;
    const fixedLen = [...origPrefix].length + [...replyPrefix].length;
    const avail = Math.max(0, maxTotal - fixedLen);
    const origLen = [...trimmedOrig].length;
    const replyLen = [...replyText].length;
    let origAlloc = origLen;
    let replyAlloc = replyLen;
    if (origLen + replyLen > avail) {
      // Reserve at least 70% of remaining budget for the reply (or all of it if shorter),
      // giving unused slack back to the original prompt.
      const minReplyShare = Math.min(replyLen, Math.ceil(avail * 0.7));
      const maxOrigShare = Math.max(0, avail - minReplyShare);
      origAlloc = Math.min(origLen, maxOrigShare);
      replyAlloc = Math.min(replyLen, avail - origAlloc);
    }
    const combined = `${origPrefix}${clampExact(trimmedOrig, origAlloc)}${replyPrefix}${clampExact(replyText, replyAlloc)}`;
    return {
      body: [...combined].length > maxTotal ? clampExact(combined, maxTotal) : combined,
      singleOriginAlias: only.target_alias,
    };
  }

  const targetList = rows.map((r) => `@${r.target_alias}`).join(', ');
  const origPrefix = trimmedOrig ? `Original message to ${targetList}: ` : '';
  const header = `${trimmedOrig ? '\n' : ''}${
    reason === 'timeout'
      ? `Fan-in summary (${replied.length}/${rows.length} replied before timeout):`
      : `Fan-in summary (all ${replied.length} replied):`
  }`;
  const rawFooter = pending.length > 0
    ? `\n- Pending/no reply: ${pending.map((r) => `@${r.target_alias}`).join(', ')}`
    : '';
  const prefixes = replied.map((r) => `\n- @${r.target_alias}: `);
  const origPrefixLen = [...origPrefix].length;
  const headerLen = [...header].length;
  const prefixTotalLen = prefixes.reduce((sum, p) => sum + [...p].length, 0);
  const rawFooterLen = [...rawFooter].length;
  // Reserve full header, original prefix, and all replied member prefixes first so no replied member is dropped.
  const maxFooterLen = Math.max(0, maxTotal - origPrefixLen - headerLen - prefixTotalLen - replied.length);
  const footer = rawFooterLen > maxFooterLen ? clampExact(rawFooter, maxFooterLen) : rawFooter;
  const fixedLen = origPrefixLen + headerLen + prefixTotalLen + [...footer].length;

  const trimmedReplies = replied.map((r) => r.reply_text!.trim());
  const replyLens = trimmedReplies.map((t) => [...t].length);
  const totalAvail = Math.max(0, maxTotal - fixedLen);
  const origLen = [...trimmedOrig].length;
  const totalReplyLen = replyLens.reduce((sum, l) => sum + l, 0);
  let origAlloc = 0;
  let remaining = totalAvail;
  if (trimmedOrig) {
    if (origLen + totalReplyLen <= totalAvail) {
      origAlloc = origLen;
    } else {
      const capWhileCompeting = Math.min(1_000, Math.floor(totalAvail * 0.25));
      origAlloc = Math.min(origLen, Math.max(0, Math.min(capWhileCompeting, totalAvail - replied.length)));
    }
    remaining = Math.max(0, totalAvail - origAlloc);
  }

  const allocations = new Array<number>(replied.length).fill(0);
  // Water-fill remaining budget across replied members (short replies keep full text; long ones share equally).
  const order = replyLens.map((len, idx) => ({ len, idx })).sort((a, b) => a.len - b.len);
  for (let i = 0; i < order.length; i += 1) {
    const slotsLeft = order.length - i;
    const share = Math.floor(remaining / slotsLeft);
    const { len, idx } = order[i]!;
    const take = Math.min(len, share);
    allocations[idx] = take;
    remaining -= take;
  }
  // If replies left unused space and the original message was clipped, give the leftover back.
  if (trimmedOrig && remaining > 0 && origAlloc < origLen) {
    const extra = Math.min(origLen - origAlloc, remaining);
    origAlloc += extra;
  }

  const lines: string[] = [];
  if (trimmedOrig) {
    lines.push(`${origPrefix}${clampExact(trimmedOrig, origAlloc)}`);
  }
  lines.push(header);
  for (let i = 0; i < replied.length; i += 1) {
    lines.push(`${prefixes[i]!}${clampExact(trimmedReplies[i]!, allocations[i]!)}`);
  }
  const combined = `${lines.join('')}${footer}`;
  return {
    body: [...combined].length > maxTotal ? clampExact(combined, maxTotal) : combined,
  };
}

async function flushFanInBatch(
  db: Database,
  batchId: string,
  reason: 'complete' | 'timeout',
): Promise<boolean> {
  if (!batchId || flushedFanInBatches.has(batchId)) return false;
  cancelFanInTimer(batchId);
  const now = runtimeDeps.now();

  const claimed = await db.transaction(async (tx) => {
    const seed = await tx.queryOne<{ thread_id: string | null }>(
      `SELECT thread_id
         FROM quick_collab_messages
        WHERE batch_id = $1
          AND wake_host_on_reply = TRUE
        LIMIT 1`,
      [batchId],
    );
    if (!seed?.thread_id) return null;

    const thread = await tx.queryOne<QuickCollabThreadRow>(
      `SELECT *
         FROM quick_collab_threads
        WHERE thread_id = $1
        FOR UPDATE`,
      [seed.thread_id],
    );
    if (!thread || thread.status !== QUICK_COLLAB_THREAD_STATUS.ACTIVE) {
      await tx.execute(
        `UPDATE quick_collab_messages
            SET fan_in_flushed_at = COALESCE(fan_in_flushed_at, $1),
                updated_at = $1
          WHERE batch_id = $2
            AND wake_host_on_reply = TRUE
            AND fan_in_flushed_at IS NULL`,
        [now, batchId],
      );
      return { skipReason: 'closed' as const };
    }

    const rows = await tx.query<QuickCollabMessageRow>(
      `SELECT *
         FROM quick_collab_messages
        WHERE batch_id = $1
          AND wake_host_on_reply = TRUE
        ORDER BY created_at ASC, id ASC`,
      [batchId],
    );
    if (rows.length === 0) return null;
    if (rows.some((r) => r.fan_in_flushed_at != null)) {
      return { skipReason: 'already_flushed' as const };
    }

    const replied = rows.filter((r) => r.reply_text && r.reply_text.trim().length > 0);
    const pending = rows.filter((r) => !r.reply_text || r.reply_text.trim().length === 0);
    if (reason === 'complete' && pending.length > 0) {
      return null;
    }

    const claimedRows = await tx.query<{ id: string }>(
      `UPDATE quick_collab_messages
          SET fan_in_flushed_at = $1,
              updated_at = $1
        WHERE batch_id = $2
          AND wake_host_on_reply = TRUE
          AND fan_in_flushed_at IS NULL
        RETURNING id`,
      [now, batchId],
    );
    if (claimedRows.length === 0) {
      return { skipReason: 'already_flushed' as const };
    }
    if (replied.length === 0) {
      return { skipReason: 'no_replies' as const };
    }

    const first = rows[0]!;
    const maxTurn = rows.reduce((m, r) => Math.max(m, toNum(r.turn_seq) || 1), 1);
    const formatted = formatQuickCollabFanInBody(rows, reason, first.origin_body ?? first.body);
    const coveredReplyIds = [...new Set(replied.map((r) => r.id).filter(Boolean))];

    const messageId = `qcm_${randomUUID()}`;
    const expiresAt = now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS;
    const insertedWakeup = await tx.queryOne<QuickCollabMessageRow>(
      `INSERT INTO quick_collab_messages (
         id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq, user_id,
         origin_server_id, origin_server_name, origin_session_key, origin_alias,
         target_server_id, target_session_key, target_kind, target_alias,
         body, covered_reply_ids, status, hop_count, expires_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, 1, $18, $19, $19)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        messageId,
        first.correlation_id,
        thread.thread_id,
        `fanin:${batchId}`,
        maxTurn + 1,
        thread.user_id,
        thread.host_server_id,
        first.origin_server_name || thread.host_server_id,
        thread.host_session_key,
        formatted.singleOriginAlias ?? 'group-fan-in',
        thread.host_server_id,
        thread.host_session_key,
        isQuickCollabSubSessionKey(thread.host_session_key)
          ? QUICK_COLLAB_TARGET_KINDS.SUB
          : QUICK_COLLAB_TARGET_KINDS.MAIN,
        first.origin_alias || thread.host_session_key,
        formatted.body,
        JSON.stringify(coveredReplyIds),
        QUICK_COLLAB_MESSAGE_STATUS.PENDING,
        expiresAt,
        now,
      ],
    );
    if (!insertedWakeup) {
      return { skipReason: 'already_flushed' as const };
    }
    return {
      skipReason: null,
      messageId: insertedWakeup.id,
      correlationId: first.correlation_id,
      threadId: thread.thread_id,
      targetServerId: thread.host_server_id,
    };
  });

  if (!claimed) return false;
  if (claimed.skipReason) {
    rememberFlushedBatch(batchId);
    return false;
  }
  rememberFlushedBatch(batchId);

  const localSent = await deliverQuickCollabMessageOnPod(db, claimed.messageId, claimed.targetServerId, now);
  if (!localSent) {
    const targetServer = await db.queryOne<CollabServerRecord>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE id = $1
        LIMIT 1`,
      [claimed.targetServerId],
    );
    if (targetServer && await resolveServerOnline(targetServer, now)) {
      await runtimeDeps.publishNotify(db, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
        messageId: claimed.messageId,
        serverId: claimed.targetServerId,
        correlationId: claimed.correlationId,
        threadId: claimed.threadId,
      }).catch(() => false);
    }
  }
  return true;
}

function armFanInTimer(
  db: Database,
  input: {
    batchId: string;
    threadId: string;
    userId: string;
    originServerId: string;
    originSessionKey: string;
  },
): void {
  if (!input.batchId || pendingFanInTimers.has(input.batchId) || flushedFanInBatches.has(input.batchId)) {
    return;
  }
  const timer = setTimeout(() => {
    pendingFanInTimers.delete(input.batchId);
    void flushFanInBatch(db, input.batchId, 'timeout').catch((err) => {
      logger.warn({ err, batchId: input.batchId }, 'Quick-collab fan-in timeout flush failed');
    });
  }, QUICK_COLLAB_LIMITS.FAN_IN_TIMEOUT_MS);
  timer.unref?.();
  pendingFanInTimers.set(input.batchId, {
    timer,
    threadId: input.threadId,
    userId: input.userId,
    originServerId: input.originServerId,
    originSessionKey: input.originSessionKey,
  });
}

function emitThreadClosedLocal(frame: QuickCollabThreadClosedFrame): void {
  cancelFanInTimersForThread(frame.threadId);
  const bridge = runtimeDeps.getBridge(frame.hostServerId);
  bridge.tryBroadcastToBrowsers(frame as unknown as Record<string, unknown>);
  bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

async function closeQuickCollabThread(
  db: Database,
  input: {
    threadId: string;
    userId: string;
    hostServerId?: string;
    hostSessionKey?: string;
    closedBy: string;
    closedReason?: string | null;
    now: number;
  },
): Promise<QuickCollabThreadRow | null> {
  const row = await db.transaction(async (tx) => {
    const existing = input.hostServerId && input.hostSessionKey
      ? await tx.queryOne<QuickCollabThreadRow>(
          `SELECT *
             FROM quick_collab_threads
            WHERE thread_id = $1
              AND user_id = $2
              AND host_server_id = $3
              AND host_session_key = $4
            FOR UPDATE`,
          [input.threadId, input.userId, input.hostServerId, input.hostSessionKey],
        )
      : await tx.queryOne<QuickCollabThreadRow>(
          `SELECT *
             FROM quick_collab_threads
            WHERE thread_id = $1
              AND user_id = $2
            FOR UPDATE`,
          [input.threadId, input.userId],
        );
    if (!existing) return null;
    const updated = existing.status === QUICK_COLLAB_THREAD_STATUS.CLOSED
      ? existing
      : await tx.queryOne<QuickCollabThreadRow>(
          `UPDATE quick_collab_threads
              SET status = $1,
                  closed_by = COALESCE(closed_by, $2),
                  closed_reason = COALESCE(closed_reason, $3),
                  closed_at = COALESCE(closed_at, $4)
            WHERE thread_id = $5
              AND user_id = $6
            RETURNING *`,
          [
            QUICK_COLLAB_THREAD_STATUS.CLOSED,
            input.closedBy,
            input.closedReason ?? null,
            input.now,
            input.threadId,
            input.userId,
          ],
        );
    // Cancel pending fan-in batches and expire all unsent pending deliveries/wakeups atomically.
    await tx.execute(
      `UPDATE quick_collab_messages
          SET fan_in_flushed_at = COALESCE(fan_in_flushed_at, $1),
              updated_at = $1
        WHERE thread_id = $2
          AND wake_host_on_reply = TRUE
          AND fan_in_flushed_at IS NULL`,
      [input.now, input.threadId],
    );
    await tx.execute(
      `UPDATE quick_collab_messages
          SET status = $1,
              claim_token = NULL,
              claim_expires_at = NULL,
              updated_at = $2
        WHERE thread_id = $3
          AND status = $4`,
      [
        QUICK_COLLAB_MESSAGE_STATUS.EXPIRED,
        input.now,
        input.threadId,
        QUICK_COLLAB_MESSAGE_STATUS.PENDING,
      ],
    );
    return updated ?? existing;
  });
  if (!row) return null;
  const frame: QuickCollabThreadClosedFrame = {
    type: QUICK_COLLAB_WS_MSG.THREAD_CLOSED,
    threadId: row.thread_id,
    hostServerId: row.host_server_id,
    hostSessionKey: row.host_session_key,
    closedBy: row.closed_by,
    closedReason: row.closed_reason,
    closedAt: toNum(row.closed_at ?? input.now),
  };
  emitThreadClosedLocal(frame);
  await runtimeDeps.publishNotify(db, {
    kind: QUICK_COLLAB_NOTIFY_KINDS.THREAD_CLOSED,
    messageId: row.thread_id,
    serverId: row.host_server_id,
    threadId: row.thread_id,
    hostSessionKey: row.host_session_key,
    closedBy: row.closed_by,
    closedReason: row.closed_reason,
  }).catch(() => false);
  return row;
}

type QuickCollabVoteNotifyHandler = (db: Database, voteId: string, serverId: string) => Promise<void>;
let voteNotifyHandler: QuickCollabVoteNotifyHandler | null = null;

export function setQuickCollabVoteNotifyHandler(handler: QuickCollabVoteNotifyHandler | null): void {
  voteNotifyHandler = handler;
}

export function getQuickCollabRuntimeDeps(): QuickCollabRuntimeDeps {
  return runtimeDeps;
}

export async function __deliverQuickCollabOutboundOnPodForTests(
  db: Database,
  correlationId: string,
  originServerId: string,
): Promise<boolean> {
  return deliverQuickCollabOutboundOnPod(db, correlationId, originServerId);
}

setDefaultQuickCollabNotifyHandler(async (db, payload) => {
  try {
    if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.DELIVER) {
      await deliverQuickCollabMessageOnPod(db, payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.MIRROR_REPLY) {
      await deliverQuickCollabMirrorReplyOnPod(db, payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.OUTBOUND) {
      await deliverQuickCollabOutboundOnPod(db, payload.correlationId || payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.AGENTS_UPDATED && payload.hostSessionKey) {
      const bridge = runtimeDeps.getBridge(payload.serverId);
      const frame = {
        type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
        hostServerId: payload.serverId,
        hostSessionKey: payload.hostSessionKey,
        count: payload.count ?? 0,
      };
      bridge.tryBroadcastToBrowsers(frame);
      bridge.trySendQuickCollabFrame(frame);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.THREAD_CLOSED && payload.threadId && payload.hostSessionKey) {
      emitThreadClosedLocal({
        type: QUICK_COLLAB_WS_MSG.THREAD_CLOSED,
        threadId: payload.threadId,
        hostServerId: payload.serverId,
        hostSessionKey: payload.hostSessionKey,
        closedBy: payload.closedBy ?? null,
        closedReason: payload.closedReason ?? null,
        closedAt: payload.ts,
      });
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.VOTE_UPDATED && payload.voteId) {
      await voteNotifyHandler?.(db, payload.voteId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.ADD_APPROVAL_UPDATED && payload.approvalId) {
      await deliverQuickCollabAddApprovalUpdatedOnPod(db, payload.approvalId, payload.serverId);
    }
  } catch (err) {
    logger.warn({ err, payload }, 'Quick-collab cross-pod notify handler failed');
  }
});

async function countWindowAgents(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
): Promise<number> {
  const rows = await db.query<{ target_server_id: string; target_session_key: string }>(
    `SELECT target_server_id, target_session_key
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3`,
    [userId, hostServerId, hostSessionKey],
  );
  const filtered = await filterOutHostAdvisorRows(db, hostServerId, hostSessionKey, rows);
  return filtered.length;
}

export async function broadcastQuickCollabAgentsUpdated(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
): Promise<number> {
  const count = await countWindowAgents(db, userId, hostServerId, hostSessionKey);
  const frame = {
    type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
    hostServerId,
    hostSessionKey,
    count,
  };
  const bridge = runtimeDeps.getBridge(hostServerId);
  bridge.tryBroadcastToBrowsers(frame);
  bridge.trySendQuickCollabFrame(frame);
  await runtimeDeps.publishNotify(db, {
    kind: QUICK_COLLAB_NOTIFY_KINDS.AGENTS_UPDATED,
    messageId: `qca_upd_${randomUUID()}`,
    serverId: hostServerId,
    hostSessionKey,
    count,
  }).catch(() => false);
  return count;
}

async function buildCandidatesForWindow(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
  now: number,
): Promise<QuickCollabCandidatesResponse> {
  const existingRows = await db.query<{ target_server_id: string; target_session_key: string }>(
    `SELECT target_server_id, target_session_key
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3`,
    [userId, hostServerId, hostSessionKey],
  );
  const existingSet = new Set(existingRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));
  const hostAdvisorKeys = await loadHostAdvisorSessionKeys(db, hostServerId, hostSessionKey);

  const accesses = await listAuthorizedQuickCollabServersForUser(db, userId, now);
  const currentSubs: QuickCollabCandidateSession[] = [];
  const sameServer: QuickCollabCandidateSession[] = [];
  const remoteServers: QuickCollabCandidateServerGroup[] = [];

  for (const access of accesses) {
    const server = access.server;
    const online = await resolveServerOnline(server, now);
    const isFull = access.accessKind === 'owner' || access.accessKind === 'server_member';
    const viewerDowngrades = isFull
      ? undefined
      : await loadDirectViewerDowngradedSessions(db, server.id, userId, now);

    const sessions = await db.query<SessionLookupRow>(
      `SELECT id, server_id, name, project_name, label, role, agent_type, state
         FROM sessions
        WHERE server_id = $1
          AND NOT starts_with(name, $2)
        ORDER BY created_at ASC`,
      [server.id, SUBSESSION_NAME_PREFIX],
    );
    const sessionByName = new Map<string, SessionLookupRow>();
    const allowedMainNames = new Set<string>();
    const serverCandidates: QuickCollabCandidateSession[] = [];

    for (const s of sessions) {
      if (!isNavigableMainSession({ name: s.name, role: s.role })) continue;
      sessionByName.set(s.name, s);
      const ok = isFull
        ? true
        : await canUserAccessCollabSession(db, access, userId, s.name, now, viewerDowngrades);
      if (!ok) continue;
      allowedMainNames.add(s.name);
      if (server.id === hostServerId && s.name === hostSessionKey) continue;
      serverCandidates.push({
        serverId: server.id,
        serverName: server.name,
        online,
        sessionKey: s.name,
        sessionId: s.id,
        kind: QUICK_COLLAB_TARGET_KINDS.MAIN,
        sessionLabel: s.label,
        projectName: s.project_name,
        subLabel: null,
        parentSession: null,
        state: s.state,
        agentType: s.agent_type,
        defaultName: buildQuickCollabDefaultName({
          serverName: server.name,
          serverId: server.id,
          sessionLabel: s.label,
          projectName: s.project_name,
          sessionKey: s.name,
          targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
        }),
        alreadyAdded: existingSet.has(`${server.id}\0${s.name}`),
      });
    }

    const subsRaw = await db.query<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at, execution_clone_metadata
         FROM sub_sessions
        WHERE server_id = $1
          AND closed_at IS NULL
          AND execution_clone_metadata IS NULL
        ORDER BY created_at ASC`,
      [server.id],
    );
    const subs = subsRaw.filter((sub) => (
      !isExecutionCloneRow({ execution_clone_metadata: sub.execution_clone_metadata ?? null })
    ));
    const subById = new Map(subs.map((sub) => [sub.id, sub]));
    const hostRootMainSession = server.id === hostServerId
      ? resolveRootMainSession(hostSessionKey, subById)
      : null;

    for (const sub of subs) {
      const sessionKey = `${SUBSESSION_NAME_PREFIX}${sub.id}`;
      if (server.id === hostServerId && sessionKey === hostSessionKey) continue;
      // Keep the host Brain's Advisory Council advisors out of Quick-Collab candidates.
      if (server.id === hostServerId && hostAdvisorKeys.has(`${server.id}\0${sessionKey}`)) continue;
      const resolvedSub = await resolveQuickCollabSubSessionAccess(db, {
        access,
        userId,
        sub,
        subById,
        getMainRow: async (name) => sessionByName.get(name) ?? null,
        allowedMainNames,
        viewerDowngrades,
        now,
      });
      if (!resolvedSub.allowed) continue;
      const parent = resolvedSub.parentRow;
      const cand: QuickCollabCandidateSession = {
        serverId: server.id,
        serverName: server.name,
        online,
        sessionKey,
        sessionId: sub.id,
        kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        sessionLabel: parent?.label ?? null,
        projectName: parent?.project_name ?? null,
        subLabel: sub.label ?? sub.type,
        parentSession: resolvedSub.parentSession,
        state: parent?.state ?? null,
        agentType: sub.type,
        defaultName: buildQuickCollabDefaultName({
          serverName: server.name,
          serverId: server.id,
          sessionLabel: parent?.label ?? null,
          projectName: parent?.project_name ?? null,
          sessionKey: resolvedSub.defaultNameSessionKey,
          subLabel: sub.label ?? sub.type,
          targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
        }),
        alreadyAdded: existingSet.has(`${server.id}\0${sessionKey}`),
      };
      const isCurrentProjectSub = server.id === hostServerId && (
        sub.parent_session === hostSessionKey
        || (hostRootMainSession !== null && resolvedSub.resolvedRootMain === hostRootMainSession)
      );
      if (isCurrentProjectSub) {
        currentSubs.push(cand);
      } else {
        serverCandidates.push(cand);
      }
    }

    if (server.id === hostServerId) {
      sameServer.push(...serverCandidates);
    } else if (serverCandidates.length > 0) {
      remoteServers.push({
        serverId: server.id,
        serverName: server.name,
        online,
        sessions: serverCandidates,
      });
    }
  }

  return { currentSubs, sameServer, remoteServers };
}

export async function addQuickCollabAgentRecord(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    customAlias: string | null;
    now: number;
    deferBroadcast?: boolean;
    /** Set when `db` is already an active transaction handle (e.g. approval flow). */
    inTransaction?: boolean;
  },
): Promise<
  | { ok: true; agent: QuickCollabAgentDto; duplicated: boolean; count: number }
  | { ok: false; status: 400 | 403 | 404; error: string; message: string }
> {
  const {
    userId,
    hostServerId,
    hostSessionKey,
    targetServerId,
    targetSessionKey,
    customAlias,
    now,
    deferBroadcast = false,
    inTransaction = false,
  } = input;
  const hostAuth = await authorizeQuickCollabSession(db, userId, hostServerId, hostSessionKey, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return { ok: false, status: hostAuth.status, error: hostAuth.error, message: hostAuth.message };
  }
  const targetAuth = await authorizeQuickCollabSession(db, userId, targetServerId, targetSessionKey, now);
  if (!targetAuth.ok) {
    return { ok: false, status: targetAuth.status, error: targetAuth.error, message: targetAuth.message };
  }

  const writeOutcome = await addOrUpdateQuickCollabAgentTx<QuickCollabAgentRow>(db, {
    userId,
    hostServerId,
    hostSessionKey,
    targetServerId,
    targetSessionKey,
    targetSessionId: targetAuth.info.sessionId,
    targetKind: targetAuth.info.kind,
    customAlias,
    now,
    inTransaction,
  });
  if (!writeOutcome.ok) {
    return writeOutcome;
  }
  const [agent] = await enrichQuickCollabAgents(db, userId, [writeOutcome.row], now);
  const count = deferBroadcast
    ? await countWindowAgents(db, userId, hostServerId, hostSessionKey)
    : await broadcastQuickCollabAgentsUpdated(db, userId, hostServerId, hostSessionKey);
  return { ok: true, agent: agent!, duplicated: writeOutcome.duplicated, count };
}

export const quickCollabRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

// 1. List pinned quick-collab agents for a host window (with live renamed display names).
quickCollabRoutes.get('/agents', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const hostServerId = (c.req.query('hostServerId') ?? '').trim();
  const hostSessionKey = (c.req.query('hostSessionKey') ?? '').trim();
  const now = runtimeDeps.now();

  const hostAuth = await authorizeQuickCollabSession(c.env.DB, userId, hostServerId, hostSessionKey, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
  }

  await ensureSameProjectMainQuickCollabAgents(c.env.DB, {
    userId,
    hostServerId,
    hostSessionKey,
    now,
    resolveOnline: resolveServerOnline,
    onAdded: async () => {
      await broadcastQuickCollabAgentsUpdated(c.env.DB, userId, hostServerId, hostSessionKey);
    },
  });
  const resolveSubTarget = async (db: Database, uid: string, tSrvId: string, tSessKey: string, ts: number) => {
    const auth = await authorizeQuickCollabSession(db, uid, tSrvId, tSessKey, ts);
    return auth.ok ? { ok: true as const, sessionId: auth.info.sessionId } : { ok: false as const };
  };
  await syncSubordinateOrgUnitsForHost(c.env.DB, {
    userId,
    hostServerId,
    hostSessionKey,
    now,
    onAdded: async () => {
      await broadcastQuickCollabAgentsUpdated(c.env.DB, userId, hostServerId, hostSessionKey);
    },
    resolveTarget: resolveSubTarget,
  });

  const rows = await c.env.DB.query<QuickCollabAgentRow>(
    `SELECT *
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
      ORDER BY sort_order ASC, created_at ASC`,
    [userId, hostServerId, hostSessionKey],
  );
  const nonAdvisorRows = await filterOutHostAdvisorRows(c.env.DB, hostServerId, hostSessionKey, rows);
  const agents = await enrichQuickCollabAgents(c.env.DB, userId, nonAdvisorRows, now);
  let syncableSubDeptCount = 0;
  try {
    syncableSubDeptCount = await countSyncableSubordinateOrgUnitsForHost(c.env.DB, {
      userId,
      hostServerId,
      hostSessionKey,
      now,
      resolveTarget: resolveSubTarget,
    });
  } catch {
    // Non-fatal metadata count.
  }
  return c.json({ agents, syncableSubDeptCount });
});

// 2. List authorized selectable candidates in 3 buckets: currentSubs / sameServer / remoteServers.
quickCollabRoutes.get('/candidates', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const hostServerId = (c.req.query('hostServerId') ?? '').trim();
  const hostSessionKey = (c.req.query('hostSessionKey') ?? '').trim();
  const now = runtimeDeps.now();

  const hostAuth = await authorizeQuickCollabSession(c.env.DB, userId, hostServerId, hostSessionKey, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
  }

  const response = await buildCandidatesForWindow(c.env.DB, userId, hostServerId, hostSessionKey, now);
  return c.json(response);
});

// 3. Add a target agent to a window's quick-collab directory.
quickCollabRoutes.post('/agents', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostServerId = typeof body.hostServerId === 'string' ? body.hostServerId.trim() : '';
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey.trim() : '';
  const targetServerId = typeof body.targetServerId === 'string' ? body.targetServerId.trim() : '';
  const targetSessionKey = typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
  const customAlias = body.customAlias === undefined || body.customAlias === null || body.customAlias === ''
    ? null
    : sanitizeQuickCollabAlias(body.customAlias);
  if (body.customAlias !== undefined && body.customAlias !== null && body.customAlias !== '' && !customAlias) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid custom alias' }, 400);
  }
  const now = runtimeDeps.now();

  const res = await addQuickCollabAgentRecord(c.env.DB, {
    userId,
    hostServerId,
    hostSessionKey,
    targetServerId,
    targetSessionKey,
    customAlias,
    now,
  });
  if (!res.ok) {
    return c.json({ error: res.error, message: res.message }, res.status);
  }
  return c.json({ agent: res.agent, ...(res.duplicated ? { duplicated: true } : {}), count: res.count }, res.duplicated ? 200 : 201);
});

// 4. Update customAlias (empty/null resets to live auto default name) or sortOrder.
quickCollabRoutes.patch('/agents/:id', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const existing = await c.env.DB.queryOne<QuickCollabAgentRow>(
    `SELECT * FROM quick_collab_agents WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [id, userId],
  );
  if (!existing) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND }, 404);
  }
  let nextAlias = existing.custom_alias;
  if (Object.prototype.hasOwnProperty.call(body, 'customAlias')) {
    if (body.customAlias === null || body.customAlias === '') {
      nextAlias = null;
    } else {
      const cleaned = sanitizeQuickCollabAlias(body.customAlias);
      if (!cleaned) {
        return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid custom alias' }, 400);
      }
      nextAlias = cleaned;
    }
  }
  let nextSortOrder = existing.sort_order;
  if (Object.prototype.hasOwnProperty.call(body, 'sortOrder')) {
    const n = Number(body.sortOrder);
    if (!Number.isInteger(n) || n < 0 || n > 10_000) {
      return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid sortOrder' }, 400);
    }
    nextSortOrder = n;
  }
  const now = runtimeDeps.now();
  const updated = await c.env.DB.queryOne<QuickCollabAgentRow>(
    `UPDATE quick_collab_agents
        SET custom_alias = $1,
            sort_order = $2,
            updated_at = $3
      WHERE id = $4 AND user_id = $5
      RETURNING *`,
    [nextAlias, nextSortOrder, now, id, userId],
  );
  const [agent] = await enrichQuickCollabAgents(c.env.DB, userId, [updated!], now);
  await broadcastQuickCollabAgentsUpdated(c.env.DB, userId, existing.host_server_id, existing.host_session_key);
  return c.json({ agent });
});

// 5. Remove a quick-collab agent from a window.
quickCollabRoutes.delete('/agents/:id', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const target = await c.env.DB.queryOne<{
    id: string;
    host_server_id: string;
    host_session_key: string;
  }>(
    `SELECT id, host_server_id, host_session_key
       FROM quick_collab_agents
      WHERE id = $1 AND user_id = $2
      LIMIT 1`,
    [id, userId],
  );
  if (!target) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND }, 404);
  }
  const deleted = await removeQuickCollabAgentWithDismissal(c.env.DB, {
    id: target.id,
    userId,
    hostServerId: target.host_server_id,
    hostSessionKey: target.host_session_key,
    now: runtimeDeps.now(),
  });
  if (!deleted) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND }, 404);
  }
  await broadcastQuickCollabAgentsUpdated(c.env.DB, userId, deleted.host_server_id, deleted.host_session_key);
  return c.json({ ok: true, id: deleted.id });
});

// 6. Multi-target quick-collab send (supports @all broadcast with bounded concurrency, threads & fan-in).
export async function executeQuickCollabSendBatch(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    messageBody: string;
    bodyByServer?: unknown;
    originAttachments?: QuickCollabOriginAttachment[];
    rawDisplayText?: string;
    rawTargets?: unknown[];
    all?: boolean;
    council?: boolean;
    wakeHostOnReply?: boolean;
    requestedThreadId?: string;
    skipHostContext?: boolean;
    now: number;
    /** Optional hook invoked inside Phase A's transaction after the thread is locked active and targets are resolved. */
    beforeInsertMessages?: (
      tx: Database,
      args: {
        threadId: string;
        originAlias: string;
        targets: Array<{ serverId: string; sessionKey: string; alias: string }>;
      },
    ) => Promise<void>;
  },
): Promise<
  | { ok: true; response: QuickCollabSendResponse }
  | { ok: false; status: 400 | 403 | 404 | 409 | 413; error: string; message?: string; target?: { serverId: string; sessionKey: string } }
> {
  const {
    userId,
    hostServerId,
    hostSessionKey,
    messageBody,
    bodyByServer,
    originAttachments,
    rawDisplayText,
    rawTargets,
    all,
    council,
    wakeHostOnReply,
    requestedThreadId,
    skipHostContext,
    now,
    beforeInsertMessages,
  } = input;
  if (all && council) {
    return {
      ok: false,
      status: 400,
      error: QUICK_COLLAB_ERRORS.INVALID_REQUEST,
      message: 'Cannot set both all and council',
    };
  }
  if (!messageBody) {
    return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Message body is required' };
  }
  if (quickCollabUtf8ByteLength(messageBody) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: QUICK_COLLAB_ERRORS.BODY_TOO_LARGE };
  }
  const normalizedBodyByServer = normalizeBodyByServerMap(bodyByServer);
  if (!normalizedBodyByServer.ok) {
    return {
      ok: false,
      status: normalizedBodyByServer.status,
      error: normalizedBodyByServer.error,
      message: normalizedBodyByServer.message,
    };
  }
  const bodyByServerMap = normalizedBodyByServer.map;
  const hostAuth = await authorizeQuickCollabSession(db, userId, hostServerId, hostSessionKey, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return { ok: false, status: hostAuth.status, error: hostAuth.error, message: hostAuth.message };
  }

  const threadRes = await ensureActiveQuickCollabThread(
    db,
    userId,
    hostServerId,
    hostSessionKey,
    requestedThreadId,
    now,
  );
  if (!threadRes.ok) {
    return { ok: false, status: threadRes.status, error: threadRes.error, message: threadRes.message };
  }
  const thread = threadRes.thread;

  const seenTargets = new Set<string>();
  const resolvedTargets: Array<{ info: AuthorizedTargetInfo; alias: string }> = [];

  const hasBoundAllSnapshot = Boolean(all && !council && Array.isArray(rawTargets) && rawTargets.length > 0);
  if (council) {
    const liveCouncil = await loadLiveCouncilTargetsForHost(db, hostServerId, hostSessionKey);
    const liveCouncilByKey = new Map(liveCouncil.map((m) => [`${m.serverId}\0${m.sessionKey}`, m]));
    const selectedCouncil = Array.isArray(rawTargets) && rawTargets.length > 0
      ? rawTargets
          .map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
            const obj = item as Record<string, unknown>;
            const sId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
            const sKey = typeof obj.sessionKey === 'string' ? obj.sessionKey.trim() : '';
            return liveCouncilByKey.get(`${sId}\0${sKey}`) ?? null;
          })
          .filter((m): m is NonNullable<typeof m> => m !== null)
      : liveCouncil;
    for (const member of selectedCouncil) {
      const dedup = `${member.serverId}\0${member.sessionKey}`;
      if (seenTargets.has(dedup)) continue;
      const tAuth = await authorizeQuickCollabSession(db, userId, member.serverId, member.sessionKey, now);
      if (!tAuth.ok) continue;
      seenTargets.add(dedup);
      resolvedTargets.push({ info: tAuth.info, alias: member.alias });
    }
    if (resolvedTargets.length === 0) {
      return {
        ok: false,
        status: 400,
        error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND,
        message: 'No active Advisory Council members configured in this window',
      };
    }
  } else if (all && !hasBoundAllSnapshot) {
    const agentRows = await db.query<QuickCollabAgentRow>(
      `SELECT *
         FROM quick_collab_agents
        WHERE user_id = $1
          AND host_server_id = $2
          AND host_session_key = $3
        ORDER BY sort_order ASC, created_at ASC
        LIMIT $4`,
      [userId, hostServerId, hostSessionKey, QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND],
    );
    const nonAdvisorRows = await filterOutHostAdvisorRows(db, hostServerId, hostSessionKey, agentRows);
    const enriched = await enrichQuickCollabAgents(db, userId, nonAdvisorRows, now);
    for (const member of enriched) {
      if (member.missing) continue;
      const dedup = `${member.targetServerId}\0${member.targetSessionKey}`;
      if (seenTargets.has(dedup)) continue;
      const tAuth = await authorizeQuickCollabSession(db, userId, member.targetServerId, member.targetSessionKey, now);
      if (!tAuth.ok) continue;
      seenTargets.add(dedup);
      resolvedTargets.push({ info: tAuth.info, alias: member.effectiveAlias });
    }
    if (resolvedTargets.length === 0) {
      return {
        ok: false,
        status: 400,
        error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND,
        message: 'No active quick-collab members found in this window roster',
      };
    }
  } else {
    const targetsInput = Array.isArray(rawTargets) ? rawTargets : [];
    const advisorKeysForAllFilter = hasBoundAllSnapshot
      ? await loadHostAdvisorSessionKeys(db, hostServerId, hostSessionKey)
      : null;
    if (targetsInput.length === 0 || targetsInput.length > QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND) {
      return {
        ok: false,
        status: 400,
        error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED,
        message: `targets must contain between 1 and ${QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND} entries`,
      };
    }
    for (const item of targetsInput) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, status: 400, error: QUICK_COLLAB_ERRORS.INVALID_REQUEST };
      }
      const obj = item as Record<string, unknown>;
      const tServerId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
      const tSessionKey = typeof obj.sessionKey === 'string' ? obj.sessionKey.trim() : '';
      const dedup = `${tServerId}\0${tSessionKey}`;
      // Never let a stale cached @all snapshot deliver to a host Advisory Council advisor.
      if (advisorKeysForAllFilter && advisorKeysForAllFilter.has(dedup)) continue;
      if (seenTargets.has(dedup)) continue;
      seenTargets.add(dedup);
      const tAuth = await authorizeQuickCollabSession(db, userId, tServerId, tSessionKey, now);
      if (!tAuth.ok) {
        return {
          ok: false,
          status: tAuth.status,
          error: tAuth.error,
          message: tAuth.message,
          target: { serverId: tServerId, sessionKey: tSessionKey },
        };
      }
      const alias = sanitizeQuickCollabAlias(obj.alias) ?? tAuth.info.defaultName;
      resolvedTargets.push({ info: tAuth.info, alias });
    }
    if (resolvedTargets.length === 0) {
      return {
        ok: false,
        status: 400,
        error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND,
        message: 'No active quick-collab members found in this window roster',
      };
    }
  }

  // Guard against roster drift during attachment upload on @all broadcasts:
  // every remote target must have a corresponding entry in bodyByServer so a
  // newly added member can never receive a foreign host local path.
  if (all && bodyByServerMap) {
    const missingServer = resolvedTargets.find(
      (t) => t.info.access.server.id !== hostServerId && !bodyByServerMap.has(t.info.access.server.id),
    );
    if (missingServer) {
      return {
        ok: false,
        status: 409,
        error: QUICK_COLLAB_ERRORS.INVALID_REQUEST,
        message: 'Quick-collab roster changed during attachment upload; please retry',
      };
    }
  }

  const canonicalDisplayText = rawDisplayText && rawDisplayText.includes('@(')
    ? rawDisplayText
    : council
      ? `${buildQuickCollabCouncilComposerReference()} ${messageBody}`.trim()
      : `${resolvedTargets.map((t) => buildQuickCollabComposerReference(t.info.access.server.id, t.info.sessionKey, t.alias)).join(' ')} ${messageBody}`.trim();

  const correlationId = council
    ? `${QUICK_COLLAB_COUNCIL_CORRELATION_PREFIX}${randomUUID()}`
    : `qcc_${randomUUID()}`;
  const shouldFanIn = Boolean(wakeHostOnReply);
  const batchId = shouldFanIn ? `qcb_${randomUUID()}` : undefined;
  const expiresAt = now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS;
  const originServerName = hostAuth.info.access.server.name;
  const originAlias = hostAuth.info.defaultName;
  // Fetch the host session's recent SQLite text history ONCE per send (bounded, best-effort).
  const hostContextItems = skipHostContext
    ? []
    : await fetchSanitizedHostContextForSend(db, userId, hostServerId, hostSessionKey, originAlias);
  const hostContextJson = hostContextItems.length > 0 ? JSON.stringify(hostContextItems) : null;
  const results = new Array<QuickCollabSendTargetResult>(resolvedTargets.length);
  const outboundTargets = new Array<QuickCollabOutboundFrame['payload']['targets'][number]>(resolvedTargets.length);

  // Phase A: atomically verify thread is still active (FOR UPDATE) and insert ALL
  // batch rows in ONE transaction BEFORE dispatching any target. This guarantees
  // wave 1 replies can never observe a partial batch and flush an incomplete fan-in.
  const fanInDeadlineAt = shouldFanIn ? now + QUICK_COLLAB_LIMITS.FAN_IN_TIMEOUT_MS : null;
  const insertedBatch = await db.transaction(async (tx) => {
    const lockedThread = await tx.queryOne<{ status: string }>(
      `SELECT status
         FROM quick_collab_threads
        WHERE thread_id = $1
        FOR UPDATE`,
      [thread.thread_id],
    );
    if (!lockedThread || lockedThread.status !== QUICK_COLLAB_THREAD_STATUS.ACTIVE) {
      return null;
    }
    if (beforeInsertMessages) {
      await beforeInsertMessages(tx, {
        threadId: thread.thread_id,
        originAlias,
        targets: resolvedTargets.map(({ info, alias }) => ({
          serverId: info.access.server.id,
          sessionKey: info.sessionKey,
          alias,
        })),
      });
    }
    const rows: Array<{ messageId: string; info: AuthorizedTargetInfo; alias: string }> = [];
    let hasHostContextCol: boolean | null = null;
    for (const { info, alias } of resolvedTargets) {
      const messageId = `qcm_${randomUUID()}`;
      const targetBody = bodyByServerMap?.get(info.access.server.id) ?? messageBody;
      let inserted: QuickCollabMessageRow | null = null;
      const baseValues = [
        messageId,
        correlationId,
        thread.thread_id,
        batchId ?? null,
        shouldFanIn,
        fanInDeadlineAt,
        userId,
        hostServerId,
        originServerName,
        hostSessionKey,
        originAlias,
        info.access.server.id,
        info.sessionKey,
        info.kind,
        alias,
        targetBody,
        QUICK_COLLAB_MESSAGE_STATUS.PENDING,
        expiresAt,
        now,
        messageBody,
        canonicalDisplayText,
        originAttachments && originAttachments.length > 0 ? JSON.stringify(originAttachments) : null,
      ];
      const insertWithHostCtxSql = `INSERT INTO quick_collab_messages (
             id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq,
             fan_in_deadline_at, user_id,
             origin_server_id, origin_server_name, origin_session_key, origin_alias,
             target_server_id, target_session_key, target_kind, target_alias,
             body, status, hop_count, expires_at, created_at, updated_at,
             origin_body, origin_display_text, origin_attachments, host_context_json
           ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 1, $18, $19, $19, $20, $21, $22, $23)
           RETURNING *`;
      const insertLegacySql = `INSERT INTO quick_collab_messages (
             id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq,
             fan_in_deadline_at, user_id,
             origin_server_id, origin_server_name, origin_session_key, origin_alias,
             target_server_id, target_session_key, target_kind, target_alias,
             body, status, hop_count, expires_at, created_at, updated_at,
             origin_body, origin_display_text, origin_attachments
           ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 1, $18, $19, $19, $20, $21, $22)
           RETURNING *`;
      if (hasHostContextCol === false) {
        inserted = await tx.queryOne<QuickCollabMessageRow>(insertLegacySql, baseValues);
      } else if (hasHostContextCol === true) {
        inserted = await tx.queryOne<QuickCollabMessageRow>(insertWithHostCtxSql, [...baseValues, hostContextJson]);
      } else {
        // First insert in the transaction: wrap with a SAVEPOINT so a 42703
        // missing-column error on rolling migrations does not abort the whole
        // PostgreSQL transaction (25P02) before falling back to the legacy INSERT.
        const spName = 'sp_qc_host_ctx';
        await tx.execute(`SAVEPOINT ${spName}`);
        try {
          inserted = await tx.queryOne<QuickCollabMessageRow>(insertWithHostCtxSql, [...baseValues, hostContextJson]);
          await tx.execute(`RELEASE SAVEPOINT ${spName}`);
          hasHostContextCol = true;
        } catch (err) {
          const pgCode = (err as { code?: unknown } | null)?.code;
          if (pgCode !== '42703') {
            await tx.execute(`ROLLBACK TO SAVEPOINT ${spName}`).catch(() => {});
            await tx.execute(`RELEASE SAVEPOINT ${spName}`).catch(() => {});
            throw err;
          }
          await tx.execute(`ROLLBACK TO SAVEPOINT ${spName}`);
          await tx.execute(`RELEASE SAVEPOINT ${spName}`);
          hasHostContextCol = false;
          inserted = await tx.queryOne<QuickCollabMessageRow>(insertLegacySql, baseValues);
        }
      }
      if (inserted) {
        rows.push({ messageId, info, alias });
      }
    }
    return rows;
  });

  if (!insertedBatch) {
    return {
      ok: false,
      status: 409,
      error: QUICK_COLLAB_ERRORS.THREAD_CLOSED,
      message: 'Quick-collab thread is already closed',
    };
  }

  // Arm deadline timer after full batch commit (before dispatch begins).
  if (shouldFanIn && batchId) {
    armFanInTimer(db, {
      batchId,
      threadId: thread.thread_id,
      userId,
      originServerId: hostServerId,
      originSessionKey: hostSessionKey,
    });
  }

  // Phase B: dispatch all committed rows concurrently (bounded concurrency).
  await runWithConcurrency(insertedBatch, QUICK_COLLAB_LIMITS.DISPATCH_CONCURRENCY, async ({ messageId, info, alias }, idx) => {
    let status: QuickCollabSendStatus = QUICK_COLLAB_SEND_STATUS.QUEUED;
    const localSent = await deliverQuickCollabMessageOnPod(db, messageId, info.access.server.id, now, {
      isAll: Boolean(all && !council),
      isCouncil: Boolean(council),
    });
    if (localSent) {
      status = QUICK_COLLAB_SEND_STATUS.DELIVERED;
    } else if (await resolveServerOnline(info.access.server, now)) {
      await runtimeDeps.publishNotify(db, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
        messageId,
        serverId: info.access.server.id,
        correlationId,
        threadId: thread.thread_id,
      }).catch(() => false);
      status = QUICK_COLLAB_SEND_STATUS.QUEUED;
    }

    results[idx] = {
      serverId: info.access.server.id,
      sessionKey: info.sessionKey,
      kind: info.kind,
      alias,
      messageId,
      status,
    };
    outboundTargets[idx] = {
      messageId,
      serverId: info.access.server.id,
      sessionKey: info.sessionKey,
      kind: info.kind,
      alias,
      status,
    };
  });

  const outboundFrame: QuickCollabOutboundFrame = {
    type: QUICK_COLLAB_WS_MSG.OUTBOUND,
    payload: {
      correlationId,
      threadId: thread.thread_id,
      ...(batchId ? { batchId } : {}),
      ...(all && !council ? { isAll: true } : {}),
      ...(council ? { isCouncil: true } : {}),
      ...(shouldFanIn ? { wakeHostOnReply: true } : {}),
      originServerId: hostServerId,
      originSessionKey: hostSessionKey,
      displayText: canonicalDisplayText,
      body: messageBody,
      ...(originAttachments && originAttachments.length > 0 ? { originAttachments } : {}),
      targets: outboundTargets,
      createdAt: now,
    },
  };
  const hostBridge = runtimeDeps.getBridge(hostServerId);
  if (hostBridge.isDaemonConnected()) {
    hostBridge.trySendQuickCollabFrame(outboundFrame as unknown as Record<string, unknown>);
  } else if (await resolveServerOnline(hostAuth.info.access.server, now)) {
    await runtimeDeps.publishNotify(db, {
      kind: QUICK_COLLAB_NOTIFY_KINDS.OUTBOUND,
      messageId: results[0]?.messageId ?? correlationId,
      serverId: hostServerId,
      correlationId,
      threadId: thread.thread_id,
    }).catch(() => false);
  }

  return {
    ok: true,
    response: {
      correlationId,
      threadId: thread.thread_id,
      ...(batchId ? { batchId } : {}),
      ...(all && !council ? { isAll: true } : {}),
      ...(council ? { isCouncil: true } : {}),
      ...(shouldFanIn ? { wakeHostOnReply: true } : {}),
      results,
    },
  };
}

quickCollabRoutes.post('/send', requireAuth(), async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostServerId = typeof body.hostServerId === 'string' ? body.hostServerId.trim() : '';
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey.trim() : '';
  const messageBody = typeof body.body === 'string' ? body.body.trim() : '';
  const rawDisplayText = typeof body.displayText === 'string' && body.displayText.trim()
    ? body.displayText.trim()
    : undefined;
  const all = body.all === true;
  const council = body.council === true;
  if (all && council) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Cannot set both all and council' }, 400);
  }
  const wakeHostOnReply = body.wakeHostOnReply !== false;
  const requestedThreadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : undefined;
  const rawTargets = Array.isArray(body.targets) ? body.targets : undefined;
  const normalizedOriginAttachments = normalizeOriginAttachmentsInput(body.originAttachments);
  if (!normalizedOriginAttachments.ok) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: normalizedOriginAttachments.message }, 400);
  }

  const outcome = await executeQuickCollabSendBatch(c.env.DB, {
    userId,
    hostServerId,
    hostSessionKey,
    messageBody,
    bodyByServer: body.bodyByServer,
    originAttachments: normalizedOriginAttachments.value,
    rawDisplayText,
    rawTargets,
    all,
    council,
    wakeHostOnReply,
    requestedThreadId,
    now: runtimeDeps.now(),
  });
  if (!outcome.ok) {
    return c.json(
      {
        error: outcome.error,
        ...(outcome.message ? { message: outcome.message } : {}),
        ...(outcome.target ? { target: outcome.target } : {}),
      },
      outcome.status,
    );
  }
  return c.json(outcome.response);
});

// 6b. Force-close an active quick-collab discussion thread (supports BOTH Web auth and daemon auth).
quickCollabRoutes.post('/threads/:threadId/close', async (c) => {
  const threadId = c.req.param('threadId').trim();
  if (!threadId || threadId.length > 128) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown> | null;
  const closedReason = typeof body?.closedReason === 'string' && body.closedReason.trim()
    ? clampUtf8Chars(body.closedReason.trim(), 200)
    : undefined;
  const now = runtimeDeps.now();

  let userId: string | null = null;
  let closedBy = 'user';
  let hostServerIdConstraint: string | undefined;
  let hostSessionKeyConstraint: string | undefined;
  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const daemonAuth = await authenticateDaemonServer(c, null);
    if (daemonAuth.ok) {
      const caller = await resolveCollabCallerContext(c.env.DB, {
        sourceServerId: daemonAuth.auth.serverId,
        authUserId: daemonAuth.auth.userId,
        authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
        signingKey: c.env.JWT_SIGNING_KEY,
        now,
      });
      if (!caller.ok) {
        return c.json({ error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: caller.message }, caller.status);
      }
      const targetThread = await c.env.DB.queryOne<QuickCollabThreadRow>(
        `SELECT * FROM quick_collab_threads WHERE thread_id = $1 AND user_id = $2 LIMIT 1`,
        [threadId, caller.actingUserId],
      );
      if (!targetThread) {
        return c.json({ error: QUICK_COLLAB_ERRORS.THREAD_NOT_FOUND }, 404);
      }
      if (targetThread.host_server_id !== daemonAuth.auth.serverId) {
        return c.json(
          { error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: 'Daemon may only close threads hosted on its own server' },
          403,
        );
      }
      const requestedHostSessionKey = typeof body?.hostSessionKey === 'string' && body.hostSessionKey.trim()
        ? body.hostSessionKey.trim()
        : '';
      if (requestedHostSessionKey && requestedHostSessionKey !== targetThread.host_session_key) {
        return c.json(
          { error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: 'hostSessionKey does not match thread host' },
          403,
        );
      }
      const hostAuth = await authorizeQuickCollabSession(
        c.env.DB,
        caller.actingUserId,
        targetThread.host_server_id,
        targetThread.host_session_key,
        now,
        { allowMissingHost: true },
      );
      if (!hostAuth.ok) {
        return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
      }
      if (
        caller.authorityKind === 'participant'
        && (
          !caller.authoritativeRootSession
          || (
            targetThread.host_session_key !== caller.authoritativeRootSession
            && hostAuth.info.parentSession !== caller.authoritativeRootSession
          )
        )
      ) {
        return c.json(
          { error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: 'Participants may only close their own window thread' },
          403,
        );
      }
      userId = caller.actingUserId;
      hostServerIdConstraint = daemonAuth.auth.serverId;
      hostSessionKeyConstraint = targetThread.host_session_key;
      closedBy = closedReason === 'user_stop' ? 'user_stop' : `daemon:${daemonAuth.auth.serverId}`;
    } else if (daemonAuth.status === 403) {
      return daemonAuthFailure(c, daemonAuth);
    }
  }

  if (!userId) {
    let webAuthorized = false;
    const authMw = requireAuth();
    const res = await authMw(c as never, async () => {
      webAuthorized = true;
    });
    if (!webAuthorized) {
      return res ?? c.json({ error: 'unauthorized' }, 401);
    }
    userId = c.get('userId');
    closedBy = `user:${userId}`;
  }

  const closed = await closeQuickCollabThread(c.env.DB, {
    threadId,
    userId,
    ...(hostServerIdConstraint ? { hostServerId: hostServerIdConstraint } : {}),
    ...(hostSessionKeyConstraint ? { hostSessionKey: hostSessionKeyConstraint } : {}),
    closedBy,
    closedReason: closedReason ?? (closedBy.startsWith('user') ? 'user_closed' : 'host_closed'),
    now,
  });
  if (!closed) {
    return c.json({ error: QUICK_COLLAB_ERRORS.THREAD_NOT_FOUND }, 404);
  }
  return c.json({
    ok: true,
    threadId: closed.thread_id,
    status: closed.status,
    closedAt: toNum(closed.closed_at ?? now),
  });
});

// 7. Daemon-authenticated: drain pending quick-collab messages AND unacked mirror replies on reconnect (cursor-paged).
quickCollabRoutes.get('/pending', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const now = runtimeDeps.now();
  const serverId = authResult.auth.serverId;

  const rawLimit = Number(c.req.query('limit') ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;
  const includeMessages = c.req.query('includeMessages') !== '0';
  const includeReplies = c.req.query('includeReplies') !== '0';

  const afterCreatedAtRaw = c.req.query('afterCreatedAt');
  const afterIdRaw = c.req.query('afterId') ?? '';
  const hasMsgCursor = afterCreatedAtRaw !== undefined && Number.isFinite(Number(afterCreatedAtRaw)) && afterIdRaw.length > 0;
  const afterCreatedAt = hasMsgCursor ? Math.floor(Number(afterCreatedAtRaw)) : 0;

  const replyAfterCreatedAtRaw = c.req.query('replyAfterCreatedAt');
  const replyAfterIdRaw = c.req.query('replyAfterId') ?? '';
  const hasReplyCursor = replyAfterCreatedAtRaw !== undefined && Number.isFinite(Number(replyAfterCreatedAtRaw)) && replyAfterIdRaw.length > 0;
  const replyAfterCreatedAt = hasReplyCursor ? Math.floor(Number(replyAfterCreatedAtRaw)) : 0;

  const messages: QuickCollabDeliverPayload[] = [];
  let nextCursor: { afterCreatedAt: number; afterId: string } | null = null;
  if (includeMessages) {
    const rawRows = await c.env.DB.query<QuickCollabMessageRow>(
      hasMsgCursor
        ? `SELECT *
             FROM quick_collab_messages
            WHERE target_server_id = $1
              AND status = $2
              AND expires_at > $3
              AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= $3)
              AND (created_at > $4 OR (created_at = $4 AND id > $5))
            ORDER BY created_at ASC, id ASC
            LIMIT $6`
        : `SELECT *
             FROM quick_collab_messages
            WHERE target_server_id = $1
              AND status = $2
              AND expires_at > $3
              AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= $3)
            ORDER BY created_at ASC, id ASC
            LIMIT $4`,
      hasMsgCursor
        ? [serverId, QUICK_COLLAB_MESSAGE_STATUS.PENDING, now, afterCreatedAt, afterIdRaw, limit + 1]
        : [serverId, QUICK_COLLAB_MESSAGE_STATUS.PENDING, now, limit + 1],
    );
    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const threadStatusCache = new Map<string, string>();
    for (const row of pageRows) {
      if (row.thread_id) {
        let thrStatus = threadStatusCache.get(row.thread_id);
        if (thrStatus === undefined) {
          const thr = await c.env.DB.queryOne<{ status: string }>(
            'SELECT status FROM quick_collab_threads WHERE thread_id = $1 LIMIT 1',
            [row.thread_id],
          );
          thrStatus = thr?.status ?? QUICK_COLLAB_THREAD_STATUS.ACTIVE;
          threadStatusCache.set(row.thread_id, thrStatus);
        }
        if (thrStatus === QUICK_COLLAB_THREAD_STATUS.CLOSED) {
          await c.env.DB.execute(
            `UPDATE quick_collab_messages
                SET status = $1, updated_at = $2
              WHERE id = $3
                AND status = $4`,
            [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, row.id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
          );
          continue;
        }
      }
      const targetAuth = await authorizeQuickCollabSession(
        c.env.DB,
        row.user_id,
        row.target_server_id,
        row.target_session_key,
        now,
        { allowMissingHost: isWakeupBatchId(row.batch_id) },
      );
      if (!targetAuth.ok) {
        await c.env.DB.execute(
          `UPDATE quick_collab_messages
              SET status = $1, updated_at = $2
            WHERE id = $3
              AND status = $4`,
          [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, row.id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
        );
        continue;
      }
      const isSelfHostWakeup = isWakeupBatchId(row.batch_id)
        && row.origin_server_id === row.target_server_id
        && row.origin_session_key === row.target_session_key;
      const coverage = isSelfHostWakeup ? resolveWakeupCoverage(row) : {};
      const hostContext = !isSelfHostWakeup ? parseStoredHostContextJson(row.host_context_json) : undefined;
      messages.push(buildDeliverPayloadFromRow(row, {
        ...coverage,
        ...(hostContext ? { hostContext } : {}),
      }));
    }
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      nextCursor = { afterCreatedAt: toNum(last.created_at), afterId: last.id };
    }
  }

  const mirrorReplies: QuickCollabMirrorReplyPayload[] = [];
  let mirrorRepliesNextCursor: { afterCreatedAt: number; afterId: string } | null = null;
  if (includeReplies) {
    const rawReplyRows = await c.env.DB.query<QuickCollabMessageRow>(
      hasReplyCursor
        ? `SELECT *
             FROM quick_collab_messages
            WHERE origin_server_id = $1
              AND status = $2
              AND origin_reply_acked_at IS NULL
              AND reply_text IS NOT NULL
              AND expires_at > $3
              AND (created_at > $4 OR (created_at = $4 AND id > $5))
            ORDER BY created_at ASC, id ASC
            LIMIT $6`
        : `SELECT *
             FROM quick_collab_messages
            WHERE origin_server_id = $1
              AND status = $2
              AND origin_reply_acked_at IS NULL
              AND reply_text IS NOT NULL
              AND expires_at > $3
            ORDER BY created_at ASC, id ASC
            LIMIT $4`,
      hasReplyCursor
        ? [serverId, QUICK_COLLAB_MESSAGE_STATUS.MIRRORED, now, replyAfterCreatedAt, replyAfterIdRaw, limit + 1]
        : [serverId, QUICK_COLLAB_MESSAGE_STATUS.MIRRORED, now, limit + 1],
    );
    const hasMoreReplies = rawReplyRows.length > limit;
    const replyPage = hasMoreReplies ? rawReplyRows.slice(0, limit) : rawReplyRows;
    const fromServerNameCache = new Map<string, string>();
    for (const row of replyPage) {
      if (!row.reply_text) continue;
      const originAuth = await authorizeQuickCollabSession(
        c.env.DB,
        row.user_id,
        row.origin_server_id,
        row.origin_session_key,
        now,
        { allowMissingHost: true },
      );
      if (!originAuth.ok) {
        await c.env.DB.execute(
          `UPDATE quick_collab_messages
              SET origin_reply_acked_at = $1, updated_at = $1
            WHERE id = $2
              AND origin_reply_acked_at IS NULL`,
          [now, row.id],
        );
        continue;
      }
      let fromName = fromServerNameCache.get(row.target_server_id);
      if (fromName === undefined) {
        const srv = await c.env.DB.queryOne<{ name: string }>(
          'SELECT name FROM servers WHERE id = $1 LIMIT 1',
          [row.target_server_id],
        );
        fromName = srv?.name ?? row.target_server_id;
        fromServerNameCache.set(row.target_server_id, fromName);
      }
      mirrorReplies.push(buildMirrorReplyPayloadFromRow(row, fromName));
    }
    if (hasMoreReplies && replyPage.length > 0) {
      const last = replyPage[replyPage.length - 1]!;
      mirrorRepliesNextCursor = { afterCreatedAt: toNum(last.created_at), afterId: last.id };
    }
  }

  return c.json({
    messages,
    nextCursor,
    hasMore: nextCursor !== null,
    mirrorReplies,
    mirrorRepliesNextCursor,
  });
});

// 8b. Daemon-authenticated: acknowledge receipt of mirrored replies delivered to the origin window.
quickCollabRoutes.post('/mirror-ack', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const rawIds = Array.isArray(body?.messageIds)
    ? body.messageIds
    : typeof body?.messageId === 'string'
      ? [body.messageId]
      : [];
  const messageIds = [...new Set(rawIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))].slice(0, 100);
  if (messageIds.length === 0) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const now = runtimeDeps.now();
  await c.env.DB.execute(
    `UPDATE quick_collab_messages
        SET origin_reply_acked_at = $1, updated_at = $1
      WHERE origin_server_id = $2
        AND id = ANY($3::text[])
        AND status = $4
        AND origin_reply_acked_at IS NULL`,
    [now, authResult.auth.serverId, messageIds, QUICK_COLLAB_MESSAGE_STATUS.MIRRORED],
  );
  return c.json({ ok: true, count: messageIds.length });
});

// 8. Daemon-authenticated: leased claim (keeps pending), release, or final delivered confirmation.
quickCollabRoutes.post('/ack', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const rawIds = Array.isArray(body?.messageIds)
    ? body.messageIds
    : typeof body?.messageId === 'string'
      ? [body.messageId]
      : [];
  const messageIds = [...new Set(rawIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))].slice(0, 100);
  if (messageIds.length === 0) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const mode = body?.mode === 'claim' ? 'claim' : body?.mode === 'release' ? 'release' : 'ack';
  const providedClaimToken = typeof body?.claimToken === 'string' && body.claimToken.trim()
    ? body.claimToken.trim().slice(0, 128)
    : null;
  const now = runtimeDeps.now();

  if (mode === 'claim') {
    const claimedIds: string[] = [];
    const closedIds: string[] = [];
    const busyIds: string[] = [];
    const claimTokens: Record<string, string> = {};
    const claimExpiresAt = now + QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS;
    for (const id of messageIds) {
      const tokenToUse = (messageIds.length === 1 && providedClaimToken) ? providedClaimToken : `qcl_${randomUUID()}`;
      const outcome = await c.env.DB.transaction(async (tx) => {
        // 1. Read immutable thread_id, then lock thread row FIRST to serialize with closeQuickCollabThread.
        const meta = await tx.queryOne<{ thread_id: string | null }>(
          `SELECT thread_id
             FROM quick_collab_messages
            WHERE id = $1
              AND target_server_id = $2
            LIMIT 1`,
          [id, authResult.auth.serverId],
        );
        if (!meta) return { state: 'missing' as const };
        if (meta.thread_id) {
          const thr = await tx.queryOne<{ status: string }>(
            `SELECT status
               FROM quick_collab_threads
              WHERE thread_id = $1
              FOR UPDATE`,
            [meta.thread_id],
          );
          if (!thr || thr.status !== QUICK_COLLAB_THREAD_STATUS.ACTIVE) {
            await tx.execute(
              `UPDATE quick_collab_messages
                  SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2
                WHERE id = $3
                  AND status = $4`,
              [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
            );
            return { state: 'closed' as const };
          }
        }
        // 2. Re-read & lock message row AFTER acquiring thread lock so we never inspect a stale lease snapshot.
        const msg = await tx.queryOne<QuickCollabMessageRow>(
          `SELECT id, thread_id, status, claim_token, claim_expires_at
             FROM quick_collab_messages
            WHERE id = $1
              AND target_server_id = $2
            FOR UPDATE`,
          [id, authResult.auth.serverId],
        );
        if (!msg) return { state: 'missing' as const };
        if (msg.status === QUICK_COLLAB_MESSAGE_STATUS.DELIVERED) {
          return { state: 'claimed' as const, token: tokenToUse };
        }
        if (msg.status !== QUICK_COLLAB_MESSAGE_STATUS.PENDING) {
          return { state: 'closed' as const };
        }
        // 3. Conditional UPDATE ... RETURNING guarantees at most ONE claimant per live lease.
        const claimed = await tx.queryOne<{ id: string }>(
          `UPDATE quick_collab_messages
              SET claim_token = $1, claim_expires_at = $2, updated_at = $3
            WHERE id = $4
              AND target_server_id = $5
              AND status = $6
              AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= $3 OR claim_token = $1)
            RETURNING id`,
          [
            tokenToUse,
            claimExpiresAt,
            now,
            msg.id,
            authResult.auth.serverId,
            QUICK_COLLAB_MESSAGE_STATUS.PENDING,
          ],
        );
        if (claimed) {
          return { state: 'claimed' as const, token: tokenToUse };
        }
        return { state: 'busy' as const };
      });
      if (outcome.state === 'claimed') {
        claimedIds.push(id);
        claimTokens[id] = outcome.token;
      } else if (outcome.state === 'busy') {
        busyIds.push(id);
      } else if (outcome.state === 'closed') {
        closedIds.push(id);
      }
    }
    return c.json({
      ok: true,
      count: claimedIds.length,
      claimedIds,
      closedIds,
      busyIds,
      claimTokens,
      claimExpiresAt,
      accepted: messageIds.length === 1 ? claimedIds.length === 1 : undefined,
    });
  }

  if (mode === 'release') {
    const nextRetryAt = now + QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS;
    // Clear claim_token so the row is immediately claimable again, while retaining
    // a non-null claim_expires_at retry deadline so the sweeper keeps retrying online.
    await c.env.DB.execute(
      providedClaimToken
        ? `UPDATE quick_collab_messages
              SET claim_token = NULL, claim_expires_at = $1, updated_at = $2
            WHERE target_server_id = $3
              AND id = ANY($4::text[])
              AND status = $5
              AND claim_token = $6`
        : `UPDATE quick_collab_messages
              SET claim_token = NULL, claim_expires_at = $1, updated_at = $2
            WHERE target_server_id = $3
              AND id = ANY($4::text[])
              AND status = $5`,
      providedClaimToken
        ? [nextRetryAt, now, authResult.auth.serverId, messageIds, QUICK_COLLAB_MESSAGE_STATUS.PENDING, providedClaimToken]
        : [nextRetryAt, now, authResult.auth.serverId, messageIds, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
    );
    return c.json({ ok: true, count: messageIds.length });
  }

  // Final delivered confirmation AFTER target runtime durably accepted the message.
  let ackCount = 0;
  const closedIds: string[] = [];
  for (const id of messageIds) {
    const res = await c.env.DB.transaction(async (tx) => {
      const meta = await tx.queryOne<{ thread_id: string | null }>(
        `SELECT thread_id
           FROM quick_collab_messages
          WHERE id = $1
            AND target_server_id = $2
          LIMIT 1`,
        [id, authResult.auth.serverId],
      );
      if (!meta) return 'missing' as const;
      if (meta.thread_id) {
        const thr = await tx.queryOne<{ status: string }>(
          `SELECT status
             FROM quick_collab_threads
            WHERE thread_id = $1
            FOR UPDATE`,
          [meta.thread_id],
        );
        if (!thr || thr.status !== QUICK_COLLAB_THREAD_STATUS.ACTIVE) {
          await tx.execute(
            `UPDATE quick_collab_messages
                SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2
              WHERE id = $3
                AND status = $4`,
            [QUICK_COLLAB_MESSAGE_STATUS.EXPIRED, now, id, QUICK_COLLAB_MESSAGE_STATUS.PENDING],
          );
          return 'closed' as const;
        }
      }
      const msg = await tx.queryOne<QuickCollabMessageRow>(
        `SELECT id, thread_id, status, claim_token, claim_expires_at
           FROM quick_collab_messages
          WHERE id = $1
            AND target_server_id = $2
          FOR UPDATE`,
        [id, authResult.auth.serverId],
      );
      if (!msg) return 'missing' as const;
      if (msg.status === QUICK_COLLAB_MESSAGE_STATUS.DELIVERED) return 'ok' as const;
      if (msg.status !== QUICK_COLLAB_MESSAGE_STATUS.PENDING) return 'closed' as const;
      const updated = providedClaimToken
        ? await tx.queryOne<{ id: string }>(
            `UPDATE quick_collab_messages
                SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2
              WHERE id = $3
                AND target_server_id = $4
                AND status = $5
                AND (claim_token IS NULL OR claim_token = $6)
              RETURNING id`,
            [
              QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
              now,
              msg.id,
              authResult.auth.serverId,
              QUICK_COLLAB_MESSAGE_STATUS.PENDING,
              providedClaimToken,
            ],
          )
        : await tx.queryOne<{ id: string }>(
            `UPDATE quick_collab_messages
                SET status = $1, claim_token = NULL, claim_expires_at = NULL, updated_at = $2
              WHERE id = $3
                AND target_server_id = $4
                AND status = $5
              RETURNING id`,
            [
              QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
              now,
              msg.id,
              authResult.auth.serverId,
              QUICK_COLLAB_MESSAGE_STATUS.PENDING,
            ],
          );
      return updated ? ('ok' as const) : ('stale_lease' as const);
    });
    if (res === 'ok') ackCount += 1;
    else if (res === 'closed') closedIds.push(id);
  }
  return c.json({ ok: true, count: ackCount, closedIds });
});

// 9. Daemon-authenticated: 1-hop reply mirror back to origin window (display-only, NEVER wakes origin AI).
quickCollabRoutes.post('/mirror-reply', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }

  const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : '';
  const correlationId = typeof body.correlationId === 'string' ? body.correlationId.trim() : '';
  const originServerId = typeof body.originServerId === 'string' ? body.originServerId.trim() : '';
  const originSessionKey = typeof body.originSessionKey === 'string' ? body.originSessionKey.trim() : '';
  const fromSessionKey = typeof body.fromSessionKey === 'string' ? body.fromSessionKey.trim() : '';
  const fromServerId = typeof body.fromServerId === 'string' ? body.fromServerId.trim() : authResult.auth.serverId;
  const replyTextRaw = typeof body.replyText === 'string' ? body.replyText.trim() : '';
  const hopCount = body.hopCount === undefined ? 1 : Number(body.hopCount);

  if (hopCount !== 1) {
    return c.json({ error: QUICK_COLLAB_ERRORS.HOP_LIMIT_EXCEEDED }, 400);
  }
  if (fromServerId !== authResult.auth.serverId) {
    return c.json({ error: QUICK_COLLAB_ERRORS.MIRROR_FORBIDDEN, message: 'Server identity mismatch' }, 403);
  }
  if (!messageId || !correlationId || !originServerId || !originSessionKey || !fromSessionKey || !replyTextRaw) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }

  const replyText = clampUtf8Chars(replyTextRaw, QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);
  const now = runtimeDeps.now();

  // Atomically validate ownership, correlation binding, expiry, hop count, and single-use mirror transition.
  const existing = await c.env.DB.queryOne<QuickCollabMessageRow>(
    `SELECT *
       FROM quick_collab_messages
      WHERE id = $1
        AND correlation_id = $2
        AND origin_server_id = $3
        AND origin_session_key = $4
        AND target_server_id = $5
        AND target_session_key = $6
      LIMIT 1`,
    [messageId, correlationId, originServerId, originSessionKey, authResult.auth.serverId, fromSessionKey],
  );
  if (!existing) {
    return c.json({ error: QUICK_COLLAB_ERRORS.MIRROR_NOT_FOUND }, 404);
  }
  if (toNum(existing.expires_at) <= now) {
    return c.json({ error: QUICK_COLLAB_ERRORS.MIRROR_EXPIRED }, 410);
  }
  // Load thread context + sender server name before entering the atomic reply+wakeup transaction;
  // thread.status is re-read authoritatively under FOR UPDATE inside the transaction.
  const preloadedThreadCtx = await loadThreadContext(c.env.DB, existing, now);
  const fromServer = preloadedThreadCtx.thread
    ? await c.env.DB.queryOne<{ name: string }>(
        'SELECT name FROM servers WHERE id = $1 LIMIT 1',
        [existing.target_server_id],
      )
    : null;
  const fromServerName = fromServer?.name ?? existing.target_server_id;

  // Lock the thread row (matching flushFanInBatch lock order) and commit BOTH the reply
  // transition AND all required wakeup / host-relay rows inside ONE atomic transaction.
  // If persisting any wakeup / host-relay row fails, the source reply rolls back so retry
  // succeeds and creates exactly one delivery row (zero lost replies between transactions).
  const txOutcome = await c.env.DB.transaction(async (tx) => {
    let lockedThreadStatus: string | null = preloadedThreadCtx.thread?.status ?? null;
    if (existing.thread_id) {
      const locked = await tx.queryOne<{ status: string }>(
        `SELECT status
           FROM quick_collab_threads
          WHERE thread_id = $1
          FOR UPDATE`,
        [existing.thread_id],
      );
      lockedThreadStatus = locked?.status ?? null;
    }
    const updatedRow = await tx.queryOne<QuickCollabMessageRow>(
      `UPDATE quick_collab_messages
          SET status = $1,
              reply_text = $2,
              mirrored_at = $3,
              claim_token = NULL,
              claim_expires_at = NULL,
              updated_at = $3
        WHERE id = $4
          AND target_server_id = $5
          AND status IN ($6, $7)
          AND mirrored_at IS NULL
          AND hop_count = 1
        RETURNING *`,
      [
        QUICK_COLLAB_MESSAGE_STATUS.MIRRORED,
        replyText,
        now,
        existing.id,
        authResult.auth.serverId,
        QUICK_COLLAB_MESSAGE_STATUS.PENDING,
        QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
      ],
    );
    if (!updatedRow) {
      return null;
    }

    const threadClosedInTx = lockedThreadStatus === QUICK_COLLAB_THREAD_STATUS.CLOSED;
    const isLateAfterFanInFlush = Boolean(
      updatedRow.wake_host_on_reply && updatedRow.batch_id && updatedRow.fan_in_flushed_at != null,
    );
    const hasPendingFanIn = Boolean(
      updatedRow.wake_host_on_reply && updatedRow.batch_id && !isLateAfterFanInFlush,
    );
    const wokeTargetsInTx: string[] = [];
    const wakeupDispatches: Array<{ messageId: string; targetServerId: string; correlationId: string; threadId: string }> = [];

    if (!threadClosedInTx && lockedThreadStatus === QUICK_COLLAB_THREAD_STATUS.ACTIVE && preloadedThreadCtx.thread) {
      const isFromHost = updatedRow.target_server_id === preloadedThreadCtx.thread.host_server_id
        && updatedRow.target_session_key === preloadedThreadCtx.thread.host_session_key;
      const isPeerRelayRow = Boolean(updatedRow.batch_id && updatedRow.batch_id.startsWith('wakeup:'));
      const hostKey = `${preloadedThreadCtx.thread.host_server_id}\0${preloadedThreadCtx.thread.host_session_key}`;

      const excludeKeys = new Set<string>([`${updatedRow.target_server_id}\0${updatedRow.target_session_key}`]);
      if (hasPendingFanIn) {
        // Avoid double-waking the host when this message is included in an active fan-in batch.
        excludeKeys.add(hostKey);
      }
      const mentioned = parseQuickCollabWakeupMentions(replyText, preloadedThreadCtx.roster, excludeKeys);
      const hostMentioned = mentioned.some((m) => `${m.serverId}\0${m.sessionKey}` === hostKey);
      const shouldHostRelay = !isFromHost && !hasPendingFanIn && !hostMentioned && (isPeerRelayRow || isLateAfterFanInFlush);
      const nextTurnSeq = (toNum(updatedRow.turn_seq) || 1) + 1;

      if (mentioned.length > 0) {
        const wakeupBatchId = `wakeup:${updatedRow.id}`;
        for (const member of mentioned) {
          // Anchor ALL thread relay rows' origin to thread.host_* so every peer reply
          // mirrors directly onto the host window timeline (live, /pending, and session_history),
          // while preserving speaker attribution in originServerName/originAlias.
          const res = await insertWakeupRowInTx(
            tx,
            {
              userId: preloadedThreadCtx.thread.user_id,
              correlationId: updatedRow.correlation_id,
              threadId: preloadedThreadCtx.thread.thread_id,
              batchId: wakeupBatchId,
              turnSeq: nextTurnSeq,
              originServerId: preloadedThreadCtx.thread.host_server_id,
              originServerName: fromServerName,
              originSessionKey: preloadedThreadCtx.thread.host_session_key,
              originAlias: updatedRow.target_alias,
              targetServerId: member.serverId,
              targetSessionKey: member.sessionKey,
              targetKind: member.kind,
              targetAlias: member.alias,
              body: replyText,
              now,
            },
            { threadAlreadyLockedActive: true },
          );
          if (res.inserted && res.messageId) {
            wokeTargetsInTx.push(member.alias);
            wakeupDispatches.push({
              messageId: res.messageId,
              targetServerId: member.serverId,
              correlationId: updatedRow.correlation_id,
              threadId: preloadedThreadCtx.thread.thread_id,
            });
          }
        }
      }

      if (shouldHostRelay) {
        const speakerLabel = fromServerName && fromServerName !== updatedRow.target_alias
          ? `@${updatedRow.target_alias} (${fromServerName})`
          : `@${updatedRow.target_alias}`;
        const hostRelayBody = clampUtf8Chars(
          `Relay from ${speakerLabel}:\n${replyText}`,
          QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS,
        );
        const hostRelayRes = await insertWakeupRowInTx(
          tx,
          {
            userId: preloadedThreadCtx.thread.user_id,
            correlationId: updatedRow.correlation_id,
            threadId: preloadedThreadCtx.thread.thread_id,
            batchId: `host-relay:${updatedRow.id}`,
            turnSeq: nextTurnSeq,
            originServerId: preloadedThreadCtx.thread.host_server_id,
            originServerName: fromServerName,
            originSessionKey: preloadedThreadCtx.thread.host_session_key,
            originAlias: updatedRow.target_alias,
            targetServerId: preloadedThreadCtx.thread.host_server_id,
            targetSessionKey: preloadedThreadCtx.thread.host_session_key,
            targetKind: isQuickCollabSubSessionKey(preloadedThreadCtx.thread.host_session_key)
              ? QUICK_COLLAB_TARGET_KINDS.SUB
              : QUICK_COLLAB_TARGET_KINDS.MAIN,
            targetAlias: preloadedThreadCtx.hostLabel,
            body: hostRelayBody,
            now,
          },
          { threadAlreadyLockedActive: true },
        );
        if (hostRelayRes.inserted && hostRelayRes.messageId) {
          wokeTargetsInTx.push(preloadedThreadCtx.hostLabel);
          wakeupDispatches.push({
            messageId: hostRelayRes.messageId,
            targetServerId: preloadedThreadCtx.thread.host_server_id,
            correlationId: updatedRow.correlation_id,
            threadId: preloadedThreadCtx.thread.thread_id,
          });
        }
      }
    }

    return {
      updated: updatedRow,
      threadClosed: threadClosedInTx,
      hasPendingFanIn,
      wokeTargets: wokeTargetsInTx,
      wakeupDispatches,
    };
  });

  if (!txOutcome) {
    const current = existing.mirrored_at !== null
      ? existing
      : await c.env.DB.queryOne<QuickCollabMessageRow>(
          `SELECT *
             FROM quick_collab_messages
            WHERE id = $1
              AND correlation_id = $2
              AND origin_server_id = $3
              AND origin_session_key = $4
              AND target_server_id = $5
              AND target_session_key = $6
            LIMIT 1`,
          [messageId, correlationId, originServerId, originSessionKey, authResult.auth.serverId, fromSessionKey],
        );
    if (current && current.mirrored_at !== null && current.reply_text === replyText) {
      return c.json({ ok: true, deduplicated: true, messageId: existing.id });
    }
    return c.json({ error: QUICK_COLLAB_ERRORS.MIRROR_ALREADY_USED }, 409);
  }

  const { updated, threadClosed, hasPendingFanIn, wokeTargets, wakeupDispatches } = txOutcome;

  if (!threadClosed && preloadedThreadCtx.thread) {
    if (hasPendingFanIn && updated.batch_id) {
      const pendingBatch = await c.env.DB.queryOne<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt
           FROM quick_collab_messages
          WHERE batch_id = $1
            AND wake_host_on_reply = TRUE
            AND (reply_text IS NULL OR reply_text = '')
            AND status IN ($2, $3)
            AND expires_at > $4`,
        [updated.batch_id, QUICK_COLLAB_MESSAGE_STATUS.PENDING, QUICK_COLLAB_MESSAGE_STATUS.DELIVERED, now],
      );
      if (toNum(pendingBatch?.cnt) === 0) {
        const fanInTriggered = await flushFanInBatch(c.env.DB, updated.batch_id, 'complete');
        if (fanInTriggered) {
          wokeTargets.push(preloadedThreadCtx.hostLabel);
        }
      } else {
        armFanInTimer(c.env.DB, {
          batchId: updated.batch_id,
          threadId: preloadedThreadCtx.thread.thread_id,
          userId: preloadedThreadCtx.thread.user_id,
          originServerId: preloadedThreadCtx.thread.host_server_id,
          originSessionKey: preloadedThreadCtx.thread.host_session_key,
        });
      }
    }

    if (wakeupDispatches.length > 0) {
      await runWithConcurrency(wakeupDispatches, QUICK_COLLAB_LIMITS.DISPATCH_CONCURRENCY, async (dispatch) => {
        await notifyDispatchedWakeupRow(c.env.DB, { ...dispatch, now });
      });
    }
  }

  const localDelivered = await deliverQuickCollabMirrorReplyOnPod(c.env.DB, updated.id, originServerId, now, {
    wokeTargets,
    threadClosed,
  });
  if (!localDelivered) {
    const originServer = await c.env.DB.queryOne<CollabServerRecord>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE id = $1
        LIMIT 1`,
      [originServerId],
    );
    if (originServer && await resolveServerOnline(originServer, now)) {
      await runtimeDeps.publishNotify(c.env.DB, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.MIRROR_REPLY,
        messageId: updated.id,
        serverId: originServerId,
        correlationId,
        ...(updated.thread_id ? { threadId: updated.thread_id } : {}),
      }).catch(() => false);
    }
  }

  return c.json({
    ok: true,
    messageId: updated.id,
    deliveredLocally: localDelivered,
    ...(updated.thread_id ? { threadId: updated.thread_id } : {}),
    ...(threadClosed ? { threadClosed: true } : {}),
    wokeTargets,
  });
});

// 10. Daemon-authenticated MCP helpers: auto pull/kick (拉人/踢人) strictly scoped to caller's own window.
export async function resolveMcpQuickCollabCaller(
  c: { env: Env; req: { header: (name: string) => string | undefined }; json: (body: unknown, status?: number) => Response },
  requestedHostSessionKey: string,
): Promise<
  | { ok: true; serverId: string; actingUserId: string; hostSessionKey: string; now: number }
  | { ok: false; response: Response }
> {
  const authResult = await authenticateDaemonServer(c as never, null);
  if (!authResult.ok) return { ok: false, response: daemonAuthFailure(c as never, authResult) };
  const now = runtimeDeps.now();
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: authResult.auth.serverId,
    authUserId: authResult.auth.userId,
    authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return {
      ok: false,
      response: c.json({ error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: caller.message }, caller.status),
    };
  }
  const trimmedHost = requestedHostSessionKey.trim();
  if (!trimmedHost || trimmedHost.length > QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS) {
    return {
      ok: false,
      response: c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'hostSessionKey is required' }, 400),
    };
  }
  const hostAuth = await authorizeQuickCollabSession(c.env.DB, caller.actingUserId, authResult.auth.serverId, trimmedHost, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return {
      ok: false,
      response: c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status),
    };
  }
  // Enforce self-window isolation for participant delegated turns (cannot mutate another window's roster).
  if (
    caller.authorityKind === 'participant'
    && caller.authoritativeRootSession
    && trimmedHost !== caller.authoritativeRootSession
    && hostAuth.info.parentSession !== caller.authoritativeRootSession
  ) {
    return {
      ok: false,
      response: c.json({ error: QUICK_COLLAB_ERRORS.FORBIDDEN, message: 'Agents may only mutate their own window roster' }, 403),
    };
  }
  return {
    ok: true,
    serverId: authResult.auth.serverId,
    actingUserId: caller.actingUserId,
    hostSessionKey: trimmedHost,
    now,
  };
}

quickCollabRoutes.post('/mcp/list', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const hostSessionKey = typeof body?.hostSessionKey === 'string' ? body.hostSessionKey : '';
  const resolved = await resolveMcpQuickCollabCaller(c as never, hostSessionKey);
  if (!resolved.ok) return resolved.response;

  await ensureSameProjectMainQuickCollabAgents(c.env.DB, {
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    now: resolved.now,
    resolveOnline: resolveServerOnline,
    onAdded: async () => {
      await broadcastQuickCollabAgentsUpdated(c.env.DB, resolved.actingUserId, resolved.serverId, resolved.hostSessionKey);
    },
  });
  await syncSubordinateOrgUnitsForHost(c.env.DB, {
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    now: resolved.now,
    onAdded: async () => {
      await broadcastQuickCollabAgentsUpdated(c.env.DB, resolved.actingUserId, resolved.serverId, resolved.hostSessionKey);
    },
    resolveTarget: async (db, uid, tSrvId, tSessKey, ts) => {
      const auth = await authorizeQuickCollabSession(db, uid, tSrvId, tSessKey, ts);
      return auth.ok ? { ok: true, sessionId: auth.info.sessionId } : { ok: false };
    },
  });

  const rows = await c.env.DB.query<QuickCollabAgentRow>(
    `SELECT *
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
      ORDER BY sort_order ASC, created_at ASC`,
    [resolved.actingUserId, resolved.serverId, resolved.hostSessionKey],
  );
  const nonAdvisorRows = await filterOutHostAdvisorRows(c.env.DB, resolved.serverId, resolved.hostSessionKey, rows);
  const agents = await enrichQuickCollabAgents(c.env.DB, resolved.actingUserId, nonAdvisorRows, resolved.now);
  const includeCandidates = body?.includeCandidates === true;
  if (!includeCandidates) {
    return c.json({ agents });
  }
  const candidates = await buildCandidatesForWindow(
    c.env.DB,
    resolved.actingUserId,
    resolved.serverId,
    resolved.hostSessionKey,
    resolved.now,
  );
  const includeExternal = body?.includeExternal === true;
  if (includeExternal) {
    return c.json({ agents, candidates });
  }
  // Default MCP candidate view exposes own sub-sessions, same-project main sessions,
  // and org-unit subtree main sessions headed by the caller.
  const filteredCandidates = await filterDefaultMcpCandidates(c.env.DB, {
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    candidates,
  });
  return c.json({
    agents,
    candidates: filteredCandidates,
  });
});

quickCollabRoutes.post('/mcp/add', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey : '';
  const resolved = await resolveMcpQuickCollabCaller(c as never, hostSessionKey);
  if (!resolved.ok) return resolved.response;

  const targetSessionKey = typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
  const targetServerId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : resolved.serverId;
  const customAlias = body.customAlias === undefined || body.customAlias === null || body.customAlias === ''
    ? null
    : sanitizeQuickCollabAlias(body.customAlias);
  if (!targetSessionKey) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'targetSessionKey is required' }, 400);
  }
  if (body.customAlias !== undefined && body.customAlias !== null && body.customAlias !== '' && !customAlias) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid custom alias' }, 400);
  }
  const reasonRes = validateQuickCollabAddApprovalReason(body.reason);
  if (!reasonRes.ok) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: reasonRes.message }, 400);
  }

  // Authorize host & target FIRST (never leak existence of unauthorized sessions).
  const hostAuth = await authorizeQuickCollabSession(
    c.env.DB,
    resolved.actingUserId,
    resolved.serverId,
    resolved.hostSessionKey,
    resolved.now,
    { allowMissingHost: true },
  );
  if (!hostAuth.ok) {
    return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
  }
  const targetAuth = await authorizeQuickCollabSession(
    c.env.DB,
    resolved.actingUserId,
    targetServerId,
    targetSessionKey,
    resolved.now,
  );
  if (!targetAuth.ok) {
    return c.json({ error: targetAuth.error, message: targetAuth.message }, targetAuth.status);
  }

  // Strict 3-tier gate (no allowExternal/force AI bypass parameter exists):
  // Tier 1: Own sub-session under the current local Brain -> allow directly.
  const isOwnSubSession = isOwnQuickCollabSubSession({
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    targetServerId,
    targetKind: targetAuth.info.kind,
    targetParentSession: targetAuth.info.parentSession,
  });
  // Tier 2: Same-project main session (authoritative match; never auto-allows external sub-sessions).
  const isSameProjMain =
    !isOwnSubSession
    && targetAuth.info.kind === QUICK_COLLAB_TARGET_KINDS.MAIN
    && await isSameProjectMainSession(
      c.env.DB,
      resolved.serverId,
      resolved.hostSessionKey,
      targetServerId,
      targetSessionKey,
    );
  // Tier 2b: Main session inside an org-unit subtree headed by this caller (same user).
  const isSubtreeHeadTarget =
    !isOwnSubSession
    && !isSameProjMain
    && targetAuth.info.kind === QUICK_COLLAB_TARGET_KINDS.MAIN
    && await isAuthorizedOrgUnitHeadMainTarget(c.env.DB, {
      userId: resolved.actingUserId,
      hostServerId: resolved.serverId,
      hostSessionKey: resolved.hostSessionKey,
      targetServerId,
      targetSessionKey,
    });

  if (isOwnSubSession || isSameProjMain || isSubtreeHeadTarget) {
    const res = await addQuickCollabAgentRecord(c.env.DB, {
      userId: resolved.actingUserId,
      hostServerId: resolved.serverId,
      hostSessionKey: resolved.hostSessionKey,
      targetServerId,
      targetSessionKey,
      customAlias,
      now: resolved.now,
    });
    if (!res.ok) {
      return c.json({ error: res.error, message: res.message }, res.status);
    }
    return c.json({ agent: res.agent, ...(res.duplicated ? { duplicated: true } : {}), count: res.count });
  }

  // Tier 3: Cross-project main session or any foreign sub-session -> persistent human approval card + push.
  const { approval, reused } = await createOrReuseQuickCollabAddApproval(c.env.DB, c.env, {
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostServerName: hostAuth.info.access.server.name ?? null,
    hostSessionKey: resolved.hostSessionKey,
    hostLabel: hostAuth.info.defaultName ?? null,
    targetServerId,
    targetServerName: targetAuth.info.access.server.name ?? null,
    targetSessionKey,
    targetKind: targetAuth.info.kind,
    targetProjectName: targetAuth.info.projectName ?? null,
    targetLabel: targetAuth.info.defaultName ?? null,
    customAlias,
    reason: reasonRes.reason,
    now: resolved.now,
  });
  return c.json({
    pendingApproval: true,
    reused,
    approval,
    message: 'Human approval requested via Web/mobile push card. Wait for the user to approve before @-mentioning this external session, or create your own dedicated sub-session with a real session identity via session_create(kind="sub", label=..., identity="...", pin=true).',
  }, 202);
});

quickCollabRoutes.post('/mcp/remove', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey : '';
  const resolved = await resolveMcpQuickCollabCaller(c as never, hostSessionKey);
  if (!resolved.ok) return resolved.response;

  const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  const targetSessionKey = typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
  const targetServerId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : resolved.serverId;
  const alias = sanitizeQuickCollabAlias(body.alias);

  if (!agentId && !targetSessionKey && !alias) {
    return c.json(
      { error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'agentId, targetSessionKey, or alias is required' },
      400,
    );
  }

  let matchRow: QuickCollabAgentRow | null = null;
  if (agentId) {
    matchRow = await c.env.DB.queryOne<QuickCollabAgentRow>(
      `SELECT *
         FROM quick_collab_agents
        WHERE id = $1
          AND user_id = $2
          AND host_server_id = $3
          AND host_session_key = $4
        LIMIT 1`,
      [agentId, resolved.actingUserId, resolved.serverId, resolved.hostSessionKey],
    );
  } else if (targetSessionKey) {
    matchRow = await c.env.DB.queryOne<QuickCollabAgentRow>(
      `SELECT *
         FROM quick_collab_agents
        WHERE user_id = $1
          AND host_server_id = $2
          AND host_session_key = $3
          AND target_server_id = $4
          AND target_session_key = $5
        LIMIT 1`,
      [resolved.actingUserId, resolved.serverId, resolved.hostSessionKey, targetServerId, targetSessionKey],
    );
  } else if (alias) {
    const rows = await c.env.DB.query<QuickCollabAgentRow>(
      `SELECT *
         FROM quick_collab_agents
        WHERE user_id = $1
          AND host_server_id = $2
          AND host_session_key = $3`,
      [resolved.actingUserId, resolved.serverId, resolved.hostSessionKey],
    );
    const enriched = await enrichQuickCollabAgents(c.env.DB, resolved.actingUserId, rows, resolved.now);
    const lowerAlias = alias.toLowerCase();
    const hit = enriched.find((a) => (
      a.effectiveAlias.toLowerCase() === lowerAlias
      || a.defaultName.toLowerCase() === lowerAlias
    ));
    if (hit) {
      matchRow = rows.find((r) => r.id === hit.id) ?? null;
    }
  }

  if (!matchRow) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Quick-collab agent not found in this window' }, 404);
  }

  const deleted = await removeQuickCollabAgentWithDismissal(c.env.DB, {
    id: matchRow.id,
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    now: resolved.now,
  });
  if (!deleted) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND }, 404);
  }
  const count = await broadcastQuickCollabAgentsUpdated(
    c.env.DB,
    resolved.actingUserId,
    resolved.serverId,
    resolved.hostSessionKey,
  );
  return c.json({
    ok: true,
    id: deleted.id,
    removedAlias: matchRow.custom_alias ?? matchRow.target_session_key,
    count,
  });
});

// 13. Daemon-authenticated MCP send: supports single target, all=true broadcast, wakeHostOnReply fan-in, and closeThread=true.
quickCollabRoutes.post('/mcp/send', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey : '';
  const resolved = await resolveMcpQuickCollabCaller(c, hostSessionKey);
  if (!resolved.ok) return resolved.response;

  const requestedThreadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : undefined;
  const closeThread = body.closeThread === true;
  if (closeThread) {
    if (!requestedThreadId) {
      return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'threadId is required when closeThread=true' }, 400);
    }
    const closed = await closeQuickCollabThread(c.env.DB, {
      threadId: requestedThreadId,
      userId: resolved.actingUserId,
      hostServerId: resolved.serverId,
      hostSessionKey: resolved.hostSessionKey,
      closedBy: `host:${resolved.hostSessionKey}`,
      closedReason: 'host_closed',
      now: resolved.now,
    });
    if (!closed) {
      return c.json({ error: QUICK_COLLAB_ERRORS.THREAD_NOT_FOUND }, 404);
    }
    return c.json({ threadId: closed.thread_id, closed: true });
  }

  const all = body.all === true;
  const council = body.council === true;
  const wakeHostOnReply = body.wakeHostOnReply !== false;
  const messageBody = typeof body.message === 'string' ? body.message.trim() : '';
  const targetSessionKey = typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
  const targetServerId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : resolved.serverId;
  const alias = sanitizeQuickCollabAlias(body.alias) ?? undefined;

  if (!messageBody) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'message is required' }, 400);
  }
  if (all && council) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Cannot set both all and council' }, 400);
  }
  if (!all && !council && !targetSessionKey) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'targetSessionKey is required unless all=true or council=true' }, 400);
  }

  const rawSnapshotTargets = all && !council && Array.isArray(body.targets) && body.targets.length > 0 ? body.targets : undefined;
  const normalizedOriginAttachments = normalizeOriginAttachmentsInput(body.originAttachments);
  if (!normalizedOriginAttachments.ok) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: normalizedOriginAttachments.message }, 400);
  }
  const outcome = await executeQuickCollabSendBatch(c.env.DB, {
    userId: resolved.actingUserId,
    hostServerId: resolved.serverId,
    hostSessionKey: resolved.hostSessionKey,
    messageBody,
    bodyByServer: body.bodyByServer,
    originAttachments: normalizedOriginAttachments.value,
    all,
    council,
    wakeHostOnReply,
    requestedThreadId,
    rawTargets: council
      ? undefined
      : all
        ? rawSnapshotTargets
        : [{ serverId: targetServerId, sessionKey: targetSessionKey, ...(alias ? { alias } : {}) }],
    now: resolved.now,
  });
  if (!outcome.ok) {
    return c.json(
      {
        error: outcome.error,
        ...(outcome.message ? { message: outcome.message } : {}),
      },
      outcome.status,
    );
  }
  const first = outcome.response.results[0];
  const anyDelivered = outcome.response.results.some((r) => r.status === QUICK_COLLAB_SEND_STATUS.DELIVERED);
  return c.json({
    correlationId: outcome.response.correlationId,
    ...(first ? { messageId: first.messageId } : {}),
    ...(outcome.response.threadId ? { threadId: outcome.response.threadId } : {}),
    ...(outcome.response.batchId ? { batchId: outcome.response.batchId } : {}),
    deliveryStatus: anyDelivered ? QUICK_COLLAB_SEND_STATUS.DELIVERED : (first?.status ?? QUICK_COLLAB_SEND_STATUS.QUEUED),
  });
});
