import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as IndexModule from '../src/index.js';

let suiteRoot = '';
let webDist = '';
let indexMod: typeof IndexModule;

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: 'test',
    JWT_SIGNING_KEY: 'test-jwt-key-minimum-32-chars-long',
    BOT_ENCRYPTION_KEY: '0'.repeat(64),
    DB: {
      query: async () => [],
      execute: async () => ({ rowCount: 0 }),
    } as never,
    ...overrides,
  };
}

describe('well-known Universal Links / App Links and /open fallback', () => {
  beforeAll(async () => {
    suiteRoot = mkdtempSync(join(tmpdir(), 'imcodes-well-known-suite-'));
    webDist = join(suiteRoot, 'web-dist');
    mkdirSync(webDist, { recursive: true });
    process.env.WEB_DIST_PATH = webDist;
    vi.resetModules();
    indexMod = await import('../src/index.js');
  }, 30_000);

  beforeEach(() => {
    rmSync(webDist, { recursive: true, force: true });
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body>imcodes-spa</body></html>');
  });

  afterAll(() => {
    delete process.env.WEB_DIST_PATH;
    vi.resetModules();
    if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
  });

  it('serves apple-app-site-association with applinks and webcredentials for both bundle IDs', async () => {
    const app = indexMod.buildApp(makeEnv() as never, { webDistDir: webDist });
    const res = await app.request('/.well-known/apple-app-site-association');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');

    const body = await res.json() as {
      applinks: {
        apps: string[];
        details: Array<{
          appIDs: string[];
          components: Array<Record<string, string>>;
        }>;
      };
      webcredentials: { apps: string[] };
    };
    expect(body.webcredentials.apps).toEqual([
      'M675E26Q67.com.im.codes',
      'M675E26Q67.app.imcodes',
    ]);
    expect(body.applinks.apps).toEqual([]);
    expect(body.applinks.details).toHaveLength(1);
    expect(body.applinks.details[0]?.appIDs).toEqual([
      'M675E26Q67.com.im.codes',
      'M675E26Q67.app.imcodes',
    ]);
    expect(body.applinks.details[0]?.components).toEqual([
      { '/': '/open' },
      { '/': '/open/*' },
      { '/': '/remote-desktop/app' },
      { '/': '/remote-desktop/app/*' },
    ]);
  });

  it('serves /.well-known/assetlinks.json cleanly when unset and with configured SHA-256 fingerprints', async () => {
    const appUnset = indexMod.buildApp(makeEnv() as never, { webDistDir: webDist });
    const resUnset = await appUnset.request('/.well-known/assetlinks.json');
    expect(resUnset.status).toBe(200);
    expect(resUnset.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await resUnset.json()).toEqual([]);

    const appConfigured = indexMod.buildApp(
      makeEnv({
        ANDROID_APP_SHA256_CERT_FINGERPRINTS: 'AA:BB:CC:DD , 11:22:33:44 ',
      }) as never,
      { webDistDir: webDist },
    );
    const resConfigured = await appConfigured.request('/.well-known/assetlinks.json');
    expect(resConfigured.status).toBe(200);
    expect(resConfigured.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await resConfigured.json()).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.im.codes',
          sha256_cert_fingerprints: ['AA:BB:CC:DD', '11:22:33:44'],
        },
      },
    ]);
  });

  it('falls through /open?... web fallback requests to the SPA index.html', async () => {
    const app = indexMod.buildApp(makeEnv() as never, { webDistDir: webDist });
    const res = await app.request('/open?action=remote-desktop&target=1234567890');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('imcodes-spa');
  });
});
