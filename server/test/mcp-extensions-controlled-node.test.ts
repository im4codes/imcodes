import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_PROTOCOL_VERSION,
  type ExternalMcpCatalogFrame,
  type ExternalMcpInvokeFrame,
  type ExternalMcpResultPayload,
} from '../../shared/external-mcp.js';
import { MACHINE_ACTION } from '../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import {
  flushMachineExecAuditBuffer,
  resetMachineExecAuditBuffersForTests,
} from '../src/security/machine-exec-audit.js';
import {
  abandonAllExternalMcpForTarget,
  abandonExternalMcpPriorGenerations,
  cancelPendingExternalMcp,
  externalMcpRegistryStats,
  registerPendingExternalMcp,
  resolvePendingExternalMcp,
} from '../src/ws/external-mcp-registry.js';
import { WsBridge } from '../src/ws/bridge.js';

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
  },
  nodeRole: 'full' as string,
  accessibleRows: [] as Array<Record<string, unknown>>,
  serverRowsById: new Map<string, Record<string, unknown>>(),
  targetAliases: new Map<string, string>(),
  admitDecision: { ok: true as const, target: { access_source: 'owner' } },
  admitCalls: [] as Array<{ targetServerId: string; action: string }>,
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
  listActorOperableMachineAccess: vi.fn(async () => new Map(mockState.accessibleRows.map((r) => [String(r.id), r]))),
  admitMachineAction: vi.fn(async (_db: unknown, input: { targetServerId: string; action: string }) => {
    mockState.admitCalls.push({ targetServerId: input.targetServerId, action: input.action });
    return mockState.admitDecision;
  }),
}));

import { createMcpExtensionsRoutes, type ExternalMcpDispatcher } from '../src/routes/mcp-extensions.js';

function makeCatalog(sourceId: string, tools: ExternalMcpCatalogFrame['sources'][number]['tools']): ExternalMcpCatalogFrame {
  return {
    type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    sources: [
      {
        sourceId,
        group: { id: sourceId, summary: `Group ${sourceId}`, aliases: [`alias_${sourceId}`] },
        tools,
      },
    ],
  };
}

function makeDb(auditInserts: Array<unknown[]> = []): Database {
  return {
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO machine_exec_audit')) {
        auditInserts.push(params ?? []);
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    }),
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO machine_exec_audit')) {
        auditInserts.push(params ?? []);
        return [];
      }
      if (sql.includes('external_mcp_catalog IS NOT NULL')) {
        const ids = (params?.[0] as string[] | undefined) ?? [];
        return ids
          .map((id) => mockState.serverRowsById.get(id))
          .filter((row): row is Record<string, unknown> => Boolean(
            row
            && row.node_role === NODE_ROLE.CONTROLLED
            && row.status === 'online'
            && row.revoked_at == null
            && row.external_mcp_catalog != null,
          ));
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
        const id = String(params?.[0] ?? '');
        return mockState.serverRowsById.get(id) ?? null;
      }
      return null;
    }),
  } as unknown as Database;
}

function makeApp(dispatcher?: ExternalMcpDispatcher) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; nodeRole?: string; authServerId?: string } }>();
  app.route('/api', createMcpExtensionsRoutes(dispatcher));
  return app;
}

