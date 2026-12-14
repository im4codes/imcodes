import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import { isSharedOrContributedServer } from '../security/server-share-boundary.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  cancelPendingCollabHistory,
  registerPendingCollabHistory,
} from '../ws/collab-history-registry.js';
import { daemonPodRebalancer, setDefaultCollabNotifyHandler } from '../ws/daemon-pod-rebalance.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  COLLAB_MESSAGE_STATUS,
  COLLAB_SEND_OUTCOMES,
  COLLAB_WS_MSG,
  buildCollabCallerProjectKeys,
  buildCollabServerQuotaSummary,
  collabUtf8ByteLength,
  doesSessionMatchProject,
  isEligibleCollabTargetSession,
  isValidCollabHistoryKind,
  normalizeCollabProjectName,
  resolveSessionProjectKeys,
  type CollabDeliverPayload,
  type CollabErrorCode,
  type CollabPendingCursor,
  type CollabQuotaObservationInput,
  type CollabSelfServerSummary,
  type CollabTargetServer,
  type CollabTargetSession,
  type CollabTaskSummary,
} from '../../../shared/cross-server-collab.js';
import { isExecutionCloneRow } from '../db/queries.js';
import {
  coerceProviderQuotaMeta,
  sanitizeProviderQuotaText,
  type ProviderQuotaMeta,
} from '../../../shared/provider-quota.js';

interface CollabServerRow {
  id: string;
  node_id?: string | null;
  user_id: string;
  name: string;
  node_role?: string | null;
  revoked_at?: number | null;
  status: string;
  last_heartbeat_at: number | null;
}

interface CollabSessionRow {
  server_id: string;
  name: string;
  project_name: string;
  project_dir: string;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  updated_at?: number | string | null;
}

interface CollabSubSessionQuotaRow {
  server_id: string;
  type: string;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  updated_at?: number | string | null;
  execution_clone_metadata?: Record<string, unknown> | string | null;
}

interface CollabTaskSummaryRow {
  server_id: string;
  task_id: string;
  project_name: string;
  brain_session: string;
  brain_label: string;
  title: string;
  status: string;
  round: number;
  checklist_total: number;
  checklist_implemented: number;
  checklist_audited: number;
  live_summary: string | null;
  is_terminal: boolean | number;
  needs_attention: boolean | number;
  updated_at: number | string;
}

export interface CollabMessageRow {
  id: string;
  user_id: string;
  from_server_id: string;
  from_server_name: string;
  from_session: string;
  from_project: string;
  to_server_id: string;
  to_session: string;
  to_project: string;
  correlation_id: string;
  reply_to_message_id: string | null;
  reply_to_session?: string | null;
  idempotency_key: string | null;
  body: string;
  status: string;
  created_at: number | string;
  delivered_at: number | string | null;
  expires_at: number | string;
}

export type ServerEligibilityResult =
  | { ok: true; server: CollabServerRow }
  | { ok: false; status: 403 | 404; error: CollabErrorCode; message: string };

export function rowToCollabDeliverPayload(row: CollabMessageRow): CollabDeliverPayload {
  return {
    messageId: row.id,
    correlationId: row.correlation_id,
    replyToMessageId: row.reply_to_message_id ?? null,
    replyToSession: row.reply_to_session ?? null,
    fromServerId: row.from_server_id,
    fromServerName: row.from_server_name,
    fromSession: row.from_session,
    fromProject: row.from_project ?? '',
    toServerId: row.to_server_id,
    toSession: row.to_session,
    toProject: row.to_project ?? '',
    body: row.body,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Fail-closed eligibility guard for same-account private cross-machine collaboration.
 * Refuses any server that is controlled, revoked, owned by a different user, or exposed
 * via server_shares / session_shares / sub_session_shares / multi-user machine_groups.
 */
export async function assertPrivateCollabServerEligible(
  db: Database,
  serverId: string,
  userId: string,
  roleInCheck: 'source' | 'target',
  now = Date.now(),
): Promise<ServerEligibilityResult> {
  if (!serverId || !userId) {
    return {
      ok: false,
      status: 404,
      error: COLLAB_ERRORS.TARGET_NOT_FOUND,
      message: 'Server not found',
    };
  }
  const row = await db.queryOne<CollabServerRow>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [serverId],
  );
  if (!row || row.revoked_at != null || row.user_id !== userId) {
    return {
      ok: false,
      status: 404,
      error: COLLAB_ERRORS.TARGET_NOT_FOUND,
      message: 'Target private server not found',
    };
  }
  if (row.node_role === NODE_ROLE.CONTROLLED) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.CONTROLLED_BLOCKED,
      message: 'Controlled nodes cannot participate in cross-machine collaboration',
    };
  }
  if (await isSharedOrContributedServer(db, row.id, now)) {
    return {
      ok: false,
      status: 403,
      error: roleInCheck === 'source'
        ? COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
        : COLLAB_ERRORS.TARGET_SHARED_BLOCKED,
      message: roleInCheck === 'source'
        ? 'Shared source devices cannot initiate cross-machine collaboration'
        : 'Shared target devices cannot participate in cross-machine collaboration',
    };
  }
  return { ok: true, server: row };
}

async function listEligiblePrivateServersForUser(
  db: Database,
  userId: string,
  excludeServerId: string,
  now = Date.now(),
): Promise<CollabServerRow[]> {
  const rows = await db.query<CollabServerRow>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE user_id = $1
        AND revoked_at IS NULL
        AND (node_role IS NULL OR node_role <> $2)
      ORDER BY created_at ASC`,
    [userId, NODE_ROLE.CONTROLLED],
  );
  const eligible: CollabServerRow[] = [];
  for (const row of rows) {
    if (row.user_id !== userId) continue;
    if (row.revoked_at != null) continue;
    if (row.node_role === NODE_ROLE.CONTROLLED) continue;
    if (row.id === excludeServerId) continue;
    if (await isSharedOrContributedServer(db, row.id, now)) continue;
    eligible.push(row);
  }
  return eligible;
}

async function resolveServerOnline(server: CollabServerRow, now: number): Promise<boolean> {
  if (WsBridge.get(server.id).isDaemonConnected()) {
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

function matchesServerFilter(server: CollabServerRow, filter: string | null): boolean {
  if (!filter) return true;
  if (server.id === filter) return true;
  return server.name.trim().toLowerCase() === filter.toLowerCase();
}

async function resolvePrivateTargetServerByRef(
  db: Database,
  userId: string,
  sourceServerId: string,
  targetRef: string,
  now = Date.now(),
): Promise<
  | { ok: true; server: CollabServerRow }
  | { ok: false; status: 400 | 403 | 404 | 409; error: CollabErrorCode; message: string }
> {
  const rows = await db.query<CollabServerRow>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE user_id = $1
        AND revoked_at IS NULL`,
    [userId],
  );
  const exactIdMatches = rows.filter((s) => s.user_id === userId && s.revoked_at == null && s.id === targetRef);
  const matches = exactIdMatches.length > 0
    ? exactIdMatches
    : rows.filter((s) =>
        s.user_id === userId
        && s.revoked_at == null
        && s.name.trim().toLowerCase() === targetRef.toLowerCase(),
      );

  if (matches.length === 0) {
    return {
      ok: false,
      status: 404,
      error: COLLAB_ERRORS.TARGET_NOT_FOUND,
      message: `Target server "${targetRef}" not found`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
      message: `Multiple servers named "${targetRef}"; specify exact serverId`,
    };
  }
  const candidate = matches[0]!;
  if (candidate.id === sourceServerId) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'targetServer must be a different server; use send_message for local sessions',
    };
  }
  return assertPrivateCollabServerEligible(db, candidate.id, userId, 'target', now);
}

