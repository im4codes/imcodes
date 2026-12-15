import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { AUTH_OAUTH_CONFIG_PATH } from '../../shared/oauth-config.js';
import { AUTH_ERROR_CODES } from '../../shared/auth-error-codes.js';
import { githubAuthRoutes } from '../src/routes/github-auth.js';
import { googleAuthRoutes } from '../src/routes/google-auth.js';

function makeMinimalDb(): Database {
  return {
    query: async () => [],
    queryOne: async () => null,
    execute: async () => ({ changes: 0 }),
    exec: async () => {},
    transaction: async (fn: (tx: Database) => Promise<unknown>) => fn(makeMinimalDb()),
    withConnection: async (fn: (conn: Database) => Promise<unknown>) => fn(makeMinimalDb()),
    close: async () => {},
  } as unknown as Database;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: makeMinimalDb(),
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: 'https://app.im.codes',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'production',
    DATABASE_URL: '',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    ...overrides,
  };
}

describe('OAuth provider config and route gating', () => {
  it('exposes public GET /api/auth/oauth/config driven by client IDs and explicit AUTH_*_ENABLED flags', async () => {
    const bothClientIds = buildApp(makeEnv({
      GITHUB_CLIENT_ID: 'gh-id',
      GOOGLE_CLIENT_ID: 'gg-id',
    }));
    const resBoth = await bothClientIds.request(AUTH_OAUTH_CONFIG_PATH);
    expect(resBoth.status).toBe(200);
    expect(resBoth.headers.get('cache-control')).toContain('no-store');
    expect(await resBoth.json()).toEqual({ github: true, google: true, githubPlacement: 'default' });

    const googleExplicitDisabled = buildApp(makeEnv({
      GITHUB_CLIENT_ID: 'gh-id',
      GOOGLE_CLIENT_ID: 'gg-id',
      AUTH_GOOGLE_ENABLED: 'false',
      AUTH_GITHUB_PLACEMENT: 'bottom',
    }));
    const resNoGoogle = await googleExplicitDisabled.request(AUTH_OAUTH_CONFIG_PATH);
    expect(resNoGoogle.status).toBe(200);
    expect(await resNoGoogle.json()).toEqual({ github: true, google: false, githubPlacement: 'bottom' });

    const unconfigured = buildApp(makeEnv({ AUTH_GITHUB_PLACEMENT: 'invalid-value' }));
    const resNone = await unconfigured.request(AUTH_OAUTH_CONFIG_PATH);
    expect(resNone.status).toBe(200);
    expect(await resNone.json()).toEqual({ github: false, google: false, githubPlacement: 'default' });

    const relayEnabled = buildApp(makeEnv({
      AUTH_GITHUB_ENABLED: 'false',
      AUTH_GOOGLE_ENABLED: 'true',
      GITHUB_CLIENT_ID: 'gh-id',
    }));
    const resRelay = await relayEnabled.request(AUTH_OAUTH_CONFIG_PATH);
    expect(resRelay.status).toBe(200);
    expect(await resRelay.json()).toEqual({ github: false, google: true, githubPlacement: 'default' });
  });

  it('fails closed with 404 on disabled GitHub/Google direct and relay OAuth start routes', async () => {
    const cnEnv = makeEnv({
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-sec',
      GOOGLE_CLIENT_ID: 'gg-id',
      GOOGLE_CLIENT_SECRET: 'gg-sec',
      AUTH_GOOGLE_ENABLED: 'false',
    });
    const cnApp = buildApp(cnEnv);

    // Disabled Google direct start and relay start both fail closed with 404.
    const googleDirect = await cnApp.request('/api/auth/google');
    expect(googleDirect.status).toBe(404);
    expect(await googleDirect.json()).toEqual({ error: AUTH_ERROR_CODES.OAUTH_PROVIDER_DISABLED });

    const googleRelay = await cnApp.request(
      '/api/auth/google?origin=https://app.im.codes&callback_path=/api/doc-shares/auth-relay/callback&state=st1',
    );
    expect(googleRelay.status).toBe(404);
    expect(await googleRelay.json()).toEqual({ error: AUTH_ERROR_CODES.OAUTH_PROVIDER_DISABLED });

    // Standalone googleAuthRoutes mount also fails closed.
    const standaloneGoogle = await googleAuthRoutes.request('/', undefined, cnEnv);
    expect(standaloneGoogle.status).toBe(404);
    expect(await standaloneGoogle.json()).toEqual({ error: AUTH_ERROR_CODES.OAUTH_PROVIDER_DISABLED });

    // Enabled GitHub start still redirects cleanly.
    const githubDirect = await cnApp.request('/api/auth/github');
    expect(githubDirect.status).toBe(302);
    expect(githubDirect.headers.get('location')).toContain('github.com/login/oauth/authorize');

    // Disabled GitHub fails closed on both app and standalone route.
    const noGithubEnv = makeEnv({ AUTH_GITHUB_ENABLED: 'false', GITHUB_CLIENT_ID: 'gh-id' });
    const noGithubApp = buildApp(noGithubEnv);
    expect((await noGithubApp.request('/api/auth/github')).status).toBe(404);
    expect((await githubAuthRoutes.request('/', undefined, noGithubEnv)).status).toBe(404);
  });
});
