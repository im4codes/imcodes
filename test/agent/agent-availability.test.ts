import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  detectInstalledAgents,
  __resetAgentAvailabilityCacheForTests,
  type AgentAvailabilityProbeDeps,
} from '../../src/agent/agent-availability.js';
import { resolveQwenBinary } from '../../src/agent/providers/qwen.js';
import { PI_BINARY_ENV, resolvePiBinary } from '../../src/agent/providers/pi/runtime.js';
import { DSH_BINARY_ENV, resolveDshBinary } from '../../src/agent/providers/deepseek-harness/runtime.js';
import {
  resolveClaudeCodePathForPty,
  resolveClaudeCodePathForSdk,
  resolveExecutableForSpawn,
  resolveKimiPathForSdk,
  resolveNodePackageRoot,
} from '../../src/agent/transport-paths.js';
import { resolveCodeBuddyBinaryPath } from '../../src/agent/providers/codebuddy.js';
import {
  resolveOpenCodeCliBinary,
  resolveOpenCodeTransport,
} from '../../src/agent/providers/opencode-cli.js';
import { assertEmbeddedOpenCodeSdkNodeSupport } from '../../src/agent/providers/opencode-sdk.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import { SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { CODEBUDDY_PROVIDER_IDS, CODEBUDDY_REGIONS } from '../../shared/codebuddy.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';

function createFakeDeps(options: {
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  isMusl?: boolean;
  isElevated?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  imcodesHomeDir?: string;
  executables?: string[];
  files?: string[];
  symlinks?: Record<string, string>;
  packages?: Record<string, string>;
  connectedProviders?: string[];
}): AgentAvailabilityProbeDeps {
  const execSet = new Set(options.executables ?? []);
  const fileSet = new Set([...(options.files ?? []), ...(options.executables ?? [])]);
  const symlinks = options.symlinks ?? {};
  const packages = options.packages ?? {};
  const connected = new Set(options.connectedProviders ?? []);
  const listDirNames = async (dirPath: string): Promise<string[]> => {
    const p = (options.platform ?? 'linux') === 'win32' ? path.win32 : path.posix;
    const prefix = dirPath.endsWith(p.sep) ? dirPath : `${dirPath}${p.sep}`;
    const names = new Set<string>();
    for (const filePath of fileSet) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      const nextSep = rest.indexOf(p.sep);
      if (nextSep > 0) names.add(rest.slice(0, nextSep));
    }
    return [...names];
  };
  return {
    platform: options.platform ?? 'linux',
    arch: options.arch ?? 'x64',
    ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
    ...(options.isMusl !== undefined ? { isMusl: options.isMusl } : {}),
    ...(options.isElevated !== undefined ? { isElevated: options.isElevated } : {}),
    env: options.env ?? { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: options.homeDir ?? '/home/alice',
    imcodesHomeDir: options.imcodesHomeDir ?? '/home/alice/.imcodes',
    isExecutableFile: async (filePath) => execSet.has(filePath),
    fileExists: async (filePath) => fileSet.has(filePath),
    resolveRealPath: async (filePath) => symlinks[filePath],
    listDirNames,
    resolvePackageRoot: (specifier) => packages[specifier] ?? null,
    isProviderConnected: (id) => connected.has(id),
  };
}

