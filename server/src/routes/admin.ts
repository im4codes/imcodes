/**
 * Admin-only API routes: user management + server settings.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import {
  getUserById,
  listAllUsers,
  updateUserStatus,
  disableUserEndingSessionsTx,
  deleteUser,
  acquireAccountDeleteLockTx,
  UserDeleteConflictError,
  countActiveAdmins,
  getAllSettings,
  setSetting,
  getControlledNodeTargetGroupRolloutStatus,
  setControlledNodeTargetGroupRolloutState,
} from '../db/queries.js';
import { logAudit } from '../security/audit.js';
import { requireAuth } from '../security/authorization.js';
import { USER_STATUS, isUserStatusActive, userStatusDenialCode } from '../../../shared/user-status.js';
import { ANONYMOUS_USER_ID } from '../../../shared/anonymous-qr-auth.js';
import { closeConnectionsOfInactiveUsers, revokeAccountEverywhere } from '../ws/account-watch.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { EmailServiceError, getEmailConfigStatus, sendEmail } from '../services/email.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';

export const adminRoutes = new Hono<{ Bindings: Env }>();

// ── Admin middleware — reuses global requireAuth + checks is_admin ────────

adminRoutes.use('*', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true }));
adminRoutes.use('*', async (c, next) => {
  const userId = c.get('userId' as never) as string;
  const user = await getUserById(c.env.DB, userId);
  if (!user || !user.is_admin) return c.json({ error: 'forbidden' }, 403);
  if (!isUserStatusActive(user.status)) return c.json({ error: userStatusDenialCode(user.status) }, 403);

  c.set('adminUserId' as never, userId);
  return next();
});

// ── Users ────────────────────────────────────────────────────────────────

adminRoutes.get('/users', async (c) => {
  const users = await listAllUsers(c.env.DB);
  return c.json({
    users: users.map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      isAdmin: u.is_admin,
      status: u.status,
      createdAt: u.created_at,
    })),
  });
});

adminRoutes.post('/users/:id/approve', async (c) => {
  const targetId = c.req.param('id');
  if (targetId === ANONYMOUS_USER_ID) return c.json({ error: 'not_found' }, 404);
  const adminUserId = c.get('adminUserId' as never) as string;
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  const plugin = getLoadedEnterpriseServerPlugin();

  let txResult:
    | { kind: 'not_found' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'deny'; status: 400 | 403 | 404 | 409 | 503; error: string; reason?: string }
    | { kind: 'ok'; previousStatus: string };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, plugin);
      await acquireAccountDeleteLockTx(tx);
      const target = await getUserById(tx, targetId);
      if (!target) return { kind: 'not_found' as const };
      if (plugin?.handleAdminUserAction) {
        const dispatch = await plugin.handleAdminUserAction(tx, {
          targetUserId: targetId,
          actorAdminUserId: adminUserId,
          action: 'approve_or_enable',
          clientIp: ip,
        });
        if (dispatch.outcome === 'handled') {
          return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
        }
        if (dispatch.outcome === 'deny') {
          return { kind: 'deny' as const, status: dispatch.status, error: dispatch.error, reason: dispatch.reason };
        }
      }
      // Approving / enabling restores the STATUS and nothing else: the API keys and sessions a disable ended stay ended
      // (users.sessions_valid_after, revoked keys), so the user signs in again.
      await updateUserStatus(tx, targetId, USER_STATUS.ACTIVE);
      return { kind: 'ok' as const, previousStatus: target.status };
    });
  } catch (err) {
    if (err instanceof UserDeleteConflictError) {
      return c.json({ error: err.code }, 409);
    }
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    throw err;
  }

  if (txResult.kind === 'not_found') return c.json({ error: 'not_found' }, 404);
  if (txResult.kind === 'deny') {
    return c.json(txResult.reason ? { error: txResult.error, reason: txResult.reason } : { error: txResult.error }, txResult.status);
  }
  if (txResult.kind === 'handled') {
    await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { userId: targetId, reason: 'account_status' });
    return c.json(txResult.body, txResult.status as 200);
  }

  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { userId: targetId, reason: 'account_status' });
  await logAudit({ userId: adminUserId, action: 'admin.approve_user', ip, details: { targetId, previousStatus: txResult.previousStatus } }, c.env.DB);
  return c.json({ ok: true });
});

adminRoutes.post('/users/:id/disable', async (c) => {
  const targetId = c.req.param('id');
  if (targetId === ANONYMOUS_USER_ID) return c.json({ error: 'not_found' }, 404);
  const adminUserId = c.get('adminUserId' as never) as string;
  if (targetId === adminUserId) return c.json({ error: 'cannot_modify_self' }, 403);
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  const plugin = getLoadedEnterpriseServerPlugin();

  let txResult:
    | { kind: 'not_found' }
    | { kind: 'cannot_disable_admin' }
    | { kind: 'last_admin' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'deny'; status: 400 | 403 | 404 | 409 | 503; error: string; reason?: string }
    | { kind: 'ok'; previousStatus: string; ended: Awaited<ReturnType<typeof disableUserEndingSessionsTx>> };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, plugin);
      await acquireAccountDeleteLockTx(tx);
      const target = await getUserById(tx, targetId);
      if (!target) return { kind: 'not_found' as const };
      if (target.username === 'admin') return { kind: 'cannot_disable_admin' as const };
      if (target.is_admin && target.status === 'active') {
        const adminCount = await countActiveAdmins(tx);
        if (adminCount <= 1) return { kind: 'last_admin' as const };
      }
      if (plugin?.handleAdminUserAction) {
        const dispatch = await plugin.handleAdminUserAction(tx, {
          targetUserId: targetId,
          actorAdminUserId: adminUserId,
          action: 'disable',
          clientIp: ip,
        });
        if (dispatch.outcome === 'handled') {
          return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
        }
        if (dispatch.outcome === 'deny') {
          return { kind: 'deny' as const, status: dispatch.status, error: dispatch.error, reason: dispatch.reason };
        }
      }
      const ended = await disableUserEndingSessionsTx(tx, targetId, Date.now());
      return { kind: 'ok' as const, previousStatus: target.status, ended };
    });
  } catch (err) {
    if (err instanceof UserDeleteConflictError) {
      return c.json({ error: err.code }, 409);
    }
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    throw err;
  }

  if (txResult.kind === 'not_found') return c.json({ error: 'not_found' }, 404);
  if (txResult.kind === 'cannot_disable_admin') return c.json({ error: 'cannot_disable_admin' }, 403);
  if (txResult.kind === 'last_admin') return c.json({ error: 'last_admin' }, 403);
  if (txResult.kind === 'deny') {
    return c.json(txResult.reason ? { error: txResult.error, reason: txResult.reason } : { error: txResult.error }, txResult.status);
  }
  if (txResult.kind === 'handled') {
    await revokeAccountEverywhere(c.env.DB, targetId, { kind: 'disable', notifyPg: false }).catch(() => undefined);
    return c.json(txResult.body, txResult.status as 200);
  }

  // This replica's live sockets (browser terminals, share participants, the user's daemons) close now;
  // other replicas were notified via PG NOTIFY and catch up on reconnect/interval sweeps.
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { userId: targetId, reason: 'account_disabled' });
  const closed = await closeConnectionsOfInactiveUsers(c.env.DB).catch(() => ({ inactiveUsers: 0, browserSockets: 0, daemons: 0 }));
  await globalTaskHub.notifyAccessChanged(c.env.DB, {}).catch(() => {});
  await logAudit({
    userId: adminUserId,
    action: 'admin.disable_user',
    ip,
    details: { targetId, previousStatus: txResult.previousStatus, ...txResult.ended, browserSocketsClosed: closed.browserSockets, daemonsClosed: closed.daemons },
  }, c.env.DB);
  return c.json({ ok: true });
});

adminRoutes.delete('/users/:id', async (c) => {
  const targetId = c.req.param('id');
  if (targetId === ANONYMOUS_USER_ID) return c.json({ error: 'not_found' }, 404);
  const adminUserId = c.get('adminUserId' as never) as string;
  if (targetId === adminUserId) return c.json({ error: 'cannot_modify_self' }, 403);
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  const plugin = getLoadedEnterpriseServerPlugin();

  let txResult:
    | { kind: 'not_found' }
    | { kind: 'cannot_delete_admin' }
    | { kind: 'last_admin' }
    | { kind: 'handled'; status: number; body: Record<string, unknown> }
    | { kind: 'deny'; status: 400 | 403 | 404 | 409 | 503; error: string; reason?: string }
    | { kind: 'ok' };
  try {
    txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, plugin);
      await acquireAccountDeleteLockTx(tx);
      const target = await getUserById(tx, targetId);
      if (!target) return { kind: 'not_found' as const };
      if (target.username === 'admin') return { kind: 'cannot_delete_admin' as const };
      if (target.is_admin && target.status === 'active') {
        const adminCount = await countActiveAdmins(tx);
        if (adminCount <= 1) return { kind: 'last_admin' as const };
      }
      if (plugin?.handleAdminUserAction) {
        const dispatch = await plugin.handleAdminUserAction(tx, {
          targetUserId: targetId,
          actorAdminUserId: adminUserId,
          action: 'delete',
          clientIp: ip,
        });
        if (dispatch.outcome === 'handled') {
          return { kind: 'handled' as const, status: dispatch.status, body: dispatch.body };
        }
        if (dispatch.outcome === 'deny') {
          return { kind: 'deny' as const, status: dispatch.status, error: dispatch.error, reason: dispatch.reason };
        }
      }
      await deleteUser(tx, targetId);
      return { kind: 'ok' as const };
    });
  } catch (err) {
    if (err instanceof UserDeleteConflictError) {
      return c.json({ error: err.code }, 409);
    }
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    throw err;
  }

  if (txResult.kind === 'not_found') return c.json({ error: 'not_found' }, 404);
  if (txResult.kind === 'cannot_delete_admin') return c.json({ error: 'cannot_delete_admin' }, 403);
  if (txResult.kind === 'last_admin') return c.json({ error: 'last_admin' }, 403);
  if (txResult.kind === 'deny') {
    return c.json(txResult.reason ? { error: txResult.error, reason: txResult.reason } : { error: txResult.error }, txResult.status);
  }
  if (txResult.kind === 'handled') {
    await revokeAccountEverywhere(c.env.DB, targetId, { kind: 'delete' }).catch(() => undefined);
    return c.json(txResult.body, txResult.status as 200);
  }

  await revokeAccountEverywhere(c.env.DB, targetId, { kind: 'delete' }).catch(() => undefined);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, { userId: targetId, reason: 'account_deleted' });
  await closeConnectionsOfInactiveUsers(c.env.DB).catch(() => undefined);
  await logAudit({ userId: adminUserId, action: 'admin.delete_user', ip, details: { targetId } }, c.env.DB);
  return c.json({ ok: true });
});

// ── Settings ─────────────────────────────────────────────────────────────

adminRoutes.get('/settings', async (c) => {
  const settings = await getAllSettings(c.env.DB);
  return c.json({ settings });
});

adminRoutes.put('/settings', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400);

  const BOOLEAN_SETTINGS = new Set(['registration_enabled', 'require_approval']);
  const VALID_BOOLEANS = new Set(['true', 'false']);
  const updates = body as Record<string, string>;
  const changed: Record<string, string> = {};

  for (const [key, value] of Object.entries(updates)) {
    if (!BOOLEAN_SETTINGS.has(key)) continue;
    if (typeof value !== 'string' || !VALID_BOOLEANS.has(value)) continue;
    await setSetting(c.env.DB, key, value);
    changed[key] = value;
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAudit({ userId: c.get('adminUserId' as never) as string, action: 'admin.update_settings', ip, details: changed }, c.env.DB);
  return c.json({ ok: true });
});

// ── Email status & test send ──────────────────────────────────────────────

const emailTestSchema = z.object({
  // Preserve raw string (no .trim()) so sendEmail detects leading/trailing CR/LF/NUL injection before normalizing.
  to: z.string().min(1),
  subject: z.string().optional(),
  text: z.string().optional(),
  html: z.string().optional(),
  provider: z.enum(['auto', 'aws_ses', 'aliyun_dm']).optional(),
});

adminRoutes.get('/email/status', (c) => {
  return c.json(getEmailConfigStatus(c.env));
});

adminRoutes.post('/email/test', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = emailTestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'invalid_body' }, 400);
  }

  const { to, subject, text, html, provider } = parsed.data;
  const effectiveSubject = subject ?? 'IM.codes Email Delivery Test';
  const effectiveText =
    text === undefined && html === undefined
      ? 'This is a test email from IM.codes server email service.'
      : text;

  try {
    const result = await sendEmail(
      c.env,
      {
        to,
        subject: effectiveSubject,
        ...(effectiveText !== undefined ? { text: effectiveText } : {}),
        ...(html !== undefined ? { html } : {}),
      },
      provider && provider !== 'auto' ? { provider } : undefined,
    );
    const trimmedTo = to.trim();
    const at = trimmedTo.lastIndexOf('@');
    const recipientDomain = at === -1 ? 'unknown' : trimmedTo.slice(at + 1).toLowerCase();
    const ip = c.get('clientIp' as never) as string ?? 'unknown';
    await logAudit(
      {
        userId: c.get('adminUserId' as never) as string,
        action: 'admin.email_test',
        ip,
        details: {
          provider: result.provider,
          fallbackUsed: result.fallbackUsed,
          recipientDomain,
          messageId: result.messageId,
        },
      },
      c.env.DB,
    );
    return c.json({
      ok: true,
      provider: result.provider,
      messageId: result.messageId,
      fallbackUsed: result.fallbackUsed,
    });
  } catch (err) {
    if (err instanceof EmailServiceError) {
      if (err.code === 'email_invalid_input') {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err.code === 'email_not_configured' || err.code === 'email_provider_not_configured') {
        return c.json({ error: err.code, message: err.message }, 503);
      }
      return c.json({ error: err.code, message: err.message }, 502);
    }
    return c.json({ error: 'email_send_failed', message: 'Failed to send test email' }, 502);
  }
});

// ── Controlled-node grouped enrollment rollout control ─────────────────────

const controlledNodeRolloutSchema = z.object({
  ready: z.boolean(),
  revokeGroupedTickets: z.boolean().optional(),
}).strict();

adminRoutes.get('/rollout/controlled-node-target-group', async (c) => {
  const status = await getControlledNodeTargetGroupRolloutStatus(c.env.DB, c.env);
  return c.json(status);
});

adminRoutes.put('/rollout/controlled-node-target-group', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = controlledNodeRolloutSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'invalid_body' }, 400);
  }
  const result = await setControlledNodeTargetGroupRolloutState(c.env.DB, {
    ready: parsed.data.ready,
    revokeGroupedTickets: parsed.data.revokeGroupedTickets === true,
    env: c.env,
  });
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAudit(
    {
      userId: c.get('adminUserId' as never) as string,
      action: 'admin.rollout.controlled_node_target_group',
      ip,
      details: {
        ready: result.targetGroupRedeemReady,
        effectiveReady: result.effectiveReady,
        revokedGroupedTickets: result.revokedGroupedTickets,
        activeGroupedTickets: result.activeGroupedTickets,
      },
    },
    c.env.DB,
  );
  return c.json({ ok: true, ...result });
});
