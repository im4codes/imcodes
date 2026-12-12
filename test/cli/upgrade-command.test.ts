import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../../src/cli.js';

const mocks = vi.hoisted(() => ({
  loadCredentials: vi.fn(),
  inspectRuntime: vi.fn(),
  upgradeBundled: vi.fn(),
  fallback: vi.fn(),
  upgradePosix: vi.fn(),
  upgradeWindows: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock('../../src/bind/bind-flow.js', () => ({
  bindFlow: vi.fn(),
  loadCredentials: mocks.loadCredentials,
}));
vi.mock('../../src/daemon/daemon-runtime-upgrade.js', () => ({
  inspectDaemonRuntimeMode: mocks.inspectRuntime,
  resolveLegacyNpmCliFallback: mocks.fallback,
  upgradeBundledDaemonRuntime: mocks.upgradeBundled,
}));
vi.mock('../../src/cli/upgrade-detached.js', () => ({
  runDetachedPosixUpgrade: mocks.upgradePosix,
  runDetachedWindowsUpgrade: mocks.upgradeWindows,
}));
vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execSync: mocks.execSync,
}));

const devVersion = '2026.12.9001-dev.9000';
const stableVersion = '2026.12.9001';
const proxyUrl = 'https://proxy.example.com:8443/relay/';
const nativeFetch = globalThis.fetch;
const fetchHealth = vi.fn<typeof fetch>();
const platformProperty = Object.getOwnPropertyDescriptor(process, 'platform')!;
const packagedEntry = createRequire(import.meta.url).resolve('commander');
let oldEntry: string;

function usePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...platformProperty, value: platform });
}

const upgrade = (...args: string[]) => createProgram().parseAsync(['node', 'imcodes', 'upgrade', ...args]);

