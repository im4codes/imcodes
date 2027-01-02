import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { activeUserAnswer } from './helpers/user-status.js';
import { buildApp, buildEnterpriseHostDeps } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EffectiveUserIdentityPayload, EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD } from '../../shared/controlled-node-abi.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const DAEMON_TOKEN = 'daemon-token';
const DAEMON_TOKEN_HASH = createHash('sha256').update(DAEMON_TOKEN).digest('hex');

interface Row {
  user_id: string;
  scope: 'user' | 'project' | 'session';
  scope_key: string;
  content: string | null;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
  deleted_at: number | null;
}

interface HistoryRow {
  id: number;
  user_id: string;
  scope: 'user' | 'project' | 'session';
  scope_key: string;
  content: string;
  content_hash: string;
  revision: number;
  source: 'web' | 'mcp';
  action: string;
  change_summary: string | null;
  is_deleted: boolean;
  created_at: number;
}

function makeMemDb(
  serverOwners: Record<string, string> = {},
  controlledServers: Set<string> = new Set(),
): Database {
  const rows = new Map<string, Row>();
  const history: HistoryRow[] = [];
  const metadata = new Map<string, { content_hash: unknown }>();
  let nextHistoryId = 1;
  let lockQueue = Promise.resolve();
  const key = (userId: string, scope: string, scopeKey: string) => `${userId}\0${scope}\0${scopeKey}`;

  const runQuery = async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const q = sql.replace(/\s+/g, ' ').trim();
    const qLower = q.toLowerCase();
    const activeUser = activeUserAnswer(sql);
    if (activeUser) return [activeUser as unknown as T];
    if (qLower.includes('from servers where id')) {
      const serverId = String(params[0] ?? '');
      const isControlled = controlledServers.has(serverId);
      return [{
        token_hash: DAEMON_TOKEN_HASH,
        owner_status: 'active',
        actor_status: 'active',
        user_id: serverOwners[serverId] ?? 'user-1',
        node_role: isControlled ? 'controlled' : null,
        abi_profile: isControlled ? CONTROLLED_NODE_ABI_MODERN : null,
        node_id: isControlled ? '1000000001' : null,
        revoked_at: null,
        os: isControlled ? 'linux' : null,
      } as T];
    }
    if (q === 'SELECT pg_advisory_xact_lock(hashtext($1))' || q === 'SELECT pg_notify($1, $2)') {
      return [];
    }
    if (qLower.startsWith('insert into session_identity_profiles')) {
      const [userId, scope, scopeKey, content, contentHash, source, updatedAt, sourceFile] = params as [
        string, Row['scope'], string, string | null, string, Row['source'], number, string | null | undefined,
      ];
      const rowKey = key(String(userId), String(scope), String(scopeKey));
      const existing = rows.get(rowKey);
      const next: Row = {
        user_id: String(userId),
        scope,
        scope_key: String(scopeKey),
        content: content === null ? null : String(content),
        content_hash: String(contentHash),
        source: source === 'web' ? 'web' : 'mcp',
        source_file: sourceFile === null || sourceFile === undefined ? null : String(sourceFile),
        revision: existing ? existing.revision + 1 : 1,
        updated_at: Number(updatedAt),
        deleted_at: q.includes('VALUES ($1, $2, $3, NULL') ? Number(updatedAt) : null,
      };
      rows.set(rowKey, next);
      return [next as T];
    }
    if (qLower.startsWith('update session_identity_profiles set content = null')) {
      const [userId, scope, scopeKey, deletedAt, source] = params as [string, Row['scope'], string, number, Row['source']];
      const rowKey = key(String(userId), String(scope), String(scopeKey));
      const existing = rows.get(rowKey);
      if (!existing || existing.deleted_at !== null) return [];
      const next: Row = {
        ...existing,
        content: null,
        content_hash: '',
        deleted_at: Number(deletedAt),
        revision: existing.revision + 1,
        updated_at: Number(deletedAt),
        source: source === 'web' ? 'web' : 'mcp',
        source_file: null,
      };
      rows.set(rowKey, next);
      return [next as T];
    }
    if (qLower.includes('from session_identity_profiles')) {
      if (params.length >= 3) {
        const row = rows.get(key(String(params[0]), String(params[1]), String(params[2])));
        if (!row) return [];
        if (qLower.includes('deleted_at is null') && row.deleted_at !== null) return [];
        return [row as T];
      }
      return [...rows.values()].filter((row) => (
        row.user_id === params[0] && (!qLower.includes('deleted_at is null') || row.deleted_at === null)
      )) as T[];
    }
    if (qLower.startsWith('delete from session_identity_history where user_id = $1 and scope = $2 and scope_key = $3 and content_hash = $4 and is_deleted = $5')) {
      const [u, s, k, h, d] = params;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && entry.content_hash === h && entry.is_deleted === Boolean(d)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (qLower.startsWith('insert into session_identity_history')) {
      const [user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at] = params;
      const entry: HistoryRow = {
        id: nextHistoryId++,
        user_id: String(user_id),
        scope: scope as HistoryRow['scope'],
        scope_key: String(scope_key),
        content: String(content),
        content_hash: String(content_hash),
        revision: Number(revision),
        source: source === 'web' ? 'web' : 'mcp',
        action: String(action),
        change_summary: change_summary === null ? null : String(change_summary),
        is_deleted: Boolean(is_deleted),
        created_at: Number(created_at),
      };
      history.push(entry);
      return [{ id: entry.id } as T];
    }
    if (qLower.startsWith('delete from session_identity_history where user_id = $1 and scope = $2 and scope_key = $3 and id <> $4')) {
      const [u, s, k, pinnedId, limit] = params;
      const scoped = history.filter((e) => e.user_id === u && e.scope === s && e.scope_key === k).sort((a, b) => b.id - a.id);
      const keep = new Set<number>([Number(pinnedId), ...scoped.slice(0, Number(limit)).map((e) => e.id)]);
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && !keep.has(entry.id)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (qLower.startsWith('delete from session_identity_history where user_id = $1 and scope = $2 and scope_key = $3 and id not in')) {
      const [u, s, k, limit] = params;
      const scoped = history.filter((e) => e.user_id === u && e.scope === s && e.scope_key === k).sort((a, b) => b.id - a.id);
      const keep = new Set(scoped.slice(0, Number(limit)).map((e) => e.id));
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && !keep.has(entry.id)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (qLower.includes('from session_identity_history')) {
      if (qLower.includes('where id = $1')) {
        const hit = history.find((e) => e.id === Number(params[0]) && e.user_id === params[1] && e.scope === params[2] && e.scope_key === params[3]);
        return hit ? [hit as T] : [];
      }
      const list = history
        .filter((e) => e.user_id === params[0] && e.scope === params[1] && e.scope_key === params[2])
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(params[3] ?? 15));
      return list as T[];
    }
    if (qLower.startsWith('insert into session_identity_metadata')) {
      metadata.set(key(String(params[0]), String(params[1]), String(params[2])), { content_hash: params[3] });
      return [];
    }
    if (qLower.startsWith('delete from session_identity_metadata')) {
      metadata.delete(key(String(params[0]), String(params[1]), String(params[2])));
      return [];
    }
    return [];
  };

  const self: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []) => runQuery<T>(sql, params),
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const list = await runQuery<T>(sql, params);
      return list[0] ?? null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase();
      if (normalized.includes('delete from session_identity_profiles')) {
        const rowKey = key(params[0] as string, params[1] as string, params[2] as string);
        const existing = rows.get(rowKey);
        const expected = params[3] as number | null;
        if (!existing || (expected !== null && expected !== existing.revision)) return { changes: 0 };
        rows.delete(rowKey);
        return { changes: 1 };
      }
      await runQuery(sql, params);
      return { changes: 0 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => {
      const prev = lockQueue;
      let release!: () => void;
      lockQueue = new Promise<void>((resolve) => { release = resolve; });
      await prev;
      try {
        return await fn(self);
      } finally {
        release();
      }
    },
  } as unknown as Database;

  return self;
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

class MockDaemonWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) {
        callback(err);
        return;
      }
      throw err;
    }
    this.sent.push(typeof data === 'string' ? data : data.toString());
    callback?.();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.flatMap((raw) => {
      try {
        return [JSON.parse(raw) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  }
  userPushes(): Array<Record<string, unknown>> {
    return this.parsedSent().filter(
      (msg) => msg.type === SESSION_IDENTITY_WS.PUSH && msg.scope === 'user',
    );
  }
}

async function flushAsync() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => process.nextTick(resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function connectDaemon(serverId: string, db: Database, extraAuth: Record<string, unknown> = {}): Promise<MockDaemonWs> {
  const bridge = WsBridge.get(serverId);
  const daemon = new MockDaemonWs();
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePayload(content: string, revision = 1, updatedAt = 100): EffectiveUserIdentityPayload {
  return {
    content,
    contentHash: createHash('sha256').update(content).digest('hex'),
    revision,
    updatedAt,
  };
}

describe('enterprise user identity plugin socket', () => {
  let db: Database;
  let app: ReturnType<typeof buildApp>;
  const bearer = (userId = 'user-1') => `Bearer ${signJwt({ sub: userId, role: 'member' }, JWT_KEY, 3600)}`;

  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    db = makeMemDb({ 'srv-other-user': 'user-2' });
    app = buildApp(makeEnv(db));
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.getAll().clear();
    vi.restoreAllMocks();
  });

  it('preserves exact open-source behavior when no enterprise plugin is loaded', async () => {
    const srv1 = await connectDaemon('srv-1', db);
    const srv2 = await connectDaemon('srv-2', db);

    expect(srv1.userPushes()).toEqual([]);

    const putRes = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Personal OSS role' }),
    });
    expect(putRes.status).toBe(200);
    await flushAsync();

    expect(srv1.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Personal OSS role',
    });
    expect(srv2.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Personal OSS role',
    });

    const srv1CountBeforeReport = srv1.userPushes().length;
    const srv2CountBeforeReport = srv2.userPushes().length;
    srv1.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'Personal OSS role\nUpdated via MCP',
    })));
    await flushAsync();

    expect(srv1.userPushes()).toHaveLength(srv1CountBeforeReport);
    expect(srv2.userPushes()).toHaveLength(srv2CountBeforeReport + 1);
    expect(srv2.userPushes().at(-1)).toMatchObject({
      scope: 'user',
      content: 'Personal OSS role\nUpdated via MCP',
    });

    const delRes = await app.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(delRes.status).toBe(200);
    await flushAsync();

    expect(srv1.userPushes().at(-1)).toMatchObject({ scope: 'user', deleted: true });
    expect(srv2.userPushes().at(-1)).toMatchObject({ scope: 'user', deleted: true });

    const srv3 = await connectDaemon('srv-3', db);
    expect(srv3.userPushes()).toEqual([
      expect.objectContaining({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        deleted: true,
        revision: 3,
        updatedAt: expect.any(Number),
      }),
    ]);
  });

  it('pushes composed identity on connect even with empty personal profile, sends deleted on null, and fails soft if hook throws', async () => {
    let orgIdentity: string | null = 'Org Policy Block';
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        if (!orgIdentity && !personal) return null;
        const combined = [orgIdentity, personal?.content].filter(Boolean).join('\n\n');
        return makePayload(combined, (personal?.revision ?? 0) + 10, Math.max(personal?.updatedAt ?? 0, 500));
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srv1 = await connectDaemon('srv-1', db);
    expect(srv1.userPushes()).toEqual([
      expect.objectContaining({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'Org Policy Block',
      }),
    ]);

    orgIdentity = null;
    const srv2 = await connectDaemon('srv-2', db);
    expect(srv2.userPushes()).toEqual([
      expect.objectContaining({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        deleted: true,
      }),
    ]);

    const throwingPlugin: EnterpriseServerPlugin = {
      id: 'test-throwing-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async () => {
        throw new Error('simulated org store outage');
      },
    };
    __setLoadedEnterpriseServerPluginForTests(throwingPlugin);

    const srv3 = await connectDaemon('srv-3', db);
    expect(srv3.userPushes()).toEqual([]);
    expect(srv3.closed).toBe(false);

    // Confirm srv3 completed WebSocket authentication and remains an active online daemon
    __setLoadedEnterpriseServerPluginForTests(plugin);
    orgIdentity = 'Recovered Org Policy';
    await buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1');
    await flushAsync();
    expect(srv3.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Recovered Org Policy',
    });
  });

  it('keeps HTTP GET purely personal while HTTP PUT/DELETE push composed effective identity (and preserves org on DELETE)', async () => {
    const orgPrefix = '[ORG]\nStrict compliance rules';
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        const parts = [orgPrefix, personal?.content].filter(Boolean);
        return makePayload(parts.join('\n\n'), (personal?.revision ?? 0) + 100, personal?.updatedAt ?? 777);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srv1 = await connectDaemon('srv-1', db);
    const putRes = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Personal preferences' }),
    });
    expect(putRes.status).toBe(200);
    await flushAsync();

    // HTTP GET must return ONLY the user's personal row, never org text
    const getRes = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json() as { profile: { content: string } | null };
    expect(getJson.profile?.content).toBe('Personal preferences');
    expect(getJson.profile?.content).not.toContain('[ORG]');

    // Online daemon receives the composed identity
    expect(srv1.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: `${orgPrefix}\n\nPersonal preferences`,
    });

    // Deleting personal identity leaves org identity active on daemons instead of deleted: true
    const delRes = await app.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(delRes.status).toBe(200);
    await flushAsync();

    const getAfterDel = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getAfterDel.json()).toMatchObject({ profile: null });

    const lastPush = srv1.userPushes().at(-1);
    expect(lastPush).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: orgPrefix,
    });
    expect(lastPush?.deleted).toBeUndefined();
  });

  it('normalizes MCP USER_REPORT writes, preserves org on MCP delete, and re-pushes composed identity to sender when effective differs', async () => {
    const orgBlock = '=== ORG IDENTITY ===\nEnterprise Policy';
    const normalizeSpy = vi.fn(async (_db: Database, _userId: string, raw: string) => {
      return raw.replace(orgBlock, '').trim();
    });
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      normalizeReportedUserIdentity: normalizeSpy,
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        const parts = [orgBlock, personal?.content].filter(Boolean);
        return makePayload(parts.join('\n\n'), (personal?.revision ?? 0) + 1, personal?.updatedAt ?? 200);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const sender = await connectDaemon('srv-1', db);
    const sibling = await connectDaemon('srv-2', db);
    const otherUser = await connectDaemon('srv-other-user', db);

    const senderBefore = sender.userPushes().length;
    const siblingBefore = sibling.userPushes().length;

    // 1. Daemon MCP writes content (or edited raw text with org block + personal part)
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: `${orgBlock}\n\nMy MCP personal note`,
    })));
    await flushAsync();

    expect(normalizeSpy).toHaveBeenCalledTimes(1);
    // Personal DB row stored WITHOUT orgBlock
    const getPersonal = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    const personalJson = await getPersonal.json() as { profile: { content: string } | null };
    expect(personalJson.profile?.content).toBe('My MCP personal note');
    // Since normalized + composed effective matches raw msg.content & hash, sender is excluded while sibling receives push
    expect(sender.userPushes()).toHaveLength(senderBefore);
    expect(sibling.userPushes()).toHaveLength(siblingBefore + 1);
    expect(sibling.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: `${orgBlock}\n\nMy MCP personal note`,
    });

    // When agent writes only personal note ("My pure MCP note"), composed effective differs from raw msg.content,
    // so the server converges sender too!
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'My pure MCP note',
    })));
    await flushAsync();

    expect(sender.userPushes().length).toBeGreaterThan(senderBefore);
    expect(sender.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: `${orgBlock}\n\nMy pure MCP note`,
    });
    expect(sibling.userPushes().length).toBeGreaterThan(siblingBefore);
    expect(sibling.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: `${orgBlock}\n\nMy pure MCP note`,
    });

    // 2. Daemon MCP reports personal text stripped to empty -> rejected (fail-closed), personal row preserved
    const senderBeforeStripEmpty = sender.userPushes().length;
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: `${orgBlock}   `,
    })));
    await flushAsync();

    const getAfterStripEmpty = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getAfterStripEmpty.json()).toMatchObject({
      profile: {
        scope: 'user',
        content: 'My pure MCP note',
      },
    });
    expect(sender.userPushes().length).toBe(senderBeforeStripEmpty);

    // 3. Re-seed personal row, then test MCP deleted: true -> deletes personal row and re-pushes orgBlock to ALL including sender!
    const tempPutRes = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Temp personal' }),
    });
    const tempPutJson = await tempPutRes.json() as { profile: { contentHash: string } };
    await flushAsync();

    const senderBeforeDelete = sender.userPushes().length;
    const siblingBeforeDelete = sibling.userPushes().length;
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      deleted: true,
      baseContentHash: tempPutJson.profile.contentHash,
      clearReason: 'Clear temporary personal note after review',
      previousContentReview: 'Temp personal',
    })));
    await flushAsync();

    const getAfterMcpDelete = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getAfterMcpDelete.json()).toMatchObject({ profile: null });
    expect(sender.userPushes().length).toBe(senderBeforeDelete + 1);
    expect(sender.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: orgBlock,
    });
    expect(sibling.userPushes().length).toBe(siblingBeforeDelete + 1);
    expect(sibling.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: orgBlock,
    });

    // Other user's daemon never received user-1's pushes
    expect(otherUser.userPushes().some((p) => String(p.content ?? '').includes('My pure MCP note'))).toBe(false);
    expect(otherUser.userPushes().some((p) => String(p.content ?? '').includes('Temp personal'))).toBe(false);
  });

  it('broadcasts live effective identity updates via buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons only to target user daemons', async () => {
    let deptRule: string | null = 'Dept v1';
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, userId, personal) => {
        if (userId !== 'user-1') return personal;
        if (!deptRule && !personal) return null;
        return makePayload([deptRule, personal?.content].filter(Boolean).join('\n\n'), 10, 999);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const u1a = await connectDaemon('srv-1', db);
    const u1b = await connectDaemon('srv-2', db);
    const u2 = await connectDaemon('srv-other-user', db);
    const u2Before = u2.userPushes().length;

    const hostDeps = buildEnterpriseHostDeps();
    deptRule = 'Dept v2';
    await hostDeps.pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1');
    await flushAsync();

    expect(u1a.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'Dept v2' });
    expect(u1b.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'Dept v2' });
    expect(u2.userPushes()).toHaveLength(u2Before);

    deptRule = null;
    await hostDeps.pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1');
    await flushAsync();

    expect(u1a.userPushes().at(-1)).toMatchObject({ scope: 'user', deleted: true });
    expect(u1b.userPushes().at(-1)).toMatchObject({ scope: 'user', deleted: true });
    expect(u2.userPushes()).toHaveLength(u2Before);
  });

  it('discards stale delayed PUT compose when a newer DELETE completes first', async () => {
    const deferredPut = createDeferred<EffectiveUserIdentityPayload | null>();
    let composeCalls = 0;
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        composeCalls += 1;
        // Call 1 (after connect or explicit PUT) defers; Call 2 (DELETE) returns null immediately.
        if (composeCalls === 2) {
          return deferredPut.promise;
        }
        return personal ? makePayload(personal.content, personal.revision, personal.updatedAt) : null;
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srv1 = await connectDaemon('srv-1', db);
    const baselineCount = srv1.userPushes().length;

    // Older PUT compose stalls on deferredPut
    const oldPutPromise = WsBridge.pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1', {
      preloadedPersonal: makePayload('old-put', 1, 100),
    });
    await flushAsync();

    // Newer DELETE completes immediately -> pushes deleted: true
    await WsBridge.pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1', {
      preloadedPersonal: null,
    });
    await flushAsync();

    expect(srv1.userPushes().slice(baselineCount)).toEqual([
      expect.objectContaining({ scope: 'user', deleted: true }),
    ]);

    // Resolving the delayed old PUT must NOT emit "old-put" after "deleted"
    deferredPut.resolve(makePayload('old-put', 1, 100));
    await oldPutPromise;
    await flushAsync();

    expect(srv1.userPushes().slice(baselineCount)).toEqual([
      expect.objectContaining({ scope: 'user', deleted: true }),
    ]);
  });

  it('prevents slow MCP normalize from writing or pushing over a subsequent clear', async () => {
    const deferredNormalize = createDeferred<string>();
    const normalizeStarted = createDeferred<void>();
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      normalizeReportedUserIdentity: async () => {
        normalizeStarted.resolve();
        return deferredNormalize.promise;
      },
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        return personal ? makePayload(`ORG\n${personal.content}`, personal.revision, personal.updatedAt) : makePayload('ORG', 1, 10);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srv1 = await connectDaemon('srv-1', db);
    const baseline = srv1.userPushes().length;

    // 1. Slow MCP write enters normalizeReportedUserIdentity and stalls
    srv1.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'Stale MCP write',
    })));
    await normalizeStarted.promise;

    // 2. Subsequent MCP clear completes while normalize is still pending
    srv1.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      deleted: true,
    })));
    await flushAsync();
    const afterClearCount = srv1.userPushes().length;
    expect(afterClearCount).toBe(baseline + 1);
    expect(srv1.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'ORG' });

    // 3. Stale normalize finally resolves -> DB remains cleared and no stale push is sent
    deferredNormalize.resolve('Stale MCP write');
    await flushAsync();

    const getRes = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getRes.json()).toMatchObject({ profile: null });
    expect(srv1.userPushes()).toHaveLength(afterClearCount);
  });

  it('does not block daemon auth or follow-up frames on a hanging compose hook, and drops stale connect compose after newer broadcast or reconnect', async () => {
    // 1. Never-settling compose hook must not stall auth or subsequent heartbeat frames
    const hangingPlugin: EnterpriseServerPlugin = {
      id: 'test-hanging-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: () => new Promise(() => {}),
    };
    __setLoadedEnterpriseServerPluginForTests(hangingPlugin);

    const bridgeHang = WsBridge.get('srv-hang');
    const daemonHang = new MockDaemonWs();
    bridgeHang.handleDaemonConnection(daemonHang as never, db, {} as never);
    daemonHang.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: 'srv-hang',
      token: DAEMON_TOKEN,
    })));
    // Send normal follow-up frame immediately behind auth (waits on authPromise)
    daemonHang.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      ts: 12345,
    })));
    await flushAsync();

    expect(daemonHang.parsedSent().some((m) => m.type === 'heartbeat_ack')).toBe(true);
    expect(daemonHang.userPushes()).toEqual([]);

    // 2. Slow connect compose superseded by newer host broadcast must discard stale connect result
    const deferredConnect = createDeferred<EffectiveUserIdentityPayload | null>();
    const connectStarted = createDeferred<void>();
    let callNum = 0;
    const racePlugin: EnterpriseServerPlugin = {
      id: 'test-race-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async () => {
        callNum += 1;
        if (callNum === 1) {
          connectStarted.resolve();
          return deferredConnect.promise;
        }
        return makePayload('NEW BROADCAST', 2, 200);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(racePlugin);

    const srv1 = await connectDaemon('srv-1', db);
    await connectStarted.promise;

    await buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1');
    await flushAsync();
    expect(srv1.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'NEW BROADCAST' }),
    ]);

    deferredConnect.resolve(makePayload('OLD CONNECT', 1, 100));
    await flushAsync();
    expect(srv1.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'NEW BROADCAST' }),
    ]);

    // 3. Reconnect generation replacement drops old connection's late compose result
    callNum = 0;
    const oldConnect = createDeferred<EffectiveUserIdentityPayload | null>();
    const oldStarted = createDeferred<void>();
    const reconnectPlugin: EnterpriseServerPlugin = {
      id: 'test-reconnect-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async () => {
        callNum += 1;
        if (callNum === 1) {
          oldStarted.resolve();
          return oldConnect.promise;
        }
        return makePayload('FRESH SOCKET', 3, 300);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(reconnectPlugin);

    const ws1 = await connectDaemon('srv-reconn', db);
    await oldStarted.promise;
    const ws2 = await connectDaemon('srv-reconn', db);
    expect(ws2.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'FRESH SOCKET' }),
    ]);

    oldConnect.resolve(makePayload('STALE SOCKET', 1, 100));
    await flushAsync();
    expect(ws1.userPushes()).toEqual([]);
    expect(ws2.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'FRESH SOCKET' }),
    ]);
  });

  it('delivers plugin effective user identity and delete frames only to same-account FULL daemons, never CONTROLLED nodes', async () => {
    const controlledDb = makeMemDb(
      { 'srv-other': 'user-2' },
      new Set(['srv-ctrl']),
    );
    const controlledApp = buildApp(makeEnv(controlledDb));

    let orgContent: string | null = 'Org Scope Policy';
    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, userId, personal) => {
        if (userId !== 'user-1') return personal;
        if (!orgContent && !personal) return null;
        return makePayload([orgContent, personal?.content].filter(Boolean).join('\n\n'), 1, 100);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const full = await connectDaemon('srv-full', controlledDb);
    const ctrl = await connectDaemon('srv-ctrl', controlledDb, {
      [CONTROLLED_NODE_ABI_PROFILE_FIELD]: CONTROLLED_NODE_ABI_MODERN,
    });
    const other = await connectDaemon('srv-other', controlledDb);

    expect(full.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'Org Scope Policy' }),
    ]);
    expect(ctrl.userPushes()).toEqual([]);
    expect(other.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', deleted: true }),
    ]);
    const otherAfterConnect = other.userPushes().length;

    // Host broadcast with content
    orgContent = 'Org Scope Policy v2';
    await buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons(controlledDb, 'user-1');
    await flushAsync();
    expect(full.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'Org Scope Policy v2' });
    expect(ctrl.userPushes()).toEqual([]);
    expect(other.userPushes()).toHaveLength(otherAfterConnect);

    // HTTP PUT + DELETE push only to FULL
    const putRes = await controlledApp.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer('user-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Personal' }),
    });
    expect(putRes.status).toBe(200);
    await flushAsync();
    expect(full.userPushes().at(-1)).toMatchObject({ scope: 'user', content: 'Org Scope Policy v2\n\nPersonal' });
    expect(ctrl.userPushes()).toEqual([]);
    expect(other.userPushes()).toHaveLength(otherAfterConnect);

    // Host broadcast with deleted: true (orgContent = null and no personal profile)
    await controlledApp.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer('user-1') },
    });
    await flushAsync();
    orgContent = null;
    await buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons(controlledDb, 'user-1');
    await flushAsync();
    expect(full.userPushes().at(-1)).toMatchObject({ scope: 'user', deleted: true });
    expect(ctrl.userPushes()).toEqual([]);
    expect(other.userPushes()).toHaveLength(otherAfterConnect);
  });

  it('does not let a no-op DELETE (not_found) or subsequent failed write invalidate an in-flight committed DELETE compose', async () => {
    const deferredDelete1 = createDeferred<EffectiveUserIdentityPayload | null>();
    const deleteComposeStarted = createDeferred<void>();
    let deferNextCompose = false;

    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        if (deferNextCompose) {
          deferNextCompose = false;
          deleteComposeStarted.resolve();
          return deferredDelete1.promise;
        }
        return makePayload(['ORG ONLY', personal?.content].filter(Boolean).join('\n\n'), 1, 100);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srv1 = await connectDaemon('srv-1', db);
    const seedPut = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Personal to delete' }),
    });
    expect(seedPut.status).toBe(200);
    await flushAsync();
    const countBeforeDelete = srv1.userPushes().length;

    // 1. Real DELETE commits and enters deferred compose
    deferNextCompose = true;
    const del1 = await app.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ deleted: true });
    await deleteComposeStarted.promise;

    // 2. Second identical DELETE sees not_found -> must NOT invalidate first DELETE's pending compose
    const del2 = await app.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(del2.status).toBe(200);
    expect(await del2.json()).toEqual({ deleted: false });

    // 3. Releasing first DELETE's compose still pushes ORG ONLY to online daemons
    deferredDelete1.resolve(makePayload('ORG ONLY', 2, 200));
    await flushAsync();
    expect(srv1.userPushes().slice(countBeforeDelete)).toEqual([
      expect.objectContaining({ scope: 'user', content: 'ORG ONLY' }),
    ]);

    // Case B: Subsequent failed write (revision_conflict / rejected normalize) also leaves pending committed compose intact
    const deferredPut1 = createDeferred<EffectiveUserIdentityPayload | null>();
    const put1Started = createDeferred<void>();
    let failDbWrites = false;
    const baseDb = db;
    const failableDb = {
      ...baseDb,
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (failDbWrites && sql.toLowerCase().includes('insert into session_identity_profiles')) {
          return null as T | null; // Triggers 'revision_conflict' in upsertSessionIdentityProfile
        }
        return baseDb.queryOne<T>(sql, params);
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) =>
        baseDb.transaction(async () => fn(failableDb as unknown as Database)),
    } as unknown as Database;
    const failableApp = buildApp(makeEnv(failableDb));

    let normalizeShouldReject = false;
    const plugin2: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin-2',
      apiVersion: 1,
      registerRoutes: () => {},
      normalizeReportedUserIdentity: async (_db, _userId, raw) => {
        if (normalizeShouldReject) throw new Error('normalize failed');
        return raw;
      },
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        if (deferNextCompose) {
          deferNextCompose = false;
          put1Started.resolve();
          return deferredPut1.promise;
        }
        return personal ? makePayload(`ORG\n${personal.content}`, personal.revision, personal.updatedAt) : null;
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin2);

    const srv2 = await connectDaemon('srv-2', failableDb);
    const beforePut1 = srv2.userPushes().length;

    deferNextCompose = true;
    const putOk = await failableApp.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Committed V1' }),
    });
    expect(putOk.status).toBe(200);
    await put1Started.promise;

    // Subsequent HTTP PUT fails ('revision_conflict' -> 500) and MCP normalize rejects
    failDbWrites = true;
    const putFail = await failableApp.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Failed V2' }),
    });
    expect(putFail.status).toBe(500);

    normalizeShouldReject = true;
    srv2.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'Failed normalize',
    })));
    await flushAsync();

    // Releasing Committed V1 compose must still deliver ORG\nCommitted V1
    deferredPut1.resolve(makePayload('ORG\nCommitted V1', 10, 500));
    await flushAsync();
    expect(srv2.userPushes().slice(beforePut1)).toEqual([
      expect.objectContaining({ scope: 'user', content: 'ORG\nCommitted V1' }),
    ]);
  });

  it('does not prematurely drop connect compose when a no-op DELETE or failing broadcast runs concurrently', async () => {
    const deferredConnect = createDeferred<EffectiveUserIdentityPayload | null>();
    const connectStarted = createDeferred<void>();
    let callCount = 0;

    const plugin: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      composeEffectiveUserIdentity: async () => {
        callCount += 1;
        if (callCount === 1) {
          connectStarted.resolve();
          return deferredConnect.promise;
        }
        throw new Error('transient broadcast failure');
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    const srvConn = await connectDaemon('srv-conn', db);
    await connectStarted.promise;

    // While connect compose is awaiting:
    // 1) HTTP DELETE on empty row returns not_found
    const noopDel = await app.request('/api/session-identities?scope=user', {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(noopDel.status).toBe(200);
    expect(await noopDel.json()).toEqual({ deleted: false });

    // 2) Host broadcast throws in compose (does NOT deliver anything to srvConn)
    await expect(buildEnterpriseHostDeps().pushEffectiveUserIdentityToOnlineDaemons(db, 'user-1')).rejects.toThrow('transient broadcast failure');

    // 3) Connect compose resolves -> srvConn STILL receives the valid connect push!
    deferredConnect.resolve(makePayload('CONNECT ORG', 1, 100));
    await flushAsync();
    expect(srvConn.userPushes()).toEqual([
      expect.objectContaining({ scope: 'user', content: 'CONNECT ORG' }),
    ]);
  });

  it('delivers first valid MCP USER_REPORT even when a later report is rejected during normalize or while DAO is pending', async () => {
    // Case A: First report stalls in normalizeReportedUserIdentity; second report's normalize rejects.
    const deferredNorm1 = createDeferred<string>();
    const norm1Started = createDeferred<void>();
    let normCall = 0;
    const pluginNorm: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin',
      apiVersion: 1,
      registerRoutes: () => {},
      normalizeReportedUserIdentity: async (_db, _userId, raw) => {
        normCall += 1;
        if (normCall === 1) {
          norm1Started.resolve();
          return deferredNorm1.promise;
        }
        if (raw === 'REJECT_ME') {
          throw new Error('rejected second normalize');
        }
        return raw;
      },
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        return personal ? makePayload(`ORG\n${personal.content}`, personal.revision, personal.updatedAt) : null;
      },
    };
    __setLoadedEnterpriseServerPluginForTests(pluginNorm);

    const srvA = await connectDaemon('srv-a', db);
    const beforeA = srvA.userPushes().length;

    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'RAW_FIRST',
    })));
    await norm1Started.promise;

    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'REJECT_ME',
    })));
    await flushAsync();

    deferredNorm1.resolve('Valid After Reject Norm');
    await flushAsync();

    const getA = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getA.json()).toMatchObject({ profile: { content: 'Valid After Reject Norm' } });
    expect(srvA.userPushes().slice(beforeA)).toEqual([
      expect.objectContaining({ scope: 'user', content: 'ORG\nValid After Reject Norm' }),
    ]);

    // Case B: First valid report holds DAO write (upsertSessionIdentityProfile) while second report rejects in normalize.
    const baseDb = db;
    const deferredDao = createDeferred<void>();
    const daoStarted = createDeferred<void>();
    let delayNextUpsert = false;
    const slowDaoDb = {
      ...baseDb,
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (delayNextUpsert && sql.toLowerCase().includes('insert into session_identity_profiles')) {
          delayNextUpsert = false;
          daoStarted.resolve();
          await deferredDao.promise;
        }
        return baseDb.queryOne<T>(sql, params);
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) =>
        baseDb.transaction(async () => fn(slowDaoDb as unknown as Database)),
    } as unknown as Database;
    const slowDaoApp = buildApp(makeEnv(slowDaoDb));

    const pluginDao: EnterpriseServerPlugin = {
      id: 'test-enterprise-plugin-dao',
      apiVersion: 1,
      registerRoutes: () => {},
      normalizeReportedUserIdentity: async (_db, _userId, raw) => {
        if (raw === 'REJECT_SECOND') throw new Error('rejected while dao pending');
        return raw;
      },
      composeEffectiveUserIdentity: async (_db, _userId, personal) => {
        return personal ? makePayload(`ORG\n${personal.content}`, personal.revision, personal.updatedAt) : makePayload('ORG', 1, 100);
      },
    };
    __setLoadedEnterpriseServerPluginForTests(pluginDao);

    const srvB = await connectDaemon('srv-b', slowDaoDb);
    const beforeB = srvB.userPushes().length;

    delayNextUpsert = true;
    srvB.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'Valid After Reject Norm\nFirst Valid Slow DAO',
    })));
    await daoStarted.promise;

    srvB.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'REJECT_SECOND',
    })));
    await flushAsync();

    deferredDao.resolve();
    await flushAsync();

    const getB = await slowDaoApp.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getB.json()).toMatchObject({ profile: { content: 'Valid After Reject Norm\nFirst Valid Slow DAO' } });
    expect(srvB.userPushes().slice(beforeB)).toEqual([
      expect.objectContaining({ scope: 'user', content: 'ORG\nValid After Reject Norm\nFirst Valid Slow DAO' }),
    ]);

    // Case C: Slow DAO delete (msg.deleted: true) interleaved with rejected normalize still delivers org-only push.
    const deferredDeleteDao = createDeferred<void>();
    const deleteDaoStarted = createDeferred<void>();
    let delayNextDelete = false;
    const slowDeleteDb = {
      ...slowDaoDb,
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (delayNextDelete && sql.replace(/\s+/g, ' ').toLowerCase().includes('update session_identity_profiles set content = null')) {
          delayNextDelete = false;
          deleteDaoStarted.resolve();
          await deferredDeleteDao.promise;
        }
        return slowDaoDb.queryOne<T>(sql, params);
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) =>
        slowDaoDb.transaction(async () => fn(slowDeleteDb as unknown as Database)),
    } as unknown as Database;

    const getBeforeC = await slowDaoApp.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    const beforeCJson = await getBeforeC.json() as { profile: { content: string; contentHash: string } };

    const srvC = await connectDaemon('srv-c', slowDeleteDb);
    const beforeC = srvC.userPushes().length;

    delayNextDelete = true;
    srvC.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      deleted: true,
      baseContentHash: beforeCJson.profile.contentHash,
      clearReason: 'Clear slow DAO test profile',
      previousContentReview: beforeCJson.profile.content,
    })));
    await deleteDaoStarted.promise;

    srvC.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: 'REJECT_SECOND',
    })));
    await flushAsync();

    deferredDeleteDao.resolve();
    await flushAsync();

    expect(srvC.userPushes().slice(beforeC)).toEqual([
      expect.objectContaining({ scope: 'user', content: 'ORG' }),
    ]);
  });

  it('still broadcasts deleted to sibling daemons on no-plugin MCP clear even when server DB has no personal row', async () => {
    __setLoadedEnterpriseServerPluginForTests(null);

    const sender = await connectDaemon('srv-sender', db);
    const sibling = await connectDaemon('srv-sibling', db);
    expect(sender.userPushes()).toEqual([]);
    expect(sibling.userPushes()).toEqual([]);

    // Server DB has no personal row (changes: 0 / not_found), while sender cleared its local cache
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      deleted: true,
    })));
    await flushAsync();

    expect(sender.userPushes()).toEqual([]);
    expect(sibling.userPushes()).toEqual([
      {
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        deleted: true,
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it('commits and pushes the second valid MCP write when it arrives while the first is paused in DAO (both no-plugin and plugin)', async () => {
    for (const withPlugin of [false, true]) {
      WsBridge.getAll().clear();
      const baseDb = makeMemDb();
      const deferredFirstDao = createDeferred<void>();
      const firstDaoStarted = createDeferred<void>();
      const inserts: string[] = [];
      let pauseFirst = true;
      const slowFirstDb = {
        ...baseDb,
        queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
          if (sql.toLowerCase().includes('insert into session_identity_profiles')) {
            inserts.push(String(params[3]));
            if (pauseFirst) {
              pauseFirst = false;
              firstDaoStarted.resolve();
              await deferredFirstDao.promise;
            }
          }
          return baseDb.queryOne<T>(sql, params);
        },
        transaction: async <T>(fn: (tx: Database) => Promise<T>) =>
          baseDb.transaction(async () => fn(slowFirstDb as unknown as Database)),
      } as unknown as Database;
      const testApp = buildApp(makeEnv(slowFirstDb));

      if (withPlugin) {
        __setLoadedEnterpriseServerPluginForTests({
          id: 'test-enterprise-plugin',
          apiVersion: 1,
          registerRoutes: () => {},
          normalizeReportedUserIdentity: async (_db, _userId, raw) => raw,
          composeEffectiveUserIdentity: async (_db, _userId, personal) =>
            personal ? makePayload(`ORG\n${personal.content}`, personal.revision, personal.updatedAt) : null,
        });
      } else {
        __setLoadedEnterpriseServerPluginForTests(null);
      }

      const sender = await connectDaemon('srv-sender', slowFirstDb);
      const sibling = await connectDaemon('srv-sibling', slowFirstDb);
      const siblingBefore = sibling.userPushes().length;

      sender.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'first',
      })));
      await firstDaoStarted.promise;

      sender.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'first\nsecond',
      })));
      await flushAsync();

      deferredFirstDao.resolve();
      await flushAsync();

      expect(inserts).toEqual(['first', 'first\nsecond']);
      const getRes = await testApp.request('/api/session-identities?scope=user', {
        headers: { Authorization: bearer() },
      });
      expect(await getRes.json()).toMatchObject({ profile: { content: 'first\nsecond' } });
      expect(sibling.userPushes().length).toBeGreaterThan(siblingBefore);
      expect(sibling.userPushes().at(-1)).toMatchObject({
        scope: 'user',
        content: withPlugin ? 'ORG\nfirst\nsecond' : 'first\nsecond',
      });
    }
  });
});
