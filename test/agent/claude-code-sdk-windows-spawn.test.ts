import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawnCalls: [] as Array<{ command: string; args: string[]; options: Record<string, unknown> }>,
  execFileCalls: [] as Array<{ command: string; args: string[]; options: Record<string, unknown> }>,
  execFileOffMainCalls: [] as Array<{ command: string; args: string[]; options: Record<string, unknown> }>,
  accessImpl: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  lastSdkOptions: null as Record<string, unknown> | null,
}));

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    signalCode: string | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

vi.mock('../../src/util/linux-oom-score.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/linux-oom-score.js')>();
  return {
    ...actual,
    spawnWithLinuxOomProtection: (command: string, args: string[], options: Record<string, unknown>) => {
      mocks.spawnCalls.push({ command, args: [...args], options });
      return makeFakeChild();
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: (...args: unknown[]) => mocks.accessImpl(...args),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (
      command: string,
      args: string[],
      options: Record<string, unknown>,
      cb?: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      mocks.execFileCalls.push({ command, args: [...args], options });
      cb?.(null, '1.0.0\n', '');
      return makeFakeChild();
    },
  };
});

vi.mock('../../src/util/exec-helper.js', () => ({
  execFileOffMain: async (command: string, args: string[], options: Record<string, unknown>) => {
    mocks.execFileOffMainCalls.push({ command, args: [...args], options });
    return { stdout: 'gemini-2.5-pro\n', stderr: '' };
  },
}));

vi.mock('../../src/daemon/agy-mcp-config.js', () => ({
  ensureAgyMcpConfigHasImcodesEntry: vi.fn(async () => null),
  agyMcpEnsureOptionsFromConfig: vi.fn(() => ({})),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    mocks.lastSdkOptions = options;
    return {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'win-spawn-sess',
          model: 'claude-sonnet-4-6',
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'win-spawn-sess',
          is_error: false,
          result: 'ok',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
        };
      },
      interrupt: vi.fn(async () => undefined),
      close: vi.fn(),
    };
  },
}));

import { ClaudeCodeSdkProvider } from '../../src/agent/providers/claude-code-sdk.js';
import { AgySdkProvider } from '../../src/agent/providers/agy-sdk.js';
import { EXEC_HELPER_FORWARDED_OPTIONS } from '../../shared/exec-helper-protocol.js';

type SpawnReq = {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
};

const tempDirs: string[] = [];
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

function setMockPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

function makeTempDir(prefix = 'imcodes claude win '): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getSpawnFn(binaryPath: string): Promise<(req: SpawnReq) => unknown> {
  const provider = new ClaudeCodeSdkProvider();
  await provider.connect({ binaryPath });
  await provider.createSession({
    sessionKey: 'route-win-spawn',
    cwd: tmpdir(),
    resumeId: 'win-spawn-sess',
  });
  await provider.send('route-win-spawn', 'hello');
  const spawnFn = mocks.lastSdkOptions?.spawnClaudeCodeProcess;
  expect(typeof spawnFn).toBe('function');
  return spawnFn as (req: SpawnReq) => unknown;
}

beforeEach(() => {
  mocks.spawnCalls.length = 0;
  mocks.execFileCalls.length = 0;
  mocks.execFileOffMainCalls.length = 0;
  mocks.lastSdkOptions = null;
  mocks.accessImpl.mockReset();
  mocks.accessImpl.mockResolvedValue(undefined);
});

