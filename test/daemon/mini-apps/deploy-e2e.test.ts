import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  MINI_APPS_API_PATH,
  MINI_APPS_MANIFEST_VERSION,
  MINI_APPS_WS_MESSAGE_TYPES,
} from '../../../shared/mini-apps.js';
import { MiniAppsRuntimeManager } from '../../../src/daemon/mini-apps/index.js';
import { executeMiniAppsRpc } from '../../../src/daemon/mini-apps/local-ipc.js';
import { createMiniAppsMcpToolHandler } from '../../../src/daemon/mini-apps/mcp-tools.js';
import { handleMiniAppsWsRpcRequest } from '../../../src/daemon/mini-apps/ws-handler.js';
import { runMiniAppsCli } from '../../../src/cli/mini-apps.js';
import type { Env } from '../../../server/src/env.js';
import type { Database } from '../../../server/src/db/client.js';
import { signJwt } from '../../../server/src/security/crypto.js';
import { miniAppsRoutes, setMiniAppsRouteDepsForTests } from '../../../server/src/routes/mini-apps.js';
import {
  __clearPendingMiniAppsRpcsForTests,
  __pendingMiniAppsRpcCountForTests,
  forwardMiniAppsRpc,
  handleMiniAppsWsMessage,
} from '../../../server/src/ws/mini-apps-rpc.js';
import { activeUserAnswer } from '../../../server/test/helpers/user-status.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const BOT_KEY = 'test-bot-encryption-key-32chars!!';

function buildHealthyServerCode(version: string): string {
  return `
import http from 'node:http';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT);
http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)} }));
    return;
  }
  res.writeHead(404); res.end('not found');
}).listen(port, host);
`;
}

function makeTestServerDb(): Database {
  const servers = new Map<string, { id: string; user_id: string; name: string; node_role: string; revoked_at: number | null }>([
    ['srv-src', { id: 'srv-src', user_id: 'owner-1', name: 'Source Box', node_role: 'full', revoked_at: null }],
    ['srv-target', { id: 'srv-target', user_id: 'owner-1', name: 'Always-On PC', node_role: 'full', revoked_at: null }],
  ]);
  return {
    query: async <T = unknown>(sql: string): Promise<T[]> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return [activeUser as T];
      return [];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as T;
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('select node_role, revoked_at from servers where id')) {
        const srv = servers.get(String(params[0] ?? ''));
        return srv ? ({ node_role: srv.node_role, revoked_at: srv.revoked_at } as T) : null;
      }
      if (s.includes('from servers')) {
        const srv = servers.get(String(params[0] ?? ''));
        if (!srv) return null;
        return {
          id: srv.id,
          user_id: srv.user_id,
          name: srv.name,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: 'active',
          actor_status: 'active',
          status: 'active',
        } as T;
      }
      if (s.includes('from users where id')) {
        return { id: String(params[0]), is_admin: false, status: 'active' } as T;
      }
      return null;
    },
    execute: async () => 1,
  } as unknown as Database;
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    PUBLIC_URL: 'https://test.im.codes',
    COOKIE_DOMAIN: '',
    ENVIRONMENT: 'test',
  } as unknown as Env;
}

function buildMiniAppsHttpApp(env: Env): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, env);
    await next();
  });
  app.route(MINI_APPS_API_PATH, miniAppsRoutes);
  return app;
}

