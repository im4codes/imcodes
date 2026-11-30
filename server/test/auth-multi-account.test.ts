/**
 * Integration tests for multi-account cookie slots:
 * - rcc_accounts HttpOnly / SameSite=Lax / path=/api/auth / Secure in prod
 * - Password login/register/refresh maintain up to 5 slots (oldest evicted)
 * - GET /api/auth/accounts validates against refresh_tokens + user status + optional enterprise hook, prunes invalid slots
 * - POST /api/auth/switch-account enforces CSRF, rotates target refresh token cleanly, preserves other slots, fails closed on disabled/expired
 * - POST /api/auth/logout supports single-account logout, non-active slot sign-out, and all: true logout
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { COOKIE_ACCOUNTS, COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { MAX_ACCOUNT_SLOTS, parseAccountSlotsCookie } from '../src/routes/account-slots.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';

interface MemUser {
  id: string;
  username: string | null;
  display_name: string | null;
  password_hash: string | null;
  email: string | null;
  status: string;
  sessions_valid_after: number;
  password_must_change: boolean;
  is_admin: boolean;
  created_at: number;
}

interface MemRefresh {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: number;
  created_at: number;
  used_at: number | null;
}

function createMultiAccountMemDb() {
  const users = new Map<string, MemUser>();
  const refreshTokens = new Map<string, MemRefresh>();
  const revokedSessions = new Set<string>();
  const settings = new Map<string, string>();
  const lockout = new Map<string, { fail_count: number; first_fail_at: Date; locked_until: Date | null }>();

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);

      if (s.includes('from users where username =')) {
        for (const u of users.values()) {
          if (u.username === params[0]) return u as unknown as T;
        }
        return null;
      }
      if (s.includes('from users where lower(email)')) {
        return null;
      }
      if (s.includes('from users where id =') && s.includes('status, sessions_valid_after')) {
        const u = users.get(params[0] as string);
        if (!u) return null;
        return {
          id: u.id,
          username: u.username,
          display_name: u.display_name,
          status: u.status,
          sessions_valid_after: u.sessions_valid_after,
          password_must_change: u.password_must_change,
        } as unknown as T;
      }
      if (s.includes('select status from users where id =')) {
        const u = users.get(params[0] as string);
        return (u ? { status: u.status } : null) as T | null;
      }
      if (s.includes('from users where id =')) {
        return (users.get(params[0] as string) ?? null) as T | null;
      }
      if (s.includes("to_regclass('_migrations')")) {
        return { rel: '_migrations', has_status: true } as T;
      }
      if (s.includes('from _migrations')) {
        return { ee_count: 1, dirty_ee_count: 0, min_ee: 1, max_ee: 1 } as T;
      }
      if (s.includes('from settings where key =')) {
        const val = settings.get(params[0] as string);
        return (val !== undefined ? { value: val } : null) as T | null;
      }
      if (s.includes('update refresh_tokens set used_at = $1 where token_hash = $2') && s.includes('returning')) {
        const now = params[0] as number;
        const hash = params[1] as string;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === hash && rt.used_at === null && rt.expires_at > now) {
            rt.used_at = now;
            return { id: rt.id, user_id: rt.user_id, family_id: rt.family_id } as unknown as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash =')) {
        const hash = params[0] as string;
        const now = params[1] as number;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === hash && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id, user_id: rt.user_id, family_id: rt.family_id } as unknown as T;
          }
        }
        return null;
      }
      if (s.includes('from revoked_browser_sessions')) {
        return (revokedSessions.has(params[0] as string) ? { token_hash: params[0] } : null) as T | null;
      }
      if (s.includes('from auth_lockout') && s.includes('locked_until > now')) {
        const entry = lockout.get(params[0] as string);
        if (entry?.locked_until && entry.locked_until > new Date()) {
          return { locked_until: entry.locked_until } as unknown as T;
        }
        return null;
      }
      return null;
    },
    query: async <T = unknown>(): Promise<T[]> => [],
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = norm(sql);
      if (s.startsWith('insert into users')) {
        users.set(params[0] as string, {
          id: params[0] as string,
          username: null,
          display_name: null,
          password_hash: null,
          email: null,
          status: 'active',
          sessions_valid_after: 0,
          password_must_change: false,
          is_admin: false,
          created_at: params[1] as number,
        });
      } else if (s.startsWith('update users set username =')) {
        const u = users.get(params[3] as string);
        if (u) {
          u.username = params[0] as string;
          u.password_hash = params[1] as string;
          u.display_name = params[2] as string;
        }
      } else if (s.includes('insert into refresh_tokens')) {
        refreshTokens.set(params[0] as string, {
          id: params[0] as string,
          user_id: params[1] as string,
          token_hash: params[2] as string,
          family_id: params[3] as string,
          expires_at: params[4] as number,
          created_at: params[5] as number,
          used_at: null,
        });
      } else if (s.includes('update refresh_tokens set used_at = $1 where token_hash = $2 and user_id = $3')) {
        const now = params[0] as number;
        const hash = params[1] as string;
        const uid = params[2] as string;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === hash && rt.user_id === uid && rt.used_at === null) {
            rt.used_at = now;
          }
        }
      } else if (s.includes('update refresh_tokens set used_at = $1 where user_id = $2')) {
        const now = params[0] as number;
        const uid = params[1] as string;
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.used_at === null) {
            rt.used_at = now;
          }
        }
      } else if (s.includes('insert into revoked_browser_sessions')) {
        revokedSessions.add(params[0] as string);
      }
      return { changes: 1 };
    },
    transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(db),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;

  return { db, users, refreshTokens };
}

function makeEnv(db: Database, overrides?: Partial<Env>): Env {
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
    ...overrides,
  };
}

class CookieJar {
  private map = new Map<string, { value: string; attrs: string }>();

  applySetCookies(res: Response): void {
    const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
    const setCookies = typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
    for (const raw of setCookies) {
      const parts = raw.split(';').map((p) => p.trim());
      const [nv, ...attrs] = parts;
      if (!nv) continue;
      const eq = nv.indexOf('=');
      if (eq <= 0) continue;
      const name = nv.slice(0, eq);
      const val = decodeURIComponent(nv.slice(eq + 1));
      const attrJoined = attrs.join('; ');
      if (/max-age=0/i.test(attrJoined) || val === '') {
        this.map.delete(name);
      } else {
        this.map.set(name, { value: val, attrs: attrJoined });
      }
    }
  }

  get(name: string): string | undefined {
    return this.map.get(name)?.value;
  }

  attrs(name: string): string | undefined {
    return this.map.get(name)?.attrs;
  }

  header(): string {
    return [...this.map.entries()]
      .map(([k, v]) => `${k}=${encodeURIComponent(v.value)}`)
      .join('; ');
  }
}

async function registerUser(
  app: ReturnType<typeof buildApp>,
  jar: CookieJar,
  username: string,
  displayName: string,
): Promise<string> {
  const res = await app.request('/api/auth/password/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:3000',
      ...(jar.header() ? { Cookie: jar.header() } : {}),
    },
    body: JSON.stringify({
      username,
      password: 'Password123',
      displayName,
    }),
  });
  expect(res.status).toBe(200);
  jar.applySetCookies(res);
  const me = await app.request('/api/auth/user/me', {
    headers: { Cookie: jar.header() },
  });
  expect(me.status).toBe(200);
  const data = await me.json() as { id: string };
  return data.id;
}

describe('server multi-account HttpOnly cookie slots', () => {
  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  it('stores up to 5 HttpOnly slots scoped to /api/auth (with Secure in prod) and evicts oldest on 6th login', async () => {
    const { db } = createMultiAccountMemDb();
    const app = buildApp(makeEnv(db, { NODE_ENV: 'production', SERVER_URL: 'https://app.example.com' }));
    const jar = new CookieJar();

    const userIds: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const uid = await registerUser(app, jar, `user_${i}`, `User ${i}`);
      userIds.push(uid);
    }

    const attrs = jar.attrs(COOKIE_ACCOUNTS) ?? '';
    expect(attrs).toMatch(/HttpOnly/i);
    expect(attrs).toMatch(/SameSite=Lax/i);
    expect(attrs).toMatch(/Path=\/api\/auth/i);
    expect(attrs).toMatch(/Secure/i);

    const parsedSlots = parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS));
    expect(parsedSlots).toHaveLength(MAX_ACCOUNT_SLOTS);
    expect(parsedSlots.map((s) => s.u)).toEqual(userIds.slice(1).reverse());
  });

  it('GET /api/auth/accounts never exposes raw tokens and includes enterprise badge metadata', async () => {
    const { db } = createMultiAccountMemDb();
    __setLoadedEnterpriseServerPluginForTests({
      name: 'test-ee',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      getUserEnterpriseInfo: async (_db, userId) => ({
        enterpriseId: 'ent-1',
        enterpriseName: `Org-${userId.slice(0, 6)}`,
        slug: 'org-1',
        role: 'member',
      }),
    });
    const app = buildApp(makeEnv(db));
    const jar = new CookieJar();

    const uidA = await registerUser(app, jar, 'alice_1', 'Alice One');
    const uidB = await registerUser(app, jar, 'bob_2', 'Bob Two');

    const res = await app.request('/api/auth/accounts', {
      headers: { Cookie: jar.header() },
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const body = JSON.parse(rawText) as {
      accounts: Array<{ userId: string; username: string; displayName: string; isActive: boolean; enterprise?: { enterpriseName: string } | null }>;
      maxAccounts: number;
    };
    expect(body.maxAccounts).toBe(5);
    expect(body.accounts.map((a) => a.userId)).toEqual([uidB, uidA]);
    expect(body.accounts.find((a) => a.userId === uidB)?.isActive).toBe(true);
    expect(body.accounts.find((a) => a.userId === uidA)?.isActive).toBe(false);
    expect(body.accounts.find((a) => a.userId === uidA)?.enterprise?.enterpriseName).toContain('Org-');
    // Ensure refresh token values from rcc_accounts never leak in API JSON
    const rawSlots = parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS));
    for (const s of rawSlots) {
      expect(rawText).not.toContain(s.t);
    }
  });

  it('POST /api/auth/switch-account requires CSRF, switches A<->B back and forth, and rotates refresh tokens', async () => {
    const { db, refreshTokens } = createMultiAccountMemDb();
    const app = buildApp(makeEnv(db));
    const jar = new CookieJar();

    const uidA = await registerUser(app, jar, 'alice_sw', 'Alice');
    const uidB = await registerUser(app, jar, 'bob_sw', 'Bob');
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS))[0]?.u).toBe(uidB);

    // Missing CSRF header must reject 403
    const csrfRejected = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
      },
      body: JSON.stringify({ targetUserId: uidA }),
    });
    expect(csrfRejected.status).toBe(403);

    const oldASlotToken = parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).find((s) => s.u === uidA)!.t;

    // Valid switch to A
    const switchToA = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ targetUserId: uidA }),
    });
    expect(switchToA.status).toBe(200);
    jar.applySetCookies(switchToA);

    const newASlotToken = parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).find((s) => s.u === uidA)!.t;
    expect(newASlotToken).not.toBe(oldASlotToken);

    // Active /me is now uidA
    const meA = await app.request('/api/auth/user/me', { headers: { Cookie: jar.header() } });
    expect((await meA.json() as { id: string }).id).toBe(uidA);

    // Refresh while on A also updates rcc_accounts for A
    const refRes = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: jar.header(), Origin: 'http://localhost:3000' },
    });
    expect(refRes.status).toBe(200);
    jar.applySetCookies(refRes);
    const rotatedASlotToken = parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).find((s) => s.u === uidA)!.t;
    expect(rotatedASlotToken).not.toBe(newASlotToken);

    // Switch back to B still succeeds (B's refresh token wasn't touched)
    const switchToB = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ targetUserId: uidB }),
    });
    expect(switchToB.status).toBe(200);
    jar.applySetCookies(switchToB);
    const meB = await app.request('/api/auth/user/me', { headers: { Cookie: jar.header() } });
    expect((await meB.json() as { id: string }).id).toBe(uidB);
    expect(refreshTokens.size).toBeGreaterThanOrEqual(4);
  });

  it('prunes disabled account (403) and expired slot (401) cleanly without touching other valid accounts', async () => {
    const { db, users, refreshTokens } = createMultiAccountMemDb();
    const app = buildApp(makeEnv(db));
    const jar = new CookieJar();

    const uidA = await registerUser(app, jar, 'alice_dis', 'Alice');
    const uidB = await registerUser(app, jar, 'bob_exp', 'Bob');
    const uidC = await registerUser(app, jar, 'carol_ok', 'Carol');

    // Disable A, expire B
    users.get(uidA)!.status = 'disabled';
    for (const rt of refreshTokens.values()) {
      if (rt.user_id === uidB) rt.expires_at = Date.now() - 10_000;
    }

    // Attempt switch to disabled A -> 403 and prunes A
    const resDis = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ targetUserId: uidA }),
    });
    expect(resDis.status).toBe(403);
    jar.applySetCookies(resDis);
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).some((s) => s.u === uidA)).toBe(false);

    // Attempt switch to expired B -> 401 and prunes B
    const resExp = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ targetUserId: uidB }),
    });
    expect(resExp.status).toBe(401);
    jar.applySetCookies(resExp);

    // GET /api/auth/accounts only contains Carol (uidC)
    const listRes = await app.request('/api/auth/accounts', { headers: { Cookie: jar.header() } });
    const listJson = await listRes.json() as { accounts: Array<{ userId: string }> };
    expect(listJson.accounts.map((a) => a.userId)).toEqual([uidC]);
  });

  it('POST /api/auth/logout supports single-account, inactive-slot, and all: true logout', async () => {
    const { db } = createMultiAccountMemDb();
    const app = buildApp(makeEnv(db));
    const jar = new CookieJar();

    const uidA = await registerUser(app, jar, 'alice_lo', 'Alice');
    const uidB = await registerUser(app, jar, 'bob_lo', 'Bob');
    const uidC = await registerUser(app, jar, 'carol_lo', 'Carol');

    // Remove inactive slot A while C remains active
    const rmInactive = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ userId: uidA }),
    });
    expect(rmInactive.status).toBe(200);
    jar.applySetCookies(rmInactive);
    expect(jar.get(COOKIE_SESSION)).toBeTruthy();
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).map((s) => s.u)).toEqual([uidC, uidB]);

    // Single logout clears active session C, leaves B in rcc_accounts
    const singleLo = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000', Cookie: jar.header() },
    });
    expect(singleLo.status).toBe(200);
    jar.applySetCookies(singleLo);
    expect(jar.get(COOKIE_SESSION)).toBeUndefined();
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).map((s) => s.u)).toEqual([uidB]);

    // Re-add CSRF via /switch-account? Wait: switch-account works cleanly once CSRF cookie exists; test all: true
    // First sign in as A again to test logout all:true clears everything
    await registerUser(app, jar, 'dave_lo', 'Dave');
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).length).toBe(2);

    const allLo = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
      },
      body: JSON.stringify({ all: true }),
    });
    expect(allLo.status).toBe(200);
    jar.applySetCookies(allLo);
    expect(jar.get(COOKIE_SESSION)).toBeUndefined();
    expect(jar.get(COOKIE_ACCOUNTS)).toBeUndefined();
  });
});
