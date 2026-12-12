import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { CONTROLLED_NODE_INSTALL_PAYLOAD_PATH } from '../../shared/controlled-node-install.js';
import type { Env } from '../src/env.js';
import { csrfMiddleware } from '../src/security/csrf.js';

const env = {
  NODE_ENV: 'production',
  SERVER_URL: 'https://im.codes',
  ALLOWED_ORIGINS: 'https://im.codes',
} as Env;

function buildCsrfTestApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use('/api/*', csrfMiddleware());
  app.post('/api/enroll/v2/download', (c) => c.json({ reached: 'download' }));
  app.post(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, (c) => c.json({ reached: 'install-payload' }));
  app.post('/api/qr-auth/create', (c) => c.json({ reached: 'qr-create' }));
  app.post('/api/qr-auth/poll', (c) => c.json({ reached: 'qr-poll' }));
  app.post('/api/qr-auth/exchange', (c) => c.json({ reached: 'qr-exchange' }));
  app.post('/api/qr-auth/confirm', (c) => c.json({ reached: 'qr-confirm' }));
  app.post('/api/preferences/test', (c) => c.json({ reached: 'preferences' }));
  return app;
}

describe('CSRF capability endpoint exemptions', () => {
  it('allows the form-based controlled-node download despite an isolated null origin', async () => {
    const response = await buildCsrfTestApp().request('/api/enroll/v2/download', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_SESSION}=browser-session-cookie`,
        origin: 'null',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'ticket=short-lived-capability',
    }, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reached: 'download' });
  });

  it('continues to reject an invalid origin on cookie-authenticated writes', async () => {
    const response = await buildCsrfTestApp().request('/api/preferences/test', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_SESSION}=browser-session-cookie`,
        origin: 'null',
      },
    }, env);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'csrf_rejected', reason: 'invalid_origin' });
  });

  it('allows the CLI install-payload exchange without cookies or CSRF header', async () => {
    const response = await buildCsrfTestApp().request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: {
        origin: 'null',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'ticket=short-lived-capability',
    }, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reached: 'install-payload' });
  });

  it('exempts challenge-secret /api/qr-auth/{create,poll,exchange} while keeping /api/qr-auth/confirm CSRF-protected', async () => {
    const app = buildCsrfTestApp();
    for (const [path, reached] of [
      ['/api/qr-auth/create', 'qr-create'],
      ['/api/qr-auth/poll', 'qr-poll'],
      ['/api/qr-auth/exchange', 'qr-exchange'],
    ] as const) {
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          cookie: `${COOKIE_SESSION}=stale-browser-session-cookie`,
          origin: 'https://im.codes',
        },
      }, env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached });
    }

    const confirmMissingCsrf = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_SESSION}=browser-session-cookie; rcc_csrf=expected-csrf`,
        origin: 'https://im.codes',
      },
    }, env);
    expect(confirmMissingCsrf.status).toBe(403);
    expect(await confirmMissingCsrf.json()).toEqual({ error: 'csrf_rejected', reason: 'token_mismatch' });

    const confirmBadOrigin = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_SESSION}=browser-session-cookie; rcc_csrf=expected-csrf`,
        origin: 'https://evil.example',
        'x-csrf-token': 'expected-csrf',
      },
    }, env);
    expect(confirmBadOrigin.status).toBe(403);
    expect(await confirmBadOrigin.json()).toEqual({ error: 'csrf_rejected', reason: 'invalid_origin' });

    const confirmValid = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_SESSION}=browser-session-cookie; rcc_csrf=expected-csrf`,
        origin: 'https://im.codes',
        'x-csrf-token': 'expected-csrf',
      },
    }, env);
    expect(confirmValid.status).toBe(200);
    expect(await confirmValid.json()).toEqual({ reached: 'qr-confirm' });
  });
});
