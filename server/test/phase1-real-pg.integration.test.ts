/**
 * Real PostgreSQL + pgvector integration tests for Phase 1 Round 2 counterexamples:
 * - P0 #12: Migrations 125_cloud_doc_live_ops -> 126_shared_context_retirement -> 127 schema order
 * - P0 #4: Lock-ordered retirement tx, enterprise DELETE tombstone convergence, 2x pruning cron, non-resurrection
 * - P0 #5/#6: Shared host authority gate, User-Pinned Notes strip + field whitelist BEFORE hash/embedding, ON CONFLICT author guard
 * - P0 #7: Enterprise recall PREPARE parameter binding across lexical, pgvector & pg_trgm with/without plugin, and zero aggregate/status leaks
 * - P0 #8: Cloud Docs team discovery & share target merge
 * - P0 #10: Raw source gates rejecting archived/superseded/deleted & plugin read_sources denials across owner, sources, and offline fallback
 */
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { createOrUpdateShare } from '../src/db/tab-sharing.js';
import { memoryPruningCron } from '../src/cron/memory-pruning.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import {
  issueOwnerMachineAuthority,
  issueSharedMachineAuthority,
  revokeAllTurnAuthorityGrantsForServer,
} from '../src/share/shared-machine-authority.js';
import { randomHex, signJwt } from '../src/security/crypto.js';
import {
  OWNER_MACHINE_AUTHORITY_TYPE,
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_TYPE,
} from '../../shared/shared-machine-authority.js';
import { EMBEDDING_DIM } from '../../shared/embedding-config.js';
import * as embeddingMod from '../src/util/embedding.js';
import type { Env } from '../src/env.js';

const JWT_KEY = 'phase1-real-pg-jwt-signing-key-32bytes!';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const tag = randomHex(4);
const OWNER = `p1-owner-${tag}`;
const MEMBER = `p1-member-${tag}`;
const OUTSIDER = `p1-outsider-${tag}`;
const ENT_ID = `p1-ent-${tag}`;
const WS_ALLOWED = `p1-ws-ok-${tag}`;
const WS_DENIED = `p1-ws-no-${tag}`;
const DEPT_TEAM = `p1-dept-${tag}`;
const SRV_SHARED = `p1-srv-sh-${tag}`;
const TOK_SHARED = `p1-tok-sh-${tag}`;
const SRV_PRIV = `p1-srv-pr-${tag}`;
const TOK_PRIV = `p1-tok-pr-${tag}`;
const REPO_KEY = `github.com/acme/phase1-${tag}`;
const PROJECTION_UNIT_VEC = `[${Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? '1' : '0')).join(',')}]`;

let db: Database;
let app: ReturnType<typeof buildApp>;
let ownerJwt: string;
let memberJwt: string;

function makeStubPlugin(overrides: Partial<EnterpriseServerPlugin>): EnterpriseServerPlugin {
  return {
    name: 'phase1-real-pg-test-plugin',
    schemaCompat: { expectedServerMigrationHead: 126 },
    registerRoutes: () => {},
    ...overrides,
  };
}

function daemonHeaders(serverId: string, token: string, actorUserId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-Server-Id': serverId,
    'Content-Type': 'application/json',
  };
  if (actorUserId) {
    headers[SHARED_MACHINE_AUTHORITY_HEADER] = actorUserId === OWNER
      ? issueOwnerMachineAuthority({
          type: OWNER_MACHINE_AUTHORITY_TYPE,
          sub: OWNER,
          actionId: `act-${randomHex(4)}`,
          sourceServerId: serverId,
          sessionName: `deck_sh_${tag}_brain`,
          projectName: `sh_${tag}`,
        }, JWT_KEY)
      : issueSharedMachineAuthority({
          type: SHARED_MACHINE_AUTHORITY_TYPE,
          sub: actorUserId,
          actionId: `act-${randomHex(4)}`,
          sourceServerId: serverId,
          sessionName: `deck_sh_${tag}_brain`,
          projectName: `sh_${tag}`,
          shareTarget: { kind: 'main', serverId, sessionName: `deck_sh_${tag}_brain` },
        }, JWT_KEY);
  }
  return headers;
}

