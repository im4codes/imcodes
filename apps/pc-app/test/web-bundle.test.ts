import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAIN_WINDOW_WEB_PREFERENCES } from '../src/security.js';
import {
  allowSelfMediaInPermissionsPolicy,
  buildProtocolBypassRequest,
  createPcAppShell,
  type ProtocolBypassRequestLike,
  type ShellWindowLike,
} from '../src/shell.js';
import type { PcAppIpcMainLike } from '../src/voice-ipc.js';
import {
  APP_CSP_DIRECTIVES,
  APP_PERMISSIONS_POLICY,
  buildAppContentSecurityPolicy,
} from '../../../shared/app-content-security-policy.js';
import {
  DEFAULT_PC_APP_CSP,
  DEFAULT_PC_APP_PERMISSIONS_POLICY,
  PC_APP_WEB_BUNDLE_CHANNELS,
  createPcAppWebBundleController,
  extractZipSafely,
} from '../src/web-bundle.js';

interface ZipEntrySpec {
  name: string;
  data: Buffer | string;
  method?: 0 | 8;
  externalAttr?: number;
  declaredUncompressedSize?: number;
  isDir?: boolean;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const method = entry.isDir ? 0 : (entry.method ?? 8);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const crc = entry.isDir ? 0 : crc32(raw);
    const uncompressedLen = entry.declaredUncompressedSize ?? (entry.isDir ? 0 : raw.length);
    const compressedLen = entry.isDir ? 0 : compressed.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedLen, 18);
    lfh.writeUInt32LE(uncompressedLen, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedLen, 20);
    cdh.writeUInt32LE(uncompressedLen, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE((entry.externalAttr ?? ((entry.isDir ? 0o040755 : 0o100644) << 16)) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function createBundleFetchMock(routes: Record<string, () => Response | Promise<Response>>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    const key = `${method} ${url}`;
    const handler = routes[key] ?? routes[url];
    if (!handler) {
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    }
    return handler();
  }) as typeof fetch;
}

