import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  canonicalJsonStringify,
  type ExternalMcpCatalogFrame,
  type ExternalMcpResultPayload,
} from '../../shared/external-mcp.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import {
  EXTERNAL_MCP_HOST_ROLES,
  claimExternalMcpCatalogOwnershipDb,
  clearExternalMcpCatalogDb,
  isExternalMcpHostRole,
  persistExternalMcpCatalogDb,
} from '../src/ws/external-mcp-bridge.js';

const mockState = vi.hoisted(() => ({
  authority: {
    ok: true as const,
    kind: 'owner_daemon' as const,
    isDaemon: true as const,
    userId: 'user-owner',
    actorUserId: 'user-owner',
    sourceServerId: 'srv-full-1',
    restrictedSharedHost: false,
    hasTurnAuthority: true,
  } as Record<string, unknown>,
  nodeRole: 'full' as string,
  accessibleRows: [] as Array<Record<string, unknown>>,
  serverRowsById: new Map<string, Record<string, unknown>>(),
  targetAliases: new Map<string, string>(),
  gateCalls: 0,
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('userId', mockState.authority.userId);
    c.set('role', 'user');
    c.set('nodeRole', mockState.nodeRole);
    if (mockState.authority.isDaemon) c.set('authServerId', mockState.authority.sourceServerId);
    await next();
  },
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: vi.fn(async () => mockState.authority),
  daemonScopeFailure: vi.fn((c: { json: (body: unknown, status: number) => Response }, a: { status: number; reason: string }) =>
    c.json({ error: 'forbidden', reason: a.reason }, a.status)),
}));

vi.mock('../src/share/host-cli-control.js', () => ({
  resolveHostCliControlPolicy: vi.fn(async () => ({ enabled: false })),
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: vi.fn(async (_db: unknown, ref: string) => {
    if (mockState.targetAliases.has(ref)) return mockState.targetAliases.get(ref)!;
    return mockState.serverRowsById.has(ref) ? ref : null;
  }),
  listAccessibleControlledMachines: vi.fn(async () => mockState.accessibleRows),
  listHostCliControlledMachines: vi.fn(async () => mockState.accessibleRows),
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  listActorOperableMachineAccess: vi.fn(async () => new Map()),
}));

vi.mock('../src/security/machine-action-gate.js', () => ({
  describeActionPayload: vi.fn((raw: string) => ({
    commandHash: createHash('sha256').update(raw).digest('hex'),
    commandPreview: raw.slice(0, 64),
  })),
  sha256Hex: vi.fn((raw: string) => createHash('sha256').update(raw).digest('hex')),
  gateMachineAction: vi.fn(async () => {
    mockState.gateCalls += 1;
    return {
      ok: true as const,
      admission: { target: { access_source: 'owner' } },
    };
  }),
}));

vi.mock('../src/security/machine-exec-audit.js', () => ({
  stageMachineExecAuditIntent: vi.fn(() => undefined),
  settleMachineExecAuditIntent: vi.fn(() => true),
}));

vi.mock('../src/util/presence-route.js', () => ({
  resolveEffectivePresenceBatch: vi.fn(async (rows: Array<{ serverId: string }>) =>
    new Map(rows.map((r) => [r.serverId, { online: true, lastHeartbeatAt: Date.now(), lease: null, storeError: false }]))),
  resolveEffectivePresenceState: vi.fn(async () => ({
    online: true,
    lastHeartbeatAt: Date.now(),
    lease: null,
    storeError: false,
  })),
}));

import { createMcpExtensionsRoutes, type ExternalMcpDispatcher } from '../src/routes/mcp-extensions.js';

function makeCatalog(toolName = 'local_ping'): ExternalMcpCatalogFrame {
  return {
    type: 'external_mcp.catalog',
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    sources: [
      {
        sourceId: 'local_src',
        group: { id: 'local_grp', summary: 'Local daemon tools', aliases: ['local'] },
        tools: [
          {
            name: toolName,
            description: 'Ping the local daemon provider',
            inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
            accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
          },
        ],
      },
    ],
  };
}

