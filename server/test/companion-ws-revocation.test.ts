/**
 * @vitest-environment node
 */
import { createServer, type Server as HttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ACCOUNT_SESSION_JWT_TYPE, COMPANION_ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { COOKIE_ACCOUNTS, COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { ONLYOFFICE_DOC_WS_PATH } from '../../shared/cloud-docs.js';
import { GLOBAL_TASK_WS_PATH, GLOBAL_TASK_WS_TICKET_TYPE } from '../../shared/global-task-mode.js';
import { EXPECTED_USER_ID_HEADER } from '../../shared/http-header-names.js';
import { REMOTE_DESKTOP_SERVER_ID_QUERY, REMOTE_DESKTOP_SIGNALING_PATH } from '../../shared/remote-desktop.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { REMOTE_VOICE_WS_PATH, REMOTE_VOICE_WS_TICKET_TYPE } from '../../shared/remote-voice.js';
import { ACCOUNT_WS_CLOSE_CODE } from '../../shared/user-status.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { buildApp, buildEnterpriseHostDeps, setupWebSocketUpgrade } from '../src/index.js';
import { clearTcpTunnelTicketsForTests } from '../src/routes/local-tcp-tunnel.js';
import { randomHex, sha256Hex, signJwt, verifyJwt } from '../src/security/crypto.js';
import { alignedSessionIssuedAt } from '../src/security/user-status.js';
import {
  COMPANION_REVOKED_WS_REASON,
  parseCompanionTicketClaims,
  parseCompanionWsFilter,
} from '../src/security/companion-ws.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { pushStreamHub } from '../src/services/push-stream-hub.js';
import { remoteVoiceHub } from '../src/services/remote-voice-hub.js';
import {
  ACCOUNT_REVOCATION_CHANNEL,
  closeConnectionsOfInactiveUsers,
  getAccountRevocationPodEpoch,
  handleAccountNotifyPayload,
  revokeCompanionWsSessions,
} from '../src/ws/account-watch.js';
import { WsBridge } from '../src/ws/bridge.js';

const SIGNING_KEY = 'companion-ws-test-signing-key-32b!!';
const ORIGIN = 'http://localhost:3000';
const DAEMON_TOKEN_B = 'daemon-token-b';
const DAEMON_TOKEN_CTRL_B = 'daemon-token-ctrl-b';

interface SimUser {
  id: string;
  username: string;
  display_name: string | null;
  status: 'active' | 'pending' | 'disabled';
  sessions_valid_after: number;
  password_must_change: boolean;
  is_admin: boolean;
  role: string;
}

interface SimServer {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  node_role: 'full' | 'controlled';
  revoked_at: number | null;
}

interface SimRefreshToken {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: number;
  used_at: number | null;
}

interface SimShare {
  id: string;
  serverId: string;
  targetUserId: string;
  role: 'viewer' | 'participant';
  revokedAt: number | null;
  expiresAt: number | null;
}

function createCompanionWsTestDb() {
  const users = new Map<string, SimUser>();
  const servers = new Map<string, SimServer>();
  const refreshTokens = new Map<string, SimRefreshToken>();
  const docWsTickets = new Map<string, { claims_json: string; expires_at: number }>();
  const shares = new Map<string, SimShare>();
  const pgNotifies: Array<{ channel: string; payload: string }> = [];
  const queryLog: string[] = [];
  const throwOnUserAccess = new Set<string>();

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = norm(sql);
      queryLog.push(s);
      if (s.includes('from users u where u.id = any($1::text[])') && s.includes("u.status = 'active'")) {
        const ids = Array.isArray(params[0]) ? (params[0] as string[]) : [];
        if (s.includes('sessions_valid_after > 0')) {
          return ids
            .map((id) => users.get(id))
            .filter((u): u is SimUser => Boolean(u && u.status === 'active' && u.sessions_valid_after > 0))
            .map((u) => ({ id: u.id, sessions_valid_after: u.sessions_valid_after })) as T[];
        }
        return ids
          .map((id) => users.get(id))
          .filter((u): u is SimUser => Boolean(u && u.status === 'active'))
          .map((u) => ({ id: u.id })) as T[];
      }
      if (s.includes('from refresh_tokens where user_id = $1 and used_at is null and expires_at > $2')) {
        const uid = String(params[0]);
        const now = Number(params[1] ?? Date.now());
        return [...refreshTokens.values()]
          .filter((rt) => rt.user_id === uid && rt.used_at === null && rt.expires_at > now)
          .map((rt) => ({ family_id: rt.family_id })) as T[];
      }
      if (s.includes('from server_shares')) {
        const now = Number(params[0]);
        const targetUserId = String(params[1]);
        const serverId = String(params[2]);
        return [...shares.values()]
          .filter((sh) => (
            sh.targetUserId === targetUserId
            && sh.serverId === serverId
            && sh.revokedAt === null
            && (sh.expiresAt === null || sh.expiresAt > now)
          ))
          .map((sh) => ({
            target_kind: 'server',
            id: sh.id,
            server_id: sh.serverId,
            session_name: null,
            sub_session_id: null,
            target_user_id: sh.targetUserId,
            role: sh.role,
            created_by: servers.get(sh.serverId)?.user_id ?? 'owner',
            created_at: 1_000,
            updated_at: 1_000,
            expires_at: sh.expiresAt,
            revoked_at: sh.revokedAt,
          })) as T[];
      }
      if (s.includes('select distinct actor.id as actor_id from servers s')) {
        const sid = String(params[0] ?? '');
        const actors = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        const srv = servers.get(sid);
        if (!srv || srv.revoked_at !== null || srv.node_role !== 'controlled') return [] as T[];
        if (users.get(srv.user_id)?.status !== 'active') return [] as T[];
        return actors
          .filter((aid) => aid === srv.user_id && users.get(aid)?.status === 'active')
          .map((aid) => ({ actor_id: aid })) as T[];
      }
      if (s.includes('from servers s')) {
        const uid = String(params[0] ?? '');
        return [...servers.values()]
          .filter((srv) => srv.user_id === uid && srv.revoked_at === null)
          .map((srv) => ({
            id: srv.id,
            name: srv.name,
            user_id: srv.user_id,
            node_role: srv.node_role,
            status: 'online',
            owner_status: users.get(srv.user_id)?.status ?? 'active',
          })) as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      queryLog.push(s);
      if (s.includes('from servers s join users o on o.id = s.user_id where s.id = $2')) {
        const uid = String(params[0] ?? '');
        const sid = String(params[1] ?? '');
        const srv = servers.get(sid);
        return {
          actor_status: users.get(uid)?.status ?? null,
          owner_status: srv ? (users.get(srv.user_id)?.status ?? null) : null,
        } as T;
      }
      if (s.includes('select status, sessions_valid_after, password_must_change from users where id = $1')) {
        const uid = String(params[0]);
        if (throwOnUserAccess.has(uid)) {
          throw new Error(`simulated_user_access_error:${uid}`);
        }
        const u = users.get(uid);
        return (u ? { status: u.status, sessions_valid_after: u.sessions_valid_after, password_must_change: u.password_must_change } : null) as T | null;
      }
      if (s.includes('select status from users where id = $1')) {
        const u = users.get(String(params[0]));
        return (u ? { status: u.status } : null) as T | null;
      }
      if (s.includes('from users where id = $1')) {
        return (users.get(String(params[0])) ?? null) as T | null;
      }
      if (s === 'select id from servers where id = $1') {
        const srv = servers.get(String(params[0] ?? ''));
        return (srv ? { id: srv.id } : null) as T | null;
      }
      if (s === 'select node_role from servers where id = $1') {
        const srv = servers.get(String(params[0] ?? ''));
        return (srv ? { node_role: srv.node_role } : null) as T | null;
      }
      if (s.includes('select exists (select 1 from servers where id = $1)')) {
        return { exists: servers.has(String(params[0])) } as T;
      }
      if (s.includes('from servers where id = $1 and revoked_at is null')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.revoked_at !== null) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(String(params[1])) : owner;
        return {
          node_role: srv.node_role,
          user_id: srv.user_id,
          owner_status: owner?.status ?? 'active',
          actor_status: actor?.status ?? 'active',
        } as T;
      }
      if (s.includes('select token_hash, user_id,') && s.includes('from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        return {
          token_hash: srv.token_hash,
          user_id: srv.user_id,
          name: srv.name,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: users.get(srv.user_id)?.status ?? 'active',
        } as T;
      }
      if (s.includes('select id, user_id') && s.includes('from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.revoked_at !== null) return null;
        return {
          id: srv.id,
          user_id: srv.user_id,
          owner_status: users.get(srv.user_id)?.status ?? 'active',
        } as T;
      }
      if (s.includes('select user_id') && s.includes('from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.revoked_at !== null) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(String(params[1])) : owner;
        return {
          user_id: srv.user_id,
          owner_status: owner?.status ?? 'active',
          actor_status: actor?.status ?? 'active',
        } as T;
      }
      if (s.includes('select node_role, revoked_at from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        return (srv ? { node_role: srv.node_role, revoked_at: srv.revoked_at } : null) as T | null;
      }
      if (s.includes('delete from cloud_doc_ws_tickets where token_hash = $1 and expires_at > $2 returning claims_json')) {
        const hash = String(params[0]);
        const now = Number(params[1] ?? Date.now());
        const row = docWsTickets.get(hash);
        if (!row) return null;
        docWsTickets.delete(hash);
        if (row.expires_at <= now) return null;
        return { claims_json: row.claims_json } as T;
      }
      if (s.includes('from refresh_tokens where token_hash = $1')) {
        const hash = String(params[0]);
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash !== hash) continue;
          return {
            id: rt.id,
            user_id: rt.user_id,
            family_id: rt.family_id,
            used_at: rt.used_at,
            expires_at: rt.expires_at,
          } as T;
        }
        return null;
      }
      if (s.includes('from refresh_tokens where family_id = $1 and user_id = $2')) {
        const fid = String(params[0]);
        const uid = String(params[1]);
        const now = Number(params[2] ?? Date.now());
        for (const rt of refreshTokens.values()) {
          if (rt.family_id === fid && rt.user_id === uid && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id } as T;
          }
        }
        return null;
      }
      if (s.includes('from servers s') && s.includes('where s.id = $3')) {
        const uid = String(params[0] ?? '');
        const serverId = String(params[2] ?? '');
        const srv = servers.get(serverId);
        if (!srv || srv.revoked_at !== null || srv.user_id !== uid) return null;
        return {
          id: srv.id,
          node_id: `node_${srv.id}`,
          user_id: srv.user_id,
          node_role: srv.node_role,
          access_role: 'owner',
          access_expires_at: null,
          access_source: 'owner',
          exec_granted: true,
        } as T;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const s = norm(sql);
      queryLog.push(s);
      if (s.startsWith('insert into cloud_doc_ws_tickets')) {
        docWsTickets.set(String(params[0]), {
          claims_json: String(params[1]),
          expires_at: Number(params[2]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('delete from cloud_doc_ws_tickets where expires_at <=')) {
        const now = Number(params[0]);
        for (const [k, v] of docWsTickets) {
          if (v.expires_at <= now) docWsTickets.delete(k);
        }
        return { changes: 0 };
      }
      if (s.startsWith('update refresh_tokens set used_at = $1 where user_id = $2 and family_id = $3')) {
        const usedAt = Number(params[0]);
        const uid = String(params[1]);
        const fid = String(params[2]);
        let changes = 0;
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.family_id === fid && rt.used_at === null) {
            rt.used_at = usedAt;
            changes += 1;
          }
        }
        return { changes };
      }
      if (s.includes('pg_notify')) {
        pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => {},
    close: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  } as unknown as Database;

  return { db, users, servers, refreshTokens, docWsTickets, shares, pgNotifies, queryLog, throwOnUserAccess };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: ORIGIN,
    SERVER_URL: 'http://localhost:3000',
  } as unknown as Env;
}

async function listenHttpServer(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected address');
  return addr.port;
}

type WsConnectResult =
  | { opened: true; ws: WebSocket; closedPromise: Promise<{ code: number; reason: string }> }
  | { opened: false; statusCode?: number };

async function openWs(url: string, trackedSockets: WebSocket[]): Promise<WsConnectResult> {
  return await new Promise<WsConnectResult>((resolve) => {
    const ws = new WebSocket(url, { headers: { Origin: ORIGIN } });
    trackedSockets.push(ws);
    let settled = false;
    const closedPromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
      ws.on('close', (code, reason) => {
        resolveClose({ code, reason: reason.toString('utf8') });
      });
    });
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      resolve({ opened: true, ws, closedPromise });
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ opened: false, statusCode: res.statusCode });
    });
    ws.once('error', () => {
      if (settled) return;
      settled = true;
      resolve({ opened: false });
    });
  });
}

