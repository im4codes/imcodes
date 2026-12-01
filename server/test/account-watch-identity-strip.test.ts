import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { buildApp } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  ACCOUNT_REVOCATION_CHANNEL,
  closeConnectionsOfInactiveUsers,
  revokeAccountEverywhere,
  startAccountConnectionWatch,
} from '../src/ws/account-watch.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EffectiveUserIdentityPayload, EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD } from '../../shared/controlled-node-abi.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../shared/user-status.js';

const { fakePgClients } = vi.hoisted(() => ({
  fakePgClients: [] as Array<EventEmitter & {
    connect: () => Promise<void>;
    query: (sql: string) => Promise<void>;
    end: () => Promise<void>;
  }>,
}));

vi.mock('pg', async () => {
  const { EventEmitter: EE } = await import('node:events');
  class FakePgClient extends EE {
    connect = vi.fn(async () => undefined);
    query = vi.fn(async () => undefined);
    end = vi.fn(async () => undefined);
    constructor(_opts?: unknown) {
      super();
      fakePgClients.push(this as never);
    }
  }
  return { default: { Client: FakePgClient } };
});

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const DAEMON_TOKEN = 'daemon-token';
const DAEMON_TOKEN_HASH = createHash('sha256').update(DAEMON_TOKEN).digest('hex');

interface SimUser {
  id: string;
  username: string;
  is_admin: boolean;
  status: string;
  sessions_valid_after: number;
  password_must_change: boolean;
}

interface SimProfile {
  user_id: string;
  scope: 'user' | 'project' | 'session';
  scope_key: string;
  content: string | null;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
}

function makeMemDb(opts?: {
  users?: SimUser[];
  controlledServers?: Set<string>;
  serverOwners?: Record<string, string>;
}) {
  const users = new Map<string, SimUser>((opts?.users ?? []).map((u) => [u.id, { ...u }]));
  const profiles = new Map<string, SimProfile>();
  const controlled = opts?.controlledServers ?? new Set<string>();
  const serverOwners = opts?.serverOwners ?? {};
  const pgNotifies: Array<{ channel: string; payload: string }> = [];
  const profileKey = (userId: string, scope: string, scopeKey: string) => `${userId}\0${scope}\0${scopeKey}`;

  const dbObj: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('from users u where u.id = any($1::text[])') && normalized.includes("u.status = 'active'")) {
        const ids = Array.isArray(params[0]) ? (params[0] as string[]) : [];
        if (normalized.includes('sessions_valid_after > 0')) {
          return ids
            .map((id) => users.get(id))
            .filter((u): u is SimUser => Boolean(u && u.status === 'active' && u.sessions_valid_after > 0))
            .map((u) => ({ id: u.id, sessions_valid_after: u.sessions_valid_after })) as T[];
        }
        return ids
          .map((id) => users.get(id))
          .filter((u): u is SimUser => Boolean(u && u.status === 'active'))
          .map((u) => ({ id: u.id })) as T[];
      }
      if (normalized.includes('from session_identity_profiles')) {
        return [...profiles.values()].filter((row) => row.user_id === params[0]) as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('select status, sessions_valid_after') && normalized.includes('from users where id = $1')) {
        const u = users.get(String(params[0] ?? ''));
        return (u ? { status: u.status, sessions_valid_after: u.sessions_valid_after, password_must_change: u.password_must_change } : null) as T | null;
      }
      if (normalized.includes('from users where id = $1')) {
        return (users.get(String(params[0] ?? '')) ?? null) as T | null;
      }
      if (normalized.includes('from servers where id')) {
        const serverId = String(params[0] ?? '');
        const ownerId = serverOwners[serverId] ?? 'target-1';
        const owner = users.get(ownerId);
        const isControlled = controlled.has(serverId);
        return {
          token_hash: DAEMON_TOKEN_HASH,
          owner_status: owner?.status ?? 'active',
          actor_status: owner?.status ?? 'active',
          user_id: ownerId,
          node_role: isControlled ? 'controlled' : null,
          abi_profile: isControlled ? CONTROLLED_NODE_ABI_MODERN : null,
          node_id: isControlled ? '1000000001' : null,
          revoked_at: null,
          os: isControlled ? 'linux' : null,
        } as T;
      }
      if (normalized.includes('insert into session_identity_profiles')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt] = params as [
          string, SimProfile['scope'], string, string, string, SimProfile['source'], number,
        ];
        const key = profileKey(userId, scope, scopeKey);
        const existing = profiles.get(key);
        const next: SimProfile = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content,
          content_hash: contentHash,
          source,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
        };
        profiles.set(key, next);
        return next as T;
      }
      if (normalized.includes('from session_identity_profiles')) {
        return (profiles.get(profileKey(String(params[0]), String(params[1]), String(params[2]))) ?? null) as T | null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('pg_notify($1, $2)')) {
        pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
        return { changes: 1 };
      }
      if (normalized.includes('delete from session_identity_profiles')) {
        const existed = profiles.delete(profileKey(String(params[0]), String(params[1]), String(params[2])));
        return { changes: existed ? 1 : 0 };
      }
      return { changes: 0 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(dbObj),
  } as unknown as Database;

  return { db: dbObj, users, profiles, pgNotifies };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
  } as Env;
}

