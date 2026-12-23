import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import { ANONYMOUS_USER_ID } from '../../shared/anonymous-qr-auth.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  buildUserUiModePromptSection,
  buildUserUiModeTurnContext,
  NON_DEVELOPER_MODE_PREF_KEY,
  NON_DEVELOPER_MODE_PREF_VALUES,
  USER_PREF_CHANGED_WS_TYPE,
  parseNonDeveloperModePref,
  parseStoredNonDeveloperModePref,
  resolveUserUiMode,
  USER_UI_MODES,
} from '../../shared/non-developer-mode.js';
import {
  SUPERVISION_DEFAULTS_REVISION_PREF_KEY,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { createUser, seedNewUserDefaultPreferences } from '../src/db/queries.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  DaemonPodRebalancer,
  SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
} from '../src/ws/daemon-pod-rebalance.js';
import { serverRoutes } from '../src/routes/server.js';
import {
  __resetSupervisionDefaultsSyncForTests,
  dispatchSupervisionDefaultsPush,
  readEffectiveServerSupervisionDefaults,
} from '../src/util/supervision-defaults-sync.js';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('closed');
      if (callback) {
        callback(err);
        return;
      }
      throw err;
    }
    this.sent.push(data);
    callback?.();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => JSON.parse(entry) as Record<string, unknown>);
  }
}

vi.mock('../src/security/crypto.js', () => ({ sha256Hex: () => 'valid-hash' }));
vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));
vi.mock('../src/security/authorization.js', async (original) => ({
  ...(await original<object>()),
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'owner-1');
    c.set('role', 'owner');
    await next();
  },
}));

async function flush() {
  for (let i = 0; i < 12; i++) await new Promise((resolveFn) => setTimeout(resolveFn, 2));
}

