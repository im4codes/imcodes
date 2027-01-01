/**
 * Owner-authenticated REST endpoints for dynamic iOS/Android Shortcuts
 * integration:
 *   - `GET  /api/mobile-assistant/shortcuts/targets`
 *   - `POST /api/mobile-assistant/shortcuts/send` (JSON or multipart with attachments)
 *   - `GET  /api/mobile-assistant/shortcuts/brief`
 */

import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  RAW_COMMAND_SESSION_AGENT_TYPES,
  isShellLikeAgentType,
} from '../../../shared/agent-types.js';
import { MOBILE_ASSISTANT_ERROR } from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_SUBPATH,
  MOBILE_ASSISTANT_SHORTCUTS_CLUSTER_MAX_ENVELOPE_BYTES,
  buildShortcutDispatchPayload,
  type MobileAssistantShortcutBriefReport,
  type MobileAssistantShortcutRemoteDesktopTarget,
  type MobileAssistantShortcutSessionTarget,
} from '../../../shared/mobile-assistant-actions.js';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_SOURCE,
  computeSmsDedupKey,
  normalizeSmsServerId,
  normalizeSmsSessionName,
  type MobileAssistantSmsAttachment,
} from '../../../shared/mobile-assistant-sms.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { resolveEmailLanguage } from '../services/email-auth.js';
import {
  deleteAttachmentBlobsBestEffort,
  generateSmsAttachmentId,
  persistMessageAttachments,
  resolveMobileAssistantSmsBlobStorage,
  type PendingSmsAttachment,
} from '../services/mobile-assistant-sms-attachments.js';
import {
  acquireUserSmsWriteLock,
  hashSmsDedupKey,
  withSmsTransaction,
} from '../services/mobile-assistant-sms.js';
import type { BlobRef } from '../storage/blob-storage.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  isMultipartContentType,
  parseBoundedSmsMultipart,
  readFormTextField,
} from './mobile-assistant-sms.js';

export const mobileAssistantShortcutsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

type RouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveHumanOwnerAuthority(c: RouteContext) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json(
        { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' },
        403,
      ),
    };
  }
  return { ok: true as const, actorUserId: authority.actorUserId };
}

function toNum(val: number | string | null | undefined, fallback = 0): number {
  if (val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function isDeliverableMainState(state: string | null | undefined): boolean {
  return state !== 'stopped' && state !== 'closed';
}

type ResolvedShortcutTarget =
  | { ok: true; serverId: string; sessionName: string }
  | { ok: false; status: 400 | 403 | 404; errorCode: typeof MOBILE_ASSISTANT_ERROR[keyof typeof MOBILE_ASSISTANT_ERROR]; error: string };

/**
 * Shared deliverable-target resolver for Shortcuts discovery and dispatch.
 * Covers non-stopped non-raw main sessions and open non-raw sub-sessions.
 */
async function resolveDeliverableShortcutTarget(
  db: Database,
  userId: string,
  targetServerId: string | null,
  targetSessionName: string | null,
): Promise<ResolvedShortcutTarget> {
  if ((targetServerId && !targetSessionName) || (!targetServerId && targetSessionName)) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: 'serverId and sessionName must both be provided or both omitted',
    };
  }

  if (!targetServerId && !targetSessionName) {
    const fallback = await db.queryOne<{ server_id: string; name: string; agent_type: string; state: string }>(
      `SELECT s.server_id, s.name, s.agent_type, s.state
         FROM sessions s
         JOIN servers srv ON srv.id = s.server_id
        WHERE srv.user_id = $1
          AND COALESCE(srv.node_role, 'full') = 'full'
          AND s.state NOT IN ('stopped', 'closed')
          AND s.agent_type <> ALL($2::text[])
        ORDER BY (s.role = 'brain') DESC,
                 (srv.status = 'online') DESC,
                 s.updated_at DESC
        LIMIT 1`,
      [userId, [...RAW_COMMAND_SESSION_AGENT_TYPES]],
    );
    if (!fallback || isShellLikeAgentType(fallback.agent_type) || !isDeliverableMainState(fallback.state)) {
      return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'no deliverable target session found' };
    }
    return { ok: true, serverId: fallback.server_id, sessionName: fallback.name };
  }

  const srv = await db.queryOne<{ id: string; node_role: string | null }>(
    `SELECT id, COALESCE(node_role, 'full') AS node_role
       FROM servers
      WHERE id = $1 AND user_id = $2`,
    [targetServerId!, userId],
  );
  if (!srv) {
    return { ok: false, status: 403, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'target server not owned by user' };
  }
  if (srv.node_role !== 'full') {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'unsupported_target_session' };
  }

  if (targetSessionName!.startsWith('deck_sub_')) {
    const subId = targetSessionName!.slice('deck_sub_'.length);
    const subRow = await db.queryOne<{ id: string; type: string; closed_at: number | string | null }>(
      `SELECT id, type, closed_at
         FROM sub_sessions
        WHERE server_id = $1 AND id = $2`,
      [targetServerId!, subId],
    );
    if (!subRow || subRow.closed_at !== null) {
      return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'target session not found or closed' };
    }
    if (isShellLikeAgentType(subRow.type)) {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'unsupported_target_session' };
    }
    return { ok: true, serverId: targetServerId!, sessionName: targetSessionName! };
  }

  const mainRow = await db.queryOne<{ name: string; agent_type: string; state: string }>(
    `SELECT name, agent_type, state
       FROM sessions
      WHERE server_id = $1 AND name = $2`,
    [targetServerId!, targetSessionName!],
  );
  if (!mainRow) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'target session not found' };
  }
  if (isShellLikeAgentType(mainRow.agent_type)) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'unsupported_target_session' };
  }
  if (!isDeliverableMainState(mainRow.state)) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'target session is stopped' };
  }
  return { ok: true, serverId: targetServerId!, sessionName: targetSessionName! };
}

