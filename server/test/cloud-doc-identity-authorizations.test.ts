import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { sha256Hex } from '../src/security/crypto.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import type { CloudDocFolderRow, CloudDocRow, CloudDocShareRow } from '../src/db/cloud-docs.js';
import {
  CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS,
  CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS,
  CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS,
} from '../../shared/cloud-docs.js';
import { fetchCloudDocIdentityAuthorizations } from '../../src/daemon/cloud-docs-mcp-client.js';

const JWT_KEY = 'cloud-doc-identity-auth-test-key-32ch!';

function createIdentityAuthTestDb() {
  const users = new Map<string, {
    id: string;
    username: string;
    display_name: string;
    status: string;
    sessions_valid_after: number;
    is_admin: boolean;
  }>([
    ['owner-1', { id: 'owner-1', username: 'alice', display_name: 'Alice', status: 'active', sessions_valid_after: 0, is_admin: false }],
    ['user-bob', { id: 'user-bob', username: 'bob', display_name: 'Bob', status: 'active', sessions_valid_after: 0, is_admin: false }],
  ]);
  const teams = new Map<string, { id: string; name: string }>([
    ['team-1', { id: 'team-1', name: 'Core Team' }],
  ]);
  const teamMembers = new Map<string, string>([
    ['team-1:owner-1', 'owner'],
    ['team-1:user-bob', 'member'],
  ]);
  const servers = new Map<string, {
    id: string;
    user_id: string;
    team_id: string | null;
    token_hash: string;
    node_role: string;
    revoked_at: number | null;
  }>([
    ['srv-full', { id: 'srv-full', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('full-tok'), node_role: NODE_ROLE.FULL, revoked_at: null }],
    ['srv-ctrl', { id: 'srv-ctrl', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('ctrl-tok'), node_role: NODE_ROLE.CONTROLLED, revoked_at: null }],
  ]);
  const folders = new Map<string, CloudDocFolderRow>();
  const docs = new Map<string, CloudDocRow>();
  const shares = new Map<string, CloudDocShareRow>();

  const db: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM teams t JOIN team_members tm ON tm.team_id = t.id WHERE tm.user_id = $1')) {
        const userId = params[0] as string;
        const out: Array<{ id: string; name: string; role: string }> = [];
        for (const [key, role] of teamMembers.entries()) {
          const [tid, uid] = key.split(':');
          if (uid === userId && tid && teams.has(tid)) {
            out.push({ id: tid, name: teams.get(tid)!.name, role });
          }
        }
        return out as unknown as T[];
      }
      if (s.includes('FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2 AND revoked_at IS NULL')) {
        const [kind, id] = params as [string, string];
        return [...shares.values()].filter((r) => r.target_kind === kind && r.target_id === id && r.revoked_at === null) as unknown as T[];
      }
      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'user' AND target_user_id = $1")) {
        const userId = params[0] as string;
        return [...shares.values()].filter((r) => r.revoked_at === null && r.share_mode === 'user' && r.target_user_id === userId) as unknown as T[];
      }
      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'team' AND target_team_id = ANY($1::text[])")) {
        const tids = new Set((params[0] as string[]) ?? []);
        return [...shares.values()].filter((r) => r.revoked_at === null && r.share_mode === 'team' && r.target_team_id && tids.has(r.target_team_id)) as unknown as T[];
      }
      if (s.includes('FROM cloud_doc_folders WHERE user_id = $1')) {
        return [...folders.values()].filter((f) => f.user_id === (params[0] as string)) as unknown as T[];
      }
      if (s.includes('FROM cloud_docs WHERE user_id = $1')) {
        return [...docs.values()].filter((d) => d.user_id === (params[0] as string)) as unknown as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE id = $1')) {
        return (users.get(params[0] as string) ?? null) as unknown as T | null;
      }
      if (s.includes('token_hash') && s.includes('node_role') && s.includes('FROM servers WHERE id = $1')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        return {
          token_hash: srv.token_hash,
          user_id: srv.user_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: owner?.status ?? null,
        } as unknown as T;
      }
      if (s.includes('FROM cloud_doc_folders WHERE id = $1 AND user_id = $2')) {
        const [id, uid] = params as [string, string];
        const f = folders.get(id);
        return (f && f.user_id === uid ? { ...f } : null) as unknown as T | null;
      }
      if (s.includes('FROM cloud_doc_folders WHERE id = $1')) {
        const f = folders.get(params[0] as string);
        return (f ? { ...f } : null) as unknown as T | null;
      }
      if (s.includes('FROM cloud_docs WHERE id = $1 AND user_id = $2')) {
        const [id, uid] = params as [string, string];
        const d = docs.get(id);
        return (d && d.user_id === uid ? { ...d } : null) as unknown as T | null;
      }
      if (s.includes('FROM cloud_docs WHERE id = $1')) {
        const d = docs.get(params[0] as string);
        return (d ? { ...d } : null) as unknown as T | null;
      }
      if (s.includes('SELECT id, user_id, team_id FROM servers WHERE id = $1')) {
        const srv = servers.get(params[0] as string);
        return (srv ? { id: srv.id, user_id: srv.user_id, team_id: srv.team_id } : null) as unknown as T | null;
      }
      return null;
    },
    execute: async () => ({ changes: 0 }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
  };

  return { db, docs, folders, shares, users };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: JWT_KEY,
    SERVER_URL: 'https://cloud.example.test',
    NODE_ENV: 'test',
  } as unknown as Env;
}

