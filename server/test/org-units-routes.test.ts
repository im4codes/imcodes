import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { orgUnitsRoutes } from '../src/routes/org-units.js';
import {
  filterDefaultMcpCandidates,
  isAuthorizedOrgUnitHeadMainTarget,
} from '../src/routes/quick-collab-mcp-policy.js';
import { parseOrgUnitsPushSnapshot } from '../../src/daemon/org-units-sync.js';
import {
  buildOrgUnitsChangedMessage,
  buildOrgUnitsPushMessage,
  parseOrgUnitNotifyPayload,
} from '../src/ws/org-units-notify.js';
import {
  SessionCanonicalKeySyncQueue,
  resolveSessionListCanonicalKeyForPersist,
} from '../src/db/org-units-queries.js';
import {
  ORG_UNIT_ERRORS,
  ORG_UNIT_KINDS,
  ORG_UNIT_NOTIFY_CHANNEL,
  ORG_UNIT_WS,
} from '../../shared/org-units.js';
import { QUICK_COLLAB_TARGET_KINDS } from '../../shared/quick-collab-agents.js';

interface UnitRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  kind: string;
  name: string;
  icon: string | null;
  sort_order: number;
  head_server_id: string | null;
  head_session_key: string | null;
  identity_content: string;
  identity_hash: string;
  identity_revision: number;
  created_at: number;
  updated_at: number;
}

interface BindingRow {
  user_id: string;
  target_type: string;
  target_key: string;
  unit_id: string;
  updated_at: number;
}

interface StateRow {
  user_id: string;
  version: number;
  updated_at: number;
}

