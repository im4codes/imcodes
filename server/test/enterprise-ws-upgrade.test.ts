import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { type Socket } from 'node:net';
import { WebSocket, type WebSocketServer } from 'ws';
import { GLOBAL_TASK_WS_PATH } from '../../shared/global-task-mode.js';
import { ONLYOFFICE_DOC_WS_PATH } from '../../shared/cloud-docs.js';
import { REMOTE_VOICE_WS_PATH } from '../../shared/remote-voice.js';
import { REMOTE_DESKTOP_SIGNALING_PATH, REMOTE_DESKTOP_SERVER_ID_QUERY } from '../../shared/remote-desktop.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { EnterpriseServerPlugin, EnterpriseWsUpgradeContext } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { closeHttpServersWithBoundedDrain, setupWebSocketUpgrade } from '../src/index.js';

const ORIGIN = 'https://example.invalid';
const PATH = '/api/extensions/example/ws';
const db = {} as Database;
const env: Env = {
  DB: db,
  JWT_SIGNING_KEY: 'test-only-signing-key-for-local-fixtures',
  BOT_ENCRYPTION_KEY: '0123456789abcdef'.repeat(2),
  SERVER_URL: ORIGIN,
  ALLOWED_ORIGINS: ORIGIN,
  TRUSTED_PROXIES: '',
  NODE_ENV: 'production',
  DATABASE_URL: '',
  EMAIL_AUTH_ENABLED: 'false',
};

