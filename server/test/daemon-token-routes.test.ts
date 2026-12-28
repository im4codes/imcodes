import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { requireAuth, resolveBearerAuth } from '../src/security/authorization.js';
import { authenticateDaemonServer } from '../src/security/daemon-auth.js';
import { signJwt } from '../src/security/crypto.js';
import { DAEMON_TOKEN_ROUTES, DAEMON_TOKEN_ROUTE_NOT_ALLOWED, daemonApiUrl, matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE, NODE_ROLE_REFUSAL } from '../../shared/remote-exec.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { PUSH_PLATFORM_IOS } from '../../shared/push-notifications.js';
import { R2_RELAY_API } from '../../shared/r2-relay.js';

import { environment as rawEnvironment, token, key, signingKey, headers } from './helpers/daemon-token-env.js';
function environment(role: string | null = null, revoked: number | null = null) {
  const env = rawEnvironment(role, revoked);
  vi.spyOn(env.DB, 'execute');
  return env;
}
const concretize = (path: string) => path.replace(/:[^/]+/g, 'srv-1');
afterEach(() => vi.restoreAllMocks());

describe('daemon credentials are admitted only on explicitly called routes', () => {
  const blocked: [string, string, unknown?][] = [
    ['GET', '/api/server/srv-1/shares'], ['POST', '/api/team', { name: 'x' }], ['GET', '/api/bot'],
    ['POST', '/api/push/register', { token: 'fixture-push-device', platform: PUSH_PLATFORM_IOS }],
    ['GET', '/api/auth/user/me'], ['GET', '/api/auth/user/me/keys'],
    ['POST', '/api/auth/user/me/keys', {}], ['PATCH', '/api/auth/user/me', { display_name: 'x' }],
    ['POST', '/api/server/srv-1/shared-context/owner-private', { records: [] }],
    ['POST', '/api/server/srv-1/shared-context/owner-private/search', { query: '' }],
    ['GET', '/api/session-identities/all?serverId=srv-1'],
    ['POST', '/api/machines/srv-1/revoke'],
    ['POST', '/api/enroll/v2/ticket', {}],
    ['GET', '/api/admin/users'], ['POST', '/api/bind/direct', { serverName: 'fixture' }],
    ['GET', '/api/unknown-new-account-route'], ['POST', '/api/aliases/admin', {}],
  ];
  it.each(blocked)('%s %s refuses before route effects', async (method, path, body) => {
    const env = environment();
    const response = await buildApp(env).request(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden', reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
    expect(env.DB.execute).not.toHaveBeenCalled();
  });

  it('HEAD and credential-bearing OPTIONS cannot bypass admission; bare preflight is unchanged', async () => {
    const app = buildApp(environment());
    for (const method of ['HEAD', 'OPTIONS']) {
      const response = await app.request('/api/bot', { method, headers });
      expect(response.status).toBe(403);
      if (method === 'OPTIONS') expect(await response.json()).toMatchObject({ reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
    }
    expect((await app.request('/api/bot', { method: 'OPTIONS' })).status).toBe(204);
  });

  it.each(DAEMON_TOKEN_ROUTES)('$method $path passes real credential middleware', async (route) => {
    const app = new Hono<{ Bindings: Env }>();
    app.on(route.method === 'HEAD' ? ['GET', 'HEAD'] : route.method, route.path, requireAuth(), c => c.json({ ok: true }));
    const response = await app.request(concretize(route.path), { method: route.method, headers }, environment());
    expect(response.status).toBe(200);
  });

  it('the lower-level bearer resolver refuses, not only requireAuth', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.get('/api/account', async c => c.json(await resolveBearerAuth(c)));
    expect((await app.request('/api/account', { headers }, environment())).status).toBe(403);
  });

  it('legacy headerless daemon auth also fails closed on a newly added route', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.post('/api/accidental-account-grant', async c => c.json(await authenticateDaemonServer(c, null)));
    expect((await app.request('/api/accidental-account-grant', { method: 'POST', headers: { Authorization: headers.Authorization } }, environment())).status).toBe(403);
  });

  it('logs a count, route template and verified server id without secrets or queries', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildApp(environment()).request('/api/bot?secret=private-query', { headers });
    const logs = spy.mock.calls.flat().join(' ');
    expect(logs).toContain('"serverId":"srv-1"');
    expect(logs).toContain('"deniedCount":');
    expect(logs).toContain('"route":');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain('private-query');
  });

  it('controlled and revoked credentials retain their narrower refusal', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.get('/api/aliases', requireAuth(), c => c.json({ ok: true }));
    const controlled = await app.request('/api/aliases', { headers }, environment(NODE_ROLE.CONTROLLED));
    expect(controlled.status).toBe(403);
    expect(await controlled.json()).toMatchObject({ reason: NODE_ROLE_REFUSAL.CONTROLLED_NODE });
    expect((await app.request('/api/aliases', { headers }, environment(NODE_ROLE.FULL, 1))).status).toBe(401);
  });

  it('account cookie/JWT/API-key flows are unaffected, including incidental server headers, and Authorization never falls back to cookie', async () => {
    const app = buildApp(environment());
    const jwt = signJwt({ sub: 'user-1', role: 'owner' }, signingKey, 60);
    for (const userHeaders of [
      { Authorization: `Bearer ${jwt}` }, { Authorization: `Bearer ${key}` },
      { Authorization: `Bearer ${jwt}`, [SERVER_ID_HEADER]: 'srv-1' },
      { Authorization: `Bearer ${key}`, [SERVER_ID_HEADER]: 'srv-1' },
      { Cookie: `${COOKIE_SESSION}=${jwt}` },
      { Cookie: `${COOKIE_SESSION}=${jwt}`, [SERVER_ID_HEADER]: 'srv-1' },
    ]) expect((await app.request('/api/auth/user/me', { headers: userHeaders })).status).toBe(200);
    // Single-credential selection: daemon Authorization + X-Server-Id on an account-only route must refuse with 403 even when a valid session cookie is attached.
    const mixedDaemonCookie = await app.request('/api/auth/user/me', {
      headers: { Cookie: `${COOKIE_SESSION}=${jwt}`, ...headers },
    });
    expect(mixedDaemonCookie.status).toBe(403);
    expect(await mixedDaemonCookie.json()).toEqual({ error: 'forbidden', reason: DAEMON_TOKEN_ROUTE_NOT_ALLOWED });
    expect((await app.request('/api/bot', { headers: { Authorization: 'Bearer invalid', [SERVER_ID_HEADER]: 'srv-1' } })).status).toBe(401);
  });

  it.each(['srv-1', 'missing-server'])('incidental %s header does not replace account bearer authority', async serverId => {
    const jwt = signJwt({ sub: 'user-1', role: 'owner' }, signingKey, 60);
    const app = new Hono<{ Bindings: Env }>();
    app.get('/api/account-probe', requireAuth(), c => c.json({ userId: c.get('userId'), role: c.get('role') }));
    for (const bearer of [jwt, key]) {
      const response = await app.request('/api/account-probe', {
        headers: { Authorization: `Bearer ${bearer}`, [SERVER_ID_HEADER]: serverId },
      }, environment(NODE_ROLE.CONTROLLED, 1));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ userId: 'user-1' });
    }
  });

  it('matched disabled or revoked daemon credentials never fall through to account identity', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.get('/api/account-probe', requireAuth(), c => c.json({ ok: true }));
    const disabled = environment();
    const query = disabled.DB.queryOne.bind(disabled.DB);
    vi.spyOn(disabled.DB, 'queryOne').mockImplementation(async (...args) => {
      const row = await query(...args);
      return row && 'token_hash' in row ? { ...row, owner_status: USER_STATUS.DISABLED } : row;
    });
    const refused = await app.request('/api/account-probe', { headers }, disabled);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: AUTH_ERROR_CODES.ACCOUNT_DISABLED });
    expect((await app.request('/api/account-probe', { headers }, environment(NODE_ROLE.FULL, 1))).status).toBe(401);
  });

  it('matches methods and encoded identifier segments exactly and preserves sticky query', () => {
    const path = '/api/server/server%2Fid/cron/job%3Fid?serverId=server%2Fid';
    expect(daemonApiUrl('https://example.invalid/', 'PUT', path)).toBe(`https://example.invalid${path}`);
    for (const path of ['/api/server//cron', '/api/bot', '/api/server/id/cron/id/admin', '/api/aliases-extra']) {
      expect(matchDaemonTokenRoute('GET', path, NODE_ROLE.FULL)).toBeUndefined();
    }
    expect(matchDaemonTokenRoute('POST', '/api/team', NODE_ROLE.FULL)).toBeUndefined();
    expect(matchDaemonTokenRoute('GET', '/api/team', NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('GET', '/api/team', NODE_ROLE.CONTROLLED)).toBeUndefined();
    for (const path of ['/api/machines/srv-1/display-name', '/api/machines/srv-1/remark', '/api/machines/desk-binding']) {
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.FULL)).toBeDefined();
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.CONTROLLED)).toBeUndefined();
    }
    expect(() => daemonApiUrl('https://example.invalid', 'DELETE', '/api/machines')).toThrow(DAEMON_TOKEN_ROUTE_NOT_ALLOWED);
    expect(matchDaemonTokenRoute('GET', '/api/aliases', NODE_ROLE.CONTROLLED)).toBeUndefined();
  });

  it('admits only FULL POST on daemon R2 relay routes and denies CONTROLLED and non-POST methods', () => {
    const base = `/api/server/srv-1/${R2_RELAY_API.ROOT}`;
    const uploads = `${base}/${R2_RELAY_API.UPLOADS}`;
    const download = `${base}/${R2_RELAY_API.DOWNLOADS}/att-1`;
    const allowedPostPaths = [
      uploads,
      `${uploads}/up-1/parts`,
      `${uploads}/up-1/commit`,
      download,
    ];
    for (const path of allowedPostPaths) {
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.FULL)).toBeDefined();
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.CONTROLLED)).toBeUndefined();
      expect(matchDaemonTokenRoute('GET', path, NODE_ROLE.FULL)).toBeUndefined();
      expect(matchDaemonTokenRoute('DELETE', path, NODE_ROLE.FULL)).toBeUndefined();
    }
    expect(matchDaemonTokenRoute('DELETE', `${uploads}/up-1`, NODE_ROLE.FULL)).toBeUndefined();
  });

  it('controlled heartbeat probeOnly authenticates without updating DB status/heartbeat and rejects revoked tokens', async () => {
    const controlledEnv = environment(NODE_ROLE.CONTROLLED);
    const executeSpy = vi.spyOn(controlledEnv.DB, 'execute');
    const app = buildApp(controlledEnv);

    const probeRes = await app.request('/api/server/srv-1/heartbeat', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ probeOnly: true }),
    });
    expect(probeRes.status).toBe(200);
    expect(await probeRes.json()).toEqual({ ok: true, probeOnly: true });
    expect(executeSpy).not.toHaveBeenCalled();

    const beatRes = await app.request('/api/server/srv-1/heartbeat', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ daemonVersion: '1.2.3' }),
    });
    expect(beatRes.status).toBe(200);
    expect(executeSpy).toHaveBeenCalledTimes(1);

    const revokedApp = buildApp(environment(NODE_ROLE.CONTROLLED, 1));
    const revokedProbe = await revokedApp.request('/api/server/srv-1/heartbeat', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ probeOnly: true }),
    });
    expect(revokedProbe.status).toBe(401);
  });
});
