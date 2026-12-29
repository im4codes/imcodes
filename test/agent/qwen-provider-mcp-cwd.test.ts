import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import { parseJsonc } from '../../src/daemon/jsonc-patch.js';

const childProcessMock = vi.hoisted(() => {
  const execCalls: Array<{ file: string; args: string[]; cwd?: string }> = [];
  const spawned: Array<{ file: string; args: string[]; cwd?: string }> = [];
  let userSettingsPath = '';

  const readServers = async (settingsPath: string): Promise<Record<string, { command?: string; args?: string[] }>> => {
    try {
      const raw = await readFile(settingsPath, 'utf8');
      const parsed = parseJsonc(raw) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
      return parsed.mcpServers ?? {};
    } catch {
      return {};
    }
  };

  const execFile = vi.fn((...callArgs: unknown[]) => {
    const file = callArgs[0] as string;
    const args = callArgs[1] as string[];
    const opts = (typeof callArgs[2] === 'object' && callArgs[2] !== null ? callArgs[2] : {}) as { cwd?: string };
    const cb = (typeof callArgs[2] === 'function' ? callArgs[2] : callArgs[3]) as
      | ((err: Error | null, stdout: string, stderr: string) => void)
      | undefined;
    execCalls.push({ file, args, cwd: opts.cwd });

    if (args.includes('--version')) {
      cb?.(null, '0.14.5\n', '');
      return {} as never;
    }
    if (args.join(' ') === 'mcp list') {
      void (async () => {
        const userServers = userSettingsPath ? await readServers(userSettingsPath) : {};
        const projServers = opts.cwd ? await readServers(join(opts.cwd, '.qwen', 'settings.json')) : {};
        const merged = { ...userServers, ...projServers };
        const servers = Object.entries(merged).map(([name, cfg]) => ({
          name,
          command: cfg.command,
          args: cfg.args ?? [],
        }));
        cb?.(null, JSON.stringify({ servers }), '');
      })();
      return {} as never;
    }
    if (args[0] === 'mcp' && args[1] === 'add') {
      void (async () => {
        const name = args[2]!;
        const command = args[3]!;
        const serverArgs = args.slice(4);
        const existingRaw = await readFile(userSettingsPath, 'utf8').catch(() => '{}');
        const parsed = parseJsonc(existingRaw) as { mcpServers?: Record<string, unknown> };
        const next = {
          ...parsed,
          mcpServers: {
            ...(parsed.mcpServers ?? {}),
            [name]: { command, args: serverArgs },
          },
        };
        await writeFile(userSettingsPath, JSON.stringify(next, null, 2), 'utf8');
        cb?.(null, '', '');
      })();
      return {} as never;
    }
    cb?.(null, '', '');
    return {} as never;
  });

  const spawn = vi.fn((file: string, args: string[], opts: { cwd?: string }) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
      killed: boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = vi.fn(() => {
      child.killed = true;
      child.emit('close', null, 'SIGTERM');
      return true;
    });
    spawned.push({ file, args, cwd: opts.cwd });
    queueMicrotask(() => {
      child.emit('spawn');
      child.emit('close', 0, null);
    });
    return child as never;
  });

  return {
    execCalls,
    spawned,
    execFile,
    spawn,
    setUserSettingsPath(p: string) {
      userSettingsPath = p;
    },
  };
});

