import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
} from '../../shared/local-preview-bookmarks.js';
import {
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_TYPE,
} from '../../shared/shared-machine-authority.js';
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

function makeMemDb(servers: ServerRow[]): { db: Database; prefs: Map<string, string>; serversById: Map<string, ServerRow> } {
  const prefs = new Map<string, string>();
  const serversById = new Map(servers.map((s) => [s.id, s]));
  const keyFor = (userId: string, key: string) => `${userId}:${key}`;

  const makeTx = (): Database => ({
    query: async <T = unknown>(sql: string): Promise<T[]> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return [activeUser as T];
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('from server_shares ss join servers s')) return [{ shared: false }] as T[];
      if (s.includes('as shared')) return [{ shared: false }] as T[];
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

    // Delegated participant daemon denied.
    const participantJwt = await signJwt({
      typ: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: 'user-1',
      serverId: 'srv-1',
      actorUserId: 'guest-2',
      role: 'participant',
    }, JWT_KEY, 300);
    const participantRes = await app.request(LOCAL_PREVIEW_BOOKMARKS_API_PATH, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        [SERVER_ID_HEADER]: 'srv-1',
        [SHARED_MACHINE_AUTHORITY_HEADER]: participantJwt,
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
});
