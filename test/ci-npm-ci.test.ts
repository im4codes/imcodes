import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(__dirname, '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'ci-npm-ci.sh');

function resolveBashExecutable(): string | null {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const BASH_BIN = resolveBashExecutable();

describe('scripts/ci-npm-ci.sh install environment contract', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-npm-ci-test-'));
    dirs.push(dir);
    return dir;
  };

  it('keeps QODER_SKIP_DOWNLOAD and CUDA skip defaults scoped inside scripts/ci-npm-ci.sh', () => {
    const source = readFileSync(SCRIPT_PATH, 'utf8');
    expect(source).toContain('export npm_config_onnxruntime_node_install_cuda="${npm_config_onnxruntime_node_install_cuda:-skip}"');
    expect(source).toContain('export QODER_SKIP_DOWNLOAD="${QODER_SKIP_DOWNLOAD:-1}"');
  });

  it.skipIf(!BASH_BIN)(
    'defaults QODER_SKIP_DOWNLOAD=1 and CUDA skip for npm ci, while honoring explicit caller overrides',
    async () => {
      const root = scratch();
      const binDir = join(root, 'bin');
      const workDir = join(root, 'work');
      const capturePath = join(root, 'captured.env');
      const argsPath = join(root, 'captured.args');

      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const fakeNpm = join(binDir, 'npm');
      writeFileSync(
        fakeNpm,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'printf "%s\\n" "$@" > "$TEST_ARGS_FILE"',
          'printf "QODER_SKIP_DOWNLOAD=%s\\nCUDA=%s\\n" "${QODER_SKIP_DOWNLOAD:-}" "${npm_config_onnxruntime_node_install_cuda:-}" > "$TEST_ENV_FILE"',
        ].join('\n') + '\n',
        'utf8',
      );
      chmodSync(fakeNpm, 0o755);

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        CI_NPM_CI_MAX_ATTEMPTS: '1',
        TEST_ENV_FILE: capturePath,
        TEST_ARGS_FILE: argsPath,
      };
      delete baseEnv.QODER_SKIP_DOWNLOAD;
      delete baseEnv.npm_config_onnxruntime_node_install_cuda;

      // 1. Default CI invocation sets QODER_SKIP_DOWNLOAD=1 and CUDA skip without --legacy-peer-deps.
      await execFileAsync(BASH_BIN!, [SCRIPT_PATH, workDir], { env: baseEnv });
      expect(readFileSync(capturePath, 'utf8')).toBe('QODER_SKIP_DOWNLOAD=1\nCUDA=skip\n');
      const capturedArgs = readFileSync(argsPath, 'utf8');
      expect(capturedArgs).toContain('ci\n');
      expect(capturedArgs).not.toContain('--legacy-peer-deps');

      // 2. Explicit caller overrides are preserved verbatim.
      await execFileAsync(BASH_BIN!, [SCRIPT_PATH, workDir], {
        env: {
          ...baseEnv,
          QODER_SKIP_DOWNLOAD: '0',
          npm_config_onnxruntime_node_install_cuda: 'force',
        },
      });
      expect(readFileSync(capturePath, 'utf8')).toBe('QODER_SKIP_DOWNLOAD=0\nCUDA=force\n');
    },
  );

  it('keeps @opencode/core optional Claude peer aligned via package.json overrides so standard npm ci works without dropping locked peers', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      overrides?: Record<string, unknown>;
    };
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, {
        version?: string;
        peer?: boolean;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      }>;
    };

    expect(pkg.dependencies?.['@anthropic-ai/claude-agent-sdk']).toBeTruthy();
    expect(pkg.overrides?.['onnxruntime-node']).toBe('1.20.1');
    expect(pkg.overrides?.['@opencode/core']).toEqual({
      '@anthropic-ai/claude-agent-sdk': '$@anthropic-ai/claude-agent-sdk',
    });

    const lockPackages = lock.packages ?? {};
    const opencodeCoreEntries = Object.entries(lockPackages).filter(
      ([key]) => key === 'node_modules/@opencode/core' || key.endsWith('/node_modules/@opencode/core'),
    );
    expect(opencodeCoreEntries.length).toBeGreaterThanOrEqual(1);
    for (const [, meta] of opencodeCoreEntries) {
      if (meta.peerDependencies?.['@anthropic-ai/claude-agent-sdk']) {
        expect(meta.peerDependenciesMeta?.['@anthropic-ai/claude-agent-sdk']?.optional).toBe(true);
      }
    }

    // Required/locked peers that `--legacy-peer-deps` would drop stay present in package-lock.json.
    for (const requiredLockKey of [
      'node_modules/@ai-sdk/provider-utils',
      'node_modules/@ai-sdk/provider-utils/node_modules/@ai-sdk/provider',
      'node_modules/graphql',
      'node_modules/redis',
      'node_modules/web-tree-sitter',
      'node_modules/@anthropic-ai/claude-agent-sdk',
    ]) {
      expect(lockPackages[requiredLockKey]?.version).toBeTruthy();
    }
  });

  function setupStampHarness(options?: {
    withLockfile?: boolean;
    pkgJson?: Record<string, unknown>;
    copyScript?: boolean;
  }) {
    const root = scratch();
    const binDir = join(root, 'bin');
    const workDir = join(root, 'work');
    const logPath = join(root, 'npm-calls.jsonl');
    const attemptPath = join(root, 'attempt.txt');

    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    let scriptPath = SCRIPT_PATH;
    if (options?.copyScript) {
      const scriptsDir = join(workDir, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      scriptPath = join(scriptsDir, 'ci-npm-ci.sh');
      writeFileSync(scriptPath, readFileSync(SCRIPT_PATH, 'utf8'), 'utf8');
      chmodSync(scriptPath, 0o755);
    }

    writeFileSync(
      join(workDir, 'package.json'),
      JSON.stringify(options?.pkgJson ?? { name: 'stamp-test', private: true }, null, 2),
      'utf8',
    );
    if (options?.withLockfile !== false) {
      writeFileSync(
        join(workDir, 'package-lock.json'),
        JSON.stringify({ name: 'stamp-test', lockfileVersion: 3, packages: {} }, null, 2),
        'utf8',
      );
    }

    const fakeNpmJs = join(root, 'fake-npm.cjs');
    writeFileSync(
      fakeNpmJs,
      [
        "const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
        "const { join } = require('node:path');",
        "const args = process.argv.slice(2);",
        "if (args[0] === '-v' || args[0] === '--version') {",
        "  process.stdout.write((process.env.TEST_NPM_VERSION || '10.9.0') + '\\n');",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'config' && args[1] === 'get') {",
        "  if (process.env.TEST_NPM_CONFIG_FAIL === '1') process.exit(1);",
        "  if (process.env.TEST_NPM_CONFIG_EMPTY === '1') process.exit(0);",
        "  const home = process.env.HOME || process.env.USERPROFILE || '';",
        "  const userconfig = process.env.npm_config_userconfig || process.env.NPM_CONFIG_USERCONFIG || (home ? join(home, '.npmrc') : '');",
        "  const globalconfig = process.env.npm_config_globalconfig || process.env.NPM_CONFIG_GLOBALCONFIG || process.env.TEST_GLOBAL_NPMRC || join(process.cwd(), '.fake-global-npmrc');",
        "  process.stdout.write('userconfig=' + userconfig + '\\nglobalconfig=' + globalconfig + '\\n');",
        "  process.exit(0);",
        "}",
        "const logFile = process.env.TEST_NPM_LOG;",
        "const attemptFile = process.env.TEST_ATTEMPT_FILE;",
        "const prev = existsSync(attemptFile) ? Number(readFileSync(attemptFile, 'utf8')) : 0;",
        "const callNum = args[0] === 'ci' ? prev + 1 : prev;",
        "if (args[0] === 'ci') writeFileSync(attemptFile, String(callNum));",
        "appendFileSync(logFile, JSON.stringify({ args, callNum }) + '\\n');",
        "if (args[0] === 'ci') {",
        "  const failCount = Number(process.env.TEST_FAIL_CI_COUNT || '0');",
        "  if (callNum <= failCount) process.exit(1);",
        "  mkdirSync(join(process.cwd(), 'node_modules'), { recursive: true });",
        "  writeFileSync(join(process.cwd(), 'node_modules', '.package-lock.json'), '{}');",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'install' && process.env.TEST_WRITE_REPAIRED_NDC === '1') {",
        "  const prefixIdx = args.indexOf('--prefix');",
        "  const targetRoot = prefixIdx >= 0 ? args[prefixIdx + 1] : process.cwd();",
        "  const depDir = join(targetRoot, 'node_modules', 'node-datachannel');",
        "  mkdirSync(depDir, { recursive: true });",
        "  writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: 'node-datachannel', version: '0.32.3', type: 'module', main: './index.js' }));",
        "  writeFileSync(join(depDir, 'index.js'), 'export default { ok: true };\\n');",
        "  process.exit(0);",
        "}",
        "process.exit(0);",
      ].join('\n'),
      'utf8',
    );

    const fakeNpm = join(binDir, 'npm');
    writeFileSync(
      fakeNpm,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeNpmJs)} "$@"\n`,
      'utf8',
    );
    chmodSync(fakeNpm, 0o755);

    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      CI_NPM_CI_MAX_ATTEMPTS: '1',
      IMCODES_NPM_CLI: fakeNpmJs,
      TEST_NPM_LOG: logPath,
      TEST_ATTEMPT_FILE: attemptPath,
    };
    delete baseEnv.QODER_SKIP_DOWNLOAD;
    delete baseEnv.npm_config_onnxruntime_node_install_cuda;
    delete baseEnv.CI_NPM_CI_FORCE;

    const readCalls = (): Array<{ args: string[]; callNum: number }> => (
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { args: string[]; callNum: number })
        : []
    );

    const resetAttemptCounter = () => {
      rmSync(attemptPath, { force: true });
    };

    return { root, workDir, scriptPath, baseEnv, readCalls, resetAttemptCounter };
  }

  it.skipIf(!BASH_BIN)(
    'passes --prefer-offline --no-audit --no-fund on attempt 1 and drops --prefer-offline on retry attempts',
    async () => {
      const { workDir, scriptPath, baseEnv, readCalls } = setupStampHarness();
      const { stdout } = await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          CI_NPM_CI_MAX_ATTEMPTS: '2',
          TEST_FAIL_CI_COUNT: '1',
        },
      });
      expect(stdout).toContain('npm ci attempt 1/2');
      expect(stdout).toContain('npm ci attempt 2/2');

      const ciCalls = readCalls().filter((call) => call.args[0] === 'ci');
      expect(ciCalls).toHaveLength(2);
      expect(ciCalls[0]!.args).toContain('--prefer-offline');
      expect(ciCalls[0]!.args).toContain('--no-audit');
      expect(ciCalls[0]!.args).toContain('--no-fund');

      expect(ciCalls[1]!.args).not.toContain('--prefer-offline');
      expect(ciCalls[1]!.args).toContain('--no-audit');
      expect(ciCalls[1]!.args).toContain('--no-fund');

      expect(existsSync(join(workDir, 'node_modules', '.imcodes-ci-npm-stamp'))).toBe(true);
    },
    15_000,
  );

  it.skipIf(!BASH_BIN)(
    'skips npm ci when stamp matches and invalidates on lock, package, env, npm version, script, missing marker, or CI_NPM_CI_FORCE=1',
    async () => {
      const { workDir, scriptPath, baseEnv, readCalls, resetAttemptCounter } = setupStampHarness({ copyScript: true });
      const stampPath = join(workDir, 'node_modules', '.imcodes-ci-npm-stamp');
      const ciCount = () => readCalls().filter((call) => call.args[0] === 'ci').length;

      // 1. Cold install writes stamp.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(1);
      expect(existsSync(stampPath)).toBe(true);
      const firstStamp = readFileSync(stampPath, 'utf8').trim();
      expect(firstStamp).toMatch(/^[a-f0-9]{64}$/);

      // 2. Second identical run skips npm ci cleanly.
      const second = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(second.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(1);

      // 3. Changing package-lock.json triggers reinstall and updates stamp.
      writeFileSync(
        join(workDir, 'package-lock.json'),
        JSON.stringify({ name: 'stamp-test', lockfileVersion: 3, packages: { a: {} } }, null, 2),
        'utf8',
      );
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(2);
      const secondStamp = readFileSync(stampPath, 'utf8').trim();
      expect(secondStamp).not.toBe(firstStamp);

      // 4. Changing package.json triggers reinstall.
      writeFileSync(
        join(workDir, 'package.json'),
        JSON.stringify({ name: 'stamp-test', private: true, version: '1.0.1' }, null, 2),
        'utf8',
      );
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(3);

      // 5. Changing QODER_SKIP_DOWNLOAD triggers reinstall.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: { ...baseEnv, QODER_SKIP_DOWNLOAD: '0' },
      });
      expect(ciCount()).toBe(4);

      // 6. Changing npm_config_onnxruntime_node_install_cuda triggers reinstall.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: { ...baseEnv, QODER_SKIP_DOWNLOAD: '0', npm_config_onnxruntime_node_install_cuda: 'force' },
      });
      expect(ciCount()).toBe(5);

      // 7. Changing npm -v triggers reinstall.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          QODER_SKIP_DOWNLOAD: '0',
          npm_config_onnxruntime_node_install_cuda: 'force',
          TEST_NPM_VERSION: '11.0.0',
        },
      });
      expect(ciCount()).toBe(6);

      // 8. Deleting node_modules/.package-lock.json triggers reinstall even if stamp remains.
      rmSync(join(workDir, 'node_modules', '.package-lock.json'), { force: true });
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          QODER_SKIP_DOWNLOAD: '0',
          npm_config_onnxruntime_node_install_cuda: 'force',
          TEST_NPM_VERSION: '11.0.0',
        },
      });
      expect(ciCount()).toBe(7);

      // 9. CI_NPM_CI_FORCE=1 always triggers reinstall even when stamp matches.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          QODER_SKIP_DOWNLOAD: '0',
          npm_config_onnxruntime_node_install_cuda: 'force',
          TEST_NPM_VERSION: '11.0.0',
          CI_NPM_CI_FORCE: '1',
        },
      });
      expect(ciCount()).toBe(8);

      // 10. Modifying scripts/ci-npm-ci.sh itself invalidates the stamp.
      writeFileSync(scriptPath, `${readFileSync(scriptPath, 'utf8')}\n# trigger stamp invalidation\n`, 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          QODER_SKIP_DOWNLOAD: '0',
          npm_config_onnxruntime_node_install_cuda: 'force',
          TEST_NPM_VERSION: '11.0.0',
        },
      });
      expect(ciCount()).toBe(9);

      // 11. Failed npm ci never leaves a valid stamp behind (even if a stale stamp existed).
      resetAttemptCounter();
      writeFileSync(stampPath, 'stale-stamp-value\n', 'utf8');
      writeFileSync(
        join(workDir, 'package-lock.json'),
        JSON.stringify({ name: 'stamp-test', lockfileVersion: 3, packages: { b: {} } }, null, 2),
        'utf8',
      );
      await expect(
        execFileAsync(BASH_BIN!, [scriptPath, workDir], {
          env: { ...baseEnv, TEST_FAIL_CI_COUNT: '1' },
        }),
      ).rejects.toThrow();
      expect(existsSync(stampPath)).toBe(false);
    },
    15_000,
  );

  it.skipIf(!BASH_BIN)(
    'never writes a stamp or skips npm ci when package-lock.json is missing',
    async () => {
      const { workDir, scriptPath, baseEnv, readCalls } = setupStampHarness({ withLockfile: false });
      const stampPath = join(workDir, 'node_modules', '.imcodes-ci-npm-stamp');

      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(readCalls().filter((call) => call.args[0] === 'ci')).toHaveLength(1);
      expect(existsSync(stampPath)).toBe(false);

      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(readCalls().filter((call) => call.args[0] === 'ci')).toHaveLength(2);
      expect(existsSync(stampPath)).toBe(false);
    },
  );

  it.skipIf(!BASH_BIN)(
    'still triggers node-datachannel repair on a matching stamp hit when node-datachannel is missing',
    async () => {
      const { workDir, scriptPath, baseEnv, readCalls } = setupStampHarness({
        pkgJson: {
          name: 'stamp-ndc-test',
          private: true,
          optionalDependencies: { 'node-datachannel': '^0.32.3' },
        },
      });
      mkdirSync(join(workDir, 'src', 'util'), { recursive: true });
      writeFileSync(
        join(workDir, 'src', 'util', 'node-datachannel-repair.mjs'),
        readFileSync(join(REPO_ROOT, 'src', 'util', 'node-datachannel-repair.mjs'), 'utf8'),
        'utf8',
      );
      const env = { ...baseEnv, TEST_WRITE_REPAIRED_NDC: '1' };

      // 1. Initial install repairs missing node-datachannel and saves stamp.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env });
      expect(readCalls().filter((call) => call.args[0] === 'ci')).toHaveLength(1);
      expect(existsSync(join(workDir, 'node_modules', 'node-datachannel', 'package.json'))).toBe(true);

      // 2. Remove node-datachannel while keeping stamp + .package-lock.json -> skips npm ci but still repairs.
      rmSync(join(workDir, 'node_modules', 'node-datachannel'), { recursive: true, force: true });
      const second = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env });
      expect(second.stdout).toContain('Skipping npm ci');
      expect(second.stderr).toContain('WARNING: optional dependency node-datachannel is missing with matching ci stamp');
      expect(second.stdout).toContain('node-datachannel repair succeeded on attempt 1');
      expect(readCalls().filter((call) => call.args[0] === 'ci')).toHaveLength(1);
      expect(existsSync(join(workDir, 'node_modules', 'node-datachannel', 'package.json'))).toBe(true);
    },
    15_000,
  );

  it.skipIf(!BASH_BIN)(
    'invalidates stamp when patches/ files are added, modified, nested-modified, or deleted, and when .npmrc changes',
    async () => {
      const { workDir, scriptPath, baseEnv, readCalls } = setupStampHarness();
      const ciCount = () => readCalls().filter((call) => call.args[0] === 'ci').length;
      const patchesDir = join(workDir, 'patches');
      const patchFile = join(patchesDir, '@capgo+capacitor-speech-recognition+8.0.10.patch');
      const nestedDir = join(patchesDir, 'nested');
      const nestedPatch = join(nestedDir, 'extra.patch');
      const npmrcPath = join(workDir, '.npmrc');

      // 1. Initial install (no patches/, no .npmrc).
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(1);

      // 2. Adding a patch file invalidates stamp; repeating skips.
      mkdirSync(patchesDir, { recursive: true });
      writeFileSync(patchFile, 'patch v1\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(2);
      const afterAdd = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(afterAdd.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(2);

      // 3. Modifying the patch file without touching package.json or package-lock.json invalidates stamp.
      writeFileSync(patchFile, 'patch v2\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(3);

      // 4. Adding and modifying a nested patch file invalidates stamp.
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(nestedPatch, 'nested v1\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(4);
      writeFileSync(nestedPatch, 'nested v2\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(5);

      // 5. Deleting a patch file invalidates stamp.
      rmSync(patchFile, { force: true });
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(6);

      // 6. Adding, modifying, and removing project .npmrc invalidates stamp; unchanged repeat skips.
      writeFileSync(npmrcPath, 'omit=dev\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(7);
      const afterNpmrc = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(afterNpmrc.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(7);
      writeFileSync(npmrcPath, 'legacy-peer-deps=true\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(8);
      rmSync(npmrcPath, { force: true });
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(9);
    },
    15_000,
  );

  it.skipIf(!BASH_BIN)(
    'tracks install-affecting env overrides, ignores cache/proxy env, and fails closed on unsafe config or symlinks',
    async () => {
      const { root, workDir, scriptPath, baseEnv, readCalls } = setupStampHarness();
      const stampPath = join(workDir, 'node_modules', '.imcodes-ci-npm-stamp');
      const ciCount = () => readCalls().filter((call) => call.args[0] === 'ci').length;

      // 1. Baseline install.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(1);

      // 2. Changing cache dir or proxy must NOT cause unnecessary reinstalls.
      const proxyRun = await execFileAsync(BASH_BIN!, [scriptPath, workDir], {
        env: {
          ...baseEnv,
          npm_config_cache: join(root, 'alt-cache'),
          HTTP_PROXY: 'http://127.0.0.1:7890',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          npm_config_global: 'false',
        },
      });
      expect(proxyRun.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(1);

      // 3. Install-affecting env vars (including case-variant NPM_CONFIG_OMIT) invalidate stamp.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, NODE_ENV: 'production' } });
      expect(ciCount()).toBe(2);
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, npm_config_omit: 'dev' } });
      expect(ciCount()).toBe(3);
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, NPM_CONFIG_OMIT: 'dev' } });
      expect(ciCount()).toBe(4);
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, npm_config_include: 'optional' } });
      expect(ciCount()).toBe(5);
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, npm_config_ignore_scripts: 'true' } });
      expect(ciCount()).toBe(6);

      // 4. Custom npm_config_userconfig at the SAME path: initial, content change, and unchanged repeat.
      const customNpmrc = join(root, 'custom.npmrc');
      writeFileSync(customNpmrc, 'omit=dev\n', 'utf8');
      const customEnv = { ...baseEnv, npm_config_userconfig: customNpmrc };
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: customEnv });
      expect(ciCount()).toBe(7);
      const customRepeat = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: customEnv });
      expect(customRepeat.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(7);
      writeFileSync(customNpmrc, 'legacy-peer-deps=true\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: customEnv });
      expect(ciCount()).toBe(8);

      // 5. Unsupported/unsafe config overrides fail closed: run npm ci and leave no stamp.
      for (const extraEnv of [
        { npm_config_location: 'global' },
        { npm_config_global: 'true' },
        { npm_config_dry_run: 'true' },
        { npm_config_package_lock_only: 'true' },
        { TEST_NPM_CONFIG_FAIL: '1' },
        { TEST_NPM_CONFIG_EMPTY: '1' },
      ]) {
        await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: { ...baseEnv, ...extraEnv } });
        expect(existsSync(stampPath)).toBe(false);
      }
      expect(ciCount()).toBe(14);

      // 6. Re-establish clean stamp, then place a symlink inside patches/ -> fails closed (no reuse, no stamp).
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
      expect(ciCount()).toBe(15);
      expect(existsSync(stampPath)).toBe(true);

      if (process.platform !== 'win32') {
        const patchesDir = join(workDir, 'patches');
        const extTarget = join(root, 'external.patch');
        mkdirSync(patchesDir, { recursive: true });
        writeFileSync(extTarget, 'external\n', 'utf8');
        symlinkSync(extTarget, join(patchesDir, 'linked.patch'));
        await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
        expect(ciCount()).toBe(16);
        expect(existsSync(stampPath)).toBe(false);
        rmSync(patchesDir, { recursive: true, force: true });

        // Same fail-closed check when .npmrc is a symlink.
        const extNpmrc = join(root, 'external.npmrc');
        writeFileSync(extNpmrc, 'omit=dev\n', 'utf8');
        symlinkSync(extNpmrc, join(workDir, '.npmrc'));
        await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: baseEnv });
        expect(ciCount()).toBe(17);
        expect(existsSync(stampPath)).toBe(false);
      }
    },
    15_000,
  );

  it.skipIf(!BASH_BIN)(
    'invalidates stamp when default HOME .npmrc or effective globalconfig changes without explicit rc env vars',
    async () => {
      const { root, workDir, scriptPath, baseEnv, readCalls } = setupStampHarness();
      const ciCount = () => readCalls().filter((call) => call.args[0] === 'ci').length;
      const fakeHome = join(root, 'home');
      const defaultUserNpmrc = join(fakeHome, '.npmrc');
      const defaultGlobalNpmrc = join(root, 'global-npmrc');
      mkdirSync(fakeHome, { recursive: true });

      const cleanEnv: Record<string, string | undefined> = {
        ...baseEnv,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TEST_GLOBAL_NPMRC: defaultGlobalNpmrc,
      };
      for (const key of Object.keys(cleanEnv)) {
        if (/^npm_config_(userconfig|globalconfig)$/i.test(key)) {
          delete cleanEnv[key];
        }
      }

      // 1. Initial install with no user or global rc files.
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(ciCount()).toBe(1);
      const repeat1 = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(repeat1.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(1);

      // 2. Add omit=dev to default HOME/.npmrc -> must reinstall; unchanged repeat skips.
      writeFileSync(defaultUserNpmrc, 'omit=dev\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(ciCount()).toBe(2);
      const repeat2 = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(repeat2.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(2);

      // 3. Modify default HOME/.npmrc -> must reinstall.
      writeFileSync(defaultUserNpmrc, 'legacy-peer-deps=true\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(ciCount()).toBe(3);

      // 4. Remove default HOME/.npmrc -> must reinstall.
      rmSync(defaultUserNpmrc, { force: true });
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(ciCount()).toBe(4);

      // 5. Modify effective globalconfig -> must reinstall; unchanged repeat skips.
      writeFileSync(defaultGlobalNpmrc, 'omit=dev\n', 'utf8');
      await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(ciCount()).toBe(5);
      const repeat5 = await execFileAsync(BASH_BIN!, [scriptPath, workDir], { env: cleanEnv });
      expect(repeat5.stdout).toContain('Skipping npm ci');
      expect(ciCount()).toBe(5);
    },
    15_000,
  );
});
