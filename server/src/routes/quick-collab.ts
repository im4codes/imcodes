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
import { resolveEffectiveShareCoverage } from '../db/tab-sharing.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  daemonPodRebalancer,
  setDefaultQuickCollabNotifyHandler,
} from '../ws/daemon-pod-rebalance.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_NOTIFY_KINDS,
  QUICK_COLLAB_SEND_STATUS,
  QUICK_COLLAB_TARGET_KINDS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabComposerReference,
  buildQuickCollabDefaultName,
  clampUtf8Chars,
  extractQuickCollabSubSessionId,
  isQuickCollabSubSessionKey,
  quickCollabUtf8ByteLength,
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
  type QuickCollabCandidateServerGroup,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
  type QuickCollabDeliverFrame,
  type QuickCollabDeliverPayload,
  type QuickCollabMirrorReplyFrame,
  type QuickCollabMirrorReplyPayload,
  type QuickCollabOutboundFrame,
  type QuickCollabSendResponse,
  type QuickCollabSendStatus,
  type QuickCollabSendTargetResult,
  type QuickCollabTargetKind,
} from '../../../shared/quick-collab-agents.js';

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
  reply_text: string | null;
  status: string;
  hop_count: number;
  mirrored_at: number | string | null;
  origin_reply_acked_at?: number | string | null;
  expires_at: number | string;
  created_at: number | string;
  updated_at: number | string;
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
}

interface QuickCollabRuntimeDeps {
  getBridge: (serverId: string) => ReturnType<typeof WsBridge.get>;
  publishNotify: typeof daemonPodRebalancer.publishQuickCollabNotify;
  now: () => number;
}

let runtimeDeps: QuickCollabRuntimeDeps = {
  getBridge: (serverId) => WsBridge.get(serverId),
  publishNotify: (db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input),
  now: () => Date.now(),
};

