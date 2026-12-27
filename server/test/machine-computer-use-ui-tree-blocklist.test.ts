import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  type ComputerUseFrame,
} from '../../shared/computer-use.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { Database } from '../src/db/client.js';

const {
  mockResolveAuth,
  mockResolveTarget,
  mockGateMachineAction,
} = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockGateMachineAction: vi.fn(),
}));

vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: mockResolveAuth,
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: mockResolveTarget,
}));

vi.mock('../src/security/machine-action-gate.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/security/machine-action-gate.js')>();
  return {
    ...orig,
    gateMachineAction: mockGateMachineAction,
  };
});

vi.mock('../src/security/machine-exec-audit.js', () => ({
  recordMachineActionDenial: vi.fn(async () => true),
  stageMachineExecAuditIntent: vi.fn(() => undefined),
  settleMachineExecAuditIntent: vi.fn(() => true),
}));

import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';

function makePrefsDb(prefs: Map<string, string>): Database {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const val = prefs.get(key);
        return val !== undefined ? { value: val } : null;
      }
      return null;
    }),
    execute: vi.fn(async () => ({ changes: 1 })),
  } as unknown as Database;
}

function makeApp(db: Database, dispatched: ComputerUseFrame[]) {
  const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, JWT_SIGNING_KEY: 'test-signing-key' };
    await next();
  });
  app.route('/', createMachineComputerUseRoutes(async (_targetId, frame) => {
    dispatched.push(frame);
    return {
      online: true,
      result: {
        correlationId: frame.correlationId,
        ok: true,
        tool: frame.tool,
        content: [{ type: 'text', text: 'ok' }],
        durationMs: 1,
      },
    };
  }));
  return app;
}

describe('machine computer use UI-tree blocklist routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves GET /ui-tree-blocklist for user JWT and FULL daemon token with default/custom/empty values', async () => {
    const prefs = new Map<string, string>();
    const db = makePrefsDb(prefs);
    const app = makeApp(db, []);

    mockResolveAuth.mockResolvedValueOnce(null);
    expect((await app.request('/ui-tree-blocklist')).status).toBe(401);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 'c1', nodeRole: NODE_ROLE.CONTROLLED });
    expect((await app.request('/ui-tree-blocklist')).status).toBe(403);

    // Unset -> default WeChat
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rDefault = await app.request('/ui-tree-blocklist');
    expect(rDefault.status).toBe(200);
    expect(await rDefault.json()).toEqual({ apps: ['WeChat'] });

    // Custom list
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['Telegram', 'Slack'] }));
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1' });
    const rCustom = await app.request('/ui-tree-blocklist');
    expect(rCustom.status).toBe(200);
    expect(await rCustom.json()).toEqual({ apps: ['Telegram', 'Slack'] });

    // Explicit empty stays empty
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: [] }));
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rEmpty = await app.request('/ui-tree-blocklist');
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ apps: [] });
  });

  it('rejects caller-supplied uiTreeBlocklist in POST body with 400', async () => {
    const db = makePrefsDb(new Map());
    const dispatched: ComputerUseFrame[] = [];
    const app = makeApp(db, dispatched);
    mockResolveAuth.mockResolvedValue({ userId: 'owner_1', serverId: 'srv_src', nodeRole: NODE_ROLE.FULL });

    const res = await app.request('/?serverId=srv_target', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'get_app_state', arguments: { app: 'WeChat' }, uiTreeBlocklist: [] }),
    });
    expect(res.status).toBe(400);
    expect(dispatched).toHaveLength(0);
  });

  it('preflight-blocks explicit hits using the target machine owner policy (guest cannot bypass)', async () => {
    const prefs = new Map<string, string>();
    prefs.set(`owner_1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['WeChat', 'DingTalk'] }));
    prefs.set(`guest_2:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: [] }));
    const db = makePrefsDb(prefs);
    const dispatched: ComputerUseFrame[] = [];
    const app = makeApp(db, dispatched);

    mockResolveAuth.mockResolvedValue({ userId: 'guest_2', serverId: 'srv_guest', nodeRole: NODE_ROLE.FULL });
    mockGateMachineAction.mockResolvedValue({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'share',
          controlled_capabilities: [],
        },
        delegatedActorUserId: 'guest_2',
      },
    });

    for (const [tool, appName] of [
      ['accessibility_tree', 'Weixin.exe'],
      ['get_app_state', 'com.tencent.xinwechat'],
      ['get_app_state', 'dingtalk.exe'],
    ] as const) {
      const res = await app.request('/?serverId=srv_owner_node', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool, arguments: { app: appName } }),
      });
      expect(res.status).toBe(200);
      const env = await res.json() as { outcome: string; result?: { ok: boolean; error?: string; content: Array<{ text?: string }> } };
      expect(env.outcome).toBe('tool_error');
      expect(env.result?.ok).toBe(false);
      expect(env.result?.error).toMatch(/^ui_tree_app_blocked:/);
      expect(env.result?.content[0]?.text).toContain('screenshot');
    }
    expect(dispatched).toHaveLength(0);
  });

  it('omits uiTreeBlocklist and downgrades returnStateAfter on legacy nodes, attaches uiTreeBlocklist on capable nodes', async () => {
    const prefs = new Map<string, string>();
    const db = makePrefsDb(prefs);
    const dispatched: ComputerUseFrame[] = [];
    const app = makeApp(db, dispatched);
    mockResolveAuth.mockResolvedValue({ userId: 'owner_1', serverId: 'srv_src', nodeRole: NODE_ROLE.FULL });

    // Legacy node without capability: never receives uiTreeBlocklist, returnStateAfter downgraded to 'none'
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: { user_id: 'owner_1', access_source: 'owner', controlled_capabilities: [] },
      },
    });
    const rLegacyAction = await app.request('/?serverId=srv_legacy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'click',
        arguments: { app: 'WeChat.exe', x: 10, y: 20, returnStateAfter: 'snapshot' },
      }),
    });
    expect(rLegacyAction.status).toBe(200);
    expect('uiTreeBlocklist' in dispatched[0]!).toBe(false);
    expect(dispatched[0]?.arguments?.returnStateAfter).toBe('none');

    // Legacy node action_batch with omitted returnStateAfter (defaults to app_state) downgraded to 'none'
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: { user_id: 'owner_1', access_source: 'owner', controlled_capabilities: [] },
      },
    });
    const rLegacyBatch = await app.request('/?serverId=srv_legacy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          app: 'Weixin.exe',
          steps: [{ tool: 'click', arguments: { x: 10, y: 20 } }],
        },
      }),
    });
    expect(rLegacyBatch.status).toBe(200);
    expect('uiTreeBlocklist' in dispatched[1]!).toBe(false);
    expect(dispatched[1]?.arguments?.returnStateAfter).toBe('none');

    // Capable node receives uiTreeBlocklist (including explicit empty list)
    prefs.set(`owner_1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: [] }));
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'owner',
          controlled_capabilities: [CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY],
        },
      },
    });
    const rCapable = await app.request('/?serverId=srv_capable', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'get_app_state',
        arguments: { app: 'WeChat' },
      }),
    });
    expect(rCapable.status).toBe(200);
    expect(dispatched[2]?.uiTreeBlocklist).toEqual([]);
  });
});