async function connectAuthenticatedDaemon(
  baseWsUrl: string,
  serverId: string,
  token: string,
  trackedSockets: WebSocket[],
): Promise<WebSocket> {
  const ws = new WebSocket(`${baseWsUrl}/api/server/${serverId}/ws`);
  trackedSockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'auth', serverId, token }));
      resolve();
    });
    ws.once('error', reject);
  });
  const deadline = Date.now() + 2000;
  while (!WsBridge.get(serverId).isDaemonConnected() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  if (!WsBridge.get(serverId).isDaemonConnected()) {
    throw new Error(`Daemon ${serverId} failed to authenticate`);
  }
  return ws;
}

describe('Companion WS provenance, real-time handshake re-verification, and selective revocation', () => {
  let state: ReturnType<typeof createCompanionWsTestDb>;
  let env: Env;
  let httpServer: HttpServer | null = null;
  let baseUrl = '';
  let baseWsUrl = '';
  let openSockets: WebSocket[] = [];
  let pluginAllowedPairs: Set<string>;
  let pluginHookOverride: ((db: Database, parentUserId: string, targetUserId: string, now: number) => Promise<boolean>) | null;
  let srvSeq = 0;
  let srvBId = 'srv_b';
  let srvCtrlBId = 'srv_ctrl_b';
  let srvSharedId = 'srv_shared';

  beforeEach(async () => {
    clearTcpTunnelTicketsForTests();
    WsBridge.getAll().clear();
    remoteVoiceHub.stop();
    state = createCompanionWsTestDb();
    env = makeEnv(state.db);
    openSockets = [];
    pluginAllowedPairs = new Set(['parent_a->user_b', 'parent_d->user_b']);
    pluginHookOverride = null;
    srvSeq += 1;
    srvBId = `srv_b_${srvSeq}`;
    srvCtrlBId = `srv_ctrl_b_${srvSeq}`;
    srvSharedId = `srv_shared_${srvSeq}`;

    state.users.set('parent_a', {
      id: 'parent_a', username: 'parenta', display_name: 'Parent A',
      status: 'active', sessions_valid_after: 1_000, password_must_change: false, is_admin: false, role: 'member',
    });
    state.users.set('parent_d', {
      id: 'parent_d', username: 'parentd', display_name: 'Parent D',
      status: 'active', sessions_valid_after: 1_000, password_must_change: false, is_admin: false, role: 'member',
    });
    state.users.set('user_b', {
      id: 'user_b', username: 'userb', display_name: 'User B',
      status: 'active', sessions_valid_after: 1_000, password_must_change: false, is_admin: false, role: 'member',
    });
    state.users.set('owner_x', {
      id: 'owner_x', username: 'ownerx', display_name: 'Owner X',
      status: 'active', sessions_valid_after: 1_000, password_must_change: false, is_admin: false, role: 'member',
    });

    state.servers.set(srvBId, {
      id: srvBId, user_id: 'user_b', name: 'B Host',
      token_hash: sha256Hex(DAEMON_TOKEN_B), node_role: 'full', revoked_at: null,
    });
    state.servers.set(srvCtrlBId, {
      id: srvCtrlBId, user_id: 'user_b', name: 'B Ctrl',
      token_hash: sha256Hex(DAEMON_TOKEN_CTRL_B), node_role: 'controlled', revoked_at: null,
    });
    state.servers.set(srvSharedId, {
      id: srvSharedId, user_id: 'owner_x', name: 'Shared Host',
      token_hash: sha256Hex('daemon-shared'), node_role: 'full', revoked_at: null,
    });
    state.shares.set('share_b', {
      id: 'share_b', serverId: srvSharedId, targetUserId: 'user_b',
      role: 'viewer', revokedAt: null, expiresAt: null,
    });

    state.refreshTokens.set('rt_a_slot_b', {
      id: 'rt_b_1',
      user_id: 'user_b',
      token_hash: sha256Hex('raw_slot_b_1'),
      family_id: 'fam_slot_b_1',
      expires_at: Date.now() + 3_600_000,
      used_at: null,
    });
    state.refreshTokens.set('rt_other_slot_b', {
      id: 'rt_b_2',
      user_id: 'user_b',
      token_hash: sha256Hex('raw_slot_b_2'),
      family_id: 'fam_slot_b_2',
      expires_at: Date.now() + 3_600_000,
      used_at: null,
    });

    __setLoadedEnterpriseServerPluginForTests({
      name: 'enterprise-companion-ws-test',
      schemaCompat: { minVersion: 1, maxVersion: 1 },
      registerRoutes: () => {},
      canActAsCompanionAccount: async (db, parentUserId, targetUserId, now) => {
        if (pluginHookOverride) return pluginHookOverride(db, parentUserId, targetUserId, now);
        return pluginAllowedPairs.has(`${parentUserId}->${targetUserId}`);
      },
    });

    const app = buildApp(env);
    httpServer = createServer(async (req, res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const response = await app.fetch(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        body: req.method !== 'GET' && req.method !== 'HEAD' ? body : undefined,
      }), env);
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    setupWebSocketUpgrade(httpServer, env);
    const port = await listenHttpServer(httpServer);
    baseUrl = `http://127.0.0.1:${port}`;
    baseWsUrl = `ws://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const ws of openSockets) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    openSockets = [];
    WsBridge.getAll().clear();
    remoteVoiceHub.stop();
    __setLoadedEnterpriseServerPluginForTests(null);
    clearTcpTunnelTicketsForTests();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = null;
    }
  });

  function signNativeUserJwt(userId: string, iatSec = Math.floor(Date.now() / 1000)): string {
    return signJwt({ sub: userId, type: ACCOUNT_SESSION_JWT_TYPE, role: 'member', iat: iatSec }, SIGNING_KEY, 3600);
  }

  function signCompanionJwt(opts: {
    parentUserId?: string;
    targetUserId?: string;
    source?: 'plugin' | 'slot';
    slotFamilyHash?: string;
    parentIat?: number;
    targetIat?: number;
  }): string {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt({
      sub: opts.targetUserId ?? 'user_b',
      parentSub: opts.parentUserId ?? 'parent_a',
      type: COMPANION_ACCOUNT_SESSION_JWT_TYPE,
      source: opts.source ?? 'plugin',
      ...(opts.slotFamilyHash ? { slotFamilyHash: opts.slotFamilyHash } : {}),
      parentIat: opts.parentIat ?? nowSec,
      iat: opts.targetIat ?? nowSec,
      jti: randomHex(12),
    }, SIGNING_KEY, 300);
  }

  async function mintTickets(authToken: string, expectedUserId: string) {
    const headers = {
      Authorization: `Bearer ${authToken}`,
      [EXPECTED_USER_ID_HEADER]: expectedUserId,
      'Content-Type': 'application/json',
    };
    const [wsRes, rdRes, gtRes, voiceRes, tcpRes, docRes, shareRes] = await Promise.all([
      fetch(`${baseUrl}/api/auth/ws-ticket`, { method: 'POST', headers, body: JSON.stringify({ serverId: srvBId }) }),
      fetch(`${baseUrl}/api/auth/ws-ticket`, { method: 'POST', headers, body: JSON.stringify({ serverId: srvCtrlBId }) }),
      fetch(`${baseUrl}/api/global-tasks/ws-ticket`, { method: 'POST', headers }),
      fetch(`${baseUrl}/api/voice/ws-ticket`, { method: 'POST', headers }),
      fetch(`${baseUrl}/api/server/${srvBId}/tcp-tunnel/ticket`, { method: 'POST', headers, body: JSON.stringify({ port: 8080 }) }),
      fetch(`${baseUrl}/api/onlyoffice/doc-ws-ticket`, { method: 'POST', headers, body: JSON.stringify({ serverId: srvBId, path: '/notes.docx' }) }),
      fetch(`${baseUrl}/api/shares/ws-ticket`, { method: 'POST', headers, body: JSON.stringify({ target: { kind: 'server', serverId: srvSharedId } }) }),
    ]);
    return { wsRes, rdRes, gtRes, voiceRes, tcpRes, docRes, shareRes };
  }

  it('preserves companion provenance across all 6 WS ticket routes while leaving normal tickets unchanged, and rejects when plugin/slot missing', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);
    const compToken = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const nativeToken = signNativeUserJwt('user_b');

    const compMint = await mintTickets(compToken, 'user_b');
    for (const [label, res] of Object.entries(compMint)) {
      expect(res.status, `${label} must succeed for valid companion`).toBe(200);
    }

    const wsPayload = verifyJwt(((await compMint.wsRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const gtPayload = verifyJwt(((await compMint.gtRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const voicePayload = verifyJwt(((await compMint.voiceRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const sharePayload = verifyJwt(((await compMint.shareRes.json()) as { ticket: string }).ticket, SIGNING_KEY);

    for (const decoded of [wsPayload, gtPayload, voicePayload, sharePayload]) {
      expect(parseCompanionTicketClaims(decoded, 'user_b')).toEqual({
        kind: 'companion',
        provenance: {
          parentUserId: 'parent_a',
          source: 'plugin',
          parentIat: expect.any(Number),
        },
      });
    }

    // Stored doc-ws ticket in DB also preserves companion provenance
    const { ticket: docTicket } = (await compMint.docRes.json()) as { ticket: string };
    const storedDocRow = state.docWsTickets.get(sha256Hex(docTicket));
    expect(storedDocRow).toBeTruthy();
    expect(parseCompanionTicketClaims(JSON.parse(storedDocRow!.claims_json), 'user_b')).toEqual({
      kind: 'companion',
      provenance: {
        parentUserId: 'parent_a',
        source: 'plugin',
        parentIat: expect.any(Number),
      },
    });

    // Normal personal credentials do NOT write companion provenance claims
    const nativeMint = await mintTickets(nativeToken, 'user_b');
    for (const [label, res] of Object.entries(nativeMint)) {
      expect(res.status, `${label} must succeed for normal user`).toBe(200);
    }
    const nativeWs = verifyJwt(((await nativeMint.wsRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const nativeGt = verifyJwt(((await nativeMint.gtRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const nativeVoice = verifyJwt(((await nativeMint.voiceRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    const nativeShare = verifyJwt(((await nativeMint.shareRes.json()) as { ticket: string }).ticket, SIGNING_KEY);
    for (const decoded of [nativeWs, nativeGt, nativeVoice, nativeShare]) {
      expect(parseCompanionTicketClaims(decoded, 'user_b')).toEqual({ kind: 'standard' });
    }

    // Boundary: without canActAsCompanionAccount plugin AND non-slot source, ws-ticket fails closed
    __setLoadedEnterpriseServerPluginForTests(null);
    const noPluginRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${compToken}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ serverId: srvBId }),
    });
    expect([401, 403]).toContain(noPluginRes.status);
  });

  it('re-verifies companion authorization at every WS upgrade path, rejects unconsumed pre-unbind tickets and malformed companion tickets', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);

    const compToken = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const mintedWhileAllowed = await mintTickets(compToken, 'user_b');
    const wsTicket = ((await mintedWhileAllowed.wsRes.json()) as { ticket: string }).ticket;
    const rdTicket = ((await mintedWhileAllowed.rdRes.json()) as { ticket: string }).ticket;
    const gtTicket = ((await mintedWhileAllowed.gtRes.json()) as { ticket: string }).ticket;
    const voiceTicket = ((await mintedWhileAllowed.voiceRes.json()) as { ticket: string }).ticket;
    const tcpTicket = ((await mintedWhileAllowed.tcpRes.json()) as { ticket: string }).ticket;
    const docTicket = ((await mintedWhileAllowed.docRes.json()) as { ticket: string }).ticket;
    const shareTicket = ((await mintedWhileAllowed.shareRes.json()) as { ticket: string }).ticket;

    // Flip plugin unbind BEFORE any of the already-minted tickets are consumed!
    pluginAllowedPairs.delete('parent_a->user_b');

    const upgradeAttempts: Array<[string, Promise<WsConnectResult>]> = [
      ['server-ws', openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsTicket)}`, openSockets)],
      ['remote-desktop-ws', openWs(`${baseWsUrl}${REMOTE_DESKTOP_SIGNALING_PATH}?${REMOTE_DESKTOP_SERVER_ID_QUERY}=${srvCtrlBId}&ticket=${encodeURIComponent(rdTicket)}`, openSockets)],
      ['share-ws', openWs(`${baseWsUrl}/api/server/${srvSharedId}/ws?ticket=${encodeURIComponent(shareTicket)}`, openSockets)],
      ['global-tasks-ws', openWs(`${baseWsUrl}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket)}`, openSockets)],
      ['voice-ws', openWs(`${baseWsUrl}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(voiceTicket)}`, openSockets)],
      ['tcp-tunnel-ws', openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(tcpTicket)}`, openSockets)],
      ['doc-ws', openWs(`${baseWsUrl}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(docTicket)}`, openSockets)],
    ];

    for (const [name, p] of upgradeAttempts) {
      const res = await p;
      expect(res.opened, `${name} must reject pre-unbind ticket`).toBe(false);
      if (!res.opened && res.statusCode !== undefined) {
        expect([401, 403]).toContain(res.statusCode);
      }
    }

    // Slot-sourced companion ticket fails closed when its slot refresh_token family is revoked
    const slotHash = sha256Hex('fam_slot_b_1');
    const slotCompToken = signCompanionJwt({
      parentUserId: 'parent_a',
      targetUserId: 'user_b',
      source: 'slot',
      slotFamilyHash: slotHash,
    });
    const slotMint = await mintTickets(slotCompToken, 'user_b');
    const slotWsTicket = ((await slotMint.wsRes.json()) as { ticket: string }).ticket;
    state.refreshTokens.get('rt_a_slot_b')!.used_at = Date.now();
    const slotRejected = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(slotWsTicket)}`, openSockets);
    expect(slotRejected.opened).toBe(false);
    if (!slotRejected.opened && slotRejected.statusCode !== undefined) {
      expect([401, 403]).toContain(slotRejected.statusCode);
    }
    state.refreshTokens.get('rt_a_slot_b')!.used_at = null;

    // Boundary 2: Malformed / tampered companion tickets (missing source, missing slotFamilyHash, self-parent) MUST fail closed
    const nowSec = Math.floor(Date.now() / 1000);
    const malformedTickets = [
      signJwt({ sub: 'user_b', type: 'ws-ticket', sid: srvBId, jti: randomHex(8), iat: nowSec, sva: 1000, parentSub: 'parent_a' }, SIGNING_KEY, 60),
      signJwt({ sub: 'user_b', type: 'ws-ticket', sid: srvBId, jti: randomHex(8), iat: nowSec, sva: 1000, companionParentUserId: 'parent_a', source: 'slot' }, SIGNING_KEY, 60),
      signJwt({ sub: 'user_b', type: 'ws-ticket', sid: srvBId, jti: randomHex(8), iat: nowSec, sva: 1000, companionParentUserId: 'user_b', source: 'plugin' }, SIGNING_KEY, 60),
      signJwt({ sub: 'user_b', type: 'ws-ticket', sid: srvBId, jti: randomHex(8), iat: nowSec, sva: 1000, companionParentUserId: 'parent_a', source: 'unknown_kind' }, SIGNING_KEY, 60),
    ];
    for (const bad of malformedTickets) {
      const r = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(bad)}`, openSockets);
      expect(r.opened).toBe(false);
      if (!r.opened && r.statusCode !== undefined) expect([401, 403]).toContain(r.statusCode);
    }
    const malformedGt = signJwt({ sub: 'user_b', type: GLOBAL_TASK_WS_TICKET_TYPE, jti: randomHex(8), iat: nowSec, sva: 1000, parentSub: 'parent_a' }, SIGNING_KEY, 60);
    const badGtRes = await openWs(`${baseWsUrl}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(malformedGt)}`, openSockets);
    expect(badGtRes.opened).toBe(false);
    const malformedVoice = signJwt({ sub: 'user_b', type: REMOTE_VOICE_WS_TICKET_TYPE, jti: randomHex(8), iat: nowSec, sva: 1000, companionParentUserId: 'parent_a', source: 'slot' }, SIGNING_KEY, 60);
    const badVoiceRes = await openWs(`${baseWsUrl}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(malformedVoice)}`, openSockets);
    expect(badVoiceRes.opened).toBe(false);

    const malformedDocToken = 'malformed-doc-ticket-1';
    state.docWsTickets.set(sha256Hex(malformedDocToken), {
      claims_json: JSON.stringify({
        serverId: srvBId,
        path: '/notes.docx',
        userId: 'user_b',
        companionParentUserId: 'parent_a',
        sva: 1000,
        iat: nowSec,
      }),
      expires_at: Date.now() + 60_000,
    });
    const badDocRes = await openWs(`${baseWsUrl}${ONLYOFFICE_DOC_WS_PATH}?ticket=${malformedDocToken}`, openSockets);
    expect(badDocRes.opened).toBe(false);
  });

  it('prevents concurrent unbind during async handshake from leaving an active companion socket via pod epoch race protection', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);

    const compToken = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const mint1 = await mintTickets(compToken, 'user_b');
    expect(mint1.wsRes.status).toBe(200);
    expect(mint1.gtRes.status).toBe(200);
    expect(mint1.tcpRes.status).toBe(200);
    expect(mint1.docRes.status).toBe(200);
    const wsTicket = ((await mint1.wsRes.json()) as { ticket: string }).ticket;
    const gtTicket = ((await mint1.gtRes.json()) as { ticket: string }).ticket;
    const tcpTicket = ((await mint1.tcpRes.json()) as { ticket: string }).ticket;
    const docTicket = ((await mint1.docRes.json()) as { ticket: string }).ticket;

    // Race test 1: Pause inside plugin.canActAsCompanionAccount on /api/server/:id/ws, revoke while paused
    let pauseFirstCall = true;
    pluginHookOverride = async (_db, parentUserId, targetUserId) => {
      if (pauseFirstCall) {
        pauseFirstCall = false;
        await new Promise((r) => setTimeout(r, 40));
        await revokeCompanionWsSessions(state.db, { parentUserId, targetUserId });
        pluginAllowedPairs.delete(`${parentUserId}->${targetUserId}`);
        return true; // stale read before unbind took effect!
      }
      return pluginAllowedPairs.has(`${parentUserId}->${targetUserId}`);
    };
    const racedWs = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsTicket)}`, openSockets);
    expect(racedWs.opened).toBe(false);
    expect(WsBridge.get(srvBId).browserCount).toBe(0);

    // Race test 2: Always stale true inside plugin hook while revokeCompanionWsSessions bumps epoch mid-upgrade on global-tasks, tcp-tunnel, and doc-ws
    pluginAllowedPairs.add('parent_a->user_b');
    for (const [label, url] of [
      ['global-tasks', `${baseWsUrl}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket)}`],
      ['tcp-tunnel', `${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(tcpTicket)}`],
      ['doc-ws', `${baseWsUrl}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(docTicket)}`],
    ] as const) {
      pluginHookOverride = async (_db, parentUserId, targetUserId) => {
        await new Promise((r) => setTimeout(r, 25));
        await revokeCompanionWsSessions(state.db, { parentUserId, targetUserId, notifyPg: false });
        return true; // even if stale true returns, epoch bump MUST abort!
      };
      const beforeEpoch = getAccountRevocationPodEpoch();
      const res = await openWs(url, openSockets);
      expect(getAccountRevocationPodEpoch()).toBeGreaterThan(beforeEpoch);
      if (res.opened) {
        const closed = await res.closedPromise;
        expect(closed.code, `${label} concurrent socket must close 4003`).toBe(ACCOUNT_WS_CLOSE_CODE);
      } else {
        expect(res.opened, `${label} concurrent socket rejected`).toBe(false);
      }
    }
    expect(globalTaskHub.hasLiveUserSocket('user_b')).toBe(false);
    expect(WsBridge.get(srvBId).getActiveTcpTunnelSessionCount()).toBe(0);
  });

  it('selectively disconnects only (parentUserId, targetUserId) companion WS locally & via PG NOTIFY without harming native or sibling sessions', async () => {
    const daemonB = await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);
    await connectAuthenticatedDaemon(baseWsUrl, srvCtrlBId, DAEMON_TOKEN_CTRL_B, openSockets);

    const tokParentA = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const tokParentD = signCompanionJwt({ parentUserId: 'parent_d', targetUserId: 'user_b', source: 'plugin' });
    const tokNativeB = signNativeUserJwt('user_b');

    const [mintA, mintD, mintNative] = await Promise.all([
      mintTickets(tokParentA, 'user_b'),
      mintTickets(tokParentD, 'user_b'),
      mintTickets(tokNativeB, 'user_b'),
    ]);
    for (const m of [mintA, mintD, mintNative]) {
      for (const [k, r] of Object.entries(m)) {
        expect(r.status, `${k} mint status`).toBe(200);
      }
    }

    const openAllFor = async (m: Awaited<ReturnType<typeof mintTickets>>) => {
      const wsT = ((await m.wsRes.json()) as { ticket: string }).ticket;
      const rdT = ((await m.rdRes.json()) as { ticket: string }).ticket;
      const gtT = ((await m.gtRes.json()) as { ticket: string }).ticket;
      const voiceT = ((await m.voiceRes.json()) as { ticket: string }).ticket;
      const tcpT = ((await m.tcpRes.json()) as { ticket: string }).ticket;
      const docT = ((await m.docRes.json()) as { ticket: string }).ticket;
      const shareT = ((await m.shareRes.json()) as { ticket: string }).ticket;

      const conns = {
        ws: await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsT)}`, openSockets),
        rd: await openWs(`${baseWsUrl}${REMOTE_DESKTOP_SIGNALING_PATH}?${REMOTE_DESKTOP_SERVER_ID_QUERY}=${srvCtrlBId}&ticket=${encodeURIComponent(rdT)}`, openSockets),
        share: await openWs(`${baseWsUrl}/api/server/${srvSharedId}/ws?ticket=${encodeURIComponent(shareT)}`, openSockets),
        gt: await openWs(`${baseWsUrl}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtT)}`, openSockets),
        voice: await openWs(`${baseWsUrl}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(voiceT)}`, openSockets),
        tcp: await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(tcpT)}`, openSockets),
        doc: await openWs(`${baseWsUrl}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(docT)}`, openSockets),
      };
      for (const [k, res] of Object.entries(conns)) {
        expect(res.opened, `${k} must open`).toBe(true);
      }
      return conns as Record<keyof typeof conns, Extract<WsConnectResult, { opened: true }>>;
    };

    const connsA = await openAllFor(mintA);
    const connsD = await openAllFor(mintD);
    const connsNative = await openAllFor(mintNative);

    // Also attach a native SSE push subscription for user_b
    let sseClosed = false;
    const unsubSse = pushStreamHub.subscribe('user_b', {
      send: () => true,
      close: () => { sseClosed = true; },
      credential: { kind: 'api_key', keyId: 'key_b' },
      sessionEpoch: 1000,
    });

    try {
      for (const [k, conn] of Object.entries(connsA)) {
        expect(conn.ws.readyState, `pre-revoke connsA.${k} readyState`).toBe(WebSocket.OPEN);
      }
      const deps = buildEnterpriseHostDeps({ env });
      state.pgNotifies.length = 0;

      const closedCount = await deps.revokeCompanionWsSessions(state.db, {
        parentUserId: 'parent_a',
        targetUserId: 'user_b',
      });
      // 7 companion connections under parent_a -> user_b (ws, rd, share, gt, voice, tcp, doc)
      expect(closedCount).toBe(7);

      for (const [k, conn] of Object.entries(connsA)) {
        const closed = await conn.closedPromise;
        expect(closed.code, `parent_a ${k} must close with 4003`).toBe(ACCOUNT_WS_CLOSE_CODE);
        expect(closed.reason, `parent_a ${k} must close with companion_revoked`).toBe(COMPANION_REVOKED_WS_REASON);
      }

      // Let microtasks/timers settle and confirm NO native, NO parent_d, NO daemon, NO SSE was closed!
      await new Promise((r) => setTimeout(r, 40));
      expect(daemonB.readyState).toBe(WebSocket.OPEN);
      expect(sseClosed).toBe(false);
      expect(state.users.get('user_b')!.sessions_valid_after).toBe(1_000);
      expect(state.refreshTokens.get('rt_a_slot_b')!.used_at).toBeNull();

      for (const [k, conn] of Object.entries(connsD)) {
        expect(conn.ws.readyState, `parent_d ${k} must stay OPEN`).toBe(WebSocket.OPEN);
      }
      for (const [k, conn] of Object.entries(connsNative)) {
        expect(conn.ws.readyState, `native B ${k} must stay OPEN`).toBe(WebSocket.OPEN);
      }

      // Verify PG NOTIFY payload emitted
      expect(state.pgNotifies).toHaveLength(1);
      expect(state.pgNotifies[0]!.channel).toBe(ACCOUNT_REVOCATION_CHANNEL);
      expect(JSON.parse(state.pgNotifies[0]!.payload)).toMatchObject({
        kind: 'companion_revoke',
        parentUserId: 'parent_a',
        targetUserId: 'user_b',
        reason: COMPANION_REVOKED_WS_REASON,
      });

      // Now simulate cross-pod PG NOTIFY on Pod B revoking (parent_d, user_b)
      handleAccountNotifyPayload(state.db, JSON.stringify({
        kind: 'companion_revoke',
        parentUserId: 'parent_d',
        targetUserId: 'user_b',
        reason: COMPANION_REVOKED_WS_REASON,
      }));

      for (const [k, conn] of Object.entries(connsD)) {
        const closed = await conn.closedPromise;
        expect(closed.code, `PG NOTIFY parent_d ${k} close code`).toBe(ACCOUNT_WS_CLOSE_CODE);
        expect(closed.reason, `PG NOTIFY parent_d ${k} reason`).toBe(COMPANION_REVOKED_WS_REASON);
      }

      // B's native sockets and SSE MUST still remain OPEN after both companion revocations!
      await new Promise((r) => setTimeout(r, 40));
      for (const [k, conn] of Object.entries(connsNative)) {
        expect(conn.ws.readyState, `native B ${k} survives cross-pod companion revoke`).toBe(WebSocket.OPEN);
      }
      expect(daemonB.readyState).toBe(WebSocket.OPEN);
      expect(sseClosed).toBe(false);
    } finally {
      unsubSse();
    }
  });

  it('POST /api/auth/logout revokes only matching slot-family companion WS and periodic watch has zero overhead without companion sockets', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);

    // 1. Open TWO distinct 'slot' companion sockets (fam_slot_b_1 from this browser, fam_slot_b_2 from another browser),
    //    ONE 'plugin' companion socket (parent_a -> user_b), and ONE native user_b socket.
    const slot1Token = signCompanionJwt({
      parentUserId: 'parent_a', targetUserId: 'user_b', source: 'slot', slotFamilyHash: sha256Hex('fam_slot_b_1'),
    });
    const slot2Token = signCompanionJwt({
      parentUserId: 'parent_a', targetUserId: 'user_b', source: 'slot', slotFamilyHash: sha256Hex('fam_slot_b_2'),
    });
    const pluginToken = signCompanionJwt({
      parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin',
    });
    const nativeToken = signNativeUserJwt('user_b');

    const [tSlot1, tSlot2, tPlugin, tNative] = await Promise.all([
      mintTickets(slot1Token, 'user_b'),
      mintTickets(slot2Token, 'user_b'),
      mintTickets(pluginToken, 'user_b'),
      mintTickets(nativeToken, 'user_b'),
    ]);

    const cSlot1 = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await tSlot1.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cSlot2 = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await tSlot2.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cPlugin = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await tPlugin.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cNative = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await tNative.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);

    expect(cSlot1.opened && cSlot2.opened && cPlugin.opened && cNative.opened).toBe(true);
    if (!cSlot1.opened || !cSlot2.opened || !cPlugin.opened || !cNative.opened) return;

    // Sign out ONLY user_b slot (raw_slot_b_1) while parent_a stays active in cookies
    const jwtA = signNativeUserJwt('parent_a');
    const slotsCookieVal = encodeURIComponent(JSON.stringify([
      { u: 'parent_a', t: 'raw_slot_a' },
      { u: 'user_b', t: 'raw_slot_b_1' },
    ]));
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: `${COOKIE_SESSION}=${jwtA}; ${COOKIE_ACCOUNTS}=${slotsCookieVal}; ${COOKIE_CSRF}=csrf1`,
        [HEADER_CSRF]: 'csrf1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: 'user_b' }),
    });
    expect(logoutRes.status).toBe(200);

    const slot1Closed = await cSlot1.closedPromise;
    expect(slot1Closed.code).toBe(ACCOUNT_WS_CLOSE_CODE);
    expect(slot1Closed.reason).toBe(COMPANION_REVOKED_WS_REASON);

    await new Promise((r) => setTimeout(r, 40));
    expect(cSlot2.ws.readyState).toBe(WebSocket.OPEN);
    expect(cPlugin.ws.readyState).toBe(WebSocket.OPEN);
    expect(cNative.ws.readyState).toBe(WebSocket.OPEN);

    // 2. Periodic sweep (closeConnectionsOfInactiveUsers) detects revoked plugin/slot companions when companion sockets exist
    pluginAllowedPairs.delete('parent_a->user_b');
    state.refreshTokens.get('rt_other_slot_b')!.used_at = Date.now();
    await closeConnectionsOfInactiveUsers(state.db);
    expect(await cPlugin.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
    expect(await cSlot2.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
    expect(cNative.ws.readyState).toBe(WebSocket.OPEN);

    // 3. Boundary 4: Zero DB companion queries when NO companion sockets remain alive!
    let pluginCalls = 0;
    pluginHookOverride = async () => {
      pluginCalls += 1;
      return true;
    };
    state.queryLog.length = 0;
    await closeConnectionsOfInactiveUsers(state.db);
    expect(pluginCalls).toBe(0);
    expect(state.queryLog.some((q) => q.includes('from refresh_tokens'))).toBe(false);
    expect(cNative.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('rejects companion upgrades on parent disable/password-change/session-reset, malformed share tickets, and revalidates companion TCP tunnels', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);

    const nowSec = Math.floor(Date.now() / 1000);
    const compToken = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin', parentIat: nowSec });
    const nativeToken = signNativeUserJwt('user_b', nowSec);

    const [mintA, mintB] = await Promise.all([
      mintTickets(compToken, 'user_b'),
      mintTickets(nativeToken, 'user_b'),
    ]);
    const wsTicketA1 = ((await mintA.wsRes.json()) as { ticket: string }).ticket;

    // Mint a second ws-ticket while active, then test parent disabled & password_must_change & parent sessions_valid_after
    const mintA2 = await mintTickets(compToken, 'user_b');
    const wsTicketA2 = ((await mintA2.wsRes.json()) as { ticket: string }).ticket;
    const mintA3 = await mintTickets(compToken, 'user_b');
    const wsTicketA3 = ((await mintA3.wsRes.json()) as { ticket: string }).ticket;

    // Parent disabled -> pre-minted companion ws-ticket fails
    state.users.get('parent_a')!.status = 'disabled';
    expect((await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsTicketA1)}`, openSockets)).opened).toBe(false);
    state.users.get('parent_a')!.status = 'active';

    // Parent password_must_change -> pre-minted companion ws-ticket fails
    state.users.get('parent_a')!.password_must_change = true;
    expect((await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsTicketA2)}`, openSockets)).opened).toBe(false);
    state.users.get('parent_a')!.password_must_change = false;

    // Parent session reset after parentIat -> pre-minted companion ws-ticket fails
    state.users.get('parent_a')!.sessions_valid_after = (nowSec + 60) * 1000;
    expect((await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(wsTicketA3)}`, openSockets)).opened).toBe(false);
    state.users.get('parent_a')!.sessions_valid_after = 1_000;

    // Malformed share-ws-ticket (partial companion claims: parentSub without source) fails closed
    const badShareJwt = signJwt({
      type: 'share-ws-ticket',
      sub: 'user_b',
      jti: randomHex(12),
      serverId: srvSharedId,
      target: { kind: 'server', serverId: srvSharedId },
      snapshot: {
        target: { kind: 'server', serverId: srvSharedId },
        effectiveRole: 'viewer',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share_b'],
        primaryShareId: 'share_b',
        authorizedAt: Date.now(),
      },
      issuedAt: Date.now(),
      expiresAt: Date.now() + 30_000,
      sva: 1_000,
      parentSub: 'parent_a',
    }, SIGNING_KEY, 30);
    expect((await openWs(`${baseWsUrl}/api/server/${srvSharedId}/ws?ticket=${encodeURIComponent(badShareJwt)}`, openSockets)).opened).toBe(false);

    // TCP tunnel revalidation evicts companion tunnel when plugin unbinds while keeping native tunnel open
    const tcpCompRes = await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(((await mintA.tcpRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const tcpNativeRes = await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(((await mintB.tcpRes.json()) as { ticket: string }).ticket)}`, openSockets);
    expect(tcpCompRes.opened && tcpNativeRes.opened).toBe(true);
    if (!tcpCompRes.opened || !tcpNativeRes.opened) return;

    pluginAllowedPairs.delete('parent_a->user_b');
    const revalidatedClosed = await WsBridge.get(srvBId).revalidateTcpTunnelSessions(undefined, state.db);
    expect(revalidatedClosed).toBe(1);
    expect(await tcpCompRes.closedPromise).toEqual({
      code: ACCOUNT_WS_CLOSE_CODE,
      reason: COMPANION_REVOKED_WS_REASON,
    });
    expect(tcpNativeRes.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('isolates exceptions during companion TCP tunnel revalidation and periodic sweeps without harming native or sibling sessions', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);

    const tokA = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const tokD = signCompanionJwt({ parentUserId: 'parent_d', targetUserId: 'user_b', source: 'plugin' });
    const tokNative = signNativeUserJwt('user_b');
    const [mintA, mintD, mintNative] = await Promise.all([
      mintTickets(tokA, 'user_b'),
      mintTickets(tokD, 'user_b'),
      mintTickets(tokNative, 'user_b'),
    ]);

    // 1. TCP tunnel revalidation isolation: throwing on parent_a must ONLY revoke parent_a's tunnel/pending,
    //    keep native user_b tunnel OPEN, and still evaluate parent_d cleanly!
    const tcpA = await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(((await mintA.tcpRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const tcpD = await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(((await mintD.tcpRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const tcpNative = await openWs(`${baseWsUrl}/api/server/${srvBId}/tcp-tunnel?ticket=${encodeURIComponent(((await mintNative.tcpRes.json()) as { ticket: string }).ticket)}`, openSockets);
    expect(tcpA.opened && tcpD.opened && tcpNative.opened).toBe(true);
    if (!tcpA.opened || !tcpD.opened || !tcpNative.opened) return;

    const bridge = WsBridge.get(srvBId);
    const pendingCompA = bridge.beginPendingTcpTunnelRegistration('user_b', 1_000, { parentUserId: 'parent_a', source: 'plugin' });
    const pendingNative = bridge.beginPendingTcpTunnelRegistration('user_b', 1_000);

    try {
      state.throwOnUserAccess.add('parent_a');
      pluginAllowedPairs.delete('parent_d->user_b');

      const tcpClosed = await bridge.revalidateTcpTunnelSessions(undefined, state.db);
      expect(tcpClosed).toBe(2); // tcpA (error -> fail-closed) + tcpD (revoked -> still checked!)
      expect(pendingCompA.revoked).toBe(true);
      expect(pendingCompA.revokedReason).toBe(COMPANION_REVOKED_WS_REASON);
      expect(pendingNative.revoked).toBe(false);
      expect(await tcpA.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
      expect(await tcpD.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
      expect(tcpNative.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      bridge.endPendingTcpTunnelRegistration(pendingCompA);
      bridge.endPendingTcpTunnelRegistration(pendingNative);
      state.throwOnUserAccess.delete('parent_a');
    }

    // 2. Periodic sweep (closeConnectionsOfInactiveUsers) isolation across multiple companion entries
    pluginAllowedPairs.add('parent_d->user_b');
    const wsA = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mintA.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const gtD = await openWs(`${baseWsUrl}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(((await mintD.gtRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const wsNative = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mintNative.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    expect(wsA.opened && gtD.opened && wsNative.opened).toBe(true);
    if (!wsA.opened || !gtD.opened || !wsNative.opened) return;

    // Make parent_a throw during periodic sweep AND revoke parent_d->user_b; sweep must close BOTH without aborting on parent_a error,
    // while leaving native wsNative & tcpNative completely open!
    state.throwOnUserAccess.add('parent_a');
    pluginAllowedPairs.delete('parent_d->user_b');
    const sweepRes = await closeConnectionsOfInactiveUsers(state.db);
    expect(sweepRes.browserSockets).toBe(2);
    expect(await wsA.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
    expect(await gtD.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
    expect(wsNative.ws.readyState).toBe(WebSocket.OPEN);
    expect(tcpNative.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('rejects explicit-but-invalid qualifiers in revokeCompanionWsSessions and PG NOTIFY without broadening revocation scope', async () => {
    await connectAuthenticatedDaemon(baseWsUrl, srvBId, DAEMON_TOKEN_B, openSockets);
    const slotHash = sha256Hex('fam_slot_b_1');
    const tokPluginA = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'plugin' });
    const tokSlotA = signCompanionJwt({ parentUserId: 'parent_a', targetUserId: 'user_b', source: 'slot', slotFamilyHash: slotHash });
    const tokPluginD = signCompanionJwt({ parentUserId: 'parent_d', targetUserId: 'user_b', source: 'plugin' });
    const tokNative = signNativeUserJwt('user_b');

    const [mPlugA, mSlotA, mPlugD, mNative] = await Promise.all([
      mintTickets(tokPluginA, 'user_b'),
      mintTickets(tokSlotA, 'user_b'),
      mintTickets(tokPluginD, 'user_b'),
      mintTickets(tokNative, 'user_b'),
    ]);
    const cPlugA = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mPlugA.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cSlotA = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mSlotA.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cPlugD = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mPlugD.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    const cNative = await openWs(`${baseWsUrl}/api/server/${srvBId}/ws?ticket=${encodeURIComponent(((await mNative.wsRes.json()) as { ticket: string }).ticket)}`, openSockets);
    expect(cPlugA.opened && cSlotA.opened && cPlugD.opened && cNative.opened).toBe(true);
    if (!cPlugA.opened || !cSlotA.opened || !cPlugD.opened || !cNative.opened) return;

    state.pgNotifies.length = 0;

    // Every invalid qualifier combination MUST fail-closed (return 0, emit 0 pg_notify, close 0 sockets)
    const invalidFilters: Array<Record<string, unknown>> = [
      { parentUserId: 'parent_a', targetUserId: '   ' },
      { parentUserId: 'parent_a', targetUserId: 123 },
      { parentUserId: 'parent_a', source: 'bogus' },
      { parentUserId: 'parent_a', source: 'slot', slotFamilyHash: '' },
      { parentUserId: 'parent_a', source: 'plugin', slotFamilyHash: slotHash },
      { parentUserId: 'parent_a', targetUserId: 'parent_a' },
      { source: 'slot', slotFamilyHash: slotHash, targetUserId: '' },
      { targetUserId: 'user_b' },
      { parentUserId: '   ', targetUserId: 'user_b' },
    ];
    for (const bad of invalidFilters) {
      expect(parseCompanionWsFilter(bad)).toBeNull();
      const closed = await revokeCompanionWsSessions(state.db, bad as never);
      expect(closed).toBe(0);
      handleAccountNotifyPayload(state.db, JSON.stringify({ kind: 'companion_revoke', ...bad }));
    }
    expect(state.pgNotifies).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(cPlugA.ws.readyState).toBe(WebSocket.OPEN);
    expect(cSlotA.ws.readyState).toBe(WebSocket.OPEN);
    expect(cPlugD.ws.readyState).toBe(WebSocket.OPEN);
    expect(cNative.ws.readyState).toBe(WebSocket.OPEN);

    // Valid slotFamilyHash-only revocation still closes ONLY matching slot socket
    expect(await revokeCompanionWsSessions(state.db, { source: 'slot', slotFamilyHash: slotHash })).toBe(1);
    expect(await cSlotA.closedPromise).toEqual({ code: ACCOUNT_WS_CLOSE_CODE, reason: COMPANION_REVOKED_WS_REASON });
    expect(cPlugA.ws.readyState).toBe(WebSocket.OPEN);
    expect(cPlugD.ws.readyState).toBe(WebSocket.OPEN);
    expect(cNative.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('aligns companion share-ws-ticket JWT iat with sessions_valid_after within the same second boundary', async () => {
    const nowMs = Date.now();
    const sameSecBoundaryMs = Math.floor(nowMs / 1000) * 1000 + 999;
    state.users.get('user_b')!.sessions_valid_after = sameSecBoundaryMs;
    const alignedTargetIat = alignedSessionIssuedAt(sameSecBoundaryMs, nowMs);
    const compToken = signCompanionJwt({
      parentUserId: 'parent_a',
      targetUserId: 'user_b',
      source: 'plugin',
      targetIat: alignedTargetIat,
    });
    const shareRes = await fetch(`${baseUrl}/api/shares/ws-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${compToken}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target: { kind: 'server', serverId: srvSharedId } }),
    });
    expect(shareRes.status).toBe(200);
    const { ticket } = (await shareRes.json()) as { ticket: string };
    const decoded = verifyJwt(ticket, SIGNING_KEY);
    expect(decoded?.iat).toBe(alignedTargetIat);

    const shareConn = await openWs(`${baseWsUrl}/api/server/${srvSharedId}/ws?ticket=${encodeURIComponent(ticket)}`, openSockets);
    expect(shareConn.opened).toBe(true);
  });
});