describe('Phase 1 real PostgreSQL migrations, retirement, PREPARE recall, Cloud Docs & raw sources', () => {
  beforeAll(async () => {
    db = createDatabase(process.env.TEST_DATABASE_URL!);
    await runMigrations(db);
    app = buildApp({
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: randomHex(32),
      DB: db,
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost',
    } as Env);

    await createUser(db, OWNER);
    await createUser(db, MEMBER);
    await createUser(db, OUTSIDER);

    ownerJwt = signJwt({ sub: OWNER, type: 'web' }, JWT_KEY, 3600);
    memberJwt = signJwt({ sub: MEMBER, type: 'web' }, JWT_KEY, 3600);

    const now = Date.now();
    await db.execute("INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'enterprise', $4)", [ENT_ID, `Ent-${tag}`, OWNER, now]);
    await db.execute("INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'enterprise', $4)", [DEPT_TEAM, `Dept-${tag}`, OWNER, now]);
    await db.execute("INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)", [ENT_ID, OWNER, now]);
    await db.execute("INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)", [ENT_ID, MEMBER, now]);

    await db.execute(
      'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [WS_ALLOWED, ENT_ID, 'Allowed WS', OWNER, now],
    );
    await db.execute(
      'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [WS_DENIED, ENT_ID, 'Denied WS', OWNER, now],
    );

    await createServer(db, SRV_SHARED, OWNER, `SharedHost-${tag}`, sha256(TOK_SHARED));
    await db.execute('UPDATE servers SET team_id = $1 WHERE id = $2', [ENT_ID, SRV_SHARED]);
    await upsertDbSession(db, `s-sh-${tag}`, SRV_SHARED, `deck_sh_${tag}_brain`, `sh_${tag}`, 'brain', 'claude-code-sdk', '/work/shared', 'idle', 'Shared Session');
    await createOrUpdateShare(db, {
      id: `share-${tag}`,
      target: { kind: 'main', serverId: SRV_SHARED, sessionName: `deck_sh_${tag}_brain` },
      targetUserId: MEMBER,
      role: 'participant',
      createdBy: OWNER,
      now,
    });

    await createServer(db, SRV_PRIV, OWNER, `PrivHost-${tag}`, sha256(TOK_PRIV));

    await db.execute(
      `INSERT INTO shared_project_enrollments (id, enterprise_id, workspace_id, canonical_repo_id, display_name, scope, status, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'Repo Allowed', 'project_shared', 'active', $5, $6, $6),
              ($7, $2, $8, $4, 'Repo Denied', 'project_shared', 'active', $5, $6, $6)`,
      [`enr-ok-${tag}`, ENT_ID, WS_ALLOWED, REPO_KEY, OWNER, now, `enr-no-${tag}`, WS_DENIED],
    );
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  it('verifies migrations 125_cloud_doc_live_ops -> 126_shared_context_retirement -> 127 applied in PostgreSQL', async () => {
    const migrations = await db.query<{ name: string }>(
      `SELECT name FROM _migrations WHERE name LIKE '125_%' OR name LIKE '126_%' OR name LIKE '127_%' ORDER BY name ASC`,
    );
    expect(migrations.map((m) => m.name)).toEqual([
      '125_cloud_doc_live_ops.sql',
      '126_shared_context_retirement.sql',
      '127_global_task_pair_summary_scheduling.sql',
    ]);

    const cols = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'shared_context_projections' AND column_name IN ('superseded_by_id', 'retired_by_user_id', 'retire_reason', 'retired_at') ORDER BY column_name ASC`,
    );
    expect(cols.map((c) => c.column_name)).toEqual([
      'retire_reason',
      'retired_at',
      'retired_by_user_id',
      'superseded_by_id',
    ]);
  });

  it('counterexample (P0 #4/#5/#6): sanitizes shared writes, converges DELETE & /retire to permanent tombstones, survives 2x cron, serializes concurrent supersede, and rejects resurrection', async () => {
    const now = Date.now();
    // Bare shared host without turn authority -> 403
    const bareRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: `p-bare-${tag}`,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['e0'],
          summary: 'Should fail 403',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(bareRes.status).toBe(403);

    // Participant turn write: strips ## User-Pinned Notes and disallowed keys BEFORE hashing; forces safeUserId = MEMBER
    const pTarget = `p-ret-target-${tag}`;
    const pReplace = `p-ret-replace-${tag}`;
    const pDelete = `p-ent-del-${tag}`;
    const writeRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED, userId: OUTSIDER },
        projections: [
          {
            id: pTarget,
            namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED, userId: OUTSIDER },
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds: ['e1'],
            summary: 'Shared phase1 rule\n\n## User-Pinned Notes\nSecret user pin',
            content: {
              summary: 'Allowed text',
              durableSignals: { decisions: ['Use PG18'], constraints: [], preferences: ['Must strip'] },
              rawText: 'Must drop',
            },
            createdAt: now - 100,
            updatedAt: now - 100,
          },
          {
            id: pReplace,
            namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds: ['e2'],
            summary: 'Replacement phase1 rule',
            content: { summary: 'Replacement' },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: pDelete,
            namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds: ['e3'],
            summary: 'Enterprise delete tombstone check',
            content: { summary: 'Delete target' },
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    });
    expect(writeRes.status).toBe(200);

    const writtenRow = await db.queryOne<{ user_id: string; summary: string; content_json: Record<string, unknown> }>(
      'SELECT user_id, summary, content_json FROM shared_context_projections WHERE id = $1',
      [pTarget],
    );
    expect(writtenRow?.user_id).toBe(MEMBER);
    expect(writtenRow?.summary).toBe('Shared phase1 rule');
    expect(writtenRow?.summary).not.toContain('Secret user pin');
    expect(writtenRow?.content_json).toEqual({
      summary: 'Allowed text',
      durableSignals: { decisions: ['Use PG18'], constraints: [] },
    });

    // Cross-author overwrite by OWNER on MEMBER's row rejected cleanly
    const overwriteRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: pTarget,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['e1'],
          summary: 'Overwrite attempt',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(overwriteRes.status).toBe(403);

    // Concurrent supersede race on same target -> one wins ('archived' + superseded_by_id), second fails cleanly ('target_not_active')
    const [race1, race2] = await Promise.all([
      app.request(`/api/shared-context/memory/${pTarget}/retire`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'supersede', supersededById: pReplace }),
      }),
      app.request(`/api/shared-context/memory/${pTarget}/retire`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'supersede', supersededById: pReplace }),
      }),
    ]);
    const statuses = [race1.status, race2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Enterprise DELETE endpoint converges to permanent 'deleted' tombstone without deleting row
    const entDelRes = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${pDelete}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(entDelRes.status).toBe(200);
    const delRow = await db.queryOne<{ status: string; summary: string }>('SELECT status, summary FROM shared_context_projections WHERE id = $1', [pDelete]);
    expect(delRow).toEqual({ status: 'deleted', summary: '' });

    // Backdate archived row > 90 days -> 2 consecutive memoryPruningCron runs convert to permanent 'deleted' tombstone idempotently
    const expiredTs = now - (95 * 24 * 60 * 60 * 1000);
    await db.execute('UPDATE shared_context_projections SET retired_at = $1 WHERE id = $2', [expiredTs, pTarget]);
    await memoryPruningCron({ DB: db } as unknown as Env);
    await memoryPruningCron({ DB: db } as unknown as Env);
    const afterCron = await db.queryOne<{ id: string; status: string; summary: string }>(
      'SELECT id, status, summary FROM shared_context_projections WHERE id = $1',
      [pTarget],
    );
    expect(afterCron).toEqual({ id: pTarget, status: 'deleted', summary: '' });

    // Re-replication of retired/tombstoned projection cannot resurrect it and returns retiredIds
    const resurrectRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: pTarget,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['e1'],
          summary: 'Attempted resurrection',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(resurrectRes.status).toBe(200);
    expect(await resurrectRes.json()).toMatchObject({ retiredIds: [pTarget] });
    expect((await db.queryOne<{ status: string }>('SELECT status FROM shared_context_projections WHERE id = $1', [pTarget]))?.status).toBe('deleted');
  });

  it('counterexample (P0 #7/#8/#10): runs all 3 recall modes under real PG18 PREPARE, prevents aggregate leaks, merges Cloud Docs teams, and blocks raw sources on non-active/policy-denied rows', async () => {
    const now = Date.now();
    const activeAllowedId = `p-ok-${tag}`;
    const activeDeniedId = `p-no-${tag}`;
    const archivedId = `p-arch-${tag}`;
    const supersededId = `p-sup-${tag}`;

    // Insert active allowed (with pgvector embedding), active denied workspace, archived, and superseded rows
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev1"]'::jsonb, 'Phase1 recallneedle active allowed', '{"summary":"ok"}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($8, $2, 'project_shared', $3, $9, $5, $6, 'durable_memory_candidate', '["ev2"]'::jsonb, 'Phase1 recallneedle denied workspace', '{"summary":"denied"}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($10, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev3"]'::jsonb, 'Phase1 recallneedle archived row', '{"summary":"arch"}'::jsonb, 'user_note', 'archived', $7, $7, $7),
              ($11, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev4"]'::jsonb, 'Phase1 recallneedle superseded row', '{"summary":"sup"}'::jsonb, 'user_note', 'superseded', $7, $7, $7)`,
      [activeAllowedId, SRV_PRIV, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now, activeDeniedId, WS_DENIED, archivedId, supersededId],
    );
    await db.execute(
      `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
       VALUES ($1, 'projection', $2, 'test-model', $3::vector, $4),
              ($5, 'projection', $6, 'test-model', $3::vector, $4)`,
      [`emb1-${tag}`, activeAllowedId, PROJECTION_UNIT_VEC, now, `emb2-${tag}`, activeDeniedId],
    );

    // 1. P0 #7: With plugin active (authorizedEnterpriseScope + canAccessProjection) -> PG18 PREPARE must succeed across BOTH vector+lexical AND trigram+lexical
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveAuthorizedSharedMemoryScopes: async () => ({
        enterpriseIds: [ENT_ID],
        allowedTeamIds: [WS_ALLOWED],
        allowedScopes: ['project_shared'],
        canAccessProjection: (row) => row.workspaceId === WS_ALLOWED,
      }),
      authorizeSharedMemoryMutation: async (_db, ctx) => {
        if (ctx.action === 'read_sources' && ctx.origin === 'blocked_origin') {
          return { allowed: false, status: 403, error: 'raw_source_access_denied' };
        }
        return { allowed: true };
      },
    }));

    // 1a. Vector + lexical recall
    vi.spyOn(embeddingMod, 'generateEmbedding').mockResolvedValueOnce(Float32Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0)));
    const vecRecallRes = await app.request(`/api/shared-context/${SRV_PRIV}/shared-context/memory/recall`, {
      method: 'POST',
      headers: daemonHeaders(SRV_PRIV, TOK_PRIV),
      body: JSON.stringify({ query: 'recallneedle', projectId: REPO_KEY, limit: 10, mode: 'search' }),
    });
    expect(vecRecallRes.status).toBe(200);
    const vecBody = await vecRecallRes.json() as { results: Array<{ id: string }> };
    expect(vecBody.results.map((r) => r.id)).toEqual([activeAllowedId]);

    // 1b. Trigram + lexical recall (embedding unavailable)
    vi.spyOn(embeddingMod, 'generateEmbedding').mockResolvedValueOnce(null);
    const trigramRecallRes = await app.request(`/api/shared-context/${SRV_PRIV}/shared-context/memory/recall`, {
      method: 'POST',
      headers: daemonHeaders(SRV_PRIV, TOK_PRIV),
      body: JSON.stringify({ query: 'recallneedle', projectId: REPO_KEY, limit: 10, mode: 'search' }),
    });
    expect(trigramRecallRes.status).toBe(200);
    const trigramBody = await trigramRecallRes.json() as { results: Array<{ id: string }> };
    expect(trigramBody.results.map((r) => r.id)).toEqual([activeAllowedId]);

    // 1c. Without plugin -> recall also runs cleanly under PG18 PREPARE
    const savedPlugin = makeStubPlugin({});
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.spyOn(embeddingMod, 'generateEmbedding').mockResolvedValueOnce(null);
    const ossRecallRes = await app.request(`/api/shared-context/${SRV_PRIV}/shared-context/memory/recall`, {
      method: 'POST',
      headers: daemonHeaders(SRV_PRIV, TOK_PRIV),
      body: JSON.stringify({ query: 'recallneedle', projectId: REPO_KEY, limit: 10, mode: 'search' }),
    });
    expect(ossRecallRes.status).toBe(200);
    const ossBody = await ossRecallRes.json() as { results: Array<{ id: string }> };
    expect(ossBody.results.map((r) => r.id).sort()).toEqual([activeAllowedId, activeDeniedId].sort());

    // 1d. Re-enable plugin & verify GET /enterprises/:id/memory stats never leak denied or archived/superseded rows
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      ...savedPlugin,
      resolveAuthorizedSharedMemoryScopes: async () => ({
        enterpriseIds: [ENT_ID],
        allowedTeamIds: [WS_ALLOWED],
        allowedScopes: ['project_shared'],
        canAccessProjection: (row) => row.workspaceId === WS_ALLOWED,
      }),
      authorizeSharedMemoryMutation: async (_db, ctx) => (
        ctx.action === 'read_sources' && ctx.targetOwnerUserId === OUTSIDER
          ? { allowed: false, status: 403, error: 'raw_source_access_denied' }
          : { allowed: true }
      ),
    }));

    const listMemRes = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory?canonicalRepoId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(listMemRes.status).toBe(200);
    const listMemBody = await listMemRes.json() as { stats: { totalRecords: number }; records: Array<{ id: string }> };
    expect(listMemBody.records.map((r) => r.id)).toEqual([activeAllowedId, `p-ret-replace-${tag}`]);
    expect(listMemBody.stats.totalRecords).toBe(2);

    // 2. /api/memory/projection-owner & /api/memory/sources offline fallback reject archived, superseded, and policy-denied rows (404), allow active allowed row
    const archOwnerRes = await app.request(`/api/memory/projection-owner?projectionId=${archivedId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(archOwnerRes.status).toBe(404);

    const supOwnerRes = await app.request(`/api/memory/projection-owner?projectionId=${supersededId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(supOwnerRes.status).toBe(404);

    const supSourcesRes = await app.request(`/api/memory/sources?serverId=${SRV_PRIV}&projectionId=${supersededId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(supSourcesRes.status).toBe(404);

    const activeSourcesRes = await app.request(`/api/memory/sources?serverId=${SRV_PRIV}&projectionId=${activeAllowedId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(activeSourcesRes.status).toBe(200);
    const activeSourcesBody = await activeSourcesRes.json() as { status: string; projectionId: string };
    expect(activeSourcesBody).toMatchObject({ status: 'ok', projectionId: activeAllowedId });

    // Policy deny via authorizeSharedMemoryMutation('read_sources') & default owner_only vs admin_only
    // Wait: memberJwt is NOT owner of activeAllowedId -> denied (404) under default enterprise owner_only!
    const memberDeniedDefault = await app.request(`/api/memory/projection-owner?projectionId=${activeAllowedId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${memberJwt}` },
    });
    expect(memberDeniedDefault.status).toBe(404);

    await db.execute('UPDATE shared_context_projections SET user_id = $1 WHERE id = $2', [OUTSIDER, activeAllowedId]);
    const policyDeniedOwner = await app.request(`/api/memory/projection-owner?projectionId=${activeAllowedId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(policyDeniedOwner.status).toBe(404);
    const policyDeniedSources = await app.request(`/api/memory/sources?serverId=${SRV_PRIV}&projectionId=${activeAllowedId}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(policyDeniedSources.status).toBe(404);
  });

  it('counterexample (Round 3 P0 #3-#8): exact workspace/scope bindings, server baseline secret redaction, paginated post-LIMIT ACL with unmanaged OSS domain, and admin_only raw-source gate', async () => {
    const now = Date.now();
    // P0 #3 & #4: Workspace isolation & exact enrollment scope binding (WS-A inactive vs WS-B active)
    const wsOther = `ws-r3-other-${tag}`;
    await db.execute(
      'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [wsOther, ENT_ID, 'WS R3 Other', OWNER, now],
    );
    await db.execute(
      `INSERT INTO shared_project_enrollments (id, enterprise_id, workspace_id, canonical_repo_id, display_name, scope, status, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'R3 Repo', 'workspace_shared', 'active', $5, $6, $6)`,
      [`enr-r3-other-${tag}`, ENT_ID, wsOther, REPO_KEY, OWNER, now],
    );
    // Reject scope mismatch ('org_shared' against 'workspace_shared' enrollment) & reject unknown workspace ('ws-missing')
    const scopeMismatchWrite = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({
        namespace: { scope: 'org_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: wsOther },
        projections: [{
          id: `p-r3-mismatch-${tag}`,
          namespace: { scope: 'org_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: wsOther },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['e1'],
          summary: 'Should not write',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(scopeMismatchWrite.status).toBe(403);
    expect(await db.queryOne('SELECT id FROM shared_context_projections WHERE id = $1', [`p-r3-mismatch-${tag}`])).toBeNull();

    // P0 #5: Baseline redactSensitiveText strips synthetic password= in summary, content.text, durableSignals, content_hash
    const pSecret = `p-r3-secret-${tag}`;
    const pOwnerReplacement = `p-r3-owner-rep-${tag}`;
    const secWriteRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({
        namespace: { scope: 'workspace_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: wsOther },
        projections: [
          {
            id: pSecret,
            namespace: { scope: 'workspace_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: wsOther },
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds: ['e-sec'],
            summary: 'DB config password=SuperSecretPg99! keep this',
            content: {
              text: 'Detail password=SuperSecretPg99! here',
              durableSignals: { decisions: ['Avoid password=SuperSecretPg99!'], constraints: [] },
            },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: pOwnerReplacement,
            namespace: { scope: 'workspace_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: wsOther },
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds: ['e-rep'],
            summary: 'Clean replacement owned by OWNER',
            content: { text: 'Clean replacement' },
            createdAt: now + 1,
            updatedAt: now + 1,
          },
        ],
      }),
    });
    expect(secWriteRes.status).toBe(200);
    expect(await secWriteRes.json()).toMatchObject({ ok: true, acceptedIds: [pSecret, pOwnerReplacement] });
    const storedSecretRow = await db.queryOne<{ summary: string; content_json: unknown; content_hash: string }>(
      'SELECT summary, content_json, content_hash FROM shared_context_projections WHERE id = $1',
      [pSecret],
    );
    expect(storedSecretRow?.summary).toContain('[REDACTED:password]');
    expect(storedSecretRow?.summary).not.toContain('SuperSecretPg99');
    expect(JSON.stringify(storedSecretRow?.content_json)).not.toContain('SuperSecretPg99');

    // P0 #3: Reassign pOwnerReplacement owner to OWNER; author-only member policy still lets MEMBER supersede MEMBER's pSecret
    // with OWNER's readable active pOwnerReplacement in wsOther (while inactive wsOther blocks!)
    await db.execute('UPDATE shared_context_projections SET user_id = $1 WHERE id = $2', [OWNER, pOwnerReplacement]);
    await db.execute("UPDATE shared_project_enrollments SET status = 'pending_removal' WHERE id = $1", [`enr-r3-other-${tag}`]);
    const inactiveWsSupersede = await app.request(`/api/shared-context/memory/${pSecret}/retire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: pOwnerReplacement }),
    });
    // WS-A (`enr-ok-${tag}`) is still active on the same REPO_KEY, yet WS-other is pending_removal -> MUST fail 409!
    expect(inactiveWsSupersede.status).toBe(409);

    await db.execute("UPDATE shared_project_enrollments SET status = 'active' WHERE id = $1", [`enr-r3-other-${tag}`]);
    const crossAuthorReplacementOk = await app.request(`/api/shared-context/memory/${pSecret}/retire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: pOwnerReplacement }),
    });
    expect(crossAuthorReplacementOk.status).toBe(200);

    // P0 #6: Pagination past >5 top denied rows at limit=1 + unmanaged OSS team coexistence
    const ossTeam = `oss-team-${tag}`;
    await db.execute("INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'pro', $4)", [ossTeam, `OSS-${tag}`, MEMBER, now]);
    await db.execute("INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)", [ossTeam, MEMBER, now]);
    const ossProjId = `p-oss-${tag}`;
    const olderAllowedId = `p-r3-older-ok-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Paginatedneedle older authorized row', '{}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($8, $2, 'project_shared', $9, NULL, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Paginatedneedle unmanaged OSS team row', '{}'::jsonb, 'user_note', 'active', $10, $10, $10)`,
      [olderAllowedId, SRV_PRIV, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now - 10_000, ossProjId, ossTeam, now - 5_000],
    );
    for (let i = 0; i < 6; i += 1) {
      await db.execute(
        `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
         VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Paginatedneedle denied top row', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
        [`p-r3-denied-${i}-${tag}`, SRV_PRIV, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now + 100 + i],
      );
    }

    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveAuthorizedSharedMemoryScopes: async (_db, ctx) => ({
        enterpriseIds: [ENT_ID],
        allowedTeamIds: [WS_ALLOWED, wsOther],
        allowedScopes: ['project_shared', 'workspace_shared'],
        managedEnterpriseIds: [ENT_ID],
        adminEnterpriseIds: ctx.actorUserId === OWNER ? [ENT_ID] : [],
        rawSourcePolicyByScope: { workspace_shared: 'admin_only', project_shared: 'owner_only' },
        canAccessProjection: (row) => row.id === olderAllowedId || row.id === pOwnerReplacement,
      }),
    }));

    const searchLimit1 = await app.request('/api/shared-context/memory/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Paginatedneedle', scope: 'shared', projectId: REPO_KEY, limit: 1 }),
    });
    expect(searchLimit1.status).toBe(200);
    const s1Ids = ((await searchLimit1.json()) as { results: Array<{ id: string }> }).results.map((r) => r.id);
    // Must contain BOTH olderAllowedId (paginated past 6 denied rows) or ossProjId (unmanaged OSS team!), never dropped!
    expect(s1Ids.length).toBe(1);
    expect([olderAllowedId, ossProjId]).toContain(s1Ids[0]);

    // Specifically query enterprise recall limit=1: MUST still find olderAllowedId / ossProjId past 6 newer denied rows
    const recallLimit1 = await app.request(`/api/shared-context/${SRV_SHARED}/shared-context/memory/recall`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({ query: 'Paginatedneedle', projectId: REPO_KEY, limit: 1 }),
    });
    expect(recallLimit1.status).toBe(200);
    const r1Body = await recallLimit1.json() as { results: Array<{ id: string }> };
    expect(r1Body.results.some((r) => r.id === olderAllowedId || r.id === ossProjId)).toBe(true);

    // P0 #8: admin_only on workspace_shared allows OWNER (admin) and denies MEMBER even when MEMBER can summarize it
    const memberAdminOnlyDeny = await app.request(`/api/memory/projection-owner?projectionId=${pOwnerReplacement}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${memberJwt}` },
    });
    expect(memberAdminOnlyDeny.status).toBe(404);
    const ownerAdminOnlyAllow = await app.request(`/api/memory/projection-owner?projectionId=${pOwnerReplacement}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(ownerAdminOnlyAllow.status).toBe(200);
  });

  it('counterexample (Unit A Round 4): NULL-strict retire, team_members/scopeMismatch/atomic rollback, >2050 pagination, retire WS broadcast, and admin_only author read', async () => {
    const now = Date.now();
    const { WsBridge } = await import('../src/ws/bridge.js');

    // P0 #3: Strict NULL-safe enrollment check in retireSharedContextProjectionInTx:
    // WS-specific projection whose WS enrollment is pending_removal MUST fail 409 even when an enterprise-wide NULL enrollment on same REPO_KEY is active!
    const wsNullTest = `p1-ws-r4null-${tag}`;
    const pWsStrictTarget = `p-r4-strict-${tag}`;
    const pWsStrictRepl = `p-r4-strict-repl-${tag}`;
    const pEntWideRepl = `p-r4-repl-${tag}`;
    await db.execute(
      'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [wsNullTest, ENT_ID, 'WS Strict Retire', OWNER, now],
    );
    await db.execute(
      `INSERT INTO shared_project_enrollments (id, enterprise_id, workspace_id, canonical_repo_id, display_name, scope, status, created_by, created_at, updated_at)
       VALUES ($1, $2, NULL, $3, 'Ent Wide Active', 'project_shared', 'active', $4, $5, $5),
              ($6, $2, $7, $3, 'WS Pending Removal', 'project_shared', 'pending_removal', $4, $5, $5)`,
      [`enr-r4-entnull-${tag}`, ENT_ID, REPO_KEY, OWNER, now, `enr-r4-wspend-${tag}`, wsNullTest],
    );
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Strict target', '{}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($8, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Strict WS replacement', '{}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($9, $2, 'project_shared', $3, NULL, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Ent replacement', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [pWsStrictTarget, SRV_SHARED, ENT_ID, wsNullTest, OWNER, REPO_KEY, now, pWsStrictRepl, pEntWideRepl],
    );
    const strictRetireRes = await app.request(`/api/shared-context/memory/${pWsStrictTarget}/retire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'supersede', supersededById: pWsStrictRepl }),
    });
    expect(strictRetireRes.status).toBe(409);
    const stillActiveRow = await db.queryOne<{ status: string }>('SELECT status FROM shared_context_projections WHERE id = $1', [pWsStrictTarget]);
    expect(stillActiveRow?.status).toBe('active');

    // P0 #4: Unmanaged daemon (SRV_PRIV team_id IS NULL) posting into ENT_ID when actor OUTSIDER is NOT a team_members member -> 403!
    const outsiderRes = await app.request(`/api/server/${SRV_PRIV}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_PRIV, TOK_PRIV, OUTSIDER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: `p-r4-outsider-${tag}`,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['ev-o'],
          summary: 'Outsider should be rejected',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(outsiderRes.status).toBe(403);

    // P0 #4: Plugin rewriting scope vs enrollment.scope mismatch -> 403 namespace_scope_mismatch
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveSharedContextNamespace: async () => ({
        enterpriseId: ENT_ID,
        workspaceId: WS_ALLOWED,
        scope: 'workspace_shared',
      }),
    }));
    const mismatchRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: `p-r4-mismatch-${tag}`,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['ev-m'],
          summary: 'Scope mismatch row',
          content: {},
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    expect(mismatchRes.status).toBe(403);
    expect(await mismatchRes.json()).toMatchObject({ error: 'namespace_scope_mismatch' });
    __setLoadedEnterpriseServerPluginForTests(null);

    // P0 #1: Dedicated /shared-context/supersede atomic tx -> failing target leaves ZERO new rows, AND /processed rejects supersedeTargetId
    const pAtomicNew = `p-r4-atomic-new-${tag}`;
    const pAtomicBadTarget = `p-r4-nonexistent-${tag}`;
    const processedRejectedRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projections: [{
          id: pAtomicNew,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['ev-at-rej'],
          summary: 'Rejected legacy supersede via processed',
          content: {},
          createdAt: now,
          updatedAt: now,
          supersedeTargetId: pAtomicBadTarget,
        }],
      }),
    });
    expect(processedRejectedRes.status).toBe(400);
    expect(await processedRejectedRes.json()).toMatchObject({ error: 'atomic_supersede_endpoint_required' });

    const atomicFailRes = await app.request(`/api/server/${SRV_SHARED}/shared-context/supersede`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER),
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        projection: {
          id: pAtomicNew,
          namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['ev-at'],
          summary: 'Atomic fail rollback row',
          content: {},
          createdAt: now,
          updatedAt: now,
        },
        supersedeTargetId: pAtomicBadTarget,
      }),
    });
    expect(atomicFailRes.status).toBe(404);
    const leakedAtomicNew = await db.queryOne('SELECT id FROM shared_context_projections WHERE id = $1', [pAtomicNew]);
    expect(leakedAtomicNew).toBeNull();

    // P0 #5: Adaptive unbounded pagination past >2050 denied rows at limit=1!
    const oldAnchorId = `p-r4-anchor-2050-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Deep2050needle older authorized row', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [oldAnchorId, SRV_PRIV, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now - 200_000],
    );
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       SELECT 'p-r4-flood-' || g || '-' || $1, $2, 'project_shared', $3, $4, $5, $6, 'recent_summary', '["ev"]'::jsonb, 'Deep2050needle denied noise ' || g, '{}'::jsonb, 'user_note', 'active', $7::bigint + g, $7::bigint + g, $7::bigint + g
       FROM generate_series(1, 2050) AS g`,
      [tag, SRV_PRIV, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now + 500],
    );

    // P0 #7: Author of workspace_shared row (MEMBER, non-admin!) reads own raw owner under admin_only, while non-author non-admin still gets 404
    const pMemberAuthoredAdminScope = `p-r4-adminonly-member-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'workspace_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev"]'::jsonb, 'Author readable in admin_only', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [pMemberAuthoredAdminScope, SRV_PRIV, ENT_ID, WS_ALLOWED, MEMBER, REPO_KEY, now],
    );
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveAuthorizedSharedMemoryScopes: async (_db, ctx) => ({
        enterpriseIds: [ENT_ID],
        allowedTeamIds: [WS_ALLOWED],
        allowedScopes: ['project_shared', 'workspace_shared'],
        managedEnterpriseIds: [ENT_ID],
        adminEnterpriseIds: ctx.actorUserId === OWNER ? [ENT_ID] : [],
        rawSourcePolicyByScope: { workspace_shared: 'admin_only', project_shared: 'owner_only' },
        canAccessProjection: (row) => row.id === oldAnchorId || row.id === pMemberAuthoredAdminScope,
      }),
    }));

    const deepSearch = await app.request('/api/shared-context/memory/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Deep2050needle', scope: 'shared', projectId: REPO_KEY, limit: 1 }),
    });
    expect(deepSearch.status).toBe(200);
    const deepIds = ((await deepSearch.json()) as { results: Array<{ id: string }> }).results.map((r) => r.id);
    expect(deepIds).toEqual([oldAnchorId]);

    const memberAuthorRead = await app.request(`/api/memory/projection-owner?projectionId=${pMemberAuthoredAdminScope}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${memberJwt}` },
    });
    expect(memberAuthorRead.status).toBe(200);
    const ownerAdminRead = await app.request(`/api/memory/projection-owner?projectionId=${pMemberAuthoredAdminScope}&projectId=${encodeURIComponent(REPO_KEY)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(ownerAdminRead.status).toBe(200);

    // /retire broadcasts { reason, memoryId, projectId, scope, enterpriseId } without initiator actorUserId so all readers invalidate
    __setLoadedEnterpriseServerPluginForTests(null);
    const broadcastPayloads: Array<{ userId: string; type: string; payload: Record<string, unknown> }> = [];
    const bridgeSpy = vi.spyOn(WsBridge, 'broadcastToUserDaemonsStrict').mockImplementation(
      async (userId: string, type: string, payload: unknown) => {
        broadcastPayloads.push({ userId, type, payload: (payload ?? {}) as Record<string, unknown> });
        return 1;
      },
    );
    try {
      const retireBroadcastRes = await app.request(`/api/shared-context/memory/${pEntWideRepl}/retire`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete' }),
      });
      expect(retireBroadcastRes.status).toBe(200);
      expect(broadcastPayloads.some((b) => (
        b.type === 'shared_context.acl_invalidated'
        && b.userId === MEMBER
        && b.payload.memoryId === pEntWideRepl
        && b.payload.projectId === REPO_KEY
        && b.payload.scope === 'project_shared'
        && b.payload.enterpriseId === ENT_ID
        && !('actorUserId' in b.payload)
      ))).toBe(true);
    } finally {
      bridgeSpy.mockRestore();
    }
  }, 30_000);

  it('counterexample (Round 6 Unit A P0 #1/#2/#3): dedicated /supersede endpoint + retry, NULL workspaceId removal event, initiator-free ACL broadcast, and cross-pod PG NOTIFY/LISTEN + shared host delivery', async () => {
    const now = Date.now();
    const { WsBridge } = await import('../src/ws/bridge.js');
    const { DaemonPodRebalancer } = await import('../src/ws/daemon-pod-rebalance.js');
    const { lockSharedProjectionsByIdsInOrder, deliverSharedContextAclInvalidatedLocally } = await import('../src/util/memory-delete.js');

    // 1. Atomic supersede on dedicated POST /api/server/:id/shared-context/supersede, reverse-ID lock ordering, and lost-ACK retry
    const lockA = `a-r5-lock-${tag}`;
    const lockB = `z-r5-lock-${tag}`;
    const replIdempotent = `p-r5-supersede-repl-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev1"]'::jsonb, 'Lock target A', '{}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($8, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev2"]'::jsonb, 'Lock target B', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [lockA, SRV_SHARED, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now, lockB],
    );

    const [order1, order2] = await Promise.all([
      db.transaction(async (tx) => (await lockSharedProjectionsByIdsInOrder(tx, [lockA, lockB])).map((r) => r.id)),
      db.transaction(async (tx) => (await lockSharedProjectionsByIdsInOrder(tx, [lockB, lockA])).map((r) => r.id)),
    ]);
    expect(order1).toEqual([lockA, lockB]);
    expect(order2).toEqual([lockA, lockB]);

    const atomicBody = JSON.stringify({
      namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
      projection: {
        id: replIdempotent,
        namespace: { scope: 'project_shared', projectId: REPO_KEY, enterpriseId: ENT_ID, workspaceId: WS_ALLOWED },
        class: 'durable_memory_candidate',
        origin: 'user_note',
        sourceEventIds: ['ev-r5-sup'],
        summary: 'Atomic replacement round 6',
        content: { text: 'Atomic replacement round 6' },
        createdAt: now,
        updatedAt: now,
      },
      supersedeTargetId: lockA,
    });
    const sup1 = await app.request(`/api/server/${SRV_SHARED}/shared-context/supersede`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER),
      body: atomicBody,
    });
    expect(sup1.status).toBe(200);
    expect(await sup1.json()).toMatchObject({ ok: true, acceptedIds: [replIdempotent], retiredIds: [lockA] });

    const supRetry = await app.request(`/api/server/${SRV_SHARED}/shared-context/supersede`, {
      method: 'POST',
      headers: daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER),
      body: atomicBody,
    });
    expect(supRetry.status).toBe(200);
    expect(await supRetry.json()).toMatchObject({ ok: true, acceptedIds: [replIdempotent], retiredIds: [lockA] });

    const lockARow = await db.queryOne<{ status: string; superseded_by_id: string | null }>(
      'SELECT status, superseded_by_id FROM shared_context_projections WHERE id = $1',
      [lockA],
    );
    expect(lockARow).toEqual({ status: 'archived', superseded_by_id: replIdempotent });

    // 2. Round 6 P0 #2 & #3:
    //    - Admin DELETE /enterprises/:id/memory/:id omits `actorUserId` so MEMBER's reader daemon aborts & purges!
    //    - POST /projects/:enrollmentId/remove on NULL workspace emits `workspaceId: null` explicitly!
    //    - Real PG NOTIFY -> LISTEN crosses pods (Pod A -> Pod B `DaemonPodRebalancer`) AND delivers to a third-party shared host in `machine_groups`!
    const THIRD_PARTY = `usr-r6-3p-${tag}`;
    const SRV_REMOTE_POD_MEMBER = `srv-r6-mem-podb-${tag}`;
    const SRV_REMOTE_POD_3P_SHARED = `srv-r6-3p-shared-${tag}`;
    await db.execute(
      `INSERT INTO users (id, username, email, status, created_at) VALUES ($1, $2, $3, 'active', $4) ON CONFLICT DO NOTHING`,
      [THIRD_PARTY, `r6_3p_${tag}`, `r6_3p_${tag}@example.com`, now],
    );
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $2, 'Member PodB', 'h1', NULL, 'full', $5),
              ($3, $4, 'ThirdParty Shared Host', 'h2', $6, 'full', $5)`,
      [SRV_REMOTE_POD_MEMBER, MEMBER, SRV_REMOTE_POD_3P_SHARED, THIRD_PARTY, now, ENT_ID],
    );
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [SRV_REMOTE_POD_3P_SHARED, ENT_ID, now],
    );

    const podBNotifications: Array<{ payload: Record<string, unknown>; serverDelivered: string[] }> = [];
    const podBRebalancer = new DaemonPodRebalancer({
      podId: () => `pod-b-${tag}`,
      deliverSharedContextAcl: async (targetDb, payload, extraUserIds, extraTeamIds) => {
        const sentToServers: string[] = [];
        const makeMockBridge = (srvId: string, ownerUserId: string) => ({
          serverId: srvId,
          authenticated: true,
          daemonWs: { readyState: 1 },
          db: targetDb,
          daemonNodeRole: 'full',
          daemonOwnerUserId: ownerUserId,
          sendToDaemon: (msg: string) => {
            sentToServers.push(`${srvId}:${msg}`);
          },
        });
        const origGetAll = WsBridge.getAll;
        const origBroadcastUser = WsBridge.broadcastToUserDaemonsStrict;
        const origBroadcastServer = WsBridge.broadcastToServerDaemonsStrict;
        const podBridges = new Map([
          [SRV_REMOTE_POD_MEMBER, makeMockBridge(SRV_REMOTE_POD_MEMBER, MEMBER)],
          [SRV_REMOTE_POD_3P_SHARED, makeMockBridge(SRV_REMOTE_POD_3P_SHARED, THIRD_PARTY)],
        ]);
        (WsBridge as unknown as { getAll: () => unknown }).getAll = () => podBridges;
        (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = async (uid, ev, data) => {
          const msg = JSON.stringify({ ...(data as Record<string, unknown>), type: ev });
          let count = 0;
          for (const br of podBridges.values()) {
            if (br.daemonOwnerUserId === uid) {
              br.sendToDaemon(msg);
              count += 1;
            }
          }
          return count;
        };
        (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = (sids, ev, data) => {
          const msg = JSON.stringify({ ...(data as Record<string, unknown>), type: ev });
          let count = 0;
          for (const sid of sids) {
            const br = podBridges.get(sid);
            if (br) {
              br.sendToDaemon(msg);
              count += 1;
            }
          }
          return count;
        };
        try {
          await deliverSharedContextAclInvalidatedLocally(targetDb, payload as never, extraUserIds, extraTeamIds);
        } finally {
          (WsBridge as unknown as { getAll: typeof WsBridge.getAll }).getAll = origGetAll;
          (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = origBroadcastUser;
          (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = origBroadcastServer;
        }
        podBNotifications.push({ payload, serverDelivered: sentToServers });
      },
    });
    await podBRebalancer.start(process.env.TEST_DATABASE_URL!, db);
    expect(podBRebalancer.isPgListening()).toBe(true);

    const entBroadcasts: Array<{ userId: string; type: string; payload: Record<string, unknown> }> = [];
    const bridgeSpy = vi.spyOn(WsBridge, 'broadcastToUserDaemonsStrict').mockImplementation(
      async (userId: string, type: string, payload: unknown) => {
        entBroadcasts.push({ userId, type, payload: (payload ?? {}) as Record<string, unknown> });
        return 1;
      },
    );
    try {
      const delRes = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${lockB}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(delRes.status).toBe(200);
      expect(entBroadcasts.some((b) => (
        b.type === 'shared_context.acl_invalidated'
        && b.userId === MEMBER
        && b.payload.reason === 'enterprise_memory_deleted'
        && b.payload.memoryId === lockB
        && b.payload.enterpriseId === ENT_ID
        && b.payload.projectId === REPO_KEY
        && !('actorUserId' in b.payload)
      ))).toBe(true);

      // Wait briefly for real PG NOTIFY -> LISTEN delivery on Pod B
      for (let i = 0; i < 30 && podBNotifications.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(podBNotifications.length).toBeGreaterThanOrEqual(1);
      const podBDel = podBNotifications.find((n) => n.payload.memoryId === lockB);
      expect(podBDel).toBeDefined();
      expect(podBDel!.payload.actorUserId).toBeUndefined();
      expect(podBDel!.serverDelivered.some((s) => s.startsWith(`${SRV_REMOTE_POD_MEMBER}:`))).toBe(true);
      expect(podBDel!.serverDelivered.some((s) => s.startsWith(`${SRV_REMOTE_POD_3P_SHARED}:`))).toBe(true);

      // NULL workspace enrollment removal emits explicit `workspaceId: null`
      const enrNullRemId = `enr-r6-null-rem-${tag}`;
      await db.execute(
        `INSERT INTO shared_project_enrollments (id, enterprise_id, workspace_id, canonical_repo_id, display_name, scope, status, created_by, created_at, updated_at)
         VALUES ($1, $2, NULL, $3, 'Null Ws Enroll', 'project_shared', 'active', $4, $5, $5)`,
        [enrNullRemId, ENT_ID, `${REPO_KEY}-null-ws`, OWNER, now],
      );
      const nullRemRes = await app.request(`/api/shared-context/projects/${enrNullRemId}/remove`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(nullRemRes.status).toBe(200);
      expect(entBroadcasts.some((b) => (
        b.type === 'shared_context.acl_invalidated'
        && b.userId === MEMBER
        && b.payload.reason === 'project_removed'
        && b.payload.enterpriseId === ENT_ID
        && 'workspaceId' in b.payload
        && b.payload.workspaceId === null
        && b.payload.projectId === `${REPO_KEY}-null-ws`
      ))).toBe(true);
    } finally {
      bridgeSpy.mockRestore();
      await podBRebalancer.stop();
    }
  }, 30_000);

  it('counterexample (Round 6 P0 #1): durable ACL invalidation outbox recovers missed deliveries across paused PG LISTEN and startup race', async () => {
    const now = Date.now();
    const { Client } = await import('pg');
    const { WsBridge } = await import('../src/ws/bridge.js');
    const { DaemonPodRebalancer } = await import('../src/ws/daemon-pod-rebalance.js');
    const { deliverSharedContextAclInvalidatedLocally } = await import('../src/util/memory-delete.js');

    const memOutbox = `p-r7-outbox-${tag}`;
    const memBootRace = `p-r7-boot-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev1"]'::jsonb, 'Paused LISTEN target', '{}'::jsonb, 'user_note', 'active', $7, $7, $7),
              ($8, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev2"]'::jsonb, 'Startup race target', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [memOutbox, SRV_SHARED, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now, memBootRace],
    );

    const srvPodB = `srv-r7-podb-${tag}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $2, 'PodB Outbox Host', 'h-r7', NULL, 'full', $3)
       ON CONFLICT (id) DO NOTHING`,
      [srvPodB, MEMBER, now],
    );

    const deliveredPaused: string[] = [];
    let holdReconnect = false;
    let activePgClient: InstanceType<typeof Client> | null = null;

    const deliverViaBridges = async (
      targetDb: Database,
      payload: Record<string, unknown>,
      extraUserIds: string[],
      extraTeamIds: string[],
      sink: string[],
    ) => {
      const makeMockBridge = (srvId: string, ownerUserId: string) => ({
        serverId: srvId,
        authenticated: true,
        daemonAuthenticatedAt: now - 500,
        daemonWs: { readyState: 1 },
        db: targetDb,
        daemonNodeRole: 'full',
        daemonOwnerUserId: ownerUserId,
        sendToDaemon: (msg: string) => {
          sink.push(`${srvId}:${msg}`);
        },
      });
      const origGetAll = WsBridge.getAll;
      const origBroadcastUser = WsBridge.broadcastToUserDaemonsStrict;
      const origBroadcastServer = WsBridge.broadcastToServerDaemonsStrict;
      const podBridges = new Map([[srvPodB, makeMockBridge(srvPodB, MEMBER)]]);
      (WsBridge as unknown as { getAll: () => unknown }).getAll = () => podBridges;
      (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = async (uid, ev, data) => {
        const msg = JSON.stringify({ ...(data as Record<string, unknown>), type: ev });
        let count = 0;
        for (const br of podBridges.values()) {
          if (br.daemonOwnerUserId === uid) {
            br.sendToDaemon(msg);
            count += 1;
          }
        }
        return count;
      };
      (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = (sids, ev, data) => {
        const msg = JSON.stringify({ ...(data as Record<string, unknown>), type: ev });
        let count = 0;
        for (const sid of sids) {
          const br = podBridges.get(sid);
          if (br) {
            br.sendToDaemon(msg);
            count += 1;
          }
        }
        return count;
      };
      try {
        await deliverSharedContextAclInvalidatedLocally(targetDb, payload as never, extraUserIds, extraTeamIds);
      } finally {
        (WsBridge as unknown as { getAll: typeof WsBridge.getAll }).getAll = origGetAll;
        (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = origBroadcastUser;
        (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = origBroadcastServer;
      }
    };

    const podBOutbox = new DaemonPodRebalancer({
      podId: () => `pod-b-outbox-${tag}`,
      aclPollMs: 40,
      pgClientFactory: (connectionString) => {
        const client = new Client({ connectionString });
        activePgClient = client;
        return {
          connect: async () => {
            if (holdReconnect) throw new Error('simulated LISTEN pause');
            await client.connect();
          },
          query: (sql: string) => client.query(sql),
          on: (event: string, listener: (...args: any[]) => void) => {
            client.on(event as never, listener as never);
          },
          end: async () => {
            await client.end().catch(() => {});
          },
        };
      },
      deliverSharedContextAcl: async (targetDb, payload, extraUserIds, extraTeamIds) => {
        await deliverViaBridges(targetDb, payload, extraUserIds, extraTeamIds, deliveredPaused);
      },
    });

    await podBOutbox.start(process.env.TEST_DATABASE_URL!, db);
    try {
      expect(podBOutbox.isPgListening()).toBe(true);

      // Pause/disconnect LISTEN on Pod B while Pod B's daemon WS stays connected
      holdReconnect = true;
      await activePgClient!.end();
      for (let i = 0; i < 40 && podBOutbox.isPgListening(); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(podBOutbox.isPgListening()).toBe(false);

      // Delete on Pod A while Pod B LISTEN is offline — PG NOTIFY alone would silently drop this!
      const resPaused = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${memOutbox}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(resPaused.status).toBe(200);

      for (let i = 0; i < 60 && !deliveredPaused.some((m) => m.includes(memOutbox)); i++) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(podBOutbox.isPgListening()).toBe(false);
      expect(deliveredPaused.some((m) => m.includes(memOutbox) && m.includes('shared_context.acl_invalidated'))).toBe(true);
    } finally {
      await podBOutbox.stop();
    }

    // Part B: Startup race — daemon WS authenticated BEFORE Pod B finishes start() catchup registration
    const deliveredBoot: string[] = [];
    const origGetAll = WsBridge.getAll;
    const preBootConnectedAt = Date.now() - 250;
    const preBootBridges = new Map([[srvPodB, {
      serverId: srvPodB,
      authenticated: true,
      daemonAuthenticatedAt: preBootConnectedAt,
      daemonWs: { readyState: 1 },
      db,
      daemonNodeRole: 'full',
      daemonOwnerUserId: MEMBER,
      sendToDaemon: (msg: string) => {
        deliveredBoot.push(`${srvPodB}:${msg}`);
      },
    }]]);
    const podBBoot = new DaemonPodRebalancer({
      podId: () => `pod-b-boot-${tag}`,
      aclPollMs: 40,
      deliverSharedContextAcl: async (targetDb, payload, extraUserIds, extraTeamIds) => {
        await deliverViaBridges(targetDb, payload, extraUserIds, extraTeamIds, deliveredBoot);
      },
    });
    try {
      // Commit delete on Pod A BEFORE Pod B starts its receiver lease or LISTEN!
      const resBoot = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${memBootRace}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(resBoot.status).toBe(200);
      expect(deliveredBoot.some((m) => m.includes(memBootRace))).toBe(false);

      (WsBridge as unknown as { getAll: () => unknown }).getAll = () => preBootBridges;
      await podBBoot.start(process.env.TEST_DATABASE_URL!, db);
      for (let i = 0; i < 60 && !deliveredBoot.some((m) => m.includes(memBootRace)); i++) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(deliveredBoot.some((m) => m.includes(memBootRace) && m.includes('shared_context.acl_invalidated'))).toBe(true);
    } finally {
      (WsBridge as unknown as { getAll: typeof WsBridge.getAll }).getAll = origGetAll;
      await podBBoot.stop();
    }
  }, 30_000);

  it('counterexample (Round 6 P0 #2): hierarchy forward delete & reverse sub-department revocation notify sub-department readers and sub-department shared hosts with canonical root enterpriseId', async () => {
    const now = Date.now();
    const { WsBridge } = await import('../src/ws/bridge.js');
    const { applyMachineGroupInvalidation } = await import('../src/ws/machine-group-revalidation.js');

    const TEAM_B = `p1-r7-deptb-${tag}`;
    const SUB_READER = `p1-r7-subreader-${tag}`;
    const SUB_HOST_OWNER = `p1-r7-subhost-owner-${tag}`;
    const SRV_SUB_HOST = `p1-r7-subhost-${tag}`;
    const memHier = `p-r7-hier-${tag}`;

    await db.execute(
      `INSERT INTO users (id, username, email, status, created_at)
       VALUES ($1, $2, $3, 'active', $7),
              ($4, $5, $6, 'active', $7)
       ON CONFLICT (id) DO NOTHING`,
      [SUB_READER, `r7_sub_${tag}`, `r7_sub_${tag}@example.com`, SUB_HOST_OWNER, `r7_sh_${tag}`, `r7_sh_${tag}@example.com`, now],
    );
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, 'Dept B', $2, 'enterprise', $3) ON CONFLICT (id) DO NOTHING`,
      [TEAM_B, OWNER, now],
    );
    // SUB_READER belongs ONLY to child department TEAM_B (NOT ENT_ID directly!)
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING`,
      [TEAM_B, SUB_READER, now],
    );
    // SRV_SUB_HOST is bound ONLY to child department TEAM_B in machine_groups (owned by SUB_HOST_OWNER)
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $2, 'SubDept Host', 'h-r7-sub', $3, 'full', $4)
       ON CONFLICT (id) DO NOTHING`,
      [SRV_SUB_HOST, SUB_HOST_OWNER, TEAM_B, now],
    );
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [SRV_SUB_HOST, TEAM_B, now],
    );
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev-h"]'::jsonb, 'Hierarchy shared row', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [memHier, SRV_SHARED, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now],
    );

    const userDeliveries: Array<{ userId: string; type: string; payload: Record<string, unknown> }> = [];
    const serverDeliveries: Array<{ serverIds: string[]; type: string; payload: Record<string, unknown> }> = [];

    const origGetAll = WsBridge.getAll;
    const origBroadcastUser = WsBridge.broadcastToUserDaemonsStrict;
    const origBroadcastServer = WsBridge.broadcastToServerDaemonsStrict;
    const bridges = new Map([
      [SRV_SUB_HOST, {
        serverId: SRV_SUB_HOST,
        authenticated: true,
        daemonWs: { readyState: 1 },
        db,
        daemonNodeRole: 'full',
        daemonOwnerUserId: SUB_HOST_OWNER,
        sendToDaemon: () => {},
        revalidateShareSocketsForUser: async () => {},
        revalidateMachineGroupAccess: async () => {},
        revalidateStandardBrowserSockets: async () => {},
      }],
    ]);
    (WsBridge as unknown as { getAll: () => unknown }).getAll = () => bridges;
    (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = async (uid, ev, data) => {
      userDeliveries.push({ userId: uid, type: ev, payload: (data ?? {}) as Record<string, unknown> });
      return 1;
    };
    (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = (sids, ev, data) => {
      const list = Array.from(sids);
      serverDeliveries.push({ serverIds: list, type: ev, payload: (data ?? {}) as Record<string, unknown> });
      return list.length;
    };

    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      resolveTeamHierarchyScope: async (_db, teamIds) => {
        const ancestors = new Set(teamIds);
        const descendants = new Set(teamIds);
        if (teamIds.includes(ENT_ID)) descendants.add(TEAM_B);
        if (teamIds.includes(TEAM_B)) ancestors.add(ENT_ID);
        return { ancestorTeamIds: [...ancestors], descendantTeamIds: [...descendants] };
      },
      resolveAuthorizedSharedMemoryScopes: async (_db, ctx) => {
        if (ctx.userId === SUB_READER || ctx.userId === OWNER || ctx.userId === MEMBER) {
          return {
            enterpriseIds: [ENT_ID],
            allowedTeamIds: [WS_ALLOWED],
            allowedScopes: ['project_shared'],
            managedEnterpriseIds: [ENT_ID],
            adminEnterpriseIds: ctx.userId === OWNER ? [ENT_ID] : [],
          };
        }
        return { enterpriseIds: [], allowedTeamIds: [], allowedScopes: [] };
      },
      resolveSharedContextAclInvalidationTargets: async (_db, ctx) => {
        const teams = new Set(ctx.teamIds);
        if (ctx.enterpriseId === ENT_ID) teams.add(TEAM_B);
        if (teams.has(TEAM_B)) teams.add(ENT_ID);
        return {
          enterpriseIds: [ENT_ID],
          teamIds: [...teams],
          userIds: [],
        };
      },
    }));

    try {
      // Forward delete on root enterprise ENT_ID reaches sub-department-only SUB_READER AND sub-department-only SRV_SUB_HOST
      const delHierRes = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${memHier}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(delHierRes.status).toBe(200);
      expect(userDeliveries.some((d) => (
        d.type === 'shared_context.acl_invalidated'
        && d.userId === SUB_READER
        && d.payload.reason === 'enterprise_memory_deleted'
        && d.payload.enterpriseId === ENT_ID
        && d.payload.memoryId === memHier
      ))).toBe(true);
      expect(serverDeliveries.some((d) => (
        d.type === 'shared_context.acl_invalidated'
        && d.serverIds.includes(SRV_SUB_HOST)
        && d.payload.enterpriseId === ENT_ID
        && d.payload.memoryId === memHier
      ))).toBe(true);

      // Reverse child-department membership revocation on TEAM_B emits canonical root ENT_ID + concrete WS_B (when scoped) or cacheOnly (when ambiguous!)
      userDeliveries.length = 0;
      serverDeliveries.length = 0;
      await applyMachineGroupInvalidation(db, { teamId: TEAM_B, actorId: SUB_READER });

      // Ambiguous (no invalidatedScopes / fullEnterpriseRevoked) emits cacheOnly: true so sibling workspaces keep persistent records until rechecked
      expect(userDeliveries.some((d) => (
        d.type === 'shared_context.acl_invalidated'
        && d.userId === SUB_READER
        && d.payload.reason === 'enterprise_membership_changed'
        && d.payload.enterpriseId === ENT_ID
        && d.payload.actorUserId === SUB_READER
        && d.payload.cacheOnly === true
      ))).toBe(true);
      expect(serverDeliveries.some((d) => (
        d.type === 'shared_context.acl_invalidated'
        && d.serverIds.includes(SRV_SUB_HOST)
        && d.payload.reason === 'enterprise_membership_changed'
        && d.payload.enterpriseId === ENT_ID
        && d.payload.actorUserId === SUB_READER
        && d.payload.cacheOnly === true
      ))).toBe(true);

      // Scoped revocation (plugin provides concrete invalidatedScopes for revoked WS_B while SUB_READER keeps WS_A)
      __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
        resolveTeamHierarchyScope: async (_db, teamIds) => {
          const ancestors = new Set(teamIds);
          const descendants = new Set(teamIds);
          if (teamIds.includes(ENT_ID)) descendants.add(TEAM_B);
          if (teamIds.includes(TEAM_B)) ancestors.add(ENT_ID);
          return { ancestorTeamIds: [...ancestors], descendantTeamIds: [...descendants] };
        },
        resolveSharedContextAclInvalidationTargets: async (_db, ctx) => {
          const teams = new Set(ctx.teamIds);
          if (ctx.enterpriseId === ENT_ID) teams.add(TEAM_B);
          if (teams.has(TEAM_B)) teams.add(ENT_ID);
          return {
            enterpriseIds: [ENT_ID],
            teamIds: [...teams],
            userIds: [],
            invalidatedScopes: [{ enterpriseId: ENT_ID, workspaceId: 'ws-revoked-dept-b' }],
          };
        },
      }));
      userDeliveries.length = 0;
      serverDeliveries.length = 0;
      await applyMachineGroupInvalidation(db, { teamId: TEAM_B, actorId: SUB_READER });
      expect(userDeliveries.some((d) => (
        d.type === 'shared_context.acl_invalidated'
        && d.userId === SUB_READER
        && d.payload.reason === 'enterprise_membership_changed'
        && d.payload.enterpriseId === ENT_ID
        && d.payload.workspaceId === 'ws-revoked-dept-b'
        && d.payload.actorUserId === SUB_READER
        && d.payload.cacheOnly === undefined
      ))).toBe(true);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      (WsBridge as unknown as { getAll: typeof WsBridge.getAll }).getAll = origGetAll;
      (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = origBroadcastUser;
      (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = origBroadcastServer;
    }
  }, 30_000);

  it('counterexample (Round 7 P0 #1): same-origin unacked outbox rows and first-round target-query failures are never acknowledged until delivery succeeds', async () => {
    const now = Date.now();
    const { WsBridge } = await import('../src/ws/bridge.js');
    const { DaemonPodRebalancer } = await import('../src/ws/daemon-pod-rebalance.js');
    const { deliverSharedContextAclInvalidatedLocally } = await import('../src/util/memory-delete.js');
    const { getPodIdentity } = await import('../src/util/pod-identity.js');

    // 1. Committed outbox row whose fast delivery was skipped & originPodId === current Pod MUST still be delivered before ACK
    const localOriginPodId = getPodIdentity();
    const skippedEventId = `evt-r7-skip-${tag}`;
    const skippedMemId = `p-r7-skip-${tag}`;
    const deliveredSameOrigin: string[] = [];

    const srvSameOrigin = `srv-r7-samepod-${tag}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $2, 'SamePod Host', 'h-r7-same', NULL, 'full', $3)
       ON CONFLICT (id) DO NOTHING`,
      [srvSameOrigin, MEMBER, now],
    );

    const samePodRebalancer = new DaemonPodRebalancer({
      podId: () => localOriginPodId,
      aclPollMs: 40,
      deliverSharedContextAcl: async (_targetDb, payload) => {
        deliveredSameOrigin.push(String(payload.memoryId ?? ''));
      },
    });
    const skippedEnvelope = {
      eventId: skippedEventId,
      originPodId: localOriginPodId,
      ts: now,
      payload: {
        reason: 'enterprise_memory_deleted',
        memoryId: skippedMemId,
        projectId: REPO_KEY,
        scope: 'project_shared',
        enterpriseId: ENT_ID,
      },
      extraUserIds: [MEMBER],
      extraTeamIds: [],
    };
    await db.execute(
      `INSERT INTO shared_context_acl_invalidations (id, created_at, payload_json, recipients, acknowledgements)
       VALUES ($1, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint, $2::jsonb, ARRAY[$3]::text[], '{}'::text[])`,
      [skippedEventId, JSON.stringify(skippedEnvelope), samePodRebalancer.getAclReceiverId()],
    );

    await samePodRebalancer.start(process.env.TEST_DATABASE_URL!, db);
    try {
      for (let i = 0; i < 60 && !deliveredSameOrigin.includes(skippedMemId); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(deliveredSameOrigin).toContain(skippedMemId);
      const skippedRow = await db.queryOne<{ acknowledgements: string[] }>(
        'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
        [skippedEventId],
      );
      expect(skippedRow?.acknowledgements).toContain(samePodRebalancer.getAclReceiverId());
    } finally {
      await samePodRebalancer.stop();
    }

    // 2. Same-pod consumer wake + transient target-query failure on round 1 MUST keep outbox UNACKNOWLEDGED, then recover & ACK cleanly on retry
    const memRetry = `p-r7-retry-${tag}`;
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev-r7"]'::jsonb, 'Retry outbox row', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [memRetry, SRV_SHARED, ENT_ID, WS_ALLOWED, OWNER, REPO_KEY, now],
    );

    let failTeamMembers = true;
    let queryFailureCount = 0;
    const deliveredRetry: string[] = [];

    const origGetAll = WsBridge.getAll;
    const origBroadcastUser = WsBridge.broadcastToUserDaemonsStrict;
    const origBroadcastServer = WsBridge.broadcastToServerDaemonsStrict;
    const retryBridges = new Map([
      [srvSameOrigin, {
        serverId: srvSameOrigin,
        authenticated: true,
        daemonAuthenticatedAt: now - 500,
        daemonWs: { readyState: 1 },
        db,
        daemonNodeRole: 'full',
        daemonOwnerUserId: MEMBER,
        sendToDaemon: (msg: string) => {
          deliveredRetry.push(msg);
        },
      }],
    ]);
    (WsBridge as unknown as { getAll: () => unknown }).getAll = () => retryBridges;
    (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = async (uid, ev, data) => {
      const msg = JSON.stringify({ ...(data as Record<string, unknown>), type: ev });
      let count = 0;
      for (const br of retryBridges.values()) {
        if (br.daemonOwnerUserId === uid) {
          br.sendToDaemon(msg);
          count += 1;
        }
      }
      return count;
    };
    (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = () => 0;

    const retryPodRebalancer = new DaemonPodRebalancer({
      podId: () => localOriginPodId,
      aclPollMs: 40,
      deliverSharedContextAcl: async (targetDb, payload, extraUserIds, extraTeamIds) => {
        const faultDb = new Proxy(targetDb, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return async (sql: string, params?: unknown[]) => {
                if (failTeamMembers && sql.includes('FROM team_members')) {
                  queryFailureCount += 1;
                  throw new Error('simulated_team_members_transient_failure');
                }
                return target.query(sql, params);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        }) as Database;
        await deliverSharedContextAclInvalidatedLocally(faultDb, payload as never, extraUserIds, extraTeamIds);
      },
    });

    await retryPodRebalancer.start(process.env.TEST_DATABASE_URL!, db);
    try {
      const delRetryRes = await app.request(`/api/shared-context/enterprises/${ENT_ID}/memory/${memRetry}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(delRetryRes.status).toBe(200);

      for (let i = 0; i < 20 && queryFailureCount < 1; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(queryFailureCount).toBeGreaterThanOrEqual(1);
      expect(deliveredRetry.some((m) => m.includes(memRetry))).toBe(false);

      // Must NOT be acknowledged while delivery failed
      const unackedRow = await db.queryOne<{ id: string; acknowledgements: string[] }>(
        `SELECT id, acknowledgements FROM shared_context_acl_invalidations WHERE payload_json::text LIKE $1 ORDER BY created_at DESC LIMIT 1`,
        [`%${memRetry}%`],
      );
      expect(unackedRow).toBeTruthy();
      expect(unackedRow!.acknowledgements).not.toContain(retryPodRebalancer.getAclReceiverId());

      // Heal transient DB fault -> poll recovers delivery AND then acknowledges
      failTeamMembers = false;
      for (let i = 0; i < 60 && !deliveredRetry.some((m) => m.includes(memRetry)); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(deliveredRetry.some((m) => m.includes(memRetry) && m.includes('shared_context.acl_invalidated'))).toBe(true);

      for (let i = 0; i < 30; i++) {
        const rowAfter = await db.queryOne<{ acknowledgements: string[] }>(
          'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
          [unackedRow!.id],
        );
        if (rowAfter?.acknowledgements.includes(retryPodRebalancer.getAclReceiverId())) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const ackedRow = await db.queryOne<{ acknowledgements: string[] }>(
        'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
        [unackedRow!.id],
      );
      expect(ackedRow?.acknowledgements).toContain(retryPodRebalancer.getAclReceiverId());
    } finally {
      (WsBridge as unknown as { getAll: typeof WsBridge.getAll }).getAll = origGetAll;
      (WsBridge as unknown as { broadcastToUserDaemonsStrict: typeof WsBridge.broadcastToUserDaemonsStrict }).broadcastToUserDaemonsStrict = origBroadcastUser;
      (WsBridge as unknown as { broadcastToServerDaemonsStrict: typeof WsBridge.broadcastToServerDaemonsStrict }).broadcastToServerDaemonsStrict = origBroadcastServer;
      await retryPodRebalancer.stop();
    }
  }, 30_000);

  it('counterexample (Round 8 P0 #1): real WsBridge socket.send failure keeps outbox unacknowledged until retry succeeds', async () => {
    const now = Date.now();
    const { WsBridge } = await import('../src/ws/bridge.js');
    const { DaemonPodRebalancer } = await import('../src/ws/daemon-pod-rebalance.js');
    const { getPodIdentity } = await import('../src/util/pod-identity.js');

    const ENT_R8 = `p1-r8-ent-${tag}`;
    const WS_R8 = `p1-r8-ws-${tag}`;
    const THIRD_PARTY_R8 = `usr-r8-ws3p-${tag}`;
    const SRV_WS_USER = `srv-r8-ws-user-${tag}`;
    const SRV_WS_SHARED = `srv-r8-ws-shared-${tag}`;
    const memWsFail = `p-r8-wsfail-${tag}`;

    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, 'Ent R8', $2, 'enterprise', $3) ON CONFLICT (id) DO NOTHING`,
      [ENT_R8, OWNER, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $4), ($1, $3, 'member', $4)
       ON CONFLICT DO NOTHING`,
      [ENT_R8, OWNER, MEMBER, now],
    );
    await db.execute(
      'INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (id) DO NOTHING',
      [WS_R8, ENT_R8, 'R8 WS', OWNER, now],
    );
    await db.execute(
      `INSERT INTO users (id, username, email, status, created_at) VALUES ($1, $2, $3, 'active', $4) ON CONFLICT DO NOTHING`,
      [THIRD_PARTY_R8, `r8_3p_${tag}`, `r8_3p_${tag}@example.com`, now],
    );
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $2, 'Real WsBridge User', 'h-r8-u', NULL, 'full', $5),
              ($3, $4, 'Real WsBridge Shared', 'h-r8-s', $6, 'full', $5)
       ON CONFLICT (id) DO NOTHING`,
      [SRV_WS_USER, MEMBER, SRV_WS_SHARED, THIRD_PARTY_R8, now, ENT_R8],
    );
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [SRV_WS_SHARED, ENT_R8, now],
    );
    await db.execute(
      `INSERT INTO shared_context_projections (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES ($1, $2, 'project_shared', $3, $4, $5, $6, 'durable_memory_candidate', '["ev-r8"]'::jsonb, 'Real WsBridge socket failure target', '{}'::jsonb, 'user_note', 'active', $7, $7, $7)`,
      [memWsFail, SRV_SHARED, ENT_R8, WS_R8, OWNER, REPO_KEY, now],
    );

    let failUserSocket = true;
    let failSharedSocket = true;
    let userSendAttempts = 0;
    let sharedSendAttempts = 0;
    const userSentFrames: string[] = [];
    const sharedSentFrames: string[] = [];

    const userBridge = new WsBridge(SRV_WS_USER);
    const sharedBridge = new WsBridge(SRV_WS_SHARED);
    Object.assign(userBridge, {
      authenticated: true,
      daemonAuthenticatedAt: now,
      db,
      daemonNodeRole: 'full',
      daemonOwnerUserId: MEMBER,
      daemonWs: {
        readyState: 1,
        send: (msg: string) => {
          userSendAttempts += 1;
          if (failUserSocket) throw new Error('EPIPE user socket');
          userSentFrames.push(msg);
        },
      },
    });
    Object.assign(sharedBridge, {
      authenticated: true,
      daemonAuthenticatedAt: now,
      db,
      daemonNodeRole: 'full',
      daemonOwnerUserId: THIRD_PARTY_R8,
      daemonWs: {
        readyState: 1,
        send: (msg: string) => {
          if (msg.includes(memWsFail)) sharedSendAttempts += 1;
          if (failSharedSocket) throw new Error('EPIPE shared socket');
          sharedSentFrames.push(msg);
        },
      },
    });
    WsBridge.getAll().set(SRV_WS_USER, userBridge);
    WsBridge.getAll().set(SRV_WS_SHARED, sharedBridge);

    // Real DaemonPodRebalancer calling REAL deliverSharedContextAclInvalidatedLocally -> REAL WsBridge.broadcastToUserDaemonsStrict & broadcastToServerDaemonsStrict!
    const realWsRebalancer = new DaemonPodRebalancer({
      podId: () => getPodIdentity(),
      aclPollMs: 40,
    });
    await realWsRebalancer.start(process.env.TEST_DATABASE_URL!, db);
    try {
      const delRes = await app.request(`/api/shared-context/enterprises/${ENT_R8}/memory/${memWsFail}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(delRes.status).toBe(200);

      for (let i = 0; i < 30 && userSendAttempts < 1; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(userSendAttempts).toBeGreaterThanOrEqual(1);
      expect(userSentFrames).toHaveLength(0);

      // Must remain UNACKNOWLEDGED while user socket fails
      const rowDuringUserFail = await db.queryOne<{ id: string; acknowledgements: string[] }>(
        `SELECT id, acknowledgements FROM shared_context_acl_invalidations WHERE payload_json::text LIKE $1 ORDER BY created_at DESC LIMIT 1`,
        [`%${memWsFail}%`],
      );
      expect(rowDuringUserFail).toBeTruthy();
      expect(rowDuringUserFail!.acknowledgements).not.toContain(realWsRebalancer.getAclReceiverId());

      // Heal user socket while shared-host socket STILL fails -> server broadcast throws -> still UNACKNOWLEDGED!
      failUserSocket = false;
      for (let i = 0; i < 40 && (!userSentFrames.some((m) => m.includes(memWsFail)) || sharedSendAttempts < 1); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(userSentFrames.some((m) => m.includes(memWsFail))).toBe(true);
      expect(sharedSendAttempts).toBeGreaterThanOrEqual(1);
      expect(sharedSentFrames.some((m) => m.includes(memWsFail))).toBe(false);
      const rowDuringSharedFail = await db.queryOne<{ acknowledgements: string[] }>(
        'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
        [rowDuringUserFail!.id],
      );
      expect(rowDuringSharedFail?.acknowledgements).not.toContain(realWsRebalancer.getAclReceiverId());

      // Heal shared-host socket -> both succeed -> row is ACKNOWLEDGED!
      failSharedSocket = false;
      for (let i = 0; i < 60 && !sharedSentFrames.some((m) => m.includes(memWsFail)); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(sharedSentFrames.some((m) => m.includes(memWsFail) && m.includes('shared_context.acl_invalidated'))).toBe(true);

      for (let i = 0; i < 30; i++) {
        const afterAck = await db.queryOne<{ acknowledgements: string[] }>(
          'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
          [rowDuringUserFail!.id],
        );
        if (afterAck?.acknowledgements.includes(realWsRebalancer.getAclReceiverId())) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const finalAckRow = await db.queryOne<{ acknowledgements: string[] }>(
        'SELECT acknowledgements FROM shared_context_acl_invalidations WHERE id = $1',
        [rowDuringUserFail!.id],
      );
      expect(finalAckRow?.acknowledgements).toContain(realWsRebalancer.getAclReceiverId());
    } finally {
      WsBridge.getAll().delete(SRV_WS_USER);
      WsBridge.getAll().delete(SRV_WS_SHARED);
      await realWsRebalancer.stop();
    }
  }, 30_000);

  it('cross-daemon shared projection raw-source routing: allows authorized non-personal shared reads (OSS & plugin) without device access and fails closed on personal/denied/mid-flight revocation', async () => {
    const now = Date.now();
    const DEV_A = `p1-xd-devA-${tag}`;
    const DEV_B = `p1-xd-devB-${tag}`;
    const SRV_A = `srv-xd-a-${tag}`;
    const SRV_B = `srv-xd-b-${tag}`;
    const TOK_A = `tok-xd-a-${tag}`;
    const TOK_B = `tok-xd-b-${tag}`;
    const TEAM_OSS = `team-xd-oss-${tag}`;
    const ENT_CROSS = `ent-xd-mgr-${tag}`;
    const WS_CROSS = `ws-xd-mgr-${tag}`;
    const REPO_CROSS = `github.com/acme/cross-daemon-${tag}`;
    const PROJ_OSS = `p-xd-oss-${tag}`;
    const PROJ_ENT = `p-xd-ent-${tag}`;
    const PROJ_PERS = `p-xd-pers-${tag}`;

    await createUser(db, DEV_A);
    await createUser(db, DEV_B);

    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at)
       VALUES ($1, 'OSS Team', $3, 'team', $4),
              ($2, 'Enterprise Cross Org', $3, 'enterprise', $4)
       ON CONFLICT (id) DO NOTHING`,
      [TEAM_OSS, ENT_CROSS, DEV_A, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at)
       VALUES ($1, $3, 'owner', $5), ($1, $4, 'member', $5),
              ($2, $3, 'owner', $5), ($2, $4, 'member', $5)
       ON CONFLICT DO NOTHING`,
      [TEAM_OSS, ENT_CROSS, DEV_A, DEV_B, now],
    );
    await db.execute(
      `INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at)
       VALUES ($1, $2, 'Cross WS', $3, $4, $4)
       ON CONFLICT (id) DO NOTHING`,
      [WS_CROSS, ENT_CROSS, DEV_A, now],
    );
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, team_id, node_role, created_at)
       VALUES ($1, $3, 'Dev A Laptop', $5, NULL, 'full', $7),
              ($2, $4, 'Dev B Laptop', $6, NULL, 'full', $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        SRV_A,
        SRV_B,
        DEV_A,
        DEV_B,
        createHash('sha256').update(TOK_A).digest('hex'),
        createHash('sha256').update(TOK_B).digest('hex'),
        now,
      ],
    );

    const PROJ_SAME_SHARED = `p-xd-same-sh-${tag}`;

    await db.execute(
      `INSERT INTO shared_context_projections
        (id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, projection_class, source_event_ids_json, summary, content_json, origin, status, created_at, updated_at, replicated_at)
       VALUES
        ($1, $4, 'project_shared', $6, NULL, $8, $9, 'durable_memory_candidate', '["ev-oss"]'::jsonb, 'OSS cross-daemon shared summary', '{}'::jsonb, 'user_note', 'active', $10, $10, $10),
        ($2, $4, 'project_shared', $7, $5, $8, $9, 'durable_memory_candidate', '["ev-ent"]'::jsonb, 'Enterprise cross-daemon shared summary', '{}'::jsonb, 'user_note', 'active', $10, $10, $10),
        ($3, $4, 'personal', NULL, NULL, $8, $9, 'recent_summary', '["ev-pers"]'::jsonb, 'Dev A personal secret', '{}'::jsonb, 'chat_compacted', 'active', $10, $10, $10),
        ($11, $12, 'project_shared', $7, $5, $13, $9, 'durable_memory_candidate', '["ev-same"]'::jsonb, 'Same-server shared summary', '{}'::jsonb, 'user_note', 'active', $10, $10, $10)
       ON CONFLICT (id) DO NOTHING`,
      [PROJ_OSS, PROJ_ENT, PROJ_PERS, SRV_A, WS_CROSS, TEAM_OSS, ENT_CROSS, DEV_A, REPO_CROSS, now, PROJ_SAME_SHARED, SRV_SHARED, OWNER],
    );

    const { EventEmitter } = await import('node:events');
    const { WsBridge } = await import('../src/ws/bridge.js');
    const wsSentToA: Array<Record<string, unknown>> = [];
    const wsSentToShared: Array<Record<string, unknown>> = [];
    let allowEnterpriseRead = true;
    let beforeReplyHook: (() => Promise<void> | void) | null = null;

    class MockDaemonWs extends EventEmitter {
      readyState = 1;
      constructor(
        private readonly targetServerId: string,
        private readonly sentSink: Array<Record<string, unknown>>,
      ) {
        super();
      }
      send(raw: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
        const text = typeof raw === 'string' ? raw : raw.toString();
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.type === 'memory.get_sources_request') {
          this.sentSink.push(parsed);
          const emitReply = async () => {
            if (beforeReplyHook) await beforeReplyHook();
            this.emit('message', Buffer.from(JSON.stringify({
              type: 'memory.get_sources_response',
              requestId: parsed.requestId,
              status: 'ok',
              projectionId: parsed.projectionId,
              sourceEventCount: 1,
              sources: [
                {
                  eventId: `ev-from-${String(parsed.projectionId)}`,
                  status: 'archived',
                  content: `RAW_SOURCE:${String(parsed.projectionId)}`,
                  eventType: 'chat.assistant',
                  createdAt: now,
                },
              ],
              partial: false,
              originServerId: this.targetServerId,
            })));
          };
          void emitReply();
        }
        cb?.();
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }

    const bridgeA = WsBridge.get(SRV_A);
    const daemonWsA = new MockDaemonWs(SRV_A, wsSentToA);
    const bridgeShared = WsBridge.get(SRV_SHARED);
    const daemonWsShared = new MockDaemonWs(SRV_SHARED, wsSentToShared);
    try {
      bridgeA.handleDaemonConnection(daemonWsA as never, db, {} as never);
      daemonWsA.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: SRV_A, token: TOK_A })));
      for (let i = 0; i < 20 && !bridgeA.isDaemonConnected(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(bridgeA.isDaemonConnected()).toBe(true);

      bridgeShared.handleDaemonConnection(daemonWsShared as never, db, {} as never);
      daemonWsShared.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: SRV_SHARED, token: TOK_SHARED })));
      for (let i = 0; i < 20 && !bridgeShared.isDaemonConnected(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(bridgeShared.isDaemonConnected()).toBe(true);

      const devBHeaders = {
        Authorization: `Bearer ${TOK_B}`,
        'X-Server-Id': SRV_B,
      };

      // 1. OSS team_members shared projection: devB on SRV_B resolves owner & fetches raw sources from SRV_A without device access to SRV_A
      const ossOwnerRes = await app.request(
        `/api/memory/projection-owner?projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(ossOwnerRes.status).toBe(200);
      expect(await ossOwnerRes.json()).toMatchObject({
        originServerId: SRV_A,
        scope: 'project_shared',
        enterpriseId: TEAM_OSS,
        userId: DEV_A,
        projectId: REPO_CROSS,
      });

      const ossSrcRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(ossSrcRes.status).toBe(200);
      expect(await ossSrcRes.json()).toMatchObject({
        status: 'ok',
        originServerId: SRV_A,
        projectionId: PROJ_OSS,
        sources: [expect.objectContaining({ content: `RAW_SOURCE:${PROJ_OSS}` })],
      });

      // 2. Managed enterprise projection: governed by plugin.authorizeSharedMemoryMutation('read_sources')
      __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
        resolveAuthorizedSharedMemoryScopes: async () => ({
          enterpriseIds: [ENT_CROSS],
          allowedTeamIds: [WS_CROSS],
          allowedScopes: ['project_shared'],
          rawSourcePolicyByScope: { project_shared: 'authorized_members' },
          canAccessProjection: (row) => row.enterpriseId === ENT_CROSS,
        }),
        authorizeSharedMemoryMutation: async (_db, ctx) => ({
          allowed: ctx.action === 'read_sources' ? allowEnterpriseRead : false,
        }),
      }));

      // 2a. Authorized by plugin -> 200
      const entAllowOwner = await app.request(
        `/api/memory/projection-owner?projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(entAllowOwner.status).toBe(200);
      const entAllowSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(entAllowSrc.status).toBe(200);
      expect(await entAllowSrc.json()).toMatchObject({
        status: 'ok',
        originServerId: SRV_A,
        sources: [expect.objectContaining({ content: `RAW_SOURCE:${PROJ_ENT}` })],
      });

      // 2b. P0-1 uniform 404 parity: plugin deny matches missing projection, projectId mismatch, originServerId mismatch, and other-user personal projection (ZERO WS traffic to SRV_A)
      allowEnterpriseRead = false;
      const wsBeforeParity = wsSentToA.length;
      const entDenyOwner = await app.request(
        `/api/memory/projection-owner?projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(entDenyOwner.status).toBe(404);
      const entDenySrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      const missingSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=missing-${tag}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      const wrongProjSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(`github.com/acme/wrong-${tag}`)}`,
        { headers: devBHeaders },
      );
      const wrongSrvSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_B}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      const persDenyOwner = await app.request(
        `/api/memory/projection-owner?projectionId=${PROJ_PERS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(persDenyOwner.status).toBe(404);
      const persDenySrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_PERS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      for (const r of [entDenySrc, missingSrc, wrongProjSrc, wrongSrvSrc, persDenySrc]) {
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({ error: 'not_found' });
      }
      expect(wsSentToA.length).toBe(wsBeforeParity);

      // 2c. Revoked mid-flight while awaiting SRV_A reply -> 404, leaks ZERO sources
      allowEnterpriseRead = true;
      beforeReplyHook = () => {
        allowEnterpriseRead = false;
      };
      const midRevokeRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(midRevokeRes.status).toBe(404);
      expect(await midRevokeRes.json()).toEqual({ error: 'not_found' });
      beforeReplyHook = null;
      allowEnterpriseRead = true;

      // 3. P0-2 participant_daemon same-server vs cross-server isolation on ONE shared projection:
      //    independent owner_daemon (devB on SRV_B) succeeds 200 on PROJ_ENT, while cross-server participant_daemon
      //    (MEMBER on SRV_SHARED -> SRV_A) fails closed with 403 daemon_cross_server_forbidden & ZERO WS traffic,
      //    same-server participant_daemon (MEMBER on SRV_SHARED -> SRV_SHARED) succeeds 200, and mid-flight turn-grant
      //    or forged turn-grant fails closed.
      await db.execute(
        `INSERT INTO team_members (team_id, user_id, role, joined_at)
         VALUES ($1, $3, 'member', $4), ($2, $3, 'member', $4)
         ON CONFLICT DO NOTHING`,
        [TEAM_OSS, ENT_CROSS, MEMBER, now],
      );
      const ownerCrossRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(ownerCrossRes.status).toBe(200);

      const wsBeforeCrossPart = wsSentToA.length;
      const crossPartHeaders = daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER);
      const crossPartEntRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: crossPartHeaders },
      );
      expect(crossPartEntRes.status).toBe(403);
      expect(await crossPartEntRes.json()).toMatchObject({ error: 'forbidden', reason: 'daemon_cross_server_forbidden' });

      const crossPartOssRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: crossPartHeaders },
      );
      expect(crossPartOssRes.status).toBe(403);
      expect(await crossPartOssRes.json()).toMatchObject({ error: 'forbidden', reason: 'daemon_cross_server_forbidden' });
      expect(wsSentToA.length).toBe(wsBeforeCrossPart);

      const samePartHeaders = daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER);
      const samePartRes = await app.request(
        `/api/memory/sources?serverId=${SRV_SHARED}&projectionId=${PROJ_SAME_SHARED}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: samePartHeaders },
      );
      expect(samePartRes.status).toBe(200);
      expect(await samePartRes.json()).toMatchObject({
        status: 'ok',
        originServerId: SRV_SHARED,
        sources: [expect.objectContaining({ content: `RAW_SOURCE:${PROJ_SAME_SHARED}` })],
      });

      const forgedPartHeaders = {
        ...daemonHeaders(SRV_SHARED, TOK_SHARED),
        [SHARED_MACHINE_AUTHORITY_HEADER]: 'forged.invalid.jwt',
      };
      const forgedRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_ENT}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: forgedPartHeaders },
      );
      expect(forgedRes.status).toBe(403);
      expect(await forgedRes.json()).toMatchObject({ reason: 'shared_machine_authority_invalid' });

      beforeReplyHook = () => {
        revokeAllTurnAuthorityGrantsForServer(SRV_SHARED);
      };
      const revokedGrantRes = await app.request(
        `/api/memory/sources?serverId=${SRV_SHARED}&projectionId=${PROJ_SAME_SHARED}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: daemonHeaders(SRV_SHARED, TOK_SHARED, MEMBER) },
      );
      expect(revokedGrantRes.status).toBe(403);
      const revokedGrantBody = await revokedGrantRes.text();
      expect(revokedGrantBody).toContain('shared_machine_authority_invalid');
      expect(revokedGrantBody).not.toContain(`RAW_SOURCE:${PROJ_SAME_SHARED}`);
      beforeReplyHook = null;

      // 4. P0-3 user/owner liveness & mid-flight credential revocation (keeping team_members row intact):
      // 4a. Mid-flight reader disable while awaiting SRV_A WS reply -> fails closed with ZERO raw sources leaked
      __setLoadedEnterpriseServerPluginForTests(null);
      const wsBeforeMidDisable = wsSentToA.length;
      const devBJwt = signJwt({ sub: DEV_B, type: 'web' }, JWT_KEY, 3600);
      beforeReplyHook = async () => {
        await db.execute("UPDATE users SET status = 'disabled' WHERE id = $1", [DEV_B]);
      };
      const midDisableReaderRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: { Authorization: `Bearer ${devBJwt}` } },
      );
      expect(wsSentToA.length).toBe(wsBeforeMidDisable + 1);
      expect(midDisableReaderRes.status).toBe(403);
      const midDisableReaderText = await midDisableReaderRes.text();
      expect(midDisableReaderText).toContain('account_disabled');
      expect(midDisableReaderText).not.toContain(`RAW_SOURCE:${PROJ_OSS}`);
      beforeReplyHook = null;
      await db.execute("UPDATE users SET status = 'active' WHERE id = $1", [DEV_B]);

      // 4b. Disabled origin-server owner (DEV_A) blocks /projection-owner, online /sources (ZERO WS), and offline fallback summary
      await db.execute("UPDATE users SET status = 'disabled' WHERE id = $1", [DEV_A]);
      const wsBeforeOwnerDisabled = wsSentToA.length;
      const disabledOwnerLookup = await app.request(
        `/api/memory/projection-owner?projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(disabledOwnerLookup.status).toBe(404);
      const disabledOwnerOnlineSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(disabledOwnerOnlineSrc.status).toBe(404);
      expect(wsSentToA.length).toBe(wsBeforeOwnerDisabled);

      daemonWsA.close();
      expect(bridgeA.isDaemonConnected()).toBe(false);
      const disabledOwnerOfflineSrc = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(disabledOwnerOfflineSrc.status).toBe(404);
      expect(await disabledOwnerOfflineSrc.text()).not.toContain('OSS cross-daemon shared summary');

      // 4c. Once DEV_A is active again, offline fallback still returns sanitized cloud summary for authorized cross-daemon reader
      await db.execute("UPDATE users SET status = 'active' WHERE id = $1", [DEV_A]);
      const offlineSrcRes = await app.request(
        `/api/memory/sources?serverId=${SRV_A}&projectionId=${PROJ_OSS}&projectId=${encodeURIComponent(REPO_CROSS)}`,
        { headers: devBHeaders },
      );
      expect(offlineSrcRes.status).toBe(200);
      expect(await offlineSrcRes.json()).toMatchObject({
        status: 'ok',
        originServerId: SRV_A,
        sources: [expect.objectContaining({ content: 'OSS cross-daemon shared summary', status: 'projection' })],
      });
    } finally {
      await db.execute("UPDATE users SET status = 'active' WHERE id IN ($1, $2)", [DEV_A, DEV_B]);
      __setLoadedEnterpriseServerPluginForTests(null);
      WsBridge.getAll().delete(SRV_A);
      WsBridge.getAll().delete(SRV_SHARED);
    }
  });

  it('Round 5 P0: real PostgreSQL ON CONFLICT merges & deduplicates source_event_ids_json (sticky=10, cap=200) across concurrent writes and lost-ACK retries', async () => {
    const sharedProjId = `proj-pg-merge-${tag}`;
    const ns = {
      scope: 'project_shared' as const,
      enterpriseId: ENT_ID,
      workspaceId: WS_ALLOWED,
      projectId: REPO_KEY,
      userId: OWNER,
    };
    const turnHeaders = daemonHeaders(SRV_SHARED, TOK_SHARED, OWNER);
    const postShared = (sourceEventIds: string[], createdAt: number, updatedAt: number, headers = turnHeaders) =>
      app.request(`/api/server/${SRV_SHARED}/shared-context/processed`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          namespace: ns,
          projections: [{
            id: sharedProjId,
            namespace: ns,
            class: 'durable_memory_candidate',
            origin: 'user_note',
            sourceEventIds,
            summary: 'Concurrent PG source merge invariant',
            content: { text: 'Concurrent PG source merge invariant', createdByUserId: OWNER },
            contentHash: 'h-pg-merge',
            createdAt,
            updatedAt,
          }],
        }),
      });

    // 1. Concurrent first-publishes racing on the same new projection ID with distinct sources A and B
    const [resA, resB] = await Promise.all([
      postShared(['pg-src-a'], 1000, 1001),
      postShared(['pg-src-b'], 2000, 2002),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const rowAfterConc = await db.queryOne<{ source_event_ids_json: string[] | string; created_at: number | string }>(
      'SELECT source_event_ids_json, created_at FROM shared_context_projections WHERE id = $1',
      [sharedProjId],
    );
    expect(rowAfterConc).not.toBeNull();
    const concSources = Array.isArray(rowAfterConc!.source_event_ids_json)
      ? rowAfterConc!.source_event_ids_json
      : JSON.parse(String(rowAfterConc!.source_event_ids_json));
    expect(concSources).toHaveLength(2);
    expect(concSources).toEqual(expect.arrayContaining(['pg-src-a', 'pg-src-b']));
    expect(Number(rowAfterConc!.created_at)).toBe(1000);

    // 2. Subsequent write (simulating lost-ACK followed by new event C + duplicate pg-src-a): retains A & B and appends C cleanly
    const resC = await postShared(['pg-src-a', 'pg-src-c'], 3000, 3003);
    expect(resC.status).toBe(200);
    const rowAfterC = await db.queryOne<{ source_event_ids_json: string[] | string; created_at: number | string }>(
      'SELECT source_event_ids_json, created_at FROM shared_context_projections WHERE id = $1',
      [sharedProjId],
    );
    const sourcesAfterC = Array.isArray(rowAfterC!.source_event_ids_json)
      ? rowAfterC!.source_event_ids_json
      : JSON.parse(String(rowAfterC!.source_event_ids_json));
    expect(sourcesAfterC).toHaveLength(3);
    expect(sourcesAfterC.slice(0, 2)).toEqual(concSources);
    expect(sourcesAfterC[2]).toBe('pg-src-c');
    expect(Number(rowAfterC!.created_at)).toBe(1000);

    // 3. Sticky=10 + cap=200 bound:
    // 3a. Initial overflow from 3 prior items keeps the 3 prior items in head + newest 197 incoming tail items
    const batch205 = Array.from({ length: 205 }, (_, i) => `pg-overflow-${i}`);
    const resOverflow = await postShared(batch205, 4000, 4004);
    expect(resOverflow.status).toBe(200);
    const rowAfterOverflow = await db.queryOne<{ source_event_ids_json: string[] | string }>(
      'SELECT source_event_ids_json FROM shared_context_projections WHERE id = $1',
      [sharedProjId],
    );
    const overflowSources = Array.isArray(rowAfterOverflow!.source_event_ids_json)
      ? rowAfterOverflow!.source_event_ids_json
      : JSON.parse(String(rowAfterOverflow!.source_event_ids_json));
    expect(overflowSources).toHaveLength(200);
    expect(overflowSources).toEqual([...sourcesAfterC, ...batch205.slice(8)]);

    // 3b. Subsequent overflow preserves the first 10 sticky prior items and evicts oldest non-sticky tail items
    const batchExtra = Array.from({ length: 20 }, (_, i) => `pg-extra-${i}`);
    const resExtra = await postShared(batchExtra, 5000, 5005);
    expect(resExtra.status).toBe(200);
    const rowAfterExtra = await db.queryOne<{ source_event_ids_json: string[] | string }>(
      'SELECT source_event_ids_json FROM shared_context_projections WHERE id = $1',
      [sharedProjId],
    );
    const extraSources = Array.isArray(rowAfterExtra!.source_event_ids_json)
      ? rowAfterExtra!.source_event_ids_json
      : JSON.parse(String(rowAfterExtra!.source_event_ids_json));
    expect(extraSources).toHaveLength(200);
    expect(extraSources.slice(0, 10)).toEqual(overflowSources.slice(0, 10));
    expect(extraSources.slice(10)).toEqual([...overflowSources.slice(30), ...batchExtra]);
  });
});
