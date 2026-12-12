import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import * as sharedMachineAuthority from '../src/share/shared-machine-authority.js';
import { serverRoutes, publishLatestSharedContextRuntimeConfigForUser } from '../src/routes/server.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  DaemonPodRebalancer,
  SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
  type RebalanceBridgeTarget,
} from '../src/ws/daemon-pod-rebalance.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
  SHARED_CONTEXT_RUNTIME_BACKENDS,
  SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL,
  SHARED_CONTEXT_RUNTIME_CONFIG_MSG,
} from '../../shared/shared-context-runtime-config.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { USER_STATUS } from '../../shared/user-status.js';

const SIGNING_KEY = 'shared-context-server-proxy-signing-key-32';
const DAEMON_TOKEN = 'daemon-token-secret';
const CTRL_TOKEN = 'ctrl-token-secret';

function createFakeServerEnv(opts: { sharedHost?: boolean } = {}) {
  const sendCalls: Array<{ serverId: string; payload: string }> = [];
  let persistedRuntimeConfig: Record<string, unknown> | null = {
    modelSelectionMode: 'auto',
    primaryContextBackend: 'codex-sdk',
    primaryContextModel: 'gpt-6-luna',
    memoryRecallMinScore: 0.4,
    memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
  };
  const prefs = new Map<string, string>();
  const servers = new Map<string, Record<string, unknown>>([
    ['srv-1', { id: 'srv-1', name: 'Node 1', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(DAEMON_TOKEN), node_role: NODE_ROLE.FULL, revoked_at: null, status: 'online' }],
    ['srv-2', { id: 'srv-2', name: 'Node 2', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('tok-2'), node_role: NODE_ROLE.FULL, revoked_at: null, status: 'online' }],
    ['srv-ctrl', { id: 'srv-ctrl', name: 'Controlled', user_id: 'owner-1', team_id: null, token_hash: sha256Hex(CTRL_TOKEN), node_role: NODE_ROLE.CONTROLLED, revoked_at: null, status: 'online' }],
  ]);

  vi.spyOn(WsBridge, 'get').mockImplementation((serverId: string) => ({
    sendToDaemon: (payload: string) => {
      sendCalls.push({ serverId, payload });
      return true;
    },
    getSupportedSharedContextRuntimeBackends: () => [...SHARED_CONTEXT_RUNTIME_BACKENDS],
  }) as unknown as WsBridge);

  const db = {
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM servers WHERE id = $1 AND token_hash = $2')) {
        const [id, hash] = params as [string, string];
        const row = servers.get(id);
        return row && row.token_hash === hash
          ? ({ ...row, owner_status: USER_STATUS.ACTIVE } as unknown as T)
          : null;
      }
      if (s.includes('FROM servers WHERE id = $1')) {
        const [id] = params as [string];
        const row = servers.get(id);
        return row ? ({ ...row, owner_status: USER_STATUS.ACTIVE } as unknown as T) : null;
      }
      if (s.includes('FROM users WHERE id = $1')) {
        const [id] = params as [string];
        if (id === 'owner-1' || id === 'user-bob') {
          return { id, status: USER_STATUS.ACTIVE, sessions_valid_after: 0 } as unknown as T;
        }
        return null;
      }
      if (s.includes('SELECT shared_context_runtime_config FROM servers WHERE id = $1')) {
        return { shared_context_runtime_config: persistedRuntimeConfig ? JSON.stringify(persistedRuntimeConfig) : null } as unknown as T;
      }
      if (s.includes('FROM user_prefs WHERE user_id = $1 AND key = $2')) {
        const [uid, key] = params as [string, string];
        const val = prefs.get(`${uid}:${key}`);
        return val !== undefined ? ({ value: val } as unknown as T) : null;
      }
      if (s.includes('FROM server_shares')) {
        if (opts.sharedHost && params[0] === 'srv-1' && params[1] === 'user-bob') {
          return { id: 'share-1' } as unknown as T;
        }
        return null;
      }
      return null;
    },
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM servers WHERE user_id = $1')) {
        const [uid] = params as [string];
        return [...servers.values()].filter((r) => r.user_id === uid) as unknown as T[];
      }
      if (opts.sharedHost && s.includes('FROM server_shares')) {
        return [{ shared: true }] as unknown as T[];
      }
      return [] as T[];
    },
    async execute(): Promise<{ changes: number }> {
      return { changes: 1 };
    },
    async exec(): Promise<void> {},
  } as unknown as Database;

  const env = {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: 'a'.repeat(32),
    TRUSTED_PROXIES: '',
    SERVER_URL: 'http://localhost',
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = env;
    await next();
  });
  app.route('/api/server', serverRoutes);

  return {
    app,
    db,
    env,
    sendCalls,
    setPersisted: (next: Record<string, unknown> | null) => { persistedRuntimeConfig = next; },
  };
}