interface ResolvedTargetSpec {
  explicitTargetId: string | null;
  targetNameOrRef: string | null;
  stickyQueryServerId: string | null;
}

async function resolveCollabTargetServerInput(
  db: Database,
  userId: string,
  sourceServerId: string,
  spec: ResolvedTargetSpec,
  now = Date.now(),
): Promise<
  | { ok: true; server: CollabServerRow }
  | { ok: false; status: 400 | 403 | 404 | 409; error: CollabErrorCode; message: string }
> {
  if (spec.explicitTargetId) {
    const rows = await db.query<CollabServerRow>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE user_id = $1
          AND revoked_at IS NULL`,
      [userId],
    );
    const candidate = rows.find((s) => s.user_id === userId && s.revoked_at == null && s.id === spec.explicitTargetId);
    if (!candidate) {
      return {
        ok: false,
        status: 404,
        error: COLLAB_ERRORS.TARGET_NOT_FOUND,
        message: `Target server "${spec.explicitTargetId}" not found`,
      };
    }
    if (candidate.id === sourceServerId) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'targetServer must be a different server; use send_message for local sessions',
      };
    }
    const eligible = await assertPrivateCollabServerEligible(db, candidate.id, userId, 'target', now);
    if (!eligible.ok) return eligible;
    const server = eligible.server;
    if (
      spec.targetNameOrRef
      && spec.targetNameOrRef !== server.id
      && spec.targetNameOrRef.trim().toLowerCase() !== server.name.trim().toLowerCase()
    ) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'targetServer does not match targetServerId',
      };
    }
    if (spec.stickyQueryServerId && spec.stickyQueryServerId !== server.id) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'serverId query does not match targetServerId',
      };
    }
    return { ok: true, server };
  }

  const targetRef = spec.targetNameOrRef ?? spec.stickyQueryServerId;
  if (!targetRef) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'targetServer or targetServerId is required',
    };
  }
  const targetResult = await resolvePrivateTargetServerByRef(db, userId, sourceServerId, targetRef, now);
  if (!targetResult.ok) return targetResult;
  const server = targetResult.server;
  if (
    spec.stickyQueryServerId
    && spec.stickyQueryServerId !== server.id
    && spec.stickyQueryServerId.trim().toLowerCase() !== server.name.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'serverId query does not match resolved targetServer',
    };
  }
  return { ok: true, server };
}

type TargetSessionResolutionResult =
  | { ok: true; session: CollabSessionRow }
  | {
      ok: false;
      status: 404 | 409;
      error: CollabErrorCode;
      message: string;
      candidates?: Array<{ name: string; projectName: string; projectDir: string }>;
    };

async function resolveCollabTargetSession(
  db: Database,
  targetServer: CollabServerRow,
  requestedSession: string | null,
  requestedProjectKeys: readonly string[],
  requestedProject: string | null,
): Promise<TargetSessionResolutionResult> {
  const rawSessions = await db.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1
      ORDER BY created_at ASC`,
    [targetServer.id],
  );
  const eligibleSessions = rawSessions.filter((s) =>
    isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label }),
  );

  if (requestedSession) {
    const resolved = eligibleSessions.find((s) => s.name === requestedSession);
    if (!resolved) {
      return {
        ok: false,
        status: 404,
        error: COLLAB_ERRORS.SESSION_NOT_FOUND,
        message: `Session "${requestedSession}" not found on server "${targetServer.name}"`,
      };
    }
    return { ok: true, session: resolved };
  }

  const projectMatches = requestedProjectKeys.length > 0
    ? eligibleSessions.filter((s) =>
        doesSessionMatchProject({ projectName: s.project_name, projectDir: s.project_dir }, requestedProjectKeys),
      )
    : eligibleSessions;
  const brainMatches = projectMatches.filter((s) => s.role === 'brain' || s.name.endsWith('_brain'));
  if (brainMatches.length === 1) {
    return { ok: true, session: brainMatches[0]! };
  }
  if (brainMatches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: COLLAB_ERRORS.SESSION_AMBIGUOUS,
      message: `Multiple Brain sessions matched on server "${targetServer.name}" (${brainMatches.map((s) => s.name).join(', ')}); pass targetSession explicitly`,
      candidates: brainMatches.map((s) => ({ name: s.name, projectName: s.project_name, projectDir: s.project_dir })),
    };
  }
  if (projectMatches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: COLLAB_ERRORS.SESSION_AMBIGUOUS,
      message: `Multiple sessions matched on server "${targetServer.name}" (${projectMatches.map((s) => s.name).join(', ')}); pass targetSession explicitly`,
      candidates: projectMatches.map((s) => ({ name: s.name, projectName: s.project_name, projectDir: s.project_dir })),
    };
  }
  return {
    ok: false,
    status: 404,
    error: COLLAB_ERRORS.SESSION_NOT_FOUND,
    message: requestedProject
      ? `No Brain session matching project "${requestedProject}" found on server "${targetServer.name}"`
      : `No Brain session found on server "${targetServer.name}"`,
    ...(projectMatches.length === 1 ? {
      candidates: projectMatches.map((s) => ({ name: s.name, projectName: s.project_name, projectDir: s.project_dir })),
    } : {}),
  };
}

let collabHistoryTimeoutMsOverride: number | null = null;
export function setCollabHistoryTimeoutForTests(timeoutMs: number | null): void {
  collabHistoryTimeoutMsOverride = timeoutMs;
}

type PersistedRowEligibility =
  | { ok: true; sourceServer: CollabServerRow; targetServer: CollabServerRow }
  | {
      ok: false;
      reason: 'not_pending' | 'expired' | 'ineligible';
      failedCheck?: Extract<ServerEligibilityResult, { ok: false }>;
    };

async function verifyPersistedRowDeliveryEligibility(
  db: Database,
  row: CollabMessageRow,
  now: number,
): Promise<PersistedRowEligibility> {
  if (row.status !== COLLAB_MESSAGE_STATUS.PENDING) {
    return { ok: false, reason: 'not_pending' };
  }
  if (Number(row.expires_at) <= now) {
    return { ok: false, reason: 'expired' };
  }
  const [sourceCheck, targetCheck] = await Promise.all([
    assertPrivateCollabServerEligible(db, row.from_server_id, row.user_id, 'source', now),
    assertPrivateCollabServerEligible(db, row.to_server_id, row.user_id, 'target', now),
  ]);
  if (!sourceCheck.ok) {
    return { ok: false, reason: 'ineligible', failedCheck: sourceCheck };
  }
  if (!targetCheck.ok) {
    return { ok: false, reason: 'ineligible', failedCheck: targetCheck };
  }
  return { ok: true, sourceServer: sourceCheck.server, targetServer: targetCheck.server };
}