function createFakeOrgUnitDb(
  sessions: Array<{
    server_id: string;
    name: string;
    project_name: string | null;
    project_dir: string | null;
    canonical_project_key?: string | null;
  }> = [],
  options: { yieldBeforeUnitWriteMs?: number } = {},
) {
  const units = new Map<string, UnitRow>();
  const bindings = new Map<string, BindingRow>();
  const states = new Map<string, StateRow>();
  const notifies: Array<{ channel: string; payload: string }> = [];
  const lockQueues = new Map<string, Promise<void>>();
  let snapshotQueryCount = 0;

  const bindingKey = (userId: string, targetType: string, targetKey: string) => `${userId}\0${targetType}\0${targetKey}`;

  const cloneState = () => ({
    units: new Map([...units.entries()].map(([k, v]) => [k, { ...v }])),
    bindings: new Map([...bindings.entries()].map(([k, v]) => [k, { ...v }])),
    states: new Map([...states.entries()].map(([k, v]) => [k, { ...v }])),
    notifiesLen: notifies.length,
  });

  const restoreState = (snap: ReturnType<typeof cloneState>) => {
    units.clear(); for (const [k, v] of snap.units) units.set(k, v);
    bindings.clear(); for (const [k, v] of snap.bindings) bindings.set(k, v);
    states.clear(); for (const [k, v] of snap.states) states.set(k, v);
    notifies.splice(snap.notifiesLen);
  };

  const makeTxDb = (releaseCallbacks: Array<() => void>, onLockAcquired?: () => void) => {
    const txDb = {
      notifies,
      async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT id, user_id, parent_id, kind')) {
          const userId = String(params[0]);
          const rows = [...units.values()]
            .filter((u) => u.user_id === userId)
            .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at || a.id.localeCompare(b.id));
          if (options.yieldBeforeUnitWriteMs) {
            await new Promise((r) => setTimeout(r, options.yieldBeforeUnitWriteMs));
          }
          return rows as T[];
        }
        if (s.startsWith('SELECT id, parent_id FROM org_units')) {
          const userId = String(params[0]);
          return [...units.values()].filter((u) => u.user_id === userId).map((u) => ({ id: u.id, parent_id: u.parent_id })) as T[];
        }
        if (s.startsWith('SELECT user_id, target_type, target_key, unit_id, updated_at FROM org_unit_bindings')) {
          const userId = String(params[0]);
          return [...bindings.values()].filter((b) => b.user_id === userId) as T[];
        }
        if (s.startsWith('SELECT server_id, name, project_name, project_dir')) {
          const serverIds = new Set(params[0] as string[]);
          const names = new Set(params[1] as string[]);
          return sessions.filter((row) => serverIds.has(row.server_id) && names.has(row.name)) as T[];
        }
        return [];
      },
      async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT pg_advisory_xact_lock')) {
          const lockKey = String(params[0]);
          const prev = lockQueues.get(lockKey) ?? Promise.resolve();
          let release!: () => void;
          const gate = new Promise<void>((resolve) => { release = resolve; });
          lockQueues.set(lockKey, gate);
          await prev;
          onLockAcquired?.();
          releaseCallbacks.push(() => {
            release();
            if (lockQueues.get(lockKey) === gate) lockQueues.delete(lockKey);
          });
          return null;
        }
        if (s.includes('json_agg(u') && s.includes('json_agg(b')) {
          snapshotQueryCount += 1;
          const userId = String(params[0]);
          const st = states.get(userId);
          const uRows = [...units.values()]
            .filter((u) => u.user_id === userId)
            .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at || a.id.localeCompare(b.id));
          const bRows = [...bindings.values()]
            .filter((b) => b.user_id === userId)
            .sort((a, b) => a.target_type.localeCompare(b.target_type) || a.target_key.localeCompare(b.target_key));
          return {
            version: st?.version ?? 0,
            updated_at: st?.updated_at ?? 0,
            units: uRows,
            bindings: bRows,
          } as T;
        }
        if (s.startsWith('SELECT id FROM org_units WHERE user_id = $1 AND id = $2')) {
          const row = units.get(String(params[1]));
          return row && row.user_id === String(params[0]) ? ({ id: row.id } as T) : null;
        }
        if (s.startsWith('SELECT id, user_id, parent_id, kind')) {
          const row = units.get(String(params[0]));
          return row && row.user_id === String(params[1]) ? ({ ...row } as T) : null;
        }
        if (s.startsWith('SELECT project_name, project_dir FROM sessions')) {
          return (sessions.find((r) => r.server_id === params[0] && r.name === params[1]) ?? null) as T | null;
        }
        if (s.startsWith('SELECT project_name, canonical_project_key FROM sessions') || s.startsWith('SELECT project_name FROM sessions')) {
          const found = sessions.find((r) => r.server_id === params[0] && r.name === params[1]);
          return found
            ? ({ project_name: found.project_name, canonical_project_key: found.canonical_project_key ?? null } as T)
            : null;
        }
        if (s.startsWith('INSERT INTO org_unit_state')) {
          const userId = String(params[0]);
          const now = Number(params[1]);
          const prev = states.get(userId);
          const next: StateRow = prev
            ? { user_id: userId, version: prev.version + 1, updated_at: Math.max(now, prev.updated_at + 1) }
            : { user_id: userId, version: 1, updated_at: now };
          states.set(userId, next);
          return { version: next.version, updated_at: next.updated_at } as T;
        }
        if (s.startsWith('INSERT INTO org_units')) {
          const row: UnitRow = {
            id: String(params[0]),
            user_id: String(params[1]),
            parent_id: params[2] === null ? null : String(params[2]),
            kind: String(params[3]),
            name: String(params[4]),
            icon: params[5] === null ? null : String(params[5]),
            sort_order: Number(params[6]),
            head_server_id: params[7] === null ? null : String(params[7]),
            head_session_key: params[8] === null ? null : String(params[8]),
            identity_content: String(params[9]),
            identity_hash: String(params[10]),
            identity_revision: 1,
            created_at: Number(params[11]),
            updated_at: Number(params[11]),
          };
          units.set(row.id, row);
          return { ...row } as T;
        }
        if (s.startsWith('UPDATE org_units SET parent_id = $3')) {
          const id = String(params[0]);
          const userId = String(params[1]);
          const existing = units.get(id);
          if (!existing || existing.user_id !== userId) return null;
          const next: UnitRow = {
            ...existing,
            parent_id: params[2] === null ? null : String(params[2]),
            kind: String(params[3]),
            name: String(params[4]),
            icon: params[5] === null ? null : String(params[5]),
            sort_order: Number(params[6]),
            head_server_id: params[7] === null ? null : String(params[7]),
            head_session_key: params[8] === null ? null : String(params[8]),
            identity_content: String(params[9]),
            identity_hash: String(params[10]),
            identity_revision: Number(params[11]),
            updated_at: Number(params[12]),
          };
          units.set(id, next);
          return { ...next } as T;
        }
        if (s.startsWith('INSERT INTO org_unit_bindings')) {
          const row: BindingRow = {
            user_id: String(params[0]),
            target_type: String(params[1]),
            target_key: String(params[2]),
            unit_id: String(params[3]),
            updated_at: Number(params[4]),
          };
          bindings.set(bindingKey(row.user_id, row.target_type, row.target_key), row);
          return { ...row } as T;
        }
        return null;
      },
      async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('UPDATE sessions AS s SET canonical_project_key')) {
          const serverId = String(params[0]);
          const names = params[1] as string[];
          const keys = params[2] as Array<string | null>;
          let changes = 0;
          for (let i = 0; i < names.length; i += 1) {
            const target = sessions.find((r) => r.server_id === serverId && r.name === names[i]);
            if (target && (target.canonical_project_key ?? null) !== (keys[i] ?? null)) {
              target.canonical_project_key = keys[i] ?? null;
              changes += 1;
            }
          }
          return { changes };
        }
        if (s.startsWith('SELECT pg_notify')) {
          notifies.push({ channel: String(params[0]), payload: String(params[1]) });
          return { changes: 0 };
        }
        if (s.startsWith('INSERT INTO org_units')) {
          await txDb.queryOne(sql, params);
          return { changes: 1 };
        }
        if (s.startsWith('UPDATE org_units SET parent_id = $3, updated_at = $4')) {
          let changes = 0;
          for (const [id, row] of units) {
            if (row.user_id === params[0] && row.parent_id === params[1]) {
              units.set(id, { ...row, parent_id: params[2] as string | null, updated_at: Number(params[3]) });
              changes += 1;
            }
          }
          return { changes };
        }
        if (s.startsWith('DELETE FROM org_unit_bindings WHERE user_id = $1 AND target_type = $2')) {
          const key = bindingKey(String(params[0]), String(params[1]), String(params[2]));
          return { changes: bindings.delete(key) ? 1 : 0 };
        }
        if (s.startsWith('DELETE FROM org_unit_bindings WHERE user_id = $1 AND unit_id = ANY')) {
          const ids = new Set(params[1] as string[]);
          let changes = 0;
          for (const [k, row] of bindings) {
            if (row.user_id === params[0] && ids.has(row.unit_id)) {
              bindings.delete(k);
              changes += 1;
            }
          }
          return { changes };
        }
        if (s.startsWith('DELETE FROM org_unit_bindings WHERE user_id = $1 AND unit_id = $2')) {
          let changes = 0;
          for (const [k, row] of bindings) {
            if (row.user_id === params[0] && row.unit_id === params[1]) {
              bindings.delete(k);
              changes += 1;
            }
          }
          return { changes };
        }
        if (s.startsWith('DELETE FROM org_units WHERE user_id = $1 AND id = ANY')) {
          const ids = new Set(params[1] as string[]);
          let changes = 0;
          for (const id of ids) {
            const row = units.get(id);
            if (row && row.user_id === params[0]) {
              units.delete(id);
              changes += 1;
            }
          }
          return { changes };
        }
        if (s.startsWith('DELETE FROM org_units WHERE user_id = $1 AND id = $2')) {
          const row = units.get(String(params[1]));
          if (row && row.user_id === params[0]) {
            units.delete(String(params[1]));
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        return { changes: 0 };
      },
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        let snap = cloneState();
        const txReleases: Array<() => void> = [];
        const inner = makeTxDb(txReleases, () => { snap = cloneState(); });
        try {
          return await fn(inner as unknown as Database);
        } catch (err) {
          restoreState(snap);
          throw err;
        } finally {
          for (const rel of txReleases) rel();
        }
      },
    };
    return txDb;
  };

  const rootDb = makeTxDb([]);
  return Object.assign(rootDb, {
    getSnapshotQueryCount: () => snapshotQueryCount,
    resetSnapshotQueryCount: () => { snapshotQueryCount = 0; },
  });
}

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { req: { header: (k: string) => string | undefined }; set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    const userId = c.req.header('x-test-user') || 'user-a';
    c.set('userId', userId);
    c.set('role', 'user');
    await next();
  },
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: async (c: { get: (k: string) => string }) => ({
    ok: true,
    kind: 'owner',
    actorUserId: c.get('userId'),
  }),
  daemonScopeFailure: (c: { json: (v: unknown, s: number) => Response }) => c.json({ error: 'forbidden' }, 403),
}));

