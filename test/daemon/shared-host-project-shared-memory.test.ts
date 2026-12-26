import http, { createServer, type Server as HttpServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sessionRuntimes = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('../../src/agent/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/session-manager.js')>();
  return {
    ...actual,
    getTransportRuntime: vi.fn((sessionName: string) => sessionRuntimes.get(sessionName)),
  };
});

vi.mock('../../src/context/memory-recall-client.js', () => ({
  searchLocalMemoryForManagement: vi.fn(async () => ({ items: [] })),
  searchLocalMemorySemanticForManagement: vi.fn(async () => ({ items: [] })),
}));

vi.mock('../../server/src/util/embedding.js', () => ({
  generateEmbedding: vi.fn(async () => null),
  storeProjectionEmbedding: vi.fn(async () => undefined),
  embeddingToSql: (embedding: Float32Array) => `[${Array.from(embedding).join(',')}]`,
}));

import type { Env } from '../../server/src/env.js';
import type { Database } from '../../server/src/db/client.js';
import { serverRoutes } from '../../server/src/routes/server.js';
import { sharedContextRoutes } from '../../server/src/routes/shared-context.js';
import { sha256Hex } from '../../server/src/security/crypto.js';
import {
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  revokeAllTurnAuthorityGrantsForServer,
  revokeTurnAuthorityGrantByToken,
} from '../../server/src/share/shared-machine-authority.js';
import { startHookServer, invokeDaemonMemoryMcpTool } from '../../src/daemon/hook-server.js';
import { MEMORY_MCP_HTTP_HEADERS, MEMORY_MCP_HTTP_PATH } from '../../src/daemon/memory-mcp-http.js';
import { createMemoryMcpServerFromEnv } from '../../src/daemon/memory-mcp-server.js';
import {
  bindProcessSharedMachineActivity,
  bindSdkTurnOriginsAuthority,
  cleanupSessionSharedMachineAuthorityOnRemoval,
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  clearProcessSharedMachineAuthoritiesForTests,
  markTreeSessionIdle,
  releaseProcessSharedMachineAuthority,
  resolveSessionEffectiveSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import {
  clearCapabilityAuthorizationKeys,
  setCapabilityAuthority,
} from '../../src/capability/capability-authorization.js';
import { getSession, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { saveObservation } from '../../src/context/memory-write-tools.js';
import {
  ensureContextNamespace,
  getProcessedProjectionById,
  getReplicationState,
  listContextObservations,
  listProcessedProjections,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import { registerMemoryShortRef } from '../../src/context/memory-short-ref.js';
import { computeMemoryFingerprint } from '../../shared/memory-fingerprint.js';
import { serializeContextNamespace } from '../../src/context/context-keys.js';
import { mergeSourceIds } from '../../src/store/source-id-merge.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { MEMORY_MCP_DAEMON_RPC_PATH } from '../../shared/memory-mcp-daemon-rpc.js';
import { SHARED_MACHINE_ACTIVITY_KIND, SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const SERVER_ID = 'srv-shared-e2e';
const DAEMON_TOKEN = 'tok-shared-e2e-secret';
const SERVER_ID_PEER = 'srv-shared-e2e-peer';
const DAEMON_TOKEN_PEER = 'tok-shared-e2e-peer-secret';
const OWNER_ID = 'usr-owner-e2e';
const PARTICIPANT_ID = 'usr-participant-e2e';
const ENTERPRISE_ID = 'ent-e2e-1';
const WORKSPACE_ID = 'ws-e2e-1';
const PROJECT_REPO = 'github.com/acme/shared-e2e';
const PROJECT_NAME = 'shared-e2e';
const BRAIN_SESSION = 'deck_sharede2e_brain';
const SUB_SESSION = 'deck_sub_sharede2e1';
const JWT_SIGNING_KEY = 'shared-host-project-shared-e2e-key-32bytes!';

interface StoredProjectionRow {
  id: string;
  server_id: string;
  scope: string;
  enterprise_id: string | null;
  workspace_id: string | null;
  user_id: string | null;
  project_id: string;
  projection_class: string;
  source_event_ids_json: string;
  summary: string;
  content_json: string;
  content_hash: string;
  origin: string | null;
  created_at: number;
  updated_at: number;
  replicated_at: number;
  status: string;
  superseded_by_id: string | null;
  retired_by_user_id: string | null;
  retire_reason: string | null;
  retired_at: number | null;
}

function createSharedHostTestServer() {
  const projections = new Map<string, StoredProjectionRow>();
  const requestLogs: Array<{ method: string; path: string; authorityHeader: string | null; status?: number }> = [];
  let isSharedHost = true;

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.includes('from servers where id = $1 and token_hash = $2')) {
        const sid = String(params[0] ?? '');
        const hash = String(params[1] ?? '');
        const validA = sid === SERVER_ID && hash === sha256Hex(DAEMON_TOKEN);
        const validB = sid === SERVER_ID_PEER && hash === sha256Hex(DAEMON_TOKEN_PEER);
        if (validA || validB) {
          return {
            id: sid,
            user_id: OWNER_ID,
            team_id: ENTERPRISE_ID,
            node_role: NODE_ROLE.FULL,
            revoked_at: null,
            owner_status: 'active',
          } as T;
        }
        return null;
      }
      if (normalized.includes('from servers s left join users u')) {
        if ((params[0] === SERVER_ID || params[0] === SERVER_ID_PEER) && params[1] === OWNER_ID) {
          return { user_id: OWNER_ID, user_status: 'active' } as T;
        }
        return null;
      }
      if (normalized.includes('select user_id from servers where id = $1')) {
        return (params[0] === SERVER_ID || params[0] === SERVER_ID_PEER) ? ({ user_id: OWNER_ID } as T) : null;
      }
      if (normalized.includes('select * from servers where id = $1')) {
        return (params[0] === SERVER_ID || params[0] === SERVER_ID_PEER)
          ? ({ id: String(params[0]), user_id: OWNER_ID, team_id: ENTERPRISE_ID } as T)
          : null;
      }
      if (normalized.includes('from users where id = $1')) {
        const uid = String(params[0] ?? '');
        if (uid === OWNER_ID || uid === PARTICIPANT_ID) {
          return { id: uid, status: 'active' } as T;
        }
        return null;
      }
      if (normalized.includes('exists (select 1 from servers where id = $1)')) {
        return { exists: params[0] === SERVER_ID || params[0] === SERVER_ID_PEER } as T;
      }
      if (normalized.includes('exists (select 1 from sessions where server_id = $1 and name = $2)')) {
        const match = (params[0] === SERVER_ID || params[0] === SERVER_ID_PEER) && params[1] === BRAIN_SESSION;
        return { exists: match } as T;
      }
      if (normalized.includes('as actor_status')) {
        return { actor_status: 'active', owner_status: 'active' } as T;
      }
      if (normalized.includes('select project_name from sessions where server_id = $1 and name = $2')) {
        if (params[0] === SERVER_ID && params[1] === BRAIN_SESSION) {
          return { project_name: PROJECT_NAME } as T;
        }
        return null;
      }
      if (normalized.includes('from sub_sessions ss')) {
        if (params[0] === SERVER_ID && params[1] === 'sharede2e1') {
          return { project_name: PROJECT_NAME, parent_session: BRAIN_SESSION } as T;
        }
        return null;
      }
      if (normalized.includes('select role from team_members where team_id = $1 and user_id = $2')) {
        if (params[0] === ENTERPRISE_ID && (params[1] === OWNER_ID || params[1] === PARTICIPANT_ID)) {
          return { role: params[1] === OWNER_ID ? 'owner' : 'member' } as T;
        }
        return null;
      }
      if (normalized.includes('from shared_project_enrollments where enterprise_id = $1 and canonical_repo_id = $2')) {
        if (params[0] === ENTERPRISE_ID && params[1] === PROJECT_REPO) {
          return {
            id: 'enr-shared-e2e',
            enterprise_id: ENTERPRISE_ID,
            workspace_id: WORKSPACE_ID,
            scope: 'project_shared',
            status: 'active',
          } as T;
        }
        return null;
      }
      if (normalized.includes('from shared_scope_policy_overrides where enrollment_id = $1')) {
        return {
          allow_degraded_provider_support: true,
          allow_local_fallback: false,
          require_full_provider_support: false,
        } as T;
      }
      if (normalized.includes('select server_id, scope, enterprise_id, workspace_id, user_id, status from shared_context_projections where id = $1')) {
        return (projections.get(String(params[0] ?? '')) ?? null) as T | null;
      }
      if (normalized.includes('from shared_context_projections where id = $1') && normalized.includes("scope in ('project_shared', 'workspace_shared', 'org_shared')")) {
        const row = projections.get(String(params[0] ?? ''));
        return row && row.enterprise_id === params[1] ? ({ id: row.id } as T) : null;
      }
      return null;
    },
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.includes('from machine_groups where server_id = $1')) {
        return [];
      }
      if (normalized.includes('from server_shares ss join servers s on s.id = ss.server_id')) {
        return [{ shared: false } as T];
      }
      if (normalized.includes('exists ( select 1 from server_shares')) {
        return [{ shared: isSharedHost } as T];
      }
      if (normalized.includes('from server_shares') && normalized.includes('target_user_id = $2')) {
        return [];
      }
      if (normalized.includes('from session_shares') && normalized.includes('target_user_id = $2')) {
        if (isSharedHost && params[1] === PARTICIPANT_ID && params[2] === SERVER_ID && params[3] === BRAIN_SESSION) {
          return [{
            target_kind: 'main',
            id: 'share-main-e2e',
            server_id: SERVER_ID,
            session_name: BRAIN_SESSION,
            sub_session_id: null,
            target_user_id: PARTICIPANT_ID,
            role: 'participant',
            created_by: OWNER_ID,
            created_at: 1000,
            updated_at: 1000,
            expires_at: null,
            revoked_at: null,
          } as T];
        }
        return [];
      }
      if (normalized.includes('from shared_project_enrollments where enterprise_id = $1 and canonical_repo_id = $2')) {
        if (params[0] === ENTERPRISE_ID && params[1] === PROJECT_REPO) {
          return [{
            id: 'enr-shared-e2e',
            enterprise_id: ENTERPRISE_ID,
            workspace_id: WORKSPACE_ID,
            scope: 'project_shared',
            status: 'active',
          } as T];
        }
        return [];
      }
      if (normalized.includes('from shared_context_projections where id = any($1::text[])')) {
        const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
        return ids
          .map((id) => projections.get(id))
          .filter((row): row is StoredProjectionRow => Boolean(row)) as T[];
      }
      if (normalized.includes('select role from team_members where team_id = $1 and user_id = $2')) {
        if (params[0] === ENTERPRISE_ID && (params[1] === OWNER_ID || params[1] === PARTICIPANT_ID)) {
          return [{ role: params[1] === OWNER_ID ? 'owner' : 'member' } as T];
        }
        return [];
      }
      return [];
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('insert into shared_context_projections')) {
        const id = String(params[0]);
        const existing = projections.get(id);
        if (existing && existing.status !== 'active') {
          return { changes: 0 };
        }
        if (existing && existing.user_id !== (params[5] ?? null)) {
          return { changes: 0 };
        }
        if (existing && existing.server_id !== String(params[1])) {
          return { changes: 0 };
        }
        const mergedSourceIds = existing
          ? mergeSourceIds(
              JSON.parse(existing.source_event_ids_json) as string[],
              JSON.parse(String(params[8])) as string[],
            )
          : (JSON.parse(String(params[8])) as string[]);
        const mergedCreatedAt = existing ? Math.min(existing.created_at, Number(params[13])) : Number(params[13]);
        projections.set(id, {
          id,
          server_id: String(params[1]),
          scope: String(params[2]),
          enterprise_id: params[3] != null ? String(params[3]) : null,
          workspace_id: params[4] != null ? String(params[4]) : null,
          user_id: params[5] != null ? String(params[5]) : null,
          project_id: String(params[6]),
          projection_class: String(params[7]),
          source_event_ids_json: JSON.stringify(mergedSourceIds),
          summary: String(params[9]),
          content_json: String(params[10]),
          content_hash: String(params[11]),
          origin: params[12] != null ? String(params[12]) : null,
          created_at: mergedCreatedAt,
          updated_at: Number(params[14]),
          replicated_at: Number(params[15]),
          status: 'active',
          superseded_by_id: null,
          retired_by_user_id: null,
          retire_reason: null,
          retired_at: null,
        });
        return { changes: 1 };
      }
      if (normalized.startsWith('update shared_context_projections set status =')) {
        const supersededById = String(params[0]);
        const retiredByUserId = String(params[1]);
        const retireReason = params[2] != null ? String(params[2]) : null;
        const retiredAt = Number(params[3]);
        const targetId = String(params[4]);
        const row = projections.get(targetId);
        if (!row) return { changes: 0 };
        row.status = 'archived';
        row.superseded_by_id = supersededById;
        row.retired_by_user_id = retiredByUserId;
        row.retire_reason = retireReason;
        row.retired_at = retiredAt;
        row.updated_at = retiredAt;
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  const env: Partial<Env> = {
    DB: db,
    JWT_SIGNING_KEY,
    NODE_ENV: 'test',
  };

  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; authServerId?: string } }>();
  app.use('*', async (c, next) => {
    Object.assign(c.env, env);
    requestLogs.push({
      method: c.req.method,
      path: c.req.path,
      authorityHeader: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER) ?? null,
    });
    await next();
    requestLogs[requestLogs.length - 1]!.status = c.res.status;
  });
  app.route('/api/server', serverRoutes);
  app.route('/api/shared-context', sharedContextRoutes);

  return {
    db,
    app,
    projections,
    requestLogs,
    setSharedHost: (value: boolean) => { isSharedHost = value; },
  };
}