async function resolveReplyToSessionOnSource(
  db: Database,
  fromServerId: string,
  fromSession: string,
  callerProjectKeys: readonly string[],
): Promise<string | null> {
  const rawSessions = await db.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1
      ORDER BY created_at ASC`,
    [fromServerId],
  );
  const exactSession = rawSessions.find((s) => s.name === fromSession);
  if (exactSession) {
    if (isEligibleCollabTargetSession({
      name: exactSession.name,
      role: exactSession.role,
      label: exactSession.label,
    })) {
      return exactSession.name;
    }
  } else if (!/^deck_.+_w\d+$/u.test(fromSession) && isEligibleCollabTargetSession({ name: fromSession })) {
    return fromSession;
  }

  const eligible = rawSessions.filter((s) =>
    isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label }),
  );
  if (eligible.length === 0) return null;

  const subRow = await db.queryOne<{ parent_session?: string | null }>(
    `SELECT parent_session
       FROM sub_sessions
      WHERE server_id = $1
        AND name = $2
      LIMIT 1`,
    [fromServerId, fromSession],
  );
  if (subRow?.parent_session) {
    const parent = eligible.find((s) => s.name === subRow.parent_session);
    if (parent) return parent.name;
  }

  const effectiveProjectKeys = callerProjectKeys.length > 0
    ? callerProjectKeys
    : exactSession
      ? resolveSessionProjectKeys({ projectName: exactSession.project_name, projectDir: exactSession.project_dir })
      : [];
  const projectMatches = effectiveProjectKeys.length > 0
    ? eligible.filter((s) => doesSessionMatchProject({ projectName: s.project_name, projectDir: s.project_dir }, effectiveProjectKeys))
    : eligible;
  const brains = projectMatches.filter((s) => s.role === 'brain' || s.name.endsWith('_brain'));
  if (brains.length === 1) return brains[0]!.name;
  return null;
}

const DEFAULT_SERVER_DELIVERY_RETRY_DELAYS_MS = [250, 1_000, 3_000, 8_000] as const;
const DEFAULT_ONLINE_ACK_WATCHDOG_DELAYS_MS = [1_500, 4_000, 10_000] as const;
let serverDeliveryRetryDelaysOverride: readonly number[] | null = null;
const pendingServerDeliveryTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function setCollabDeliveryRetryDelaysForTests(delays: readonly number[] | null): void {
  serverDeliveryRetryDelaysOverride = delays;
}

export function cancelCollabDeliveryRetriesForTests(): void {
  for (const timer of pendingServerDeliveryTimers.values()) {
    clearTimeout(timer);
  }
  pendingServerDeliveryTimers.clear();
}

function clearPendingCollabDeliveryTimer(messageId: string): void {
  const existing = pendingServerDeliveryTimers.get(messageId);
  if (existing) {
    clearTimeout(existing);
    pendingServerDeliveryTimers.delete(messageId);
  }
}

export function scheduleCollabDeliveryRetry(
  db: Database,
  messageId: string,
  toServerId: string,
  attempt = 0,
  options?: { waitForAck?: boolean },
): void {
  if (pendingServerDeliveryTimers.has(messageId)) return;
  const delays = serverDeliveryRetryDelaysOverride
    ?? (options?.waitForAck ? DEFAULT_ONLINE_ACK_WATCHDOG_DELAYS_MS : DEFAULT_SERVER_DELIVERY_RETRY_DELAYS_MS);
  if (attempt >= delays.length) return;
  const delayMs = Math.max(1, delays[attempt]!);
  const timer = setTimeout(() => {
    pendingServerDeliveryTimers.delete(messageId);
    void retryPersistedCollabDelivery(db, messageId, toServerId, attempt, options);
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  pendingServerDeliveryTimers.set(messageId, timer);
}

async function retryPersistedCollabDelivery(
  db: Database,
  messageId: string,
  toServerId: string,
  attempt: number,
  options?: { waitForAck?: boolean },
): Promise<void> {
  const now = Date.now();
  let row: CollabMessageRow | null;
  let eligibility: Awaited<ReturnType<typeof verifyPersistedRowDeliveryEligibility>>;
  try {
    row = await db.queryOne<CollabMessageRow>(
      `SELECT *
         FROM cross_server_collab_messages
        WHERE id = $1
          AND to_server_id = $2
          AND status = $3
          AND expires_at > $4
        LIMIT 1`,
      [messageId, toServerId, COLLAB_MESSAGE_STATUS.PENDING, now],
    );
    if (!row) return;
    eligibility = await verifyPersistedRowDeliveryEligibility(db, row, now);
  } catch (err) {
    logger.warn({ err, messageId, toServerId, attempt }, 'collab delivery retry transient DB read error; rescheduling');
    scheduleCollabDeliveryRetry(db, messageId, toServerId, attempt + 1, options);
    return;
  }
  if (!eligibility.ok || !('targetServer' in eligibility)) return;

  const localBridge = WsBridge.get(toServerId);
  if (localBridge.isDaemonConnected()) {
    const sent = localBridge.trySendCollabDeliver({
      type: COLLAB_WS_MSG.DELIVER,
      message: rowToCollabDeliverPayload(row),
    });
    if (sent) {
      // Keep bounded ACK watchdog armed until ackCollabMessage cancels it or delays exhaust.
      scheduleCollabDeliveryRetry(db, messageId, toServerId, attempt + 1, { waitForAck: true });
    } else {
      scheduleCollabDeliveryRetry(db, messageId, toServerId, attempt + 1);
    }
    return;
  }

  let online = false;
  try {
    online = await resolveServerOnline(eligibility.targetServer, now);
  } catch (err) {
    logger.warn({ err, messageId, toServerId, attempt }, 'collab delivery retry online check error; rescheduling');
    scheduleCollabDeliveryRetry(db, messageId, toServerId, attempt + 1, options);
    return;
  }
  if (!online) {
    // Target went offline; reconnect drain will deliver when it returns.
    return;
  }
  const notified = await daemonPodRebalancer.publishCollabNotify(db, {
    messageId,
    toServerId,
  }).catch((err) => {
    logger.warn({ err, messageId, toServerId, attempt }, 'collab notify retry publish failed');
    return false;
  });
  scheduleCollabDeliveryRetry(db, messageId, toServerId, attempt + 1, notified ? { waitForAck: true } : undefined);
}

/** Deliver one persisted pending message directly if target daemon is connected on this pod. */
export async function deliverPendingCollabMessageOnPod(
  db: Database,
  messageId: string,
  toServerId: string,
  now = Date.now(),
): Promise<boolean> {
  const bridge = WsBridge.get(toServerId);
  if (!bridge.isDaemonConnected()) return false;
  const row = await db.queryOne<CollabMessageRow>(
    `SELECT *
       FROM cross_server_collab_messages
      WHERE id = $1
        AND to_server_id = $2
        AND status = $3
        AND expires_at > $4
      LIMIT 1`,
    [messageId, toServerId, COLLAB_MESSAGE_STATUS.PENDING, now],
  );
  if (!row) return false;
  const eligibility = await verifyPersistedRowDeliveryEligibility(db, row, now);
  if (!eligibility.ok) return false;
  const sent = bridge.trySendCollabDeliver({
    type: COLLAB_WS_MSG.DELIVER,
    message: rowToCollabDeliverPayload(row),
  });
  if (sent) {
    scheduleCollabDeliveryRetry(db, messageId, toServerId, 0, { waitForAck: true });
  }
  return sent;
}

async function queryPendingRowsPage(
  db: Database,
  serverId: string,
  now: number,
  limit: number,
  cursor: CollabPendingCursor | null,
): Promise<CollabMessageRow[]> {
  if (cursor) {
    return db.query<CollabMessageRow>(
      `SELECT *
         FROM cross_server_collab_messages
        WHERE to_server_id = $1
          AND status = $2
          AND expires_at > $3
          AND (created_at > $5 OR (created_at = $5 AND id > $6))
        ORDER BY created_at ASC, id ASC
        LIMIT $4`,
      [serverId, COLLAB_MESSAGE_STATUS.PENDING, now, limit, cursor.createdAt, cursor.id],
    );
  }
  return db.query<CollabMessageRow>(
    `SELECT *
       FROM cross_server_collab_messages
      WHERE to_server_id = $1
        AND status = $2
        AND expires_at > $3
      ORDER BY created_at ASC, id ASC
      LIMIT $4`,
    [serverId, COLLAB_MESSAGE_STATUS.PENDING, now, limit],
  );
}

/** Drain pending non-expired messages across all pages on daemon WS auth/reconnect for eligible private servers. */
export async function drainPendingCollabMessagesForServer(
  db: Database,
  serverId: string,
  expectedGeneration?: number,
  now?: number,
  pageSize = COLLAB_LIMITS.DEFAULT_PENDING_LIMIT,
  initialCursor: CollabPendingCursor | null = null,
  maxPages = 100,
): Promise<number> {
  const useWallClock = now === undefined;
  const effectiveNow = now ?? Date.now();
  const bridge = WsBridge.get(serverId);
  if (!bridge.isDaemonConnected()) return 0;
  const serverRow = await db.queryOne<CollabServerRow>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [serverId],
  );
  if (!serverRow) return 0;
  const targetCheck = await assertPrivateCollabServerEligible(db, serverId, serverRow.user_id, 'target', effectiveNow);
  if (!targetCheck.ok) return 0;

  let sentCount = 0;
  let cursor: CollabPendingCursor | null = initialCursor;
  const cappedPages = Math.max(1, maxPages);
  let hasMorePages = false;
  for (let page = 0; page < cappedPages; page += 1) {
    const rows = await queryPendingRowsPage(db, serverId, effectiveNow, pageSize, cursor);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (row.user_id !== serverRow.user_id) continue;
      const eligibility = await verifyPersistedRowDeliveryEligibility(db, row, effectiveNow);
      if (!eligibility.ok) continue;
      const pushed = bridge.trySendCollabDeliver(
        { type: COLLAB_WS_MSG.DELIVER, message: rowToCollabDeliverPayload(row) },
        expectedGeneration,
      );
      if (!pushed) return sentCount;
      sentCount += 1;
    }
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1]!;
    cursor = { createdAt: Number(last.created_at), id: last.id };
    if (page === cappedPages - 1) {
      hasMorePages = true;
    }
  }
  if (hasMorePages && cursor && bridge.isDaemonConnected()) {
    const resumeCursor = cursor;
    const continuationKey = `drain:${serverId}:${resumeCursor.createdAt}:${resumeCursor.id}`;
    if (!pendingServerDeliveryTimers.has(continuationKey)) {
      const timer = setTimeout(() => {
        pendingServerDeliveryTimers.delete(continuationKey);
        if (!WsBridge.get(serverId).isDaemonConnected()) return;
        void drainPendingCollabMessagesForServer(
          db,
          serverId,
          expectedGeneration,
          useWallClock ? undefined : effectiveNow,
          pageSize,
          resumeCursor,
          cappedPages,
        ).catch((err) => {
          logger.warn({ err, serverId }, 'Pending collab continuation drain failed');
        });
      }, 10);
      if (typeof timer.unref === 'function') timer.unref();
      pendingServerDeliveryTimers.set(continuationKey, timer);
    }
  }
  return sentCount;
}

export async function ackCollabMessage(
  db: Database,
  messageId: string,
  toServerId: string,
  now = Date.now(),
): Promise<{ found: boolean; status?: string }> {
  const updated = await db.queryOne<{ id: string; status: string }>(
    `UPDATE cross_server_collab_messages
        SET status = $1,
            delivered_at = COALESCE(delivered_at, $2)
      WHERE id = $3
        AND to_server_id = $4
      RETURNING id, status`,
    [COLLAB_MESSAGE_STATUS.DELIVERED, now, messageId, toServerId],
  );
  if (!updated) return { found: false };
  clearPendingCollabDeliveryTimer(messageId);
  return { found: true, status: updated.status };
}

function parseQueryString(raw: string | undefined, maxChars: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

export const collabRoutes = new Hono<{ Bindings: Env }>();

async function loadServerQuotaObservations(
  db: Database,
  serverId: string,
  prefetchedSessions?: readonly CollabSessionRow[],
): Promise<CollabQuotaObservationInput[]> {
  const sessionRows = prefetchedSessions ?? await db.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state,
            quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at
       FROM sessions
      WHERE server_id = $1
      ORDER BY created_at ASC`,
    [serverId],
  );
  const subRows = await db.query<CollabSubSessionQuotaRow>(
    `SELECT server_id, type, quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at, execution_clone_metadata
       FROM sub_sessions
      WHERE server_id = $1
        AND closed_at IS NULL
      ORDER BY created_at ASC`,
    [serverId],
  );
  const observations: CollabQuotaObservationInput[] = [];
  for (const s of sessionRows) {
    observations.push({
      agentType: s.agent_type,
      quotaLabel: s.quota_label ?? null,
      quotaUsageLabel: s.quota_usage_label ?? null,
      quotaMeta: s.quota_meta ?? null,
      quotaUpdatedAt: s.quota_updated_at ?? null,
      sessionUpdatedAt: s.updated_at ?? null,
    });
  }
  for (const sub of subRows) {
    if (isExecutionCloneRow({ execution_clone_metadata: sub.execution_clone_metadata ?? null })) continue;
    observations.push({
      agentType: sub.type,
      quotaLabel: sub.quota_label ?? null,
      quotaUsageLabel: sub.quota_usage_label ?? null,
      quotaMeta: sub.quota_meta ?? null,
      quotaUpdatedAt: sub.quota_updated_at ?? null,
      sessionUpdatedAt: sub.updated_at ?? null,
    });
  }
  return observations;
}

