/**
 * Server-side routes & helpers for Quick-Collab external-session human approvals.
 *
 * Security invariant:
 * - AI daemons may NEVER approve or reject an external-session request.
 * - `/approve` and `/reject` (and `GET /`) strictly reject any request bearing
 *   daemon authentication headers (`X-Server-Id`) with HTTP 403
 *   `quick_collab_approval_human_auth_required`, accepting only human `requireAuth()`.
 * - Same-project main session check reuses `buildCollabCallerProjectKeys` +
 *   `doesSessionMatchProject` and fails closed when host metadata is missing.
 */
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_NOTIFY_KINDS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
} from '../../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_ERRORS,
  QUICK_COLLAB_ADD_APPROVAL_LIMITS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  formatQuickCollabAddApprovalDecisionNotice,
  quickCollabAddApprovalWakeupBatchId,
  type QuickCollabAddApprovalRecord,
  type QuickCollabAddApprovalStatus,
  type QuickCollabAddApprovalUpdatedFrame,
} from '../../../shared/quick-collab-approvals.js';
import type { PushPayload } from './push.js';
import logger from '../util/logger.js';
import {
  addQuickCollabAgentRecord,
  broadcastQuickCollabAgentsUpdated,
  deliverQuickCollabMessageOnPod,
  getQuickCollabRuntimeDeps,
} from './quick-collab.js';

interface QuickCollabAddApprovalRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_server_name: string | null;
  host_session_key: string;
  host_label: string | null;
  target_server_id: string;
  target_server_name: string | null;
  target_session_key: string;
  target_kind: 'main' | 'sub';
  target_project_name: string | null;
  target_label: string | null;
  custom_alias: string | null;
  reason: string | null;
  status: QuickCollabAddApprovalStatus;
  version: number | string;
  created_at: number | string;
  updated_at: number | string;
  expires_at: number | string;
  decided_at: number | string | null;
  decided_by: string | null;
}

type ApprovalPushSender = (payload: PushPayload, env: Env) => Promise<void>;
let approvalPushSenderOverride: ApprovalPushSender | null = null;

/** Test seam for verifying push notifications without hitting APNs/FCM. */
export function __setQuickCollabApprovalPushSenderForTests(fn: ApprovalPushSender | null): void {
  approvalPushSenderOverride = fn;
}

