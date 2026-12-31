import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  UI_TREE_BLOCKLIST_MAX_APP_LENGTH,
  UI_TREE_BLOCKLIST_MAX_APPS,
  type ComputerUseFrame,
} from '../../shared/computer-use.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_PREF_CHANGED_WS_TYPE } from '../../shared/non-developer-mode.js';
import {
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_TYPE,
} from '../../shared/shared-machine-authority.js';
import { KVM_CAPABILITY, KVM_OCU_TOOL } from '../../shared/kvm.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY } from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import type { Database } from '../src/db/client.js';
import { signJwt } from '../src/security/crypto.js';

const {
  mockResolveAuth,
  mockResolveTarget,
  mockGateMachineAction,
  mockResolveSharedMachineAuthority,
  mockBroadcastToUserBrowsers,
  mockPublishSupervisionDefaultsPush,
} = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockGateMachineAction: vi.fn(),
  mockResolveSharedMachineAuthority: vi.fn(),
  mockBroadcastToUserBrowsers: vi.fn(() => 1),
  mockPublishSupervisionDefaultsPush: vi.fn(async () => true),
}));

vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: mockResolveAuth,
  requireAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    const auth = await mockResolveAuth(c);
    if (!auth) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    c.set('userId', auth.userId);
    await next();
  },
}));

vi.mock('../src/share/shared-machine-authority.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/share/shared-machine-authority.js')>();
  return {
    ...orig,
    resolveSharedMachineAuthority: (...args: unknown[]) => (
      mockResolveSharedMachineAuthority.getMockImplementation()
        ? mockResolveSharedMachineAuthority(...args)
        : (orig.resolveSharedMachineAuthority as (...a: unknown[]) => unknown)(...args)
    ),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    broadcastToUserBrowsers: (...args: unknown[]) => mockBroadcastToUserBrowsers(...(args as [])),
  },
}));

