import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { buildApp } from '../src/index.js';
import { enforceDaemonTokenRoute } from '../src/security/daemon-token-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { storeProjectionEmbedding } from '../src/util/embedding.js';
import { memoryPruningCron } from '../src/cron/memory-pruning.js';
import { searchSemanticMemoryView } from '../src/util/semantic-memory-view.js';
import { sharedContextRoutes } from '../src/routes/shared-context.js';
import { serverRoutes } from '../src/routes/server.js';
import { memoryRoutes } from '../src/routes/memory.js';
import { sha256Hex } from '../src/security/crypto.js';
import { __setEmbeddingPoolForTests, type EmbeddingPool } from '../src/util/embedding-pool.js';
import { EMBEDDING_DIM } from '../../shared/embedding-config.js';
import { activeUserAnswer } from './helpers/user-status.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';

vi.mock('../src/security/authorization.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/authorization.js')>();
  return {
    ...actual,
    requireAuth: () => async (c: { set: (k: string, v: string) => void; req: { header: (n: string) => string | undefined } }, next: () => Promise<void>) => {
      c.set('userId', c.req.header('x-test-user') ?? 'user-1');
      c.set('role', c.req.header('x-test-role') ?? 'owner');
      await next();
    },
    resolveAuthOutcome: async (c: Parameters<typeof actual.resolveAuthOutcome>[0]) => {
      const testUser = c.req.header('x-test-user');
      if (!c.req.header('authorization') && testUser) {
        return {
          auth: { userId: testUser, role: 'user', scope: 'full' },
        } as Awaited<ReturnType<typeof actual.resolveAuthOutcome>>;
      }
      return actual.resolveAuthOutcome(c);
    },
    resolveServerRole: async () => 'owner',
    resolveServerMemberAccessOrShareDeny: async () => ({ allowed: true, role: 'owner', ownerUserId: 'user-1' }),
  };
});

afterEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
  __setEmbeddingPoolForTests(null);
  vi.restoreAllMocks();
});

function makeStubPlugin(overrides: Partial<EnterpriseServerPlugin> = {}): EnterpriseServerPlugin {
  return {
    name: 'stub-ee',
    schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
    registerRoutes: vi.fn(),
    ...overrides,
  };
}

