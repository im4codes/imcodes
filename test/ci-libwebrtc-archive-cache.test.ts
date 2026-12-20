import { spawn, spawnSync } from 'node:child_process';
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
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const SCRIPT_PATH = resolve('scripts/ci-libwebrtc-archive-cache.sh');
const ASSET_NAME = 'imcodes-libwebrtc-sdk-test.tar.gz';

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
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

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function findCommandLineIndex(script: string, pattern: RegExp): number {
  const lines = script.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (pattern.test(trimmed)) return i;
  }
  return -1;
}

function assertOrderedCommands(
  script: string,
  commands: ReadonlyArray<{ label: string; pattern: RegExp }>,
  context: string,
): void {
  const indices = commands.map(({ label, pattern }) => {
    const index = findCommandLineIndex(script, pattern);
    expect(index, `${context}: missing non-comment command "${label}"`).toBeGreaterThanOrEqual(0);
    return { label, index };
  });
  for (let i = 1; i < indices.length; i += 1) {
    const prev = indices[i - 1]!;
    const curr = indices[i]!;
    expect(
      prev.index,
      `${context}: expected "${prev.label}" (line ${prev.index + 1}) before "${curr.label}" (line ${curr.index + 1})`,
    ).toBeLessThan(curr.index);
  }
}

const FETCH_INSTALL_VERIFY_STORE_COMMANDS = [
  { label: 'fetch', pattern: /^bash scripts\/ci-libwebrtc-archive-cache\.sh fetch\b/ },
  { label: 'install', pattern: /^node scripts\/install-libwebrtc-sdk\.mjs\b/ },
  { label: 'verify-sdk-lock', pattern: /^node scripts\/libwebrtc-sdk-artifacts\.mjs verify-sdk-lock\b/ },
  { label: 'store', pattern: /^bash scripts\/ci-libwebrtc-archive-cache\.sh store\b/ },
] as const;

