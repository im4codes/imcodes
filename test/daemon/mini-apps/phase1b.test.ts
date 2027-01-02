import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH,
  LOCAL_PREVIEW_UI_ENTRY_HINT,
  LOCAL_PREVIEW_UI_ENTRY_PHRASE,
  deleteLocalPreviewBookmark,
  normalizeLocalPreviewBookmarkStore,
  updateLocalPreviewBookmarkMetadata,
  upsertLocalPreviewBookmark,
  emptyLocalPreviewBookmarkStore,
} from '../../../shared/local-preview-bookmarks.js';
import {
  MINI_APP_AI_INTEGRATION_HINT,
  MINI_APP_AI_INTEGRATION_PHRASE,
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

let nextTestPortCursor = 18850;
async function reserveMiniAppPortPair(): Promise<[number, number]> {
  const found: number[] = [];
  for (let candidate = nextTestPortCursor; candidate <= 18990 && found.length < 2; candidate += 1) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(candidate, '127.0.0.1', () => {
        srv.close(() => resolve(true));
      });
    });
    if (free) {
      found.push(candidate);
      nextTestPortCursor = candidate + 1;
    }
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

    if (method === 'POST' && url.pathname === LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH) {
      const rec = body as Record<string, unknown>;
      if (return404OnceForId && rec?.id === return404OnceForId) {
        return404OnceForId = null;
        return new Response(JSON.stringify({ error: 'bookmark_not_found' }), { status: 404 });
      }
      const existingById = typeof rec.id === 'string'
        ? store.items.find((i) => i.id === rec.id)
        : undefined;
      if (typeof rec.id === 'string' && typeof rec.expectedManagedAppId === 'string') {
        if (!existingById) {
          return new Response(JSON.stringify({ error: 'bookmark_not_found' }), { status: 404 });
        }
        if (existingById.serverId !== String(rec.serverId) || existingById.managedAppId !== rec.expectedManagedAppId) {
          return new Response(
            JSON.stringify({ error: 'bookmark_conflict', bookmark: existingById }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      const res = upsertLocalPreviewBookmark(store, {
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        serverId: String(rec.serverId),
        ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
        port: rec.port as number,
        ...(typeof rec.path === 'string' ? { path: rec.path } : {}),
        ...(typeof rec.pinned === 'boolean' ? { pinned: rec.pinned } : {}),
        ...(rec.managedAppId !== undefined ? { managedAppId: rec.managedAppId as string | null } : {}),
        ...(typeof rec.expectedManagedAppId === 'string' ? { expectedManagedAppId: rec.expectedManagedAppId } : {}),
      });
      if (!res.ok) {
        const status = res.error === 'bookmark_not_found' ? 404 : (res.error === 'bookmark_conflict' ? 409 : 400);
        return new Response(JSON.stringify({ error: res.error }), { status, headers: { 'Content-Type': 'application/json' } });
      }
      store = res.store;
      rev = store.revision;
      return new Response(
        JSON.stringify({ ok: true, bookmark: res.bookmark, bookmarks: store.items, revision: rev }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.pathname === LOCAL_PREVIEW_BOOKMARKS_API_PATH) {
      const rec = body as Record<string, unknown>;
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
        const status = res.error === 'bookmark_not_found' ? 404 : (res.error === 'bookmark_conflict' ? 409 : 400);
        return new Response(JSON.stringify({ error: res.error }), { status, headers: { 'Content-Type': 'application/json' } });
      }
      store = res.store;
      rev = store.revision;
      return new Response(
        JSON.stringify({ ok: true, bookmark: res.bookmark, bookmarks: store.items, revision: rev }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'DELETE' && url.pathname.startsWith(`${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/`)) {
      const id = decodeURIComponent(url.pathname.slice(LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH.length + 1));
      const expectedManagedAppId = url.searchParams.get('expectedManagedAppId') ?? undefined;
      const expectedServerId = url.searchParams.get('expectedServerId') ?? undefined;
      if (!expectedManagedAppId || !expectedServerId) {
        return new Response(JSON.stringify({ error: 'invalid_selector' }), { status: 400 });
      }
      const del = deleteLocalPreviewBookmark(store, {
        id,
        expectedManagedAppId,
        expectedServerId,
      });
      if (!del.ok) {
        return new Response(JSON.stringify({ error: del.error }), { status: 400 });
      }
      store = del.store;
      return new Response(
        JSON.stringify({ ok: true, deleted: del.deleted, bookmarks: store.items, revision: store.revision }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'DELETE' && url.pathname.startsWith(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/`)) {
      const id = decodeURIComponent(url.pathname.slice(LOCAL_PREVIEW_BOOKMARKS_API_PATH.length + 1));
      const expectedManagedAppId = url.searchParams.get('expectedManagedAppId') ?? undefined;
      const expectedServerId = url.searchParams.get('expectedServerId') ?? undefined;
      const del = deleteLocalPreviewBookmark(store, {
        id,
        ...(expectedManagedAppId ? { expectedManagedAppId } : {}),
        ...(expectedServerId ? { expectedServerId } : {}),
      });
      if (!del.ok) {
        return new Response(JSON.stringify({ error: del.error }), { status: 400 });
      }
      store = del.store;
      return new Response(
        JSON.stringify({ ok: true, deleted: del.deleted, bookmarks: store.items, revision: store.revision }),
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
    setStore: (next: typeof store) => { store = next; rev = next.revision; },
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

    // Port change alone does NOT publish before GET /api/health passes on the new port.
    const reqsBeforeUpdate = fakeServer.requests.length;
    await manager.updateApp('sync-demo', { port: maxPort });
    await new Promise((r) => setTimeout(r, 100));
    expect(fakeServer.requests.length).toBe(reqsBeforeUpdate);
    expect(fakeServer.getStore().items[0]?.port).toBe(minPort);

    // Restore preferred port to minPort, stop sync-demo, occupy minPort, and restart -> real collision bumps to maxPort and publishes on healthy.
    await manager.updateApp('sync-demo', { port: minPort });
    await manager.stopApp('sync-demo');
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(minPort, '127.0.0.1', () => resolve());
    });
    try {
      const restarted = await manager.startApp('sync-demo');
      expect(restarted.state).toBe('healthy');
      expect(restarted.port).toBe(maxPort);
      await vi.waitFor(() => {
        expect(fakeServer.getStore().items[0]?.port).toBe(maxPort);
        expect(fakeServer.getStore().items[0]?.id).toBe(savedId);
      });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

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
    expect(group?.summary).toContain('deploy_remote');
    expect(group?.summary).toContain(LOCAL_PREVIEW_UI_ENTRY_PHRASE);
    expect(group?.summary).toContain(MINI_APP_AI_INTEGRATION_PHRASE);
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
    expect(okRes.uiEntry).toBe(LOCAL_PREVIEW_UI_ENTRY_HINT);
    expect('aiIntegration' in okRes).toBe(false);
    expect(ownerRpc).toHaveBeenCalledWith({ action: 'list' });

    for (const actionArgs of [
      { action: 'get', appId: 'valid-app' },
      { action: 'create', appId: 'valid-app' },
    ]) {
      const actionRes = await ownerHandler(actionArgs);
      expect(actionRes.status).toBe('ok');
      expect(actionRes.uiEntry).toBe(LOCAL_PREVIEW_UI_ENTRY_HINT);
      expect(actionRes.aiIntegration).toBe(MINI_APP_AI_INTEGRATION_HINT);
      expect(actionRes.echoed).toEqual(actionArgs);
    }

    const schemaRes = await ownerHandler({ action: 'schema', appId: 'valid-app' });
    expect(schemaRes.status).toBe('ok');
    expect('uiEntry' in schemaRes).toBe(false);
    expect(schemaRes.aiIntegration).toBe(MINI_APP_AI_INTEGRATION_HINT);
    expect(schemaRes.echoed).toEqual({ action: 'schema', appId: 'valid-app' });

    const deployRes = await ownerHandler({ action: 'deploy_remote', appId: 'valid-app', targetServerId: 'srv-target' });
    expect(deployRes.status).toBe('ok');
    expect(deployRes.uiEntry).toBe(LOCAL_PREVIEW_UI_ENTRY_HINT);
    expect('aiIntegration' in deployRes).toBe(false);
    expect(deployRes.echoed).toEqual({ action: 'deploy_remote', appId: 'valid-app', targetServerId: 'srv-target' });

    const stopRes = await ownerHandler({ action: 'stop', appId: 'valid-app' });
    expect(stopRes.status).toBe('ok');
    expect('uiEntry' in stopRes).toBe(false);
    expect('aiIntegration' in stopRes).toBe(false);
    expect('uiEntry' in denied).toBe(false);
    expect('aiIntegration' in denied).toBe(false);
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

  it('closes Round 1 P0s: no blind delete, link-open retry, no stale-port overwrite, live participant gate, owner fence, stopped probes, and CLI relative --out', async () => {
    const [p1, p2] = await reserveMiniAppPortPair();
    const minPort = Math.min(p1, p2);
    const maxPort = Math.max(p1, p2);

    // P0 #2: Manual bookmark at same port is never deleted when disabled/unstarted app is uninstalled.
    const fakeServer = makeFakeBookmarkServer();
    let endpoint: MiniAppBookmarkEndpoint | null = {
      serverId: 'srv_local',
      workerUrl: 'https://example.test',
      token: 'tok_test',
    };
    const manualSeed = await fakeServer.fetchImpl(`https://example.test${LOCAL_PREVIEW_BOOKMARKS_API_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'srv_local', port: minPort, path: '/', title: 'Manual' }),
    });
    expect(manualSeed.status).toBe(200);
    fakeServer.requests.length = 0;

    manager = new MiniAppsRuntimeManager({
      minPort,
      maxPort,
      startupTimeoutMs: 10_000,
      bookmarkSync: {
        getEndpoint: () => endpoint,
        fetchImpl: fakeServer.fetchImpl,
      },
    });

    await manager.createApp({
      id: 'disabled-same-port',
      name: 'Disabled App',
      port: minPort,
      bookmark: { enabled: false },
    });
    await manager.uninstallApp('disabled-same-port');
    expect(fakeServer.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(fakeServer.getStore().items).toHaveLength(1);

    // P0 #3 & #4: First notifyServerLinkOpen() flushes offline queue; overlapping open during failing POST triggers retry;
    // concurrent newer port sync on B is never overwritten by a stale retry flush.
    const gate = {
      blockA: null as (() => void) | null,
      aBlocked: new Promise<void>((res) => { /* replaced below */ res(); }),
      failAOnce: false,
      aPostCount: 0,
      bPorts: [] as number[],
    };
    let releaseA: (() => void) | null = null;
    let aEntered: (() => void) | null = null;
    const aEnteredPromise = new Promise<void>((res) => { aEntered = res; });
    const aBlockedPromise = new Promise<void>((res) => { releaseA = res; });
    let bCurrentPort = minPort;
    let appALivePort = maxPort;
    let failFirstA = true;
    const storeOnly = manager.store;
    const runtimeStatusMap = new Map<string, ReturnType<typeof manager.supervisor.getAppStatus>>();
    const makeHealthy = (id: string, port: number) => ({
      id,
      state: 'healthy' as const,
      pid: 12345,
      port,
      url: `http://127.0.0.1:${port}`,
      startedAt: Date.now(),
      lastHealthyAt: Date.now(),
      lastExitCode: null,
      lastExitSignal: null,
      lastError: null,
      restartCountInWindow: 0,
      nextRetryAt: null,
      crashLogTail: [],
    });

    await storeOnly.createApp({ id: 'race-a', name: 'Race A', port: maxPort, files: { 'server.mjs': 'export {};' } });
    await storeOnly.createApp({ id: 'race-b', name: 'Race B', port: minPort, files: { 'server.mjs': 'export {};' } });
    runtimeStatusMap.set('race-a', makeHealthy('race-a', appALivePort));
    runtimeStatusMap.set('race-b', makeHealthy('race-b', bCurrentPort));

    const raceSync = new MiniAppBookmarkSync({
      store: storeOnly,
      getRuntimeStatus: (id) => runtimeStatusMap.get(id) ?? makeHealthy(id, minPort),
      getEndpoint: () => endpoint,
      fetchImpl: async (input, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        if (body.managedAppId === 'race-a') {
          gate.aPostCount += 1;
          if (failFirstA) {
            failFirstA = false;
            aEntered?.();
            await aBlockedPromise;
            throw new Error('timed out');
          }
          return new Response(JSON.stringify({ ok: true, bookmark: { id: 'bm_race_a', serverId: 'srv_local', managedAppId: 'race-a', port: body.port } }), { status: 200 });
        }
        if (body.managedAppId === 'race-b') {
          gate.bPorts.push(body.port as number);
          return new Response(JSON.stringify({ ok: true, bookmark: { id: 'bm_race_b', serverId: 'srv_local', managedAppId: 'race-b', port: body.port } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      },
    });

    // Offline enqueue BOTH A and B (B currently at stale minPort), then first open flushes both.
    const savedEndpoint = endpoint;
    endpoint = null;
    expect((await raceSync.syncApp('race-a')).queued).toBe(true);
    expect((await raceSync.syncApp('race-b')).queued).toBe(true);
    expect(raceSync.getPendingAppIds().sort()).toEqual(['race-a', 'race-b']);

    endpoint = savedEndpoint;
    const firstOpen = raceSync.notifyServerLinkOpen();
    await aEnteredPromise;
    // While A's old POST is still hanging (before B's queued flush turn starts),
    // B moves to maxPort and syncs successfully, AND another open arrives before A times out!
    bCurrentPort = maxPort;
    runtimeStatusMap.set('race-b', makeHealthy('race-b', bCurrentPort));
    await raceSync.syncApp('race-b');
    const openDuringFailure = raceSync.notifyServerLinkOpen();
    releaseA!();
    await firstOpen;
    await openDuringFailure;
    // Give the microtask-scheduled retry for A a tick to finish.
    await vi.waitFor(() => {
      expect(gate.aPostCount).toBe(2);
      expect(raceSync.getPendingAppIds()).toEqual([]);
    });
    expect(gate.bPorts).toEqual([maxPort]);

    // P0 #5: Same MCP handler instance evaluates live participantTurnRequired per call (fails closed on error).
    let liveTurn: 'owner' | 'participant' | 'throw' = 'owner';
    const liveHandler = createMiniAppsMcpToolHandler(
      { sessionName: 'deck_live', isParticipantTurn: false },
      {
        participantTurnRequired: async () => {
          if (liveTurn === 'throw') throw new Error('hook down');
          return liveTurn === 'participant';
        },
        invokeRpc: async () => ({ ok: true as const, apps: [] }),
      },
    );
    expect((await liveHandler({ action: 'list' })).status).toBe('ok');
    liveTurn = 'participant';
    expect((await liveHandler({ action: 'list' })).reason).toBe('scope_forbidden');
    liveTurn = 'throw';
    expect((await liveHandler({ action: 'list' })).reason).toBe('scope_forbidden');

    // Hook-server IPC rejects participant turn even when authorized via daemon token if x-imcodes-session is present.
    const tok = 'daemon-tok-r2';
    const partOut: { status?: number; body?: string } = {};
    await handleMiniAppsHookRequest(
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tok}`,
          'x-imcodes-session': 'deck_part_token',
        },
      } as never,
      {
        writeHead: (code: number) => { partOut.status = code; },
        end: (payload: string) => { partOut.body = payload; },
      } as never,
      {
        authorityHome: tempHome,
        expectedToken: tok,
        readBody: async () => JSON.stringify({ action: 'list' }),
        readToken: () => tok,
        isParticipantTurn: (s) => s === 'deck_part_token',
        manageMiniApps: async () => ({ ok: true as const }),
      },
    );
    expect(partOut.status).toBe(403);
    expect(JSON.parse(partOut.body ?? '{}').code).toBe('scope_forbidden');

    // P0 #6: Legacy hook-port without sidecar (unverified owner) refuses to send credentials or invoke fetch.
    const legacyHome = makeTempDir('imcodes-legacy-hook-');
    try {
      const dummyServer = net.createServer();
      await new Promise<void>((resolve) => dummyServer.listen(0, '127.0.0.1', () => resolve()));
      const dummyPort = (dummyServer.address() as net.AddressInfo).port;
      writeFileSync(join(legacyHome, 'hook-port'), `${dummyPort}\n`, 'utf8');
      writeFileSync(join(legacyHome, 'server.json'), JSON.stringify({ token: 'secret-tok' }), 'utf8');
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      try {
        const unverified = await callMiniAppsHookRpc({ action: 'list' }, { home: legacyHome, fetchImpl: fetchSpy });
        expect(unverified.ok).toBe(false);
        if (!unverified.ok) expect(unverified.code).toBe('daemon_unavailable');
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => dummyServer.close(() => resolve()));
      }
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }

    // P0 #7: Stopped app health & schema never probe a recycled/rebound port.
    // Note: use a fresh port pair because race-a/race-b manifests reserved minPort/maxPort above.
    const [sp1, sp2] = await reserveMiniAppPortPair();
    const stopPortMin = Math.min(sp1, sp2);
    const stopPortMax = Math.max(sp1, sp2);
    const stopManager = new MiniAppsRuntimeManager({
      minPort: stopPortMin,
      maxPort: stopPortMax,
      startupTimeoutMs: 10_000,
      bookmarkSync: null,
    });
    try {
      await stopManager.createApp({
        id: 'stop-probe',
        name: 'Stop Probe',
        port: stopPortMin,
        files: {
          'server.mjs': `
            import http from 'node:http';
            const srv = http.createServer((req, res) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: true }));
            });
            srv.listen(Number(process.env.PORT), '127.0.0.1');
          `,
        },
        startImmediately: true,
      });
      await stopManager.stopApp('stop-probe');
      let probeHits = 0;
      const impostor = net.createServer((sock) => {
        probeHits += 1;
        sock.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}');
      });
      await new Promise<void>((resolve, reject) => {
        impostor.once('error', reject);
        impostor.listen(stopPortMin, '127.0.0.1', () => resolve());
      });
      try {
        const h = await executeMiniAppsRpc(stopManager, { action: 'health', appId: 'stop-probe' });
        expect(h.ok && h.running === false).toBe(true);
        const s = await executeMiniAppsRpc(stopManager, { action: 'schema', appId: 'stop-probe' });
        expect(!s.ok && s.code === 'app_not_running').toBe(true);
        expect(probeHits).toBe(0);
      } finally {
        await new Promise<void>((resolve) => impostor.close(() => resolve()));
      }
    } finally {
      await stopManager.stopAllApps();
    }

    // P0 #8: Relative --out resolves against caller cwd (online RPC and offline fallback use same absolute path).
    const callerCwd = makeTempDir('imcodes-cli-cwd-');
    try {
      const seenPaths: string[] = [];
      await runMiniAppsCli(
        ['backup', 'stop-probe', '--out', 'nested/rel-backup.tar.gz', '--json'],
        {
          cwd: callerCwd,
          invokeRpc: async (req) => {
            seenPaths.push(String(req.outputPath));
            return { ok: true as const, backup: { archivePath: String(req.outputPath), sizeBytes: 1, fileCount: 1 } };
          },
        },
      );
      expect(seenPaths[0]).toBe(join(callerCwd, 'nested/rel-backup.tar.gz'));
      const offlineRel = await runMiniAppsCli(
        ['backup', 'stop-probe', '--out', 'nested/offline-rel.tar.gz', '--json'],
        {
          cwd: callerCwd,
          invokeRpc: async () => ({ ok: false as const, code: 'daemon_unavailable', error: 'offline' }),
        },
      );
      expect(offlineRel.exitCode).toBe(0);
      expect(existsSync(join(callerCwd, 'nested/offline-rel.tar.gz'))).toBe(true);
    } finally {
      rmSync(callerCwd, { recursive: true, force: true });
    }
  });

  it('never reclaims or deletes unlinked or deleted-and-recreated manual bookmarks carrying a stale bookmarkId', async () => {
    const [portA, portB] = await reserveMiniAppPortPair();
    const fakeServer = makeFakeBookmarkServer();
    const endpoint: MiniAppBookmarkEndpoint = {
      serverId: 'srv_local',
      workerUrl: 'https://example.test',
      token: 'tok_test',
    };

    manager = new MiniAppsRuntimeManager({
      minPort: portA,
      maxPort: portB,
      startupTimeoutMs: 10_000,
      bookmarkSync: {
        getEndpoint: () => endpoint,
        fetchImpl: fakeServer.fetchImpl,
      },
    });

    const appFiles = {
      'server.mjs': `
        import http from 'node:http';
        const srv = http.createServer((req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        });
        srv.listen(Number(process.env.PORT), '127.0.0.1');
      `,
    };

    // Case 1: sync -> unlink & unpin -> re-sync healthy (still holding old bookmarkId) -> uninstall.
    await manager.createApp({
      id: 'unlink-guard',
      name: 'App A',
      port: portA,
      bookmark: { path: '/ui', pinned: true },
      files: appFiles,
      startImmediately: true,
    });
    await vi.waitFor(() => {
      expect(fakeServer.getStore().items).toHaveLength(1);
    });
    const linkedId1 = (await manager.getApp('unlink-guard')).manifest.bookmarkId!;
    expect(linkedId1).toBeTruthy();

    const unlinkedRes = updateLocalPreviewBookmarkMetadata(fakeServer.getStore(), linkedId1, {
      managedAppId: null,
      pinned: false,
    });
    expect(unlinkedRes.ok).toBe(true);
    if (!unlinkedRes.ok) return;
    fakeServer.setStore(unlinkedRes.store);

    const resyncUnlinked = await manager.bookmarkSync!.syncApp('unlink-guard', portA);
    expect(resyncUnlinked.synced).toBe(false);
    expect((await manager.getApp('unlink-guard')).manifest.bookmarkId).toBeUndefined();
    expect(fakeServer.getStore().items).toHaveLength(1);
    expect(fakeServer.getStore().items[0]).toMatchObject({
      id: linkedId1,
      title: 'App A',
      pinned: false,
    });
    expect(fakeServer.getStore().items[0]?.managedAppId).toBeUndefined();

    await manager.uninstallApp('unlink-guard');
    expect(fakeServer.getStore().items).toHaveLength(1);
    expect(fakeServer.getStore().items[0]).toMatchObject({
      id: linkedId1,
      title: 'App A',
      pinned: false,
    });
    expect(fakeServer.getStore().items[0]?.managedAppId).toBeUndefined();

    // Case 2: sync -> delete & recreate manual card at same address -> re-sync healthy -> uninstall.
    await manager.createApp({
      id: 'recreate-guard',
      name: 'App B',
      port: portB,
      bookmark: { path: '/ui', pinned: true },
      files: appFiles,
      startImmediately: true,
    });
    await vi.waitFor(() => {
      expect(fakeServer.getStore().items.some((i) => i.managedAppId === 'recreate-guard')).toBe(true);
    });
    const linkedId2 = (await manager.getApp('recreate-guard')).manifest.bookmarkId!;
    expect(linkedId2).toBeTruthy();

    const deletedRes = deleteLocalPreviewBookmark(fakeServer.getStore(), { id: linkedId2 });
    expect(deletedRes.ok).toBe(true);
    if (!deletedRes.ok) return;
    const manualRes = upsertLocalPreviewBookmark(deletedRes.store, {
      id: 'bm-manual-new',
      title: 'Manual',
      serverId: 'srv_local',
      port: portB,
      path: '/ui',
      pinned: false,
    });
    expect(manualRes.ok).toBe(true);
    if (!manualRes.ok) return;
    fakeServer.setStore(manualRes.store);

    const resyncRecreated = await manager.bookmarkSync!.syncApp('recreate-guard', portB);
    expect(resyncRecreated.synced).toBe(false);
    expect((await manager.getApp('recreate-guard')).manifest.bookmarkId).toBeUndefined();
    expect(fakeServer.getStore().items.find((i) => i.id === 'bm-manual-new')).toMatchObject({
      id: 'bm-manual-new',
      title: 'Manual',
      pinned: false,
    });
    expect(fakeServer.getStore().items.find((i) => i.id === 'bm-manual-new')?.managedAppId).toBeUndefined();

    await manager.uninstallApp('recreate-guard');
    expect(fakeServer.getStore().items.find((i) => i.id === 'bm-manual-new')).toMatchObject({
      id: 'bm-manual-new',
      title: 'Manual',
      pinned: false,
    });
    expect(fakeServer.getStore().items.find((i) => i.id === 'bm-manual-new')?.managedAppId).toBeUndefined();
    expect(fakeServer.getStore().items.some((i) => i.id === linkedId1)).toBe(true);

    // Control: still-linked app bookmark IS deleted normally on uninstall.
    await manager.createApp({
      id: 'control-linked',
      name: 'Control',
      port: portA,
      bookmark: { path: '/control', pinned: true },
      files: appFiles,
      startImmediately: true,
    });
    await vi.waitFor(() => {
      expect(fakeServer.getStore().items.some((i) => i.managedAppId === 'control-linked')).toBe(true);
    });
    await manager.uninstallApp('control-linked');
    expect(fakeServer.getStore().items.some((i) => i.managedAppId === 'control-linked')).toBe(false);
    expect(fakeServer.getStore().items).toHaveLength(2);
  });

  it('defers safely against older servers without /managed routes and preserves cards moved to another server on uninstall', async () => {
    const [portOld, portMove] = await reserveMiniAppPortPair();
    const endpoint: MiniAppBookmarkEndpoint = {
      serverId: 'srv_local',
      workerUrl: 'https://example.test',
      token: 'tok_test',
    };

    // Part 1: Version skew — older server only exposes legacy routes and ignores managedAppId.
    let legacyStore = emptyLocalPreviewBookmarkStore();
    const seededManual = upsertLocalPreviewBookmark(legacyStore, {
      id: 'bm-old-manual',
      title: 'Manual Legacy',
      serverId: 'srv_local',
      port: portOld,
      path: '/ui',
      pinned: false,
    });
    expect(seededManual.ok).toBe(true);
    if (!seededManual.ok) return;
    legacyStore = seededManual.store;

    let upgraded = false;
    let legacyRouteHits = 0;
    let unconfirmedResponseOnce = false;
    const skewFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (url.pathname === LOCAL_PREVIEW_BOOKMARKS_API_PATH || url.pathname.startsWith(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/`)) {
        const isManaged = url.pathname === LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH
          || url.pathname.startsWith(`${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/`);
        if (!isManaged) {
          legacyRouteHits += 1;
          return new Response(JSON.stringify({ error: 'unexpected_legacy_hit' }), { status: 500 });
        }
        if (!upgraded) {
          return new Response(
            JSON.stringify({ error: 'daemon_token_route_not_allowed' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST') {
          if (unconfirmedResponseOnce) {
            unconfirmedResponseOnce = false;
            return new Response(
              JSON.stringify({ ok: true, bookmark: { id: 'bm-old-manual', serverId: 'srv_local', port: body.port } }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          const res = upsertLocalPreviewBookmark(legacyStore, {
            ...(typeof body.id === 'string' ? { id: body.id } : {}),
            serverId: String(body.serverId),
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            port: body.port as number,
            ...(typeof body.path === 'string' ? { path: body.path } : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
            ...(body.managedAppId !== undefined ? { managedAppId: body.managedAppId as string } : {}),
            ...(typeof body.expectedManagedAppId === 'string' ? { expectedManagedAppId: body.expectedManagedAppId } : {}),
          });
          if (!res.ok) {
            const status = res.error === 'bookmark_not_found' ? 404 : (res.error === 'bookmark_conflict' ? 409 : 400);
            return new Response(JSON.stringify({ error: res.error }), { status, headers: { 'Content-Type': 'application/json' } });
          }
          legacyStore = res.store;
          return new Response(JSON.stringify({ ok: true, bookmark: res.bookmark }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const id = decodeURIComponent(url.pathname.slice(LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH.length + 1));
          const del = deleteLocalPreviewBookmark(legacyStore, {
            id,
            expectedManagedAppId: url.searchParams.get('expectedManagedAppId') ?? undefined,
            expectedServerId: url.searchParams.get('expectedServerId') ?? undefined,
          });
          if (!del.ok) return new Response(JSON.stringify({ error: del.error }), { status: 400 });
          legacyStore = del.store;
          return new Response(JSON.stringify({ ok: true, deleted: del.deleted }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return new Response('404 Not Found', { status: 404 });
    });

    manager = new MiniAppsRuntimeManager({
      minPort: portOld,
      maxPort: portMove,
      startupTimeoutMs: 10_000,
      bookmarkSync: {
        getEndpoint: () => endpoint,
        fetchImpl: skewFetch,
      },
    });
    const appFiles = {
      'server.mjs': `
        import http from 'node:http';
        const srv = http.createServer((req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        });
        srv.listen(Number(process.env.PORT), '127.0.0.1');
      `,
    };

    // First healthy sync at same address as manual card against older server -> safely deferred, manual untouched.
    await manager.createApp({
      id: 'skew-app',
      name: 'Skew App',
      port: portOld,
      bookmark: { path: '/ui', pinned: true },
      files: appFiles,
      startImmediately: true,
    });
    await vi.waitFor(() => {
      expect(manager!.bookmarkSync!.getPendingAppIds()).toContain('skew-app');
    });
    expect(legacyRouteHits).toBe(0);
    expect(legacyStore.items[0]).toMatchObject({ id: 'bm-old-manual', title: 'Manual Legacy', pinned: false });
    expect((await manager.getApp('skew-app')).manifest.bookmarkId).toBeUndefined();

    // Even if an app already held a historical bookmarkId, older-server 403/404 never hits legacy routes or clears it.
    await manager.store.updateApp('skew-app', { bookmarkId: 'bm-old-manual' });
    const skewResync = await manager.bookmarkSync!.syncApp('skew-app', portOld);
    expect(skewResync.synced).toBe(false);
    expect(skewResync.queued).toBe(true);
    expect((await manager.getApp('skew-app')).manifest.bookmarkId).toBe('bm-old-manual');
    await manager.stopApp('skew-app');

    // Uninstall against older server also never falls back to legacy DELETE.
    const oldDel = await manager.bookmarkSync!.settleAndDeleteForApp('skew-app', {
      bookmarkId: 'bm-old-manual',
      serverId: 'srv_local',
      port: portOld,
      path: '/ui',
    });
    expect(oldDel.deleted).toBe(false);
    expect(oldDel.skipped).toBe(true);
    expect(legacyRouteHits).toBe(0);
    expect(legacyStore.items[0]).toMatchObject({ id: 'bm-old-manual', title: 'Manual Legacy', pinned: false });

    // After server upgrade, missing managedAppId in a 200 response is still rejected as unconfirmed.
    await manager.store.updateApp('skew-app', { bookmarkId: null, port: portMove });
    await manager.startApp('skew-app');
    // Wait for the healthy event's pre-upgrade sync attempt to finish before toggling `upgraded`.
    await vi.waitFor(() => {
      expect(manager!.bookmarkSync!.getPendingAppIds()).toContain('skew-app');
    });
    await manager.flushPendingBookmarkSyncs();
    upgraded = true;
    unconfirmedResponseOnce = true;
    const unconfirmed = await manager.bookmarkSync!.syncApp('skew-app', portMove);
    expect(unconfirmed.synced).toBe(false);
    expect(unconfirmed.error).toBe('bookmark_ownership_unconfirmed');
    expect((await manager.getApp('skew-app')).manifest.bookmarkId).toBeUndefined();

    // Reconnect flush after upgrade succeeds cleanly on /managed with a distinct card for skew-app.
    await manager.flushPendingBookmarkSyncs();
    expect(legacyStore.items.some((i) => i.managedAppId === 'skew-app' && i.serverId === 'srv_local')).toBe(true);
    expect(legacyStore.items.find((i) => i.id === 'bm-old-manual')).toMatchObject({
      title: 'Manual Legacy',
      pinned: false,
    });

    // Part 2: Cross-server move without re-sync -> uninstall on origin srv_local preserves srv_other card.
    const movedCardId = (await manager.getApp('skew-app')).manifest.bookmarkId!;
    const movedRes = upsertLocalPreviewBookmark(legacyStore, {
      id: movedCardId,
      title: 'Moved',
      serverId: 'srv_other',
      port: portMove,
      path: '/ui',
    });
    expect(movedRes.ok).toBe(true);
    if (!movedRes.ok) return;
    legacyStore = movedRes.store;

    await manager.uninstallApp('skew-app');
    expect(legacyStore.items.find((i) => i.id === movedCardId)).toMatchObject({
      id: movedCardId,
      title: 'Moved',
      serverId: 'srv_other',
      managedAppId: 'skew-app',
    });
  });
});
