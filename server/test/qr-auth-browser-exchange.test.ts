import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { COOKIE_ACCOUNTS, COOKIE_CSRF, COOKIE_SESSION } from '../../shared/cookie-names.js';
import { QR_AUTH_MODE, QR_AUTH_STATUS } from '../../shared/anonymous-qr-auth.js';
import { qrAuthRoutes } from '../src/routes/qr-auth.js';
import { csrfMiddleware } from '../src/security/csrf.js';
import { sha256Hex } from '../src/security/crypto.js';

interface MemQrSession {
  id: string;
  secret_hash: string;
  poll_secret_hash: string;
  mode: string;
  target_server_id: string | null;
  expected_claim_state: string | null;
  status: string;
  claimed_by_user_id: string | null;
  claimed_team_id: string | null;
  device_label: string | null;
  login_exchange_hash: string | null;
  expires_at: number;
  confirmed_at: number | null;
  consumed_at: number | null;
  exchanged_at: number | null;
}

function createHarness() {
  const qrSessions = new Map<string, MemQrSession>();
  const apiKeys: Array<{ id: string; userId: string; label: string }> = [];
  const refreshTokens: Array<{ id: string; userId: string }> = [];
  const users = new Map([
    ['u_qr_1', { id: 'u_qr_1', status: 'active', sessions_valid_after: 0 }],
  ]);

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.includes('from qr_auth_sessions where id = $1')) {
        const row = qrSessions.get(String(params[0]));
        return row ? ({ ...row } as T) : null;
      }
      if (s.includes('select status, sessions_valid_after from users where id = $1') || s.includes('select status from users where id = $1')) {
        const u = users.get(String(params[0]));
        return u ? ({ status: u.status, sessions_valid_after: u.sessions_valid_after } as T) : null;
      }
      return null;
    },
    query: async <T = unknown>() => [] as T[],
    execute: async (sql: string, params: unknown[] = []) => {
      const s = norm(sql);
      if (s.startsWith('insert into qr_auth_sessions')) {
        const [
          id,
          secret_hash,
          poll_secret_hash,
          mode,
          target_server_id,
          expected_claim_state,
          status,
          expires_at,
        ] = params;
        qrSessions.set(String(id), {
          id: String(id),
          secret_hash: String(secret_hash),
          poll_secret_hash: String(poll_secret_hash),
          mode: String(mode),
          target_server_id: (target_server_id as string | null) ?? null,
          expected_claim_state: (expected_claim_state as string | null) ?? null,
          status: String(status),
          claimed_by_user_id: null,
          claimed_team_id: null,
          device_label: null,
          login_exchange_hash: null,
          expires_at: Number(expires_at),
          confirmed_at: null,
          consumed_at: null,
          exchanged_at: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update qr_auth_sessions set exchanged_at = $2, login_exchange_hash = null')) {
        const id = String(params[0]);
        const exchangedAt = Number(params[1]);
        const expectedHash = String(params[2]);
        const row = qrSessions.get(id);
        if (!row || row.exchanged_at != null || row.login_exchange_hash !== expectedHash) {
          return { changes: 0 };
        }
        row.exchanged_at = exchangedAt;
        row.login_exchange_hash = null;
        return { changes: 1 };
      }
      if (s.startsWith('insert into api_keys')) {
        apiKeys.push({ id: String(params[0]), userId: String(params[1]), label: String(params[3]) });
        return { changes: 1 };
      }
      if (s.startsWith('insert into refresh_tokens')) {
        refreshTokens.push({ id: String(params[0]), userId: String(params[1]) });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  const env = {
    DB: db,
    JWT_SIGNING_KEY: 'qr-exchange-test-jwt-signing-secret-key-32bytes',
    BOT_ENCRYPTION_KEY: 'qr-exchange-test-bot-secret-key-32bytes',
    NODE_ENV: 'production',
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: 'https://app.im.codes',
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env; Variables: { clientIp: string; userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.env = env;
    c.set('clientIp', '203.0.113.10');
    await next();
  });
  app.use('/api/*', csrfMiddleware());
  app.route('/api/qr-auth', qrAuthRoutes);

  function seedConsumedSession(): { sessionId: string; pollSecret: string; loginExchangeCode: string } {
    const sessionId = randomBytes(16).toString('hex');
    const qrSecret = randomBytes(24).toString('base64url');
    const pollSecret = randomBytes(24).toString('base64url');
    const loginExchangeCode = randomBytes(32).toString('base64url');
    const now = Date.now();
    qrSessions.set(sessionId, {
      id: sessionId,
      secret_hash: sha256Hex(qrSecret),
      poll_secret_hash: createHash('sha256').update(pollSecret).digest('hex'),
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      target_server_id: null,
      expected_claim_state: null,
      status: QR_AUTH_STATUS.CONSUMED,
      claimed_by_user_id: 'u_qr_1',
      claimed_team_id: null,
      device_label: null,
      login_exchange_hash: sha256Hex(loginExchangeCode),
      expires_at: now + 300_000,
      confirmed_at: now - 1000,
      consumed_at: now - 500,
      exchanged_at: null,
    });
    return { sessionId, pollSecret, loginExchangeCode };
  }

  return { app, apiKeys, refreshTokens, seedConsumedSession };
}

describe('POST /api/qr-auth/exchange browserSession vs native apiKey', () => {
  it('issues browser session cookies without minting an api_key when browserSession=true', async () => {
    const { app, apiKeys, refreshTokens, seedConsumedSession } = createHarness();
    const { sessionId, pollSecret, loginExchangeCode } = seedConsumedSession();

    const res = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${COOKIE_SESSION}=stale-cookie-without-csrf`,
        origin: 'https://app.im.codes',
      },
      body: JSON.stringify({
        sessionId,
        pollSecret,
        loginExchangeCode,
        browserSession: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json() as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      userId: 'u_qr_1',
      serverId: null,
      nodeId: null,
    });
    expect(body.apiKey).toBeUndefined();
    expect(apiKeys).toHaveLength(0);
    expect(refreshTokens).toHaveLength(1);

    const setCookies = res.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith(`${COOKIE_SESSION}=`))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('rcc_refresh='))).toBe(true);
    expect(setCookies.some((c) => c.startsWith(`${COOKIE_CSRF}=`))).toBe(true);
    expect(setCookies.some((c) => c.startsWith(`${COOKIE_ACCOUNTS}=`))).toBe(true);

    // Replay must fail 409
    const replay = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        pollSecret,
        loginExchangeCode,
        browserSession: true,
      }),
    });
    expect(replay.status).toBe(409);
  });

  it('preserves native apiKey payload without browser cookies when browserSession is omitted', async () => {
    const { app, apiKeys, refreshTokens, seedConsumedSession } = createHarness();
    const { sessionId, pollSecret, loginExchangeCode } = seedConsumedSession();

    const res = await app.request('/api/qr-auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        pollSecret,
        loginExchangeCode,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; apiKey: string; keyId: string; userId: string };
    expect(body.ok).toBe(true);
    expect(body.userId).toBe('u_qr_1');
    expect(body.apiKey.startsWith('deck_')).toBe(true);
    expect(typeof body.keyId).toBe('string');
    expect(apiKeys).toHaveLength(1);
    expect(refreshTokens).toHaveLength(0);
    expect(res.headers.getSetCookie()).toHaveLength(0);
  });
});