describe('PC App pre-downloaded web bundle manager & protocol serving', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-web-bundle-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('extracts store and deflate zip entries safely and enforces security guards', () => {
    const validZip = buildZipBuffer([
      { name: './', data: '', isDir: true },
      { name: 'index.html', data: '<!doctype html><html><body>v1</body></html>', method: 8 },
      { name: 'assets/app.js', data: 'console.log("ok");', method: 0 },
      { name: 'assets/logo.png', data: Buffer.from([137, 80, 78, 71]), method: 8 },
    ]);
    const outDir = path.join(tempDir, 'ok');
    extractZipSafely(validZip, outDir);
    expect(existsSync(path.join(outDir, 'index.html'))).toBe(true);
    expect(existsSync(path.join(outDir, 'assets', 'app.js'))).toBe(true);
    expect(existsSync(path.join(outDir, 'assets', 'logo.png'))).toBe(true);

    // Rejects Zip-Slip traversal
    expect(() =>
      extractZipSafely(
        buildZipBuffer([
          { name: 'index.html', data: '<html>ok</html>' },
          { name: '../evil.txt', data: 'pwned' },
        ]),
        path.join(tempDir, 'slip'),
      ),
    ).toThrow(/Unsafe zip path segment/);

    // Rejects backslash traversal & absolute entries
    expect(() =>
      extractZipSafely(
        buildZipBuffer([{ name: '..\\evil.txt', data: 'pwned' }]),
        path.join(tempDir, 'backslash'),
      ),
    ).toThrow(/Unsafe zip entry path/);
    expect(() =>
      extractZipSafely(
        buildZipBuffer([{ name: '/etc/passwd', data: 'x' }]),
        path.join(tempDir, 'abs'),
      ),
    ).toThrow(/Absolute zip entry path/);

    // Rejects symlink entry
    expect(() =>
      extractZipSafely(
        buildZipBuffer([
          { name: 'index.html', data: '<html>ok</html>' },
          { name: 'link', data: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0 },
        ]),
        path.join(tempDir, 'symlink'),
      ),
    ).toThrow(/symlink/i);

    // Rejects missing index.html
    expect(() =>
      extractZipSafely(
        buildZipBuffer([{ name: 'assets/only.js', data: '1' }]),
        path.join(tempDir, 'no-index'),
      ),
    ).toThrow(/missing index\.html/);

    // Rejects case-insensitive duplicate collision
    expect(() =>
      extractZipSafely(
        buildZipBuffer([
          { name: 'index.html', data: '<html>a</html>' },
          { name: 'INDEX.HTML', data: '<html>b</html>' },
        ]),
        path.join(tempDir, 'dup'),
      ),
    ).toThrow(/Duplicate or colliding/);

    // Rejects zip bomb lying about uncompressedSize
    expect(() =>
      extractZipSafely(
        buildZipBuffer([
          { name: 'index.html', data: '<html>ok</html>', declaredUncompressedSize: 4 },
        ]),
        path.join(tempDir, 'mismatch-len'),
      ),
    ).toThrow(/size mismatch/i);

    // Rejects cross-platform NTFS/macOS unsafe paths: trailing dot/space, illegal chars, reserved names, Unicode NFKC collision
    for (const badName of ['index.html.', 'index.html ', 'assets/a:b.js', 'assets/a*b.js', 'CON.txt', 'assets/nul.js']) {
      expect(() =>
        extractZipSafely(
          buildZipBuffer([
            { name: 'index.html', data: '<html>ok</html>' },
            { name: badName, data: 'bad' },
          ]),
          path.join(tempDir, `bad-${createHash('sha256').update(badName).digest('hex').slice(0, 8)}`),
        ),
      ).toThrow(/unsafe|reserved/i);
    }
    expect(() =>
      extractZipSafely(
        buildZipBuffer([
          { name: 'index.html', data: '<html>ok</html>' },
          { name: 'assets/caf\u00e9.txt', data: '1' },
          { name: 'assets/cafe\u0301.txt', data: '2' },
        ]),
        path.join(tempDir, 'unicode-dup'),
      ),
    ).toThrow(/Duplicate or colliding/);

    // Keeps shared CSP and Permissions-Policy fallback parity with shared/app-content-security-policy.ts
    expect(DEFAULT_PC_APP_CSP).toBe(buildAppContentSecurityPolicy(APP_CSP_DIRECTIVES));
    expect(DEFAULT_PC_APP_PERMISSIONS_POLICY).toBe(APP_PERMISSIONS_POLICY);
  });

  it('downloads pending bundle in background without mutating active, rejects bad sha256/cross-origin url, and isolates per origin', async () => {
    const originA = 'https://alpha.im.codes';
    const originB = 'https://beta.im.codes';
    const zipV1 = buildZipBuffer([
      { name: 'index.html', data: '<html>v1</html>' },
      { name: 'assets/v1.js', data: 'window.__VER__=1;' },
      { name: 'api/should-never-serve.json', data: '{"fake":true}' },
    ]);
    const zipV2 = buildZipBuffer([
      { name: 'index.html', data: '<html>v2</html>' },
      { name: 'assets/v2.js', data: 'window.__VER__=2;' },
    ]);

    let manifestA = {
      version: 1,
      versionSource: 'ci',
      edition: 'public',
      sha256: sha256Hex(zipV1),
      url: '/api/updates/bundle.zip',
      buildTime: '2026-12-09T10:00:00Z',
    };
    let currentZipA = zipV1;

    const events: string[] = [];
    let bundleDownloadCount = 0;
    const fetchMock = createBundleFetchMock({
      [`GET ${originA}/api/updates/manifest.json`]: () =>
        new Response(JSON.stringify(manifestA), { status: 200 }),
      [`GET ${originA}/api/updates/bundle.zip`]: () => {
        bundleDownloadCount += 1;
        return new Response(new Uint8Array(currentZipA), { status: 200 });
      },
      [`HEAD ${originA}/`]: () =>
        new Response(null, {
          status: 200,
          headers: { 'Content-Security-Policy': "default-src 'self'; frame-src 'self'" },
        }),
      [`GET ${originB}/api/updates/manifest.json`]: () =>
        new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }),
    });

    const controller = createPcAppWebBundleController({
      userDataDir: tempDir,
      fetchImpl: fetchMock,
      cooldownMs: 0,
      sendToRenderer: (_ch, status) => events.push(`${status.origin}:${status.state}`),
    });

    // Stage v1 into pending; active stays null until promoted
    const st1 = await controller.checkAndStageOrigin(originA);
    expect(st1.state).toBe('downloaded');
    expect(st1.version).toBe(1);
    expect(controller.hasActiveBundle(originA)).toBe(false);
    expect(controller.resolveBundleAsset(originA, '/')).toBeNull();

    // Repeat check when pending already matches does not re-download
    const st1Repeat = await controller.checkAndStageOrigin(originA);
    expect(st1Repeat.state).toBe('downloaded');
    expect(bundleDownloadCount).toBe(1);

    // Promote v1 -> active
    expect(controller.promotePendingForOrigin(originA)).toBe(true);
    expect(controller.hasActiveBundle(originA)).toBe(true);
    const rootAsset = controller.resolveBundleAsset(originA, '/');
    expect(rootAsset?.isHtml).toBe(true);
    expect(rootAsset?.cspHeader).toBe("default-src 'self'; frame-src 'self'");
    expect(controller.resolveBundleAsset(originA, '/assets/v1.js')?.isImmutable).toBe(true);
    // Server routes and missing paths must never resolve from local bundle
    expect(controller.resolveBundleAsset(originA, '/api/should-never-serve.json')).toBeNull();
    expect(controller.resolveBundleAsset(originA, '/open')).toBeNull();
    expect(controller.resolveBundleAsset(originA, '/doc-share/123')).toBeNull();
    expect(controller.resolveBundleAsset(originA, '/assets/missing.js')).toBeNull();

    // Reject symlinks planted directly inside active dir
    const originDir = path.join(tempDir, 'web-bundles', readdirSync(path.join(tempDir, 'web-bundles'))[0]!);
    const activeDirName = JSON.parse(
      readFileSync(path.join(originDir, 'state.json'), 'utf8'),
    ).active.dirName;
    symlinkSync('/etc/passwd', path.join(originDir, activeDirName, 'evil-link.txt'));
    expect(controller.resolveBundleAsset(originA, '/evil-link.txt')).toBeNull();

    // Cross-origin bundle URL in manifest is rejected (treated unavailable), active v1 stays intact
    manifestA = { ...manifestA, version: 2, sha256: sha256Hex(zipV2), url: 'https://evil.example.com/bundle.zip' };
    const stCross = await controller.checkAndStageOrigin(originA);
    expect(stCross.state).toBe('unavailable');
    expect(controller.resolveBundleAsset(originA, '/assets/v1.js')).not.toBeNull();

    // SHA-256 mismatch leaves active v1 untouched and cleans temp zip
    manifestA = {
      ...manifestA,
      version: 2,
      sha256: 'f'.repeat(64),
      url: '/api/updates/bundle.zip',
    };
    currentZipA = zipV2;
    const stBadHash = await controller.checkAndStageOrigin(originA);
    expect(stBadHash.state).toBe('error');
    expect(stBadHash.error).toMatch(/SHA-256/i);
    expect(readdirSync(originDir).some((f) => f.endsWith('.zip'))).toBe(false);
    expect(controller.resolveBundleAsset(originA, '/assets/v1.js')).not.toBeNull();

    // Valid v2 downloads into pending while active v1 stays intact mid-session
    manifestA = { ...manifestA, sha256: sha256Hex(zipV2) };
    const st2 = await controller.checkAndStageOrigin(originA);
    expect(st2.state).toBe('downloaded');
    expect(st2.pendingVersion).toBe(2);
    expect(st2.activeVersion).toBe(1);
    expect(controller.resolveBundleAsset(originA, '/assets/v1.js')).not.toBeNull();
    expect(controller.resolveBundleAsset(originA, '/assets/v2.js')).toBeNull();

    // Promote v2 -> active cleans old v1 dir and switches active files
    expect(controller.promotePendingForOrigin(originA)).toBe(true);
    expect(controller.resolveBundleAsset(originA, '/assets/v2.js')).not.toBeNull();
    expect(controller.resolveBundleAsset(originA, '/assets/v1.js')).toBeNull();

    // Server B without manifest returns unavailable and never shares originA cache
    const stB = await controller.checkAndStageOrigin(originB);
    expect(stB.state).toBe('unavailable');
    expect(controller.hasActiveBundle(originB)).toBe(false);
    expect(events.some((e) => e.startsWith(`${originA}:downloaded`))).toBe(true);
  });

  it('wires session.protocol.handle, reload promotion, Cmd+Shift+R force-reload bypass, and did-fail-load recovery in shell.ts', async () => {
    const origin = 'https://desk.im.codes';
    const zipV1 = buildZipBuffer([
      { name: 'index.html', data: '<!doctype html><html><body>bundle-v1</body></html>' },
      { name: 'assets/main.js', data: 'console.log("bundle-v1");' },
    ]);
    const zipV2 = buildZipBuffer([
      { name: 'index.html', data: '<!doctype html><html><body>bundle-v2</body></html>' },
      { name: 'assets/main.js', data: 'console.log("bundle-v2");' },
    ]);

    let manifest = {
      version: 1,
      versionSource: 'ci',
      edition: 'public',
      sha256: sha256Hex(zipV1),
      url: '/api/updates/bundle.zip',
      buildTime: '2026-12-09T11:00:00Z',
    };
    let zipPayload = zipV1;

    const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
    const sessionFetchCalls: Array<{ url: string; method: string; bypass: boolean }> = [];
    const sessionFetchMock = vi.fn(async (input: Request | string, init?: { bypassCustomProtocolHandlers?: boolean }) => {
      const req = typeof input === 'string' ? new Request(input) : input;
      sessionFetchCalls.push({
        url: req.url,
        method: req.method,
        bypass: Boolean(init?.bypassCustomProtocolHandlers),
      });
      return new Response('live-network', {
        status: 200,
        headers: { 'Set-Cookie': 'rcc_session=abc; HttpOnly' },
      });
    });

    const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const ipcMain: PcAppIpcMainLike = {
      handle: (channel, listener) => {
        ipcHandlers.set(channel, listener);
      },
      removeHandler: (channel) => {
        ipcHandlers.delete(channel);
      },
    };

    const webContentsEmitter = new EventEmitter();
    let currentUrl = '';
    const mainFrame = { url: origin, parent: null };
    const reloadSpy = vi.fn();
    const reloadIgnoringCacheSpy = vi.fn();
    const sentEvents: Array<{ channel: string; payload: unknown }> = [];
    const menuItems: Array<{ id?: string; click?: () => void }> = [];

    const win: ShellWindowLike = {
      isDestroyed: () => false,
      on: vi.fn(),
      loadURL: async (nextUrl: string) => {
        currentUrl = nextUrl;
      },
      webContents: Object.assign(webContentsEmitter, {
        getURL: () => currentUrl,
        mainFrame,
        setWindowOpenHandler: vi.fn(),
        reload: reloadSpy,
        reloadIgnoringCache: reloadIgnoringCacheSpy,
        toggleDevTools: vi.fn(),
        send: (channel: string, payload: unknown) => {
          sentEvents.push({ channel, payload });
        },
        session: Object.assign(new EventEmitter(), {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          protocol: {
            handle: (scheme: string, handler: (req: Request) => Response | Promise<Response>) => {
              protocolHandlers.set(scheme, handler);
            },
          },
          fetch: sessionFetchMock,
        }),
      }),
    };

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain,
      webBundleDeps: {
        cooldownMs: 0,
        fetchImpl: createBundleFetchMock({
          [`GET ${origin}/api/updates/manifest.json`]: () =>
            new Response(JSON.stringify(manifest), { status: 200 }),
          [`GET ${origin}/api/updates/bundle.zip`]: () =>
            new Response(new Uint8Array(zipPayload), { status: 200 }),
          [`HEAD ${origin}/`]: () =>
            new Response(null, {
              status: 200,
              headers: { 'Content-Security-Policy': "default-src 'self'; frame-src 'self'" },
            }),
        }),
      },
      createMainWindow: () => win,
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        menuItems.length = 0;
        const walk = (items: Array<{ id?: string; click?: () => void; submenu?: unknown[] }>) => {
          for (const item of items) {
            menuItems.push(item);
            if (Array.isArray(item.submenu)) walk(item.submenu as typeof items);
          }
        };
        walk(template as Array<{ id?: string; click?: () => void; submenu?: unknown[] }>);
      },
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      promptAddServer: vi.fn(async () => null),
    });

    await shell.addAndSelectServer(origin, 'Desk');
    expect(protocolHandlers.has('https')).toBe(true);
    expect(protocolHandlers.has('http')).toBe(true);

    // First load triggers background stage of v1
    webContentsEmitter.emit('did-finish-load');
    await vi.waitFor(() => {
      expect(shell.webBundle.getStatus(origin).state).toBe('downloaded');
    });
    expect(sentEvents.some((e) => e.channel === PC_APP_WEB_BUNDLE_CHANNELS.event)).toBe(true);

    // Mid-session before reload: active is still null, so protocol handler passes through to network
    const httpsHandler = protocolHandlers.get('https')!;
    const liveHtmlRes = await httpsHandler(new Request(`${origin}/`));
    expect(await liveHtmlRes.text()).toBe('live-network');
    expect(sessionFetchCalls.at(-1)?.bypass).toBe(true);

    // Triggering menu Reload promotes pending v1 -> active BEFORE reload()
    const reloadItem = menuItems.find((m) => m.id === 'view:reload');
    reloadItem?.click?.();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(shell.webBundle.hasActiveBundle(origin)).toBe(true);

    // Now `/` and `/assets/main.js` serve directly from local disk with CSP + loopback frame-src!
    const localHtmlRes = await httpsHandler(new Request(`${origin}/`));
    expect(await localHtmlRes.text()).toContain('bundle-v1');
    expect(localHtmlRes.headers.get('content-security-policy')).toContain('http://127.0.0.1:*');
    const localJsRes = await httpsHandler(new Request(`${origin}/assets/main.js`));
    expect(await localJsRes.text()).toContain('bundle-v1');
    expect(localJsRes.headers.get('cache-control')).toContain('immutable');

    // `/api/*`, POST, and other origins ALWAYS pass through via session.fetch with bypassCustomProtocolHandlers
    await httpsHandler(new Request(`${origin}/api/auth/user/me`));
    expect(sessionFetchCalls.at(-1)).toEqual({
      url: `${origin}/api/auth/user/me`,
      method: 'GET',
      bypass: true,
    });
    await httpsHandler(new Request(`${origin}/`, { method: 'POST', body: 'x' }));
    expect(sessionFetchCalls.at(-1)?.method).toBe('POST');
    await httpsHandler(new Request('https://other.example.com/'));
    expect(sessionFetchCalls.at(-1)?.url).toBe('https://other.example.com/');

    // Force Reload (Cmd+Shift+R) bypasses local active bundle until next did-finish-load
    const forceReloadItem = menuItems.find((m) => m.id === 'view:force-reload');
    forceReloadItem?.click?.();
    expect(reloadIgnoringCacheSpy).toHaveBeenCalledTimes(1);
    const forcedRes = await httpsHandler(new Request(`${origin}/`));
    expect(await forcedRes.text()).toBe('live-network');
    webContentsEmitter.emit('did-finish-load');
    const restoredRes = await httpsHandler(new Request(`${origin}/`));
    expect(await restoredRes.text()).toContain('bundle-v1');

    // Stage v2 in background, then apply via trusted IPC applyAndReload
    manifest = { ...manifest, version: 2, sha256: sha256Hex(zipV2) };
    zipPayload = zipV2;
    await shell.webBundle.checkAndStageOrigin(origin, { force: true });
    expect(shell.webBundle.getStatus(origin).pendingVersion).toBe(2);

    const untrustedApply = await ipcHandlers.get(PC_APP_WEB_BUNDLE_CHANNELS.applyAndReload)?.({
      sender: {},
    });
    expect(untrustedApply).toEqual({ ok: false });

    const trustedApply = await ipcHandlers.get(PC_APP_WEB_BUNDLE_CHANNELS.applyAndReload)?.({
      sender: win.webContents,
      senderFrame: mainFrame,
    });
    expect(trustedApply).toEqual({ ok: true });
    expect(reloadSpy).toHaveBeenCalledTimes(2);
    const v2HtmlRes = await httpsHandler(new Request(`${origin}/`));
    expect(await v2HtmlRes.text()).toContain('bundle-v2');

    // ERR_ABORTED (-3) or subframe did-fail-load does NOT invalidate active bundle
    webContentsEmitter.emit('did-fail-load', {}, -3, 'ERR_ABORTED', `${origin}/`, true);
    webContentsEmitter.emit('did-fail-load', {}, -2, 'ERR_FAILED', `${origin}/sub`, false);
    expect(shell.webBundle.hasActiveBundle(origin)).toBe(true);

    // Main-frame load failure invalidates broken active bundle cleanly
    webContentsEmitter.emit('did-fail-load', {}, -2, 'ERR_FAILED', `${origin}/`, true);
    expect(shell.webBundle.hasActiveBundle(origin)).toBe(false);

    // P0 #4 counterexample: during Force Reload, ignored subframe/aborted/other-origin did-fail-load must NOT clear bypass!
    await shell.webBundle.checkAndStageOrigin(origin, { force: true });
    reloadItem?.click?.();
    expect(await (await httpsHandler(new Request(`${origin}/`))).text()).toContain('bundle-v2');
    forceReloadItem?.click?.();
    webContentsEmitter.emit('did-fail-load', {}, -2, 'ERR_FAILED', `${origin}/subframe`, false);
    webContentsEmitter.emit('did-fail-load', {}, -3, 'ERR_ABORTED', `${origin}/`, true);
    webContentsEmitter.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'https://other.im.codes/', true);
    expect(await (await httpsHandler(new Request(`${origin}/`))).text()).toBe('live-network');
    expect(await (await httpsHandler(new Request(`${origin}/assets/main.js`))).text()).toBe('live-network');
    webContentsEmitter.emit('did-finish-load');
    expect(await (await httpsHandler(new Request(`${origin}/`))).text()).toContain('bundle-v2');

    // P0 #1 counterexample: fallback refresh when no pending bundle is staged bypasses & invalidates stale active bundle
    const fallbackApply = await ipcHandlers.get(PC_APP_WEB_BUNDLE_CHANNELS.applyAndReload)?.({
      sender: win.webContents,
      senderFrame: mainFrame,
    }, { bypassActiveIfNoPending: true });
    expect(fallbackApply).toEqual({ ok: true });
    expect(reloadIgnoringCacheSpy).toHaveBeenCalledTimes(3);
    expect(shell.webBundle.hasActiveBundle(origin)).toBe(false);
    expect(await (await httpsHandler(new Request(`${origin}/`))).text()).toBe('live-network');

    await shell.dispose();
  });

  it('rejects HTTP redirects across manifest/bundle/HEAD, enforces fallback CSP when HEAD fails, and survives state write failures', async () => {
    const origin = 'https://secure.im.codes';
    const zipV1 = buildZipBuffer([
      { name: 'index.html', data: '<html>v1</html>' },
      { name: 'assets/v1.js', data: 'console.log(1);' },
    ]);
    const zipV2 = buildZipBuffer([
      { name: 'index.html', data: '<html>v2</html>' },
    ]);
    const manifestV1 = {
      version: 1,
      versionSource: 'ci',
      edition: 'public',
      sha256: sha256Hex(zipV1),
      url: '/api/updates/bundle.zip',
    };
    const manifestV2 = {
      version: 2,
      versionSource: 'ci',
      edition: 'public',
      sha256: sha256Hex(zipV2),
      url: '/api/updates/bundle.zip',
    };

    let mode: 'ok-no-csp' | 'redirect-manifest' | 'redirect-bundle' | 'v2' = 'ok-no-csp';
    const redirectHeaders = new Map<string, string>();
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === `${origin}/api/updates/manifest.json`) {
        if (mode === 'redirect-manifest') {
          return new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/m.json' } });
        }
        return new Response(JSON.stringify(mode === 'v2' ? manifestV2 : manifestV1), { status: 200 });
      }
      if (url === `${origin}/api/updates/bundle.zip`) {
        if (mode === 'redirect-bundle') {
          return new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/b.zip' } });
        }
        return new Response(new Uint8Array(mode === 'v2' ? zipV2 : zipV1), { status: 200 });
      }
      if (method === 'HEAD' && url === `${origin}/`) {
        redirectHeaders.set('head', '500');
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
    let currentUrl = '';
    const win: ShellWindowLike = {
      isDestroyed: () => false,
      on: vi.fn(),
      loadURL: async (nextUrl: string) => {
        currentUrl = nextUrl;
      },
      webContents: Object.assign(new EventEmitter(), {
        getURL: () => currentUrl,
        setWindowOpenHandler: vi.fn(),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        session: Object.assign(new EventEmitter(), {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          protocol: {
            handle: (scheme: string, handler: (req: Request) => Response | Promise<Response>) => {
              protocolHandlers.set(scheme, handler);
            },
          },
          fetch: vi.fn(async () => new Response('live', { status: 200 })),
        }),
      }),
    };

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      webBundleDeps: { cooldownMs: 0, fetchImpl: fetchMock },
      createMainWindow: () => win,
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      promptAddServer: vi.fn(async () => null),
    });

    await shell.addAndSelectServer(origin, 'Secure');
    // HEAD 500 still captures authoritative DEFAULT_PC_APP_CSP fallback
    const staged = await shell.webBundle.checkAndStageOrigin(origin);
    expect(staged.state).toBe('downloaded');
    expect(redirectHeaders.get('head')).toBe('500');
    await shell.selectServer(origin);
    const httpsHandler = protocolHandlers.get('https')!;
    const htmlRes = await httpsHandler(new Request(`${origin}/`));
    expect(await htmlRes.text()).toBe('<html>v1</html>');
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(htmlRes.headers.get('content-security-policy')).toContain('http://127.0.0.1:*');

    // Redirect on manifest & redirect on bundle both fail safely without disturbing active v1
    mode = 'redirect-manifest';
    expect((await shell.webBundle.checkAndStageOrigin(origin)).state).toBe('unavailable');
    expect(shell.webBundle.resolveBundleAsset(origin, '/assets/v1.js')).not.toBeNull();

    mode = 'redirect-bundle';
    // Fake new version manifest by temporarily staging via a v2 manifest + 302 zip response
    const v2FetchController = createPcAppWebBundleController({
      userDataDir: tempDir,
      cooldownMs: 0,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual');
        const url = typeof input === 'string' ? input : input.toString();
        if (url === `${origin}/api/updates/manifest.json`) {
          return new Response(JSON.stringify(manifestV2), { status: 200 });
        }
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/b.zip' } });
      }) as typeof fetch,
    });
    const redirZipStatus = await v2FetchController.checkAndStageOrigin(origin);
    expect(redirZipStatus.state).toBe('error');
    expect(redirZipStatus.error).toMatch(/redirect/i);
    expect(shell.webBundle.resolveBundleAsset(origin, '/assets/v1.js')).not.toBeNull();

    // P0 #6 counterexample: state write failure during promotion/staging never throws or breaks startup/active v1
    mode = 'v2';
    expect((await shell.webBundle.checkAndStageOrigin(origin)).state).toBe('downloaded');
    const originDir = path.join(tempDir, 'web-bundles', readdirSync(path.join(tempDir, 'web-bundles'))[0]!);
    const statePath = path.join(originDir, 'state.json');
    const savedStateText = readFileSync(statePath, 'utf8');
    // Replace state.json with a directory so atomic renameSync(tmp, state.json) throws EISDIR reliably even as root
    rmSync(statePath);
    mkdirSync(statePath);
    expect(shell.webBundle.promotePendingForOrigin(origin)).toBe(false);
    await expect(shell.selectServer(origin)).resolves.toBe(origin);
    expect((await shell.webBundle.checkAndStageOrigin(origin)).state).toBe('error');

    // Restore state.json and confirm original active v1 directory was NEVER deleted
    rmSync(statePath, { recursive: true, force: true });
    writeFileSync(statePath, savedStateText);
    expect(shell.webBundle.resolveBundleAsset(origin, '/assets/v1.js')).not.toBeNull();

    await shell.dispose();
  });

  it('restores Origin from initiatorOrigin on bypassed mutations without spoofing cross-origin or breaking GET/navigate/no-cors', async () => {
    const origin = 'https://app.example.com';
    const crossOrigin = 'https://other.example.net';

    // 1. Same-origin POST with JSON body, Cookie, and X-CSRF-Token
    const sameOriginPost = Object.assign(
      new Request(`${origin}/api/invites/accept`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'imcodes_session=abc',
          'X-CSRF-Token': 'tok-123',
        },
        body: JSON.stringify({ id: 'inv_1' }),
        credentials: 'include',
        redirect: 'manual',
      }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;

    const forwardedPost = buildProtocolBypassRequest(sameOriginPost);
    expect(forwardedPost).not.toBe(sameOriginPost);
    expect(forwardedPost.headers.get('origin')).toBe(origin);
    expect(forwardedPost.headers.get('cookie')).toBe('imcodes_session=abc');
    expect(forwardedPost.headers.get('x-csrf-token')).toBe('tok-123');
    expect(forwardedPost.credentials).toBe('include');
    expect(forwardedPost.redirect).toBe('manual');
    expect(await forwardedPost.text()).toBe('{"id":"inv_1"}');

    // 2. Empty POST (body === null), PUT, PATCH, DELETE
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const emptyReq = Object.assign(
        new Request(`${origin}/api/item`, { method }),
        { initiatorOrigin: origin },
      ) as ProtocolBypassRequestLike;
      const built = buildProtocolBypassRequest(emptyReq);
      expect(built.headers.get('origin')).toBe(origin);
      expect(built.body).toBeNull();
    }

    // 3. Streaming ReadableStream body under mode='no-cors' and mode='navigate' must not throw
    for (const mode of ['no-cors', 'navigate'] as const) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('stream=1'));
          controller.close();
        },
      });
      const req = Object.defineProperties(
        new Request(`${origin}/api/form`, {
          method: 'POST',
          body: stream,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' }),
        {
          mode: { value: mode, configurable: true },
          initiatorOrigin: { value: origin, configurable: true },
        },
      ) as ProtocolBypassRequestLike;
      const built = buildProtocolBypassRequest(req);
      expect(built.headers.get('origin')).toBe(origin);
      expect(await built.text()).toBe('stream=1');
    }

    // 4. FormData POST
    const form = new FormData();
    form.append('name', 'hello');
    const formReq = Object.assign(
      new Request(`${origin}/api/upload`, { method: 'POST', body: form }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;
    const builtForm = buildProtocolBypassRequest(formReq);
    expect(builtForm.headers.get('origin')).toBe(origin);
    expect((await builtForm.formData()).get('name')).toBe('hello');

    // 5. Cross-origin iframe POST preserves cross initiatorOrigin (never spoofed to target origin)
    const crossPost = Object.assign(
      new Request(`${origin}/api/invites/accept`, { method: 'POST', body: 'x' }),
      { initiatorOrigin: crossOrigin },
    ) as ProtocolBypassRequestLike;
    const builtCross = buildProtocolBypassRequest(crossPost);
    expect(builtCross.headers.get('origin')).toBe(crossOrigin);

    // 6. Sandboxed / opaque 'null' initiator preserves 'null' (never rewritten to target origin)
    const opaquePost = Object.assign(
      new Request(`${origin}/api/invites/accept`, { method: 'POST', body: 'x' }),
      { initiatorOrigin: 'null' },
    ) as ProtocolBypassRequestLike;
    const builtOpaque = buildProtocolBypassRequest(opaquePost);
    expect(builtOpaque.headers.get('origin')).toBe('null');

    // 7. Existing Origin header, missing initiatorOrigin, GET, and HEAD pass through unchanged
    const existingOrigin = Object.assign(
      new Request(`${origin}/api/invites/accept`, {
        method: 'POST',
        headers: { Origin: 'https://explicit.example.org' },
      }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(existingOrigin)).toBe(existingOrigin);

    const missingInitiator = new Request(`${origin}/api/invites/accept`, {
      method: 'POST',
    }) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(missingInitiator)).toBe(missingInitiator);

    const getCross = Object.assign(
      new Request(`${crossOrigin}/frame`, { method: 'GET', mode: 'cors' }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(getCross)).toBe(getCross);

    const headReq = Object.assign(
      new Request(`${origin}/health`, { method: 'HEAD' }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(headReq)).toBe(headReq);

    // 8. OPTIONS preflight: cross-origin restores Origin, same-origin passes through
    const optionsCross = Object.assign(
      new Request(`${origin}/api/item`, { method: 'OPTIONS' }),
      { initiatorOrigin: crossOrigin },
    ) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(optionsCross).headers.get('origin')).toBe(crossOrigin);

    const optionsSame = Object.assign(
      new Request(`${origin}/api/item`, { method: 'OPTIONS' }),
      { initiatorOrigin: origin },
    ) as ProtocolBypassRequestLike;
    expect(buildProtocolBypassRequest(optionsSame)).toBe(optionsSame);

    // 9. Integration through createPcAppShell's protocol.handle('https', ...)
    const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
    const sessionFetch = vi.fn(async (_req: Request, _opts?: unknown) => new Response('ok', { status: 200 }));
    const win: ShellWindowLike = {
      isDestroyed: () => false,
      on: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: Object.assign(new EventEmitter(), {
        getURL: () => `${origin}/`,
        setWindowOpenHandler: vi.fn(),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        session: Object.assign(new EventEmitter(), {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          protocol: {
            handle: (scheme: string, handler: (req: Request) => Response | Promise<Response>) => {
              protocolHandlers.set(scheme, handler);
            },
          },
          fetch: sessionFetch,
        }),
      }),
    };

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: () => win,
      createPromptWindow: () => {
        throw new Error('unused');
      },
      createIpcMain: () => ({ handle: vi.fn(), removeHandler: vi.fn() }) as unknown as PcAppIpcMainLike,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      promptAddServer: vi.fn(async () => null),
      registerShortcuts: false,
      allowInsecureHttp: false,
      webBundleDeps: {
        cooldownMs: 0,
        fetchImpl: vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
      },
    });

    await shell.addAndSelectServer(origin, 'Test');
    const httpsHandler = protocolHandlers.get('https');
    expect(httpsHandler).toBeDefined();

    await httpsHandler!(
      Object.assign(
        new Request(`${origin}/api/invites/accept`, {
          method: 'POST',
          headers: { Cookie: 'imcodes_session=s1', 'X-CSRF-Token': 'c1' },
          body: '{}',
        }),
        { initiatorOrigin: origin },
      ),
    );
    expect(sessionFetch).toHaveBeenCalledTimes(1);
    const [forwarded1, opts1] = sessionFetch.mock.calls[0]!;
    expect(forwarded1.headers.get('origin')).toBe(origin);
    expect(forwarded1.headers.get('cookie')).toBe('imcodes_session=s1');
    expect(forwarded1.headers.get('x-csrf-token')).toBe('c1');
    expect(opts1).toEqual({ bypassCustomProtocolHandlers: true });

    await httpsHandler!(
      Object.assign(
        new Request(`${origin}/api/invites/accept`, { method: 'POST', body: '{}' }),
        { initiatorOrigin: crossOrigin },
      ),
    );
    expect(sessionFetch).toHaveBeenCalledTimes(2);
    const [forwarded2] = sessionFetch.mock.calls[1]!;
    expect(forwarded2.headers.get('origin')).toBe(crossOrigin);

    await shell.dispose();
  });

  it('allows self camera/microphone in Permissions-Policy for local bundle HTML and active trusted mainFrame headers only', async () => {
    // 1. Pure directive upgrader matrix
    expect(allowSelfMediaInPermissionsPolicy('camera=(), microphone=(), geolocation=()')).toBe(
      'camera=(self), microphone=(self), geolocation=()',
    );
    expect(allowSelfMediaInPermissionsPolicy('Camera = (), MICROPHONE = ( ), geolocation=()')).toBe(
      'camera=(self), microphone=(self), geolocation=()',
    );
    expect(
      allowSelfMediaInPermissionsPolicy('microphone=(self "https://example.com"), camera=(self), geolocation=()'),
    ).toBe('microphone=(self "https://example.com"), camera=(self), geolocation=()');
    expect(allowSelfMediaInPermissionsPolicy('microphone=*, camera=*, geolocation=()')).toBe(
      'microphone=*, camera=*, geolocation=()',
    );
    expect(allowSelfMediaInPermissionsPolicy('x-microphone=(), my-camera=(), geolocation=()')).toBe(
      'x-microphone=(), my-camera=(), geolocation=()',
    );
    expect(allowSelfMediaInPermissionsPolicy('camera=(),microphone=(),fullscreen=(self "https://a.example")')).toBe(
      'camera=(self), microphone=(self), fullscreen=(self "https://a.example")',
    );
    expect(allowSelfMediaInPermissionsPolicy('')).toBe('');
    expect(allowSelfMediaInPermissionsPolicy('   ')).toBe('   ');

    // 2. Local cached Web Bundle HTML serves DEFAULT_PC_APP_PERMISSIONS_POLICY
    const origin = 'https://media.im.codes';
    const untrustedOrigin = 'https://evil.example';
    const zipBuf = buildZipBuffer([{ name: 'index.html', data: '<html><body>ok</body></html>' }]);
    const manifest = {
      version: 1,
      versionSource: 'ci',
      edition: 'public',
      sha256: sha256Hex(zipBuf),
      url: '/api/updates/bundle.zip',
    };
    const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
    type HeadersHandler = (
      details: { url: string; resourceType?: string; responseHeaders?: Record<string, string | string[]> },
      cb: (result: { responseHeaders?: Record<string, string | string[]> }) => void,
    ) => void;
    let headersHandler: HeadersHandler | null = null;
    const win: ShellWindowLike = {
      isDestroyed: () => false,
      on: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: Object.assign(new EventEmitter(), {
        getURL: () => `${origin}/`,
        setWindowOpenHandler: vi.fn(),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        session: Object.assign(new EventEmitter(), {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          protocol: {
            handle: (scheme: string, handler: (req: Request) => Response | Promise<Response>) => {
              protocolHandlers.set(scheme, handler);
            },
          },
          webRequest: {
            onHeadersReceived: (handler: HeadersHandler) => {
              headersHandler = handler;
            },
          },
          fetch: vi.fn(async () => new Response('bypass', { status: 200 })),
        }),
      }),
    };
    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: () => win,
      createPromptWindow: () => { throw new Error('unused'); },
      createIpcMain: () => ({ handle: vi.fn(), removeHandler: vi.fn() }) as unknown as PcAppIpcMainLike,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      promptAddServer: vi.fn(async () => null),
      registerShortcuts: false,
      allowInsecureHttp: false,
      webBundleDeps: {
        cooldownMs: 0,
        fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/api/updates/manifest.json')) {
            return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (url.endsWith('/api/updates/bundle.zip')) {
            return new Response(new Uint8Array(zipBuf), { status: 200 });
          }
          return new Response(null, { status: 200, headers: { 'content-security-policy': DEFAULT_PC_APP_CSP } });
        }) as unknown as typeof fetch,
      },
    });

    await shell.addAndSelectServer(origin, 'Media');
    await shell.webBundle.checkAndStageOrigin(origin, { force: true });
    expect(shell.webBundle.promotePendingForOrigin(origin)).toBe(true);

    const localRes = await protocolHandlers.get('https')!(new Request(`${origin}/`, { method: 'GET' }));
    expect(localRes.status).toBe(200);
    expect(localRes.headers.get('Permissions-Policy')).toBe(DEFAULT_PC_APP_PERMISSIONS_POLICY);

    // 3. onHeadersReceived upgrades old server response headers ONLY for active trusted mainFrame
    expect(headersHandler).not.toBeNull();
    let captured: { responseHeaders?: Record<string, string | string[]> } = {};
    headersHandler!(
      {
        url: `${origin}/`,
        resourceType: 'mainFrame',
        responseHeaders: {
          'Permissions-Policy': ['camera=(), microphone=(), geolocation=()'],
          'content-security-policy': "default-src 'self'",
        },
      },
      (res) => { captured = res; },
    );
    expect(captured.responseHeaders?.['Permissions-Policy']).toEqual([
      'camera=(self), microphone=(self), geolocation=()',
    ]);
    expect(captured.responseHeaders?.['content-security-policy']).toContain('frame-src');

    // Lowercase string header variant
    captured = {};
    headersHandler!(
      {
        url: `${origin}/settings`,
        resourceType: 'mainFrame',
        responseHeaders: { 'permissions-policy': 'camera=(), microphone=(), geolocation=()' },
      },
      (res) => { captured = res; },
    );
    expect(captured.responseHeaders?.['permissions-policy']).toBe(
      'camera=(self), microphone=(self), geolocation=()',
    );

    // subFrame must NOT be rewritten
    captured = {};
    headersHandler!(
      {
        url: `${origin}/embed`,
        resourceType: 'subFrame',
        responseHeaders: { 'Permissions-Policy': ['camera=(), microphone=(), geolocation=()'] },
      },
      (res) => { captured = res; },
    );
    expect(captured.responseHeaders).toBeUndefined();

    // Untrusted origin must NOT be rewritten
    captured = {};
    headersHandler!(
      {
        url: `${untrustedOrigin}/`,
        resourceType: 'mainFrame',
        responseHeaders: { 'Permissions-Policy': ['camera=(), microphone=(), geolocation=()'] },
      },
      (res) => { captured = res; },
    );
    expect(captured.responseHeaders).toBeUndefined();

    await shell.dispose();
  });
});
