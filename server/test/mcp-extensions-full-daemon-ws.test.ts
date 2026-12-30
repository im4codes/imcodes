/**
 * @vitest-environment node
 */

import { Hono } from 'hono';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  type ExternalMcpCatalogFrame,
  type ExternalMcpResultFrame,
} from '../../shared/external-mcp.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { ExternalMcpHost } from '../../src/daemon/external-mcp-host.js';
import { createExternalMcpProvider } from '../../src/external-mcp/provider-server.js';
import { WsBridge } from '../src/ws/bridge.js';

vi.mock('../src/security/crypto.js', () => ({ sha256Hex: (_s: string) => 'valid-hash' }));
vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));
vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('userId', 'owner-1');
    c.set('role', 'user');
    c.set('nodeRole', NODE_ROLE.FULL);
    await next();
  },
}));
vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: vi.fn(async () => ({
    ok: true as const,
    kind: 'interactive_user' as const,
    isDaemon: false as const,
    userId: 'owner-1',
    actorUserId: 'owner-1',
  })),
  daemonScopeFailure: vi.fn((c: { json: (body: unknown, status: number) => Response }, a: { status: number; reason: string }) =>
    c.json({ error: 'forbidden', reason: a.reason }, a.status)),
}));
vi.mock('../src/share/host-cli-control.js', () => ({
  resolveHostCliControlPolicy: vi.fn(async () => ({ enabled: false })),
}));
vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: vi.fn(async (_db: unknown, ref: string) => ref),
  listAccessibleControlledMachines: vi.fn(async () => []),
  listHostCliControlledMachines: vi.fn(async () => []),
}));
vi.mock('../src/share/shared-machine-authority.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/share/shared-machine-authority.js')>();
  return {
    ...actual,
    listActorOperableMachineAccess: vi.fn(async () => new Map()),
  };
});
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

import { createMcpExtensionsRoutes } from '../src/routes/mcp-extensions.js';

interface ServerRow {
  id: string;
  user_id: string;
  node_id: string | null;
  display_name: string;
  ref_name: string;
  node_role: string;
  status: string;
  last_heartbeat_at: number;
  revoked_at: number | null;
  exec_enabled: boolean;
  external_mcp_catalog: string | null;
  external_mcp_catalog_owner: string | null;
  external_mcp_catalog_epoch: bigint;
}

class LoopbackDaemonWs extends EventEmitter {
  readyState = 1;
  onServerFrame?: (msg: Record<string, unknown>) => void;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    if (typeof data === 'string') {
      this.onServerFrame?.(JSON.parse(data) as Record<string, unknown>);
    }
    callback?.();
  }
  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

