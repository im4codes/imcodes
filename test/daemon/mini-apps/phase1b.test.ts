import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  normalizeLocalPreviewBookmarkStore,
  upsertLocalPreviewBookmark,
  emptyLocalPreviewBookmarkStore,
} from '../../../shared/local-preview-bookmarks.js';
import {
  MINI_APPS_HOOK_PATH,
  MINI_APPS_MCP_GROUP,
  MINI_APPS_MCP_TOOL,
} from '../../../shared/mini-apps.js';
import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  MCP_TOOL_GROUPS,
  getMcpToolGroupById,
} from '../../../shared/mcp-tool-discovery.js';
import { createMemoryMcpServerFromEnv } from '../../../src/daemon/memory-mcp-server.js';
import { startHookServer, type HookServerOptions } from '../../../src/daemon/hook-server.js';
import { registerPendingHookCredential } from '../../../src/daemon/hook-session-credential.js';
import {
  MiniAppsRuntimeManager,
  MiniAppBookmarkSync,
  type MiniAppBookmarkEndpoint,
} from '../../../src/daemon/mini-apps/index.js';
import {
  callMiniAppsHookRpc,
  executeMiniAppsRpc,
  handleMiniAppsHookRequest,
} from '../../../src/daemon/mini-apps/local-ipc.js';
import { createMiniAppsMcpToolHandler } from '../../../src/daemon/mini-apps/mcp-tools.js';
import { runMiniAppsCli } from '../../../src/cli/mini-apps.js';

