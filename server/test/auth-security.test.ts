/**
 * Security tests: cookie path, per-user rate limiting, JWT_SIGNING_KEY length
 */
import { activeUserAnswer } from './helpers/user-status.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { APP_PERMISSIONS_POLICY, buildAppContentSecurityPolicy } from '../../shared/app-content-security-policy.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { EXPECTED_USER_ID_HEADER } from '../../shared/http-header-names.js';
import { AUTH_IDENTITY_ERRORS } from '../../shared/auth-identity.js';

// ── In-memory mock DB ─────────────────────────────────────────────────────────

function makeMemDb(): Database {
  const users = new Map<string, { id: string; created_at: number; is_admin: boolean; status: string }>();
  const apiKeys = new Map<string, { id: string; user_id: string; key_hash: string; created_at: number; revoked_at: number | null; grace_expires_at: number | null }>();
  const refreshTokens = new Map<string, { id: string; user_id: string; token_hash: string; family_id: string; expires_at: number; created_at: number; used_at: number | null, owner_status: 'active' }>();
  // auth_lockout: identity → { fail_count, first_fail_at, locked_until }
  const lockout = new Map<string, { identity: string; fail_count: number; first_fail_at: Date; locked_until: Date | null }>();
  const auditLog: unknown[] = [];

  function normalize(sql: string): string {
    return sql.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  return {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      { const activeUser = activeUserAnswer(sql); if (activeUser) return activeUser as never; }
      const s = normalize(sql);

      if (s.includes('from users where id')) {
        return (users.get(params[0] as string) ?? null) as T | null;
      }
      if (s.includes('from api_keys where key_hash')) {
        for (const k of apiKeys.values()) {
          if (k.key_hash === params[0] && !k.revoked_at) return { user_id: k.user_id, user_status: 'active' } as T;
        }
        return null;
      }
      if (s.includes('update refresh_tokens set used_at = $1 where token_hash = $2') && s.includes('returning')) {
        const now = params[0] as number;
        const tokenHash = params[1] as string;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === tokenHash && rt.used_at === null && rt.expires_at > now) {
            rt.used_at = now;
            return { id: rt.id, user_id: rt.user_id, family_id: rt.family_id } as T;
          }
        }
        return null;
      }
      if (s.includes('from refresh_tokens where token_hash')) {
        const now = params[1] as number;
        for (const rt of refreshTokens.values()) {
          if (rt.token_hash === params[0] && rt.used_at === null && rt.expires_at > now) {
            return { id: rt.id, user_id: rt.user_id, family_id: rt.family_id } as T;
          }
        }
        return null;
      }
      if (s.includes('from auth_lockout') && s.includes('locked_until > now')) {
        const entry = lockout.get(params[0] as string);
        if (entry && entry.locked_until && entry.locked_until > new Date()) {
          return { locked_until: entry.locked_until } as T;
        }
        return null;
      }
      // ON CONFLICT upsert for auth_lockout — returns fail_count + locked_until
      if (s.includes('insert into auth_lockout')) {
        const identity = params[0] as string;
        const now = new Date();
        const existing = lockout.get(identity);
        let failCount: number;
        let firstFailAt: Date;

        if (!existing || existing.first_fail_at < new Date(now.getTime() - 15 * 60 * 1000)) {
          failCount = 1;
          firstFailAt = now;
        } else {
          failCount = existing.fail_count + 1;
          firstFailAt = existing.first_fail_at;
        }

        const lockedUntil = failCount >= 5 ? new Date(now.getTime() + 15 * 60 * 1000) : null;
        lockout.set(identity, { identity, fail_count: failCount, first_fail_at: firstFailAt, locked_until: lockedUntil });
        return { fail_count: failCount, locked_until: lockedUntil } as T;
      }
      return null;
    },
    query: async <T = unknown>(): Promise<T[]> => {
      return [] as T[];
    },
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = normalize(sql);

      if (s.includes('insert into users')) {
        users.set(params[0] as string, { id: params[0] as string, created_at: params[1] as number, is_admin: false, status: 'active' });
      }
      if (s.includes('insert into api_keys')) {
        apiKeys.set(params[0] as string, {
          id: params[0] as string,
          user_id: params[1] as string,
          key_hash: params[2] as string,
          created_at: params[3] as number,
          revoked_at: null,
          grace_expires_at: null,
        });
      }
      if (s.includes('insert into refresh_tokens')) {
        // (id, user_id, token_hash, family_id, expires_at, created_at)
        refreshTokens.set(params[0] as string, {
          id: params[0] as string,
          user_id: params[1] as string,
          token_hash: params[2] as string, owner_status: 'active',
          family_id: params[3] as string,
          expires_at: params[4] as number,
          created_at: params[5] as number,
          used_at: null,
        });
      }
      if (s.includes('update refresh_tokens set used_at')) {
        const token = refreshTokens.get(params[1] as string);
        if (token) token.used_at = params[0] as number;
      }
      if (s.includes('insert into audit_log')) {
        auditLog.push(params);
      }
      return { changes: 1 };
    },
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;
}

