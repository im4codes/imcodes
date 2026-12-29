import { describe, it, expect, beforeEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { WINDOWS_CRT_DLL_FILENAMES } from '../../shared/windows-crt-dlls.js';

const { spawnHook } = vi.hoisted(() => ({
  spawnHook: { impl: null as ((command: string, args: readonly string[], options?: Record<string, unknown>) => unknown) | null },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    spawn: (command: string, args?: readonly string[], options?: Record<string, unknown>) => {
      if (spawnHook.impl) {
        return spawnHook.impl(command, args ?? [], options);
      }
      return orig.spawn(command, args as readonly string[], options as never);
    },
  };
});
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  type SessionInstallAgentProgressMessage,
} from '../../shared/agent-availability.js';
import { SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import {
  __resetAgentAvailabilityCacheForTests,
  detectInstalledAgents,
} from '../../src/agent/agent-availability.js';
import {
  __resetAgentCliInstallerForTests,
  installAgentCli,
  isAgentInstallable,
  resolveAgentInstallPlan,
  sanitizeInstallError,
} from '../../src/agent/agent-cli-installer.js';

describe('agent-cli-installer', () => {
  beforeEach(() => {
    __resetAgentCliInstallerForTests();
    spawnHook.impl = null;
    vi.clearAllMocks();
  });

  it('classifies installable vs non-installable agents per platform across all SESSION_AGENT_TYPES', () => {
    for (const agentType of SESSION_AGENT_TYPES) {
      expect(typeof isAgentInstallable(agentType, 'linux')).toBe('boolean');
      expect(typeof isAgentInstallable(agentType, 'darwin')).toBe('boolean');
      expect(typeof isAgentInstallable(agentType, 'win32')).toBe('boolean');
    }

    expect(isAgentInstallable('kimi-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('kimi-sdk', 'darwin')).toBe(true);
    expect(isAgentInstallable('kimi-sdk', 'win32')).toBe(true);
    expect(isAgentInstallable('codex-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('claude-code-sdk', 'darwin')).toBe(true);
    expect(isAgentInstallable('agy-sdk', 'win32')).toBe(true);
    expect(isAgentInstallable('opencode-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('codebuddy-cn', 'linux')).toBe(true);
    expect(isAgentInstallable('codebuddy-international', 'win32')).toBe(true);
    expect(isAgentInstallable('pi', 'linux')).toBe(true);
    expect(isAgentInstallable('deepseek-harness', 'darwin')).toBe(true);
    expect(isAgentInstallable('qwen', 'win32')).toBe(true);
    expect(isAgentInstallable('cursor-headless', 'linux')).toBe(true);
    expect(isAgentInstallable('hermes-acp', 'darwin')).toBe(true);
    expect(isAgentInstallable('grok-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('trae-cli', 'linux')).toBe(true);
    expect(isAgentInstallable('trae-cli', 'darwin')).toBe(true);
    expect(isAgentInstallable('trae-cli', 'win32')).toBe(true);
    expect(isAgentInstallable('doubao-cli', { platform: 'linux', arch: 'x64' })).toBe(true);
    expect(isAgentInstallable('doubao-cli', { platform: 'darwin', arch: 'arm64' })).toBe(true);
    expect(isAgentInstallable('doubao-cli', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(isAgentInstallable('doubao-cli', { platform: 'darwin', arch: 'x64' })).toBe(false);
    expect(isAgentInstallable('doubao-cli', { platform: 'linux', arch: 'arm64' })).toBe(false);
    expect(isAgentInstallable('doubao-cli', { platform: 'win32', arch: 'arm64' })).toBe(false);
    expect(isAgentInstallable('doubao-cli', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_DOUBAO: '1' } })).toBe(false);

    // Muse Code official script installer is POSIX-only.
    expect(isAgentInstallable('muse-code-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('muse-code-sdk', 'darwin')).toBe(true);
    expect(isAgentInstallable('muse-code-sdk', 'win32')).toBe(false);

    // Gateway / built-in shell entries are explicitly non-installable.
    for (const nonInstallable of ['openclaw', 'shell', 'script'] as const) {
      expect(isAgentInstallable(nonInstallable, 'linux')).toBe(false);
      expect(isAgentInstallable(nonInstallable, 'darwin')).toBe(false);
      expect(isAgentInstallable(nonInstallable, 'win32')).toBe(false);
    }

    // Qoder & Copilot depend on their SDK packages resolving; Copilot also checks platform/arch.
    expect(isAgentInstallable('qoder-sdk', { platform: 'linux', resolvePackageRoot: () => '/fake/qoder-sdk' })).toBe(true);
    expect(isAgentInstallable('qoder-sdk', { platform: 'win32', resolvePackageRoot: () => null })).toBe(false);
    expect(resolveAgentInstallPlan('qoder-sdk', { platform: 'linux', resolvePackageRoot: () => '/fake/qoder-sdk' })).toEqual({
      kind: 'script',
      unixUrl: 'https://qoder.com/install',
      winUrl: 'https://qoder.com/install.ps1',
    });
    expect(isAgentInstallable('copilot-sdk', { platform: 'win32', arch: 'x64', resolvePackageRoot: () => '/fake/copilot-sdk' })).toBe(true);
    expect(isAgentInstallable('copilot-sdk', { platform: 'linux', arch: 'arm', resolvePackageRoot: () => '/fake/copilot-sdk' })).toBe(false);
    expect(isAgentInstallable('copilot-sdk', { platform: 'linux', arch: 'x64', resolvePackageRoot: () => null })).toBe(false);

    // Kimi, CodeBuddy, Qwen, Qoder use standalone script installers (no npm dependency);
    // Hermes uses 15-min timeout and Windows -NoGatewayService; Pi & DeepSeek Harness stay npm.
    expect(resolveAgentInstallPlan('kimi-sdk', 'win32').kind).toBe('script');
    expect(resolveAgentInstallPlan('codebuddy-cn', 'win32').kind).toBe('script');
    expect(resolveAgentInstallPlan('codebuddy-international', 'linux').kind).toBe('script');
    expect(resolveAgentInstallPlan('qwen', 'win32').kind).toBe('script');
    expect(resolveAgentInstallPlan('hermes-acp', 'win32')).toMatchObject({
      kind: 'script',
      winArgs: ['-NonInteractive', '-SkipSetup', '-NoGatewayService'],
      timeoutMs: 15 * 60_000,
    });
    expect(resolveAgentInstallPlan('trae-cli', 'linux')).toEqual({
      kind: 'script',
      unixUrl: 'https://trae.cn/trae-cli/install_v2.sh',
      winUrl: 'https://trae.cn/trae-cli/install_v2.ps1',
    });
    expect(resolveAgentInstallPlan('trae-cli', 'win32').kind).not.toBe('npm');
    expect(resolveAgentInstallPlan('doubao-cli', { platform: 'linux', arch: 'x64' })).toEqual({
      kind: 'builtin',
      tool: 'doubao',
    });
    expect(resolveAgentInstallPlan('doubao-cli', { platform: 'win32', arch: 'x64' }).kind).toBe('builtin');
    expect(resolveAgentInstallPlan('doubao-cli', { platform: 'darwin', arch: 'arm64' }).kind).not.toBe('npm');
    expect(resolveAgentInstallPlan('doubao-cli', { platform: 'linux', arch: 'arm64' })).toEqual({
      kind: 'unsupported',
    });

    // Pi intentionally includes --ignore-scripts
    expect(resolveAgentInstallPlan('pi', 'linux')).toMatchObject({
      kind: 'npm',
      extraArgs: ['--ignore-scripts'],
    });
    expect(resolveAgentInstallPlan('deepseek-harness', 'win32').kind).toBe('npm');
  });

  it('streams real download percentage from built-in installers and completes only after verifyInstalled passes', async () => {
    const events: SessionInstallAgentProgressMessage[] = [];
    const result = await installAgentCli('codex-sdk', {
      onProgress: (msg) => events.push(msg),
      deps: {
        platform: 'linux',
        installCodexCli: async (opts) => {
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.RESOLVING });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 25 });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 80 });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.EXTRACTING });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.VERIFYING });
          return { status: 'installed', path: '/home/u/.codex/bin/codex' };
        },
        verifyInstalled: async (agentId) => {
          expect(agentId).toBe('codex-sdk');
          return { installed: true };
        },
      },
    });

    expect(result.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(result.stage).toBe(AGENT_INSTALL_STAGE.DONE);
    expect(result.percent).toBe(100);
    expect(events.map((e) => [e.status, e.stage, e.percent])).toEqual([
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.STARTING, undefined],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.RESOLVING, undefined],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.DOWNLOADING, 25],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.DOWNLOADING, 80],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.EXTRACTING, undefined],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.VERIFYING, undefined],
      [AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.VERIFYING, undefined],
      [AGENT_INSTALL_STATUS.INSTALLED, AGENT_INSTALL_STAGE.DONE, 100],
    ]);
  });

  it('reports failed (never false success) when installer exits 0 but post-install verifyInstalled returns false', async () => {
    const events: SessionInstallAgentProgressMessage[] = [];
    const runCommand = vi.fn(async () => ({ code: 0, stdout: '/usr/local\n', stderr: '' }));
    const res = await installAgentCli('pi', {
      onProgress: (msg) => events.push(msg),
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        runCommand,
        isPathWritable: async () => true,
        verifyInstalled: async () => ({ installed: false, reason: 'pi CLI not found' }),
      },
    });

    expect(runCommand).toHaveBeenCalledWith(
      'npm',
      ['install', '-g', '--no-audit', '--no-fund', '--ignore-scripts', '@earendil-works/pi-coding-agent@1.7.0'],
      expect.objectContaining({ cwd: '/home/alice' }),
    );
    expect(res.status).toBe(AGENT_INSTALL_STATUS.FAILED);
    expect(res.stage).toBe(AGENT_INSTALL_STAGE.FAILED);
    expect(res.error).toBe('pi CLI not found');
    expect(events.at(-1)).toEqual(res);
  });

  it('falls back to ~/.npm-global when global npm prefix is not writable on Unix', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; prefixEnv?: string }> = [];
    const res = await installAgentCli('pi', {
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        isPathWritable: async () => false,
        runCommand: async (cmd, args, opts) => {
          calls.push({ cmd, args, prefixEnv: opts.env.npm_config_prefix });
          if (args[0] === 'prefix') return { code: 0, stdout: '/usr/local\n', stderr: '' };
          return { code: 0, stdout: 'added 1 package\n', stderr: '' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });

    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(calls[1]).toEqual({
      cmd: 'npm',
      args: [
        'install',
        '-g',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '@earendil-works/pi-coding-agent@1.7.0',
      ],
      prefixEnv: '/home/alice/.npm-global',
    });
  });

  it('deduplicates concurrent install requests for the same agentId and replays latest snapshot to new subscribers', async () => {
    let releaseInstall!: () => void;
    const gate = new Promise<void>((resolve) => { releaseInstall = resolve; });
    const runCommand = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[0] === 'prefix') return { code: 0, stdout: '/home/alice/.nvm\n', stderr: '' };
      await gate;
      return { code: 0, stdout: 'ok\n', stderr: '' };
    });

    const firstEvents: SessionInstallAgentProgressMessage[] = [];
    const secondEvents: SessionInstallAgentProgressMessage[] = [];

    const firstPromise = installAgentCli('pi', {
      onProgress: (m) => firstEvents.push(m),
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        isPathWritable: async () => true,
        runCommand,
        verifyInstalled: async () => ({ installed: true }),
      },
    });

    // Wait a tick so runCommand is in-flight
    await new Promise((r) => setTimeout(r, 10));

    const secondPromise = installAgentCli('pi', {
      onProgress: (m) => secondEvents.push(m),
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        isPathWritable: async () => true,
        runCommand,
        verifyInstalled: async () => ({ installed: true }),
      },
    });

    // Second subscriber immediately receives the current snapshot
    expect(secondEvents.length).toBeGreaterThanOrEqual(1);
    expect(secondEvents[0]?.status).toBe(AGENT_INSTALL_STATUS.RUNNING);

    releaseInstall();
    const [r1, r2] = await Promise.all([firstPromise, secondPromise]);

    expect(r1.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(r2.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    // Single-flight: only 1 prefix probe + 1 npm install invocation occurred
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(secondEvents.at(-1)?.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
  });

  it('downloads script installers to a temporary file without shell interpolation and cleans up temp dir', async () => {
    let capturedScriptPath = '';
    const seenArgs: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async () => new Response('#!/bin/bash\necho ok\n', {
      status: 200,
      headers: { 'content-length': '20' },
    }));

    const res = await installAgentCli('hermes-acp', {
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        env: { IMCODES_OPENCODE_ISOLATED_TEST: '0' },
        fetchImpl: fetchMock,
        runCommand: async (cmd, args) => {
          expect(cmd).toBe('bash');
          capturedScriptPath = args[0] ?? '';
          seenArgs.push(...args.slice(1));
          expect(existsSync(capturedScriptPath)).toBe(true);
          return { code: 0, stdout: 'installed', stderr: '' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });

    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(seenArgs).toEqual(['--non-interactive', '--skip-setup']);
    expect(capturedScriptPath).not.toBe('');
    expect(existsSync(capturedScriptPath)).toBe(false);
  });

  it('sanitizes secrets, tokens, query params, and truncates long errors', () => {
    const raw = 'Failed GET https://user:secret@example.com/script.sh?token=abc123 '
      + 'with Authorization Bearer tok_999999999999 and OPENAI_API_KEY=sk-proj-secret1234567890 '
      + 'and xai-supersecretkey123456 ' + 'x'.repeat(300);
    const cleaned = sanitizeInstallError(raw);

    expect(cleaned).not.toContain('secret');
    expect(cleaned).not.toContain('abc123');
    expect(cleaned).not.toContain('tok_999999999999');
    expect(cleaned).not.toContain('sk-proj-secret1234567890');
    expect(cleaned).not.toContain('xai-supersecretkey123456');
    expect(cleaned.length).toBeLessThanOrEqual(240);
    expect(cleaned.endsWith('…')).toBe(true);
  });

  it('returns immediate failed progress for unsupported agent types', async () => {
    const res = await installAgentCli('openclaw', {
      deps: { platform: 'linux' },
    });
    expect(res).toMatchObject({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'openclaw',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
    });
    expect(res.error).toContain('openclaw');
  });

  it('publishes and returns a single sanitized FAILED state to all subscribers when builtin/script init rejects, then allows retry', async () => {
    const subA: Array<Record<string, unknown>> = [];
    const subB: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const p1 = installAgentCli('codex-sdk', {
      onProgress: (m) => subA.push(m as unknown as Record<string, unknown>),
      deps: {
        platform: 'linux',
        arch: 'x64',
        installCodexCli: async () => {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 15));
          throw new Error('EIO https://tok:superpass@dl.example.com/codex.tgz?token=secret99');
        },
      },
    });
    const p2 = installAgentCli('codex-sdk', {
      onProgress: (m) => subB.push(m as unknown as Record<string, unknown>),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(attempt).toBe(1);
    expect(r1.status).toBe(AGENT_INSTALL_STATUS.FAILED);
    expect(r2).toEqual(r1);
    expect(r1.error).not.toContain('superpass');
    expect(r1.error).not.toContain('secret99');
    expect(subA.at(-1)?.status).toBe(AGENT_INSTALL_STATUS.FAILED);
    expect(subB.at(-1)?.status).toBe(AGENT_INSTALL_STATUS.FAILED);

    // Retry succeeds cleanly after failure cleared inFlightInstalls
    const retry = await installAgentCli('codex-sdk', {
      deps: {
        platform: 'linux',
        arch: 'x64',
        installCodexCli: async () => ({ status: 'installed', path: '/home/alice/.codex/bin/codex' }),
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(retry.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);

    // Script install proxy/mkdtemp initialization failures must also publish FAILED (not reject)
    const scriptFail = await installAgentCli('hermes-acp', {
      deps: {
        platform: 'linux',
        env: { HTTP_PROXY: 'http://[::bad-proxy' },
      },
    });
    expect(scriptFail.status).toBe(AGENT_INSTALL_STATUS.FAILED);
  });

  it('redacts quoted env assignments, CLI secret flags, and userinfo URLs without query strings in error output', async () => {
    const raw = 'Command failed: API_TOKEN="tok_quoted_987" SECRET_KEY=\'tok_single_654\' '
      + '--api-key "flag_secret_321" https://alice:hunter2@registry.example.com/pkg.tgz';
    const cleaned = sanitizeInstallError(raw);
    expect(cleaned).not.toContain('tok_quoted_987');
    expect(cleaned).not.toContain('tok_single_654');
    expect(cleaned).not.toContain('flag_secret_321');
    expect(cleaned).not.toContain('hunter2');
    expect(cleaned).toContain('https://[REDACTED]@registry.example.com/pkg.tgz');

    const res = await installAgentCli('pi', {
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        isPathWritable: async () => true,
        isNpmAvailable: async () => true,
        runCommand: async (_cmd, args) => {
          if (args[0] === 'prefix') return { code: 0, stdout: '/usr/local\n', stderr: '' };
          return {
            code: 1,
            stdout: '',
            stderr: 'ERR https://bob:secret_url_pw@npm.example.com/@pi/cli.tgz\nAPI_TOKEN="quoted_secret_val"',
          };
        },
      },
    });
    expect(res.status).toBe(AGENT_INSTALL_STATUS.FAILED);
    expect(res.error).toBeTruthy();
    expect(res.error!.length).toBeLessThanOrEqual(240);
    expect(res.error).not.toContain('secret_url_pw');
    expect(res.error).not.toContain('quoted_secret_val');
  });

  it('respects target arch and skip env flags in both isAgentInstallable and installAgentCli', () => {
    expect(isAgentInstallable('codex-sdk', { platform: 'linux', arch: 'arm' })).toBe(false);
    expect(isAgentInstallable('claude-code-sdk', { platform: 'linux', arch: 'arm' })).toBe(false);
    expect(isAgentInstallable('opencode-sdk', { platform: 'linux', arch: 'arm' })).toBe(false);
    expect(isAgentInstallable('agy-sdk', { platform: 'linux', arch: 'arm' })).toBe(false);

    expect(isAgentInstallable('codex-sdk', { platform: 'linux', arch: 'x64' })).toBe(true);
    expect(isAgentInstallable('codex-sdk', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_CODEX: '1' } })).toBe(false);
    expect(isAgentInstallable('claude-code', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_CLAUDE: 'true' } })).toBe(false);
    expect(isAgentInstallable('agy-sdk', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_AGY: '1' } })).toBe(false);
    expect(isAgentInstallable('opencode-sdk', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_OPENCODE: '1' } })).toBe(false);
    expect(isAgentInstallable('opencode', { platform: 'linux', arch: 'x64', env: { IMCODES_SKIP_AGENT_CLIS: '1' } })).toBe(false);
    expect(isAgentInstallable('kimi-sdk', { platform: 'linux', arch: 'arm', env: { IMCODES_SKIP_CODEX: '1' } })).toBe(true);
  });

  it('uses ~/.npm-global prefix on Windows when global npm prefix pre-check is unwritable', async () => {
    const calls: Array<{ args: string[]; prefixEnv?: string }> = [];
    const res = await installAgentCli('pi', {
      deps: {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        isPathWritable: async () => false,
        runCommand: async (_cmd, args, opts) => {
          calls.push({ args: [...args], prefixEnv: opts.env.npm_config_prefix });
          if (args[0] === 'prefix') return { code: 0, stdout: 'C:\\Program Files\\nodejs\\npm\r\n', stderr: '' };
          return { code: 0, stdout: 'installed', stderr: '' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(calls[1]).toEqual({
      args: ['install', '-g', '--no-audit', '--no-fund', '--ignore-scripts', '@earendil-works/pi-coding-agent@1.7.0'],
      prefixEnv: 'C:\\Users\\alice\\.npm-global',
    });
  });

  it('passes spaced Windows user npm prefix cleanly via npm_config_prefix without cmd.exe --prefix splitting on precheck and EACCES retry', async () => {
    const { EventEmitter } = await import('node:events');
    const origPlatform = process.platform;
    const spawned: Array<{ command: string; args: string[]; shell?: boolean; prefixEnv?: string; stalePrefixEnv?: string }> = [];

    let scenario: 'precheck_unwritable' | 'eacces_retry' = 'precheck_unwritable';
    spawnHook.impl = (command, args, options) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      const argList = [...args];
      const env = (options?.env ?? {}) as Record<string, string | undefined>;
      spawned.push({
        command: String(command),
        args: argList,
        shell: options?.shell as boolean | undefined,
        prefixEnv: env.npm_config_prefix,
        stalePrefixEnv: env.NPM_CONFIG_PREFIX,
      });
      queueMicrotask(() => {
        if (argList[0] === 'prefix') {
          child.stdout.emit('data', Buffer.from('C:\\Program Files\\nodejs\r\n'));
          child.emit('close', 0);
          return;
        }
        if (scenario === 'eacces_retry' && !env.npm_config_prefix) {
          child.stderr.emit('data', Buffer.from('npm ERR! Error: EACCES: permission denied'));
          child.emit('close', 1);
          return;
        }
        child.emit('close', 0);
      });
      return child;
    };

    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const spacedHome = 'C:\\Users\\Test User';
      const expectedPrefix = 'C:\\Users\\Test User\\.npm-global';

      // 1) Pre-check detects unwritable global prefix
      scenario = 'precheck_unwritable';
      const r1 = await installAgentCli('pi', {
        deps: {
          platform: 'win32',
          homeDir: spacedHome,
          env: { PATH: 'C:\\Windows\\System32', NPM_CONFIG_PREFIX: 'C:\\stale-prefix' },
          isPathWritable: async () => false,
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(r1.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      const installCall1 = spawned.at(-1)!;
      expect(installCall1.args).not.toContain('--prefix');
      expect(installCall1.prefixEnv).toBe(expectedPrefix);
      expect(installCall1.stalePrefixEnv).toBeUndefined();

      // 2) Pre-check allows global install, fails EACCES, retries with npm_config_prefix
      spawned.length = 0;
      scenario = 'eacces_retry';
      const r2 = await installAgentCli('pi', {
        deps: {
          platform: 'win32',
          homeDir: spacedHome,
          env: { PATH: 'C:\\Windows\\System32', NPM_CONFIG_PREFIX: 'C:\\stale-prefix' },
          isPathWritable: async () => true,
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(r2.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(spawned).toHaveLength(3);
      expect(spawned[1].prefixEnv).toBeUndefined();
      expect(spawned[2].args).not.toContain('--prefix');
      expect(spawned[2].prefixEnv).toBe(expectedPrefix);
      expect(spawned[2].stalePrefixEnv).toBeUndefined();
    } finally {
      spawnHook.impl = null;
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });

  it('reports failed on Windows when npm exits 0 but .npm-global only has extensionless scripts, and succeeds once .cmd exists', async () => {
    const { EventEmitter } = await import('node:events');
    const origPlatform = process.platform;
    const tempHome = await mkdtemp(path.join(tmpdir(), 'imcodes-win-install-verify-'));
    const pathBin = path.join(tempHome, 'path-bin');
    const npmGlobal = path.join(tempHome, '.npm-global');
    await mkdir(pathBin, { recursive: true });
    await mkdir(npmGlobal, { recursive: true });

    spawnHook.impl = (_command, args) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      const argList = [...args];
      queueMicrotask(() => {
        if (argList[0] === 'prefix') {
          child.stdout.emit('data', Buffer.from(`${path.join(tempHome, 'global-nodejs')}\n`));
        }
        child.emit('close', 0);
      });
      return child;
    };

    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const winEnv: NodeJS.ProcessEnv = {
        PATH: pathBin,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: tempHome,
        HOME: tempHome,
      };
      const cases = [
        { agentId: 'pi', bin: 'pi' },
        { agentId: 'deepseek-harness', bin: 'dsh' },
      ] as const;

      for (const { agentId, bin } of cases) {
        const scriptPath = path.join(npmGlobal, bin);
        await writeFile(scriptPath, '#!/bin/sh\nexit 0\n');
        await chmod(scriptPath, 0o755);

        __resetAgentAvailabilityCacheForTests();
        const verifyInstalled = async (targetId: typeof agentId) => {
          const detected = await detectInstalledAgents({
            forceRefresh: true,
            afterInstall: true,
            deps: {
              platform: 'win32',
              arch: 'x64',
              env: winEnv,
              homeDir: tempHome,
              imcodesHomeDir: path.join(tempHome, '.imcodes'),
              isProviderConnected: () => false,
            },
          });
          return detected[targetId] ?? { installed: false };
        };

        const failedEvents: SessionInstallAgentProgressMessage[] = [];
        const failed = await installAgentCli(agentId, {
          onProgress: (msg) => failedEvents.push(msg),
          deps: {
            platform: 'win32',
            homeDir: tempHome,
            env: winEnv,
            isPathWritable: async () => false,
            verifyInstalled: (targetId) => verifyInstalled(targetId as typeof agentId),
          },
        });
        expect(failed.status).toBe(AGENT_INSTALL_STATUS.FAILED);
        expect(failedEvents.at(-1)?.status).toBe(AGENT_INSTALL_STATUS.FAILED);

        await writeFile(path.join(npmGlobal, `${bin}.cmd`), '@echo off\r\n');
        const passed = await installAgentCli(agentId, {
          deps: {
            platform: 'win32',
            homeDir: tempHome,
            env: winEnv,
            isPathWritable: async () => false,
            verifyInstalled: (targetId) => verifyInstalled(targetId as typeof agentId),
          },
        });
        expect(passed.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      }
    } finally {
      spawnHook.impl = null;
      Object.defineProperty(process, 'platform', { value: origPlatform });
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('installs Kimi, CodeBuddy, Qwen, Qoder via no-npm standalone script plans and verifies standalone paths without PATH refresh', async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), 'imcodes-standalone-win-'));
    const origPlatform = process.platform;
    const localAppData = path.join(tempHome, 'AppData', 'Local');
    const winEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: tempHome,
      HOME: tempHome,
      LOCALAPPDATA: localAppData,
      IMCODES_OPENCODE_ISOLATED_TEST: '0',
    };

    try {
      const targetSpecs = [
        {
          agentId: 'kimi-sdk',
          expectedUrlHost: 'code.kimi.com',
          binRel: path.join('.kimi-code', 'bin', 'kimi.exe'),
          content: 'MZfake',
        },
        {
          agentId: 'codebuddy-cn',
          expectedUrlHost: 'copilot.tencent.com',
          binRel: path.join('AppData', 'Local', 'codebuddy', 'bin', 'codebuddy.exe'),
          content: 'MZfake',
        },
        {
          agentId: 'qwen',
          expectedUrlHost: 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com',
          binRel: path.join('AppData', 'Local', 'qwen-code', 'bin', 'qwen.cmd'),
          content: '@echo off\r\n',
        },
        {
          agentId: 'qoder-sdk',
          expectedUrlHost: 'qoder.com',
          binRel: path.join('.qoder', 'bin', 'qodercli', 'qodercli.exe'),
          content: 'MZfake',
        },
      ] as const;

      Object.defineProperty(process, 'platform', { value: 'win32' });
      for (const spec of targetSpecs) {
        const fetchedUrls: string[] = [];
        const targetBin = path.join(tempHome, spec.binRel);
        const res = await installAgentCli(spec.agentId, {
          deps: {
            platform: 'win32',
            homeDir: tempHome,
            env: winEnv,
            resolvePackageRoot: (pkg) => (pkg === '@qoder-ai/qoder-agent-sdk' ? '/fake/qoder-sdk' : null),
            fetchImpl: async (input) => {
              fetchedUrls.push(String(input));
              return new Response('Write-Host "ok"', { status: 200 });
            },
            runCommand: async (cmd, args) => {
              expect(cmd).toBe('powershell.exe');
              expect(args).toContain('-File');
              await mkdir(path.dirname(targetBin), { recursive: true });
              await writeFile(targetBin, spec.content);
              return { code: 0, stdout: 'ok', stderr: '' };
            },
            verifyInstalled: async (id) => {
              const detected = await detectInstalledAgents({
                forceRefresh: true,
                afterInstall: true,
                deps: {
                  platform: 'win32',
                  arch: 'x64',
                  env: winEnv,
                  homeDir: tempHome,
                  imcodesHomeDir: path.join(tempHome, '.imcodes'),
                  resolvePackageRoot: (pkg) => (pkg === '@qoder-ai/qoder-agent-sdk' ? '/fake/qoder-sdk' : null),
                  isProviderConnected: () => false,
                },
              });
              return detected[id] ?? { installed: false };
            },
          },
        });
        expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
        expect(fetchedUrls[0]).toContain(spec.expectedUrlHost);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('follows uppercase HTTPS:// redirects for qoder.com and rejects downgrade redirects to http://', async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), 'imcodes-qoder-redirect-'));
    try {
      const seenUrls: string[] = [];
      const okBin = path.join(tempHome, '.local', 'bin', 'qodercli');
      const okRes = await installAgentCli('qoder-sdk', {
        deps: {
          platform: 'linux',
          homeDir: tempHome,
          env: { HOME: tempHome, PATH: path.join(tempHome, '.local', 'bin') },
          resolvePackageRoot: (pkg) => (pkg === '@qoder-ai/qoder-agent-sdk' ? '/fake/qoder-sdk' : null),
          fetchImpl: async (input) => {
            const url = String(input);
            seenUrls.push(url);
            if (url === 'https://qoder.com/install') {
              return new Response('', {
                status: 302,
                headers: { location: 'HTTPS://download.qoder.com:443/qodercli/install.sh' },
              });
            }
            return new Response('#!/bin/sh\nexit 0\n', { status: 200 });
          },
          runCommand: async () => {
            await mkdir(path.dirname(okBin), { recursive: true });
            await writeFile(okBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            return { code: 0, stdout: 'ok', stderr: '' };
          },
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(okRes.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(seenUrls).toEqual([
        'https://qoder.com/install',
        'https://download.qoder.com/qodercli/install.sh',
      ]);

      const downgradeRes = await installAgentCli('qoder-sdk', {
        deps: {
          platform: 'linux',
          homeDir: tempHome,
          env: { HOME: tempHome, PATH: '/usr/bin' },
          resolvePackageRoot: (pkg) => (pkg === '@qoder-ai/qoder-agent-sdk' ? '/fake/qoder-sdk' : null),
          fetchImpl: async () => new Response('', {
            status: 302,
            headers: { location: 'http://download.qoder.com/qodercli/install.sh' },
          }),
          runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
          verifyInstalled: async () => ({ installed: false }),
        },
      });
      expect(downgradeRes.status).toBe(AGENT_INSTALL_STATUS.FAILED);
      expect(downgradeRes.error).toMatch(/unsafe_tarball_protocol:http:/i);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('passes Windows -NonInteractive -SkipSetup -NoGatewayService and 15m timeout for hermes-acp', async () => {
    let seenArgs: readonly string[] = [];
    let seenTimeout = 0;
    const res = await installAgentCli('hermes-acp', {
      deps: {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { IMCODES_OPENCODE_ISOLATED_TEST: '0' },
        fetchImpl: async () => new Response('Write-Host "hermes"', { status: 200 }),
        runCommand: async (cmd, args, opts) => {
          expect(cmd).toBe('powershell.exe');
          seenArgs = args;
          seenTimeout = opts.timeoutMs;
          return { code: 0, stdout: 'ok', stderr: '' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(seenArgs).toContain('-NonInteractive');
    expect(seenArgs).toContain('-SkipSetup');
    expect(seenArgs).toContain('-NoGatewayService');
    expect(seenTimeout).toBe(15 * 60_000);
  });

  it('installs copilot-sdk via builtin installCopilotCli and passes verified standalone state', async () => {
    const calledWith: Array<{ homeDir?: string; platform?: NodeJS.Platform }> = [];
    const res = await installAgentCli('copilot-sdk', {
      deps: {
        platform: 'win32',
        arch: 'x64',
        homeDir: 'C:\\Users\\alice',
        resolvePackageRoot: (pkg) => (pkg === '@microsoft/copilot-sdk' ? '/fake/copilot-sdk' : null),
        installCopilotCli: async (opts) => {
          calledWith.push({ homeDir: opts.homeDir, platform: opts.platform });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 50 });
          return { status: 'installed', path: 'C:\\Users\\alice\\.local\\bin\\copilot.exe' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(calledWith).toEqual([{ homeDir: 'C:\\Users\\alice', platform: 'win32' }]);
  });

  it('installs claude-code-sdk via builtin installClaudeCli even when native SDK platform subpackages are absent', async () => {
    const calledWith: Array<{ homeDir?: string; platform?: NodeJS.Platform }> = [];
    const res = await installAgentCli('claude-code-sdk', {
      deps: {
        platform: 'darwin',
        arch: 'arm64',
        homeDir: '/Users/alice',
        resolvePackageRoot: (pkg) => (pkg === '@anthropic-ai/claude-agent-sdk' ? '/fake/claude-agent-sdk' : null),
        installClaudeCli: async (opts) => {
          calledWith.push({ homeDir: opts.homeDir, platform: opts.platform });
          return { status: 'installed', path: '/Users/alice/.local/bin/claude' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(res.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(calledWith).toEqual([{ homeDir: '/Users/alice', platform: 'darwin' }]);
  });

  it('surfaces Node.js/npm missing guidance on localized Windows exit or ENOENT, without misclassifying errors when npm exists', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'imcodes-npm-avail-'));
    try {
      // 1) Localized (Chinese) Windows cmd.exe failure when npm.cmd is absent from env.PATH
      for (const [agentId, pkgPart] of [
        ['pi', '@earendil-works/pi-coding-agent'],
        ['deepseek-harness', '@deepseek-ai/dsh'],
      ] as const) {
        const res = await installAgentCli(agentId, {
          deps: {
            platform: 'win32',
            homeDir: tempDir,
            env: { PATH: tempDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
            runCommand: async () => ({
              code: 1,
              stdout: '',
              stderr: "'npm.cmd' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
            }),
          },
        });
        expect(res.status).toBe(AGENT_INSTALL_STATUS.FAILED);
        expect(res.error).toContain('Node.js/npm');
        expect(res.error).toContain(pkgPart);
      }

      // 2) Real spawn ENOENT failure
      const enoentRes = await installAgentCli('pi', {
        deps: {
          platform: 'win32',
          homeDir: tempDir,
          runCommand: async () => {
            const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          },
        },
      });
      expect(enoentRes.status).toBe(AGENT_INSTALL_STATUS.FAILED);
      expect(enoentRes.error).toContain('Node.js/npm');

      // 3) npm.cmd exists on env.PATH, but npm itself reports an internal ENOENT missing file -> surface real npm error
      await writeFile(path.join(tempDir, 'npm.cmd'), '@echo off\r\n');
      const npmErrorRes = await installAgentCli('pi', {
        deps: {
          platform: 'win32',
          homeDir: tempDir,
          env: { PATH: tempDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          isPathWritable: async () => true,
          runCommand: async (_cmd, args) => {
            if (args[0] === 'prefix') return { code: 0, stdout: `${tempDir}\n`, stderr: '' };
            return {
              code: 1,
              stdout: '',
              stderr: 'npm error code ENOENT\nnpm error path C:\\missing\\package.json\n',
            };
          },
        },
      });
      expect(npmErrorRes.status).toBe(AGENT_INSTALL_STATUS.FAILED);
      expect(npmErrorRes.error).not.toContain('Node.js/npm is required');
      expect(npmErrorRes.error).toContain('ENOENT');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('installs trae-cli and doubao-cli with zero npm dependency even when npm is unavailable', async () => {
    const eventsTrae: SessionInstallAgentProgressMessage[] = [];
    const traeCommands: Array<{ command: string; args: readonly string[] }> = [];
    const traeRes = await installAgentCli('trae-cli', {
      onProgress: (m) => eventsTrae.push(m),
      deps: {
        platform: 'linux',
        arch: 'x64',
        isNpmAvailable: async () => false,
        fetchImpl: async () => new Response('#!/bin/sh\necho ok\n', { status: 200 }),
        runCommand: async (command, args) => {
          traeCommands.push({ command, args });
          return { code: 0, stdout: 'installed', stderr: '' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(traeRes.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(traeCommands[0]?.command).toBe('bash');

    const doubaoCalls: Array<{ homeDir: string; platform: NodeJS.Platform; arch: string }> = [];
    const doubaoRes = await installAgentCli('doubao-cli', {
      deps: {
        platform: 'win32',
        arch: 'x64',
        homeDir: 'C:\\Users\\alice',
        isNpmAvailable: async () => false,
        installDoubaoCli: async (opts) => {
          doubaoCalls.push({
            homeDir: opts.homeDir ?? '',
            platform: opts.platform ?? process.platform,
            arch: opts.arch ?? process.arch,
          });
          opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 60 });
          return { status: 'installed', path: 'C:\\Users\\alice\\AppData\\Local\\doubao_cli\\app\\current\\doubao.exe' };
        },
        verifyInstalled: async () => ({ installed: true }),
      },
    });
    expect(doubaoRes.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
    expect(doubaoCalls).toEqual([{ homeDir: 'C:\\Users\\alice', platform: 'win32', arch: 'x64' }]);

    // Real end-to-end win32-x64 ZIP install through installAgentCli without mocking installDoubaoCli:
    const winTempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-doubao-e2e-'));
    try {
      const makeStoredOrDeflateZip = (files: Array<{ name: string; content: Buffer }>) => {
        const lChunks: Buffer[] = [];
        const cChunks: Buffer[] = [];
        let off = 0;
        for (const f of files) {
          const comp = deflateRawSync(f.content);
          const nameBuf = Buffer.from(f.name, 'utf8');
          const lfh = Buffer.alloc(30);
          lfh.writeUInt32LE(0x04034b50, 0);
          lfh.writeUInt16LE(20, 4);
          lfh.writeUInt16LE(0x0800, 6);
          lfh.writeUInt16LE(8, 8);
          lfh.writeUInt32LE(comp.length, 18);
          lfh.writeUInt32LE(f.content.length, 22);
          lfh.writeUInt16LE(nameBuf.length, 26);
          // Compute CRC via zlib when available (Node 22+); install-doubao-cli validates real CRC32!
          const zlibMod = zlib as unknown as { crc32: (b: Buffer) => number };
          const crc = zlibMod.crc32(f.content) >>> 0;
          lfh.writeUInt32LE(crc, 14);
          const cd = Buffer.alloc(46);
          cd.writeUInt32LE(0x02014b50, 0);
          cd.writeUInt16LE((3 << 8) | 20, 4);
          cd.writeUInt16LE(20, 6);
          cd.writeUInt16LE(0x0800, 8);
          cd.writeUInt16LE(8, 10);
          cd.writeUInt32LE(crc, 16);
          cd.writeUInt32LE(comp.length, 20);
          cd.writeUInt32LE(f.content.length, 24);
          cd.writeUInt16LE(nameBuf.length, 28);
          cd.writeUInt32LE((0o100755 << 16) >>> 0, 38);
          cd.writeUInt32LE(off, 42);
          lChunks.push(lfh, nameBuf, comp);
          cChunks.push(cd, nameBuf);
          off += lfh.length + nameBuf.length + comp.length;
        }
        const cdBuf = Buffer.concat(cChunks);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(files.length, 8);
        eocd.writeUInt16LE(files.length, 10);
        eocd.writeUInt32LE(cdBuf.length, 12);
        eocd.writeUInt32LE(off, 16);
        return Buffer.concat([...lChunks, cdBuf, eocd]);
      };
      const buildTar = (items: Array<{ name: string; content: string }>) => {
        const parts: Buffer[] = [];
        for (const item of items) {
          const data = Buffer.from(item.content, 'utf8');
          const hdr = Buffer.alloc(512, 0);
          Buffer.from(item.name, 'utf8').copy(hdr, 0);
          Buffer.from('0000755\0', 'ascii').copy(hdr, 100);
          Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
          Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
          Buffer.from(`${data.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(hdr, 124);
          Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
          hdr.fill(0x20, 148, 156);
          hdr[156] = '0'.charCodeAt(0);
          Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
          Buffer.from('00', 'ascii').copy(hdr, 263);
          let sum = 0;
          for (let i = 0; i < 512; i += 1) sum += hdr[i]!;
          Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(hdr, 148);
          parts.push(hdr, data);
          const pad = (512 - (data.length % 512)) % 512;
          if (pad > 0) parts.push(Buffer.alloc(pad, 0));
        }
        parts.push(Buffer.alloc(1024, 0));
        return gzipSync(Buffer.concat(parts));
      };

      const zipPayload = makeStoredOrDeflateZip([
        {
          name: 'doubao_cli-win32-x64/manifest.json',
          content: Buffer.from(JSON.stringify({
            schema_version: 1,
            entrypoint: 'doubao.exe',
            files: ['doubao.exe', 'resources/js_app/cli-manifest.json'],
          })),
        },
        { name: 'doubao_cli-win32-x64/doubao.exe', content: Buffer.from('MZ-real-zip') },
        { name: 'doubao_cli-win32-x64/resources/js_app/cli-manifest.json', content: Buffer.from('{}') },
      ]);
      const zipSha = createHash('sha256').update(zipPayload).digest('hex');
      const npmPkg = buildTar([
        {
          name: 'package/artifacts.json',
          content: JSON.stringify({
            version: '2.40.2',
            platforms: {
              'win32-x64': {
                url: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/doubao-win-x64.zip',
                sha256: zipSha,
                root: 'doubao_cli-win32-x64',
              },
            },
          }),
        },
      ]);

      const winEnv: NodeJS.ProcessEnv = {
        USERPROFILE: winTempRoot,
        HOME: winTempRoot,
        LOCALAPPDATA: path.join(winTempRoot, 'AppData', 'Local'),
        PATH: '',
      };
      __resetAgentAvailabilityCacheForTests();
      const realWinRes = await installAgentCli('doubao-cli', {
        deps: {
          platform: 'win32',
          arch: 'x64',
          homeDir: winTempRoot,
          env: winEnv,
          isNpmAvailable: async () => false,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith('/latest')) {
              return new Response(JSON.stringify({
                version: '2.40.2',
                dist: { tarball: 'https://registry.npmjs.org/@bytedance/doubao-cli/-/doubao-cli-2.40.2.tgz' },
              }), { status: 200 });
            }
            if (url.endsWith('.tgz')) return new Response(new Uint8Array(npmPkg), { status: 200 });
            return new Response(new Uint8Array(zipPayload), { status: 200 });
          },
          verifyInstalled: async () => {
            const detected = await detectInstalledAgents({
              forceRefresh: true,
              deps: {
                platform: 'win32',
                arch: 'x64',
                homeDir: winTempRoot,
                imcodesHomeDir: path.join(winTempRoot, '.imcodes'),
                env: winEnv,
                isProviderConnected: () => false,
              },
            });
            return { installed: Boolean(detected['doubao-cli']?.installed) };
          },
        },
      });
      expect(realWinRes.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(existsSync(path.join(winTempRoot, 'AppData', 'Local', 'doubao_cli', 'app', 'current', 'doubao.exe'))).toBe(true);
    } finally {
      await rm(winTempRoot, { recursive: true, force: true });
    }
  });

  it('passes isolated vc-crt directory at END of PATH to Windows install scripts when System32 is missing CRT DLLs', async () => {
    const winTempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-crt-script-'));
    try {
      const winRoot = path.join(winTempRoot, 'Windows');
      const sys32 = path.join(winRoot, 'System32');
      const rtDir = path.join(winTempRoot, 'daemon-runtime');
      const crtDir = path.join(rtDir, 'vc-crt');
      const homeDir = path.join(winTempRoot, 'home');
      await mkdir(sys32, { recursive: true });
      await mkdir(crtDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      const nodeExe = path.join(rtDir, 'node.exe');
      await writeFile(nodeExe, 'node');
      await writeFile(path.join(rtDir, 'daemon-runtime.files.json'), '{}');
      for (const dll of WINDOWS_CRT_DLL_FILENAMES) {
        await writeFile(path.join(crtDir, dll), `crt:${dll}`);
      }

      const observedPaths: string[] = [];
      const winEnv: NodeJS.ProcessEnv = {
        SystemRoot: winRoot,
        IMCODES_NODE_BIN: nodeExe,
        PATH: 'C:\\Tools;C:\\Windows\\System32',
      };
      const resMissing = await installAgentCli('trae-cli', {
        deps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: winEnv,
          fetchImpl: async () => new Response('Write-Host ok', { status: 200 }),
          runCommand: async (cmd, _args, opts) => {
            expect(cmd).toBe('powershell.exe');
            observedPaths.push(String(opts.env.PATH ?? opts.env.Path ?? ''));
            return { code: 0, stdout: 'ok', stderr: '' };
          },
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(resMissing.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(observedPaths[0]).toBe(`C:\\Tools;C:\\Windows\\System32;${crtDir}`);

      // Pre-existing vc-crt before tools across mixed Path/PATH MUST move strictly to END once.
      const resReordered = await installAgentCli('trae-cli', {
        deps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: {
            SystemRoot: winRoot,
            IMCODES_NODE_BIN: nodeExe,
            Path: `${crtDir}/;C:\\Windows\\System32`,
            PATH: `C:\\Tools;${crtDir.toUpperCase()}`,
          },
          fetchImpl: async () => new Response('Write-Host ok', { status: 200 }),
          runCommand: async (_cmd, _args, opts) => {
            observedPaths.push(String(opts.env.PATH ?? opts.env.Path ?? ''));
            return { code: 0, stdout: 'ok', stderr: '' };
          },
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(resReordered.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(observedPaths[1]).toBe(`C:\\Windows\\System32;C:\\Tools;${crtDir}`);

      for (const dll of WINDOWS_CRT_DLL_FILENAMES) {
        await writeFile(path.join(sys32, dll), `sys32:${dll}`);
      }
      const resComplete = await installAgentCli('trae-cli', {
        deps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: winEnv,
          fetchImpl: async () => new Response('Write-Host ok', { status: 200 }),
          runCommand: async (_cmd, _args, opts) => {
            observedPaths.push(String(opts.env.PATH ?? opts.env.Path ?? ''));
            return { code: 0, stdout: 'ok', stderr: '' };
          },
          verifyInstalled: async () => ({ installed: true }),
        },
      });
      expect(resComplete.status).toBe(AGENT_INSTALL_STATUS.INSTALLED);
      expect(observedPaths[2]).toBe('C:\\Tools;C:\\Windows\\System32');
    } finally {
      await rm(winTempRoot, { recursive: true, force: true });
    }
  });
});