function plugin(hook?: EnterpriseServerPlugin['handleWsUpgrade']): EnterpriseServerPlugin {
  return {
    name: 'test-extension',
    schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
    registerRoutes: () => {},
    ...(hook ? { handleWsUpgrade: hook } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}

describe('enterprise WebSocket upgrade extension', () => {
  let httpServer: Server;
  let wss: WebSocketServer;
  let port: number;
  const sockets = new Set<Socket>();
  const clients = new Set<WebSocket>();

  beforeEach(async () => {
    httpServer = createServer();
    httpServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    wss = setupWebSocketUpgrade(httpServer, env);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    vi.useRealTimers();
    __setLoadedEnterpriseServerPluginForTests(null);
    for (const ws of clients) ws.terminate();
    for (const ws of wss.clients) ws.terminate();
    for (const socket of sockets) socket.destroy();
    clients.clear();
    await Promise.all([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
    ]);
  });

  function connect(path = PATH) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Origin: ORIGIN } });
    clients.add(ws);
    let connectionHeader: string | undefined;
    const result = new Promise<{ status?: number; reason?: string }>((resolve) => {
      ws.once('open', () => resolve({ status: 101 }));
      ws.once('unexpected-response', (_request, response) => {
        connectionHeader = response.headers.connection;
        response.resume();
        response.once('end', () => resolve({ status: response.statusCode, reason: response.statusMessage }));
      });
      ws.on('error', () => resolve({}));
    });
    return { ws, result, get connectionHeader() { return connectionHeader; } };
  }

  it.each([null, plugin()])('preserves the legacy unknown-path behavior with plugin %s', async (loaded) => {
    __setLoadedEnterpriseServerPluginForTests(loaded);
    expect(await connect().result).toEqual({});
    expect(wss.clients.size).toBe(0);
  });

  it('does not call the extension for any built-in path', async () => {
    const hook = vi.fn(() => true);
    __setLoadedEnterpriseServerPluginForTests(plugin(hook));
    const paths = [
      '/api/server/test-route/ws?ticket=invalid',
      '/api/server/test-route/tcp-tunnel',
      GLOBAL_TASK_WS_PATH,
      ONLYOFFICE_DOC_WS_PATH,
      REMOTE_VOICE_WS_PATH,
      `${REMOTE_DESKTOP_SIGNALING_PATH}?${REMOTE_DESKTOP_SERVER_ID_QUERY}=test-route&ticket=invalid`,
    ];
    for (const path of paths) {
      expect((await connect(path).result).status).toBe(401);
    }
    // A reserved path with missing routing data remains reserved, too.
    expect(await connect(REMOTE_DESKTOP_SIGNALING_PATH).result).toEqual({});
    expect(hook).not.toHaveBeenCalled();
  });

  it('closes an unclaimed upgrade and prevents later settlement', async () => {
    let context!: EnterpriseWsUpgradeContext;
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      context = ctx;
      return false;
    }));
    expect(await connect().result).toEqual({});
    expect(context.signal.aborted).toBe(true);
    expect(context.accept(() => {})).toBe(false);
    expect(context.reject(404)).toBe(false);
  });

  it('accepts once on the shared server, validates origins and exchanges frames', async () => {
    const acceptResults: boolean[] = [];
    let context!: EnterpriseWsUpgradeContext;
    const handled = vi.fn((ws: WebSocket) => {
      ws.on('message', (message) => ws.send(`echo:${message.toString()}`));
    });
    __setLoadedEnterpriseServerPluginForTests(plugin(async (ctx) => {
      context = ctx;
      if (!ctx.validateOrigin(ctx.request.headers.origin ?? '')) return ctx.reject(403);
      acceptResults.push(ctx.accept(handled), ctx.accept(handled), ctx.reject(403));
      return true;
    }));

    const { ws, result } = connect(PATH + '?key=example');
    expect(await result).toEqual({ status: 101 });
    expect(context.url.pathname).toBe(PATH);
    expect(context.url.searchParams.get('key')).toBe('example');
    expect(context.request.url).toBe(PATH + '?key=example');
    expect(context.db).toBe(db);
    expect(context.validateOrigin(ORIGIN)).toBe(true);
    expect(context.validateOrigin('https://other.invalid')).toBe(false);
    expect(acceptResults).toEqual([true, false, false]);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(wss.clients.has(handled.mock.calls[0]![0])).toBe(true);
    const reply = new Promise<string>((resolve) => ws.once('message', (data) => resolve(data.toString())));
    ws.send('hello');
    expect(await reply).toBe('echo:hello');

    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await closeHttpServersWithBoundedDrain({ httpServer, wss });
    await closed;
    expect(wss.clients.size).toBe(0);
  });

  it.each([
    [400, 'Bad Request'],
    [401, 'Unauthorized'],
    [403, 'Forbidden'],
    [404, 'Not Found'],
    [429, 'Too Many Requests'],
    [500, 'Internal Server Error'],
    [503, 'Service Unavailable'],
  ] as const)('writes %i %s once and prevents another settlement', async (status, reason) => {
    const results: boolean[] = [];
    const onConnection = vi.fn();
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      results.push(ctx.reject(status), ctx.reject(status), ctx.accept(onConnection));
      return true;
    }));
    const attempt = connect();
    expect(await attempt.result).toEqual({ status, reason });
    expect(attempt.connectionHeader).toBe('close');
    expect(results).toEqual([true, false, false]);
    expect(onConnection).not.toHaveBeenCalled();
    expect(wss.clients.size).toBe(0);
  });

  it.each(['claimed', 'sync throw', 'async throw'] as const)('fails closed on %s without settlement', async (mode) => {
    let context!: EnterpriseWsUpgradeContext;
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      context = ctx;
      if (mode === 'sync throw') throw new Error('fixture');
      if (mode === 'async throw') return Promise.reject(new Error('fixture'));
      return true;
    }));
    expect(await connect().result).toEqual({ status: 503, reason: 'Service Unavailable' });
    expect(context.signal.aborted).toBe(true);
    expect(context.accept(() => {})).toBe(false);
    expect(context.reject(503)).toBe(false);
  });

  it('closes an accepted connection cleanly if its handler throws', async () => {
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => ctx.accept(() => { throw new Error('fixture'); })));
    const { ws, result } = connect();
    const closed = new Promise<number>((resolve) => ws.once('close', resolve));
    expect(await result).toEqual({ status: 101 });
    expect(await closed).toBe(1011);
  });

  it('expires an unresolved hook at five seconds and refuses late settlement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = deferred<EnterpriseWsUpgradeContext>();
    const completion = deferred<boolean>();
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      started.resolve(ctx);
      return completion.promise;
    }));
    const { result } = connect();
    const context = await started.promise;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(context.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ status: 503, reason: 'Service Unavailable' });
    expect(context.signal.aborted).toBe(true);
    expect(context.accept(() => {})).toBe(false);
    expect(context.reject(404)).toBe(false);
    completion.resolve(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the deadline when settlement precedes hook completion', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const completion = deferred<boolean>();
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      ctx.accept((ws) => ws.on('message', (frame) => ws.send(frame)));
      return completion.promise;
    }));
    const { ws, result } = connect();
    expect(await result).toEqual({ status: 101 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    completion.reject(new Error('late hook failure'));
    await Promise.resolve();
  });

  it('aborts promptly when the client disconnects before settlement', async () => {
    const started = deferred<EnterpriseWsUpgradeContext>();
    const aborted = deferred<void>();
    const completion = deferred<boolean>();
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      started.resolve(ctx);
      return completion.promise;
    }));
    const { ws } = connect();
    const context = await started.promise;
    ws.terminate();
    await aborted.promise;
    expect(context.signal.aborted).toBe(true);
    expect(context.accept(() => {})).toBe(false);
    expect(context.reject(404)).toBe(false);
    completion.resolve(true);
  }, 2_000);

  it('aborts pending upgrades when the shared server closes', async () => {
    const started = deferred<EnterpriseWsUpgradeContext>();
    const aborted = deferred<void>();
    const completion = deferred<boolean>();
    __setLoadedEnterpriseServerPluginForTests(plugin((ctx) => {
      ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      started.resolve(ctx);
      return completion.promise;
    }));
    const { result } = connect();
    const context = await started.promise;
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await aborted.promise;
    expect(await result).toEqual({});
    expect(context.accept(() => {})).toBe(false);
    expect(context.signal.aborted).toBe(true);
    completion.resolve(false);
  });
});