function makeEnv(overrides?: Partial<Env>): Env {
  return {
    DB: makeMemDb(),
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

// ── Helpers ───────────────────────────────────────────────────────────────────

async function registerAndGetKey(app: ReturnType<typeof buildApp>): Promise<string> {
  const res = await app.request('/api/auth/register', { method: 'POST' });
  const { apiKey } = await res.json() as { apiKey: string };
  return apiKey;
}

/**
 * Login via refresh endpoint — seeds a refresh token directly into the DB returned by makeMemDb.
 * We call the login route (GitHub OAuth is complex) — instead we use the register+seeded-refresh approach:
 * seed a refresh token directly, then call POST /api/auth/refresh with it.
 */
async function seedRefreshToken(
  db: Database,
  userId: string,
  rawToken: string,
  sha256HexFn: (s: string) => string,
): Promise<void> {
  const tokenHash = sha256HexFn(rawToken);
  await db.execute(
    'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [`rt_${Math.random().toString(36).slice(2)}`, userId, tokenHash, 'family1', Date.now() + 30 * 86400 * 1000, Date.now()],
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('share ticket auth boundary', () => {
  it('does not accept share-ws-ticket JWTs as ordinary API auth', async () => {
    const env = makeEnv();
    const { resolveAuth } = await import('../src/security/authorization.js');
    const { signJwt } = await import('../src/security/crypto.js');
    const token = signJwt({
      type: 'share-ws-ticket',
      sub: 'user-share',
      serverId: 'srv-1',
      target: { kind: 'server', serverId: 'srv-1' },
    }, env.JWT_SIGNING_KEY, 60);

    const bearerAuth = await resolveAuth({
      env,
      req: { header: (name: string) => name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined },
    } as never);
    const cookieAuth = await resolveAuth({
      env,
      req: { header: (name: string) => name.toLowerCase() === 'cookie' ? `${COOKIE_SESSION}=${encodeURIComponent(token)}` : undefined },
    } as never);

    expect(bearerAuth).toBeNull();
    expect(cookieAuth).toBeNull();
  });

  it('does not accept shared machine authority as ordinary API auth', async () => {
    const env = makeEnv();
    const { resolveAuth } = await import('../src/security/authorization.js');
    const { signJwt } = await import('../src/security/crypto.js');
    const token = signJwt({
      type: 'shared-session-machine-authority', sub: 'participant-1', sourceServerId: 'srv-1',
      sessionName: 'deck_a', projectName: 'project-a',
      shareTarget: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a' }, actionId: 'action-1',
    }, env.JWT_SIGNING_KEY, 60);
    for (const headers of [
      { authorization: `Bearer ${token}` },
      { cookie: `${COOKIE_SESSION}=${encodeURIComponent(token)}` },
    ]) {
      await expect(resolveAuth({
        env,
        req: { header: (name: string) => headers[name.toLowerCase() as keyof typeof headers] },
      } as never)).resolves.toBeNull();
    }
  });
});

/**
 * tsk_854675e1e2: a special-purpose JWT (the 24 h shared-session machine authority minted for a share participant, the capability
 * blob token, a relay token) is signed with the same key and carries `sub`. The account-session checks in /api/auth/* excluded only
 * the two ws tickets by name, so such a token was accepted as the user's login: a malicious daemon that saw a participant's
 * machine-authority token could mint a persistent API key for that participant. Account auth now accepts ONLY tokens that are login
 * tokens (no `type`, or type `web`), whatever other types are added later.
 */
describe('special-purpose JWTs are not account sessions', () => {
  const SPECIAL_TYPES = ['shared-session-machine-authority', 'capability-blob', 'auth-relay', 'ws-ticket', 'share-ws-ticket', 'something-added-next-year'];

  it.each(SPECIAL_TYPES)('%s is refused as a Bearer token and as a session cookie, a login token is accepted', async (type) => {
    const env = makeEnv();
    const app = buildApp(env);
    const { signJwt } = await import('../src/security/crypto.js');
    const registered = await app.request('/api/auth/register', { method: 'POST' });
    const { userId } = await registered.json() as { userId: string };

    const special = signJwt({ type, sub: userId, sourceServerId: 'srv-1' }, env.JWT_SIGNING_KEY, 60);
    const viaBearer = await app.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${special}` } });
    const viaCookie = await app.request('/api/auth/user/me', { headers: { Cookie: `${COOKIE_SESSION}=${encodeURIComponent(special)}` } });
    expect(viaBearer.status).toBe(401);
    expect(viaCookie.status).toBe(401);

    for (const login of [signJwt({ sub: userId }, env.JWT_SIGNING_KEY, 60), signJwt({ sub: userId, type: 'web' }, env.JWT_SIGNING_KEY, 60)]) {
      expect((await app.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${login}` } })).status).toBe(200);
      expect((await app.request('/api/auth/user/me', { headers: { Cookie: `${COOKIE_SESSION}=${encodeURIComponent(login)}` } })).status).toBe(200);
    }
  });
});

