import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import {
  ORG_DISPATCH_API_PATH,
  ORG_DISPATCH_MAX_ID_CHARS,
  ORG_DISPATCH_NOTIFY_CHANNEL,
  ORG_DISPATCH_WS_MSG,
} from '../../shared/org-dispatches.js';
import { ORG_UNIT_API_PATH, type OrgUnitTreeSnapshot } from '../../shared/org-units.js';
import {
  OrgDispatchValidationError,
  createOrReuseOrgDispatch,
  listOrgDispatches,
  markOrgDispatchDelivered,
  markOrgDispatchDeliveredWithMeta,
  updateOrgDispatchOutcome,
} from '../src/db/org-dispatches-queries.js';
import { orgDispatchesRoutes } from '../src/routes/org-dispatches.js';
import { orgUnitsRoutes } from '../src/routes/org-units.js';
import * as orgUnitsQueries from '../src/db/org-units-queries.js';
import { resolveEffectiveOrgUnitTreeSnapshot } from '../src/ws/org-units-notify.js';
import { handleOrgDispatchNotifyPayload } from '../src/ws/org-dispatches-notify.js';
import { WsBridge } from '../src/ws/bridge.js';
import * as enterpriseHost from '../src/enterprise-host.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_SECRET = 'test-org-dispatches-jwt-secret-0123456789';

interface StoredDispatch {
  id: string;
  user_id: string;
  dispatch_id: string;
  from_unit_id: string | null;
  from_server_id: string | null;
  from_session_key: string | null;
  target_unit_id: string;
  target_server_id: string | null;
  target_session_key: string | null;
  title: string;
  summary: string | null;
  result_summary: string | null;
  task_id: string | null;
  status: string;
  needs_decision: boolean;
  delivered_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
}

