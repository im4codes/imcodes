import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const {
  verifyRegistrationResponseMock,
  verifyAuthenticationResponseMock,
} = vi.hoisted(() => ({
  verifyRegistrationResponseMock: vi.fn(),
  verifyAuthenticationResponseMock: vi.fn(),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'desktop-reg-challenge',
    rp: { id: opts.rpID ?? 'app.im.codes', name: 'IM.codes' },
    user: { id: 'dXNlcg', name: opts.userName ?? 'Desktop User', displayName: opts.userDisplayName ?? 'Desktop User' },
    pubKeyCredParams: [],
  })),
  generateAuthenticationOptions: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'desktop-login-challenge',
    rpId: opts.rpID ?? 'app.im.codes',
  })),
  verifyRegistrationResponse: verifyRegistrationResponseMock,
  verifyAuthenticationResponse: verifyAuthenticationResponseMock,
}));

import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { DESKTOP_PASSKEY_NONCE_KEY_ID } from '../src/routes/auth.js';
import { validateNativeCallbackUrl, validatePasskeyCallbackUrl } from '../src/routes/passkey-auth.js';
import { signJwt } from '../src/security/crypto.js';
import { encodeDesktopPasskeyExchangeToken } from '../../shared/passkey-desktop.js';

interface MemUser {
  id: string;
  username: string | null;
  display_name: string | null;
  status: string;
  sessions_valid_after: number;
  is_admin: boolean;
  password_hash: string | null;
}

interface MemCred {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  device_name: string | null;
  transports: string | null;
}

interface MemNonce {
  nonce: string;
  api_key: string;
  user_id: string;
  key_id: string;
  expires_at: number;
  created_at: number;
}

function makePkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, codeChallenge };
}