vi.mock('node:child_process', () => ({
  execFile: childProcessMock.execFile,
  spawn: childProcessMock.spawn,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { QwenProvider } from '../../src/agent/providers/qwen.js';

describe('QwenProvider per-cwd MCP registration', () => {
  let rootDir = '';

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'imcodes-qwen-provider-cwd-'));
    childProcessMock.execCalls.length = 0;
    childProcessMock.spawned.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('resolves and caches MCP registration per session cwd without overwriting shadowed user entries', async () => {
    const fakeHome = join(rootDir, 'home');
    const daemonCwd = join(rootDir, 'daemon');
    const projectA = join(rootDir, 'project-a');
    const projectB = join(rootDir, 'project-b');
    await mkdir(join(fakeHome, '.qwen'), { recursive: true });
    await mkdir(join(fakeHome, '.imcodes'), { recursive: true });
    await mkdir(daemonCwd, { recursive: true });
    await mkdir(join(projectA, '.qwen'), { recursive: true });
    await mkdir(join(projectB, '.qwen'), { recursive: true });

    vi.stubEnv('VITEST', '');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('QWEN_HOME', '');
    vi.stubEnv('IMCODES_HOME', join(fakeHome, '.imcodes'));

    const userPath = join(fakeHome, '.qwen', 'settings.json');
    const projectAPath = join(projectA, '.qwen', 'settings.json');
    const projectBPath = join(projectB, '.qwen', 'settings.json');
    childProcessMock.setUserSettingsPath(userPath);

    // User has a custom `imcodes-memory` entry that must never be overwritten.
    await writeFile(userPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'user-custom-server', args: ['--keep'] },
      },
    }, null, 2), 'utf8');
    // Project A has a stale daemon `imcodes-memory` entry shadowing the user entry.
    await writeFile(projectAPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'imcodes', args: ['memory', 'mcp'] },
      },
    }, null, 2), 'utf8');
    // Project B inherits the user custom entry (no daemon override).
    await writeFile(projectBPath, JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');

    const prevCwd = process.cwd();
    process.chdir(daemonCwd);
    try {
      const provider = new QwenProvider();
      await provider.connect({});

      // Connect ran in daemonCwd and added the conflict name without touching user custom entry.
      const userAfterConnect = JSON.parse(await readFile(userPath, 'utf8'));
      expect(userAfterConnect.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
        command: 'user-custom-server',
        args: ['--keep'],
      });
      const conflictName = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
      expect(userAfterConnect.mcpServers[conflictName]).toBeDefined();

      const listCallsBeforeA = childProcessMock.execCalls.filter(
        (c) => c.args.join(' ') === 'mcp list' && c.cwd === projectA,
      ).length;
      await provider.createSession({ sessionKey: 'sess-a1', cwd: projectA });
      const listCallsAfterA1 = childProcessMock.execCalls.filter(
        (c) => c.args.join(' ') === 'mcp list' && c.cwd === projectA,
      ).length;
      await provider.createSession({ sessionKey: 'sess-a2', cwd: projectA });
      const listCallsAfterA2 = childProcessMock.execCalls.filter(
        (c) => c.args.join(' ') === 'mcp list' && c.cwd === projectA,
      ).length;

      // Project A upgraded in place on first session and cached on second session.
      expect(listCallsBeforeA).toBe(0);
      expect(listCallsAfterA1).toBe(2); // initial check + post-upgrade verify
      expect(listCallsAfterA2).toBe(2); // cache hit
      const projectAAfter = JSON.parse(await readFile(projectAPath, 'utf8'));
      expect(projectAAfter.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME].command).not.toBe('imcodes');
      // User custom entry remains untouched.
      const userAfterA = JSON.parse(await readFile(userPath, 'utf8'));
      expect(userAfterA.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
        command: 'user-custom-server',
        args: ['--keep'],
      });

      // Project B sees user custom + daemon conflict name.
      await provider.createSession({ sessionKey: 'sess-b1', cwd: projectB });

      await provider.send('sess-a1', 'hello a');
      const spawnA = childProcessMock.spawned[0]!;
      expect(spawnA.args[spawnA.args.indexOf('--allowed-mcp-server-names') + 1]).toBe(IMCODES_MEMORY_MCP_SERVER_NAME);

      await provider.send('sess-b1', 'hello b');
      const spawnB = childProcessMock.spawned[1]!;
      expect(spawnB.args[spawnB.args.indexOf('--allowed-mcp-server-names') + 1]).toBe(conflictName);

      await provider.disconnect();
    } finally {
      process.chdir(prevCwd);
    }
  });
});
