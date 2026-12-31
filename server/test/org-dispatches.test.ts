import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { ORG_DISPATCH_API_PATH, ORG_DISPATCH_WS_MSG } from '../../shared/org-dispatches.js';
import type { OrgUnitTreeSnapshot } from '../../shared/org-units.js';
import {
  createOrReuseOrgDispatch,
  listOrgDispatches,
  markOrgDispatchDelivered,
  updateOrgDispatchOutcome,
} from '../src/db/org-dispatches-queries.js';
import { orgDispatchesRoutes } from '../src/routes/org-dispatches.js';
import { resolveEffectiveOrgUnitTreeSnapshot } from '../src/ws/org-units-notify.js';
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
        const [user_id, dispatch_id, now, target_server_id, target_session_key, target_unit_id] = params;
        const row = rows.find((r) => (
          r.user_id === user_id
          && r.dispatch_id === dispatch_id
          && (target_unit_id === undefined || r.target_unit_id === target_unit_id)
        ));
        if (!row) return null;
        row.delivered_at = row.delivered_at ?? Number(now);
        if (target_server_id) row.target_server_id = String(target_server_id);
        if (target_session_key) row.target_session_key = String(target_session_key);
        row.updated_at = Math.max(row.updated_at, Number(now));
        return { ...row } as T;
      }
      if (s.startsWith('UPDATE org_dispatches SET status =')) {
        const [user_id, dispatch_id, target_unit_id, status, result_summary, task_id, needs_decision, becomingTerminal, now] = params;
        const row = rows.find((r) => (
          r.user_id === user_id
          && r.dispatch_id === dispatch_id
          && r.target_unit_id === target_unit_id
          && r.status === 'dispatched'
        ));
        if (!row) return null;
        row.status = String(status);
        row.result_summary = (result_summary as string | null) ?? null;
        row.task_id = (task_id as string | null) ?? null;
        row.needs_decision = Boolean(needs_decision);
        if (becomingTerminal) row.completed_at = row.completed_at ?? Number(now);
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

  return { db, rows };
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

  it('supports idempotent reuse across head swaps, monotonic terminal status, and cross-unit uniqueness', async () => {
    const { db } = createInMemoryDispatchDb();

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

    // Earliest delivered_at sticks monotonically.
    const deliv1 = await markOrgDispatchDelivered(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      now: 3000,
    });
    const deliv2 = await markOrgDispatchDelivered(db, {
      userId: 'u_owner',
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      now: 4000,
    });
    expect(deliv1.deliveredAt).toBe(3000);
    expect(deliv2.deliveredAt).toBe(3000);

    // Terminal state cannot regress back to dispatched or flip to cancelled.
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

  it('serves /api/org-dispatches with owner auth and broadcasts org_dispatches.updated', async () => {
    const { db } = createInMemoryDispatchDb();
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

    const listRes = await app.request(`${ORG_DISPATCH_API_PATH}?serverId=srv_1`, { headers });
    expect(listRes.status).toBe(200);
    const body = await listRes.json() as { dispatches: Array<{ dispatchId: string; status: string; targetUnitName: string }> };
    expect(body.dispatches[0]).toMatchObject({
      dispatchId: 'od_rest_1',
      status: 'completed',
      targetUnitName: 'Engineering',
    });
  });

  it('passes personal org-units snapshot through optional resolveEffectiveOrgUnitsSnapshot hook', async () => {
    const personal: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      version: 1,
      updatedAt: 1000,
      units: [],
      bindings: [],
    };
    const db = {} as Database;

    vi.spyOn(enterpriseHost, 'getLoadedEnterpriseServerPlugin').mockReturnValue(null);
    expect(await resolveEffectiveOrgUnitTreeSnapshot(db, 'u_owner', personal)).toBe(personal);

    const transformed: OrgUnitTreeSnapshot = {
      ...personal,
      version: 2,
      updatedAt: 2000,
    };
    const hook = vi.fn(async () => transformed);
    vi.spyOn(enterpriseHost, 'getLoadedEnterpriseServerPlugin').mockReturnValue({
      name: 'mock',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes: () => {},
      resolveEffectiveOrgUnitsSnapshot: hook,
    });
    const out = await resolveEffectiveOrgUnitTreeSnapshot(db, 'u_owner', personal);
    expect(hook).toHaveBeenCalledWith(db, 'u_owner', personal);
    expect(out).toBe(transformed);
  });
});