function userBearer(userId = 'owner-1') {
  return signJwt({ sub: userId, role: 'owner', type: ACCOUNT_SESSION_JWT_TYPE }, SIGNING_KEY, 300);
}

describe('server shared-context server-proxy & enterprise plugin hooks', () => {
  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('merges plugin resolveSharedContextRuntimeConfig override and downgrades for legacy daemons lacking server-proxy', async () => {
    const ctx = createFakeServerEnv();
    const resolveSharedContextRuntimeConfig = vi.fn().mockResolvedValue({
      primaryContextBackend: 'server-proxy',
      primaryContextModel: 'org-gpt-4o-mini',
      backupContextBackend: 'claude-code-sdk',
      backupContextModel: 'haiku',
    });
    __setLoadedEnterpriseServerPluginForTests({
      resolveSharedContextRuntimeConfig,
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    // User endpoint returns merged config preserving explicit modelSelectionMode='manual' when override sets model fields.
    const userRes = await ctx.app.request('/api/server/srv-1/shared-context/runtime-config', {
      headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
    });
    expect(userRes.status).toBe(200);
    await expect(userRes.json()).resolves.toMatchObject({
      snapshot: {
        effective: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'server-proxy',
          primaryContextModel: 'org-gpt-4o-mini',
          backupContextBackend: 'claude-code-sdk',
          backupContextModel: 'haiku',
        },
      },
    });

    // Daemon advertising server-proxy receives canonical server-proxy config.
    const modernRes = await ctx.app.request('/api/server/srv-1/shared-context/runtime-config/daemon', {
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.HTTP_BACKENDS_HEADER]: SHARED_CONTEXT_RUNTIME_BACKENDS.join(','),
      },
    });
    expect(modernRes.status).toBe(200);
    await expect(modernRes.json()).resolves.toMatchObject({
      config: {
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'org-gpt-4o-mini',
      },
    });

    // Legacy daemon without capability header falls back to supported backup (claude-code-sdk / haiku).
    const legacyRes = await ctx.app.request('/api/server/srv-1/shared-context/runtime-config/daemon', {
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.HTTP_BACKENDS_HEADER]: LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS.join(','),
      },
    });
    expect(legacyRes.status).toBe(200);
    await expect(legacyRes.json()).resolves.toMatchObject({
      config: {
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'haiku',
      },
    });

    // Hook errors gracefully fall back to persisted config instead of failing GET.
    resolveSharedContextRuntimeConfig.mockRejectedValueOnce(new Error('plugin boom'));
    const fallbackRes = await ctx.app.request('/api/server/srv-1/shared-context/runtime-config', {
      headers: { Authorization: `Bearer ${userBearer('owner-1')}` },
    });
    expect(fallbackRes.status).toBe(200);
    await expect(fallbackRes.json()).resolves.toMatchObject({
      snapshot: {
        effective: {
          primaryContextBackend: 'codex-sdk',
          primaryContextModel: 'gpt-6-luna',
        },
      },
    });
  });

  it('publishLatestSharedContextRuntimeConfigForUser pushes effective config only to user FULL daemons', async () => {
    const ctx = createFakeServerEnv();
    __setLoadedEnterpriseServerPluginForTests({
      resolveSharedContextRuntimeConfig: vi.fn().mockResolvedValue({
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      }),
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    await publishLatestSharedContextRuntimeConfigForUser(ctx.db, 'owner-1');
    expect(ctx.sendCalls.map((c) => c.serverId).sort()).toEqual(['srv-1', 'srv-2']);
    for (const call of ctx.sendCalls) {
      expect(JSON.parse(call.payload)).toMatchObject({
        type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
        config: {
          primaryContextBackend: 'server-proxy',
          primaryContextModel: 'default',
        },
      });
    }
  });

  it('enforces auth, shared-host authority, input bounds, 503 failover statuses, and returns text on POST compress-proxy', async () => {
    const ctx = createFakeServerEnv();
    const runServerTextCompletion = vi.fn().mockResolvedValue({ text: 'Compressed summary', model: 'org-gpt-4o-mini' });

    // Unauthenticated rejected 401
    expect((await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'memory_compression', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    })).status).toBe(401);

    // Controlled node forbidden 403
    expect((await ctx.app.request('/api/server/srv-ctrl/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CTRL_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'memory_compression', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    })).status).toBe(403);

    // No plugin hook -> 503 compression_proxy_unavailable
    const noHook = await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'memory_compression', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    });
    expect(noHook.status).toBe(503);
    await expect(noHook.json()).resolves.toEqual({ error: 'compression_proxy_unavailable' });

    __setLoadedEnterpriseServerPluginForTests({
      runServerTextCompletion,
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    // Validation bounds -> 400 invalid_body
    expect((await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'unknown_purpose', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    })).status).toBe(400);
    expect((await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cloud_doc_summary', systemPrompt: '', userPrompt: 'usr', maxTokens: 64 }),
    })).status).toBe(400);

    // Plugin throws -> 503 instead of 500
    runServerTextCompletion.mockRejectedValueOnce(new Error('upstream timeout'));
    const threw = await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cloud_doc_summary', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 120 }),
    });
    expect(threw.status).toBe(503);
    await expect(threw.json()).resolves.toEqual({ error: 'compression_proxy_unavailable' });

    // Plugin returns null -> 503
    runServerTextCompletion.mockResolvedValueOnce(null);
    const nulled = await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cloud_doc_summary', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 120 }),
    });
    expect(nulled.status).toBe(503);

    // Normal FULL daemon succeeds -> 200
    const okRes = await ctx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, [SERVER_ID_HEADER]: 'srv-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cloud_doc_summary', systemPrompt: 'sys', userPrompt: 'doc text', maxTokens: 120 }),
    });
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toEqual({ text: 'Compressed summary', model: 'org-gpt-4o-mini' });
    expect(runServerTextCompletion).toHaveBeenLastCalledWith(ctx.db, {
      userId: 'owner-1',
      serverId: 'srv-1',
      purpose: 'cloud_doc_summary',
      systemPrompt: 'sys',
      userPrompt: 'doc text',
      maxTokens: 120,
    });

    // Shared host blocks absent authority header (403) and delegates participant actorUserId when header present (200).
    const sharedCtx = createFakeServerEnv({ sharedHost: true });
    __setLoadedEnterpriseServerPluginForTests({
      runServerTextCompletion,
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    const blockedShared = await sharedCtx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'memory_compression', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    });
    expect(blockedShared.status).toBe(403);

    vi.spyOn(sharedMachineAuthority, 'resolveSharedMachineAuthority').mockResolvedValueOnce({
      kind: 'participant',
      actorUserId: 'user-bob',
      sessionName: 'main',
      rootSessionName: 'main',
      projectName: 'proj',
      tokenHash: 'hash',
      grantCreatedAt: Date.now(),
      shareTarget: { kind: 'server', serverId: 'srv-1' },
    } as never);
    const participantRes = await sharedCtx.app.request('/api/server/srv-1/shared-context/compress-proxy', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_MACHINE_AUTHORITY_HEADER]: 'participant-authority-grant',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ purpose: 'memory_compression', systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 64 }),
    });
    expect(participantRes.status).toBe(200);
    expect(runServerTextCompletion).toHaveBeenLastCalledWith(sharedCtx.db, expect.objectContaining({
      userId: 'user-bob',
      serverId: 'srv-1',
    }));
  });

  it('drops undeclared backups for single-backend HTTP/WS daemons and pushes runtime config cross-pod', async () => {
    const ctx = createFakeServerEnv();
    __setLoadedEnterpriseServerPluginForTests({
      resolveSharedContextRuntimeConfig: vi.fn().mockResolvedValue({
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-6-luna',
      }),
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    // 1. Single-backend HTTP pull header ['openclaw'] adapts backup onto declared 'openclaw' (never codex-sdk)
    //    AND survives real JSON round-trip + daemon normalizeSharedContextRuntimeConfig!
    const openclawPull = await ctx.app.request('/api/server/srv-1/shared-context/runtime-config/daemon', {
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.HTTP_BACKENDS_HEADER]: 'openclaw',
      },
    });
    expect(openclawPull.status).toBe(200);
    const openclawPullRaw = await openclawPull.text();
    const openclawPullBody = JSON.parse(openclawPullRaw) as { config: Record<string, unknown> };
    expect(openclawPullBody.config).toMatchObject({
      primaryContextBackend: 'openclaw',
      primaryContextModel: 'default',
      backupContextBackend: 'openclaw',
      backupContextModel: 'default',
    });
    const { normalizeSharedContextRuntimeConfig } = await import('../../shared/shared-context-runtime-config.js');
    const receiverNormalizedHttp = normalizeSharedContextRuntimeConfig(openclawPullBody.config as never);
    expect(receiverNormalizedHttp.primaryContextBackend).toBe('openclaw');
    expect(receiverNormalizedHttp.backupContextBackend).toBe('openclaw');

    // 2. Real WsBridge instances registered in WsBridge.instances:
    //    - CLOSING socket (readyState=2, no throw on send) MUST be skipped by isFullDaemonConnected/sendToDaemon/sendToOneOnlineUserDaemon
    //    - OPEN socket whose async safeSend callback reports an error MUST return false & skip to next candidate
    //    - throwing socket MUST return false
    //    - healthy OPEN socket (readyState=1) receives adapted ['openclaw'] config and preserves it after JSON round-trip!
    vi.mocked(WsBridge.get).mockRestore();
    WsBridge.disposeAll();
    const sentFrames: string[] = [];
    const closingWs = { readyState: 2, send: vi.fn() };
    const asyncErrWs = {
      readyState: 1,
      send: vi.fn((_msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
        const cb = typeof _optsOrCb === 'function' ? _optsOrCb as (err?: Error) => void : maybeCb;
        queueMicrotask(() => cb?.(new Error('async EPIPE')));
      }),
    };
    const badWs = { readyState: 1, send: vi.fn(() => { throw new Error('broken pipe'); }) };
    const goodWs = {
      readyState: 1,
      send: vi.fn((msg: string, _optsOrCb?: unknown, maybeCb?: (err?: Error) => void) => {
        sentFrames.push(msg);
        const cb = typeof _optsOrCb === 'function' ? _optsOrCb as (err?: Error) => void : maybeCb;
        queueMicrotask(() => cb?.());
      }),
    };
    const bClosing = WsBridge.get('srv-closing');
    (bClosing as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
    (bClosing as unknown as { daemonWs: unknown }).daemonWs = closingWs;
    (bClosing as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    expect(bClosing.isFullDaemonConnected()).toBe(false);
    expect(bClosing.sendToDaemon(JSON.stringify({ type: 'ping' }))).toBe(false);
    expect(closingWs.send).not.toHaveBeenCalled();

    const bAsyncErr = WsBridge.get('srv-async-err');
    (bAsyncErr as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
    (bAsyncErr as unknown as { daemonWs: unknown }).daemonWs = asyncErrWs;
    (bAsyncErr as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    expect(await bAsyncErr.sendToDaemonLiveAsync(JSON.stringify({ type: 'ping' }))).toBe(false);

    // Timeout on write callback reports 'uncertain' for outcome-aware callers while boolean sendToDaemonLiveAsync returns false for config pushes.
    const bTimeout = WsBridge.get('srv-timeout');
    (bTimeout as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
    (bTimeout as unknown as { daemonWs: unknown }).daemonWs = { readyState: 1, send: vi.fn() };
    (bTimeout as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    expect(await bTimeout.sendToDaemonLiveWithOutcome(JSON.stringify({ type: 'ping' }), 20)).toBe('uncertain');
    expect(await bTimeout.sendToDaemonLiveAsync(JSON.stringify({ type: 'ping' }), 20)).toBe(false);

    const b1 = WsBridge.get('srv-fail');
    (b1 as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
    (b1 as unknown as { daemonWs: unknown }).daemonWs = badWs;
    (b1 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    expect(b1.sendToDaemon(JSON.stringify({ type: 'ping' }))).toBe(false);

    const b2 = WsBridge.get('srv-ok');
    (b2 as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string; supportedSharedContextRuntimeBackends: string[] })
      .authenticated = true;
    (b2 as unknown as { daemonWs: unknown }).daemonWs = goodWs;
    (b2 as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    (b2 as unknown as { supportedSharedContextRuntimeBackends: string[] }).supportedSharedContextRuntimeBackends = ['openclaw'];

    // sendToOneOnlineUserDaemon skips bClosing (CLOSING), bAsyncErr (async write cb error), & b1 (sync throw -> false) and delivers to b2!
    const picked = await WsBridge.sendToOneOnlineUserDaemon(
      ['srv-closing', 'srv-async-err', 'srv-fail', 'srv-ok'],
      SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
      {
        config: {
          modelSelectionMode: 'manual',
          primaryContextBackend: 'server-proxy',
          primaryContextModel: 'default',
          backupContextBackend: 'codex-sdk',
          backupContextModel: 'gpt-6-luna',
          memoryRecallMinScore: 0.4,
          memoryScoringWeights: { similarity: 0.4, recency: 0.25, frequency: 0.15, project: 0.2 },
          enablePersonalMemorySync: true,
        },
      },
    );
    expect(picked).toBe('srv-ok');
    expect(sentFrames).toHaveLength(1);
    const wsCfg = JSON.parse(sentFrames[0]!).config as Record<string, unknown>;
    expect(wsCfg).toMatchObject({
      primaryContextBackend: 'openclaw',
      primaryContextModel: 'default',
      backupContextBackend: 'openclaw',
      backupContextModel: 'default',
    });
    const receiverNormalizedWs = normalizeSharedContextRuntimeConfig(wsCfg as never);
    expect(receiverNormalizedWs.primaryContextBackend).toBe('openclaw');
    expect(receiverNormalizedWs.backupContextBackend).toBe('openclaw');
    WsBridge.disposeAll();

    // 3. Cross-pod 2-Pod single owner FULL daemon runtime config push:
    //    Pod A has NO local sockets; Pod B holds srv-1 live socket via PG LISTEN/NOTIFY.
    const notifies: Array<{ channel: string; payload: string }> = [];
    const podBDaemonMsgs: string[] = [];
    const podBBridge: RebalanceBridgeTarget = {
      rebalanceDaemonConnection: () => false,
      isFullDaemonConnected: () => true,
      sendToDaemon: (msg: string) => { podBDaemonMsgs.push(msg); return true; },
    };
    const fakePgClients: Array<{ emitNotification: (ch: string, payload: string) => void }> = [];
    const podBRebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      findBridge: (id) => (id === 'srv-1' ? podBBridge : undefined),
      pgClientFactory: () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const client = {
          connect: async () => {},
          query: async () => ({ rows: [] }),
          end: async () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
          },
          emitNotification: (channel: string, payload: string) => {
            for (const fn of listeners.get('notification') ?? []) fn({ channel, payload });
          },
        };
        fakePgClients.push(client);
        return client;
      },
    });
    const podADb = {
      queryOne: ctx.db.queryOne.bind(ctx.db),
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT pg_notify')) {
          notifies.push({ channel: String(params[0]), payload: String(params[1]) });
          for (const c of fakePgClients) c.emitNotification(String(params[0]), String(params[1]));
          return [];
        }
        return ctx.db.query(sql, params);
      },
      execute: ctx.db.execute.bind(ctx.db),
      exec: ctx.db.exec.bind(ctx.db),
    } as unknown as Database;
    await podBRebalancer.start('postgres://pod-b.local/imcodes', podADb);
    const podARebalancer = {
      isPgListening: () => true,
      publishSharedContextRuntimeConfigPush: async (dbArg: Database, input: { userId: string; serverIds: string[] }) => {
        const tmp = new DaemonPodRebalancer({ podId: () => 'pod-a' });
        return tmp.publishSharedContextRuntimeConfigPush(dbArg, input);
      },
    };

    await publishLatestSharedContextRuntimeConfigForUser(podADb, 'owner-1', {
      findBridge: () => undefined, // Pod A holds no local socket!
      rebalancer: podARebalancer as unknown as DaemonPodRebalancer,
    });
    await vi.waitFor(() => expect(podBDaemonMsgs).toHaveLength(1));
    expect(notifies.some((n) => n.channel === SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL)).toBe(true);
    expect(JSON.parse(podBDaemonMsgs[0]!)).toMatchObject({
      type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
      config: {
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      },
    });

    // 4. Local OPEN WsBridge reporting async write completion error MUST NOT short-circuit; falls back cross-pod!
    podBDaemonMsgs.length = 0;
    notifies.length = 0;
    WsBridge.disposeAll();
    const bLocalAsyncErr = WsBridge.get('srv-1');
    (bLocalAsyncErr as unknown as { authenticated: boolean; daemonWs: unknown; daemonNodeRole: string }).authenticated = true;
    (bLocalAsyncErr as unknown as { daemonWs: unknown }).daemonWs = asyncErrWs;
    (bLocalAsyncErr as unknown as { daemonNodeRole: string }).daemonNodeRole = NODE_ROLE.FULL;
    await publishLatestSharedContextRuntimeConfigForUser(podADb, 'owner-1', {
      findBridge: (id) => (id === 'srv-1' ? bLocalAsyncErr : undefined),
      rebalancer: podARebalancer as unknown as DaemonPodRebalancer,
    });
    await vi.waitFor(() => expect(podBDaemonMsgs).toHaveLength(1));
    expect(notifies.some((n) => n.channel === SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL)).toBe(true);
    WsBridge.disposeAll();
    await podBRebalancer.stop();
  });
});