function makeFakeDb(): Database {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM servers') && sql.includes('node_role = $2') && sql.includes('user_id = $1')) {
        const [userId, role, status] = params;
        return [...mockState.serverRowsById.values()].filter((row) =>
          row.user_id === userId
          && row.node_role === role
          && row.status === status
          && row.revoked_at == null
          && row.external_mcp_catalog != null
          && row.external_mcp_catalog_owner != null);
      }
      if (sql.includes('FROM servers') && sql.includes('ANY($1::text[])')) {
        const ids = params[0] as string[];
        return ids
          .map((id) => mockState.serverRowsById.get(id))
          .filter((row): row is Record<string, unknown> => Boolean(row && row.node_role === params[1] && row.revoked_at == null));
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
        return mockState.serverRowsById.get(params[0] as string) ?? null;
      }
      return null;
    }),
  } as unknown as Database;
}

describe('server external MCP FULL daemon admission', () => {
  const fullCatalog = makeCatalog('full_ping');
  const fullCatalogJson = canonicalJsonStringify(fullCatalog);
  const controlledCatalog = makeCatalog('ctrl_ping');
  const controlledCatalogJson = canonicalJsonStringify(controlledCatalog);

  let dispatcherCalls: Array<{ targetServerId: string; sourceId: string; toolName: string }> = [];
  let app: Hono<{ Bindings: Env }>;

  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    mockState.serverRowsById.clear();
    mockState.targetAliases.clear();
    mockState.accessibleRows = [];
    mockState.gateCalls = 0;
    dispatcherCalls = [];

    mockState.authority = {
      ok: true,
      kind: 'owner_daemon',
      isDaemon: true,
      userId: 'user-owner',
      actorUserId: 'user-owner',
      sourceServerId: 'srv-full-1',
      restrictedSharedHost: false,
      hasTurnAuthority: true,
    };
    mockState.nodeRole = NODE_ROLE.FULL;

    mockState.serverRowsById.set('srv-full-1', {
      id: 'srv-full-1',
      user_id: 'user-owner',
      node_id: null,
      display_name: 'My Full Daemon',
      ref_name: 'full-1',
      node_role: NODE_ROLE.FULL,
      status: 'online',
      last_heartbeat_at: Date.now(),
      revoked_at: null,
      exec_enabled: false,
      external_mcp_catalog: fullCatalogJson,
      external_mcp_catalog_owner: '10:owner-tok',
    });
    mockState.serverRowsById.set('srv-ctrl-1', {
      id: 'srv-ctrl-1',
      user_id: 'user-owner',
      node_id: 'node-1',
      display_name: 'My Edge',
      ref_name: 'edge-1',
      node_role: NODE_ROLE.CONTROLLED,
      status: 'online',
      last_heartbeat_at: Date.now(),
      revoked_at: null,
      exec_enabled: true,
      external_mcp_catalog: controlledCatalogJson,
      external_mcp_catalog_owner: '11:ctrl-tok',
    });
    mockState.serverRowsById.set('srv-other-full', {
      id: 'srv-other-full',
      user_id: 'user-other',
      node_id: null,
      display_name: 'Other Full',
      ref_name: 'other-full',
      node_role: NODE_ROLE.FULL,
      status: 'online',
      last_heartbeat_at: Date.now(),
      revoked_at: null,
      exec_enabled: false,
      external_mcp_catalog: fullCatalogJson,
      external_mcp_catalog_owner: '12:other-tok',
    });
    mockState.accessibleRows = [mockState.serverRowsById.get('srv-ctrl-1')!];

    const dispatcher: ExternalMcpDispatcher = async (targetServerId, frame) => {
      dispatcherCalls.push({ targetServerId, sourceId: frame.sourceId, toolName: frame.toolName });
      const result: ExternalMcpResultPayload = {
        correlationId: frame.correlationId,
        ok: true,
        result: { content: [{ type: 'text', text: `ok:${targetServerId}:${frame.toolName}` }] },
        durationMs: 1,
      };
      return { online: true, result };
    };

    const routes = createMcpExtensionsRoutes(dispatcher);
    app = new Hono<{ Bindings: Env }>();
    app.route('/api', routes);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('external-mcp-bridge admits both CONTROLLED and FULL roles with owner-token + epoch SQL guards', async () => {
    expect(isExternalMcpHostRole(NODE_ROLE.CONTROLLED)).toBe(true);
    expect(isExternalMcpHostRole(NODE_ROLE.FULL)).toBe(true);
    expect(isExternalMcpHostRole('unknown')).toBe(false);
    expect(EXTERNAL_MCP_HOST_ROLES).toEqual([NODE_ROLE.CONTROLLED, NODE_ROLE.FULL]);

    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const fakeDb = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return [{ external_mcp_catalog_owner: '10:tok' }];
      }),
    } as unknown as Database;

    expect(await claimExternalMcpCatalogOwnershipDb(fakeDb, 'srv-full-1', '10:tok', '10')).toBe(true);
    await persistExternalMcpCatalogDb(fakeDb, 'srv-full-1', '10:tok', '10', '{}');
    await clearExternalMcpCatalogDb(fakeDb, 'srv-full-1', '10:tok', '10');

    expect(calls[0]!.sql).toContain('ANY($4::text[])');
    expect(calls[0]!.sql).toContain('$3::bigint > COALESCE(external_mcp_catalog_epoch, 0)');
    expect(calls[0]!.params[3]).toEqual(EXTERNAL_MCP_HOST_ROLES);
    expect(calls[1]!.sql).toContain('external_mcp_catalog_owner = $4');
    expect(calls[1]!.sql).toContain('external_mcp_catalog_epoch = $5::bigint');
    expect(calls[2]!.sql).toContain('external_mcp_catalog_owner = $3');
    expect(calls[2]!.sql).toContain('external_mcp_catalog_epoch = $4::bigint');
  });

  it('lists both controlled nodes and owner FULL daemons, hiding FULL daemons from participant_daemon', async () => {
    const db = makeFakeDb();
    const ownerRes = await app.request('/api/mcp/extensions', { method: 'GET' }, { DB: db, JWT_SIGNING_KEY: 'k' } as Env);
    expect(ownerRes.status).toBe(200);
    const ownerBody = await ownerRes.json() as { tools: Array<{ name: string; targetMachines?: Array<{ serverId: string }> }> };
    expect(ownerBody.tools.map((t) => t.name).sort()).toEqual(['ctrl_ping', 'full_ping']);
    expect(ownerBody.tools.find((t) => t.name === 'full_ping')?.targetMachines?.map((m) => m.serverId)).toEqual(['srv-full-1']);

    mockState.authority = {
      ok: true,
      kind: 'participant_daemon',
      isDaemon: true,
      userId: 'user-owner',
      actorUserId: 'user-guest',
      sourceServerId: 'srv-full-1',
    };
    const partRes = await app.request('/api/mcp/extensions', { method: 'GET' }, { DB: db, JWT_SIGNING_KEY: 'k' } as Env);
    expect(partRes.status).toBe(200);
    const partBody = await partRes.json() as { tools: Array<{ name: string }> };
    expect(partBody.tools.map((t) => t.name)).not.toContain('full_ping');
  });

  it('allows owner self-invoke & interactive_user on FULL daemon while denying cross-tenant & participant_daemon', async () => {
    const db = makeFakeDb();
    const env = { DB: db, JWT_SIGNING_KEY: 'k' } as Env;

    // Owner FULL daemon self-invoke succeeds.
    const selfRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-full-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'full_ping', arguments: { msg: 'hi' } }),
    }, env);
    expect(selfRes.status).toBe(200);
    expect(dispatcherCalls).toEqual([{ targetServerId: 'srv-full-1', sourceId: 'local_src', toolName: 'full_ping' }]);

    // Owner interactive_user invoke succeeds.
    mockState.authority = {
      ok: true,
      kind: 'interactive_user',
      isDaemon: false,
      userId: 'user-owner',
      actorUserId: 'user-owner',
    };
    const userRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-full-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'full_ping', arguments: {} }),
    }, env);
    expect(userRes.status).toBe(200);

    // Cross-tenant invoke fails closed (403).
    const crossRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-other-full', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'full_ping', arguments: {} }),
    }, env);
    expect(crossRes.status).toBe(403);

    // participant_daemon invoke on owner FULL daemon fails closed (403).
    mockState.authority = {
      ok: true,
      kind: 'participant_daemon',
      isDaemon: true,
      userId: 'user-owner',
      actorUserId: 'user-guest',
      sourceServerId: 'srv-full-1',
    };
    const partRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-full-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'full_ping', arguments: {} }),
    }, env);
    expect(partRes.status).toBe(403);

    // Controlled node still goes through gateMachineAction unchanged.
    mockState.authority = {
      ok: true,
      kind: 'owner_daemon',
      isDaemon: true,
      userId: 'user-owner',
      actorUserId: 'user-owner',
      sourceServerId: 'srv-full-1',
      restrictedSharedHost: false,
      hasTurnAuthority: true,
    };
    const ctrlRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-ctrl-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ctrl_ping', arguments: {} }),
    }, env);
    expect(ctrlRes.status).toBe(200);
    expect(mockState.gateCalls).toBe(1);
  });
});