function createInMemoryDispatchDb() {
  const rows: StoredDispatch[] = [];
  const notifies: Array<{ channel: string; payload: string }> = [];
  const unitNames = new Map<string, string>([
    ['u_ceo', 'CEO Office'],
    ['u_eng', 'Engineering'],
    ['u_ops', 'Operations'],
  ]);
  const enrich = (r: StoredDispatch) => ({
    ...r,
    from_unit_name: r.from_unit_id ? unitNames.get(r.from_unit_id) ?? null : null,
    target_unit_name: unitNames.get(r.target_unit_id) ?? null,
  });

  const db = {
    execute: async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT pg_notify(')) {
        notifies.push({ channel: String(params[0]), payload: String(params[1]) });
      }
      return { rowCount: 1 };
    },
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      const userStatus = activeUserAnswer(s);
      if (userStatus) return userStatus as T;
      if (s.startsWith('SELECT id, user_id FROM servers WHERE id = $1')) {
        return { id: String(params[0]), user_id: 'u_owner' } as T;
      }
      if (s.startsWith('INSERT INTO org_dispatches')) {
        const [
          id, user_id, dispatch_id, from_unit_id, from_server_id, from_session_key,
          target_unit_id, target_server_id, target_session_key, title, summary, task_id, status, now,
        ] = params;
        const dup = rows.find((r) => r.user_id === user_id && r.dispatch_id === dispatch_id && r.target_unit_id === target_unit_id);
        if (dup) return null;
        const row: StoredDispatch = {
          id: String(id),
          user_id: String(user_id),
          dispatch_id: String(dispatch_id),
          from_unit_id: (from_unit_id as string | null) ?? null,
          from_server_id: (from_server_id as string | null) ?? null,
          from_session_key: (from_session_key as string | null) ?? null,
          target_unit_id: String(target_unit_id),
          target_server_id: (target_server_id as string | null) ?? null,
          target_session_key: (target_session_key as string | null) ?? null,
          title: String(title),
          summary: (summary as string | null) ?? null,
          result_summary: null,
          task_id: (task_id as string | null) ?? null,
          status: String(status),
          needs_decision: false,
          delivered_at: null,
          completed_at: null,
          created_at: Number(now),
          updated_at: Number(now),
        };
        rows.push(row);
        return { ...row } as T;
      }
      if (s.startsWith('UPDATE org_dispatches SET delivered_at')) {
        const [user_id, dispatch_id, target_unit_id, now, target_server_id, target_session_key] = params;
        const row = rows.find((r) => (
          r.user_id === user_id
          && r.dispatch_id === dispatch_id
          && r.target_unit_id === target_unit_id
          && r.status === 'dispatched'
          && r.delivered_at === null
        ));
        if (!row) return null;
        row.delivered_at = Number(now);
        if (target_server_id) row.target_server_id = String(target_server_id);
        if (target_session_key) row.target_session_key = String(target_session_key);
        row.updated_at = Math.max(row.updated_at, Number(now));
        return { ...row } as T;
      }
      if (s.startsWith('UPDATE org_dispatches SET status =')) {
        const [
          user_id,
          dispatch_id,
          target_unit_id,
          hasStatus,
          statusVal,
          hasResultSummary,
          resultSummaryVal,
          hasTaskId,
          taskIdVal,
          hasNeedsDecision,
          needsDecisionVal,
          now,
        ] = params;
        const row = rows.find((r) => (
          r.user_id === user_id
          && r.dispatch_id === dispatch_id
          && r.target_unit_id === target_unit_id
          && r.status === 'dispatched'
        ));
        if (!row) return null;
        const nextStatus = hasStatus ? String(statusVal) : row.status;
        const isTerminal = nextStatus === 'completed' || nextStatus === 'cancelled';
        row.status = nextStatus;
        if (hasResultSummary) row.result_summary = (resultSummaryVal as string | null) ?? null;
        if (hasTaskId) row.task_id = (taskIdVal as string | null) ?? null;
        if (isTerminal) {
          row.needs_decision = false;
          row.completed_at = row.completed_at ?? Number(now);
        } else if (hasNeedsDecision) {
          row.needs_decision = Boolean(needsDecisionVal);
        }
        row.updated_at = Math.max(row.updated_at, Number(now));
        return { ...row } as T;
      }
      if (s.startsWith('SELECT d.*,')) {
        const user_id = String(params[0]);
        const dispatch_id = String(params[1]);
        const target_unit_id = params.length >= 3 ? String(params[2]) : undefined;
        const matches = rows
          .filter((r) => r.user_id === user_id && r.dispatch_id === dispatch_id && (!target_unit_id || r.target_unit_id === target_unit_id))
          .sort((a, b) => b.updated_at - a.updated_at);
        return matches[0] ? (enrich(matches[0]) as T) : null;
      }
      return null;
    },
    query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT target_unit_id FROM org_dispatches')) {
        const user_id = String(params[0]);
        const dispatch_id = String(params[1]);
        return rows
          .filter((r) => r.user_id === user_id && r.dispatch_id === dispatch_id)
          .sort((a, b) => a.target_unit_id.localeCompare(b.target_unit_id))
          .slice(0, 2)
          .map((r) => ({ target_unit_id: r.target_unit_id })) as T[];
      }
      if (s.startsWith('SELECT d.*,')) {
        const user_id = String(params[0]);
        const limit = Number(params[params.length - 1] ?? 50);
        return rows
          .filter((r) => r.user_id === user_id)
          .sort((a, b) => b.updated_at - a.updated_at)
          .slice(0, limit)
          .map(enrich) as T[];
      }
      return [];
    },
  } as unknown as Database;

  return { db, rows, notifies };
}