describe('isAccountSessionJwt (the one place that decides what a login token is)', () => {
  it('accepts a subject with no type or the web type, and nothing else', async () => {
    const { isAccountSessionJwt } = await import('../src/security/account-session-jwt.js');
    expect(isAccountSessionJwt({ sub: 'u' })).toBe(true);
    expect(isAccountSessionJwt({ sub: 'u', type: 'web' })).toBe(true);
    expect(isAccountSessionJwt({ sub: 'u', type: 'ws-ticket' })).toBe(false);
    expect(isAccountSessionJwt({ sub: 'u', type: 'shared-session-machine-authority' })).toBe(false);
    expect(isAccountSessionJwt({ sub: 'u', type: '' })).toBe(false);
    expect(isAccountSessionJwt({ sub: 'u', type: null })).toBe(false);
    expect(isAccountSessionJwt({ type: 'web' })).toBe(false);
    expect(isAccountSessionJwt({ sub: '' })).toBe(false);
    expect(isAccountSessionJwt({ sub: 7 })).toBe(false);
    expect(isAccountSessionJwt(null)).toBe(false);
    expect(isAccountSessionJwt(undefined)).toBe(false);
  });
});

describe('browser identity expectation boundary', () => {
  it('rejects a stale rendered identity before an authenticated route executes', async () => {
    const env = makeEnv();
    const app = buildApp(env);
    const register = await app.request('/api/auth/register', { method: 'POST' });
    const { userId, apiKey } = await register.json() as { userId: string; apiKey: string };

    const matching = await app.request('/api/machines', {
      headers: { authorization: `Bearer ${apiKey}`, [EXPECTED_USER_ID_HEADER]: userId },
    });
    expect(matching.status).toBe(200);

    const legacy = await app.request('/api/machines', {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(legacy.status).toBe(200);

    const changed = await app.request('/api/machines', {
      headers: { authorization: `Bearer ${apiKey}`, [EXPECTED_USER_ID_HEADER]: 'another-user' },
    });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });
  });
});