export function __setQuickCollabRuntimeDepsForTests(overrides: Partial<QuickCollabRuntimeDeps> | null): void {
  runtimeDeps = overrides
    ? {
        getBridge: overrides.getBridge ?? ((serverId) => WsBridge.get(serverId)),
        publishNotify: overrides.publishNotify ?? ((db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input)),
        now: overrides.now ?? (() => Date.now()),
      }
    : {
        getBridge: (serverId) => WsBridge.get(serverId),
        publishNotify: (db, input) => daemonPodRebalancer.publishQuickCollabNotify(db, input),
        now: () => Date.now(),
      };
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

async function authorizeQuickCollabSession(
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
  const accessRes = await resolveCollabServerAccess(db, trimmedServerId, userId, now);
  if (!accessRes.ok) {
    return {
      ok: false,
      status: accessRes.status,
      error: accessRes.status === 403 ? QUICK_COLLAB_ERRORS.FORBIDDEN : QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND,
      message: accessRes.message,
    };
  }
  const access = accessRes.access;
  const isFullAccess = access.accessKind === 'owner' || access.accessKind === 'server_member';

  if (isQuickCollabSubSessionKey(trimmedKey)) {
    const subId = extractQuickCollabSubSessionId(trimmedKey);
    if (!subId) {
      return { ok: false, status: 404, error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Sub-session not found' };
    }
    const sub = await db.queryOne<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at
         FROM sub_sessions
        WHERE server_id = $1 AND id = $2
        LIMIT 1`,
      [trimmedServerId, subId],
    );
    if (!sub || sub.closed_at != null) {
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
            sessionId: subId,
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
    if (!isFullAccess) {
      // Shared users must hold participant access on the parent main session (or direct sub-session participant share).
      const parentOk = sub.parent_session
        ? await canUserAccessCollabSession(db, access, userId, sub.parent_session, now)
        : false;
      if (!parentOk) {
        const directSubCoverage = await resolveEffectiveShareCoverage(db, {
          userId,
          target: { kind: 'subsession', serverId: trimmedServerId, subSessionId: subId },
          now,
        });
        if (directSubCoverage?.effectiveRole !== 'participant') {
          return {
            ok: false,
            status: 403,
            error: QUICK_COLLAB_ERRORS.FORBIDDEN,
            message: 'Participant access to this sub-session is required',
          };
        }
      }
    }
    const parentRow = sub.parent_session
      ? await db.queryOne<SessionLookupRow>(
          `SELECT id, server_id, name, project_name, label, role, agent_type, state
             FROM sessions
            WHERE server_id = $1 AND name = $2
            LIMIT 1`,
          [trimmedServerId, sub.parent_session],
        )
      : null;
    const defaultName = buildQuickCollabDefaultName({
      serverName: access.server.name,
      serverId: access.server.id,
      sessionLabel: parentRow?.label ?? null,
      projectName: parentRow?.project_name ?? null,
      sessionKey: sub.parent_session ?? trimmedKey,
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
        parentSession: sub.parent_session,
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
  if (!main) {
    if (options?.allowMissingHost && isFullAccess) {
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
      WHERE server_id = ANY($1::text[])`,
    [serverIds],
  );
  const sessionByKey = new Map<string, SessionLookupRow>();
  for (const s of sessionRows) {
    sessionByKey.set(`${s.server_id}\0${s.name}`, s);
  }

  const subIds = rows
    .filter((r) => r.target_kind === QUICK_COLLAB_TARGET_KINDS.SUB)
    .map((r) => r.target_session_id || extractQuickCollabSubSessionId(r.target_session_key))
    .filter((id): id is string => Boolean(id));
  const subByKey = new Map<string, SubSessionLookupRow>();
  if (subIds.length > 0) {
    const subRows = await db.query<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at
         FROM sub_sessions
        WHERE server_id = ANY($1::text[])
          AND id = ANY($2::text[])`,
      [serverIds, subIds],
    );
    for (const sub of subRows) {
      subByKey.set(`${sub.server_id}\0${sub.id}`, sub);
    }
  }

  // Re-check server AND session-level authorization so revoked/removed shares
  // flip to missing without leaking live metadata from other sessions on the same server.
  const accessCache = new Map<string, CollabAuthorizedServerAccess | null>();
  const viewerDowngradesCache = new Map<string, Set<string>>();
  const results: QuickCollabAgentDto[] = [];
  for (const row of rows) {
    let access = accessCache.get(row.target_server_id);
    if (access === undefined) {
      const res = await resolveCollabServerAccess(db, row.target_server_id, userId, now);
      access = res.ok ? res.access : null;
      accessCache.set(row.target_server_id, access);
    }
    const serverAuthorized = access !== null;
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

    if (!missing && access) {
      const isFull = access.accessKind === 'owner' || access.accessKind === 'server_member';
      let viewerDowngrades: Set<string> | undefined;
      if (!isFull) {
        viewerDowngrades = viewerDowngradesCache.get(row.target_server_id);
        if (!viewerDowngrades) {
          viewerDowngrades = await loadDirectViewerDowngradedSessions(db, row.target_server_id, userId, now);
          viewerDowngradesCache.set(row.target_server_id, viewerDowngrades);
        }
      }

      if (row.target_kind === QUICK_COLLAB_TARGET_KINDS.SUB) {
        const subId = row.target_session_id || extractQuickCollabSubSessionId(row.target_session_key);
        const sub = subId ? subByKey.get(`${row.target_server_id}\0${subId}`) : undefined;
        if (!sub || sub.closed_at != null) {
          missing = true;
        } else {
          let allowed = isFull;
          if (!allowed) {
            const parentOk = sub.parent_session
              ? await canUserAccessCollabSession(db, access, userId, sub.parent_session, now, viewerDowngrades)
              : false;
            if (parentOk) {
              allowed = true;
            } else {
              const direct = await resolveEffectiveShareCoverage(db, {
                userId,
                target: { kind: 'subsession', serverId: row.target_server_id, subSessionId: sub.id },
                now,
              });
              allowed = direct?.effectiveRole === 'participant';
            }
          }
          if (!allowed) {
            missing = true;
          } else {
            subLabel = sub.label ?? sub.type;
            parentSession = sub.parent_session;
            agentType = sub.type;
            const parent = sub.parent_session
              ? sessionByKey.get(`${row.target_server_id}\0${sub.parent_session}`)
              : undefined;
            if (parent) {
              sessionLabel = parent.label;
              projectName = parent.project_name;
              state = parent.state;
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
            : await canUserAccessCollabSession(db, access, userId, main.name, now, viewerDowngrades);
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
      effectiveAlias: customAlias || defaultName,
      serverName,
      online,
      sessionLabel,
      projectName,
      subLabel,
      parentSession,
      state,
      agentType,
      missing,
      sortOrder: row.sort_order,
      createdAt: toNum(row.created_at),
      updatedAt: toNum(row.updated_at),
    });
  }
  return results;
}

function buildDeliverPayloadFromRow(row: QuickCollabMessageRow): QuickCollabDeliverPayload {
  return {
    messageId: row.id,
    correlationId: row.correlation_id,
    originServerId: row.origin_server_id,
    originServerName: row.origin_server_name || row.origin_server_id,
    originSessionKey: row.origin_session_key,
    originAlias: row.origin_alias || row.origin_session_key,
    targetServerId: row.target_server_id,
    targetSessionKey: row.target_session_key,
    targetKind: row.target_kind,
    targetAlias: row.target_alias,
    body: row.body,
    hopCount: 1,
    expiresAt: toNum(row.expires_at),
    createdAt: toNum(row.created_at),
  };
}

function buildMirrorReplyPayloadFromRow(
  row: QuickCollabMessageRow,
  fromServerName: string,
): QuickCollabMirrorReplyPayload {
  return {
    messageId: row.id,
    correlationId: row.correlation_id,
    originServerId: row.origin_server_id,
    originSessionKey: row.origin_session_key,
    fromServerId: row.target_server_id,
    fromServerName: fromServerName || row.target_server_id,
    fromSessionKey: row.target_session_key,
    fromKind: row.target_kind,
    fromAlias: row.target_alias,
    replyText: row.reply_text ?? '',
    hopCount: 1,
    createdAt: toNum(row.mirrored_at ?? row.updated_at),
  };
}

async function deliverQuickCollabMessageOnPod(
  db: Database,
  messageId: string,
  targetServerId: string,
  now = runtimeDeps.now(),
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
  // Re-validate session-level authorization at delivery time so revoked shares
  // never receive queued or cross-pod forwarded messages.
  const targetAuth = await authorizeQuickCollabSession(
    db,
    row.user_id,
    row.target_server_id,
    row.target_session_key,
    now,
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
  const frame: QuickCollabDeliverFrame = {
    type: QUICK_COLLAB_WS_MSG.DELIVER,
    message: buildDeliverPayloadFromRow(row),
  };
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

async function deliverQuickCollabMirrorReplyOnPod(
  db: Database,
  messageId: string,
  originServerId: string,
  now = runtimeDeps.now(),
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
  const frame: QuickCollabMirrorReplyFrame = {
    type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
    payload: buildMirrorReplyPayloadFromRow(row, fromServer?.name ?? row.target_server_id),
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
  const frame: QuickCollabOutboundFrame = {
    type: QUICK_COLLAB_WS_MSG.OUTBOUND,
    payload: {
      correlationId,
      originServerId: first.origin_server_id,
      originSessionKey: first.origin_session_key,
      displayText: `${rows.map((r) => buildQuickCollabComposerReference(r.target_server_id, r.target_session_key, r.target_alias)).join(' ')} ${first.body}`.trim(),
      body: first.body,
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

setDefaultQuickCollabNotifyHandler(async (db, payload) => {
  try {
    if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.DELIVER) {
      await deliverQuickCollabMessageOnPod(db, payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.MIRROR_REPLY) {
      await deliverQuickCollabMirrorReplyOnPod(db, payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.OUTBOUND) {
      await deliverQuickCollabOutboundOnPod(db, payload.correlationId || payload.messageId, payload.serverId);
    } else if (payload.kind === QUICK_COLLAB_NOTIFY_KINDS.AGENTS_UPDATED && payload.hostSessionKey) {
      runtimeDeps.getBridge(payload.serverId).tryBroadcastToBrowsers({
        type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
        hostServerId: payload.serverId,
        hostSessionKey: payload.hostSessionKey,
        count: payload.count ?? 0,
      });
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
  const row = await db.queryOne<{ cnt: number | string }>(
    `SELECT COUNT(*) AS cnt
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3`,
    [userId, hostServerId, hostSessionKey],
  );
  return toNum(row?.cnt);
}

async function broadcastQuickCollabAgentsUpdated(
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

  const accesses = await listAuthorizedCollabServersForUser(db, userId, null, now);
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
        ORDER BY created_at ASC`,
      [server.id],
    );
    const sessionByName = new Map(sessions.map((s) => [s.name, s]));
    const allowedMainNames = new Set<string>();
    const serverCandidates: QuickCollabCandidateSession[] = [];

    for (const s of sessions) {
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

    const subs = await db.query<SubSessionLookupRow>(
      `SELECT id, server_id, type, label, parent_session, closed_at
         FROM sub_sessions
        WHERE server_id = $1
          AND closed_at IS NULL
        ORDER BY created_at ASC`,
      [server.id],
    );
    for (const sub of subs) {
      const sessionKey = `deck_sub_${sub.id}`;
      if (server.id === hostServerId && sessionKey === hostSessionKey) continue;
      if (!isFull) {
        const parentOk = Boolean(sub.parent_session && allowedMainNames.has(sub.parent_session));
        if (!parentOk) {
          const direct = await resolveEffectiveShareCoverage(db, {
            userId,
            target: { kind: 'subsession', serverId: server.id, subSessionId: sub.id },
            now,
          });
          if (direct?.effectiveRole !== 'participant') continue;
        }
      }
      const parent = sub.parent_session ? sessionByName.get(sub.parent_session) : undefined;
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
        parentSession: sub.parent_session,
        state: parent?.state ?? null,
        agentType: sub.type,
        defaultName: buildQuickCollabDefaultName({
          serverName: server.name,
          serverId: server.id,
          sessionLabel: parent?.label ?? null,
          projectName: parent?.project_name ?? null,
          sessionKey: sub.parent_session ?? sessionKey,
          subLabel: sub.label ?? sub.type,
          targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
        }),
        alreadyAdded: existingSet.has(`${server.id}\0${sessionKey}`),
      };
      if (server.id === hostServerId && sub.parent_session === hostSessionKey) {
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

async function addQuickCollabAgentRecord(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    customAlias: string | null;
    now: number;
  },
): Promise<
  | { ok: true; agent: QuickCollabAgentDto; duplicated: boolean; count: number }
  | { ok: false; status: 400 | 403 | 404; error: string; message: string }
> {
  const { userId, hostServerId, hostSessionKey, targetServerId, targetSessionKey, customAlias, now } = input;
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

  const existing = await db.queryOne<QuickCollabAgentRow>(
    `SELECT *
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
        AND target_server_id = $4
        AND target_session_key = $5
      LIMIT 1`,
    [userId, hostServerId, hostSessionKey, targetServerId, targetSessionKey],
  );
  if (existing) {
    const updated = await db.queryOne<QuickCollabAgentRow>(
      `UPDATE quick_collab_agents
          SET custom_alias = $1,
              target_session_id = COALESCE($2, target_session_id),
              updated_at = $3
        WHERE id = $4
        RETURNING *`,
      [customAlias ?? existing.custom_alias, targetAuth.info.sessionId, now, existing.id],
    );
    const [agent] = await enrichQuickCollabAgents(db, userId, [updated ?? existing], now);
    const count = await broadcastQuickCollabAgentsUpdated(db, userId, hostServerId, hostSessionKey);
    return { ok: true, agent: agent!, duplicated: true, count };
  }

  const countBefore = await countWindowAgents(db, userId, hostServerId, hostSessionKey);
  if (countBefore >= QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW) {
    return {
      ok: false,
      status: 400,
      error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED,
      message: `Maximum ${QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW} quick-collab agents per window`,
    };
  }

  const id = `qca_${randomUUID()}`;
  const inserted = await db.queryOne<QuickCollabAgentRow>(
    `INSERT INTO quick_collab_agents (
       id, user_id, host_server_id, host_session_key,
       target_server_id, target_session_key, target_session_id,
       target_kind, custom_alias, sort_order, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     RETURNING *`,
    [
      id,
      userId,
      hostServerId,
      hostSessionKey,
      targetServerId,
      targetSessionKey,
      targetAuth.info.sessionId,
      targetAuth.info.kind,
      customAlias,
      countBefore,
      now,
    ],
  );
  const [agent] = await enrichQuickCollabAgents(db, userId, [inserted!], now);
  const count = await broadcastQuickCollabAgentsUpdated(db, userId, hostServerId, hostSessionKey);
  return { ok: true, agent: agent!, duplicated: false, count };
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

  const rows = await c.env.DB.query<QuickCollabAgentRow>(
    `SELECT *
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
      ORDER BY sort_order ASC, created_at ASC`,
    [userId, hostServerId, hostSessionKey],
  );
  const agents = await enrichQuickCollabAgents(c.env.DB, userId, rows, now);
  return c.json({ agents });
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
  const deleted = await c.env.DB.queryOne<{ id: string; host_server_id: string; host_session_key: string }>(
    `DELETE FROM quick_collab_agents WHERE id = $1 AND user_id = $2 RETURNING id, host_server_id, host_session_key`,
    [id, userId],
  );
  if (!deleted) {
    return c.json({ error: QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND }, 404);
  }
  await broadcastQuickCollabAgentsUpdated(c.env.DB, userId, deleted.host_server_id, deleted.host_session_key);
  return c.json({ ok: true, id: deleted.id });
});

// 6. Multi-target quick-collab send (same-server, sub-session, and cross-server + offline queue).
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
    : '';
  const rawTargets = Array.isArray(body.targets) ? body.targets : [];

  if (!messageBody) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'Message body is required' }, 400);
  }
  if (quickCollabUtf8ByteLength(messageBody) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
    return c.json({ error: QUICK_COLLAB_ERRORS.BODY_TOO_LARGE }, 413);
  }
  if (rawTargets.length === 0 || rawTargets.length > QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND) {
    return c.json(
      {
        error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED,
        message: `targets must contain between 1 and ${QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND} entries`,
      },
      400,
    );
  }

  const now = runtimeDeps.now();
  const hostAuth = await authorizeQuickCollabSession(c.env.DB, userId, hostServerId, hostSessionKey, now, {
    allowMissingHost: true,
  });
  if (!hostAuth.ok) {
    return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
  }

  // Deduplicate & authorize every target up-front so unauthorized targets fail closed with 403/404.
  const seenTargets = new Set<string>();
  const resolvedTargets: Array<{
    info: AuthorizedTargetInfo;
    alias: string;
  }> = [];

  for (const item of rawTargets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
    }
    const obj = item as Record<string, unknown>;
    const tServerId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
    const tSessionKey = typeof obj.sessionKey === 'string' ? obj.sessionKey.trim() : '';
    const dedup = `${tServerId}\0${tSessionKey}`;
    if (seenTargets.has(dedup)) continue;
    seenTargets.add(dedup);
    const tAuth = await authorizeQuickCollabSession(c.env.DB, userId, tServerId, tSessionKey, now);
    if (!tAuth.ok) {
      return c.json({ error: tAuth.error, message: tAuth.message, target: { serverId: tServerId, sessionKey: tSessionKey } }, tAuth.status);
    }
    const alias = sanitizeQuickCollabAlias(obj.alias) ?? tAuth.info.defaultName;
    resolvedTargets.push({ info: tAuth.info, alias });
  }

  const correlationId = `qcc_${randomUUID()}`;
  const expiresAt = now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS;
  const originServerName = hostAuth.info.access.server.name;
  const originAlias = hostAuth.info.defaultName;
  const results: QuickCollabSendTargetResult[] = [];
  const outboundTargets: QuickCollabOutboundFrame['payload']['targets'] = [];

  for (const { info, alias } of resolvedTargets) {
    const messageId = `qcm_${randomUUID()}`;
    const inserted = await c.env.DB.queryOne<QuickCollabMessageRow>(
      `INSERT INTO quick_collab_messages (
         id, correlation_id, user_id,
         origin_server_id, origin_server_name, origin_session_key, origin_alias,
         target_server_id, target_session_key, target_kind, target_alias,
         body, status, hop_count, expires_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, $14, $15, $15)
       RETURNING *`,
      [
        messageId,
        correlationId,
        userId,
        hostServerId,
        originServerName,
        hostSessionKey,
        originAlias,
        info.access.server.id,
        info.sessionKey,
        info.kind,
        alias,
        messageBody,
        QUICK_COLLAB_MESSAGE_STATUS.PENDING,
        expiresAt,
        now,
      ],
    );

    let status: QuickCollabSendStatus = QUICK_COLLAB_SEND_STATUS.QUEUED;
    const localSent = inserted
      ? await deliverQuickCollabMessageOnPod(c.env.DB, messageId, info.access.server.id, now)
      : false;
    if (localSent) {
      status = QUICK_COLLAB_SEND_STATUS.DELIVERED;
    } else if (await resolveServerOnline(info.access.server, now)) {
      await runtimeDeps.publishNotify(c.env.DB, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
        messageId,
        serverId: info.access.server.id,
        correlationId,
      }).catch(() => false);
      // Cross-pod notify sent; stays pending until target daemon acks.
      status = QUICK_COLLAB_SEND_STATUS.QUEUED;
    }

    results.push({
      serverId: info.access.server.id,
      sessionKey: info.sessionKey,
      kind: info.kind,
      alias,
      messageId,
      status,
    });
    outboundTargets.push({
      messageId,
      serverId: info.access.server.id,
      sessionKey: info.sessionKey,
      kind: info.kind,
      alias,
      status,
    });
  }

  // Emit display-only outbound group echo to the host window (never wakes host AI).
  // Include canonical clickable capsule markers so Phase 2 renders clickable @agent pills automatically.
  const canonicalDisplayText = rawDisplayText && rawDisplayText.includes('@(')
    ? rawDisplayText
    : `${resolvedTargets.map((t) => buildQuickCollabComposerReference(t.info.access.server.id, t.info.sessionKey, t.alias)).join(' ')} ${messageBody}`.trim();
  const outboundFrame: QuickCollabOutboundFrame = {
    type: QUICK_COLLAB_WS_MSG.OUTBOUND,
    payload: {
      correlationId,
      originServerId: hostServerId,
      originSessionKey: hostSessionKey,
      displayText: canonicalDisplayText,
      body: messageBody,
      targets: outboundTargets,
      createdAt: now,
    },
  };
  const hostBridge = runtimeDeps.getBridge(hostServerId);
  if (hostBridge.isDaemonConnected()) {
    hostBridge.trySendQuickCollabFrame(outboundFrame as unknown as Record<string, unknown>);
  } else if (await resolveServerOnline(hostAuth.info.access.server, now)) {
    await runtimeDeps.publishNotify(c.env.DB, {
      kind: QUICK_COLLAB_NOTIFY_KINDS.OUTBOUND,
      messageId: results[0]?.messageId ?? correlationId,
      serverId: hostServerId,
      correlationId,
    }).catch(() => false);
  }

  const response: QuickCollabSendResponse = { correlationId, results };
  return c.json(response);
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
              AND (created_at > $4 OR (created_at = $4 AND id > $5))
            ORDER BY created_at ASC, id ASC
            LIMIT $6`
        : `SELECT *
             FROM quick_collab_messages
            WHERE target_server_id = $1
              AND status = $2
              AND expires_at > $3
            ORDER BY created_at ASC, id ASC
            LIMIT $4`,
      hasMsgCursor
        ? [serverId, QUICK_COLLAB_MESSAGE_STATUS.PENDING, now, afterCreatedAt, afterIdRaw, limit + 1]
        : [serverId, QUICK_COLLAB_MESSAGE_STATUS.PENDING, now, limit + 1],
    );
    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    for (const row of pageRows) {
      const targetAuth = await authorizeQuickCollabSession(
        c.env.DB,
        row.user_id,
        row.target_server_id,
        row.target_session_key,
        now,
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
      messages.push(buildDeliverPayloadFromRow(row));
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

// 8. Daemon-authenticated: acknowledge receipt of delivered quick-collab messages.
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
  const now = runtimeDeps.now();
  await c.env.DB.execute(
    `UPDATE quick_collab_messages
        SET status = $1, updated_at = $2
      WHERE target_server_id = $3
        AND id = ANY($4::text[])
        AND status = $5`,
    [
      QUICK_COLLAB_MESSAGE_STATUS.DELIVERED,
      now,
      authResult.auth.serverId,
      messageIds,
      QUICK_COLLAB_MESSAGE_STATUS.PENDING,
    ],
  );
  return c.json({ ok: true, count: messageIds.length });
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
  const updated = await c.env.DB.queryOne<QuickCollabMessageRow>(
    `UPDATE quick_collab_messages
        SET status = $1,
            reply_text = $2,
            mirrored_at = $3,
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
  if (!updated) {
    return c.json({ error: QUICK_COLLAB_ERRORS.MIRROR_ALREADY_USED }, 409);
  }

  const localDelivered = await deliverQuickCollabMirrorReplyOnPod(c.env.DB, updated.id, originServerId);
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
      }).catch(() => false);
    }
  }

  return c.json({ ok: true, messageId: updated.id, deliveredLocally: localDelivered });
});