function makeSessionRecord(overrides: Partial<SessionRecord> & { name: string }): SessionRecord {
  const now = Date.now();
  return {
    name: overrides.name,
    projectName: PROJECT_NAME,
    projectDir: '/tmp/shared-e2e',
    agentType: 'codex-sdk',
    providerId: 'codex-sdk',
    runtimeType: 'transport',
    state: 'running',
    createdAt: now,
    updatedAt: now,
    sessionInstanceId: `inst-${overrides.name}`,
    runtimeEpoch: `epoch-${overrides.name}`,
    hookCredential: `cred-${overrides.name}`,
    contextNamespace: {
      scope: 'personal',
      userId: OWNER_ID,
      projectId: PROJECT_REPO,
    },
    ...overrides,
  };
}

describe('shared/contributed host project_shared publishing via daemon RPC and HTTP /mcp', () => {
  let tempContextDir: string;
  let hookServer: HttpServer;
  let hookPort: number;
  let cloudHttpServer: HttpServer;
  let cloudUrl: string;
  let testServer: ReturnType<typeof createSharedHostTestServer>;

  const listen = (srv: HttpServer) => new Promise<number>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  const postRpc = (session: SessionRecord, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${hookPort}${MEMORY_MCP_DAEMON_RPC_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-imcodes-session': session.name,
        [HOOK_SESSION_CREDENTIAL_HEADER]: session.hookCredential!,
      },
      body: JSON.stringify({
        sessionInstanceId: session.sessionInstanceId,
        runtimeEpoch: session.runtimeEpoch,
        serverId: SERVER_ID,
        ...body,
      }),
    }).then(async (res) => ({ status: res.status, body: await res.json() as Record<string, unknown> }));

  const connectHttpMcp = async (session: SessionRecord) => {
    const client = new Client({ name: 'test-http-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${hookPort}${MEMORY_MCP_HTTP_PATH}`),
      {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: session.name,
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: session.sessionInstanceId!,
            [MEMORY_MCP_HTTP_HEADERS.SERVER_ID]: SERVER_ID,
            [MEMORY_MCP_HTTP_HEADERS.TOOL_CATALOG_MODE]: 'static_full',
            [HOOK_SESSION_CREDENTIAL_HEADER]: session.hookCredential!,
          },
        },
      },
    );
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await transport.close().catch(() => {});
        await client.close().catch(() => {});
      },
    };
  };

  beforeAll(async () => {
    testServer = createSharedHostTestServer();
    cloudHttpServer = createServer(getRequestListener(testServer.app.fetch));
    cloudHttpServer.keepAliveTimeout = 60_000;
    cloudHttpServer.headersTimeout = 65_000;
    const cloudPort = await listen(cloudHttpServer);
    cloudUrl = `http://127.0.0.1:${cloudPort}`;
  });

  afterAll(async () => {
    revokeAllTurnAuthorityGrantsForServer(SERVER_ID);
    cloudHttpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => cloudHttpServer.close(() => resolve()));
  });

  beforeEach(async () => {
    tempContextDir = await createIsolatedSharedContextDb('shared-host-project-shared');
    await mkdir(process.env.IMCODES_HOME!, { recursive: true });
    await writeFile(
      join(process.env.IMCODES_HOME!, 'server.json'),
      JSON.stringify({ serverId: SERVER_ID, token: DAEMON_TOKEN, workerUrl: cloudUrl, serverName: 'shared-e2e', boundAt: Date.now() }),
      'utf8',
    );
    setCapabilityAuthority(OWNER_ID, SERVER_ID, 1, [], []);
    testServer.projections.clear();
    testServer.requestLogs.length = 0;
    testServer.setSharedHost(true);
    sessionRuntimes.clear();
    clearProcessSharedMachineAuthoritiesForTests();

    const started = await startHookServer(() => {}, {
      authorityHome: process.env.IMCODES_HOME!,
      memoryMcpServerId: SERVER_ID,
    });
    hookServer = started.server;
    hookPort = started.port;
  });

  afterEach(async () => {
    clearProcessSharedMachineAuthoritiesForTests();
    sessionRuntimes.clear();
    removeSession(BRAIN_SESSION);
    removeSession(SUB_SESSION);
    clearCapabilityAuthorizationKeys(OWNER_ID, SERVER_ID);
    revokeAllTurnAuthorityGrantsForServer(SERVER_ID);
    hookServer.closeAllConnections?.();
    await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    await cleanupIsolatedSharedContextDb(tempContextDir);
  });

  const seedSession = (overrides: Partial<SessionRecord> & { name: string }): SessionRecord => {
    upsertSession(makeSessionRecord(overrides));
    return getSession(overrides.name)!;
  };

  it('wires loadSharedMachineAuthority into invokeDaemonMemoryMcpTool for search_memory and get_memory_sources on owner turns', async () => {
    const ownerSession = seedSession({ name: BRAIN_SESSION });
    const ownerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-owner-read-1',
    });
    expect(ownerToken).toBeTruthy();

    bindSdkTurnOriginsAuthority(BRAIN_SESSION, [{ ownerMachineAuthority: ownerToken! }]);

    const caller = {
      userId: OWNER_ID,
      namespace: ownerSession.contextNamespace!,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      projectRoot: ownerSession.projectDir,
      serverId: SERVER_ID,
      providerId: 'codex-sdk',
      transport: 'in_process' as const,
    };

    await invokeDaemonMemoryMcpTool(caller, MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY, { query: 'shared decision' });
    const searchCall = testServer.requestLogs.find((entry) => entry.path.includes('/memory/recall'));
    expect(searchCall?.authorityHeader).toBe(ownerToken);

    await invokeDaemonMemoryMcpTool(caller, MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES, { projectionId: 'proj_missing_test' });
    const sourceCall = testServer.requestLogs.find((entry) => entry.path.includes('/projection-owner'));
    expect(sourceCall?.authorityHeader).toBe(ownerToken);
  });

  it('publishes project_shared via both HTTP /mcp and daemon RPC for owner, sub-session tree, and participant turns with atomic supersede', async () => {
    const ownerSession = seedSession({ name: BRAIN_SESSION });
    const subSession = seedSession({ name: SUB_SESSION, parentSession: BRAIN_SESSION, role: 'subsession' as never });

    const ownerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-owner-pub-1',
    });
    expect(ownerToken).toBeTruthy();
    bindSdkTurnOriginsAuthority(BRAIN_SESSION, [{ ownerMachineAuthority: ownerToken! }]);

    // 1. Owner turn via HTTP /mcp
    const ownerHttp = await connectHttpMcp(ownerSession);
    try {
      const mcpRes = await ownerHttp.client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'Owner shared finding via HTTP MCP',
          targetScope: 'project_shared',
          tags: ['arch'],
        },
      });
      const payload = JSON.parse((mcpRes.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(payload).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
      const projId = String(payload.projectionId);
      expect(testServer.projections.get(projId)).toMatchObject({
        scope: 'project_shared',
        user_id: OWNER_ID,
        enterprise_id: ENTERPRISE_ID,
        workspace_id: WORKSPACE_ID,
        status: 'active',
      });
    } finally {
      await ownerHttp.close();
    }

    // 2. Sub-session inheriting owner tree authority via MEMORY_MCP_DAEMON_RPC_PATH (including atomic replacesRef supersede)
    const subInitialRpc = await postRpc(subSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: {
        content: 'Sub-session initial project shared fact',
        targetScope: 'project_shared',
      },
    });
    expect(subInitialRpc.status).toBe(200);
    expect(subInitialRpc.body).toMatchObject({
      ok: true,
      result: { status: 'ok', scope: 'project_shared', state: 'active' },
    });
    const oldProjId = String((subInitialRpc.body.result as { projectionId: string }).projectionId);
    const oldProjRef = registerMemoryShortRef({
      kind: 'projection',
      id: oldProjId,
      namespace: {
        scope: 'project_shared',
        projectId: PROJECT_REPO,
        userId: OWNER_ID,
      },
    });

    const subSupersedeRpc = await postRpc(subSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: {
        content: 'Sub-session updated project shared fact',
        targetScope: 'project_shared',
        replacesRef: oldProjRef,
      },
    });
    expect(subSupersedeRpc.status).toBe(200);
    expect(subSupersedeRpc.body).toMatchObject({
      ok: true,
      result: { status: 'ok', scope: 'project_shared', state: 'active', retiredIds: [oldProjId] },
    });
    const replacementId = String((subSupersedeRpc.body.result as { projectionId: string }).projectionId);
    expect(testServer.projections.get(oldProjId)?.status).toBe('archived');
    expect(testServer.projections.get(oldProjId)?.superseded_by_id).toBe(replacementId);
    expect(testServer.projections.get(replacementId)?.user_id).toBe(OWNER_ID);

    // 3. Stdio McpServer (createMemoryMcpServerFromEnv -> MEMORY_MCP_DAEMON_RPC_PATH) for single-participant turn
    clearProcessSharedMachineAuthoritiesForTests();
    const participantToken = await issueSharedMachineAuthorityForSession(testServer.db, {
      actorUserId: PARTICIPANT_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      shareTarget: { kind: 'main', serverId: SERVER_ID, sessionName: BRAIN_SESSION },
      actionId: 'act-part-pub-1',
    });
    expect(participantToken).toBeTruthy();
    bindSdkTurnOriginsAuthority(BRAIN_SESSION, [{
      sharedActor: {
        actorUserId: PARTICIPANT_ID,
        actorDisplayName: 'Participant',
        effectiveActorRole: 'participant',
        actionId: 'act-part-pub-1',
        origin: 'shared-tab',
        authorizedAt: Date.now(),
        primaryShareId: 'share-main-e2e',
        snapshot: {
          target: { kind: 'main', serverId: SERVER_ID, sessionName: BRAIN_SESSION },
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          coveringShareIds: ['share-main-e2e'],
          authorizedAt: Date.now(),
          nextCoverageRecheckAt: null,
        },
      },
      sharedMachineAuthority: participantToken!,
    }]);

    // 3a. Stdio MCP bridge -> daemon RPC
    const stdioServer = createMemoryMcpServerFromEnv({
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        IMCODES_HOME: process.env.IMCODES_HOME,
        IMCODES_CONTEXT_DB_PATH: process.env.IMCODES_CONTEXT_DB_PATH,
        IMCODES_SESSION: BRAIN_SESSION,
        IMCODES_DAEMON_SESSION_NAME: BRAIN_SESSION,
        IMCODES_HOOK_PORT: String(hookPort),
        IMCODES_HOOK_CREDENTIAL: ownerSession.hookCredential!,
        IMCODES_RESOURCE_SESSION_INSTANCE_ID: ownerSession.sessionInstanceId!,
        IMCODES_RESOURCE_RUNTIME_EPOCH: ownerSession.runtimeEpoch!,
        IMCODES_DAEMON_PROJECT_NAME: PROJECT_NAME,
        IMCODES_DAEMON_PROJECT_ROOT: ownerSession.projectDir,
        IMCODES_DAEMON_SERVER_ID: SERVER_ID,
        IMCODES_DAEMON_USER_ID: OWNER_ID,
        IMCODES_DAEMON_NAMESPACE: JSON.stringify(ownerSession.contextNamespace),
        IMCODES_MCP_TOOL_CATALOG_MODE: 'static_full',
      },
    });
    const stdioClient = new Client({ name: 'test-stdio-client', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([stdioServer.connect(b), stdioClient.connect(a)]);
    try {
      const partStdioRes = await stdioClient.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: { content: 'Participant fact via stdio RPC', targetScope: 'project_shared' },
      });
      const partStdioPayload = JSON.parse((partStdioRes.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(partStdioPayload).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
      const partStdioId = String(partStdioPayload.projectionId);
      expect(testServer.projections.get(partStdioId)?.user_id).toBe(PARTICIPANT_ID);

      // Participant personal write & save_preference fail closed
      const partPersonal = await stdioClient.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: { content: 'Forbidden personal write', targetScope: 'personal' },
      });
      const partPersonalPayload = JSON.parse((partPersonal.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(partPersonalPayload).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

      const partPref = await stdioClient.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
        arguments: { text: 'Forbidden preference' },
      });
      const partPrefPayload = JSON.parse((partPref.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(partPrefPayload).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    } finally {
      await stdioClient.close().catch(() => {});
      await stdioServer.close().catch(() => {});
    }

    // 3b. Participant turn via HTTP /mcp
    const partHttp = await connectHttpMcp(ownerSession);
    try {
      const partHttpRes = await partHttp.client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: { content: 'Participant fact via HTTP MCP', targetScope: 'project_shared' },
      });
      const partHttpPayload = JSON.parse((partHttpRes.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(partHttpPayload).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
      expect(testServer.projections.get(String(partHttpPayload.projectionId))?.user_id).toBe(PARTICIPANT_ID);
    } finally {
      await partHttp.close();
    }
  });

  it('fails closed on mixed actor turns, idle-cleared windows without authority, stale runtime, and bare shared-host daemon tokens', async () => {
    const procSession = seedSession({
      name: BRAIN_SESSION,
      runtimeType: 'process',
      agentType: 'claude-code',
      providerId: 'claude-code',
      state: 'running',
    });

    const ownerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-mixed-owner',
    });
    const partToken = await issueSharedMachineAuthorityForSession(testServer.db, {
      actorUserId: PARTICIPANT_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      shareTarget: { kind: 'main', serverId: SERVER_ID, sessionName: BRAIN_SESSION },
      actionId: 'act-mixed-part',
    });
    expect(ownerToken).toBeTruthy();
    expect(partToken).toBeTruthy();

    // 1. Conflicting owner + participant window -> mixed -> throws before any HTTP request
    bindProcessSharedMachineActivity(
      BRAIN_SESSION,
      { sessionInstanceId: procSession.sessionInstanceId!, runtimeEpoch: procSession.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerToken! },
      { sessionRunning: true },
    );
    bindProcessSharedMachineActivity(
      BRAIN_SESSION,
      { sessionInstanceId: procSession.sessionInstanceId!, runtimeEpoch: procSession.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: PARTICIPANT_ID, authority: partToken! },
      { sessionRunning: true },
    );

    const countBeforeMixed = testServer.requestLogs.length;
    const mixedRes = await postRpc(procSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Mixed turn must be rejected by server', targetScope: 'project_shared' },
    });
    expect(mixedRes.status).toBe(200);
    expect(mixedRes.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((mixedRes.body.result as { message?: string }).message ?? '')).toContain('shared_host_daemon_authority_required');
    expect(testServer.requestLogs.length).toBeGreaterThan(countBeforeMixed);
    expect(testServer.projections.size).toBe(0);

    // 2. Idle-cleared window -> absent authority -> shared host rejects 403 shared_host_daemon_authority_required
    releaseProcessSharedMachineAuthority(BRAIN_SESSION, { forceSettle: true });
    upsertSession({ ...procSession, state: 'idle' });
    markTreeSessionIdle(BRAIN_SESSION);

    const idleRes = await postRpc(procSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Idle turn without authority on shared host', targetScope: 'project_shared' },
    });
    expect(idleRes.status).toBe(200);
    expect(idleRes.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((idleRes.body.result as { message?: string }).message ?? '')).toContain('shared_host_daemon_authority_required');
    expect(testServer.projections.size).toBe(0);

    // 3. Direct bare daemon call & participant personal write against serverRoutes stay strictly 403
    const bareRes = await fetch(`${cloudUrl}/api/server/${SERVER_ID}/shared-context/processed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DAEMON_TOKEN}`,
      },
      body: JSON.stringify({
        namespace: { scope: 'project_shared', projectId: PROJECT_REPO, enterpriseId: ENTERPRISE_ID, workspaceId: WORKSPACE_ID },
        projections: [{
          id: 'proj-bare-1',
          namespace: { scope: 'project_shared', projectId: PROJECT_REPO, enterpriseId: ENTERPRISE_ID, workspaceId: WORKSPACE_ID },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['evt-bare-1'],
          summary: 'Bare daemon attempt',
          content: { text: 'Bare daemon attempt' },
          contentHash: 'h',
          createdAt: 1000,
          updatedAt: 1000,
        }],
      }),
    });
    expect(bareRes.status).toBe(403);
    expect(await bareRes.json()).toMatchObject({ reason: 'shared_host_daemon_authority_required' });

    const freshPartToken = await issueSharedMachineAuthorityForSession(testServer.db, {
      actorUserId: PARTICIPANT_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      shareTarget: { kind: 'main', serverId: SERVER_ID, sessionName: BRAIN_SESSION },
      actionId: 'act-part-personal-403',
    });
    const partPersonalServerRes = await fetch(`${cloudUrl}/api/server/${SERVER_ID}/shared-context/processed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_MACHINE_AUTHORITY_HEADER]: freshPartToken!,
      },
      body: JSON.stringify({
        namespace: { scope: 'personal', projectId: PROJECT_REPO, userId: OWNER_ID },
        projections: [{
          id: 'proj-part-pers-1',
          namespace: { scope: 'personal', projectId: PROJECT_REPO, userId: OWNER_ID },
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: ['evt-pp-1'],
          summary: 'Participant personal attempt',
          content: { text: 'Participant personal attempt' },
          contentHash: 'h',
          createdAt: 1000,
          updatedAt: 1000,
        }],
      }),
    });
    expect(partPersonalServerRes.status).toBe(403);
    expect(await partPersonalServerRes.json()).toMatchObject({ reason: 'shared_participant_forbidden' });

    // 4. Runtime epoch mismatch (restarted epoch) fails closed 409
    const staleRes = await postRpc({ ...procSession, runtimeEpoch: 'epoch-stale-old' }, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Stale runtime', targetScope: 'project_shared' },
    });
    expect(staleRes.status).toBe(409);
  });

  it('counterexample (P0 #1): restart during RPC readBody or with stale caller runtime binding fails closed without using newer runtime authority', async () => {
    const preRestartSession = seedSession({
      name: BRAIN_SESSION,
      runtimeType: 'process',
      agentType: 'claude-code',
      providerId: 'claude-code',
      state: 'running',
      sessionInstanceId: 'inst-r2-ce',
      runtimeEpoch: 'epoch-r2-old',
    });

    const newEpochToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-r2-new-epoch',
    });
    expect(newEpochToken).toBeTruthy();

    // 1. Chunked POST to MEMORY_MCP_DAEMON_RPC_PATH: session restarts during `await readBody(...)`.
    const rpcPayload = JSON.stringify({
      sessionInstanceId: preRestartSession.sessionInstanceId,
      runtimeEpoch: preRestartSession.runtimeEpoch,
      serverId: SERVER_ID,
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Stale RPC during readBody', targetScope: 'project_shared' },
    });
    const splitAt = Math.floor(rpcPayload.length / 2);

    let resolveArrived!: () => void;
    const reqArrived = new Promise<void>((resolve) => { resolveArrived = resolve; });
    const onRequest = (incoming: http.IncomingMessage) => {
      if (incoming.url === MEMORY_MCP_DAEMON_RPC_PATH) resolveArrived();
    };
    hookServer.on('request', onRequest);

    const requestCountBefore = testServer.requestLogs.length;
    try {
      const chunkedResponse = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({
          agent: false,
          hostname: '127.0.0.1',
          port: hookPort,
          path: MEMORY_MCP_DAEMON_RPC_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(rpcPayload)),
            'x-imcodes-session': preRestartSession.name,
            [HOOK_SESSION_CREDENTIAL_HEADER]: preRestartSession.hookCredential!,
          },
        }, (res) => {
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> });
          });
        });
        req.on('error', reject);
        req.write(rpcPayload.slice(0, splitAt));
        void reqArrived.then(() => {
          // Simulate daemon/session restart mid-readBody with a fresh runtimeEpoch & owner authority.
          upsertSession({
            ...preRestartSession,
            runtimeEpoch: 'epoch-r2-new',
          });
          bindProcessSharedMachineActivity(
            BRAIN_SESSION,
            { sessionInstanceId: preRestartSession.sessionInstanceId!, runtimeEpoch: 'epoch-r2-new' },
            { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: newEpochToken! },
            { sessionRunning: true },
          );
          req.end(rpcPayload.slice(splitAt));
        });
      });

      expect(chunkedResponse.status).toBe(409);
      expect(chunkedResponse.body).toMatchObject({ ok: false, error: 'daemon_memory_worker_stale_runtime' });
      expect(testServer.requestLogs.length).toBe(requestCountBefore);
      expect(testServer.projections.size).toBe(0);
    } finally {
      hookServer.removeListener('request', onRequest);
    }

    // 2. Direct `invokeDaemonMemoryMcpTool` with caller bound to stale `epoch-r2-old` while live session is `epoch-r2-new`
    // MUST fail closed and NEVER adopt `epoch-r2-new`'s live turn authority across `await import(...)`.
    const staleCaller = {
      userId: OWNER_ID,
      namespace: preRestartSession.contextNamespace!,
      sessionName: BRAIN_SESSION,
      sessionInstanceId: preRestartSession.sessionInstanceId!,
      runtimeEpoch: 'epoch-r2-old',
      projectName: PROJECT_NAME,
      projectRoot: preRestartSession.projectDir,
      serverId: SERVER_ID,
      providerId: 'claude-code',
      transport: 'in_process' as const,
    };
    const staleToolRes = await invokeDaemonMemoryMcpTool(staleCaller, MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION, {
      content: 'Stale caller invocation must not use newer runtime authority',
      targetScope: 'project_shared',
    });
    expect(staleToolRes).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    expect(String(staleToolRes.message ?? '')).toContain('shared_machine_authority_unavailable');
    expect(testServer.requestLogs.length).toBe(requestCountBefore);
    expect(testServer.projections.size).toBe(0);

    // 3. Matching live caller (`epoch-r2-new`) succeeds cleanly.
    const liveRes = await invokeDaemonMemoryMcpTool(
      { ...staleCaller, runtimeEpoch: 'epoch-r2-new' },
      MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      { content: 'Fresh runtime invocation succeeds', targetScope: 'project_shared' },
    );
    expect(liveRes).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    expect(testServer.projections.size).toBe(1);
  });

  it('counterexample (P0 #2): rejected shared write never writes SQLite first and preserves previously published projection and observation on duplicate-content retry', async () => {
    const ownerSession = seedSession({
      name: BRAIN_SESSION,
      runtimeType: 'process',
      agentType: 'claude-code',
      providerId: 'claude-code',
      state: 'running',
      sessionInstanceId: 'inst-r2-dup',
      runtimeEpoch: 'epoch-r2-dup',
    });

    const ownerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-r2-dup-pub',
    });
    expect(ownerToken).toBeTruthy();
    bindProcessSharedMachineActivity(
      BRAIN_SESSION,
      { sessionInstanceId: ownerSession.sessionInstanceId!, runtimeEpoch: ownerSession.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerToken! },
      { sessionRunning: true },
    );

    const duplicateContent = 'Confirmed shared invariant preserved on unauthorized retry';
    const firstRes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: duplicateContent, targetScope: 'project_shared' },
    });
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toMatchObject({
      ok: true,
      result: { status: 'ok', scope: 'project_shared', state: 'active' },
    });
    const firstProjId = String((firstRes.body.result as { projectionId: string }).projectionId);
    const localBefore = getProcessedProjectionById(firstProjId);
    expect(localBefore).toBeDefined();
    expect(localBefore?.summary).toBe(duplicateContent);
    const sharedNs = localBefore!.namespace;
    expect(testServer.projections.get(firstProjId)?.status).toBe('active');
    const nsRowBefore = ensureContextNamespace(sharedNs);
    const obsBefore = listContextObservations({ namespaceId: nsRowBefore.id });
    expect(obsBefore.some((o) => o.projectionId === firstProjId && o.state === 'active')).toBe(true);
    expect(getReplicationState(sharedNs)?.pendingProjectionIds ?? []).toEqual([]);

    // An idle owner retains its tree grant until the session is removed.
    releaseProcessSharedMachineAuthority(BRAIN_SESSION, { forceSettle: true });
    upsertSession({ ...ownerSession, state: 'idle' });
    markTreeSessionIdle(BRAIN_SESSION);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: BRAIN_SESSION,
      identity: { sessionInstanceId: ownerSession.sessionInstanceId!, runtimeEpoch: ownerSession.runtimeEpoch! },
      sessionRunning: false,
    }).authority).toBe(ownerToken);

    cleanupSessionSharedMachineAuthorityOnRemoval(BRAIN_SESSION);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: BRAIN_SESSION,
      identity: { sessionInstanceId: ownerSession.sessionInstanceId!, runtimeEpoch: ownerSession.runtimeEpoch! },
      sessionRunning: false,
    }).authority).toBeNull();
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    expect(revokeAllTurnAuthorityGrantsForServer(SERVER_ID)).toBe(1);

    // Retry with IDENTICAL content: must hit the server with absent authority, fail closed (403),
    // and NEVER delete/corrupt `firstProjId` locally or remotely!
    const logsBeforeAbsentRetry = testServer.requestLogs.length;
    const retryRejected = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: duplicateContent, targetScope: 'project_shared' },
    });
    expect(retryRejected.status).toBe(200);
    expect(retryRejected.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((retryRejected.body.result as { message?: string }).message ?? '')).toContain('shared_host_daemon_authority_required');
    expect(testServer.requestLogs.slice(logsBeforeAbsentRetry)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: `/api/server/${SERVER_ID}/shared-context/processed`,
        authorityHeader: null,
        status: 403,
      }),
    ]);

    // Prior published record in BOTH server and local SQLite (`context_processed_local` & `context_observations`) MUST remain intact!
    expect(testServer.projections.get(firstProjId)?.status).toBe('active');
    const localAfter = getProcessedProjectionById(firstProjId);
    expect(localAfter).toBeDefined();
    expect(localAfter?.updatedAt).toBe(localBefore?.updatedAt);
    expect(localAfter?.summary).toBe(duplicateContent);
    const obsAfter = listContextObservations({ namespaceId: nsRowBefore.id });
    expect(obsAfter.some((o) => o.projectionId === firstProjId && o.state === 'active')).toBe(true);
    expect(getReplicationState(sharedNs)?.pendingProjectionIds ?? []).toEqual([]);

    // Brand-new rejected shared write must also leave ZERO local projections or observations behind.
    const logsBeforeBrandNewAbsent = testServer.requestLogs.length;
    const brandNewRejected = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Unpublished rejected shared note', targetScope: 'project_shared' },
    });
    expect(brandNewRejected.status).toBe(200);
    expect(brandNewRejected.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((brandNewRejected.body.result as { message?: string }).message ?? '')).toContain('shared_host_daemon_authority_required');
    expect(testServer.requestLogs.slice(logsBeforeBrandNewAbsent)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: `/api/server/${SERVER_ID}/shared-context/processed`,
        authorityHeader: null,
        status: 403,
      }),
    ]);
    expect(listProcessedProjections(sharedNs).map((p) => p.id)).toEqual([firstProjId]);
    expect(listContextObservations({ namespaceId: nsRowBefore.id }).map((o) => o.projectionId)).toEqual([firstProjId]);
    expect(getReplicationState(sharedNs)?.pendingProjectionIds ?? []).toEqual([]);

    // Explicit server-side token revocation while the daemon still holds an owner token must
    // reject with `shared_machine_authority_invalid` (distinct from absent-header rejection)
    // and likewise leave duplicate/new SQLite, server, and pending states untouched.
    const revokedOwnerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-r2-dup-revoked',
    });
    expect(revokedOwnerToken).toBeTruthy();
    upsertSession({ ...ownerSession, state: 'running' });
    bindProcessSharedMachineActivity(
      BRAIN_SESSION,
      { sessionInstanceId: ownerSession.sessionInstanceId!, runtimeEpoch: ownerSession.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: revokedOwnerToken! },
      { sessionRunning: true },
    );
    expect(revokeTurnAuthorityGrantByToken(SERVER_ID, revokedOwnerToken!)).toBe(true);

    const logsBeforeRevokedDup = testServer.requestLogs.length;
    const revokedDupRes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: duplicateContent, targetScope: 'project_shared' },
    });
    expect(revokedDupRes.status).toBe(200);
    expect(revokedDupRes.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((revokedDupRes.body.result as { message?: string }).message ?? '')).toContain('shared_machine_authority_invalid');
    expect(testServer.requestLogs.slice(logsBeforeRevokedDup)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: `/api/server/${SERVER_ID}/shared-context/processed`,
        authorityHeader: revokedOwnerToken,
        status: 403,
      }),
    ]);

    const logsBeforeRevokedNew = testServer.requestLogs.length;
    const revokedNewRes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Unpublished write after token revocation', targetScope: 'project_shared' },
    });
    expect(revokedNewRes.status).toBe(200);
    expect(revokedNewRes.body).toMatchObject({
      ok: true,
      result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN },
    });
    expect(String((revokedNewRes.body.result as { message?: string }).message ?? '')).toContain('shared_machine_authority_invalid');
    expect(testServer.requestLogs.slice(logsBeforeRevokedNew)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: `/api/server/${SERVER_ID}/shared-context/processed`,
        authorityHeader: revokedOwnerToken,
        status: 403,
      }),
    ]);

    expect(testServer.projections.get(firstProjId)?.status).toBe('active');
    const localAfterRevoke = getProcessedProjectionById(firstProjId);
    expect(localAfterRevoke?.updatedAt).toBe(localBefore?.updatedAt);
    expect(localAfterRevoke?.summary).toBe(duplicateContent);
    expect(listProcessedProjections(sharedNs).map((p) => p.id)).toEqual([firstProjId]);
    expect(listContextObservations({ namespaceId: nsRowBefore.id }).map((o) => o.projectionId)).toEqual([firstProjId]);
    expect(getReplicationState(sharedNs)?.pendingProjectionIds ?? []).toEqual([]);
  });

  it('counterexample (Round 3 P0): duplicate submissions without idempotencyKey reuse owned projection ID, preserve summary_fingerprint & merge sources, recover lost ACK cleanly, and avoid cross-host ID collisions', async () => {
    const ownerSession = seedSession({
      name: BRAIN_SESSION,
      runtimeType: 'process',
      agentType: 'claude-code',
      providerId: 'claude-code',
      state: 'running',
      sessionInstanceId: 'inst-r3-ce',
      runtimeEpoch: 'epoch-r3-ce',
    });

    const ownerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-r3-pub',
    });
    expect(ownerToken).toBeTruthy();
    bindProcessSharedMachineActivity(
      BRAIN_SESSION,
      { sessionInstanceId: ownerSession.sessionInstanceId!, runtimeEpoch: ownerSession.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerToken! },
      { sessionRunning: true },
    );

    // 1. Pre-existing local projection created earlier via non-explicit writeProcessedProjection (with summary_fingerprint)
    const legacyNs = {
      scope: 'project_shared' as const,
      projectId: PROJECT_REPO,
      userId: OWNER_ID,
    };
    const legacyExisting = writeProcessedProjection({
      namespace: legacyNs,
      class: 'durable_memory_candidate',
      origin: 'user_note',
      sourceEventIds: ['turn-legacy-0'],
      summary: 'Reusable owned shared decision',
      content: {
        text: 'Reusable owned shared decision',
        sourceServerId: SERVER_ID,
        createdByUserId: OWNER_ID,
      },
      createdAt: 1000,
      updatedAt: 1000,
    });

    // Submit identical content WITHOUT idempotencyKey (turn-1 then turn-2): must reuse `legacyExisting.id` & merge sourceEventIds
    const reuseRes1 = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Reusable owned shared decision', targetScope: 'project_shared', turnId: 'turn-1' },
    });
    expect(reuseRes1.status).toBe(200);
    expect(reuseRes1.body).toMatchObject({
      ok: true,
      result: { status: 'ok', projectionId: legacyExisting.id, scope: 'project_shared', state: 'active' },
    });

    const reuseRes2 = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Reusable owned shared decision', targetScope: 'project_shared', turnId: 'turn-2' },
    });
    expect(reuseRes2.status).toBe(200);
    expect(reuseRes2.body).toMatchObject({
      ok: true,
      result: { status: 'ok', projectionId: legacyExisting.id, scope: 'project_shared', state: 'active' },
    });

    const localMerged = getProcessedProjectionById(legacyExisting.id);
    expect(localMerged).toBeDefined();
    expect(localMerged?.createdAt).toBe(1000);
    expect(localMerged?.sourceEventIds).toEqual(['turn-legacy-0', 'turn-1', 'turn-2']);
    expect(listProcessedProjections(legacyNs).filter((p) => p.summary === 'Reusable owned shared decision')).toHaveLength(1);

    // 2. First-save duplicate submission WITHOUT idempotencyKey converges to single deterministic ID & merges sources
    const dupContent = 'First-save converged shared rule';
    const firstSave = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: dupContent, targetScope: 'project_shared', turnId: 'turn-a' },
    });
    const secondSave = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: dupContent, targetScope: 'project_shared', turnId: 'turn-b' },
    });
    expect(firstSave.body).toMatchObject({ ok: true, result: { status: 'ok' } });
    expect(secondSave.body).toMatchObject({ ok: true, result: { status: 'ok' } });
    const convergedId = String((firstSave.body.result as { projectionId: string }).projectionId);
    expect((secondSave.body.result as { projectionId: string }).projectionId).toBe(convergedId);
    expect(getProcessedProjectionById(convergedId)?.sourceEventIds).toEqual(['turn-a', 'turn-b']);

    // Writing again locally without id must also preserve summary_fingerprint & reuse `convergedId`
    const fpCheck = writeProcessedProjection({
      namespace: legacyNs,
      class: 'durable_memory_candidate',
      origin: 'user_note',
      sourceEventIds: ['turn-c'],
      summary: dupContent,
      content: { text: dupContent, sourceServerId: SERVER_ID, createdByUserId: OWNER_ID },
    });
    expect(fpCheck.id).toBe(convergedId);
    expect(fpCheck.sourceEventIds).toEqual(['turn-a', 'turn-b', 'turn-c']);

    // 3. Lost-ACK retry without idempotencyKey converges to identical ID cleanly with zero orphaned SQLite rows on error
    const realFetch = globalThis.fetch;
    const lostAckSentIds: string[] = [];
    let simulateLostAck = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/shared-context/processed')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { projections?: Array<{ id: string }> };
        const sentId = parsed.projections?.[0]?.id ?? '';
        lostAckSentIds.push(sentId);
        const serverResp = await realFetch(input, init);
        if (simulateLostAck) {
          throw new Error('ECONNRESET');
        }
        return serverResp;
      }
      return realFetch(input, init);
    });
    try {
      const lostRes = await postRpc(ownerSession, {
        tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        input: { content: 'Lost ACK recovery note', targetScope: 'project_shared', turnId: 'turn-lost-1' },
      });
      expect(lostRes.status).toBe(200);
      expect(lostRes.body).toMatchObject({ ok: true, result: { status: 'error' } });
      expect(listProcessedProjections(legacyNs).some((p) => p.summary === 'Lost ACK recovery note')).toBe(false);

      simulateLostAck = false;
      const recoveredRes = await postRpc(ownerSession, {
        tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        input: { content: 'Lost ACK recovery note', targetScope: 'project_shared', turnId: 'turn-lost-2' },
      });
      expect(recoveredRes.status).toBe(200);
      expect(recoveredRes.body).toMatchObject({
        ok: true,
        result: { status: 'ok', projectionId: lostAckSentIds[0], scope: 'project_shared', state: 'active' },
      });
      expect(lostAckSentIds[1]).toBe(lostAckSentIds[0]);
      expect(JSON.parse(testServer.projections.get(lostAckSentIds[0]!)!.source_event_ids_json)).toEqual([
        'turn-lost-1',
        'turn-lost-2',
      ]);
      expect(getProcessedProjectionById(lostAckSentIds[0]!)?.sourceEventIds).toEqual(['turn-lost-2']);
    } finally {
      fetchSpy.mockRestore();
    }

    // 4. Two publishing hosts sharing the same user, project_shared scope, content, AND explicit idempotencyKey do NOT collide
    const sharedExplicitContent = 'Cross-host shared fact with explicit idempotencyKey';
    const hostARes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: {
        content: sharedExplicitContent,
        targetScope: 'project_shared',
        idempotencyKey: 'shared-explicit-key',
      },
    });
    expect(hostARes.status).toBe(200);
    expect(hostARes.body).toMatchObject({ ok: true, result: { status: 'ok' } });
    const hostAProjId = String((hostARes.body.result as { projectionId: string }).projectionId);

    // Second host (SERVER_ID_PEER) publishes with the EXACT same user, namespace, content, and explicit key
    const peerOwnerToken = await issueOwnerMachineAuthorityForSession(testServer.db, {
      actorUserId: OWNER_ID,
      sourceServerId: SERVER_ID_PEER,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      actionId: 'act-r3-peer-pub',
    });
    expect(peerOwnerToken).toBeTruthy();

    const hostBCaller = {
      userId: OWNER_ID,
      namespace: ownerSession.contextNamespace!,
      sessionName: BRAIN_SESSION,
      projectName: PROJECT_NAME,
      projectRoot: ownerSession.projectDir,
      serverId: SERVER_ID_PEER,
      providerId: 'claude-code',
      transport: 'in_process' as const,
    };
    const hostBRes = await saveObservation(
      {
        content: sharedExplicitContent,
        targetScope: 'project_shared',
        idempotencyKey: 'shared-explicit-key',
      },
      hostBCaller,
      {
        writeProcessedProjection: (inp) => writeProcessedProjection(inp),
        findPriorSharedProjection: async () => getProcessedProjectionById(hostAProjId) ?? null,
        loadCredentials: async () => ({ workerUrl: cloudUrl, serverId: SERVER_ID_PEER, token: DAEMON_TOKEN_PEER }),
        loadSharedMachineAuthority: async () => peerOwnerToken!,
      },
    );
    expect(hostBRes).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    const hostBProjId = (hostBRes as { projectionId: string }).projectionId;
    expect(hostBProjId).not.toBe(hostAProjId);
    expect(testServer.projections.get(hostAProjId)?.server_id).toBe(SERVER_ID);
    expect(testServer.projections.get(hostBProjId)?.server_id).toBe(SERVER_ID_PEER);
    expect(testServer.projections.get(hostAProjId)?.status).toBe('active');
    expect(testServer.projections.get(hostBProjId)?.status).toBe('active');

    // 5. Concurrent first-publish on the same host with varying idempotencyKeys & casing/whitespace converges cleanly
    const [concE2e1, concE2e2] = await Promise.all([
      postRpc(ownerSession, {
        tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        input: { content: '  Concurrent E2E Rule  ', targetScope: 'project_shared', idempotencyKey: 'conc-e2e-1' },
      }),
      postRpc(ownerSession, {
        tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        input: { content: 'concurrent e2e rule', targetScope: 'project_shared', idempotencyKey: 'conc-e2e-2' },
      }),
    ]);
    expect(concE2e1.body).toMatchObject({ ok: true, result: { status: 'ok', scope: 'project_shared', state: 'active' } });
    expect(concE2e2.body).toMatchObject({ ok: true, result: { status: 'ok', scope: 'project_shared', state: 'active' } });
    const concId1 = String((concE2e1.body.result as { projectionId: string }).projectionId);
    const concId2 = String((concE2e2.body.result as { projectionId: string }).projectionId);
    expect(concId1).toBe(concId2);
    expect(listProcessedProjections(legacyNs).filter((p) => p.id === concId1)).toHaveLength(1);
    expect(getProcessedProjectionById(concId1)?.sourceEventIds).toEqual(expect.arrayContaining(['conc-e2e-1', 'conc-e2e-2']));
    expect(JSON.parse(testServer.projections.get(concId1)!.source_event_ids_json)).toEqual(
      expect.arrayContaining(['conc-e2e-1', 'conc-e2e-2']),
    );

    // 6. Upgrade retry boundary: atomic supersede committed with pre-upgrade `supersede:<target>:<fingerprint>` formula
    // and lost ACK retries cleanly through upgraded daemon (no 409 target_not_active).
    const preUpgradeTargetRes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: { content: 'Pre-upgrade target observation', targetScope: 'project_shared' },
    });
    expect(preUpgradeTargetRes.body).toMatchObject({ ok: true, result: { status: 'ok' } });
    const oldTargetId = String((preUpgradeTargetRes.body.result as { projectionId: string }).projectionId);
    const oldTargetRef = registerMemoryShortRef({
      kind: 'projection',
      id: oldTargetId,
      namespace: { scope: 'project_shared', projectId: PROJECT_REPO, userId: OWNER_ID },
    });

    const replacementContent = 'Post-upgrade retried supersede content';
    const supersedeNs = { scope: 'project_shared' as const, projectId: PROJECT_REPO, userId: OWNER_ID };
    const supersedeScopeKey = serializeContextNamespace(supersedeNs);
    const replacementFp = computeMemoryFingerprint({ kind: 'note', content: replacementContent, scopeKey: supersedeScopeKey });
    const preUpgradeSupersedeId = `proj:${computeMemoryFingerprint({
      kind: 'note',
      content: `supersede:${oldTargetId}:${replacementFp}`,
      scopeKey: supersedeScopeKey,
    })}`;

    // Simulate pre-upgrade commit directly on /shared-context/supersede with lost ACK (nothing saved locally)
    const preUpgradeCommit = await fetch(`${cloudUrl}/api/server/${SERVER_ID}/shared-context/supersede`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_MACHINE_AUTHORITY_HEADER]: ownerToken!,
      },
      body: JSON.stringify({
        namespace: supersedeNs,
        projection: {
          id: preUpgradeSupersedeId,
          namespace: supersedeNs,
          class: 'durable_memory_candidate',
          origin: 'user_note',
          sourceEventIds: [`obs:${replacementFp}`],
          summary: replacementContent,
          content: { text: replacementContent },
          contentHash: '',
          createdAt: 5000,
          updatedAt: 5000,
        },
        supersedeTargetId: oldTargetId,
      }),
    });
    expect(preUpgradeCommit.status).toBe(200);
    expect(testServer.projections.get(oldTargetId)?.status).toBe('archived');
    expect(testServer.projections.get(oldTargetId)?.superseded_by_id).toBe(preUpgradeSupersedeId);
    expect(getProcessedProjectionById(preUpgradeSupersedeId)).toBeUndefined();

    // Retry through upgraded daemon entry with same replacesRef & content -> idempotent 200 ok!
    const upgradeRetryRes = await postRpc(ownerSession, {
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      input: {
        content: replacementContent,
        targetScope: 'project_shared',
        replacesRef: oldTargetRef,
      },
    });
    expect(upgradeRetryRes.status).toBe(200);
    expect(upgradeRetryRes.body).toMatchObject({
      ok: true,
      result: {
        status: 'ok',
        projectionId: preUpgradeSupersedeId,
        retiredIds: [oldTargetId],
        scope: 'project_shared',
        state: 'active',
      },
    });
    expect(getProcessedProjectionById(oldTargetId)).toBeUndefined();
    expect(getProcessedProjectionById(preUpgradeSupersedeId)).toBeDefined();
  });
});
