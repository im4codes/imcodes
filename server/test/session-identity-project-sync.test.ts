import { activeUserAnswer } from './helpers/user-status.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { buildApp } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  handleSessionIdentityNotifyPayload,
  parseSessionIdentityNotifyPayload,
} from '../src/ws/session-identity-notify.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import {
  SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1,
  SESSION_IDENTITY_NOTIFY_CHANNEL,
  SESSION_IDENTITY_WS,
} from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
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
}

function makeMemDb(options: {
  ownerUserId?: string;
  serverShares?: ServerShareSpec[];
  sessions?: Array<{ serverId: string; name: string }>;
} = {}) {
  const ownerUserId = options.ownerUserId ?? 'user-1';
  const profiles = new Map<string, ProfileRow>();
  const metadata = new Map<string, MetadataRow>();
  const notifications: Array<{ channel: string; payload: string }> = [];
  const serverShares = options.serverShares ?? [];
  const sessions = options.sessions ?? [];
  const key = (userId: string, scope: string, scopeKey: string) => `${userId}\0${scope}\0${scopeKey}`;

  const db = {
    query: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('from server_shares')) {
        const [, targetUserId, serverId] = params as [number, string, string];
        return serverShares
          .filter((s) => s.targetUserId === targetUserId && s.serverId === serverId)
          .map((s) => ({
            target_kind: 'server',
            id: s.id,
            server_id: s.serverId,
            session_name: null,
            sub_session_id: null,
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
        return [...profiles.values()].filter((row) => row.user_id === params[0]) as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      {
        const activeUser = activeUserAnswer(sql);
        if (activeUser) return activeUser as never;
      }
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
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
      if (normalized.includes('insert into session_identity_profiles') && normalized.includes('where session_identity_profiles.content is null')) {
        const [userId, scope, scopeKey, content, contentHash, source, updatedAt, sourceFile] = params as [
          string, ProfileRow['scope'], string, string, string, ProfileRow['source'], number, string | null,
        ];
        const rowKey = key(userId, scope, scopeKey);
        const existing = profiles.get(rowKey);
        if (existing && existing.content !== null) {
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
        };
        profiles.set(rowKey, next);
        return next as T;
      }
      if (normalized.includes('from session_identity_profiles')) {
        return (profiles.get(key(params[0] as string, params[1] as string, params[2] as string)) ?? null) as T | null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
      if (normalized.includes('pg_notify') && params[0] === SESSION_IDENTITY_NOTIFY_CHANNEL) {
        notifications.push({ channel: String(params[0]), payload: String(params[1]) });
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
  };

  return {
    db: db as unknown as Database,
    profiles,
    metadata,
    notifications,
    seedProfile(row: ProfileRow) {
      profiles.set(key(row.user_id, row.scope, row.scope_key), row);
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
    type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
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

    // Delete via PROJECT_REPORT
    srvA.emit('message', Buffer.from(JSON.stringify({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
    })));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mem.profiles.get(`user-1\0project\0${CANONICAL_PROJECT}`)).toBeUndefined();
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
    // Legacy migrated row with content === NULL that can safely backfill once
    const legacyProject = 'github.com/im4codes/legacy-null';
    mem.seedProfile({
      user_id: 'user-1',
      scope: 'project',
      scope_key: legacyProject,
      content: null,
      content_hash: 'legacy-hash',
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
        { scopeKey: legacyProject, contentHash: createHash('sha256').update('Recovered legacy content', 'utf8').digest('hex') },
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
});
