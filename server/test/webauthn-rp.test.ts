import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const {
  generateRegistrationOptionsMock,
  generateAuthenticationOptionsMock,
} = vi.hoisted(() => ({
  generateRegistrationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'reg-challenge-1',
    rp: { id: opts.rpID ?? 'localhost', name: 'IM.codes' },
    user: { id: 'dXNlcg', name: 'Test User', displayName: 'Test User' },
    pubKeyCredParams: [],
  })),
  generateAuthenticationOptionsMock: vi.fn(async (opts: Record<string, unknown>) => ({
    challenge: 'auth-challenge-1',
    rpId: opts.rpID ?? 'localhost',
  })),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: generateRegistrationOptionsMock,
  generateAuthenticationOptions: generateAuthenticationOptionsMock,
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}));

import {
  extractHostname,
  resolveWebAuthnRpId,
  resolveWebAuthnRpInfo,
} from '../src/security/webauthn-rp.js';
import { passkeyRoutes } from '../src/routes/passkey-auth.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';

function makeMinimalPasskeyDb(): Database {
  const settings = new Map<string, string>();
  return {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      if (sql.toLowerCase().includes('from settings where key = $1')) {
        const val = settings.get(String(params[0]));
        return val !== undefined ? ({ value: val } as T) : null;
      }
      return null;
    },
    query: async <T = unknown>() => [] as T[],
    execute: async () => ({ changes: 1 }),
    exec: async () => undefined,
    close: async () => undefined,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(makeMinimalPasskeyDb()),
  };
}

describe('extractHostname', () => {
  it('strips ports, whitespace, trailing dots, and IPv6 brackets cleanly', () => {
    expect(extractHostname('App.IM.Codes:443')).toBe('app.im.codes');
    expect(extractHostname('hk.im.codes.')).toBe('hk.im.codes');
    expect(extractHostname('192.168.1.25:8080')).toBe('192.168.1.25');
    expect(extractHostname('[::1]:8443')).toBe('::1');
    expect(extractHostname('[2001:db8::1]')).toBe('2001:db8::1');
    expect(extractHostname('::1')).toBe('::1');
    expect(extractHostname('')).toBe('localhost');
    expect(extractHostname(null)).toBe('localhost');
  });
});