vi.mock('../src/ws/daemon-pod-rebalance.js', () => ({
  daemonPodRebalancer: {
    publishSupervisionDefaultsPush: (...args: unknown[]) => mockPublishSupervisionDefaultsPush(...(args as [])),
    requestDaemonRebalance: vi.fn(),
  },
  setDefaultSupervisionDefaultsPushHandler: vi.fn(),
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
import { preferencesRoutes } from '../src/routes/preferences.js';
import { deliverSupervisionDefaultsPushLocally } from '../src/util/supervision-defaults-sync.js';

function makePrefsDb(prefs: Map<string, string>, options?: { withTransaction?: boolean; locks?: string[] }): Database {
  const db: Record<string, unknown> = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM user_preferences') && sql.includes('key IN')) {
        const userId = String(params[0]);
        const out: Array<{ key: string; value: string }> = [];
        for (const rawKey of params.slice(1)) {
          const key = String(rawKey);
          const val = prefs.get(`${userId}:${key}`);
          if (val !== undefined) out.push({ key, value: val });
        }
        return out;
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        options?.locks?.push(String(params[0]));
        return { ok: true };
      }
      if (sql.includes('FROM user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const val = prefs.get(key);
        return val !== undefined ? { value: val } : null;
      }
      return null;
    }),
    execute: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        prefs.set(key, String(params[2]));
      } else if (sql.includes('DELETE FROM user_preferences')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        prefs.delete(key);
      }
      return { changes: 1 };
    }),
  };
  if (options?.withTransaction) {
    db.transaction = vi.fn(async (fn: (tx: Database) => Promise<unknown>) => fn(db as unknown as Database));
  }
  return db as unknown as Database;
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

    // Unset -> default []
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rDefault = await app.request('/ui-tree-blocklist');
    expect(rDefault.status).toBe(200);
    expect(await rDefault.json()).toEqual({ ok: true, apps: [], defaults: [] });

    // Custom list
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['Telegram', 'Slack'] }));
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1' });
    const rCustom = await app.request('/ui-tree-blocklist');
    expect(rCustom.status).toBe(200);
    expect(await rCustom.json()).toEqual({ ok: true, apps: ['Telegram', 'Slack'], defaults: [] });

    // Explicit empty stays empty
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: [] }));
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rEmpty = await app.request('/ui-tree-blocklist');
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ ok: true, apps: [], defaults: [] });
  });

  it('supports PUT /ui-tree-blocklist round-trip with advisory lock, validation, and participant denial', async () => {
    const prefs = new Map<string, string>();
    const locks: string[] = [];
    const db = makePrefsDb(prefs, { withTransaction: true, locks });
    const app = makeApp(db, []);

    mockResolveAuth.mockResolvedValueOnce(null);
    expect((await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    })).status).toBe(401);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 'c1', nodeRole: NODE_ROLE.CONTROLLED });
    expect((await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    })).status).toBe(403);

    // Invalid/forged shared-machine authority header -> 403 without mutating prefs
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rForged = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        [SHARED_MACHINE_AUTHORITY_HEADER]: 'forged-token',
      },
      body: JSON.stringify({ action: 'replace', apps: [] }),
    });
    expect(rForged.status).toBe(403);
    expect(await rForged.json()).toMatchObject({ error: 'forbidden', reason: 'shared_machine_authority_invalid' });
    expect(prefs.size).toBe(0);

    // Recognized valid participant authority decision -> 403 shared_participant_forbidden without mutating prefs
    const participantToken = signJwt(
      {
        type: SHARED_MACHINE_AUTHORITY_TYPE,
        sub: 'guest_9',
        sourceServerId: 's1',
        sessionName: 'deck_proj_brain',
        projectName: 'proj',
        shareTarget: { kind: 'main', serverId: 's1', sessionName: 'deck_proj_brain' },
        actionId: 'act-put-blocklist',
        iat: Math.floor(Date.now() / 1000),
      },
      'test-signing-key',
      300,
    );
    mockResolveSharedMachineAuthority.mockImplementationOnce(async () => ({
      kind: 'participant',
      actorUserId: 'guest_9',
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      shareTarget: { kind: 'main', serverId: 's1', sessionName: 'deck_proj_brain' },
      actionId: 'act-put-blocklist',
    }));
    mockResolveAuth.mockResolvedValueOnce({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rParticipant = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        [SHARED_MACHINE_AUTHORITY_HEADER]: participantToken,
      },
      body: JSON.stringify({ action: 'replace', apps: [] }),
    });
    expect(rParticipant.status).toBe(403);
    expect(await rParticipant.json()).toMatchObject({ error: 'forbidden', reason: 'shared_participant_forbidden' });
    expect(prefs.size).toBe(0);
    expect(mockBroadcastToUserBrowsers).not.toHaveBeenCalled();
    expect(mockPublishSupervisionDefaultsPush).not.toHaveBeenCalled();

    // Owner FULL daemon explicitly adds WeChat + Telegram & dedupes wechat.exe
    mockResolveAuth.mockResolvedValue({ userId: 'u1', serverId: 's1', nodeRole: NODE_ROLE.FULL });
    const rAdd = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', apps: ['WeChat', 'Telegram', 'wechat.exe'] }),
    });
    expect(rAdd.status).toBe(200);
    expect(await rAdd.json()).toEqual({
      ok: true,
      apps: ['WeChat', 'Telegram'],
      added: ['WeChat', 'Telegram'],
      removed: [],
      defaults: [],
      revision: 1,
    });
    expect(locks.length).toBe(1);
    expect(mockBroadcastToUserBrowsers).toHaveBeenLastCalledWith('u1', {
      type: USER_PREF_CHANGED_WS_TYPE,
      key: COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      value: { version: 1, apps: ['WeChat', 'Telegram'] },
      userId: 'u1',
      revision: 1,
    });
    expect(mockPublishSupervisionDefaultsPush).toHaveBeenLastCalledWith(db, {
      userId: 'u1',
      serverIds: [],
      broadcastUiTreeBlocklistPref: true,
    });

    // Removing WeChat via zh alias removes WeChat
    const rRemoveZh = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove', apps: ['微信'] }),
    });
    expect(rRemoveZh.status).toBe(200);
    expect(await rRemoveZh.json()).toEqual({
      ok: true,
      apps: ['Telegram'],
      added: [],
      removed: ['WeChat'],
      defaults: [],
      revision: 2,
    });

    // Removing Telegram persists explicit empty { version: 1, apps: [] }
    const rEmpty = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove', apps: ['Telegram.app'] }),
    });
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({
      ok: true,
      apps: [],
      added: [],
      removed: ['Telegram'],
      defaults: [],
      revision: 3,
    });
    expect(JSON.parse(prefs.get(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`)!)).toEqual({ version: 1, apps: [] });

    // GET reflects empty list and revision using a SINGLE SQL snapshot query (no torn read)
    (db.query as ReturnType<typeof vi.fn>).mockClear();
    (db.queryOne as ReturnType<typeof vi.fn>).mockClear();
    const rGetEmpty = await app.request('/ui-tree-blocklist');
    expect(await rGetEmpty.json()).toEqual({ ok: true, apps: [], defaults: [], revision: 3 });
    expect((db.query as ReturnType<typeof vi.fn>).mock.calls.filter(([sql]) => String(sql).includes('FROM user_preferences'))).toHaveLength(1);
    expect((db.queryOne as ReturnType<typeof vi.fn>).mock.calls.filter(([sql]) => String(sql).includes('FROM user_preferences'))).toHaveLength(0);

    // User JWT resets back to default []
    mockResolveAuth.mockResolvedValue({ userId: 'u1' });
    const rReset = await app.request('/ui-tree-blocklist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    });
    expect(rReset.status).toBe(200);
    expect(await rReset.json()).toEqual({
      ok: true,
      apps: [],
      added: [],
      removed: [],
      defaults: [],
      revision: 4,
    });

    // Invalid payloads return 400 and do not overwrite prefs or broadcast
    const snapshot = prefs.get(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`);
    const broadcastCountBefore = mockBroadcastToUserBrowsers.mock.calls.length;
    const dup65 = Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS + 1 }, () => 'Slack');
    for (const badBody of [
      { action: 'add' },
      { action: 'add', apps: [] },
      { action: 'add', apps: ['   '] },
      { action: 'add', apps: dup65 },
      { action: 'replace' },
      { action: 'replace', apps: dup65 },
      { action: 'reset', apps: ['x'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1)] },
      { action: 'reset', apps: dup65 },
      { action: 'invalid' },
      { action: 'reset', extra: true },
      'not-an-object',
    ]) {
      const rBad = await app.request('/ui-tree-blocklist', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(rBad.status).toBe(400);
      expect(prefs.get(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`)).toBe(snapshot);
    }
    expect(mockBroadcastToUserBrowsers.mock.calls.length).toBe(broadcastCountBefore);

    // Cross-pod delivery re-reads DB and broadcasts normalized user_pref.changed with monotonic revision
    mockBroadcastToUserBrowsers.mockClear();
    await deliverSupervisionDefaultsPushLocally(db, {
      userId: 'u1',
      serverIds: [],
      broadcastUiTreeBlocklistPref: true,
    }, () => undefined);
    expect(mockBroadcastToUserBrowsers).toHaveBeenCalledWith('u1', {
      type: USER_PREF_CHANGED_WS_TYPE,
      key: COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      value: { version: 1, apps: [] },
      userId: 'u1',
      revision: 4,
    });

    // Reverse sync: Web PUT /api/preferences/:key advances revision -> GET /ui-tree-blocklist sees latest immediately
    const prefApp = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    prefApp.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: 'test-signing-key' };
      await next();
    });
    prefApp.route('/api/preferences', preferencesRoutes);
    prefApp.route('/', createMachineComputerUseRoutes());
    mockResolveAuth.mockResolvedValue({ userId: 'u1' });
    const webPut = await prefApp.request(`/api/preferences/${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: { version: 1, apps: ['Discord', 'Signal'] } }),
    });
    expect(webPut.status).toBe(200);
    expect(await webPut.json()).toEqual({ ok: true, revision: 5 });
    const mcpGet = await prefApp.request('/ui-tree-blocklist');
    expect(await mcpGet.json()).toEqual({ ok: true, apps: ['Discord', 'Signal'], defaults: [], revision: 5 });

    // DELETE /api/preferences/:key advances revision, resets browsers to default [], and matches GET snapshot
    mockBroadcastToUserBrowsers.mockClear();
    mockPublishSupervisionDefaultsPush.mockClear();
    const webDelete = await prefApp.request(`/api/preferences/${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, {
      method: 'DELETE',
    });
    expect(webDelete.status).toBe(200);
    expect(await webDelete.json()).toEqual({ ok: true, revision: 6 });
    expect(prefs.has(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`)).toBe(false);
    expect(mockBroadcastToUserBrowsers).toHaveBeenLastCalledWith('u1', {
      type: USER_PREF_CHANGED_WS_TYPE,
      key: COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      value: { version: 1, apps: [] },
      userId: 'u1',
      revision: 6,
    });
    expect(mockPublishSupervisionDefaultsPush).toHaveBeenLastCalledWith(db, {
      userId: 'u1',
      serverIds: [],
      broadcastUiTreeBlocklistPref: true,
    });
    const getAfterDelete = await prefApp.request('/ui-tree-blocklist');
    expect(await getAfterDelete.json()).toEqual({ ok: true, apps: [], defaults: [], revision: 6 });

    // Cross-pod concurrent deliveries serialize per owner: delayed 1st delivery waits, then both converge to latest committed state
    const deliveredEvents: Array<Record<string, unknown>> = [];
    mockBroadcastToUserBrowsers.mockImplementation(((_userId: unknown, payload: unknown) => {
      deliveredEvents.push(payload as Record<string, unknown>);
      return 1;
    }) as never);
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((res) => { releaseFirstRead = res; });
    let firstReadBlocked = false;
    const baseQuery = db.query as unknown as (sql: string, params: unknown[]) => Promise<unknown>;
    const racingDb = {
      ...db,
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (!firstReadBlocked && sql.includes('FROM user_preferences') && sql.includes('key IN')) {
          firstReadBlocked = true;
          await firstReadGate;
        }
        return baseQuery(sql, params);
      }),
      transaction: vi.fn(async (fn: (tx: Database) => Promise<unknown>) => fn(racingDb as unknown as Database)),
    } as unknown as Database;

    const p1 = deliverSupervisionDefaultsPushLocally(racingDb, {
      userId: 'u1',
      serverIds: [],
      broadcastUiTreeBlocklistPref: true,
    }, () => undefined);
    await vi.waitFor(() => expect(firstReadBlocked).toBe(true));

    // Second write commits while first cross-pod read is paused
    const p2 = deliverSupervisionDefaultsPushLocally(racingDb, {
      userId: 'u1',
      serverIds: [],
      broadcastUiTreeBlocklistPref: true,
    }, () => undefined);
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['WeChat', 'Slack', 'Telegram'] }));
    prefs.set(`u1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}_revision`, '7');
    releaseFirstRead();
    await Promise.all([p1, p2]);
    expect(deliveredEvents).toHaveLength(2);
    expect(deliveredEvents[1]).toEqual({
      type: USER_PREF_CHANGED_WS_TYPE,
      key: COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      value: { version: 1, apps: ['WeChat', 'Slack', 'Telegram'] },
      userId: 'u1',
      revision: 7,
    });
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

  it('preflight-blocks action_batch UI-tree steps targeting blocked apps while rejecting non-blocked/disallowed steps and unauthorized callers', async () => {
    const prefs = new Map<string, string>();
    prefs.set(`owner_1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['WeChat'] }));
    const db = makePrefsDb(prefs);
    const dispatched: ComputerUseFrame[] = [];
    const app = makeApp(db, dispatched);

    mockResolveAuth.mockResolvedValue({ userId: 'owner_1', serverId: 'srv_src', nodeRole: NODE_ROLE.FULL });
    mockGateMachineAction.mockResolvedValue({
      ok: true,
      admission: {
        target: { user_id: 'owner_1', access_source: 'owner', controlled_capabilities: [] },
      },
    });

    // Blocked get_app_state step inside action_batch -> 200 tool_error ui_tree_app_blocked:WeChat
    const rBlockedBatch = await app.request('/?serverId=srv_target', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'get_app_state', arguments: { app: 'Weixin.exe' } }],
        },
      }),
    });
    expect(rBlockedBatch.status).toBe(200);
    const envBlocked = await rBlockedBatch.json() as { outcome: string; result?: { ok: boolean; error?: string } };
    expect(envBlocked.outcome).toBe('tool_error');
    expect(envBlocked.result?.ok).toBe(false);
    expect(envBlocked.result?.error).toBe('ui_tree_app_blocked:WeChat');
    expect(dispatched).toHaveLength(0);

    // Non-blocked get_app_state step inside action_batch -> still 400 invalid_request
    const rUnblockedBatch = await app.request('/?serverId=srv_target', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'get_app_state', arguments: { app: 'Safari' } }],
        },
      }),
    });
    expect(rUnblockedBatch.status).toBe(400);

    // Disallowed shell_session1 step -> still 400 invalid_request
    const rShellBatch = await app.request('/?serverId=srv_target', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'shell_session1', arguments: { command: 'whoami' } }],
        },
      }),
    });
    expect(rShellBatch.status).toBe(400);

    // Unauthorized caller cannot probe blocklist via action_batch
    mockGateMachineAction.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'no_access',
      wireReason: 'target_forbidden',
    });
    const rForbidden = await app.request('/?serverId=srv_target', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'accessibility_tree', arguments: { app: 'WeChat' } }],
        },
      }),
    });
    expect(rForbidden.status).toBe(403);
    expect(dispatched).toHaveLength(0);
  });

  it('omits uiTreeBlocklist and downgrades returnStateAfter on legacy nodes (including step-level batch app), attaches uiTreeBlocklist on capable nodes', async () => {
    const prefs = new Map<string, string>([
      [`owner_1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['WeChat'] })],
    ]);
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

    // Legacy node action_batch with omitted outer app & returnStateAfter, blocked app on step
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: { user_id: 'owner_1', access_source: 'owner', controlled_capabilities: [] },
      },
    });
    const rLegacyBatchStep = await app.request('/?serverId=srv_legacy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'click', arguments: { app: 'Weixin.exe', x: 10, y: 20 } }],
        },
      }),
    });
    expect(rLegacyBatchStep.status).toBe(200);
    expect('uiTreeBlocklist' in dispatched[1]!).toBe(false);
    expect(dispatched[1]?.arguments?.returnStateAfter).toBe('none');

    // Legacy node action_batch with outer app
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
    expect('uiTreeBlocklist' in dispatched[2]!).toBe(false);
    expect(dispatched[2]?.arguments?.returnStateAfter).toBe('none');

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
    expect(dispatched[3]?.uiTreeBlocklist).toEqual([]);
  });

  it('skips UI-tree blocklist pref loading only for headless KVM nodes running KVM OCU tools', async () => {
    const prefs = new Map<string, string>([
      [`owner_1:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['WeChat'] })],
    ]);
    const db = makePrefsDb(prefs);
    const dispatched: ComputerUseFrame[] = [];
    const app = makeApp(db, dispatched);

    // 1. Headless KVM target + KVM OCU tool skips user_preferences lookup completely.
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'owner',
          controlled_capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        },
      },
    });
    const rKvmShot = await app.request('/?serverId=srv_kvm_headless', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: KVM_OCU_TOOL.SCREENSHOT }),
    });
    expect(rKvmShot.status).toBe(200);
    expect(db.queryOne).not.toHaveBeenCalled();

    // 2. Headless KVM target + accessibility_tree / get_app_state / action_batch still enforces blocklist.
    for (const body of [
      { tool: 'accessibility_tree', arguments: { app: 'WeChat' } },
      { tool: 'get_app_state', arguments: { app: 'WeChat' } },
      { tool: 'action_batch', arguments: { app: 'WeChat', steps: [{ tool: 'get_app_state', arguments: { app: 'WeChat' } }] } },
    ]) {
      mockGateMachineAction.mockResolvedValueOnce({
        ok: true,
        admission: {
          target: {
            user_id: 'owner_1',
            access_source: 'owner',
            controlled_capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
          },
        },
      });
      const res = await app.request('/?serverId=srv_kvm_headless', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(await res.json()).toMatchObject({ outcome: 'tool_error', result: { ok: false } });
    }
    expect(db.queryOne).toHaveBeenCalledTimes(3);

    // 3. Mixed-capability node advertising KVM + ui_tree_blocklist injects blocklist even for screenshot.
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'owner',
          controlled_capabilities: [KVM_CAPABILITY.AIKVM, CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY],
        },
      },
    });
    const rMixedBlocklist = await app.request('/?serverId=srv_mixed_cap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: KVM_OCU_TOOL.SCREENSHOT }),
    });
    expect(rMixedBlocklist.status).toBe(200);
    expect(dispatched.at(-1)?.uiTreeBlocklist).toEqual(['WeChat']);

    // 4. Pure headless KVM H.264 (session.v3 + linux platform + capture.kvm.v1) still skips pref lookup.
    (db.queryOne as ReturnType<typeof vi.fn>).mockClear();
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'owner',
          controlled_capabilities: [
            KVM_CAPABILITY.AIKVM,
            KVM_CAPABILITY.VIDEO_H264,
            KVM_CAPABILITY.HID,
            REMOTE_DESKTOP_SESSION_CAPABILITY,
            REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
            REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM,
          ],
        },
      },
    });
    const rKvmH264 = await app.request('/?serverId=srv_kvm_h264', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: KVM_OCU_TOOL.SCREENSHOT }),
    });
    expect(rKvmH264.status).toBe(200);
    expect(db.queryOne).not.toHaveBeenCalled();

    // 5. Mixed Windows, Linux X11, Linux PipeWire, and macOS SCK desktops advertising KVM
    //    must all query prefs and downgrade click(returnStateAfter: 'snapshot') to 'none'.
    const mixedDesktopCases: Array<{ label: string; caps: string[] }> = [
      {
        label: 'mixed-windows',
        caps: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID, REMOTE_DESKTOP_CAPABILITY],
      },
      {
        label: 'mixed-windows-dxgi',
        caps: [
          KVM_CAPABILITY.AIKVM,
          KVM_CAPABILITY.HID,
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
        ],
      },
      {
        label: 'mixed-linux-x11',
        caps: [
          KVM_CAPABILITY.AIKVM,
          KVM_CAPABILITY.HID,
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
          REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        ],
      },
      {
        label: 'mixed-linux-pipewire',
        caps: [
          KVM_CAPABILITY.AIKVM,
          KVM_CAPABILITY.HID,
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_PORTAL_PIPEWIRE,
        ],
      },
      {
        label: 'mixed-macos-sck',
        caps: [
          KVM_CAPABILITY.AIKVM,
          KVM_CAPABILITY.HID,
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
          REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        ],
      },
      {
        label: 'incomplete-caps-with-return-state',
        caps: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID],
      },
    ];
    for (const tc of mixedDesktopCases) {
      (db.queryOne as ReturnType<typeof vi.fn>).mockClear();
      mockGateMachineAction.mockResolvedValueOnce({
        ok: true,
        admission: {
          target: {
            user_id: 'owner_1',
            access_source: 'owner',
            controlled_capabilities: tc.caps,
          },
        },
      });
      const res = await app.request(`/?serverId=srv_${tc.label}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tool: KVM_OCU_TOOL.CLICK,
          arguments: { x: 10, y: 20, app: 'WeChat', returnStateAfter: 'snapshot' },
        }),
      });
      expect(res.status, tc.label).toBe(200);
      expect(db.queryOne, tc.label).toHaveBeenCalledTimes(1);
      expect('uiTreeBlocklist' in dispatched.at(-1)!, tc.label).toBe(false);
      expect(dispatched.at(-1)?.arguments?.returnStateAfter, tc.label).toBe('none');
    }

    // 6. Mixed-capability desktop still enforces get_app_state blocklist rejection.
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          user_id: 'owner_1',
          access_source: 'owner',
          controlled_capabilities: [KVM_CAPABILITY.AIKVM, REMOTE_DESKTOP_CAPABILITY],
        },
      },
    });
    const rMixedDesktop = await app.request('/?serverId=srv_mixed_desktop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'get_app_state', arguments: { app: 'WeChat' } }),
    });
    expect(rMixedDesktop.status).toBe(200);
    expect(await rMixedDesktop.json()).toMatchObject({ outcome: 'tool_error', result: { ok: false } });
  });
});