// 10. Daemon-authenticated MCP helpers: auto pull/kick (拉人/踢人) strictly scoped to caller's own window.
async function resolveMcpQuickCollabCaller(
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

  const rows = await c.env.DB.query<QuickCollabAgentRow>(
    `SELECT *
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
      ORDER BY sort_order ASC, created_at ASC`,
    [resolved.actingUserId, resolved.serverId, resolved.hostSessionKey],
  );
  const agents = await enrichQuickCollabAgents(c.env.DB, resolved.actingUserId, rows, resolved.now);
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
  return c.json({ agents, candidates });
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

  const deleted = await c.env.DB.queryOne<{ id: string }>(
    `DELETE FROM quick_collab_agents
      WHERE id = $1
        AND user_id = $2
        AND host_server_id = $3
        AND host_session_key = $4
      RETURNING id`,
    [matchRow.id, resolved.actingUserId, resolved.serverId, resolved.hostSessionKey],
  );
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

// 13. Daemon-authenticated MCP send: session-authorized 1-hop delivery to main or deck_sub_* targets (incl. cross-server).
quickCollabRoutes.post('/mcp/send', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST }, 400);
  }
  const hostSessionKey = typeof body.hostSessionKey === 'string' ? body.hostSessionKey : '';
  const resolved = await resolveMcpQuickCollabCaller(c, hostSessionKey);
  if (!resolved.ok) return resolved.response;

  const targetSessionKey = typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
  const targetServerId = typeof body.targetServerId === 'string' && body.targetServerId.trim()
    ? body.targetServerId.trim()
    : resolved.serverId;
  const messageBody = typeof body.message === 'string' ? body.message.trim() : '';
  if (!targetSessionKey || !messageBody) {
    return c.json({ error: QUICK_COLLAB_ERRORS.INVALID_REQUEST, message: 'targetSessionKey and message are required' }, 400);
  }
  if (quickCollabUtf8ByteLength(messageBody) > QUICK_COLLAB_LIMITS.MAX_BODY_BYTES) {
    return c.json({ error: QUICK_COLLAB_ERRORS.BODY_TOO_LARGE }, 413);
  }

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

  const correlationId = `qcc_${randomUUID()}`;
  const messageId = `qcm_${randomUUID()}`;
  const alias = sanitizeQuickCollabAlias(body.alias) ?? targetAuth.info.defaultName;
  const expiresAt = resolved.now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS;

  const inserted = await c.env.DB.queryOne<QuickCollabMessageRow>(
    `INSERT INTO quick_collab_messages (
       id, correlation_id, user_id,
       origin_server_id, origin_server_name, origin_session_key, origin_alias,
       target_server_id, target_session_key, target_kind, target_alias,
       body, status, hop_count, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, $14, $15, $15)
     RETURNING *`,
    [
      messageId,
      correlationId,
      resolved.actingUserId,
      resolved.serverId,
      hostAuth.info.access.server.name,
      resolved.hostSessionKey,
      hostAuth.info.defaultName,
      targetAuth.info.access.server.id,
      targetAuth.info.sessionKey,
      targetAuth.info.kind,
      alias,
      messageBody,
      QUICK_COLLAB_MESSAGE_STATUS.PENDING,
      expiresAt,
      resolved.now,
    ],
  );

  let deliveryStatus: QuickCollabSendStatus = QUICK_COLLAB_SEND_STATUS.QUEUED;
  const localSent = inserted
    ? await deliverQuickCollabMessageOnPod(c.env.DB, messageId, targetAuth.info.access.server.id, resolved.now)
    : false;
  if (localSent) {
    deliveryStatus = QUICK_COLLAB_SEND_STATUS.DELIVERED;
  } else if (await resolveServerOnline(targetAuth.info.access.server, resolved.now)) {
    await runtimeDeps.publishNotify(c.env.DB, {
      kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
      messageId,
      serverId: targetAuth.info.access.server.id,
      correlationId,
    }).catch(() => false);
    deliveryStatus = QUICK_COLLAB_SEND_STATUS.QUEUED;
  }

  return c.json({ correlationId, messageId, deliveryStatus });
});
