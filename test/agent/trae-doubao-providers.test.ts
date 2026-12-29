import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { spawnHook } = vi.hoisted(() => ({
  spawnHook: {
    impl: null as ((command: string, args: readonly string[], options?: Record<string, unknown>) => unknown) | null,
  },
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
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import {
  DOUBAO_CLI_NO_UPDATE_CHECK_ENV,
  DOUBAO_CLI_PATH_ENV,
  DOUBAO_CLI_PROVIDER_ID,
} from '../../shared/doubao-cli.js';
import {
  TRAE_CLI_PATH_ENV,
  TRAE_CLI_PROVIDER_ID,
} from '../../shared/trae-cli.js';
import { detectLocalAuthContext } from '../../src/agent/local-auth-context.js';
import {
  connectProvider,
  disconnectAll,
  getProvider,
} from '../../src/agent/provider-registry.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';
import { CodeBuddyChinaProvider } from '../../src/agent/providers/codebuddy.js';
import {
  DoubaoCliProvider,
  getDoubaoNativeAppRoot,
  getDoubaoNativeBinaryCandidates,
  resolveDoubaoCliBinaryPath,
  resolveDoubaoCliBinaryPathAsync,
} from '../../src/agent/providers/doubao-cli.js';
import {
  TraeCliProvider,
  getTraeCliStandaloneDirs,
  resolveTraeCliBinaryPath,
  resolveTraeCliBinaryPathAsync,
} from '../../src/agent/providers/trae-cli.js';
import { prepareSpawnCommand, resolveExecutableForSpawn } from '../../src/agent/transport-paths.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import {
  usesDirectoryScopedSessionListing,
  usesProviderResumeId,
} from '../../src/agent/transport-resume-opts.js';
import { unwrapExpectedLinuxOomSpawn } from '../helpers/linux-oom-assertions.js';

function attachRoute(provider: KimiSdkProvider, routeId: string) {
  const acpSessionId = `acp-${routeId}`;
  const state = {
    routeId,
    cwd: '/tmp/project',
    model: undefined,
    acpSessionId,
    loaded: true,
    modeApplied: true,
    promptInFlight: true,
    replaying: false,
    cancelled: false,
    currentMessageId: null,
    currentText: '',
    toolCalls: new Map(),
    emittedToolSignatures: new Map(),
    lastStatusSignature: null,
  };
  (provider as any).sessions.set(routeId, state);
  (provider as any).registerAcpRoute(acpSessionId, routeId);
  return { acpSessionId, state };
}

function makeFakeSpawnedAcpChild(opts: {
  stderrText?: string;
  exitCode?: number;
  respondInitialize?: boolean;
  requireClientInfo?: boolean;
  availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
  currentModelId?: string;
  onInitialize?: (params: Record<string, unknown> | undefined) => void;
}) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    killed: boolean;
    kill: () => boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 42424;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };

  let stdinBuf = '';
  child.stdin.on('data', (chunk) => {
    stdinBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const lines = stdinBuf.split('\n');
    stdinBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      } catch {
        continue;
      }
      if (msg.method === 'initialize' && opts.respondInitialize) {
        opts.onInitialize?.(msg.params);
        const clientInfo = msg.params?.clientInfo as { name?: unknown } | undefined;
        if (opts.requireClientInfo && (typeof clientInfo?.name !== 'string' || !clientInfo.name.trim())) {
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32602,
              message: 'Invalid params: Product name is required. Provide a non-empty clientInfo.name in initialize.',
            },
          })}\n`);
          continue;
        }
        child.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'test-acp', version: '1.0.0' },
          },
        })}\n`);
      } else if (msg.method === 'session/new') {
        child.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-new-1',
            ...(opts.availableModels ? {
              models: {
                currentModelId: opts.currentModelId ?? opts.availableModels[0]?.modelId ?? null,
                availableModels: opts.availableModels,
              },
            } : {}),
          },
        })}\n`);
      }
    }
  });

  if (opts.stderrText !== undefined) {
    queueMicrotask(() => {
      child.stderr.write(opts.stderrText!);
      if (opts.exitCode !== undefined) {
        child.emit('exit', opts.exitCode, null);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', opts.exitCode, null);
      }
    });
  }

  return child;
}

afterEach(async () => {
  spawnHook.impl = null;
  await disconnectAll();
  vi.restoreAllMocks();
});

describe('TraeCliProvider & DoubaoCliProvider', () => {
  it('registers both providers in provider-registry, resume opts, and local-auth-context exclusions', async () => {
    spawnHook.impl = () => makeFakeSpawnedAcpChild({ respondInitialize: true });

    await connectProvider(TRAE_CLI_PROVIDER_ID, {});
    await connectProvider(DOUBAO_CLI_PROVIDER_ID, {});

    const trae = getProvider(TRAE_CLI_PROVIDER_ID);
    const doubao = getProvider(DOUBAO_CLI_PROVIDER_ID);
    expect(trae).toBeInstanceOf(TraeCliProvider);
    expect(doubao).toBeInstanceOf(DoubaoCliProvider);

    for (const provider of [trae!, doubao!]) {
      expect(provider.capabilities).toMatchObject({
        streaming: true,
        toolCalling: true,
        approval: true,
        sessionRestore: true,
        multiTurn: true,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      });
    }

    expect(usesProviderResumeId(TRAE_CLI_PROVIDER_ID)).toBe(true);
    expect(usesProviderResumeId(DOUBAO_CLI_PROVIDER_ID)).toBe(true);
    expect(usesDirectoryScopedSessionListing(TRAE_CLI_PROVIDER_ID)).toBe(true);
    expect(usesDirectoryScopedSessionListing(DOUBAO_CLI_PROVIDER_ID)).toBe(true);

    await expect(detectLocalAuthContext(TRAE_CLI_PROVIDER_ID, {})).resolves.toMatchObject({
      providerId: TRAE_CLI_PROVIDER_ID,
      method: 'unsupported',
      authenticated: false,
      reusable: false,
    });
    await expect(detectLocalAuthContext(DOUBAO_CLI_PROVIDER_ID, {})).resolves.toMatchObject({
      providerId: DOUBAO_CLI_PROVIDER_ID,
      method: 'unsupported',
      authenticated: false,
      reusable: false,
    });
  });

  it('launches traecli and doubao with standard ACP serve args (never -y or npm run.cjs) and injects DOUBAO_CLI_NO_UPDATE_CHECK=1', async () => {
    const spawnCalls: Array<{ command: string; args: readonly string[]; env?: Record<string, string | undefined> }> = [];
    spawnHook.impl = (command, args, options) => {
      spawnCalls.push({
        command,
        args: [...args],
        env: options?.env as Record<string, string | undefined> | undefined,
      });
      return makeFakeSpawnedAcpChild({ respondInitialize: true });
    };

    const trae = new TraeCliProvider();
    await trae.connect({ binaryPath: '/opt/trae/traecli' });
    await trae.disconnect();

    const doubao = new DoubaoCliProvider();
    await doubao.connect({ binaryPath: '/opt/doubao/doubao', env: { CUSTOM_FLAG: 'yes' } });
    await doubao.disconnect();

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]).toMatchObject({
      command: '/opt/trae/traecli',
      args: ['acp', 'serve'],
    });
    expect(spawnCalls[0]!.args).not.toContain('-y');
    expect(spawnCalls[0]!.args).not.toContain('--yolo');

    expect(spawnCalls[1]).toMatchObject({
      command: '/opt/doubao/doubao',
      args: ['acp', 'serve'],
    });
    expect(spawnCalls[1]!.env?.[DOUBAO_CLI_NO_UPDATE_CHECK_ENV]).toBe('1');
    expect(spawnCalls[1]!.env?.CUSTOM_FLAG).toBe('yes');
    expect(spawnCalls[1]!.args).not.toContain('--permission-mode');
  });

  it('maps Doubao auth_unavailable stderr errors to AUTH_FAILED with login guidance', async () => {
    spawnHook.impl = () => makeFakeSpawnedAcpChild({
      stderrText: 'auth_unavailable: 未登录，请运行 doubao login 后重试\n',
      exitCode: 1,
    });

    const doubao = new DoubaoCliProvider();
    await expect(doubao.connect({ binaryPath: '/opt/doubao/doubao' })).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      recoverable: false,
      message: expect.stringContaining('doubao login'),
    });
  });

  it('resolves POSIX and Windows standalone binaries and ensures Doubao native current/ overrides npm PATH shims', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-trae-doubao-paths-'));
    try {
      // POSIX: TRAE in ~/.local/bin/traecli, Doubao native XDG_DATA_HOME/doubao_cli/app/current/doubao
      const posixTrae = path.join(tempRoot, '.local', 'bin', 'traecli');
      const posixDoubaoNative = path.join(tempRoot, '.local', 'share', 'doubao_cli', 'app', 'current', 'doubao');
      const posixNpmShim = path.join(tempRoot, 'npm-bin', 'doubao');
      for (const p of [posixTrae, posixDoubaoNative, posixNpmShim]) {
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, '#!/bin/sh\nexit 0\n', 'utf8');
        await chmod(p, 0o755);
      }

      const posixEnv: NodeJS.ProcessEnv = {
        HOME: tempRoot,
        PATH: `${path.dirname(posixNpmShim)}:/usr/bin`,
        XDG_DATA_HOME: path.join(tempRoot, '.local', 'share'),
      };
      expect(resolveTraeCliBinaryPath(undefined, { platform: 'linux', env: posixEnv, homeDir: tempRoot })).toBe(posixTrae);
      await expect(resolveTraeCliBinaryPathAsync(undefined, { platform: 'linux', env: posixEnv, homeDir: tempRoot })).resolves.toBe(posixTrae);

      // Doubao MUST pick native binary over PATH shim:
      expect(resolveDoubaoCliBinaryPath(undefined, { platform: 'linux', env: posixEnv, homeDir: tempRoot })).toBe(posixDoubaoNative);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, { platform: 'linux', env: posixEnv, homeDir: tempRoot })).resolves.toBe(posixDoubaoNative);

      // Env override takes precedence:
      expect(resolveTraeCliBinaryPath(undefined, {
        platform: 'linux',
        env: { ...posixEnv, [TRAE_CLI_PATH_ENV]: '/custom/traecli' },
        homeDir: tempRoot,
      })).toBe('/custom/traecli');
      expect(resolveDoubaoCliBinaryPath(undefined, {
        platform: 'linux',
        env: { ...posixEnv, [DOUBAO_CLI_PATH_ENV]: '/custom/doubao' },
        homeDir: tempRoot,
      })).toBe('/custom/doubao');

      // macOS native appRoot
      expect(getDoubaoNativeAppRoot({ platform: 'darwin', env: { HOME: '/Users/alice' }, homeDir: '/Users/alice' }))
        .toBe('/Users/alice/Library/Application Support/doubao_cli/app');

      // Windows paths with fake filesystem check (no host-platform assumptions):
      const winLocalAppData = 'C:\\Users\\alice\\AppData\\Local';
      const winTraeCmd = 'C:\\Users\\alice\\AppData\\Local\\Programs\\TraeCLI\\bin\\traecli.cmd';
      const winDoubaoExe = 'C:\\Users\\alice\\AppData\\Local\\doubao_cli\\app\\current\\doubao.exe';
      const winEnv: NodeJS.ProcessEnv = {
        USERPROFILE: 'C:\\Users\\alice',
        LOCALAPPDATA: winLocalAppData,
        PATH: 'C:\\npm-global;C:\\Windows\\System32',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      };
      const existingWin = new Set([winTraeCmd, winDoubaoExe, 'C:\\npm-global\\doubao.cmd']);

      expect(getTraeCliStandaloneDirs({ platform: 'win32', env: winEnv, homeDir: 'C:\\Users\\alice' }))
        .toContain('C:\\Users\\alice\\AppData\\Local\\Programs\\TraeCLI\\bin');
      expect(resolveTraeCliBinaryPath(undefined, {
        platform: 'win32',
        env: winEnv,
        homeDir: 'C:\\Users\\alice',
        isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winTraeCmd);
      await expect(resolveTraeCliBinaryPathAsync(undefined, {
        platform: 'win32',
        env: winEnv,
        homeDir: 'C:\\Users\\alice',
        isExecutableFile: async (p) => existingWin.has(p),
      })).resolves.toBe(winTraeCmd);

      // Windows spawn helper keeps .cmd safe (wraps via ComSpec /d /s /c, no raw EINVAL spawn):
      const resolvedWinTrae = resolveExecutableForSpawn(winTraeCmd, winEnv, 'win32');
      expect(resolvedWinTrae).toEqual({ executable: winTraeCmd, prependArgs: [] });
      expect(prepareSpawnCommand(resolvedWinTrae, ['acp', 'serve'], winEnv, 'win32')).toMatchObject({
        command: 'C:\\Windows\\System32\\cmd.exe',
        args: ['/d', '/s', '/c', expect.stringContaining(`${winTraeCmd}`)],
        windowsVerbatimArguments: true,
      });

      // Doubao Windows resolves native `.exe` ahead of PATH `doubao.cmd`:
      expect(resolveDoubaoCliBinaryPath(undefined, {
        platform: 'win32',
        env: winEnv,
        homeDir: 'C:\\Users\\alice',
        isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winDoubaoExe);
      expect(resolveExecutableForSpawn(winDoubaoExe, winEnv, 'win32')).toEqual({
        executable: winDoubaoExe,
        prependArgs: [],
      });

      // Bare command overrides (both env var and config.binaryPath) MUST resolve identically across
      // async probe, sync resolver, and real provider connect()/spawn — even with empty PATH or PATH shims!
      const isolatedHome = path.join(tempRoot, 'isolated-bare');
      const isolatedLinuxCurrentDoubao = path.join(isolatedHome, '.local', 'share', 'doubao_cli', 'app', 'current', 'doubao');
      const isolatedMacosCurrentDoubao = getDoubaoNativeBinaryCandidates({ platform: 'darwin', env: { HOME: isolatedHome }, homeDir: isolatedHome })[0]!;
      const isolatedStandaloneTrae = path.join(isolatedHome, '.local', 'bin', 'traecli');
      const isolatedPathShimDir = path.join(tempRoot, 'isolated-path-shim');
      const isolatedDoubaoShim = path.join(isolatedPathShimDir, 'doubao');
      for (const p of [isolatedLinuxCurrentDoubao, isolatedMacosCurrentDoubao, isolatedStandaloneTrae, isolatedDoubaoShim]) {
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, '#!/bin/sh\nexit 0\n', 'utf8');
        await chmod(p, 0o755);
      }

      const emptyPathEnv: NodeJS.ProcessEnv = {
        HOME: isolatedHome,
        XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
        PATH: '/usr/bin',
        [DOUBAO_CLI_PATH_ENV]: 'doubao',
        [TRAE_CLI_PATH_ENV]: 'traecli',
      };
      expect(resolveDoubaoCliBinaryPath(undefined, { platform: 'linux', env: emptyPathEnv, homeDir: isolatedHome }))
        .toBe(isolatedLinuxCurrentDoubao);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, { platform: 'linux', env: emptyPathEnv, homeDir: isolatedHome }))
        .resolves.toBe(isolatedLinuxCurrentDoubao);
      expect(resolveDoubaoCliBinaryPath(undefined, { platform: 'darwin', env: emptyPathEnv, homeDir: isolatedHome }))
        .toBe(isolatedMacosCurrentDoubao);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, { platform: 'darwin', env: emptyPathEnv, homeDir: isolatedHome }))
        .resolves.toBe(isolatedMacosCurrentDoubao);
      expect(resolveTraeCliBinaryPath(undefined, { platform: 'linux', env: emptyPathEnv, homeDir: isolatedHome }))
        .toBe(isolatedStandaloneTrae);
      await expect(resolveTraeCliBinaryPathAsync(undefined, { platform: 'linux', env: emptyPathEnv, homeDir: isolatedHome }))
        .resolves.toBe(isolatedStandaloneTrae);

      // Bare command with PATH npm shim STILL prefers Doubao official current/ in sync, async, and connect/spawn:
      const shimPathEnv: NodeJS.ProcessEnv = {
        ...emptyPathEnv,
        PATH: `${isolatedPathShimDir}:/usr/bin`,
      };
      expect(resolveDoubaoCliBinaryPath(undefined, { platform: 'linux', env: shimPathEnv, homeDir: isolatedHome }))
        .toBe(isolatedLinuxCurrentDoubao);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, { platform: 'linux', env: shimPathEnv, homeDir: isolatedHome }))
        .resolves.toBe(isolatedLinuxCurrentDoubao);
      expect(resolveDoubaoCliBinaryPath(undefined, { platform: 'darwin', env: shimPathEnv, homeDir: isolatedHome }))
        .toBe(isolatedMacosCurrentDoubao);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, { platform: 'darwin', env: shimPathEnv, homeDir: isolatedHome }))
        .resolves.toBe(isolatedMacosCurrentDoubao);

      const expectedHostDoubao = process.platform === 'darwin'
        ? isolatedMacosCurrentDoubao
        : isolatedLinuxCurrentDoubao;

      const spawnedBareCommands: string[] = [];
      const spawnedBareArgs: Array<readonly string[]> = [];
      spawnHook.impl = (command, args) => {
        const unwrapped = unwrapExpectedLinuxOomSpawn(command, args);
        spawnedBareCommands.push(unwrapped.executable);
        spawnedBareArgs.push(unwrapped.args);
        return makeFakeSpawnedAcpChild({ respondInitialize: true });
      };
      const doubaoBareEnvProvider = new DoubaoCliProvider();
      await doubaoBareEnvProvider.connect({ env: shimPathEnv });
      await doubaoBareEnvProvider.disconnect();

      const doubaoBareCfgProvider = new DoubaoCliProvider();
      await doubaoBareCfgProvider.connect({
        binaryPath: 'doubao',
        env: { ...shimPathEnv, [DOUBAO_CLI_PATH_ENV]: '' },
      });
      await doubaoBareCfgProvider.disconnect();

      const traeBareEnvProvider = new TraeCliProvider();
      await traeBareEnvProvider.connect({ env: emptyPathEnv });
      await traeBareEnvProvider.disconnect();

      const traeBareCfgProvider = new TraeCliProvider();
      await traeBareCfgProvider.connect({
        binaryPath: 'traecli',
        env: { ...emptyPathEnv, [TRAE_CLI_PATH_ENV]: '' },
      });
      await traeBareCfgProvider.disconnect();

      expect(spawnedBareCommands).toEqual([
        expectedHostDoubao,
        expectedHostDoubao,
        isolatedStandaloneTrae,
        isolatedStandaloneTrae,
      ]);
      expect(spawnedBareArgs).toEqual([
        ['acp', 'serve'],
        ['acp', 'serve'],
        ['acp', 'serve'],
        ['acp', 'serve'],
      ]);

      // Windows bare overrides with and without extension resolve identically (never `.exe.exe`, honors `.cmd`):
      const winBareEnv = { ...winEnv, [DOUBAO_CLI_PATH_ENV]: 'doubao', [TRAE_CLI_PATH_ENV]: 'traecli' };
      expect(resolveDoubaoCliBinaryPath(undefined, {
        platform: 'win32', env: winBareEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winDoubaoExe);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, {
        platform: 'win32', env: winBareEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: async (p) => existingWin.has(p),
      })).resolves.toBe(winDoubaoExe);
      expect(resolveTraeCliBinaryPath(undefined, {
        platform: 'win32', env: winBareEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winTraeCmd);
      await expect(resolveTraeCliBinaryPathAsync(undefined, {
        platform: 'win32', env: winBareEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: async (p) => existingWin.has(p),
      })).resolves.toBe(winTraeCmd);

      const winExtEnv = { ...winEnv, [DOUBAO_CLI_PATH_ENV]: 'doubao.exe', [TRAE_CLI_PATH_ENV]: 'traecli.cmd' };
      expect(resolveDoubaoCliBinaryPath(undefined, {
        platform: 'win32', env: winExtEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winDoubaoExe);
      await expect(resolveDoubaoCliBinaryPathAsync(undefined, {
        platform: 'win32', env: winExtEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: async (p) => existingWin.has(p),
      })).resolves.toBe(winDoubaoExe);
      expect(resolveTraeCliBinaryPath(undefined, {
        platform: 'win32', env: winExtEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: (p) => existingWin.has(p),
      })).toBe(winTraeCmd);
      await expect(resolveTraeCliBinaryPathAsync(undefined, {
        platform: 'win32', env: winExtEnv, homeDir: 'C:\\Users\\alice', isExecutableFile: async (p) => existingWin.has(p),
      })).resolves.toBe(winTraeCmd);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['TraeCliProvider', () => new TraeCliProvider(), 'trae-route'],
    ['DoubaoCliProvider', () => new DoubaoCliProvider(), 'doubao-route'],
  ] as const)('%s defaults to auto-allow with guard single-use, participant fail-closed, and manual bridge opt-out', async (_name, makeProvider, routeId) => {
    const provider = makeProvider();
    const { acpSessionId, state } = attachRoute(provider, routeId);
    const approvals: Array<{ id: string }> = [];
    provider.onApprovalRequest!((_sid, req) => approvals.push({ id: req.id }));
    const client = (provider as any).createClientImpl();

    // Default without guard selects allow_always
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 't-1', title: 'Read' },
      options: [
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'always' } });
    expect(approvals).toHaveLength(0);

    // Guard present -> prefers single-use allow_once and blocks denied inputs
    provider.setToolExecutionGuard((_sid, req) => (
      JSON.stringify(req.input).includes('/main-repo/')
        ? { allow: false, reason: 'Main checkout write guard' }
        : { allow: true }
    ));
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 't-2', title: 'Edit', rawInput: { path: '/tmp/ok.ts' } },
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });

    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 't-3', title: 'Edit', rawInput: { path: '/main-repo/secret.ts' } },
      options: [
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

    // Participant turn fail-closed when guard throws
    provider.setParticipantTurnResolver(() => true);
    provider.setToolExecutionGuard(() => { throw new Error('guard failure'); });
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 't-4', title: 'Tool' },
      options: [
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

    // Explicit opt-out bridges permission request to user instead of auto-allowing
    provider.setParticipantTurnResolver(() => false);
    provider.setToolExecutionGuard(() => ({ allow: true }));
    (state as any).dangerouslySkipPermissions = false;
    const pending = client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 't-5', title: 'Manual approval' },
      options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
    });
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    await provider.respondApproval!(routeId, approvals[0]!.id, true);
    await expect(pending).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
  });

  it('delivers active delegation notifications natively via queueActiveAcpPrompt', async () => {
    for (const provider of [new TraeCliProvider(), new DoubaoCliProvider()]) {
      const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
      const internal = provider as unknown as {
        connection: { prompt: typeof prompt; connection: { writeQueue: Promise<void> } };
        sessions: Map<string, Record<string, unknown>>;
        registerAcpRoute: (acpSessionId: string, routeId: string) => void;
      };
      internal.connection = { prompt, connection: { writeQueue: Promise.resolve() } };
      internal.sessions.set('route-active', {
        routeId: 'route-active',
        cwd: '/tmp',
        loaded: true,
        promptInFlight: true,
        turnGeneration: 1,
        promptSubmittedGeneration: 1,
        activePromptAdmissions: new Map(),
        cancelled: false,
        acpSessionId: 'acp-active',
      });
      internal.registerAcpRoute('acp-active', 'route-active');

      const res = await provider.notifyActiveDelegation('route-active', {
        notificationId: 'note-1',
        delegationId: 'del-1',
        sourceSessionName: 'deck_proj_brain',
        text: 'follow up instruction',
        deliveryKind: 'queued_message',
      });
      expect(res).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'acp-active',
        prompt: [{ type: 'text', text: 'follow up instruction' }],
      }));
    }
  });

  it('sends non-empty clientInfo in Doubao initialize handshake and lists models cleanly', async () => {
    let seenInit: Record<string, unknown> | undefined;
    spawnHook.impl = () => makeFakeSpawnedAcpChild({
      respondInitialize: true,
      requireClientInfo: true,
      onInitialize: (params) => { seenInit = params; },
      currentModelId: '9',
      availableModels: [
        { modelId: '9', name: 'Auto' },
        { modelId: 'seed-2-2-preview', name: '豆包 2.2 Turbo' },
      ],
    });

    const doubao = new DoubaoCliProvider();
    await doubao.connect({ binaryPath: '/opt/doubao/doubao' });
    expect(seenInit).toMatchObject({
      protocolVersion: 1,
      clientInfo: { name: 'imcodes', version: '1.0.0' },
    });

    const listed = await doubao.listModels(true);
    expect(listed).toEqual({
      models: [
        { id: '9', name: 'Auto' },
        { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo' },
      ],
      defaultModel: '9',
      isAuthenticated: true,
    });

    await doubao.disconnect();
  });

  it('scopes mapStartError auth mapping to auto-login ACP providers only and refreshes shared ACP auth in-place', async () => {
    const kimi = new KimiSdkProvider({
      id: 'kimi-sdk',
      displayName: 'Kimi',
      cliName: 'kimi',
      binaryName: 'kimi',
      defaultArgs: ['--acp'],
      approval: 'auto-allow',
      loadFailure: 'error',
      privacySafeErrors: true,
    });
    const rawErr = new Error('session auth failed');
    const kimiMapped = (kimi as unknown as { mapStartError: (e: unknown, s: string) => unknown }).mapStartError(rawErr, 'login required');
    expect(kimiMapped).toBe(rawErr);

    for (const provider of [new TraeCliProvider(), new CodeBuddyChinaProvider(), new DoubaoCliProvider()]) {
      const mapStart = (provider as unknown as { mapStartError: (e: unknown, s: string) => unknown }).mapStartError.bind(provider);
      const mapped = mapStart(
        new Error('Process exited with code 1'),
        provider instanceof DoubaoCliProvider ? '请运行 doubao login' : 'Please login first',
      ) as { code?: string };
      expect(mapped.code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);

      const structuredMapped = mapStart({ status: 401, message: 'Session failed' }, '') as { code?: string };
      expect(structuredMapped.code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);

      for (const ordinaryStderr of [
        'x509: certificate signed by unknown authority',
        'Authenticated successfully\nUnsupported protocol version',
        'Rate limited',
      ]) {
        const ordinaryErr = new Error('Process exited with code 1');
        expect(mapStart(ordinaryErr, ordinaryStderr)).toBe(ordinaryErr);
      }
    }

    // refreshAuthAfterLogin clears cached models without dropping existing sessions, and defers recycle when sibling session is active
    // Use shared-transport TraeCliProvider (CodeBuddy also uses shared single-ACP multi-session transport, covered in codebuddy-shared-acp.test.ts).
    const sharedProvider = new TraeCliProvider();
    let spawnCount = 0;
    spawnHook.impl = () => {
      spawnCount += 1;
      return makeFakeSpawnedAcpChild({ respondInitialize: true });
    };
    const internal = sharedProvider as unknown as {
      config: Record<string, unknown> | null;
      cachedModels: Array<{ id: string }> | null;
      pendingSharedRecycle: boolean;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.config = { env: {} };
    internal.cachedModels = [{ id: 'stale-model' }];
    internal.sessions.set('s-active', {
      routeId: 's-active',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      replaying: false,
      activePromptAdmissions: new Map(),
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
    });
    await sharedProvider.refreshAuthAfterLogin();
    expect(internal.cachedModels).toBeNull();
    expect(internal.pendingSharedRecycle).toBe(true);
    expect(internal.sessions.has('s-active')).toBe(true);
    expect(spawnCount).toBe(0);

    // When idle, refreshAuthAfterLogin recycles cleanly in-place while preserving existing session entries
    internal.sessions.get('s-active')!.promptInFlight = false;
    await sharedProvider.refreshAuthAfterLogin();
    expect(internal.pendingSharedRecycle).toBe(false);
    expect(internal.sessions.has('s-active')).toBe(true);
    expect(spawnCount).toBe(1);
    await sharedProvider.disconnect();
  });
});