function setupFixture(content = 'libwebrtc-archive-bytes-v1') {
  const root = makeTempDir('imcodes-libwebrtc-cache-');
  const binDir = join(root, 'bin');
  const cacheDir = join(root, 'cache');
  const downloadDir = join(root, 'download');
  const sourceDir = join(root, 'source');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(downloadDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });

  const remotePayload = Buffer.from(content);
  const sha = sha256Hex(remotePayload);
  const remoteArchive = join(sourceDir, ASSET_NAME);
  writeFileSync(remoteArchive, remotePayload);

  const lockPath = join(root, 'libwebrtc-sdk.lock.json');
  writeFileSync(lockPath, JSON.stringify({
    manifestVersion: 2,
    repository: 'im4codes/imcodes',
    releaseTag: 'libwebrtc-sdk-test-tag',
    assetName: ASSET_NAME,
    sha256: sha,
  }));

  const ghCallsFile = join(root, 'gh-calls.log');
  const sleepCallsFile = join(root, 'sleep-calls.log');
  const ghFailCountFile = join(root, 'gh-fail-count');
  const ghFailExitFile = join(root, 'gh-fail-exit');
  writeFileSync(ghFailCountFile, '0');
  writeFileSync(ghFailExitFile, '1');
  const ghStub = join(binDir, 'gh');
  writeFileSync(
    ghStub,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${ghCallsFile}"
remaining="$(cat "${ghFailCountFile}")"
if [ "$remaining" -gt 0 ]; then
  echo "$((remaining - 1))" > "${ghFailCountFile}"
  echo "HTTP 502 simulated transient error" >&2
  exit "$(cat "${ghFailExitFile}")"
fi
out_dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--dir" ]; then
    out_dir="$2"
    shift 2
    continue
  fi
  shift
done
cp "${remoteArchive}" "$out_dir/${ASSET_NAME}"
`,
  );
  chmodSync(ghStub, 0o755);

  const sleepStub = join(binDir, 'sleep');
  writeFileSync(
    sleepStub,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${sleepCallsFile}"
`,
  );
  chmodSync(sleepStub, 0o755);

  const baseEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    };
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  };

  const ghCalls = (): string[] =>
    existsSync(ghCallsFile)
      ? readFileSync(ghCallsFile, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];

  const sleepCalls = (): string[] =>
    existsSync(sleepCallsFile)
      ? readFileSync(sleepCallsFile, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];

  return {
    root,
    binDir,
    cacheDir,
    downloadDir,
    remotePayload,
    remoteArchive,
    sha,
    lockPath,
    ghFailCountFile,
    ghFailExitFile,
    baseEnv,
    ghCalls,
    sleepCalls,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { chmodSync(dir, 0o755); } catch { /* ignore */ }
    try { chmodSync(join(dir, 'cache'), 0o755); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CI libwebrtc archive cache and controlled-node upload wiring', () => {
  it('parses ci.yml and build-node-exe.yml cleanly and wires fetch/store around verify-sdk-lock', () => {
    const ci = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as WorkflowDoc;
    const standalone = parseYaml(readFileSync('.github/workflows/build-node-exe.yml', 'utf8')) as WorkflowDoc;

    // 1. macos-remote-desktop-components in ci.yml
    const macRdStep = ci.jobs['macos-remote-desktop-components']?.steps?.find(
      (s) => s.name === 'Install and build from the pinned libwebrtc SDKs (x64 & arm64)',
    );
    expect(macRdStep?.run).toBeTruthy();
    assertOrderedCommands(
      macRdStep!.run!,
      [
        ...FETCH_INSTALL_VERIFY_STORE_COMMANDS,
        { label: 'cleanup download dir', pattern: /^rm -rf "\$download"$/ },
      ],
      'ci.yml macos-remote-desktop-components',
    );

    // 2. controlled-node-executables macOS + Linux + Windows + upload
    const cneSteps = ci.jobs['controlled-node-executables']?.steps ?? [];
    const macCacheRestore = cneSteps.find((s) => s.id === 'macos_libwebrtc_sdk_cache');
    expect(macCacheRestore?.uses).toBe('actions/cache@v4');
    expect(macCacheRestore?.with?.path).toBe('${{ runner.temp }}/libwebrtc-sdk-archives');

    const linuxCacheRestore = cneSteps.find((s) => s.id === 'linux_libwebrtc_sdk_cache');
    expect(linuxCacheRestore?.uses).toBe('actions/cache@v4');
    expect(linuxCacheRestore?.with?.path).toBe('${{ runner.temp }}/libwebrtc-sdk-archives-linux');

    for (const stepName of [
      'Build, sign and notarize the macOS remote-desktop components',
      'Build and test the Linux remote-desktop worker from the SDK',
    ]) {
      const step = cneSteps.find((s) => s.name === stepName);
      expect(step?.run).toBeTruthy();
      assertOrderedCommands(
        step!.run!,
        FETCH_INSTALL_VERIFY_STORE_COMMANDS,
        `ci.yml controlled-node-executables (${stepName})`,
      );
    }

    const winDownload = cneSteps.find((s) => s.name === 'Download fixed libwebrtc foundation SDK');
    expect(winDownload?.run).toContain('for ($attempt = 1; $attempt -le 3; $attempt++)');
    expect(winDownload?.run).toContain('gh release download');

    // 3. Upload controlled-node executable uses compression-level: 0 and retains all downstream paths
    const uploadStep = cneSteps.find((s) => s.name === 'Upload controlled-node executable');
    expect(uploadStep?.uses).toBe('actions/upload-artifact@v4');
    expect(uploadStep?.with?.name).toBe('controlled-node-${{ matrix.key }}');
    expect(uploadStep?.with?.['compression-level']).toBe(0);
    const uploadPath = String(uploadStep?.with?.path ?? '');
    for (const required of [
      'dist-node-exe/${{ matrix.artifact }}',
      'dist-node-exe/${{ matrix.artifact }}.manifest.json',
      'dist-node-exe/desktop-release*.manifest.json',
      'dist-node-exe/source-commit-${{ matrix.key }}.txt',
      'dist-node-exe/computer-use-helper/**',
      'dist-node-exe/*.dmg',
      'dist-node-exe/remote-desktop-worker/**',
      'dist-node-exe/aidesk-local-ui/**',
      'dist-node-exe/daemon-runtime/**',
      'dist-node-exe/installers/**',
    ]) {
      expect(uploadPath).toContain(required);
    }

    // 3b. Both ci.yml and build-node-exe.yml retry large executable uploads 3 times with backoff,
    // overwrite: true, identical with: inputs, and fail-closed attempt 3 (no always()).
    type UploadStep = {
      id?: string;
      name?: string;
      if?: string;
      'continue-on-error'?: boolean;
      shell?: string;
      run?: string;
      uses?: string;
      with?: Record<string, unknown>;
    };
    const assertUploadRetries = (
      steps: UploadStep[],
      label: string,
      ids: [string, string, string],
      firstName: string,
    ) => {
      const idx1 = steps.findIndex((s) => s.id === ids[0]);
      expect(idx1, `${label}: missing ${ids[0]}`).toBeGreaterThan(-1);
      const s1 = steps[idx1]!;
      const wait2 = steps[idx1 + 1]!;
      const s2 = steps[idx1 + 2]!;
      const wait3 = steps[idx1 + 3]!;
      const s3 = steps[idx1 + 4]!;

      expect(s1.name, `${label}: attempt 1 name`).toBe(firstName);
      expect(s2.id, `${label}: attempt 2 id`).toBe(ids[1]);
      expect(s3.id, `${label}: attempt 3 id`).toBe(ids[2]);

      const expectedIf2 = `steps.${ids[0]}.outcome == 'failure'`;
      const expectedIf3 = `steps.${ids[0]}.outcome == 'failure' && steps.${ids[1]}.outcome == 'failure'`;
      expect(wait2.if, `${label}: wait2 if`).toBe(expectedIf2);
      expect(wait2.shell, `${label}: wait2 shell`).toBe('bash');
      expect(wait2.run, `${label}: wait2 sleep`).toBe('sleep 15');
      expect(s2.if, `${label}: attempt 2 if`).toBe(expectedIf2);

      expect(wait3.if, `${label}: wait3 if`).toBe(expectedIf3);
      expect(wait3.shell, `${label}: wait3 shell`).toBe('bash');
      expect(wait3.run, `${label}: wait3 sleep`).toBe('sleep 30');
      expect(s3.if, `${label}: attempt 3 if`).toBe(expectedIf3);

      expect(s1['continue-on-error'], `${label}: attempt 1 continue-on-error`).toBe(true);
      expect(s2['continue-on-error'], `${label}: attempt 2 continue-on-error`).toBe(true);
      expect(s3['continue-on-error'], `${label}: attempt 3 must fail closed`).toBeUndefined();

      for (const [attempt, step] of [[1, s1], [2, s2], [3, s3]] as const) {
        expect(step.uses, `${label}: attempt ${attempt} uses`).toBe('actions/upload-artifact@v4');
        expect(step.with?.overwrite, `${label}: attempt ${attempt} overwrite`).toBe(true);
        expect(step.with?.['if-no-files-found'], `${label}: attempt ${attempt} if-no-files-found`).toBe('error');
        expect(step.with?.['retention-days'], `${label}: attempt ${attempt} retention-days`).toBe(30);
        expect(String(step.if ?? ''), `${label}: attempt ${attempt} must not use always()`).not.toContain('always()');
      }
      expect(s2.with, `${label}: attempt 2 with parity`).toEqual(s1.with);
      expect(s3.with, `${label}: attempt 3 with parity`).toEqual(s1.with);
    };

    assertUploadRetries(
      cneSteps as UploadStep[],
      'ci.yml',
      ['upload_controlled_node_1', 'upload_controlled_node_2', 'upload_controlled_node_3'],
      'Upload controlled-node executable',
    );

    // 4. build-node-exe.yml mirrors macOS + Linux cache wiring and Windows retries
    const bneSteps = standalone.jobs[Object.keys(standalone.jobs)[0]!]?.steps ?? [];
    assertUploadRetries(
      bneSteps as UploadStep[],
      'build-node-exe.yml',
      ['upload_executable_1', 'upload_executable_2', 'upload_executable_3'],
      'Upload executable artifact',
    );
    for (const stepName of [
      'Build, sign and notarize the macOS remote-desktop components',
      'Build and test the Linux remote-desktop worker from the SDK',
    ]) {
      const step = bneSteps.find((s) => s.name === stepName);
      expect(step?.run).toBeTruthy();
      assertOrderedCommands(
        step!.run!,
        FETCH_INSTALL_VERIFY_STORE_COMMANDS,
        `build-node-exe.yml (${stepName})`,
      );
    }
    const bneWinDownload = bneSteps.find((s) => s.name === 'Download fixed libwebrtc foundation SDK');
    expect(bneWinDownload?.run).toContain('for ($attempt = 1; $attempt -le 3; $attempt++)');
    expect(bneWinDownload?.run).toContain('gh release download');

    // Negative check: comment-only or missing verify-sdk-lock must fail assertOrderedCommands.
    const commentedOnly = [
      '# The installer and verify-sdk-lock run below',
      'bash scripts/ci-libwebrtc-archive-cache.sh fetch foo',
      'node scripts/install-libwebrtc-sdk.mjs --target linux-x64',
      'bash scripts/ci-libwebrtc-archive-cache.sh store foo',
    ].join('\n');
    expect(() =>
      assertOrderedCommands(commentedOnly, FETCH_INSTALL_VERIFY_STORE_COMMANDS, 'negative-fixture'),
    ).toThrow(/missing non-comment command "verify-sdk-lock"/);
  });

  it('hits verified local archive cache with zero gh calls and skips re-download', () => {
    const f = setupFixture();
    writeFileSync(join(f.cacheDir, ASSET_NAME), f.remotePayload);
    const res = spawnSync(
      '/bin/bash',
      [SCRIPT_PATH, 'fetch', f.lockPath, f.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
      { env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }), encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(f.downloadDir, ASSET_NAME))).toEqual(f.remotePayload);
    expect(f.ghCalls()).toHaveLength(0);
  });

  it('discards corrupted existing download archive and recovers from verified local cache without network', () => {
    const f = setupFixture();
    writeFileSync(join(f.downloadDir, ASSET_NAME), 'corrupt-download');
    writeFileSync(join(f.cacheDir, ASSET_NAME), f.remotePayload);
    const res = spawnSync(
      '/bin/bash',
      [SCRIPT_PATH, 'fetch', f.lockPath, f.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
      { env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }), encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('sha256 mismatch');
    expect(readFileSync(join(f.downloadDir, ASSET_NAME))).toEqual(f.remotePayload);
    expect(f.ghCalls()).toHaveLength(0);
  });

  it('warns and falls back to retrying gh release download on local cache SHA mismatch or unset/empty/missing cache', () => {
    // 1. Corrupt local cache + 2 transient gh failures -> succeeds on attempt 3
    const f = setupFixture();
    writeFileSync(join(f.cacheDir, ASSET_NAME), 'stale-or-corrupt-bytes');
    writeFileSync(f.ghFailCountFile, '2');
    const res = spawnSync(
      '/bin/bash',
      [SCRIPT_PATH, 'fetch', f.lockPath, f.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
      { env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }), encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('sha256 mismatch');
    expect(f.ghCalls()).toHaveLength(3);
    expect(f.sleepCalls()).toEqual(['5', '15']);
    expect(readFileSync(join(f.downloadDir, ASSET_NAME))).toEqual(f.remotePayload);

    // 2. Unset, empty, and nonexistent cache dirs all fall back cleanly to gh
    for (const cacheValue of [undefined, '', join(f.root, 'does-not-exist')]) {
      const targetDir = makeTempDir('imcodes-libwebrtc-dl-');
      const r = spawnSync(
        'bash',
        [SCRIPT_PATH, 'fetch', f.lockPath, targetDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
        { env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: cacheValue }), encoding: 'utf8' },
      );
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(targetDir, ASSET_NAME))).toEqual(f.remotePayload);
    }

    // 3. Persistent gh failure exits with gh's exit code after exactly 3 attempts and 5s/15s backoffs,
    // even when external IMCODES_LIBWEBRTC_DOWNLOAD_RETRIES is set to 4, an overflowing integer, or non-numeric.
    for (const retryOverride of [undefined, '4', '99999999999999999999', '0', 'not-a-number']) {
      const f2 = setupFixture();
      writeFileSync(f2.ghFailCountFile, '5');
      writeFileSync(f2.ghFailExitFile, '7');
      const failed = spawnSync(
        'bash',
        [SCRIPT_PATH, 'fetch', f2.lockPath, f2.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
        {
          env: f2.baseEnv({
            IMCODES_LIBWEBRTC_ARCHIVE_CACHE: undefined,
            IMCODES_LIBWEBRTC_DOWNLOAD_RETRIES: retryOverride,
          }),
          encoding: 'utf8',
        },
      );
      expect(failed.status, `retryOverride=${String(retryOverride)}`).toBe(7);
      expect(f2.ghCalls(), `retryOverride=${String(retryOverride)}`).toHaveLength(3);
      expect(f2.sleepCalls(), `retryOverride=${String(retryOverride)}`).toEqual(['5', '15']);
    }
  });

  it('stores verified archives atomically, skips mismatched/unset/read-only safely, and supports concurrent writers', async () => {
    const f = setupFixture();

    // Unset cache env -> no-op exit 0
    const unsetRes = spawnSync('bash', [SCRIPT_PATH, 'store', f.lockPath, f.remoteArchive, ASSET_NAME], {
      env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: undefined }),
      encoding: 'utf8',
    });
    expect(unsetRes.status).toBe(0);

    // Mismatched source archive -> refused with warning, cache stays empty
    const badSrc = join(f.root, 'bad.tar.gz');
    writeFileSync(badSrc, 'wrong-bytes');
    const badRes = spawnSync('bash', [SCRIPT_PATH, 'store', f.lockPath, badSrc, ASSET_NAME], {
      env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }),
      encoding: 'utf8',
    });
    expect(badRes.status).toBe(0);
    expect(badRes.stderr).toContain('sha256 mismatch');
    expect(existsSync(join(f.cacheDir, ASSET_NAME))).toBe(false);

    // Concurrent stores into the same cache directory produce exact content and no temp leftovers
    const runStore = () => new Promise<number>((resolveCode) => {
      const child = spawn('bash', [SCRIPT_PATH, 'store', f.lockPath, f.remoteArchive, ASSET_NAME], {
        env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }),
      });
      child.on('exit', (code) => resolveCode(code ?? 1));
    });
    const [c1, c2] = await Promise.all([runStore(), runStore()]);
    expect([c1, c2]).toEqual([0, 0]);
    expect(readFileSync(join(f.cacheDir, ASSET_NAME))).toEqual(f.remotePayload);
    expect(readdirSync(f.cacheDir)).toEqual([ASSET_NAME]);

    // Read-only cache dir (non-root) -> warns and exits 0 without failing build
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roCache = join(f.root, 'ro-cache');
      mkdirSync(roCache, { mode: 0o555 });
      const roRes = spawnSync('bash', [SCRIPT_PATH, 'store', f.lockPath, f.remoteArchive, ASSET_NAME], {
        env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: roCache }),
        encoding: 'utf8',
      });
      expect(roRes.status).toBe(0);
      expect(roRes.stderr).toContain('failed to write');
      expect(readdirSync(roCache)).toEqual([]);
      chmodSync(roCache, 0o755);
    }
  });

  it('works when only macOS-style shasum -a 256 is available and rejects unsafe asset names', () => {
    const f = setupFixture();
    writeFileSync(join(f.cacheDir, ASSET_NAME), f.remotePayload);
    const macBin = makeTempDir('imcodes-mac-shasum-');
    // Build a minimal PATH directory WITHOUT sha256sum so sha256_file MUST use shasum -a 256.
    const nodePath = process.execPath;
    const shasumCalls = join(f.root, 'shasum-calls.log');
    for (const tool of ['awk', 'cp', 'mkdir', 'mktemp', 'mv', 'rm', 'sleep', 'cat']) {
      for (const candidate of [`/usr/bin/${tool}`, `/bin/${tool}`]) {
        if (existsSync(candidate)) {
          const dest = join(macBin, tool);
          if (!existsSync(dest)) {
            writeFileSync(dest, `#!/bin/bash\nexec "${candidate}" "$@"\n`);
            chmodSync(dest, 0o755);
          }
          break;
        }
      }
    }
    const nodeShim = join(macBin, 'node');
    writeFileSync(nodeShim, `#!/bin/bash\nexec "${nodePath}" "$@"\n`);
    chmodSync(nodeShim, 0o755);
    const shasumShim = join(macBin, 'shasum');
    writeFileSync(
      shasumShim,
      `#!/bin/bash
if [ "$1" = "-a" ] && [ "$2" = "256" ]; then
  shift 2
  echo "$1" >> "${shasumCalls}"
  "${nodePath}" -e "const fs=require('node:fs'),c=require('node:crypto');console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex') + '  ' + process.argv[1]);" "$1"
else
  exit 2
fi
`,
    );
    chmodSync(shasumShim, 0o755);
    const res = spawnSync(
      '/bin/bash',
      [SCRIPT_PATH, 'fetch', f.lockPath, f.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', ASSET_NAME],
      {
        env: {
          PATH: macBin,
          IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir,
        },
        encoding: 'utf8',
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(shasumCalls)).toBe(true);
    expect(readFileSync(join(f.downloadDir, ASSET_NAME))).toEqual(f.remotePayload);

    // Unsafe asset name must fail closed.
    for (const unsafe of ['../evil.tar.gz', 'sub/evil.tar.gz', '']) {
      const bad = spawnSync(
        'bash',
        [SCRIPT_PATH, 'fetch', f.lockPath, f.downloadDir, 'libwebrtc-sdk-test-tag', 'im4codes/imcodes', unsafe],
        { env: f.baseEnv({ IMCODES_LIBWEBRTC_ARCHIVE_CACHE: f.cacheDir }), encoding: 'utf8' },
      );
      expect(bad.status).not.toBe(0);
    }
  });
});
