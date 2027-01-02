import { activeUserAnswer } from './helpers/user-status.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { buildApp } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  handleSessionIdentityNotifyPayload,
  parseSessionIdentityNotifyPayload,
  startSessionIdentityNotifyListener,
} from '../src/ws/session-identity-notify.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import {
  SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1,
  SESSION_IDENTITY_NOTIFY_CHANNEL,
  SESSION_IDENTITY_WS,
} from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  SESSION_IDENTITY_SYNC_MAX_PROFILES,
  SESSION_IDENTITY_USER_MAX_CHARS,
  sessionIdentityContentLength,
} from '../../shared/session-identity.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const DAEMON_TOKEN = 'daemon-token';
const DAEMON_TOKEN_HASH = createHash('sha256').update(DAEMON_TOKEN).digest('hex');
const CANONICAL_PROJECT = 'github.com/im4codes/imcodes';
const OTHER_PROJECT = 'github.com/im4codes/other';

interface ProfileRow {
  user_id: string;
  scope: 'user' | 'project' | 'session';
  scope_key: string;
  content: string | null;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
  deleted_at?: number | null;
}

interface MetadataRow {
  user_id: string;
  scope: string;
  scope_key: string;
  content_hash: string;
  content_length: number;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
}

interface ServerShareSpec {
  id: string;
  serverId: string;
  targetUserId: string;
  role: 'participant' | 'viewer';
  targetKind?: 'server' | 'session';
  sessionName?: string | null;
  subSessionId?: string | null;
}

function makeMemDb(options: {
  ownerUserId?: string;
  serverShares?: ServerShareSpec[];
  contributedServerIds?: string[];
  sessions?: Array<{ serverId: string; name: string }>;
  failOnMetadataUpsert?: boolean;
} = {}) {
  const ownerUserId = options.ownerUserId ?? 'user-1';
  const profiles = new Map<string, ProfileRow>();
  const metadata = new Map<string, MetadataRow>();
  const notifications: Array<{ channel: string; payload: string }> = [];
  const serverShares = options.serverShares ?? [];
  const contributedServerIds = new Set(options.contributedServerIds ?? []);
  const sessions = options.sessions ?? [];
  let failOnMetadataUpsert = options.failOnMetadataUpsert === true;
  const txLocks = new Map<string, Promise<void>>();
  const key = (userId: string, scope: string, scopeKey: string) => `${userId}\0${scope}\0${scopeKey}`;

  const acquireAdvisoryLock = async (lockKey: string, heldLocks: Array<() => void>) => {
    const prev = txLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    txLocks.set(lockKey, tail);
    await prev;
    heldLocks.push(() => {
      release();
      if (txLocks.get(lockKey) === tail) txLocks.delete(lockKey);
    });
  };

  const makeTxDb = (heldLocks: Array<() => void> | null) => ({
    query: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('as shared') && normalized.includes('from server_shares')) {
        const srvId = String(params[0] ?? '');
        const hasShare = serverShares.some((s) => s.serverId === srvId);
        return [{ shared: hasShare || contributedServerIds.has(srvId) }] as T[];
      }
      if (normalized.includes('from server_shares')) {
        const [, targetUserId, serverId] = params as [number, string, string];
        return serverShares
          .filter((s) => s.targetUserId === targetUserId && s.serverId === serverId)
          .map((s) => ({
            target_kind: s.targetKind ?? 'server',
            id: s.id,
            server_id: s.serverId,
            session_name: s.sessionName ?? null,
            sub_session_id: s.subSessionId ?? null,
            target_user_id: s.targetUserId,
            role: s.role,
            created_by: ownerUserId,
            created_at: 1,
            updated_at: 1,
            expires_at: null,
            revoked_at: null,
          })) as T[];
      }
      if (normalized.includes('from session_identity_profiles')) {
        let matched = [...profiles.values()].filter((row) => row.user_id === params[0]);
        if (normalized.includes('deleted_at is null')) {
          matched = matched.filter((row) => (row.deleted_at ?? null) === null);
        }
        if (normalized.includes("scope = 'user'")) {
          matched = matched.filter((row) => row.scope === 'user');
        }
        return matched as T[];
      }
      if (normalized.includes('from session_identity_metadata')) {
        return [...metadata.values()].filter((row) => row.user_id === params[0]) as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      {
        const activeUser = activeUserAnswer(sql);
        if (activeUser) return activeUser as never;
      }
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('pg_advisory_xact_lock')) {
        if (heldLocks) await acquireAdvisoryLock(String(params[0]), heldLocks);
        return { pg_advisory_xact_lock: '' } as T;
      }
      if (normalized.includes('from servers where id')) {
        return {
          id: params[0],
          token_hash: DAEMON_TOKEN_HASH,
          owner_status: 'active',
          actor_status: 'active',
          user_id: ownerUserId,
          node_role: null,
          revoked_at: null,
          os: null,
        } as T;
      }
      if (normalized.includes('select exists') && normalized.includes('from servers')) {
        return { exists: true } as T;
      }
      if (normalized.includes('select exists') && normalized.includes('from sessions')) {
        const [srvId, name] = params as [string, string];
        return { exists: sessions.some((s) => s.serverId === srvId && s.name === name) } as T;
      }
      if (normalized.includes('from sessions where server_id')) {
        const [srvId, name] = params as [string, string];
        const found = sessions.find((s) => s.serverId === srvId && s.name === name);
        return (found ? { server_id: found.serverId, name: found.name, project_name: 'imcodes', state: 'idle' } : null) as T | null;
      }
      if (normalized.includes('insert into session_identity_metadata')) {
        if (failOnMetadataUpsert) {
          throw new Error('simulated metadata write failure');
        }
        const [userId, scope, scopeKey, contentHash, contentLength, source, updatedAt, sourceFile] = params as [
          string, string, string, string, number, MetadataRow['source'], number, string | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = metadata.get(rowKey);
        const next: MetadataRow = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content_hash: contentHash,
          content_length: contentLength,
          source,
          source_file: sourceFile,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
        };
        metadata.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('from session_identity_metadata')) {
        return (metadata.get(key(params[0] as string, params[1] as string, params[2] as string)) ?? null) as T | null;
      }
      if (normalized.includes('update session_identity_profiles') && normalized.includes('set content = null')) {
        const [userId, scope, scopeKey, deletedAt, source] = params as [
          string, ProfileRow['scope'], string, number, ProfileRow['source'],
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        if (!existing || (existing.deleted_at ?? null) !== null) return null;
        const next: ProfileRow = {
          ...existing,
          content: null,
          content_hash: '',
          deleted_at: deletedAt,
          revision: existing.revision + 1,
          updated_at: deletedAt,
          source,
          source_file: null,
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('insert into session_identity_profiles') && normalized.includes("null, '', $5")) {
        const [userId, scope, scopeKey, deletedAt, source, minRevision] = params as [
          string, ProfileRow['scope'], string, number, ProfileRow['source'], number,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        if (existing && (existing.deleted_at ?? null) !== null) {
          return null;
        }
        const next: ProfileRow = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content: null,
          content_hash: '',
          source,
          source_file: null,
          revision: existing ? Math.max(existing.revision + 1, minRevision) : minRevision,
          updated_at: deletedAt,
          deleted_at: deletedAt,
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('insert into session_identity_profiles') && normalized.includes('where session_identity_profiles.content is null')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt, sourceFile] = params as [
          string, ProfileRow['scope'], string, string, string, ProfileRow['source'], number, string | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        const requireDeletedNull = normalized.includes('session_identity_profiles.deleted_at is null');
        if (existing && (existing.content !== null || (requireDeletedNull && (existing.deleted_at ?? null) !== null))) {
          return null;
        }
        const next: ProfileRow = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content,
          content_hash: contentHash,
          source,
          source_file: sourceFile,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
          deleted_at: null,
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('insert into session_identity_profiles') && !normalized.includes('where $8::bigint')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt, sourceFile] = params as [
          string, ProfileRow['scope'], string, string, string, ProfileRow['source'], number, string | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        const next: ProfileRow = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content,
          content_hash: contentHash,
          source,
          source_file: sourceFile ?? null,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
          deleted_at: null,
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('insert into session_identity_profiles')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt, expected, sourceFile] = params as [
          string, ProfileRow['scope'], string, string, string, ProfileRow['source'], number, number | null, string | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        if ((!existing && expected !== null && expected !== 0)
          || (existing && expected !== null && existing.revision !== expected)) {
          return null;
        }
        const next: ProfileRow = {
          user_id: userId,
          scope,
          scope_key: scopeKey,
          content,
          content_hash: contentHash,
          source,
          source_file: sourceFile ?? null,
          revision: existing ? existing.revision + 1 : 1,
          updated_at: updatedAt,
          deleted_at: null,
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('from session_identity_profiles')) {
        const found = profiles.get(key(params[0] as string, params[1] as string, params[2] as string)) ?? null;
        if (!found) return null;
        if (normalized.includes('deleted_at is null') && (found.deleted_at ?? null) !== null) {
          return null;
        }
        return found as T;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('pg_notify') && params[0] === SESSION_IDENTITY_NOTIFY_CHANNEL) {
        notifications.push({ channel: String(params[0]), payload: String(params[1]) });
        return { changes: 1 };
      }
      if (normalized.includes('update session_identity_profiles') && normalized.includes('set content = null')) {
        const rowKey = key(params[0] as string, params[1] as string, params[2] as string);
        const existing = profiles.get(rowKey);
        if (!existing) return { changes: 0 };
        profiles.set(rowKey, { ...existing, content: null });
        return { changes: 1 };
      }
      if (normalized.includes('delete from session_identity_metadata')) {
        const existed = metadata.delete(key(params[0] as string, params[1] as string, params[2] as string));
        return { changes: existed ? 1 : 0 };
      }
      if (normalized.includes('delete from session_identity_profiles')) {
        const rowKey = key(params[0] as string, params[1] as string, params[2] as string);
        const existing = profiles.get(rowKey);
        const expected = params[3] as number | null;
        if (!existing || (expected !== null && expected !== existing.revision)) return { changes: 0 };
        profiles.delete(rowKey);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    exec: async () => undefined,
    close: async () => undefined,
  });

  const db = {
    ...makeTxDb(null),
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      const heldLocks: Array<() => void> = [];
      const snapshotProfiles = new Map([...profiles.entries()].map(([k, v]) => [k, { ...v }]));
      const snapshotMetadata = new Map([...metadata.entries()].map(([k, v]) => [k, { ...v }]));
      const snapshotNotifyLen = notifications.length;
      try {
        return await fn(makeTxDb(heldLocks) as unknown as Database);
      } catch (err) {
        profiles.clear();
        for (const [k, v] of snapshotProfiles.entries()) profiles.set(k, v);
        metadata.clear();
        for (const [k, v] of snapshotMetadata.entries()) metadata.set(k, v);
        notifications.length = snapshotNotifyLen;
        throw err;
      } finally {
        for (const rel of heldLocks.reverse()) rel();
      }
    },
  };

  return {
    db: db as unknown as Database,
    profiles,
    metadata,
    notifications,
    setFailOnMetadataUpsert(value: boolean) {
      failOnMetadataUpsert = value;
    },
    seedProfile(row: ProfileRow) {
      profiles.set(key(row.user_id, row.scope, row.scope_key), { deleted_at: null, ...row });
    },
    seedMetadata(row: MetadataRow) {
      metadata.set(key(row.user_id, row.scope, row.scope_key), { ...row });
    },
  };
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
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  readyState = 1;
  localContent = new Map<string, { content: string; revision: number }>();

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) { callback(err); return; }
      throw err;
    }
    const str = typeof data === 'string' ? data : data.toString();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(str);
    } catch {
      callback?.();
      return;
    }
    this.sent.push(parsed);
    callback?.();

    if (parsed.type !== SESSION_IDENTITY_WS.LOCAL_REQUEST) return;
    const key = `${parsed.scope}\0${parsed.scopeKey}`;
    setImmediate(() => {
      if (parsed.op === 'get') {
        const existing = this.localContent.get(key);
        this.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.LOCAL_RESPONSE,
          requestId: parsed.requestId,
          status: 'ok',
          ...(existing ? {
            content: existing.content,
            contentHash: createHash('sha256').update(existing.content, 'utf8').digest('hex'),
            revision: existing.revision,
            updatedAt: 1,
          } : {}),
        })));
        return;
      }
      if (parsed.op === 'set') {
        const previous = this.localContent.get(key);
        const revision = (previous?.revision ?? 0) + 1;
        const content = String(parsed.content ?? '');
        this.localContent.set(key, { content, revision });
        this.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.LOCAL_RESPONSE,
          requestId: parsed.requestId,
          status: 'ok',
          contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
          revision,
          updatedAt: 1,
        })));
        return;
      }
      if (parsed.op === 'delete') {
        this.localContent.delete(key);
        this.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.LOCAL_RESPONSE,
          requestId: parsed.requestId,
          status: 'ok',
        })));
      }
    });
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => process.nextTick(resolve));
  }
}

