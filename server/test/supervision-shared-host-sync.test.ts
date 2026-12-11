import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import { WsBridge } from '../src/ws/bridge.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  normalizeSupervisorDefaultConfig,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { pushAccountSupervisorDefaultsToOtherOwnerDaemons } from '../src/util/supervision-defaults-sync.js';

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
  beforeEach(() => { WsBridge.getAll().clear(); });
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
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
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
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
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
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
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
});