describe('server org-dispatches migration, queries, routes & snapshot hook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ships valid no-transaction concurrent migration 187_org_dispatches.sql', () => {
    const migPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/db/migrations/187_org_dispatches.sql',
    );
    const sql = readFileSync(migPath, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
    expect(sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_org_dispatches_unique_key');
    expect(sql).toContain('(user_id, dispatch_id, target_unit_id)');
    expect(sql).toContain('NOT i.indisvalid');
    expect(sql).toContain("CHECK (status IN ('dispatched', 'completed', 'cancelled'))");
  });

  it('supports idempotent reuse, locked first delivery, monotonic terminal status, ambiguity rejection, and strict ID checks', async () => {
    const { db } = createInMemoryDispatchDb();

    // Over-long IDs are rejected (never silently truncated into collisions).
    const longId = 'x'.repeat(ORG_DISPATCH_MAX_ID_CHARS + 1);
    await expect(createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: longId,
      targetUnitId: 'u_eng',
      title: 'Too long',
    })).rejects.toMatchObject({ code: 'org_dispatch_invalid_request', status: 400 });

    const first = await createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      fromUnitId: 'u_ceo',
      targetUnitId: 'u_eng',
      targetServerId: 'srv_1',
      targetSessionKey: 'deck_same_name',
      title: 'Ship API',
      now: 1000,
    });
    expect(first.reused).toBe(false);
    expect(first.dispatch.targetUnitName).toBe('Engineering');
    expect(first.dispatch.fromUnitName).toBe('CEO Office');

    // Swapping department head and retrying same dispatchId reuses the existing row.
    const retry = await createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      targetServerId: 'srv_2',
      targetSessionKey: 'deck_new_head',
      title: 'Ship API',
      now: 2000,
    });
    expect(retry.reused).toBe(true);
    expect(retry.dispatch.id).toBe(first.dispatch.id);

    // Same dispatchId & session name for a DIFFERENT target unit does not collide.
    const secondUnit = await createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_ops',
      targetServerId: 'srv_2',
      targetSessionKey: 'deck_same_name',
      title: 'Prepare Rollout',
      now: 2100,
    });
    expect(secondUnit.reused).toBe(false);

    // Omitting targetUnitId when two units share dispatchId fails 409 with zero writes.
    await expect(markOrgDispatchDelivered(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetServerId: 'srv_hijack',
      targetSessionKey: 'deck_hijack',
      now: 2500,
    })).rejects.toBeInstanceOf(OrgDispatchValidationError);
    await expect(updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      status: 'completed',
      now: 2500,
    })).rejects.toMatchObject({ code: 'org_dispatch_ambiguous', status: 409 });

    // First delivery locks delivered_at, targetServerId, and targetSessionKey.
    const deliv1 = await markOrgDispatchDeliveredWithMeta(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      targetServerId: 'srv_1',
      targetSessionKey: 'deck_first_head',
      now: 3000,
    });
    const deliv2 = await markOrgDispatchDeliveredWithMeta(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      targetServerId: 'srv_2',
      targetSessionKey: 'deck_other_head',
      now: 4000,
    });
    expect(deliv1.changed).toBe(true);
    expect(deliv2.changed).toBe(false);
    expect(deliv2.dispatch.deliveredAt).toBe(3000);
    expect(deliv2.dispatch.targetServerId).toBe('srv_1');
    expect(deliv2.dispatch.targetSessionKey).toBe('deck_first_head');

    // Terminal state cannot regress, flip, or be overwritten by late ACK.
    const done = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      status: 'completed',
      resultSummary: 'Merged and verified.',
      now: 5000,
    });
    expect(done.status).toBe('completed');
    expect(done.completedAt).toBe(5000);

    const lateAck = await markOrgDispatchDeliveredWithMeta(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_ops',
      targetServerId: 'srv_ops',
      targetSessionKey: 'deck_ops_head',
      now: 5100,
    });
    expect(lateAck.changed).toBe(true);
    expect(lateAck.dispatch.targetUnitId).toBe('u_ops');
    expect(lateAck.dispatch.status).toBe('dispatched');

    const lateCompletedAck = await markOrgDispatchDeliveredWithMeta(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      targetServerId: 'srv_late',
      targetSessionKey: 'deck_late',
      now: 5200,
    });
    expect(lateCompletedAck.changed).toBe(false);
    expect(lateCompletedAck.dispatch.targetSessionKey).toBe('deck_first_head');

    const regressed = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      status: 'dispatched',
      now: 6000,
    });
    expect(regressed.status).toBe('completed');

    const flipped = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      status: 'cancelled',
      now: 7000,
    });
    expect(flipped.status).toBe('completed');

    const listed = await listOrgDispatches(db, { userId: 'u_owner' });
    expect(listed).toHaveLength(2);
  });

  it('preserves unrelated columns under concurrent PATCH updates and clears needsDecision on completion', async () => {
    const { db } = createInMemoryDispatchDb();
    await createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: 'od_conc',
      targetUnitId: 'u_eng',
      title: 'Concurrent updates',
      now: 1000,
    });

    await Promise.all([
      updateOrgDispatchOutcome(db, {
        userId: 'u_owner',
        dispatchId: 'od_conc',
        targetUnitId: 'u_eng',
        taskId: 'tsk_abc',
        now: 1100,
      }),
      updateOrgDispatchOutcome(db, {
        userId: 'u_owner',
        dispatchId: 'od_conc',
        targetUnitId: 'u_eng',
        resultSummary: 'Waiting on owner',
        needsDecision: true,
        now: 1200,
      }),
    ]);

    const [mid] = await listOrgDispatches(db, { userId: 'u_owner' });
    expect(mid?.taskId).toBe('tsk_abc');
    expect(mid?.resultSummary).toBe('Waiting on owner');
    expect(mid?.needsDecision).toBe(true);

    const finished = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_conc',
      targetUnitId: 'u_eng',
      status: 'completed',
      now: 1300,
    });
    expect(finished.status).toBe('completed');
    expect(finished.needsDecision).toBe(false);
    expect(finished.taskId).toBe('tsk_abc');
    expect(finished.resultSummary).toBe('Waiting on owner');
  });

  it('keeps blocker and escalation receipts open (dispatched) so completion can follow cleanly', async () => {
    const { db } = createInMemoryDispatchDb();
    await createOrReuseOrgDispatch(db, {
      userId: 'u_owner',
      dispatchId: 'od_receipt_flow',
      targetUnitId: 'u_eng',
      title: 'Receipt flow',
      now: 1000,
    });
    const blocked = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_receipt_flow',
      targetUnitId: 'u_eng',
      resultSummary: 'Blocked: waiting on staging DB',
      now: 1100,
    });
    expect(blocked.status).toBe('dispatched');
    expect(blocked.needsDecision).toBe(false);

    const escalated = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_receipt_flow',
      targetUnitId: 'u_eng',
      needsDecision: true,
      resultSummary: 'Decision needed: approve schema change',
      now: 1200,
    });
    expect(escalated.status).toBe('dispatched');
    expect(escalated.needsDecision).toBe(true);

    const completed = await updateOrgDispatchOutcome(db, {
      userId: 'u_owner',
      dispatchId: 'od_receipt_flow',
      targetUnitId: 'u_eng',
      status: 'completed',
      resultSummary: 'Approved and shipped',
      now: 1300,
    });
    expect(completed.status).toBe('completed');
    expect(completed.needsDecision).toBe(false);
  });

  it('serves /api/org-dispatches, emits cross-pod PG NOTIFY, and pushes only to owning user on other pods', async () => {
    const { db, notifies } = createInMemoryDispatchDb();
    const broadcastSpy = vi.spyOn(WsBridge, 'broadcastToUserBrowsers').mockReturnValue(1);
    const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
      await next();
    });
    app.route(ORG_DISPATCH_API_PATH, orgDispatchesRoutes);

    const token = signJwt({ sub: 'u_owner', role: 'owner', type: 'web' }, JWT_SECRET, 3600);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const createRes = await app.request(`${ORG_DISPATCH_API_PATH}?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dispatchId: 'od_rest_1',
        fromUnitId: 'u_ceo',
        targetUnitId: 'u_eng',
        title: 'Run rollout audit',
      }),
    });
    expect(createRes.status).toBe(201);
    expect(broadcastSpy).toHaveBeenCalledWith(
      'u_owner',
      expect.objectContaining({ type: ORG_DISPATCH_WS_MSG }),
    );
    expect(notifies.some((n) => n.channel === ORG_DISPATCH_NOTIFY_CHANNEL)).toBe(true);

    // Over-long dispatchId via HTTP returns 400.
    const badRes = await app.request(`${ORG_DISPATCH_API_PATH}?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dispatchId: 'z'.repeat(ORG_DISPATCH_MAX_ID_CHARS + 5),
        targetUnitId: 'u_eng',
        title: 'Bad',
      }),
    });
    expect(badRes.status).toBe(400);

    const delivRes = await app.request(`${ORG_DISPATCH_API_PATH}/od_rest_1/delivered?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetUnitId: 'u_eng' }),
    });
    expect(delivRes.status).toBe(200);

    const patchRes = await app.request(`${ORG_DISPATCH_API_PATH}/od_rest_1?serverId=srv_1`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ targetUnitId: 'u_eng', status: 'completed', resultSummary: 'All green' }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json() as { dispatch: { status: string }; changed: boolean };
    expect(patchBody.dispatch.status).toBe('completed');
    expect(patchBody.changed).toBe(true);

    const dupPatchRes = await app.request(`${ORG_DISPATCH_API_PATH}/od_rest_1?serverId=srv_1`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ targetUnitId: 'u_eng', status: 'completed', resultSummary: 'Duplicate retry' }),
    });
    expect(dupPatchRes.status).toBe(200);
    const dupPatchBody = await dupPatchRes.json() as { dispatch: { status: string; resultSummary: string }; changed: boolean };
    expect(dupPatchBody.changed).toBe(false);
    expect(dupPatchBody.dispatch.status).toBe('completed');
    expect(dupPatchBody.dispatch.resultSummary).toBe('All green');

    // Simulate Pod B reporting and Pod A receiving PG notify.
    const podAPushed: Array<{ userId: string; payload: Record<string, unknown> }> = [];
    const lastNotify = notifies[notifies.length - 1]!.payload;
    const deliveredPodA = await handleOrgDispatchNotifyPayload(db, lastNotify, 'pod-a-other', {
      hasOpenBrowsers: (uid) => uid === 'u_owner',
      broadcast: (uid, payload) => {
        podAPushed.push({ userId: uid, payload });
        return 1;
      },
    });
    expect(deliveredPodA).toBe(1);
    expect(podAPushed).toHaveLength(1);
    expect(podAPushed[0]!.userId).toBe('u_owner');
    expect(podAPushed[0]!.payload.type).toBe(ORG_DISPATCH_WS_MSG);

    // Origin pod ignores duplicate self-notify.
    const originPodId = (JSON.parse(lastNotify) as { originPodId: string }).originPodId;
    const deliveredOrigin = await handleOrgDispatchNotifyPayload(db, lastNotify, originPodId, {
      hasOpenBrowsers: () => true,
      broadcast: () => 1,
    });
    expect(deliveredOrigin).toBe(0);

    // Non-owner user receives nothing.
    const otherUserDelivered = await handleOrgDispatchNotifyPayload(db, lastNotify, 'pod-a-other', {
      hasOpenBrowsers: (uid) => uid === 'u_other',
      broadcast: () => 1,
    });
    expect(otherUserDelivered).toBe(0);

    const listRes = await app.request(`${ORG_DISPATCH_API_PATH}?serverId=srv_1`, { headers });
    expect(listRes.status).toBe(200);
    const body = await listRes.json() as { dispatches: Array<{ dispatchId: string; status: string; targetUnitName: string }> };
    expect(body.dispatches[0]).toMatchObject({
      dispatchId: 'od_rest_1',
      status: 'completed',
      targetUnitName: 'Engineering',
    });
  });

  it('passes personal org-units snapshot through optional resolveEffectiveOrgUnitsSnapshot hook and unifies HTTP write responses & broadcasts', async () => {
    const personal: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      version: 1,
      updatedAt: 1000,
      units: [],
      bindings: [],
    };
    const transformed: OrgUnitTreeSnapshot = {
      ...personal,
      version: 1,
      updatedAt: 2000,
      units: [{
        id: 'u_injected',
        userId: 'u_owner',
        parentId: null,
        kind: 'group',
        name: 'Injected',
        icon: null,
        sortOrder: 0,
        headServerId: null,
        headSessionKey: null,
        identityContent: '',
        identityHash: 'h_inj',
        createdAt: 1000,
        updatedAt: 2000,
      }],
    };
    const { db } = createInMemoryDispatchDb();

    vi.spyOn(enterpriseHost, 'getLoadedEnterpriseServerPlugin').mockReturnValue(null);
    expect(await resolveEffectiveOrgUnitTreeSnapshot(db, 'u_owner', personal)).toBe(personal);

    const hook = vi.fn(async () => transformed);
    vi.spyOn(enterpriseHost, 'getLoadedEnterpriseServerPlugin').mockReturnValue({
      name: 'mock',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes: () => {},
      resolveEffectiveOrgUnitsSnapshot: hook,
    });
    const fanoutSpy = vi.spyOn(WsBridge, 'broadcastOrgUnitsUpdate').mockReturnValue({ daemons: 1, browsers: 1 });
    let idempotentReused = false;
    vi.spyOn(orgUnitsQueries, 'createOrgUnit').mockImplementation(async () => ({
      unit: transformed.units[0]!,
      snapshot: personal,
      idempotentReused,
    }));

    const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
      await next();
    });
    app.route(ORG_UNIT_API_PATH, orgUnitsRoutes);
    const token = signJwt({ sub: 'u_owner', role: 'owner', type: 'web' }, JWT_SECRET, 3600);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Fresh write: HTTP response AND broadcast both carry transformed snapshot.
    const writeRes = await app.request(`${ORG_UNIT_API_PATH}?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'group', name: 'HQ' }),
    });
    expect(writeRes.status).toBe(201);
    const writeBody = await writeRes.json() as { snapshot: OrgUnitTreeSnapshot };
    expect(writeBody.snapshot.units.map((u) => u.id)).toEqual(['u_injected']);
    expect(fanoutSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fanoutSpy.mock.calls[0]![1]).units.map((u: { id: string }) => u.id)).toEqual(['u_injected']);

    // Idempotent reuse: response STILL transformed, but 0 extra broadcasts.
    idempotentReused = true;
    const reuseRes = await app.request(`${ORG_UNIT_API_PATH}?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'group', name: 'HQ', idempotencyKey: 'k1' }),
    });
    expect(reuseRes.status).toBe(200);
    const reuseBody = await reuseRes.json() as { snapshot: OrgUnitTreeSnapshot };
    expect(reuseBody.snapshot.units.map((u) => u.id)).toEqual(['u_injected']);
    expect(fanoutSpy).toHaveBeenCalledTimes(1);
  });
});