function toNum(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function rowToApprovalRecord(row: QuickCollabAddApprovalRow): QuickCollabAddApprovalRecord {
  const status: QuickCollabAddApprovalStatus = (
    row.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED
    || row.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED
    || row.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
  )
    ? row.status
    : QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING;
  return {
    id: row.id,
    hostServerId: row.host_server_id,
    hostServerName: row.host_server_name ?? null,
    hostSessionKey: row.host_session_key,
    hostLabel: row.host_label ?? null,
    targetServerId: row.target_server_id,
    targetServerName: row.target_server_name ?? null,
    targetSessionKey: row.target_session_key,
    targetKind: row.target_kind === 'sub' ? 'sub' : 'main',
    targetProjectName: row.target_project_name ?? null,
    targetLabel: row.target_label ?? null,
    customAlias: row.custom_alias ?? null,
    reason: row.reason ?? null,
    status,
    version: Math.max(1, Math.floor(toNum(row.version))),
    createdAt: toNum(row.created_at),
    updatedAt: toNum(row.updated_at),
    expiresAt: toNum(row.expires_at),
    decidedAt: row.decided_at == null ? null : toNum(row.decided_at),
    decidedBy: row.decided_by ?? null,
  };
}

function effectiveApprovalRecord(row: QuickCollabAddApprovalRow, now: number): QuickCollabAddApprovalRecord {
  const rec = rowToApprovalRecord(row);
  if (rec.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING && rec.expiresAt <= now) {
    return { ...rec, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED };
  }
  return rec;
}

function sendApprovalFrameLocal(approval: QuickCollabAddApprovalRecord): boolean {
  const deps = getQuickCollabRuntimeDeps();
  const bridge = deps.getBridge(approval.hostServerId);
  const frame: QuickCollabAddApprovalUpdatedFrame = {
    type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
    approval,
  };
  bridge.tryBroadcastToBrowsers(frame as unknown as Record<string, unknown>);
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

export async function deliverQuickCollabAddApprovalUpdatedOnPod(
  db: Database,
  approvalId: string,
  hostServerId: string,
): Promise<boolean> {
  const row = await db.queryOne<QuickCollabAddApprovalRow>(
    `SELECT *
       FROM quick_collab_add_approvals
      WHERE id = $1
        AND host_server_id = $2
      LIMIT 1`,
    [approvalId, hostServerId],
  );
  if (!row) return false;
  return sendApprovalFrameLocal(effectiveApprovalRecord(row, getQuickCollabRuntimeDeps().now()));
}

async function broadcastApprovalUpdated(
  db: Database,
  approval: QuickCollabAddApprovalRecord,
): Promise<void> {
  const deps = getQuickCollabRuntimeDeps();
  sendApprovalFrameLocal(approval);
  await deps.publishNotify(db, {
    kind: QUICK_COLLAB_NOTIFY_KINDS.ADD_APPROVAL_UPDATED,
    messageId: `qcaa_upd_${randomUUID()}`,
    serverId: approval.hostServerId,
    hostSessionKey: approval.hostSessionKey,
    approvalId: approval.id,
  }).catch(() => false);
}

async function dispatchApprovalPush(
  env: Env,
  userId: string,
  approval: QuickCollabAddApprovalRecord,
): Promise<void> {
  const hostDisplay = approval.hostLabel || approval.hostSessionKey;
  const targetProject = approval.targetProjectName ? `${approval.targetProjectName}/` : '';
  const targetServer = approval.targetServerName || approval.targetServerId;
  const targetDisplay = approval.targetLabel || approval.targetSessionKey;
  const reasonSuffix = approval.reason ? ` — ${approval.reason}` : '';
  const payload: PushPayload = {
    userId,
    type: 'waiting_input',
    title: '外部会话拉群审批',
    body: `${hostDisplay} 请求拉入 ${targetServer}/${targetProject}${targetDisplay}${reasonSuffix}`,
    serverId: approval.hostServerId,
    eventId: `qc_approval:${approval.id}:v${approval.version}`,
    data: {
      type: 'quick_collab_add_approval',
      approvalId: approval.id,
      serverId: approval.hostServerId,
      session: approval.hostSessionKey,
      targetServerId: approval.targetServerId,
      targetSessionKey: approval.targetSessionKey,
    },
  };
  try {
    if (approvalPushSenderOverride) {
      await approvalPushSenderOverride(payload, env);
      return;
    }
    const { dispatchPush } = await import('./push.js');
    await dispatchPush(payload, env);
  } catch (err) {
    logger.warn({ err, approvalId: approval.id }, 'Failed to dispatch push for quick-collab approval');
  }
}

async function insertApprovalHostWakeupTx(
  tx: Pick<Database, 'queryOne'>,
  userId: string,
  approval: QuickCollabAddApprovalRecord,
  now: number,
): Promise<string | null> {
  const messageId = `qcm_${randomUUID()}`;
  const batchId = quickCollabAddApprovalWakeupBatchId(approval.id);
  const body = formatQuickCollabAddApprovalDecisionNotice(approval);
  const inserted = await tx.queryOne<{ id: string }>(
    `INSERT INTO quick_collab_messages (
       id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq, user_id,
       origin_server_id, origin_server_name, origin_session_key, origin_alias,
       target_server_id, target_session_key, target_kind, target_alias,
       body, status, hop_count, expires_at, created_at, updated_at
     ) VALUES ($1, $2, NULL, $3, FALSE, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 1, $15, $16, $16)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      messageId,
      `qc_approval:${approval.id}`,
      batchId,
      userId,
      approval.hostServerId,
      approval.hostServerName ?? approval.hostServerId,
      approval.hostSessionKey,
      'quick-collab-approval',
      approval.hostServerId,
      approval.hostSessionKey,
      isQuickCollabSubSessionKey(approval.hostSessionKey)
        ? QUICK_COLLAB_TARGET_KINDS.SUB
        : QUICK_COLLAB_TARGET_KINDS.MAIN,
      approval.hostSessionKey,
      body,
      QUICK_COLLAB_MESSAGE_STATUS.PENDING,
      now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS,
      now,
    ],
  );
  return inserted?.id ?? null;
}

async function deliverApprovalWakeup(
  db: Database,
  messageId: string | null,
  hostServerId: string,
  now: number,
): Promise<void> {
  if (!messageId) return;
  const deps = getQuickCollabRuntimeDeps();
  const delivered = await deliverQuickCollabMessageOnPod(db, messageId, hostServerId, now).catch((err) => {
    logger.warn({ err, messageId, hostServerId }, 'Failed to deliver quick-collab approval wakeup locally');
    return false;
  });
  if (!delivered) {
    await deps.publishNotify(db, {
      kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
      messageId,
      serverId: hostServerId,
    }).catch(() => false);
  }
}

export async function createOrReuseQuickCollabAddApproval(
  db: Database,
  env: Env,
  input: {
    userId: string;
    hostServerId: string;
    hostServerName: string | null;
    hostSessionKey: string;
    hostLabel: string | null;
    targetServerId: string;
    targetServerName: string | null;
    targetSessionKey: string;
    targetKind: 'main' | 'sub';
    targetProjectName: string | null;
    targetLabel: string | null;
    customAlias: string | null;
    reason: string | null;
    now: number;
  },
): Promise<{ approval: QuickCollabAddApprovalRecord; reused: boolean }> {
  const lockKey = JSON.stringify([
    'qcaa',
    input.userId,
    input.hostServerId,
    input.hostSessionKey,
    input.targetServerId,
    input.targetSessionKey,
  ]);

  const txResult = await db.transaction(async (tx) => {
    // Serialize concurrent creation/reuse per full 5-tuple across pods.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
    const effectiveNow = Math.max(input.now, getQuickCollabRuntimeDeps().now());

    const existing = await tx.queryOne<QuickCollabAddApprovalRow>(
      `SELECT *
         FROM quick_collab_add_approvals
        WHERE user_id = $1
          AND host_server_id = $2
          AND host_session_key = $3
          AND target_server_id = $4
          AND target_session_key = $5
          AND status = $6
          AND expires_at > $7
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE`,
      [
        input.userId,
        input.hostServerId,
        input.hostSessionKey,
        input.targetServerId,
        input.targetSessionKey,
        QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
        effectiveNow,
      ],
    );

    if (existing) {
      const updated = await tx.queryOne<QuickCollabAddApprovalRow>(
        `UPDATE quick_collab_add_approvals
            SET custom_alias = COALESCE($1, custom_alias),
                reason = COALESCE($2, reason),
                updated_at = $3,
                version = version + 1
          WHERE id = $4
            AND status = $5
            AND expires_at > $6
          RETURNING *`,
        [
          input.customAlias,
          input.reason,
          effectiveNow,
          existing.id,
          QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
          effectiveNow,
        ],
      );
      if (updated) {
        return { approval: rowToApprovalRecord(updated), reused: true };
      }
    }

    const id = `qcaa_${randomUUID()}`;
    const expiresAt = effectiveNow + QUICK_COLLAB_ADD_APPROVAL_LIMITS.TTL_MS;
    const inserted = await tx.queryOne<QuickCollabAddApprovalRow>(
      `INSERT INTO quick_collab_add_approvals (
         id, user_id,
         host_server_id, host_server_name, host_session_key, host_label,
         target_server_id, target_server_name, target_session_key, target_kind,
         target_project_name, target_label, custom_alias, reason,
         status, version, created_at, updated_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1, $16, $16, $17)
       RETURNING *`,
      [
        id,
        input.userId,
        input.hostServerId,
        input.hostServerName,
        input.hostSessionKey,
        input.hostLabel,
        input.targetServerId,
        input.targetServerName,
        input.targetSessionKey,
        input.targetKind,
        input.targetProjectName,
        input.targetLabel,
        input.customAlias,
        input.reason,
        QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
        effectiveNow,
        expiresAt,
      ],
    );
    return { approval: rowToApprovalRecord(inserted!), reused: false };
  });

  // Broadcast and push strictly after the transaction commits.
  await broadcastApprovalUpdated(db, txResult.approval);
  await dispatchApprovalPush(env, input.userId, txResult.approval);
  return txResult;
}

/**
 * Strictly enforce interactive human Web/App authentication and reject any
 * request carrying the `X-Server-Id` header (even if empty/whitespace) or any
 * non-interactive credential (API key, daemon token, companion, doc collaborator).
 */
async function requireHumanApprovalAuth(
  c: Context<{ Bindings: Env; Variables: { userId: string } }>,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const hasServerIdHeader = c.req.raw?.headers?.has(SERVER_ID_HEADER)
    || c.req.header(SERVER_ID_HEADER) !== undefined;
  if (hasServerIdHeader) {
    return {
      ok: false,
      response: c.json(
        {
          error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED,
          message: 'Only interactive human Web/App sessions may view or decide external-session approvals; daemon headers are forbidden.',
        },
        403,
      ),
    };
  }
  let authed = false;
  const middlewareRes = await requireAuth({
    allowedCredentialKinds: ['interactive'],
    refuseDaemonCredential: true,
  })(c as never, async () => {
    authed = true;
  });
  if (!authed) {
    if (middlewareRes?.status === 403) {
      return {
        ok: false,
        response: c.json(
          {
            error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED,
            message: 'Only interactive human Web/App sessions may view or decide external-session approvals.',
          },
          403,
        ),
      };
    }
    return {
      ok: false,
      response: middlewareRes ?? c.json({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED }, 401),
    };
  }
  const userId = c.get('userId');
  if (!userId) {
    return { ok: false, response: c.json({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED }, 401) };
  }
  return { ok: true, userId };
}

export const quickCollabApprovalRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

quickCollabApprovalRoutes.get('/', async (c) => {
  const auth = await requireHumanApprovalAuth(c);
  if (!auth.ok) return auth.response;

  const hostServerId = (c.req.query('hostServerId') ?? '').trim();
  const hostSessionKey = (c.req.query('hostSessionKey') ?? '').trim();
  if (!hostServerId || !hostSessionKey) {
    return c.json(
      { error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.INVALID_REQUEST, message: 'hostServerId and hostSessionKey are required' },
      400,
    );
  }
  const now = getQuickCollabRuntimeDeps().now();
  const rows = await c.env.DB.query<QuickCollabAddApprovalRow>(
    `SELECT *
       FROM quick_collab_add_approvals
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
      ORDER BY created_at DESC
      LIMIT 50`,
    [auth.userId, hostServerId, hostSessionKey],
  );
  return c.json({ approvals: rows.map((row) => effectiveApprovalRecord(row, now)) });
});

quickCollabApprovalRoutes.post('/:id/approve', async (c) => {
  const auth = await requireHumanApprovalAuth(c);
  if (!auth.ok) return auth.response;

  const id = c.req.param('id');

  const txRes = await c.env.DB.transaction(async (tx) => {
    const row = await tx.queryOne<QuickCollabAddApprovalRow>(
      `SELECT *
         FROM quick_collab_add_approvals
        WHERE id = $1
        FOR UPDATE`,
      [id],
    );
    // Re-sample clock AFTER acquiring the row lock so wait time past expires_at returns 410.
    const now = getQuickCollabRuntimeDeps().now();
    if (!row) {
      return { ok: false as const, status: 404 as const, error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.NOT_FOUND, message: 'Approval request not found' };
    }
    if (row.user_id !== auth.userId) {
      return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.FORBIDDEN, message: 'Forbidden' };
    }
    if (row.status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING) {
      return {
        ok: false as const,
        status: 409 as const,
        error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED,
        message: `Approval request already ${row.status}`,
      };
    }
    if (toNum(row.expires_at) <= now) {
      const expiredRow = await tx.queryOne<QuickCollabAddApprovalRow>(
        `UPDATE quick_collab_add_approvals
            SET status = $1,
                updated_at = $2,
                version = version + 1
          WHERE id = $3
          RETURNING *`,
        [QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED, now, row.id],
      );
      return {
        ok: false as const,
        status: 410 as const,
        error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED,
        message: 'Approval request has expired',
        expiredApproval: rowToApprovalRecord(expiredRow ?? row),
      };
    }

    const addRes = await addQuickCollabAgentRecord(tx, {
      userId: auth.userId,
      hostServerId: row.host_server_id,
      hostSessionKey: row.host_session_key,
      targetServerId: row.target_server_id,
      targetSessionKey: row.target_session_key,
      customAlias: row.custom_alias,
      now,
      deferBroadcast: true,
      inTransaction: true,
    });
    if (!addRes.ok) {
      return { ok: false as const, status: addRes.status, error: addRes.error, message: addRes.message };
    }

    const updatedRow = await tx.queryOne<QuickCollabAddApprovalRow>(
      `UPDATE quick_collab_add_approvals
          SET status = $1,
              decided_at = $2,
              decided_by = $3,
              updated_at = $2,
              version = version + 1
        WHERE id = $4
        RETURNING *`,
      [QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, now, auth.userId, row.id],
    );
    const approval = rowToApprovalRecord(updatedRow!);
    const wakeupMessageId = await insertApprovalHostWakeupTx(tx, auth.userId, approval, now);
    return {
      ok: true as const,
      approval,
      agent: addRes.agent,
      count: addRes.count,
      wakeupMessageId,
      decidedNow: now,
    };
  });

  if (!txRes.ok) {
    if ('expiredApproval' in txRes && txRes.expiredApproval) {
      await broadcastApprovalUpdated(c.env.DB, txRes.expiredApproval);
    }
    return c.json({ error: txRes.error, message: txRes.message }, txRes.status);
  }
  // Emit roster update, approval card update, and wakeup strictly AFTER commit.
  await broadcastQuickCollabAgentsUpdated(
    c.env.DB,
    auth.userId,
    txRes.approval.hostServerId,
    txRes.approval.hostSessionKey,
  );
  await broadcastApprovalUpdated(c.env.DB, txRes.approval);
  await deliverApprovalWakeup(c.env.DB, txRes.wakeupMessageId, txRes.approval.hostServerId, txRes.decidedNow);
  return c.json({ approval: txRes.approval, agent: txRes.agent, count: txRes.count });
});

quickCollabApprovalRoutes.post('/:id/reject', async (c) => {
  const auth = await requireHumanApprovalAuth(c);
  if (!auth.ok) return auth.response;

  const id = c.req.param('id');

  const txRes = await c.env.DB.transaction(async (tx) => {
    const row = await tx.queryOne<QuickCollabAddApprovalRow>(
      `SELECT *
         FROM quick_collab_add_approvals
        WHERE id = $1
        FOR UPDATE`,
      [id],
    );
    // Re-sample clock AFTER acquiring the row lock so wait time past expires_at returns 410.
    const now = getQuickCollabRuntimeDeps().now();
    if (!row) {
      return { ok: false as const, status: 404 as const, error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.NOT_FOUND, message: 'Approval request not found' };
    }
    if (row.user_id !== auth.userId) {
      return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.FORBIDDEN, message: 'Forbidden' };
    }
    if (row.status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING) {
      return {
        ok: false as const,
        status: 409 as const,
        error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED,
        message: `Approval request already ${row.status}`,
      };
    }
    if (toNum(row.expires_at) <= now) {
      const expiredRow = await tx.queryOne<QuickCollabAddApprovalRow>(
        `UPDATE quick_collab_add_approvals
            SET status = $1,
                updated_at = $2,
                version = version + 1
          WHERE id = $3
          RETURNING *`,
        [QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED, now, row.id],
      );
      return {
        ok: false as const,
        status: 410 as const,
        error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED,
        message: 'Approval request has expired',
        expiredApproval: rowToApprovalRecord(expiredRow ?? row),
      };
    }

    const updatedRow = await tx.queryOne<QuickCollabAddApprovalRow>(
      `UPDATE quick_collab_add_approvals
          SET status = $1,
              decided_at = $2,
              decided_by = $3,
              updated_at = $2,
              version = version + 1
        WHERE id = $4
        RETURNING *`,
      [QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED, now, auth.userId, row.id],
    );
    const approval = rowToApprovalRecord(updatedRow!);
    const wakeupMessageId = await insertApprovalHostWakeupTx(tx, auth.userId, approval, now);
    return { ok: true as const, approval, wakeupMessageId, decidedNow: now };
  });

  if (!txRes.ok) {
    if ('expiredApproval' in txRes && txRes.expiredApproval) {
      await broadcastApprovalUpdated(c.env.DB, txRes.expiredApproval);
    }
    return c.json({ error: txRes.error, message: txRes.message }, txRes.status);
  }
  await broadcastApprovalUpdated(c.env.DB, txRes.approval);
  await deliverApprovalWakeup(c.env.DB, txRes.wakeupMessageId, txRes.approval.hostServerId, txRes.decidedNow);
  return c.json({ approval: txRes.approval });
});