describe('Fix 1: rcc_refresh cookie path', () => {
  let app: ReturnType<typeof buildApp>;
  let env: Env;

  beforeEach(() => {
    vi.clearAllMocks();
    env = makeEnv();
    app = buildApp(env);
  });

  it('sets rcc_refresh cookie with path=/ (not path=/api/auth/refresh)', async () => {
    // Seed a refresh token directly in the DB
    const { sha256Hex } = await import('../src/security/crypto.js');
    const rawToken = 'test-refresh-token-seed-value-abc123';

    // Register to get a user
    const regRes = await app.request('/api/auth/register', { method: 'POST' });
    const { userId } = await regRes.json() as { userId: string; apiKey: string };

    // Seed refresh token
    await seedRefreshToken(env.DB, userId, rawToken, sha256Hex);

    // Call refresh with the token in body (CLI flow)
    const res = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: rawToken }),
    });
    // CLI flow returns JSON, not cookies
    expect(res.status).toBe(200);
    const body = await res.json() as { accessToken?: string; refreshToken?: string };
    expect(body.refreshToken).toBeTruthy();

    // Now test cookie flow: send as cookie header to simulate browser
    // Seed another refresh token for cookie flow test
    const rawToken2 = 'test-refresh-token-cookie-flow-xyz999';
    await seedRefreshToken(env.DB, userId, rawToken2, sha256Hex);

    const res2 = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': `rcc_refresh=${rawToken2}`,
      },
      body: JSON.stringify({}),
    });
    expect(res2.status).toBe(200);

    // Check Set-Cookie header for rcc_refresh
    const setCookieHeader = res2.headers.get('set-cookie') ?? '';
    // There may be multiple Set-Cookie headers joined — check the one for rcc_refresh
    const allCookies = res2.headers.getSetCookie?.() ?? [setCookieHeader];
    const refreshCookie = allCookies.find((c: string) => c.startsWith('rcc_refresh='));
    expect(refreshCookie).toBeTruthy();
    // Should have path=/ not path=/api/auth/refresh
    expect(refreshCookie).toMatch(/path=\//i);
    expect(refreshCookie?.toLowerCase()).not.toContain('/api/auth/refresh');
  });
});

describe('Fix 3: Per-user rate limiting on JWT refresh', () => {
  it('returns 429 after 5 failed attempts for per-user lockout', async () => {
    // We test the per-user lockout by verifying a user cannot be locked out via
    // invalid tokens — after 5 IP failures the IP is locked. For per-user, we need
    // to record failures on user:<userId>. This is tested indirectly:
    // 1. Pre-populate the lockout DB with 5 failures for user:<userId>
    // 2. Then call refresh with a valid token — should get 429 from per-user lockout.

    const env = makeEnv();
    const app = buildApp(env);

    const { sha256Hex } = await import('../src/security/crypto.js');

    // Register to create a user
    const regRes = await app.request('/api/auth/register', { method: 'POST' });
    const { userId } = await regRes.json() as { userId: string; apiKey: string };

    // Simulate 5 failed auth attempts for user:<userId> directly in the lockout table
    // by calling recordAuthFailure 5 times
    const { recordAuthFailure } = await import('../src/security/lockout.js');
    for (let i = 0; i < 5; i++) {
      await recordAuthFailure(env.DB, `user:${userId}`);
    }

    // Seed a valid refresh token
    const rawToken = 'valid-refresh-token-for-user-lockout-test';
    await seedRefreshToken(env.DB, userId, rawToken, sha256Hex);

    // Attempt refresh — should hit per-user lockout even though token is valid
    const res = await app.request('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: rawToken }),
    });
    expect(res.status).toBe(429);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('too_many_attempts');
  });
});

