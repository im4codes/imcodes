import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import {
  canUserAccessCollabSession,
  canUserAccessCollabTask,
  listAuthorizedCollabServersForUser,
  loadAuthorizedCollabQuotaObservations,
  loadDirectViewerDowngradedSessions,
  resolveCollabCallerContext,
  resolveCollabIneligibleRefError,
  resolveCollabServerAccess,
  type CollabAuthorizedServerAccess,
  type CollabCallerResolutionResult,
  type CollabServerRecord,
  type CollabSessionRecord,
} from '../security/collab-access.js';
import { loadUserAccess } from '../security/user-status.js';
import { resolveEffectiveShareCoverage, shareTargetFromSessionName } from '../db/tab-sharing.js';
import { getDbSessionByName, getSubSessionById } from '../db/queries.js';
import { resolveServerMembershipRole } from '../security/authorization.js';
import { resolveHttpShareAccessForCoveredSession } from './share-http-auth.js';
import { isSessionAgentType, unsupportedAgentTypeError } from '../../../shared/agent-types.js';
import { sanitizeProjectName } from '../../../shared/sanitize-project-name.js';
import { isSubSessionName } from '../../../shared/session-scope.js';
import { SUBSESSION_NAME_PREFIX } from '../../../shared/task-pair.js';
import { isKnownTestSessionLike } from '../../../shared/test-session-guard.js';
import {
  SESSION_CONTROL_COLLAB_PATHS,
  SESSION_CONTROL_RPC_MSG,
  SESSION_CREATE_ERROR,
  SESSION_CREATE_RPC_TIMEOUT_MS,
  SESSION_RENAME_COMMIT_DRAIN_MS,
  SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS,
  SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS,
  SESSION_RENAME_ERROR,
  SESSION_RENAME_RPC_TIMEOUT_MS,
  normalizeSessionLabelInput,
  type SessionCreateResult,
  type SessionLabelVersion,
  type SessionRenameResult,
} from '../../../shared/session-mcp-control.js';
import { buildHttpSharedActor } from '../share/http-shared-actor.js';
import {
  issueSharedMachineAuthorityForSession,
  readSessionBinding,
  revokeTurnAuthorityGrantByToken,
} from '../share/shared-machine-authority.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  cancelPendingCollabHistory,
  registerPendingCollabHistory,
  type CollabHistoryRpcResult,
} from '../ws/collab-history-registry.js';
import {
  daemonPodRebalancer,
  setDefaultCollabNotifyHandler,
  setDefaultCollabRpcHandler,
} from '../ws/daemon-pod-rebalance.js';
import { askOwnedDaemon } from './owned-daemon-request.js';
import {
  parseTaskAuditHistoryJson,
  parseTaskChecklistItemsJson,
  parseTaskFlagsJson,
  parseTaskLastAuditJson,
  parseTaskSchedulingJson,
} from '../db/global-task-summaries.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import type { EffectiveCoverage, ShareTarget, SharedActorEnvelope } from '../../../shared/tab-sharing.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import {
  isGlobalTaskAttentionNeeded,
  isGlobalTaskTerminalStatus,
  isNoAuditorSentinel,
  normalizeGlobalAuditHistory,
  normalizeGlobalChecklist,
  truncateGlobalBrainText,
  type GlobalTaskAuditHistoryEntry,
  type GlobalTaskAuditSummary,
  type GlobalTaskChecklistItem,
  type GlobalTaskSchedulingSummary,
} from '../../../shared/global-task-mode.js';
import { isInternalSessionDisplayValue, pickReadableSessionDisplay } from '../../../shared/session-display.js';
import {
  TASK_PAIR_BRIEF_ERROR,
  TASK_PAIR_BRIEF_MSG,
  type GlobalTaskAuditDetail,
  type TaskPairBriefResponse,
} from '../../../shared/task-pair-brief.js';
import {
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  COLLAB_MESSAGE_STATUS,
  COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1,
  COLLAB_SEND_OUTCOMES,
  COLLAB_WS_MSG,
  type CollabRpcNotifyPayload,
  buildCollabCallerProjectKeys,
  buildCollabServerQuotaSummary,
  buildCollabTaskP0Trend,
  collabUtf8ByteLength,
  doesSessionMatchProject,
  formatCollabTaskShortSummary,
  isEligibleCollabTargetSession,
  isValidCollabHistoryKind,
  normalizeCollabProjectName,
  resolveCollabTaskReworkCount,
  resolveSessionProjectKeys,
  type CollabDeliverPayload,
  type CollabErrorCode,
  type CollabPendingCursor,
  type CollabRoutingHint,
  type CollabSelfServerSummary,
  type CollabTargetServer,
  type CollabTargetSession,
  type CollabTaskBlockedBy,
  type CollabTaskCompactAudit,
  type CollabTaskDetail,
  type CollabTaskSummary,
} from '../../../shared/cross-server-collab.js';
import {
  coerceProviderQuotaMeta,
  sanitizeProviderQuotaText,
} from '../../../shared/provider-quota.js';

type CollabServerRow = CollabServerRecord;

type CollabSessionRow = CollabSessionRecord;