describe('external-mcp registry & controlled-node /api/mcp/extensions', () => {
  beforeEach(() => {
    resetMachineActionGateForTests();
    resetMachineExecAuditBuffersForTests();
    __setLoadedEnterpriseServerPluginForTests(null);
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
    mockState.accessibleRows = [];
    mockState.serverRowsById.clear();
    mockState.targetAliases.clear();
    mockState.admitDecision = { ok: true, target: { access_source: 'owner' } };
    mockState.admitCalls = [];
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('enforces generation and targetServerId binding in external-mcp-registry', async () => {
    const p1 = registerPendingExternalMcp('node-srv-1', 'c1', 1, 5_000);
    const p2 = registerPendingExternalMcp('node-srv-1', 'c2', 2, 5_000);

    // Wrong serverId or wrong generation dropped
    expect(resolvePendingExternalMcp('other-srv', 1, {
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'c1',
      ok: true,
      result: { content: [{ type: 'text', text: 'wrong' }] },
    })).toBe(false);
    expect(resolvePendingExternalMcp('node-srv-1', 2, {
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'c1',
      ok: true,
      result: { content: [{ type: 'text', text: 'wrong-gen' }] },
    })).toBe(false);

    expect(abandonExternalMcpPriorGenerations('node-srv-1', 2)).toBe(1);
    expect(await p1).toBeNull();

    expect(resolvePendingExternalMcp('node-srv-1', 2, {
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'c2',
      ok: true,
      result: { content: [{ type: 'text', text: 'ok' }] },
    })).toBe(true);
    expect(await p2).toEqual({
      correlationId: 'c2',
      ok: true,
      result: { content: [{ type: 'text', text: 'ok' }] },
    });

    const p3 = registerPendingExternalMcp('node-srv-1', 'c3', 3, 5_000);
    expect(abandonAllExternalMcpForTarget('node-srv-1')).toBe(1);
    expect(await p3).toBeNull();
    expect(cancelPendingExternalMcp('nonexistent')).toBe(false);
    expect(externalMcpRegistryStats().inFlight).toBe(0);
  });

  it('prevents stale-generation async DB catalog write or disconnect-clear from overwriting newer connection', async () => {
    const writes: Array<{ sql: string; catalog: string | null }> = [];
    let releaseFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let allowFirstWriteFinish!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      allowFirstWriteFinish = resolve;
    });
    let callCount = 0;

    const db = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        callCount += 1;
        const catalog = params?.[1] ? String(params[1]) : null;
        if (callCount === 1) {
          releaseFirstWrite();
          await firstWriteGate;
        }
        writes.push({ sql, catalog });
        return [];
      }),
    } as unknown as Database;

    const bridge = WsBridge.get('srv-race-test-node') as unknown as {
      daemonGeneration: number;
      authenticated: boolean;
      daemonNodeRole: string;
      enqueueExternalMcpCatalogPersist: (d: Database, json: string | null, gen: number, allowAfterDisconnect: boolean) => void;
      externalMcpCatalogPersistChain: Promise<void>;
      externalMcpCatalogSeq: number;
    };

    bridge.daemonGeneration = 1;
    bridge.authenticated = true;
    bridge.daemonNodeRole = NODE_ROLE.CONTROLLED;

    // Gen 1 starts a slow write
    bridge.enqueueExternalMcpCatalogPersist(db, '{"gen":1}', 1, false);
    await firstWriteStarted;

    // Gen 1 queues a disconnect clear (seq=2), then Gen 2 connects immediately and writes (seq=3)
    bridge.enqueueExternalMcpCatalogPersist(db, null, 1, true);
    bridge.daemonGeneration = 2;
    bridge.externalMcpCatalogSeq += 1;
    bridge.enqueueExternalMcpCatalogPersist(db, '{"gen":2}', 2, false);

    // Release Gen 1 write; Gen 1 disconnect clear MUST be skipped, and Gen 2 MUST win!
    allowFirstWriteFinish();
    await bridge.externalMcpCatalogPersistChain;

    expect(writes).toHaveLength(2);
    expect(writes[0]!.catalog).toBe('{"gen":1}');
    expect(writes[1]!.catalog).toBe('{"gen":2}');
  });

  it('merges accessible online controlled-node catalogs without any enterprise plugin, filters offline/revoked/exec-disabled, and preserves plugin precedence', async () => {
    const now = Date.now();
    const catA = makeCatalog('src_alpha', [
      { name: 'shared_tool', description: 'Node A shared', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'plugin_wins', description: 'Node A shadowed', inputSchema: { type: 'object', properties: {} } },
    ]);
    const catB = makeCatalog('src_alpha', [
      { name: 'shared_tool', description: 'Node B shared', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'only_b', description: 'Only on B', inputSchema: { type: 'object', properties: {} }, accessClass: 'execute' },
    ]);

    mockState.accessibleRows = [
      { id: 'srv-b', node_id: 'node-b', display_name: 'Beta', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-a', node_id: 'node-a', display_name: 'Alpha', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-offline', node_id: 'node-off', display_name: 'Off', status: 'offline', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-stale', node_id: 'node-stale', display_name: 'Stale', status: 'online', last_heartbeat_at: now - 600_000, revoked_at: null, exec_enabled: true },
      { id: 'srv-disabled', node_id: 'node-dis', display_name: 'Dis', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: false },
      { id: 'srv-revoked', node_id: 'node-rev', display_name: 'Rev', status: 'online', last_heartbeat_at: now, revoked_at: now - 1000, exec_enabled: true },
    ];
    mockState.serverRowsById.set('srv-a', { id: 'srv-a', node_id: 'node-a', display_name: 'Alpha', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catA });
    mockState.serverRowsById.set('srv-b', { id: 'srv-b', node_id: 'node-b', display_name: 'Beta', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catB });
    mockState.serverRowsById.set('srv-offline', { id: 'srv-offline', node_id: 'node-off', node_role: 'controlled', status: 'offline', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: makeCatalog('src_off', [{ name: 'off_tool', description: 'Off', inputSchema: { type: 'object', properties: {} } }]) });
    mockState.serverRowsById.set('srv-stale', { id: 'srv-stale', node_id: 'node-stale', node_role: 'controlled', status: 'online', last_heartbeat_at: now - 600_000, revoked_at: null, external_mcp_catalog: makeCatalog('src_stale', [{ name: 'stale_tool', description: 'Stale', inputSchema: { type: 'object', properties: {} } }]) });
    mockState.serverRowsById.set('srv-disabled', { id: 'srv-disabled', node_id: 'node-dis', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: makeCatalog('src_dis', [{ name: 'dis_tool', description: 'Dis', inputSchema: { type: 'object', properties: {} } }]) });
    mockState.serverRowsById.set('srv-revoked', { id: 'srv-revoked', node_id: 'node-rev', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: now - 1000, external_mcp_catalog: makeCatalog('src_rev', [{ name: 'rev_tool', description: 'Rev', inputSchema: { type: 'object', properties: {} } }]) });

    const db = makeDb();
    const app = makeApp();
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    // 1. Community mode (no enterprise plugin)
    const commRes = await app.request('/api/mcp/extensions', {}, env);
    expect(commRes.status).toBe(200);
    const commBody = await commRes.json() as { groups: Array<{ id: string }>; tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> }; targetMachines?: Array<{ serverId: string; nodeId?: string }> }> };
    expect(commBody.groups.map((g) => g.id)).toEqual(['src_alpha']);
    expect(commBody.tools.map((t) => t.name)).toEqual(['only_b', 'plugin_wins', 'shared_tool']);
    const sharedTool = commBody.tools.find((t) => t.name === 'shared_tool')!;
    expect(sharedTool.targetMachines?.map((m) => m.nodeId)).toEqual(['node-a', 'node-b']);
    expect(sharedTool.inputSchema.properties.machine).toBeDefined();

    // 2. Enterprise plugin precedence (no duplicate tool name)
    __setLoadedEnterpriseServerPluginForTests({
      listRemoteMcpExtensions: async () => ({
        groups: [{ id: 'ent_grp', summary: 'Enterprise' }],
        tools: [{ name: 'plugin_wins', groupId: 'ent_grp', description: 'Enterprise authoritative', inputSchema: { type: 'object', properties: {} } }],
      }),
    } as unknown as EnterpriseServerPlugin);

    const entRes = await app.request('/api/mcp/extensions', {}, env);
    expect(entRes.status).toBe(200);
    const entBody = await entRes.json() as { tools: Array<{ name: string; description: string }> };
    const pluginMatches = entBody.tools.filter((t) => t.name === 'plugin_wins');
    expect(pluginMatches).toHaveLength(1);
    expect(pluginMatches[0]!.description).toBe('Enterprise authoritative');
  });

  it('routes pod-sticky invoke with VIEW vs fail-closed EXECUTE gating, strips synthetic machine arg, and normalizes multimodal responses', async () => {
    const now = Date.now();
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
    const catalog = makeCatalog('src_ctl', [
      { name: 'view_screen', description: 'Read-only view', inputSchema: { type: 'object', properties: { quality: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'run_action', description: 'Execute action (omitted accessClass -> fail-closed EXECUTE)', inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { name: 'with_machine', description: 'Declares own machine arg', inputSchema: { type: 'object', properties: { machine: { type: 'string' } } }, accessClass: 'view' },
    ]);
    mockState.serverRowsById.set('srv-node-1', { id: 'srv-node-1', node_id: 'node-1', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catalog });
    mockState.targetAliases.set('node-1', 'srv-node-1');
    mockState.accessibleRows = [
      { id: 'srv-node-1', node_id: 'node-1', display_name: 'Node 1', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
    ];

    const dispatched: Array<{ targetServerId: string; frame: ExternalMcpInvokeFrame }> = [];
    let nextDispatchResult: { online: boolean; result?: ExternalMcpResultPayload } = {
      online: true,
      result: {
        correlationId: 'will-be-replaced',
        ok: true,
        durationMs: 12,
        result: {
          content: [
            { type: 'text', text: 'ok' },
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
          ],
        },
      },
    };
    const dispatcher: ExternalMcpDispatcher = async (targetServerId, frame) => {
      dispatched.push({ targetServerId, frame });
      if (nextDispatchResult.result) {
        return { online: nextDispatchResult.online, result: { ...nextDispatchResult.result, correlationId: frame.correlationId } };
      }
      return nextDispatchResult;
    };

    const auditInserts: Array<unknown[]> = [];
    const db = makeDb(auditInserts);
    const app = makeApp(dispatcher);
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    // 1. VIEW tool using canonical nodeId in ?serverId= strips synthetic `machine` arg
    const viewRes = await app.request('/api/mcp/extensions/invoke?serverId=node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: { quality: 'high', machine: 'node-1' } }),
    }, env);
    expect(viewRes.status).toBe(200);
    expect(await viewRes.json()).toEqual({
      content: [
        { type: 'text', text: 'ok' },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ],
    });
    expect(dispatched[0]!.targetServerId).toBe('srv-node-1');
    expect(dispatched[0]!.frame.type).toBe(DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE);
    expect(dispatched[0]!.frame.sourceId).toBe('src_ctl');
    expect(dispatched[0]!.frame.arguments).toEqual({ quality: 'high' });
    expect(mockState.admitCalls[0]).toEqual({ targetServerId: 'srv-node-1', action: MACHINE_ACTION.VIEW });

    // 2. Omitted accessClass defaults fail-closed to MACHINE_ACTION.EXEC and stages audit
    const execRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'run_action', arguments: { cmd: 'ping' } }),
    }, env);
    expect(execRes.status).toBe(200);
    expect(mockState.admitCalls[1]).toEqual({ targetServerId: 'srv-node-1', action: MACHINE_ACTION.EXEC });
    await flushMachineExecAuditBuffer(db);
    expect(auditInserts.length).toBeGreaterThanOrEqual(1);

    // 3. Provider-declared `machine` arg is preserved
    const ownMachineRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'with_machine', arguments: { machine: 'node-1' } }),
    }, env);
    expect(ownMachineRes.status).toBe(200);
    expect(dispatched[2]!.frame.arguments).toEqual({ machine: 'node-1' });

    // 4. Conflicting query serverId vs body targetServerId rejected
    mockState.serverRowsById.set('srv-node-2', { id: 'srv-node-2', node_id: 'node-2', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catalog });
    const conflictRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', targetServerId: 'srv-node-2', arguments: {} }),
    }, env);
    expect(conflictRes.status).toBe(400);

    // 5. Unknown tool returns 404 fail closed
    const missingToolRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'not_in_catalog', arguments: {} }),
    }, env);
    expect(missingToolRes.status).toBe(404);
    expect(await missingToolRes.json()).toEqual({ error: 'extension_tool_not_found' });

    // 6. Offline node returns 503
    nextDispatchResult = { online: false };
    const offlineRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env);
    expect(offlineRes.status).toBe(503);

    // 7. Timeout (online, no result) returns 504
    nextDispatchResult = { online: true };
    const timeoutRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env);
    expect(timeoutRes.status).toBe(504);

    // 8. Provider error normalizes to MCP isError response
    nextDispatchResult = { online: true, result: { correlationId: 'x', ok: false, error: 'device_busy' } };
    const toolErrRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env);
    expect(toolErrRes.status).toBe(200);
    const toolErrBody = await toolErrRes.json() as { isError: boolean; structuredContent: { error: string } };
    expect(toolErrBody.isError).toBe(true);
    expect(toolErrBody.structuredContent.error).toBe('device_busy');
  });

  it('rejects ambiguous single-name call without serverId and preserves enterprise plugin invoke path', async () => {
    const now = Date.now();
    const cat = makeCatalog('src_x', [{ name: 'dup_op', description: 'Dup', inputSchema: { type: 'object', properties: {} }, accessClass: 'view' }]);
    mockState.accessibleRows = [
      { id: 'srv-1', node_id: 'node-1', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-2', node_id: 'node-2', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
    ];
    mockState.serverRowsById.set('srv-1', { id: 'srv-1', node_id: 'node-1', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: cat });
    mockState.serverRowsById.set('srv-2', { id: 'srv-2', node_id: 'node-2', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: cat });

    const db = makeDb();
    const app = makeApp();
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    const ambRes = await app.request('/api/mcp/extensions/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'dup_op', arguments: {} }),
    }, env);
    expect(ambRes.status).toBe(400);
    expect((await ambRes.json() as { error: string }).error).toBe('ambiguous_extension_tool_target');

    const pluginInvoke = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'from-plugin' }] }));
    __setLoadedEnterpriseServerPluginForTests({
      listRemoteMcpExtensions: async () => ({
        groups: [{ id: 'ent', summary: 'Ent' }],
        tools: [{ name: 'ent_only', groupId: 'ent', description: 'Ent tool', inputSchema: { type: 'object', properties: {} } }],
      }),
      invokeRemoteMcpExtension: pluginInvoke,
    } as unknown as EnterpriseServerPlugin);

    const entRes = await app.request('/api/mcp/extensions/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ent_only', arguments: { a: 1 } }),
    }, env);
    expect(entRes.status).toBe(200);
    expect(pluginInvoke).toHaveBeenCalledTimes(1);
    expect(await entRes.json()).toEqual({ content: [{ type: 'text', text: 'from-plugin' }] });
  });
});
