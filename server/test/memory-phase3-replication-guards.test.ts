import { activeUserAnswer } from './helpers/user-status.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sha256Hex } from '../src/security/crypto.js';
import { serverRoutes } from '../src/routes/server.js';
import {
  RECENT_SUMMARY_SERVER_MAX_CHARS,
  RECENT_SUMMARY_TRUNCATION_MARKER,
} from '../../shared/memory-summary-policy.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';

const storeProjectionEmbeddingMock = vi.hoisted(() => vi.fn());

vi.mock('../src/util/embedding.js', () => ({
  generateEmbedding: vi.fn(async () => null),
  storeProjectionEmbedding: storeProjectionEmbeddingMock,
  embeddingToSql: (embedding: Float32Array) => `[${Array.from(embedding).join(',')}]`,
}));

interface Row {
  id: string;
  server_id: string;
  scope: string;
  enterprise_id: string | null;
  workspace_id: string | null;
  user_id: string | null;
  project_id: string;
  projection_class: string;
  summary: string;
  content_json: string;
  content_hash: string;
  origin: string;
  status: string;
  created_at: number;
  updated_at: number;
}

function makeDb() {
  const rows = new Map<string, Row>();
  const tokenHashA = sha256Hex('token-a');
  const tokenHashB = sha256Hex('token-b');
  const tokenHashOther = sha256Hex('token-other');

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as never;
      const n = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (n.includes('from servers where id = $1 and token_hash = $2')) {
        if (params[0] === 'srv-a' && params[1] === tokenHashA) {
          return { id: 'srv-a', team_id: null, user_id: 'user-1', node_role: 'full', revoked_at: null, owner_status: 'active' } as T;
        }
        if (params[0] === 'srv-b' && params[1] === tokenHashB) {
          return { id: 'srv-b', team_id: null, user_id: 'user-1', node_role: 'full', revoked_at: null, owner_status: 'active' } as T;
        }
        if (params[0] === 'srv-other' && params[1] === tokenHashOther) {
          return { id: 'srv-other', team_id: null, user_id: 'user-2', node_role: 'full', revoked_at: null, owner_status: 'active' } as T;
        }
        return null;
      }
      if (n.includes('select server_id, scope, enterprise_id, workspace_id, user_id, project_id, status, updated_at from shared_context_projections where id = $1')) {
        const row = rows.get(String(params[0]));
        if (!row) return null;
        return {
          server_id: row.server_id,
          scope: row.scope,
          enterprise_id: row.enterprise_id,
          workspace_id: row.workspace_id,
          user_id: row.user_id,
          project_id: row.project_id,
          status: row.status,
          updated_at: row.updated_at,
        } as T;
      }
      return null;
    },
    query: async <T = unknown>() => [] as T[],
    execute: async (sql: string, params: unknown[] = []) => {
      const n = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (n.startsWith('insert into shared_context_projections')) {
        // Assert SQL carries monotonic updated_at guard, omits server_id from the
        // personal branch (allowing re-bound daemons of the same user), and keeps
        // server_id = excluded.server_id in the non-personal branch.
        expect(n).toContain('excluded.updated_at >= shared_context_projections.updated_at');
        const personalBranchMatch = n.match(/\(excluded\.scope = 'personal'([^)]*)\)/);
        const nonPersonalBranchMatch = n.match(/\(excluded\.scope <> 'personal'([^)]*)\)/);
        expect(personalBranchMatch).not.toBeNull();
        expect(nonPersonalBranchMatch).not.toBeNull();
        expect(personalBranchMatch![1]).toContain('shared_context_projections.user_id = excluded.user_id');
        expect(personalBranchMatch![1]).not.toContain('shared_context_projections.server_id = excluded.server_id');
        expect(nonPersonalBranchMatch![1]).toContain('shared_context_projections.server_id = excluded.server_id');
        const incoming: Row = {
          id: String(params[0]),
          server_id: String(params[1]),
          scope: String(params[2]),
          enterprise_id: params[3] == null ? null : String(params[3]),
          workspace_id: params[4] == null ? null : String(params[4]),
          user_id: params[5] == null ? null : String(params[5]),
          project_id: String(params[6]),
          projection_class: String(params[7]),
          summary: String(params[9]),
          content_json: String(params[10]),
          content_hash: String(params[11]),
          origin: String(params[12]),
          status: 'active',
          created_at: Number(params[13]),
          updated_at: Number(params[14]),
        };
        const existing = rows.get(incoming.id);
        if (!existing) {
          rows.set(incoming.id, incoming);
          return { changes: 1 };
        }
        const canUpdate = existing.status === 'active'
          && incoming.updated_at >= existing.updated_at
          && (incoming.scope === 'personal'
            ? existing.scope === 'personal'
              && existing.user_id === incoming.user_id
            : existing.scope === incoming.scope
              && existing.server_id === incoming.server_id
              && existing.user_id === incoming.user_id
              && existing.enterprise_id === incoming.enterprise_id
              && existing.workspace_id === incoming.workspace_id
              && existing.project_id === incoming.project_id);
        if (!canUpdate) return { changes: 0 };
        rows.set(incoming.id, {
          ...existing,
          summary: incoming.summary,
          content_json: incoming.content_json,
          content_hash: incoming.content_hash,
          updated_at: incoming.updated_at,
        });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
  };
  return { db, rows };
}

function makeApp(db: Database) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-long-enough-1234',
    } as Env['Bindings'];
    await next();
  });
  app.route('/api/server', serverRoutes);
  return app;
}