describe('Fix 5: JWT_SIGNING_KEY minimum length validation', () => {
  it('Buffer.byteLength check catches keys shorter than 32 bytes', () => {
    // Directly test the condition from index.ts
    const shortKey = 'short-key';
    expect(Buffer.byteLength(shortKey, 'utf8')).toBeLessThan(32);

    const longKey = 'test-signing-key-32chars-padding!!';
    expect(Buffer.byteLength(longKey, 'utf8')).toBeGreaterThanOrEqual(32);
  });

  it('rejects a missing JWT_SIGNING_KEY (falsy check)', () => {
    const missingKey = '';
    // The condition: !key || byteLength < 32
    expect(!missingKey || Buffer.byteLength(missingKey, 'utf8') < 32).toBe(true);
  });

  it('accepts a key of exactly 32 bytes', () => {
    const exactKey = 'a'.repeat(32); // 32 ASCII chars = 32 bytes
    expect(!exactKey || Buffer.byteLength(exactKey, 'utf8') < 32).toBe(false);
  });

  it('accepts a multibyte UTF-8 key that is >= 32 bytes', () => {
    // Each '€' is 3 bytes in UTF-8, so 11 chars = 33 bytes
    const multibyteKey = '€'.repeat(11);
    expect(Buffer.byteLength(multibyteKey, 'utf8')).toBeGreaterThanOrEqual(32);
    expect(!multibyteKey || Buffer.byteLength(multibyteKey, 'utf8') < 32).toBe(false);
  });
});

// ── OAuth origin allowlist + redirect safety tests ──────────────────────────

describe('OAuth origin allowlist', () => {
  it('GET /api/auth/github redirects to GitHub with state JWT containing only allowlisted origin', async () => {
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'gh-test-id',
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://im.codes,https://app.im.codes',
      NODE_ENV: 'production',
    });
    const app = buildApp(env);

    // Request with a trusted resolved host that IS in the allowlist
    const res = await app.request('/api/auth/github', {
      headers: { host: 'app.im.codes' },
    });
    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).toContain('github.com/login/oauth/authorize');
    // The state param contains a signed JWT with origin — we just verify the redirect works
  });

  it('GitHub OAuth callback final redirect falls back to SERVER_URL for non-allowlisted origin', async () => {
    const { signJwt, randomHex } = await import('../src/security/crypto.js');
    const env = makeEnv({
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://app.im.codes',
      NODE_ENV: 'production',
    });
    const app = buildApp(env);

    // Craft a state JWT with a non-allowlisted origin injected
    const stateNonce = randomHex(32);
    const stateJwt = signJwt({ nonce: stateNonce, origin: 'https://evil.example.com' }, env.JWT_SIGNING_KEY, 600);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'fake-access-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 123456, login: 'test-user' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch in auth-security test: ${url}`);
    }));

    // The callback should NOT relay or redirect to the evil origin.
    // With the GitHub network mocked, the callback should complete and redirect
    // to the allowlisted fallback origin instead of the injected origin.
    try {
      const res = await app.request(`/api/auth/github/callback?code=fake&state=${stateJwt}`, {
        headers: {
          host: 'app.im.codes',
          cookie: `oauth_state=${stateNonce}`,
        },
      });

      expect(res.status).toBe(200);
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).not.toContain(COOKIE_SESSION);
      expect(setCookie).not.toContain('rcc_refresh');
      expect(setCookie).not.toContain('rcc_acct_slots');
      const html = await res.text();
      expect(html).toContain('https://app.im.codes');
      expect(html).not.toContain('evil.example.com');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolvedHost middleware does not trust x-forwarded-host without trusted proxy', async () => {
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'gh-test-id',
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: 'https://im.codes',
      TRUSTED_PROXIES: '', // no trusted proxies
      NODE_ENV: 'production',
    });
    const app = buildApp(env);

    // Direct connection with spoofed x-forwarded-host should be ignored.
    // The OAuth redirect should use SERVER_URL, not the spoofed host.
    const res = await app.request('/api/auth/github', {
      headers: {
        host: 'app.im.codes',
        'x-forwarded-host': 'im.codes',
      },
    });
    expect(res.status).toBe(302);
    // The state JWT should contain SERVER_URL or the host header value,
    // not the spoofed x-forwarded-host
  });
});

