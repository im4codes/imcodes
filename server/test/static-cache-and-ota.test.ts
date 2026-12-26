import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync, utimesSync } from 'node:fs';
import { stat as fsStat, readFile as fsReadFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type * as IndexModule from '../src/index.js';

let suiteRoot = '';
let webDist = '';
let landingDist = '';
let updatesDist = '';
let indexMod: typeof IndexModule;
const extraTempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraTempDirs.push(dir);
  return dir;
}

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

function resetDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

describe('static asset cache, landing cache, path traversal guard, and OTA streaming', () => {
  beforeAll(async () => {
    suiteRoot = mkdtempSync(join(tmpdir(), 'imcodes-static-suite-'));
    webDist = join(suiteRoot, 'web-dist');
    landingDist = join(suiteRoot, 'landing-dist');
    updatesDist = join(suiteRoot, 'updates-dist');
    mkdirSync(webDist, { recursive: true });
    mkdirSync(landingDist, { recursive: true });
    mkdirSync(updatesDist, { recursive: true });

    process.env.WEB_DIST_PATH = webDist;
    process.env.LANDING_DIST_PATH = landingDist;
    process.env.UPDATES_DIST_PATH = updatesDist;
    vi.resetModules();
    indexMod = await import('../src/index.js');
  }, 30_000);

  beforeEach(() => {
    resetDir(webDist);
    resetDir(landingDist);
    resetDir(updatesDist);
    writeFileSync(join(suiteRoot, 'secret.txt'), 'TOP_SECRET');
  });

  afterAll(() => {
    delete process.env.WEB_DIST_PATH;
    delete process.env.LANDING_DIST_PATH;
    delete process.env.UPDATES_DIST_PATH;
    vi.resetModules();
    if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
    for (const dir of extraTempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveSafeAssetPath blocks directory traversal, backslashes, NUL bytes, and malformed encodings', () => {
    const { resolveSafeAssetPath } = indexMod;
    const root = makeTempDir('imcodes-safe-path-');

    expect(resolveSafeAssetPath(root, '/')).toBe(join(root, 'index.html'));
    expect(resolveSafeAssetPath(root, '/assets/app-abc.js')).toBe(join(root, 'assets', 'app-abc.js'));
    expect(resolveSafeAssetPath(root, '/../secret.txt')).toBeNull();
    expect(resolveSafeAssetPath(root, '/%2e%2e/secret.txt')).toBeNull();
    expect(resolveSafeAssetPath(root, '/assets/%2e%2e/%2e%2e/etc/passwd')).toBeNull();
    expect(resolveSafeAssetPath(root, '/foo%00bar.js')).toBeNull();
    expect(resolveSafeAssetPath(root, '/foo%5cbar.js')).toBeNull();
    expect(resolveSafeAssetPath(root, '/%ZZ')).toBeNull();
  });

  it('StaticAssetCache enforces maxEntries + maxTotalBytes LRU eviction and handles disk deletion', async () => {
    const { StaticAssetCache } = indexMod;
    const dir = makeTempDir('imcodes-cache-lru-');
    const f1 = join(dir, 'a.bin');
    const f2 = join(dir, 'b.bin');
    const f3 = join(dir, 'c.bin');
    const big = join(dir, 'too-big.bin');
    writeFileSync(f1, Buffer.alloc(40, 1));
    writeFileSync(f2, Buffer.alloc(40, 2));
    writeFileSync(f3, Buffer.alloc(40, 3));
    writeFileSync(big, Buffer.alloc(120, 4));

    const cache = new StaticAssetCache({ maxEntries: 2, maxTotalBytes: 90, maxCacheableFileBytes: 200 });
    await cache.resolve(f1, { immutable: false });
    await cache.resolve(f2, { immutable: false });
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(80);
    expect(cache.retainedByteSum()).toBe(80);

    // Touch f1 so f2 becomes LRU, then insert f3 -> f2 is evicted
    await cache.resolve(f1, { immutable: false });
    await cache.resolve(f3, { immutable: false });
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(80);
    expect(cache.retainedByteSum()).toBe(80);

    // Oversized against maxTotalBytes must not wipe existing cache
    const huge = await cache.resolve(big, { immutable: false });
    expect(huge?.kind).toBe('cached');
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(80);

    // Deleting f3 evicts its entry on next mutable resolve
    unlinkSync(f3);
    expect(await cache.resolve(f3, { immutable: false })).toBeNull();
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(40);
    expect(cache.retainedByteSum()).toBe(40);
  });

  it('does not resurrect evicted entry or exceed budget when mutable stat suspends across LRU eviction', async () => {
    const { StaticAssetCache } = indexMod;
    const dir = makeTempDir('imcodes-cache-race-stat-');
    const fileA = join(dir, 'a.bin');
    const fileB = join(dir, 'b.bin');
    writeFileSync(fileA, Buffer.from('AAAA')); // 4 bytes
    writeFileSync(fileB, Buffer.from('BBBB')); // 4 bytes

    let holdStatA = false;
    let releaseStatA!: () => void;
    const statAHoldPromise = new Promise<void>((resolve) => {
      releaseStatA = resolve;
    });
    let statAHung!: () => void;
    const statAHungPromise = new Promise<void>((resolve) => {
      statAHung = resolve;
    });

    const cache = new StaticAssetCache({
      maxEntries: 1,
      maxTotalBytes: 4,
      maxCacheableFileBytes: 64,
      fs: {
        stat: async (p) => {
          const real = await fsStat(p, { bigint: true });
          if (p === fileA && holdStatA) {
            holdStatA = false;
            statAHung();
            await statAHoldPromise;
          }
          return real;
        },
      },
    });

    // Populate fileA first (4 bytes; budget 1 entry / 4 bytes)
    const warmA = await cache.resolve(fileA, { immutable: false });
    expect(warmA?.kind).toBe('cached');
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(4);

    // Suspend fileA mutable revalidation mid-`await stat`, then evict fileA by loading fileB
    holdStatA = true;
    const pendingA = cache.resolve(fileA, { immutable: false });
    await statAHungPromise;

    const loadedB = await cache.resolve(fileB, { immutable: false });
    expect(loadedB?.kind).toBe('cached');
    expect(cache.has(fileA)).toBe(false);
    expect(cache.has(fileB)).toBe(true);

    // Release fileA's stat: in-flight request still receives verified A bytes,
    // but cache MUST NOT resurrect A or exceed maxEntries=1 / maxTotalBytes=4.
    releaseStatA();
    const resA = await pendingA;
    expect(resA?.kind).toBe('cached');
    if (resA?.kind === 'cached') {
      expect(resA.entry.body.toString('utf8')).toBe('AAAA');
    }

    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(4);
    expect(cache.retainedByteSum()).toBe(4);
    expect(cache.has(fileA)).toBe(false);
    expect(cache.has(fileB)).toBe(true);
  });

  it('does not overwrite newer version with stale readFile result under concurrent updates', async () => {
    const { StaticAssetCache } = indexMod;
    const dir = makeTempDir('imcodes-cache-race-read-');
    const fileA = join(dir, 'index.html');
    writeFileSync(fileA, 'v1-old');

    let holdFirstRead = true;
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let firstReadStarted!: () => void;
    const firstReadStartedPromise = new Promise<void>((resolve) => {
      firstReadStarted = resolve;
    });

    const cache = new StaticAssetCache({
      maxEntries: 2,
      maxTotalBytes: 64,
      fs: {
        stat: async (p) => fsStat(p, { bigint: true }),
        readFile: async (p) => {
          const buf = await fsReadFile(p);
          if (holdFirstRead) {
            holdFirstRead = false;
            firstReadStarted();
            await firstReadGate;
          }
          return buf;
        },
      },
    });

    const staleReq = cache.resolve(fileA, { immutable: false });
    await firstReadStartedPromise;

    // Update fileA with newer mtime/content while first request is paused at readFile
    writeFileSync(fileA, 'v2-newest');
    const future = new Date(Date.now() + 5000);
    utimesSync(fileA, future, future);

    const freshReq = await cache.resolve(fileA, { immutable: false });
    expect(freshReq?.kind).toBe('cached');
    if (freshReq?.kind === 'cached') {
      expect(freshReq.entry.body.toString('utf8')).toBe('v2-newest');
    }

    releaseFirstRead();
    await staleReq;

    // Cached entry must stay on v2-newest and byte accounting must remain exact
    const after = await cache.resolve(fileA, { immutable: false });
    expect(after?.kind).toBe('cached');
    if (after?.kind === 'cached') {
      expect(after.entry.body.toString('utf8')).toBe('v2-newest');
    }
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(Buffer.byteLength('v2-newest'));
    expect(cache.retainedByteSum()).toBe(cache.byteSize);
  });

  it('serves /assets/* as immutable with ETag, 304, gzip+Vary, and zero-disk-read immutable hits', async () => {
    const { buildApp } = indexMod;
    mkdirSync(join(webDist, 'assets'), { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<html><body>app</body></html>');
    const jsPayload = `export const banner = "${'imcodes-static-cache-'.repeat(80)}";\n`;
    const assetFile = join(webDist, 'assets', 'index-Hash123.js');
    writeFileSync(assetFile, jsPayload);

    const app = buildApp(makeEnv() as never);

    // Identity request
    const res1 = await app.request('http://localhost/assets/index-Hash123.js');
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toBe('application/javascript');
    expect(res1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res1.headers.get('vary')).toBe('Accept-Encoding');
    expect(res1.headers.get('content-encoding')).toBeNull();
    const etag = res1.headers.get('etag');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(await res1.text()).toBe(jsPayload);

    // Gzip request
    const resGz = await app.request('http://localhost/assets/index-Hash123.js', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(resGz.status).toBe(200);
    expect(resGz.headers.get('content-encoding')).toBe('gzip');
    expect(resGz.headers.get('vary')).toBe('Accept-Encoding');
    const gzEtag = resGz.headers.get('etag');
    expect(gzEtag).toBe(`W/${etag}`);
    const inflated = gunzipSync(Buffer.from(await resGz.arrayBuffer())).toString('utf8');
    expect(inflated).toBe(jsPayload);

    // 304 Not Modified for both ETags
    const res304 = await app.request('http://localhost/assets/index-Hash123.js', {
      headers: { 'If-None-Match': etag! },
    });
    expect(res304.status).toBe(304);
    expect(await res304.text()).toBe('');
    expect(res304.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const resGz304 = await app.request('http://localhost/assets/index-Hash123.js', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': gzEtag! },
    });
    expect(resGz304.status).toBe(304);
    expect(await resGz304.text()).toBe('');

    // Delete file on disk: immutable cached asset continues serving 200 from memory
    unlinkSync(assetFile);
    const resMem = await app.request('http://localhost/assets/index-Hash123.js');
    expect(resMem.status).toBe(200);
    expect(await resMem.text()).toBe(jsPayload);
  });

  it('revalidates non-hashed index.html, SPA fallback, and /api/app-build on disk updates, preserves CSP, and blocks traversal', async () => {
    const { buildApp } = indexMod;
    const htmlV1 = '<!doctype html><html><body>v1</body></html>';
    const buildV1 = JSON.stringify({ buildId: 'build-1' });
    writeFileSync(join(webDist, 'index.html'), htmlV1);
    writeFileSync(join(webDist, 'app-build.json'), buildV1);

    const app = buildApp(makeEnv() as never);

    // Initial index + SPA fallback + /api/app-build
    const idx1 = await app.request('http://localhost/');
    expect(idx1.status).toBe(200);
    expect(idx1.headers.get('content-type')).toBe('text/html');
    expect(idx1.headers.get('cache-control')).toBe('no-cache');
    expect(idx1.headers.get('x-frame-options')).toBe('DENY');
    expect(idx1.headers.get('content-security-policy')).toContain("default-src 'self'");
    const etagV1 = idx1.headers.get('etag')!;
    expect(etagV1).toBeTruthy();
    expect(await idx1.text()).toBe(htmlV1);

    const spa304 = await app.request('http://localhost/session/demo-123', {
      headers: { 'If-None-Match': etagV1 },
    });
    expect(spa304.status).toBe(304);
    expect(spa304.headers.get('x-frame-options')).toBe('DENY');

    const apiBuild1 = await app.request('http://localhost/api/app-build');
    expect(apiBuild1.status).toBe(200);
    expect(apiBuild1.headers.get('cache-control')).toBe('no-store');
    expect(await apiBuild1.text()).toBe(buildV1);

    // Traversal must never leak files outside webDist:
    const trav1 = await app.request('http://localhost/%5c..%5csecret.txt');
    expect(trav1.status).toBe(404);
    expect(await trav1.text()).not.toContain('TOP_SECRET');

    const trav2 = await app.request('http://localhost/assets/%5c..%5c..%5csecret.txt');
    expect(trav2.status).toBe(404);

    const travNull = await app.request('http://localhost/index.html%00.txt');
    expect(travNull.status).toBe(404);

    const travDot = await app.request('http://localhost/%2e%2e/secret.txt');
    expect(await travDot.text()).not.toContain('TOP_SECRET');

    // Update non-hashed files on disk -> mtimeNs/size change triggers immediate cache refresh
    const htmlV2 = '<!doctype html><html><body>v2-updated</body></html>';
    const buildV2 = JSON.stringify({ buildId: 'build-2-longer' });
    writeFileSync(join(webDist, 'index.html'), htmlV2);
    writeFileSync(join(webDist, 'app-build.json'), buildV2);
    const future = new Date(Date.now() + 5000);
    utimesSync(join(webDist, 'index.html'), future, future);
    utimesSync(join(webDist, 'app-build.json'), future, future);

    const idx2 = await app.request('http://localhost/', {
      headers: { 'If-None-Match': etagV1 },
    });
    expect(idx2.status).toBe(200);
    expect(await idx2.text()).toBe(htmlV2);
    expect(idx2.headers.get('etag')).not.toBe(etagV1);

    const apiBuild2 = await app.request('http://localhost/api/app-build');
    expect(apiBuild2.status).toBe(200);
    expect(await apiBuild2.text()).toBe(buildV2);
  });

  it('streams oversized files above maxCacheableFileBytes with ETag and 304 without caching in RAM', async () => {
    const { buildApp, StaticAssetCache } = indexMod;
    const largeAsset = Buffer.alloc(1024, 0x61);
    mkdirSync(join(webDist, 'assets'), { recursive: true });
    writeFileSync(join(webDist, 'assets', 'big-chunk.js'), largeAsset);

    const cache = new StaticAssetCache({ maxCacheableFileBytes: 256 });
    const app = buildApp(makeEnv() as never, { staticCache: cache });

    const res = await app.request('http://localhost/assets/big-chunk.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('1024');
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(Buffer.from(await res.arrayBuffer()).equals(largeAsset)).toBe(true);
    expect(cache.size).toBe(0);

    const res304 = await app.request('http://localhost/assets/big-chunk.js', {
      headers: { 'If-None-Match': etag! },
    });
    expect(res304.status).toBe(304);
  });

  it('caches Landing host responses with no-cache, ETag, 304, gzip, CSP headers, and blocks traversal', async () => {
    const { buildApp } = indexMod;
    const landingHtml = `<html><body><h1>Welcome</h1><p>${'hero-copy '.repeat(150)}</p></body></html>`;
    const installScript = '#!/bin/sh\necho "install imcodes"\n';
    writeFileSync(join(landingDist, 'index.html'), landingHtml);
    writeFileSync(join(landingDist, 'install.sh'), installScript);

    const app = buildApp(makeEnv({ LANDING_HOST: 'im.codes' }) as never);

    const res = await app.request('http://im.codes/', {
      headers: { Host: 'im.codes', 'Accept-Encoding': 'gzip' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const etag = res.headers.get('etag')!;
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(landingHtml);

    const res304 = await app.request('http://im.codes/', {
      headers: { Host: 'im.codes', 'If-None-Match': etag },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get('x-frame-options')).toBe('DENY');

    const scriptRes = await app.request('http://im.codes/install.sh', {
      headers: { Host: 'im.codes' },
    });
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get('cache-control')).toBe('no-cache');
    expect(await scriptRes.text()).toBe(installScript);

    const travRes = await app.request('http://im.codes/%5c..%5csecret.txt', {
      headers: { Host: 'im.codes' },
    });
    expect(travRes.status).toBe(404);
    expect(await travRes.text()).not.toContain('TOP_SECRET');

    const travDotRes = await app.request('http://im.codes/%2e%2e/secret.txt', {
      headers: { Host: 'im.codes' },
    });
    expect(await travDotRes.text()).not.toContain('TOP_SECRET');
  });

  it('streams /api/updates/:file with ETag, Last-Modified, Content-Length, and 304 support', async () => {
    const { buildApp } = indexMod;
    const manifest = JSON.stringify({ version: '1.2.3' });
    const bundle = Buffer.from('PK\x03\x04dummy-zip-payload-0123456789');
    writeFileSync(join(updatesDist, 'manifest.json'), manifest);
    writeFileSync(join(updatesDist, 'bundle.zip'), bundle);

    const app = buildApp(makeEnv() as never);

    const res = await app.request('http://localhost/api/updates/bundle.zip');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-length')).toBe(String(bundle.byteLength));
    const etag = res.headers.get('etag')!;
    const lastModified = res.headers.get('last-modified')!;
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(Date.parse(lastModified)).not.toBeNaN();
    expect(Buffer.from(await res.arrayBuffer()).equals(bundle)).toBe(true);

    // 304 via If-None-Match
    const res304Etag = await app.request('http://localhost/api/updates/bundle.zip', {
      headers: { 'If-None-Match': etag },
    });
    expect(res304Etag.status).toBe(304);
    expect(await res304Etag.text()).toBe('');

    // 304 via If-Modified-Since
    const res304Ims = await app.request('http://localhost/api/updates/bundle.zip', {
      headers: { 'If-Modified-Since': lastModified },
    });
    expect(res304Ims.status).toBe(304);

    // Reject disallowed filenames
    const badFile = await app.request('http://localhost/api/updates/other.bin');
    expect(badFile.status).toBe(404);

    // Overwriting bundle invalidates ETag
    const bundleV2 = Buffer.from('PK\x03\x04updated-zip-payload-v2');
    writeFileSync(join(updatesDist, 'bundle.zip'), bundleV2);
    const future = new Date(Date.now() + 5000);
    utimesSync(join(updatesDist, 'bundle.zip'), future, future);

    const resUpdated = await app.request('http://localhost/api/updates/bundle.zip', {
      headers: { 'If-None-Match': etag },
    });
    expect(resUpdated.status).toBe(200);
    expect(resUpdated.headers.get('etag')).not.toBe(etag);
    expect(Buffer.from(await resUpdated.arrayBuffer()).equals(bundleV2)).toBe(true);
  });

  it('StaticAssetCache compresses compressible assets asynchronously while preserving exact gzip output and concurrent coherence', async () => {
    const { StaticAssetCache } = indexMod;
    const dir = makeTempDir('imcodes-async-gzip-');
    const jsPath = join(dir, 'large-bundle.js');
    const payload = `export const chunk = "${'imcodes-async-zlib-'.repeat(2048)}";\n`;
    writeFileSync(jsPath, payload, 'utf8');

    const cache = new StaticAssetCache({ maxEntries: 4, maxTotalBytes: 1024 * 1024 });
    const [r1, r2] = await Promise.all([
      cache.resolve(jsPath, { immutable: false }),
      cache.resolve(jsPath, { immutable: false }),
    ]);

    expect(r1?.kind).toBe('cached');
    expect(r2?.kind).toBe('cached');
    if (r1?.kind === 'cached' && r2?.kind === 'cached') {
      expect(r1.entry.gzip).not.toBeNull();
      expect(r2.entry.gzip).not.toBeNull();
      expect(gunzipSync(r1.entry.gzip!).toString('utf8')).toBe(payload);
      expect(r1.entry.etag).toBe(r2.entry.etag);
      expect(r1.entry.gzipEtag).toBe(r2.entry.gzipEtag);
      expect(cache.retainedByteSum()).toBe(cache.byteSize);
    }
  });

  it('buildApp respects options.webDistDir when provided', async () => {
    const { buildApp } = indexMod;
    const customDist = makeTempDir('imcodes-custom-web-dist-');
    writeFileSync(join(customDist, 'index.html'), '<!DOCTYPE html><html><body>custom</body></html>', 'utf8');
    const app = buildApp(makeEnv(), { webDistDir: customDist });
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<!DOCTYPE html><html><body>custom</body></html>');
  });

  it('serves mp4/gif/webp MIME types uncompressed with Accept-Ranges and HTTP Range 206/416 for cached and streamed assets', async () => {
    const { buildApp, StaticAssetCache, parseSingleByteRange } = indexMod;

    // Unit checks on parseSingleByteRange edge cases
    expect(parseSingleByteRange(undefined, 100)).toEqual({ kind: 'none' });
    expect(parseSingleByteRange('items=0-5', 100)).toEqual({ kind: 'none' });
    expect(parseSingleByteRange('bytes=0-1, 4-5', 100)).toEqual({ kind: 'none' });
    expect(parseSingleByteRange('bytes=0-0', 100)).toEqual({ kind: 'range', start: 0, end: 0 });
    expect(parseSingleByteRange('bytes=0-99999999', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseSingleByteRange('bytes=10-', 100)).toEqual({ kind: 'range', start: 10, end: 99 });
    expect(parseSingleByteRange('bytes=-16', 100)).toEqual({ kind: 'range', start: 84, end: 99 });
    expect(parseSingleByteRange('bytes=-500', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseSingleByteRange('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=5-2', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=abc-def', 100)).toEqual({ kind: 'unsatisfiable' });

    // Prepare media files on landingDist (mp4, gif, webp, empty.mp4)
    mkdirSync(join(landingDist, 'media'), { recursive: true });
    const mp4Payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!!');
    const gifPayload = Buffer.from('GIF89a' + 'X'.repeat(2048));
    const webpPayload = Buffer.from('RIFF' + 'W'.repeat(64));
    writeFileSync(join(landingDist, 'media', 'demo.mp4'), mp4Payload);
    writeFileSync(join(landingDist, 'media', 'demo.gif'), gifPayload);
    writeFileSync(join(landingDist, 'media', 'demo.webp'), webpPayload);
    writeFileSync(join(landingDist, 'media', 'empty.mp4'), Buffer.alloc(0));

    // Also test compressible text asset with Range + Accept-Encoding: gzip (must NOT gzip 206!)
    const txtPayload = 'imcodes-range-text-'.repeat(120);
    writeFileSync(join(landingDist, 'notes.txt'), txtPayload, 'utf8');

    const app = buildApp(makeEnv({ LANDING_HOST: 'im.codes' }), {
      staticCache: new StaticAssetCache({ maxEntries: 16, maxTotalBytes: 1024 * 1024 }),
    });

    // 1. Full 200 MIME types & no gzip on binary media
    const mp4Full = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', 'Accept-Encoding': 'gzip' },
    });
    expect(mp4Full.status).toBe(200);
    expect(mp4Full.headers.get('content-type')).toBe('video/mp4');
    expect(mp4Full.headers.get('content-encoding')).toBeNull();
    expect(mp4Full.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await mp4Full.arrayBuffer()).equals(mp4Payload)).toBe(true);
    const mp4Etag = mp4Full.headers.get('etag')!;

    const gifFull = await app.request('http://im.codes/media/demo.gif', {
      headers: { Host: 'im.codes', 'Accept-Encoding': 'gzip' },
    });
    expect(gifFull.status).toBe(200);
    expect(gifFull.headers.get('content-type')).toBe('image/gif');
    expect(gifFull.headers.get('content-encoding')).toBeNull();
    expect(gifFull.headers.get('accept-ranges')).toBe('bytes');

    const webpFull = await app.request('http://im.codes/media/demo.webp', {
      headers: { Host: 'im.codes', 'Accept-Encoding': 'gzip' },
    });
    expect(webpFull.status).toBe(200);
    expect(webpFull.headers.get('content-type')).toBe('image/webp');
    expect(webpFull.headers.get('content-encoding')).toBeNull();

    // 2. If-None-Match 304 non-regression (even when Range header is also sent)
    const mp4304 = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', 'If-None-Match': mp4Etag, Range: 'bytes=0-1' },
    });
    expect(mp4304.status).toBe(304);

    // 3. Cached 206 byte ranges: 0-0, clamped end, open-ended, suffix
    const r00 = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=0-0' },
    });
    expect(r00.status).toBe(206);
    expect(r00.headers.get('content-range')).toBe(`bytes 0-0/${mp4Payload.byteLength}`);
    expect(r00.headers.get('content-length')).toBe('1');
    expect(r00.headers.get('accept-ranges')).toBe('bytes');
    expect(await r00.text()).toBe('0');

    const rClamp = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=0-99999999' },
    });
    expect(rClamp.status).toBe(206);
    expect(rClamp.headers.get('content-range')).toBe(`bytes 0-${mp4Payload.byteLength - 1}/${mp4Payload.byteLength}`);
    expect(Buffer.from(await rClamp.arrayBuffer()).equals(mp4Payload)).toBe(true);

    const rOpen = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=10-' },
    });
    expect(rOpen.status).toBe(206);
    expect(rOpen.headers.get('content-range')).toBe(`bytes 10-${mp4Payload.byteLength - 1}/${mp4Payload.byteLength}`);
    expect(Buffer.from(await rOpen.arrayBuffer()).equals(mp4Payload.subarray(10))).toBe(true);

    const rSuffix = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=-16' },
    });
    expect(rSuffix.status).toBe(206);
    expect(rSuffix.headers.get('content-range')).toBe(`bytes ${mp4Payload.byteLength - 16}-${mp4Payload.byteLength - 1}/${mp4Payload.byteLength}`);
    expect(Buffer.from(await rSuffix.arrayBuffer()).equals(mp4Payload.subarray(mp4Payload.byteLength - 16))).toBe(true);

    // 4. Multi-range falls back cleanly to 200
    const rMulti = await app.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=0-2, 5-7' },
    });
    expect(rMulti.status).toBe(200);
    expect(Buffer.from(await rMulti.arrayBuffer()).equals(mp4Payload)).toBe(true);

    // 5. 416 Range Not Satisfiable (out of bounds, inverted, suffix -0, empty file)
    for (const [path, range, total] of [
      ['/media/demo.mp4', 'bytes=999999-', mp4Payload.byteLength],
      ['/media/demo.mp4', 'bytes=5-2', mp4Payload.byteLength],
      ['/media/demo.mp4', 'bytes=-0', mp4Payload.byteLength],
      ['/media/empty.mp4', 'bytes=0-0', 0],
    ] as const) {
      const res416 = await app.request(`http://im.codes${path}`, {
        headers: { Host: 'im.codes', Range: range },
      });
      expect(res416.status).toBe(416);
      expect(res416.headers.get('content-range')).toBe(`bytes */${total}`);
      expect(res416.headers.get('accept-ranges')).toBe('bytes');
    }

    // 6. Compressible asset requested with Range + Accept-Encoding: gzip must return raw uncompressed 206 bytes
    const txtRange = await app.request('http://im.codes/notes.txt', {
      headers: { Host: 'im.codes', 'Accept-Encoding': 'gzip', Range: 'bytes=0-18' },
    });
    expect(txtRange.status).toBe(206);
    expect(txtRange.headers.get('content-encoding')).toBeNull();
    expect(txtRange.headers.get('content-range')).toBe(`bytes 0-18/${Buffer.byteLength(txtPayload)}`);
    expect(await txtRange.text()).toBe('imcodes-range-text-');

    // 7. Streamed (uncached, > maxCacheableFileBytes) asset 206 and 416
    const streamApp = buildApp(makeEnv({ LANDING_HOST: 'im.codes' }), {
      staticCache: new StaticAssetCache({ maxEntries: 4, maxTotalBytes: 1024, maxCacheableFileBytes: 16 }),
    });
    const stream206 = await streamApp.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=10-19' },
    });
    expect(stream206.status).toBe(206);
    expect(stream206.headers.get('content-type')).toBe('video/mp4');
    expect(stream206.headers.get('content-range')).toBe(`bytes 10-19/${mp4Payload.byteLength}`);
    expect(stream206.headers.get('content-length')).toBe('10');
    expect(stream206.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await stream206.arrayBuffer()).equals(mp4Payload.subarray(10, 20))).toBe(true);

    const streamSuffix = await streamApp.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=-8' },
    });
    expect(streamSuffix.status).toBe(206);
    expect(streamSuffix.headers.get('content-range')).toBe(`bytes ${mp4Payload.byteLength - 8}-${mp4Payload.byteLength - 1}/${mp4Payload.byteLength}`);
    expect(Buffer.from(await streamSuffix.arrayBuffer()).equals(mp4Payload.subarray(mp4Payload.byteLength - 8))).toBe(true);

    const stream416 = await streamApp.request('http://im.codes/media/demo.mp4', {
      headers: { Host: 'im.codes', Range: 'bytes=9999-' },
    });
    expect(stream416.status).toBe(416);
    expect(stream416.headers.get('content-range')).toBe(`bytes */${mp4Payload.byteLength}`);
    expect(stream416.headers.get('accept-ranges')).toBe('bytes');
  });

  it('LANDING_HOST resolves subdirectory index.html for /guide, /guide/, /guide//, direct files, and blocks raw HTTP traversal with 404', async () => {
    const { buildApp } = indexMod;
    const { serve } = await import('@hono/node-server');
    const http = await import('node:http');
    const rootHtml = '<!doctype html><html><head><title>Root</title></head><body>LANDING_ROOT</body></html>';
    const guideIndexHtml = '<!doctype html><html><head><title>Guide</title></head><body>GUIDE_INDEX <a href="./zh-CN.html">zh</a></body></html>';
    const guideZhHtml = '<!doctype html><html><body>GUIDE_ZH_CN</body></html>';
    writeFileSync(join(landingDist, 'index.html'), rootHtml);
    mkdirSync(join(landingDist, 'guide'), { recursive: true });
    writeFileSync(join(landingDist, 'guide', 'index.html'), guideIndexHtml);
    writeFileSync(join(landingDist, 'guide', 'zh-CN.html'), guideZhHtml);

    const app = buildApp(makeEnv({ LANDING_HOST: 'im.codes' }) as never);
    const httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((res) => httpServer.once('listening', () => res()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const rawGet = (rawPath: string) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath, headers: { Host: 'im.codes' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });

    try {
      // /guide (no trailing slash) -> 200 with injected <base href="/guide/"> so relative links work without JS
      const noSlash = await rawGet('/guide');
      expect(noSlash.status).toBe(200);
      expect(noSlash.body).toContain('<base href="/guide/">');
      expect(noSlash.body).toContain('GUIDE_INDEX');
      expect(noSlash.headers['x-frame-options']).toBe('DENY');
      expect(noSlash.headers['x-content-type-options']).toBe('nosniff');

      // /guide/ (canonical trailing slash) -> 200 raw cached file, no <base> injection needed
      const withSlash = await rawGet('/guide/');
      expect(withSlash.status).toBe(200);
      expect(withSlash.body).toBe(guideIndexHtml);
      expect(withSlash.headers['x-frame-options']).toBe('DENY');
      expect(withSlash.headers['x-content-type-options']).toBe('nosniff');

      // /guide// and //guide -> 200 with safe single-leading-slash <base href="/guide/"> (never protocol-relative //guide/)
      for (const p of ['/guide//', '//guide']) {
        const res = await rawGet(p);
        expect(res.status, p).toBe(200);
        expect(res.body, p).toContain('<base href="/guide/">');
        expect(res.body, p).not.toContain('href="//guide/"');
        expect(res.headers['x-frame-options'], p).toBe('DENY');
      }

      const zhRes = await rawGet('/guide/zh-CN.html');
      expect(zhRes.status).toBe(200);
      expect(zhRes.body).toBe(guideZhHtml);
      expect(zhRes.headers['x-frame-options']).toBe('DENY');

      // Raw wire traversal requests (including literal dot segments) MUST return 404 and never leak parent files
      for (const bad of [
        '/guide/../../etc/passwd',
        '/guide/../secret.txt',
        '/guide/%2e%2e/secret.txt',
        '/guide/..%2f..%2fsecret.txt',
        '/guide/..%5csecret.txt',
        '/guide/%5c..%5csecret.txt',
        '/guide/..%5c..%5csecret.txt',
      ]) {
        const res = await rawGet(bad);
        expect(res.status, bad).toBe(404);
        expect(res.body, bad).not.toContain('TOP_SECRET');
      }

      // Direct helper check for traversal
      expect(indexMod.resolveSafeAssetPath(landingDist, '/guide/../../etc/index.html')).toBeNull();
      expect(indexMod.resolveSafeAssetPath(landingDist, '/guide/..%2findex.html')).toBeNull();
      expect(indexMod.resolveSafeAssetPath(landingDist, '/guide/..%5cindex.html')).toBeNull();

      // Missing deep path preserves existing fallback contract to root landing index.html
      const missing = await rawGet('/guide/nonexistent-subdir');
      expect(missing.status).toBe(200);
      expect(missing.body).toBe(rootHtml);
    } finally {
      await new Promise<void>((res) => httpServer.close(() => res()));
    }
  });
});
