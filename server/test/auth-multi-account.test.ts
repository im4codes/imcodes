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
import { disableUserEndingSessionsTx } from '../src/db/queries.js';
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
      if (s.includes('select sessions_valid_after from users where id =')) {
        const u = users.get(params[0] as string);
        return (u ? { sessions_valid_after: u.sessions_valid_after } : null) as T | null;
      }
      if (s.includes('from users where id =')) {
        return (users.get(params[0] as string) ?? null) as T | null;
      }
      if (s.includes("to_regclass('_migrations')")) {
        return { rel: '_migrations', has_status: true } as T;
      }
      if (s.includes("to_regclass('cron_jobs')") || s.includes("to_regclass('cron_executions')")) {
        return { rel: null } as T;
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
      if (s.includes('from refresh_tokens where family_id = $1 and user_id = $2')) {
        const familyId = params[0] as string;
        const uid = params[1] as string;
        const now = params[2] as number;
        for (const rt of refreshTokens.values()) {
          if (rt.family_id === familyId && rt.user_id === uid && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id } as unknown as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash =')) {
        const hash = params[0] as string;
        const requiresActive = s.includes('used_at is null and expires_at > $2');
        const now = requiresActive ? (params[1] as number) : 0;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash !== hash) continue;
          if (requiresActive && (rt.used_at !== null || rt.expires_at <= now)) continue;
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
      } else if (s.startsWith('update users set status = $1, sessions_valid_after =')) {
        const u = users.get(params[2] as string);
        if (u) {
          u.status = params[0] as string;
          u.sessions_valid_after = Math.max(u.sessions_valid_after, params[1] as number);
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
      } else if (s.includes('update refresh_tokens set used_at = $1 where user_id = $2 and family_id = $3')) {
        const now = params[0] as number;
        const uid = params[1] as string;
        const familyId = params[2] as string;
        let changes = 0;
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.family_id === familyId && rt.used_at === null) {
            rt.used_at = now;
            changes += 1;
          }
        }
        return { changes };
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
        let changes = 0;
        for (const rt of refreshTokens.values()) {
          if (rt.user_id === uid && rt.used_at === null) {
            rt.used_at = now;
            changes += 1;
          }
        }
        return { changes };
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

  it('POST /api/auth/logout supports single-account (preserving CSRF for remaining slots), inactive-slot, and all: true logout', async () => {
    const { db, users, refreshTokens } = createMultiAccountMemDb();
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

    // Single logout clears active session C, leaves B in rcc_accounts AND keeps COOKIE_CSRF for 1-click quick switch
    const singleLo = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000', Cookie: jar.header() },
    });
    expect(singleLo.status).toBe(200);
    jar.applySetCookies(singleLo);
    expect(jar.get(COOKIE_SESSION)).toBeUndefined();
    expect(jar.get(COOKIE_CSRF)).toBeTruthy();
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).map((s) => s.u)).toEqual([uidB]);

    // Direct 1-click switch into remaining slot B succeeds immediately after single logout of C
    const quickSwitchB = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ userId: uidB }),
    });
    expect(quickSwitchB.status).toBe(200);
    jar.applySetCookies(quickSwitchB);
    expect(jar.get(COOKIE_SESSION)).toBeTruthy();

    // Sign in Dave so jar has 2 accounts, then verify logout { all: true } requires CSRF & clears all
    await registerUser(app, jar, 'dave_lo', 'Dave');
    expect(parseAccountSlotsCookie(jar.get(COOKIE_ACCOUNTS)).length).toBe(2);

    const unauthAll = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        Authorization: 'Bearer spoofed-token',
      },
      body: JSON.stringify({ all: true }),
    });
    expect(unauthAll.status).toBe(403);

    const allLo = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar.header(),
        [HEADER_CSRF]: jar.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ all: true }),
    });
    expect(allLo.status).toBe(200);
    jar.applySetCookies(allLo);
    expect(jar.get(COOKIE_SESSION)).toBeUndefined();
    expect(jar.get(COOKIE_CSRF)).toBeUndefined();
    expect(jar.get(COOKIE_ACCOUNTS)).toBeUndefined();
    expect(users.size).toBeGreaterThanOrEqual(4);
    expect(refreshTokens.size).toBeGreaterThanOrEqual(4);
  });

  it('counterexamples: forged Bearer cannot bypass CSRF, bulk logout isolates other browser families/victims, disableUserEndingSessionsTx yields 403, and rotated family is not clobbered by GET /accounts', async () => {
    const { db, users, refreshTokens } = createMultiAccountMemDb();
    const app = buildApp(makeEnv(db));
    const jar1 = new CookieJar();
    const jarOtherBrowser = new CookieJar();

    const uidAlice = await registerUser(app, jar1, 'alice_ce', 'Alice');
    const uidVictim = await registerUser(app, jar1, 'victim_ce', 'Victim');
    // Sign Victim out cleanly from jar1 so jar1 only holds Alice, then tamper cookie to claim Victim
    await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar1.header(),
        [HEADER_CSRF]: jar1.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ userId: uidVictim }),
    });

    // Other browser signs into Alice (independent family) and Victim logs in separately
    const loginAlice2 = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' },
      body: JSON.stringify({ username: 'alice_ce', password: 'Password123' }),
    });
    expect(loginAlice2.status).toBe(200);
    jarOtherBrowser.applySetCookies(loginAlice2);

    const jarVictim = new CookieJar();
    const loginVictim = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' },
      body: JSON.stringify({ username: 'victim_ce', password: 'Password123' }),
    });
    jarVictim.applySetCookies(loginVictim);

    // P0 #2: spoofed Bearer header without matching CSRF must NOT bypass /switch-account
    const bearerBypass = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar1.header(),
        Authorization: 'Bearer not-a-real-token',
      },
      body: JSON.stringify({ userId: uidAlice }),
    });
    expect(bearerBypass.status).toBe(403);

    // P0 #1: jar1 carries an unverified/forged { u: uidVictim, t: 'forged' } slot alongside Alice;
    // logout { all: true } must revoke ONLY jar1's verified family, NOT Victim's token and NOT Alice's other browser family
    const aliceRealSlot = parseAccountSlotsCookie(jar1.get(COOKIE_ACCOUNTS)).find((s) => s.u === uidAlice)!;
    const tamperedCookieHeader = [
      `${COOKIE_SESSION}=${encodeURIComponent(jar1.get(COOKIE_SESSION)!)}`,
      `${COOKIE_CSRF}=${encodeURIComponent(jar1.get(COOKIE_CSRF)!)}`,
      `rcc_refresh=${encodeURIComponent(jar1.get('rcc_refresh')!)}`,
      `${COOKIE_ACCOUNTS}=${encodeURIComponent(JSON.stringify([aliceRealSlot, { u: uidVictim, t: 'forged-wrong-token' }]))}`,
    ].join('; ');
    const bulkWithForged = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: tamperedCookieHeader,
        [HEADER_CSRF]: jar1.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ all: true }),
    });
    expect(bulkWithForged.status).toBe(200);

    // Other browser's Alice session family AND Victim's session BOTH still refresh cleanly
    const refreshAlice2 = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: jarOtherBrowser.header(), Origin: 'http://localhost:3000' },
    });
    expect(refreshAlice2.status).toBe(200);
    const refreshVictim = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: jarVictim.header(), Origin: 'http://localhost:3000' },
    });
    expect(refreshVictim.status).toBe(200);

    // P0 #3: Real disableUserEndingSessionsTx marks BOTH status='disabled' AND refresh_tokens.used_at;
    // /switch-account must return 403 account_disabled (not 401) and keep other active slots intact.
    const jar3 = new CookieJar();
    const uidActive = await registerUser(app, jar3, 'active_3', 'Active Three');
    const loginDisabledCandidate = await app.request('/api/auth/password/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', Cookie: jar3.header() },
      body: JSON.stringify({ username: 'victim_ce', password: 'Password123' }),
    });
    jar3.applySetCookies(loginDisabledCandidate);
    await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar3.header(),
        [HEADER_CSRF]: jar3.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ userId: uidActive }),
    }).then((r) => jar3.applySetCookies(r));

    await disableUserEndingSessionsTx(db, uidVictim, Date.now());
    expect(users.get(uidVictim)?.status).toBe('disabled');
    expect([...refreshTokens.values()].some((rt) => rt.user_id === uidVictim && rt.used_at !== null)).toBe(true);

    const switchDisabledRes = await app.request('/api/auth/switch-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: jar3.header(),
        [HEADER_CSRF]: jar3.get(COOKIE_CSRF)!,
      },
      body: JSON.stringify({ userId: uidVictim }),
    });
    expect(switchDisabledRes.status).toBe(403);
    const disErr = await switchDisabledRes.json() as { error?: string };
    expect(disErr.error).toBe('account_disabled');
    jar3.applySetCookies(switchDisabledRes);
    expect(parseAccountSlotsCookie(jar3.get(COOKIE_ACCOUNTS)).map((s) => s.u)).toEqual([uidActive]);

    // P0 #4: Stale GET /api/auth/accounts carrying pre-rotation token where same family already rotated must not drop slot
    const staleSlotSnapshot = jar3.get(COOKIE_ACCOUNTS)!;
    const refActive = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: jar3.header(), Origin: 'http://localhost:3000' },
    });
    expect(refActive.status).toBe(200);
    const staleAccountsRes = await app.request('/api/auth/accounts', {
      headers: {
        Cookie: `${COOKIE_SESSION}=${encodeURIComponent(jar3.get(COOKIE_SESSION)!)}; ${COOKIE_ACCOUNTS}=${encodeURIComponent(staleSlotSnapshot)}`,
      },
    });
    expect(staleAccountsRes.status).toBe(200);
    const staleList = await staleAccountsRes.json() as { accounts: Array<{ userId: string }> };
    expect(staleList.accounts.map((a) => a.userId)).toEqual([uidActive]);
    // Must not send a Set-Cookie deleting or overwriting rcc_accounts on stale concurrent rotation
    expect(staleAccountsRes.headers.get('set-cookie') ?? '').not.toContain(`${COOKIE_ACCOUNTS}=;`);
  });

  it('Round 6 P0: issues device-scoped unregisterToken, authorizes cleanup after remote key revoke / user disable, and confirms already-revoked keys idempotently', async () => {
    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../src/security/crypto.js');
    const { pushRoutes } = await import('../src/routes/push.js');
    const { authRoutes } = await import('../src/routes/auth.js');
    const keyRawA = 'deck_push_key_a_1234567890';
    const keyRawB = 'deck_push_key_b_1234567890';
    const keyHashA = sha256Hex(keyRawA);
    const keyHashB = sha256Hex(keyRawB);
    let failKeyRevokeCheckDb = false;

    const usersMap = new Map<string, { id: string; username: string; display_name: string; status: string; sessions_valid_after: number }>([
      ['user-a', { id: 'user-a', username: 'alice', display_name: 'Alice', status: 'active', sessions_valid_after: 0 }],
      ['user-b', { id: 'user-b', username: 'bob', display_name: 'Bob', status: 'active', sessions_valid_after: 0 }],
    ]);
    const apiKeysMap = new Map<string, { id: string; user_id: string; key_hash: string; revoked_at: number | null; grace_expires_at: number | null }>([
      ['kid-a', { id: 'kid-a', user_id: 'user-a', key_hash: keyHashA, revoked_at: null, grace_expires_at: null }],
      ['kid-b', { id: 'kid-b', user_id: 'user-b', key_hash: keyHashB, revoked_at: null, grace_expires_at: null }],
    ]);
    const pushTokensMap = new Map<string, { user_id: string; token: string; platform: string }>([
      ['user-a:tok-other-device', { user_id: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
      ['user-a:tok-legacy', { user_id: 'user-a', token: 'tok-legacy', platform: 'android' }],
    ]);

    const memDb = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.includes('from api_keys') && s.includes('ak.id = $1') && s.includes('ak.key_hash = $2')) {
          if (failKeyRevokeCheckDb) throw new Error('db_down');
          const ak = [...apiKeysMap.values()].find((k) => k.id === params[0] && k.key_hash === params[1]);
          if (!ak) return null;
          const u = usersMap.get(ak.user_id)!;
          return { id: ak.id, revoked_at: ak.revoked_at, grace_expires_at: ak.grace_expires_at, user_status: u.status };
        }
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          const ak = [...apiKeysMap.values()].find((k) => k.key_hash === params[0]);
          if (!ak) return null;
          const u = usersMap.get(ak.user_id)!;
          // Active lookup (authorization.ts) filters revoked_at IS NULL, recovery lookup inspects full row.
          if (s.includes('revoked_at is null') && ak.revoked_at !== null) return null;
          return {
            id: ak.id,
            user_id: ak.user_id,
            revoked_at: ak.revoked_at,
            grace_expires_at: ak.grace_expires_at,
            user_status: u.status,
            password_must_change: false,
            sessions_valid_after: u.sessions_valid_after,
          };
        }
        if (s.includes('select id from api_keys where id = $1 and user_id = $2')) {
          const ak = apiKeysMap.get(String(params[0]));
          return ak && ak.user_id === params[1] ? { id: ak.id } : null;
        }
        if (s.includes('select sessions_valid_after from users where id = $1')) {
          const u = usersMap.get(String(params[0]));
          return u ? { sessions_valid_after: u.sessions_valid_after } : null;
        }
        if (s.includes('select to_regclass')) return { rel: null };
        return null;
      },
      query: async () => [],
      execute: async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.startsWith('insert into push_tokens')) {
          const [uid, tok, plat] = params as [string, string, string];
          pushTokensMap.set(`${uid}:${tok}`, { user_id: uid, token: tok, platform: plat });
          return { changes: 1 };
        }
        if (s.startsWith('delete from push_tokens')) {
          const [uid, tok] = params as [string, string];
          return { changes: pushTokensMap.delete(`${uid}:${tok}`) ? 1 : 0 };
        }
        if (s.startsWith('update api_keys set revoked_at = $1 where id = $2 and user_id = $3')) {
          const ak = apiKeysMap.get(String(params[1]));
          if (ak && ak.user_id === params[2]) ak.revoked_at = Number(params[0]);
          return { changes: 1 };
        }
        if (s.startsWith('update api_keys set revoked_at = $1 where user_id = $2')) {
          for (const ak of apiKeysMap.values()) {
            if (ak.user_id === params[1] && ak.revoked_at === null) ak.revoked_at = Number(params[0]);
          }
          return { changes: 1 };
        }
        if (s.startsWith('update users set status = $1')) {
          const u = usersMap.get(String(params[2]));
          if (u) {
            u.status = String(params[0]);
            u.sessions_valid_after = Number(params[1]);
          }
          return { changes: 1 };
        }
        return { changes: 0 };
      },
      transaction: async <R>(fn: (tx: typeof memDb) => Promise<R>): Promise<R> => fn(memDb),
    } as unknown as Database;

    const srvApp = new Hono();
    srvApp.use('/*', async (c, next) => {
      (c as any).env = makeEnv(memDb);
      return next();
    });
    srvApp.route('/api/push', pushRoutes);
    srvApp.route('/api/auth', authRoutes);

    // 1. Register A's device token -> receives scoped unregisterToken
    const regRes = await srvApp.request('/api/push/register', {
      method: 'POST',
      headers: { Authorization: `Bearer ${keyRawA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-device-1', platform: 'android' }),
    });
    expect(regRes.status).toBe(200);
    const { unregisterToken } = await regRes.json() as { ok: boolean; unregisterToken?: string };
    expect(typeof unregisterToken).toBe('string');
    expect(pushTokensMap.has('user-a:tok-device-1')).toBe(true);

    // 2. Scope isolation checks on unregisterToken & cross-account Bearer
    expect((await srvApp.request('/api/push/preferences', { headers: { Authorization: `Bearer ${unregisterToken}` } })).status).toBe(401);
    expect((await srvApp.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${unregisterToken}` } })).status).toBe(401);
    const wrongTokRes = await srvApp.request('/api/push/unregister', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-other-device', unregisterToken }),
    });
    expect(wrongTokRes.status).toBe(401);
    expect(pushTokensMap.has('user-a:tok-other-device')).toBe(true);

    // Bob's valid API key CANNOT delete Alice's tok-device-1!
    const bobUnregRes = await srvApp.request('/api/push/unregister', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-device-1' }),
    });
    expect(bobUnregRes.status).toBe(200);
    expect(pushTokensMap.has('user-a:tok-device-1')).toBe(true);

    // 3. Remotely revoke kid-a -> Bearer keyA is now rejected by /api/auth/user/me & /api/push/preferences
    const remoteRevoke = await srvApp.request('/api/auth/user/me/keys/kid-a', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawA}` },
    });
    expect(remoteRevoke.status).toBe(200);
    expect((await srvApp.request('/api/push/preferences', { headers: { Authorization: `Bearer ${keyRawA}` } })).status).toBe(401);

    // 4. Scoped unregisterToken deletes (user-a, tok-device-1) cleanly WITHOUT A's key, keeping tok-other-device!
    const scopedUnreg = await srvApp.request('/api/push/unregister', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-device-1', unregisterToken }),
    });
    expect(scopedUnreg.status).toBe(200);
    expect(pushTokensMap.has('user-a:tok-device-1')).toBe(false);
    expect(pushTokensMap.has('user-a:tok-other-device')).toBe(true);

    // 5. Legacy/disabled recovery: raw revoked keyA cleans tok-legacy cleanly while preserving tok-other-device;
    //    disabled user via disableUserEndingSessionsTx also succeeds & confirms idempotent key revocation!
    await disableUserEndingSessionsTx(memDb, 'user-a', Date.now());
    const legacyUnreg = await srvApp.request('/api/push/unregister', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-legacy' }),
    });
    expect(legacyUnreg.status).toBe(200);
    expect(pushTokensMap.has('user-a:tok-legacy')).toBe(false);
    expect(pushTokensMap.has('user-a:tok-other-device')).toBe(true);

    // 6. Idempotent confirmation on DELETE /api/auth/user/me/keys/kid-a with revoked keyA -> 200 alreadyRevoked: true,
    //    wrong keyId -> 401, DB outage -> 503 (never swallowed as 200/401).
    const confirmRevoked = await srvApp.request('/api/auth/user/me/keys/kid-a', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawA}` },
    });
    expect(confirmRevoked.status).toBe(200);
    expect(await confirmRevoked.json()).toMatchObject({ ok: true, alreadyRevoked: true });
    expect((await srvApp.request('/api/auth/user/me/keys/kid-b', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawA}` },
    })).status).toBe(401);
    failKeyRevokeCheckDb = true;
    expect((await srvApp.request('/api/auth/user/me/keys/kid-a', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${keyRawA}` },
    })).status).toBe(503);
  });
});