beforeEach(() => {
  vi.resetAllMocks();
  oldEntry = process.argv[1];
  process.argv[1] = packagedEntry;
  usePlatform('darwin');
  mocks.loadCredentials.mockResolvedValue({ workerUrl: proxyUrl, token: 'fixture-binding-token' });
  mocks.inspectRuntime.mockReturnValue({ mode: 'legacy_cli' });
  mocks.upgradePosix.mockResolvedValue(0);
  mocks.upgradeWindows.mockResolvedValue(0);
  fetchHealth.mockImplementation(async () => Response.json({ ok: true, appVersion: devVersion }));
  vi.stubGlobal('fetch', fetchHealth);
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit:${code}`); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.argv[1] = oldEntry;
  Object.defineProperty(process, 'platform', platformProperty);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('imcodes upgrade target selection', () => {
  it.each([
    ['darwin', devVersion, 'upgradePosix'],
    ['win32', stableVersion, 'upgradeWindows'],
  ] as const)('pins the bound server version on %s before handing off to the installer', async (platform, target, installer) => {
    usePlatform(platform);
    fetchHealth.mockResolvedValueOnce(Response.json({ ok: true, appVersion: target }));

    await expect(upgrade()).rejects.toThrow('exit:0');
    expect(fetchHealth).toHaveBeenCalledExactlyOnceWith(
      new URL('health', proxyUrl),
      { cache: 'no-store', redirect: 'error', credentials: 'omit', signal: expect.any(AbortSignal) },
    );
    // The installer sees an exact package spec even if a registry tag later moves.
    expect(mocks[installer]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      pkgSpec: `imcodes@${target}`,
      targetVer: target,
    }));
  });

  it('carries the bundled runtime pin through a legacy CLI fallback', async () => {
    mocks.inspectRuntime.mockReturnValue({ mode: 'bundled' });
    mocks.upgradeBundled.mockResolvedValue({ status: 'fallback_legacy_cli', reason: 'fixture' });
    mocks.fallback.mockReturnValue({ eligible: true, prefixDir: '/fixture/npm', nodeBin: process.execPath });

    await expect(upgrade()).rejects.toThrow('exit:0');
    expect(mocks.upgradeBundled).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: devVersion }));
    expect(mocks.upgradePosix).toHaveBeenCalledWith(expect.objectContaining({
      pkgSpec: `imcodes@${devVersion}`,
      targetVer: devVersion,
    }));
    expect(fetchHealth).toHaveBeenCalledTimes(1);
  });

  it.each([
    { args: [stableVersion, '--channel', 'dev'], pkgSpec: `imcodes@${stableVersion}`, targetVer: stableVersion },
    { args: ['dev'], pkgSpec: 'imcodes@dev', targetVer: 'latest' },
    { args: ['--channel', 'dev'], pkgSpec: 'imcodes@dev', targetVer: 'latest' },
  ])('honors explicit arguments $args without reading the binding', async ({ args, pkgSpec, targetVer }) => {
    await expect(upgrade(...args)).rejects.toThrow('exit:0');
    expect(mocks.upgradePosix).toHaveBeenCalledWith(expect.objectContaining({ pkgSpec, targetVer }));
    expect(mocks.loadCredentials).not.toHaveBeenCalled();
    expect(fetchHealth).not.toHaveBeenCalled();
  });

  it('uses the installed stable channel when unbound', async () => {
    mocks.loadCredentials.mockResolvedValue(null);
    await expect(upgrade()).rejects.toThrow('exit:0');
    expect(mocks.upgradePosix).toHaveBeenCalledWith(expect.objectContaining({
      pkgSpec: 'imcodes@latest', targetVer: 'latest', channel: 'master',
    }));
    expect(fetchHealth).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'latest', '0.0.0', '1.2', '01.2.3', '2026.12.9001-dev.01', '1.2.3 || *'])(
    'refuses an unusable advertised version (%s) with an override hint',
    async (appVersion) => {
      fetchHealth.mockResolvedValueOnce(Response.json({ ok: true, appVersion }));
      await expect(upgrade()).rejects.toThrow('exit:1');
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/did not advertise a usable release version.*--channel/));
      expect(mocks.upgradePosix).not.toHaveBeenCalled();
    },
  );

  it('refuses an implicit downgrade from a bound server', async () => {
    fetchHealth.mockResolvedValueOnce(Response.json({ ok: true, appVersion: '0.0.1' }));
    await expect(upgrade()).rejects.toThrow('exit:1');
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/older than the installed version.*--channel/));
    expect(mocks.upgradePosix).not.toHaveBeenCalled();
  });

  it('does not use a channel fallback when a bound lookup times out', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    fetchHealth.mockImplementationOnce(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      started();
    }));
    const result = expect(upgrade()).rejects.toThrow('exit:1');
    await requestStarted;
    expect(timeout).toHaveBeenCalledWith(5_000);
    controller.abort();
    await result;
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/Check that the server is reachable.*--channel/));
    expect(mocks.upgradePosix).not.toHaveBeenCalled();
  });

  it('only requests public health once when the bound endpoint redirects', async () => {
    const requests: Array<{ path?: string; authorization?: string; cookie?: string }> = [];
    const server = createServer((req, res) => {
      requests.push({ path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
      res.writeHead(302, { location: '/redirect-target' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected fake server TCP port');
      mocks.loadCredentials.mockResolvedValue({ workerUrl: `http://127.0.0.1:${address.port}`, token: 'fixture-binding-token' });
      vi.stubGlobal('fetch', nativeFetch);

      await expect(upgrade()).rejects.toThrow('exit:1');
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/Check that the server is reachable.*--channel/));
      expect(requests).toEqual([{ path: '/health', authorization: undefined, cookie: undefined }]);
      expect(mocks.upgradePosix).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps the git pull/build path independent of the server', async () => {
    process.argv[1] = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
    mocks.inspectRuntime.mockReturnValue({ mode: 'dev_exempt' });
    // Stop at the shell boundary before pull, build or restart can run.
    mocks.execSync.mockImplementation(() => { throw new Error('fixture'); });

    await expect(upgrade()).rejects.toThrow('exit:1');
    expect(mocks.execSync).toHaveBeenCalledWith('git pull && npm run build', expect.any(Object));
    expect(mocks.loadCredentials).not.toHaveBeenCalled();
    expect(fetchHealth).not.toHaveBeenCalled();
  });
});