describe('resolveWebAuthnRpId', () => {
  it('uses configured WEBAUTHN_RP_ID when visiting exact domain or dot-bounded subdomain', () => {
    expect(resolveWebAuthnRpId('im.codes', 'im.codes')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'im.codes',
    });
    expect(resolveWebAuthnRpId('im.codes', 'hk.im.codes:8443')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'hk.im.codes',
    });
    expect(resolveWebAuthnRpId('IM.CODES.', 'APP.IM.CODES.')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'app.im.codes',
    });
    expect(resolveWebAuthnRpId('.im.codes', 'hk.im.codes')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'hk.im.codes',
    });
    expect(resolveWebAuthnRpId(' .im.codes. ', 'hk.im.codes')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'hk.im.codes',
    });
  });

  it('falls back to visiting hostname when visiting via a custom domain or suffix lookalike', () => {
    expect(resolveWebAuthnRpId('im.codes', 'code.custom.example:8443')).toEqual({
      rpId: 'code.custom.example',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
      visitingHostname: 'code.custom.example',
    });
    // Must not match lookalike suffix without label boundary dot
    expect(resolveWebAuthnRpId('im.codes', 'evilim.codes')).toEqual({
      rpId: 'evilim.codes',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
      visitingHostname: 'evilim.codes',
    });
    // Configured subdomain must not match parent domain
    expect(resolveWebAuthnRpId('app.im.codes', 'im.codes')).toEqual({
      rpId: 'im.codes',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
      visitingHostname: 'im.codes',
    });
  });

  it('never matches IPv4 or IPv6 literals against WEBAUTHN_RP_ID and handles malformed config', () => {
    expect(resolveWebAuthnRpId('im.codes', '192.168.1.50:8080')).toEqual({
      rpId: '192.168.1.50',
      matchedConfigured: false,
      fallbackReason: 'ip_literal_not_matched',
      visitingHostname: '192.168.1.50',
    });
    expect(resolveWebAuthnRpId('im.codes', '[::1]:8080')).toEqual({
      rpId: '::1',
      matchedConfigured: false,
      fallbackReason: 'ip_literal_not_matched',
      visitingHostname: '::1',
    });
    expect(resolveWebAuthnRpId('https://im.codes', 'hk.im.codes')).toEqual({
      rpId: 'hk.im.codes',
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname: 'hk.im.codes',
    });
    expect(resolveWebAuthnRpId('..im.codes', 'hk.im.codes')).toEqual({
      rpId: 'hk.im.codes',
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname: 'hk.im.codes',
    });
    expect(resolveWebAuthnRpId('127.0.0.1', '127.0.0.1:3000')).toEqual({
      rpId: '127.0.0.1',
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname: '127.0.0.1',
    });
    expect(resolveWebAuthnRpId(undefined, 'dev.custom.local:3000')).toEqual({
      rpId: 'dev.custom.local',
      matchedConfigured: false,
      fallbackReason: null,
      visitingHostname: 'dev.custom.local',
    });
  });

  it('supports comma-separated WEBAUTHN_RP_ID with longest match and safe fallback', () => {
    expect(resolveWebAuthnRpId('example.org, sub.example.org', 'app.sub.example.org')).toEqual({
      rpId: 'sub.example.org',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'app.sub.example.org',
    });
    expect(resolveWebAuthnRpId('example.org, sub.example.org', 'web.example.org')).toEqual({
      rpId: 'example.org',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'web.example.org',
    });
    expect(resolveWebAuthnRpId('example.org, .alt.example.net', 'portal.alt.example.net')).toEqual({
      rpId: 'alt.example.net',
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname: 'portal.alt.example.net',
    });
    expect(resolveWebAuthnRpId('example.org, sub.example.org', 'other.test:8443')).toEqual({
      rpId: 'other.test',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
      visitingHostname: 'other.test',
    });
    expect(resolveWebAuthnRpId('example.org, https://bad.example.net', 'other.test')).toEqual({
      rpId: 'other.test',
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname: 'other.test',
    });
    expect(resolveWebAuthnRpId('https://bad.example.net, 127.0.0.1', 'app.example.org')).toEqual({
      rpId: 'app.example.org',
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname: 'app.example.org',
    });
  });
});