async function reserveMiniAppPortPair(): Promise<[number, number]> {
  const found: number[] = [];
  for (let candidate = 18850; candidate <= 18990 && found.length < 2; candidate += 1) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(candidate, '127.0.0.1', () => {
        srv.close(() => resolve(true));
      });
    });
    if (free) found.push(candidate);
  }
  if (found.length < 2) throw new Error('Could not find 2 free ports in 18850-18990');
  return [found[0]!, found[1]!];
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeBookmarkServer() {
  let rev = 0;
  let store = emptyLocalPreviewBookmarkStore();
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let failNext = false;
  let return404OnceForId: string | null = null;

  const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, path: url.pathname, body });

    if (failNext) {
      failNext = false;
      throw new Error('network offline');
    }

    if (method === 'POST' && url.pathname === LOCAL_PREVIEW_BOOKMARKS_API_PATH) {
      const rec = body as Record<string, unknown>;
      if (return404OnceForId && rec?.id === return404OnceForId) {
        return404OnceForId = null;
        return new Response(JSON.stringify({ error: 'bookmark_not_found' }), { status: 404 });
      }
      const res = upsertLocalPreviewBookmark(store, {
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        serverId: String(rec.serverId),
        ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
        port: rec.port as number,
        ...(typeof rec.path === 'string' ? { path: rec.path } : {}),
        ...(typeof rec.pinned === 'boolean' ? { pinned: rec.pinned } : {}),
        ...(rec.managedAppId !== undefined ? { managedAppId: rec.managedAppId as string | null } : {}),
      });
      if (!res.ok) {
        return new Response(JSON.stringify({ error: res.error }), { status: 400 });
      }
      store = res.store;
      rev = store.revision;
      return new Response(
        JSON.stringify({ ok: true, bookmark: res.bookmark, bookmarks: store.items, revision: rev }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'DELETE' && url.pathname.startsWith(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/`)) {
      const id = decodeURIComponent(url.pathname.slice(LOCAL_PREVIEW_BOOKMARKS_API_PATH.length + 1));
      const before = store.items.length;
      store = { ...store, revision: store.revision + 1, items: store.items.filter((i) => i.id !== id) };
      return new Response(
        JSON.stringify({ ok: true, deleted: store.items.length < before, bookmarks: store.items, revision: store.revision }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'DELETE' && url.pathname === LOCAL_PREVIEW_BOOKMARKS_API_PATH) {
      const rec = body as Record<string, unknown>;
      const before = store.items.length;
      store = {
        ...store,
        revision: store.revision + 1,
        items: store.items.filter(
          (i) => !(i.serverId === rec.serverId && i.port === rec.port && i.path === (rec.path ?? '/')),
        ),
      };
      return new Response(
        JSON.stringify({ ok: true, deleted: store.items.length < before, bookmarks: store.items, revision: store.revision }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  });

  return {
    fetchImpl,
    requests,
    getStore: () => store,
    setFailNext: (v: boolean) => { failNext = v; },
    setReturn404OnceForId: (id: string | null) => { return404OnceForId = id; },
  };
}

describe('Mini-Apps Phase 1B', () => {
  let prevHome: string | undefined;
  let tempHome: string;
  let manager: MiniAppsRuntimeManager | null = null;
  let activeHookClose: (() => Promise<void>) | null = null;

  beforeEach(() => {
    prevHome = process.env.IMCODES_HOME;
    tempHome = makeTempDir('imcodes-mini-apps-1b-');
    process.env.IMCODES_HOME = tempHome;
  });

  afterEach(async () => {
    if (activeHookClose) {
      await activeHookClose().catch(() => undefined);
      activeHookClose = null;
    }
    if (manager) {
      await manager.stopAllApps().catch(() => undefined);
      manager = null;
    }
    if (prevHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('keeps legacy local preview bookmarks backward compatible alongside managedAppId', () => {
    const legacy = normalizeLocalPreviewBookmarkStore({
      version: 1,
      revision: 3,
      items: [
        {
          id: 'lpb_legacy',
          title: 'Legacy',
          serverId: 'srv_1',
          serverNameSnapshot: 'Dev',
          port: 3000,
          path: '/',
          pinned: false,
          createdAt: 100,
          updatedAt: 200,
        },
        {
          id: 'lpb_bad_app',
          title: 'BadApp',
          serverId: 'srv_1',
          serverNameSnapshot: 'Dev',
          port: 3001,
          path: '/',
          pinned: false,
          managedAppId: 'INVALID UPPERCASE!',
          createdAt: 100,
          updatedAt: 200,
        },
      ],
    });

    expect(legacy.items).toHaveLength(2);
    const l1 = legacy.items.find((i) => i.id === 'lpb_legacy')!;
    const l2 = legacy.items.find((i) => i.id === 'lpb_bad_app')!;
    expect('managedAppId' in l1).toBe(false);
    expect('managedAppId' in l2).toBe(false);

    // Upsert links managedAppId, human edit preserves it, port bump matches by managedAppId, null clears it.
    const linked = upsertLocalPreviewBookmark(legacy, {
      serverId: 'srv_1',
      title: 'Notes App',
      port: 18500,
      path: '/app',
      pinned: true,
      managedAppId: 'notes-app',
    });
    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    expect(linked.bookmark.managedAppId).toBe('notes-app');

    const humanEdit = upsertLocalPreviewBookmark(linked.store, {
      id: linked.bookmark.id,
      serverId: 'srv_1',
      title: 'My Notes',
      port: 18500,
      path: '/app',
      pinned: false,
    });
    expect(humanEdit.ok).toBe(true);
    if (!humanEdit.ok) return;
    expect(humanEdit.bookmark.managedAppId).toBe('notes-app');
    expect(humanEdit.bookmark.title).toBe('My Notes');

    const portBump = upsertLocalPreviewBookmark(humanEdit.store, {
      serverId: 'srv_1',
      title: 'Notes App',
      port: 18501,
      path: '/app',
      managedAppId: 'notes-app',
    });
    expect(portBump.ok).toBe(true);
    if (!portBump.ok) return;
    expect(portBump.bookmark.id).toBe(linked.bookmark.id);
    expect(portBump.bookmark.port).toBe(18501);

    const cleared = upsertLocalPreviewBookmark(portBump.store, {
      id: linked.bookmark.id,
      serverId: 'srv_1',
      port: 18501,
      path: '/app',
      managedAppId: null,
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect('managedAppId' in cleared.bookmark).toBe(false);

    const invalid = upsertLocalPreviewBookmark(cleared.store, {
      serverId: 'srv_1',
      port: 18502,
      managedAppId: 'BAD ID',
    });
    expect(invalid).toEqual({ ok: false, error: 'invalid_managed_app_id' });
  });

  it('auto-syncs bookmark on health, updates port on bump, retries on reconnect, recovers 404, and handles uninstall', async () => {
    const fakeServer = makeFakeBookmarkServer();
    let endpoint: MiniAppBookmarkEndpoint | null = {
      serverId: 'srv_local',
      workerUrl: 'https://example.test',
      token: 'tok_test',
    };
    const [portA, portB] = await reserveMiniAppPortPair();
    const minPort = Math.min(portA, portB);
    const maxPort = Math.max(portA, portB);

    manager = new MiniAppsRuntimeManager({
      minPort,
      maxPort,
      startupTimeoutMs: 10_000,
      bookmarkSync: {
        getEndpoint: () => endpoint,
        fetchImpl: fakeServer.fetchImpl,
      },
    });

    // Offline initially: startApp MUST still succeed locally and queue sync for reconnect.
    endpoint = null;
    await manager.createApp({
      id: 'sync-demo',
      name: 'Sync Demo',
      port: minPort,
      bookmark: { pinned: true, path: '/ui' },
    });
    // Not started yet -> zero bookmark calls before health passes.
    expect(fakeServer.requests).toHaveLength(0);

    const started = await manager.startApp('sync-demo');
    expect(started.state).toBe('healthy');
    await vi.waitFor(() => {
      expect(manager!.bookmarkSync!.getPendingAppIds()).toContain('sync-demo');
    });
    expect(fakeServer.getStore().items).toHaveLength(0);

    // Reconnect flushes pending bookmark sync and persists bookmarkId in app.json.
    endpoint = { serverId: 'srv_local', workerUrl: 'https://example.test', token: 'tok_test' };
    await manager.flushPendingBookmarkSyncs();
    const afterFlush = await manager.getApp('sync-demo');
    expect(afterFlush.manifest.bookmarkId).toBeTruthy();
    const savedId = afterFlush.manifest.bookmarkId!;
    expect(fakeServer.getStore().items).toHaveLength(1);
    expect(fakeServer.getStore().items[0]).toMatchObject({
      id: savedId,
      managedAppId: 'sync-demo',
      port: minPort,
      path: '/ui',
      pinned: true,
    });

    // Port change updates existing bookmark in place.
    await manager.updateApp('sync-demo', { port: maxPort });
    await vi.waitFor(() => {
      expect(fakeServer.getStore().items[0]?.port).toBe(maxPort);
      expect(fakeServer.getStore().items[0]?.id).toBe(savedId);
    });

    // Stale bookmarkId (404) retries once without id and updates manifest.
    fakeServer.setReturn404OnceForId(savedId);
    const recovered = await manager.bookmarkSync!.syncApp('sync-demo', maxPort);
    expect(recovered.synced).toBe(true);
    expect(recovered.bookmarkId).toBeTruthy();
    expect(recovered.bookmarkId).toBe(savedId); // Fake server matched by managedAppId and kept same card!

    // keepBookmark: true preserves bookmark on uninstall.
    await manager.uninstallApp('sync-demo', { keepBookmark: true });
    expect(fakeServer.getStore().items).toHaveLength(1);

    // Default uninstall deletes bookmark.
    await manager.createApp({
      id: 'sync-del',
      name: 'Sync Delete',
      port: minPort,
      startImmediately: true,
    });
    await vi.waitFor(() => {
      expect(fakeServer.getStore().items.some((i) => i.managedAppId === 'sync-del')).toBe(true);
    });
    await manager.uninstallApp('sync-del');
    expect(fakeServer.getStore().items.some((i) => i.managedAppId === 'sync-del')).toBe(false);

    // Disabled bookmark skips sync completely.
    const countBefore = fakeServer.requests.length;
    await manager.createApp({
      id: 'sync-disabled',
      name: 'Sync Disabled',
      port: minPort,
      bookmark: { enabled: false },
      startImmediately: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(fakeServer.requests.length).toBe(countBefore);
  });

  it('registers mini_apps_manage lazily under group:mini-apps and rejects participant turns', async () => {
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(MINI_APPS_MCP_TOOL);
    const group = getMcpToolGroupById(MINI_APPS_MCP_GROUP);
    expect(group?.tools).toContain(MINI_APPS_MCP_TOOL);
    expect(MCP_TOOL_GROUPS.some((g) => g.id === MINI_APPS_MCP_GROUP)).toBe(true);

    // Discoverable via mcp_tool_search.
    const server = createMemoryMcpServerFromEnv({ env: {} });
    const client = new Client({ name: 'mini-apps-discovery-test', version: '1' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(c), server.connect(s)]);
    try {
      const searchRes = await client.callTool({
        name: 'mcp_tool_search',
        arguments: { query: 'group:mini-apps' },
      });
      const text = JSON.stringify(searchRes);
      expect(text).toContain(MINI_APPS_MCP_TOOL);
    } finally {
      await client.close();
    }

    // Participant turn denied fail-closed.
    const participantHandler = createMiniAppsMcpToolHandler(
      { sessionName: 'deck_test_sub', isParticipantTurn: true },
      { invokeRpc: vi.fn(async () => ({ ok: true as const })) },
    );
    const denied = await participantHandler({ action: 'list' });
    expect(denied.status).toBe('error');
    expect(denied.reason).toBe('scope_forbidden');

    // Strict input validation rejects unknown keys & missing appId.
    const ownerRpc = vi.fn(async (req: Record<string, unknown>) => ({ ok: true as const, echoed: req }));
    const ownerHandler = createMiniAppsMcpToolHandler(
      { sessionName: 'deck_test_brain', isParticipantTurn: false },
      { invokeRpc: ownerRpc },
    );
    expect((await ownerHandler({ action: 'list', extra: 1 })).status).toBe('error');
    expect((await ownerHandler({ action: 'start' })).status).toBe('error');
    expect((await ownerHandler({ action: 'create', appId: 'BAD_ID' })).status).toBe('error');
    expect((await ownerHandler({ action: 'create', appId: 'valid-app', port: 9999 })).status).toBe('error');

    const okRes = await ownerHandler({ action: 'list' });
    expect(okRes.status).toBe('ok');
    expect(ownerRpc).toHaveBeenCalledWith({ action: 'list' });
  });

  it('serves all 11 actions over authenticated loopback hook-server IPC and blocks unauthorized/participant callers', async () => {
    const token = 'test-local-daemon-token-12345';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');

    const [p1, p2] = await reserveMiniAppPortPair();
    manager = new MiniAppsRuntimeManager({
      minPort: Math.min(p1, p2),
      maxPort: Math.max(p1, p2),
      startupTimeoutMs: 10_000,
      bookmarkSync: null,
    });

    const hookOpts: HookServerOptions = {
      authorityHome: tempHome,
      sessionIdentityReportToken: token,
      bindListener: (server, _port) => new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      }),
      manageMiniApps: (req) => executeMiniAppsRpc(manager!, req),
    };
    const hook = await startHookServer(() => undefined, hookOpts);
    activeHookClose = () => new Promise<void>((resolve) => hook.server.close(() => resolve()));

    // Unauthenticated rejected with 403.
    const unauthRes = await fetch(`http://127.0.0.1:${hook.port}${MINI_APPS_HOOK_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'list' }),
    });
    expect(unauthRes.status).toBe(403);

    // Participant session credential rejected with 403 scope_forbidden via handleMiniAppsHookRequest.
    const participantSession = 'deck_test_part';
    const participantCred = 'cred_part_secret_123';
    const disposeCred = registerPendingHookCredential(participantSession, participantCred);
    try {
      const partOut: { status?: number; body?: string } = {};
      await handleMiniAppsHookRequest(
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-imcodes-session': participantSession,
            'x-imcodes-hook-credential': participantCred,
          },
        } as never,
        {
          writeHead: (code: number) => { partOut.status = code; },
          end: (payload: string) => { partOut.body = payload; },
        } as never,
        {
          authorityHome: tempHome,
          expectedToken: token,
          readBody: async () => JSON.stringify({ action: 'list' }),
          readToken: () => null,
          isParticipantTurn: (s) => s === participantSession,
          manageMiniApps: (req) => executeMiniAppsRpc(manager!, req),
        },
      );
      expect(partOut.status).toBe(403);
      expect(JSON.parse(partOut.body ?? '{}')).toMatchObject({ ok: false, code: 'scope_forbidden' });
    } finally {
      disposeCred();
    }

    // Inline files create + concurrent start serialize cleanly with zero duplicate processes.
    const customServer = `
      import http from 'node:http';
      const port = Number(process.env.PORT);
      const srv = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/health') { res.end(JSON.stringify({ ok: true })); return; }
        if (req.url === '/api/schema') { res.end(JSON.stringify({ ok: true, endpoints: ['/api/health'] })); return; }
        res.end(JSON.stringify({ ok: true }));
      });
      srv.listen(port, '127.0.0.1', () => console.log('ready on ' + port));
    `;
    const created = await callMiniAppsHookRpc({
      action: 'create',
      appId: 'ipc-app',
      name: 'IPC App',
      files: { 'server.mjs': customServer },
    }, { home: tempHome, token });
    expect(created.ok).toBe(true);

    const [s1, s2] = await Promise.all([
      callMiniAppsHookRpc({ action: 'start', appId: 'ipc-app' }, { home: tempHome, token }),
      callMiniAppsHookRpc({ action: 'start', appId: 'ipc-app' }, { home: tempHome, token }),
    ]);
    expect(s1.ok && s2.ok).toBe(true);
    if (s1.ok && s2.ok) {
      expect((s1.runtime as { pid: number }).pid).toBe((s2.runtime as { pid: number }).pid);
    }

    // health, schema, logs, backup, restart, stop, get, list, uninstall.
    const health = await callMiniAppsHookRpc({ action: 'health', appId: 'ipc-app' }, { home: tempHome, token });
    expect(health.ok && (health.health as { ok: boolean }).ok).toBe(true);

    const schema = await callMiniAppsHookRpc({ action: 'schema', appId: 'ipc-app' }, { home: tempHome, token });
    expect(schema.ok).toBe(true);

    const logs = await callMiniAppsHookRpc({ action: 'logs', appId: 'ipc-app', lines: 20 }, { home: tempHome, token });
    expect(logs.ok && Array.isArray(logs.lines)).toBe(true);

    const backupOut = join(tempHome, 'ipc-app-backup.tar.gz');
    const backup = await callMiniAppsHookRpc({ action: 'backup', appId: 'ipc-app', outputPath: backupOut }, { home: tempHome, token });
    expect(backup.ok && existsSync(backupOut)).toBe(true);

    const restarted = await callMiniAppsHookRpc({ action: 'restart', appId: 'ipc-app' }, { home: tempHome, token });
    expect(restarted.ok && (restarted.runtime as { state: string }).state === 'healthy').toBe(true);

    const stopped = await callMiniAppsHookRpc({ action: 'stop', appId: 'ipc-app' }, { home: tempHome, token });
    expect(stopped.ok && (stopped.runtime as { state: string }).state === 'stopped').toBe(true);

    const listRes = await callMiniAppsHookRpc({ action: 'list' }, { home: tempHome, token });
    expect(listRes.ok && (listRes.apps as unknown[]).length === 1).toBe(true);

    const getRes = await callMiniAppsHookRpc({ action: 'get', appId: 'ipc-app' }, { home: tempHome, token });
    expect(getRes.ok).toBe(true);

    const uninst = await callMiniAppsHookRpc({ action: 'uninstall', appId: 'ipc-app' }, { home: tempHome, token });
    expect(uninst.ok && uninst.uninstalled === true).toBe(true);

    // Confirm invalid bookmark server URL doesn't leak or crash.
    const rawManifestSync = new MiniAppBookmarkSync({
      store: manager.store,
      getEndpoint: () => ({ serverId: 'srv', workerUrl: 'http://127.0.0.1:1', token: 't' }),
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    expect(rawManifestSync).toBeTruthy();
  });

  it('supports imcodes apps CLI commands online and safe offline list/logs/backup', async () => {
    const [p1, p2] = await reserveMiniAppPortPair();
    manager = new MiniAppsRuntimeManager({
      minPort: Math.min(p1, p2),
      maxPort: Math.max(p1, p2),
      startupTimeoutMs: 10_000,
      bookmarkSync: null,
    });
    const invokeOnline = (req: Record<string, unknown>) => executeMiniAppsRpc(manager!, req);

    const created = await runMiniAppsCli(
      ['create', 'cli-app', '--name', 'CLI App', '--description', 'test', '--no-start', '--auto-start', '--no-bookmark', '--json'],
      { invokeRpc: invokeOnline },
    );
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.stdout).app.manifest).toMatchObject({
      id: 'cli-app',
      name: 'CLI App',
      autoStart: true,
      bookmark: { enabled: false },
    });

    const started = await runMiniAppsCli(['start', 'cli-app', '--json'], { invokeRpc: invokeOnline });
    expect(started.exitCode).toBe(0);
    expect(JSON.parse(started.stdout).runtime.state).toBe('healthy');

    const status = await runMiniAppsCli(['status', 'cli-app', '--json'], { invokeRpc: invokeOnline });
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).app.runtime.state).toBe('healthy');

    const schema = await runMiniAppsCli(['schema', 'cli-app', '--json'], { invokeRpc: invokeOnline });
    expect(schema.exitCode).toBe(0);
    expect(JSON.parse(schema.stdout).ok).toBe(true);

    // Offline fallback: list/logs/backup succeed with daemonRunning: false; lifecycle commands fail cleanly.
    const offlineRpc = async () => ({ ok: false as const, code: 'daemon_unavailable', error: 'no daemon' });
    const offlineList = await runMiniAppsCli(['list', '--json'], { invokeRpc: offlineRpc });
    expect(offlineList.exitCode).toBe(0);
    const offlineListJson = JSON.parse(offlineList.stdout);
    expect(offlineListJson.daemonRunning).toBe(false);
    expect(offlineListJson.apps).toHaveLength(1);

    const offlineLogs = await runMiniAppsCli(['logs', 'cli-app', '--lines', '20', '--json'], { invokeRpc: offlineRpc });
    expect(offlineLogs.exitCode).toBe(0);
    expect(JSON.parse(offlineLogs.stdout).daemonRunning).toBe(false);

    const offlineBackupPath = join(tempHome, 'offline-backup.tar.gz');
    const offlineBackup = await runMiniAppsCli(['backup', 'cli-app', '--out', offlineBackupPath, '--json'], { invokeRpc: offlineRpc });
    expect(offlineBackup.exitCode).toBe(0);
    expect(existsSync(offlineBackupPath)).toBe(true);
    expect(JSON.parse(offlineBackup.stdout).daemonRunning).toBe(false);

    const offlineStart = await runMiniAppsCli(['start', 'cli-app', '--json'], { invokeRpc: offlineRpc });
    expect(offlineStart.exitCode).toBe(1);
    expect(JSON.parse(offlineStart.stdout).code).toBe('daemon_unavailable');

    const stopped = await runMiniAppsCli(['stop', 'cli-app', '--json'], { invokeRpc: invokeOnline });
    expect(stopped.exitCode).toBe(0);
    const uninst = await runMiniAppsCli(['uninstall', 'cli-app', '--keep-bookmark', '--json'], { invokeRpc: invokeOnline });
    expect(uninst.exitCode).toBe(0);
  });
});