function formatShortcutBriefSummary(input: {
  lang: 'zh' | 'en';
  activeTasksCount: number;
  pendingApprovalsCount: number;
  unreadReportsCount: number;
  latestTitle?: string;
}): string {
  if (input.lang === 'zh') {
    const parts = [`当前有 ${input.activeTasksCount} 个进行中任务`];
    if (input.pendingApprovalsCount > 0) parts.push(`${input.pendingApprovalsCount} 项待审批`);
    if (input.unreadReportsCount > 0) parts.push(`${input.unreadReportsCount} 份未读汇报`);
    const latest = input.latestTitle ? `最新：${input.latestTitle}。` : '';
    return `${parts.join('，')}。${latest}`;
  }
  const parts: string[] = [];
  parts.push(`${input.activeTasksCount} active task${input.activeTasksCount === 1 ? '' : 's'}`);
  if (input.pendingApprovalsCount > 0) {
    parts.push(`${input.pendingApprovalsCount} pending approval${input.pendingApprovalsCount === 1 ? '' : 's'}`);
  }
  if (input.unreadReportsCount > 0) {
    parts.push(`${input.unreadReportsCount} unread report${input.unreadReportsCount === 1 ? '' : 's'}`);
  }
  const latestHeadline = input.latestTitle ? ` Latest: ${input.latestTitle}.` : '';
  return `${parts.join(', ')}.${latestHeadline}`;
}

