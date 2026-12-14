import { describe, it, expect, beforeEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  type SessionInstallAgentProgressMessage,
} from '../../shared/agent-availability.js';
import { SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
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

    // Muse Code official script installer is POSIX-only.
    expect(isAgentInstallable('muse-code-sdk', 'linux')).toBe(true);
    expect(isAgentInstallable('muse-code-sdk', 'darwin')).toBe(true);
    expect(isAgentInstallable('muse-code-sdk', 'win32')).toBe(false);

    // Gateway / daemon-bundled / built-in shell entries are explicitly non-installable.
    for (const nonInstallable of ['openclaw', 'qoder-sdk', 'copilot-sdk', 'shell', 'script'] as const) {
      expect(isAgentInstallable(nonInstallable, 'linux')).toBe(false);
      expect(isAgentInstallable(nonInstallable, 'darwin')).toBe(false);
      expect(isAgentInstallable(nonInstallable, 'win32')).toBe(false);
    }

    // Pi intentionally includes --ignore-scripts
    expect(resolveAgentInstallPlan('pi', 'linux')).toMatchObject({
      kind: 'npm',
      extraArgs: ['--ignore-scripts'],
    });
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
    const res = await installAgentCli('kimi-sdk', {
      onProgress: (msg) => events.push(msg),
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        runCommand,
        isPathWritable: async () => true,
        verifyInstalled: async () => ({ installed: false, reason: 'kimi CLI not found' }),
      },
    });

    expect(runCommand).toHaveBeenCalledWith(
      'npm',
      ['install', '-g', '--no-audit', '--no-fund', '@moonshot-ai/kimi-code'],
      expect.objectContaining({ cwd: '/home/alice' }),
    );
    expect(res.status).toBe(AGENT_INSTALL_STATUS.FAILED);
    expect(res.stage).toBe(AGENT_INSTALL_STAGE.FAILED);
    expect(res.error).toBe('kimi CLI not found');
    expect(events.at(-1)).toEqual(res);
  });

  it('falls back to ~/.npm-global when global npm prefix is not writable on Unix', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await installAgentCli('kimi-sdk', {
      deps: {
        platform: 'linux',
        homeDir: '/home/alice',
        isPathWritable: async () => false,
        runCommand: async (cmd, args) => {
          calls.push({ cmd, args });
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
        '@moonshot-ai/kimi-code',
        '--prefix',
        '/home/alice/.npm-global',
      ],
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

    const firstPromise = installAgentCli('kimi-sdk', {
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

    const secondPromise = installAgentCli('kimi-sdk', {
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
});