function parseOptionalQuotaEpoch(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

collabRoutes.get('/targets', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const sourceCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'source', now);
  if (!sourceCheck.ok) {
    return c.json({ error: sourceCheck.error, message: sourceCheck.message }, sourceCheck.status);
  }

  const sameProjectOnly = c.req.query('sameProjectOnly') !== 'false';
  const includeOffline = c.req.query('includeOffline') !== 'false';
  const explicitProject = parseQueryString(c.req.query('project'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProject = parseQueryString(c.req.query('callerProject'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProjectRoot = parseQueryString(c.req.query('callerProjectRoot'), COLLAB_LIMITS.MAX_PROJECT_CHARS * 4);
  const serverFilter = parseQueryString(c.req.query('server'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const callerKeys = buildCollabCallerProjectKeys({ projectName: callerProject, projectRoot: callerProjectRoot });
  const explicitKeys = explicitProject
    ? buildCollabCallerProjectKeys({ projectName: explicitProject, projectRoot: explicitProject })
    : [];
  const filterByProject = Boolean(explicitProject || sameProjectOnly);
  const effectiveMatchKeys = explicitKeys.length > 0 ? explicitKeys : callerKeys;
  const filterDisplayProject = explicitProject ?? callerProject ?? (callerKeys[0] ?? null);

  const selfObservations = await loadServerQuotaObservations(c.env.DB, sourceCheck.server.id);
  const selfServer: CollabSelfServerSummary = {
    serverId: sourceCheck.server.id,
    serverName: sourceCheck.server.name,
    quotaSummary: buildCollabServerQuotaSummary(selfObservations),
  };

  if (filterByProject && effectiveMatchKeys.length === 0) {
    return c.json({
      ok: true,
      sameProjectOnly: true,
      filterProject: null,
      selfServer,
      servers: [],
    });
  }

  const servers = (await listEligiblePrivateServersForUser(c.env.DB, userId, serverId, now))
    .filter((s) => matchesServerFilter(s, serverFilter));

  const out: CollabTargetServer[] = [];
  for (const server of servers) {
    const online = await resolveServerOnline(server, now);
    if (!includeOffline && !online) continue;

    const rawSessions = await c.env.DB.query<CollabSessionRow>(
      `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state,
              quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at
         FROM sessions
        WHERE server_id = $1
        ORDER BY created_at ASC`,
      [server.id],
    );
    const sessions: CollabTargetSession[] = [];
    for (const s of rawSessions) {
      if (!isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label })) continue;
      const matchesProject = effectiveMatchKeys.length > 0
        ? doesSessionMatchProject({ projectName: s.project_name, projectDir: s.project_dir }, effectiveMatchKeys)
        : false;
      if (filterByProject && !matchesProject) continue;
      const quotaLabel = sanitizeProviderQuotaText(s.quota_label) ?? null;
      const quotaUsageLabel = sanitizeProviderQuotaText(s.quota_usage_label) ?? null;
      const quotaMeta = coerceProviderQuotaMeta(s.quota_meta) ?? null;
      const quotaUpdatedAt = parseOptionalQuotaEpoch(s.quota_updated_at);
      sessions.push({
        name: s.name,
        projectName: s.project_name,
        projectDir: s.project_dir ?? '',
        role: s.role,
        agentType: s.agent_type,
        label: s.label ?? null,
        state: s.state,
        matchesProject,
        ...(quotaLabel !== null ? { quotaLabel } : {}),
        ...(quotaUsageLabel !== null ? { quotaUsageLabel } : {}),
        ...(quotaMeta !== null ? { quotaMeta } : {}),
        ...(quotaUpdatedAt !== null ? { quotaUpdatedAt } : {}),
      });
    }
    if (filterByProject && sessions.length === 0) continue;

    const serverObservations = await loadServerQuotaObservations(c.env.DB, server.id, rawSessions);
    out.push({
      serverId: server.id,
      serverName: server.name,
      online,
      lastHeartbeatAt: server.last_heartbeat_at ?? null,
      matchesProject: sessions.some((s) => s.matchesProject),
      quotaSummary: buildCollabServerQuotaSummary(serverObservations),
      sessions,
    });
  }

  return c.json({
    ok: true,
    sameProjectOnly: filterByProject,
    filterProject: filterByProject ? filterDisplayProject : null,
    selfServer,
    servers: out,
  });
});

collabRoutes.get('/tasks', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const sourceCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'source', now);
  if (!sourceCheck.ok) {
    return c.json({ error: sourceCheck.error, message: sourceCheck.message }, sourceCheck.status);
  }

  const sameProjectOnly = c.req.query('sameProjectOnly') !== 'false';
  const explicitProject = parseQueryString(c.req.query('project'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProject = parseQueryString(c.req.query('callerProject'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProjectRoot = parseQueryString(c.req.query('callerProjectRoot'), COLLAB_LIMITS.MAX_PROJECT_CHARS * 4);
  const serverFilter = parseQueryString(c.req.query('server'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const taskStatus = c.req.query('status') === 'all' ? 'all' : 'open';
  const rawLimit = Number(c.req.query('limit'));
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1
    ? Math.min(rawLimit, COLLAB_LIMITS.MAX_TASK_LIMIT)
    : COLLAB_LIMITS.DEFAULT_TASK_LIMIT;
  const callerKeys = buildCollabCallerProjectKeys({ projectName: callerProject, projectRoot: callerProjectRoot });
  const explicitKeys = explicitProject
    ? buildCollabCallerProjectKeys({ projectName: explicitProject, projectRoot: explicitProject })
    : [];
  const filterByProject = Boolean(explicitProject || sameProjectOnly);
  const effectiveMatchKeys = explicitKeys.length > 0 ? explicitKeys : callerKeys;
  const filterDisplayProject = explicitProject ?? callerProject ?? (callerKeys[0] ?? null);

  if (filterByProject && effectiveMatchKeys.length === 0) {
    return c.json({
      ok: true,
      sameProjectOnly: true,
      filterProject: null,
      tasks: [],
    });
  }

  const servers = (await listEligiblePrivateServersForUser(c.env.DB, userId, serverId, now))
    .filter((s) => matchesServerFilter(s, serverFilter));
  if (servers.length === 0) {
    return c.json({
      ok: true,
      sameProjectOnly: filterByProject,
      filterProject: filterByProject ? filterDisplayProject : null,
      tasks: [],
    });
  }

  const serverById = new Map(servers.map((s) => [s.id, s]));
  const onlineById = new Map<string, boolean>();
  await Promise.all(servers.map(async (s) => {
    onlineById.set(s.id, await resolveServerOnline(s, now));
  }));

  const serverIds = servers.map((s) => s.id);
  const sessionRows = await c.env.DB.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = ANY($1::text[])`,
    [serverIds],
  );
  const dirByServerSession = new Map<string, string>();
  for (const s of sessionRows) {
    dirByServerSession.set(`${s.server_id}\0${s.name}`, s.project_dir ?? '');
  }

  const taskRows = await c.env.DB.query<CollabTaskSummaryRow>(
    `SELECT server_id, task_id, project_name, brain_session, brain_label, title,
            status, round, checklist_total, checklist_implemented, checklist_audited,
            live_summary, is_terminal, needs_attention, updated_at
       FROM global_task_pair_summaries
      WHERE server_id = ANY($1::text[])
        ${taskStatus === 'open' ? 'AND is_terminal = FALSE' : ''}
      ORDER BY updated_at DESC`,
    [serverIds],
  );

  const tasks: CollabTaskSummary[] = [];
  for (const row of taskRows) {
    const server = serverById.get(row.server_id);
    if (!server) continue;
    const isTerminal = row.is_terminal === true || row.is_terminal === 1;
    if (taskStatus === 'open' && isTerminal) continue;

    const projectDir = dirByServerSession.get(`${row.server_id}\0${row.brain_session}`) ?? '';
    const matchesProject = effectiveMatchKeys.length > 0
      ? doesSessionMatchProject({ projectName: row.project_name, projectDir }, effectiveMatchKeys)
      : false;
    if (filterByProject && !matchesProject) continue;

    tasks.push({
      serverId: row.server_id,
      serverName: server.name,
      online: onlineById.get(row.server_id) ?? false,
      taskId: row.task_id,
      projectName: row.project_name,
      brainSession: row.brain_session,
      brainLabel: row.brain_label,
      title: row.title,
      status: row.status,
      round: Number(row.round) || 0,
      checklistTotal: Number(row.checklist_total) || 0,
      checklistImplemented: Number(row.checklist_implemented) || 0,
      checklistAudited: Number(row.checklist_audited) || 0,
      liveSummary: row.live_summary ?? null,
      needsAttention: row.needs_attention === true || row.needs_attention === 1,
      isTerminal,
      updatedAt: Number(row.updated_at) || 0,
      matchesProject,
    });
    if (tasks.length >= limit) break;
  }

  return c.json({
    ok: true,
    sameProjectOnly: filterByProject,
    filterProject: filterByProject ? filterDisplayProject : null,
    tasks,
  });
});

collabRoutes.get('/session-history', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const sourceCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'source', now);
  if (!sourceCheck.ok) {
    return c.json({ error: sourceCheck.error, message: sourceCheck.message }, sourceCheck.status);
  }

  const queryServerId = parseQueryString(c.req.query('serverId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const explicitTargetId = parseQueryString(c.req.query('targetServerId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const targetNameOrRef = parseQueryString(
    c.req.query('targetServer') ?? c.req.query('server') ?? undefined,
    COLLAB_LIMITS.MAX_SERVER_CHARS,
  );
  if (!explicitTargetId && !targetNameOrRef && !queryServerId) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'targetServer or targetServerId is required' }, 400);
  }

  const kindRaw = c.req.query('kind');
  const kind = kindRaw === undefined ? 'text' : kindRaw.trim();
  if (!isValidCollabHistoryKind(kind)) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'kind must be text, summary, or tool' }, 400);
  }

  const limitRaw = c.req.query('limit');
  let limit: number = COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT;
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > COLLAB_LIMITS.MAX_HISTORY_LIMIT) {
      return c.json(
        { error: COLLAB_ERRORS.INVALID_REQUEST, message: `limit must be an integer in 1..${COLLAB_LIMITS.MAX_HISTORY_LIMIT}` },
        400,
      );
    }
    limit = parsedLimit;
  }

  const requestedSession = parseQueryString(c.req.query('targetSession'), COLLAB_LIMITS.MAX_SESSION_CHARS);
  const explicitProject = parseQueryString(c.req.query('project'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProject = parseQueryString(c.req.query('callerProject'), COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const callerProjectRoot = parseQueryString(c.req.query('callerProjectRoot'), COLLAB_LIMITS.MAX_PROJECT_CHARS * 4);
  const callerProjectKeys = buildCollabCallerProjectKeys({ projectName: callerProject, projectRoot: callerProjectRoot });
  const requestedProjectKeys = explicitProject
    ? buildCollabCallerProjectKeys({ projectName: explicitProject, projectRoot: explicitProject })
    : callerProjectKeys;
  const requestedProject = explicitProject ?? callerProject ?? (callerProjectKeys[0] ?? null);

  const targetResult = await resolveCollabTargetServerInput(
    c.env.DB,
    userId,
    serverId,
    { explicitTargetId, targetNameOrRef, stickyQueryServerId: queryServerId },
    now,
  );
  if (!targetResult.ok) {
    return c.json({ error: targetResult.error, message: targetResult.message }, targetResult.status);
  }
  const targetServer = targetResult.server;

  const sessionResult = await resolveCollabTargetSession(
    c.env.DB,
    targetServer,
    requestedSession,
    requestedProjectKeys,
    requestedProject,
  );
  if (!sessionResult.ok) {
    return c.json(
      {
        error: sessionResult.error,
        message: sessionResult.message,
        ...(sessionResult.candidates ? { candidates: sessionResult.candidates } : {}),
      },
      sessionResult.status,
    );
  }
  const resolvedSession = sessionResult.session;

  const bridge = WsBridge.get(targetServer.id);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
    return c.json(
      { error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is offline` },
      503,
    );
  }

  const generation = bridge.daemonConnectionGeneration();
  const correlationId = randomUUID();
  const timeoutMs = collabHistoryTimeoutMsOverride ?? COLLAB_LIMITS.HISTORY_RPC_TIMEOUT_MS;
  const pending = registerPendingCollabHistory(targetServer.id, correlationId, generation, timeoutMs);
  const sent = bridge.trySendCollabHistoryRequest(
    {
      type: COLLAB_WS_MSG.HISTORY_REQUEST,
      correlationId,
      sessionName: resolvedSession.name,
      kind,
      limit,
      userId,
    },
    generation,
  );
  if (sent !== 'sent') {
    cancelPendingCollabHistory(correlationId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
    return c.json(
      { error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is unavailable` },
      503,
    );
  }

  const waitResult = await pending;
  if (!waitResult.ok) {
    if (waitResult.reason === 'abandoned') {
      return c.json(
        { error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" disconnected during history request` },
        503,
      );
    }
    return c.json(
      { error: COLLAB_ERRORS.TIMEOUT, message: `Timed out reading remote session history from "${targetServer.name}"` },
      504,
    );
  }
  const response = waitResult.frame;
  if (!response.ok) {
    const errCode = typeof response.error === 'string' && response.error ? response.error : COLLAB_ERRORS.INVALID_REQUEST;
    const status = errCode === COLLAB_ERRORS.SESSION_NOT_FOUND ? 404 : 502;
    return c.json(
      { error: errCode, message: response.message ?? 'Remote session history read failed' },
      status,
    );
  }

  // Re-verify private eligibility and session eligibility after async WS RPC wait
  // so mid-flight shares, revocations, role changes, or hidden/unlabelled sessions fail closed.
  const recheckNow = Date.now();
  const sourceRecheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'source', recheckNow);
  if (!sourceRecheck.ok) {
    return c.json({ error: sourceRecheck.error, message: sourceRecheck.message }, sourceRecheck.status);
  }
  const targetRecheck = await assertPrivateCollabServerEligible(c.env.DB, targetServer.id, userId, 'target', recheckNow);
  if (!targetRecheck.ok) {
    return c.json({ error: targetRecheck.error, message: targetRecheck.message }, targetRecheck.status);
  }
  const sessionRecheck = await resolveCollabTargetSession(
    c.env.DB,
    targetRecheck.server,
    resolvedSession.name,
    requestedProjectKeys,
    requestedProject,
  );
  if (!sessionRecheck.ok) {
    return c.json(
      { error: sessionRecheck.error, message: sessionRecheck.message },
      sessionRecheck.status,
    );
  }

  const items = response.items ?? [];
  const events = response.events ?? [];
  const messages = response.messages ?? [];
  const count = kind === 'summary' ? items.length : kind === 'tool' ? events.length : messages.length;
  return c.json({
    ok: true,
    targetServerId: targetServer.id,
    targetServerName: targetServer.name,
    sessionName: resolvedSession.name,
    kind,
    requested: limit,
    count,
    ...(response.truncated ? { truncated: true } : {}),
    ...(kind === 'text' ? { messages } : {}),
    ...(kind === 'summary' ? { items } : {}),
    ...(kind === 'tool' ? { events } : {}),
  });
});

collabRoutes.post('/messages', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const sourceCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'source', now);
  if (!sourceCheck.ok) {
    return c.json({ error: sourceCheck.error, message: sourceCheck.message }, sourceCheck.status);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Request body must be an object' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid JSON body' }, 400);
  }

  const queryServerId = parseQueryString(c.req.query('serverId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const explicitMsgTargetId = parseQueryString(
    typeof body.targetServerId === 'string' ? body.targetServerId : undefined,
    COLLAB_LIMITS.MAX_SERVER_CHARS,
  );
  const bodyTarget = parseQueryString(
    typeof body.targetServer === 'string' ? body.targetServer : typeof body.toServerId === 'string' ? body.toServerId : undefined,
    COLLAB_LIMITS.MAX_SERVER_CHARS,
  );
  if (!explicitMsgTargetId && !bodyTarget && !queryServerId) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'targetServer is required' }, 400);
  }

  const rawBody = typeof body.message === 'string' ? body.message : typeof body.body === 'string' ? body.body : '';
  if (!rawBody.trim()) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'message must be non-empty' }, 400);
  }
  if (collabUtf8ByteLength(rawBody) > COLLAB_LIMITS.MAX_BODY_BYTES) {
    return c.json(
      { error: COLLAB_ERRORS.BODY_TOO_LARGE, message: `message exceeds ${COLLAB_LIMITS.MAX_BODY_BYTES} byte limit` },
      400,
    );
  }

  const fromSession = parseQueryString(
    typeof body.fromSession === 'string' ? body.fromSession : undefined,
    COLLAB_LIMITS.MAX_SESSION_CHARS,
  ) ?? 'daemon';
  const fromProject = parseQueryString(
    typeof body.fromProject === 'string' ? body.fromProject : undefined,
    COLLAB_LIMITS.MAX_PROJECT_CHARS,
  ) ?? '';
  const fromProjectRoot = parseQueryString(
    typeof body.fromProjectRoot === 'string' ? body.fromProjectRoot : undefined,
    COLLAB_LIMITS.MAX_PROJECT_CHARS * 4,
  );
  const explicitBodyProject = parseQueryString(
    typeof body.project === 'string' ? body.project : undefined,
    COLLAB_LIMITS.MAX_PROJECT_CHARS,
  );
  const callerProjectKeys = buildCollabCallerProjectKeys({ projectName: fromProject, projectRoot: fromProjectRoot });
  const requestedProjectKeys = explicitBodyProject
    ? buildCollabCallerProjectKeys({ projectName: explicitBodyProject, projectRoot: explicitBodyProject })
    : callerProjectKeys;
  const requestedProject = explicitBodyProject ?? (fromProject || callerProjectKeys[0] || null);
  const requestedSession = parseQueryString(
    typeof body.targetSession === 'string' ? body.targetSession : typeof body.toSession === 'string' ? body.toSession : undefined,
    COLLAB_LIMITS.MAX_SESSION_CHARS,
  );
  const correlationInput = parseQueryString(
    typeof body.correlationId === 'string' ? body.correlationId : undefined,
    COLLAB_LIMITS.MAX_ID_CHARS,
  );
  const replyToMessageId = parseQueryString(
    typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined,
    COLLAB_LIMITS.MAX_ID_CHARS,
  );
  const idempotencyKey = parseQueryString(
    typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
    COLLAB_LIMITS.MAX_ID_CHARS,
  );

  const targetResult = await resolveCollabTargetServerInput(
    c.env.DB,
    userId,
    serverId,
    { explicitTargetId: explicitMsgTargetId, targetNameOrRef: bodyTarget, stickyQueryServerId: queryServerId },
    now,
  );
  if (!targetResult.ok) {
    return c.json({ error: targetResult.error, message: targetResult.message }, targetResult.status);
  }
  const targetServer = targetResult.server;

  const sessionResult = await resolveCollabTargetSession(
    c.env.DB,
    targetServer,
    requestedSession,
    requestedProjectKeys,
    requestedProject,
  );
  if (!sessionResult.ok) {
    return c.json(
      {
        error: sessionResult.error,
        message: sessionResult.message,
        ...(sessionResult.candidates ? { candidates: sessionResult.candidates } : {}),
      },
      sessionResult.status,
    );
  }
  const resolvedSession = sessionResult.session;

  const toProject = normalizeCollabProjectName(resolvedSession.project_name)
    ? resolvedSession.project_name.trim()
    : (requestedProject ?? '');
  const replyToSession = await resolveReplyToSessionOnSource(c.env.DB, serverId, fromSession, callerProjectKeys);
  const messageId = randomUUID();
  const correlationId = correlationInput ?? messageId;
  const expiresAt = now + COLLAB_LIMITS.DEFAULT_MESSAGE_TTL_MS;

  const doesIdempotentReplayMatch = (existing: CollabMessageRow): boolean => (
    existing.user_id === userId
    && existing.from_server_id === serverId
    && existing.to_server_id === targetServer.id
    && existing.to_session === resolvedSession!.name
    && existing.from_session === fromSession
    && existing.from_project === fromProject
    && existing.to_project === toProject
    && (existing.reply_to_message_id ?? null) === (replyToMessageId ?? null)
    && (!correlationInput || existing.correlation_id === correlationInput)
    && existing.body === rawBody
  );

  let persistedRow: CollabMessageRow | null = null;
  let deduplicated = false;
  if (idempotencyKey) {
    const existing = await c.env.DB.queryOne<CollabMessageRow>(
      `SELECT *
         FROM cross_server_collab_messages
        WHERE from_server_id = $1
          AND idempotency_key = $2
        LIMIT 1`,
      [serverId, idempotencyKey],
    );
    if (existing) {
      if (!doesIdempotentReplayMatch(existing)) {
        return c.json(
          { error: COLLAB_ERRORS.IDEMPOTENCY_CONFLICT, message: 'idempotencyKey already used for a different message or target' },
          409,
        );
      }
      persistedRow = existing;
      deduplicated = true;
    }
  }

  if (!persistedRow) {
    const inserted = await c.env.DB.queryOne<CollabMessageRow>(
      `INSERT INTO cross_server_collab_messages (
         id, user_id, from_server_id, from_server_name, from_session, from_project,
         to_server_id, to_session, to_project, correlation_id, reply_to_message_id,
         reply_to_session, idempotency_key, body, status, created_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (from_server_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        messageId,
        userId,
        serverId,
        sourceCheck.server.name,
        fromSession,
        fromProject,
        targetServer.id,
        resolvedSession.name,
        toProject,
        correlationId,
        replyToMessageId,
        replyToSession,
        idempotencyKey,
        rawBody,
        COLLAB_MESSAGE_STATUS.PENDING,
        now,
        expiresAt,
      ],
    );
    if (inserted) {
      persistedRow = inserted;
    } else if (idempotencyKey) {
      const existing = await c.env.DB.queryOne<CollabMessageRow>(
        `SELECT *
           FROM cross_server_collab_messages
          WHERE from_server_id = $1
            AND idempotency_key = $2
          LIMIT 1`,
        [serverId, idempotencyKey],
      );
      if (existing && !doesIdempotentReplayMatch(existing)) {
        return c.json(
          { error: COLLAB_ERRORS.IDEMPOTENCY_CONFLICT, message: 'idempotencyKey already used for a different message or target' },
          409,
        );
      }
      persistedRow = existing;
      deduplicated = Boolean(persistedRow);
    }
  }

  if (!persistedRow) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Failed to persist collab message' }, 500);
  }

  const payload = rowToCollabDeliverPayload(persistedRow);
  let dispatched = false;
  if (persistedRow.status === COLLAB_MESSAGE_STATUS.DELIVERED) {
    dispatched = true;
  } else {
    const eligibility = await verifyPersistedRowDeliveryEligibility(c.env.DB, persistedRow, now);
    if (!eligibility.ok) {
      if (eligibility.failedCheck) {
        return c.json(
          { error: eligibility.failedCheck.error, message: eligibility.failedCheck.message },
          eligibility.failedCheck.status,
        );
      }
      dispatched = false;
    } else {
      const localBridge = WsBridge.get(persistedRow.to_server_id);
      if (localBridge.isDaemonConnected()) {
        dispatched = localBridge.trySendCollabDeliver({ type: COLLAB_WS_MSG.DELIVER, message: payload });
        scheduleCollabDeliveryRetry(
          c.env.DB,
          persistedRow.id,
          persistedRow.to_server_id,
          0,
          dispatched ? { waitForAck: true } : undefined,
        );
      } else {
        const online = await resolveServerOnline(eligibility.targetServer, now);
        const notified = await daemonPodRebalancer.publishCollabNotify(c.env.DB, {
          messageId: persistedRow.id,
          toServerId: persistedRow.to_server_id,
        }).catch((err) => {
          logger.warn({ err, messageId: persistedRow!.id, toServerId: persistedRow!.to_server_id }, 'collab notify publish failed');
          return false;
        });
        dispatched = online && notified;
        if (online) {
          scheduleCollabDeliveryRetry(
            c.env.DB,
            persistedRow.id,
            persistedRow.to_server_id,
            0,
            dispatched ? { waitForAck: true } : undefined,
          );
        }
      }
    }
  }

  return c.json({
    ok: true,
    status: dispatched ? COLLAB_SEND_OUTCOMES.DISPATCHED : COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE,
    messageId: persistedRow.id,
    correlationId: persistedRow.correlation_id,
    toServerId: persistedRow.to_server_id,
    toSession: persistedRow.to_session,
    ...(deduplicated ? { deduplicated: true } : {}),
  }, deduplicated ? 200 : 201);
});

collabRoutes.get('/messages/pending', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const targetCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'target', now);
  if (!targetCheck.ok) {
    return c.json({ error: targetCheck.error, message: targetCheck.message }, targetCheck.status);
  }

  const rawLimit = Number(c.req.query('limit'));
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1
    ? Math.min(rawLimit, COLLAB_LIMITS.MAX_PENDING_LIMIT)
    : COLLAB_LIMITS.DEFAULT_PENDING_LIMIT;

  const rawCursorCreatedAt = c.req.query('cursorCreatedAt');
  const rawCursorId = parseQueryString(c.req.query('cursorId'), COLLAB_LIMITS.MAX_ID_CHARS);
  let cursor: CollabPendingCursor | null = null;
  if (rawCursorCreatedAt !== undefined || rawCursorId !== null) {
    const parsedCreatedAt = Number(rawCursorCreatedAt);
    if (!Number.isSafeInteger(parsedCreatedAt) || parsedCreatedAt < 0 || !rawCursorId) {
      return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid pending cursor parameters' }, 400);
    }
    cursor = { createdAt: parsedCreatedAt, id: rawCursorId };
  }

  const rows = await queryPendingRowsPage(c.env.DB, serverId, now, limit, cursor);
  const messages: CollabDeliverPayload[] = [];
  for (const row of rows) {
    if (row.user_id !== userId) continue;
    const eligibility = await verifyPersistedRowDeliveryEligibility(c.env.DB, row, now);
    if (!eligibility.ok) continue;
    messages.push(rowToCollabDeliverPayload(row));
  }
  const hasMore = rows.length === limit;
  const lastRawRow = rows[rows.length - 1];
  const nextCursor: CollabPendingCursor | null = hasMore && lastRawRow
    ? { createdAt: Number(lastRawRow.created_at), id: lastRawRow.id }
    : null;

  return c.json({ ok: true, messages, hasMore, nextCursor });
});

collabRoutes.post('/messages/:messageId/ack', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const targetCheck = await assertPrivateCollabServerEligible(c.env.DB, serverId, userId, 'target', now);
  if (!targetCheck.ok) {
    return c.json({ error: targetCheck.error, message: targetCheck.message }, targetCheck.status);
  }

  const messageId = c.req.param('messageId')?.trim() ?? '';
  if (!messageId || messageId.length > COLLAB_LIMITS.MAX_ID_CHARS) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid messageId' }, 400);
  }

  const res = await ackCollabMessage(c.env.DB, messageId, serverId, now);
  if (!res.found) {
    return c.json({ error: COLLAB_ERRORS.MESSAGE_NOT_FOUND, message: 'Message not found' }, 404);
  }
  return c.json({ ok: true, messageId, status: res.status });
});

let collabHooksRegistered = false;
export function ensureCollabRuntimeHooksRegistered(): void {
  if (collabHooksRegistered) return;
  collabHooksRegistered = true;
  setDefaultCollabNotifyHandler((db, payload) =>
    deliverPendingCollabMessageOnPod(db, payload.messageId, payload.toServerId),
  );
  WsBridge.setCollabBridgeHandlers({
    drainPending: (db, serverId, generation) =>
      drainPendingCollabMessagesForServer(db, serverId, generation),
    ackMessage: (db, messageId, toServerId) =>
      ackCollabMessage(db, messageId, toServerId),
  });
}

ensureCollabRuntimeHooksRegistered();