describe('detectInstalledAgents()', () => {
  let tempRoot: string | null = null;

  beforeEach(() => {
    __resetAgentAvailabilityCacheForTests();
  });

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  it('probes every SESSION_AGENT_TYPES entry and marks missing binaries as uninstalled', async () => {
    const deps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      executables: ['/usr/bin/codex'],
    });
    const result = await detectInstalledAgents({ deps });

    for (const agentType of SESSION_AGENT_TYPES) {
      expect(result[agentType]).toBeDefined();
      expect(typeof result[agentType]?.installed).toBe('boolean');
      expect(typeof result[agentType]?.installable).toBe('boolean');
    }

    expect(result['kimi-sdk']?.installable).toBe(true);
    expect(result['openclaw']?.installable).toBe(false);
    expect(result['qoder-sdk']?.installable).toBe(false);
    expect(result['copilot-sdk']?.installable).toBe(false);
    expect(result['shell']?.installable).toBe(false);
    expect(result['script']?.installable).toBe(false);

    expect(result['codex-sdk']?.installed).toBe(true);
    expect(result['codex']?.installed).toBe(true);
    expect(result[AGY_SDK_PROVIDER_ID]?.installed).toBe(false);
    expect(result['claude-code-sdk']?.installed).toBe(false);
    expect(result['claude-code']?.installed).toBe(false);
    expect(result['deepseek-harness']?.installed).toBe(false);
    expect(result['pi']?.installed).toBe(false);
    expect(result['openclaw']?.installed).toBe(false);
    expect(result['shell']?.installed).toBe(true);
    expect(result['script']?.installed).toBe(true);
  });

  it('resolves real exports-encapsulated SDKs (qoder-sdk, copilot-sdk, opencode-sdk, claude-code-sdk) against the real node_modules tree without mocking resolvePackageRoot', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-avail-real-'));
    const binDir = path.join(tempRoot, 'bin');
    const homeDir = path.join(tempRoot, 'home');
    await mkdir(binDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const opencodeBin = path.join(binDir, 'opencode');
    await writeFile(opencodeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(opencodeBin, 0o755);

    const qoderBin = path.join(binDir, process.platform === 'win32' ? 'qodercli.exe' : 'qodercli');
    await writeFile(qoderBin, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(qoderBin, 0o755);

    const withOpenCode = await detectInstalledAgents({
      deps: {
        nodeVersion: '24.16.0',
        env: { PATH: binDir, QODERCLI_PATH: qoderBin },
        homeDir,
        imcodesHomeDir: path.join(homeDir, '.imcodes'),
        isProviderConnected: () => false,
      },
    });
    expect(withOpenCode['qoder-sdk']?.installed).toBe(true);
    expect(withOpenCode['copilot-sdk']?.installed).toBe(true);
    expect(withOpenCode['opencode-sdk']?.installed).toBe(true);
    expect(withOpenCode['opencode']?.installed).toBe(true);
    if (process.platform === 'linux' && process.arch === 'x64') {
      expect(withOpenCode['claude-code-sdk']?.installed).toBe(true);
    }

    // Without opencode CLI on PATH, @opencode/sdk v2 still resolves in-process while the PTY CLI yields false:
    const withoutOpenCode = await detectInstalledAgents({
      deps: {
        nodeVersion: '24.16.0',
        env: { PATH: path.join(tempRoot, 'empty-bin') },
        homeDir,
        imcodesHomeDir: path.join(homeDir, '.imcodes'),
        isProviderConnected: () => false,
      },
    });
    expect(withoutOpenCode['opencode-sdk']?.installed).toBe(true);
    expect(withoutOpenCode['opencode']?.installed).toBe(false);
  });

  it('does not falsely report PATH-only launchers as installed when binaries only exist in unsearched ~/.local/bin under sparse Unix PATH', async () => {
    const deps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      executables: [
        '/home/alice/.local/bin/codex',
        '/home/alice/.local/bin/claude',
        '/home/alice/.local/bin/cursor-agent',
        '/home/alice/.local/bin/opencode',
        '/home/alice/.local/bin/dsh',
        '/home/alice/.local/bin/pi',
        '/home/alice/.local/bin/qwen',
        // Providers that genuinely search ~/.local/bin / bundled assets:
        '/home/alice/.local/bin/agy',
        '/home/alice/.local/bin/kimi',
        '/home/alice/.local/bin/muse',
        '/home/alice/.local/bin/grok',
        '/home/alice/.local/bin/hermes',
      ],
    });

    const result = await detectInstalledAgents({ deps });
    // Exact PATH-only / custom-home launchers must report false when binary lives only in ~/.local/bin:
    expect(result['codex-sdk']?.installed).toBe(false);
    expect(result['codex']?.installed).toBe(false);
    expect(result['opencode']?.installed).toBe(false);
    expect(result['deepseek-harness']?.installed).toBe(false);
    expect(result['pi']?.installed).toBe(false);

    // Providers whose real launch path checks ~/.local/bin / candidate dirs must report true:
    expect(result['opencode-sdk']?.installed).toBe(true);
    expect(result['claude-code-sdk']?.installed).toBe(true);
    expect(result['claude-code']?.installed).toBe(true);
    expect(result['cursor-headless']?.installed).toBe(true);
    expect(result[AGY_SDK_PROVIDER_ID]?.installed).toBe(true);
    expect(result['kimi-sdk']?.installed).toBe(true);
    expect(result['qwen']?.installed).toBe(true);
    expect(result['muse-code-sdk']?.installed).toBe(true);
    expect(result['grok-sdk']?.installed).toBe(true);
    expect(result[HERMES_AGENT_PROVIDER_ID]?.installed).toBe(true);
  });

  it('detects cursor-headless via standalone agent binary on Unix ~/.local/bin and Windows agent.exe', async () => {
    const unixDeps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      executables: ['/home/alice/.local/bin/agent'],
    });
    const unixResult = await detectInstalledAgents({ deps: unixDeps });
    expect(unixResult['cursor-headless']?.installed).toBe(true);

    const winDeps = createFakeDeps({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      homeDir: 'C:\\Users\\alice',
      executables: ['C:\\Users\\alice\\AppData\\Local\\cursor-agent\\agent.exe'],
    });
    const winResult = await detectInstalledAgents({ deps: winDeps });
    expect(winResult['cursor-headless']?.installed).toBe(true);
  });

  it('skips PATH-shadowed non-executable cursor-agent files consistently with runtime launch', async () => {
    const blockedOnlyDeps = createFakeDeps({
      env: { PATH: '/bad-bin:/usr/bin' },
      files: ['/bad-bin/cursor-agent'],
      executables: [],
    });
    const blockedOnly = await detectInstalledAgents({ deps: blockedOnlyDeps });
    expect(blockedOnly['cursor-headless']?.installed).toBe(false);

    const shadowedWithFallbackDeps = createFakeDeps({
      env: { PATH: '/bad-bin:/good-bin' },
      files: ['/bad-bin/cursor-agent'],
      executables: ['/good-bin/cursor-agent'],
    });
    const recovered = await detectInstalledAgents({ deps: shadowedWithFallbackDeps });
    expect(recovered['cursor-headless']?.installed).toBe(true);
  });

  it('skips Windows POSIX/unlaunchable cursor-agent shims in PATH and resolves valid downstream agent.cmd', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-cursor-avail-'));
    try {
      const badDir = path.join(tmpRoot, 'bad');
      const goodDir = path.join(tmpRoot, 'good');
      const verDir = path.join(goodDir, 'versions', '2026.11.22-e9042b2');
      await mkdir(badDir, { recursive: true });
      await mkdir(verDir, { recursive: true });

      // Bad dir: extensionless POSIX cursor-agent + unparseable cursor-agent.cmd
      await writeFile(path.join(badDir, 'cursor-agent'), '#!/bin/sh\n');
      await writeFile(path.join(badDir, 'cursor-agent.cmd'), '@echo off\r\necho broken\r\n');

      const execCheck = async (filePath: string) => {
        const diskPath = process.platform !== 'win32' && (filePath.startsWith('/') || /^\\[^\\]/.test(filePath))
          ? filePath.replace(/\\/g, '/')
          : filePath;
        try {
          const { statSync } = await import('node:fs');
          return statSync(diskPath).isFile();
        } catch {
          return false;
        }
      };

      // Only bad dir present -> must report NOT installed
      const badOnly = await detectInstalledAgents({
        forceRefresh: true,
        deps: {
          platform: 'win32',
          env: { PATH: badDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          homeDir: tmpRoot,
          imcodesHomeDir: path.join(tmpRoot, '.imcodes'),
          isExecutableFile: execCheck,
          isProviderConnected: () => false,
        },
      });
      expect(badOnly['cursor-headless']?.installed).toBe(false);

      // Good dir downstream has real Windows node.exe + index.js + valid agent.cmd wrapper
      await writeFile(path.join(verDir, 'node.exe'), 'node');
      await writeFile(path.join(verDir, 'index.js'), 'console.log("ok");\n');
      await writeFile(
        path.join(goodDir, 'agent.cmd'),
        '"%~dp0versions\\2026.11.22-e9042b2\\node.exe" --use-system-ca "%~dp0versions\\2026.11.22-e9042b2\\index.js" %*\r\n',
      );
      const withGood = await detectInstalledAgents({
        forceRefresh: true,
        deps: {
          platform: 'win32',
          env: { PATH: `${badDir};${goodDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          homeDir: tmpRoot,
          imcodesHomeDir: path.join(tmpRoot, '.imcodes'),
          isExecutableFile: execCheck,
          isProviderConnected: () => false,
        },
      });
      expect(withGood['cursor-headless']?.installed).toBe(true);

      // Standalone .ps1 under PATHEXT=.PS1;.EXE;.CMD + broken .cmd naming missing node.exe must BOTH be rejected
      const ps1Dir = path.join(tmpRoot, 'ps1-only');
      const missingNodeDir = path.join(tmpRoot, 'missing-node');
      const exeDir = path.join(tmpRoot, 'exe-good');
      await mkdir(ps1Dir, { recursive: true });
      await mkdir(missingNodeDir, { recursive: true });
      await mkdir(exeDir, { recursive: true });
      await writeFile(path.join(ps1Dir, 'cursor-agent.ps1'), 'Write-Output "ps1"\n');
      await writeFile(path.join(missingNodeDir, 'index.js'), 'console.log("x");\n');
      await writeFile(path.join(missingNodeDir, 'cursor-agent.cmd'), '"%~dp0missing\\node.exe" "%~dp0index.js" %*\r\n');

      const rejectedBadWrappers = await detectInstalledAgents({
        forceRefresh: true,
        deps: {
          platform: 'win32',
          env: { PATH: `${ps1Dir};${missingNodeDir}`, PATHEXT: '.PS1;.EXE;.CMD' },
          homeDir: path.join(tmpRoot, 'empty-home'),
          imcodesHomeDir: path.join(tmpRoot, '.imcodes'),
          isExecutableFile: execCheck,
          isProviderConnected: () => false,
        },
      });
      expect(rejectedBadWrappers['cursor-headless']?.installed).toBe(false);

      await writeFile(path.join(exeDir, 'agent.exe'), 'exe');
      const recoveredWithExe = await detectInstalledAgents({
        forceRefresh: true,
        deps: {
          platform: 'win32',
          env: { PATH: `${ps1Dir};${missingNodeDir};${exeDir}`, PATHEXT: '.PS1;.EXE;.CMD' },
          homeDir: path.join(tmpRoot, 'empty-home'),
          imcodesHomeDir: path.join(tmpRoot, '.imcodes'),
          isExecutableFile: execCheck,
          isProviderConnected: () => false,
        },
      });
      expect(recoveredWithExe['cursor-headless']?.installed).toBe(true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('finds bundled SDK runtimes without global CLIs on sparse daemon PATHs', async () => {
    const deps = createFakeDeps({
      nodeVersion: '24.16.0',
      env: { PATH: '/usr/bin' },
      executables: [
        '/opt/imcodes/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
        '/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk/dist/_bundled/qodercli',
        '/home/alice/.local/bin/agy',
        '/home/alice/.grok/bin/grok',
        '/home/alice/.hermes/hermes-agent/venv/bin/hermes',
      ],
      files: [
        '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime',
        '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/runtime.node',
      ],
      packages: {
        '@anthropic-ai/claude-agent-sdk': '/opt/imcodes/node_modules/@anthropic-ai/claude-agent-sdk',
        '@anthropic-ai/claude-agent-sdk-linux-x64': '/opt/imcodes/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64',
        '@qoder-ai/qoder-agent-sdk': '/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk',
        '@microsoft/copilot-sdk': '/opt/imcodes/node_modules/@microsoft/copilot-sdk',
        '@microsoft/copilot-sdk-linux-x64': '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linux-x64',
        '@opencode/sdk': '/opt/imcodes/node_modules/@opencode/sdk',
      },
    });

    const result = await detectInstalledAgents({ deps });
    expect(result['claude-code-sdk']?.installed).toBe(true);
    expect(result['claude-code']?.installed).toBe(false);
    expect(result[AGY_SDK_PROVIDER_ID]?.installed).toBe(true);
    expect(result['qoder-sdk']?.installed).toBe(true);
    expect(result['copilot-sdk']?.installed).toBe(true);
    expect(result['opencode-sdk']?.installed).toBe(true);
    expect(result['grok-sdk']?.installed).toBe(true);
    expect(result[HERMES_AGENT_PROVIDER_ID]?.installed).toBe(true);
  });

  it('respects custom binary env overrides and Windows PATHEXT/install locations', async () => {
    const winDeps = createFakeDeps({
      platform: 'win32',
      env: {
        PATH: 'C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Roaming\\npm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        IMCODES_DSH_BIN: 'C:\\custom\\dsh.cmd',
        IMCODES_PI_BIN: 'C:\\custom\\pi.exe',
      },
      homeDir: 'C:\\Users\\alice',
      imcodesHomeDir: 'C:\\Users\\alice\\.imcodes',
      executables: [
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd',
        'C:\\Users\\alice\\AppData\\Local\\cursor-agent\\agent.exe',
        'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe',
        'C:\\custom\\dsh.cmd',
        'C:\\custom\\pi.exe',
      ],
      files: [
        'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js',
      ],
    });

    const result = await detectInstalledAgents({ deps: winDeps });
    expect(result['codex-sdk']?.installed).toBe(true);
    expect(result['codex']?.installed).toBe(true);
    expect(result['cursor-headless']?.installed).toBe(true);
    expect(result[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(result[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(false);
    expect(result['deepseek-harness']?.installed).toBe(true);
    expect(result['pi']?.installed).toBe(true);
  });

  it('detects kimi-sdk in Kimi Code CLI v2 (~/.kimi-code/bin) and KIMI_CODE_HOME/KIMI_CLI_PATH', async () => {
    const v2Deps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      executables: ['/home/alice/.kimi-code/bin/kimi'],
    });
    expect((await detectInstalledAgents({ deps: v2Deps }))['kimi-sdk']?.installed).toBe(true);

    const customHomeDeps = createFakeDeps({
      env: { PATH: '/usr/bin', KIMI_CODE_HOME: '/opt/kimi-code-home' },
      homeDir: '/home/alice',
      executables: ['/opt/kimi-code-home/bin/kimi'],
    });
    expect((await detectInstalledAgents({ deps: customHomeDeps }))['kimi-sdk']?.installed).toBe(true);

    const overrideDeps = createFakeDeps({
      env: { PATH: '/usr/bin', KIMI_CLI_PATH: '/custom/bin/kimi-v2' },
      homeDir: '/home/alice',
      executables: ['/custom/bin/kimi-v2'],
    });
    expect((await detectInstalledAgents({ deps: overrideDeps }))['kimi-sdk']?.installed).toBe(true);
  });

  it('detects openclaw availability from connected provider or local gateway config', async () => {
    const configDeps = createFakeDeps({
      files: ['/home/alice/.openclaw/openclaw.json'],
    });
    expect((await detectInstalledAgents({ deps: configDeps }))['openclaw']?.installed).toBe(true);

    const connectedDeps = createFakeDeps({
      connectedProviders: ['openclaw'],
    });
    expect((await detectInstalledAgents({ deps: connectedDeps }))['openclaw']?.installed).toBe(true);
  });

  it('times out wedged probe checks cleanly without stalling the whole detection map', async () => {
    const hangingDeps: Partial<AgentAvailabilityProbeDeps> = {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      imcodesHomeDir: '/home/alice/.imcodes',
      isExecutableFile: () => new Promise<boolean>(() => {
        // intentionally never resolves
      }),
      fileExists: async () => false,
      resolvePackageRoot: () => null,
      isProviderConnected: () => false,
    };
    const result = await detectInstalledAgents({ deps: hangingDeps, timeoutMs: 25 });
    expect(result[AGY_SDK_PROVIDER_ID]?.installed).toBe(false);
    expect(result[AGY_SDK_PROVIDER_ID]?.reason).toBe('Probe timed out');
    expect(result['shell']?.installed).toBe(true);
  });

  it('caches default host probes and bypasses cache when forceRefresh is true', async () => {
    const first = await detectInstalledAgents({ now: 10_000 });
    const second = await detectInstalledAgents({ now: 20_000 });
    expect(second).toBe(first);

    const refreshed = await detectInstalledAgents({ forceRefresh: true, now: 20_000 });
    expect(refreshed).not.toBe(first);
    expect(refreshed['shell']?.installed).toBe(true);
  });

  it('detects bundled Windows claude.exe and aligns probeClaudeSdk with resolveClaudeCodePathForSdk while leaving non-SDK claude-code false', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-bundled-'));
    const nodeModulesDir = path.join(tempRoot, 'node_modules');
    const winPkgDir = path.join(nodeModulesDir, '@anthropic-ai', 'claude-agent-sdk-win32-x64');
    const mainPkgDir = path.join(nodeModulesDir, '@anthropic-ai', 'claude-agent-sdk');
    await mkdir(winPkgDir, { recursive: true });
    await mkdir(mainPkgDir, { recursive: true });
    await writeFile(path.join(winPkgDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk-win32-x64', version: '0.0.0' }));
    await writeFile(path.join(mainPkgDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.0' }));
    const fakeExe = path.join(winPkgDir, 'claude.exe');
    await writeFile(fakeExe, 'MZ');

    const origPlatform = process.platform;
    const origArch = process.arch;
    const origPath = process.env.PATH;
    const origAppData = process.env.APPDATA;
    const origNodePath = process.env.NODE_PATH;

    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.defineProperty(process, 'arch', { value: 'x64' });
    process.env.PATH = '';
    process.env.APPDATA = path.join(tempRoot, 'empty-appdata');
    process.env.NODE_PATH = nodeModulesDir;

    try {
      const detected = await detectInstalledAgents({
        deps: {
          platform: 'win32',
          arch: 'x64',
          env: { PATH: '', NODE_PATH: nodeModulesDir, APPDATA: process.env.APPDATA },
          homeDir: tempRoot,
          imcodesHomeDir: path.join(tempRoot, '.imcodes'),
          isProviderConnected: () => false,
        },
      });
      const resolvedForSdk = resolveClaudeCodePathForSdk('claude');
      const spawnResolved = resolveExecutableForSpawn(resolvedForSdk);

      expect(detected['claude-code-sdk']?.installed).toBe(true);
      expect(detected['claude-code-cli-sdk']?.installed).toBe(true);
      expect(detected['claude-code']?.installed).toBe(false);
      expect(resolvedForSdk).toBe(fakeExe);
      expect(spawnResolved).toEqual({ executable: fakeExe, prependArgs: [] });

      // Explicit custom paths and explicit npm .cmd shims remain preserved:
      const explicitExe = 'C:\\custom\\claude.exe';
      expect(resolveClaudeCodePathForSdk(explicitExe)).toBe(explicitExe);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      Object.defineProperty(process, 'arch', { value: origArch });
      process.env.PATH = origPath;
      if (origAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = origAppData;
      if (origNodePath === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = origNodePath;
    }
  });

  it('does not let a dummy package.json in NODE_PATH shadow real installed ESM SDKs such as @qoder-ai/qoder-agent-sdk', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-node-path-shadow-'));
    const shadowNodeModules = path.join(tempRoot, 'node_modules');
    const shadowQoderDir = path.join(shadowNodeModules, '@qoder-ai', 'qoder-agent-sdk');
    const shadowFakeDir = path.join(shadowNodeModules, '@fake', 'esm-only-sdk');
    await mkdir(shadowQoderDir, { recursive: true });
    await mkdir(shadowFakeDir, { recursive: true });
    await writeFile(
      path.join(shadowQoderDir, 'package.json'),
      JSON.stringify({ name: '@qoder-ai/qoder-agent-sdk', version: '0.0.0' }),
    );
    await writeFile(
      path.join(shadowFakeDir, 'package.json'),
      JSON.stringify({ name: '@fake/esm-only-sdk', version: '0.0.0' }),
    );

    const binDir = path.join(tempRoot, 'bin');
    await mkdir(binDir, { recursive: true });
    const qoderBin = path.join(binDir, process.platform === 'win32' ? 'qodercli.exe' : 'qodercli');
    await writeFile(qoderBin, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(qoderBin, 0o755);

    const origNodePath = process.env.NODE_PATH;
    process.env.NODE_PATH = shadowNodeModules;
    try {
      const resolvedRealRoot = resolveNodePackageRoot('@qoder-ai/qoder-agent-sdk');
      expect(resolvedRealRoot).toBeTruthy();
      expect(resolvedRealRoot).not.toBe(shadowQoderDir);
      expect(resolveNodePackageRoot('@fake/esm-only-sdk')).toBeNull();

      const detected = await detectInstalledAgents({
        deps: {
          env: {
            PATH: path.join(tempRoot, 'empty-bin'),
            NODE_PATH: shadowNodeModules,
            QODERCLI_PATH: qoderBin,
          },
          homeDir: tempRoot,
          imcodesHomeDir: path.join(tempRoot, '.imcodes'),
          isProviderConnected: () => false,
        },
      });
      expect(detected['qoder-sdk']?.installed).toBe(true);
    } finally {
      if (origNodePath === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = origNodePath;
    }
  });

  it('aligns copilot-sdk availability strictly with v2 runtimeArtifacts rules and explicit COPILOT_CLI_PATH', async () => {
    const sdkOnly = { '@microsoft/copilot-sdk': '/opt/imcodes/node_modules/@microsoft/copilot-sdk' };

    // 1. Missing wrapper (`runtime.node` alone) is NOT usable by v2 ensureRuntimeBundle -> false.
    const missingWrapper = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        packages: {
          ...sdkOnly,
          '@microsoft/copilot-sdk-linux-x64': '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linux-x64',
        },
        files: [
          '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/runtime.node',
        ],
      }),
    });
    expect(missingWrapper['copilot-sdk']?.installed).toBe(false);

    // 2. Legacy `@github/copilot-*` npm package alone (COPILOT_CLI_USE_NPM_PACKAGE = false) -> false.
    const legacyNpmOnly = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        packages: {
          ...sdkOnly,
          '@github/copilot-linux-x64': '/opt/imcodes/node_modules/@github/copilot-linux-x64',
        },
        files: [
          '/opt/imcodes/node_modules/@github/copilot-linux-x64/prebuilds/linux-x64/copilot-runtime',
          '/opt/imcodes/node_modules/@github/copilot-linux-x64/prebuilds/linux-x64/runtime.node',
        ],
      }),
    });
    expect(legacyNpmOnly['copilot-sdk']?.installed).toBe(false);

    // 3. Wrong Linux libc package (`linuxmusl-x64` when glibc, or `linux-x64` when musl) -> false.
    const wrongLibcGlibc = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        packages: {
          ...sdkOnly,
          '@microsoft/copilot-sdk-linuxmusl-x64': '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64',
        },
        files: [
          '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64/prebuilds/linuxmusl-x64/copilot-runtime',
          '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64/prebuilds/linuxmusl-x64/runtime.node',
        ],
      }),
    });
    expect(wrongLibcGlibc['copilot-sdk']?.installed).toBe(false);

    const matchingMusl = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: true,
        packages: {
          ...sdkOnly,
          '@microsoft/copilot-sdk-linuxmusl-x64': '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64',
        },
        files: [
          '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64/prebuilds/linuxmusl-x64/copilot-runtime',
          '/opt/imcodes/node_modules/@microsoft/copilot-sdk-linuxmusl-x64/prebuilds/linuxmusl-x64/runtime.node',
        ],
      }),
    });
    expect(matchingMusl['copilot-sdk']?.installed).toBe(true);

    // 4. Windows with legacy `copilot.cmd` on PATH (no `@microsoft/copilot-sdk-win32-x64`) -> false.
    const winLegacyPath = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'win32',
        arch: 'x64',
        env: { PATH: 'C:\\legacy-cli', PATHEXT: '.EXE;.CMD' },
        packages: sdkOnly,
        executables: ['C:\\legacy-cli\\copilot.cmd'],
      }),
    });
    expect(winLegacyPath['copilot-sdk']?.installed).toBe(false);

    // 5. Explicit absolute executable COPILOT_CLI_PATH (with @microsoft/copilot-sdk) -> true; relative -> false.
    const explicitV4Cli = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'win32',
        arch: 'x64',
        env: { PATH: '', COPILOT_CLI_PATH: 'C:\\v4\\copilot.exe' },
        packages: sdkOnly,
        executables: ['C:\\v4\\copilot.exe'],
      }),
    });
    expect(explicitV4Cli['copilot-sdk']?.installed).toBe(true);

    const relativeCli = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        env: { PATH: '', COPILOT_CLI_PATH: 'copilot' },
        packages: sdkOnly,
        executables: ['copilot'],
      }),
    });
    expect(relativeCli['copilot-sdk']?.installed).toBe(false);
  });

  it('discovers ~/.opencode/bin/opencode under sparse PATH when non-elevated and honors PATH priority', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes opencode home '));
    const homeOcDir = path.join(tempRoot, '.opencode', 'bin');
    await mkdir(homeOcDir, { recursive: true });
    const homeOcBin = path.join(homeOcDir, 'opencode');
    await writeFile(homeOcBin, '#!/bin/sh\necho ok\n', 'utf8');
    await chmod(homeOcBin, 0o755);

    const detected = await detectInstalledAgents({
      deps: {
        platform: 'linux',
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        env: { PATH: '/usr/bin' },
        isProviderConnected: () => false,
      },
    });
    expect(detected.opencode?.installed).toBe(true);

    // Windows home fallback denies elevated callers (isElevated: true) and allows confirmed non-elevated callers (isElevated: false)
    const winHome = 'C:\\Users\\alice';
    const winHomeBin = 'C:\\Users\\alice\\.opencode\\bin\\opencode.exe';
    const winElevated = await detectInstalledAgents({
      deps: {
        platform: 'win32',
        homeDir: winHome,
        imcodesHomeDir: 'C:\\Users\\alice\\.imcodes',
        env: { PATH: 'C:\\Windows\\System32' },
        isElevated: true,
        isExecutableFile: async (p) => p.toLowerCase() === winHomeBin.toLowerCase(),
        isProviderConnected: () => false,
      },
    });
    expect(winElevated.opencode?.installed).toBe(false);

    const winNonElevated = await detectInstalledAgents({
      deps: {
        platform: 'win32',
        homeDir: winHome,
        imcodesHomeDir: 'C:\\Users\\alice\\.imcodes',
        env: { PATH: 'C:\\Windows\\System32' },
        isElevated: false,
        isExecutableFile: async (p) => p.toLowerCase() === winHomeBin.toLowerCase(),
        isProviderConnected: () => false,
      },
    });
    expect(winNonElevated.opencode?.installed).toBe(true);
  });

  it('discovers ~/.codex/bin/codex on Unix/Windows and ~/.local/bin/claude + %LOCALAPPDATA%\\agy\\bin\\agy.exe on Windows under sparse PATH', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-codex-avail-'));
    const codexBinDir = path.join(tempRoot, '.codex', 'bin');
    await mkdir(codexBinDir, { recursive: true });
    const codexBin = path.join(codexBinDir, 'codex');
    await writeFile(codexBin, '#!/bin/sh\necho 0.172.0\n', 'utf8');
    await chmod(codexBin, 0o755);

    const unixDetected = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'linux',
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        env: { PATH: '/nonexistent-sparse-dir' },
        isElevated: false,
        isProviderConnected: () => false,
      },
    });
    expect(unixDetected['codex-sdk']?.installed).toBe(true);
    expect(unixDetected.codex?.installed).toBe(true);

    const winHome = 'C:\\Users\\alice';
    const winLocal = 'C:\\Users\\alice\\AppData\\Local';
    const winExes = new Set([
      'c:\\users\\alice\\.codex\\bin\\codex.exe',
      'c:\\users\\alice\\.local\\bin\\claude.exe',
      'c:\\users\\alice\\appdata\\local\\agy\\bin\\agy.exe',
    ]);
    const winDetected = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'win32',
        homeDir: winHome,
        imcodesHomeDir: 'C:\\Users\\alice\\.imcodes',
        env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: winLocal },
        isElevated: false,
        isExecutableFile: async (p) => winExes.has(p.toLowerCase()),
        isProviderConnected: () => false,
      },
    });
    expect(winDetected['codex-sdk']?.installed).toBe(true);
    expect(winDetected.codex?.installed).toBe(true);
    expect(winDetected['claude-code-sdk']?.installed).toBe(true);
    expect(winDetected[AGY_SDK_PROVIDER_ID]?.installed).toBe(true);

    // Elevation boundary: elevated callers must NOT fall back to user home ~/.codex/bin/codex[.exe]
    const winElevated = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'win32',
        homeDir: winHome,
        imcodesHomeDir: 'C:\\Users\\alice\\.imcodes',
        env: { PATH: 'C:\\Windows\\System32' },
        isElevated: true,
        isExecutableFile: async (p) => p.toLowerCase() === 'c:\\users\\alice\\.codex\\bin\\codex.exe',
        isProviderConnected: () => false,
      },
    });
    expect(winElevated['codex-sdk']?.installed).toBe(false);
    expect(winElevated.codex?.installed).toBe(false);

    const unixElevated = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'linux',
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        env: { PATH: '/nonexistent-sparse-dir' },
        isElevated: true,
        isProviderConnected: () => false,
      },
    });
    expect(unixElevated['codex-sdk']?.installed).toBe(false);
    expect(unixElevated.codex?.installed).toBe(false);
  });

  it('probes opencode-sdk accurately across Node >= 24 embedded SDK, Node < 24 mismatch, and external opencode CLI fallback', async () => {
    // 1) Node 22 with @opencode/sdk package present but NO external opencode CLI -> installed: false with actionable reason
    const node22NoCli = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        nodeVersion: '22.12.0',
        env: { PATH: '/usr/bin' },
        packages: { '@opencode/sdk': '/opt/imcodes/node_modules/@opencode/sdk' },
      }),
    });
    expect(node22NoCli['opencode-sdk']?.installed).toBe(false);
    expect(node22NoCli['opencode-sdk']?.reason).toContain('Node.js >= 24');

    // 2) Node 22 with external opencode CLI in ~/.opencode/bin/opencode -> opencode-sdk falls back cleanly to installed: true
    const node22WithCli = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        nodeVersion: '22.12.0',
        env: { PATH: '/usr/bin' },
        isElevated: false,
        executables: ['/home/alice/.opencode/bin/opencode'],
      }),
    });
    expect(node22WithCli['opencode-sdk']?.installed).toBe(true);
    expect(node22WithCli['opencode']?.installed).toBe(true);

    // 3) Bundled Node 24 binary without @opencode/sdk package, but with external opencode CLI on PATH -> installed: true
    const bundledNoPkgWithCli = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        nodeVersion: '24.16.0',
        env: { PATH: '/opt/bin' },
        packages: {},
        executables: ['/opt/bin/opencode'],
      }),
    });
    expect(bundledNoPkgWithCli['opencode-sdk']?.installed).toBe(true);
    expect(bundledNoPkgWithCli['opencode']?.installed).toBe(true);

    // 4) Node 24 without @opencode/sdk package AND without opencode CLI -> installed: false
    const missingBoth = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        nodeVersion: '24.16.0',
        env: { PATH: '/usr/bin' },
        packages: {},
      }),
    });
    expect(missingBoth['opencode-sdk']?.installed).toBe(false);

    // 5) Real FS parity on sparse service PATH omitting ~/.local/bin (Node 22): availability & runtime agree cleanly
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-opencode-parity-'));
    const tempRootResolved = path.resolve(tempRoot);
    const isExecutableInTempRoot = async (filePath: string): Promise<boolean> => {
      const resolved = path.resolve(filePath);
      if (resolved !== tempRootResolved && !resolved.startsWith(`${tempRootResolved}${path.sep}`)) {
        return false;
      }
      try {
        await access(resolved, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    };
    const localBinDir = path.join(tempRoot, '.local', 'bin');
    const pathDir = path.join(tempRoot, 'path-bin');
    await mkdir(localBinDir, { recursive: true });
    await mkdir(pathDir, { recursive: true });
    const localOpencode = path.join(localBinDir, 'opencode');
    await writeFile(localOpencode, '#!/bin/sh\necho "opencode v2.4.2"\n', 'utf8');
    await chmod(localOpencode, 0o755);

    const sparseAvail = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        nodeVersion: '22.12.0',
        env: { PATH: '/usr/bin' },
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isElevated: false,
        isExecutableFile: isExecutableInTempRoot,
        resolvePackageRoot: () => null,
        isProviderConnected: () => false,
      },
    });
    const runtimeLocal = resolveOpenCodeCliBinary({
      env: { PATH: '/usr/bin' },
      homeDir: tempRoot,
      isElevated: false,
      includeSystemFallback: false,
    });
    expect(runtimeLocal).toBe(localOpencode);
    expect(sparseAvail['opencode-sdk']?.installed).toBe(true);
    expect(sparseAvail['opencode']?.installed).toBe(false);

    // Elevation restriction parity: elevated non-root ignores ~/.local/bin on both availability and runtime
    const elevatedAvail = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        nodeVersion: '22.12.0',
        env: { PATH: '/usr/bin' },
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isElevated: true,
        isExecutableFile: isExecutableInTempRoot,
        resolvePackageRoot: () => null,
        isProviderConnected: () => false,
      },
    });
    const elevatedRuntime = resolveOpenCodeCliBinary({
      env: { PATH: '/usr/bin' },
      homeDir: tempRoot,
      isElevated: true,
      includeSystemFallback: false,
    });
    expect(elevatedRuntime).toBeNull();
    expect(elevatedAvail['opencode-sdk']?.installed).toBe(false);

    // 6) Invalid OPENCODE_BIN overrides valid PATH opencode and Node 24 embedded SDK: both availability & runtime reject it
    const pathOpencode = path.join(pathDir, 'opencode');
    await writeFile(pathOpencode, '#!/bin/sh\necho "opencode v2.4.2"\n', 'utf8');
    await chmod(pathOpencode, 0o755);
    const invalidExplicit = path.join(tempRoot, 'missing-opencode');
    const brokenBinAvail = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        nodeVersion: '24.16.0',
        env: { PATH: pathDir, OPENCODE_BIN: invalidExplicit },
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isElevated: false,
        isExecutableFile: isExecutableInTempRoot,
        isProviderConnected: () => false,
      },
    });
    expect(brokenBinAvail['opencode-sdk']?.installed).toBe(false);
    expect(brokenBinAvail['opencode-sdk']?.reason).toContain('OPENCODE_BIN');
    expect(resolveOpenCodeCliBinary({
      env: { PATH: pathDir, OPENCODE_BIN: invalidExplicit },
      homeDir: tempRoot,
      isElevated: false,
    })).toBeNull();
    await expect(resolveOpenCodeTransport({
      hookOverridden: false,
      env: { PATH: pathDir, OPENCODE_BIN: invalidExplicit },
      homeDir: tempRoot,
    })).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.CONFIG_ERROR });

    // 7) Precedence combinations:
    // a) Node 22 + IMCODES_OPENCODE_TRANSPORT=embedded + valid executable OPENCODE_BIN:
    //    runtime chooses embedded (explicit-embedded) and rejects Node 22 -> availability MUST report false.
    const explicitEmbeddedEnv = {
      PATH: pathDir,
      IMCODES_OPENCODE_TRANSPORT: 'embedded',
      OPENCODE_BIN: pathOpencode,
    };
    const explicitEmbeddedAvail = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        nodeVersion: '22.12.0',
        env: explicitEmbeddedEnv,
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isElevated: false,
        isExecutableFile: isExecutableInTempRoot,
        resolvePackageRoot: () => '/opt/imcodes/node_modules/@opencode/sdk',
        isProviderConnected: () => false,
      },
    });
    const explicitEmbeddedRuntime = await resolveOpenCodeTransport({
      hookOverridden: false,
      env: explicitEmbeddedEnv,
      homeDir: tempRoot,
      nodeVersion: '22.12.0',
      resolvePackageRoot: () => '/opt/imcodes/node_modules/@opencode/sdk',
    });
    expect(explicitEmbeddedRuntime).toEqual({ mode: 'embedded', reason: 'explicit-embedded' });
    expect(() => assertEmbeddedOpenCodeSdkNodeSupport('22.12.0')).toThrow();
    expect(explicitEmbeddedAvail['opencode-sdk']?.installed).toBe(false);
    expect(explicitEmbeddedAvail['opencode-sdk']?.reason).toContain('Node.js >= 24');

    // b) Node 24 with @opencode/sdk + IMCODES_OPENCODE_DB_PATH + invalid OPENCODE_BIN:
    //    runtime chooses embedded (database-path) without using OPENCODE_BIN -> availability MUST report true.
    const dbPathEmbeddedEnv = {
      PATH: '/usr/bin',
      IMCODES_OPENCODE_DB_PATH: path.join(tempRoot, 'opencode.db'),
      OPENCODE_BIN: invalidExplicit,
    };
    const dbPathAvail = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        nodeVersion: '24.16.0',
        env: dbPathEmbeddedEnv,
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isElevated: false,
        isExecutableFile: isExecutableInTempRoot,
        isProviderConnected: () => false,
      },
    });
    const dbPathRuntime = await resolveOpenCodeTransport({
      hookOverridden: false,
      env: dbPathEmbeddedEnv,
      homeDir: tempRoot,
      nodeVersion: '24.16.0',
    });
    expect(dbPathRuntime).toEqual({ mode: 'embedded', reason: 'database-path' });
    expect(dbPathAvail['opencode-sdk']?.installed).toBe(true);
  });

  it('treats lite-wb-only WorkBuddy as incompatible on macOS and Windows 5.13.1, falling back to standalone CLI when present', async () => {
    const macBin = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    const macFullDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-headless.js';
    const macStandalone = '/Users/alice/.local/bin/codebuddy';

    // 1. macOS full WorkBuddy: china installed=true, international installed=false (without standalone)
    const macFullDeps = createFakeDeps({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin' },
      executables: [macBin],
      files: [macFullDist],
    });
    const macFullRes = await detectInstalledAgents({ forceRefresh: true, deps: macFullDeps });
    expect(macFullRes[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(macFullRes[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]).toMatchObject({ installed: false, reason: 'codebuddy CLI not found' });

    // 2. macOS lite-wb-only WorkBuddy without standalone CLI -> explicit incompatible reason
    const macLiteOnlyDeps = createFakeDeps({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin' },
      executables: [macBin],
      files: [macLiteDist],
    });
    const macLiteOnlyRes = await detectInstalledAgents({ forceRefresh: true, deps: macLiteOnlyDeps });
    expect(macLiteOnlyRes[CODEBUDDY_PROVIDER_IDS.CHINA]).toMatchObject({
      installed: false,
      reason: 'WorkBuddy bundled CLI does not support ACP (lite-wb only); install standalone codebuddy CLI',
    });

    // 3. macOS lite-wb-only WorkBuddy WITH standalone ~/.local/bin/codebuddy -> both china & international installed=true
    const macLiteWithStandaloneDeps = createFakeDeps({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin' },
      executables: [macBin, macStandalone],
      files: [macLiteDist],
    });
    const macLiteWithStandaloneRes = await detectInstalledAgents({ forceRefresh: true, deps: macLiteWithStandaloneDeps });
    expect(macLiteWithStandaloneRes[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(macLiteWithStandaloneRes[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);

    // 4. Windows WorkBuddy 5.13.1 versioned lite-wb-only (`versions\5.13.1\...\cli\bin\codebuddy`) without standalone
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const win513Bin = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const win513Lite = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const winLiteOnlyDeps = createFakeDeps({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
      executables: [win513Bin],
      files: [win513Lite],
    });
    const winLiteOnlyRes = await detectInstalledAgents({ forceRefresh: true, deps: winLiteOnlyDeps });
    expect(winLiteOnlyRes[CODEBUDDY_PROVIDER_IDS.CHINA]).toMatchObject({
      installed: false,
      reason: 'WorkBuddy bundled CLI does not support ACP (lite-wb only); install standalone codebuddy CLI',
    });

    // 5. Windows WorkBuddy 5.13.1 versioned lite-wb-only WITH standalone ~/.local/bin/codebuddy.exe -> installed=true
    const winStandalone = 'C:\\Users\\alice\\.local\\bin\\codebuddy.exe';
    const winLiteWithStandaloneDeps = createFakeDeps({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
      executables: [win513Bin, winStandalone],
      files: [win513Lite],
    });
    const winLiteWithStandaloneRes = await detectInstalledAgents({ forceRefresh: true, deps: winLiteWithStandaloneDeps });
    expect(winLiteWithStandaloneRes[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(winLiteWithStandaloneRes[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);

    // 6. PATH containing ONLY WorkBuddy cli/bin MUST NOT mark CN or International installed on macOS or Windows
    const macPathDir = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin';
    const macPathOnlyRes = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: macPathDir },
        executables: [macBin],
        files: [macLiteDist],
      }),
    });
    expect(macPathOnlyRes[CODEBUDDY_PROVIDER_IDS.CHINA]).toMatchObject({
      installed: false,
      reason: 'WorkBuddy bundled CLI does not support ACP (lite-wb only); install standalone codebuddy CLI',
    });
    expect(macPathOnlyRes[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]).toMatchObject({
      installed: false,
      reason: 'codebuddy CLI not found',
    });

    // Full WorkBuddy in PATH must NOT mark International installed either
    const macIntlFullPathOnly = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: macPathDir },
        executables: [macBin],
        files: [macFullDist],
      }),
    });
    expect(macIntlFullPathOnly[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(macIntlFullPathOnly[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]).toMatchObject({
      installed: false,
      reason: 'codebuddy CLI not found',
    });

    // WorkBuddy FIRST in PATH + standalone SECOND -> both installed=true (macOS & Windows)
    const macBrewCli = '/opt/homebrew/bin/codebuddy';
    const macPathFallback = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: `${macPathDir}:/opt/homebrew/bin` },
        executables: [macBin, macBrewCli],
        files: [macLiteDist],
      }),
    });
    expect(macPathFallback[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(macPathFallback[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);

    // Symlink ~/.local/bin/codebuddy -> WorkBuddy without standalone -> installed=false for both CN and International
    const macSymlinkOnly = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: '/usr/bin' },
        executables: [macBin, macStandalone],
        files: [macLiteDist],
        symlinks: { [macStandalone]: macBin },
      }),
    });
    expect(macSymlinkOnly[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(false);
    expect(macSymlinkOnly[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(false);

    // Windows 5.13.1 extensionless cli\bin\codebuddy + FULL dist\codebuddy.js in PATH (no .exe/.cmd) -> installed=false
    const win513Dir = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin`;
    const win513Full = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js`;
    const winExtlessOnly = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: win513Dir, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
        executables: [win513Bin],
        files: [win513Full],
      }),
    });
    expect(winExtlessOnly[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(false);
    expect(winExtlessOnly[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(false);

    // Windows WorkBuddy FIRST in PATH + standalone .cmd SECOND -> both installed=true
    const winCmdCli = 'C:\\npm-tools\\codebuddy.cmd';
    const winPathFallback = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: `${win513Dir};C:\\npm-tools`, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
        executables: [win513Bin, winCmdCli],
        files: [win513Lite],
      }),
    });
    expect(winPathFallback[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(winPathFallback[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);

    // Windows PATHEXT omitting `.EXE` (`.CMD;.BAT`) STILL detects `~/.local/bin/codebuddy.exe` with lite-wb WorkBuddy
    const winUserExeCustomPathext = await detectInstalledAgents({
      forceRefresh: true,
      deps: createFakeDeps({
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.CMD;.BAT', LOCALAPPDATA: localAppData },
        executables: [win513Bin, winStandalone],
        files: [win513Lite],
      }),
    });
    expect(winUserExeCustomPathext[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(winUserExeCustomPathext[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);
  });

  it('aligns ~/.npm-global/bin and ~/.local/bin detection with actual launchers while honoring PATH and env overrides', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-npm-fallback-'));
    const pathBinDir = path.join(tempRoot, 'path-bin');
    const npmGlobalBinDir = path.join(tempRoot, '.npm-global', 'bin');
    const localBinDir = path.join(tempRoot, '.local', 'bin');
    await mkdir(pathBinDir, { recursive: true });
    await mkdir(npmGlobalBinDir, { recursive: true });
    await mkdir(localBinDir, { recursive: true });

    const makeExec = async (p: string) => {
      await writeFile(p, '#!/bin/sh\nexit 0\n');
      await chmod(p, 0o755);
    };

    const qwenFallback = path.join(npmGlobalBinDir, 'qwen');
    const piFallback = path.join(npmGlobalBinDir, 'pi');
    const dshFallback = path.join(npmGlobalBinDir, 'dsh');
    const claudeLocal = path.join(localBinDir, 'claude');
    await makeExec(qwenFallback);
    await makeExec(piFallback);
    await makeExec(dshFallback);
    await makeExec(claudeLocal);

    const sparseEnv = { PATH: pathBinDir, HOME: tempRoot };
    const detected = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'linux',
        arch: 'x64',
        env: sparseEnv,
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isProviderConnected: () => false,
      },
    });
    expect(detected['qwen']?.installed).toBe(true);
    expect(detected['pi']?.installed).toBe(true);
    expect(detected['deepseek-harness']?.installed).toBe(true);
    expect(detected['claude-code']?.installed).toBe(true);

    expect(resolveQwenBinary(sparseEnv, tempRoot, 'linux')).toBe(qwenFallback);
    expect(resolvePiBinary(sparseEnv, tempRoot, 'linux')).toBe(piFallback);
    expect(resolveDshBinary(sparseEnv, tempRoot, 'linux')).toBe(dshFallback);
    expect(resolveClaudeCodePathForPty('claude', { platform: 'linux', env: sparseEnv, homeDir: tempRoot })).toBe(claudeLocal);

    // Explicit env overrides win over fallback discovery
    expect(resolvePiBinary({ ...sparseEnv, [PI_BINARY_ENV]: '/custom/pi' }, tempRoot, 'linux')).toBe('/custom/pi');
    expect(resolveDshBinary({ ...sparseEnv, [DSH_BINARY_ENV]: '/custom/dsh' }, tempRoot, 'linux')).toBe('/custom/dsh');

    // Existing PATH binary retains priority (returns bare name for PATH resolution)
    await makeExec(path.join(pathBinDir, 'qwen'));
    await makeExec(path.join(pathBinDir, 'claude'));
    expect(resolveQwenBinary(sparseEnv, tempRoot, 'linux')).toBe('qwen');
    expect(resolveClaudeCodePathForPty('claude', { platform: 'linux', env: sparseEnv, homeDir: tempRoot })).toBe('claude');
  });

  it('propagates target arch and skip flags into installable capability metadata', async () => {
    const armResult = await detectInstalledAgents({
      deps: createFakeDeps({ platform: 'linux', arch: 'arm' }),
    });
    expect(armResult['codex-sdk']?.installable).toBe(false);
    expect(armResult['claude-code-sdk']?.installable).toBe(false);
    expect(armResult['opencode-sdk']?.installable).toBe(false);
    expect(armResult[AGY_SDK_PROVIDER_ID]?.installable).toBe(false);

    const skippedResult = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        env: { PATH: '/usr/bin', IMCODES_SKIP_CODEX: '1', IMCODES_SKIP_OPENCODE: 'true' },
      }),
    });
    expect(skippedResult['codex']?.installable).toBe(false);
    expect(skippedResult['codex-sdk']?.installable).toBe(false);
    expect(skippedResult['opencode']?.installable).toBe(false);
    expect(skippedResult['opencode-sdk']?.installable).toBe(false);
    expect(skippedResult['kimi-sdk']?.installable).toBe(true);
  });

  it('aligns Windows .npm-global detection and actual launchers for kimi-sdk, codebuddy-cn, and codebuddy-international while skipping extensionless scripts', async () => {
    const fakeHome = 'C:\\Users\\alice';
    const userNpmDir = 'C:\\Users\\alice\\.npm-global';
    const pathBinDir = 'C:\\Tools';
    const kimiExtensionless = `${userNpmDir}\\kimi`;
    const kimiCmd = `${userNpmDir}\\kimi.cmd`;
    const cbExtensionless = `${userNpmDir}\\codebuddy`;
    const cbCmd = `${userNpmDir}\\codebuddy.cmd`;
    const winEnv = {
      PATH: pathBinDir,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: fakeHome,
      HOME: fakeHome,
    };

    // 1) Availability probe on simulated win32
    const avail = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'win32',
        homeDir: fakeHome,
        env: winEnv,
        executables: [kimiExtensionless, kimiCmd, cbExtensionless, cbCmd],
      }),
    });
    expect(avail['kimi-sdk']?.installed).toBe(true);
    expect(avail[CODEBUDDY_PROVIDER_IDS.CHINA]?.installed).toBe(true);
    expect(avail[CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]?.installed).toBe(true);

    // 2) CodeBuddy China & International launcher resolution (ignores extensionless script, resolves .cmd in .npm-global)
    const fakeExecSet = new Set([kimiExtensionless, kimiCmd, cbExtensionless, cbCmd].map((s) => s.toLowerCase()));
    const cbDeps = {
      platform: 'win32' as const,
      env: winEnv,
      homeDir: fakeHome,
      isExecutableFile: (p: string) => fakeExecSet.has(p.toLowerCase()),
      fileExists: () => false,
      listSubdirs: () => [],
    };
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, cbDeps)).toBe(cbCmd);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, cbDeps)).toBe(cbCmd);

    // 3) Kimi launcher resolution on disk under mocked win32 (including real fs temp dir with .cmd + extensionless)
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-npm-fallback-'));
    const diskPathBin = path.join(tempRoot, 'path-bin');
    const diskNpmDir = path.join(tempRoot, '.npm-global');
    await mkdir(diskPathBin, { recursive: true });
    await mkdir(diskNpmDir, { recursive: true });
    await writeFile(path.join(diskNpmDir, 'kimi'), '#!/bin/sh\n');
    const diskKimiCmd = path.join(diskNpmDir, 'kimi.cmd');
    await writeFile(diskKimiCmd, '@echo off\r\n');
    await writeFile(path.join(diskNpmDir, 'codebuddy'), '#!/bin/sh\n');
    const diskCbCmd = path.join(diskNpmDir, 'codebuddy.cmd');
    await writeFile(diskCbCmd, '@echo off\r\n');

    const diskEnv = {
      PATH: diskPathBin,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: tempRoot,
      HOME: tempRoot,
    };
    const resolvedKimi = resolveKimiPathForSdk('kimi', diskEnv, 'win32');
    expect(resolvedKimi).toBe(diskKimiCmd);
    expect(resolveExecutableForSpawn(resolvedKimi, diskEnv, 'win32')).toEqual({
      executable: diskKimiCmd,
      prependArgs: [],
    });
    expect(resolveExecutableForSpawn(diskCbCmd, diskEnv, 'win32')).toEqual({
      executable: diskCbCmd,
      prependArgs: [],
    });

    // PATH retains priority when non-WorkBuddy executable is present in PATH
    const diskPathKimiExe = path.join(diskPathBin, 'kimi.exe');
    await writeFile(diskPathKimiExe, 'MZ');
    expect(resolveKimiPathForSdk('kimi', diskEnv, 'win32')).toBe(diskPathKimiExe);
  });

  it('treats extensionless Unix scripts under Windows .npm-global as uninstalled for kimi-sdk, pi, qwen, and deepseek-harness until launchable .cmd exists', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-extensionless-'));
    const diskPathBin = path.join(tempRoot, 'path-bin');
    const diskNpmDir = path.join(tempRoot, '.npm-global');
    await mkdir(diskPathBin, { recursive: true });
    await mkdir(diskNpmDir, { recursive: true });

    const binaries = ['kimi', 'pi', 'qwen', 'dsh'] as const;
    for (const bin of binaries) {
      const scriptPath = path.join(diskNpmDir, bin);
      await writeFile(scriptPath, '#!/bin/sh\nexit 0\n');
      await chmod(scriptPath, 0o755);
    }
    // Also place an unsupported PATHEXT extension (.ps1) to confirm PATHEXT filtering
    await writeFile(path.join(diskNpmDir, 'kimi.ps1'), 'Write-Output ok\r\n');

    const winEnv: NodeJS.ProcessEnv = {
      PATH: diskPathBin,
      PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
      USERPROFILE: tempRoot,
      HOME: tempRoot,
    };

    // 1) Extensionless Unix scripts only -> probe and launchers must reject them on Windows
    const probeBefore = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'win32',
        arch: 'x64',
        env: winEnv,
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isProviderConnected: () => false,
      },
    });
    expect(probeBefore['kimi-sdk']?.installed).toBe(false);
    expect(probeBefore['kimi-sdk']?.installable).toBe(true);
    expect(probeBefore['pi']?.installed).toBe(false);
    expect(probeBefore['pi']?.installable).toBe(true);
    expect(probeBefore['qwen']?.installed).toBe(false);
    expect(probeBefore['qwen']?.installable).toBe(true);
    expect(probeBefore['deepseek-harness']?.installed).toBe(false);
    expect(probeBefore['deepseek-harness']?.installable).toBe(true);

    expect(resolveKimiPathForSdk('kimi', winEnv, 'win32')).toBe('kimi');
    expect(resolvePiBinary(winEnv, tempRoot, 'win32')).toBe('pi');
    expect(resolveQwenBinary(winEnv, tempRoot, 'win32')).toBe('qwen');
    expect(resolveDshBinary(winEnv, tempRoot, 'win32')).toBe('dsh');

    // 2) Add .cmd wrappers alongside extensionless scripts -> probe detects installed and launchers resolve .cmd
    for (const bin of binaries) {
      await writeFile(path.join(diskNpmDir, `${bin}.cmd`), '@echo off\r\n');
    }

    const probeAfter = await detectInstalledAgents({
      forceRefresh: true,
      deps: {
        platform: 'win32',
        arch: 'x64',
        env: winEnv,
        homeDir: tempRoot,
        imcodesHomeDir: path.join(tempRoot, '.imcodes'),
        isProviderConnected: () => false,
      },
    });
    expect(probeAfter['kimi-sdk']?.installed).toBe(true);
    expect(probeAfter['pi']?.installed).toBe(true);
    expect(probeAfter['qwen']?.installed).toBe(true);
    expect(probeAfter['deepseek-harness']?.installed).toBe(true);

    const kimiCmd = path.join(diskNpmDir, 'kimi.cmd');
    const piCmd = path.join(diskNpmDir, 'pi.cmd');
    const qwenCmd = path.join(diskNpmDir, 'qwen.cmd');
    const dshCmd = path.join(diskNpmDir, 'dsh.cmd');
    expect(resolveKimiPathForSdk('kimi', winEnv, 'win32')).toBe(kimiCmd);
    expect(resolvePiBinary(winEnv, tempRoot, 'win32')).toBe(piCmd);
    expect(resolveQwenBinary(winEnv, tempRoot, 'win32')).toBe(qwenCmd);
    expect(resolveDshBinary(winEnv, tempRoot, 'win32')).toBe(dshCmd);
    expect(resolveExecutableForSpawn(kimiCmd, winEnv, 'win32')).toEqual({
      executable: kimiCmd,
      prependArgs: [],
    });
  });

  it('detects Windows standalone installs under sparse PATH and prevents Cursor from matching ~/.grok/bin/agent.exe', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-win-standalone-probe-'));
    try {
      const localAppData = path.join(tempRoot, 'AppData', 'Local');
      const codebuddyExe = path.join(localAppData, 'codebuddy', 'bin', 'codebuddy.exe');
      const hermesExe = path.join(localAppData, 'hermes', 'bin', 'hermes.exe');
      const qwenCmd = path.join(localAppData, 'qwen-code', 'bin', 'qwen.cmd');
      const qoderExe = path.join(tempRoot, '.qoder', 'bin', 'qodercli', 'qodercli.exe');
      const copilotExe = path.join(tempRoot, '.local', 'bin', 'copilot.exe');
      const grokAgentExe = path.join(tempRoot, '.grok', 'bin', 'agent.exe');

      for (const file of [codebuddyExe, hermesExe, qwenCmd, qoderExe, copilotExe, grokAgentExe]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, file.endsWith('.cmd') ? '@echo off\r\n' : 'MZfake');
      }

      const winEnv: NodeJS.ProcessEnv = {
        PATH: `${path.join(tempRoot, '.grok', 'bin')};C:\\Windows\\System32`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: tempRoot,
        HOME: tempRoot,
        LOCALAPPDATA: localAppData,
      };

      const detected = await detectInstalledAgents({
        forceRefresh: true,
        deps: {
          platform: 'win32',
          arch: 'x64',
          env: winEnv,
          homeDir: tempRoot,
          imcodesHomeDir: path.join(tempRoot, '.imcodes'),
          isProviderConnected: () => false,
        },
      });

      expect(detected['codebuddy-cn']?.installed).toBe(true);
      expect(detected['codebuddy-international']?.installed).toBe(true);
      expect(detected['hermes-acp']?.installed).toBe(true);
      expect(detected['qwen']?.installed).toBe(true);
      expect(detected['qoder-sdk']?.installed).toBe(true);
      expect(detected['copilot-sdk']?.installed).toBe(true);
      // `.grok\bin\agent.exe` belongs to Grok CLI, NOT Cursor CLI:
      expect(detected['cursor-headless']?.installed).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('does not treat worker-only @qoder-ai/qoder-agent-sdk as installed in default process mode until standalone qodercli exists', async () => {
    const workerOnlyDeps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      files: ['/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs'],
      packages: { '@qoder-ai/qoder-agent-sdk': '/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk' },
    });
    const workerOnlyResult = await detectInstalledAgents({ deps: workerOnlyDeps });
    expect(workerOnlyResult['qoder-sdk']?.installed).toBe(false);
    expect(workerOnlyResult['qoder-sdk']?.installable).toBe(true);

    const withStandaloneDeps = createFakeDeps({
      env: { PATH: '/usr/bin' },
      executables: ['/home/alice/.qoder/bin/qodercli/qodercli'],
      files: ['/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs'],
      packages: { '@qoder-ai/qoder-agent-sdk': '/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk' },
    });
    const withStandaloneResult = await detectInstalledAgents({ deps: withStandaloneDeps });
    expect(withStandaloneResult['qoder-sdk']?.installed).toBe(true);
  });

  it('detects trae-cli and doubao-cli standalone POSIX/Windows binaries, env overrides, and unsupported-arch PATH fallback', async () => {
    const posixDetected = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        env: { PATH: '/usr/bin', XDG_DATA_HOME: '/home/alice/.local/share' },
        executables: [
          '/home/alice/.local/bin/traecli',
          '/home/alice/.local/share/doubao_cli/app/current/doubao',
        ],
      }),
    });
    expect(posixDetected['trae-cli']).toMatchObject({ installed: true, installable: true });
    expect(posixDetected['doubao-cli']).toMatchObject({ installed: true, installable: true });

    const winLocal = 'C:\\Users\\alice\\AppData\\Local';
    const winDetected = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'win32',
        arch: 'x64',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: winLocal, USERPROFILE: 'C:\\Users\\alice' },
        executables: [
          'C:\\Users\\alice\\AppData\\Local\\Programs\\TraeCLI\\bin\\traecli.cmd',
          'C:\\Users\\alice\\AppData\\Local\\doubao_cli\\app\\current\\doubao.exe',
        ],
      }),
    });
    expect(winDetected['trae-cli']).toMatchObject({ installed: true, installable: true });
    expect(winDetected['doubao-cli']).toMatchObject({ installed: true, installable: true });

    // Unsupported install architecture (darwin/x64) marks installable: false yet still detects explicit DOUBAO_CLI_PATH
    const unsupportedArchDetected = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'darwin',
        arch: 'x64',
        env: { PATH: '/usr/bin', DOUBAO_CLI_PATH: '/opt/custom/doubao', TRAE_CLI_PATH: '/opt/custom/traecli' },
        executables: ['/opt/custom/doubao', '/opt/custom/traecli'],
      }),
    });
    expect(unsupportedArchDetected['doubao-cli']).toMatchObject({ installed: true, installable: false });
    expect(unsupportedArchDetected['trae-cli']).toMatchObject({ installed: true, installable: true });

    const missingDetected = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'arm64',
        env: { PATH: '/usr/bin' },
      }),
    });
    expect(missingDetected['trae-cli']).toMatchObject({ installed: false, installable: true });
    expect(missingDetected['doubao-cli']).toMatchObject({ installed: false, installable: false });
  });

  it('reports actionable missing-CLI status when daemon-runtime omits Claude/Copilot native subpackages and marks installed once standalone CLIs exist', async () => {
    const slimRuntimePackages = {
      '@anthropic-ai/claude-agent-sdk': '/opt/imcodes/node_modules/@anthropic-ai/claude-agent-sdk',
      '@microsoft/copilot-sdk': '/opt/imcodes/node_modules/@microsoft/copilot-sdk',
    };

    const missingClis = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        homeDir: '/home/alice',
        env: { PATH: '/usr/bin', HOME: '/home/alice' },
        packages: slimRuntimePackages,
      }),
    });
    expect(missingClis['claude-code-sdk']).toEqual({
      installed: false,
      installable: true,
      reason: 'Claude Code binary not found',
    });
    expect(missingClis['copilot-sdk']).toEqual({
      installed: false,
      installable: true,
      reason: 'Copilot CLI/runtime not found',
    });

    const withStandaloneClis = await detectInstalledAgents({
      deps: createFakeDeps({
        platform: 'linux',
        arch: 'x64',
        isMusl: false,
        homeDir: '/home/alice',
        env: { PATH: '/usr/bin', HOME: '/home/alice' },
        packages: slimRuntimePackages,
        executables: [
          '/home/alice/.local/bin/claude',
          '/home/alice/.local/bin/copilot',
        ],
      }),
    });
    expect(withStandaloneClis['claude-code-sdk']).toEqual({ installed: true, installable: true });
    expect(withStandaloneClis['copilot-sdk']).toEqual({ installed: true, installable: true });
  });
});