describe('Mini-Apps Phase 3 full in-process HTTP + WS + Daemon E2E deploy chain', () => {
  const prevHome = process.env.IMCODES_HOME;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    setMiniAppsRouteDepsForTests(null);
    __clearPendingMiniAppsRpcsForTests();
    globalThis.fetch = origFetch;
    vi.unstubAllGlobals();
    if (prevHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevHome;
  });

  it('deploys through real Hono app.request, forwardMiniAppsRpc, handleMiniAppsWsRpcRequest, handleMiniAppsWsMessage, executeMiniAppsRpc (MCP + CLI), and Web API (ephemeral backup)', async () => {
    const sourceHome = mkdtempSync(join(tmpdir(), 'imcodes-ma-e2e-src-'));
    const targetHome = mkdtempSync(join(tmpdir(), 'imcodes-ma-e2e-dst-'));
    const fakeServerOrigin = 'http://127.0.0.1:19991';
    const ownerJwt = await signJwt({ sub: 'owner-1', typ: 'access' }, JWT_KEY, 3600);

    writeFileSync(
      join(sourceHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv-src',
        workerUrl: fakeServerOrigin,
        token: ownerJwt,
        serverName: 'Source Box',
        boundAt: Date.now(),
      }),
    );

    const bookmarkUpserts: Array<Record<string, unknown>> = [];

    process.env.IMCODES_HOME = sourceHome;
    const sourceManager = new MiniAppsRuntimeManager({
      minPort: 18740,
      maxPort: 18755,
      startupTimeoutMs: 6_000,
      stopGraceMs: 1_000,
      bookmarkSync: null,
    });
    await sourceManager.createApp({
      id: 'e2e-app',
      name: 'E2E App',
      version: '1.0.0',
      startImmediately: false,
      files: { 'server.mjs': buildHealthyServerCode('e2e-v1') },
    });

    process.env.IMCODES_HOME = targetHome;
    const targetManager = new MiniAppsRuntimeManager({
      minPort: 18760,
      maxPort: 18775,
      startupTimeoutMs: 6_000,
      stopGraceMs: 1_000,
      bookmarkSync: {
        getEndpoint: () => ({ serverId: 'srv-target', workerUrl: fakeServerOrigin, token: 'dst-tok' }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          bookmarkUpserts.push(body);
          return new Response(
            JSON.stringify({ ok: true, id: 'bm-e2e-1', bookmark: { id: 'bm-e2e-1', ...body } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });

    const serverApp = buildMiniAppsHttpApp(makeEnv(makeTestServerDb()));

    const attachDaemonBridge = (serverId: string, mgr: MiniAppsRuntimeManager, home: string) => ({
      isDaemonConnected: () => true,
      sendMiniAppsRpc: (params: Parameters<typeof forwardMiniAppsRpc>[2]) => forwardMiniAppsRpc(
        serverId,
        (serializedFrame) => {
          const parsedReq = JSON.parse(serializedFrame) as Record<string, unknown>;
          const link = {
            send: (reply: object) => {
              const serializedReply = JSON.stringify(reply);
              handleMiniAppsWsMessage(serverId, JSON.parse(serializedReply) as Record<string, unknown>);
            },
            trySend: (reply: object) => {
              const serializedReply = JSON.stringify(reply);
              handleMiniAppsWsMessage(serverId, JSON.parse(serializedReply) as Record<string, unknown>);
              return true;
            },
          };
          const saved = process.env.IMCODES_HOME;
          process.env.IMCODES_HOME = home;
          void handleMiniAppsWsRpcRequest(parsedReq, {
            getManager: () => mgr,
            getServerLink: () => link,
          }).finally(() => {
            process.env.IMCODES_HOME = saved;
          });
          return true;
        },
        params,
      ),
    });

    setMiniAppsRouteDepsForTests({
      getBridge: (serverId) => {
        if (serverId === 'srv-src') return attachDaemonBridge('srv-src', sourceManager, sourceHome);
        if (serverId === 'srv-target') return attachDaemonBridge('srv-target', targetManager, targetHome);
        return null;
      },
      requestDaemonRebalance: vi.fn(),
    });

    // Route calls targeting fakeServerOrigin into the real Hono serverApp.request; let loopback health probes hit real OS sockets.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(fakeServerOrigin)) {
        const rel = urlStr.slice(fakeServerOrigin.length);
        const headers = new Headers(init?.headers);
        if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${ownerJwt}`);
        return await serverApp.request(rel, { ...init, headers });
      }
      return await origFetch(input, init);
    }) as typeof fetch;

    try {
      // 1. Real MCP -> real executeMiniAppsRpc -> real Hono POST /api/mini-apps/deploy -> real forwardMiniAppsRpc -> real handleMiniAppsWsRpcRequest -> real handleMiniAppsWsMessage.
      process.env.IMCODES_HOME = sourceHome;
      const mcpHandler = createMiniAppsMcpToolHandler(
        { sessionName: 'deck_e2e_brain', isParticipantTurn: false } as never,
        { invokeRpc: (req) => executeMiniAppsRpc(sourceManager, req) },
      );
      const mcpRes = await mcpHandler({
        action: 'deploy_remote',
        appId: 'e2e-app',
        targetServerId: 'srv-target',
        preserveData: true,
        pinned: true,
      });
      expect(mcpRes, JSON.stringify(mcpRes)).toMatchObject({ status: 'ok' });
      const mcpDeploy = (mcpRes as unknown as { deploy: { runtime: { state: string; port: number }; bookmarkId: string; bookmarkSynced: boolean; manifest: { manifestVersion: number } } }).deploy;
      expect(mcpDeploy.runtime.state).toBe('healthy');
      expect(mcpDeploy.manifest.manifestVersion).toBe(MINI_APPS_MANIFEST_VERSION);
      expect(mcpDeploy.bookmarkId).toBe('bm-e2e-1');
      expect(mcpDeploy.bookmarkSynced).toBe(true);
      expect(__pendingMiniAppsRpcCountForTests()).toBe(0);

      // Verify target app actually serves live HTTP health on its assigned loopback port.
      const healthRes = await origFetch(`http://127.0.0.1:${mcpDeploy.runtime.port}/api/health`);
      expect(await healthRes.json()).toEqual({ ok: true, version: 'e2e-v1' });
      expect(bookmarkUpserts[bookmarkUpserts.length - 1]).toMatchObject({
        serverId: 'srv-target',
        port: mcpDeploy.runtime.port,
        pinned: true,
        managedAppId: 'e2e-app',
      });

      // 2. Real CLI -> real executeMiniAppsRpc -> same real server HTTP + WS pipeline.
      const cliRes = await runMiniAppsCli(
        ['deploy', 'e2e-app', '--server', 'srv-target', '--json'],
        { invokeRpc: (req) => executeMiniAppsRpc(sourceManager, req) },
      );
      expect(cliRes.exitCode, cliRes.stderr).toBe(0);
      const cliJson = JSON.parse(cliRes.stdout) as { ok: boolean; deploy: { upgraded: boolean; runtime: { state: string; port: number }; bookmarkSynced: boolean } };
      expect(cliJson.ok).toBe(true);
      expect(cliJson.deploy.upgraded).toBe(true);
      expect(cliJson.deploy.runtime.state).toBe('healthy');
      expect(cliJson.deploy.bookmarkSynced).toBe(true);

      // 3. Same wire sequence used by Web `deployMiniAppToTargetServer`: real POST /:appId/backup?serverId=srv-src&ephemeral=1 -> real POST /deploy?serverId=srv-target.
      const srcBackupsDir = join(sourceManager.store.getAppsRootDir(), '.backups');
      const bakRes = await serverApp.request('/api/mini-apps/e2e-app/backup?serverId=srv-src&ephemeral=1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      expect(bakRes.status).toBe(200);
      const bakBuf = Buffer.from(await bakRes.arrayBuffer());
      expect(bakBuf.byteLength).toBeGreaterThan(0);
      const depRes = await serverApp.request('/api/mini-apps/deploy?serverId=srv-target', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: 'e2e-app',
          archiveBase64: bakBuf.toString('base64'),
          preserveData: true,
          autoStart: true,
          pinned: true,
          startImmediately: true,
        }),
      });
      expect(depRes.status).toBe(200);
      const webWireJson = await depRes.json() as { ok: boolean; data: { upgraded: boolean; runtime: { state: string }; bookmarkSynced: boolean } };
      expect(webWireJson.ok).toBe(true);
      expect(webWireJson.data.upgraded).toBe(true);
      expect(webWireJson.data.runtime.state).toBe('healthy');
      expect(webWireJson.data.bookmarkSynced).toBe(true);
      expect(!existsSync(srcBackupsDir) || readdirSync(srcBackupsDir).length === 0).toBe(true);
      expect(__pendingMiniAppsRpcCountForTests()).toBe(0);
      expect(MINI_APPS_WS_MESSAGE_TYPES.DEPLOY).toBe('mini_apps.deploy');
    } finally {
      await sourceManager.stopAllApps();
      await targetManager.stopAllApps();
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  }, 45_000);
});