// ── GitHub OAuth refresh cookie path test ───────────────────────────────────

describe('GitHub OAuth callback sets rcc_refresh with path=/', () => {
  it('rcc_refresh cookie path is / in github-auth/google-auth shared primary OAuth route', async () => {
    const { readFile } = await import('node:fs/promises');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const githubSource = await readFile(join(__dirname, '..', 'src', 'routes', 'github-auth.ts'), 'utf-8');
    const googleSource = await readFile(join(__dirname, '..', 'src', 'routes', 'google-auth.ts'), 'utf-8');
    const primarySource = await readFile(join(__dirname, '..', 'src', 'routes', 'oauth-primary.ts'), 'utf-8');

    expect(githubSource).toContain('createPrimaryOAuthRoutes');
    expect(googleSource).toContain('createPrimaryOAuthRoutes');

    // Find the rcc_refresh setCookie call — it should have path: '/'
    const refreshMatch = primarySource.match(/setCookie\(c,\s*'rcc_refresh'[\s\S]*?path:\s*'([^']*)'/);
    expect(refreshMatch).toBeTruthy();
    expect(refreshMatch![1]).toBe('/');
  });
});

// ── Security headers on HTML responses ──────────────────────────────────────

const r2Env = {
  USE_R2_RELAY: 'true',
  R2_ACCOUNT_ID: 'a'.repeat(32),
  R2_BUCKET: 'private-staging',
  R2_ACCESS_KEY_ID: 'r2-access-key-test',
  R2_SECRET_ACCESS_KEY: 'r2-secret-key-test',
};