function makeStatefulServerDb(row: ServerRow): { db: Database; getEpoch: () => bigint } {
  let nextEpoch = 1n;
  const db = {
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("nextval('external_mcp_catalog_epoch_seq')")) {
        const epoch = nextEpoch;
        nextEpoch += 1n;
        return { epoch: epoch.toString() };
      }
      if (sql.includes('token_hash') && sql.includes('FROM servers')) {
        return {
          token_hash: 'valid-hash',
          user_id: row.user_id,
          owner_status: 'active',
          node_role: row.node_role,
          revoked_at: row.revoked_at,
        };
      }
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
        return params[0] === row.id ? { ...row } : null;
      }
      return null;
    }),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE servers') && sql.includes('external_mcp_catalog = NULL') && sql.includes('external_mcp_catalog_owner = $2')) {
        const [id, ownerToken, claimEpochStr, allowedRoles] = params as [string, string, string, string[]];
        const claimEpoch = BigInt(claimEpochStr);
        if (
          id === row.id
          && allowedRoles.includes(row.node_role)
          && row.revoked_at === null
          && claimEpoch > row.external_mcp_catalog_epoch
        ) {
          row.external_mcp_catalog = null;
          row.external_mcp_catalog_owner = ownerToken;
          row.external_mcp_catalog_epoch = claimEpoch;
          return [{ external_mcp_catalog_owner: ownerToken }];
        }
        return [];
      }
      if (sql.includes('UPDATE servers') && sql.includes('external_mcp_catalog = $2::jsonb')) {
        const [id, catalogJson, allowedRoles, ownerToken, claimEpochStr] = params as [string, string, string[], string, string];
        const claimEpoch = BigInt(claimEpochStr);
        if (
          id === row.id
          && allowedRoles.includes(row.node_role)
          && row.revoked_at === null
          && row.external_mcp_catalog_owner === ownerToken
          && row.external_mcp_catalog_epoch === claimEpoch
        ) {
          row.external_mcp_catalog = catalogJson;
          return [{ id }];
        }
        return [];
      }
      if (sql.includes('UPDATE servers') && sql.includes('external_mcp_catalog_owner = NULL')) {
        const [id, allowedRoles, ownerToken, claimEpochStr] = params as [string, string[], string, string];
        const claimEpoch = BigInt(claimEpochStr);
        if (
          id === row.id
          && allowedRoles.includes(row.node_role)
          && row.external_mcp_catalog_owner === ownerToken
          && row.external_mcp_catalog_epoch === claimEpoch
        ) {
          row.external_mcp_catalog = null;
          row.external_mcp_catalog_owner = null;
          return [{ id }];
        }
        return [];
      }
      if (sql.includes('UPDATE servers') && sql.includes('SET external_mcp_catalog = NULL') && sql.includes('external_mcp_catalog_owner = $3')) {
        const [id, allowedRoles, ownerToken, claimEpochStr] = params as [string, string[], string, string];
        const claimEpoch = BigInt(claimEpochStr);
        if (
          id === row.id
          && allowedRoles.includes(row.node_role)
          && row.revoked_at === null
          && row.external_mcp_catalog_owner === ownerToken
          && row.external_mcp_catalog_epoch === claimEpoch
        ) {
          row.external_mcp_catalog = null;
          return [{ id }];
        }
        return [];
      }
      if (sql.includes('FROM servers') && sql.includes('node_role = $2') && sql.includes('user_id = $1')) {
        const [userId, role, status] = params;
        if (
          row.user_id === userId
          && row.node_role === role
          && row.status === status
          && row.revoked_at === null
          && row.external_mcp_catalog !== null
          && row.external_mcp_catalog_owner !== null
        ) {
          return [{ ...row }];
        }
        return [];
      }
      return [];
    }),
    execute: vi.fn(async () => ({ changes: 1 })),
    exec: vi.fn(async () => {}),
    transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    close: vi.fn(() => {}),
  } as unknown as Database;
  return { db, getEpoch: () => row.external_mcp_catalog_epoch };
}

const flushAsync = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