async function connectDaemon(
  serverId: string,
  db: Database,
  options: {
    capabilities?: string[];
    sessions?: Array<{ name: string; project: string; projectId?: string }>;
  } = {},
): Promise<MockDaemonWs> {
  const bridge = WsBridge.get(serverId);
  const daemon = new MockDaemonWs();
  bridge.handleDaemonConnection(daemon as never, db, {} as never);
  daemon.emit('message', Buffer.from(JSON.stringify({
    type: 'auth',
    serverId,
    token: DAEMON_TOKEN,
  })));
  await flushAsync();

  daemon.emit('message', Buffer.from(JSON.stringify({
    type: P2P_MSG.DAEMON_HELLO,
    daemonId: serverId,
    helloEpoch: 1,
    sentAt: Date.now(),
    capabilities: options.capabilities ?? [SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1],
  })));
  if (options.sessions && options.sessions.length > 0) {
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'session_list',
      sessions: options.sessions.map((s) => ({
        name: s.name,
        project: s.project,
        role: 'brain',
        agentType: 'codex-sdk',
        state: 'idle',
        ...(s.projectId ? { contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: s.projectId } } : {}),
      })),
    })));
  }
  await flushAsync();
  return daemon;
}

function bearer(userId = 'user-1'): string {
  return `Bearer ${signJwt({ sub: userId, role: 'member' }, JWT_KEY, 3600)}`;
}

let testSeq = 0;
function uid(prefix: string): string {
  testSeq += 1;
  return `${prefix}-${testSeq}-${Math.random().toString(36).slice(2, 7)}`;
}

