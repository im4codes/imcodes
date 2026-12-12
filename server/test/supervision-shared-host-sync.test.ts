import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import { WsBridge } from '../src/ws/bridge.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  normalizeSupervisorDefaultConfig,
  SUPERVISION_DEFAULTS_REVISION_PREF_KEY,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import {
  __resetSupervisionDefaultsSyncForTests,
  dispatchSupervisionDefaultsPush,
  pushAccountSupervisorDefaultsToOtherOwnerDaemons,
  withOwnerSupervisionPrefsTransaction,
} from '../src/util/supervision-defaults-sync.js';
import {
  DaemonPodRebalancer,
  SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
} from '../src/ws/daemon-pod-rebalance.js';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('closed');
      if (callback) { callback(err); return; }
      throw err;
    }
    this.sent.push(data);
    callback?.();
  }
  close() { this.closed = true; this.readyState = 3; this.emit('close'); }
  sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => JSON.parse(entry) as Record<string, unknown>);
  }
}

vi.mock('../src/security/crypto.js', () => ({ sha256Hex: () => 'valid-hash' }));
vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));
vi.mock('../src/security/authorization.js', async (original) => ({
  ...await original<object>(),
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'owner-1');
    c.set('role', 'owner');
    await next();
  },
}));

async function flush() {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 2));
}