describe('WsBridge FULL daemon External MCP end-to-end round-trip (default dispatcher)', () => {
  let serverId: string;
  let tempDir: string;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    serverId = `srv-full-ws-${Math.random().toString(36).slice(2, 10)}`;
    tempDir = await mkdtemp(path.join(tmpdir(), 'emcp-ws-'));
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
    WsBridge.getAll().clear();
    await rm(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('round-trips catalog -> HTTP invoke -> default WsBridge -> ExternalMcpHost -> IPC provider -> HTTP response and fences stale close', async () => {
    const row: ServerRow = {
      id: serverId,
      user_id: 'owner-1',
      node_id: null,
      display_name: 'Full WS Host',
      ref_name: 'full-ws',
      node_role: NODE_ROLE.FULL,
      status: 'online',
      last_heartbeat_at: Date.now(),
      revoked_at: null,
      exec_enabled: false,
      external_mcp_catalog: null,
      external_mcp_catalog_owner: null,
      external_mcp_catalog_epoch: 0n,
    };
    const { db, getEpoch } = makeStatefulServerDb(row);

    const provider = await createExternalMcpProvider({
      sourceId: 'ws_local',
      groupId: 'ws_grp',
      groupSummary: 'WS local provider',
      dir: tempDir,
      tools: [
        {
          name: 'ws_greet',
          description: 'Greet over full WS + IPC chain',
          accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
          inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
          handler: async ({ who }) => ({ content: [{ type: 'text', text: `ws-ok:${String(who)}` }] }),
        },
      ],
    });
    cleanups.push(() => provider.stop());

    const bridge = WsBridge.get(serverId);
    const daemonWs1 = new LoopbackDaemonWs();
    const host = new ExternalMcpHost({
      dirOverride: tempDir,
      superviseRegistrations: false,
      refreshIntervalMs: 60_000,
      send: (frame: ExternalMcpCatalogFrame | ExternalMcpResultFrame) => {
        activeWs.emit('message', JSON.stringify(frame));
        return true;
      },
    });
    cleanups.push(() => host.stop());

    let activeWs = daemonWs1;
    const wireDaemon = (ws: LoopbackDaemonWs) => {
      ws.onServerFrame = (msg) => {
        if (msg.type === 'external_mcp.invoke') {
          void host.handleInvoke(msg);
        }
      };
    };
    wireDaemon(daemonWs1);

    bridge.handleDaemonConnection(daemonWs1 as never, db, {} as never);
    daemonWs1.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushAsync();

    // First FULL daemon connection publishes real discovered catalog to WsBridge -> stateful DB.
    await host.refreshNow();
    await flushAsync();
    expect(getEpoch()).toBe(1n);
    expect(row.external_mcp_catalog).toContain('ws_greet');
    const firstOwner = row.external_mcp_catalog_owner;
    expect(firstOwner).toBeTruthy();

    // Default WsBridge dispatcher (NO mock dispatcher passed!).
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', createMcpExtensionsRoutes());
    const env = { DB: db, JWT_SIGNING_KEY: 'test-key' } as Env;

    const listRes = await app.request('/api/mcp/extensions', { method: 'GET' }, env);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { tools: Array<{ name: string }> };
    expect(listBody.tools.map((t) => t.name)).toContain('ws_greet');

    const invokeRes = await app.request(`/api/mcp/extensions/invoke?serverId=${serverId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ws_greet', arguments: { who: 'real-ws' } }),
    }, env);
    expect(invokeRes.status).toBe(200);
    const invokeBody = await invokeRes.json() as { content?: Array<{ text?: string }> };
    expect(invokeBody.content?.[0]?.text).toBe('ws-ok:real-ws');

    // Reconnect: daemonWs2 supersedes daemonWs1, publishes catalog, then daemonWs1 closes.
    // The stale close MUST NOT wipe daemonWs2's catalog or owner token.
    const daemonWs2 = new LoopbackDaemonWs();
    wireDaemon(daemonWs2);
    activeWs = daemonWs2;
    bridge.handleDaemonConnection(daemonWs2 as never, db, {} as never);
    daemonWs2.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushAsync();
    host.publishCatalogNow();
    await flushAsync();

    expect(getEpoch()).toBe(2n);
    const secondOwner = row.external_mcp_catalog_owner;
    expect(secondOwner).toBeTruthy();
    expect(secondOwner).not.toBe(firstOwner);
    expect(row.external_mcp_catalog).toContain('ws_greet');

    daemonWs1.close();
    await flushAsync();

    expect(row.external_mcp_catalog_owner).toBe(secondOwner);
    expect(row.external_mcp_catalog).toContain('ws_greet');

    const afterStaleClose = await app.request(`/api/mcp/extensions/invoke?serverId=${serverId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'ws_greet', arguments: { who: 'after-reconnect' } }),
    }, env);
    expect(afterStaleClose.status).toBe(200);
    const afterBody = await afterStaleClose.json() as { content?: Array<{ text?: string }> };
    expect(afterBody.content?.[0]?.text).toBe('ws-ok:after-reconnect');
  });
});