describe('memory phase 3 server replication guards', () => {
  beforeEach(() => {
    storeProjectionEmbeddingMock.mockReset();
    storeProjectionEmbeddingMock.mockResolvedValue(undefined);
  });

  it('preserves newer revision on out-of-order stale write (same server and re-bound same-user server) without overwriting embedding', async () => {
    const { db, rows } = makeDb();
    const app = makeApp(db);

    const revB = await app.request('/api/server/srv-a/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'proj-bucket-1',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-2'],
          summary: 'newer rev B',
          content: { rev: 'B' },
          createdAt: 100,
          updatedAt: 200,
        }],
      }),
    });
    expect(revB.status).toBe(200);
    expect(rows.get('proj-bucket-1')?.summary).toBe('newer rev B');

    await new Promise((r) => setTimeout(r, 15));
    storeProjectionEmbeddingMock.mockClear();

    const revA = await app.request('/api/server/srv-a/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'proj-bucket-1',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-1'],
          summary: 'stale rev A',
          content: { rev: 'A' },
          createdAt: 100,
          updatedAt: 150,
        }],
      }),
    });
    expect(revA.status).toBe(200);
    const body = await revA.json() as { ok: boolean; acceptedIds: string[]; projectionCount: number };
    expect(body.ok).toBe(true);
    expect(body.acceptedIds).toContain('proj-bucket-1');
    expect(body.projectionCount).toBe(1);
    expect(rows.get('proj-bucket-1')?.summary).toBe('newer rev B');
    expect(rows.get('proj-bucket-1')?.updated_at).toBe(200);

    // Same-user re-bound daemon sending an older updatedAt is also acknowledged as accepted_stale
    // without overwriting the newer revision or embedding.
    const staleRebound = await app.request('/api/server/srv-b/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'proj-bucket-1',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-0'],
          summary: 'stale rebound rev',
          content: { rev: '0' },
          createdAt: 100,
          updatedAt: 180,
        }],
      }),
    });
    expect(staleRebound.status).toBe(200);
    const staleReboundBody = await staleRebound.json() as { ok: boolean; acceptedIds: string[]; projectionCount: number };
    expect(staleReboundBody.ok).toBe(true);
    expect(staleReboundBody.acceptedIds).toContain('proj-bucket-1');
    expect(staleReboundBody.projectionCount).toBe(1);
    expect(rows.get('proj-bucket-1')?.summary).toBe('newer rev B');
    expect(rows.get('proj-bucket-1')?.updated_at).toBe(200);

    await new Promise((r) => setTimeout(r, 15));
    expect(storeProjectionEmbeddingMock).not.toHaveBeenCalled();
  });

  it('allows a re-bound daemon of the same user to update a personal projection with newer/equal updatedAt while blocking cross-user overwrite', async () => {
    const { db, rows } = makeDb();
    const app = makeApp(db);

    const fromA = await app.request('/api/server/srv-a/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'rebound-personal-id',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-a'],
          summary: 'from daemon A',
          content: { daemon: 'A' },
          createdAt: 100,
          updatedAt: 100,
        }],
      }),
    });
    expect(fromA.status).toBe(200);

    // Cross-user overwrite with higher updatedAt MUST be rejected and preserve user-1's row.
    const fromOther = await app.request('/api/server/srv-other/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-2' },
        projections: [{
          id: 'rebound-personal-id',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-2' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-other'],
          summary: 'from user 2',
          content: { daemon: 'other' },
          createdAt: 100,
          updatedAt: 999,
        }],
      }),
    });
    expect(fromOther.status).toBe(200);
    const bodyOther = await fromOther.json() as { acceptedIds: string[]; projectionCount: number };
    expect(bodyOther.acceptedIds).not.toContain('rebound-personal-id');
    expect(bodyOther.projectionCount).toBe(0);
    expect(rows.get('rebound-personal-id')?.user_id).toBe('user-1');
    expect(rows.get('rebound-personal-id')?.summary).toBe('from daemon A');

    // Same-user re-bound daemon with newer updatedAt MUST succeed (keeping original server_id column untouched).
    const fromB = await app.request('/api/server/srv-b/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'rebound-personal-id',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-b'],
          summary: 'from daemon B',
          content: { daemon: 'B' },
          createdAt: 100,
          updatedAt: 200,
        }],
      }),
    });
    expect(fromB.status).toBe(200);
    const bodyB = await fromB.json() as { acceptedIds: string[]; projectionCount: number };
    expect(bodyB.acceptedIds).toContain('rebound-personal-id');
    expect(bodyB.projectionCount).toBe(1);
    expect(rows.get('rebound-personal-id')?.user_id).toBe('user-1');
    expect(rows.get('rebound-personal-id')?.server_id).toBe('srv-a');
    expect(rows.get('rebound-personal-id')?.summary).toBe('from daemon B');
    expect(rows.get('rebound-personal-id')?.updated_at).toBe(200);
  });

  it('truncates oversized recent_summary payloads at 8,000 chars on the server', async () => {
    const { db, rows } = makeDb();
    const app = makeApp(db);

    const oversized = `HEAD-${'X'.repeat(12_000)}-TAIL`;
    const res = await app.request('/api/server/srv-a/shared-context/processed', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
        projections: [{
          id: 'proj-oversized',
          namespace: { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-big'],
          summary: oversized,
          content: {},
          createdAt: 100,
          updatedAt: 100,
        }],
      }),
    });
    expect(res.status).toBe(200);
    const stored = rows.get('proj-oversized')?.summary ?? '';
    expect(stored.length).toBeLessThanOrEqual(RECENT_SUMMARY_SERVER_MAX_CHARS);
    expect(stored.startsWith('HEAD-')).toBe(true);
    expect(stored.includes(RECENT_SUMMARY_TRUNCATION_MARKER)).toBe(true);
    expect(stored.endsWith('-TAIL')).toBe(true);
  });
});