describe('Phase 1 server contracts, repository hierarchy, retirement & plugin hooks', () => {
  it('enforces supersede invariants (anti-self, namespace match, active replacement) and delete tombstone cleanup in /memory/:id/retire', async () => {
    type Row = {
      id: string;
      server_id: string;
      scope: string;
      enterprise_id: string | null;
      workspace_id: string | null;
      user_id: string | null;
      project_id: string;
      status: string | null;
      origin: string | null;
      superseded_by_id?: string | null;
      retired_by_user_id?: string | null;
      retired_at?: number | null;
      summary?: string;
    };
    const projections = new Map<string, Row>([
      ['p1', { id: 'p1', server_id: 'srv-1', scope: 'project_shared', enterprise_id: 'ent-1', workspace_id: 'ws-1', user_id: 'user-1', project_id: 'repo-a', status: 'active', origin: 'chat_compacted', summary: 'old fact' }],
      ['p2', { id: 'p2', server_id: 'srv-1', scope: 'project_shared', enterprise_id: 'ent-1', workspace_id: 'ws-1', user_id: 'user-1', project_id: 'repo-a', status: 'active', origin: 'chat_compacted', summary: 'new fact' }],
      ['p-other-ns', { id: 'p-other-ns', server_id: 'srv-1', scope: 'project_shared', enterprise_id: 'ent-1', workspace_id: 'ws-2', user_id: 'user-1', project_id: 'repo-a', status: 'active', origin: 'chat_compacted', summary: 'wrong ws' }],
    ]);
    const deletedRecords: string[] = [];
    const deletedEmbeddings: string[] = [];
    let observedOrderByLock = false;

    const db: Database = {
      queryOne: async <T>(sql: string, params: unknown[] = []) => {
        const active = activeUserAnswer(sql);
        if (active) return active as T;
        if (sql.includes('FROM team_members')) return { role: 'owner' } as T;
        if (sql.includes('FROM shared_project_enrollments')) {
          return (params[0] === 'ent-1' && params[1] === 'repo-a'
            ? { id: 'enr-1', enterprise_id: 'ent-1', workspace_id: 'ws-1', scope: 'project_shared', status: 'active' }
            : null) as T;
        }
        return null as T;
      },
      query: async <T>(sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM shared_context_projections') && sql.includes('FOR UPDATE')) {
          if (sql.includes('ORDER BY id ASC')) observedOrderByLock = true;
          const ids = (params[0] as string[]) ?? [];
          return ids
            .map((id) => projections.get(id))
            .filter((r): r is Row => Boolean(r))
            .sort((a, b) => a.id.localeCompare(b.id)) as T[];
        }
        return [] as T[];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith('DELETE FROM shared_context_records')) {
          deletedRecords.push(String(params[0]));
          return { changes: 1 };
        }
        if (sql.startsWith('DELETE FROM shared_context_embeddings')) {
          deletedEmbeddings.push(String(params[0]));
          return { changes: 1 };
        }
        if (sql.startsWith('UPDATE shared_context_projections') && sql.includes("status = 'deleted'")) {
          const row = projections.get(String(params[3]));
          if (row) {
            row.status = 'deleted';
            row.summary = '';
            row.retired_by_user_id = String(params[0]);
            row.retired_at = Number(params[2]);
          }
          return { changes: row ? 1 : 0 };
        }
        if (sql.includes('UPDATE shared_context_projections')) {
          const row = projections.get(String(params[4]));
          if (row) {
            row.status = 'archived';
            row.superseded_by_id = params[0] as string | null;
            row.retired_by_user_id = String(params[1]);
            row.retired_at = Number(params[3]);
          }
          return { changes: row ? 1 : 0 };
        }
        return { changes: 0 };
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
      exec: async () => {},
      close: async () => {},
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db } as unknown as Env;
      await next();
    });
    app.route('/api/shared-context', sharedContextRoutes);

    // 1. Self-supersede rejected
    const selfRes = await app.request('/api/shared-context/memory/p1/retire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: 'p1' }),
    });
    expect(selfRes.status).toBe(400);
    expect(await selfRes.json()).toEqual({ error: 'cannot_supersede_self' });

    // 2. Cross-workspace supersede rejected
    const mismatchRes = await app.request('/api/shared-context/memory/p1/retire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: 'p-other-ns' }),
    });
    expect(mismatchRes.status).toBe(409);
    expect(await mismatchRes.json()).toEqual({ error: 'replacement_namespace_mismatch' });

    // 3. Valid supersede in same namespace transitions old projection to 'archived' with ORDER BY id ASC lock and wipes child records/embeddings
    const okRes = await app.request('/api/shared-context/memory/p1/retire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: 'p2', reason: 'outdated' }),
    });
    expect(okRes.status).toBe(200);
    expect(observedOrderByLock).toBe(true);
    expect(projections.get('p1')?.status).toBe('archived');
    expect(projections.get('p1')?.superseded_by_id).toBe('p2');
    expect(deletedRecords).toContain('p1');
    expect(deletedEmbeddings).toContain('p1');

    // 4. Delete writes lightweight tombstone and deletes records & embeddings
    const delRes = await app.request('/api/shared-context/memory/p2/retire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', reason: 'removed' }),
    });
    expect(delRes.status).toBe(200);
    expect(projections.get('p2')?.status).toBe('deleted');
    expect(projections.get('p2')?.summary).toBe('');
    expect(deletedRecords).toContain('p2');
  });

  it('prevents storeProjectionEmbedding from writing after projection retirement/update and excludes non-active rows in backfill', async () => {
    const mockPool: EmbeddingPool = {
      isAvailable: () => true,
      embed: async () => new Float32Array(EMBEDDING_DIM),
      terminate: async () => {},
    } as unknown as EmbeddingPool;
    __setEmbeddingPoolForTests(mockPool);

    let currentStatus = 'deleted';
    let currentSummary = 'secret less text';
    const writes: string[] = [];
    const queries: string[] = [];

    const db = {
      queryOne: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes('FOR UPDATE')) {
          return { status: currentStatus, summary: currentSummary } as T;
        }
        return null as T;
      },
      query: async <T>(sql: string) => {
        queries.push(sql);
        return [] as T[];
      },
      execute: async (sql: string) => {
        writes.push(sql);
        return { changes: 1 };
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    // Retired row: must abort inside FOR UPDATE without writing embedding
    await storeProjectionEmbedding(db, 'proj-retired', 'secret less text');
    expect(writes).toHaveLength(0);

    // Changed summary while embedding was in-flight: must abort without writing stale embedding
    currentStatus = 'active';
    currentSummary = 'newer updated summary';
    await storeProjectionEmbedding(db, 'proj-stale', 'older summary');
    expect(writes).toHaveLength(0);

    // Matching active row: writes embedding cleanly
    currentSummary = 'matching active summary';
    await storeProjectionEmbedding(db, 'proj-active', 'matching active summary');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('INSERT INTO shared_context_embeddings');
  });

  it('returns retiredIds and refuses resurrecting retired rows in /shared-context/processed, and prunes tombstones in cron tx', async () => {
    const tokenHash = sha256Hex('tok-1');
    const retiredSqlOps: string[] = [];

    const db = {
      queryOne: async <T>(sql: string, params: unknown[] = []) => {
        const active = activeUserAnswer(sql);
        if (active) return active as T;
        if (sql.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
          if (params[0] === 'srv-1' && params[1] === tokenHash) {
            return { id: 'srv-1', team_id: 'ent-1', user_id: 'user-1', node_role: 'full', revoked_at: null, owner_status: 'active' } as T;
          }
          return null as T;
        }
        if (sql.includes('SELECT server_id, scope, enterprise_id')) {
          return { server_id: 'srv-1', scope: 'personal', enterprise_id: null, workspace_id: null, user_id: 'user-1', status: 'deleted' } as T;
        }
        return null as T;
      },
      query: async <T>(sql: string) => {
        if (sql.includes("status IN ('archived', 'superseded')")) {
          return [
            { id: 'old-archived', status: 'archived' },
            { id: 'old-deleted', status: 'deleted' },
          ] as T[];
        }
        return [] as T[];
      },
      execute: async (sql: string) => {
        retiredSqlOps.push(sql);
        // Simulate ON CONFLICT returning 0 changes because row is status='deleted'
        if (sql.includes('INSERT INTO shared_context_projections')) return { changes: 0 };
        return { changes: 1 };
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db } as unknown as Env;
      await next();
    });
    app.route('/api/server', serverRoutes);

    const res = await app.request('/api/server/srv-1/shared-context/processed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-1' },
      body: JSON.stringify({
        namespace: { scope: 'personal', userId: 'user-1', projectId: 'repo-1' },
        projections: [{
          id: 'proj-retired-1',
          namespace: { scope: 'personal', userId: 'user-1', projectId: 'repo-1' },
          class: 'recent_summary',
          origin: 'chat_compacted',
          sourceEventIds: ['evt-1'],
          summary: 'Attempted resurrection summary',
          content: { trigger: 'manual' },
          createdAt: 100,
          updatedAt: 200,
        }],
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      projectionCount: 0,
      retiredIds: ['proj-retired-1'],
    });
    expect(retiredSqlOps.some((sql) => sql.includes('INSERT INTO shared_context_records'))).toBe(false);

    // Pruning cron transactional path converts expired archived/superseded -> permanent deleted tombstone without physical row delete
    await memoryPruningCron({ DB: db } as unknown as Env);
    expect(retiredSqlOps.some((sql) => sql.includes('DELETE FROM shared_context_records'))).toBe(true);
    expect(retiredSqlOps.some((sql) => sql.includes('DELETE FROM shared_context_embeddings'))).toBe(true);
    expect(retiredSqlOps.some((sql) => sql.includes("SET status = 'deleted'"))).toBe(true);
    expect(retiredSqlOps.some((sql) => sql.includes('DELETE FROM shared_context_projections'))).toBe(false);
  });

  it('enforces fail-closed plugin ACL on projection-owner and semantic-memory-view', async () => {
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveAuthorizedSharedMemoryScopes: async (_db, ctx) => ({
        enterpriseIds: ['ent-1'],
        allowedTeamIds: ctx.actorUserId === 'user-allowed' ? ['ws-1'] : [],
        allowedScopes: ['project_shared'],
        canAccessProjection: (row) => row.workspaceId === 'ws-1' && ctx.actorUserId === 'user-allowed',
      }),
    }));

    // 1. memory.ts /api/memory/projection-owner enforces default owner_only on managed domains AND configured authorized_members + canAccessProjection
    const dbMemory = {
      queryOne: async <T>(sql: string) => {
        const statusAns = activeUserAnswer(sql);
        if (statusAns !== undefined) return statusAns as T;
        return {
          id: 'shared-proj-1',
          server_id: 'srv-origin',
          scope: 'project_shared',
          enterprise_id: 'ent-1',
          workspace_id: 'ws-1',
          user_id: 'user-owner',
          project_id: 'repo-1',
          status: 'active',
        } as T;
      },
    } as unknown as Database;

    const memApp = new Hono<{ Bindings: Env }>();
    memApp.use('*', async (c, next) => {
      c.env = { DB: dbMemory } as unknown as Env;
      await next();
    });
    memApp.route('/api', memoryRoutes);

    const deniedRes = await memApp.request('/api/memory/projection-owner?projectionId=shared-proj-1&projectId=repo-1', {
      headers: { 'x-test-user': 'user-denied' },
    });
    expect(deniedRes.status).toBe(404);

    // Default enterprise policy is owner_only: user-allowed (not owner) gets 404 until rawSourcePolicyByScope explicitly enables authorized_members
    const ownerOnlyDenied = await memApp.request('/api/memory/projection-owner?projectionId=shared-proj-1&projectId=repo-1', {
      headers: { 'x-test-user': 'user-allowed' },
    });
    expect(ownerOnlyDenied.status).toBe(404);

    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveAuthorizedSharedMemoryScopes: async (_db, ctx) => ({
        enterpriseIds: ['ent-1'],
        allowedTeamIds: ctx.actorUserId === 'user-allowed' ? ['ws-1'] : [],
        allowedScopes: ['project_shared'],
        rawSourcePolicyByScope: { project_shared: 'authorized_members' },
        canAccessProjection: (row) => row.workspaceId === 'ws-1' && ctx.actorUserId === 'user-allowed',
      }),
    }));

    const allowedRes = await memApp.request('/api/memory/projection-owner?projectionId=shared-proj-1&projectId=repo-1', {
      headers: { 'x-test-user': 'user-allowed' },
    });
    expect(allowedRes.status).toBe(200);
    expect(await allowedRes.json()).toEqual({
      originServerId: 'srv-origin',
      scope: 'project_shared',
      enterpriseId: 'ent-1',
      workspaceId: 'ws-1',
      userId: 'user-owner',
      projectId: 'repo-1',
    });

    // 2. semantic-memory-view short-circuits when enterpriseIds mismatch
    const emptyView = await searchSemanticMemoryView({
      db: dbMemory,
      userId: 'user-allowed',
      scope: 'enterprise',
      enterpriseId: 'ent-unauthorized',
      query: 'policy',
    });
    expect(emptyView?.records).toEqual([]);
  });

  it('validates plugin daemonTokenRoutes strictly and serves remote MCP extension routes with OSS empty/404 fallbacks', async () => {
    const app = buildApp({
      DB: {
        query: async () => [],
        queryOne: async () => null,
      },
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      JWT_SIGNING_KEY: 'test',
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as never);

    // 1. OSS mode (no plugin): GET /api/mcp/extensions returns empty catalog; POST /api/mcp/extensions/invoke returns 404
    const ossListRes = await app.request('/api/mcp/extensions', { method: 'GET' });
    expect(ossListRes.status).toBe(200);
    expect(await ossListRes.json()).toEqual({ groups: [], tools: [] });

    const ossInvokeRes = await app.request('/api/mcp/extensions/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ext_plugin_tool', arguments: { q: 'hello' } }),
    });
    expect(ossInvokeRes.status).toBe(404);
    expect(await ossInvokeRes.json()).toEqual({ error: 'extension_tool_not_found' });

    // 2. Stub plugin with daemonTokenRoutes + extension hooks
    const goodPlugin = makeStubPlugin({
      daemonTokenRoutes: [{ method: 'POST', path: '/api/ext/custom', roles: [NODE_ROLE.FULL] }],
      listRemoteMcpExtensions: async (_db, caller) => ({
        groups: [{ id: 'ext_team', summary: 'Team extensions' }],
        tools: [{
          name: 'ext_plugin_tool',
          groupId: 'ext_team',
          description: `Tool for ${caller.actorUserId}`,
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        }],
      }),
      invokeRemoteMcpExtension: async (_db, caller, req) => ({
        structuredContent: { actor: caller.actorUserId, toolName: req.toolName, args: req.arguments },
        content: [{ type: 'text', text: JSON.stringify({ actor: caller.actorUserId, toolName: req.toolName, args: req.arguments }) }],
      }),
    });
    __setLoadedEnterpriseServerPluginForTests(goodPlugin);

    // Built-in extension routes & plugin-declared literal FULL routes permit FULL daemon tokens and reject controlled/unlisted
    for (const allowed of [
      { method: 'GET', path: '/api/mcp/extensions' },
      { method: 'POST', path: '/api/mcp/extensions/invoke' },
      { method: 'POST', path: '/api/ext/custom' },
    ]) {
      expect(() => enforceDaemonTokenRoute({
        method: allowed.method,
        path: allowed.path,
        matchedRoutes: [],
      } as never, 'srv-1', NODE_ROLE.FULL)).not.toThrow();
    }

    expect(() => enforceDaemonTokenRoute({
      method: 'DELETE',
      path: '/api/ext/custom',
      matchedRoutes: [],
    } as never, 'srv-1', NODE_ROLE.FULL)).toThrow();

    // Non-literal plugin route declared directly via test hook must NOT expand :id parameters,
    // while existing built-in parameterized public routes preserve parameter semantics.
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      daemonTokenRoutes: [{ method: 'POST', path: '/api/ext/:id/custom', roles: [NODE_ROLE.FULL] }],
    }));
    expect(() => enforceDaemonTokenRoute({
      method: 'POST',
      path: '/api/ext/abc/custom',
      matchedRoutes: [],
    } as never, 'srv-1', NODE_ROLE.FULL)).toThrow();
    expect(() => enforceDaemonTokenRoute({
      method: 'DELETE',
      path: '/api/server/srv-1/sessions/sess-1',
      matchedRoutes: [],
    } as never, 'srv-1', NODE_ROLE.FULL)).not.toThrow();
    __setLoadedEnterpriseServerPluginForTests(goodPlugin);

    const listRes = await app.request('/api/mcp/extensions', { method: 'GET' });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      groups: [{ id: 'ext_team', summary: 'Team extensions' }],
      tools: [{ name: 'ext_plugin_tool', groupId: 'ext_team', description: 'Tool for user-1' }],
    });

    const invokeRes = await app.request('/api/mcp/extensions/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ext_plugin_tool', arguments: { q: 'hello' } }),
    });
    expect(invokeRes.status).toBe(200);
    expect((await invokeRes.json()).structuredContent).toEqual({
      actor: 'user-1',
      toolName: 'ext_plugin_tool',
      args: { q: 'hello' },
    });

    // Malformed invoke body returns 400
    const badInvokeRes = await app.request('/api/mcp/extensions/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: '', arguments: [] }),
    });
    expect(badInvokeRes.status).toBe(400);

    // 3. loadEnterpriseServerPlugin validates plugin daemonTokenRoutes strictly (rejects wildcard / non-FULL / query)
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { loadEnterpriseServerPlugin } = await import('../src/enterprise-host.js');
    const tmpPluginDir = mkdtempSync(join(tmpdir(), 'imcodes-plugin-route-val-'));
    try {
      const wildcardPlugin = join(tmpPluginDir, 'wildcard.mjs');
      writeFileSync(wildcardPlugin, `
        export function createEnterprisePlugin() {
          return {
            name: 'bad-wildcard',
            schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
            daemonTokenRoutes: [{ method: 'POST', path: '/api/ext/*', roles: ['full'] }],
            registerRoutes() {},
          };
        }
      `);
      await expect(loadEnterpriseServerPlugin(wildcardPlugin)).rejects.toThrow('invalid "daemonTokenRoutes" entry');

      const controlledPlugin = join(tmpPluginDir, 'controlled.mjs');
      writeFileSync(controlledPlugin, `
        export function createEnterprisePlugin() {
          return {
            name: 'bad-role',
            schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
            daemonTokenRoutes: [{ method: 'GET', path: '/api/ext/ok', roles: ['controlled'] }],
            registerRoutes() {},
          };
        }
      `);
      await expect(loadEnterpriseServerPlugin(controlledPlugin)).rejects.toThrow('invalid "daemonTokenRoutes" entry');

      for (const badPath of ['/api/ext/:id/custom', '/api/ext/{id}/custom', '/api/ext/custom/']) {
        const paramPlugin = join(tmpPluginDir, `param-${Buffer.from(badPath).toString('hex')}.mjs`);
        writeFileSync(paramPlugin, `
          export function createEnterprisePlugin() {
            return {
              name: 'bad-param',
              schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
              daemonTokenRoutes: [{ method: 'POST', path: ${JSON.stringify(badPath)}, roles: ['full'] }],
              registerRoutes() {},
            };
          }
        `);
        await expect(loadEnterpriseServerPlugin(paramPlugin)).rejects.toThrow('invalid "daemonTokenRoutes" entry');
      }
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      rmSync(tmpPluginDir, { recursive: true, force: true });
    }
  });

  it('wires normalizeCanonicalRepoId on buildEnterpriseHostDeps using shared canonical-repo parsing', async () => {
    const { buildEnterpriseHostDeps } = await import('../src/index.js');
    const deps = buildEnterpriseHostDeps();
    expect(typeof deps.normalizeCanonicalRepoId).toBe('function');
    expect(deps.normalizeCanonicalRepoId?.('https://github.com/Acme/Api.git')).toBe('github.com/acme/api');
    expect(deps.normalizeCanonicalRepoId?.('ssh://git@198.51.100.10:2224/org/sample-repo.git'))
      .toBe('198.51.100.10:2224/org/sample-repo');
    expect(deps.normalizeCanonicalRepoId?.('not a valid repo')).toBeNull();
    expect(deps.normalizeCanonicalRepoId?.('ftp://example.com/org/repo.git')).toBeNull();
  });
});