function createPasskeyDesktopTestHarness() {
  const settings = new Map<string, string>();
  const users = new Map<string, MemUser>();
  const challenges = new Map<string, { challenge: string; user_id: string | null; display_name: string; expires_at: number }>();
  const credentials = new Map<string, MemCred>();
  const apiKeys: Array<{ id: string; user_id: string; label: string | null }> = [];
  const nonces = new Map<string, MemNonce>();
  const refreshTokens: Array<{ id: string; user_id: string; token_hash: string }> = [];
  const auditLogs: Array<{ userId: unknown; action: string; outcomeCode: unknown }> = [];

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('from settings where key = $1')) {
        const val = settings.get(String(params[0]));
        return val !== undefined ? ({ value: val } as T) : null;
      }
      if (s.startsWith('delete from passkey_challenges where id = $1')) {
        const id = String(params[0]);
        const now = Number(params[1]);
        const row = challenges.get(id);
        if (!row || row.expires_at <= now) return null;
        challenges.delete(id);
        return { challenge: row.challenge, user_id: row.user_id, display_name: row.display_name } as T;
      }
      if (s.includes('from passkey_credentials where id = $1')) {
        const cred = credentials.get(String(params[0]));
        return (cred ? { ...cred } : null) as T | null;
      }
      if (s.includes('from users where id = $1')) {
        const u = users.get(String(params[0]));
        return (u ? { ...u } : null) as T | null;
      }
      if (s.startsWith('delete from auth_nonces where nonce = $1') && s.includes('key_id = $3 and api_key = $4')) {
        const [nonce, now, keyId, expectedChallenge] = params as [string, number, string, string];
        const row = nonces.get(nonce);
        if (!row || row.expires_at <= now || row.key_id !== keyId || row.api_key !== expectedChallenge) return null;
        nonces.delete(nonce);
        return { user_id: row.user_id } as T;
      }
      if (s.startsWith('delete from auth_nonces where nonce = $1') && s.includes("key_id != 'desktop-passkey'")) {
        const [nonce, now, oauthKeyId] = params as [string, number, string];
        const row = nonces.get(nonce);
        if (!row || row.expires_at <= now || row.key_id === oauthKeyId || row.key_id === DESKTOP_PASSKEY_NONCE_KEY_ID) {
          return null;
        }
        nonces.delete(nonce);
        return { api_key: row.api_key, user_id: row.user_id, key_id: row.key_id } as T;
      }
      if (s.startsWith('select user_id, expires_at from auth_nonces')) {
        const row = nonces.get(String(params[0]));
        return (row ? { user_id: row.user_id, expires_at: row.expires_at } : null) as T | null;
      }
      return null;
    },
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = norm(sql);
      if (s.includes('from passkey_credentials where user_id = $1')) {
        return [...credentials.values()]
          .filter((c) => c.user_id === String(params[0]))
          .map((c) => ({ id: c.id })) as T[];
      }
      return [] as T[];
    },
    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = norm(sql);
      if (s.startsWith('insert into users')) {
        const id = String(params[0]);
        users.set(id, {
          id,
          username: null,
          display_name: null,
          status: 'active',
          sessions_valid_after: 0,
          is_admin: false,
          password_hash: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update users set display_name = $1 where id = $2')) {
        const u = users.get(String(params[1]));
        if (u) u.display_name = String(params[0]);
        return { changes: u ? 1 : 0 };
      }
      if (s.startsWith('update users set status = $1')) {
        const u = users.get(String(params[1]));
        if (u) u.status = String(params[0]);
        return { changes: u ? 1 : 0 };
      }
      if (s.startsWith('update users set username = $1, password_hash = $2')) {
        const u = users.get(String(params[2]));
        if (u) {
          u.username = String(params[0]);
          u.password_hash = String(params[1]);
        }
        return { changes: u ? 1 : 0 };
      }
      if (s.startsWith('insert into passkey_challenges')) {
        challenges.set(String(params[0]), {
          challenge: String(params[1]),
          user_id: (params[2] as string | null) ?? null,
          display_name: String(params[3] ?? ''),
          expires_at: Number(params[4]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into passkey_credentials')) {
        const id = String(params[0]);
        credentials.set(id, {
          id,
          user_id: String(params[1]),
          public_key: String(params[2]),
          counter: Number(params[3]),
          device_name: (params[4] as string | null) ?? null,
          transports: (params[5] as string | null) ?? null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update passkey_credentials set counter = $1')) {
        const [newCounter, , credId, prevCounter] = params as [number, number, string, number];
        const cred = credentials.get(credId);
        if (!cred || cred.counter !== prevCounter) return { changes: 0 };
        cred.counter = newCounter;
        return { changes: 1 };
      }
      if (s.startsWith('insert into api_keys')) {
        apiKeys.push({
          id: String(params[0]),
          user_id: String(params[1]),
          label: (params[3] as string | null) ?? null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into auth_nonces')) {
        nonces.set(String(params[0]), {
          nonce: String(params[0]),
          api_key: String(params[1]),
          user_id: String(params[2]),
          key_id: String(params[3]),
          expires_at: Number(params[4]),
          created_at: Number(params[5]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into refresh_tokens')) {
        refreshTokens.push({
          id: String(params[0]),
          user_id: String(params[1]),
          token_hash: String(params[2]),
        });
        return { changes: 1 };
      }
      if (s.startsWith('insert into audit_logs')) {
        auditLogs.push({
          userId: params[1],
          action: String(params[3] ?? ''),
          outcomeCode: params[5],
        });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  const env = {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: 'https://app.im.codes',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'production',
  } as Env;

  return {
    app: buildApp(env),
    env,
    db,
    settings,
    users,
    challenges,
    credentials,
    apiKeys,
    nonces,
    refreshTokens,
    auditLogs,
  };
}

describe('desktop loopback passkey flow', () => {
  it('validates strict literal 127.0.0.1 callbacks on login/register routes only, keeping validateNativeCallbackUrl strictly imcodes://', async () => {
    // validateNativeCallbackUrl remains imcodes://-only
    expect(validateNativeCallbackUrl('imcodes://auth?source=ios')).toBe('imcodes://auth?source=ios');
    expect(validateNativeCallbackUrl('http://127.0.0.1:49152/auth/callback')).toBeNull();

    // validatePasskeyCallbackUrl accepts both imcodes:// and literal desktop loopback
    expect(validatePasskeyCallbackUrl('imcodes://auth?source=ios')).toEqual({
      kind: 'mobile',
      href: 'imcodes://auth?source=ios',
    });
    expect(validatePasskeyCallbackUrl('http://127.0.0.1:49152/auth/callback')?.kind).toBe('desktop');
    expect(validatePasskeyCallbackUrl('http://127.0.0.1:49152/auth/callback?state=0123456789abcdef')?.kind).toBe('desktop');

    const badCallbacks = [
      'http://evil.com/auth/callback',
      'http://127.0.0.1.evil.com:49152/auth/callback',
      'http://localhost:49152/auth/callback',
      'http://0177.0.0.1:49152/auth/callback',
      'http://127.1:49152/auth/callback',
      'http://2130706433:49152/auth/callback',
      'http://127.0.0.1:49152/a/../auth/callback',
      'http://127.0.0.1:49152/auth/callback/',
      'http://@127.0.0.1:49152/auth/callback',
      'http://user@127.0.0.1:49152/auth/callback',
      'http://127.0.0.1:80/auth/callback',
      'http://127.0.0.1:1024/auth/callback',
      'http://127.0.0.1:49152/other',
      'http://[::1]:49152/auth/callback',
      'javascript:alert(1)',
      'http://127.0.0.1:49152/auth/callback#',
      'http://127.0.0.1:49152/auth/callback#frag',
      'http://127.0.0.1:49152/auth/callback?',
      'http://127.0.0.1:49152/auth/callback?state=0123456789abcdef&state=fedcba9876543210',
      'http://127.0.0.1:49152/auth/callback?state=0123456789abcdef&next=https://evil.com',
      'https://127.0.0.1:49152/auth/callback',
    ];
    for (const bad of badCallbacks) {
      expect(validatePasskeyCallbackUrl(bad), bad).toBeNull();
    }

    const { app } = createPasskeyDesktopTestHarness();
    const { codeChallenge } = makePkcePair();
    for (const bad of badCallbacks) {
      const nativeRes = await app.request(
        `/api/auth/passkey/native?callback=${encodeURIComponent(bad)}&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      );
      expect(nativeRes.status, bad).toBe(400);
      for (const completePath of ['/api/auth/passkey/login/complete', '/api/auth/passkey/register/complete']) {
        const completeRes = await app.request(
          `${completePath}?native=1&native_callback=${encodeURIComponent(bad)}&code_challenge=${codeChallenge}&code_challenge_method=S256`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          },
        );
        expect(completeRes.status, `${completePath} ${bad}`).toBe(400);
      }
    }
  });

  it('rejects desktop loopback callbacks on /password/setup BEFORE modifying password or issuing mobile API keys', async () => {
    const h = createPasskeyDesktopTestHarness();
    h.users.set('u-setup', {
      id: 'u-setup',
      username: null,
      display_name: 'Setup User',
      status: 'active',
      sessions_valid_after: 0,
      is_admin: false,
      password_hash: null,
    });
    const jwt = signJwt({ sub: 'u-setup', iat: Math.floor(Date.now() / 1000) }, h.env.JWT_SIGNING_KEY, 3600);
    const res = await h.app.request(
      `/api/auth/passkey/password/setup?native_callback=${encodeURIComponent('http://127.0.0.1:49152/auth/callback')}`,
      {
        method: 'POST',
        headers: {
          Host: 'app.im.codes',
          Cookie: `rcc_session=${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'newalice',
          newPassword: 'Password123!',
          challengeId: 'ch-1',
          response: { id: 'cred-1' },
        }),
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_callback' });
    expect(h.users.get('u-setup')?.password_hash).toBeNull();
    expect(h.users.get('u-setup')?.username).toBeNull();
    expect(h.apiKeys).toHaveLength(0);
  });

  it('serves desktop-specific CSP form-action + PKCE params + cookie-omitted new-account registration script on /api/auth/passkey/native', async () => {
    const { app } = createPasskeyDesktopTestHarness();
    const { codeChallenge } = makePkcePair();
    const cb = 'http://127.0.0.1:52123/auth/callback?state=0123456789abcdef0123456789abcdef';

    // Desktop callback missing code_challenge fails closed
    const missingChallenge = await app.request(
      `/api/auth/passkey/native?callback=${encodeURIComponent(cb)}&action=login&desktop=1`,
      { headers: { Host: 'app.im.codes' } },
    );
    expect(missingChallenge.status).toBe(400);

    const res = await app.request(
      `/api/auth/passkey/native?callback=${encodeURIComponent(cb)}&action=register&desktop=1&code_challenge=${codeChallenge}&code_challenge_method=S256&displayName=${encodeURIComponent('Alice Desktop')}&deviceName=${encodeURIComponent('Studio Mac')}`,
      { headers: { Host: 'app.im.codes' } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("form-action 'self' http://127.0.0.1:52123");
    const html = await res.text();
    expect(html).not.toContain('iPhone 设置');
    expect(html).not.toContain('iPhone Settings');
    expect(html).toContain('Windows Hello');
    expect(html).toContain('"Alice Desktop"');
    expect(html).toContain('"Studio Mac"');
    expect(html).toContain(`credentials:(IS_DESKTOP&&ACTION==='register')?'omit':'include'`);
    expect(html).toContain('newAccount:true');
    expect(html).toContain(codeChallenge);

    // Mobile callback retains strict form-action 'self' even if ?desktop=1 is spoofed
    const mobRes = await app.request(
      `/api/auth/passkey/native?callback=${encodeURIComponent('imcodes://auth')}&action=login&desktop=1`,
      { headers: { Host: 'app.im.codes' } },
    );
    expect(mobRes.status).toBe(200);
    expect(mobRes.headers.get('content-security-policy')).toContain("form-action 'self';");
  });

  it('creates a brand-new account for desktop action=register even when system browser carries an active session cookie', async () => {
    const h = createPasskeyDesktopTestHarness();
    h.users.set('u-browser-existing', {
      id: 'u-browser-existing',
      username: 'existing_web_user',
      display_name: 'Existing Web User',
      status: 'active',
      sessions_valid_after: 0,
      is_admin: false,
      password_hash: 'hash',
    });
    h.credentials.set('cred-existing-user', {
      id: 'cred-existing-user',
      user_id: 'u-browser-existing',
      public_key: Buffer.from([9, 9]).toString('base64'),
      counter: 1,
      device_name: 'Old Browser',
      transports: null,
    });
    const existingJwt = signJwt({ sub: 'u-browser-existing', iat: Math.floor(Date.now() / 1000) }, h.env.JWT_SIGNING_KEY, 3600);

    const beginRes = await h.app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: {
        Host: 'app.im.codes',
        Cookie: `rcc_session=${existingJwt}; rcc_csrf=csrf-123`,
        'X-CSRF-Token': 'csrf-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Fresh Desktop Account', newAccount: true }),
    });
    expect(beginRes.status).toBe(200);
    const { challengeId } = await beginRes.json() as { challengeId: string };
    expect(h.challenges.get(challengeId)?.user_id).toBeNull();

    verifyRegistrationResponseMock.mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred-fresh-desktop',
          publicKey: new Uint8Array([4, 5, 6]),
          counter: 0,
        },
      },
    });
    const { verifier, codeChallenge } = makePkcePair();
    const cb = 'http://127.0.0.1:54111/auth/callback?state=regstate0123456789abcdef';
    const completeRes = await h.app.request(
      `/api/auth/passkey/register/complete?native=1&native_callback=${encodeURIComponent(cb)}&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      {
        method: 'POST',
        headers: {
          Host: 'app.im.codes',
          Cookie: `rcc_session=${existingJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ challengeId, response: { id: 'cred-fresh-desktop' }, deviceName: 'Desktop Mac' }),
      },
    );
    expect(completeRes.status).toBe(302);
    const loc = new URL(completeRes.headers.get('location')!);
    const newUserId = loc.searchParams.get('userId')!;
    const rawNonce = loc.searchParams.get('nonce')!;
    expect(newUserId).toBeTruthy();
    expect(newUserId).not.toBe('u-browser-existing');
    expect(h.credentials.get('cred-fresh-desktop')?.user_id).toBe(newUserId);
    // Existing user credentials stayed untouched
    expect([...h.credentials.values()].filter((c) => c.user_id === 'u-browser-existing')).toHaveLength(1);

    const exRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(rawNonce, verifier) }),
    });
    expect(exRes.status).toBe(200);
    expect(await exRes.json()).toEqual({ ok: true, userId: newUserId });
  });

  it('requires PKCE proof of possession on desktop exchange (missing/wrong verifier cannot consume nonce), blocks token-exchange cross-use, and succeeds once with right verifier', async () => {
    const h = createPasskeyDesktopTestHarness();
    h.users.set('u-desktop', {
      id: 'u-desktop',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      sessions_valid_after: 0,
      is_admin: false,
      password_hash: null,
    });
    h.credentials.set('cred-desktop-1', {
      id: 'cred-desktop-1',
      user_id: 'u-desktop',
      public_key: Buffer.from([1, 2, 3]).toString('base64'),
      counter: 1,
      device_name: 'Mac',
      transports: null,
    });
    verifyAuthenticationResponseMock.mockResolvedValueOnce({
      verified: true,
      authenticationInfo: { newCounter: 2 },
    });

    const beginRes = await h.app.request('/api/auth/passkey/login/begin', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: '{}',
    });
    const { challengeId } = await beginRes.json() as { challengeId: string };

    const { verifier, codeChallenge } = makePkcePair();
    const state = 'abcdef0123456789abcdef0123456789';
    const cb = `http://127.0.0.1:53001/auth/callback?state=${state}`;
    const completeRes = await h.app.request(
      `/api/auth/passkey/login/complete?native=1&native_callback=${encodeURIComponent(cb)}&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      {
        method: 'POST',
        headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, response: { id: 'cred-desktop-1' } }),
      },
    );
    expect(completeRes.status).toBe(302);
    const location = new URL(completeRes.headers.get('location')!);
    expect(location.origin).toBe('http://127.0.0.1:53001');
    expect(location.pathname).toBe('/auth/callback');
    expect(location.searchParams.get('state')).toBe(state);
    expect(location.searchParams.get('userId')).toBe('u-desktop');
    const rawNonce = location.searchParams.get('nonce')!;
    expect(rawNonce).toMatch(/^[a-f0-9]{64}$/);
    expect(h.apiKeys).toHaveLength(0);

    // 1. Desktop nonce cannot be abused via /api/auth/token-exchange
    const wrongEndpointRes = await h.app.request('/api/auth/token-exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: rawNonce }),
    });
    expect(wrongEndpointRes.status).toBe(400);

    // 2. Missing verifier (rawNonce alone) fails with 401 and does NOT consume the nonce
    const missingProofRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: rawNonce }),
    });
    expect(missingProofRes.status).toBe(401);
    expect(h.nonces.has(rawNonce)).toBe(true);

    // 3. Wrong verifier fails with 401 and does NOT consume the nonce
    const { verifier: wrongVerifier } = makePkcePair();
    const wrongProofRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(rawNonce, wrongVerifier) }),
    });
    expect(wrongProofRes.status).toBe(401);
    expect(h.nonces.has(rawNonce)).toBe(true);

    // 4. Right verifier succeeds once, sets all cookies, and consumes nonce
    const exchangeRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(rawNonce, verifier) }),
    });
    expect(exchangeRes.status).toBe(200);
    expect(await exchangeRes.json()).toEqual({ ok: true, userId: 'u-desktop' });
    expect(exchangeRes.headers.get('cache-control')).toContain('no-store');
    const setCookies = exchangeRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith('rcc_session='))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('rcc_refresh='))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('rcc_csrf='))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('rcc_accounts='))).toBe(true);
    expect(h.refreshTokens).toHaveLength(1);
    expect(h.nonces.has(rawNonce)).toBe(false);

    // 5. Replay of consumed nonce+verifier fails with 401
    const replayRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(rawNonce, verifier) }),
    });
    expect(replayRes.status).toBe(401);
  });

  it('rejects expired/wrong-kind nonces and disabled users at /api/auth/passkey/desktop/exchange without setting cookies, while preserving mobile imcodes://', async () => {
    const h = createPasskeyDesktopTestHarness();
    h.users.set('u-1', {
      id: 'u-1',
      username: 'alice',
      display_name: 'Alice',
      status: 'active',
      sessions_valid_after: 0,
      is_admin: false,
      password_hash: null,
    });

    const { verifier, codeChallenge } = makePkcePair();
    const expNonce = 'b'.repeat(64);
    h.nonces.set(expNonce, {
      nonce: expNonce,
      api_key: codeChallenge,
      user_id: 'u-1',
      key_id: DESKTOP_PASSKEY_NONCE_KEY_ID,
      expires_at: Date.now() - 1000,
      created_at: Date.now() - 70_000,
    });
    const expRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(expNonce, verifier) }),
    });
    expect(expRes.status).toBe(401);

    // Mobile API-key nonce cannot be exchanged via desktop endpoint
    const mobNonce = 'c'.repeat(64);
    h.nonces.set(mobNonce, {
      nonce: mobNonce,
      api_key: 'deck_secret',
      user_id: 'u-1',
      key_id: 'key-123',
      expires_at: Date.now() + 60_000,
      created_at: Date.now(),
    });
    const wrongKindRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(mobNonce, verifier) }),
    });
    expect(wrongKindRes.status).toBe(401);
    expect(wrongKindRes.headers.getSetCookie()).toEqual([]);

    // User disabled after nonce issued -> 403 and zero cookies
    h.users.get('u-1')!.status = 'disabled';
    const disabledNonce = 'd'.repeat(64);
    h.nonces.set(disabledNonce, {
      nonce: disabledNonce,
      api_key: codeChallenge,
      user_id: 'u-1',
      key_id: DESKTOP_PASSKEY_NONCE_KEY_ID,
      expires_at: Date.now() + 60_000,
      created_at: Date.now(),
    });
    const disabledRes = await h.app.request('/api/auth/passkey/desktop/exchange', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: encodeDesktopPasskeyExchangeToken(disabledNonce, verifier) }),
    });
    expect(disabledRes.status).toBe(403);
    expect(disabledRes.headers.getSetCookie()).toEqual([]);

    // Mobile imcodes:// still works unchanged and mints mobile-app apiKey
    verifyRegistrationResponseMock.mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'new-mobile-cred',
          publicKey: new Uint8Array([7, 8, 9]),
          counter: 0,
        },
      },
    });
    const mobBegin = await h.app.request('/api/auth/passkey/register/begin', {
      method: 'POST',
      headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Mob User' }),
    });
    const { challengeId: mobCh } = await mobBegin.json() as { challengeId: string };
    const mobComplete = await h.app.request(
      `/api/auth/passkey/register/complete?native=1&native_callback=${encodeURIComponent('imcodes://auth')}`,
      {
        method: 'POST',
        headers: { Host: 'app.im.codes', 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: mobCh, response: { id: 'new-mobile-cred' } }),
      },
    );
    expect(mobComplete.status).toBe(200);
    expect(h.apiKeys).toHaveLength(1);
    expect(h.apiKeys[0]?.label).toBe('mobile-app');
  });
});
