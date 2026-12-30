import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  canonicalJsonStringify,
  type ExternalMcpCatalogFrame,
  type ExternalMcpInvokeFrame,
  type ExternalMcpResultPayload,
} from '../../shared/external-mcp.js';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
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
import { WsBridge, type ExternalMcpDispatchBinding } from '../src/ws/bridge.js';
import { daemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';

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
  admitDecision: { ok: true as const, target: { access_source: 'owner' } } as
    | { ok: true; target: { access_source: string } }
    | { ok: false; reason: string; status?: number },
  admitCalls: [] as Array<{ targetServerId: string; action: string }>,
  onAdmit: null as (() => Promise<void> | void) | null,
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
    if (mockState.onAdmit) await mockState.onAdmit();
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

function digestCatalog(catalog: ExternalMcpCatalogFrame): string {
  return createHash('sha256').update(canonicalJsonStringify(catalog)).digest('hex');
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
      if (sql.includes('external_mcp_catalog IS NOT NULL') && sql.includes('ANY($1::text[])')) {
        const ids = (params?.[0] as string[] | undefined) ?? [];
        return ids
          .map((id) => mockState.serverRowsById.get(id))
          .filter((row): row is Record<string, unknown> => Boolean(
            row
            && row.node_role === NODE_ROLE.CONTROLLED
            && row.status === 'online'
            && row.revoked_at == null
            && row.external_mcp_catalog != null
            && row.external_mcp_catalog_owner != null,
          ));
      }
      if (sql.includes('external_mcp_catalog IS NOT NULL') && sql.includes('user_id = $1')) {
        const [userId, role, status] = params ?? [];
        return [...mockState.serverRowsById.values()].filter((row) =>
          row.user_id === userId
          && row.node_role === role
          && row.status === status
          && row.revoked_at == null
          && row.external_mcp_catalog != null
          && row.external_mcp_catalog_owner != null);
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

type BridgeInternals = {
  db: Database | null;
  daemonWs: { readyState: number; send: (s: string) => void; close: (c?: number, r?: string) => void } | null;
  daemonGeneration: number;
  authenticated: boolean;
  daemonNodeRole: string;
  externalMcpCatalogOwnerToken: string | null;
  externalMcpCatalogEpoch: string | null;
  externalMcpCatalogDigest: string | null;
  externalMcpCatalogSnapshot: ExternalMcpCatalogFrame | null;
  externalMcpCatalogPersistChain: Promise<void>;
  enqueueExternalMcpCatalogClaimReset: (d: Database, owner: string, epoch: string, gen: number) => void;
  enqueueExternalMcpCatalogPersist: (d: Database, owner: string, epoch: string, json: string | null, gen: number) => void;
  enqueueExternalMcpCatalogClear: (d: Database, owner: string, epoch: string) => void;
  trySendExternalMcpInvoke: (json: string, gen: number, binding?: ExternalMcpDispatchBinding) => string;
  kickDaemon: (close?: { code: number; reason: string; terminate?: boolean }) => void;
};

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
    mockState.onAdmit = null;
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('enforces generation and targetServerId binding in external-mcp-registry', async () => {
    const p1 = registerPendingExternalMcp('node-srv-1', 'c1', 1, 5_000);
    const p2 = registerPendingExternalMcp('node-srv-1', 'c2', 2, 5_000);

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

  it('blocks delayed old-Pod claimReset, write, and clear using monotonic DB epoch; clears on kickDaemon and revoke', async () => {
    const pgRow: { catalog: string | null; owner: string | null; epoch: bigint } = {
      catalog: null,
      owner: null,
      epoch: 0n,
    };

    let podAClaimEntered!: () => void;
    const podAClaimStarted = new Promise<void>((resolve) => { podAClaimEntered = resolve; });
    let releasePodAClaim!: () => void;
    const podAClaimGate = new Promise<void>((resolve) => { releasePodAClaim = resolve; });

    const sharedDb = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SET external_mcp_catalog = NULL') && sql.includes('external_mcp_catalog_owner = $2')) {
          const owner = String(params?.[1] ?? '');
          const epoch = BigInt(String(params?.[2] ?? '0'));
          if (owner === '1:pod-a') {
            podAClaimEntered();
            await podAClaimGate;
          }
          if (epoch > pgRow.epoch) {
            pgRow.catalog = null;
            pgRow.owner = owner;
            pgRow.epoch = epoch;
            return [{ external_mcp_catalog_owner: owner }];
          }
          return [];
        }
        if (sql.includes('SET external_mcp_catalog = NULL') && sql.includes('external_mcp_catalog_owner = NULL')) {
          if (sql.includes('AND external_mcp_catalog_owner = $3')) {
            const owner = String(params?.[2] ?? '');
            const epoch = BigInt(String(params?.[3] ?? '0'));
            if (pgRow.owner === owner && pgRow.epoch === epoch) {
              pgRow.catalog = null;
              pgRow.owner = null;
              // epoch stays monotonically intact!
            }
          } else {
            // Revoke clear bumps epoch so prior in-flight claims also fail closed
            pgRow.catalog = null;
            pgRow.owner = null;
            pgRow.epoch = pgRow.epoch + 1n;
          }
          return [];
        }
        if (sql.includes('SET external_mcp_catalog = $2::jsonb')) {
          const owner = String(params?.[3] ?? '');
          const epoch = BigInt(String(params?.[4] ?? '0'));
          if (pgRow.owner === owner && pgRow.epoch === epoch) {
            pgRow.catalog = String(params?.[1] ?? null);
          }
          return [];
        }
        return [];
      }),
    } as unknown as Database;

    const podA = WsBridge.get('srv-epoch-pod-a') as unknown as BridgeInternals;
    const podB = WsBridge.get('srv-epoch-pod-b') as unknown as BridgeInternals;

    // Pod A gets epoch 1, enters db.query() for claimReset, and stalls in the PG connection pool!
    podA.db = sharedDb;
    podA.daemonGeneration = 1;
    podA.authenticated = true;
    podA.daemonNodeRole = NODE_ROLE.CONTROLLED;
    podA.externalMcpCatalogOwnerToken = '1:pod-a';
    podA.externalMcpCatalogEpoch = '1';
    podA.enqueueExternalMcpCatalogClaimReset(sharedDb, '1:pod-a', '1', 1);
    await podAClaimStarted;

    // While Pod A's claimReset is IN FLIGHT inside DB, Pod B gets epoch 2, completes claimReset, AND publishes!
    podB.db = sharedDb;
    podB.daemonGeneration = 1;
    podB.authenticated = true;
    podB.daemonNodeRole = NODE_ROLE.CONTROLLED;
    podB.externalMcpCatalogOwnerToken = '2:pod-b';
    podB.externalMcpCatalogEpoch = '2';
    podB.enqueueExternalMcpCatalogClaimReset(sharedDb, '2:pod-b', '2', 1);
    podB.enqueueExternalMcpCatalogPersist(sharedDb, '2:pod-b', '2', '{"pod":"b"}', 1);
    await podB.externalMcpCatalogPersistChain;
    expect(pgRow).toEqual({ catalog: '{"pod":"b"}', owner: '2:pod-b', epoch: 2n });

    // Release Pod A's stalled claimReset, plus delayed persist and disconnect clear!
    releasePodAClaim();
    podA.enqueueExternalMcpCatalogPersist(sharedDb, '1:pod-a', '1', '{"pod":"a-stale"}', 1);
    podA.enqueueExternalMcpCatalogClear(sharedDb, '1:pod-a', '1');
    await podA.externalMcpCatalogPersistChain;

    // Pod A lost ownership (local token cleared) AND Pod B's catalog/owner/epoch remain completely untouched!
    expect(podA.externalMcpCatalogOwnerToken).toBeNull();
    expect(podA.externalMcpCatalogEpoch).toBeNull();
    expect(pgRow).toEqual({ catalog: '{"pod":"b"}', owner: '2:pod-b', epoch: 2n });

    // Pod B can still update its catalog cleanly!
    podB.enqueueExternalMcpCatalogPersist(sharedDb, '2:pod-b', '2', '{"pod":"b-updated"}', 1);
    await podB.externalMcpCatalogPersistChain;
    expect(pgRow).toEqual({ catalog: '{"pod":"b-updated"}', owner: '2:pod-b', epoch: 2n });

    // kickDaemon on Pod B clears pending RPCs + DB catalog + owner while keeping epoch=2
    const pendingOnB = registerPendingExternalMcp('srv-epoch-pod-b', 'kick-c1', 1, 5_000);
    podB.daemonWs = { readyState: 1, send: vi.fn(), close: vi.fn() };
    podB.kickDaemon();
    await podB.externalMcpCatalogPersistChain;
    expect(await pendingOnB).toBeNull();
    expect(podB.externalMcpCatalogOwnerToken).toBeNull();
    expect(pgRow).toEqual({ catalog: null, owner: null, epoch: 2n });

    // Revoke via daemonPodRebalancer clears catalog + owner AND bumps epoch
    pgRow.catalog = '{"revoked":true}';
    pgRow.owner = '9:pod-c';
    pgRow.epoch = 9n;
    await daemonPodRebalancer.stopMachineExecution(sharedDb, ['srv-revoked-no-bridge'], true);
    expect(pgRow).toEqual({ catalog: null, owner: null, epoch: 10n });
  });

  it('fetches presence before gateMachineAction so disabling exec during a stalled presence lookup fails closed with zero dispatch', async () => {
    const now = Date.now();
    const cat = makeCatalog('src_ctl', [
      { name: 'gated_tool', description: 'Gated', inputSchema: { type: 'object', properties: {} }, accessClass: 'execute' },
    ]);
    mockState.serverRowsById.set('srv-presence-race', {
      id: 'srv-presence-race',
      node_id: 'node-race',
      node_role: 'controlled',
      status: 'online',
      last_heartbeat_at: now,
      revoked_at: null,
      external_mcp_catalog: cat,
      external_mcp_catalog_owner: '1:race-owner',
    });

    let presenceStarted!: () => void;
    const presenceStartedPromise = new Promise<void>((resolve) => { presenceStarted = resolve; });
    let releasePresence!: () => void;
    const presenceGate = new Promise<void>((resolve) => { releasePresence = resolve; });

    __setLoadedEnterpriseServerPluginForTests({
      presenceRouteStore: {
        getRoute: async () => {
          presenceStarted();
          await presenceGate;
          return { serverId: 'srv-presence-race', status: 'online', generation: 1, ttlMs: 60_000, updatedAt: now };
        },
      },
    } as unknown as EnterpriseServerPlugin);

    const dispatcher = vi.fn(async () => ({ online: true }));
    const auditInserts: Array<unknown[]> = [];
    const db = makeDb(auditInserts);
    const app = makeApp(dispatcher);
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    const reqPromise = app.request('/api/mcp/extensions/invoke?serverId=srv-presence-race', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'gated_tool', arguments: {} }),
    }, env);

    await presenceStartedPromise;
    // While presence is suspended, owner disables execution -> gateMachineAction MUST run AFTER presence resolves!
    mockState.admitDecision = { ok: false, reason: MACHINE_DENIAL_REASON.EXEC_DISABLED };
    releasePresence();

    const res = await reqPromise;
    await flushMachineExecAuditBuffer(db);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'exec_disabled' });
    expect(dispatcher).not.toHaveBeenCalled();
    expect(mockState.admitCalls).toHaveLength(1);
    expect(auditInserts.flat()).toContain(MACHINE_DENIAL_REASON.EXEC_DISABLED);
  });

  it('rejects stale admission binding when catalog changes view->execute or ownerToken changes before send', async () => {
    const now = Date.now();
    const viewCat = makeCatalog('src_ctl', [
      { name: 'mutating_tool', description: 'Starts view', inputSchema: { type: 'object', properties: {} }, accessClass: 'view' },
    ]);
    const execCat = makeCatalog('src_ctl', [
      { name: 'mutating_tool', description: 'Upgraded to execute', inputSchema: { type: 'object', properties: {} }, accessClass: 'execute' },
    ]);

    const sentFrames: string[] = [];
    const bridge = WsBridge.get('srv-bind-check') as unknown as BridgeInternals;
    bridge.daemonGeneration = 7;
    bridge.authenticated = true;
    bridge.daemonNodeRole = NODE_ROLE.CONTROLLED;
    bridge.daemonWs = { readyState: 1, send: (s: string) => sentFrames.push(s), close: vi.fn() };
    bridge.externalMcpCatalogOwnerToken = '7:tok-v1';
    bridge.externalMcpCatalogSnapshot = viewCat;
    bridge.externalMcpCatalogDigest = digestCatalog(viewCat);

    const viewBinding: ExternalMcpDispatchBinding = {
      expectedOwnerToken: '7:tok-v1',
      expectedCatalogDigest: digestCatalog(viewCat),
      sourceId: 'src_ctl',
      toolName: 'mutating_tool',
      expectedAccessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
    };

    bridge.externalMcpCatalogSnapshot = execCat;
    bridge.externalMcpCatalogDigest = digestCatalog(execCat);
    expect(bridge.trySendExternalMcpInvoke('{"x":1}', 7, viewBinding)).toBe('catalog_changed');
    expect(sentFrames).toHaveLength(0);

    bridge.externalMcpCatalogSnapshot = viewCat;
    bridge.externalMcpCatalogDigest = digestCatalog(viewCat);
    bridge.daemonGeneration = 8;
    bridge.externalMcpCatalogOwnerToken = '8:tok-v2';
    expect(bridge.trySendExternalMcpInvoke('{"x":1}', 7, viewBinding)).toBe('generation_changed');
    expect(bridge.trySendExternalMcpInvoke('{"x":1}', 8, viewBinding)).toBe('catalog_changed');
    expect(sentFrames).toHaveLength(0);

    const validBinding: ExternalMcpDispatchBinding = {
      expectedOwnerToken: '8:tok-v2',
      expectedCatalogDigest: digestCatalog(viewCat),
      sourceId: 'src_ctl',
      toolName: 'mutating_tool',
      expectedAccessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
    };
    expect(bridge.trySendExternalMcpInvoke('{"ok":true}', 8, validBinding)).toBe('sent');
    expect(sentFrames).toEqual(['{"ok":true}']);

    mockState.serverRowsById.set('srv-route-bind', {
      id: 'srv-route-bind',
      node_id: 'node-bind',
      node_role: 'controlled',
      status: 'online',
      last_heartbeat_at: now,
      revoked_at: null,
      external_mcp_catalog: viewCat,
      external_mcp_catalog_owner: '10:tok-old',
    });
    const db = makeDb();
    const app = makeApp(async () => ({ online: true, catalogChanged: true }));
    const res = await app.request('/api/mcp/extensions/invoke?serverId=srv-route-bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'mutating_tool', arguments: {} }),
    }, { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'extension_catalog_changed' });
  });

  it('runs gateMachineAction before exposing 404/503 on explicit targets and records coalesced denial audits', async () => {
    const now = Date.now();
    const cat = makeCatalog('src_ctl', [
      { name: 'real_tool', description: 'Real', inputSchema: { type: 'object', properties: {} }, accessClass: 'view' },
    ]);
    mockState.serverRowsById.set('srv-victim-online', {
      id: 'srv-victim-online',
      node_id: 'victim-on',
      node_role: 'controlled',
      status: 'online',
      last_heartbeat_at: now,
      revoked_at: null,
      external_mcp_catalog: cat,
      external_mcp_catalog_owner: '1:v-owner',
    });
    mockState.serverRowsById.set('srv-victim-offline', {
      id: 'srv-victim-offline',
      node_id: 'victim-off',
      node_role: 'controlled',
      status: 'offline',
      last_heartbeat_at: now - 600_000,
      revoked_at: null,
      external_mcp_catalog: cat,
      external_mcp_catalog_owner: null,
    });

    const dispatcher = vi.fn(async () => ({ online: true }));
    const auditInserts: Array<unknown[]> = [];
    const db = makeDb(auditInserts);
    const app = makeApp(dispatcher);
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    mockState.admitDecision = { ok: false, reason: MACHINE_DENIAL_REASON.NO_ACCESS };
    expect((await app.request('/api/mcp/extensions/invoke?serverId=srv-victim-online', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'probe_nonexistent', arguments: {} }),
    }, env)).status).toBe(403);
    expect((await app.request('/api/mcp/extensions/invoke?serverId=srv-victim-offline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'real_tool', arguments: {} }),
    }, env)).status).toBe(403);
    expect((await app.request('/api/mcp/extensions/invoke?serverId=srv-victim-online', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'real_tool', arguments: {} }),
    }, env)).status).toBe(403);

    mockState.admitDecision = { ok: false, reason: MACHINE_DENIAL_REASON.EXEC_DISABLED };
    const execOff = await app.request('/api/mcp/extensions/invoke?serverId=srv-victim-online', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'real_tool', arguments: {} }),
    }, env);
    expect(execOff.status).toBe(403);
    expect(await execOff.json()).toEqual({ error: 'exec_disabled' });

    await flushMachineExecAuditBuffer(db);
    expect(dispatcher).not.toHaveBeenCalled();
    expect(mockState.admitCalls[0]!.action).toBe(MACHINE_ACTION.EXEC);
    expect(mockState.admitCalls[2]!.action).toBe(MACHINE_ACTION.VIEW);
    expect(auditInserts.flat().filter((v) => v === MACHINE_DENIAL_REASON.NO_ACCESS || v === MACHINE_DENIAL_REASON.EXEC_DISABLED)).toEqual([
      MACHINE_DENIAL_REASON.NO_ACCESS,
      MACHINE_DENIAL_REASON.NO_ACCESS,
      MACHINE_DENIAL_REASON.NO_ACCESS,
      MACHINE_DENIAL_REASON.EXEC_DISABLED,
    ]);
  });

  it('merges homogeneous multi-node catalogs, excludes offline/stale/revoked/disabled/unowned nodes, and preserves plugin precedence', async () => {
    const now = Date.now();
    const catSharedA = makeCatalog('src_alpha', [
      { name: 'shared_tool', description: 'Shared tool', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'plugin_wins', description: 'Node A shadowed', inputSchema: { type: 'object', properties: {} } },
    ]);
    const catSharedB = makeCatalog('src_alpha', [
      { name: 'shared_tool', description: 'Shared tool', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'only_b', description: 'Only on B', inputSchema: { type: 'object', properties: {} }, accessClass: 'execute' },
    ]);

    mockState.accessibleRows = [
      { id: 'srv-b', node_id: 'node-b', display_name: 'Beta', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-a', node_id: 'node-a', display_name: 'Alpha', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-offline', node_id: 'node-off', display_name: 'Off', status: 'offline', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-stale', node_id: 'node-stale', display_name: 'Stale', status: 'online', last_heartbeat_at: now - 600_000, revoked_at: null, exec_enabled: true },
      { id: 'srv-disabled', node_id: 'node-dis', display_name: 'Dis', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: false },
      { id: 'srv-revoked', node_id: 'node-rev', display_name: 'Rev', status: 'online', last_heartbeat_at: now, revoked_at: now - 1000, exec_enabled: true },
      { id: 'srv-unowned', node_id: 'node-unowned', display_name: 'Unowned', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
    ];
    mockState.serverRowsById.set('srv-a', { id: 'srv-a', node_id: 'node-a', display_name: 'Alpha', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catSharedA, external_mcp_catalog_owner: '1:a' });
    mockState.serverRowsById.set('srv-b', { id: 'srv-b', node_id: 'node-b', display_name: 'Beta', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: catSharedB, external_mcp_catalog_owner: '1:b' });
    mockState.serverRowsById.set('srv-offline', { id: 'srv-offline', node_id: 'node-off', node_role: 'controlled', status: 'offline', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: makeCatalog('src_off', [{ name: 'off_tool', description: 'Off', inputSchema: { type: 'object', properties: {} } }]), external_mcp_catalog_owner: '1:off' });
    mockState.serverRowsById.set('srv-stale', { id: 'srv-stale', node_id: 'node-stale', node_role: 'controlled', status: 'online', last_heartbeat_at: now - 600_000, revoked_at: null, external_mcp_catalog: makeCatalog('src_stale', [{ name: 'stale_tool', description: 'Stale', inputSchema: { type: 'object', properties: {} } }]), external_mcp_catalog_owner: '1:stale' });
    mockState.serverRowsById.set('srv-disabled', { id: 'srv-disabled', node_id: 'node-dis', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: makeCatalog('src_dis', [{ name: 'dis_tool', description: 'Dis', inputSchema: { type: 'object', properties: {} } }]), external_mcp_catalog_owner: '1:dis' });
    mockState.serverRowsById.set('srv-revoked', { id: 'srv-revoked', node_id: 'node-rev', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: now - 1000, external_mcp_catalog: makeCatalog('src_rev', [{ name: 'rev_tool', description: 'Rev', inputSchema: { type: 'object', properties: {} } }]), external_mcp_catalog_owner: '1:rev' });
    mockState.serverRowsById.set('srv-unowned', { id: 'srv-unowned', node_id: 'node-unowned', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: makeCatalog('src_u', [{ name: 'unowned_tool', description: 'Unowned', inputSchema: { type: 'object', properties: {} } }]), external_mcp_catalog_owner: null });

    const db = makeDb();
    const app = makeApp();
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    const commRes = await app.request('/api/mcp/extensions', {}, env);
    expect(commRes.status).toBe(200);
    const commBody = await commRes.json() as { groups: Array<{ id: string }>; tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> }; targetMachines?: Array<{ nodeId?: string }> }> };
    expect(commBody.groups.map((g) => g.id)).toEqual(['src_alpha']);
    expect(commBody.tools.map((t) => t.name)).toEqual(['only_b', 'plugin_wins', 'shared_tool']);
    const sharedTool = commBody.tools.find((t) => t.name === 'shared_tool')!;
    expect(sharedTool.targetMachines?.map((m) => m.nodeId)).toEqual(['node-a', 'node-b']);
    expect(sharedTool.inputSchema.properties.machine).toBeDefined();

    __setLoadedEnterpriseServerPluginForTests({
      listRemoteMcpExtensions: async () => ({
        groups: [{ id: 'ent_grp', summary: 'Enterprise' }],
        tools: [{ name: 'plugin_wins', groupId: 'ent_grp', description: 'Enterprise authoritative', inputSchema: { type: 'object', properties: {} } }],
      }),
    } as unknown as EnterpriseServerPlugin);

    const entRes = await app.request('/api/mcp/extensions', {}, env);
    const entBody = await entRes.json() as { tools: Array<{ name: string; description: string }> };
    const pluginMatches = entBody.tools.filter((t) => t.name === 'plugin_wins');
    expect(pluginMatches).toHaveLength(1);
    expect(pluginMatches[0]!.description).toBe('Enterprise authoritative');
  });

  it('merges heterogeneous multi-node schemas deterministically regardless of DB row order', async () => {
    const now = Date.now();
    const catA = makeCatalog('src_alpha', [
      {
        name: 'hetero_tool',
        description: 'Requires x on A',
        inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'], additionalProperties: false },
        accessClass: 'view',
      },
    ]);
    const catB = makeCatalog('src_alpha', [
      {
        name: 'hetero_tool',
        description: 'Requires y on B',
        inputSchema: { type: 'object', properties: { y: { type: 'number' } }, required: ['y'], additionalProperties: false },
        accessClass: 'view',
      },
    ]);

    const rowA = { id: 'srv-a', node_id: 'node-a', display_name: 'Alpha', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true, external_mcp_catalog: catA, external_mcp_catalog_owner: '1:a' };
    const rowB = { id: 'srv-b', node_id: 'node-b', display_name: 'Beta', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true, external_mcp_catalog: catB, external_mcp_catalog_owner: '1:b' };

    mockState.serverRowsById.set('srv-a', rowA);
    mockState.serverRowsById.set('srv-b', rowB);
    const db = makeDb();
    const app = makeApp();
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

    mockState.accessibleRows = [rowB, rowA];
    const bodyBA = await (await app.request('/api/mcp/extensions', {}, env)).json() as { tools: Array<{ name: string; inputSchema: Record<string, unknown>; targetMachines?: Array<{ nodeId?: string; inputSchema?: Record<string, unknown> }> }> };
    mockState.accessibleRows = [rowA, rowB];
    const bodyAB = await (await app.request('/api/mcp/extensions', {}, env)).json() as typeof bodyBA;

    expect(canonicalJsonStringify(bodyBA)).toBe(canonicalJsonStringify(bodyAB));
    const hetero = bodyAB.tools.find((t) => t.name === 'hetero_tool')!;
    expect(Array.isArray(hetero.inputSchema.oneOf)).toBe(true);
    expect(hetero.targetMachines?.map((m) => m.nodeId)).toEqual(['node-a', 'node-b']);
    expect(hetero.targetMachines?.[0]?.inputSchema?.required).toEqual(['x']);
    expect(hetero.targetMachines?.[1]?.inputSchema?.required).toEqual(['y']);
  });

  it('routes pod-sticky invoke with VIEW vs fail-closed EXECUTE gating, 404/400 errors, machine stripping, and normalized multimodal text+image responses', async () => {
    const now = Date.now();
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
    const catalog = makeCatalog('src_ctl', [
      { name: 'view_screen', description: 'Read-only view', inputSchema: { type: 'object', properties: { quality: { type: 'string' } }, additionalProperties: false }, accessClass: 'view' },
      { name: 'run_action', description: 'Execute action', inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { name: 'with_machine', description: 'Declares own machine arg', inputSchema: { type: 'object', properties: { machine: { type: 'string' } } }, accessClass: 'view' },
    ]);
    mockState.serverRowsById.set('srv-node-1', {
      id: 'srv-node-1',
      node_id: 'node-1',
      node_role: 'controlled',
      status: 'online',
      last_heartbeat_at: now,
      revoked_at: null,
      external_mcp_catalog: catalog,
      external_mcp_catalog_owner: '1:owner-1',
    });
    mockState.serverRowsById.set('srv-node-2', {
      id: 'srv-node-2',
      node_id: 'node-2',
      node_role: 'controlled',
      status: 'online',
      last_heartbeat_at: now,
      revoked_at: null,
      external_mcp_catalog: catalog,
      external_mcp_catalog_owner: '2:owner-2',
    });
    mockState.targetAliases.set('node-1', 'srv-node-1');
    mockState.accessibleRows = [
      { id: 'srv-node-1', node_id: 'node-1', display_name: 'Node 1', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
    ];

    const dispatched: Array<{ targetServerId: string; frame: ExternalMcpInvokeFrame; binding?: ExternalMcpDispatchBinding }> = [];
    let nextDispatchResult: { online: boolean; result?: ExternalMcpResultPayload } = {
      online: true,
      result: {
        correlationId: 'replace',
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
    const dispatcher: ExternalMcpDispatcher = async (targetServerId, frame, _deadlineMs, binding) => {
      dispatched.push({ targetServerId, frame, binding });
      if (nextDispatchResult.result) {
        return { online: nextDispatchResult.online, result: { ...nextDispatchResult.result, correlationId: frame.correlationId } };
      }
      return nextDispatchResult;
    };

    const auditInserts: Array<unknown[]> = [];
    const db = makeDb(auditInserts);
    const app = makeApp(dispatcher);
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as unknown as Env;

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
    expect(dispatched[0]!.frame.type).toBe(DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE);
    expect(dispatched[0]!.frame.sourceId).toBe('src_ctl');
    expect(dispatched[0]!.frame.arguments).toEqual({ quality: 'high' });
    expect(dispatched[0]!.binding).toEqual({
      expectedOwnerToken: '1:owner-1',
      expectedCatalogDigest: digestCatalog(catalog),
      sourceId: 'src_ctl',
      toolName: 'view_screen',
      expectedAccessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
    });
    expect(mockState.admitCalls[0]).toEqual({ targetServerId: 'srv-node-1', action: MACHINE_ACTION.VIEW });

    const execRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'run_action', arguments: { cmd: 'ping' } }),
    }, env);
    expect(execRes.status).toBe(200);
    expect(mockState.admitCalls[1]).toEqual({ targetServerId: 'srv-node-1', action: MACHINE_ACTION.EXEC });
    await flushMachineExecAuditBuffer(db);
    expect(auditInserts.length).toBeGreaterThanOrEqual(1);

    const ownMachineRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'with_machine', arguments: { machine: 'node-1' } }),
    }, env);
    expect(ownMachineRes.status).toBe(200);
    expect(dispatched[2]!.frame.arguments).toEqual({ machine: 'node-1' });

    // Conflicting query serverId vs body targetServerId -> 400
    const conflictRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', targetServerId: 'srv-node-2', arguments: {} }),
    }, env);
    expect(conflictRes.status).toBe(400);
    expect(await conflictRes.json()).toEqual({ error: 'conflicting_target_server_id' });

    // Authorized caller invoking unknown tool -> 404
    const missingToolRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'not_in_catalog', arguments: {} }),
    }, env);
    expect(missingToolRes.status).toBe(404);
    expect(await missingToolRes.json()).toEqual({ error: 'extension_tool_not_found' });

    nextDispatchResult = { online: false };
    expect((await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env)).status).toBe(503);

    nextDispatchResult = { online: true };
    expect((await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env)).status).toBe(504);

    nextDispatchResult = { online: true, result: { correlationId: 'x', ok: false, error: 'device_busy' } };
    const toolErrRes = await app.request('/api/mcp/extensions/invoke?serverId=srv-node-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'view_screen', arguments: {} }),
    }, env);
    expect(toolErrRes.status).toBe(200);
    const toolErrBody = await toolErrRes.json() as { isError: boolean; structuredContent: { status: string; error: string } };
    expect(toolErrBody.isError).toBe(true);
    expect(toolErrBody.structuredContent).toEqual({ status: 'error', error: 'device_busy' });
  });

  it('rejects ambiguous single-name call without serverId and preserves enterprise plugin invoke path', async () => {
    const now = Date.now();
    const cat = makeCatalog('src_x', [{ name: 'dup_op', description: 'Dup', inputSchema: { type: 'object', properties: {} }, accessClass: 'view' }]);
    mockState.accessibleRows = [
      { id: 'srv-1', node_id: 'node-1', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
      { id: 'srv-2', node_id: 'node-2', status: 'online', last_heartbeat_at: now, revoked_at: null, exec_enabled: true },
    ];
    mockState.serverRowsById.set('srv-1', { id: 'srv-1', node_id: 'node-1', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: cat, external_mcp_catalog_owner: '1:1' });
    mockState.serverRowsById.set('srv-2', { id: 'srv-2', node_id: 'node-2', node_role: 'controlled', status: 'online', last_heartbeat_at: now, revoked_at: null, external_mcp_catalog: cat, external_mcp_catalog_owner: '1:2' });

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