describe('resolveWebAuthnRpInfo & passkey route integration', () => {
  it('computes origin and safe fallback rpId from Hono context', async () => {
    const app = new Hono<{ Bindings: { NODE_ENV?: string; WEBAUTHN_RP_ID?: string } }>();
    app.get('/rp', (c) => c.json(resolveWebAuthnRpInfo(c)));

    app.use('/with-host/*', async (c, next) => {
      c.set('resolvedHost' as never, c.req.header('x-test-host') ?? '');
      await next();
    });
    app.get('/with-host/rp', (c) => c.json(resolveWebAuthnRpInfo(c)));

    const r1 = await app.fetch(
      new Request('http://localhost/with-host/rp', { headers: { 'x-test-host': 'hk.im.codes' } }),
      { NODE_ENV: 'production', WEBAUTHN_RP_ID: 'im.codes' },
    );
    expect(await r1.json()).toMatchObject({
      rpId: 'im.codes',
      origin: 'https://hk.im.codes',
      matchedConfigured: true,
      fallbackReason: null,
    });

    const r2 = await app.fetch(
      new Request('http://localhost/with-host/rp', { headers: { 'x-test-host': 'nas.my-home.cn:8443' } }),
      { NODE_ENV: 'production', WEBAUTHN_RP_ID: 'im.codes', SERVER_URL: 'https://app.im.codes' },
    );
    expect(await r2.json()).toMatchObject({
      rpId: 'nas.my-home.cn',
      origin: 'https://nas.my-home.cn:8443',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
    });

    // When resolvedHost & Host header are both unset, fall back to SERVER_URL host
    const r3 = await app.fetch(
      new Request('http://localhost/rp'),
      { NODE_ENV: 'production', WEBAUTHN_RP_ID: 'im.codes', SERVER_URL: 'https://app.im.codes' },
    );
    expect(await r3.json()).toMatchObject({
      rpId: 'im.codes',
      origin: 'https://app.im.codes',
      matchedConfigured: true,
      fallbackReason: null,
    });

    // Uppercase hostnames and explicit default ports (:443 / :80) canonicalize to browser-matching URL.origin
    const rUpperPort = await app.fetch(
      new Request('http://localhost/with-host/rp', { headers: { 'x-test-host': 'APP.IM.CODES:8443' } }),
      { NODE_ENV: 'production', WEBAUTHN_RP_ID: '.im.codes' },
    );
    const upperInfo = await rUpperPort.json() as { rpId: string; origin: string };
    expect(upperInfo).toMatchObject({
      rpId: 'im.codes',
      origin: 'https://app.im.codes:8443',
      matchedConfigured: true,
      fallbackReason: null,
    });

    const rDefaultHttps = await app.fetch(
      new Request('http://localhost/with-host/rp', { headers: { 'x-test-host': 'CUSTOM.EXAMPLE.COM:443' } }),
      { NODE_ENV: 'production', WEBAUTHN_RP_ID: 'im.codes' },
    );
    expect(await rDefaultHttps.json()).toMatchObject({
      rpId: 'custom.example.com',
      origin: 'https://custom.example.com',
      matchedConfigured: false,
      fallbackReason: 'domain_mismatch',
    });

    const rDefaultHttp = await app.fetch(
      new Request('http://localhost/with-host/rp', { headers: { 'x-test-host': 'LOCALHOST:80' } }),
      { NODE_ENV: 'development', WEBAUTHN_RP_ID: undefined },
    );
    expect(await rDefaultHttp.json()).toMatchObject({
      rpId: 'localhost',
      origin: 'http://localhost',
      matchedConfigured: false,
      fallbackReason: null,
    });

    // Verify canonical origin passes real @simplewebauthn/server origin check for browser clientDataJSON
    const realSimpleWebAuthn = await vi.importActual<typeof import('@simplewebauthn/server')>('@simplewebauthn/server');
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge: 'dGVzdC1jaGFsbGVuZ2U',
      origin: new URL('https://APP.IM.CODES:8443').origin,
    })).toString('base64url');
    await expect(realSimpleWebAuthn.verifyAuthenticationResponse({
      response: {
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON,
          authenticatorData: Buffer.alloc(37).toString('base64url'),
          signature: Buffer.alloc(64).toString('base64url'),
        },
      },
      expectedChallenge: 'dGVzdC1jaGFsbGVuZ2U',
      expectedOrigin: upperInfo.origin,
      expectedRPID: upperInfo.rpId,
      credential: { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
    })).rejects.not.toThrow(/origin/i);
  });

  it('uses fallback rpId in /api/auth/passkey/login/begin and register/begin when visiting custom domain', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('resolvedHost' as never, c.req.header('x-test-host') ?? 'localhost');
      await next();
    });
    app.route('/api/auth/passkey', passkeyRoutes);

    const db = makeMinimalPasskeyDb();
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: 'https://im.codes',
      ALLOWED_ORIGINS: '*',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'production',
      WEBAUTHN_RP_ID: 'im.codes',
    } as Env;

    const customLoginRes = await app.fetch(
      new Request('http://localhost/api/auth/passkey/login/begin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-host': 'my.customdomain.cn:8443' },
        body: '{}',
      }),
      env,
    );
    expect(customLoginRes.status).toBe(200);
    const customLoginBody = (await customLoginRes.json()) as { rpId?: string };
    expect(customLoginBody.rpId).toBe('my.customdomain.cn');

    const subdomainRegisterRes = await app.fetch(
      new Request('http://localhost/api/auth/passkey/register/begin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-host': 'hk.im.codes' },
        body: JSON.stringify({ displayName: 'Alice', newAccount: true }),
      }),
      env,
    );
    expect(subdomainRegisterRes.status).toBe(200);
    const subdomainRegisterBody = (await subdomainRegisterRes.json()) as { rp?: { id?: string } };
    expect(subdomainRegisterBody.rp?.id).toBe('im.codes');
  });
});