describe('supervision defaults server->daemon WS sync for shared hosts and multi-server owners', () => {
  beforeEach(() => {
    WsBridge.getAll().clear();
    __resetSupervisionDefaultsSyncForTests();
  });
  afterEach(() => { WsBridge.getAll().clear(); vi.restoreAllMocks(); });

  it('pushes effective device-override defaults on daemon WS auth even when CLI control is disabled on a shared host', async () => {
    const serverId = 'srv-shared-auth-1';
    const accountDefaults = normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'sonnet' });
    const deviceDefaults = normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna' });

    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('cli_control_enabled')) return { cli_control_enabled: false, revoked_at: null };
        if (sql.includes('shared_host') || sql.includes('tab_shares') || sql.includes('server_shares')) {
          return { shared: 1 };
        }
        if (sql.includes('FROM user_preferences')) {
          const key = params[1];
          if (key === SUPERVISION_USER_DEFAULT_PREF_KEY) return { value: JSON.stringify(accountDefaults) };
          if (key === supervisorServerOverridePrefKey(serverId)) {
            return { value: JSON.stringify({ enabled: true, defaults: deviceDefaults }) };
          }
          return null;
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'token' }));
    await vi.waitFor(() => {
      const pushed = daemon.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
      expect(pushed).toBeDefined();
      expect(pushed?.defaults).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });
    });
  });

  it('fans out account-level defaults to non-overridden connected owner daemons without overwriting device overrides', async () => {
    const s1 = 'srv-inherited';
    const s2 = 'srv-overridden';
    const newAccount = normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-5.4' });

    const b1 = WsBridge.get(s1);
    const b2 = WsBridge.get(s2);
    const d1 = new MockWs();
    const d2 = new MockWs();

    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('FROM user_preferences')) {
          if (params[1] === supervisorServerOverridePrefKey(s2)) {
            return {
              value: JSON.stringify({
                enabled: true,
                defaults: normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'opus' }),
              }),
            };
          }
          return null;
        }
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return [
            { id: s1, user_id: 'owner-1', node_role: 'full' },
            { id: s2, user_id: 'owner-1', node_role: 'full' },
          ];
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    b1.handleDaemonConnection(d1 as never, db, {} as never);
    d1.emit('message', JSON.stringify({ type: 'auth', serverId: s1, token: 'token' }));
    b2.handleDaemonConnection(d2 as never, db, {} as never);
    d2.emit('message', JSON.stringify({ type: 'auth', serverId: s2, token: 'token' }));
    await flush();
    d1.sent = [];
    d2.sent = [];

    await pushAccountSupervisorDefaultsToOtherOwnerDaemons(db, 'owner-1', {
      accountDefaults: newAccount,
      findBridge: (id) => WsBridge.find(id),
    });

    const d1Pushed = d1.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    const d2Pushed = d2.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(d1Pushed?.defaults).toMatchObject({ backend: 'codex-sdk', model: 'gpt-5.4' });
    expect(d2Pushed).toBeUndefined();
  });

  it('pushes /api/preferences/supervision.user_default PUT and DELETE changes to non-overridden connected daemons', async () => {
    const { preferencesRoutes } = await import('../src/routes/preferences.js');
    const prefs = new Map<string, string>();
    const s1 = 'srv-pref-inherited';
    const d1 = new MockWs();
    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('FROM user_preferences')) {
          const val = prefs.get(String(params[1]));
          return val !== undefined ? { value: val } : null;
        }
        return null;
      },
      query: async (sql: string) => (
        sql.includes('FROM servers') ? [{ id: s1, user_id: 'owner-1', node_role: 'full' }] : []
      ),
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO user_preferences')) {
          prefs.set(String(params[1]), String(params[2]));
        } else if (sql.includes('DELETE FROM user_preferences')) {
          prefs.delete(String(params[1]));
        }
        return { changes: 1 };
      },
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const b1 = WsBridge.get(s1);
    b1.handleDaemonConnection(d1 as never, db, {} as never);
    d1.emit('message', JSON.stringify({ type: 'auth', serverId: s1, token: 'token' }));
    await flush();
    d1.sent = [];

    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as any).env = { DB: db, JWT_SIGNING_KEY: 'test-secret' };
      await next();
    });
    app.route('/api/preferences', preferencesRoutes);

    const putRes = await app.request(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { backend: 'codex-sdk', model: 'gpt-6-luna' } }),
    });
    expect(putRes.status).toBe(200);
    const putPush = d1.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(putPush?.defaults).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

    d1.sent = [];
    const delRes = await app.request(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const delPush = d1.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(delPush).toBeDefined();
    expect(delPush?.defaults).toBeNull();
  });

  it('fans out account changes to remote-pod daemons via PG NOTIFY and preserves device overrides', async () => {
    const remoteInherited = 'srv-remote-inherited';
    const remoteOverridden = 'srv-remote-overridden';
    const prefs = new Map<string, string>([
      [SUPERVISION_DEFAULTS_REVISION_PREF_KEY, '4200'],
      [SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify({ backend: 'codex-sdk', model: 'gpt-6-luna' })],
      [supervisorServerOverridePrefKey(remoteOverridden), JSON.stringify({
        enabled: true,
        defaults: { backend: 'claude-code-sdk', model: 'opus' },
      })],
    ]);

    const notifications: Array<{ channel: string; payload: string }> = [];
    const remoteDb = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('pg_advisory_xact_lock')) return {};
        if (sql.includes('FROM user_preferences')) {
          const val = prefs.get(String(params[1]));
          return val !== undefined ? { value: val } : null;
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('pg_notify') && params[0] === SUPERVISION_DEFAULTS_NOTIFY_CHANNEL) {
          notifications.push({ channel: String(params[0]), payload: String(params[1]) });
          return [];
        }
        return sql.includes('FROM servers')
          ? [
              { id: 'srv-local-source', user_id: 'owner-1', node_role: 'full' },
              { id: remoteInherited, user_id: 'owner-1', node_role: 'full' },
              { id: remoteOverridden, user_id: 'owner-1', node_role: 'full' },
            ]
          : [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(remoteDb),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    // Pod B holds remoteInherited + remoteOverridden daemons.
    const bRemoteInherited = WsBridge.get(remoteInherited);
    const bRemoteOverridden = WsBridge.get(remoteOverridden);
    const dRemoteInherited = new MockWs();
    const dRemoteOverridden = new MockWs();
    bRemoteInherited.handleDaemonConnection(dRemoteInherited as never, remoteDb, {} as never);
    dRemoteInherited.emit('message', JSON.stringify({ type: 'auth', serverId: remoteInherited, token: 'token' }));
    bRemoteOverridden.handleDaemonConnection(dRemoteOverridden as never, remoteDb, {} as never);
    dRemoteOverridden.emit('message', JSON.stringify({ type: 'auth', serverId: remoteOverridden, token: 'token' }));
    await flush();
    dRemoteInherited.sent = [];
    dRemoteOverridden.sent = [];

    // Pod A has no local connections for the remote servers; dispatch publishes PG NOTIFY.
    const podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a' });
    vi.spyOn(podARebalancer, 'isPgListening').mockReturnValue(true);
    await dispatchSupervisionDefaultsPush(remoteDb, 'owner-1', {
      accountDefaults: normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna' }),
      accountChanged: true,
      revision: 4200,
      findBridge: () => undefined,
      rebalancer: podARebalancer,
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.channel).toBe(SUPERVISION_DEFAULTS_NOTIFY_CHANNEL);

    // Pod B handles PG NOTIFY payload, re-reads DB, pushes to remoteInherited, skips remoteOverridden.
    const podBRebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      findBridge: (id) => WsBridge.find(id),
    });
    (podBRebalancer as unknown as { fullDb: unknown }).fullDb = remoteDb;
    await podBRebalancer.handleSupervisionDefaultsPayload(notifications[0]!.payload);

    const inheritedPushed = dRemoteInherited.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    const overriddenPushed = dRemoteOverridden.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(inheritedPushed).toMatchObject({
      type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
      defaults: expect.objectContaining({ backend: 'codex-sdk', model: 'gpt-6-luna' }),
      revision: 4200,
    });
    expect(overriddenPushed).toBeUndefined();
  });

  it('never enqueues or replays stale SUPERVISOR_DEFAULTS_CHANGED while daemon is offline, and pushes latest DB state on reconnect', async () => {
    const serverId = 'srv-offline-push';
    let accountModel = 'sonnet';
    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('FROM user_preferences') && params[1] === SUPERVISION_DEFAULTS_REVISION_PREF_KEY) {
          return { value: '9001' };
        }
        if (sql.includes('FROM user_preferences') && params[1] === SUPERVISION_USER_DEFAULT_PREF_KEY) {
          return { value: JSON.stringify({ backend: 'claude-code-sdk', model: accountModel }) };
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const bridge = WsBridge.get(serverId);
    // Offline sendToDaemon must drop SUPERVISOR_DEFAULTS_CHANGED (never queue it).
    expect(bridge.sendToDaemon(JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
      defaults: { backend: 'claude-code-sdk', model: 'stale-queued-model' },
      revision: 1,
    }))).toBe(false);
    expect((bridge as unknown as { queue: string[] }).queue).toHaveLength(0);

    // Even if a legacy queued entry existed, reconnect replay skips it and postAuthTasks sends DB's latest defaults.
    (bridge as unknown as { queue: string[] }).queue.push(JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
      defaults: { backend: 'claude-code-sdk', model: 'legacy-stale-queued' },
      revision: 2,
    }));
    accountModel = 'opus';

    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'token' }));
    await flush();

    const pushed = daemon.sentJson().filter((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({
      defaults: expect.objectContaining({ model: 'opus' }),
      revision: 9001,
    });
  });

  it('serializes owner supervision transactions with pg_advisory_xact_lock', async () => {
    const lockQueries: string[] = [];
    const activeTxSteps: string[] = [];
    const db = {
      queryOne: async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) lockQueries.push(sql);
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        return null;
      },
      transaction: async <T>(fn: (tx: typeof db) => Promise<T>) => fn(db),
    } as unknown as import('../src/db/client.js').Database;

    await Promise.all([
      withOwnerSupervisionPrefsTransaction(db, 'owner-1', async () => {
        activeTxSteps.push('tx1:start');
        await new Promise((r) => setTimeout(r, 15));
        activeTxSteps.push('tx1:end');
      }),
      withOwnerSupervisionPrefsTransaction(db, 'owner-1', async () => {
        activeTxSteps.push('tx2:start');
        activeTxSteps.push('tx2:end');
      }),
    ]);

    expect(lockQueries).toHaveLength(2);
    expect(activeTxSteps).toEqual(['tx1:start', 'tx1:end', 'tx2:start', 'tx2:end']);
  });

  it('persists strictly monotonic DB revisions across same-ms overwrites, deletes, clock skew, and reconnects while protecting the revision pref key', async () => {
    const { preferencesRoutes } = await import('../src/routes/preferences.js');
    const prefs = new Map<string, string>();
    const serverId = 'srv-rev-mono';
    let fakeNow = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1', node_role: 'full' };
        }
        if (/SELECT user_id\b[\s\S]*FROM servers\s+WHERE id = \$1/.test(sql)) {
          return { user_id: 'owner-1', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('pg_advisory_xact_lock')) return {};
        if (sql.includes('FROM user_preferences')) {
          const val = prefs.get(String(params[1]));
          return val !== undefined ? { value: val } : null;
        }
        return null;
      },
      query: async (sql: string) => (
        sql.includes('FROM servers') ? [{ id: serverId, user_id: 'owner-1', node_role: 'full' }] : []
      ),
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO user_preferences')) {
          prefs.set(String(params[1]), String(params[2]));
        } else if (sql.includes('DELETE FROM user_preferences')) {
          prefs.delete(String(params[1]));
        }
        return { changes: 1 };
      },
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const buildPrefApp = () => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        (c as any).env = { DB: db, JWT_SIGNING_KEY: 'test-secret' };
        await next();
      });
      app.route('/api/preferences', preferencesRoutes);
      return app;
    };

    const podA = buildPrefApp();
    const podB = buildPrefApp();
    const daemon = new MockWs();
    WsBridge.get(serverId).handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'token' }));
    await flush();
    daemon.sent = [];

    // Protected pref key cannot be tampered with via /api/preferences.
    expect((await podA.request(`/api/preferences/${SUPERVISION_DEFAULTS_REVISION_PREF_KEY}`)).status).toBe(403);
    expect((await podA.request(`/api/preferences/${SUPERVISION_DEFAULTS_REVISION_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: '999999' }),
    })).status).toBe(403);
    expect((await podA.request(`/api/preferences/${SUPERVISION_DEFAULTS_REVISION_PREF_KEY}`, { method: 'DELETE' })).status).toBe(403);

    // 1) Pod A sets account default (t = 1_800_000_000_000) -> rev 1.
    const r1 = await podA.request(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { backend: 'claude-code-sdk', model: 'sonnet' } }),
    });
    expect(r1.status).toBe(200);

    // 2) Pod B overwrites the exact same key at the exact same millisecond (and even backwards clock!) -> rev 2.
    fakeNow -= 60_000;
    const r2 = await podB.request(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { backend: 'codex-sdk', model: 'gpt-6-luna' } }),
    });
    expect(r2.status).toBe(200);

    // 3) Pod A deletes the last config row -> persistent rev advances to 3, never regresses or drops.
    const r3 = await podA.request(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`, { method: 'DELETE' });
    expect(r3.status).toBe(200);

    const pushes = daemon.sentJson().filter((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(pushes.map((p) => p.revision)).toEqual([1, 2, 3]);
    expect(pushes[2]?.defaults).toBeNull();

    // 4) Reconnecting daemon on a fresh WS still observes persistent revision 3 with null defaults.
    WsBridge.getAll().clear();
    const reconnectedDaemon = new MockWs();
    WsBridge.get(serverId).handleDaemonConnection(reconnectedDaemon as never, db, {} as never);
    reconnectedDaemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'token' }));
    await flush();
    const reconnectPush = reconnectedDaemon.sentJson().find((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(reconnectPush).toMatchObject({ defaults: null, revision: 3 });
  });
});
