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
}

function makeMemDb(serverOwners: Record<string, string> = {}): Database {
  const rows = new Map<string, Row>();
  const key = (userId: string, scope: string, scopeKey: string) => `${userId}\0${scope}\0${scopeKey}`;
  return {
    query: async <T = unknown>(sql: string, params: unknown[] = []) => {
      if (!sql.toLowerCase().includes('from session_identity_profiles')) return [] as T[];
      return [...rows.values()].filter((row) => row.user_id === params[0]) as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as never;
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('from servers where id')) {
        const serverId = String(params[0] ?? '');
        return {
          token_hash: DAEMON_TOKEN_HASH,
          owner_status: 'active',
          actor_status: 'active',
          user_id: serverOwners[serverId] ?? 'user-1',
          node_role: null,
          revoked_at: null,
          os: null,
        } as T;
      }
      if (normalized.includes('insert into session_identity_profiles')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt, expected] = params as [
          string, Row['scope'], string, string, string, Row['source'], number, number | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = rows.get(rowKey);
        if ((!existing && expected !== null && expected !== 0)
          || (existing && expected !== null && existing.revision !== expected)) return null;
        const next: Row = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content,
          content_hash: contentHash,
          source,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
        };
        rows.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('from session_identity_profiles')) {
        return (rows.get(key(params[0] as string, params[1] as string, params[2] as string)) ?? null) as T | null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase();
      if (!normalized.includes('delete from session_identity_profiles')) return { changes: 0 };
      const rowKey = key(params[0] as string, params[1] as string, params[2] as string);
      const existing = rows.get(rowKey);
      const expected = params[3] as number | null;
      if (!existing || (expected !== null && expected !== existing.revision)) return { changes: 0 };
      rows.delete(rowKey);
      return { changes: 1 };
    },
    exec: async () => undefined,
    close: async () => undefined,
  } as unknown as Database;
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

async function connectDaemon(serverId: string, db: Database): Promise<MockDaemonWs> {
  const bridge = WsBridge.get(serverId);
  const daemon = new MockDaemonWs();
  bridge.handleDaemonConnection(daemon as never, db, {} as never);
  daemon.emit('message', Buffer.from(JSON.stringify({
    type: 'auth',
    serverId,
    token: DAEMON_TOKEN,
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
      content: 'Updated via MCP',
    })));
    await flushAsync();

    expect(srv1.userPushes()).toHaveLength(srv1CountBeforeReport);
    expect(srv2.userPushes()).toHaveLength(srv2CountBeforeReport + 1);
    expect(srv2.userPushes().at(-1)).toMatchObject({
      scope: 'user',
      content: 'Updated via MCP',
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
    expect(srv3.userPushes()).toEqual([]);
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

    // 2. Daemon MCP reports personal text stripped to empty -> deletes personal row, re-pushes org-only to ALL including sender
    const senderBeforeStripEmpty = sender.userPushes().length;
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      content: `${orgBlock}   `,
    })));
    await flushAsync();

    const getAfterStripEmpty = await app.request('/api/session-identities?scope=user', {
      headers: { Authorization: bearer() },
    });
    expect(await getAfterStripEmpty.json()).toMatchObject({ profile: null });
    expect(sender.userPushes().length).toBe(senderBeforeStripEmpty + 1);
    expect(sender.userPushes().at(-1)).toMatchObject({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: orgBlock,
    });

    // 3. Re-seed personal row, then test MCP deleted: true -> deletes personal row and re-pushes orgBlock to ALL including sender!
    await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', content: 'Temp personal' }),
    });
    await flushAsync();

    const senderBeforeDelete = sender.userPushes().length;
    const siblingBeforeDelete = sibling.userPushes().length;
    sender.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      deleted: true,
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
});
