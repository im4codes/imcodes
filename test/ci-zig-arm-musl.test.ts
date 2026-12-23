import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const SCRIPT_PATH = resolve('scripts/ci-setup-zig-arm-musl.sh');
const ZIG_VERSION = '0.13.0';
const DEFAULT_ZIG_SHA256 = 'd45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea';
const TARBALL_NAME = `zig-linux-x86_64-${ZIG_VERSION}.tar.xz`;
const EXPECTED_CACHE_PATH = '~/.cache/imcodes-zig-arm-musl';
const EXPECTED_CACHE_KEY = `zig-arm-musl-${ZIG_VERSION}-${DEFAULT_ZIG_SHA256}`;

type WorkflowStep = {
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  run?: string;
};

type WorkflowDoc = {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function buildIsolatedPosixBin(root: string): string {
  const isoDir = join(root, 'posix-bin');
  mkdirSync(isoDir, { recursive: true });
  const tools = ['bash', 'cat', 'chmod', 'mktemp', 'mkdir', 'mv', 'python3', 'rm', 'rmdir', 'sleep', 'tar', 'xz', 'true', 'sha256sum'];
  const pathDirs = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(Boolean);
  for (const tool of tools) {
    let linked = false;
    for (const dir of pathDirs) {
      const candidate = join(dir, tool);
      if (existsSync(candidate)) {
        symlinkSync(candidate, join(isoDir, tool));
        linked = true;
        break;
      }
    }
    if (!linked && tool === 'sha256sum') {
      // Fallback shim for platforms without GNU coreutils sha256sum (e.g. stock macOS).
      const shimPath = join(isoDir, 'sha256sum');
      writeFileSync(
        shimPath,
        `#!/usr/bin/env python3
import hashlib, sys
if sys.argv[1:] == ['-c', '-']:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        expected, path = line.split(None, 1)
        h = hashlib.sha256(open(path, 'rb').read()).hexdigest()
        if h != expected:
            print(f"{path}: FAILED", file=sys.stderr)
            sys.exit(1)
        print(f"{path}: OK")
    sys.exit(0)
sys.exit(2)
`,
      );
      chmodSync(shimPath, 0o755);
    }
  }
  return isoDir;
}

function createFakeZigArchive(root: string, name: string, version = ZIG_VERSION): { archivePath: string; sha256: string } {
  const stage = join(root, `archive-src-${name}`);
  const pkgDir = join(stage, `zig-linux-x86_64-${ZIG_VERSION}`);
  mkdirSync(pkgDir, { recursive: true });
  const zigBin = join(pkgDir, 'zig');
  writeFileSync(zigBin, `#!/bin/bash\n# archive: ${name}\necho "${version}"\n`);
  chmodSync(zigBin, 0o755);
  const archivePath = join(root, `${name}.tar.xz`);
  execFileSync('tar', ['-cJf', archivePath, '-C', stage, `zig-linux-x86_64-${ZIG_VERSION}`]);
  return { archivePath, sha256: sha256File(archivePath) };
}

function installMockCurl(opts: {
  binDir: string;
  logFile: string;
  responses: Record<string, { type: 'file'; path: string } | { type: 'text'; body: string } | { type: 'fail'; code: number; stderr?: string }>;
  defaultFailCode?: number;
}): void {
  mkdirSync(opts.binDir, { recursive: true });
  const configPath = join(opts.binDir, 'mock-curl-config.json');
  writeFileSync(configPath, JSON.stringify({
    logFile: opts.logFile,
    responses: opts.responses,
    defaultFailCode: opts.defaultFailCode ?? 28,
  }));
  const curlPath = join(opts.binDir, 'curl');
  const curlJsPath = join(opts.binDir, 'mock-curl.cjs');
  writeFileSync(
    curlJsPath,
    `const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const args = process.argv.slice(2);
let outPath = null;
let url = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o') {
    outPath = args[++i];
  } else if (!args[i].startsWith('-')) {
    url = args[i];
  }
}
fs.appendFileSync(cfg.logFile, JSON.stringify({ url, args }) + '\\n');
const spec = cfg.responses[url];
if (!spec) {
  process.stderr.write(\`curl: (\${cfg.defaultFailCode}) mocked failure for \${url}\\n\`);
  process.exit(cfg.defaultFailCode);
}
if (spec.type === 'fail') {
  process.stderr.write((spec.stderr || \`curl: (\${spec.code}) failed\`) + '\\n');
  process.exit(spec.code);
}
if (spec.type === 'text') {
  if (outPath) fs.writeFileSync(outPath, spec.body);
  else process.stdout.write(spec.body);
  process.exit(0);
}
if (spec.type === 'file') {
  fs.copyFileSync(spec.path, outPath);
  process.exit(0);
}
`,
  );
  writeFileSync(curlPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(curlJsPath)} "$@"\n`);
  chmodSync(curlPath, 0o755);
}

function readCurlCalls(logFile: string): Array<{ url: string; args: string[] }> {
  if (!existsSync(logFile)) return [];
  const raw = readFileSync(logFile, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as { url: string; args: string[] });
}

function runScript(env: Record<string, string | undefined>) {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  return spawnSync('bash', [SCRIPT_PATH], {
    encoding: 'utf8',
    env: cleanEnv,
  });
}

describe('CI Zig ARMv7 musl toolchain setup script and workflow caching', () => {
  it('passes bash -n syntax check and keeps default version/SHA256 in sync with both workflows', () => {
    execFileSync('bash', ['-n', SCRIPT_PATH], { encoding: 'utf8' });
    const scriptRaw = readFileSync(SCRIPT_PATH, 'utf8');
    expect(scriptRaw).toContain(`ZIG_VERSION="\${ZIG_VERSION:-${ZIG_VERSION}}"`);
    expect(scriptRaw).toContain(`ZIG_SHA256="\${ZIG_SHA256:-${DEFAULT_ZIG_SHA256}}"`);

    const targets = [
      { file: '.github/workflows/ci.yml', jobId: 'controlled-node-edge-executables' },
      { file: '.github/workflows/build-edge-node.yml', jobId: 'build-edge' },
    ];
    for (const { file, jobId } of targets) {
      const parsed = parseYaml(readFileSync(resolve(file), 'utf8')) as WorkflowDoc;
      const steps = parsed.jobs[jobId]?.steps ?? [];
      const setupIdx = steps.findIndex((s) => s.name === 'Setup Zig ARMv7 musl toolchain');
      expect(setupIdx, `Missing setup step in ${file}`).toBeGreaterThan(0);

      const cacheStep = steps[setupIdx - 1]!;
      const setupStep = steps[setupIdx]!;
      expect(cacheStep.if, file).toBe("matrix.target == 'linux-armv7'");
      expect(cacheStep.uses, file).toBe('actions/cache@v4');
      expect(cacheStep.with?.path, file).toBe(EXPECTED_CACHE_PATH);
      expect(cacheStep.with?.key, file).toBe(EXPECTED_CACHE_KEY);

      expect(setupStep.if, file).toBe("matrix.target == 'linux-armv7'");
      expect(setupStep.run, file).toBe('ZIG_CACHE_DIR="$HOME/.cache/imcodes-zig-arm-musl" ./scripts/ci-setup-zig-arm-musl.sh');
    }
  });

  it('falls back across timeout and bad SHA-256 mirrors, enforces HTTPS/speed flags, and produces wrappers/cmake/GITHUB_ENV', () => {
    const root = makeTempDir('imcodes-zig-fallback-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const runnerTemp = join(root, 'runner-temp');
    const cacheDir = join(root, 'zig-cache');
    const githubEnv = join(root, 'github-env.txt');
    const logFile = join(root, 'curl.log');
    mkdirSync(runnerTemp, { recursive: true });

    const badArchive = createFakeZigArchive(root, 'bad', ZIG_VERSION);
    const goodArchive = createFakeZigArchive(root, 'good', ZIG_VERSION);
    expect(badArchive.sha256).not.toBe(goodArchive.sha256);

    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [`https://timeout.example/${TARBALL_NAME}`]: {
          type: 'fail',
          code: 28,
          stderr: 'curl: (28) Operation timed out after 15000 milliseconds',
        },
        [`https://badhash.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: badArchive.archivePath,
        },
        [`https://good.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
    });

    const res = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir,
      GITHUB_ENV: githubEnv,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: [
        '# comment line with https://should-ignore-comment.example',
        '   ',
        'http://insecure.example/',
        'https://timeout.example///   https://badhash.example/',
        'https://good.example/',
        'https://good.example', // duplicate should be skipped
      ].join('\n'),
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });

    expect(res.status, res.stderr).toBe(0);
    const calls = readCurlCalls(logFile);
    expect(calls.map((c) => c.url)).toEqual([
      `https://timeout.example/${TARBALL_NAME}`,
      `https://badhash.example/${TARBALL_NAME}`,
      `https://good.example/${TARBALL_NAME}`,
    ]);
    for (const call of calls) {
      expect(call.args).toContain('--proto');
      expect(call.args).toContain('=https');
      expect(call.args).toContain('--proto-redir');
      expect(call.args).toContain('--connect-timeout');
      expect(call.args).toContain('--max-time');
      expect(call.args).toContain('--speed-limit');
      expect(call.args).toContain('--speed-time');
    }

    const workRoot = join(runnerTemp, 'zig-arm-musl');
    const zigBin = join(cacheDir, `zig-linux-x86_64-${ZIG_VERSION}`, 'zig');
    expect(existsSync(zigBin)).toBe(true);
    expect(readdirSync(cacheDir)).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
    expect(readdirSync(workRoot).sort()).toEqual(['arm-musl-toolchain.cmake', 'bin']);

    for (const wrapper of ['arm-musl-cc', 'arm-musl-c++', 'arm-musl-ar']) {
      const content = readFileSync(join(workRoot, 'bin', wrapper), 'utf8');
      expect(content).toContain(zigBin);
    }
    const cmake = readFileSync(join(workRoot, 'arm-musl-toolchain.cmake'), 'utf8');
    expect(cmake).toContain('CMAKE_SYSTEM_NAME Linux');
    expect(cmake).toContain(join(workRoot, 'bin', 'arm-musl-cc'));

    const exported = readFileSync(githubEnv, 'utf8');
    expect(exported).toContain(`CC_armv7_unknown_linux_musleabihf=${join(workRoot, 'bin', 'arm-musl-cc')}\n`);
    expect(exported).toContain(`CXX_armv7_unknown_linux_musleabihf=${join(workRoot, 'bin', 'arm-musl-c++')}\n`);
    expect(exported).toContain(`AR_armv7_unknown_linux_musleabihf=${join(workRoot, 'bin', 'arm-musl-ar')}\n`);
    expect(exported).toContain('CFLAGS_armv7_unknown_linux_musleabihf=-mcpu=cortex_a5\n');
    expect(exported).toContain('CXXFLAGS_armv7_unknown_linux_musleabihf=-mcpu=cortex_a5\n');
    expect(exported).toContain(`CMAKE_TOOLCHAIN_FILE_armv7_unknown_linux_musleabihf=${join(workRoot, 'arm-musl-toolchain.cmake')}\n`);
    expect(exported).toContain(`CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER=${join(workRoot, 'bin', 'arm-musl-cc')}\n`);
    expect(exported).toContain('CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_RUSTFLAGS=-C link-self-contained=no\n');
    expect(res.stderr).toContain('SHA-256 verification failed');
  });

  it('parses community-mirrors.txt safely (ignoring blanks, comments, non-HTTPS, duplicates) and rejects non-HTTPS mirror list URL', () => {
    const root = makeTempDir('imcodes-zig-community-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const runnerTemp = join(root, 'runner-temp');
    const cacheDir = join(root, 'zig-cache');
    const logFile = join(root, 'curl.log');
    mkdirSync(runnerTemp, { recursive: true });

    const goodArchive = createFakeZigArchive(root, 'community-good', ZIG_VERSION);
    const mirrorsListUrl = 'https://mirrors-list.example/community-mirrors.txt';
    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [mirrorsListUrl]: {
          type: 'text',
          body: [
            '# official mirrors',
            '',
            'http://insecure-community.example/',
            'https://pkg.hexops.org/zig/',
            'https://community.example///',
            'https://community.example',
          ].join('\r\n'),
        },
        [`https://community.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
      defaultFailCode: 22,
    });

    const res = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_COMMUNITY_MIRRORS_URL: mirrorsListUrl,
    });
    expect(res.status, res.stderr).toBe(0);
    const urls = readCurlCalls(logFile).map((c) => c.url);
    expect(urls).toContain(mirrorsListUrl);
    expect(urls).toContain(`https://community.example/${TARBALL_NAME}`);
    expect(urls.some((u) => u.includes('insecure-community.example'))).toBe(false);
    expect(urls.filter((u) => u === `https://pkg.hexops.org/zig/${TARBALL_NAME}`)).toHaveLength(1);
    expect(urls.filter((u) => u === `https://community.example/${TARBALL_NAME}`)).toHaveLength(1);
    expect(urls.some((u) => u.includes('//zig-linux'))).toBe(false);

    // Non-HTTPS ZIG_COMMUNITY_MIRRORS_URL is ignored rather than fetched.
    const cacheDir2 = join(root, 'zig-cache-2');
    const logFile2 = join(root, 'curl-2.log');
    installMockCurl({
      binDir: mockBin,
      logFile: logFile2,
      responses: {
        [`https://direct.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
    });
    const res2 = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir2,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://direct.example',
      ZIG_COMMUNITY_MIRRORS_URL: 'http://insecure-list.example/mirrors.txt',
    });
    expect(res2.status, res2.stderr).toBe(0);
    expect(res2.stderr).toContain('Ignoring non-HTTPS ZIG_COMMUNITY_MIRRORS_URL');
    expect(readCurlCalls(logFile2).map((c) => c.url)).toEqual([`https://direct.example/${TARBALL_NAME}`]);
  });

  it('fails closed and leaves no partial files or staging directories when all mirrors fail', () => {
    const root = makeTempDir('imcodes-zig-allfail-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const runnerTemp = join(root, 'runner-temp');
    const cacheDir = join(root, 'zig-cache');
    const logFile = join(root, 'curl.log');
    mkdirSync(runnerTemp, { recursive: true });

    const badArchive = createFakeZigArchive(root, 'all-bad', ZIG_VERSION);
    const wrongVersionArchive = createFakeZigArchive(root, 'wrong-ver', '0.12.0');
    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [`https://badhash.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: badArchive.archivePath,
        },
        [`https://wrongver.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: wrongVersionArchive.archivePath,
        },
      },
      defaultFailCode: 28,
    });

    const res = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir,
      ZIG_SHA256: wrongVersionArchive.sha256,
      ZIG_MIRROR_URLS: 'https://badhash.example https://wrongver.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('failed to download and verify Zig');
    expect(res.stderr).toContain('sha256 mismatch');
    expect(res.stderr).toContain('invalid extracted toolchain');
    expect(readdirSync(cacheDir)).toEqual([]);
    expect(readdirSync(join(runnerTemp, 'zig-arm-musl'))).toEqual(['bin']);
  });

  it('reuses valid cached Zig without calling curl, rebuilds mismatched cache, and honors PATH zig without RUNNER_TEMP/ZIG_CACHE_DIR/GITHUB_ENV', () => {
    const root = makeTempDir('imcodes-zig-cache-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const runnerTemp = join(root, 'runner-temp');
    const cacheDir = join(root, 'zig-cache');
    const logFile = join(root, 'curl.log');
    mkdirSync(runnerTemp, { recursive: true });

    const goodArchive = createFakeZigArchive(root, 'cache-good', ZIG_VERSION);
    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [`https://cache-src.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
    });

    // 1. Pre-populated valid cache -> 0 curl calls.
    const cachedDir = join(cacheDir, `zig-linux-x86_64-${ZIG_VERSION}`);
    mkdirSync(cachedDir, { recursive: true });
    writeFileSync(join(cachedDir, 'zig'), `#!/bin/bash\necho "${ZIG_VERSION}"\n`);
    chmodSync(join(cachedDir, 'zig'), 0o755);

    const hitRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://cache-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(hitRes.status, hitRes.stderr).toBe(0);
    expect(readCurlCalls(logFile)).toEqual([]);
    expect(hitRes.stdout).toContain('Reusing cached Zig');

    // 2. Corrupted/mismatched cache -> removed and re-downloaded.
    writeFileSync(join(cachedDir, 'zig'), '#!/bin/bash\necho "0.12.0"\n');
    chmodSync(join(cachedDir, 'zig'), 0o755);
    writeFileSync(join(cachedDir, 'stale.marker'), 'corrupt');

    const rebuildRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDir,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://cache-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(rebuildRes.status, rebuildRes.stderr).toBe(0);
    expect(readCurlCalls(logFile).map((c) => c.url)).toEqual([`https://cache-src.example/${TARBALL_NAME}`]);
    expect(existsSync(join(cachedDir, 'stale.marker'))).toBe(false);

    // 3. System PATH zig matching ZIG_VERSION with no RUNNER_TEMP, ZIG_CACHE_DIR, or GITHUB_ENV.
    const sysZigDir = join(root, 'sys-zig');
    const tmpFallback = join(root, 'tmp-fallback');
    const logFile2 = join(root, 'curl-2.log');
    mkdirSync(sysZigDir, { recursive: true });
    mkdirSync(tmpFallback, { recursive: true });
    writeFileSync(join(sysZigDir, 'zig'), `#!/bin/bash\necho "${ZIG_VERSION}"\n`);
    chmodSync(join(sysZigDir, 'zig'), 0o755);
    installMockCurl({ binDir: mockBin, logFile: logFile2, responses: {} });

    const sysRes = runScript({
      PATH: `${sysZigDir}:${mockBin}:${posixDir}`,
      TMPDIR: tmpFallback,
    });
    expect(sysRes.status, sysRes.stderr).toBe(0);
    expect(readCurlCalls(logFile2)).toEqual([]);
    expect(readFileSync(join(tmpFallback, 'zig-arm-musl', 'bin', 'arm-musl-cc'), 'utf8')).toContain(join(sysZigDir, 'zig'));
  });

  it('recovers dangling symlinks, invalid symlink targets, and regular files without following links', () => {
    const root = makeTempDir('imcodes-zig-symlink-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const runnerTemp = join(root, 'runner-temp');
    const logFile = join(root, 'curl.log');
    mkdirSync(runnerTemp, { recursive: true });

    const goodArchive = createFakeZigArchive(root, 'symlink-good', ZIG_VERSION);
    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [`https://symlink-src.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
    });

    // 1. Dangling symlink at ZIG_DIR -> replaced with real toolchain directory; missing target stays missing.
    const cacheDangling = join(root, 'cache-dangling');
    mkdirSync(cacheDangling, { recursive: true });
    const missingTarget = join(root, 'does-not-exist-target');
    const danglingEntry = join(cacheDangling, `zig-linux-x86_64-${ZIG_VERSION}`);
    symlinkSync(missingTarget, danglingEntry);

    const danglingRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheDangling,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://symlink-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(danglingRes.status, danglingRes.stderr).toBe(0);
    expect(lstatSync(danglingEntry).isDirectory()).toBe(true);
    expect(lstatSync(danglingEntry).isSymbolicLink()).toBe(false);
    expect(existsSync(missingTarget)).toBe(false);
    expect(readdirSync(cacheDangling)).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
    expect(existsSync(join(danglingEntry, `zig-linux-x86_64-${ZIG_VERSION}`))).toBe(false);

    // 2. Symlink pointing to an existing invalid directory -> only symlink removed; external directory & sentinel untouched.
    const cacheLiveLink = join(root, 'cache-live-link');
    const externalDir = join(root, 'external-dir');
    mkdirSync(cacheLiveLink, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, 'sentinel.txt'), 'keep-me');
    const liveLinkEntry = join(cacheLiveLink, `zig-linux-x86_64-${ZIG_VERSION}`);
    symlinkSync(externalDir, liveLinkEntry);

    const liveLinkRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheLiveLink,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://symlink-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(liveLinkRes.status, liveLinkRes.stderr).toBe(0);
    expect(lstatSync(liveLinkEntry).isDirectory()).toBe(true);
    expect(lstatSync(liveLinkEntry).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(externalDir, 'sentinel.txt'), 'utf8')).toBe('keep-me');
    expect(existsSync(join(externalDir, 'zig'))).toBe(false);

    // 3. Regular file at ZIG_DIR -> replaced with real toolchain directory.
    const cacheFile = join(root, 'cache-file');
    mkdirSync(cacheFile, { recursive: true });
    const fileEntry = join(cacheFile, `zig-linux-x86_64-${ZIG_VERSION}`);
    writeFileSync(fileEntry, 'not-a-directory');

    const fileRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp,
      ZIG_CACHE_DIR: cacheFile,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_MIRROR_URLS: 'https://symlink-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(fileRes.status, fileRes.stderr).toBe(0);
    expect(lstatSync(fileEntry).isDirectory()).toBe(true);
    expect(existsSync(join(fileEntry, 'zig'))).toBe(true);
    expect(readdirSync(cacheFile)).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
  });

  it('publishes only a single toolchain directory when two cold starts share ZIG_CACHE_DIR concurrently', async () => {
    const root = makeTempDir('imcodes-zig-concurrent-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const sharedCache = join(root, 'shared-cache');
    const runnerTemp1 = join(root, 'runner-temp-1');
    const runnerTemp2 = join(root, 'runner-temp-2');
    const barrierDir = join(root, 'barrier');
    mkdirSync(mockBin, { recursive: true });
    mkdirSync(sharedCache, { recursive: true });
    mkdirSync(runnerTemp1, { recursive: true });
    mkdirSync(runnerTemp2, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    const goodArchive = createFakeZigArchive(root, 'concurrent-good', ZIG_VERSION);
    const curlJsPath = join(mockBin, 'barrier-curl.cjs');
    const curlPath = join(mockBin, 'curl');
    writeFileSync(
      curlJsPath,
      `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
let outPath = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o') outPath = args[++i];
}
const barrierDir = ${JSON.stringify(barrierDir)};
const marker = path.join(barrierDir, String(process.pid));
fs.writeFileSync(marker, 'arrived');
const deadline = Date.now() + 5000;
while (fs.readdirSync(barrierDir).length < 2 && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (fs.readdirSync(barrierDir).length < 2) {
  process.stderr.write('barrier timed out\\n');
  process.exit(99);
}
fs.copyFileSync(${JSON.stringify(goodArchive.archivePath)}, outPath);
`,
    );
    writeFileSync(curlPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(curlJsPath)} "$@"\n`);
    chmodSync(curlPath, 0o755);

    const runAsync = (runnerTemp: string) => new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
      const child = spawn('bash', [SCRIPT_PATH], {
        env: {
          PATH: `${mockBin}:${posixDir}`,
          RUNNER_TEMP: runnerTemp,
          ZIG_CACHE_DIR: sharedCache,
          ZIG_SHA256: goodArchive.sha256,
          ZIG_MIRROR_URLS: 'https://concurrent-src.example',
          ZIG_COMMUNITY_MIRRORS_URL: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('close', (code) => resolvePromise({ code, stderr }));
    });

    const [r1, r2] = await Promise.all([runAsync(runnerTemp1), runAsync(runnerTemp2)]);
    expect(r1.code, r1.stderr).toBe(0);
    expect(r2.code, r2.stderr).toBe(0);

    const topEntries = readdirSync(sharedCache);
    expect(topEntries).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
    const zigDir = join(sharedCache, `zig-linux-x86_64-${ZIG_VERSION}`);
    expect(existsSync(join(zigDir, 'zig'))).toBe(true);
    expect(existsSync(join(zigDir, `zig-linux-x86_64-${ZIG_VERSION}`))).toBe(false);
    expect(readdirSync(zigDir)).toEqual(['zig']);
  });

  it('recovers immediately after SIGTERM/SIGKILL cancellation during publish and leaves no persistent lock artifacts', async () => {
    const root = makeTempDir('imcodes-zig-flock-cancel-');
    const posixDir = buildIsolatedPosixBin(root);
    const mockBin = join(root, 'mock-bin');
    const sharedCache = join(root, 'shared-cache');
    const runnerTemp1 = join(root, 'runner-temp-1');
    const runnerTemp2 = join(root, 'runner-temp-2');
    const logFile = join(root, 'curl.log');
    mkdirSync(sharedCache, { recursive: true });
    mkdirSync(runnerTemp1, { recursive: true });
    mkdirSync(runnerTemp2, { recursive: true });

    const goodArchive = createFakeZigArchive(root, 'cancel-good', ZIG_VERSION);
    installMockCurl({
      binDir: mockBin,
      logFile,
      responses: {
        [`https://cancel-src.example/${TARBALL_NAME}`]: {
          type: 'file',
          path: goodArchive.archivePath,
        },
      },
    });

    // 1. Hold an actual OS flock(LOCK_EX) on sharedCache, launch script with ZIG_LOCK_TIMEOUT=1 -> times out cleanly.
    const readyFile = join(root, 'lock-ready');
    const holder = spawn('python3', [
      '-c',
      `import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX)
open(sys.argv[2], "w").write("locked")
time.sleep(30)
`,
      sharedCache,
      readyFile,
    ]);
    try {
      const waitDeadline = Date.now() + 3000;
      while (!existsSync(readyFile) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(readyFile)).toBe(true);

      // Process 1 waits on flock while holder holds it; verify lock timeout leaves zero lock dirs/files.
      const timeoutRes = runScript({
        PATH: `${mockBin}:${posixDir}`,
        RUNNER_TEMP: runnerTemp1,
        ZIG_CACHE_DIR: sharedCache,
        ZIG_SHA256: goodArchive.sha256,
        ZIG_LOCK_TIMEOUT: '1',
        ZIG_MIRROR_URLS: 'https://cancel-src.example',
        ZIG_COMMUNITY_MIRRORS_URL: '',
      });
      expect(timeoutRes.status).not.toBe(0);
      expect(timeoutRes.stderr).toContain('timed out waiting for Zig cache lock');
      expect(readdirSync(sharedCache)).toEqual([]);

      // Simulate hard cancellation (SIGKILL) of the lock holder itself -> kernel releases flock immediately.
      holder.kill('SIGKILL');
      await new Promise((resolveExit) => holder.once('close', resolveExit));
    } finally {
      try { holder.kill('SIGKILL'); } catch { /* already dead */ }
    }

    // Immediate retry with ZIG_LOCK_TIMEOUT=1 succeeds with zero manual cleanup and single-layer cache.
    const retryRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp2,
      ZIG_CACHE_DIR: sharedCache,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_LOCK_TIMEOUT: '1',
      ZIG_MIRROR_URLS: 'https://cancel-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(retryRes.status, retryRes.stderr).toBe(0);
    expect(readdirSync(sharedCache)).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
    expect(existsSync(join(sharedCache, `zig-linux-x86_64-${ZIG_VERSION}`, 'zig'))).toBe(true);

    // 2. SIGTERM sent right as Process A enters publish/flock leaves no lock artifact, and Process B succeeds immediately.
    const sharedCache2 = join(root, 'shared-cache-2');
    const runnerTemp3 = join(root, 'runner-temp-3');
    const runnerTemp4 = join(root, 'runner-temp-4');
    const lockEntered = join(root, 'lock-entered');
    const shimBin = join(root, 'shim-bin');
    mkdirSync(sharedCache2, { recursive: true });
    mkdirSync(runnerTemp3, { recursive: true });
    mkdirSync(runnerTemp4, { recursive: true });
    mkdirSync(shimBin, { recursive: true });

    // Wrap python3 only for Process A so it signals lock-entered right after invoking the lock helper and stalls before releasing.
    const realPython = execFileSync('bash', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim();
    const pyShimJs = join(shimBin, 'py-shim.cjs');
    const pyShim = join(shimBin, 'python3');
    writeFileSync(
      pyShimJs,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[1] === 'publish') {
  fs.writeFileSync(${JSON.stringify(lockEntered)}, 'entered');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
}
const res = spawnSync(${JSON.stringify(realPython)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
    );
    writeFileSync(pyShim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(pyShimJs)} "$@"\n`);
    chmodSync(pyShim, 0o755);

    const killedProc = spawn('bash', [SCRIPT_PATH], {
      env: {
        PATH: `${shimBin}:${mockBin}:${posixDir}`,
        RUNNER_TEMP: runnerTemp3,
        ZIG_CACHE_DIR: sharedCache2,
        ZIG_SHA256: goodArchive.sha256,
        ZIG_LOCK_TIMEOUT: '1',
        ZIG_MIRROR_URLS: 'https://cancel-src.example',
        ZIG_COMMUNITY_MIRRORS_URL: '',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const waitEntered = Date.now() + 5000;
    while (!existsSync(lockEntered) && Date.now() < waitEntered) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(lockEntered)).toBe(true);
    process.kill(-killedProc.pid!, 'SIGTERM');
    await new Promise((resolveExit) => killedProc.once('close', resolveExit));

    // Zero lock artifacts exist in sharedCache2; immediate retry recovers cleanly.
    expect(readdirSync(sharedCache2).some((name) => name.includes('lock'))).toBe(false);
    const recoverRes = runScript({
      PATH: `${mockBin}:${posixDir}`,
      RUNNER_TEMP: runnerTemp4,
      ZIG_CACHE_DIR: sharedCache2,
      ZIG_SHA256: goodArchive.sha256,
      ZIG_LOCK_TIMEOUT: '1',
      ZIG_MIRROR_URLS: 'https://cancel-src.example',
      ZIG_COMMUNITY_MIRRORS_URL: '',
    });
    expect(recoverRes.status, recoverRes.stderr).toBe(0);
    expect(readdirSync(sharedCache2)).toEqual([`zig-linux-x86_64-${ZIG_VERSION}`]);
    expect(existsSync(join(sharedCache2, `zig-linux-x86_64-${ZIG_VERSION}`, 'zig'))).toBe(true);
  });

  it('stays compatible with macOS Bash 3.2 and BSD mktemp (no declare -A, trailing XXXXXX, guarded empty arrays)', () => {
    const scriptRaw = readFileSync(SCRIPT_PATH, 'utf8');
    expect(scriptRaw).not.toMatch(/^\s*declare\s+-[A-Za-z]*A\b/m);
    expect(scriptRaw).not.toMatch(/mktemp[^\n]*XXXXXX[^\s"')]+/);
    const mktempTemplates = [...scriptRaw.matchAll(/mktemp(?:\s+-d)?\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(mktempTemplates.length).toBeGreaterThanOrEqual(2);
    for (const tpl of mktempTemplates) {
      expect(tpl, `mktemp template must end with XXXXXX for BSD compatibility: ${tpl}`).toMatch(/XXXXXX$/);
    }
    expect(scriptRaw).not.toMatch(/(?<!\+)\"\$\{MIRROR_URLS\[@\]\}\"/);
    expect(scriptRaw).not.toMatch(/(?<!\+)\"\$\{FAILURE_REASONS\[@\]\}\"/);
    expect(scriptRaw).not.toMatch(/(?<!\+)\"\$\{DEFAULT_ZIG_MIRRORS\[@\]\}\"/);
    expect(scriptRaw).toContain('shasum -a 256 -c -');
  });
});