mobileAssistantShortcutsRoutes.get(MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_TARGETS, requireAuth(), async (c) => {
  const auth = await resolveHumanOwnerAuthority(c);
  if (!auth.ok) return auth.response;

  const serverRows = await c.env.DB.query<{
    id: string;
    name: string;
    status: string;
    node_role: string | null;
  }>(
    `SELECT id, name, status, COALESCE(node_role, 'full') AS node_role
       FROM servers
      WHERE user_id = $1
      ORDER BY last_heartbeat_at DESC NULLS LAST, name ASC
      LIMIT $2`,
    [auth.actorUserId, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_TARGETS],
  );

  const servers = serverRows
    .filter((s) => s.node_role !== 'controlled')
    .map((s) => ({
      serverId: s.id,
      serverName: s.name,
      online: s.status === 'online',
    }));

  const remoteDesktops: MobileAssistantShortcutRemoteDesktopTarget[] = serverRows
    .filter((s) => s.node_role === 'controlled')
    .map((s) => ({
      nodeId: s.id,
      displayName: s.name,
      online: s.status === 'online',
      role: s.node_role ?? 'controlled',
    }));

  const sessionRows = await c.env.DB.query<{
    server_id: string;
    server_name: string;
    server_status: string;
    name: string;
    project_name: string;
    label: string | null;
    role: string;
    state: string;
    agent_type?: string;
    org_unit_name: string | null;
  }>(
    `SELECT s.server_id,
            srv.name AS server_name,
            srv.status AS server_status,
            s.name,
            s.project_name,
            s.label,
            s.role,
            s.state,
            s.agent_type,
            ou.name AS org_unit_name
       FROM sessions s
       JOIN servers srv ON srv.id = s.server_id
       LEFT JOIN org_unit_bindings ob
         ON ob.user_id = srv.user_id
        AND ob.target_type = 'session'
        AND ob.target_key = (s.server_id || ':' || s.name)
       LEFT JOIN org_units ou
         ON ou.id = ob.unit_id AND ou.user_id = srv.user_id
      WHERE srv.user_id = $1
        AND COALESCE(srv.node_role, 'full') = 'full'
        AND s.state NOT IN ('stopped', 'closed')
        AND s.agent_type <> ALL($3::text[])
      ORDER BY (srv.status = 'online') DESC, s.updated_at DESC
      LIMIT $2`,
    [auth.actorUserId, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_TARGETS, [...RAW_COMMAND_SESSION_AGENT_TYPES]],
  );

  const subSessionRows = await c.env.DB.query<{
    id: string;
    server_id: string;
    server_name: string;
    server_status: string;
    type: string;
    label: string | null;
    parent_session: string | null;
    closed_at: number | string | null;
    updated_at: number | string;
  }>(
    `SELECT ss.id,
            ss.server_id,
            srv.name AS server_name,
            srv.status AS server_status,
            ss.type,
            ss.label,
            ss.parent_session,
            ss.closed_at,
            ss.updated_at
       FROM sub_sessions ss
       JOIN servers srv ON srv.id = ss.server_id
      WHERE srv.user_id = $1
        AND COALESCE(srv.node_role, 'full') = 'full'
        AND ss.closed_at IS NULL
        AND ss.type <> ALL($3::text[])
      ORDER BY (srv.status = 'online') DESC, ss.updated_at DESC
      LIMIT $2`,
    [auth.actorUserId, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_TARGETS, [...RAW_COMMAND_SESSION_AGENT_TYPES]],
  );

  const eligibleMain = sessionRows.filter(
    (row) => !isShellLikeAgentType(row.agent_type) && isDeliverableMainState(row.state),
  );
  const defaultIdx = eligibleMain.findIndex((r) => r.role === 'brain');
  const resolvedDefaultIdx = defaultIdx >= 0 ? defaultIdx : (eligibleMain.length > 0 ? 0 : -1);

  const mainTargets: MobileAssistantShortcutSessionTarget[] = eligibleMain.map((row, idx) => ({
    serverId: row.server_id,
    serverName: row.server_name,
    sessionName: row.name,
    label: row.label?.trim() || row.project_name || row.name,
    projectName: row.project_name,
    role: row.role,
    orgUnitName: row.org_unit_name ?? null,
    online: row.server_status === 'online',
    state: row.state,
    isDefault: idx === resolvedDefaultIdx,
  }));

  const remainingSlots = Math.max(0, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_TARGETS - mainTargets.length);
  const subTargets: MobileAssistantShortcutSessionTarget[] = subSessionRows
    .filter((row) => row.closed_at === null && !isShellLikeAgentType(row.type))
    .slice(0, remainingSlots)
    .map((row) => {
      const sessionName = `deck_sub_${row.id}`;
      return {
        serverId: row.server_id,
        serverName: row.server_name,
        sessionName,
        label: row.label?.trim() || row.type || sessionName,
        projectName: row.parent_session ?? '',
        role: 'sub',
        orgUnitName: null,
        online: row.server_status === 'online',
        state: 'active',
        isDefault: false,
      };
    });

  return c.json({ ok: true, servers, sessions: [...mainTargets, ...subTargets], remoteDesktops });
});

