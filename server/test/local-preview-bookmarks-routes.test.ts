import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
} from '../../shared/local-preview-bookmarks.js';
import {
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_TYPE,
} from '../../shared/shared-machine-authority.js';
import {
  issueOwnerMachineAuthority,
  issueSharedMachineAuthority,
} from '../src/share/shared-machine-authority.js';
import { USER_PREF_CHANGED_WS_TYPE } from '../../shared/non-developer-mode.js';
import { WsBridge } from '../src/ws/bridge.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const BOT_KEY = 'test-bot-encryption-key-32chars!!';
const DAEMON_TOKEN = 'daemon-token-local-preview-bookmarks';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

interface ServerRow {
  id: string;
  user_id: string;
  name: string;
  node_role: 'full' | 'controlled';
  revoked_at: number | null;
}

function makeMemDb(
  servers: ServerRow[],
  sharedServerIds: ReadonlySet<string> = new Set(),
): { db: Database; prefs: Map<string, string>; serversById: Map<string, ServerRow> } {
  const prefs = new Map<string, string>();
  const serversById = new Map(servers.map((s) => [s.id, s]));
  const keyFor = (userId: string, key: string) => `${userId}:${key}`;

  const makeTx = (): Database => ({
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return [activeUser as T];
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('from server_shares ss join servers s')) {
        const srv = serversById.get(String(params[0] ?? ''));
        const isOwner = Boolean(srv && params[1] && srv.user_id === String(params[1]));
        return [{ shared: !isOwner && sharedServerIds.has(String(params[0] ?? '')) }] as T[];
      }
      if (s.includes('as shared')) {
        return [{ shared: sharedServerIds.has(String(params[0] ?? '')) }] as T[];
      }
      return [];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as T;
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('pg_advisory_xact_lock')) return { pg_advisory_xact_lock: null } as T;
      if (s.includes('select s.user_id, u.status as user_status from servers s')) {
        const srv = serversById.get(String(params[0] ?? ''));
        return srv ? ({ user_id: srv.user_id, user_status: 'active' } as T) : null;
      }
      if (s.includes('select node_role, revoked_at from servers where id')) {
        const srv = serversById.get(String(params[0] ?? ''));
        return srv ? ({ node_role: srv.node_role, revoked_at: srv.revoked_at } as T) : null;
      }
      if (s.includes('select name from servers where id')) {
        const srv = serversById.get(String(params[0] ?? ''));
        return srv ? ({ name: srv.name } as T) : null;
      }
      if (s.includes('from servers')) {
        const srv = serversById.get(String(params[0] ?? ''));
        if (!srv) return null;
        return {
          id: srv.id,
          user_id: srv.user_id,
          name: srv.name,
          token_hash: sha256(DAEMON_TOKEN),
          status: 'active',
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: 'active',
          actor_status: 'active',
          cli_control_enabled: false,
        } as T;
      }
      if (s.includes('from users where id')) {
        return { id: String(params[0]), is_admin: false, status: 'active' } as T;
      }
      if (s.includes('from user_preferences')) {
        const val = prefs.get(keyFor(String(params[0]), String(params[1])));
        return (val !== undefined ? { value: val } : null) as T | null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []): Promise<void> => {
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('insert into user_preferences')) {
        prefs.set(keyFor(String(params[0]), String(params[1])), String(params[2]));
      } else if (s.includes('delete from user_preferences')) {
        prefs.delete(keyFor(String(params[0]), String(params[1])));
      }
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(makeTx()),
  } as unknown as Database);

  return { db: makeTx(), prefs, serversById };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
  } as unknown as Env;
}

function humanHeaders(userId = 'user-1'): Record<string, string> {
  const jwt = signJwt({ sub: userId, role: 'user', type: 'web' }, JWT_KEY, 3600);
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  };
}

