import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { applyPlaywrightBrowsersOverride } from '../util/playwright-browsers-env.js';
import { passkeyRoutes } from '../../server/src/routes/passkey-auth.js';
import type { Database } from '../../server/src/db/client.js';
import type { Env } from '../../server/src/env.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const requireWeb = createRequire(path.join(ROOT, 'web/package.json'));

function createCspBrowserTestServer() {
  const users = new Map<string, { id: string; display_name: string | null; status: string; sessions_valid_after: number }>();
  const credentials = new Map<string, { id: string; user_id: string; public_key: string; counter: number; transports: string | null }>();
  const challenges = new Map<string, { challenge: string; user_id: string | null; display_name: string; expires_at: number }>();
  const nonces = new Map<string, { nonce: string; api_key: string; user_id: string; key_id: string; expires_at: number }>();

  const norm = (sql: string) => sql.toLowerCase().replace(/\s+/g, ' ').trim();
  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = norm(sql);
      if (s.startsWith('delete from passkey_challenges where id = $1')) {
        const row = challenges.get(String(params[0]));
        if (!row || row.expires_at <= Number(params[1])) return null;
        challenges.delete(String(params[0]));
        return { challenge: row.challenge, user_id: row.user_id, display_name: row.display_name } as T;
      }
      if (s.includes('from passkey_credentials where id = $1')) {
        return (credentials.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('from users where id = $1')) {
        return (users.get(String(params[0])) ?? null) as T | null;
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
        users.set(String(params[0]), { id: String(params[0]), display_name: null, status: 'active', sessions_valid_after: 0 });
        return { changes: 1 };
      }
      if (s.startsWith('update users set display_name = $1 where id = $2')) {
        const u = users.get(String(params[1]));
        if (u) u.display_name = String(params[0]);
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
        credentials.set(String(params[0]), {
          id: String(params[0]),
          user_id: String(params[1]),
          public_key: String(params[2]),
          counter: Number(params[3]),
          transports: null,
        });
        return { changes: 1 };
      }
      if (s.startsWith('update passkey_credentials set counter = $1')) {
        const cred = credentials.get(String(params[2]));
        if (!cred || cred.counter !== Number(params[3])) return { changes: 0 };
        cred.counter = Number(params[0]);
        return { changes: 1 };
      }
      if (s.startsWith('insert into auth_nonces')) {
        nonces.set(String(params[0]), {
          nonce: String(params[0]),
          api_key: String(params[1]),
          user_id: String(params[2]),
          key_id: String(params[3]),
          expires_at: Number(params[4]),
        });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  let authPort = 0;
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: `http://localhost:${authPort}`,
      ALLOWED_ORIGINS: `http://localhost:${authPort}`,
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: String(authPort),
      NODE_ENV: 'development',
    } as Env;
    c.set('resolvedHost' as never, `localhost:${authPort}` as never);
    await next();
  });
  app.route('/api/auth/passkey', passkeyRoutes);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://localhost:${authPort}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
    }
    const webReq = new Request(reqUrl.toString(), {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
    });
    const webRes = await app.fetch(webReq, {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: `http://localhost:${authPort}`,
      ALLOWED_ORIGINS: `http://localhost:${authPort}`,
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: String(authPort),
      NODE_ENV: 'development',
    } as Env);
    const outHeaders: Record<string, string | string[]> = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(webRes.status, outHeaders);
    res.end(Buffer.from(await webRes.arrayBuffer()));
  });

  return {
    server,
    nonces,
    start: () => new Promise<number>((resolvePort) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        authPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolvePort(authPort);
      });
    }),
  };
}

describe('Desktop Passkey /api/auth/passkey/native real Chromium CSP form-action redirect', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => {
        s.closeAllConnections?.();
        s.close(() => r());
      });
    }
  });

  it('completes real WebAuthn register and login form submissions across 302 loopback redirect under real Chromium CSP', { timeout: 30000 }, async (ctx) => {
    const restorePlaywrightBrowsersEnv = applyPlaywrightBrowsersOverride();
    let browser: import('playwright').Browser | null = null;
    try {
      const { chromium } = requireWeb('playwright') as typeof import('playwright');
      try {
        // Launches Chromium or chromium-headless-shell automatically from PLAYWRIGHT_BROWSERS_PATH
        browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!process.env.CI && /executable doesn't exist|failed to launch/i.test(msg)) {
          ctx.skip();
          return;
        }
        throw err;
      }

      const authSrv = createCspBrowserTestServer();
      servers.push(authSrv.server);
      const authPort = await authSrv.start();

      const callbackHits: string[] = [];
      const loopbackSrv = http.createServer((req, res) => {
        if ((req.url ?? '').startsWith('/auth/callback')) {
          callbackHits.push(req.url ?? '');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body>loopback-ok</body></html>');
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
      servers.push(loopbackSrv);
      const loopbackPort = await new Promise<number>((resolvePort) => {
        loopbackSrv.listen(0, '127.0.0.1', () => {
          const addr = loopbackSrv.address();
          resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const context = await browser.newContext();
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      });

      const cspViolations: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error' && msg.text().toLowerCase().includes('content security policy')) {
          cspViolations.push(msg.text());
        }
      });

      for (const action of ['register', 'login'] as const) {
        const verifier = randomBytes(32).toString('base64url');
        const codeChallenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
        const state = `${action}_state_0123456789abcdef`;
        const cb = `http://127.0.0.1:${loopbackPort}/auth/callback?state=${state}`;
        const url = `http://localhost:${authPort}/api/auth/passkey/native?callback=${encodeURIComponent(cb)}&action=${action}&desktop=1&code_challenge=${codeChallenge}&code_challenge_method=S256&displayName=${encodeURIComponent('Real Browser User')}`;

        await page.goto(url);
        await page.waitForURL((u) => u.hostname === '127.0.0.1' && u.port === String(loopbackPort) && u.pathname === '/auth/callback', {
          timeout: 10000,
        });
        expect(await page.textContent('body')).toContain('loopback-ok');
      }

      expect(cspViolations).toEqual([]);
      expect(callbackHits).toHaveLength(2);
      const regParams = new URLSearchParams(callbackHits[0]!.split('?')[1]);
      expect(regParams.get('state')).toBe('register_state_0123456789abcdef');
      expect(regParams.get('nonce')).toMatch(/^[a-f0-9]{64}$/);
      expect(regParams.get('error')).toBeNull();

      const loginParams = new URLSearchParams(callbackHits[1]!.split('?')[1]);
      expect(loginParams.get('state')).toBe('login_state_0123456789abcdef');
      expect(loginParams.get('nonce')).toMatch(/^[a-f0-9]{64}$/);
      expect(loginParams.get('userId')).toBe(regParams.get('userId'));
      expect(loginParams.get('error')).toBeNull();
      expect(authSrv.nonces.size).toBe(2);
      await context.close();
    } finally {
      await browser?.close();
      restorePlaywrightBrowsersEnv();
    }
  });
});