mobileAssistantShortcutsRoutes.post(MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_SEND, requireAuth(), async (c) => {
  const auth = await resolveHumanOwnerAuthority(c);
  if (!auth.ok) return auth.response;

  let prompt = '';
  let title: string | null = null;
  let rawServerId: unknown;
  let rawSessionName: unknown;
  let attachments: PendingSmsAttachment[] = [];

  if (isMultipartContentType(c.req.header('content-type'))) {
    const multipart = await parseBoundedSmsMultipart(c);
    if (!multipart.ok) return multipart.response;
    attachments = multipart.attachments;

    const rawPayloadField = readFormTextField(multipart.formData, 'payload');
    if (rawPayloadField !== undefined && rawPayloadField.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawPayloadField);
      } catch {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON payload field' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON payload field' }, 400);
      }
      const rec = parsed as Record<string, unknown>;
      prompt = typeof rec.text === 'string'
        ? rec.text
        : typeof rec.prompt === 'string'
          ? rec.prompt
          : typeof rec.body === 'string'
            ? rec.body
            : '';
      title = typeof rec.title === 'string'
        ? rec.title.trim().slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_TITLE_CHARS) || null
        : null;
      rawServerId = rec.serverId ?? rec.targetServerId;
      rawSessionName = rec.sessionName ?? rec.targetSessionName;
    } else {
      prompt = readFormTextField(multipart.formData, 'text', 'prompt', 'body', 'message') ?? '';
      const rawTitle = readFormTextField(multipart.formData, 'title');
      title = rawTitle
        ? rawTitle.trim().slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_TITLE_CHARS) || null
        : null;
      rawServerId = readFormTextField(multipart.formData, 'serverId', 'targetServerId');
      rawSessionName = readFormTextField(multipart.formData, 'sessionName', 'targetSessionName');
    }
  } else {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
    }
    prompt = typeof body.text === 'string'
      ? body.text
      : typeof body.prompt === 'string'
        ? body.prompt
        : typeof body.body === 'string'
          ? body.body
          : '';
    title = typeof body.title === 'string'
      ? body.title.trim().slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_TITLE_CHARS) || null
      : null;
    rawServerId = body.serverId ?? body.targetServerId;
    rawSessionName = body.sessionName ?? body.targetSessionName;
  }

  const trimmedPrompt = prompt.replace(/\r\n?/g, '\n').trim();
  if (!trimmedPrompt && attachments.length === 0) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'text or attachment is required' }, 400);
  }
  if (trimmedPrompt.length > MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_PROMPT_CHARS) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'text too long' }, 400);
  }

  let targetServerId: string | null = null;
  let targetSessionName: string | null = null;
  if (rawServerId !== undefined && rawServerId !== null && rawServerId !== '') {
    targetServerId = normalizeSmsServerId(rawServerId);
    if (!targetServerId) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid serverId' }, 400);
    }
  }
  if (rawSessionName !== undefined && rawSessionName !== null && rawSessionName !== '') {
    targetSessionName = normalizeSmsSessionName(rawSessionName);
    if (!targetSessionName) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid sessionName' }, 400);
    }
  }

  const resolvedTarget = await resolveDeliverableShortcutTarget(
    c.env.DB,
    auth.actorUserId,
    targetServerId,
    targetSessionName,
  );
  if (!resolvedTarget.ok) {
    return c.json(
      { ok: false, errorCode: resolvedTarget.errorCode, error: resolvedTarget.error },
      resolvedTarget.status,
    );
  }
  const finalServerId = resolvedTarget.serverId;
  const finalSessionName = resolvedTarget.sessionName;

  const now = Date.now();
  const commandId = `msc_${now}_${crypto.randomBytes(6).toString('hex')}`;
  const effectivePrompt = trimmedPrompt || '(attachment only)';

  // Pre-generate the real attachment IDs and reuse them during persistence so
  // the pre-flight PG cluster NOTIFY envelope byte check matches the exact final payload.
  const preparedAttachments: PendingSmsAttachment[] = attachments.map((att) => ({
    ...att,
    id: generateSmsAttachmentId(),
  }));
  const preflightAttachments = preparedAttachments.map((att) => ({
    id: att.id!,
    filename: att.filename,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
  }));
  const preflightEnvelope = buildShortcutDispatchPayload({
    serverId: finalServerId,
    sessionName: finalSessionName,
    commandId,
    prompt: effectivePrompt,
    title,
    attachments: preflightAttachments,
  });
  if (preflightEnvelope.envelopeBytes > MOBILE_ASSISTANT_SHORTCUTS_CLUSTER_MAX_ENVELOPE_BYTES) {
    return c.json(
      {
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: `dispatch envelope exceeds ${MOBILE_ASSISTANT_SHORTCUTS_CLUSTER_MAX_ENVELOPE_BYTES} UTF-8 bytes`,
      },
      413,
    );
  }

  const savedAttachments: MobileAssistantSmsAttachment[] = [];
  if (preparedAttachments.length > 0) {
    const storage = resolveMobileAssistantSmsBlobStorage(c.env);
    const writtenRefs: BlobRef[] = [];
    const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`;
    const boundedBody = trimmedPrompt.slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_BODY_CHARS);
    const dedupHash = hashSmsDedupKey(
      computeSmsDedupKey({
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        category: MOBILE_ASSISTANT_EVENT_CATEGORY.SHORTCUT_EVENT,
        title,
        sourceMsgId: messageId,
        sender: 'Shortcuts',
        body: boundedBody,
        receivedAt: now,
        attachmentSha256s: preparedAttachments.map((a) => a.sha256),
      }),
    );

    try {
      const created = await withSmsTransaction(c.env.DB, async (tx) => {
        // Serialize BIGSERIAL `seq` visibility with ordinary SMS/webhook/backfill writes.
        await acquireUserSmsWriteLock(tx, auth.actorUserId);
        await tx.execute(
          `INSERT INTO mobile_assistant_sms_messages (
             id, user_id, source, category, title, device_id, device_name, webhook_id,
             source_msg_id, dedup_hash, sender, body, received_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, NULL, 'Shortcuts', NULL, $1, $6, 'Shortcuts', $7, $8, $8)`,
          [
            messageId,
            auth.actorUserId,
            MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
            MOBILE_ASSISTANT_EVENT_CATEGORY.SHORTCUT_EVENT,
            title,
            dedupHash,
            boundedBody,
            now,
          ],
        );
        return persistMessageAttachments({
          db: tx,
          blobStorage: storage,
          userId: auth.actorUserId,
          messageId,
          attachments: preparedAttachments,
          now,
          writtenRefs,
          cleanupOnError: false,
        });
      });
      savedAttachments.push(...created);
    } catch (err) {
      if (writtenRefs.length > 0) {
        await deleteAttachmentBlobsBestEffort(storage, writtenRefs);
      }
      throw err;
    }
  }

  const finalEnvelope = buildShortcutDispatchPayload({
    serverId: finalServerId,
    sessionName: finalSessionName,
    commandId,
    prompt: effectivePrompt,
    title,
    attachments: savedAttachments,
  });

  let dispatched = false;
  try {
    dispatched = await WsBridge.dispatchInboundRouteClusterWithAck(finalServerId, finalEnvelope.payload);
  } catch (err) {
    logger.warn({ userId: auth.actorUserId, targetServerId: finalServerId, targetSessionName: finalSessionName, err }, 'Shortcuts send dispatch failed');
  }

  return c.json({
    ok: true,
    dispatched,
    commandId,
    targetServerId: finalServerId,
    targetSessionName: finalSessionName,
    attachmentsAccepted: savedAttachments.length,
    attachments: savedAttachments,
  });
});

mobileAssistantShortcutsRoutes.get(MOBILE_ASSISTANT_ACTION_SUBPATH.SHORTCUTS_BRIEF, requireAuth(), async (c) => {
  const auth = await resolveHumanOwnerAuthority(c);
  if (!auth.ok) return auth.response;

  const now = Date.now();
  const [activeTasksRow, pendingApprovalsRow, unreadReportsRow, recentReportRows] = await Promise.all([
    c.env.DB.queryOne<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt
         FROM global_task_pair_summaries g
         JOIN servers s ON s.id = g.server_id
        WHERE s.user_id = $1
          AND g.status IN ('queued', 'working', 'in_audit', 'awaiting_audit', 'rework')`,
      [auth.actorUserId],
    ).catch(() => null),
    c.env.DB.queryOne<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt
         FROM quick_collab_add_approvals
        WHERE user_id = $1 AND status = 'pending' AND expires_at > $2`,
      [auth.actorUserId, now],
    ).catch(() => null),
    c.env.DB.queryOne<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt
         FROM work_reports
        WHERE user_id = $1 AND review_status = 'unread'`,
      [auth.actorUserId],
    ).catch(() => null),
    c.env.DB.query<{
      id: string;
      title: string;
      summary: string;
      category: string;
      outcome: string;
      reported_at: number | string;
    }>(
      `SELECT id, title, summary, category, outcome, reported_at
         FROM work_reports
        WHERE user_id = $1
        ORDER BY reported_at DESC, id DESC
        LIMIT $2`,
      [auth.actorUserId, MOBILE_ASSISTANT_ACTION_LIMITS.MAX_SHORTCUTS_BRIEF_REPORTS],
    ).catch(() => []),
  ]);

  const activeTasksCount = toNum(activeTasksRow?.cnt, 0);
  const pendingApprovalsCount = toNum(pendingApprovalsRow?.cnt, 0);
  const unreadReportsCount = toNum(unreadReportsRow?.cnt, 0);

  const recentReports: MobileAssistantShortcutBriefReport[] = recentReportRows.map((r) => ({
    id: r.id,
    title: r.title,
    summary: r.summary,
    category: r.category,
    outcome: r.outcome,
    reportedAt: toNum(r.reported_at, 0),
  }));

  const lang = resolveEmailLanguage(c.req.query('lang'), c.req.header('accept-language'));
  const summary = formatShortcutBriefSummary({
    lang,
    activeTasksCount,
    pendingApprovalsCount,
    unreadReportsCount,
    latestTitle: recentReports[0]?.title,
  });

  return c.json({
    ok: true,
    summary,
    activeTasksCount,
    pendingApprovalsCount,
    unreadReportsCount,
    recentReports,
  });
});