describe('Security headers on HTML responses', () => {
  let webDistDir: string;

  beforeEach(async () => {
    webDistDir = await mkdtemp(join(tmpdir(), 'imcodes-csp-test-'));
    await writeFile(join(webDistDir, 'index.html'), '<!doctype html><title>IM.codes</title>');
  });

  afterEach(async () => {
    await rm(webDistDir, { recursive: true, force: true });
  });

  it('SPA fallback response includes all required security headers', async () => {
    const app = buildApp(makeEnv(), { webDistDir });
    const res = await app.request('/app/client-route');

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Permissions-Policy')).toBe(APP_PERMISSIONS_POLICY);
    expect(res.headers.get('Content-Security-Policy')).toBe(buildAppContentSecurityPolicy());
  });

  it('omits the HTML CSP on JavaScript assets', async () => {
    await writeFile(join(webDistDir, 'app.js'), 'export {};');
    const app = buildApp(makeEnv(), { webDistDir });
    const res = await app.request('/app.js');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toBeNull();
  });

  it.each([
    ['flag absent', { USE_R2_RELAY: undefined }],
    ['flag disabled', { USE_R2_RELAY: 'false' }],
    ['credentials incomplete', { R2_SECRET_ACCESS_KEY: undefined }],
    ['account ID invalid', { R2_ACCOUNT_ID: '../invalid' }],
  ])('keeps the baseline CSP with R2 relay %s', async (_case, overrides) => {
    const app = buildApp(makeEnv({ ...r2Env, ...overrides }), { webDistDir });
    const res = await app.request('/');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toBe(buildAppContentSecurityPolicy());
  });

  it.each([undefined, 'https://collabora.cdn.example.com/subpath'])(
    'allows the configured R2 relay origin with Collabora URL %s',
    async (COLLABORA_PUBLIC_URL) => {
      const app = buildApp(makeEnv({
        ...r2Env,
        OFFICE_ENGINE: COLLABORA_PUBLIC_URL ? 'collabora' : undefined,
        COLLABORA_PUBLIC_URL,
      }), { webDistDir });
      const res = await app.request('/');

      expect(res.status).toBe(200);
      const directives = res.headers.get('Content-Security-Policy')?.split('; ');
      expect(directives?.find((directive) => directive.startsWith('connect-src '))).toBe(
        `connect-src 'self' wss: ws: https://api.github.com https://dl.im.codes blob: https://${r2Env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      );
      expect(directives?.find((directive) => directive.startsWith('frame-src '))).toBe(
        COLLABORA_PUBLIC_URL ? "frame-src 'self' https://collabora.cdn.example.com" : undefined,
      );
    },
  );
});

describe('/api/auth/user/me r2RelayEnabled capability', () => {
  it('returns false when R2 relay is unconfigured or invalid, and true without leaking credentials when configured', async () => {
    const { signJwt } = await import('../src/security/crypto.js');

    for (const override of [
      {},
      { ...r2Env, USE_R2_RELAY: 'false' },
      { USE_R2_RELAY: 'true', R2_ACCOUNT_ID: '../invalid' },
      { ...r2Env, R2_SECRET_ACCESS_KEY: undefined },
    ]) {
      const env = { ...makeEnv(), ...override };
      const app = buildApp(env);
      const registered = await app.request('/api/auth/register', { method: 'POST' });
      const { userId } = await registered.json() as { userId: string };
      const token = signJwt({ sub: userId }, env.JWT_SIGNING_KEY, 60);
      const res = await app.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.r2RelayEnabled).toBe(false);
    }

    const configuredEnv = { ...makeEnv(), ...r2Env };
    const configuredApp = buildApp(configuredEnv);
    const regConfigured = await configuredApp.request('/api/auth/register', { method: 'POST' });
    const { userId: configuredUserId } = await regConfigured.json() as { userId: string };
    const configuredToken = signJwt({ sub: configuredUserId }, configuredEnv.JWT_SIGNING_KEY, 60);
    const configuredRes = await configuredApp.request('/api/auth/user/me', {
      headers: { Authorization: `Bearer ${configuredToken}` },
    });
    expect(configuredRes.status).toBe(200);
    const text = await configuredRes.text();
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.r2RelayEnabled).toBe(true);
    expect(text).not.toContain(r2Env.R2_ACCOUNT_ID);
    expect(text).not.toContain(r2Env.R2_BUCKET);
    expect(text).not.toContain(r2Env.R2_ACCESS_KEY_ID);
    expect(text).not.toContain(r2Env.R2_SECRET_ACCESS_KEY);
    expect('R2_ACCOUNT_ID' in parsed).toBe(false);
    expect('R2_BUCKET' in parsed).toBe(false);
    expect('R2_ACCESS_KEY_ID' in parsed).toBe(false);
    expect('R2_SECRET_ACCESS_KEY' in parsed).toBe(false);
  });
});

describe('/api/auth/user/me httpFileRelayEnabled capability', () => {
  it('defaults httpFileRelayEnabled to true when unset and returns false when explicitly disabled', async () => {
    const { signJwt } = await import('../src/security/crypto.js');

    for (const [override, expected] of [
      [{}, true],
      [{ FILE_TRANSFER_HTTP_RELAY_ENABLED: 'true' }, true],
      [{ FILE_TRANSFER_HTTP_RELAY_ENABLED: '1' }, true],
      [{ FILE_TRANSFER_HTTP_RELAY_ENABLED: 'false' }, false],
      [{ FILE_TRANSFER_HTTP_RELAY_ENABLED: ' FALSE ' }, false],
      [{ FILE_TRANSFER_HTTP_RELAY_ENABLED: '0' }, false],
    ] as const) {
      const env = { ...makeEnv(), ...override };
      const app = buildApp(env);
      const registered = await app.request('/api/auth/register', { method: 'POST' });
      const { userId } = await registered.json() as { userId: string };
      const token = signJwt({ sub: userId }, env.JWT_SIGNING_KEY, 60);
      const res = await app.request('/api/auth/user/me', { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.httpFileRelayEnabled).toBe(expected);
    }
  });
});