describe('Cross-device shared PROJECT identity & security boundaries (server)', () => {
  const openDaemons: MockDaemonWs[] = [];

  afterEach(() => {
    while (openDaemons.length > 0) {
      openDaemons.pop()?.close();
    }
  });

  async function trackConnectDaemon(
    serverId: string,
    db: Database,
    options: Parameters<typeof connectDaemon>[2] = {},
  ): Promise<MockDaemonWs> {
    const ws = await connectDaemon(serverId, db, options);
    openDaemons.push(ws);
    return ws;
  }

  it('persists canonical PROJECT in PG, emits compact PG NOTIFY, and pushes only to daemons holding that canonical project', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const srvA = await trackConnectDaemon(uid('srv-a'), mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const srvB = await trackConnectDaemon(uid('srv-b'), mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const srvC = await trackConnectDaemon(uid('srv-c'), mem.db, {
      sessions: [{ name: 'deck_other_brain', project: 'other', projectId: OTHER_PROJECT }],
    });

    const put = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'project',
        scopeKey: CANONICAL_PROJECT,
        content: 'Shared cross-device rules',
      }),
    });
    expect(put.status).toBe(200);
    await flushAsync();

    // PG persisted authoritatively
    const stored = mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`);
    expect(stored?.content).toBe('Shared cross-device rules');
    expect(stored?.revision).toBe(1);

    // Compact PG NOTIFY emitted (< 8KB metadata only)
    expect(mem.notifications).toHaveLength(1);
    expect(mem.notifications[0]?.channel).toBe(SESSION_IDENTITY_NOTIFY_CHANNEL);
    expect(Buffer.byteLength(mem.notifications[0]!.payload, 'utf8')).toBeLessThan(1024);
    expect(parseSessionIdentityNotifyPayload(mem.notifications[0]!.payload)).toMatchObject({
      userId: 'user-1',
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      revision: 1,
      deleted: false,
    });

    // srv-a and srv-b received WS PUSH; srv-c did not
    const pushesA = srvA.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scope === 'project');
    const pushesB = srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scope === 'project');
    const pushesC = srvC.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scope === 'project');
    expect(pushesA).toHaveLength(1);
    expect(pushesA[0]).toMatchObject({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Shared cross-device rules' });
    expect(pushesB).toHaveLength(1);
    expect(pushesC).toHaveLength(0);

    // Works even with all daemons offline (GET reads PG)
    srvA.close();
    srvB.close();
    const getOffline = await app.request(`/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`, {
      headers: { Authorization: bearer() },
    });
    expect(getOffline.status).toBe(200);
    expect(await getOffline.json()).toMatchObject({ profile: { content: 'Shared cross-device rules', revision: 1 } });
  });

  it('persists Daemon PROJECT_REPORT, excludes origin daemon, fans out to siblings, and handles deletion', async () => {
    const mem = makeMemDb();
    const srvAId = uid('srv-a');
    const srvA = await trackConnectDaemon(srvAId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const srvB = await trackConnectDaemon(uid('srv-b'), mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });

    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: CANONICAL_PROJECT,
      content: 'Written on Machine A via MCP',
      source: 'mcp',
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Written on Machine A via MCP');
    expect(srvA.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);
    const pushesB = srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scope === 'project');
    expect(pushesB).toHaveLength(1);
    expect(pushesB[0]).toMatchObject({ scopeKey: CANONICAL_PROJECT, content: 'Written on Machine A via MCP' });

    // Same-pod PG NOTIFY echo for already-pushed revision is deduplicated cleanly
    srvB.sent.length = 0;
    await handleSessionIdentityNotifyPayload(mem.db, JSON.stringify({
      userId: 'user-1',
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      revision: 1,
      deleted: false,
      excludeServerId: srvAId,
    }));
    expect(srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);

    // Cross-pod PG NOTIFY (new revision written in PG by another pod) pushes to eligible local daemons
    const pod2Content = 'Updated from Pod 2 via PG NOTIFY';
    const pod2Hash = createHash('sha256').update(pod2Content, 'utf8').digest('hex');
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: pod2Content,
      content_hash: pod2Hash,
      revision: 2,
      updated_at: 2000,
      source: 'web',
      source_file: null,
    });
    await handleSessionIdentityNotifyPayload(mem.db, JSON.stringify({
      userId: 'user-1',
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      revision: 2,
      deleted: false,
      excludeServerId: srvAId,
    }));
    expect(srvA.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);
    expect(srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(1);
    expect(srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)[0]).toMatchObject({
      scopeKey: CANONICAL_PROJECT,
      content: pod2Content,
      revision: 2,
    });

    // MCP delete on canonical PROJECT is blocked; human Web source delete writes an authoritative tombstone.
    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      requestId: 'req-del-mcp-blocked',
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
      source: 'mcp',
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe(pod2Content);
    expect(srvA.sent.find((m) => m.type === SESSION_IDENTITY_WS.REPORT_ACK && m.requestId === 'req-del-mcp-blocked')).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'base_hash_required',
    });

    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
      source: 'web',
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const tombstoned = mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`);
    expect(tombstoned?.content).toBeNull();
    expect(typeof tombstoned?.deleted_at).toBe('number');
    expect(mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
    const deletePushB = srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.deleted === true);
    expect(deletePushB).toHaveLength(1);
  });

  it('serves demand-filtered PROJECT_SYNC_REQUEST (skips unchanged/unrelated) and CAS-backfills NULL PG rows without clobbering newer revisions', async () => {
    const mem = makeMemDb();
    const cloudContent = 'Current cloud project rule v5';
    const cloudHash = createHash('sha256').update(cloudContent, 'utf8').digest('hex');
    const upToDateContent = 'Already synced rule';
    const upToDateHash = createHash('sha256').update(upToDateContent, 'utf8').digest('hex');

    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: cloudContent,
      content_hash: cloudHash,
      revision: 5,
      updated_at: 5000,
      source: 'web',
      source_file: null,
    });
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: OTHER_PROJECT,
      content: upToDateContent,
      content_hash: upToDateHash,
      revision: 1,
      updated_at: 1000,
      source: 'web',
      source_file: null,
    });
    // Legacy migrated row with content === NULL and matching hash that can safely backfill once
    const legacyProject = 'github.com/im4codes/legacy-null';
    const legacyRecoveredHash = createHash('sha256').update('Recovered legacy content', 'utf8').digest('hex');
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: legacyProject,
      content: null,
      content_hash: legacyRecoveredHash,
      revision: 2,
      updated_at: 2000,
      source: 'mcp',
      source_file: null,
    });

    const srvA = await trackConnectDaemon(uid('srv-a'), mem.db);
    srvA.localContent.set(`project\0${legacyProject}`, { content: 'Recovered legacy content', revision: 2 });

    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [
        { scopeKey: CANONICAL_PROJECT, contentHash: 'stale-hash' },
        { scopeKey: OTHER_PROJECT, contentHash: upToDateHash, revision: 1 },
        { scopeKey: legacyProject, contentHash: legacyRecoveredHash },
      ],
    })));
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Only CANONICAL_PROJECT (stale hash) is pushed; OTHER_PROJECT (matching hash) is skipped
    const pushes = srvA.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ scopeKey: CANONICAL_PROJECT, content: cloudContent, revision: 5 });

    // Legacy NULL row backfilled cleanly via CAS
    expect(mem.profiles.get(`user-1\0project\0${legacyProject}`)?.content).toBe('Recovered legacy content');

    // Race test: if PG row was updated before CAS writes, stale daemon content must NOT overwrite newer PG content
    srvA.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: 'Stale offline daemon copy', revision: 1 });
    const app = buildApp(makeEnv(mem.db));
    const casRace = await mem.db.queryOne(
      `INSERT INTO session_identity_profiles (user_id, scope, scope_key, content, content_hash, source, revision, updated_at, source_file)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8)
       ON CONFLICT (user_id, scope, scope_key) DO UPDATE SET content = excluded.content
       WHERE session_identity_profiles.content IS NULL RETURNING *`,
      ['user-1', 'project', CANONICAL_PROJECT, 'Stale offline', 'stale', 'mcp', 999, null],
    );
    expect(casRace).toBeNull();
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe(cloudContent);
    void app;
  });

  it('P0 security: blocks whole-server shared participant and viewer on canonical PROJECT across ALL routes while allowing server-local override', async () => {
    const serverId = uid('srv-shared');
    const mem = makeMemDb({
      ownerUserId: 'owner-1',
      serverShares: [{ id: 'shr-1', serverId, targetUserId: 'participant-2', role: 'participant' }],
      sessions: [{ serverId, name: 'deck_imcodes_brain' }],
    });
    const app = buildApp(makeEnv(mem.db));
    const daemon = await trackConnectDaemon(serverId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    daemon.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: 'Owner secret project rule', revision: 1 });
    mem.seedProfile({
      user_id: 'owner-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: 'Owner PG project rule',
      content_hash: 'h-owner',
      revision: 1,
      updated_at: 1000,
      source: 'web',
      source_file: null,
    });

    const participantAuth = bearer('participant-2');

    // 1. Session-bound route: blocked 403 share-role-denied on GET/PUT/DELETE for canonical PROJECT
    const sessionGet = await app.request(`/api/server/${serverId}/sessions/deck_imcodes_brain/identity?scope=project`, {
      headers: { Authorization: participantAuth },
    });
    expect(sessionGet.status).toBe(403);
    expect(await sessionGet.json()).toMatchObject({ reason: 'share-role-denied' });

    const sessionPut = await app.request(`/api/server/${serverId}/sessions/deck_imcodes_brain/identity`, {
      method: 'PUT',
      headers: { Authorization: participantAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', content: 'Injected prompt' }),
    });
    expect(sessionPut.status).toBe(403);

    const sessionDel = await app.request(`/api/server/${serverId}/sessions/deck_imcodes_brain/identity?scope=project`, {
      method: 'DELETE',
      headers: { Authorization: participantAuth },
    });
    expect(sessionDel.status).toBe(403);

    // 2. Flat route with ?serverId=shared-srv: participant must NOT read/backfill owner's daemon into PG!
    const flatGet = await app.request(
      `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${serverId}`,
      { headers: { Authorization: participantAuth } },
    );
    expect(flatGet.status).toBe(403);
    expect(await flatGet.json()).toMatchObject({ reason: 'share-role-denied' });
    expect(mem.profiles.get(`participant-2\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();

    // 3. Machine-local override (localOnly=true) on the shared daemon IS allowed for whole-server participant,
    //    stays confined to daemon local:<serverId>:<projectKey>, and NEVER touches PG
    const localPut = await app.request(`/api/server/${serverId}/sessions/deck_imcodes_brain/identity`, {
      method: 'PUT',
      headers: { Authorization: participantAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', content: 'Machine-only override', localOnly: true }),
    });
    expect(localPut.status).toBe(200);
    expect(await localPut.json()).toMatchObject({
      profile: {
        scope: 'project',
        scopeKey: `local:${serverId}:${CANONICAL_PROJECT}`,
        content: 'Machine-only override',
      },
    });
    expect(mem.profiles.get(`owner-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Owner PG project rule');
    expect(mem.profiles.get(`owner-1\0project\0local:${serverId}:${CANONICAL_PROJECT}`)).toBeUndefined();
    expect(mem.notifications).toHaveLength(0);
  });

  it('isolates non-canonical projects (tmp) and localOnly overrides from PG, and supports legacy daemons without capability', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    // Legacy daemon connected without SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1
    const legacyServerId = uid('srv-legacy');
    const legacyDaemon = await trackConnectDaemon(legacyServerId, mem.db, {
      capabilities: [],
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });

    // Non-canonical `tmp` project stays strictly daemon-local (no PG row, no NOTIFY)
    const tmpPut = await app.request(`/api/session-identities?serverId=${legacyServerId}`, {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: 'tmp', content: 'Local tmp project' }),
    });
    expect(tmpPut.status).toBe(200);
    expect(mem.profiles.get('user-1\0project\0tmp')).toBeUndefined();
    expect(mem.notifications).toHaveLength(0);

    // Canonical PROJECT PUT pushes best-effort LOCAL_REQUEST(set) to legacy daemon without capability
    const canonicalPut = await app.request(`/api/session-identities?serverId=${legacyServerId}`, {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Synced to legacy daemon too' }),
    });
    expect(canonicalPut.status).toBe(200);
    await flushAsync();
    const legacyLocalSets = legacyDaemon.sent.filter(
      (m) => m.type === SESSION_IDENTITY_WS.LOCAL_REQUEST && m.op === 'set' && m.scopeKey === CANONICAL_PROJECT,
    );
    expect(legacyLocalSets).toHaveLength(1);
    expect(legacyDaemon.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);

    // Sync truncation (>100K stored in legacy PG row truncates cleanly on read & NOTIFY push)
    const oversized = `${'x'.repeat(99_999)}😀😀`;
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: oversized,
      content_hash: 'legacy-oversized',
      revision: 9,
      updated_at: 9000,
      source: 'web',
      source_file: null,
    });
    const getOversized = await app.request(`/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`, {
      headers: { Authorization: bearer() },
    });
    expect(getOversized.status).toBe(200);
    const body = await getOversized.json() as { profile: { content: string } };
    expect(sessionIdentityContentLength(body.profile.content)).toBe(SESSION_IDENTITY_PROJECT_MAX_CHARS);
    expect(body.profile.content.isWellFormed()).toBe(true);
  });

  it('P0#1 counterexample: deleted copy never resurrects on reconnect/GET, and delayed delete notify never deletes a newer recreate', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const srvA = await trackConnectDaemon(uid('srv-a'), mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const srvBId = uid('srv-b');
    const srvB = await trackConnectDaemon(srvBId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const oldContent = 'Old copy that must stay deleted';
    const oldHash = createHash('sha256').update(oldContent, 'utf8').digest('hex');

    // PUT old -> DELETE (tombstone rev 2)
    const put1 = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: oldContent }),
    });
    expect(put1.status).toBe(200);
    const del1 = await app.request(`/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`, {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ deleted: true });

    // Stale offline machine B still holds oldContent and reconnects with PROJECT_SYNC_REQUEST + HTTP GET?serverId=B
    srvB.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: oldContent, revision: 1 });
    srvB.sent.length = 0;
    srvB.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [{ scopeKey: CANONICAL_PROJECT, contentHash: oldHash }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Must push deleted=true tombstone (rev 2), NOT backfill oldContent
    const pushesB = srvB.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scope === 'project');
    expect(pushesB.some((m) => m.deleted === true && m.revision === 2)).toBe(true);

    const getB = await app.request(
      `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${srvBId}`,
      { headers: { Authorization: bearer() } },
    );
    expect(getB.status).toBe(200);
    expect(await getB.json()).toMatchObject({ profile: null, scopeKey: CANONICAL_PROJECT, canonicalProject: true });
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBeNull();

    // Recreate new version (rev 3) directly in PG (simulating Pod 2 write) then replay a delayed
    // delete NOTIFY payload (rev 2) on Pod 1: Pod 1 reads authoritative PG state and pushes rev 3, NEVER deleting rev 3
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: 'Recreated v3 rule',
      content_hash: createHash('sha256').update('Recreated v3 rule', 'utf8').digest('hex'),
      revision: 3,
      updated_at: 3000,
      source: 'web',
      source_file: null,
      deleted_at: null,
    });

    srvA.sent.length = 0;
    await handleSessionIdentityNotifyPayload(mem.db, JSON.stringify({
      userId: 'user-1',
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      revision: 2,
      deleted: true,
    }));
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Recreated v3 rule');
    const postReplayPushes = srvA.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH);
    expect(postReplayPushes.every((m) => m.deleted !== true)).toBe(true);
    expect(postReplayPushes.some((m) => m.content === 'Recreated v3 rule' && m.revision === 3)).toBe(true);
  });

  it('P0#2 counterexample: legacy backfill enforces metadata/profile hash match and local body verification inside tx', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const contentA = 'Daemon A stale copy';
    const contentB = 'Daemon B authoritative legacy copy';
    const hashB = createHash('sha256').update(contentB, 'utf8').digest('hex');

    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: null,
      content_hash: hashB,
      revision: 1,
      updated_at: 1000,
      source: 'mcp',
      source_file: null,
    });
    mem.seedMetadata({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content_hash: hashB,
      content_length: contentB.length,
      revision: 1,
      updated_at: 1000,
      source: 'mcp',
      source_file: null,
    });

    const srvAId = uid('srv-a');
    const srvA = await trackConnectDaemon(srvAId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    // Daemon A tries to lie or hold mismatched copy A
    srvA.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: contentA, revision: 1 });
    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [{ scopeKey: CANONICAL_PROJECT, contentHash: hashB }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Must REJECT hash mismatch even though request claimed hashB because returned body hashed to A!
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBeNull();

    // HTTP GET from srvA must also refuse backfilling A when metadata expects B
    const getA = await app.request(
      `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${srvAId}`,
      { headers: { Authorization: bearer() } },
    );
    expect(getA.status).toBe(200);
    expect(await getA.json()).toMatchObject({ contentUnavailable: true });
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBeNull();

    // Daemon B holds the real contentB -> backfill succeeds cleanly!
    const srvBId = uid('srv-b');
    const srvB = await trackConnectDaemon(srvBId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    srvB.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: contentB, revision: 1 });
    srvB.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [{ scopeKey: CANONICAL_PROJECT, contentHash: hashB }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe(contentB);
  });

  it('P0#3 counterexample: transaction rollback keeps profile+metadata+pg_notify atomic and serializes concurrent writers', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    mem.setFailOnMetadataUpsert(true);

    const failedPut = await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Should roll back completely' }),
    });
    expect(failedPut.status).toBe(500);
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
    expect(mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
    expect(mem.notifications).toHaveLength(0);

    mem.setFailOnMetadataUpsert(false);
    // Concurrent writes serialize cleanly with matching profile + metadata + notify revision
    await Promise.all([
      app.request('/api/session-identities', {
        method: 'PUT',
        headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Write-1' }),
      }),
      app.request('/api/session-identities', {
        method: 'PUT',
        headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Write-2' }),
      }),
    ]);
    const finalProfile = mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`);
    const finalMeta = mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`);
    expect(finalProfile?.revision).toBe(2);
    expect(finalProfile?.content_hash).toBe(finalMeta?.content_hash);
    expect(mem.notifications).toHaveLength(2);
  });

  it('P0#4 counterexample: non-canonical tmp projects isolate PG/metadata/migration across machines, and sub-session local/... does not inherit parent canonical flag', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    // Historical PG row + metadata for project/tmp (legacy state) must never cross into non-canonical machines or migrate!
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: 'tmp',
      content: 'Legacy PG tmp content',
      content_hash: 'h-legacy-tmp',
      revision: 1,
      updated_at: 1000,
      source: 'mcp',
      source_file: null,
    });
    mem.seedMetadata({
      user_id: 'user-1',
      scope: 'project',
      scope_key: 'tmp',
      content_hash: 'h-legacy-tmp',
      content_length: 21,
      revision: 1,
      updated_at: 1000,
      source: 'mcp',
      source_file: null,
    });

    const srv1Id = uid('srv-tmp-1');
    const srv2Id = uid('srv-tmp-2');
    const d1 = await trackConnectDaemon(srv1Id, mem.db, {
      sessions: [
        { name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT },
        { name: 'deck_sub_local', project: 'localproj', projectId: 'local/sub123' },
      ],
    });
    const d2 = await trackConnectDaemon(srv2Id, mem.db);

    // Sub-session with local/sub123 has canonicalProject=false even if parent project is canonical
    const bridge1 = WsBridge.get(srv1Id);
    bridge1.resolveSessionIdentityProjectKey; // keep type check explicit
    d1.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: 'sub_local',
      sessionName: 'deck_sub_local',
      projectName: 'localproj',
      parentSession: 'deck_imcodes_brain',
      projectDir: '/tmp/localproj',
    })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bridge1.resolveSessionIdentityProjectInfo('deck_sub_local')).toEqual({
      scopeKey: 'local/sub123',
      isCanonical: false,
    });

    // Two machines write/read/delete their own 'tmp' -> zero PG metadata writes, zero cross-visibility
    await app.request(`/api/session-identities?serverId=${srv1Id}`, {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: 'tmp', content: 'Machine 1 tmp' }),
    });
    await app.request(`/api/session-identities?serverId=${srv2Id}`, {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: 'tmp', content: 'Machine 2 tmp' }),
    });
    expect(mem.metadata.get('user-1\0project\0tmp')?.content_hash).toBe('h-legacy-tmp');

    const g1 = await (await app.request(`/api/session-identities?serverId=${srv1Id}&scope=project&scopeKey=tmp`, {
      headers: { Authorization: bearer() },
    })).json() as { profile: { content: string }; canonicalProject?: boolean };
    const g2 = await (await app.request(`/api/session-identities?serverId=${srv2Id}&scope=project&scopeKey=tmp`, {
      headers: { Authorization: bearer() },
    })).json() as { profile: { content: string }; canonicalProject?: boolean };
    expect(g1.profile.content).toBe('Machine 1 tmp');
    expect(g1.canonicalProject).toBe(false);
    expect(g2.profile.content).toBe('Machine 2 tmp');

    // Legacy MIGRATE_REQUEST for non-canonical project/tmp must NOT return historical PG tmp row
    d2.sent.length = 0;
    d2.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.MIGRATE_REQUEST,
      requestId: 'mig-tmp-1',
      candidates: [{ scope: 'project', scopeKey: 'tmp' }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const migResp = d2.sent.find((m) => m.type === SESSION_IDENTITY_WS.MIGRATE_RESPONSE);
    expect(migResp).toMatchObject({ requestId: 'mig-tmp-1', rows: [] });
  });

  it('P0#5 counterexample: revokes subscriptions when last session stops, handles >256 chunked batches, and delivers to #257', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const srvId = uid('srv-sub-churn');
    const srv = await trackConnectDaemon(srvId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });

    // Stopping last session via session_list removes canonical subscription
    srv.emit('message', Buffer.from(JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', state: 'stopped' }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 20));

    srv.sent.length = 0;
    await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Should not push after stop' }),
    });
    expect(srv.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);

    // Chunked >256 PROJECT_SYNC_REQUEST: 257 projects across 2 chunks -> #257 subscribed and pushed!
    const all257 = Array.from({ length: SESSION_IDENTITY_SYNC_MAX_PROFILES + 1 }, (_, i) => ({
      scopeKey: `github.com/im4codes/repo-${i}`,
    }));
    const key257 = all257[SESSION_IDENTITY_SYNC_MAX_PROFILES]!.scopeKey;
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: key257,
      content: 'Repo #257 cloud rule',
      content_hash: createHash('sha256').update('Repo #257 cloud rule', 'utf8').digest('hex'),
      revision: 1,
      updated_at: 1000,
      source: 'web',
      source_file: null,
    });

    srv.sent.length = 0;
    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      batchId: 'batch-1',
      chunkIndex: 0,
      totalChunks: 2,
      projects: all257.slice(0, SESSION_IDENTITY_SYNC_MAX_PROFILES),
    })));
    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      batchId: 'batch-1',
      chunkIndex: 1,
      totalChunks: 2,
      projects: all257.slice(SESSION_IDENTITY_SYNC_MAX_PROFILES),
    })));
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(srv.sent.some((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.scopeKey === key257 && m.content === 'Repo #257 cloud rule')).toBe(true);

    // Empty PROJECT_SYNC_REQUEST snapshot revokes all 257 subscriptions
    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [],
    })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    srv.sent.length = 0;
    await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: key257, content: 'Updated #257 after empty snapshot' }),
    });
    expect(srv.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);
  });

  it('P0#6 counterexample: truncates legacy >100k content on /all, USER_REPORT, and SESSION MIGRATE_RESPONSE + MIGRATE_CONFIRM clears PG', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const oversizedUser = `${'u'.repeat(SESSION_IDENTITY_USER_MAX_CHARS)}OVER`;
    const oversizedSess = `${'s'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS)}OVER`;
    const origSessHash = createHash('sha256').update(oversizedSess, 'utf8').digest('hex');

    mem.seedProfile({
      user_id: 'user-1',
      scope: 'user',
      scope_key: '',
      content: oversizedUser,
      content_hash: 'h-user-oversized',
      revision: 1,
      updated_at: 1000,
      source: 'web',
      source_file: null,
    });
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'session',
      scope_key: 'srv-1:deck_old_brain',
      content: oversizedSess,
      content_hash: origSessHash,
      revision: 1,
      updated_at: 1000,
      source: 'mcp',
      source_file: null,
    });

    // /all returns truncated projections
    const allRes = await app.request('/api/session-identities/all?serverId=srv-1', {
      headers: { Authorization: bearer() },
    });
    expect(allRes.status).toBe(200);
    const allJson = await allRes.json() as { profiles: Array<{ scope: string; content: string }> };
    for (const p of allJson.profiles) {
      expect(sessionIdentityContentLength(p.content)).toBeLessThanOrEqual(100_000);
    }

    // Legacy MIGRATE_RESPONSE truncates SESSION content while preserving originalContentHash so MIGRATE_CONFIRM clears PG row
    const srv = await trackConnectDaemon(uid('srv-mig'), mem.db);
    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.MIGRATE_REQUEST,
      requestId: 'mig-oversized',
      candidates: [{ scope: 'session', scopeKey: 'srv-1:deck_old_brain' }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const migResp = srv.sent.find((m) => m.type === SESSION_IDENTITY_WS.MIGRATE_RESPONSE) as {
      rows: Array<{ scope: string; scopeKey: string; content: string; contentHash: string; originalContentHash?: string }>;
    };
    expect(migResp.rows).toHaveLength(1);
    expect(sessionIdentityContentLength(migResp.rows[0]!.content)).toBe(SESSION_IDENTITY_SESSION_MAX_CHARS);
    expect(migResp.rows[0]!.originalContentHash).toBe(origSessHash);

    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM,
      confirmed: [{ scope: 'session', scopeKey: 'srv-1:deck_old_brain', contentHash: migResp.rows[0]!.originalContentHash }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mem.profiles.get('user-1\0session\0srv-1:deck_old_brain')?.content).toBeNull();
  });

  it('P0#8 counterexample: enforces Owner-only role x route x method matrix (viewer/participant/tab-share vs owner) and reconnects PG NOTIFY listener', async () => {
    const serverId = uid('srv-matrix');
    const mem = makeMemDb({
      ownerUserId: 'owner-1',
      serverShares: [
        { id: 'sh-part', serverId, targetUserId: 'participant-srv', role: 'participant', targetKind: 'server' },
        { id: 'sh-view', serverId, targetUserId: 'viewer-srv', role: 'viewer', targetKind: 'server' },
        { id: 'sh-tab', serverId, targetUserId: 'tab-part', role: 'participant', targetKind: 'session', sessionName: 'deck_imcodes_brain' },
      ],
      sessions: [{ serverId, name: 'deck_imcodes_brain' }],
    });
    const app = buildApp(makeEnv(mem.db));
    const daemon = await trackConnectDaemon(serverId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    mem.seedProfile({
      user_id: 'owner-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: 'Owner confidential project identity',
      content_hash: createHash('sha256').update('Owner confidential project identity', 'utf8').digest('hex'),
      revision: 1,
      updated_at: 1000,
      source: 'web',
      source_file: null,
    });

    const rolesToBlock = ['participant-srv', 'viewer-srv', 'tab-part', 'stranger-user'];
    for (const actor of rolesToBlock) {
      const headers = { Authorization: bearer(actor), 'Content-Type': 'application/json' };
      const routes = [
        {
          get: `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${serverId}`,
          put: `/api/session-identities?serverId=${serverId}`,
          del: `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${serverId}`,
          putBody: { scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'pwn' },
        },
        {
          get: `/api/server/${serverId}/identity?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`,
          put: `/api/server/${serverId}/identity`,
          del: `/api/server/${serverId}/identity?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`,
          putBody: { scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'pwn' },
        },
        {
          get: `/api/server/${serverId}/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`,
          put: `/api/server/${serverId}/session-identities`,
          del: `/api/server/${serverId}/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`,
          putBody: { scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'pwn' },
        },
        {
          get: `/api/server/${serverId}/sessions/deck_imcodes_brain/identity?scope=project`,
          put: `/api/server/${serverId}/sessions/deck_imcodes_brain/identity`,
          del: `/api/server/${serverId}/sessions/deck_imcodes_brain/identity?scope=project`,
          putBody: { scope: 'project', content: 'pwn' },
        },
      ];
      for (const route of routes) {
        const g = await app.request(route.get, { headers });
        const p = await app.request(route.put, { method: 'PUT', headers, body: JSON.stringify(route.putBody) });
        const d = await app.request(route.del, { method: 'DELETE', headers });
        expect(g.status).toBe(403);
        expect(p.status).toBe(403);
        expect(d.status).toBe(403);
      }
    }
    expect(mem.profiles.get(`owner-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Owner confidential project identity');

    // Owner succeeds on /api/server/:id/session-identities alias too
    const ownerAliasPut = await app.request(`/api/server/${serverId}/session-identities`, {
      method: 'PUT',
      headers: { Authorization: bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Owner alias updated' }),
    });
    expect(ownerAliasPut.status).toBe(200);
    expect(await ownerAliasPut.json()).toMatchObject({ profile: { content: 'Owner alias updated', revision: 2 } });

    // PG NOTIFY listener reconnect + stop lifecycle test with fake pg.Client
    class FakePgClient extends EventEmitter {
      queries: string[] = [];
      ended = false;
      async connect() { /* noop */ }
      async query(sql: string) {
        this.queries.push(sql);
        return { rows: [] };
      }
      async end() {
        this.ended = true;
      }
    }
    const createdClients: FakePgClient[] = [];
    const stopListener = startSessionIdentityNotifyListener(
      mem.db,
      { DATABASE_URL: 'postgres://test/db' },
      {
        reconnectDelayMs: 5,
        clientFactory: () => {
          const client = new FakePgClient();
          createdClients.push(client);
          return client as never;
        },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(createdClients).toHaveLength(1);
    expect(createdClients[0]!.queries.some((q) => q.includes(SESSION_IDENTITY_NOTIFY_CHANNEL))).toBe(true);

    // Simulate PG client disconnect -> reconnects automatically
    createdClients[0]!.emit('error', new Error('pg connection dropped'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(createdClients.length).toBeGreaterThanOrEqual(2);

    // Notification after reconnect for a newer pod2 revision drives PUSH to connected daemon cleanly
    mem.seedProfile({
      user_id: 'owner-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: 'Owner alias updated v3',
      content_hash: createHash('sha256').update('Owner alias updated v3', 'utf8').digest('hex'),
      revision: 3,
      updated_at: 3000,
      source: 'web',
      source_file: null,
      deleted_at: null,
    });
    daemon.sent.length = 0;
    createdClients[1]!.emit('notification', {
      channel: SESSION_IDENTITY_NOTIFY_CHANNEL,
      payload: JSON.stringify({
        userId: 'owner-1',
        scope: 'project',
        scopeKey: CANONICAL_PROJECT,
        revision: 3,
        deleted: false,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(daemon.sent.some((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.content === 'Owner alias updated v3' && m.revision === 3)).toBe(true);

    stopListener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createdClients[createdClients.length - 1]!.ended).toBe(true);
  });

  it('Round3 P0#2 counterexample: deleting metadata-only legacy project writes tombstone, notifies legacy daemon, and blocks reconnect backfill', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const legacySrvId = uid('srv-legacy-meta');
    const legacyDaemon = await trackConnectDaemon(legacySrvId, mem.db, {
      capabilities: [],
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const oldContent = 'Legacy metadata-only rule';
    const oldHash = createHash('sha256').update(oldContent, 'utf8').digest('hex');
    legacyDaemon.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: oldContent, revision: 1 });
    mem.seedMetadata({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content_hash: oldHash,
      content_length: oldContent.length,
      revision: 3,
      updated_at: 3000,
      source: 'mcp',
      source_file: null,
    });

    const delRes = await app.request(
      `/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&serverId=${legacySrvId}`,
      { method: 'DELETE', headers: { Authorization: bearer() } },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });
    expect(mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
    const tombstone = mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`);
    expect(tombstone?.content).toBeNull();
    expect(typeof tombstone?.deleted_at).toBe('number');
    expect(tombstone?.revision).toBe(4);
    await flushAsync();
    expect(legacyDaemon.sent.some((m) => m.type === SESSION_IDENTITY_WS.LOCAL_REQUEST && m.op === 'delete' && m.scopeKey === CANONICAL_PROJECT)).toBe(true);

    // Offline capable daemon holding oldContent reconnects -> MUST receive tombstone, NEVER backfill!
    const srvB = await trackConnectDaemon(uid('srv-b-meta'), mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    srvB.localContent.set(`project\0${CANONICAL_PROJECT}`, { content: oldContent, revision: 1 });
    srvB.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [{ scopeKey: CANONICAL_PROJECT, contentHash: oldHash }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBeNull();
    expect(srvB.sent.some((m) => m.type === SESSION_IDENTITY_WS.PUSH && m.deleted === true && m.revision === 4)).toBe(true);
  });

  it('Round3 P0#3 counterexample: stale MIGRATE_CONFIRM cannot overwrite newer metadata, resurrect deleted metadata, or write non-canonical tmp', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const srv = await trackConnectDaemon(uid('srv-mig-race'), mem.db);
    const oldContent = 'Original migrated v1';
    const oldHash = createHash('sha256').update(oldContent, 'utf8').digest('hex');

    await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: oldContent }),
    });
    // Newer write B overwrites A before stale confirm A arrives
    await app.request('/api/session-identities', {
      method: 'PUT',
      headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', scopeKey: CANONICAL_PROJECT, content: 'Newer cloud v2' }),
    });
    const hashV2 = createHash('sha256').update('Newer cloud v2', 'utf8').digest('hex');

    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM,
      confirmed: [
        { scope: 'project', scopeKey: CANONICAL_PROJECT, contentHash: oldHash },
        { scope: 'project', scopeKey: 'tmp', contentHash: 'non-canonical-hash' },
      ],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content_hash).toBe(hashV2);
    expect(mem.metadata.get('user-1\0project\0tmp')).toBeUndefined();

    // After DELETE, a delayed MIGRATE_CONFIRM for v2 must NOT recreate metadata
    await app.request(`/api/session-identities?scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}`, {
      method: 'DELETE',
      headers: { Authorization: bearer() },
    });
    srv.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM,
      confirmed: [{ scope: 'project', scopeKey: CANONICAL_PROJECT, contentHash: hashV2 }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mem.metadata.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
  });

  it('Round3 P0#4 & P0#5 counterexamples: tmp MCP reads live without bridge cache; in-flight PROJECT_SYNC_REQUEST ignores revoked/disconnected sync', async () => {
    const mem = makeMemDb();
    const app = buildApp(makeEnv(mem.db));
    const srvId = uid('srv-inflight');

    // P0#4: MCP writes 'tmp' directly on daemon (no server notification) and HTTP GET reads live copy across reconnects
    const d1 = await trackConnectDaemon(srvId, mem.db, {
      sessions: [{ name: 'deck_tmp_brain', project: 'tmp' }],
    });
    d1.localContent.set('project\0tmp', { content: 'Written via MCP directly', revision: 7 });
    const getTmp1 = await (await app.request(`/api/session-identities?serverId=${srvId}&scope=project&scopeKey=tmp`, {
      headers: { Authorization: bearer() },
    })).json() as { profile: { content: string }; canonicalProject: boolean };
    expect(getTmp1.profile.content).toBe('Written via MCP directly');
    expect(getTmp1.canonicalProject).toBe(false);

    // RESOLVE_QUERY for project scope returns ok=false so clients never infer missing from empty bridge cache
    d1.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.RESOLVE_QUERY,
      requestId: 'rq-tmp',
      scope: 'project',
      sessionName: 'deck_tmp_brain',
    })));
    // Wait: RESOLVE_QUERY is browser-only, test via HTTP after daemon reconnect with updated MCP content
    d1.close();
    const d2 = await trackConnectDaemon(srvId, mem.db, {
      sessions: [{ name: 'deck_tmp_brain', project: 'tmp' }],
    });
    d2.localContent.set('project\0tmp', { content: 'Updated after reconnect via MCP', revision: 8 });
    const getTmp2 = await (await app.request(`/api/session-identities?serverId=${srvId}&scope=project&scopeKey=tmp`, {
      headers: { Authorization: bearer() },
    })).json() as { profile: { content: string } };
    expect(getTmp2.profile.content).toBe('Updated after reconnect via MCP');

    // P0#5: Pause queryOne while PROJECT_SYNC_REQUEST is in flight, revoke with empty snapshot [], release query -> zero PUSH!
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: CANONICAL_PROJECT,
      content: 'Should not push after revocation',
      content_hash: createHash('sha256').update('Should not push after revocation', 'utf8').digest('hex'),
      revision: 4,
      updated_at: 4000,
      source: 'web',
      source_file: null,
      deleted_at: null,
    });

    const origQueryOne = mem.db.queryOne.bind(mem.db);
    let holdSyncRead = false;
    let releaseSyncRead!: () => void;
    const syncReadGate = new Promise<void>((resolve) => { releaseSyncRead = resolve; });
    mem.db.queryOne = (async (sql: string, params?: unknown[]) => {
      if (holdSyncRead && sql.toLowerCase().includes('from session_identity_profiles') && params?.[2] === CANONICAL_PROJECT) {
        holdSyncRead = false;
        await syncReadGate;
      }
      return origQueryOne(sql, params);
    }) as typeof mem.db.queryOne;

    holdSyncRead = true;
    d2.sent.length = 0;
    d2.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [{ scopeKey: CANONICAL_PROJECT, contentHash: 'stale-hash' }],
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Daemon stops last session -> sends empty snapshot [] BEFORE the paused query resolves
    d2.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [],
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseSyncRead();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(d2.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);

    // force=true must NEVER lower lastPushed revision
    const bridge = WsBridge.get(srvId);
    bridge.sendSessionIdentityProjectPush({
      scopeKey: CANONICAL_PROJECT,
      deleted: false,
      content: 'rev-5',
      contentHash: 'h5',
      revision: 5,
      updatedAt: 5000,
    });
    d2.sent.length = 0;
    bridge.sendSessionIdentityProjectPush({
      scopeKey: CANONICAL_PROJECT,
      deleted: false,
      content: 'rev-3-downgrade',
      contentHash: 'h3',
      revision: 3,
      updatedAt: 3000,
    }, true);
    expect(d2.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);
  });

  it('broadcasts SESSION_IDENTITY_WS.CHANGED to authorized browsers on MCP reports, PG NOTIFY, and HTTP writes with share/account isolation', async () => {
    const mem = makeMemDb({
      ownerUserId: 'user-1',
      sessions: [
        { serverId: uid('dummy'), name: 'deck_imcodes_brain' },
      ],
    });
    const srvId = uid('srv-notify-web');
    const daemon = await trackConnectDaemon(srvId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const bridge = WsBridge.get(srvId);

    const makeBrowser = () => {
      const ws = new MockDaemonWs();
      ws.localContent.clear();
      ws.sent.length = 0;
      return ws;
    };

    const ownerBrowser = makeBrowser();
    bridge.handleBrowserConnection(ownerBrowser as never, 'user-1', mem.db);

    const crossAccountBrowser = makeBrowser();
    bridge.handleBrowserConnection(crossAccountBrowser as never, 'user-2', mem.db);

    const viewerShareBrowser = makeBrowser();
    bridge.handleShareBrowserConnection(viewerShareBrowser as never, 'viewer-user', mem.db, {
      ticketId: 'tick-view',
      target: { kind: 'server', serverId: srvId },
      snapshot: {
        target: { kind: 'server', serverId: srvId },
        effectiveRole: 'viewer',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['s1'],
        primaryShareId: 's1',
        authorizedAt: 1,
      },
    });

    const serverParticipantBrowser = makeBrowser();
    bridge.handleShareBrowserConnection(serverParticipantBrowser as never, 'part-srv', mem.db, {
      ticketId: 'tick-srv-part',
      target: { kind: 'server', serverId: srvId },
      snapshot: {
        target: { kind: 'server', serverId: srvId },
        effectiveRole: 'participant',
        serverParticipantAuthority: true,
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['s2'],
        primaryShareId: 's2',
        authorizedAt: 1,
      },
    });

    const sessionParticipantBrowser = makeBrowser();
    bridge.handleShareBrowserConnection(sessionParticipantBrowser as never, 'part-sess', mem.db, {
      ticketId: 'tick-sess-part',
      target: { kind: 'main', serverId: srvId, sessionName: 'deck_imcodes_brain' },
      snapshot: {
        target: { kind: 'main', serverId: srvId, sessionName: 'deck_imcodes_brain' },
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['s3'],
        primaryShareId: 's3',
        authorizedAt: 1,
      },
    });

    const changedOf = (ws: MockDaemonWs) => ws.sent.filter((m) => m.type === SESSION_IDENTITY_WS.CHANGED);
    const clearChanged = () => {
      for (const b of [ownerBrowser, crossAccountBrowser, viewerShareBrowser, serverParticipantBrowser, sessionParticipantBrowser]) {
        b.sent.length = 0;
      }
    };

    try {
      clearChanged();

      // 1. Daemon USER_REPORT set & delete (MCP delete blocked, web delete broadcasts) -> owner only
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'Owner MCP user prompt',
        source: 'mcp',
      })));
      await flushAsync();
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        deleted: true,
        source: 'mcp',
      })));
      await flushAsync();
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: false, source: 'mcp' }),
      ]);
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        deleted: true,
        source: 'web',
      })));
      await flushAsync();

      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: false, source: 'mcp' }),
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: true, source: 'web' }),
      ]);
      expect(changedOf(crossAccountBrowser)).toHaveLength(0);
      expect(changedOf(viewerShareBrowser)).toHaveLength(0);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(0);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(0);

      // 2. Daemon canonical PROJECT_REPORT set & delete (MCP delete blocked, web delete broadcasts) -> owner only
      clearChanged();
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.PROJECT_REPORT,
        scopeKey: CANONICAL_PROJECT,
        content: 'MCP canonical project rule',
        source: 'mcp',
      })));
      await flushAsync();
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.PROJECT_REPORT,
        scopeKey: CANONICAL_PROJECT,
        deleted: true,
        source: 'mcp',
      })));
      await flushAsync();
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'project', scopeKey: CANONICAL_PROJECT, deleted: false, source: 'mcp' }),
      ]);
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.PROJECT_REPORT,
        scopeKey: CANONICAL_PROJECT,
        deleted: true,
        source: 'web',
      })));
      await flushAsync();

      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'project', scopeKey: CANONICAL_PROJECT, deleted: false, source: 'mcp' }),
        expect.objectContaining({ scope: 'project', scopeKey: CANONICAL_PROJECT, deleted: true, source: 'web' }),
      ]);
      expect(changedOf(crossAccountBrowser)).toHaveLength(0);
      expect(changedOf(viewerShareBrowser)).toHaveLength(0);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(0);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(0);

      // 3. Cross-pod PG NOTIFY with excludeServerId === srvId (NO eligible local daemon on this pod, ONLY open browser)
      clearChanged();
      const upsertNotifyPayload = mem.notifications.find(
        (n) => n.channel === SESSION_IDENTITY_NOTIFY_CHANNEL
          && n.payload.includes('"scope":"project"')
          && n.payload.includes('"deleted":false'),
      )!.payload;
      // Restore non-deleted row so handleSessionIdentityNotifyPayload verifies live content
      mem.seedProfile({
        user_id: 'user-1',
        scope: 'project',
        scope_key: CANONICAL_PROJECT,
        content: 'Cross-pod canonical update',
        content_hash: createHash('sha256').update('Cross-pod canonical update', 'utf8').digest('hex'),
        revision: 9,
        updated_at: 9000,
        source: 'mcp',
        source_file: null,
        deleted_at: null,
      });
      await handleSessionIdentityNotifyPayload(mem.db, upsertNotifyPayload);
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'project', scopeKey: CANONICAL_PROJECT, deleted: false, revision: 9, source: 'mcp' }),
      ]);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(0);

      // 4. Daemon LOCAL_REPORT for session & pair (pair MUST NOT touch session_identity_metadata in PG)
      clearChanged();
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.LOCAL_REPORT,
        scope: 'pair',
        scopeKey: 'tsk_notify_pair',
        contentHash: 'h-pair',
        contentLength: 10,
        revision: 1,
        updatedAt: 100,
        source: 'mcp',
      })));
      await flushAsync();
      expect(mem.metadata.get('user-1\0pair\0tsk_notify_pair')).toBeUndefined();
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'pair', scopeKey: 'tsk_notify_pair', deleted: false, source: 'mcp' }),
      ]);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(1);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(0);
      expect(changedOf(viewerShareBrowser)).toHaveLength(0);

      clearChanged();
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.LOCAL_REPORT,
        scope: 'session',
        scopeKey: `${srvId}:deck_imcodes_brain`,
        contentHash: 'h-sess',
        contentLength: 12,
        revision: 2,
        updatedAt: 200,
        source: 'mcp',
      })));
      await flushAsync();
      expect(changedOf(ownerBrowser)).toHaveLength(1);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(1);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(1);
      expect(changedOf(viewerShareBrowser)).toHaveLength(0);
      expect(changedOf(crossAccountBrowser)).toHaveLength(0);

      // 5. HTTP localOnly PUT/DELETE emits CHANGED with localOverride=true to owner only (never shares)
      clearChanged();
      const app = buildApp(makeEnv(mem.db));
      const localPut = await app.request(`/api/session-identities?serverId=${srvId}`, {
        method: 'PUT',
        headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'project',
          scopeKey: CANONICAL_PROJECT,
          localOnly: true,
          content: 'Local override from web',
        }),
      });
      expect(localPut.status).toBe(200);
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'project', localOverride: true, deleted: false, source: 'web' }),
      ]);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(0);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(0);

      clearChanged();
      const localDel = await app.request(`/api/session-identities?serverId=${srvId}&scope=project&scopeKey=${encodeURIComponent(CANONICAL_PROJECT)}&localOnly=true`, {
        method: 'DELETE',
        headers: { Authorization: bearer() },
      });
      expect(localDel.status).toBe(200);
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'project', localOverride: true, deleted: true, source: 'web' }),
      ]);
      expect(changedOf(serverParticipantBrowser)).toHaveLength(0);
      expect(changedOf(sessionParticipantBrowser)).toHaveLength(0);

      // 6. Disconnect daemon (daemonOwnerUserId === null) and verify owner browser STILL gets project & user CHANGED,
      //    while standardGroupBrowserSockets (non-owner machine-group browser) receives ZERO owner-only notifications.
      const standardGroupBrowser = makeBrowser();
      bridge.handleBrowserConnection(standardGroupBrowser as never, 'user-1', mem.db, false, false, 0, true);
      daemon.close();
      await flushAsync();
      clearChanged();
      standardGroupBrowser.sent.length = 0;

      // Cross-pod user PUT + PG NOTIFY delivered to Pod B (simulated with currentPodId='pod-b'), while same pod skips duplicate!
      const userPutRes = await app.request('/api/session-identities', {
        method: 'PUT',
        headers: { Authorization: bearer(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'user', content: 'Cross-pod user update' }),
      });
      expect(userPutRes.status).toBe(200);
      await flushAsync();
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: false, source: 'web' }),
      ]);
      expect(changedOf(standardGroupBrowser)).toHaveLength(0);

      const userNotify = [...mem.notifications].reverse().find(
        (n) => n.channel === SESSION_IDENTITY_NOTIFY_CHANNEL && n.payload.includes('"scope":"user"') && n.payload.includes('"deleted":false'),
      );
      expect(userNotify).toBeTruthy();

      // Same-pod NOTIFY is skipped (no duplicate)
      clearChanged();
      await handleSessionIdentityNotifyPayload(mem.db, userNotify!.payload);
      expect(changedOf(ownerBrowser)).toHaveLength(0);

      // Remote-pod NOTIFY ('pod-b') delivers USER CHANGED even with daemon offline, and keeps standardGroup isolated
      await handleSessionIdentityNotifyPayload(mem.db, userNotify!.payload, 'pod-b');
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: false, source: 'web' }),
      ]);
      expect(changedOf(standardGroupBrowser)).toHaveLength(0);

      // Remote-pod USER DELETE NOTIFY + offline-daemon PROJECT NOTIFY both deliver to open owner browser
      const userDelRes = await app.request('/api/session-identities?scope=user', {
        method: 'DELETE',
        headers: { Authorization: bearer() },
      });
      expect(userDelRes.status).toBe(200);
      await flushAsync();
      const userDelNotify = [...mem.notifications].reverse().find(
        (n) => n.channel === SESSION_IDENTITY_NOTIFY_CHANNEL && n.payload.includes('"scope":"user"') && n.payload.includes('"deleted":true'),
      );
      expect(userDelNotify).toBeTruthy();

      clearChanged();
      await handleSessionIdentityNotifyPayload(mem.db, userDelNotify!.payload, 'pod-b');
      await handleSessionIdentityNotifyPayload(mem.db, upsertNotifyPayload, 'pod-b');
      expect(changedOf(ownerBrowser)).toEqual([
        expect.objectContaining({ scope: 'user', scopeKey: '', deleted: true }),
        expect.objectContaining({ scope: 'project', scopeKey: CANONICAL_PROJECT, deleted: false }),
      ]);
      expect(changedOf(standardGroupBrowser)).toHaveLength(0);
      standardGroupBrowser.close();
    } finally {
      ownerBrowser.close();
      crossAccountBrowser.close();
      viewerShareBrowser.close();
      serverParticipantBrowser.close();
      sessionParticipantBrowser.close();
    }
  });

  it('rejects USER_REPORT and PROJECT_REPORT (upsert and delete) from shared or machine-group-contributed hosts while preserving unshared host sync', async () => {
    const sharedSrvId = uid('srv-shared-report');
    const contribSrvId = uid('srv-contrib-report');
    const siblingSrvId = uid('srv-exclusive-sibling');
    const mem = makeMemDb({
      ownerUserId: 'user-1',
      serverShares: [{
        id: 'share-1',
        serverId: sharedSrvId,
        targetUserId: 'part-1',
        role: 'participant',
        targetKind: 'server',
      }],
      contributedServerIds: [contribSrvId],
    });

    const sharedDaemon = await trackConnectDaemon(sharedSrvId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const contribDaemon = await trackConnectDaemon(contribSrvId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });
    const siblingDaemon = await trackConnectDaemon(siblingSrvId, mem.db, {
      sessions: [{ name: 'deck_imcodes_brain', project: 'imcodes', projectId: CANONICAL_PROJECT }],
    });

    const ownerBrowser = new MockDaemonWs();
    ownerBrowser.localContent.clear();
    ownerBrowser.sent.length = 0;
    WsBridge.get(siblingSrvId).handleBrowserConnection(ownerBrowser as never, 'user-1', mem.db);

    try {
      // Seed baseline canonical profiles from the unshared exclusive sibling daemon first
      siblingDaemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'Baseline exclusive user',
        source: 'mcp',
      })));
      siblingDaemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.PROJECT_REPORT,
        scopeKey: CANONICAL_PROJECT,
        content: 'Baseline exclusive project',
        source: 'mcp',
      })));
      await flushAsync();

      expect(mem.profiles.get('user-1\0user\0')?.content).toBe('Baseline exclusive user');
      expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Baseline exclusive project');

      const resetTracking = () => {
        siblingDaemon.sent.length = 0;
        ownerBrowser.sent.length = 0;
        mem.notifications.length = 0;
      };

      // Shared and contributed daemons attempting USER_REPORT / PROJECT_REPORT (upsert and delete) MUST be blocked
      for (const blockedDaemon of [sharedDaemon, contribDaemon]) {
        resetTracking();
        blockedDaemon.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.USER_REPORT,
          content: 'Shared host hijack user',
          source: 'mcp',
        })));
        blockedDaemon.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.USER_REPORT,
          deleted: true,
          source: 'mcp',
        })));
        blockedDaemon.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.PROJECT_REPORT,
          scopeKey: CANONICAL_PROJECT,
          content: 'Shared host hijack project',
          source: 'mcp',
        })));
        blockedDaemon.emit('message', Buffer.from(JSON.stringify({
          type: SESSION_IDENTITY_WS.PROJECT_REPORT,
          scopeKey: CANONICAL_PROJECT,
          deleted: true,
          source: 'mcp',
        })));
        await flushAsync();

        expect(mem.profiles.get('user-1\0user\0')?.content).toBe('Baseline exclusive user');
        expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)?.content).toBe('Baseline exclusive project');
        expect(siblingDaemon.sent.filter((m) => m.type === SESSION_IDENTITY_WS.PUSH)).toHaveLength(0);
        expect(ownerBrowser.sent.filter((m) => m.type === SESSION_IDENTITY_WS.CHANGED)).toHaveLength(0);
        expect(mem.notifications.filter((n) => n.channel === SESSION_IDENTITY_NOTIFY_CHANNEL)).toHaveLength(0);
      }

      // Unshared exclusive sibling daemon updates still persist, notify, and broadcast normally
      resetTracking();
      siblingDaemon.emit('message', Buffer.from(JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'Updated exclusive user',
        source: 'mcp',
      })));
      await flushAsync();
      expect(mem.profiles.get('user-1\0user\0')?.content).toBe('Updated exclusive user');
      expect(ownerBrowser.sent.filter((m) => m.type === SESSION_IDENTITY_WS.CHANGED && m.scope === 'user')).toHaveLength(1);
    } finally {
      ownerBrowser.close();
      sharedDaemon.close();
      contribDaemon.close();
      siblingDaemon.close();
    }
  });
});