afterEach(() => {
  if (originalPlatformDescriptor) {
    Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ClaudeCodeSdkProvider and AgySdkProvider Windows .cmd/.bat spawn safety', () => {
  it('unwraps npm claude.cmd shim wrapping a native claude.exe (including spaces and JSON args) with shell: false', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes claude exe ');
    const exeDir = join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(exeDir, { recursive: true });
    const realExe = join(exeDir, 'claude.exe');
    writeFileSync(realExe, 'MZ');
    const cmdPath = join(dir, 'claude.cmd');
    writeFileSync(
      cmdPath,
      '@ECHO off\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
    );

    const spawnFn = await getSpawnFn(cmdPath);
    const ac = new AbortController();
    const args = ['--output-format', 'stream-json', '--mcp-config', '{"a":"x&y|z<1>%VAR%"}'];
    const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe', FOO: 'bar' };
    spawnFn({ command: cmdPath, args, cwd: dir, env, signal: ac.signal });

    expect(mocks.spawnCalls).toHaveLength(1);
    expect(mocks.spawnCalls[0]!.command).toBe(realExe);
    expect(mocks.spawnCalls[0]!.args).toEqual(args);
    expect(mocks.spawnCalls[0]!.options).toMatchObject({
      cwd: dir,
      env,
      signal: ac.signal,
      detached: false,
      shell: false,
      windowsHide: true,
    });
    expect(mocks.spawnCalls[0]!.options.windowsVerbatimArguments).toBeUndefined();
  });

  it('unwraps npm claude.cmd shim wrapping cli.js to node + cli.js with shell: false (no cmd.exe)', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes claude js ');
    const cliDir = join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
    mkdirSync(cliDir, { recursive: true });
    const cliJs = join(cliDir, 'cli.js');
    writeFileSync(cliJs, '// cli\n');
    const cmdPath = join(dir, 'claude.cmd');
    writeFileSync(
      cmdPath,
      [
        '@ECHO off',
        'SETLOCAL',
        'IF EXIST "%~dp0\\node.exe" (',
        '  SET "_prog=%~dp0\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
        '',
      ].join('\r\n'),
    );

    const spawnFn = await getSpawnFn(cmdPath);
    const args = ['--output-format', 'stream-json', '--system-prompt', 'a&b|c'];
    spawnFn({ command: cmdPath, args, cwd: dir, env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });

    expect(mocks.spawnCalls).toHaveLength(1);
    expect(mocks.spawnCalls[0]!.command).toBe(process.execPath);
    expect(mocks.spawnCalls[0]!.args).toEqual([cliJs, ...args]);
    expect(mocks.spawnCalls[0]!.options.shell).toBe(false);
    expect(mocks.spawnCalls[0]!.options.windowsVerbatimArguments).toBeUndefined();
  });

  it('routes unwrappable custom .cmd/.bat through ComSpec /d /s /c with windowsVerbatimArguments: true and escaped JSON metachars', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes custom cmd ');
    const customCmd = join(dir, 'custom-claude.cmd');
    writeFileSync(customCmd, '@ECHO off\r\nif "%1"=="x" goto alt\r\nmytool %1 %2\r\n');

    const spawnFn = await getSpawnFn(customCmd);
    const comspec = 'C:\\Windows\\System32\\cmd.exe';
    const args = ['--mcp-config', '{"k":"v&1|2<3>4%PCT%"}'];
    spawnFn({ command: customCmd, args, cwd: dir, env: { ComSpec: comspec } });

    expect(mocks.spawnCalls).toHaveLength(1);
    const call = mocks.spawnCalls[0]!;
    expect(call.command).toBe(comspec);
    expect(call.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(call.args[3]).toMatch(/^".*"$/);
    // Double-caret escaped metacharacters so cmd.exe never splits on & | < > %.
    expect(call.args[3]).toContain('^^^&');
    expect(call.args[3]).toContain('^^^|');
    expect(call.args[3]).toContain('^^^<');
    expect(call.args[3]).toContain('^^^>');
    expect(call.args[3]).toContain('^^^%');
    expect(call.options).toMatchObject({
      detached: false,
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  });

  it('passes node + cli.js and direct .exe through on Windows without double-prepend, and keeps POSIX unchanged', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes passthrough ');
    const fakeNode = join(dir, 'node.exe');
    const cliJs = join(dir, 'cli.js');
    const fakeExe = join(dir, 'claude.exe');
    writeFileSync(fakeNode, 'MZ');
    writeFileSync(cliJs, '// cli\n');
    writeFileSync(fakeExe, 'MZ');

    const spawnFn = await getSpawnFn(fakeExe);
    spawnFn({ command: fakeNode, args: [cliJs, '--version'], env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
    expect(mocks.spawnCalls[0]!.command).toBe(fakeNode);
    expect(mocks.spawnCalls[0]!.args).toEqual([cliJs, '--version']);
    expect(mocks.spawnCalls[0]!.options.windowsVerbatimArguments).toBeUndefined();

    mocks.spawnCalls.length = 0;
    spawnFn({ command: fakeExe, args: ['--print'], env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
    expect(mocks.spawnCalls[0]!.command).toBe(fakeExe);
    expect(mocks.spawnCalls[0]!.args).toEqual(['--print']);
    expect(mocks.spawnCalls[0]!.options.windowsVerbatimArguments).toBeUndefined();

    // POSIX behavior unchanged (detached: true, exact command/args, no windowsVerbatimArguments).
    setMockPlatform('linux');
    mocks.spawnCalls.length = 0;
    const posixSpawn = await getSpawnFn('/usr/local/bin/claude');
    posixSpawn({ command: '/usr/local/bin/claude', args: ['--output-format', 'stream-json'] });
    expect(mocks.spawnCalls[0]!.command).toBe('/usr/local/bin/claude');
    expect(mocks.spawnCalls[0]!.args).toEqual(['--output-format', 'stream-json']);
    expect(mocks.spawnCalls[0]!.options).toMatchObject({
      detached: true,
      shell: false,
      windowsHide: true,
    });
    expect(mocks.spawnCalls[0]!.options.windowsVerbatimArguments).toBeUndefined();
  });

  it('routes ClaudeCodeSdkProvider.connect() execFile fallback through prepareSpawnCommand for unwrappable .cmd on Windows', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes claude connect ');
    const customCmd = join(dir, 'custom-claude.cmd');
    writeFileSync(customCmd, '@ECHO off\r\nmytool %1\r\n');
    mocks.accessImpl.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));

    const prevComSpec = process.env.ComSpec;
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: customCmd });
    } finally {
      if (prevComSpec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = prevComSpec;
    }

    expect(mocks.execFileCalls).toHaveLength(1);
    expect(mocks.execFileCalls[0]!.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(mocks.execFileCalls[0]!.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(mocks.execFileCalls[0]!.options).toMatchObject({
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: true,
    });
  });

  it('routes AgySdkProvider connect(), listModels(), and ensureChild() through prepareSpawnCommand for unwrappable .cmd on Windows', async () => {
    setMockPlatform('win32');
    const dir = makeTempDir('imcodes agy cmd ');
    const customAgyCmd = join(dir, 'custom-agy.cmd');
    writeFileSync(customAgyCmd, '@ECHO off\r\nmyagy %1\r\n');
    const comspec = 'C:\\Windows\\System32\\cmd.exe';

    const provider = new AgySdkProvider();
    await provider.connect({ binaryPath: customAgyCmd, env: { ComSpec: comspec } });
    await provider.listModels(true);
    await provider.createSession({ sessionKey: 'agy-win-cmd', cwd: dir });
    await provider.send('agy-win-cmd', 'hello');

    const allowedExecHelperKeys = new Set<string>(EXEC_HELPER_FORWARDED_OPTIONS);
    expect(mocks.execFileOffMainCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of mocks.execFileOffMainCalls) {
      expect(call.command).toBe(comspec);
      expect(call.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(call.options.shell).not.toBe(true);
      expect('shell' in call.options).toBe(false);
      expect(call.options.windowsVerbatimArguments).toBe(true);
      for (const [k, v] of Object.entries(call.options)) {
        if (v !== undefined) expect(allowedExecHelperKeys.has(k), `option ${k} not forwardable by exec helper`).toBe(true);
      }
    }
    expect(mocks.spawnCalls).toHaveLength(1);
    expect(mocks.spawnCalls[0]!.command).toBe(comspec);
    expect(mocks.spawnCalls[0]!.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(mocks.spawnCalls[0]!.options).toMatchObject({
      shell: false,
      windowsVerbatimArguments: true,
      detached: false,
    });
  });

  it('keeps AgySdkProvider POSIX connect() and listModels() execFileOffMain options strictly inside EXEC_HELPER_FORWARDED_OPTIONS', async () => {
    setMockPlatform('linux');
    const provider = new AgySdkProvider();
    await provider.connect({ binaryPath: '/usr/local/bin/agy' });
    await provider.listModels(true);

    const allowedExecHelperKeys = new Set<string>(EXEC_HELPER_FORWARDED_OPTIONS);
    expect(mocks.execFileOffMainCalls).toHaveLength(2);
    expect(mocks.execFileOffMainCalls[0]!.command).toBe('/usr/local/bin/agy');
    expect(mocks.execFileOffMainCalls[0]!.args).toEqual(['--help']);
    expect(mocks.execFileOffMainCalls[1]!.command).toBe('/usr/local/bin/agy');
    expect(mocks.execFileOffMainCalls[1]!.args).toEqual(['models']);
    for (const call of mocks.execFileOffMainCalls) {
      expect('shell' in call.options).toBe(false);
      expect(call.options.windowsVerbatimArguments).toBeUndefined();
      for (const [k, v] of Object.entries(call.options)) {
        if (v !== undefined) expect(allowedExecHelperKeys.has(k), `option ${k} bypasses exec helper`).toBe(true);
      }
    }
  });
});