interface CollabTaskSummaryRow {
  server_id: string;
  task_id: string;
  project_name: string;
  brain_session: string;
  brain_label: string;
  title: string;
  status: string;
  flags_json?: string | null;
  round: number;
  checklist_total: number;
  checklist_implemented: number;
  checklist_audited: number;
  checklist_items_json?: string | null;
  rework_count?: number | string | null;
  audit_history_json?: string | null;
  executor_label?: string | null;
  auditor_label?: string | null;
  executor_model?: string | null;
  auditor_model?: string | null;
  auditor?: string | null;
  live_summary: string | null;
  last_audit_json?: string | null;
  scheduling_json?: string | null;
  started_at?: number | string | null;
  ended_at?: number | string | null;
  created_at?: number | string | null;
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

function respondCollabCallerFailure(
  c: Context<{ Bindings: Env }>,
  failure: Extract<CollabCallerResolutionResult, { ok: false }>,
) {
  if (failure.setInvalidatedHeader) {
    c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
  }
  return c.json(
    {
      error: failure.error,
      ...(failure.reason ? { reason: failure.reason } : {}),
      message: failure.message,
    },
    failure.status,
  );
}

/**
 * Verify a FULL daemon hosting a queue drain / ACK request is active, unrevoked,
 * non-controlled, and owned by an active account (allowed even when shared).
 */
async function assertCollabDaemonActive(
  db: Database,
  serverId: string,
  ownerUserId: string,
): Promise<ServerEligibilityResult> {
  if (!serverId || !ownerUserId) {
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
  if (!row || row.revoked_at != null || row.user_id !== ownerUserId) {
    return {
      ok: false,
      status: 404,
      error: COLLAB_ERRORS.TARGET_NOT_FOUND,
      message: 'Server not found',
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
  const ownerAccess = await loadUserAccess(db, row.user_id);
  if (!ownerAccess || !isUserStatusActive(ownerAccess.status)) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      message: 'Server owner account is disabled',
    };
  }
  return { ok: true, server: row };
}

async function resolveServerOnline(server: CollabServerRow, now: number): Promise<boolean> {
  if (getBridgeForPod(server.id).isDaemonConnected()) {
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

async function resolveAuthorizedTargetServerByRef(
  db: Database,
  actingUserId: string,
  sourceServerId: string,
  targetRef: string,
  now = Date.now(),
  options?: { allowSameServer?: boolean },
): Promise<
  | { ok: true; access: CollabAuthorizedServerAccess; server: CollabServerRow }
  | { ok: false; status: 400 | 403 | 404 | 409; error: CollabErrorCode; message: string }
> {
  const authorized = await listAuthorizedCollabServersForUser(db, actingUserId, null, now);
  const exactIdMatches = authorized.filter((entry) => entry.server.id === targetRef);
  const matches = exactIdMatches.length > 0
    ? exactIdMatches
    : authorized.filter((entry) => entry.server.name.trim().toLowerCase() === targetRef.toLowerCase());

  if (matches.length === 0) {
    const denied = await resolveCollabIneligibleRefError(db, targetRef, actingUserId, now);
    if (denied) return denied;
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
  const chosen = matches[0]!;
  if (chosen.server.id === sourceServerId && !options?.allowSameServer) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'targetServer must be a different server; use send_message for local sessions',
    };
  }
  return { ok: true, access: chosen, server: chosen.server };
}

interface ResolvedTargetSpec {
  explicitTargetId: string | null;
  targetNameOrRef: string | null;
  stickyQueryServerId: string | null;
}

async function resolveCollabTargetServerInput(
  db: Database,
  actingUserId: string,
  sourceServerId: string,
  spec: ResolvedTargetSpec,
  now = Date.now(),
  options?: { allowSameServer?: boolean },
): Promise<
  | { ok: true; access: CollabAuthorizedServerAccess; server: CollabServerRow }
  | { ok: false; status: 400 | 403 | 404 | 409; error: CollabErrorCode; message: string }
> {
  if (spec.explicitTargetId) {
    if (spec.explicitTargetId === sourceServerId && !options?.allowSameServer) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'targetServer must be a different server; use send_message for local sessions',
      };
    }
    const eligible = await resolveCollabServerAccess(db, spec.explicitTargetId, actingUserId, now);
    if (!eligible.ok) return eligible;
    const server = eligible.access.server;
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
    if (
      spec.stickyQueryServerId
      && spec.stickyQueryServerId !== server.id
      && spec.stickyQueryServerId !== sourceServerId
    ) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'serverId query does not match targetServerId',
      };
    }
    return { ok: true, access: eligible.access, server };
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
  const targetResult = await resolveAuthorizedTargetServerByRef(db, actingUserId, sourceServerId, targetRef, now, options);
  if (!targetResult.ok) return targetResult;
  const server = targetResult.server;
  if (
    spec.stickyQueryServerId
    && spec.stickyQueryServerId !== sourceServerId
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
  return { ok: true, access: targetResult.access, server };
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
  targetAccess: CollabAuthorizedServerAccess,
  actingUserId: string,
  requestedSession: string | null,
  requestedProjectKeys: readonly string[],
  requestedProject: string | null,
  now = Date.now(),
  options?: { includeSubSessions?: boolean },
): Promise<TargetSessionResolutionResult> {
  const targetServer = targetAccess.server;
  if (options?.includeSubSessions && requestedSession?.startsWith('deck_sub_')) {
    const subId = requestedSession.slice('deck_sub_'.length).trim();
    const sub = subId
      ? await db.queryOne<{ id: string; server_id: string; type: string; label: string | null; parent_session: string | null; closed_at: number | string | null }>(
          `SELECT id, server_id, type, label, parent_session, closed_at
             FROM sub_sessions
            WHERE server_id = $1 AND id = $2 AND closed_at IS NULL
            LIMIT 1`,
          [targetServer.id, subId],
        )
      : null;
    if (!sub) {
      return {
        ok: false,
        status: 404,
        error: COLLAB_ERRORS.SESSION_NOT_FOUND,
        message: `Session "${requestedSession}" not found on server "${targetServer.name}"`,
      };
    }
    const isFull = targetAccess.accessKind === 'owner' || targetAccess.accessKind === 'server_member';
    if (!isFull) {
      const parentOk = sub.parent_session
        ? await canUserAccessCollabSession(db, targetAccess, actingUserId, sub.parent_session, now)
        : false;
      if (!parentOk) {
        const direct = await resolveEffectiveShareCoverage(db, {
          userId: actingUserId,
          target: { kind: 'subsession', serverId: targetServer.id, subSessionId: sub.id },
          now,
        });
        if (direct?.effectiveRole !== 'participant') {
          return {
            ok: false,
            status: 404,
            error: COLLAB_ERRORS.SESSION_NOT_FOUND,
            message: `Session "${requestedSession}" not found on server "${targetServer.name}"`,
          };
        }
      }
    }
    return {
      ok: true,
      session: {
        server_id: targetServer.id,
        name: `deck_sub_${sub.id}`,
        project_name: '',
        project_dir: '',
        label: sub.label ?? sub.type,
        role: 'sub',
        agent_type: sub.type,
        state: 'idle',
      },
    };
  }
  const rawSessions = await db.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1
      ORDER BY created_at ASC`,
    [targetServer.id],
  );
  const eligibleSessions: CollabSessionRow[] = [];
  for (const s of rawSessions) {
    if (!isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label })) continue;
    if (!await canUserAccessCollabSession(db, targetAccess, actingUserId, s.name, now)) continue;
    eligibleSessions.push(s);
  }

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

let collabTaskDetailTimeoutMsOverride: number | null = null;
export function setCollabTaskDetailTimeoutForTests(timeoutMs: number | null): void {
  collabTaskDetailTimeoutMsOverride = timeoutMs;
}

type PersistedRowEligibility =
  | {
      ok: true;
      sourceServer: CollabServerRow;
      sourceAccess: CollabAuthorizedServerAccess;
      targetServer: CollabServerRow;
      targetAccess: CollabAuthorizedServerAccess;
    }
  | {
      ok: false;
      reason: 'not_pending' | 'expired' | 'ineligible';
      failedCheck?: { status: 403 | 404; error: CollabErrorCode; message: string };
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
    resolveCollabServerAccess(db, row.from_server_id, row.user_id, now),
    resolveCollabServerAccess(db, row.to_server_id, row.user_id, now),
  ]);
  if (!sourceCheck.ok) {
    return { ok: false, reason: 'ineligible', failedCheck: sourceCheck };
  }
  if (!targetCheck.ok) {
    return { ok: false, reason: 'ineligible', failedCheck: targetCheck };
  }
  if (!await canUserAccessCollabSession(db, targetCheck.access, row.user_id, row.to_session, now)) {
    return {
      ok: false,
      reason: 'ineligible',
      failedCheck: {
        status: 403,
        error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
        message: 'Sender no longer holds participant permission on the target session',
      },
    };
  }
  if (sourceCheck.access.accessKind === 'session_share' || sourceCheck.access.accessKind === 'server_share') {
    let sourceSessionToVerify = row.reply_to_session?.trim() || '';
    if (!sourceSessionToVerify) {
      if (/^deck_sub_[A-Za-z0-9_-]+$/u.test(row.from_session)) {
        const subBinding = await readSessionBinding(db, row.from_server_id, row.from_session);
        sourceSessionToVerify = subBinding?.rootSessionName ?? '';
      } else if (isEligibleCollabTargetSession({ name: row.from_session })) {
        sourceSessionToVerify = row.from_session.trim();
      }
    }
    if (!sourceSessionToVerify || !await canUserAccessCollabSession(db, sourceCheck.access, row.user_id, sourceSessionToVerify, now)) {
      return {
        ok: false,
        reason: 'ineligible',
        failedCheck: {
          status: 403,
          error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
          message: 'Sender no longer holds participant permission on the source session',
        },
      };
    }
  }
  return {
    ok: true,
    sourceServer: sourceCheck.access.server,
    sourceAccess: sourceCheck.access,
    targetServer: targetCheck.access.server,
    targetAccess: targetCheck.access,
  };
}

function supportsTargetParticipantInbound(bridge: ReturnType<typeof WsBridge.get> | null): boolean {
  return Boolean(
    bridge
    && bridge.isDaemonConnected()
    && typeof bridge.hasDaemonCapability === 'function'
    && bridge.hasDaemonCapability(COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1),
  );
}

async function resolveCollabCrossAccountBinding(
  db: Database,
  row: CollabMessageRow,
  eligibility: Extract<PersistedRowEligibility, { ok: true }>,
  now: number,
): Promise<
  | {
      ok: true;
      sharedActor: SharedActorEnvelope;
      shareTarget: ShareTarget;
      accessOrigin: 'share' | 'server-member';
      actionId: string;
    }
  | { ok: false; reason: string }
> {
  let coverage: EffectiveCoverage;
  let shareTarget: ShareTarget;
  let origin: SharedActorEnvelope['origin'];
  let accessOrigin: 'share' | 'server-member';

  if (eligibility.targetAccess.accessKind === 'server_member') {
    shareTarget = { kind: 'server', serverId: eligibility.targetServer.id };
    origin = 'server-member';
    accessOrigin = 'server-member';
    coverage = {
      target: shareTarget,
      effectiveRole: 'participant',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: [],
      primaryShareId: null,
      authorizedAt: now,
    };
  } else {
    const resolvedCoverage = await resolveEffectiveShareCoverage(db, {
      userId: row.user_id,
      target: { kind: 'main', serverId: eligibility.targetServer.id, sessionName: row.to_session },
      now,
    });
    if (!resolvedCoverage || resolvedCoverage.effectiveRole !== 'participant') {
      return { ok: false, reason: 'share_coverage_invalid' };
    }
    coverage = resolvedCoverage;
    shareTarget = coverage.target;
    origin = eligibility.targetAccess.accessKind === 'server_share' ? 'shared-server' : 'shared-tab';
    accessOrigin = 'share';
  }

  const actionId = `collab-${row.id}`;
  const sharedActor = await buildHttpSharedActor(db, {
    userId: row.user_id,
    coverage,
    actionId,
    now,
    origin,
  });
  return { ok: true, sharedActor, shareTarget, accessOrigin, actionId };
}

/**
 * Build outbound WS / HTTP-pending payload for `row`.
 * Cross-account delivery is gated on `COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1` and carries
 * `requiresParticipantTurn: true` + `sharedActor`, deferring actual `trg_` minting to
 * per-turn redemption (`POST /messages/:messageId/redeem`) so bulk pending pages or ACK-loss
 * redeliveries never revoke an already-queued or running turn's active authority.
 */
async function prepareCollabDeliverPayload(
  db: Database,
  row: CollabMessageRow,
  eligibility: Extract<PersistedRowEligibility, { ok: true }>,
  bridge: ReturnType<typeof WsBridge.get> | null,
  now: number,
  expectedGeneration?: number,
): Promise<{ ok: true; payload: CollabDeliverPayload } | { ok: false; reason: string }> {
  const basePayload = rowToCollabDeliverPayload(row);
  if (row.user_id === eligibility.targetServer.user_id) {
    return { ok: true, payload: basePayload };
  }

  if (!bridge || !supportsTargetParticipantInbound(bridge)) {
    return { ok: false, reason: 'target_lacks_participant_inbound_capability' };
  }
  const deliveryGen = expectedGeneration ?? bridge.daemonConnectionGeneration();
  if (bridge.daemonConnectionGeneration() !== deliveryGen) {
    return { ok: false, reason: 'daemon_generation_changed' };
  }

  const binding = await resolveCollabCrossAccountBinding(db, row, eligibility, now);
  if (!binding.ok) {
    return binding;
  }
  if (!bridge.isDaemonConnected() || bridge.daemonConnectionGeneration() !== deliveryGen) {
    return { ok: false, reason: 'daemon_generation_changed' };
  }

  return {
    ok: true,
    payload: {
      ...basePayload,
      requiresParticipantTurn: true,
      sharedActor: binding.sharedActor,
    },
  };
}

function trySendCollabDeliverWithRollback(
  bridge: ReturnType<typeof WsBridge.get>,
  targetServerId: string,
  payload: CollabDeliverPayload,
  expectedGeneration?: number,
): boolean {
  const sent = bridge.trySendCollabDeliver(
    { type: COLLAB_WS_MSG.DELIVER, message: payload },
    expectedGeneration,
  );
  if (!sent && typeof payload[SHARED_MACHINE_AUTHORITY_FIELD] === 'string' && payload[SHARED_MACHINE_AUTHORITY_FIELD]) {
    revokeTurnAuthorityGrantByToken(targetServerId, payload[SHARED_MACHINE_AUTHORITY_FIELD]);
  }
  return sent;
}

async function resolveReplyToSessionOnSource(
  db: Database,
  fromServerId: string,
  fromSession: string,
  callerProjectKeys: readonly string[],
  sourceAccess: CollabAuthorizedServerAccess | null,
  actingUserId: string,
  authoritativeRootSession?: string | null,
  now = Date.now(),
): Promise<string | null> {
  if (!sourceAccess || !actingUserId) return null;
  const viewerDowngrades = (sourceAccess.accessKind === 'server_share' || sourceAccess.accessKind === 'session_share')
    ? await loadDirectViewerDowngradedSessions(db, fromServerId, actingUserId, now)
    : undefined;
  const canUseSession = async (sessionName: string): Promise<boolean> => (
    canUserAccessCollabSession(db, sourceAccess, actingUserId, sessionName, now, viewerDowngrades)
  );

  const rawSessions = await db.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1
      ORDER BY created_at ASC`,
    [fromServerId],
  );
  const eligible: CollabSessionRow[] = [];
  for (const s of rawSessions) {
    if (!isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label })) continue;
    if (!await canUseSession(s.name)) continue;
    eligible.push(s);
  }
  const eligibleNames = new Set(eligible.map((s) => s.name));

  // If the caller already holds a verified main/root session from turn authority, prefer it
  // when replying from that tree or from any sub-session under that tree.
  const trimmedAuthRoot = typeof authoritativeRootSession === 'string' ? authoritativeRootSession.trim() : '';
  if (
    trimmedAuthRoot
    && isEligibleCollabTargetSession({ name: trimmedAuthRoot })
    && (fromSession === trimmedAuthRoot || /^deck_sub_/u.test(fromSession))
    && (eligibleNames.has(trimmedAuthRoot) || await canUseSession(trimmedAuthRoot))
  ) {
    if (!/^deck_sub_/u.test(fromSession)) {
      return trimmedAuthRoot;
    }
    const subBinding = await readSessionBinding(db, fromServerId, fromSession);
    if (!subBinding?.rootSessionName || subBinding.rootSessionName === trimmedAuthRoot) {
      return trimmedAuthRoot;
    }
  }

  const exactSession = rawSessions.find((s) => s.name === fromSession);
  if (exactSession) {
    if (
      isEligibleCollabTargetSession({
        name: exactSession.name,
        role: exactSession.role,
        label: exactSession.label,
      })
      && await canUseSession(exactSession.name)
    ) {
      return exactSession.name;
    }
  } else if (
    !/^deck_.+_w\d+$/u.test(fromSession)
    && isEligibleCollabTargetSession({ name: fromSession })
    && await canUseSession(fromSession)
  ) {
    return fromSession;
  }

  if (eligible.length === 0) return null;

  if (/^deck_sub_[A-Za-z0-9_-]+$/u.test(fromSession)) {
    const binding = await readSessionBinding(db, fromServerId, fromSession);
    const parentCandidate = binding?.rootSessionName ?? binding?.parentSessionName ?? null;
    if (parentCandidate) {
      const parent = eligible.find((s) => s.name === parentCandidate);
      if (parent) return parent.name;
    }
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

interface CollabPodRuntimeScope {
  rebalancer: Pick<
    typeof daemonPodRebalancer,
    'isPgListening' | 'publishCollabNotify' | 'publishCollabRpcNotify' | 'registerCollabRpcWaiter' | 'cancelCollabRpcWaiter' | 'requestDaemonRebalance'
  >;
  getBridge: (serverId: string) => ReturnType<typeof WsBridge.get>;
  askOwnedDaemonFn?: typeof askOwnedDaemon;
}

const collabPodScopeAls = new AsyncLocalStorage<CollabPodRuntimeScope>();

export function withCollabPodRuntimeForTests<T>(
  scope: Partial<CollabPodRuntimeScope>,
  fn: () => T,
): T {
  const full: CollabPodRuntimeScope = {
    rebalancer: scope.rebalancer ?? daemonPodRebalancer,
    getBridge: scope.getBridge ?? ((id) => WsBridge.get(id)),
    askOwnedDaemonFn: scope.askOwnedDaemonFn ?? askOwnedDaemon,
  };
  return collabPodScopeAls.run(full, fn);
}

function getCollabPodRuntime(): CollabPodRuntimeScope {
  return collabPodScopeAls.getStore() ?? {
    rebalancer: daemonPodRebalancer,
    getBridge: (id) => WsBridge.get(id),
    askOwnedDaemonFn: askOwnedDaemon,
  };
}

function getBridgeForPod(serverId: string): ReturnType<typeof WsBridge.get> {
  return getCollabPodRuntime().getBridge(serverId);
}
const DEFAULT_SERVER_DELIVERY_RETRY_DELAYS_MS = [250, 1_000, 3_000, 8_000] as const;
const DEFAULT_ONLINE_ACK_WATCHDOG_DELAYS_MS = [1_500, 4_000, 10_000] as const;

interface CrossPodTaskRpcRequest {
  kind: 'task_brief';
  taskId: string;
  timeoutMs: number;
}

interface CrossPodHistoryRpcRequest {
  kind: 'session_history';
  sessionName: string;
  historyKind: 'text' | 'summary' | 'tool';
  limit: number;
  userId: string;
  includeSubSessions?: boolean;
  timeoutMs: number;
}

interface CrossPodSessionRenameRpcRequest {
  kind: 'session_rename';
  targetSession: string;
  label: string | null;
  callerSessionName?: string;
  enforceLocalCallerAuth?: boolean;
  phase?: 'prepare' | 'commit';
  labelVersion?: SessionLabelVersion;
  expectedSessionInstanceId?: string | null;
  timeoutMs: number;
}

interface CrossPodSessionCreateRpcRequest {
  kind: 'session_create';
  project: string;
  dir?: string;
  agentType?: string;
  label?: string | null;
  model?: string;
  effort?: string;
  timeoutMs: number;
}

type CrossPodCollabRpcRequest =
  | CrossPodTaskRpcRequest
  | CrossPodHistoryRpcRequest
  | CrossPodSessionRenameRpcRequest
  | CrossPodSessionCreateRpcRequest;

type CrossPodTaskRpcPayload = { ok: true; reply: Record<string, unknown> } | { ok: false; error: string };
type CrossPodSessionControlRpcPayload = { ok: true; reply: Record<string, unknown> } | { ok: false; error: string };
type CrossPodHistoryRpcPayload =
  | CollabHistoryRpcResult
  | { ok: false; reason: 'abandoned' | 'timeout' | 'offline' };

async function executeLocalSessionRenameRpc(
  targetServerId: string,
  params: {
    targetSession: string;
    label: string | null;
    callerSessionName?: string;
    enforceLocalCallerAuth?: boolean;
    phase?: 'prepare' | 'commit';
    labelVersion?: SessionLabelVersion;
    expectedSessionInstanceId?: string | null;
  },
  timeoutMs: number,
  askFn: typeof askOwnedDaemon = getCollabPodRuntime().askOwnedDaemonFn ?? askOwnedDaemon,
): Promise<{ reply: Record<string, unknown> } | { error: string }> {
  return askFn(
    targetServerId,
    {
      type: SESSION_CONTROL_RPC_MSG.RENAME_REQUEST,
      requestId: `collab-rename-${randomUUID()}`,
      targetSession: params.targetSession,
      label: params.label,
      ...(params.callerSessionName ? { callerSessionName: params.callerSessionName } : {}),
      ...(params.enforceLocalCallerAuth ? { enforceLocalCallerAuth: true } : {}),
      ...(params.phase ? { phase: params.phase } : {}),
      ...(params.labelVersion ? { labelVersion: params.labelVersion } : {}),
      ...('expectedSessionInstanceId' in params ? { expectedSessionInstanceId: params.expectedSessionInstanceId } : {}),
    },
    timeoutMs,
  );
}

async function executeLocalSessionCreateRpc(
  targetServerId: string,
  params: {
    project: string;
    dir?: string;
    agentType?: string;
    label?: string | null;
    model?: string;
    effort?: string;
  },
  timeoutMs: number,
  askFn: typeof askOwnedDaemon = getCollabPodRuntime().askOwnedDaemonFn ?? askOwnedDaemon,
): Promise<{ reply: Record<string, unknown> } | { error: string }> {
  return askFn(
    targetServerId,
    {
      type: SESSION_CONTROL_RPC_MSG.CREATE_REQUEST,
      requestId: `collab-create-${randomUUID()}`,
      project: params.project,
      ...(params.dir !== undefined ? { dir: params.dir } : {}),
      ...(params.agentType ? { agentType: params.agentType } : {}),
      ...('label' in params && params.label !== undefined ? { label: params.label } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
    },
    timeoutMs,
  );
}

async function executeLocalTaskBriefRpc(
  targetServerId: string,
  taskId: string,
  timeoutMs: number,
  askFn: typeof askOwnedDaemon = getCollabPodRuntime().askOwnedDaemonFn ?? askOwnedDaemon,
): Promise<{ reply: Record<string, unknown> } | { error: string }> {
  return askFn(
    targetServerId,
    {
      type: TASK_PAIR_BRIEF_MSG.REQUEST,
      requestId: `collab-task-${randomUUID()}`,
      taskId,
    },
    timeoutMs,
  );
}

async function executeLocalSessionHistoryRpc(
  targetServerId: string,
  params: {
    sessionName: string;
    kind: 'text' | 'summary' | 'tool';
    limit: number;
    userId: string;
    includeSubSessions?: boolean;
  },
  timeoutMs: number,
): Promise<CrossPodHistoryRpcPayload> {
  const bridge = getBridgeForPod(targetServerId);
  if (!bridge.isDaemonConnected()) {
    return { ok: false, reason: 'offline' };
  }
  const generation = bridge.daemonConnectionGeneration();
  const correlationId = randomUUID();
  const pending = registerPendingCollabHistory(targetServerId, correlationId, generation, timeoutMs);
  const sent = bridge.trySendCollabHistoryRequest(
    {
      type: COLLAB_WS_MSG.HISTORY_REQUEST,
      correlationId,
      sessionName: params.sessionName,
      kind: params.kind,
      limit: params.limit,
      userId: params.userId,
      ...(params.includeSubSessions ? { includeSubSessions: true } : {}),
    },
    generation,
  );
  if (sent !== 'sent') {
    cancelPendingCollabHistory(correlationId);
    return { ok: false, reason: sent === 'offline' ? 'offline' : 'abandoned' };
  }
  return pending;
}

/**
 * Best-effort host/session text-history RPC usable by same-pod and cross-pod
 * server routes (e.g. Quick-Collab host context attachment). Never throws on
 * offline daemons or timeouts.
 */
export async function fetchCollabSessionHistoryRpc(
  db: Database,
  targetServerId: string,
  params: {
    sessionName: string;
    kind: 'text' | 'summary' | 'tool';
    limit: number;
    userId: string;
    includeSubSessions?: boolean;
  },
  timeoutMs: number,
): Promise<CrossPodHistoryRpcPayload> {
  const safeTimeout = Math.max(100, timeoutMs);
  const bridge = getBridgeForPod(targetServerId);
  if (bridge.isDaemonConnected()) {
    return executeLocalSessionHistoryRpc(targetServerId, params, safeTimeout);
  }
  const forwarded = await executeCrossPodCollabRpc<CrossPodHistoryRpcPayload>(db, targetServerId, {
    kind: 'session_history',
    sessionName: params.sessionName,
    historyKind: params.kind,
    limit: params.limit,
    userId: params.userId,
    ...(params.includeSubSessions ? { includeSubSessions: true } : {}),
    timeoutMs: safeTimeout,
  });
  if (!forwarded.available) {
    return { ok: false, reason: 'offline' };
  }
  return forwarded.completed ? forwarded.payload : { ok: false, reason: 'timeout' };
}

const COLLAB_RPC_COMMITTING_GRACE_MS = 60_000;
const COLLAB_RPC_COMMIT_DRAIN_WAIT_MS = SESSION_RENAME_COMMIT_DRAIN_MS;

async function executeCrossPodCollabRpc<T>(
  db: Database,
  targetServerId: string,
  request: CrossPodCollabRpcRequest,
): Promise<{ available: false } | { available: true; completed: true; payload: T } | { available: true; completed: false }> {
  const runtime = getCollabPodRuntime();
  if (!runtime.rebalancer.isPgListening()) {
    return { available: false };
  }
  const now = Date.now();
  const requestId = randomUUID();
  const expiresAt = now + Math.max(100, request.timeoutMs);
  try {
    await db.execute(
      `INSERT INTO cross_server_collab_rpc (id, target_server_id, kind, request_json, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6)`,
      [requestId, targetServerId, request.kind, JSON.stringify(request), now, expiresAt],
    );
  } catch (err) {
    logger.warn({ err, targetServerId, kind: request.kind }, 'Failed inserting cross-pod collab RPC row');
    return { available: false };
  }

  const waiter = runtime.rebalancer.registerCollabRpcWaiter(requestId, request.timeoutMs);
  const published = await runtime.rebalancer.publishCollabRpcNotify(db, {
    kind: 'req',
    requestId,
    targetServerId,
  }).catch(() => false);
  if (!published) {
    runtime.rebalancer.cancelCollabRpcWaiter(requestId);
    await db.execute('DELETE FROM cross_server_collab_rpc WHERE id = $1', [requestId]).catch(() => {});
    return { available: false };
  }

  const isLockOrStatementTimeoutError = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const code = (err as { code?: unknown }).code;
    return code === '55P03' || code === '57014';
  };

  const completed = await waiter;
  let finalRow: { status: string; response_json: string | null } | null = null;
  if (request.kind === 'session_rename' && request.phase === 'commit') {
    const drainDeadline = Date.now() + COLLAB_RPC_COMMIT_DRAIN_WAIT_MS;
    const remainingDrainOpts = (capLockMs = SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS) => {
      const rem = Math.max(1, drainDeadline - Date.now());
      return {
        lockTimeoutMs: Math.min(capLockMs, rem),
        statementTimeoutMs: Math.min(SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS, rem),
      };
    };
    const waiterTxOptions = {
      lockTimeoutMs: SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS,
      statementTimeoutMs: SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS,
    };
    let expireConfirmed = false;
    let lockContended = false;
    if (!completed) {
      // Attempt to atomically expire pending/claimed rows with bounded timeouts.
      // Under PostgreSQL READ COMMITTED MVCC, an uncommitted executor transaction holding the row
      // lock leaves SELECT reading 'claimed' and fails this UPDATE with 55P03 (lock_not_available).
      // Treat 55P03/57014 as IN-FLIGHT, never as confirmed expired/cancelled.
      try {
        const expireQuery = (qdb: Database) => qdb.queryOne<{ status: string }>(
          `UPDATE cross_server_collab_rpc
              SET status = 'expired'
            WHERE id = $1
              AND status IN ('pending', 'claimed')
          RETURNING status`,
          [requestId],
        );
        const expired = await (typeof db.transaction === 'function' ? db.transaction(expireQuery, remainingDrainOpts()) : expireQuery(db));
        expireConfirmed = expired?.status === 'expired';
      } catch (err) {
        if (isLockOrStatementTimeoutError(err)) {
          lockContended = true;
        }
      }
    }
    let row = await db.queryOne<{ status: string; response_json: string | null }>(
      'SELECT status, response_json FROM cross_server_collab_rpc WHERE id = $1',
      [requestId],
    ).catch(() => null);
    // Drain when the row is visibly 'committing' OR when expire hit lock contention while MVCC
    // still shows 'claimed' (meaning an uncommitted executor transaction may commit right after).
    if (!expireConfirmed && (row?.status === 'committing' || (lockContended && row?.status === 'claimed'))) {
      while (Date.now() < drainDeadline && (!row || row.status === 'committing' || row.status === 'claimed')) {
        await new Promise((r) => setTimeout(r, 25));
        row = await db.queryOne<{ status: string; response_json: string | null }>(
          'SELECT status, response_json FROM cross_server_collab_rpc WHERE id = $1',
          [requestId],
        ).catch(() => null);
        if (row?.status === 'completed' || row?.status === 'expired') break;
        if (row?.status === 'claimed' && Date.now() < drainDeadline) {
          // If the executor rolled back and released the lock, confirm expire CAS wins before returning 504.
          try {
            const retryExpire = (qdb: Database) => qdb.queryOne<{ status: string }>(
              `UPDATE cross_server_collab_rpc
                  SET status = 'expired'
                WHERE id = $1
                  AND status IN ('pending', 'claimed')
              RETURNING status`,
              [requestId],
            );
            const expired = await (typeof db.transaction === 'function'
              ? db.transaction(retryExpire, remainingDrainOpts(250))
              : retryExpire(db));
            if (expired?.status === 'expired') {
              expireConfirmed = true;
              row = { status: 'expired', response_json: null };
              break;
            }
          } catch (err) {
            if (!isLockOrStatementTimeoutError(err)) break;
          }
        }
      }
    }
    const deleteQuery = (qdb: Database) => qdb.queryOne<{ status: string; response_json: string | null }>(
      'DELETE FROM cross_server_collab_rpc WHERE id = $1 AND status <> $2 RETURNING status, response_json',
      [requestId, 'committing'],
    );
    const deleted = await (typeof db.transaction === 'function' ? db.transaction(deleteQuery, waiterTxOptions) : deleteQuery(db)).catch(() => null);
    const cleanupNow = Date.now();
    void db.execute(
      'DELETE FROM cross_server_collab_rpc WHERE expires_at < $1 AND (status <> $2 OR expires_at < $3)',
      [cleanupNow, 'committing', cleanupNow - COLLAB_RPC_COMMITTING_GRACE_MS],
    ).catch(() => {});
    finalRow = (deleted && deleted.status === 'completed' ? deleted : row);
  } else {
    const deleted = await db.queryOne<{ status: string; response_json: string | null }>(
      'DELETE FROM cross_server_collab_rpc WHERE id = $1 RETURNING status, response_json',
      [requestId],
    ).catch(() => null);
    const cleanupNow = Date.now();
    void db.execute(
      'DELETE FROM cross_server_collab_rpc WHERE expires_at < $1 AND (status <> $2 OR expires_at < $3)',
      [cleanupNow, 'committing', cleanupNow - COLLAB_RPC_COMMITTING_GRACE_MS],
    ).catch(() => {});
    finalRow = deleted;
  }

  if (!completed && (!finalRow || finalRow.status !== 'completed' || !finalRow.response_json)) {
    return { available: true, completed: false };
  }
  if (!finalRow?.response_json) {
    return { available: true, completed: false };
  }
  try {
    return { available: true, completed: true, payload: JSON.parse(finalRow.response_json) as T };
  } catch {
    return { available: true, completed: false };
  }
}

export async function handleCollabRpcOnPod(
  db: Database,
  notification: CollabRpcNotifyPayload,
): Promise<void> {
  if (notification.kind !== 'req' || !notification.targetServerId) return;
  const bridge = getBridgeForPod(notification.targetServerId);
  if (!bridge.isDaemonConnected()) return;
  const now = Date.now();
  const claimed = await db.queryOne<{
    id: string;
    target_server_id: string;
    kind: string;
    request_json: string;
    expires_at: number;
  }>(
    `UPDATE cross_server_collab_rpc
        SET status = 'claimed'
      WHERE id = $1
        AND target_server_id = $2
        AND status = 'pending'
        AND expires_at > $3
      RETURNING id, target_server_id, kind, request_json, expires_at`,
    [notification.requestId, notification.targetServerId, now],
  );
  if (!claimed) return;

  let parsedReq: CrossPodCollabRpcRequest | null = null;
  let alreadyCompletedInTx = false;
  let responsePayload: CrossPodTaskRpcPayload | CrossPodHistoryRpcPayload | CrossPodSessionControlRpcPayload;
  try {
    const req = JSON.parse(claimed.request_json) as CrossPodCollabRpcRequest;
    parsedReq = req;
    if (req.kind === 'task_brief') {
      const res = await executeLocalTaskBriefRpc(
        claimed.target_server_id,
        req.taskId,
        req.timeoutMs,
      );
      responsePayload = 'reply' in res ? { ok: true, reply: res.reply } : { ok: false, error: res.error };
    } else if (req.kind === 'session_history') {
      responsePayload = await executeLocalSessionHistoryRpc(
        claimed.target_server_id,
        {
          sessionName: req.sessionName,
          kind: req.historyKind,
          limit: req.limit,
          userId: req.userId,
          ...(req.includeSubSessions ? { includeSubSessions: true } : {}),
        },
        req.timeoutMs,
      );
    } else if (req.kind === 'session_rename') {
      const remainingMs = Math.min(req.timeoutMs, claimed.expires_at - Date.now());
      if (remainingMs <= 0) {
        if (req.phase === 'commit') {
          bridge.sendSessionRenameFinalize({ targetSession: req.targetSession, labelVersion: req.labelVersion, committed: false });
        }
        responsePayload = { ok: false, error: 'timeout' };
      } else {
        const res = await executeLocalSessionRenameRpc(
          claimed.target_server_id,
          {
            targetSession: req.targetSession,
            label: req.label,
            ...(req.callerSessionName ? { callerSessionName: req.callerSessionName } : {}),
            ...(req.enforceLocalCallerAuth ? { enforceLocalCallerAuth: true } : {}),
            ...(req.phase ? { phase: req.phase } : {}),
            ...(req.labelVersion ? { labelVersion: req.labelVersion } : {}),
            ...('expectedSessionInstanceId' in req ? { expectedSessionInstanceId: req.expectedSessionInstanceId } : {}),
          },
          remainingMs,
        );
        if ('error' in res) {
          if (req.phase === 'commit') {
            bridge.sendSessionRenameFinalize({ targetSession: req.targetSession, labelVersion: req.labelVersion, committed: false });
          }
          responsePayload = { ok: false, error: res.error };
        } else if (req.phase === 'commit' && res.reply.ok === true) {
          const targetBridge = getBridgeForPod(claimed.target_server_id);
          const sessionKind = res.reply.sessionKind === 'sub' ? 'sub' : 'main';
          const subId = sessionKind === 'sub' && req.targetSession.startsWith(SUBSESSION_NAME_PREFIX)
            ? req.targetSession.slice(SUBSESSION_NAME_PREFIX.length)
            : undefined;
          const commitLabel = res.reply.label !== undefined ? (res.reply.label as string | null) : req.label;
          const commitVersion = (res.reply.labelVersion as SessionLabelVersion | undefined) ?? req.labelVersion;
          const hasInstanceId = 'sessionInstanceId' in res.reply || 'expectedSessionInstanceId' in req;
          const commitInstanceId = 'sessionInstanceId' in res.reply
            ? (typeof res.reply.sessionInstanceId === 'string' && res.reply.sessionInstanceId ? res.reply.sessionInstanceId : null)
            : (req.expectedSessionInstanceId ?? null);
          const successPayload: CrossPodSessionControlRpcPayload = { ok: true, reply: { ...res.reply, applied: true } };
          let wroteReceiptInTx = false;
          // Atomically guard `claimed -> committing`, write the label, AND write `status = 'completed'`
          // receipt in ONE PostgreSQL transaction. Broadcast and finalize run strictly after COMMIT.
          const commitRes = await targetBridge.applyConfirmedSessionLabel(db, {
            sessionName: req.targetSession,
            sessionKind,
            subId,
            label: commitLabel,
            labelVersion: commitVersion,
            ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}),
            transactional: true,
            beforeWrite: async (tx) => {
              const commitGuard = await tx.queryOne<{ id: string }>(
                `UPDATE cross_server_collab_rpc
                    SET status = 'committing'
                  WHERE id = $1
                    AND status = 'claimed'
                    AND expires_at > $2
                  RETURNING id`,
                [claimed.id, Date.now()],
              );
              return Boolean(commitGuard);
            },
            afterWrite: async (tx) => {
              const receipt = await tx.execute(
                `UPDATE cross_server_collab_rpc
                    SET status = 'completed',
                        response_json = $2,
                        completed_at = $3
                  WHERE id = $1
                    AND status IN ('claimed', 'committing')`,
                [claimed.id, JSON.stringify(successPayload), Date.now()],
              );
              if ((receipt?.changes ?? 0) === 0) {
                throw new Error('collab_rpc_receipt_not_written');
              }
              wroteReceiptInTx = true;
            },
          });
          if (commitRes.aborted) {
            targetBridge.sendSessionRenameFinalize({ targetSession: req.targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
            responsePayload = { ok: false, error: 'timeout' };
          } else if (commitRes.conflict) {
            targetBridge.sendSessionRenameFinalize({ targetSession: req.targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
            responsePayload = { ok: true, reply: { ok: false, error: SESSION_RENAME_ERROR.CONFLICT, message: 'Rename conflicted with a newer or different label at the same version', ...commitRes } };
          } else if (commitRes.notFound) {
            targetBridge.sendSessionRenameFinalize({ targetSession: req.targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
            responsePayload = { ok: true, reply: { ok: false, error: SESSION_RENAME_ERROR.SESSION_NOT_FOUND, message: `Session not found: ${req.targetSession}`, ...commitRes } };
          } else {
            alreadyCompletedInTx = wroteReceiptInTx;
            targetBridge.sendSessionRenameFinalize({
              targetSession: req.targetSession,
              label: commitLabel,
              labelVersion: commitVersion,
              ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}),
              committed: true,
            });
            responsePayload = { ok: true, reply: { ...res.reply, ...commitRes } };
          }
        } else {
          responsePayload = { ok: true, reply: res.reply };
        }
      }
    } else if (req.kind === 'session_create') {
      const res = await executeLocalSessionCreateRpc(
        claimed.target_server_id,
        {
          project: req.project,
          ...(req.dir !== undefined ? { dir: req.dir } : {}),
          ...(req.agentType ? { agentType: req.agentType } : {}),
          ...('label' in req && req.label !== undefined ? { label: req.label } : {}),
          ...(req.model ? { model: req.model } : {}),
          ...(req.effort ? { effort: req.effort } : {}),
        },
        req.timeoutMs,
      );
      responsePayload = 'reply' in res ? { ok: true, reply: res.reply } : { ok: false, error: res.error };
    } else {
      responsePayload = { ok: false, reason: 'abandoned' };
    }
  } catch {
    if (parsedReq?.kind === 'session_rename' && parsedReq.phase === 'commit') {
      bridge.sendSessionRenameFinalize({
        targetSession: parsedReq.targetSession,
        labelVersion: parsedReq.labelVersion,
        committed: false,
      });
    }
    responsePayload = { ok: false, reason: 'abandoned' };
  }

  if (!alreadyCompletedInTx) {
    await db.execute(
      `UPDATE cross_server_collab_rpc
          SET status = 'completed',
              response_json = $2,
              completed_at = $3
        WHERE id = $1
          AND status IN ('claimed', 'committing')`,
      [claimed.id, JSON.stringify(responsePayload), Date.now()],
    ).catch(() => {});
  }
  await getCollabPodRuntime().rebalancer.publishCollabRpcNotify(db, {
    kind: 'res',
    requestId: claimed.id,
  }).catch(() => {});
}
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

  const localBridge = getBridgeForPod(toServerId);
  if (localBridge.isDaemonConnected()) {
    const prepared = await prepareCollabDeliverPayload(db, row, eligibility, localBridge, now);
    if (!prepared.ok) {
      return;
    }
    const sent = trySendCollabDeliverWithRollback(localBridge, toServerId, prepared.payload);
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
  const notified = await getCollabPodRuntime().rebalancer.publishCollabNotify(db, {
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
  const bridge = getBridgeForPod(toServerId);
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
  const prepared = await prepareCollabDeliverPayload(db, row, eligibility, bridge, now);
  if (!prepared.ok) return false;
  const sent = trySendCollabDeliverWithRollback(bridge, toServerId, prepared.payload);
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

/** Drain pending non-expired messages across all pages on daemon WS auth/reconnect for eligible active FULL servers. */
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
  const bridge = getBridgeForPod(serverId);
  if (!bridge.isDaemonConnected()) return 0;
  const serverRow = await db.queryOne<CollabServerRow>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [serverId],
  );
  if (!serverRow) return 0;
  const targetCheck = await assertCollabDaemonActive(db, serverId, serverRow.user_id);
  if (!targetCheck.ok) return 0;

  let sentCount = 0;
  let cursor: CollabPendingCursor | null = initialCursor;
  const cappedPages = Math.max(1, maxPages);
  let hasMorePages = false;
  for (let page = 0; page < cappedPages; page += 1) {
    const rows = await queryPendingRowsPage(db, serverId, effectiveNow, pageSize, cursor);
    if (rows.length === 0) break;
    for (const row of rows) {
      const eligibility = await verifyPersistedRowDeliveryEligibility(db, row, effectiveNow);
      if (!eligibility.ok) continue;
      const prepared = await prepareCollabDeliverPayload(
        db,
        row,
        eligibility,
        bridge,
        effectiveNow,
        expectedGeneration,
      );
      if (!prepared.ok) continue;
      const pushed = trySendCollabDeliverWithRollback(bridge, serverId, prepared.payload, expectedGeneration);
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
        if (!getBridgeForPod(serverId).isDaemonConnected()) return;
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
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { sourceServer, actingUserId } = caller;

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

  const selfObservations = await loadAuthorizedCollabQuotaObservations(
    c.env.DB,
    caller.sourceAccess,
    actingUserId,
    undefined,
    now,
  );
  const selfServer: CollabSelfServerSummary = {
    serverId: sourceServer.id,
    serverName: sourceServer.name,
    quotaSummary: buildCollabServerQuotaSummary(selfObservations, now),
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

  const authorizedServers = (await listAuthorizedCollabServersForUser(c.env.DB, actingUserId, serverId, now))
    .filter((entry) => matchesServerFilter(entry.server, serverFilter));

  const out: CollabTargetServer[] = [];
  for (const access of authorizedServers) {
    const server = access.server;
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
    const viewerDowngrades = (access.accessKind === 'server_share' || access.accessKind === 'session_share')
      ? await loadDirectViewerDowngradedSessions(c.env.DB, server.id, actingUserId, now)
      : undefined;
    const sessions: CollabTargetSession[] = [];
    for (const s of rawSessions) {
      if (!isEligibleCollabTargetSession({ name: s.name, role: s.role, label: s.label })) continue;
      if (!await canUserAccessCollabSession(c.env.DB, access, actingUserId, s.name, now, viewerDowngrades)) continue;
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

    const serverObservations = await loadAuthorizedCollabQuotaObservations(
      c.env.DB,
      access,
      actingUserId,
      rawSessions,
      now,
      viewerDowngrades,
    );
    out.push({
      serverId: server.id,
      serverName: server.name,
      online,
      lastHeartbeatAt: server.last_heartbeat_at ?? null,
      matchesProject: sessions.some((s) => s.matchesProject),
      quotaSummary: buildCollabServerQuotaSummary(serverObservations, now),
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

function cleanCollabOptionalLabel(raw: string | null | undefined, sessionId?: string | null): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || isInternalSessionDisplayValue(trimmed, sessionId ?? undefined)) return null;
  return trimmed;
}

function cleanCollabOptionalModel(raw: string | null | undefined, auditor?: string | null): string | null {
  if (auditor && isNoAuditorSentinel(auditor)) return null;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || isNoAuditorSentinel(trimmed)) return null;
  return trimmed;
}

function buildCollabTaskBlockedBy(scheduling: GlobalTaskSchedulingSummary | undefined): CollabTaskBlockedBy | null {
  if (!scheduling) return null;
  const note = formatCollabTaskShortSummary(scheduling.note);
  const hasContent = Boolean(
    scheduling.manual
    || scheduling.dependsOn?.length
    || scheduling.hiddenDependencyCount
    || note,
  );
  if (!hasContent) return null;
  return {
    ...(scheduling.manual ? { manual: true } : {}),
    ...(scheduling.dependsOn?.length ? { dependsOn: scheduling.dependsOn } : {}),
    ...(scheduling.dependencyTitles && Object.keys(scheduling.dependencyTitles).length > 0
      ? { dependencyTitles: scheduling.dependencyTitles }
      : {}),
    ...(scheduling.completedDepIds?.length ? { completedDepIds: scheduling.completedDepIds } : {}),
    ...(scheduling.hiddenDependencyCount ? { hiddenDependencyCount: scheduling.hiddenDependencyCount } : {}),
    ...(note ? { note } : {}),
  };
}

function toCompactCollabAudit(audit: GlobalTaskAuditSummary | undefined): CollabTaskCompactAudit | null {
  if (!audit) return null;
  return {
    verb: audit.verb,
    round: audit.round,
    counts: { ...audit.counts },
  };
}

function mapCollabTaskSummaryRow(input: {
  row: CollabTaskSummaryRow;
  server: CollabServerRow;
  online: boolean;
  isSelf: boolean;
  liveBrainLabel?: string | null;
  liveBrainProject?: string | null;
  matchesProject: boolean;
}): CollabTaskSummary {
  const { row, server, online, isSelf, matchesProject } = input;
  const isTerminal = row.is_terminal === true || row.is_terminal === 1 || isGlobalTaskTerminalStatus(String(row.status || ''));
  const flags = parseTaskFlagsJson(row.flags_json);
  const parsedAudit = parseTaskLastAuditJson(row.last_audit_json);
  const parsedAuditHistory = parseTaskAuditHistoryJson(row.audit_history_json);
  const explicitReworkCount = row.rework_count !== undefined && row.rework_count !== null && Number.isFinite(Number(row.rework_count))
    ? Math.max(0, Math.floor(Number(row.rework_count)))
    : null;
  const reworkCount = resolveCollabTaskReworkCount({
    reworkCount: explicitReworkCount,
    auditHistory: parsedAuditHistory ?? null,
    lastAudit: parsedAudit ?? null,
  });
  const p0Trend = buildCollabTaskP0Trend({
    auditHistory: parsedAuditHistory ?? null,
    lastAudit: parsedAudit ?? null,
  });
  const parsedScheduling = !isTerminal ? parseTaskSchedulingJson(row.scheduling_json) : undefined;
  const blockedBy = buildCollabTaskBlockedBy(parsedScheduling);
  const compactItems: GlobalTaskChecklistItem[] = parseTaskChecklistItemsJson(row.checklist_items_json) ?? [];
  const counts = normalizeGlobalChecklist({
    total: Number(row.checklist_total ?? 0),
    implemented: Number(row.checklist_implemented ?? 0),
    audited: Number(row.checklist_audited ?? 0),
  });
  const auditor = typeof row.auditor === 'string' && row.auditor.trim() ? row.auditor.trim() : undefined;
  const brainLabel = pickReadableSessionDisplay(
    [input.liveBrainLabel, row.brain_label, input.liveBrainProject, row.project_name],
    row.brain_session,
  ) ?? row.brain_label ?? row.brain_session;
  const shortSummary = formatCollabTaskShortSummary(
    blockedBy?.note ?? row.live_summary ?? parsedAudit?.summary,
  );

  return {
    serverId: row.server_id,
    serverName: server.name,
    online,
    isSelf,
    taskId: row.task_id,
    projectName: row.project_name,
    brainSession: row.brain_session,
    brainLabel,
    executorLabel: cleanCollabOptionalLabel(row.executor_label),
    auditorLabel: isNoAuditorSentinel(auditor) ? null : cleanCollabOptionalLabel(row.auditor_label, auditor),
    executorModel: cleanCollabOptionalModel(row.executor_model),
    auditorModel: cleanCollabOptionalModel(row.auditor_model, auditor),
    title: row.title,
    summary: shortSummary,
    status: row.status,
    round: Number(row.round) || 0,
    reworkCount,
    flags,
    blockedBy,
    lastAudit: toCompactCollabAudit(parsedAudit),
    p0Trend,
    checklist: {
      total: counts.total,
      implemented: counts.implemented,
      audited: counts.audited,
      items: compactItems,
    },
    checklistTotal: counts.total,
    checklistImplemented: counts.implemented,
    checklistAudited: counts.audited,
    liveSummary: shortSummary,
    needsAttention: row.needs_attention === true || row.needs_attention === 1 || isGlobalTaskAttentionNeeded(row.status, flags),
    isTerminal,
    updatedAt: Number(row.updated_at) || 0,
    matchesProject,
  };
}

function buildOfflineCollabTaskDetail(input: {
  row: CollabTaskSummaryRow;
  server: CollabServerRow;
  online: boolean;
  isSelf: boolean;
  liveBrainLabel?: string | null;
  liveBrainProject?: string | null;
  fallbackReason: string;
}): CollabTaskDetail {
  const { row, server, online, isSelf, fallbackReason } = input;
  const isTerminal = row.is_terminal === true || row.is_terminal === 1 || isGlobalTaskTerminalStatus(String(row.status || ''));
  const flags = parseTaskFlagsJson(row.flags_json);
  const parsedAudit = parseTaskLastAuditJson(row.last_audit_json);
  const parsedAuditHistory = parseTaskAuditHistoryJson(row.audit_history_json);
  const explicitReworkCount = row.rework_count !== undefined && row.rework_count !== null && Number.isFinite(Number(row.rework_count))
    ? Math.max(0, Math.floor(Number(row.rework_count)))
    : null;
  const reworkCount = resolveCollabTaskReworkCount({
    reworkCount: explicitReworkCount,
    auditHistory: parsedAuditHistory ?? null,
    lastAudit: parsedAudit ?? null,
  });
  const p0Trend = buildCollabTaskP0Trend({
    auditHistory: parsedAuditHistory ?? null,
    lastAudit: parsedAudit ?? null,
  });
  const parsedScheduling = !isTerminal ? parseTaskSchedulingJson(row.scheduling_json) : undefined;
  const blockedBy = buildCollabTaskBlockedBy(parsedScheduling);
  const compactItems: GlobalTaskChecklistItem[] = parseTaskChecklistItemsJson(row.checklist_items_json) ?? [];
  const counts = normalizeGlobalChecklist({
    total: Number(row.checklist_total ?? 0),
    implemented: Number(row.checklist_implemented ?? 0),
    audited: Number(row.checklist_audited ?? 0),
  });
  const auditor = typeof row.auditor === 'string' && row.auditor.trim() ? row.auditor.trim() : undefined;
  const brainLabel = pickReadableSessionDisplay(
    [input.liveBrainLabel, row.brain_label, input.liveBrainProject, row.project_name],
    row.brain_session,
  ) ?? row.brain_label ?? row.brain_session;
  const startedAtNum = Number(row.started_at ?? 0) || 0;
  const endedAtNum = Number(row.ended_at ?? 0) || 0;
  const createdAtNum = Number(row.created_at ?? 0) || 0;
  return {
    serverId: row.server_id,
    serverName: server.name,
    online,
    isSelf,
    taskId: row.task_id,
    projectName: row.project_name,
    brainSession: row.brain_session,
    brainLabel,
    executorLabel: cleanCollabOptionalLabel(row.executor_label),
    auditorLabel: isNoAuditorSentinel(auditor) ? null : cleanCollabOptionalLabel(row.auditor_label, auditor),
    executorModel: cleanCollabOptionalModel(row.executor_model),
    auditorModel: cleanCollabOptionalModel(row.auditor_model, auditor),
    title: row.title,
    status: row.status,
    round: Number(row.round) || 0,
    reworkCount,
    flags,
    needsAttention: row.needs_attention === true || row.needs_attention === 1 || isGlobalTaskAttentionNeeded(row.status, flags),
    isTerminal,
    offlineFallback: true,
    fallbackReason,
    brief: null,
    liveSummary: typeof row.live_summary === 'string' && row.live_summary.trim() ? row.live_summary.trim() : null,
    blockedBy,
    lastAudit: toCompactCollabAudit(parsedAudit),
    p0Trend,
    checklist: {
      total: counts.total,
      implemented: counts.implemented,
      audited: counts.audited,
      items: compactItems,
    },
    workspace: null,
    startedAt: startedAtNum > 0 ? startedAtNum : null,
    endedAt: endedAtNum > 0 ? endedAtNum : null,
    createdAt: createdAtNum > 0 ? createdAtNum : (Number(row.updated_at) || 0),
    updatedAt: Number(row.updated_at) || 0,
  };
}

function buildLiveCollabTaskDetail(input: {
  taskId: string;
  reply: TaskPairBriefResponse;
  dbRow: CollabTaskSummaryRow | null;
  server: CollabServerRow;
  online: boolean;
  isSelf: boolean;
  liveBrainLabel?: string | null;
  liveBrainProject?: string | null;
}): CollabTaskDetail {
  const { taskId, reply, dbRow, server, online, isSelf } = input;
  const status = typeof reply.status === 'string' && reply.status.trim()
    ? reply.status.trim()
    : (dbRow?.status ?? 'working');
  const isTerminal = isGlobalTaskTerminalStatus(status);
  const flags = Array.isArray(reply.flags)
    ? reply.flags.filter((f): f is string => typeof f === 'string')
    : parseTaskFlagsJson(dbRow?.flags_json);
  const auditor = typeof reply.auditor === 'string' && reply.auditor.trim()
    ? reply.auditor.trim()
    : (typeof dbRow?.auditor === 'string' && dbRow.auditor.trim() ? dbRow.auditor.trim() : undefined);
  const brainSession = typeof reply.brainSession === 'string' && reply.brainSession.trim()
    ? reply.brainSession.trim()
    : (dbRow?.brain_session ?? '');
  const projectName = typeof reply.projectName === 'string' && reply.projectName.trim()
    ? reply.projectName.trim()
    : (dbRow?.project_name ?? '');
  const brainLabel = pickReadableSessionDisplay(
    [reply.brainLabel, input.liveBrainLabel, dbRow?.brain_label, input.liveBrainProject, projectName],
    brainSession,
  ) ?? dbRow?.brain_label ?? brainSession;
  const scheduling = !isTerminal
    ? (reply.scheduling ?? parseTaskSchedulingJson(dbRow?.scheduling_json))
    : undefined;
  const blockedBy = buildCollabTaskBlockedBy(scheduling);

  const rawBrief = typeof reply.brief === 'string' ? reply.brief : '';
  const briefCodePoints = Array.from(rawBrief);
  const briefTruncated = briefCodePoints.length > COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS;
  const brief = rawBrief
    ? truncateGlobalBrainText(rawBrief, COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS)
    : null;

  const rawLiveSummary = typeof reply.liveSummary === 'string' && reply.liveSummary.trim()
    ? reply.liveSummary.trim()
    : (typeof dbRow?.live_summary === 'string' && dbRow.live_summary.trim() ? dbRow.live_summary.trim() : '');
  const liveSummaryCodePoints = Array.from(rawLiveSummary);
  const liveSummaryTruncated = liveSummaryCodePoints.length > COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS;
  const liveSummary = rawLiveSummary
    ? truncateGlobalBrainText(rawLiveSummary, COLLAB_LIMITS.MAX_TASK_DETAIL_BRIEF_CHARS)
    : null;
  const truncated = briefTruncated || liveSummaryTruncated;

  const counts = normalizeGlobalChecklist({
    total: reply.checklist?.total ?? dbRow?.checklist_total ?? 0,
    implemented: reply.checklist?.implemented ?? dbRow?.checklist_implemented ?? 0,
    audited: reply.checklist?.audited ?? dbRow?.checklist_audited ?? 0,
  });
  const liveChecklistItems = Array.isArray(reply.checklistItems)
    ? reply.checklistItems
        .filter((item): item is GlobalTaskChecklistItem => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          n: typeof item.n === 'number' && Number.isFinite(item.n) && item.n >= 1 ? Math.floor(item.n) : idx + 1,
          text: typeof item.text === 'string' ? item.text : '',
          impl: Boolean(item.impl),
          aud: Boolean(item.aud),
        }))
    : (parseTaskChecklistItemsJson(dbRow?.checklist_items_json) ?? []);

  const dbLastAudit = toCompactCollabAudit(parseTaskLastAuditJson(dbRow?.last_audit_json));
  const lastAudit: GlobalTaskAuditDetail | CollabTaskCompactAudit | null = reply.lastAudit ?? dbLastAudit;
  const dbAuditHistory = parseTaskAuditHistoryJson(dbRow?.audit_history_json);
  const liveAuditHistory: GlobalTaskAuditHistoryEntry[] | undefined = Array.isArray(reply.auditHistory)
    ? normalizeGlobalAuditHistory(reply.auditHistory)
    : dbAuditHistory;
  const explicitReworkCount = typeof reply.reworkCount === 'number' && Number.isFinite(reply.reworkCount)
    ? Math.max(0, Math.floor(reply.reworkCount))
    : (dbRow?.rework_count !== undefined && dbRow?.rework_count !== null && Number.isFinite(Number(dbRow.rework_count))
      ? Math.max(0, Math.floor(Number(dbRow.rework_count)))
      : null);
  const reworkCount = resolveCollabTaskReworkCount({
    reworkCount: explicitReworkCount,
    auditHistory: liveAuditHistory ?? null,
    lastAudit: lastAudit ?? null,
  });
  const p0Trend = buildCollabTaskP0Trend({
    auditHistory: liveAuditHistory ?? null,
    lastAudit: lastAudit ?? null,
  });

  const startedAtVal = typeof reply.startedAt === 'number' && reply.startedAt > 0
    ? reply.startedAt
    : (Number(dbRow?.started_at ?? 0) || 0);
  const endedAtVal = typeof reply.endedAt === 'number' && reply.endedAt > 0
    ? reply.endedAt
    : (Number(dbRow?.ended_at ?? 0) || 0);
  const createdAtVal = typeof reply.createdAt === 'number' && reply.createdAt > 0
    ? reply.createdAt
    : (Number(dbRow?.created_at ?? 0) || Number(dbRow?.updated_at ?? 0) || 0);
  const updatedAtVal = typeof reply.updatedAt === 'number' && reply.updatedAt > 0
    ? reply.updatedAt
    : (Number(dbRow?.updated_at ?? 0) || 0);

  return {
    serverId: server.id,
    serverName: server.name,
    online,
    isSelf,
    taskId,
    projectName,
    brainSession,
    brainLabel,
    executorLabel: cleanCollabOptionalLabel(reply.executorLabel ?? dbRow?.executor_label),
    auditorLabel: isNoAuditorSentinel(auditor) ? null : cleanCollabOptionalLabel(reply.auditorLabel ?? dbRow?.auditor_label, auditor),
    executorModel: cleanCollabOptionalModel(reply.executorModel ?? dbRow?.executor_model),
    auditorModel: cleanCollabOptionalModel(reply.auditorModel ?? dbRow?.auditor_model, auditor),
    title: typeof reply.title === 'string' && reply.title.trim() ? reply.title.trim() : (dbRow?.title ?? ''),
    status,
    round: typeof reply.round === 'number' ? Math.max(0, Math.floor(reply.round)) : (Number(dbRow?.round) || 0),
    reworkCount,
    flags,
    needsAttention: isGlobalTaskAttentionNeeded(status, flags),
    isTerminal,
    offlineFallback: false,
    brief,
    ...(reply.briefRevision ? { briefRevision: reply.briefRevision } : {}),
    ...(truncated ? { truncated: true } : {}),
    liveSummary,
    blockedBy,
    lastAudit,
    p0Trend,
    checklist: {
      total: counts.total,
      implemented: counts.implemented,
      audited: counts.audited,
      items: liveChecklistItems,
    },
    workspace: reply.workspace ?? null,
    ...(Array.isArray(reply.recentEvents) && reply.recentEvents.length > 0 ? { recentEvents: reply.recentEvents } : {}),
    ...(Array.isArray(reply.decisionsSummary) && reply.decisionsSummary.length > 0 ? { decisionsSummary: reply.decisionsSummary } : {}),
    startedAt: startedAtVal > 0 ? startedAtVal : null,
    endedAt: endedAtVal > 0 ? endedAtVal : null,
    createdAt: createdAtVal,
    updatedAt: updatedAtVal,
  };
}

async function resolveAuthorizedTaskServerInput(
  db: Database,
  actingUserId: string,
  sourceServerId: string,
  spec: {
    targetServerId: string | null;
    serverRef: string | null;
    stickyQueryServerId: string | null;
  },
  now = Date.now(),
): Promise<
  | { ok: true; access: CollabAuthorizedServerAccess; server: CollabServerRow }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      error: CollabErrorCode;
      message: string;
      candidates?: Array<{ name: string; serverId: string; serverName: string }>;
    }
> {
  if (spec.targetServerId) {
    const eligible = await resolveCollabServerAccess(db, spec.targetServerId, actingUserId, now);
    if (!eligible.ok) return eligible;
    const server = eligible.access.server;
    if (
      spec.serverRef
      && spec.serverRef !== server.id
      && spec.serverRef.trim().toLowerCase() !== server.name.trim().toLowerCase()
    ) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'server does not match targetServerId',
      };
    }
    if (
      spec.stickyQueryServerId
      && spec.stickyQueryServerId !== server.id
      && spec.stickyQueryServerId !== sourceServerId
    ) {
      return {
        ok: false,
        status: 400,
        error: COLLAB_ERRORS.INVALID_REQUEST,
        message: 'serverId query does not match targetServerId',
      };
    }
    return { ok: true, access: eligible.access, server };
  }

  const targetRef = spec.serverRef!;
  const authorized = await listAuthorizedCollabServersForUser(db, actingUserId, null, now);
  const exactIdMatches = authorized.filter((entry) => entry.server.id === targetRef);
  const matches = exactIdMatches.length > 0
    ? exactIdMatches
    : authorized.filter((entry) => entry.server.name.trim().toLowerCase() === targetRef.toLowerCase());
  if (matches.length === 0) {
    const denied = await resolveCollabIneligibleRefError(db, targetRef, actingUserId, now);
    if (denied) return denied;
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
      candidates: matches.map((m) => ({
        name: `${m.server.name} (${m.server.id})`,
        serverId: m.server.id,
        serverName: m.server.name,
      })),
    };
  }
  const chosen = matches[0]!;
  const server = chosen.server;
  if (
    spec.stickyQueryServerId
    && spec.stickyQueryServerId !== sourceServerId
    && spec.stickyQueryServerId !== server.id
    && spec.stickyQueryServerId.trim().toLowerCase() !== server.name.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'serverId query does not match resolved server',
    };
  }
  return { ok: true, access: chosen, server };
}

collabRoutes.get('/tasks', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { actingUserId } = caller;

  const sameProjectOnly = c.req.query('sameProjectOnly') !== 'false';
  const includeSelf = c.req.query('includeSelf') !== 'false';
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

  const authorizedAccessList = (await listAuthorizedCollabServersForUser(
    c.env.DB,
    actingUserId,
    includeSelf ? null : serverId,
    now,
  )).filter((entry) => matchesServerFilter(entry.server, serverFilter));
  if (authorizedAccessList.length === 0) {
    return c.json({
      ok: true,
      sameProjectOnly: filterByProject,
      filterProject: filterByProject ? filterDisplayProject : null,
      tasks: [],
    });
  }

  const accessById = new Map(authorizedAccessList.map((entry) => [entry.server.id, entry]));
  const servers = authorizedAccessList.map((entry) => entry.server);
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
  const labelByServerSession = new Map<string, string | null>();
  const projectByServerSession = new Map<string, string>();
  for (const s of sessionRows) {
    const key = `${s.server_id}\0${s.name}`;
    dirByServerSession.set(key, s.project_dir ?? '');
    labelByServerSession.set(key, s.label ?? null);
    if (s.project_name) projectByServerSession.set(key, s.project_name);
  }

  const taskRows = await c.env.DB.query<CollabTaskSummaryRow>(
    `SELECT server_id, task_id, project_name, brain_session, brain_label, title,
            status, flags_json, round,
            checklist_total, checklist_implemented, checklist_audited, checklist_items_json,
            rework_count, audit_history_json,
            executor_label, auditor_label, executor_model, auditor_model, auditor,
            live_summary, last_audit_json, scheduling_json,
            is_terminal, needs_attention, updated_at
       FROM global_task_pair_summaries
      WHERE server_id = ANY($1::text[])
        ${taskStatus === 'open' ? 'AND is_terminal = FALSE' : ''}
      ORDER BY updated_at DESC`,
    [serverIds],
  );

  const viewerDowngradesByServer = new Map<string, Set<string>>();
  await Promise.all(
    authorizedAccessList
      .filter((entry) => entry.accessKind === 'server_share' || entry.accessKind === 'session_share')
      .map(async (entry) => {
        viewerDowngradesByServer.set(
          entry.server.id,
          await loadDirectViewerDowngradedSessions(c.env.DB, entry.server.id, actingUserId, now),
        );
      }),
  );

  const tasks: CollabTaskSummary[] = [];
  for (const row of taskRows) {
    const access = accessById.get(row.server_id);
    if (!access) continue;
    const isTerminal = row.is_terminal === true || row.is_terminal === 1;
    if (taskStatus === 'open' && isTerminal) continue;
    if (!await canUserAccessCollabTask(
      c.env.DB,
      access,
      actingUserId,
      row.brain_session,
      now,
      viewerDowngradesByServer.get(row.server_id),
    )) continue;

    const sessionKey = `${row.server_id}\0${row.brain_session}`;
    const projectDir = dirByServerSession.get(sessionKey) ?? '';
    const matchesProject = effectiveMatchKeys.length > 0
      ? doesSessionMatchProject({ projectName: row.project_name, projectDir }, effectiveMatchKeys)
      : false;
    if (filterByProject && !matchesProject) continue;

    tasks.push(mapCollabTaskSummaryRow({
      row,
      server: access.server,
      online: onlineById.get(row.server_id) ?? false,
      isSelf: row.server_id === serverId,
      liveBrainLabel: labelByServerSession.get(sessionKey) ?? null,
      liveBrainProject: projectByServerSession.get(sessionKey) ?? null,
      matchesProject,
    }));
    if (tasks.length >= limit) break;
  }

  return c.json({
    ok: true,
    sameProjectOnly: filterByProject,
    filterProject: filterByProject ? filterDisplayProject : null,
    tasks,
  });
});

collabRoutes.get('/task', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const authorityToken = c.req.header(SHARED_MACHINE_AUTHORITY_HEADER);
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { actingUserId } = caller;

  const taskId = parseQueryString(c.req.query('taskId'), COLLAB_LIMITS.MAX_ID_CHARS);
  if (!taskId) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'taskId is required' }, 400);
  }

  const targetServerId = parseQueryString(c.req.query('targetServerId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const serverRef = parseQueryString(
    c.req.query('server') ?? c.req.query('targetServer') ?? undefined,
    COLLAB_LIMITS.MAX_SERVER_CHARS,
  );
  const stickyQueryServerId = parseQueryString(c.req.query('serverId'), COLLAB_LIMITS.MAX_SERVER_CHARS);

  let targetAccess: CollabAuthorizedServerAccess;
  let targetServer: CollabServerRow;
  let preloadedDbRow: CollabTaskSummaryRow | null = null;

  if (targetServerId || serverRef) {
    const resolved = await resolveAuthorizedTaskServerInput(
      c.env.DB,
      actingUserId,
      serverId,
      { targetServerId, serverRef, stickyQueryServerId },
      now,
    );
    if (!resolved.ok) {
      return c.json(
        {
          error: resolved.error,
          message: resolved.message,
          ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
        },
        resolved.status,
      );
    }
    targetAccess = resolved.access;
    targetServer = resolved.server;
  } else {
    const authorizedAccessList = await listAuthorizedCollabServersForUser(c.env.DB, actingUserId, null, now);
    const accessById = new Map(authorizedAccessList.map((entry) => [entry.server.id, entry]));
    const candidateIds = authorizedAccessList.map((entry) => entry.server.id);
    const rows = candidateIds.length > 0
      ? await c.env.DB.query<CollabTaskSummaryRow>(
          `SELECT server_id, task_id, project_name, brain_session, brain_label, title,
                  status, flags_json, round,
                  checklist_total, checklist_implemented, checklist_audited, checklist_items_json,
                  rework_count, audit_history_json,
                  executor_label, auditor_label, executor_model, auditor_model, auditor,
                  live_summary, last_audit_json, scheduling_json,
                  started_at, ended_at, created_at, is_terminal, needs_attention, updated_at
             FROM global_task_pair_summaries
            WHERE server_id = ANY($1::text[])
              AND task_id = $2
            ORDER BY updated_at DESC`,
          [candidateIds, taskId],
        )
      : [];
    const matchedRows: CollabTaskSummaryRow[] = [];
    for (const r of rows) {
      const access = accessById.get(r.server_id);
      if (!access || r.task_id !== taskId) continue;
      if (!await canUserAccessCollabTask(c.env.DB, access, actingUserId, r.brain_session, now)) continue;
      matchedRows.push(r);
    }
    if (matchedRows.length === 0) {
      return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found` }, 404);
    }
    if (matchedRows.length > 1) {
      return c.json(
        {
          error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
          message: `Task "${taskId}" exists on multiple servers; pass server explicitly`,
          candidates: matchedRows.map((r) => {
            const s = accessById.get(r.server_id)!.server;
            return {
              name: `${s.name} (${s.id})`,
              serverId: s.id,
              serverName: s.name,
              projectName: r.project_name,
            };
          }),
        },
        409,
      );
    }
    preloadedDbRow = matchedRows[0]!;
    targetAccess = accessById.get(preloadedDbRow.server_id)!;
    targetServer = targetAccess.server;
  }

  if (!preloadedDbRow) {
    const serverRows = await c.env.DB.query<CollabTaskSummaryRow>(
      `SELECT server_id, task_id, project_name, brain_session, brain_label, title,
              status, flags_json, round,
              checklist_total, checklist_implemented, checklist_audited, checklist_items_json,
              rework_count, audit_history_json,
              executor_label, auditor_label, executor_model, auditor_model, auditor,
              live_summary, last_audit_json, scheduling_json,
              started_at, ended_at, created_at, is_terminal, needs_attention, updated_at
         FROM global_task_pair_summaries
        WHERE server_id = $1
          AND task_id = $2
        ORDER BY updated_at DESC`,
      [targetServer.id, taskId],
    );
    preloadedDbRow = serverRows.find((r) => r.server_id === targetServer.id && r.task_id === taskId) ?? null;
  }
  if (preloadedDbRow && !await canUserAccessCollabTask(c.env.DB, targetAccess, actingUserId, preloadedDbRow.brain_session, now)) {
    return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found` }, 404);
  }

  const sessionRows = await c.env.DB.query<CollabSessionRow>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state
       FROM sessions
      WHERE server_id = $1`,
    [targetServer.id],
  );
  const liveBrainSession = preloadedDbRow?.brain_session
    ? sessionRows.find((s) => s.name === preloadedDbRow!.brain_session)
    : undefined;
  const online = await resolveServerOnline(targetServer, now);
  const isSelf = targetServer.id === serverId;

  const timeoutMs = collabTaskDetailTimeoutMsOverride ?? COLLAB_LIMITS.TASK_DETAIL_RPC_TIMEOUT_MS;
  const bridge = getBridgeForPod(targetServer.id);
  let answer: { reply: Record<string, unknown> } | { error: string };

  if (bridge.isDaemonConnected()) {
    answer = await executeLocalTaskBriefRpc(targetServer.id, taskId, timeoutMs);
  } else {
    let crossPodAttempted = false;
    let crossPodAnswer: { reply: Record<string, unknown> } | { error: string } | null = null;
    if (online) {
      const forwarded = await executeCrossPodCollabRpc<CrossPodTaskRpcPayload>(c.env.DB, targetServer.id, {
        kind: 'task_brief',
        taskId,
        timeoutMs,
      });
      if (forwarded.available) {
        crossPodAttempted = true;
        if (forwarded.completed) {
          crossPodAnswer = forwarded.payload.ok
            ? { reply: forwarded.payload.reply }
            : { error: forwarded.payload.error };
        } else {
          crossPodAnswer = { error: TASK_PAIR_BRIEF_ERROR.TIMEOUT };
        }
      }
    }
    if (!crossPodAttempted || !crossPodAnswer) {
      const needsPodReroute = online && !caller.hasAuthorityToken && stickyQueryServerId !== targetServer.id;
      const routingHint: CollabRoutingHint | undefined = needsPodReroute
        ? { serverId: targetServer.id, serverName: targetServer.name }
        : undefined;
      if (!needsPodReroute) {
        getCollabPodRuntime().rebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
      }
      if (preloadedDbRow) {
        return c.json({
          ok: true,
          ...(routingHint ? { routingHint } : {}),
          task: buildOfflineCollabTaskDetail({
            row: preloadedDbRow,
            server: targetServer,
            online,
            isSelf,
            liveBrainLabel: liveBrainSession?.label ?? null,
            liveBrainProject: liveBrainSession?.project_name ?? null,
            fallbackReason: needsPodReroute ? 'pod_reroute_required' : 'target_offline',
          }),
        });
      }
      return c.json(
        {
          error: COLLAB_ERRORS.TARGET_OFFLINE,
          message: `Target server "${targetServer.name}" is offline`,
          ...(routingHint ? { routingHint } : {}),
        },
        503,
      );
    }
    answer = crossPodAnswer;
  }

  // Re-verify caller authority, target access, and session access after async RPC wait
  // so mid-flight revocations, downgrades, or turn-authority invalidations fail closed.
  const recheckNow = Date.now();
  const callerRecheck = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now: recheckNow,
  });
  if (!callerRecheck.ok) {
    return respondCollabCallerFailure(c, callerRecheck);
  }
  const targetRecheck = await resolveCollabServerAccess(c.env.DB, targetServer.id, callerRecheck.actingUserId, recheckNow);
  if (!targetRecheck.ok) {
    return c.json({ error: targetRecheck.error, message: targetRecheck.message }, targetRecheck.status);
  }

  if ('error' in answer) {
    const fallbackReason = answer.error === TASK_PAIR_BRIEF_ERROR.TIMEOUT ? 'rpc_timeout' : 'target_offline';
    if (preloadedDbRow) {
      if (!await canUserAccessCollabTask(c.env.DB, targetRecheck.access, callerRecheck.actingUserId, preloadedDbRow.brain_session, recheckNow)) {
        return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found` }, 404);
      }
      return c.json({
        ok: true,
        task: buildOfflineCollabTaskDetail({
          row: preloadedDbRow,
          server: targetRecheck.access.server,
          online,
          isSelf,
          liveBrainLabel: liveBrainSession?.label ?? null,
          liveBrainProject: liveBrainSession?.project_name ?? null,
          fallbackReason,
        }),
      });
    }
    return c.json(
      {
        error: answer.error === TASK_PAIR_BRIEF_ERROR.TIMEOUT ? COLLAB_ERRORS.TIMEOUT : COLLAB_ERRORS.TARGET_OFFLINE,
        message: answer.error === TASK_PAIR_BRIEF_ERROR.TIMEOUT
          ? `Timed out reading task "${taskId}" from "${targetServer.name}"`
          : `Target server "${targetServer.name}" is unavailable`,
      },
      answer.error === TASK_PAIR_BRIEF_ERROR.TIMEOUT ? 504 : 503,
    );
  }

  const reply = answer.reply as unknown as TaskPairBriefResponse;
  if (reply.ok !== true) {
    if (reply.error === TASK_PAIR_BRIEF_ERROR.NOT_FOUND) {
      return c.json(
        { error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found on server "${targetServer.name}"` },
        404,
      );
    }
    if (preloadedDbRow) {
      if (!await canUserAccessCollabTask(c.env.DB, targetRecheck.access, callerRecheck.actingUserId, preloadedDbRow.brain_session, recheckNow)) {
        return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found` }, 404);
      }
      return c.json({
        ok: true,
        task: buildOfflineCollabTaskDetail({
          row: preloadedDbRow,
          server: targetRecheck.access.server,
          online,
          isSelf,
          liveBrainLabel: liveBrainSession?.label ?? null,
          liveBrainProject: liveBrainSession?.project_name ?? null,
          fallbackReason: 'rpc_unavailable',
        }),
      });
    }
    return c.json(
      { error: COLLAB_ERRORS.INVALID_REQUEST, message: `Failed to read task "${taskId}" from "${targetServer.name}"` },
      502,
    );
  }

  const liveBrainName = typeof reply.brainSession === 'string' && reply.brainSession.trim()
    ? reply.brainSession.trim()
    : preloadedDbRow?.brain_session;
  if (!await canUserAccessCollabTask(c.env.DB, targetRecheck.access, callerRecheck.actingUserId, liveBrainName, recheckNow)) {
    return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Task "${taskId}" not found` }, 404);
  }
  const resolvedBrainSession = liveBrainName
    ? sessionRows.find((s) => s.name === liveBrainName)
    : liveBrainSession;

  return c.json({
    ok: true,
    task: buildLiveCollabTaskDetail({
      taskId,
      reply,
      dbRow: preloadedDbRow,
      server: targetRecheck.access.server,
      online,
      isSelf,
      liveBrainLabel: resolvedBrainSession?.label ?? null,
      liveBrainProject: resolvedBrainSession?.project_name ?? null,
    }),
  });
});

collabRoutes.get('/session-history', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const authorityToken = c.req.header(SHARED_MACHINE_AUTHORITY_HEADER);
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { actingUserId } = caller;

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
    actingUserId,
    serverId,
    { explicitTargetId, targetNameOrRef, stickyQueryServerId: queryServerId },
    now,
    { allowSameServer: true },
  );
  if (!targetResult.ok) {
    return c.json({ error: targetResult.error, message: targetResult.message }, targetResult.status);
  }
  const targetServer = targetResult.server;

  const sessionResult = await resolveCollabTargetSession(
    c.env.DB,
    targetResult.access,
    actingUserId,
    requestedSession,
    requestedProjectKeys,
    requestedProject,
    now,
    { includeSubSessions: true },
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
  const includeSubSessions = resolvedSession.name.startsWith('deck_sub_');

  const timeoutMs = collabHistoryTimeoutMsOverride ?? COLLAB_LIMITS.HISTORY_RPC_TIMEOUT_MS;
  const bridge = getBridgeForPod(targetServer.id);
  let waitResult: CrossPodHistoryRpcPayload;
  if (bridge.isDaemonConnected()) {
    waitResult = await executeLocalSessionHistoryRpc(
      targetServer.id,
      { sessionName: resolvedSession.name, kind, limit, userId: actingUserId, ...(includeSubSessions ? { includeSubSessions: true } : {}) },
      timeoutMs,
    );
  } else {
    const online = await resolveServerOnline(targetServer, now);
    let forwardedResult: CrossPodHistoryRpcPayload | null = null;
    if (online) {
      const forwarded = await executeCrossPodCollabRpc<CrossPodHistoryRpcPayload>(c.env.DB, targetServer.id, {
        kind: 'session_history',
        sessionName: resolvedSession.name,
        historyKind: kind,
        limit,
        userId: actingUserId,
        ...(includeSubSessions ? { includeSubSessions: true } : {}),
        timeoutMs,
      });
      if (forwarded.available) {
        forwardedResult = forwarded.completed ? forwarded.payload : { ok: false, reason: 'timeout' };
      }
    }
    if (!forwardedResult) {
      getCollabPodRuntime().rebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
      return c.json(
        { error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is offline` },
        503,
      );
    }
    waitResult = forwardedResult;
  }

  if (!waitResult.ok) {
    if (waitResult.reason === 'offline') {
      getCollabPodRuntime().rebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
      return c.json(
        { error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is unavailable` },
        503,
      );
    }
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

  // Re-verify caller authority, target access, and session access after async WS RPC wait
  // so mid-flight revocations, role downgrades, or turn-authority invalidations fail closed.
  const recheckNow = Date.now();
  const callerRecheck = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now: recheckNow,
  });
  if (!callerRecheck.ok) {
    return respondCollabCallerFailure(c, callerRecheck);
  }
  const targetRecheck = await resolveCollabServerAccess(c.env.DB, targetServer.id, callerRecheck.actingUserId, recheckNow);
  if (!targetRecheck.ok) {
    return c.json({ error: targetRecheck.error, message: targetRecheck.message }, targetRecheck.status);
  }
  const sessionRecheck = await resolveCollabTargetSession(
    c.env.DB,
    targetRecheck.access,
    callerRecheck.actingUserId,
    resolvedSession.name,
    requestedProjectKeys,
    requestedProject,
    recheckNow,
    { includeSubSessions: true },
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
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { sourceServer, actingUserId } = caller;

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

  const rawFromSession = parseQueryString(
    typeof body.fromSession === 'string' ? body.fromSession : undefined,
    COLLAB_LIMITS.MAX_SESSION_CHARS,
  );
  if (
    (caller.hasAuthorityToken && caller.authoritativeRootSession)
    || caller.sourceAccess.accessKind === 'session_share'
    || caller.sourceAccess.accessKind === 'server_share'
  ) {
    const sessionToVerify = rawFromSession ?? caller.authoritativeRootSession ?? '';
    if (!sessionToVerify) {
      return c.json(
        { error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Source session is required for shared source access' },
        403,
      );
    }
    let effectiveFromRoot = sessionToVerify;
    if (/^deck_sub_[A-Za-z0-9_-]+$/u.test(sessionToVerify)) {
      const subBinding = await readSessionBinding(c.env.DB, serverId, sessionToVerify);
      if (!subBinding?.rootSessionName) {
        return c.json(
          { error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Source sub-session is unknown or closed' },
          403,
        );
      }
      effectiveFromRoot = subBinding.rootSessionName;
    }
    if (caller.authoritativeRootSession && effectiveFromRoot !== caller.authoritativeRootSession) {
      return c.json(
        { error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Source session does not match active turn authority' },
        403,
      );
    }
    if (!await canUserAccessCollabSession(c.env.DB, caller.sourceAccess, actingUserId, effectiveFromRoot, now)) {
      return c.json(
        { error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Caller lacks permission on source session' },
        403,
      );
    }
  }
  const fromSession = rawFromSession ?? 'daemon';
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
    actingUserId,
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
    targetResult.access,
    actingUserId,
    requestedSession,
    requestedProjectKeys,
    requestedProject,
    now,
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
  const replyToSession = await resolveReplyToSessionOnSource(
    c.env.DB,
    serverId,
    fromSession,
    callerProjectKeys,
    caller.sourceAccess,
    actingUserId,
    caller.authoritativeRootSession,
    now,
  );
  const messageId = randomUUID();
  const correlationId = correlationInput ?? messageId;
  const expiresAt = now + COLLAB_LIMITS.DEFAULT_MESSAGE_TTL_MS;

  const doesIdempotentReplayMatch = (existing: CollabMessageRow): boolean => (
    existing.user_id === actingUserId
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
          AND user_id = $2
          AND idempotency_key = $3
        LIMIT 1`,
      [serverId, actingUserId, idempotencyKey],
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
       ON CONFLICT (from_server_id, user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        messageId,
        actingUserId,
        serverId,
        sourceServer.name,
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
            AND user_id = $2
            AND idempotency_key = $3
          LIMIT 1`,
        [serverId, actingUserId, idempotencyKey],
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
      const localBridge = getBridgeForPod(persistedRow.to_server_id);
      if (localBridge.isDaemonConnected()) {
        const prepared = await prepareCollabDeliverPayload(
          c.env.DB,
          persistedRow,
          eligibility,
          localBridge,
          now,
        );
        if (prepared.ok) {
          dispatched = trySendCollabDeliverWithRollback(localBridge, persistedRow.to_server_id, prepared.payload);
          scheduleCollabDeliveryRetry(
            c.env.DB,
            persistedRow.id,
            persistedRow.to_server_id,
            0,
            dispatched ? { waitForAck: true } : undefined,
          );
        }
      } else {
        const online = await resolveServerOnline(eligibility.targetServer, now);
        const notified = await getCollabPodRuntime().rebalancer.publishCollabNotify(c.env.DB, {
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
  const targetCheck = await assertCollabDaemonActive(c.env.DB, serverId, userId);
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

  const bridge = getBridgeForPod(serverId);
  const rows = await queryPendingRowsPage(c.env.DB, serverId, now, limit, cursor);
  const messages: CollabDeliverPayload[] = [];
  for (const row of rows) {
    const eligibility = await verifyPersistedRowDeliveryEligibility(c.env.DB, row, now);
    if (!eligibility.ok) continue;
    const prepared = await prepareCollabDeliverPayload(
      c.env.DB,
      row,
      eligibility,
      bridge,
      now,
    );
    if (!prepared.ok) continue;
    messages.push(prepared.payload);
  }
  const hasMore = rows.length === limit;
  const lastRawRow = rows[rows.length - 1];
  const nextCursor: CollabPendingCursor | null = hasMore && lastRawRow
    ? { createdAt: Number(lastRawRow.created_at), id: lastRawRow.id }
    : null;

  return c.json({ ok: true, messages, hasMore, nextCursor });
});

collabRoutes.post('/messages/:messageId/redeem', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const targetCheck = await assertCollabDaemonActive(c.env.DB, serverId, userId);
  if (!targetCheck.ok) {
    return c.json({ error: targetCheck.error, message: targetCheck.message }, targetCheck.status);
  }

  const messageId = c.req.param('messageId')?.trim() ?? '';
  if (!messageId || messageId.length > COLLAB_LIMITS.MAX_ID_CHARS) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid messageId' }, 400);
  }

  const row = await c.env.DB.queryOne<CollabMessageRow>(
    `SELECT *
       FROM cross_server_collab_messages
      WHERE id = $1
        AND to_server_id = $2
      LIMIT 1`,
    [messageId, serverId],
  );
  if (!row) {
    return c.json({ error: COLLAB_ERRORS.MESSAGE_NOT_FOUND, message: 'Message not found' }, 404);
  }
  if (Number(row.expires_at) <= now) {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Message expired' }, 410);
  }
  if (row.status !== COLLAB_MESSAGE_STATUS.PENDING) {
    return c.json({ error: COLLAB_ERRORS.MESSAGE_NOT_FOUND, message: 'Message already delivered' }, 409);
  }

  if (row.user_id === targetCheck.server.user_id) {
    return c.json({ ok: true, messageId: row.id, requiresParticipantTurn: false });
  }

  const bridge = getBridgeForPod(serverId);
  if (!supportsTargetParticipantInbound(bridge)) {
    return c.json(
      { error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Target daemon lacks participant inbound capability' },
      409,
    );
  }

  const eligibility = await verifyPersistedRowDeliveryEligibility(c.env.DB, row, now);
  if (!eligibility.ok) {
    if (eligibility.failedCheck) {
      return c.json({ error: eligibility.failedCheck.error, message: eligibility.failedCheck.message }, eligibility.failedCheck.status);
    }
    return c.json({ error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Message is no longer eligible for delivery' }, 403);
  }

  const deliveryGen = bridge.daemonConnectionGeneration();
  const binding = await resolveCollabCrossAccountBinding(c.env.DB, row, eligibility, now);
  if (!binding.ok) {
    return c.json({ error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Sender share coverage is no longer active' }, 403);
  }

  const turnAuthority = await issueSharedMachineAuthorityForSession(c.env.DB, {
    actorUserId: row.user_id,
    sourceServerId: eligibility.targetServer.id,
    sessionName: row.to_session,
    shareTarget: binding.shareTarget,
    actionId: binding.actionId,
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
    accessOrigin: binding.accessOrigin,
    shouldCommit: () => bridge.isDaemonConnected() && bridge.daemonConnectionGeneration() === deliveryGen,
  });
  if (!turnAuthority) {
    return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: 'Unable to mint target turn authority' }, 503);
  }
  if (!bridge.isDaemonConnected() || bridge.daemonConnectionGeneration() !== deliveryGen) {
    revokeTurnAuthorityGrantByToken(eligibility.targetServer.id, turnAuthority);
    return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: 'Target daemon connection changed' }, 503);
  }

  return c.json({
    ok: true,
    messageId: row.id,
    requiresParticipantTurn: true,
    sharedActor: binding.sharedActor,
    [SHARED_MACHINE_AUTHORITY_FIELD]: turnAuthority,
  });
});

collabRoutes.post('/messages/:messageId/ack', async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  const now = Date.now();
  const targetCheck = await assertCollabDaemonActive(c.env.DB, serverId, userId);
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
export async function resolveSessionControlTargetServer(
  db: Database,
  actingUserId: string,
  sourceServerId: string,
  spec: ResolvedTargetSpec,
  now = Date.now(),
): Promise<
  | { ok: true; access: CollabAuthorizedServerAccess; server: CollabServerRow }
  | { ok: false; status: 400 | 403 | 404 | 409; error: CollabErrorCode; message: string }
> {
  // Always enforce sticky query consistency and canonical ID-first + full-candidate
  // ambiguity checks across ALL authorized servers INCLUDING sourceServerId.
  if (spec.stickyQueryServerId && spec.explicitTargetId && spec.stickyQueryServerId !== spec.explicitTargetId) {
    return {
      ok: false,
      status: 400,
      error: COLLAB_ERRORS.INVALID_REQUEST,
      message: 'serverId query does not match targetServerId',
    };
  }

  if (spec.explicitTargetId) {
    const res = await resolveCollabServerAccess(db, spec.explicitTargetId, actingUserId, now);
    if (!res.ok) return res;
    const server = res.access.server;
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
    return { ok: true, access: res.access, server };
  }

  if (spec.targetNameOrRef) {
    const needle = spec.targetNameOrRef.trim();
    const byId = await db.queryOne<CollabServerRow>(
      'SELECT id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1 LIMIT 1',
      [needle],
    );
    if (byId) {
      if (spec.stickyQueryServerId && spec.stickyQueryServerId !== byId.id && spec.stickyQueryServerId !== sourceServerId) {
        return {
          ok: false,
          status: 400,
          error: COLLAB_ERRORS.INVALID_REQUEST,
          message: 'serverId query does not match resolved target server',
        };
      }
      const res = await resolveCollabServerAccess(db, byId.id, actingUserId, now);
      if (!res.ok) return res;
      return { ok: true, access: res.access, server: res.access.server };
    }

    const authorizedAll = await listAuthorizedCollabServersForUser(db, actingUserId, null, now);
    const matches = authorizedAll.filter((entry) => entry.server.name.trim().toLowerCase() === needle.toLowerCase());
    if (matches.length > 1) {
      return {
        ok: false,
        status: 409,
        error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
        message: `Multiple authorized servers named "${needle}"; specify exact targetServerId`,
      };
    }
    if (matches.length === 1) {
      const only = matches[0]!;
      if (spec.stickyQueryServerId && spec.stickyQueryServerId !== only.server.id && spec.stickyQueryServerId !== sourceServerId) {
        return {
          ok: false,
          status: 400,
          error: COLLAB_ERRORS.INVALID_REQUEST,
          message: 'serverId query does not match resolved target server',
        };
      }
      return { ok: true, access: only, server: only.server };
    }
  }

  return resolveCollabTargetServerInput(db, actingUserId, sourceServerId, spec, now);
}

async function dbQueryOneServerRow(db: Database, serverId: string): Promise<CollabServerRow | null> {
  return db.queryOne<CollabServerRow>(
    'SELECT id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1 LIMIT 1',
    [serverId],
  );
}

async function resolveSessionRenameTargetServer(
  db: Database,
  actingUserId: string,
  sourceServerId: string,
  targetSessionName: string,
  spec: ResolvedTargetSpec,
  now = Date.now(),
): Promise<
  | { ok: true; server: CollabServerRow; sessionKind: 'main' | 'sub'; subId?: string }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string }
> {
  if (spec.stickyQueryServerId && spec.explicitTargetId && spec.stickyQueryServerId !== spec.explicitTargetId) {
    return { ok: false, status: 400, error: COLLAB_ERRORS.INVALID_REQUEST, message: 'serverId query does not match targetServerId' };
  }

  const checkCandidate = async (
    server: CollabServerRow,
  ): Promise<
    | { ok: true; server: CollabServerRow; sessionKind: 'main' | 'sub'; subId?: string }
    | { ok: false; status: 400 | 403 | 404; error: string; message: string }
  > => {
    if (server.revoked_at != null) {
      return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
    }
    if (server.node_role === NODE_ROLE.CONTROLLED) {
      return { ok: false, status: 403, error: COLLAB_ERRORS.CONTROLLED_BLOCKED, message: 'Cannot rename sessions on a controlled node' };
    }
    const authz = await authorizeSessionRenameOnTarget(db, server.id, actingUserId, targetSessionName, now);
    if (!authz.ok) return authz;
    return { ok: true, server, sessionKind: authz.sessionKind, subId: authz.subId };
  };

  if (spec.explicitTargetId) {
    const server = await db.queryOne<CollabServerRow>(
      'SELECT id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1 LIMIT 1',
      [spec.explicitTargetId],
    );
    if (!server || server.revoked_at != null) {
      return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
    }
    if (
      spec.targetNameOrRef
      && spec.targetNameOrRef !== server.id
      && spec.targetNameOrRef.trim().toLowerCase() !== server.name.trim().toLowerCase()
    ) {
      return { ok: false, status: 400, error: COLLAB_ERRORS.INVALID_REQUEST, message: 'targetServer does not match targetServerId' };
    }
    return checkCandidate(server);
  }

  if (!spec.targetNameOrRef) {
    return { ok: false, status: 400, error: COLLAB_ERRORS.INVALID_REQUEST, message: 'targetServer or targetServerId is required' };
  }

  const needle = spec.targetNameOrRef.trim();
  const byId = await db.queryOne<CollabServerRow>(
    'SELECT id, user_id, name, node_role, revoked_at, status, last_heartbeat_at FROM servers WHERE id = $1 LIMIT 1',
    [needle],
  );
  if (byId) {
    if (spec.stickyQueryServerId && spec.stickyQueryServerId !== byId.id && spec.stickyQueryServerId !== sourceServerId) {
      return { ok: false, status: 400, error: COLLAB_ERRORS.INVALID_REQUEST, message: 'serverId query does not match resolved target server' };
    }
    return checkCandidate(byId);
  }

  const namedRows = await db.query<CollabServerRow>(
    `SELECT id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE revoked_at IS NULL
        AND LOWER(name) = LOWER($1)`,
    [needle],
  );
  const authorizedMatches: Array<{ server: CollabServerRow; sessionKind: 'main' | 'sub'; subId?: string }> = [];
  let sawControlled = false;
  let sawForbidden = false;
  let sawNotFoundSession = false;
  for (const row of namedRows) {
    const res = await checkCandidate(row);
    if (res.ok) {
      authorizedMatches.push({ server: res.server, sessionKind: res.sessionKind, subId: res.subId });
    } else if (res.error === COLLAB_ERRORS.CONTROLLED_BLOCKED) {
      sawControlled = true;
    } else if (res.status === 403) {
      sawForbidden = true;
    } else if (res.status === 404 && res.error === COLLAB_ERRORS.SESSION_NOT_FOUND) {
      sawNotFoundSession = true;
    }
  }
  if (authorizedMatches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
      message: `Multiple authorized servers named "${needle}"; specify exact targetServerId`,
    };
  }
  if (authorizedMatches.length === 1) {
    const only = authorizedMatches[0]!;
    if (spec.stickyQueryServerId && spec.stickyQueryServerId !== only.server.id && spec.stickyQueryServerId !== sourceServerId) {
      return { ok: false, status: 400, error: COLLAB_ERRORS.INVALID_REQUEST, message: 'serverId query does not match resolved target server' };
    }
    return { ok: true, ...only };
  }
  if (sawControlled) {
    return { ok: false, status: 403, error: COLLAB_ERRORS.CONTROLLED_BLOCKED, message: 'Cannot rename sessions on a controlled node' };
  }
  if (sawNotFoundSession) {
    return { ok: false, status: 404, error: COLLAB_ERRORS.SESSION_NOT_FOUND, message: `Session "${targetSessionName}" not found` };
  }
  if (sawForbidden) {
    return { ok: false, status: 403, error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Insufficient permission to rename target session' };
  }
  return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: `Target server "${needle}" not found` };
}

async function authorizeSessionCreateOnTarget(
  db: Database,
  targetAccess: CollabAuthorizedServerAccess,
  actingUserId: string,
  now = Date.now(),
): Promise<{ ok: true } | { ok: false; status: 403; error: CollabErrorCode; message: string }> {
  if (targetAccess.server.node_role === NODE_ROLE.CONTROLLED) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.CONTROLLED_BLOCKED,
      message: 'Cannot create agent sessions on a controlled node',
    };
  }
  if (targetAccess.scope !== 'full') {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      message: 'Creating a main session requires owner, admin, or whole-server participant access',
    };
  }
  if (targetAccess.accessKind === 'owner') {
    return { ok: true };
  }
  if (targetAccess.accessKind === 'server_member') {
    const role = await resolveServerMembershipRole(db, targetAccess.server.id, actingUserId);
    if (role === 'owner' || role === 'admin') {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      message: 'Creating a main session requires admin or owner server role',
    };
  }
  if (targetAccess.accessKind === 'server_share') {
    const coverage = await resolveEffectiveShareCoverage(db, {
      userId: actingUserId,
      target: { kind: 'server', serverId: targetAccess.server.id },
      now,
    });
    if (coverage && coverage.effectiveRole === 'participant') {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      message: 'Whole-server participant access is required to create a main session',
    };
  }
  return {
    ok: false,
    status: 403,
    error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
    message: 'Insufficient permission to create a main session on target server',
  };
}

async function authorizeSessionRenameOnTarget(
  db: Database,
  targetServerId: string,
  actingUserId: string,
  targetSessionName: string,
  now = Date.now(),
): Promise<
  | { ok: true; sessionKind: 'main' | 'sub'; subId?: string }
  | { ok: false; status: 400 | 403 | 404; error: string; message: string }
> {
  const shareTarget = shareTargetFromSessionName(targetServerId, targetSessionName);
  if (!shareTarget || shareTarget.kind === 'server') {
    return { ok: false, status: 400, error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: 'Invalid session name' };
  }
  const shareAccess = await resolveHttpShareAccessForCoveredSession(db, {
    serverId: targetServerId,
    userId: actingUserId,
    target: shareTarget,
    now,
  });
  if (shareAccess.actor.kind === 'none') {
    return { ok: false, status: 403, error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Insufficient permission to rename target session' };
  }
  if (shareAccess.actor.kind === 'server-member') {
    if (shareAccess.membership !== 'owner' && shareAccess.membership !== 'admin') {
      return { ok: false, status: 403, error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Renaming a session requires owner, admin, or participant access' };
    }
  } else if (shareAccess.actor.kind === 'share' && shareAccess.actor.effectiveActorRole !== 'participant') {
    return { ok: false, status: 403, error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'Viewer access cannot rename sessions' };
  }

  if (isSubSessionName(targetSessionName)) {
    const subId = targetSessionName.slice(SUBSESSION_NAME_PREFIX.length);
    const subRow = await getSubSessionById(db, subId, targetServerId);
    if (!subRow || subRow.closed_at != null) {
      return { ok: false, status: 404, error: COLLAB_ERRORS.SESSION_NOT_FOUND, message: `Sub-session "${targetSessionName}" not found` };
    }
    return { ok: true, sessionKind: 'sub', subId };
  }
  const mainRow = await getDbSessionByName(db, targetServerId, targetSessionName);
  if (!mainRow || mainRow.state === 'stopped') {
    return { ok: false, status: 404, error: COLLAB_ERRORS.SESSION_NOT_FOUND, message: `Session "${targetSessionName}" not found` };
  }
  return { ok: true, sessionKind: 'main' };
}

collabRoutes.post(SESSION_CONTROL_COLLAB_PATHS.RENAME, async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid JSON body' }, 400);
  }

  const now = Date.now();
  const authorityToken = c.req.header(SHARED_MACHINE_AUTHORITY_HEADER)
    ?? (typeof body[SHARED_MACHINE_AUTHORITY_FIELD] === 'string' ? body[SHARED_MACHINE_AUTHORITY_FIELD] : undefined);
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { actingUserId } = caller;

  const callerSessionName = typeof body.callerSessionName === 'string' ? body.callerSessionName.trim() : '';
  const rawTargetSession = typeof body.targetSession === 'string' ? body.targetSession.trim() : '';
  const explicitTargetId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : null;
  const targetNameOrRef = typeof body.targetServer === 'string' && body.targetServer.trim()
    ? body.targetServer.trim()
    : null;
  // Sub-session callers may only rename themselves on their own machine (resolved below);
  // block explicit remote canonical ID immediately before lookup.
  if (isSubSessionName(callerSessionName) && explicitTargetId && explicitTargetId !== serverId) {
    return c.json({ error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN, message: 'Sub-sessions may not rename sessions via cross-server API' }, 403);
  }

  const targetSession = rawTargetSession || (isSubSessionName(callerSessionName) ? callerSessionName : '');
  if (!targetSession || targetSession.length > COLLAB_LIMITS.MAX_SESSION_CHARS) {
    return c.json({ error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: 'targetSession is required' }, 400);
  }
  if (!('label' in body)) {
    return c.json({ error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: 'label is required' }, 400);
  }
  const normalizedLabel = normalizeSessionLabelInput(body.label);
  if (!normalizedLabel.ok) {
    return c.json({ error: SESSION_RENAME_ERROR.INVALID_REQUEST, message: normalizedLabel.error }, 400);
  }

  const queryServerId = parseQueryString(c.req.query('serverId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const targetResult = await resolveSessionRenameTargetServer(
    c.env.DB,
    actingUserId,
    serverId,
    targetSession,
    { explicitTargetId, targetNameOrRef, stickyQueryServerId: queryServerId },
    now,
  );
  if (!targetResult.ok) {
    return c.json({ error: targetResult.error, message: targetResult.message }, targetResult.status);
  }
  const targetServer = targetResult.server;
  const isSameServer = targetServer.id === serverId;
  if (isSubSessionName(callerSessionName) && !isSameServer) {
    return c.json({ error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN, message: 'Sub-sessions may not rename sessions on remote servers' }, 403);
  }

  // One shared deadline spans prepare + authz recheck + commit (always strictly less than client timeout).
  const deadlineAt = now + SESSION_RENAME_RPC_TIMEOUT_MS;
  const bridge = getBridgeForPod(targetServer.id);
  const invokeRenamePhase = async (
    phase: 'prepare' | 'commit',
    labelVersion?: SessionLabelVersion,
    expectedSessionInstanceId?: string | null,
  ): Promise<{ reply: Record<string, unknown> } | { error: string }> => {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { error: 'timeout' };
    if (bridge.isDaemonConnected()) {
      const res = await executeLocalSessionRenameRpc(
        targetServer.id,
        {
          targetSession,
          label: normalizedLabel.label,
          phase,
          ...(labelVersion ? { labelVersion } : {}),
          ...(phase === 'commit' ? { expectedSessionInstanceId: expectedSessionInstanceId ?? null } : {}),
          ...(isSameServer && callerSessionName ? { callerSessionName, enforceLocalCallerAuth: true } : {}),
        },
        remainingMs,
      );
      if ('error' in res || phase !== 'commit' || res.reply.ok !== true) {
        if (phase === 'commit' && 'error' in res) {
          bridge.sendSessionRenameFinalize({ targetSession, labelVersion, committed: false });
        }
        return res;
      }
      if (Date.now() >= deadlineAt) {
        bridge.sendSessionRenameFinalize({ targetSession, labelVersion, committed: false });
        return { error: 'timeout' };
      }
      const commitReply = res.reply as SessionRenameResult & { ok: true };
      const commitLabel = commitReply.label !== undefined ? commitReply.label : normalizedLabel.label;
      const commitVersion = commitReply.labelVersion ?? labelVersion;
      const hasInstanceId = 'sessionInstanceId' in commitReply || expectedSessionInstanceId !== undefined;
      const commitInstanceId = 'sessionInstanceId' in commitReply
        ? (commitReply.sessionInstanceId ?? null)
        : (expectedSessionInstanceId ?? null);
      let commitRes: Awaited<ReturnType<typeof bridge.applyConfirmedSessionLabel>>;
      try {
        commitRes = await bridge.applyConfirmedSessionLabel(c.env.DB, {
          sessionName: targetSession,
          sessionKind: commitReply.sessionKind,
          subId: targetSession.startsWith(SUBSESSION_NAME_PREFIX) ? targetSession.slice(SUBSESSION_NAME_PREFIX.length) : undefined,
          label: commitLabel,
          labelVersion: commitVersion,
          ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}),
          transactional: true,
          beforeWrite: async () => Date.now() < deadlineAt,
        });
      } catch (err) {
        bridge.sendSessionRenameFinalize({ targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
        throw err;
      }
      if (commitRes.aborted) {
        bridge.sendSessionRenameFinalize({ targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
        return { error: 'timeout' };
      }
      if (commitRes.conflict) {
        bridge.sendSessionRenameFinalize({ targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
        return {
          reply: {
            ok: false,
            error: SESSION_RENAME_ERROR.CONFLICT,
            message: 'Rename conflicted with a newer or different label at the same version',
            ...commitRes,
          },
        };
      }
      if (commitRes.notFound) {
        bridge.sendSessionRenameFinalize({ targetSession, labelVersion: commitVersion, ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}), committed: false });
        return {
          reply: {
            ok: false,
            error: SESSION_RENAME_ERROR.SESSION_NOT_FOUND,
            message: `Session not found: ${targetSession}`,
            ...commitRes,
          },
        };
      }
      bridge.sendSessionRenameFinalize({
        targetSession,
        label: commitLabel,
        labelVersion: commitVersion,
        ...(hasInstanceId ? { sessionInstanceId: commitInstanceId } : {}),
        committed: true,
      });
      return { reply: { ...res.reply, ...commitRes } };
    }
    const online = await resolveServerOnline(targetServer, Date.now());
    if (!online) return { error: 'offline' };
    const postOnlineRemaining = deadlineAt - Date.now();
    if (postOnlineRemaining <= 0) return { error: 'timeout' };
    const forwarded = await executeCrossPodCollabRpc<CrossPodSessionControlRpcPayload>(c.env.DB, targetServer.id, {
      kind: 'session_rename',
      targetSession,
      label: normalizedLabel.label,
      phase,
      ...(labelVersion ? { labelVersion } : {}),
      ...(phase === 'commit' ? { expectedSessionInstanceId: expectedSessionInstanceId ?? null } : {}),
      ...(isSameServer && callerSessionName ? { callerSessionName, enforceLocalCallerAuth: true } : {}),
      timeoutMs: postOnlineRemaining,
    });
    if (!forwarded.available) return { error: 'offline' };
    if (!forwarded.completed) return { error: 'timeout' };
    return forwarded.payload.ok ? { reply: forwarded.payload.reply } : { error: forwarded.payload.error };
  };

  // Phase 1: prepare on target daemon (validates + mints monotonic labelVersion; does NOT mutate SQLite or Server DB).
  const rpcRes = await invokeRenamePhase('prepare');
  if ('error' in rpcRes) {
    if (rpcRes.error === 'timeout') {
      return c.json({ error: COLLAB_ERRORS.TIMEOUT, message: `Timed out renaming session on "${targetServer.name}"` }, 504);
    }
    getCollabPodRuntime().rebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
    return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is unavailable` }, 503);
  }
  const reply = rpcRes.reply as SessionRenameResult;
  if (!reply.ok) {
    const status = reply.error === SESSION_RENAME_ERROR.SESSION_NOT_FOUND
      ? 404
      : reply.error === SESSION_RENAME_ERROR.SCOPE_FORBIDDEN
        ? 403
        : reply.error === SESSION_RENAME_ERROR.CONFLICT
          ? 409
          : 400;
    return c.json({ ok: false, error: reply.error, message: reply.message }, status);
  }

  // Post-RPC authority & exact-session access recheck before committing daemon SQLite, Server DB, or broadcasting.
  const recheckNow = Date.now();
  if (recheckNow >= deadlineAt) {
    return c.json({ error: COLLAB_ERRORS.TIMEOUT, message: `Timed out renaming session on "${targetServer.name}"` }, 504);
  }
  const callerRecheck = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now: recheckNow,
  });
  if (!callerRecheck.ok) return respondCollabCallerFailure(c, callerRecheck);
  const serverRecheck = await dbQueryOneServerRow(c.env.DB, targetServer.id);
  if (!serverRecheck || serverRecheck.revoked_at != null) {
    return c.json({ error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' }, 404);
  }
  if (serverRecheck.node_role === NODE_ROLE.CONTROLLED) {
    return c.json({ error: COLLAB_ERRORS.CONTROLLED_BLOCKED, message: 'Cannot rename sessions on a controlled node' }, 403);
  }
  const authzRecheck = await authorizeSessionRenameOnTarget(c.env.DB, targetServer.id, callerRecheck.actingUserId, targetSession, recheckNow);
  if (!authzRecheck.ok) {
    return c.json({ error: authzRecheck.error, message: authzRecheck.message }, authzRecheck.status);
  }

  // Phase 2: commit through the owning pod's session_rename handler (SQLite + serialized version-checked DB + targeted broadcast).
  const commitRes = await invokeRenamePhase('commit', reply.labelVersion, reply.sessionInstanceId ?? null);
  if ('error' in commitRes) {
    if (commitRes.error === 'timeout') {
      return c.json({ error: COLLAB_ERRORS.TIMEOUT, message: `Timed out committing session rename on "${targetServer.name}"` }, 504);
    }
    return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Failed to commit session rename on "${targetServer.name}"` }, 503);
  }
  const commitReply = commitRes.reply as SessionRenameResult & { applied?: boolean; stale?: boolean; conflict?: boolean };
  if (!commitReply.ok) {
    const status = commitReply.error === SESSION_RENAME_ERROR.SESSION_NOT_FOUND
      ? 404
      : commitReply.error === SESSION_RENAME_ERROR.SCOPE_FORBIDDEN
        ? 403
        : commitReply.error === SESSION_RENAME_ERROR.CONFLICT
          ? 409
          : 400;
    return c.json({ ok: false, error: commitReply.error, message: commitReply.message }, status);
  }

  const committedLabel = commitReply.label !== undefined ? commitReply.label : normalizedLabel.label;
  return c.json({
    ok: true,
    targetServerId: targetServer.id,
    targetServerName: targetServer.name,
    sessionName: commitReply.sessionName || targetSession,
    sessionKind: commitReply.sessionKind || authzRecheck.sessionKind,
    label: committedLabel,
  });
});

collabRoutes.post(SESSION_CONTROL_COLLAB_PATHS.CREATE, async (c) => {
  const authResult = await authenticateDaemonServer(c, null);
  if (!authResult.ok) return daemonAuthFailure(c, authResult);
  const { serverId, userId } = authResult.auth;

  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ error: COLLAB_ERRORS.INVALID_REQUEST, message: 'Invalid JSON body' }, 400);
  }

  const now = Date.now();
  const authorityToken = c.req.header(SHARED_MACHINE_AUTHORITY_HEADER)
    ?? (typeof body[SHARED_MACHINE_AUTHORITY_FIELD] === 'string' ? body[SHARED_MACHINE_AUTHORITY_FIELD] : undefined);
  const caller = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now,
  });
  if (!caller.ok) {
    return respondCollabCallerFailure(c, caller);
  }
  const { actingUserId } = caller;

  const callerSessionName = typeof body.callerSessionName === 'string' ? body.callerSessionName.trim() : '';
  if (isSubSessionName(callerSessionName)) {
    return c.json({ error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN, message: 'Only main (Brain) sessions may create new main sessions' }, 403);
  }

  const rawProject = typeof body.project === 'string' ? body.project.trim() : '';
  if (!rawProject || rawProject.length > COLLAB_LIMITS.MAX_PROJECT_CHARS) {
    return c.json({ error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: 'project is required' }, 400);
  }
  const projectDir = typeof body.dir === 'string' ? body.dir : '';
  if (body.dir !== undefined && (typeof body.dir !== 'string' || projectDir.includes('\0'))) {
    return c.json({ error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: 'dir must be a valid path string' }, 400);
  }
  const sanitizedProject = sanitizeProjectName(rawProject);
  const expectedSessionName = `deck_${sanitizedProject}_brain`;
  if (isKnownTestSessionLike({ name: expectedSessionName, projectName: rawProject, projectDir })) {
    return c.json({ error: SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED, message: 'Refusing to create known test session pattern' }, 400);
  }
  const agentType = typeof body.agentType === 'string' && body.agentType.trim() ? body.agentType.trim() : undefined;
  if (agentType && !isSessionAgentType(agentType)) {
    return c.json({ error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE, message: unsupportedAgentTypeError(agentType).message }, 400);
  }
  let label: string | null | undefined;
  if ('label' in body && body.label !== undefined) {
    const normalized = normalizeSessionLabelInput(body.label);
    if (!normalized.ok) {
      return c.json({ error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: normalized.error }, 400);
    }
    label = normalized.label;
  }

  const queryServerId = parseQueryString(c.req.query('serverId'), COLLAB_LIMITS.MAX_SERVER_CHARS);
  const explicitTargetId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : null;
  const targetNameOrRef = typeof body.targetServer === 'string' && body.targetServer.trim()
    ? body.targetServer.trim()
    : null;
  const targetResult = await resolveSessionControlTargetServer(
    c.env.DB,
    actingUserId,
    serverId,
    { explicitTargetId, targetNameOrRef, stickyQueryServerId: queryServerId },
    now,
  );
  if (!targetResult.ok) {
    return c.json({ error: targetResult.error, message: targetResult.message }, targetResult.status);
  }
  const targetServer = targetResult.server;

  const createAuthz = await authorizeSessionCreateOnTarget(c.env.DB, targetResult.access, actingUserId, now);
  if (!createAuthz.ok) {
    return c.json({ error: createAuthz.error, message: createAuthz.message }, createAuthz.status);
  }

  const rpcParams = {
    project: rawProject,
    ...(body.dir !== undefined ? { dir: projectDir } : {}),
    ...(agentType ? { agentType } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}),
    ...(typeof body.effort === 'string' && body.effort.trim() ? { effort: body.effort.trim() } : {}),
  };

  const timeoutMs = SESSION_CREATE_RPC_TIMEOUT_MS;
  const bridge = getBridgeForPod(targetServer.id);
  let rpcRes: { reply: Record<string, unknown> } | { error: string };
  if (bridge.isDaemonConnected()) {
    rpcRes = await executeLocalSessionCreateRpc(targetServer.id, rpcParams, timeoutMs);
  } else {
    const online = await resolveServerOnline(targetServer, now);
    let forwardedRes: { reply: Record<string, unknown> } | { error: string } | null = null;
    if (online) {
      const forwarded = await executeCrossPodCollabRpc<CrossPodSessionControlRpcPayload>(c.env.DB, targetServer.id, {
        kind: 'session_create',
        ...rpcParams,
        timeoutMs,
      });
      if (forwarded.available) {
        forwardedRes = forwarded.completed
          ? (forwarded.payload.ok ? { reply: forwarded.payload.reply } : { error: forwarded.payload.error })
          : { error: 'timeout' };
      }
    }
    if (!forwardedRes) {
      getCollabPodRuntime().rebalancer.requestDaemonRebalance(targetServer.id, c.env.DB);
      return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is offline` }, 503);
    }
    rpcRes = forwardedRes;
  }

  if ('error' in rpcRes) {
    if (rpcRes.error === 'timeout') {
      return c.json({ error: COLLAB_ERRORS.TIMEOUT, message: `Timed out creating session on "${targetServer.name}"` }, 504);
    }
    return c.json({ error: COLLAB_ERRORS.TARGET_OFFLINE, message: `Target server "${targetServer.name}" is unavailable` }, 503);
  }
  const reply = rpcRes.reply as SessionCreateResult;
  if (!reply.ok) {
    const status = reply.error === SESSION_CREATE_ERROR.SCOPE_FORBIDDEN
      ? 403
      : reply.error === SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION
        ? 409
        : 400;
    return c.json({ ok: false, error: reply.error, message: reply.message }, status);
  }

  // Post-RPC authority recheck.
  const recheckNow = Date.now();
  const callerRecheck = await resolveCollabCallerContext(c.env.DB, {
    sourceServerId: serverId,
    authUserId: userId,
    authorityToken,
    signingKey: c.env.JWT_SIGNING_KEY,
    now: recheckNow,
  });
  if (!callerRecheck.ok) return respondCollabCallerFailure(c, callerRecheck);
  const targetRecheck = await resolveCollabServerAccess(c.env.DB, targetServer.id, callerRecheck.actingUserId, recheckNow);
  if (!targetRecheck.ok) {
    return c.json({ error: targetRecheck.error, message: targetRecheck.message }, targetRecheck.status);
  }
  const createAuthzRecheck = await authorizeSessionCreateOnTarget(c.env.DB, targetRecheck.access, callerRecheck.actingUserId, recheckNow);
  if (!createAuthzRecheck.ok) {
    return c.json({ error: createAuthzRecheck.error, message: createAuthzRecheck.message }, createAuthzRecheck.status);
  }

  return c.json({
    ok: true,
    targetServerId: targetServer.id,
    targetServerName: targetServer.name,
    sessionName: reply.sessionName,
    projectName: reply.projectName,
    projectDir: reply.projectDir,
    agentType: reply.agentType,
    label: reply.label ?? null,
    model: reply.model ?? null,
    effort: reply.effort ?? null,
  });
});

export function ensureCollabRuntimeHooksRegistered(): void {
  if (collabHooksRegistered) return;
  collabHooksRegistered = true;
  setDefaultCollabNotifyHandler((db, payload) =>
    deliverPendingCollabMessageOnPod(db, payload.messageId, payload.toServerId),
  );
  setDefaultCollabRpcHandler((db, notification) =>
    handleCollabRpcOnPod(db, notification),
  );
  WsBridge.setCollabBridgeHandlers({
    drainPending: (db, serverId, generation) =>
      drainPendingCollabMessagesForServer(db, serverId, generation),
    ackMessage: (db, messageId, toServerId) =>
      ackCollabMessage(db, messageId, toServerId),
  });
}

ensureCollabRuntimeHooksRegistered();