function addDoc(
  docs: Map<string, CloudDocRow>,
  id: string,
  userId: string,
  opts: { folderId?: string | null; aiIndexMode?: 'auto' | 'pin' | 'exclude' } = {},
) {
  docs.set(id, {
    id,
    user_id: userId,
    folder_id: opts.folderId ?? null,
    name: `Doc ${id}.md`,
    ext: '.md',
    mime_type: 'text/markdown',
    size_bytes: 128,
    content_sha256: 'hash',
    storage_key: `key/${id}`,
    doc_version: 1,
    ai_index_mode: opts.aiIndexMode ?? 'auto',
    ai_summary: 'Summary',
    ai_summary_source: 'auto',
    created_at: 1000,
    updated_at: 2000,
    last_opened_at: null,
  });
}

describe('POST /api/cloud-docs/identity-authorizations (P0 3 & P0 6)', () => {
  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  it('evaluates exact CloudDoc access beyond the 30-item skill-index cap, preserves ordinary/shared docs, and keeps remaining docs after single revocation', async () => {
    const { db, docs, shares } = createIdentityAuthTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    // 45 ordinary auto-mode docs (outside skill folders) owned by owner-1
    const docIds: string[] = [];
    for (let i = 0; i < 45; i += 1) {
      const id = `cdoc_ord_${i}`;
      addDoc(docs, id, 'owner-1', { aiIndexMode: 'auto' });
      docIds.push(id);
    }
    // 1 shared doc from bob to alice, plus 1 unshared private doc of bob
    addDoc(docs, 'cdoc_shared_bob', 'user-bob', { aiIndexMode: 'auto' });
    addDoc(docs, 'cdoc_private_bob', 'user-bob', { aiIndexMode: 'auto' });
    shares.set('sh-1', {
      id: 'sh-1',
      target_kind: 'doc',
      target_id: 'cdoc_shared_bob',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'owner-1',
      role: 'viewer',
      allow_download: true,
      created_by: 'user-bob',
      created_at: 1,
      updated_at: 1,
      revoked_at: null,
    });
    docIds.push('cdoc_shared_bob', 'cdoc_private_bob');

    // Display skill-index omits ordinary docs completely and caps at 30
    const indexRes = await app.request('/api/cloud-docs/skill-index', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
      },
    }, env);
    expect(indexRes.status).toBe(200);
    const indexBody = await indexRes.json() as { docs: Array<{ id: string }> };
    expect(indexBody.docs.length).toBeLessThanOrEqual(CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS);
    expect(indexBody.docs.some((d) => d.id === 'cdoc_ord_44')).toBe(false);

    // When enterprise target hook is absent, route fails closed on target eligibility even when docs are readable!
    const missingHookRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds,
        targets: [{
          sessionName: 'deck_proj_brain',
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'epoch-1',
          actorKind: 'owner',
          projectName: 'proj',
        }],
      }),
    }, env);
    expect(missingHookRes.status).toBe(200);
    const missingHookBody = await missingHookRes.json() as {
      allowedDocIds: string[];
      authorizedSessionNames: string[];
      targets: Array<{ authorized: boolean }>;
    };
    expect(missingHookBody.authorizedSessionNames).toEqual([]);
    expect(missingHookBody.targets[0]?.authorized).toBe(false);

    // With enterprise target hook active, exact batch identity-authorizations checks all 47 candidate docs accurately
    __setLoadedEnterpriseServerPluginForTests({
      name: 'test-enterprise-identity-auth',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      authorizeSessionIdentityTargets: async (_db, ctx) => ({
        aclEpoch: 1,
        authorizedSessionNames: ctx.targets.map((t) => t.sessionName),
        authorizedTargets: ctx.targets.map((t) => ({
          serverId: ctx.serverId,
          sessionName: t.sessionName,
          sessionInstanceId: t.sessionInstanceId,
          runtimeEpoch: t.runtimeEpoch,
          actorKind: t.actorKind,
          actorUserId: t.actorUserId ?? ctx.actorUserId,
          aclEpoch: 1,
          allowedDocIds: [...ctx.docIds],
        })),
      }),
    });

    const authRes1 = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds,
        targets: [{
          sessionName: 'deck_proj_brain',
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'epoch-1',
          actorKind: 'owner',
          projectName: 'proj',
        }],
      }),
    }, env);
    expect(authRes1.status).toBe(200);
    const authBody1 = await authRes1.json() as {
      allowedDocIds: string[];
      authorizedSessionNames: string[];
    };
    expect(authBody1.allowedDocIds).toContain('cdoc_ord_0');
    expect(authBody1.allowedDocIds).toContain('cdoc_ord_44');
    expect(authBody1.allowedDocIds).toContain('cdoc_shared_bob');
    expect(authBody1.allowedDocIds).not.toContain('cdoc_private_bob');
    expect(authBody1.allowedDocIds).toHaveLength(46);
    expect(authBody1.authorizedSessionNames).toEqual(['deck_proj_brain']);

    // Revoke ONLY cdoc_shared_bob -> all 45 other docs remain authorized!
    shares.get('sh-1')!.revoked_at = Date.now();
    const authRes2 = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds,
        targets: [{
          sessionName: 'deck_proj_brain',
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'epoch-1',
          actorKind: 'owner',
          projectName: 'proj',
        }],
      }),
    }, env);
    expect(authRes2.status).toBe(200);
    const authBody2 = await authRes2.json() as { allowedDocIds: string[] };
    expect(authBody2.allowedDocIds).not.toContain('cdoc_shared_bob');
    expect(authBody2.allowedDocIds).toContain('cdoc_ord_44');
    expect(authBody2.allowedDocIds).toHaveLength(45);
  });

  it('enforces enterprise target/instance/actor bindings and blocks controlled nodes', async () => {
    const { db, docs } = createIdentityAuthTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);
    addDoc(docs, 'cdoc_1', 'owner-1');
    addDoc(docs, 'cdoc_2', 'owner-1');

    const plugin: EnterpriseServerPlugin = {
      name: 'test-enterprise-identity-auth',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      authorizeSessionIdentityTargets: async (_db, ctx) => ({
        // Target 'sess-denied' is omitted even though actor can read cdoc_1 and cdoc_2!
        authorizedSessionNames: ctx.targets
          .filter((t) => t.sessionName === 'sess-allowed')
          .map((t) => t.sessionName),
        authorizedTargets: ctx.targets
          .filter((t) => t.sessionName === 'sess-allowed')
          .map((t) => ({
            serverId: ctx.serverId,
            sessionName: t.sessionName,
            sessionInstanceId: t.sessionInstanceId,
            runtimeEpoch: t.runtimeEpoch,
            actorKind: t.actorKind,
            actorUserId: t.actorUserId ?? ctx.actorUserId,
            aclEpoch: 7,
            allowedDocIds: ['cdoc_1', 'cdoc_unowned_override'],
          })),
        aclEpoch: 7,
      }),
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const res = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds: ['cdoc_1', 'cdoc_2', 'cdoc_unowned_override'],
        targets: [
          {
            sessionName: 'sess-allowed',
            sessionInstanceId: 'inst-allowed',
            runtimeEpoch: 'epoch-allowed',
            actorKind: 'owner',
          },
          {
            sessionName: 'sess-denied',
            sessionInstanceId: 'inst-denied',
            runtimeEpoch: 'epoch-denied',
            actorKind: 'owner',
          },
          {
            // Missing sessionInstanceId / runtimeEpoch / actorKind -> rejected by server route
            sessionName: 'sess-allowed',
          },
          {
            // Spoofed participant actorUserId !== auth.userId -> rejected by server route
            sessionName: 'sess-allowed',
            sessionInstanceId: 'inst-spoof',
            runtimeEpoch: 'epoch-spoof',
            actorKind: 'participant',
            actorUserId: 'other-user',
          },
        ],
      }),
    }, env);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      allowedDocIds: string[];
      authorizedSessionNames: string[];
      targets: Array<{
        sessionName: string;
        sessionInstanceId?: string;
        runtimeEpoch?: string;
        actorKind?: string;
        actorUserId?: string | null;
        authorized: boolean;
        allowedDocIds: string[];
      }>;
      aclEpoch?: number;
    };
    expect(body.aclEpoch).toBe(7);
    expect(body.authorizedSessionNames).toEqual(['sess-allowed']);
    expect(body.targets).toEqual([
      {
        serverId: 'srv-full',
        sessionName: 'sess-allowed',
        sessionInstanceId: 'inst-allowed',
        runtimeEpoch: 'epoch-allowed',
        actorKind: 'owner',
        actorUserId: 'owner-1',
        aclEpoch: 7,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      },
      {
        serverId: 'srv-full',
        sessionName: 'sess-denied',
        sessionInstanceId: 'inst-denied',
        runtimeEpoch: 'epoch-denied',
        actorKind: 'owner',
        actorUserId: 'owner-1',
        authorized: false,
        allowedDocIds: [],
      },
      {
        serverId: 'srv-full',
        sessionName: 'sess-allowed',
        authorized: false,
        allowedDocIds: [],
      },
      {
        serverId: 'srv-full',
        sessionName: 'sess-allowed',
        sessionInstanceId: 'inst-spoof',
        runtimeEpoch: 'epoch-spoof',
        actorKind: 'participant',
        actorUserId: 'other-user',
        authorized: false,
        allowedDocIds: [],
      },
    ]);

    // Controlled node is strictly forbidden
    const ctrlRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ctrl-tok',
        [SERVER_ID_HEADER]: 'srv-ctrl',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds: ['cdoc_1'],
        targets: [{
          sessionName: 'sess-allowed',
          sessionInstanceId: 'inst-allowed',
          runtimeEpoch: 'epoch-allowed',
          actorKind: 'owner',
        }],
      }),
    }, env);
    expect(ctrlRes.status).toBe(403);
  });

  it('rejects oversized single calls explicitly instead of truncating at 500 and batches 1100 docs x 600 targets via client cleanly (P0 5)', async () => {
    const { db, docs } = createIdentityAuthTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);

    const docIds: string[] = [];
    for (let i = 0; i < 1100; i += 1) {
      const id = `cdoc_scale_${i}`;
      addDoc(docs, id, 'owner-1', { aiIndexMode: 'auto' });
      docIds.push(id);
    }
    const targets = Array.from({ length: 600 }, (_, i) => ({
      sessionName: `sess_${i}`,
      sessionInstanceId: `inst_${i}`,
      runtimeEpoch: `epoch_${i}`,
      actorKind: 'owner' as const,
      actorUserId: 'owner-1',
    }));

    __setLoadedEnterpriseServerPluginForTests({
      name: 'test-enterprise-identity-auth',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      authorizeSessionIdentityTargets: async (_db, ctx) => ({
        authorizedSessionNames: ctx.targets.map((t) => t.sessionName),
        authorizedTargets: ctx.targets.map((t) => ({
          serverId: ctx.serverId,
          sessionName: t.sessionName,
          sessionInstanceId: t.sessionInstanceId,
          runtimeEpoch: t.runtimeEpoch,
          actorKind: t.actorKind,
          actorUserId: t.actorUserId ?? ctx.actorUserId,
          aclEpoch: 11,
          allowedDocIds: [...ctx.docIds],
        })),
        aclEpoch: 11,
      }),
    });

    // Direct unchunked request exceeding shared batch limit -> explicit 400 (never silently drops item 501)
    const oversizedDocsRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds: docIds.slice(0, CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS + 1),
        targets: targets.slice(0, 1),
      }),
    }, env);
    expect(oversizedDocsRes.status).toBe(400);

    const oversizedTargetsRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        docIds: docIds.slice(0, 1),
        targets: targets.slice(0, CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS + 1),
      }),
    }, env);
    expect(oversizedTargetsRes.status).toBe(400);

    // Chunked client aggregation evaluates ALL 1100 docs x 600 targets via real Hono route
    let requestCount = 0;
    const t0 = performance.now();
    const aggregated = await fetchCloudDocIdentityAuthorizations(
      {
        serverUrl: 'https://cloud.example.test',
        serverId: 'srv-full',
        token: 'full-tok',
        fetchImpl: (async (url, init) => {
          requestCount += 1;
          const reqPath = new URL(typeof url === 'string' ? url : url.toString()).pathname;
          return app.request(reqPath, init, env);
        }) as typeof fetch,
      },
      { docIds, targets },
    );
    const elapsedMs = performance.now() - t0;

    expect(aggregated).not.toBeNull();
    // 2 target chunks (500 + 100) x 3 doc chunks (500 + 500 + 100) = 6 calls
    expect(requestCount).toBe(6);
    expect(aggregated!.allowedDocIds).toHaveLength(1100);
    expect(aggregated!.allowedDocIds).toContain('cdoc_scale_500');
    expect(aggregated!.allowedDocIds).toContain('cdoc_scale_1099');
    expect(aggregated!.authorizedSessionNames).toHaveLength(600);
    expect(aggregated!.targets).toHaveLength(600);
    expect(aggregated!.targets?.[599]).toMatchObject({
      serverId: 'srv-full',
      sessionName: 'sess_599',
      sessionInstanceId: 'inst_599',
      runtimeEpoch: 'epoch_599',
      actorKind: 'owner',
      actorUserId: 'owner-1',
      aclEpoch: 11,
      authorized: true,
    });
    expect(aggregated!.targets?.[599]?.allowedDocIds).toContain('cdoc_scale_1099');
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('rejects partial/unconfirmed plugin or wire responses without request or global backfill (Round 3 P0 2)', async () => {
    const { db, docs } = createIdentityAuthTestDb();
    const env = makeEnv(db);
    const app = buildApp(env);
    addDoc(docs, 'cdoc_1', 'owner-1');
    const targetInput = {
      sessionName: 'sess-strict',
      sessionInstanceId: 'inst-strict',
      runtimeEpoch: 'epoch-strict',
      actorKind: 'owner' as const,
      actorUserId: 'owner-1',
    };

    // 1. Plugin returning ONLY authorizedSessionNames without authorizedTargets -> fail closed
    __setLoadedEnterpriseServerPluginForTests({
      name: 'legacy-names-only-plugin',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      authorizeSessionIdentityTargets: async () => ({
        authorizedSessionNames: ['sess-strict'],
        aclEpoch: 3,
      } as unknown as Awaited<ReturnType<NonNullable<EnterpriseServerPlugin['authorizeSessionIdentityTargets']>>>),
    });
    const namesOnlyRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ docIds: ['cdoc_1'], targets: [targetInput] }),
    }, env);
    expect(namesOnlyRes.status).toBe(200);
    const namesOnlyBody = await namesOnlyRes.json() as { authorizedSessionNames: string[]; targets: Array<{ authorized: boolean; allowedDocIds: string[] }> };
    expect(namesOnlyBody.authorizedSessionNames).toEqual([]);
    expect(namesOnlyBody.targets[0]?.authorized).toBe(false);
    expect(namesOnlyBody.targets[0]?.allowedDocIds).toEqual([]);

    // 2. Plugin omitting actorKind / actorUserId / allowedDocIds / serverId -> fail closed (no request backfill)
    __setLoadedEnterpriseServerPluginForTests({
      name: 'partial-target-plugin',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      authorizeSessionIdentityTargets: async () => ({
        aclEpoch: 4,
        authorizedSessionNames: ['sess-strict'],
        authorizedTargets: [{
          serverId: 'srv-full',
          sessionName: 'sess-strict',
          sessionInstanceId: 'inst-strict',
          runtimeEpoch: 'epoch-strict',
          // missing actorKind / actorUserId / aclEpoch / allowedDocIds
        } as unknown as NonNullable<Awaited<ReturnType<NonNullable<EnterpriseServerPlugin['authorizeSessionIdentityTargets']>>>>['authorizedTargets'][number]],
      }),
    });
    const partialPluginRes = await app.request('/api/cloud-docs/identity-authorizations', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer full-tok',
        [SERVER_ID_HEADER]: 'srv-full',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ docIds: ['cdoc_1'], targets: [targetInput] }),
    }, env);
    const partialPluginBody = await partialPluginRes.json() as { authorizedSessionNames: string[]; targets: Array<{ authorized: boolean; allowedDocIds: string[] }> };
    expect(partialPluginBody.authorizedSessionNames).toEqual([]);
    expect(partialPluginBody.targets[0]?.authorized).toBe(false);

    // 3. Client strictly rejects wire responses missing actorKind, actorUserId, serverId, aclEpoch, or target allowedDocIds
    const badPayloads = [
      {
        // missing actorKind
        allowedDocIds: ['cdoc_1'],
        authorizedSessionNames: ['sess-strict'],
        aclEpoch: 5,
        targets: [{ serverId: 'srv-full', sessionName: 'sess-strict', sessionInstanceId: 'inst-strict', runtimeEpoch: 'epoch-strict', actorUserId: 'owner-1', aclEpoch: 5, authorized: true, allowedDocIds: ['cdoc_1'] }],
      },
      {
        // missing actorUserId even on owner
        allowedDocIds: ['cdoc_1'],
        authorizedSessionNames: ['sess-strict'],
        aclEpoch: 5,
        targets: [{ serverId: 'srv-full', sessionName: 'sess-strict', sessionInstanceId: 'inst-strict', runtimeEpoch: 'epoch-strict', actorKind: 'owner', aclEpoch: 5, authorized: true, allowedDocIds: ['cdoc_1'] }],
      },
      {
        // missing entry.allowedDocIds (must not backfill from global allowedDocIds)
        allowedDocIds: ['cdoc_1'],
        authorizedSessionNames: ['sess-strict'],
        aclEpoch: 5,
        targets: [{ serverId: 'srv-full', sessionName: 'sess-strict', sessionInstanceId: 'inst-strict', runtimeEpoch: 'epoch-strict', actorKind: 'owner', actorUserId: 'owner-1', aclEpoch: 5, authorized: true }],
      },
      {
        // missing serverId
        allowedDocIds: ['cdoc_1'],
        authorizedSessionNames: ['sess-strict'],
        aclEpoch: 5,
        targets: [{ sessionName: 'sess-strict', sessionInstanceId: 'inst-strict', runtimeEpoch: 'epoch-strict', actorKind: 'owner', actorUserId: 'owner-1', aclEpoch: 5, authorized: true, allowedDocIds: ['cdoc_1'] }],
      },
    ];
    for (const payload of badPayloads) {
      const clientRes = await fetchCloudDocIdentityAuthorizations(
        {
          serverUrl: 'https://cloud.example.test',
          serverId: 'srv-full',
          token: 'full-tok',
          fetchImpl: (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch,
        },
        { docIds: ['cdoc_1'], targets: [targetInput] },
      );
      expect(clientRes).not.toBeNull();
      expect(clientRes!.authorizedSessionNames).toEqual([]);
      expect(clientRes!.targets?.[0]?.authorized).toBe(false);
      expect(clientRes!.targets?.[0]?.allowedDocIds).toEqual([]);
    }
  });
});