function makeApp(db: ReturnType<typeof createFakeOrgUnitDb>) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db as unknown as Database } as Env;
    await next();
  });
  app.route('/api/org-units', orgUnitsRoutes);
  return app;
}

describe('org-units migration, routes, notify & quick-collab subtree auth', () => {
  it('184_org_units.sql follows no-transaction + INVALID-index recovery + CONCURRENTLY rules', () => {
    const sqlPath = join(dirname(fileURLToPath(import.meta.url)), '../src/db/migrations/184_org_units.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql.startsWith('-- imcodes:no-transaction')).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS org_units');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS org_unit_state');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS org_unit_bindings');
    expect(sql).toContain('NOT i.indisvalid');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
    expect(sql).toContain('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS canonical_project_key TEXT');
  });

  it('supports CRUD, reparent/cascade delete, cycle rejection, atomic batch-init rollback, cross-user isolation, and PG NOTIFY', async () => {
    const db = createFakeOrgUnitDb();
    const app = makeApp(db);

    const createRes = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ kind: ORG_UNIT_KINDS.GROUP, name: 'Group A', identityContent: 'G_RULE' }),
    });
    expect(createRes.status).toBe(201);
    const groupA = (await createRes.json() as { unit: { id: string } }).unit;

    const childRes = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ parentId: groupA.id, kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sub A' }),
    });
    const subA = (await childRes.json() as { unit: { id: string } }).unit;

    const grandRes = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ parentId: subA.id, kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept A' }),
    });
    const deptA = (await grandRes.json() as { unit: { id: string } }).unit;

    // Cycle reparent rejected cleanly.
    const cycleRes = await app.request(`/api/org-units/${groupA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ parentId: deptA.id }),
    });
    expect(cycleRes.status).toBe(400);
    expect((await cycleRes.json() as { error: string }).error).toBe(ORG_UNIT_ERRORS.CYCLE);

    // Concurrent conflicting reparents from two INDEPENDENT roots with lock wait & read/write yield.
    const raceDb = createFakeOrgUnitDb([], { yieldBeforeUnitWriteMs: 20 });
    const raceApp = makeApp(raceDb);
    const rootA = ((await (await raceApp.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-r' },
      body: JSON.stringify({ kind: ORG_UNIT_KINDS.GROUP, name: 'Root A' }),
    })).json()) as { unit: { id: string } }).unit;
    const rootB = ((await (await raceApp.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-r' },
      body: JSON.stringify({ kind: ORG_UNIT_KINDS.GROUP, name: 'Root B' }),
    })).json()) as { unit: { id: string } }).unit;
    const [r1, r2] = await Promise.all([
      raceApp.request(`/api/org-units/${rootA.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-r' },
        body: JSON.stringify({ parentId: rootB.id }),
      }),
      raceApp.request(`/api/org-units/${rootB.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-r' },
        body: JSON.stringify({ parentId: rootA.id }),
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 400]);
    const failBody = await (r1.status === 400 ? r1 : r2).json() as { error: string };
    expect(failBody.error).toBe(ORG_UNIT_ERRORS.CYCLE);
    const raceSnap = await (await raceApp.request('/api/org-units', { headers: { 'x-test-user': 'user-r' } })).json() as {
      units: Array<{ id: string; parentId: string | null }>;
    };
    expect(raceSnap.units.filter((u) => u.parentId === null)).toHaveLength(1);

    // Single-statement MVCC snapshot read + empty v0 owner userId propagation.
    db.resetSnapshotQueryCount();
    const bList = await (await app.request('/api/org-units', { headers: { 'x-test-user': 'user-b' } })).json() as {
      userId?: string; version: number; units: unknown[];
    };
    expect(db.getSnapshotQueryCount()).toBe(1);
    expect(bList.userId).toBe('user-b');
    expect(bList.version).toBe(0);
    expect(bList.units).toHaveLength(0);
    expect(buildOrgUnitsPushMessage(bList as never).userId).toBe('user-b');

    // Cross-user isolation: user-b cannot update, delete, or bind user-a's units.
    expect((await app.request(`/api/org-units/${groupA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-b' },
      body: JSON.stringify({ name: 'Hijacked' }),
    })).status).toBe(404);
    expect((await app.request('/api/org-units/bindings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-b' },
      body: JSON.stringify({ targetType: 'session', targetKey: 'srv:s', unitId: groupA.id }),
    })).status).toBe(404);

    // Missing or blank unitId MUST NOT delete an existing binding or bump version; explicit null unbinds.
    const bindOk = await app.request('/api/org-units/bindings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ targetType: 'project', targetKey: 'keep-me', unitId: groupA.id }),
    });
    expect(bindOk.status).toBe(200);
    const versionAfterBind = ((await bindOk.json()) as { snapshot: { version: number } }).snapshot.version;
    for (const badBody of [
      { targetType: 'project', targetKey: 'keep-me' },
      { targetType: 'project', targetKey: 'keep-me', unitId: '' },
      { targetType: 'project', targetKey: 'keep-me', unitId: '   ' },
    ]) {
      const badRes = await app.request('/api/org-units/bindings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }
    const afterBadBinds = await (await app.request('/api/org-units', { headers: { 'x-test-user': 'user-a' } })).json() as {
      version: number; bindings: Array<{ targetKey: string; unitId: string }>;
    };
    expect(afterBadBinds.version).toBe(versionAfterBind);
    expect(afterBadBinds.bindings.find((b) => b.targetKey === 'keep-me')?.unitId).toBe(groupA.id);
    const unbindRes = await app.request('/api/org-units/bindings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ targetType: 'project', targetKey: 'keep-me', unitId: null }),
    });
    expect(unbindRes.status).toBe(200);
    expect(((await unbindRes.json()) as { snapshot: { version: number; bindings: unknown[] } }).snapshot.version)
      .toBeGreaterThan(versionAfterBind);

    // Atomic batch-init rollback: invalid depth 7 rolls back all nodes.
    const badBatch = await app.request('/api/org-units/batch-init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-b' },
      body: JSON.stringify({
        nodes: Array.from({ length: 7 }, (_, i) => ({
          refId: `n${i}`,
          parentRefId: i === 0 ? null : `n${i - 1}`,
          kind: ORG_UNIT_KINDS.DEPARTMENT,
          name: `Level ${i}`,
        })),
      }),
    });
    expect(badBatch.status).toBe(400);
    expect(((await (await app.request('/api/org-units', { headers: { 'x-test-user': 'user-b' } })).json()) as { units: unknown[] }).units).toHaveLength(0);

    // Reparent delete moves deptA under groupA without orphaning.
    const delRes = await app.request(`/api/org-units/${subA.id}?mode=reparent`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'user-a' },
    });
    expect(delRes.status).toBe(200);
    const afterDel = await delRes.json() as { snapshot: { version: number; updatedAt: number; units: Array<{ id: string; parentId: string | null }>; bindings: unknown[] } };
    expect(afterDel.snapshot.units.find((u) => u.id === deptA.id)?.parentId).toBe(groupA.id);

    // Verify PG NOTIFY payload and WS message formatting.
    const lastNotify = db.notifies.at(-1)!;
    expect(lastNotify.channel).toBe(ORG_UNIT_NOTIFY_CHANNEL);
    expect(parseOrgUnitNotifyPayload(lastNotify.payload)?.userId).toBe('user-a');
    expect(buildOrgUnitsPushMessage(afterDel.snapshot).type).toBe(ORG_UNIT_WS.PUSH);
    expect(buildOrgUnitsChangedMessage(afterDel.snapshot).type).toBe(ORG_UNIT_WS.CHANGED);
    expect(parseOrgUnitsPushSnapshot(buildOrgUnitsPushMessage(afterDel.snapshot))?.version).toBe(afterDel.snapshot.version);
  });

  it('authorizes Quick-Collab subtree heads for same unit & descendants only (fail-closed otherwise)', async () => {
    const db = createFakeOrgUnitDb([
      { server_id: 'srv1', name: 'deck_sub_head', project_name: 'p-sub', project_dir: '/repo/sub' },
      { server_id: 'srv1', name: 'deck_dept_main', project_name: 'p-dept', project_dir: '/repo/dept' },
      { server_id: 'srv1', name: 'deck_group_main', project_name: 'p-grp', project_dir: '/repo/grp' },
      { server_id: 'srv1', name: 'deck_sibling_main', project_name: 'p-sib', project_dir: '/repo/sib', canonical_project_key: '' },
      { server_id: 'srv1', name: 'deck_canon_only', project_name: 'p-unbound', project_dir: '/repo/c', canonical_project_key: 'github.com/org/sub-repo' },
      { server_id: 'srv1', name: 'deck_conflict_sib', project_name: 'p-conflict', project_dir: '/repo/x', canonical_project_key: 'github.com/org/sib-repo' },
      { server_id: 'srv2', name: 'deck_remote_canon', project_name: 'p-unbound', project_dir: '/r/c', canonical_project_key: 'github.com/org/sub-repo' },
      { server_id: 'srv2', name: 'deck_remote_conflict', project_name: 'p-conflict', project_dir: '/r/x', canonical_project_key: 'github.com/org/sib-repo' },
      { server_id: 'srv2', name: 'deck_remote_nongit', project_name: 'p-conflict', project_dir: '/r/n', canonical_project_key: '' },
      { server_id: 'srv2', name: 'deck_remote_unknown', project_name: 'p-conflict', project_dir: '/r/u', canonical_project_key: null },
    ]);
    const app = makeApp(db);

    const g = ((await (await app.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ kind: ORG_UNIT_KINDS.GROUP, name: 'Group' }),
    })).json()) as { unit: { id: string } }).unit;
    const sub = ((await (await app.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({
        parentId: g.id, kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sub',
        headServerId: 'srv1', headSessionKey: 'deck_sub_head',
      }),
    })).json()) as { unit: { id: string } }).unit;
    const dept = ((await (await app.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ parentId: sub.id, kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept' }),
    })).json()) as { unit: { id: string } }).unit;
    const sibling = ((await (await app.request('/api/org-units', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ parentId: g.id, kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sibling' }),
    })).json()) as { unit: { id: string } }).unit;

    for (const [k, u] of [
      ['srv1:deck_group_main', g.id],
      ['srv1:deck_dept_main', dept.id],
      ['srv1:deck_sibling_main', sibling.id],
    ] as const) {
      await app.request('/api/org-units/bindings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
        body: JSON.stringify({ targetType: 'session', targetKey: k, unitId: u }),
      });
    }

    const dbTyped = db as unknown as Database;
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_dept_main',
    })).toBe(true);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_sibling_main',
    })).toBe(false);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_group_main',
    })).toBe(false);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-b', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_dept_main',
    })).toBe(false);

    const filtered = await filterDefaultMcpCandidates(dbTyped, {
      userId: 'user-a',
      hostServerId: 'srv1',
      hostSessionKey: 'deck_sub_head',
      candidates: {
        currentSubs: [],
        sameServer: [
          { serverId: 'srv1', sessionKey: 'deck_dept_main', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Dept' },
          { serverId: 'srv1', sessionKey: 'deck_sibling_main', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Sib' },
          { serverId: 'srv1', sessionKey: 'deck_group_main', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Grp' },
        ],
        remoteServers: [],
      } as never,
    });
    expect(filtered.sameServer.map((s) => s.sessionKey)).toEqual(['deck_dept_main']);

    // Canonical vs project-name precedence MUST match across both /mcp/list and /mcp/add.
    await app.request('/api/org-units/bindings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ targetType: 'project', targetKey: 'github.com/org/sub-repo', unitId: dept.id }),
    });
    await app.request('/api/org-units/bindings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ targetType: 'project', targetKey: 'github.com/org/sib-repo', unitId: sibling.id }),
    });
    await app.request('/api/org-units/bindings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({ targetType: 'project', targetKey: 'p-conflict', unitId: dept.id }),
    });
    const canonicalMap: Record<string, string | null> = {
      'srv1:deck_canon_only': 'github.com/org/sub-repo',
      'srv1:deck_conflict_sib': 'github.com/org/sib-repo',
    };
    const resolveCanonicalProjectKey = (sid: string, sname: string) => canonicalMap[`${sid}:${sname}`] ?? null;
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_canon_only',
      resolveCanonicalProjectKey,
    })).toBe(true);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv1', targetSessionKey: 'deck_conflict_sib',
      resolveCanonicalProjectKey,
    })).toBe(false);
    // Conflict where name points to descendant (p-conflict -> dept) but canonical points to sibling fails closed.
    const conflictFiltered = await filterDefaultMcpCandidates(dbTyped, {
      userId: 'user-a',
      hostServerId: 'srv1',
      hostSessionKey: 'deck_sub_head',
      resolveCanonicalProjectKey,
      candidates: {
        currentSubs: [],
        sameServer: [
          { serverId: 'srv1', sessionKey: 'deck_canon_only', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Canon' },
          { serverId: 'srv1', sessionKey: 'deck_conflict_sib', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Conflict' },
        ],
        remoteServers: [],
      } as never,
    });
    expect(conflictFiltered.sameServer.map((s) => s.sessionKey)).toEqual(['deck_canon_only']);

    // Cross-Pod default path (NO injected canonicalMap, NO local WsBridge for srv2):
    // uses persisted sessions.canonical_project_key with 3-state semantics.
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_canon',
    })).toBe(true);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_conflict',
    })).toBe(false);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_nongit',
    })).toBe(true);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_unknown',
    })).toBe(false);

    const crossPodFiltered = await filterDefaultMcpCandidates(dbTyped, {
      userId: 'user-a',
      hostServerId: 'srv1',
      hostSessionKey: 'deck_sub_head',
      candidates: {
        currentSubs: [],
        sameServer: [],
        remoteServers: [{
          serverId: 'srv2',
          sessions: [
            { serverId: 'srv2', sessionKey: 'deck_remote_canon', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Canon' },
            { serverId: 'srv2', sessionKey: 'deck_remote_conflict', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Conflict' },
            { serverId: 'srv2', sessionKey: 'deck_remote_nongit', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'NonGit' },
            { serverId: 'srv2', sessionKey: 'deck_remote_unknown', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Unknown' },
          ],
        }],
      } as never,
    });
    expect(crossPodFiltered.remoteServers[0]?.sessions.map((s) => s.sessionKey))
      .toEqual(['deck_remote_canon', 'deck_remote_nongit']);

    // Production write path regression: K -> omitted (SQL NULL), K -> '' (known none),
    // and rapid overlapping K -> '' -> omitted serialized so late writes cannot revert.
    const queue = new SessionCanonicalKeySyncQueue();
    const slowDb = {
      async execute(sql: string, params: unknown[] = []) {
        await new Promise((r) => setTimeout(r, 15));
        return db.execute(sql, params);
      },
    };
    const p1 = queue.enqueue(slowDb, 'srv2', [{
      name: 'deck_remote_conflict',
      canonicalProjectKey: resolveSessionListCanonicalKeyForPersist(
        { contextNamespace: { projectId: 'github.com/org/sub-repo' } },
        'github.com/org/sub-repo',
      ),
    }]);
    // Immediately supersede with omitted contextNamespace -> SQL NULL (must invalidate K!).
    const p2 = queue.enqueue(slowDb, 'srv2', [{
      name: 'deck_remote_conflict',
      canonicalProjectKey: resolveSessionListCanonicalKeyForPersist({}, ''),
    }]);
    await Promise.all([p1, p2]);
    // With canonical_project_key invalidated to NULL and canonical bindings present,
    // both /mcp/add and /mcp/list MUST fail closed instead of keeping stale K.
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_conflict',
    })).toBe(false);
    const afterOmitList = await filterDefaultMcpCandidates(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      candidates: {
        currentSubs: [], sameServer: [],
        remoteServers: [{
          serverId: 'srv2',
          sessions: [{ serverId: 'srv2', sessionKey: 'deck_remote_conflict', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Conflict' }],
        }],
      } as never,
    });
    expect(afterOmitList.remoteServers).toHaveLength(0);

    // Explicit empty contextNamespace -> '' (known none) allows fallback to project_name (p-conflict -> dept).
    await queue.enqueue(slowDb, 'srv2', [{
      name: 'deck_remote_conflict',
      canonicalProjectKey: resolveSessionListCanonicalKeyForPersist({ contextNamespace: {} }, ''),
    }]);
    expect(await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      targetServerId: 'srv2', targetSessionKey: 'deck_remote_conflict',
    })).toBe(true);
    const afterEmptyList = await filterDefaultMcpCandidates(dbTyped, {
      userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
      candidates: {
        currentSubs: [], sameServer: [],
        remoteServers: [{
          serverId: 'srv2',
          sessions: [{ serverId: 'srv2', sessionKey: 'deck_remote_conflict', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Conflict' }],
        }],
      } as never,
    });
    expect(afterEmptyList.remoteServers[0]?.sessions.map((s) => s.sessionKey)).toEqual(['deck_remote_conflict']);

    // ABA race regression: committed A -> in-flight B (descendant) -> latest A.
    // Must NEVER drop final A for any of A = NULL, A = '', or A = sibling canonical key.
    for (const [label, aValue, expectedAllowed] of [
      ['null', null, false],
      ['empty', '', true],
      ['sibling', 'github.com/org/sib-repo', false],
    ] as const) {
      const abaQueue = new SessionCanonicalKeySyncQueue();
      const writes: Array<string | null> = [];
      const abaDb = {
        async execute(sql: string, params: unknown[] = []) {
          const keys = params[2] as Array<string | null>;
          writes.push(keys[0] ?? null);
          await new Promise((r) => setTimeout(r, 5));
          return db.execute(sql, params);
        },
      };
      // Commit A first.
      await abaQueue.enqueue(abaDb, 'srv2', [{ name: 'deck_remote_conflict', canonicalProjectKey: aValue }]);
      // Concurrently enqueue B (descendant) then A again while B is in-flight.
      const pb = abaQueue.enqueue(abaDb, 'srv2', [{ name: 'deck_remote_conflict', canonicalProjectKey: 'github.com/org/sub-repo' }]);
      const pa = abaQueue.enqueue(abaDb, 'srv2', [{ name: 'deck_remote_conflict', canonicalProjectKey: aValue }]);
      await Promise.all([pb, pa]);
      expect(writes, `ABA(${label}) write sequence`).toEqual([aValue, 'github.com/org/sub-repo', aValue]);
      expect(
        await isAuthorizedOrgUnitHeadMainTarget(dbTyped, {
          userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
          targetServerId: 'srv2', targetSessionKey: 'deck_remote_conflict',
        }),
        `ABA(${label}) /mcp/add`,
      ).toBe(expectedAllowed);
      const abaList = await filterDefaultMcpCandidates(dbTyped, {
        userId: 'user-a', hostServerId: 'srv1', hostSessionKey: 'deck_sub_head',
        candidates: {
          currentSubs: [], sameServer: [],
          remoteServers: [{
            serverId: 'srv2',
            sessions: [{ serverId: 'srv2', sessionKey: 'deck_remote_conflict', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, label: 'Conflict' }],
          }],
        } as never,
      });
      expect(
        abaList.remoteServers.flatMap((s) => s.sessions.map((x) => x.sessionKey)),
        `ABA(${label}) /mcp/list`,
      ).toEqual(expectedAllowed ? ['deck_remote_conflict'] : []);
    }
  });

  it('POST /api/org-units handles idempotencyKey deterministically, rejects mismatched payload with 409, and isolates users', async () => {
    const db = createFakeOrgUnitDb();
    const app = makeApp(db);

    const first = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Sales',
        idempotencyKey: 'sales-init-1',
      }),
    });
    expect(first.status).toBe(201);
    const firstJson = await first.json() as { unit: { id: string }; snapshot: { units: unknown[] }; idempotentReused?: boolean };
    expect(firstJson.unit.id).toMatch(/^ou_idem_[0-9a-f]{24}$/);
    expect(firstJson.idempotentReused).toBeUndefined();
    expect(firstJson.snapshot.units).toHaveLength(1);
    const notifiesAfterFirst = db.notifies.length;

    const retry = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Sales',
        idempotencyKey: '  sales-init-1  ',
      }),
    });
    expect(retry.status).toBe(200);
    const retryJson = await retry.json() as { unit: { id: string }; snapshot: { units: unknown[] }; idempotentReused?: boolean };
    expect(retryJson.unit.id).toBe(firstJson.unit.id);
    expect(retryJson.idempotentReused).toBe(true);
    expect(retryJson.snapshot.units).toHaveLength(1);
    expect(db.notifies.length).toBe(notifiesAfterFirst);

    // Same key, different name -> 409 conflict without mutating or duplicating.
    const conflictName = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Marketing',
        idempotencyKey: 'sales-init-1',
      }),
    });
    expect(conflictName.status).toBe(409);
    expect(await conflictName.json()).toEqual({ error: ORG_UNIT_ERRORS.IDEMPOTENCY_CONFLICT });

    // Same key, different kind -> 409.
    const conflictKind = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-a' },
      body: JSON.stringify({
        kind: ORG_UNIT_KINDS.TEAM,
        name: 'Sales',
        idempotencyKey: 'sales-init-1',
      }),
    });
    expect(conflictKind.status).toBe(409);

    // Different user using the exact same idempotencyKey creates its own distinct unit.
    const otherUser = await app.request('/api/org-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'user-b' },
      body: JSON.stringify({
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Sales',
        idempotencyKey: 'sales-init-1',
      }),
    });
    expect(otherUser.status).toBe(201);
    const otherJson = await otherUser.json() as { unit: { id: string } };
    expect(otherJson.unit.id).toMatch(/^ou_idem_[0-9a-f]{24}$/);
    expect(otherJson.unit.id).not.toBe(firstJson.unit.id);
  });
});
