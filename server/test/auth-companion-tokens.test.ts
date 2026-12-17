/**
 * Unit & integration tests for companion-account resolution, token minting,
 * real-time isolated authorization, ws-ticket scoping, and fail-closed revocation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { authRoutes } from '../src/routes/auth.js';
import { passkeyRoutes } from '../src/routes/passkey-auth.js';
import { bindRoutes } from '../src/routes/bind.js';
import { adminRoutes } from '../src/routes/admin.js';
import { enrollRoutes } from '../src/routes/enroll.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { COOKIE_ACCOUNTS, COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { EXPECTED_USER_ID_HEADER } from '../../shared/http-header-names.js';
import { signJwt, verifyJwt } from '../src/security/crypto.js';
import { csrfMiddleware } from '../src/security/csrf.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import {
  requireAuth,
  requireRole,
} from '../src/security/authorization.js';
import { createHash } from 'node:crypto';
import type { AccountCookieSlot } from '../src/routes/account-slots.js';

interface MemUser {
  id: string;
  username: string;
  display_name: string | null;
  status: string;
  sessions_valid_after: number;
  password_must_change: boolean;
  is_admin: boolean;
  role: string;
}

interface MemRefresh {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: number;
  used_at: number | null;
}

interface MemServer {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  node_role: string | null;
  revoked_at: number | null;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

interface MemApiKey {
  id: string;
  user_id: string;
  key_hash: string;
  label: string | null;
  created_at: number;
  revoked_at: number | null;
  grace_expires_at: number | null;
}

function createCompanionMemDb() {
  const users = new Map<string, MemUser>();
  const refreshTokens = new Map<string, MemRefresh>();
  const servers = new Map<string, MemServer>();
  const apiKeys = new Map<string, MemApiKey>();
  const revokedSessions = new Set<string>();
  const auditLogs: Array<{ action: string; userId: string }> = [];

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('from api_keys') && s.includes('where key_hash = $1')) {
        const keyHash = String(params[0]);
        const now = Number(params[1] ?? Date.now());
        for (const k of apiKeys.values()) {
          if (k.key_hash !== keyHash || k.revoked_at !== null) continue;
          if (k.grace_expires_at !== null && k.grace_expires_at <= now) continue;
          const u = users.get(k.user_id);
          return {
            id: k.id,
            user_id: k.user_id,
            user_status: u?.status ?? null,
            password_must_change: u?.password_must_change ?? false,
            sessions_valid_after: u?.sessions_valid_after ?? 0,
          } as unknown as T;
        }
        return null;
      }
      if (s.includes('from api_keys ak') && s.includes('where ak.id = $1 and ak.key_hash = $2')) {
        const k = apiKeys.get(String(params[0]));
        if (!k || k.key_hash !== String(params[1])) return null;
        const u = users.get(k.user_id);
        return {
          id: k.id,
          revoked_at: k.revoked_at,
          grace_expires_at: k.grace_expires_at,
          user_status: u?.status ?? 'active',
        } as unknown as T;
      }
      if (s.includes('select id from api_keys where id = $1 and user_id = $2')) {
        const k = apiKeys.get(String(params[0]));
        if (!k || k.user_id !== String(params[1])) return null;
        return { id: k.id } as unknown as T;
      }
      if (s.includes('from users where id =')) {
        const u = users.get(String(params[0]));
        if (!u) return null;
        return {
          ...u,
        } as unknown as T;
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
          } as unknown as T;
        }
        return null;
      }
      if (s.includes('from refresh_tokens where family_id = $1 and user_id = $2')) {
        const familyId = String(params[0]);
        const uid = String(params[1]);
        const now = Number(params[2]);
        for (const rt of refreshTokens.values()) {
          if (rt.family_id === familyId && rt.user_id === uid && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id } as unknown as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens') && s.includes('user_id = $1') && s.includes('used_at is null')) {
        const uid = String(params[0]);
        const now = Number(params[1]);
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id, family_id: rt.family_id } as unknown as T;
          }
        }
        return null;
      }
      if (s.includes('from revoked_browser_sessions')) {
        return (revokedSessions.has(String(params[0])) ? { token_hash: params[0] } : null) as unknown as T;
      }
      if (s.includes('select token_hash, user_id, node_role, revoked_at') && s.includes('from servers where id = $1')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        return {
          token_hash: srv.token_hash,
          user_id: srv.user_id,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: owner?.status ?? null,
        } as unknown as T;
      }
      if (s.includes('from servers') && s.includes('where id = $1 and revoked_at is null')) {
        const srv = servers.get(String(params[0]));
        if (!srv || srv.revoked_at !== null) return null;
        const owner = users.get(srv.user_id);
        const actor = users.get(String(params[1]));
        return {
          node_role: srv.node_role,
          user_id: srv.user_id,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
        } as unknown as T;
      }
      return null;
    },
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = norm(sql);
      if (s.includes('from api_keys where user_id = $1')) {
        const uid = String(params[0]);
        return Array.from(apiKeys.values())
          .filter((k) => k.user_id === uid)
          .sort((a, b) => b.created_at - a.created_at) as unknown as T[];
      }
      if (s.includes('from refresh_tokens') && s.includes('used_at is null') && s.includes('user_id = $1')) {
        const uid = String(params[0]);
        const now = Number(params[1]);
        const rows: Array<{ family_id: string }> = [];
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.used_at === null && rt.expires_at > now) {
            rows.push({ family_id: rt.family_id });
          }
        }
        return rows as unknown as T[];
      }
      return [] as T[];
    },
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = norm(sql);
      if (s.includes('insert into api_keys')) {
        const [id, userId, keyHash, labelOrCreated, maybeCreated] = params;
        const hasLabel = params.length >= 5;
        apiKeys.set(String(id), {
          id: String(id),
          user_id: String(userId),
          key_hash: String(keyHash),
          label: hasLabel && labelOrCreated !== null ? String(labelOrCreated) : null,
          created_at: Number(hasLabel ? maybeCreated : labelOrCreated),
          revoked_at: null,
          grace_expires_at: null,
        });
      }
      if (s.includes('insert into auth_audit_log')) {
        auditLogs.push({ action: String(params[2] ?? ''), userId: String(params[1] ?? '') });
      }
      return { changes: 1 };
    },
    transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(db),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;

  return { db, users, refreshTokens, servers, apiKeys, auditLogs };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
  };
}

function buildTestApp(db: Database) {
  const env = makeEnv(db);
  const app = new Hono<{ Bindings: Env }>();
  app.use('/*', async (c, next) => {
    c.env = env;
    return next();
  });
  app.use('/api/*', csrfMiddleware());
  app.route('/api/auth', authRoutes);
  app.route('/api/auth/passkey', passkeyRoutes);
  app.route('/api/bind', bindRoutes);
  app.route('/api/admin', adminRoutes);
  app.route('/api/enroll', enrollRoutes);

  app.get('/api/test/whoami', requireAuth(), async (c) => {
    return c.json({
      userId: c.get('userId' as never),
      role: c.get('role' as never),
      companionParentUserId: c.get('companionParentUserId' as never) ?? null,
    });
  });

  app.get('/api/test/admin-only', requireRole('admin'), async (c) => {
    return c.json({ ok: true });
  });

  app.get('/api/test/allow-pw-change', requireAuth({ allowPasswordMustChange: true }), async (c) => {
    return c.json({
      userId: c.get('userId' as never),
    });
  });

  return { app, env };
}

describe('Companion account tokens & real-time isolated authorization', () => {
  let dbState: ReturnType<typeof createCompanionMemDb>;

  beforeEach(() => {
    dbState = createCompanionMemDb();
    __setLoadedEnterpriseServerPluginForTests(null);

    dbState.users.set('user_a', {
      id: 'user_a',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      sessions_valid_after: 1000,
      password_must_change: false,
      is_admin: true,
      role: 'admin',
    });
    dbState.users.set('user_b', {
      id: 'user_b',
      username: 'bob',
      display_name: 'Bob',
      status: 'active',
      sessions_valid_after: 1000,
      password_must_change: false,
      is_admin: true,
      role: 'admin',
    });
    dbState.users.set('user_c', {
      id: 'user_c',
      username: 'carol_ent',
      display_name: 'Carol Enterprise',
      status: 'active',
      sessions_valid_after: 1000,
      password_must_change: false,
      is_admin: false,
      role: 'member',
    });
    dbState.users.set('user_disabled', {
      id: 'user_disabled',
      username: 'disabled_u',
      display_name: 'Disabled',
      status: 'disabled',
      sessions_valid_after: 1000,
      password_must_change: false,
      is_admin: false,
      role: 'member',
    });

    const future = Date.now() + 86_400_000;
    dbState.refreshTokens.set('rt_a', {
      id: 'rt_a',
      user_id: 'user_a',
      token_hash: sha256Hex('raw_rt_a'),
      family_id: 'fam_a',
      expires_at: future,
      used_at: null,
    });
    dbState.refreshTokens.set('rt_b', {
      id: 'rt_b',
      user_id: 'user_b',
      token_hash: sha256Hex('raw_rt_b'),
      family_id: 'fam_b',
      expires_at: future,
      used_at: null,
    });

    dbState.servers.set('srv_a', {
      id: 'srv_a',
      user_id: 'user_a',
      name: 'Alice Box',
      token_hash: sha256Hex('daemon-raw-tok-a'),
      node_role: null,
      revoked_at: null,
    });
    dbState.servers.set('srv_b', {
      id: 'srv_b',
      user_id: 'user_b',
      name: 'Bob Box',
      token_hash: sha256Hex('daemon-raw-tok-b'),
      node_role: null,
      revoked_at: null,
    });
    dbState.servers.set('srv_c', {
      id: 'srv_c',
      user_id: 'user_c',
      name: 'Carol Ent Box',
      token_hash: sha256Hex('daemon-raw-tok-c'),
      node_role: null,
      revoked_at: null,
    });
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  async function makePrimaryCookie(env: Env, userId = 'user_a') {
    const u = dbState.users.get(userId)!;
    return signJwt(
      {
        sub: u.id,
        username: u.username,
        role: u.role,
        type: 'web',
        sva: u.sessions_valid_after,
        iat: Math.floor(Date.now() / 1000),
      },
      env.JWT_SIGNING_KEY,
      3600,
    );
  }

  function makeSlotsCookieHeader(slots: AccountCookieSlot[], sessionJwt: string, csrf = 'csrf-tok-1'): string {
    return [
      `${COOKIE_SESSION}=${sessionJwt}`,
      `${COOKIE_CSRF}=${csrf}`,
      `${COOKIE_ACCOUNTS}=${encodeURIComponent(JSON.stringify(slots))}`,
    ].join('; ');
  }

  it('GET /api/auth/accounts merges valid slots + active plugin companions and filters invalid ones', async () => {
    let canAct = true;
    __setLoadedEnterpriseServerPluginForTests({
      enabled: true,
      registerMigrations: () => {},
      registerRoutes: () => {},
      resolveCompanionAccounts: async () => [
        {
          userId: 'user_c',
          username: 'carol_ent',
          displayName: 'Carol Enterprise',
          source: 'plugin',
          kind: 'enterprise_bound',
          badgeLabel: 'Acme Corp',
        },
        {
          userId: 'user_b', // duplicate of slot -> slot entry wins
          username: 'bob',
          displayName: 'Bob Duplicate',
          source: 'plugin',
        },
        {
          userId: 'user_disabled', // inactive -> excluded
          username: 'disabled_u',
          displayName: 'Disabled',
          source: 'plugin',
        },
      ],
      canActAsCompanionAccount: async () => canAct,
    });

    const { app, env } = buildTestApp(dbState.db);
    const jwtA = await makePrimaryCookie(env, 'user_a');
    const cookie = makeSlotsCookieHeader(
      [
        { u: 'user_a', t: 'raw_rt_a' },
        { u: 'user_b', t: 'raw_rt_b' },
      ],
      jwtA,
    );

    const res = await app.request('/api/auth/accounts', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const json = await res.json() as {
      accounts: Array<{ userId: string }>;
      companionAccounts?: Array<{ userId: string; source: string; badgeLabel?: string }>;
    };
    expect(json.accounts.map((a) => a.userId)).toEqual(['user_a', 'user_b']);
    expect(json.companionAccounts?.map((c) => `${c.userId}:${c.source}`)).toEqual([
      'user_b:slot',
      'user_c:plugin',
    ]);
    expect(json.companionAccounts?.find((c) => c.userId === 'user_c')?.badgeLabel).toBe('Acme Corp');
    expect(canAct).toBe(true);
  });

  it('POST /api/auth/companion-tokens enforces CSRF for slots, rejects daemon & companion chaining, and mints isolated JWTs', async () => {
    __setLoadedEnterpriseServerPluginForTests({
      enabled: true,
      registerMigrations: () => {},
      registerRoutes: () => {},
      resolveCompanionAccounts: async () => [],
      canActAsCompanionAccount: async (_db, parentId, targetId) => parentId === 'user_a' && targetId === 'user_c',
    });

    const { app, env } = buildTestApp(dbState.db);
    const jwtA = await makePrimaryCookie(env, 'user_a');
    const slots: AccountCookieSlot[] = [
      { u: 'user_a', t: 'raw_rt_a' },
      { u: 'user_b', t: 'raw_rt_b' },
    ];

    // 1. Browser slot present without X-CSRF-Token -> 403; also forged Bearer + slot cookie without CSRF ignores slot -> 403
    const noCsrfRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_b'] }),
    });
    expect(noCsrfRes.status).toBe(403);

    const hybridNoCsrfRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwtA}`,
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_b'] }),
    });
    expect(hybridNoCsrfRes.status).toBe(403);

    // 2. Valid daemon credential -> refused with 403 by requireAuth({ refuseDaemonCredential: true })
    const daemonRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer daemon-raw-tok-a',
        'X-Server-Id': 'srv_a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_c'] }),
    });
    expect(daemonRes.status).toBe(403);

    // 3. Valid CSRF + primary A mints both slot B and plugin C
    const okRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        [HEADER_CSRF]: 'csrf-tok-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_b', 'user_c', 'user_disabled'] }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toContain('no-store');
    const mintData = await okRes.json() as {
      tokens: Record<string, { userId: string; token: string; expiresAt: number; source: string }>;
    };
    expect(Object.keys(mintData.tokens).sort()).toEqual(['user_b', 'user_c']);
    expect(mintData.tokens.user_b.source).toBe('slot');
    expect(mintData.tokens.user_c.source).toBe('plugin');

    // 4. Companion token CANNOT mint downstream companion tokens (chaining forbidden -> 403)
    const chainRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mintData.tokens.user_b.token}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_c'] }),
    });
    expect(chainRes.status).toBe(403);

    // 5. Explicit single unauthorized target -> 403
    const forbidSingle = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        [HEADER_CSRF]: 'csrf-tok-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_disabled'] }),
    });
    expect(forbidSingle.status).toBe(403);
  });

  it('isolates identity, strips admin escalation, scopes ws-ticket to B, and fails closed immediately on every revocation', async () => {
    let pluginCanAct = true;
    __setLoadedEnterpriseServerPluginForTests({
      enabled: true,
      registerMigrations: () => {},
      registerRoutes: () => {},
      resolveCompanionAccounts: async () => [],
      canActAsCompanionAccount: async (_db, parentId, targetId) => pluginCanAct && parentId === 'user_a' && targetId === 'user_c',
    });

    const { app, env } = buildTestApp(dbState.db);
    const jwtA = await makePrimaryCookie(env, 'user_a');
    const slots: AccountCookieSlot[] = [
      { u: 'user_a', t: 'raw_rt_a' },
      { u: 'user_b', t: 'raw_rt_b' },
    ];

    const mintRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        [HEADER_CSRF]: 'csrf-tok-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(mintRes.status).toBe(200);
    const { tokens } = await mintRes.json() as {
      tokens: Record<string, { token: string }>;
    };
    const tokB = tokens.user_b.token;

    // 1. Companion Bearer runs purely as user_b, role='member' (cannot access requireRole('admin') even though A and B are admins!)
    const whoRes = await app.request('/api/test/whoami', {
      headers: {
        Authorization: `Bearer ${tokB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
      },
    });
    expect(whoRes.status).toBe(200);
    expect(await whoRes.json()).toEqual({
      userId: 'user_b',
      role: 'member',
      companionParentUserId: 'user_a',
    });

    const adminRes = await app.request('/api/test/admin-only', {
      headers: {
        Authorization: `Bearer ${tokB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
      },
    });
    expect(adminRes.status).toBe(403);

    // 2. Cookie transport with companion JWT is strictly rejected -> 401
    const cookieAttempt = await app.request('/api/test/whoami', {
      headers: { Cookie: `${COOKIE_SESSION}=${tokB}` },
    });
    expect(cookieAttempt.status).toBe(401);

    // 3. Mismatched X-IMCodes-Expected-User-Id (user_a) -> 409
    const mismatchRes = await app.request('/api/test/whoami', {
      headers: {
        Authorization: `Bearer ${tokB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_a',
      },
    });
    expect(mismatchRes.status).toBe(409);

    // 4. ws-ticket with tokB signs sub=user_b for srv_b, and forbids srv_a (owned by A, not B)!
    const wsOk = await app.request('/api/auth/ws-ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ serverId: 'srv_b' }),
    });
    expect(wsOk.status).toBe(200);
    const { ticket } = await wsOk.json() as { ticket: string };
    const verifiedTicket = verifyJwt(ticket, env.JWT_SIGNING_KEY);
    expect(verifiedTicket?.sub).toBe('user_b');
    expect(verifiedTicket?.type).toBe('ws-ticket');

    const wsForbidA = await app.request('/api/auth/ws-ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ serverId: 'srv_a' }),
    });
    expect(wsForbidA.status).toBe(403);

    // 5. Mint plugin companion C token cleanly too (via A)
    const mintCRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        [HEADER_CSRF]: 'csrf-tok-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_c'] }),
    });
    expect(mintCRes.status).toBe(200);
    const { tokens: cTokens } = await mintCRes.json() as { tokens: Record<string, { token: string }> };
    const tokC = cTokens.user_c.token;
    expect((await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${tokC}`, [EXPECTED_USER_ID_HEADER]: 'user_c' },
    })).status).toBe(200);

    // 6. Real-time fail-closed revocation checks:
    // 6a. plugin permission flipped off -> tokC rejected immediately
    pluginCanAct = false;
    expect((await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${tokC}`, [EXPECTED_USER_ID_HEADER]: 'user_c' },
    })).status).toBe(401);
    pluginCanAct = true;

    // 6b. target password_must_change -> rejected even on allowPasswordMustChange routes! (403 password_change_required)
    dbState.users.get('user_c')!.password_must_change = true;
    const pwReqRes = await app.request('/api/test/allow-pw-change', {
      headers: { Authorization: `Bearer ${tokC}`, [EXPECTED_USER_ID_HEADER]: 'user_c' },
    });
    expect(pwReqRes.status).toBe(403);
    dbState.users.get('user_c')!.password_must_change = false;

    // 6c. target sessions_valid_after bumped above token iat -> rejected (403 session_revoked)
    dbState.users.get('user_c')!.sessions_valid_after = Date.now() + 60_000;
    expect((await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${tokC}`, [EXPECTED_USER_ID_HEADER]: 'user_c' },
    })).status).toBe(403);
    dbState.users.get('user_c')!.sessions_valid_after = 1000;

    // 6d. slot refresh token revoked -> tokB rejected immediately
    dbState.refreshTokens.get('rt_b')!.used_at = Date.now();
    expect((await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${tokB}`, [EXPECTED_USER_ID_HEADER]: 'user_b' },
    })).status).toBe(401);
    dbState.refreshTokens.get('rt_b')!.used_at = null;

    // 6e. parent A disabled -> tokB rejected immediately (403 account_disabled)
    dbState.users.get('user_a')!.status = 'disabled';
    expect((await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${tokB}`, [EXPECTED_USER_ID_HEADER]: 'user_b' },
    })).status).toBe(403);

    // 6f. crafted self-companion JWT (sub === parentSub) rejected -> 401
    const selfCompJwt = await signJwt({
      sub: 'user_a',
      parentSub: 'user_a',
      source: 'plugin',
      type: 'companion_account_session',
      sva: 1000,
      parentSva: 1000,
      iat: Math.floor(Date.now() / 1000),
    }, env.JWT_SIGNING_KEY, 300);
    dbState.users.get('user_a')!.status = 'active';
    const craftedRes = await app.request('/api/test/whoami', {
      headers: { Authorization: `Bearer ${selfCompJwt}` },
    });
    expect(craftedRes.status).toBe(401);
  });

  it('rejects companion tokens on ALL account/credential/admin/device-bind endpoints while preserving interactive and api_key routes', async () => {
    const { app, env } = buildTestApp(dbState.db);
    const jwtA = await makePrimaryCookie(env, 'user_a');
    const slots: AccountCookieSlot[] = [
      { u: 'user_a', t: 'raw_rt_a' },
      { u: 'user_b', t: 'raw_rt_b' },
    ];

    const rawApiKeyB = 'deck_' + 'b'.repeat(64);
    dbState.apiKeys.set('key_b_1', {
      id: 'key_b_1',
      user_id: 'user_b',
      key_hash: sha256Hex(rawApiKeyB),
      label: 'Existing B key',
      created_at: Date.now() - 10_000,
      revoked_at: null,
      grace_expires_at: null,
    });

    const mintRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Cookie: makeSlotsCookieHeader(slots, jwtA, 'csrf-tok-1'),
        [HEADER_CSRF]: 'csrf-tok-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserIds: ['user_b'] }),
    });
    expect(mintRes.status).toBe(200);
    const { tokens } = await mintRes.json() as { tokens: Record<string, { token: string }> };
    const tokB = tokens.user_b.token;
    const compHeaders = {
      Authorization: `Bearer ${tokB}`,
      [EXPECTED_USER_ID_HEADER]: 'user_b',
      'Content-Type': 'application/json',
    };

    const blockedCompanionCalls: Array<[string, string, unknown?]> = [
      ['POST', '/api/auth/user/me/keys', { label: 'escalated' }],
      ['GET', '/api/auth/user/me/keys'],
      ['DELETE', '/api/auth/user/me/keys/key_b_1'],
      ['POST', '/api/auth/user/user_b/rotate-key'],
      ['DELETE', '/api/auth/user/user_b/key'],
      ['DELETE', '/api/auth/user/me'],
      ['PATCH', '/api/auth/user/me', { displayName: 'Hacked' }],
      ['POST', '/api/auth/password/change', { currentPassword: 'x', newPassword: 'y'.repeat(12) }],
      ['POST', '/api/auth/email/bind', { email: 'x@example.com', code: '123456' }],
      ['POST', '/api/auth/desktop/nonce'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/switch-account', { targetUserId: 'user_a' }],
      ['GET', '/api/auth/accounts'],
      ['POST', '/api/auth/companion-tokens', {}],
      ['GET', '/api/auth/passkey/credentials'],
      ['POST', '/api/auth/passkey/register/begin', {}],
      ['DELETE', '/api/auth/passkey/credentials/cred_1'],
      ['POST', '/api/bind/direct', { serverId: 'srv_b' }],
      ['POST', '/api/bind/rebind', { serverId: 'srv_b' }],
      ['POST', '/api/bind/ephemeral-token', {}],
      ['POST', '/api/enroll/v2/direct', {}],
      ['GET', '/api/admin/users'],
    ];

    for (const [method, path, body] of blockedCompanionCalls) {
      const res = await app.request(path, {
        method,
        headers: compHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path} must reject companion token with 403`).toBe(403);
      const payload = await res.json() as { error?: string; reason?: string };
      expect(payload.error, `${method} ${path} error`).toBe('forbidden');
      expect(payload.reason, `${method} ${path} reason`).toBe('companion_credential_not_accepted');
    }

    // api_key still keeps existing capability on /user/me/keys, but is refused on interactive-only /accounts & /companion-tokens
    const apiKeyListRes = await app.request('/api/auth/user/me/keys', {
      headers: {
        Authorization: `Bearer ${rawApiKeyB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
      },
    });
    expect(apiKeyListRes.status).toBe(200);

    const apiKeyAccountsRes = await app.request('/api/auth/accounts', {
      headers: {
        Authorization: `Bearer ${rawApiKeyB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
      },
    });
    expect(apiKeyAccountsRes.status).toBe(403);
    expect(await apiKeyAccountsRes.json()).toMatchObject({ error: 'forbidden', reason: 'credential_kind_not_accepted' });

    const apiKeyCompTokensRes = await app.request('/api/auth/companion-tokens', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rawApiKeyB}`,
        [EXPECTED_USER_ID_HEADER]: 'user_b',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(apiKeyCompTokensRes.status).toBe(403);
    expect(await apiKeyCompTokensRes.json()).toMatchObject({ error: 'forbidden', reason: 'credential_kind_not_accepted' });

    // Companion Bearer STILL passes normal non-management user endpoints like requireAuth() and ws-ticket
    const okWsRes = await app.request('/api/auth/ws-ticket', {
      method: 'POST',
      headers: compHeaders,
      body: JSON.stringify({ serverId: 'srv_b' }),
    });
    expect(okWsRes.status).toBe(200);
  });
});