describe('Non-Developer Mode shared contract, new-user seeding & server->daemon sync', () => {
  beforeEach(() => {
    WsBridge.getAll().clear();
    __resetSupervisionDefaultsSyncForTests();
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    __resetSupervisionDefaultsSyncForTests();
  });

  it('defines one authoritative shared contract across parsers and prompt builders', () => {
    expect(NON_DEVELOPER_MODE_PREF_KEY).toBe('non_developer_mode');
    expect(USER_UI_MODES).toBe(NON_DEVELOPER_MODE_PREF_VALUES);
    expect(parseNonDeveloperModePref('non_developer')).toBe('non_developer');
    expect(parseNonDeveloperModePref('developer')).toBe('developer');
    expect(parseNonDeveloperModePref(true)).toBe('non_developer');
    expect(parseNonDeveloperModePref(false)).toBe('developer');
    expect(parseNonDeveloperModePref('invalid')).toBeNull();
    expect(parseStoredNonDeveloperModePref(JSON.stringify('non_developer'))).toBe(true);
    expect(parseStoredNonDeveloperModePref(JSON.stringify('developer'))).toBe(false);
    expect(parseStoredNonDeveloperModePref(null)).toBe(false);
    expect(resolveUserUiMode(true)).toBe('non_developer');
    expect(resolveUserUiMode(false)).toBe('developer');

    const nonDevPrompt = buildUserUiModePromptSection(true);
    expect(nonDevPrompt).toContain('non_developer');
    expect(nonDevPrompt).toContain('auditor="none"');
    expect(buildUserUiModeTurnContext(true)).toContain('non_developer');
    expect(buildUserUiModeTurnContext(false)).toContain('developer');
  });

  it('seeds non_developer_mode for newly created users, skips anonymous, and leaves existing preferences intact', async () => {
    const prefs = new Map<string, string>();
    const db = {
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO user_preferences')) {
          const k = `${String(params[0])}:${String(params[1])}`;
          if (!prefs.has(k)) {
            prefs.set(k, String(params[2]));
          }
        }
        return { changes: 1 };
      },
    } as unknown as import('../src/db/client.js').Database;

    await createUser(db, 'new-user-1');
    expect(prefs.get(`new-user-1:${NON_DEVELOPER_MODE_PREF_KEY}`)).toBe(
      JSON.stringify(NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER),
    );

    // Explicit developer choice cannot be overwritten by idempotent seeding.
    prefs.set(`existing-user:${NON_DEVELOPER_MODE_PREF_KEY}`, JSON.stringify(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER));
    await seedNewUserDefaultPreferences(db, 'existing-user', 123);
    expect(prefs.get(`existing-user:${NON_DEVELOPER_MODE_PREF_KEY}`)).toBe(
      JSON.stringify(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER),
    );

    await seedNewUserDefaultPreferences(db, ANONYMOUS_USER_ID, 123);
    expect(prefs.has(`${ANONYMOUS_USER_ID}:${NON_DEVELOPER_MODE_PREF_KEY}`)).toBe(false);
  });

  it('migration 156 seeds only newly inserted non-anonymous users without backfilling existing users', () => {
    const migrationSql = readFileSync(
      resolve(import.meta.dirname, '../src/db/migrations/156_new_user_default_non_developer_mode.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('AFTER INSERT ON users');
    expect(migrationSql).toContain("NEW.id <> 'anonymous'");
    expect(migrationSql).toContain(`'${NON_DEVELOPER_MODE_PREF_KEY}'`);
    expect(migrationSql).toContain(`'"${NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER}"'`);
    expect(migrationSql).toContain('ON CONFLICT (user_id, key) DO NOTHING');
    expect(migrationSql).not.toMatch(/\bINSERT INTO user_preferences[\s\S]*SELECT\b/i);
  });

  it('pushes PUT and DELETE /api/preferences/non_developer_mode to all owned servers without clobbering account defaults or device overrides', async () => {
    const { preferencesRoutes } = await import('../src/routes/preferences.js');
    const prefs = new Map<string, string>([
      [SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify({ backend: 'codex-sdk', model: 'gpt-6-luna' })],
      [supervisorServerOverridePrefKey('srv-overridden'), JSON.stringify({
        enabled: true,
        defaults: { backend: 'claude-code-sdk', model: 'opus' },
      })],
    ]);
    const sInherited = 'srv-inherited';
    const sOverridden = 'srv-overridden';
    const dInherited = new MockWs();
    const dOverridden = new MockWs();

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
        sql.includes('FROM servers')
          ? [
              { id: sInherited, user_id: 'owner-1', node_role: 'full' },
              { id: sOverridden, user_id: 'owner-1', node_role: 'full' },
            ]
          : []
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

    WsBridge.get(sInherited).handleDaemonConnection(dInherited as never, db, {} as never);
    dInherited.emit('message', JSON.stringify({ type: 'auth', serverId: sInherited, token: 'token' }));
    WsBridge.get(sOverridden).handleDaemonConnection(dOverridden as never, db, {} as never);
    dOverridden.emit('message', JSON.stringify({ type: 'auth', serverId: sOverridden, token: 'token' }));
    await flush();

    // Unset row defaults to developer mode (`false`) for existing users.
    const authPush = dInherited.sentJson().find((msg) => msg.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(authPush).toMatchObject({ nonDeveloperMode: false });
    dInherited.sent = [];
    dOverridden.sent = [];

    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as { env: unknown }).env = { DB: db, JWT_SIGNING_KEY: 'test-secret' };
      await next();
    });
    app.route('/api/preferences', preferencesRoutes);

    const browserSpy = vi.spyOn(WsBridge, 'broadcastToUserBrowsers');
    const putRes = await app.request(`/api/preferences/${NON_DEVELOPER_MODE_PREF_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER }),
    });
    expect(putRes.status).toBe(200);

    const inheritedPush = dInherited.sentJson().find((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    const overriddenPush = dOverridden.sentJson().find((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED);
    expect(inheritedPush).toMatchObject({
      nonDeveloperMode: true,
      defaults: expect.objectContaining({ backend: 'codex-sdk', model: 'gpt-6-luna' }),
    });
    expect(overriddenPush).toMatchObject({
      nonDeveloperMode: true,
      defaults: expect.objectContaining({ backend: 'claude-code-sdk', model: 'opus' }),
    });
    expect(browserSpy).toHaveBeenCalledWith(
      'owner-1',
      expect.objectContaining({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
      }),
    );

    dInherited.sent = [];
    dOverridden.sent = [];
    browserSpy.mockClear();
    const delRes = await app.request(`/api/preferences/${NON_DEVELOPER_MODE_PREF_KEY}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(dInherited.sentJson().find((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED)).toMatchObject({
      nonDeveloperMode: false,
      defaults: expect.objectContaining({ backend: 'codex-sdk', model: 'gpt-6-luna' }),
    });
    expect(browserSpy).toHaveBeenCalledWith(
      'owner-1',
      expect.objectContaining({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
      }),
    );
  });

  it('readEffectiveServerSupervisionDefaults, GET daemon route, and cross-pod delivery propagate nonDeveloperMode even with device overrides', async () => {
    const prefs = new Map<string, string>([
      [SUPERVISION_DEFAULTS_REVISION_PREF_KEY, '12'],
      [SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify({ backend: 'codex-sdk', model: 'gpt-6-luna' })],
      [NON_DEVELOPER_MODE_PREF_KEY, JSON.stringify(NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER)],
      [supervisorServerOverridePrefKey('srv-remote-override'), JSON.stringify({
        enabled: true,
        defaults: { backend: 'claude-code-sdk', model: 'opus' },
      })],
    ]);
    const notifications: Array<{ channel: string; payload: string }> = [];
    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('token_hash')) {
          return {
            id: 'srv-remote-override',
            token_hash: 'valid-hash',
            owner_status: 'active',
            user_id: 'owner-1',
            node_role: 'full',
          };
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
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('pg_notify') && params[0] === SUPERVISION_DEFAULTS_NOTIFY_CHANNEL) {
          notifications.push({ channel: String(params[0]), payload: String(params[1]) });
          return [];
        }
        return sql.includes('FROM servers')
          ? [{ id: 'srv-remote-override', user_id: 'owner-1', node_role: 'full' }]
          : [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const eff = await readEffectiveServerSupervisionDefaults(db, 'owner-1', 'srv-remote-override');
    expect(eff.nonDeveloperMode).toBe(true);
    expect(eff.deviceOverrideEnabled).toBe(true);

    const serverApp = new Hono();
    serverApp.use('*', async (c, next) => {
      (c as { env: unknown }).env = { DB: db, JWT_SIGNING_KEY: 'test-secret' };
      await next();
    });
    serverApp.route('/api/server', serverRoutes);
    const daemonGetRes = await serverApp.request('/api/server/srv-remote-override/supervision/user-defaults/daemon', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(daemonGetRes.status).toBe(200);
    expect(await daemonGetRes.json()).toMatchObject({
      nonDeveloperMode: true,
      deviceOverrideEnabled: true,
      revision: 12,
    });

    const remoteWs = new MockWs();
    WsBridge.get('srv-remote-override').handleDaemonConnection(remoteWs as never, db, {} as never);
    remoteWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-remote-override', token: 'token' }));
    await flush();
    remoteWs.sent = [];

    const podARebalancer = new DaemonPodRebalancer({ podId: () => 'pod-a' });
    vi.spyOn(podARebalancer, 'isPgListening').mockReturnValue(true);
    await dispatchSupervisionDefaultsPush(db, 'owner-1', {
      accountDefaults: null,
      accountChanged: true,
      nonDeveloperMode: true,
      includeDeviceOverrideServers: true,
      revision: 12,
      findBridge: () => undefined,
      rebalancer: podARebalancer,
    });
    expect(notifications).toHaveLength(1);

    const podBRebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      findBridge: (id) => WsBridge.find(id),
    });
    (podBRebalancer as unknown as { fullDb: unknown }).fullDb = db;
    await podBRebalancer.handleSupervisionDefaultsPayload(notifications[0]!.payload);

    expect(remoteWs.sentJson().find((m) => m.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED)).toMatchObject({
      nonDeveloperMode: true,
      defaults: expect.objectContaining({ model: 'opus' }),
      revision: 12,
    });
  });
});
