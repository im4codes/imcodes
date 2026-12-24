import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
// @ts-expect-error ESM script module
import {
  BUNDLED_TMUX_REQUIRED_ARCHS,
  BUNDLED_TMUX_REQUIRED_TERMS,
  BUNDLED_TMUX_SOURCES,
  downloadWithPinnedSha256,
  hasProxyEnvWithoutNodeFlag,
  parseBuildBundledTmuxArgs,
  runTerminfoSessionGate,
  validateBundledTmuxLayout,
  validateLipoArchsOutput,
  validateOtoolDependencies,
  verifyBundledTmux,
  verifyTarballSha256,
} from '../../scripts/build-macos-bundled-tmux.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-tmux-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createValidStagedFixture(root: string, options: { hexTerminfo?: boolean } = {}): string {
  const binDir = join(root, 'bin');
  const terminfoDir = join(root, 'terminfo');
  const licensesDir = join(root, 'licenses');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(licensesDir, { recursive: true });

  const tmuxBin = join(binDir, 'tmux');
  writeFileSync(tmuxBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  for (const term of BUNDLED_TMUX_REQUIRED_TERMS) {
    const sub = options.hexTerminfo === false
      ? term[0]
      : term.charCodeAt(0).toString(16).padStart(2, '0');
    mkdirSync(join(terminfoDir, sub), { recursive: true });
    writeFileSync(join(terminfoDir, sub, term), Buffer.from([0x1a, 0x01, 0x00, 0x00]));
  }

  for (const pkg of Object.values(BUNDLED_TMUX_SOURCES) as Array<{ licenseOutFilename: string }>) {
    writeFileSync(join(licensesDir, pkg.licenseOutFilename), `${pkg.licenseOutFilename}\n`, 'utf8');
  }
  return root;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('build-macos-bundled-tmux manifest and verification gates', () => {
  it('pins upstream libevent, ncurses, and tmux sources with valid SHA-256 checksums and licenses', () => {
    expect(Object.keys(BUNDLED_TMUX_SOURCES).sort()).toEqual(['libevent', 'ncurses', 'tmux']);
    for (const pkg of Object.values(BUNDLED_TMUX_SOURCES) as Array<{
      sha256: string;
      urls: readonly string[];
      licenseOutFilename: string;
    }>) {
      expect(pkg.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(pkg.urls.length).toBeGreaterThan(0);
      expect(pkg.licenseOutFilename).toMatch(/\.txt$/);
    }

    const dir = makeTempDir();
    const tarball = join(dir, 'sample.tar.gz');
    const payload = Buffer.from('deterministic-source-tarball');
    writeFileSync(tarball, payload);
    const expected = createHash('sha256').update(payload).digest('hex');

    expect(verifyTarballSha256(tarball, expected)).toBe(expected);
    expect(() => verifyTarballSha256(tarball, '0'.repeat(64), 'sample.tar.gz')).toThrow(
      /SHA-256 mismatch/,
    );
  });

  it('Gate 1: accepts universal arm64 + x86_64 lipo output and rejects single-arch or empty output', () => {
    expect(validateLipoArchsOutput('x86_64 arm64\n')).toEqual(['x86_64', 'arm64']);
    expect(validateLipoArchsOutput('arm64 x86_64')).toEqual(['arm64', 'x86_64']);

    expect(() => validateLipoArchsOutput('arm64\n')).toThrow(/Gate 1 \(arch\) failed.*x86_64/);
    expect(() => validateLipoArchsOutput('x86_64\n')).toThrow(/Gate 1 \(arch\) failed.*arm64/);
    expect(() => validateLipoArchsOutput('')).toThrow(/Gate 1 \(arch\) failed/);
  });

  it('Gate 2: enforces strict /usr/lib/ and /System/Library/ allowlist and rejects @rpath, Homebrew, /usr/local, Nix, and traversal', () => {
    const validOtool = [
      '/tmp/out/bin/tmux (architecture arm64):',
      '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)',
      '\t/usr/lib/libresolv.9.dylib (compatibility version 1.0.0, current version 1.0.0)',
      '\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 2503.1.0)',
    ].join('\n');
    expect(validateOtoolDependencies(validOtool, 'arm64')).toEqual([
      '/usr/lib/libSystem.B.dylib',
      '/usr/lib/libresolv.9.dylib',
      '/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation',
    ]);

    const badSamples = [
      '/opt/homebrew/opt/libevent/lib/libevent_core-2.1.7.dylib',
      '/usr/local/opt/ncurses/lib/libncursesw.6.dylib',
      '@rpath/libncursesw.6.dylib',
      '@loader_path/libevent.dylib',
      '@executable_path/../Frameworks/libevent.dylib',
      '/nix/store/abc-ncurses/lib/libncursesw.6.dylib',
      '/var/folders/tmp/build/lib/libevent.dylib',
      '/usr/lib/../opt/homebrew/lib/libevil.dylib',
    ];
    for (const badPath of badSamples) {
      const output = [
        '/tmp/out/bin/tmux:',
        '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)',
        `\t${badPath} (compatibility version 1.0.0, current version 1.0.0)`,
      ].join('\n');
      expect(() => validateOtoolDependencies(output, 'x86_64')).toThrow(/Gate 2 \(dylib allowlist, arch=x86_64\) failed/);
    }

    expect(() => validateOtoolDependencies('/tmp/out/bin/tmux:\n', 'arm64')).toThrow(/no dylib entries/);
  });

  it('validates staged layout for bin/tmux, compiled terminfo entries, and license texts', () => {
    const hexOut = createValidStagedFixture(makeTempDir());
    const layout = validateBundledTmuxLayout(hexOut);
    expect(layout.tmuxBin).toBe(join(hexOut, 'bin', 'tmux'));
    expect(Object.keys(layout.resolvedTerminfoEntries)).toEqual([...BUNDLED_TMUX_REQUIRED_TERMS]);
    expect(Object.keys(layout.resolvedLicenses).sort()).toEqual(['libevent', 'ncurses', 'tmux']);

    const charOut = createValidStagedFixture(makeTempDir(), { hexTerminfo: false });
    expect(validateBundledTmuxLayout(charOut).resolvedTerminfoEntries['tmux-256color']).toBe(
      join(charOut, 'terminfo', 't', 'tmux-256color'),
    );

    const missingTerminfo = createValidStagedFixture(makeTempDir());
    rmSync(join(missingTerminfo, 'terminfo', '74', 'tmux-256color'));
    expect(() => validateBundledTmuxLayout(missingTerminfo)).toThrow(/tmux-256color/);

    const missingLicense = createValidStagedFixture(makeTempDir());
    rmSync(join(missingLicense, 'licenses', 'tmux-ISC.txt'));
    expect(() => validateBundledTmuxLayout(missingLicense)).toThrow(/tmux-ISC\.txt/);

    const nonExecBin = createValidStagedFixture(makeTempDir());
    chmodSync(join(nonExecBin, 'bin', 'tmux'), 0o644);
    expect(() => validateBundledTmuxLayout(nonExecBin)).toThrow();
  });

  it('Gate 4 + verifyBundledTmux: checks per-arch otool allowlist and isolated/fallback terminfo sessions with cleanup', () => {
    const outDir = createValidStagedFixture(makeTempDir());
    const seenTerms: string[] = [];
    const seenModes: Array<string | undefined> = [];
    const createdTempRoots: string[] = [];

    const mockExec = vi.fn((cmd: string, args: string[], opts?: { env?: Record<string, string> }) => {
      if (cmd === '/usr/bin/lipo') {
        expect(args).toEqual(['-archs', join(outDir, 'bin', 'tmux')]);
        return 'x86_64 arm64\n';
      }
      if (cmd === '/usr/bin/otool') {
        expect(args[0]).toBe('-arch');
        expect(BUNDLED_TMUX_REQUIRED_ARCHS).toContain(args[1]);
        return `${join(outDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
      }
      if (cmd === join(outDir, 'bin', 'tmux')) {
        if (args.includes('new-session')) {
          seenTerms.push(opts?.env?.TERM ?? '');
          seenModes.push(opts?.env?.TERMINFO_DIRS);
          if (opts?.env?.TMUX_TMPDIR) createdTempRoots.push(opts.env.TMUX_TMPDIR);
        }
        return '';
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const report = verifyBundledTmux(outDir, { execFn: mockExec });
    expect(report.archs).toEqual(['x86_64', 'arm64']);
    expect(seenTerms).toEqual([
      ...BUNDLED_TMUX_REQUIRED_TERMS,
      ...BUNDLED_TMUX_REQUIRED_TERMS,
      ...BUNDLED_TMUX_REQUIRED_TERMS,
    ]);
    expect(seenModes).toContain(join(outDir, 'terminfo'));
    expect(seenModes).toContain(`${join(outDir, 'terminfo')}:/usr/share/terminfo`);
    expect(seenModes).toContain(undefined);
    for (const dir of createdTempRoots) {
      expect(existsSync(dir)).toBe(false);
    }

    // Per-arch Gate 2 catch: arm64 clean, x86_64 leaks /opt/homebrew -> fails Gate 2
    const archLeakExec = vi.fn((cmd: string, args: string[]) => {
      if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
      if (cmd === '/usr/bin/otool' && args[1] === 'arm64') {
        return `${join(outDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
      }
      if (cmd === '/usr/bin/otool' && args[1] === 'x86_64') {
        return `${join(outDir, 'bin', 'tmux')}:\n\t/opt/homebrew/lib/libevent.dylib (compatibility version 1.0.0, current version 1.0.0)\n`;
      }
      return '';
    });
    expect(() => verifyBundledTmux(outDir, { execFn: archLeakExec })).toThrow(
      /Gate 2 \(dylib allowlist, arch=x86_64\) failed/,
    );

    // Gate 4 failure catch: missing terminfo fails new-session -d and still cleans up temp dir
    const failingTempDirs: string[] = [];
    const gate4FailExec = vi.fn((cmd: string, args: string[], opts?: { env?: Record<string, string> }) => {
      if (cmd === join(outDir, 'bin', 'tmux') && args.includes('new-session')) {
        if (opts?.env?.TMUX_TMPDIR) failingTempDirs.push(opts.env.TMUX_TMPDIR);
        const err = new Error('open terminal failed: missing or unsuitable terminal: tmux-256color') as Error & {
          stderr?: string;
        };
        err.stderr = 'open terminal failed: missing or unsuitable terminal: tmux-256color';
        throw err;
      }
      return '';
    });
    expect(() => runTerminfoSessionGate(outDir, { execFn: gate4FailExec })).toThrow(
      /Gate 4 \(terminfo\) failed for TERM=screen/,
    );
    expect(failingTempDirs.length).toBe(1);
    expect(existsSync(failingTempDirs[0])).toBe(false);
  });

  it('parses CLI options for build and --verify-only modes', () => {
    const parsed = parseBuildBundledTmuxArgs([
      '--verify-only',
      '--out-dir',
      '/tmp/custom-tmux-out',
      '--src-cache',
      '/tmp/custom-src-cache',
      '--min-macos',
      '12.3',
    ]);
    expect(parsed.verifyOnly).toBe(true);
    expect(parsed.outDir).toContain('custom-tmux-out');
    expect(parsed.srcCacheDir).toContain('custom-src-cache');
    expect(parsed.minimumSystemVersion).toBe('12.3');
  });

  it('passes real Gate 1, Gate 2, and Gate 4 verification when dist-node-exe/bundled-tmux-macos is present on macOS', () => {
    const stagedDir = join(process.cwd(), 'dist-node-exe', 'bundled-tmux-macos');
    if (process.platform !== 'darwin' || !existsSync(join(stagedDir, 'bin', 'tmux'))) {
      return;
    }
    const report = verifyBundledTmux(stagedDir);
    expect(report.archs).toContain('arm64');
    expect(report.archs).toContain('x86_64');
    expect(report.terminfoGate.every((row: { passed: boolean }) => row.passed)).toBe(true);
    expect(readdirSync(join(stagedDir, 'licenses')).sort()).toEqual([
      'libevent-BSD-3-Clause.txt',
      'ncurses-MIT.txt',
      'tmux-ISC.txt',
    ]);
  });

  it('includes invisible-island.net as primary mirror for ncurses-6.5', () => {
    expect(BUNDLED_TMUX_SOURCES.ncurses.urls[0]).toBe(
      'https://invisible-island.net/archives/ncurses/ncurses-6.5.tar.gz',
    );
    expect(BUNDLED_TMUX_SOURCES.ncurses.urls).toContain(
      'https://ftp.gnu.org/gnu/ncurses/ncurses-6.5.tar.gz',
    );
  });

  it('retries transient fetch failures on the same mirror and succeeds', async () => {
    const cacheDir = makeTempDir();
    const payload = Buffer.from('good-tarball-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const source = {
      filename: 'pkg-1.0.tar.gz',
      sha256,
      urls: ['https://mirror-a.example/pkg-1.0.tar.gz'],
    };
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      if (calls < 3) {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        });
      }
      return new Response(payload, { status: 200 });
    });

    const out = await downloadWithPinnedSha256(source, cacheDir, {
      fetchFn,
      maxAttemptsPerUrl: 3,
      retryDelayMs: 0,
    });
    expect(out).toBe(join(cacheDir, 'pkg-1.0.tar.gz'));
    expect(calls).toBe(3);
  });

  it('falls back to second mirror after first mirror fails or mismatches SHA-256', async () => {
    const cacheDir = makeTempDir();
    const goodPayload = Buffer.from('valid-mirror-b');
    const sha256 = createHash('sha256').update(goodPayload).digest('hex');
    const source = {
      filename: 'pkg-2.0.tar.gz',
      sha256,
      urls: [
        'https://bad-sha.example/pkg-2.0.tar.gz',
        'https://mirror-b.example/pkg-2.0.tar.gz',
      ],
    };
    const seenUrls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      seenUrls.push(url);
      if (url.includes('bad-sha')) {
        return new Response(Buffer.from('corrupt-payload'), { status: 200 });
      }
      return new Response(goodPayload, { status: 200 });
    });

    const out = await downloadWithPinnedSha256(source, cacheDir, {
      fetchFn,
      maxAttemptsPerUrl: 3,
      retryDelayMs: 0,
    });
    expect(out).toBe(join(cacheDir, 'pkg-2.0.tar.gz'));
    // SHA-256 mismatch switches immediately without retrying the same bad mirror.
    expect(seenUrls).toEqual([
      'https://bad-sha.example/pkg-2.0.tar.gz',
      'https://mirror-b.example/pkg-2.0.tar.gz',
    ]);
  });

  it('reports all attempted URLs and cause details when every mirror fails', async () => {
    const cacheDir = makeTempDir();
    const source = {
      filename: 'pkg-3.0.tar.gz',
      sha256: 'a'.repeat(64),
      urls: [
        'https://mirror-1.example/pkg-3.0.tar.gz',
        'https://mirror-2.example/pkg-3.0.tar.gz',
      ],
    };
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('mirror-1')) {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      }
      return new Response('nope', { status: 503 });
    });

    await expect(
      downloadWithPinnedSha256(source, cacheDir, {
        fetchFn,
        maxAttemptsPerUrl: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(
      /Failed to download pkg-3\.0\.tar\.gz after trying 2 mirror\(s\)[\s\S]*mirror-1\.example.*ETIMEDOUT[\s\S]*mirror-2\.example.*HTTP 503/,
    );
  });

  it('reuses a validated local cached tarball without calling fetch', async () => {
    const cacheDir = makeTempDir();
    const payload = Buffer.from('already-cached-tarball');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const cachedPath = join(cacheDir, 'pkg-cached.tar.gz');
    writeFileSync(cachedPath, payload);
    const source = {
      filename: 'pkg-cached.tar.gz',
      sha256,
      urls: ['https://mirror.example/pkg-cached.tar.gz'],
    };
    const fetchFn = vi.fn();

    const out = await downloadWithPinnedSha256(source, cacheDir, { fetchFn });
    expect(out).toBe(cachedPath);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('detects proxy env vars without NODE_USE_ENV_PROXY=1 accurately', () => {
    expect(hasProxyEnvWithoutNodeFlag({})).toBe(false);
    expect(hasProxyEnvWithoutNodeFlag({ HTTPS_PROXY: '   ', http_proxy: '' })).toBe(false);
    expect(hasProxyEnvWithoutNodeFlag({ HTTPS_PROXY: 'http://127.0.0.1:7890' })).toBe(true);
    expect(hasProxyEnvWithoutNodeFlag({ http_proxy: 'http://127.0.0.1:7890' })).toBe(true);
    expect(hasProxyEnvWithoutNodeFlag({ ALL_PROXY: 'socks5://127.0.0.1:7890' })).toBe(true);
    expect(hasProxyEnvWithoutNodeFlag({ all_proxy: 'http://127.0.0.1:7890' })).toBe(true);
    expect(
      hasProxyEnvWithoutNodeFlag({
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NODE_USE_ENV_PROXY: '0',
      }),
    ).toBe(true);
    expect(
      hasProxyEnvWithoutNodeFlag({
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NODE_USE_ENV_PROXY: '1',
      }),
    ).toBe(false);
    expect(
      hasProxyEnvWithoutNodeFlag({
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NODE_USE_ENV_PROXY: ' 1 ',
      }),
    ).toBe(false);
  });

  it('downloads via curl when proxy env is set without NODE_USE_ENV_PROXY=1 and no fetchFn is passed', async () => {
    const cacheDir = makeTempDir();
    const payload = Buffer.from('proxy-curl-good-tarball');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const source = {
      filename: 'pkg-proxy.tar.gz',
      sha256,
      urls: ['https://mirror-a.example/pkg-proxy.tar.gz'],
    };
    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890' };
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const curlExecFn = vi.fn((bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; stdio?: string }) => {
      const expectedBin = process.platform === 'darwin' ? '/usr/bin/curl' : 'curl';
      expect(bin).toBe(expectedBin);
      expect(args.slice(0, 7)).toEqual([
        '-fsSL',
        '--proto',
        '=https,http',
        '--connect-timeout',
        '1',
        '--max-time',
        '1',
      ]);
      expect(args[7]).toBe('-o');
      expect(args[9]).toBe(source.urls[0]);
      expect(opts).toEqual({ env, stdio: 'pipe' });
      writeFileSync(args[8]!, payload);
    });

    const out = await downloadWithPinnedSha256(source, cacheDir, {
      curlExecFn,
      env,
      timeoutMs: 500,
      maxAttemptsPerUrl: 2,
      retryDelayMs: 0,
    });
    expect(out).toBe(join(cacheDir, 'pkg-proxy.tar.gz'));
    expect(curlExecFn).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readdirSync(cacheDir)).toEqual(['pkg-proxy.tar.gz']);
  });

  it('propagates HTTP_PROXY/http_proxy fallback to HTTPS for curl without mutating caller env or overriding explicit HTTPS/ALL proxies', async () => {
    const payload = Buffer.from('proxy-env-fallback-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const source = {
      filename: 'pkg-proxy-env.tar.gz',
      sha256,
      urls: ['https://mirror-a.example/pkg-proxy-env.tar.gz'],
    };

    for (const [key, proxyUrl] of [
      ['HTTP_PROXY', 'http://127.0.0.1:7891'],
      ['http_proxy', 'http://127.0.0.1:7892'],
    ] as const) {
      const cacheDir = makeTempDir();
      const inputEnv: Record<string, string> = {
        [key]: proxyUrl,
        NO_PROXY: 'localhost,127.0.0.1',
      };
      const beforeSnapshot = { ...inputEnv };
      let seenEnv: Record<string, string | undefined> | undefined;
      await downloadWithPinnedSha256(source, cacheDir, {
        env: inputEnv,
        retryDelayMs: 0,
        curlExecFn: (_bin: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
          seenEnv = opts.env;
          writeFileSync(args[8]!, payload);
        },
      });
      expect(seenEnv?.https_proxy).toBe(proxyUrl);
      expect(seenEnv?.HTTPS_PROXY).toBe(proxyUrl);
      expect(seenEnv?.NO_PROXY).toBe('localhost,127.0.0.1');
      expect(inputEnv).toEqual(beforeSnapshot);
    }

    // Whitespace-only https_proxy falls back to HTTP_PROXY
    {
      const cacheDir = makeTempDir();
      let seenEnv: Record<string, string | undefined> | undefined;
      await downloadWithPinnedSha256(source, cacheDir, {
        env: { https_proxy: '   ', HTTP_PROXY: 'http://127.0.0.1:7893' },
        retryDelayMs: 0,
        curlExecFn: (_bin: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
          seenEnv = opts.env;
          writeFileSync(args[8]!, payload);
        },
      });
      expect(seenEnv?.https_proxy).toBe('http://127.0.0.1:7893');
      expect(seenEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:7893');
    }

    // Explicit https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY must NOT be overridden
    for (const [explicitKey, explicitVal] of [
      ['https_proxy', 'http://127.0.0.1:7894'],
      ['HTTPS_PROXY', 'http://127.0.0.1:7895'],
      ['all_proxy', 'http://127.0.0.1:7896'],
      ['ALL_PROXY', 'http://127.0.0.1:7897'],
    ] as const) {
      const cacheDir = makeTempDir();
      const inputEnv: Record<string, string> = {
        [explicitKey]: explicitVal,
        HTTP_PROXY: 'http://127.0.0.1:7898',
        http_proxy: 'http://127.0.0.1:7899',
      };
      let seenEnv: Record<string, string | undefined> | undefined;
      await downloadWithPinnedSha256(source, cacheDir, {
        env: inputEnv,
        retryDelayMs: 0,
        curlExecFn: (_bin: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
          seenEnv = opts.env;
          writeFileSync(args[8]!, payload);
        },
      });
      expect(seenEnv).toBe(inputEnv);
      expect(seenEnv?.[explicitKey]).toBe(explicitVal);
      if (explicitKey !== 'https_proxy') {
        expect(seenEnv?.https_proxy).toBeUndefined();
      }
      if (explicitKey !== 'HTTPS_PROXY') {
        expect(seenEnv?.HTTPS_PROXY).toBeUndefined();
      }
    }
  });

  it('routes real curl HTTPS downloads through a loopback CONNECT proxy for HTTP_PROXY-only and http_proxy-only envs', async () => {
    const serverScript = [
      'const http = require("node:http");',
      'const net = require("node:net");',
      'let directHits = 0;',
      'let connectHits = 0;',
      'const target = net.createServer((s) => { directHits += 1; s.destroy(); });',
      'const proxy = http.createServer((_req, res) => { res.writeHead(405).end(); });',
      'proxy.on("connect", (_req, s) => { connectHits += 1; s.end("HTTP/1.1 502 Bad Gateway\\r\\nContent-Length: 0\\r\\n\\r\\n"); });',
      'target.listen(0, "127.0.0.1", () => {',
      '  proxy.listen(0, "127.0.0.1", () => {',
      '    process.stdout.write(JSON.stringify({ targetPort: target.address().port, proxyPort: proxy.address().port }) + "\\n");',
      '  });',
      '});',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", () => {',
      '  process.stdout.write(JSON.stringify({ directHits, connectHits }) + "\\n", () => {',
      '    proxy.close(() => target.close(() => process.exit(0)));',
      '  });',
      '});',
    ].join('\n');

    for (const envKey of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'ALL_PROXY'] as const) {
      const child = spawn(process.execPath, ['-e', serverScript], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdoutBuf = '';
      const readLine = async (): Promise<string> => new Promise((resolve, reject) => {
        const onData = (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const nl = stdoutBuf.indexOf('\n');
          if (nl !== -1) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            cleanup();
            resolve(line);
          }
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onExit = (code: number | null) => {
          cleanup();
          reject(new Error(`loopback proxy helper exited early with code ${code}`));
        };
        const cleanup = () => {
          child.stdout.off('data', onData);
          child.off('error', onError);
          child.off('exit', onExit);
        };
        child.stdout.on('data', onData);
        child.once('error', onError);
        child.once('exit', onExit);
      });

      try {
        const { targetPort, proxyPort } = JSON.parse(await readLine()) as {
          targetPort: number;
          proxyPort: number;
        };
        const cacheDir = makeTempDir();
        const source = {
          filename: `loopback-${envKey}.tar.gz`,
          sha256: 'c'.repeat(64),
          urls: [`https://127.0.0.1:${targetPort}/pkg.tar.gz`],
        };
        await expect(
          downloadWithPinnedSha256(source, cacheDir, {
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              [envKey]: `http://127.0.0.1:${proxyPort}`,
            },
            maxAttemptsPerUrl: 1,
            timeoutMs: 5_000,
            retryDelayMs: 0,
          }),
        ).rejects.toThrow(/Failed to download/);

        child.stdin.write('report\n');
        const { directHits, connectHits } = JSON.parse(await readLine()) as {
          directHits: number;
          connectHits: number;
        };
        expect(connectHits, `CONNECT proxy hits for ${envKey}`).toBe(1);
        expect(directHits, `direct target hits for ${envKey}`).toBe(0);
        expect(readdirSync(cacheDir)).toEqual([]);
      } finally {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGTERM');
        }
      }
    }
  });

  it('retries transient curl failures, cleans up tmp files, preserves stderr, and switches mirror immediately on SHA-256 mismatch', async () => {
    const cacheDir = makeTempDir();
    const goodPayload = Buffer.from('proxy-curl-mirror-b');
    const sha256 = createHash('sha256').update(goodPayload).digest('hex');
    const source = {
      filename: 'pkg-proxy-retry.tar.gz',
      sha256,
      urls: [
        'https://bad-sha.example/pkg-proxy-retry.tar.gz',
        'https://flaky-good.example/pkg-proxy-retry.tar.gz',
      ],
    };
    const env = { HTTP_PROXY: 'http://127.0.0.1:7890' };
    const seenUrls: string[] = [];
    let flakyAttempts = 0;
    const curlExecFn = vi.fn((_bin: string, args: string[]) => {
      const tmpPath = args[8]!;
      const url = args[9]!;
      seenUrls.push(url);
      if (url.includes('bad-sha')) {
        writeFileSync(tmpPath, Buffer.from('corrupt-mirror-a'));
        return;
      }
      flakyAttempts += 1;
      if (flakyAttempts === 1) {
        writeFileSync(tmpPath, Buffer.from('partial-tmp'));
        const err = new Error('Command failed: curl') as Error & { stderr?: Buffer };
        err.stderr = Buffer.from('curl: (28) Operation timed out');
        throw err;
      }
      writeFileSync(tmpPath, goodPayload);
    });

    const out = await downloadWithPinnedSha256(source, cacheDir, {
      curlExecFn,
      env,
      maxAttemptsPerUrl: 3,
      retryDelayMs: 0,
    });
    expect(out).toBe(join(cacheDir, 'pkg-proxy-retry.tar.gz'));
    expect(seenUrls).toEqual([
      'https://bad-sha.example/pkg-proxy-retry.tar.gz',
      'https://flaky-good.example/pkg-proxy-retry.tar.gz',
      'https://flaky-good.example/pkg-proxy-retry.tar.gz',
    ]);
    expect(readdirSync(cacheDir)).toEqual(['pkg-proxy-retry.tar.gz']);

    const failCacheDir = makeTempDir();
    const failSource = {
      filename: 'pkg-proxy-fail.tar.gz',
      sha256: 'b'.repeat(64),
      urls: ['https://broken.example/pkg-proxy-fail.tar.gz'],
    };
    const alwaysFailCurl = vi.fn((_bin: string, args: string[]) => {
      writeFileSync(args[8]!, Buffer.from('partial'));
      const err = new Error('Command failed: curl') as Error & { stderr?: Buffer };
      err.stderr = Buffer.from('curl: (7) Failed to connect to proxy');
      throw err;
    });
    await expect(
      downloadWithPinnedSha256(failSource, failCacheDir, {
        curlExecFn: alwaysFailCurl,
        env,
        maxAttemptsPerUrl: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/curl: \(7\) Failed to connect to proxy/);
    expect(readdirSync(failCacheDir)).toEqual([]);
  });

  it('prefers explicit fetchFn over proxy curl and bypasses curl when NODE_USE_ENV_PROXY=1', async () => {
    const payload = Buffer.from('fetch-path-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const source = {
      filename: 'pkg-precedence.tar.gz',
      sha256,
      urls: ['https://mirror.example/pkg-precedence.tar.gz'],
    };

    const cacheA = makeTempDir();
    const curlA = vi.fn();
    const fetchFn = vi.fn(async () => new Response(payload, { status: 200 }));
    await downloadWithPinnedSha256(source, cacheA, {
      fetchFn,
      curlExecFn: curlA,
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      retryDelayMs: 0,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(curlA).not.toHaveBeenCalled();

    const cacheB = makeTempDir();
    const curlB = vi.fn();
    const globalFetch = vi.fn(async () => new Response(payload, { status: 200 }));
    vi.stubGlobal('fetch', globalFetch);
    await downloadWithPinnedSha256(source, cacheB, {
      curlExecFn: curlB,
      env: {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NODE_USE_ENV_PROXY: '1',
      },
      retryDelayMs: 0,
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(curlB).not.toHaveBeenCalled();
  });

  it('sets NODE_USE_ENV_PROXY=1 surgically on targeted CI Node download steps and not on unit tests', () => {
    type WorkflowStep = { name?: string; id?: string; run?: string; env?: Record<string, string> };
    type WorkflowJob = { env?: Record<string, string>; steps: WorkflowStep[] };
    type WorkflowDoc = { env?: Record<string, string>; jobs: Record<string, WorkflowJob> };

    const pcApp = parseYaml(
      readFileSync(join(process.cwd(), '.github/workflows/build-pc-app.yml'), 'utf8'),
    ) as WorkflowDoc;
    expect(pcApp.env?.NODE_USE_ENV_PROXY).toBeUndefined();
    const macSteps = pcApp.jobs['build-macos']!.steps;
    for (const id of ['fetch_edge', 'fetch_runtime']) {
      const step = macSteps.find((s) => s.id === id);
      expect(step?.env?.NODE_USE_ENV_PROXY, `build-pc-app.yml step id=${id}`).toBe('1');
    }
    const tmuxStep = macSteps.find((s) => s.name === 'Build and verify universal bundled tmux');
    expect(tmuxStep?.env?.NODE_USE_ENV_PROXY).toBe('1');

    const ci = parseYaml(
      readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8'),
    ) as WorkflowDoc;
    expect(ci.env?.NODE_USE_ENV_PROXY).toBeUndefined();

    for (const jobId of ['macos-unit-tests', 'macos-remote-desktop-tests', 'unit-tests']) {
      expect(
        ci.jobs[jobId]?.env?.NODE_USE_ENV_PROXY,
        `ci.yml job ${jobId} env must not set NODE_USE_ENV_PROXY globally`,
      ).toBeUndefined();
    }

    const macUnitSteps = ci.jobs['macos-unit-tests']!.steps;
    expect(macUnitSteps.find((s) => s.name === 'Install tmux')?.env?.NODE_USE_ENV_PROXY).toBe('1');
    for (const step of macUnitSteps) {
      if ((step.run ?? '').includes('test:unit')) {
        expect(step.env?.NODE_USE_ENV_PROXY).toBeUndefined();
      }
    }

    const rdCompSteps = ci.jobs['macos-remote-desktop-components']!.steps;
    expect(
      rdCompSteps.find((s) => s.name === 'Install the pinned Chromium LLVM Intel host toolchain')?.env
        ?.NODE_USE_ENV_PROXY,
    ).toBe('1');

    const rdUnitSteps = ci.jobs['macos-remote-desktop-tests']!.steps;
    for (const step of rdUnitSteps) {
      if ((step.run ?? '').includes('test:unit')) {
        expect(step.env?.NODE_USE_ENV_PROXY).toBeUndefined();
      }
    }

    const edgeSteps = ci.jobs['controlled-node-executables']!.steps;
    for (const name of [
      'Build controlled-node executable',
      'Install the pinned Chromium LLVM Intel host toolchain',
      'Build, verify and smoke-test POSIX daemon-runtime bundle',
    ]) {
      const step = edgeSteps.find((s) => s.name === name);
      expect(step?.env?.NODE_USE_ENV_PROXY, `ci.yml controlled-node-executables step "${name}"`).toBe('1');
    }
  });

  it('rejects bundled tmux directories polluted with AppleDouble/metadata entries', () => {
    for (const relPath of [
      'licenses/._ncurses-MIT.txt',
      'terminfo/73/._screen',
      '.DS_Store',
      '__MACOSX/._entry',
    ]) {
      const dir = createValidStagedFixture(makeTempDir('imcodes-tmux-meta-'));
      const badFile = join(dir, relPath);
      mkdirSync(join(badFile, '..'), { recursive: true });
      writeFileSync(badFile, 'appledouble');
      expect(() => validateBundledTmuxLayout(dir), relPath).toThrow(/macOS metadata\/AppleDouble/u);
      expect(() => verifyBundledTmux(dir), relPath).toThrow(/macOS metadata\/AppleDouble/u);
    }

    // Legitimate dotfiles remain accepted by layout validation.
    const cleanDir = createValidStagedFixture(makeTempDir('imcodes-tmux-clean-'));
    writeFileSync(join(cleanDir, 'licenses', '.keep'), '');
    expect(() => validateBundledTmuxLayout(cleanDir)).not.toThrow();
  });
});