class MockSocket extends EventEmitter {
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  readyState = 1;
  onEvent?: (event: string) => void;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) {
        callback(err);
        return;
      }
      throw err;
    }
    const text = typeof data === 'string' ? data : data.toString();
    this.sent.push(text);
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.type === SESSION_IDENTITY_WS.PUSH && parsed.scope === 'user') {
        this.onEvent?.(parsed.deleted === true ? 'push:deleted' : `push:${String(parsed.content ?? '')}`);
      }
    } catch { /* ignore */ }
    callback?.();
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onEvent?.(`close:${code ?? ''}`);
    this.emit('close');
  }
  userPushes(): Array<Record<string, unknown>> {
    return this.sent.flatMap((raw) => {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return parsed.type === SESSION_IDENTITY_WS.PUSH && parsed.scope === 'user' ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }
}

async function flushAsync() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => process.nextTick(resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function connectDaemon(serverId: string, db: Database, extraAuth: Record<string, unknown> = {}): Promise<MockSocket> {
  const bridge = WsBridge.get(serverId);
  const daemon = new MockSocket();
  bridge.handleDaemonConnection(daemon as never, db, {} as never);
  daemon.emit('message', Buffer.from(JSON.stringify({
    type: 'auth',
    serverId,
    token: DAEMON_TOKEN,
    ...extraAuth,
  })));
  await flushAsync();
  return daemon;
}

function makePayload(content: string, revision = 1, updatedAt = 100): EffectiveUserIdentityPayload {
  return {
    content,
    contentHash: createHash('sha256').update(content).digest('hex'),
    revision,
    updatedAt,
  };
}

describe('account-watch enterprise user identity strip before disconnect', () => {
  let stopWatch: (() => void) | null = null;

  beforeEach(() => {
    fakePgClients.length = 0;
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.getAll().clear();
  });

  afterEach(() => {
    stopWatch?.();
    stopWatch = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.getAll().clear();
  });

  it('pushes stripped effective identity BEFORE closing daemon WS on POST /api/admin/users/:id/disable', async () => {
    const { db, users, profiles } = makeMemDb({
      users: [
        { id: 'admin-1', username: 'admin', is_admin: true, status: 'active', sessions_valid_after: 0, password_must_change: false },
        { id: 'target-1', username: 'target1', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
      ],
      serverOwners: { 'srv-1': 'target-1' },
    });
    profiles.set('target-1\0user\0', {
      user_id: 'target-1',
      scope: 'user',
      scope_key: '',
      content: 'Personal Only',
      content_hash: createHash('sha256').update('Personal Only').digest('hex'),
      revision: 1,
      updated_at: 100,
      source: 'web',
    });

    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-disable',
      name: 'test-enterprise-disable',
      apiVersion: 1,
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 999 },
      registerRoutes: () => {},
      handleAdminUserAction: async (_tx, ctx) => {
        if (ctx.action !== 'disable') return { outcome: 'passthrough' };
        const target = users.get(ctx.targetUserId);
        if (target) target.status = 'disabled';
        return { outcome: 'handled', status: 200, body: { ok: true, enterprise: true } };
      },
      composeEffectiveUserIdentity: async (_db, userId, personal) => {
        const user = users.get(userId);
        if (user?.status !== 'active') {
          return personal ? makePayload(personal.content, personal.revision, personal.updatedAt) : null;
        }
        return makePayload(['ORG POLICY', personal?.content].filter(Boolean).join('\n\n'), 2, 200);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const daemon = await connectDaemon('srv-1', db);
    const browser = new MockSocket();
    WsBridge.get('srv-1').handleBrowserConnection(browser as never, 'target-1', db, false);

    // Clear initial connect timeline, then record exact push -> close ordering during disable
    const timeline: string[] = [];
    daemon.onEvent = (ev) => timeline.push(ev);

    const app = buildApp(makeEnv(db));
    const adminBearer = `Bearer ${signJwt({ sub: 'admin-1', role: 'admin' }, JWT_KEY, 3600)}`;
    const res = await app.request('/api/admin/users/target-1/disable', {
      method: 'POST',
      headers: { Authorization: adminBearer },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, enterprise: true });

    expect(timeline).toEqual([
      'push:Personal Only',
      `close:${ACCOUNT_WS_CLOSE_CODE}`,
    ]);
    expect(daemon.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(browser.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
  });

  it('always closes daemon and browser sockets without leaking timers when revokeAccountEverywhere push throws or times out', async () => {
    const { db } = makeMemDb({
      users: [{ id: 'target-1', username: 't1', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false }],
      serverOwners: { 'srv-throw': 'target-1', 'srv-timeout': 'target-1' },
    });

    // Case A: composeEffectiveUserIdentity throws
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-throw',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async () => {
        throw new Error('org query exploded');
      },
    });

    const daemonThrow = await connectDaemon('srv-throw', db);
    const browserThrow = new MockSocket();
    WsBridge.get('srv-throw').handleBrowserConnection(browserThrow as never, 'target-1', db, false);

    vi.useFakeTimers();
    const clearTimeoutSpyA = vi.spyOn(globalThis, 'clearTimeout');
    await revokeAccountEverywhere(db, 'target-1', { kind: 'disable', notifyPg: false });
    expect(daemonThrow.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(browserThrow.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(clearTimeoutSpyA).toHaveBeenCalled();
    clearTimeoutSpyA.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();

    // Case B: composeEffectiveUserIdentity hangs past the 2000ms bounded timeout
    WsBridge.getAll().clear();
    let rejectHangingLater!: (err: Error) => void;
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-hang',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: () => new Promise((_, reject) => { rejectHangingLater = reject; }),
    });

    const daemonTimeout = await connectDaemon('srv-timeout', db);
    const browserTimeout = new MockSocket();
    WsBridge.get('srv-timeout').handleBrowserConnection(browserTimeout as never, 'target-1', db, false);

    vi.useFakeTimers();
    const clearTimeoutSpyB = vi.spyOn(globalThis, 'clearTimeout');
    const revokePromise = revokeAccountEverywhere(db, 'target-1', { kind: 'disable', notifyPg: false });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(daemonTimeout.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await revokePromise;

    expect(daemonTimeout.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(browserTimeout.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(clearTimeoutSpyB).toHaveBeenCalled();
    // Late rejection after timeout must be cleanly swallowed (no UnhandledRejection)
    rejectHangingLater(new Error('late rejection after timeout'));
    await Promise.resolve();
    clearTimeoutSpyB.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('incurs zero push calls or extra DB queries when no plugin, no compose hook, browser-only, or controlled-node only', async () => {
    const { db, users } = makeMemDb({
      users: [{ id: 'target-1', username: 't1', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false }],
      controlledServers: new Set(['srv-ctrl']),
      serverOwners: { 'srv-full': 'target-1', 'srv-browser': 'target-1', 'srv-ctrl': 'target-1' },
    });
    const pushSpy = vi.spyOn(WsBridge, 'pushEffectiveUserIdentityToOnlineDaemons');
    const queryOneSpy = vi.spyOn(db, 'queryOne');

    // 1. No plugin loaded, FULL daemon connected -> 0 push calls, synchronous close
    __setLoadedEnterpriseServerPluginForTests(null);
    const full1 = await connectDaemon('srv-full', db);
    queryOneSpy.mockClear();
    await revokeAccountEverywhere(db, 'target-1', { kind: 'disable', notifyPg: false });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(queryOneSpy).not.toHaveBeenCalled();
    expect(full1.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);

    // 2. Plugin loaded WITHOUT composeEffectiveUserIdentity -> 0 push calls
    __setLoadedEnterpriseServerPluginForTests({
      id: 'no-compose-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
    });
    const full2 = await connectDaemon('srv-full', db);
    await revokeAccountEverywhere(db, 'target-1', { kind: 'delete', notifyPg: false });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(full2.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);

    // 3. Plugin WITH composeEffectiveUserIdentity, but only browser socket + controlled node connected -> 0 push calls
    const composeSpy = vi.fn(async () => makePayload('ORG', 1, 100));
    __setLoadedEnterpriseServerPluginForTests({
      id: 'with-compose-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: composeSpy,
    });
    const browserOnly = new MockSocket();
    WsBridge.get('srv-browser').handleBrowserConnection(browserOnly as never, 'target-1', db, false);
    const ctrl = await connectDaemon('srv-ctrl', db, {
      [CONTROLLED_NODE_ABI_PROFILE_FIELD]: CONTROLLED_NODE_ABI_MODERN,
    });
    expect(composeSpy).not.toHaveBeenCalled();

    await revokeAccountEverywhere(db, 'target-1', { kind: 'disable', notifyPg: false });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(composeSpy).not.toHaveBeenCalled();
    expect(browserOnly.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(ctrl.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);

    // Same for closeConnectionsOfInactiveUsers with browser-only + controlled-only user
    const browserOnly2 = new MockSocket();
    WsBridge.get('srv-browser').handleBrowserConnection(browserOnly2 as never, 'target-1', db, false);
    const ctrl2 = await connectDaemon('srv-ctrl', db, {
      [CONTROLLED_NODE_ABI_PROFILE_FIELD]: CONTROLLED_NODE_ABI_MODERN,
    });
    users.set('target-1', { id: 'target-1', username: 't1', is_admin: false, status: 'disabled', sessions_valid_after: 0, password_must_change: false });
    const watchRes = await closeConnectionsOfInactiveUsers(db);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(composeSpy).not.toHaveBeenCalled();
    expect(watchRes.daemons).toBe(1);
    expect(browserOnly2.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(ctrl2.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
  });

  it('strips identity before closing on cross-pod PG NOTIFY disable/delete and still closes if strip throws', async () => {
    const { db, users } = makeMemDb({
      users: [
        { id: 'target-1', username: 't1', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
        { id: 'target-2', username: 't2', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
      ],
      serverOwners: { 'srv-1': 'target-1', 'srv-2': 'target-2' },
    });

    let throwForUser2 = false;
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-pg-notify',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, userId) => {
        if (userId === 'target-2' && throwForUser2) throw new Error('notify compose failed');
        if (users.get(userId)?.status !== 'active') return null;
        return makePayload('ORG POLICY', 1, 100);
      },
    });

    const d1 = await connectDaemon('srv-1', db);
    const d2 = await connectDaemon('srv-2', db);
    const timeline1: string[] = [];
    d1.onEvent = (ev) => timeline1.push(ev);

    stopWatch = startAccountConnectionWatch(db, 60_000, { DATABASE_URL: 'postgres://localhost/test' });
    await vi.waitFor(() => {
      expect(fakePgClients[0]).toBeDefined();
    }, { timeout: 2000 });
    const pgClient = fakePgClients[0]!;
    expect(pgClient).toBeDefined();

    // Disable notification for target-1: push deleted strictly before close
    users.get('target-1')!.status = 'disabled';
    pgClient.emit('notification', {
      channel: ACCOUNT_REVOCATION_CHANNEL,
      payload: JSON.stringify({ userId: 'target-1', kind: 'disable' }),
    });
    await vi.waitFor(() => {
      expect(d1.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    }, { timeout: 2000 });
    expect(timeline1).toEqual(['push:deleted', `close:${ACCOUNT_WS_CLOSE_CODE}`]);

    // Delete notification for target-2 when compose throws: daemon STILL closes cleanly
    throwForUser2 = true;
    pgClient.emit('notification', {
      channel: ACCOUNT_REVOCATION_CHANNEL,
      payload: JSON.stringify({ userId: 'target-2', kind: 'delete' }),
    });
    await vi.waitFor(() => {
      expect(d2.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    }, { timeout: 2000 });
  });

  it('strips inactive daemon users concurrently before close in closeConnectionsOfInactiveUsers without stalling on single-user failure', async () => {
    const { db, users } = makeMemDb({
      users: [
        { id: 'u-ok', username: 'ok', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
        { id: 'u-fail', username: 'fail', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
        { id: 'u-browser', username: 'br', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
      ],
      serverOwners: { 'srv-ok': 'u-ok', 'srv-fail': 'u-fail', 'srv-browser': 'u-browser' },
    });

    const composedUsers: string[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-inactive-sweep',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, userId) => {
        composedUsers.push(userId);
        if (userId === 'u-fail') throw new Error('compose error for u-fail');
        return null;
      },
    });

    const dOk = await connectDaemon('srv-ok', db);
    const dFail = await connectDaemon('srv-fail', db);
    const bOnly = new MockSocket();
    WsBridge.get('srv-browser').handleBrowserConnection(bOnly as never, 'u-browser', db, false);

    composedUsers.length = 0;
    users.get('u-ok')!.status = 'disabled';
    users.get('u-fail')!.status = 'disabled';
    users.get('u-browser')!.status = 'disabled';
    const timelineOk: string[] = [];
    dOk.onEvent = (ev) => timelineOk.push(ev);

    const res = await closeConnectionsOfInactiveUsers(db);
    expect(composedUsers).toEqual(['u-ok', 'u-fail']);
    expect(composedUsers).not.toContain('u-browser');
    expect(timelineOk).toEqual(['push:deleted', `close:${ACCOUNT_WS_CLOSE_CODE}`]);
    expect(dOk.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(dFail.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(bOnly.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(res).toMatchObject({ inactiveUsers: 3, daemons: 2, browserSockets: 1 });
  });

  it('closes browser-only and fast daemon users before a hanging user times out, and enforces one shared sweep deadline across >8 daemon users', async () => {
    const extraUsers: SimUser[] = [];
    const serverOwners: Record<string, string> = {
      'srv-browser': 'u-browser',
      'srv-fast': 'u-fast',
    };
    extraUsers.push(
      { id: 'u-browser', username: 'br', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
      { id: 'u-fast', username: 'fast', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false },
    );
    // 9 additional hanging daemon users (> IDENTITY_STRIP_CONCURRENCY=8) to verify shared sweep deadline
    for (let i = 0; i < 9; i += 1) {
      const uid = `u-hang-${i}`;
      extraUsers.push({ id: uid, username: uid, is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false });
      serverOwners[`srv-hang-${i}`] = uid;
    }

    const { db, users } = makeMemDb({ users: extraUsers, serverOwners });

    let hangMode = false;
    const composedFor: string[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-sweep-deadline',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, userId) => {
        if (!hangMode) return makePayload('ORG', 1, 100);
        composedFor.push(userId);
        if (userId === 'u-fast') return null;
        return new Promise(() => {}); // Hang for u-hang-*
      },
    });

    const bOnly = new MockSocket();
    WsBridge.get('srv-browser').handleBrowserConnection(bOnly as never, 'u-browser', db, false);
    const dFast = await connectDaemon('srv-fast', db);
    const hangDaemons: MockSocket[] = [];
    for (let i = 0; i < 9; i += 1) {
      hangDaemons.push(await connectDaemon(`srv-hang-${i}`, db));
    }

    hangMode = true;
    for (const u of users.values()) u.status = 'disabled';
    const fastTimeline: string[] = [];
    dFast.onEvent = (ev) => fastTimeline.push(ev);

    vi.useFakeTimers();
    const sweepPromise = closeConnectionsOfInactiveUsers(db);
    // Browser-only closes immediately on microtasks (0ms elapsed)
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(bOnly.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);

    // Fast daemon closes as soon as its push completes (well before 2000ms hanging timeout)
    await vi.advanceTimersByTimeAsync(10);
    expect(dFast.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(fastTimeline).toEqual(['push:deleted', `close:${ACCOUNT_WS_CLOSE_CODE}`]);
    expect(hangDaemons.every((d) => d.closed === null)).toBe(true);

    // Hanging daemons stay open until the shared 2000ms deadline, then ALL >8 users close at 2000ms
    await vi.advanceTimersByTimeAsync(1_989);
    expect(hangDaemons.every((d) => d.closed === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const res = await sweepPromise;
    expect(hangDaemons.every((d) => d.closed?.code === ACCOUNT_WS_CLOSE_CODE)).toBe(true);
    expect(res).toEqual({ inactiveUsers: 11, browserSockets: 1, daemons: 10 });
    // Batch 2 (9th hanging user) did not wait an extra 2000ms; budget expired at 2000ms.
    expect(composedFor.length).toBeLessThanOrEqual(9);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('aborts late broadcast from a timed-out strip so a reconnected daemon never receives a stale deleted frame', async () => {
    const { db, users } = makeMemDb({
      users: [{ id: 'target-1', username: 't1', is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false }],
      serverOwners: { 'srv-1': 'target-1' },
    });

    let resolveLateDisableCompose!: (v: EffectiveUserIdentityPayload | null) => void;
    let mode: 'initial' | 'hang_disable' | 'restored' = 'initial';
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-late-abort',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: () => {
        if (mode === 'hang_disable') {
          return new Promise<EffectiveUserIdentityPayload | null>((resolve) => {
            resolveLateDisableCompose = resolve;
          });
        }
        return Promise.resolve(makePayload('CURRENT', 2, 200));
      },
    });

    const oldDaemon = await connectDaemon('srv-1', db);
    expect(oldDaemon.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'CURRENT' });

    // Disable triggers strip that hangs past the 2000ms timeout
    mode = 'hang_disable';
    users.get('target-1')!.status = 'disabled';
    vi.useFakeTimers();
    const revokePromise = revokeAccountEverywhere(db, 'target-1', { kind: 'disable', notifyPg: false });
    await vi.advanceTimersByTimeAsync(2_000);
    await revokePromise;
    expect(oldDaemon.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    vi.clearAllTimers();
    vi.useRealTimers();

    // Account is restored and new daemon connects on the same serverId, receiving CURRENT
    mode = 'restored';
    users.get('target-1')!.status = 'active';
    const newDaemon = await connectDaemon('srv-1', db);
    expect(newDaemon.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'CURRENT' }),
    ]);

    // Now the old timed-out compose resolves with null -> MUST abort before broadcast!
    resolveLateDisableCompose(null);
    await flushAsync();
    expect(newDaemon.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'CURRENT' }),
    ]);
  });

  it('uses an async worker pool so 1 hanging user does not starve the 9th user from being stripped before the deadline', async () => {
    const nineUsers: SimUser[] = [];
    const serverOwners: Record<string, string> = {};
    for (let i = 0; i < 9; i += 1) {
      const uid = i === 0 ? 'u-slow-0' : `u-fast-${i}`;
      nineUsers.push({ id: uid, username: uid, is_admin: false, status: 'active', sessions_valid_after: 0, password_must_change: false });
      serverOwners[`srv-${i}`] = uid;
    }
    const { db, users } = makeMemDb({ users: nineUsers, serverOwners });

    let hangFirst = false;
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-worker-pool',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: (_db, userId) => {
        if (hangFirst && userId === 'u-slow-0') {
          return new Promise(() => {});
        }
        return Promise.resolve(hangFirst ? null : makePayload('ORG', 1, 100));
      },
    });

    const daemons: MockSocket[] = [];
    for (let i = 0; i < 9; i += 1) {
      daemons.push(await connectDaemon(`srv-${i}`, db));
    }

    hangFirst = true;
    for (const u of users.values()) u.status = 'disabled';
    const timelines = daemons.map(() => [] as string[]);
    daemons.forEach((d, idx) => {
      d.onEvent = (ev) => timelines[idx]!.push(ev);
    });

    vi.useFakeTimers();
    const sweepPromise = closeConnectionsOfInactiveUsers(db);
    // Advance only 10ms (well before 2000ms deadline): users 1..8 (including 9th user!) all receive strip + close!
    await vi.advanceTimersByTimeAsync(10);

    expect(daemons[0]!.closed).toBeNull();
    for (let i = 1; i < 9; i += 1) {
      expect(timelines[i]).toEqual(['push:deleted', `close:${ACCOUNT_WS_CLOSE_CODE}`]);
      expect(daemons[i]!.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    }

    // Advance remaining 1990ms -> hanging user 0 closes at 2000ms deadline
    await vi.advanceTimersByTimeAsync(1_990);
    const res = await sweepPromise;
    expect(daemons[0]!.closed?.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(res).toEqual({ inactiveUsers: 9, browserSockets: 0, daemons: 9 });
    vi.clearAllTimers();
    vi.useRealTimers();
  });
});
