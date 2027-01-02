import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployMiniAppToTargetServer } from '../src/api/mini-apps.js';
import * as apiBase from '../src/api.js';

describe('deployMiniAppToTargetServer real client flow', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('downloads ephemeral backup (?ephemeral=1), base64-encodes it, and posts to /api/mini-apps/deploy?serverId=<target>', async () => {
    vi.spyOn(apiBase, 'getApiBaseUrl').mockReturnValue('https://api.test.local');
    vi.spyOn(apiBase, 'getApiKey').mockReturnValue('tok-owner');

    const rawBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x11, 0x22, 0x33]);
    const calls: Array<{ url: string; method: string; body: string | null }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : null });
      if (url.includes('/backup?')) {
        return new Response(rawBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="demo.tar.gz"' },
        });
      }
      if (url.includes('/deploy?')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            appId: 'demo',
            upgraded: false,
            preservedData: true,
            fileCount: 2,
            bookmarkId: 'bm-web-1',
            bookmarkSynced: true,
            runtime: { id: 'demo', state: 'healthy', port: 18422, pid: 100 },
            manifest: { id: 'demo', port: 18422 },
            deployedAt: 1700000000000,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const result = await deployMiniAppToTargetServer('srv-src', 'demo', 'srv-target', {
      preserveData: true,
      autoStart: true,
      pinned: true,
      startImmediately: true,
    });

    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toBe('https://api.test.local/api/mini-apps/demo/backup?serverId=srv-src&ephemeral=1');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[1]!.url).toBe('/api/mini-apps/deploy?serverId=srv-target');
    expect(calls[1]!.method).toBe('POST');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      appId: 'demo',
      archiveBase64: btoa(String.fromCharCode(...rawBytes)),
      preserveData: true,
      autoStart: true,
      pinned: true,
      startImmediately: true,
    });
    expect(result.bookmarkId).toBe('bm-web-1');
    expect(result.bookmarkSynced).toBe(true);
  });
});