describe('local preview bookmarks routes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports atomic GET/POST/DELETE with serverNameSnapshot backfill, revision bumps, and browser broadcasts', async () => {
    const broadcastSpy = vi.spyOn(WsBridge, 'broadcastToUserBrowsers').mockReturnValue(1);
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
      { id: 'srv-2', user_id: 'user-1', name: 'Home Mini', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = await humanHeaders('user-1');

    // Concurrent creates serialize cleanly with zero lost updates.
    const [r1, r2] = await Promise.all([
      app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ serverId: 'srv-1', port: 3000, path: '/', title: 'Web App' }),
      }, env),
      app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ serverId: 'srv-2', port: 6006, path: 'docs', title: 'Storybook', pinned: true }),
      }, env),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const listRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, { headers }, env);
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as {
      ok: boolean;
      revision: number;
      bookmarks: Array<{ id: string; serverId: string; serverNameSnapshot: string; port: number; path: string; pinned: boolean }>;
    };
    expect(listJson.revision).toBe(2);
    expect(listJson.bookmarks).toHaveLength(2);
    expect(listJson.bookmarks[0]).toMatchObject({
      serverId: 'srv-2',
      serverNameSnapshot: 'Home Mini',
      port: 6006,
      path: '/docs',
      pinned: true,
    });
    expect(listJson.bookmarks[1]).toMatchObject({
      serverId: 'srv-1',
      serverNameSnapshot: 'Office Mac',
      port: 3000,
      path: '/',
    });
    expect(broadcastSpy).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
      }),
    );

    // Delete by id.
    const delId = listJson.bookmarks[0]!.id;
    const delRes = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${encodeURIComponent(delId)}`, {
      method: 'DELETE',
      headers,
    }, env);
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json() as { deleted: boolean; revision: number; bookmarks: unknown[] };
    expect(delJson.deleted).toBe(true);
    expect(delJson.revision).toBe(3);
    expect(delJson.bookmarks).toHaveLength(1);
  });

  it('reserves the pref key in /api/preferences, rejects controlled nodes and participant daemons, and allows editing/deleting orphaned bookmarks', async () => {
    const { db, serversById } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Main Mac', node_role: 'full', revoked_at: null },
      { id: 'node-ctl', user_id: 'user-1', name: 'Controlled Box', node_role: 'controlled', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = await humanHeaders('user-1');

    // Reserved against raw /api/preferences access.
    expect((await app.request(`/api/preferences/${LOCAL_PREVIEW_BOOKMARKS_PREF_KEY}`, { method: 'GET', headers }, env)).status).toBe(403);
    expect((await app.request(`/api/preferences/${LOCAL_PREVIEW_BOOKMARKS_PREF_KEY}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: {} }),
    }, env)).status).toBe(403);
    expect((await app.request(`/api/preferences/${LOCAL_PREVIEW_BOOKMARKS_PREF_KEY}`, { method: 'DELETE', headers }, env)).status).toBe(403);

    // Controlled node denied on create.
    const ctlRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'node-ctl', port: 3000, title: 'Nope' }),
    }, env);
    expect(ctlRes.status).toBe(403);

    // Delegated participant daemon denied (real grant store entry).
    const participantToken = issueSharedMachineAuthority({
      type: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: 'guest-2',
      ownerUserId: 'user-1',
      sourceServerId: 'srv-1',
      sessionName: 'deck_a',
      projectName: 'proj-a',
      shareTarget: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a' },
      actionId: 'act-part-1',
    }, JWT_KEY);
    const participantRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SERVER_ID_HEADER]: 'srv-1',
        [SHARED_MACHINE_AUTHORITY_HEADER]: participantToken,
      },
    }, env);
    expect(participantRes.status).toBe(403);

    // Create bookmark, then remove server -> human owner can still edit title/pin and delete it.
    const created = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 4000, title: 'Legacy Tool' }),
    }, env)).json() as { bookmark: { id: string } };
    serversById.delete('srv-1');

    const editRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.bookmark.id, serverId: 'srv-1', port: 4000, title: 'Renamed Orphan', pinned: true }),
    }, env);
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as { bookmark: { title: string; pinned: boolean } }).bookmark).toMatchObject({
      title: 'Renamed Orphan',
      pinned: true,
    });

    const delOrphan = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${created.bookmark.id}`, {
      method: 'DELETE',
      headers,
    }, env);
    expect(delOrphan.status).toBe(200);
    expect(((await delOrphan.json()) as { deleted: boolean }).deleted).toBe(true);
  });

  it('defaults serverId to daemon sourceServerId when omitted by owner daemon caller', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Build Host', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const daemonHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DAEMON_TOKEN}`,
      [SERVER_ID_HEADER]: 'srv-1',
    };

    const res = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers: daemonHeaders,
      body: JSON.stringify({ port: 8080, path: '/admin', title: 'Admin UI' }),
    }, env);
    expect(res.status).toBe(200);
    const json = await res.json() as { bookmark: { serverId: string; serverNameSnapshot: string; port: number; path: string } };
    expect(json.bookmark).toMatchObject({
      serverId: 'srv-1',
      serverNameSnapshot: 'Build Host',
      port: 8080,
      path: '/admin',
    });

    const delRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'DELETE',
      headers: daemonHeaders,
      body: JSON.stringify({ port: 8080, path: '/admin' }),
    }, env);
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);
  });

  it('scopes restricted shared host GET/POST/DELETE responses and blocks editing other-server bookmarks by id', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Shared Host', node_role: 'full', revoked_at: null },
      { id: 'srv-2', user_id: 'user-1', name: 'Private Host', node_role: 'full', revoked_at: null },
    ], new Set(['srv-1']));
    const env = makeEnv(db);
    const app = buildApp(env);
    const hHeaders = humanHeaders('user-1');

    // Seed private host bookmark as human owner.
    const otherCreated = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers: hHeaders,
      body: JSON.stringify({ serverId: 'srv-2', port: 9000, path: '/', title: 'Private App' }),
    }, env)).json() as { bookmark: { id: string } };

    const ownerAuthorityToken = issueOwnerMachineAuthority({
      type: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: 'user-1',
      sourceServerId: 'srv-1',
      sessionName: 'deck_a',
      projectName: 'proj-a',
      actionId: 'act-owner-1',
    }, JWT_KEY);
    const sharedDaemonHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DAEMON_TOKEN}`,
      [SERVER_ID_HEADER]: 'srv-1',
      [SHARED_MACHINE_AUTHORITY_HEADER]: ownerAuthorityToken,
    };

    // POST on restricted shared host returns only source server bookmarks (never srv-2).
    const postRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers: sharedDaemonHeaders,
      body: JSON.stringify({ port: 3000, path: '/', title: 'Shared App' }),
    }, env);
    expect(postRes.status, await postRes.clone().text()).toBe(200);
    const postJson = await postRes.json() as { bookmark: { id: string }; bookmarks: Array<{ serverId: string }> };
    expect(postJson.bookmarks.map((b) => b.serverId)).toEqual(['srv-1']);

    // Restricted shared host trying to mutate srv-2 bookmark by id must be rejected with 403.
    const crossEditRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers: sharedDaemonHeaders,
      body: JSON.stringify({ id: otherCreated.bookmark.id, serverId: 'srv-1', port: 3001, title: 'Hijack' }),
    }, env);
    expect(crossEditRes.status).toBe(403);

    // DELETE response also scopes to source server only.
    const delRes = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${postJson.bookmark.id}`, {
      method: 'DELETE',
      headers: sharedDaemonHeaders,
    }, env);
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json() as { deleted: boolean; bookmarks: Array<{ serverId: string }> };
    expect(delJson.deleted).toBe(true);
    expect(delJson.bookmarks).toEqual([]);
  });

  it('supports atomic PATCH pin toggle without clobbering concurrent edits or resurrecting deleted cards, and checks expectedUpdatedAt and orphan target changes', async () => {
    const { db, serversById } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = humanHeaders('user-1');

    // Create initial card.
    const created = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 3000, path: '/app', title: 'Old Title', pinned: false }),
    }, env)).json() as { bookmark: { id: string; updatedAt: number } };

    // Simulate AI updating title concurrently before browser toggles pin.
    const aiUpdate = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.bookmark.id, serverId: 'srv-1', port: 3000, path: '/app', title: 'New AI Title' }),
    }, env);
    expect(aiUpdate.status).toBe(200);

    // Stale editor save with old expectedUpdatedAt fails with 409 conflict.
    const staleEdit = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: created.bookmark.id,
        serverId: 'srv-1',
        port: 3000,
        path: '/app',
        title: 'Stale Clobber',
        expectedUpdatedAt: created.bookmark.updatedAt,
      }),
    }, env);
    expect(staleEdit.status).toBe(409);

    // PATCH pin toggles only pinned and preserves "New AI Title".
    const pinRes = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${created.bookmark.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ pinned: true }),
    }, env);
    expect(pinRes.status).toBe(200);
    const pinJson = await pinRes.json() as { bookmark: { title: string; pinned: boolean; port: number; path: string } };
    expect(pinJson.bookmark).toMatchObject({ title: 'New AI Title', pinned: true, port: 3000, path: '/app' });

    // Remove server: metadata edit with unchanged target succeeds; changing port/path is denied.
    serversById.delete('srv-1');
    const orphanMeta = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.bookmark.id, serverId: 'srv-1', port: 3000, path: '/app', title: 'Orphan Renamed' }),
    }, env);
    expect(orphanMeta.status).toBe(200);
    const orphanPortChange = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.bookmark.id, serverId: 'srv-1', port: 3001, path: '/app', title: 'Port Change' }),
    }, env);
    expect(orphanPortChange.status).toBe(404);

    // Delete card; stale PATCH and stale POST with expectedUpdatedAt both return 404 (no resurrection).
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${created.bookmark.id}`, { method: 'DELETE', headers }, env)).status).toBe(200);
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${created.bookmark.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ pinned: false }),
    }, env)).status).toBe(404);
    expect((await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: created.bookmark.id,
        serverId: 'srv-1',
        port: 3000,
        path: '/app',
        title: 'Resurrect Attempt',
        expectedUpdatedAt: created.bookmark.updatedAt,
      }),
    }, env)).status).toBe(404);
  });

  it('returns 409 bookmark_conflict and preserves both cards and revision when editing card A onto card B target', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = humanHeaders('user-1');

    // Browser opens card A.
    const cardA = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bm-a', serverId: 'srv-1', port: 3000, path: '/a', title: 'Card A' }),
    }, env)).json() as { bookmark: { id: string; updatedAt: number }; revision: number };

    // AI creates card B at target /b while browser editor for A is still open.
    const cardB = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bm-b', serverId: 'srv-1', port: 4000, path: '/b', title: 'Card B', pinned: true }),
    }, env)).json() as { bookmark: { id: string; updatedAt: number }; revision: number };

    // Browser tries to rebind card A (still matching A's expectedUpdatedAt) onto B's target triple.
    const rebindRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: cardA.bookmark.id,
        serverId: 'srv-1',
        port: 4000,
        path: '/b',
        title: 'Card A Moved',
        expectedUpdatedAt: cardA.bookmark.updatedAt,
      }),
    }, env);
    expect(rebindRes.status).toBe(409);
    const rebindJson = await rebindRes.json() as { error: string; bookmark?: { id: string } };
    expect(rebindJson.error).toBe('bookmark_conflict');
    expect(rebindJson.bookmark?.id).toBe('bm-b');

    // Verify both cards and revision remain intact.
    const afterList = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, { headers }, env)).json() as {
      revision: number;
      bookmarks: Array<{ id: string; title: string; pinned: boolean; port: number; path: string }>;
    };
    expect(afterList.revision).toBe(cardB.revision);
    expect(afterList.bookmarks.map((b) => b.id)).toEqual(['bm-b', 'bm-a']);
    expect(afterList.bookmarks[0]).toMatchObject({ id: 'bm-b', title: 'Card B', pinned: true, port: 4000, path: '/b' });
    expect(afterList.bookmarks[1]).toMatchObject({ id: 'bm-a', title: 'Card A', pinned: false, port: 3000, path: '/a' });
  });

  it('supports optional backward-compatible managedAppId on POST and preserves it across metadata edits', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = humanHeaders('user-1');

    // Legacy bookmark omits managedAppId.
    const legacyRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 3000, path: '/', title: 'Legacy' }),
    }, env);
    expect(legacyRes.status).toBe(200);
    const legacyJson = await legacyRes.json() as { bookmark: Record<string, unknown> };
    expect('managedAppId' in legacyJson.bookmark).toBe(false);

    // Reject invalid managedAppId.
    const badRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 18500, managedAppId: 'INVALID ID!' }),
    }, env);
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: string }).error).toBe('invalid_managed_app_id');

    // Create linked bookmark.
    const appRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 18500, path: '/ui', title: 'Demo App', pinned: true, managedAppId: 'demo-app' }),
    }, env);
    expect(appRes.status).toBe(200);
    const appJson = await appRes.json() as { bookmark: { id: string; port: number; managedAppId?: string } };
    expect(appJson.bookmark.managedAppId).toBe('demo-app');

    // Human edit without managedAppId preserves link.
    const editRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: appJson.bookmark.id, serverId: 'srv-1', port: 18500, path: '/ui', title: 'Renamed Demo' }),
    }, env);
    expect(editRes.status).toBe(200);
    const editJson = await editRes.json() as { bookmark: { id: string; title: string; managedAppId?: string } };
    expect(editJson.bookmark.title).toBe('Renamed Demo');
    expect(editJson.bookmark.managedAppId).toBe('demo-app');

    // Port update by managedAppId without explicit id updates same bookmark card in place.
    const bumpRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 18501, path: '/ui', managedAppId: 'demo-app' }),
    }, env);
    expect(bumpRes.status).toBe(200);
    const bumpJson = await bumpRes.json() as { bookmark: { id: string; port: number; managedAppId?: string } };
    expect(bumpJson.bookmark.id).toBe(appJson.bookmark.id);
    expect(bumpJson.bookmark.port).toBe(18501);

    // Explicit null clears managedAppId.
    const clearRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: appJson.bookmark.id, serverId: 'srv-1', port: 18501, path: '/ui', managedAppId: null }),
    }, env);
    expect(clearRes.status).toBe(200);
    const clearJson = await clearRes.json() as { bookmark: Record<string, unknown> };
    expect('managedAppId' in clearJson.bookmark).toBe(false);
  });

  it('supports PATCH managedAppId updates, ownership conflict guards, and guarded DELETE expectedManagedAppId', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = humanHeaders('user-1');

    // Create manual unlinked bookmark at :18550/app.
    const manualRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bm-manual', serverId: 'srv-1', port: 18550, path: '/app', title: 'Manual Card' }),
    }, env);
    expect(manualRes.status).toBe(200);

    // Managed app without explicit card id cannot hijack an existing unlinked manual card.
    const hijackManual = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 18550, path: '/app', title: 'Auto App', managedAppId: 'app-a' }),
    }, env);
    expect(hijackManual.status).toBe(409);

    // PATCH empty body rejected.
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({}),
    }, env)).status).toBe(400);

    // PATCH invalid managedAppId rejected.
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ managedAppId: 'BAD ID' }),
    }, env)).status).toBe(400);

    // PATCH managedAppId alone links card.
    const patchLink = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ managedAppId: 'app-a' }),
    }, env);
    expect(patchLink.status).toBe(200);
    expect(((await patchLink.json()) as { bookmark: { managedAppId?: string; pinned: boolean } }).bookmark).toMatchObject({
      managedAppId: 'app-a',
      pinned: false,
    });

    // Another app cannot overwrite app-a's card via POST.
    const overwriteOtherApp = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ serverId: 'srv-1', port: 18550, path: '/app', managedAppId: 'app-b' }),
    }, env);
    expect(overwriteOtherApp.status).toBe(409);

    // Create a second card and verify PATCH duplicate managedAppId returns 409.
    await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bm-other', serverId: 'srv-1', port: 18551, path: '/', title: 'Other' }),
    }, env);
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-other`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ managedAppId: 'app-a' }),
    }, env)).status).toBe(409);

    // PATCH pinned alone preserves managedAppId.
    const patchPin = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ pinned: true }),
    }, env);
    expect(patchPin.status).toBe(200);
    expect(((await patchPin.json()) as { bookmark: { managedAppId?: string; pinned: boolean } }).bookmark).toMatchObject({
      managedAppId: 'app-a',
      pinned: true,
    });

    // Guarded DELETE with wrong expectedManagedAppId leaves the bookmark intact.
    const wrongDel = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual?expectedManagedAppId=app-b`, {
      method: 'DELETE',
      headers,
    }, env);
    expect(wrongDel.status).toBe(200);
    expect(((await wrongDel.json()) as { deleted: boolean; bookmarks: Array<{ id: string }> }).deleted).toBe(false);

    // PATCH pinned + managedAppId=null atomically unpins and clears link.
    const patchBoth = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ pinned: false, managedAppId: null }),
    }, env);
    expect(patchBoth.status).toBe(200);
    const patchBothBm = ((await patchBoth.json()) as { bookmark: Record<string, unknown> }).bookmark;
    expect(patchBothBm.pinned).toBe(false);
    expect('managedAppId' in patchBothBm).toBe(false);

    // Guarded DELETE after link was cleared also preserves the manual bookmark.
    const clearedDel = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/bm-manual?expectedManagedAppId=app-a`, {
      method: 'DELETE',
      headers,
    }, env);
    expect(clearedDel.status).toBe(200);
    expect(((await clearedDel.json()) as { deleted: boolean; bookmarks: Array<{ id: string }> }).deleted).toBe(false);
  });

  it('enforces expectedManagedAppId on POST so stale bookmarkIds cannot reclaim unlinked or recreated manual cards', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Office Mac', node_role: 'full', revoked_at: null },
      { id: 'srv-2', user_id: 'user-1', name: 'Other Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const headers = humanHeaders('user-1');

    // Invalid expectedManagedAppId returns 400.
    const badExpected = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'bm-any',
        serverId: 'srv-1',
        port: 18600,
        expectedManagedAppId: 'INVALID!',
      }),
    }, env);
    expect(badExpected.status).toBe(400);
    expect(((await badExpected.json()) as { error: string }).error).toBe('invalid_managed_app_id');

    // Create linked card for app-a.
    const createdRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        serverId: 'srv-1',
        port: 18600,
        path: '/ui',
        title: 'App A',
        pinned: true,
        managedAppId: 'app-a',
      }),
    }, env);
    expect(createdRes.status).toBe(200);
    const createdId = ((await createdRes.json()) as { bookmark: { id: string } }).bookmark.id;

    // Normal port migration succeeds with expectedManagedAppId.
    const migrateRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdId,
        serverId: 'srv-1',
        port: 18601,
        path: '/ui',
        title: 'App A',
        pinned: true,
        managedAppId: 'app-a',
        expectedManagedAppId: 'app-a',
      }),
    }, env);
    expect(migrateRes.status).toBe(200);
    expect(((await migrateRes.json()) as { bookmark: { id: string; port: number } }).bookmark).toMatchObject({
      id: createdId,
      port: 18601,
    });

    // User unlinks and unpins the card.
    const unlinkRes = await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${createdId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ managedAppId: null, pinned: false }),
    }, env);
    expect(unlinkRes.status).toBe(200);

    // Automated sync carrying old id + expectedManagedAppId gets 409 with bookmark and leaves card untouched.
    const reclaimRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdId,
        serverId: 'srv-1',
        port: 18601,
        path: '/ui',
        title: 'App A',
        pinned: true,
        managedAppId: 'app-a',
        expectedManagedAppId: 'app-a',
      }),
    }, env);
    expect(reclaimRes.status).toBe(409);
    const reclaimJson = await reclaimRes.json() as { error: string; bookmark?: { id: string; managedAppId?: string; pinned: boolean } };
    expect(reclaimJson.error).toBe('bookmark_conflict');
    expect(reclaimJson.bookmark?.id).toBe(createdId);
    expect(reclaimJson.bookmark?.pinned).toBe(false);
    expect(reclaimJson.bookmark?.managedAppId).toBeUndefined();

    // User deletes the card and creates a manual card at the same address.
    expect((await app.request(`${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${createdId}`, { method: 'DELETE', headers }, env)).status).toBe(200);
    const manualRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'bm-manual-same-addr',
        serverId: 'srv-1',
        port: 18601,
        path: '/ui',
        title: 'Manual Recreated',
        pinned: false,
      }),
    }, env);
    expect(manualRes.status).toBe(200);

    // Stale id + expectedManagedAppId returns 404 (without expectedUpdatedAt!) and preserves manual card.
    const stale404 = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdId,
        serverId: 'srv-1',
        port: 18601,
        path: '/ui',
        title: 'App A',
        pinned: true,
        managedAppId: 'app-a',
        expectedManagedAppId: 'app-a',
      }),
    }, env);
    expect(stale404.status).toBe(404);

    // Older caller sending stale id without expectedManagedAppId also gets 409 and cannot hijack manual card.
    const staleLegacy = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdId,
        serverId: 'srv-1',
        port: 18601,
        path: '/ui',
        title: 'App A',
        pinned: true,
        managedAppId: 'app-a',
      }),
    }, env);
    expect(staleLegacy.status).toBe(409);

    const listAfter = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, { headers }, env)).json() as {
      bookmarks: Array<{ id: string; title: string; pinned: boolean; managedAppId?: string }>;
    };
    expect(listAfter.bookmarks).toHaveLength(1);
    expect(listAfter.bookmarks[0]).toMatchObject({
      id: 'bm-manual-same-addr',
      title: 'Manual Recreated',
      pinned: false,
    });
    expect(listAfter.bookmarks[0]?.managedAppId).toBeUndefined();
  });

  it('enforces dedicated /managed routes and binds managed deletes to source serverId across cross-server moves', async () => {
    const { db } = makeMemDb([
      { id: 'srv-1', user_id: 'user-1', name: 'Origin Mac', node_role: 'full', revoked_at: null },
      { id: 'srv-2', user_id: 'user-1', name: 'Target Mac', node_role: 'full', revoked_at: null },
    ]);
    const env = makeEnv(db);
    const app = buildApp(env);
    const hHeaders = humanHeaders('user-1');
    const srv1Headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DAEMON_TOKEN}`,
      [SERVER_ID_HEADER]: 'srv-1',
    };
    const srv2Headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DAEMON_TOKEN}`,
      [SERVER_ID_HEADER]: 'srv-2',
    };

    // POST /managed requires valid non-null managedAppId.
    expect((await app.request(LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH, {
      method: 'POST',
      headers: srv1Headers,
      body: JSON.stringify({ port: 18610, title: 'Missing AppId' }),
    }, env)).status).toBe(400);
    expect((await app.request(LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH, {
      method: 'POST',
      headers: srv1Headers,
      body: JSON.stringify({ port: 18610, title: 'Null AppId', managedAppId: null }),
    }, env)).status).toBe(400);

    // Create linked card on srv-1 via /managed.
    const createRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH, {
      method: 'POST',
      headers: srv1Headers,
      body: JSON.stringify({ port: 18610, path: '/app', title: 'App A', pinned: true, managedAppId: 'app-a' }),
    }, env);
    expect(createRes.status).toBe(200);
    const cardId = ((await createRes.json()) as { bookmark: { id: string; serverId: string; managedAppId?: string } }).bookmark.id;

    // Human manually moves card to srv-2 while omitting managedAppId (link stays app-a).
    const moveRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'POST',
      headers: hHeaders,
      body: JSON.stringify({ id: cardId, serverId: 'srv-2', port: 18610, path: '/app', title: 'Moved' }),
    }, env);
    expect(moveRes.status).toBe(200);

    // Origin daemon srv-1 cannot spoof expectedServerId=srv-2 on DELETE /managed/:id.
    expect((await app.request(
      `${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/${cardId}?expectedManagedAppId=app-a&expectedServerId=srv-2`,
      { method: 'DELETE', headers: srv1Headers },
      env,
    )).status).toBe(403);

    // Origin daemon srv-1 uninstalling WITHOUT re-sync (both with and without explicit expectedServerId)
    // must preserve the moved srv-2 card.
    const delOrigin = await app.request(
      `${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/${cardId}?expectedManagedAppId=app-a&expectedServerId=srv-1`,
      { method: 'DELETE', headers: srv1Headers },
      env,
    );
    expect(delOrigin.status).toBe(200);
    expect(((await delOrigin.json()) as { deleted: boolean }).deleted).toBe(false);

    const delOriginLegacy = await app.request(
      `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/${cardId}?expectedManagedAppId=app-a`,
      { method: 'DELETE', headers: srv1Headers },
      env,
    );
    expect(delOriginLegacy.status).toBe(200);
    expect(((await delOriginLegacy.json()) as { deleted: boolean }).deleted).toBe(false);

    const listAfterOrigin = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, { headers: hHeaders }, env)).json() as {
      bookmarks: Array<{ id: string; serverId: string; title: string; managedAppId?: string }>;
    };
    expect(listAfterOrigin.bookmarks).toHaveLength(1);
    expect(listAfterOrigin.bookmarks[0]).toMatchObject({
      id: cardId,
      serverId: 'srv-2',
      title: 'Moved',
      managedAppId: 'app-a',
    });

    // Control: DELETE /managed/:id from owning server srv-2 with matching appId succeeds.
    const delOwner = await app.request(
      `${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/${cardId}?expectedManagedAppId=app-a&expectedServerId=srv-2`,
      { method: 'DELETE', headers: srv2Headers },
      env,
    );
    expect(delOwner.status).toBe(200);
    expect(((await delOwner.json()) as { deleted: boolean }).deleted).toBe(true);
    const listFinal = await (await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, { headers: hHeaders }, env)).json() as {
      bookmarks: unknown[];
    };
    expect(listFinal.bookmarks).toHaveLength(0);
  });
});
