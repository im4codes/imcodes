import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import { MEMORY_MCP_PROVIDER_STATUS_REASON } from '../../shared/memory-ws.js';
import {
  IMCODES_MEMORY_MCP_ARGS,
  IMCODES_MEMORY_MCP_COMMAND,
  IMCODES_MEMORY_MCP_LAUNCH_ARGS,
  IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
  IMCODES_MEMORY_MCP_POSIX_SHELL,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { ensureQwenMcpHasImcodesEntry } from '../../src/daemon/qwen-mcp-config.js';
import { parseJsonc } from '../../src/daemon/jsonc-patch.js';

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('ensureQwenMcpHasImcodesEntry', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'imcodes-qwen-mcp-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it('adds the daemon server once and never removes entries', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let present = false;
    const execFileImpl = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (args.join(' ') === 'mcp list') {
        return {
          stdout: JSON.stringify({
            servers: present
              ? [{ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND, args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS] }]
              : [{ name: 'user' }],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'mcp' && args[1] === 'add') {
        present = true;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected qwen args: ${args.join(' ')}`);
    });

    const first = await ensureQwenMcpHasImcodesEntry({ execFileImpl, noticeMarkerPath: join(dir, 'notice') });
    const second = await ensureQwenMcpHasImcodesEntry({ execFileImpl, noticeMarkerPath: join(dir, 'notice') });

    expect(first.changed).toBe(true);
    expect(first.degraded).toBe(false);
    expect(first.safeToAllow).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.degraded).toBe(false);
    expect(second.safeToAllow).toBe(true);
    expect(calls.some((call) => call.args.includes('remove'))).toBe(false);
    expect(calls.filter((call) => call.args[0] === 'mcp' && call.args[1] === 'add')).toHaveLength(1);
  });

  it('uses a daemon-specific conflict name instead of allowing a user-authored imcodes-memory entry', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const execFileImpl = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (args.join(' ') === 'mcp list') {
        return { stdout: JSON.stringify({ servers: [{ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'custom', args: [] }] }), stderr: '' };
      }
      if (args[0] === 'mcp' && args[1] === 'add') return { stdout: '', stderr: '' };
      throw new Error(`unexpected qwen args: ${args.join(' ')}`);
    });

    const result = await ensureQwenMcpHasImcodesEntry({ execFileImpl, noticeMarkerPath: join(dir, 'notice') });

    expect(result).toMatchObject({
      serverName: `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`,
      changed: true,
      degraded: false,
      safeToAllow: true,
    });
    expect(calls.some((call) => call.args.includes(IMCODES_MEMORY_MCP_SERVER_NAME) && !call.args.includes(`${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`))).toBe(false);
  });

  it('degrades without blocking when qwen mcp list fails', async () => {
    const result = await ensureQwenMcpHasImcodesEntry({
      noticeMarkerPath: join(dir, 'notice'),
      execFileImpl: vi.fn(async () => {
        throw new Error('qwen mcp list failed');
      }),
    });

    expect(result).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
  });

  it('parses text qwen mcp list output and preserves user-authored imcodes-memory entries', async () => {
    const execFileImpl = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') return { stdout: 'Name Command\nimcodes-memory custom', stderr: '' };
      if (args[0] === 'mcp' && args[1] === 'add') return { stdout: '', stderr: '' };
      throw new Error(`unexpected qwen args: ${args.join(' ')}`);
    });

    const result = await ensureQwenMcpHasImcodesEntry({
      noticeMarkerPath: join(dir, 'notice'),
      execFileImpl,
    });

    expect(result).toMatchObject({
      serverName: `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`,
      changed: true,
      degraded: false,
      safeToAllow: true,
    });
    expect(execFileImpl).toHaveBeenCalledTimes(2);
  });

  it('parses text qwen mcp list output for the daemon entry', async () => {
    const execFileImpl = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') return { stdout: 'Name Command\nimcodes-memory imcodes memory mcp', stderr: '' };
      throw new Error(`unexpected qwen args: ${args.join(' ')}`);
    });

    const result = await ensureQwenMcpHasImcodesEntry({
      noticeMarkerPath: join(dir, 'notice'),
      execFileImpl,
      resolveLaunch: () => ({ command: IMCODES_MEMORY_MCP_COMMAND, args: [...IMCODES_MEMORY_MCP_ARGS] }),
    });

    expect(result).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: false,
      safeToAllow: true,
    });
    expect(execFileImpl).toHaveBeenCalledTimes(1);
  });

  it('parses connected qwen mcp list output with ANSI status markers', async () => {
    const execFileImpl = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return {
          stdout: 'Configured MCP servers:\n\u001b[32m✓\u001b[0m imcodes-memory: imcodes memory mcp (stdio) - Connected\n',
          stderr: '',
        };
      }
      throw new Error(`unexpected qwen args: ${args.join(' ')}`);
    });

    const result = await ensureQwenMcpHasImcodesEntry({
      noticeMarkerPath: join(dir, 'notice'),
      execFileImpl,
      resolveLaunch: () => ({ command: IMCODES_MEMORY_MCP_COMMAND, args: [...IMCODES_MEMORY_MCP_ARGS] }),
    });

    expect(result).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: false,
      safeToAllow: true,
    });
    expect(execFileImpl).toHaveBeenCalledTimes(1);
  });

  it('upgrades stale v1 release and bare Windows imcodes entries in place and stays idempotent on both primary and fallback names', async () => {
    const v2Launch = {
      command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\node.exe',
      args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\package\\dist\\src\\index.js', 'memory', 'mcp'],
    };

    // 1. Primary name: v1 -> v2, then idempotent second run
    const primaryServers = [
      {
        name: IMCODES_MEMORY_MCP_SERVER_NAME,
        command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\node.exe',
        args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\package\\dist\\src\\index.js', 'memory', 'mcp'],
      },
    ];
    const primaryCalls: string[][] = [];
    const primaryExec = vi.fn(async (_file: string, args: string[]) => {
      primaryCalls.push(args);
      if (args.join(' ') === 'mcp list') {
        return { stdout: JSON.stringify({ servers: primaryServers }), stderr: '' };
      }
      if (args[0] === 'mcp' && args[1] === 'add') {
        primaryServers[0] = { name: args[2]!, command: args[3]!, args: args.slice(4) };
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const up1 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: primaryExec,
      noticeMarkerPath: join(dir, 'notice-p'),
      resolveLaunch: () => v2Launch,
    });
    expect(up1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(primaryServers[0]).toEqual({ name: IMCODES_MEMORY_MCP_SERVER_NAME, ...v2Launch });
    expect(primaryCalls.filter((a) => a[0] === 'mcp' && a[1] === 'add')).toHaveLength(1);
    expect(primaryCalls.some((a) => a.includes('remove'))).toBe(false);

    const up2 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: primaryExec,
      noticeMarkerPath: join(dir, 'notice-p'),
      resolveLaunch: () => v2Launch,
    });
    expect(up2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });

    // 2. Fallback name: bare `imcodes` -> Windows spaced node.exe path while preserving user entry
    const conflictName = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
    const fallbackServers = [
      { name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'user-custom', args: ['--flag'] },
      { name: conflictName, command: 'imcodes', args: ['memory', 'mcp'] },
    ];
    const fallbackExec = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return { stdout: JSON.stringify({ servers: fallbackServers }), stderr: '' };
      }
      if (args[0] === 'mcp' && args[1] === 'add') {
        fallbackServers[1] = { name: args[2]!, command: args[3]!, args: args.slice(4) };
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const fb1 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: fallbackExec,
      noticeMarkerPath: join(dir, 'notice-f'),
      resolveLaunch: () => v2Launch,
    });
    expect(fb1).toMatchObject({ serverName: conflictName, changed: true, degraded: false, safeToAllow: true });
    expect(fallbackServers[0]).toEqual({ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'user-custom', args: ['--flag'] });
    expect(fallbackServers[1]).toEqual({ name: conflictName, ...v2Launch });

    // 3. Degrades explicitly when post-upgrade mcp list still reports stale launch
    const stuckExec = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return { stdout: JSON.stringify({ servers: [{ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'imcodes', args: ['memory', 'mcp'] }] }), stderr: '' };
      }
      if (args[0] === 'mcp' && args[1] === 'add') {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const degraded = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: stuckExec,
      noticeMarkerPath: join(dir, 'notice-s'),
      resolveLaunch: () => v2Launch,
    });
    expect(degraded).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
  });

  it('handles unquoted Qwen 0.14.5 text list with Windows Program Files spaces and POSIX wrapper without duplicating', async () => {
    const winV1 = 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\node.exe C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\package\\dist\\src\\index.js memory mcp';
    const winV2Launch = {
      command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\node.exe',
      args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\package\\dist\\src\\index.js', 'memory', 'mcp'],
    };
    let listedLine = `Configured MCP servers:\n\u001b[32m✓\u001b[0m imcodes-memory: ${winV1} (stdio) - Connected\n`;
    const calls: string[][] = [];
    const execText = vi.fn(async (_file: string, args: string[]) => {
      calls.push(args);
      if (args.join(' ') === 'mcp list') return { stdout: listedLine, stderr: '' };
      if (args[0] === 'mcp' && args[1] === 'add') {
        listedLine = `Configured MCP servers:\n\u001b[32m✓\u001b[0m ${args[2]}: ${args.slice(3).join(' ')} (stdio) - Connected\n`;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const r1 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: execText,
      noticeMarkerPath: join(dir, 'notice-txt-1'),
      resolveLaunch: () => winV2Launch,
    });
    const r2 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: execText,
      noticeMarkerPath: join(dir, 'notice-txt-1'),
      resolveLaunch: () => winV2Launch,
    });
    expect(r1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(r2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(calls.filter((a) => a[0] === 'mcp' && a[1] === 'add')).toHaveLength(1);
    expect(calls[1]?.[2]).toBe(IMCODES_MEMORY_MCP_SERVER_NAME);

    // POSIX unquoted wrapper text (legacy `sh -c` upgrades in place to `/bin/sh -c` with zero conflicts)
    const posixV1 = 'sh -c IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@" /Applications/IM.codes.app/Contents/Resources/daemon-runtime/releases/v1/node /Applications/IM.codes.app/Contents/Resources/daemon-runtime/releases/v1/package/dist/src/index.js memory mcp';
    const posixV2Launch = {
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: [
        '-c',
        'IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@"',
        '/Applications/IM.codes.app/Contents/Resources/daemon-runtime/releases/v2/node',
        '/Applications/IM.codes.app/Contents/Resources/daemon-runtime/releases/v2/package/dist/src/index.js',
        'memory',
        'mcp',
      ],
    };
    const posixCalls: string[][] = [];
    let posixLine = `imcodes-memory: ${posixV1} (stdio) - Connected`;
    const posixExec = vi.fn(async (_file: string, args: string[]) => {
      posixCalls.push(args);
      if (args.join(' ') === 'mcp list') return { stdout: posixLine, stderr: '' };
      if (args[0] === 'mcp' && args[1] === 'add') {
        posixLine = `${args[2]}: ${args.slice(3).join(' ')} (stdio) - Connected`;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const p1 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: posixExec,
      noticeMarkerPath: join(dir, 'notice-txt-2'),
      resolveLaunch: () => posixV2Launch,
    });
    const p2 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: posixExec,
      noticeMarkerPath: join(dir, 'notice-txt-2'),
      resolveLaunch: () => posixV2Launch,
    });
    expect(p1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(p2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(posixCalls.filter((a) => a[0] === 'mcp' && a[1] === 'add')).toHaveLength(1);
    expect(posixLine).toContain(`${IMCODES_MEMORY_MCP_POSIX_SHELL} -c `);

    // Bare `imcodes memory mcp` fallback inside `/bin/sh -c` text output must also be recognized without conflicts
    const barePosixV1 = 'sh -c IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@" imcodes memory mcp';
    const barePosixV2Launch = {
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', 'IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@"', 'imcodes', 'memory', 'mcp'],
    };
    const bareCalls: string[][] = [];
    let bareLine = `imcodes-memory: ${barePosixV1} (stdio) - Connected`;
    const bareExec = vi.fn(async (_file: string, args: string[]) => {
      bareCalls.push(args);
      if (args.join(' ') === 'mcp list') return { stdout: bareLine, stderr: '' };
      if (args[0] === 'mcp' && args[1] === 'add') {
        bareLine = `${args[2]}: ${args.slice(3).join(' ')} (stdio) - Connected`;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const b1 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: bareExec,
      noticeMarkerPath: join(dir, 'notice-txt-bare'),
      resolveLaunch: () => barePosixV2Launch,
    });
    const b2 = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: bareExec,
      noticeMarkerPath: join(dir, 'notice-txt-bare'),
      resolveLaunch: () => barePosixV2Launch,
    });
    expect(b1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(b2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(bareCalls.filter((a) => a[0] === 'mcp' && a[1] === 'add')).toHaveLength(1);
    expect(bareLine).toContain(`${IMCODES_MEMORY_MCP_POSIX_SHELL} -c `);
  });

  it('merges launch fields in structured Qwen settings.json without losing user fields, and degrades CLI overwrite when extra fields exist without a settings file', async () => {
    const v2Launch = {
      command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\node.exe',
      args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\package\\dist\\src\\index.js', 'memory', 'mcp'],
    };
    const settingsPath = join(dir, 'settings.json');
    await writeFile(settingsPath, JSON.stringify({
      theme: 'dark',
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'imcodes',
          args: ['memory', 'mcp'],
          env: { CUSTOM_ENV: 'keep-me' },
          timeout: 45_000,
          includeTools: ['search_memory'],
          excludeTools: ['delete_memory'],
          customFlag: true,
        },
      },
    }), 'utf8');

    const cliMock = vi.fn(async () => {
      throw new Error('CLI must not overwrite structured settings entry');
    });
    const res1 = await ensureQwenMcpHasImcodesEntry({
      settingsPath,
      execFileImpl: cliMock,
      noticeMarkerPath: join(dir, 'notice-s1'),
      resolveLaunch: () => v2Launch,
    });
    const res2 = await ensureQwenMcpHasImcodesEntry({
      settingsPath,
      execFileImpl: cliMock,
      noticeMarkerPath: join(dir, 'notice-s1'),
      resolveLaunch: () => v2Launch,
    });
    const updated = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(cliMock).not.toHaveBeenCalled();
    expect(res1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(res2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(updated.theme).toBe('dark');
    expect(updated.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
      command: v2Launch.command,
      args: v2Launch.args,
      env: { CUSTOM_ENV: 'keep-me' },
      timeout: 45_000,
      includeTools: ['search_memory'],
      excludeTools: ['delete_memory'],
      customFlag: true,
    });

    // Without a writable settings file, CLI JSON entry with extra fields must degrade rather than overwrite.
    const extraExec = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return {
          stdout: JSON.stringify({
            servers: [{
              name: IMCODES_MEMORY_MCP_SERVER_NAME,
              command: 'imcodes',
              args: ['memory', 'mcp'],
              env: { SECRET: 'keep' },
              timeout: 30_000,
            }],
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected destructive CLI call: ${args.join(' ')}`);
    });
    const extraRes = await ensureQwenMcpHasImcodesEntry({
      execFileImpl: extraExec,
      noticeMarkerPath: join(dir, 'notice-s2'),
      resolveLaunch: () => v2Launch,
    });
    expect(extraRes).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
  });

  it('upgrades JSONC settings in place while preserving line comments, block comments, trailing commas, and env fields', async () => {
    const v2Launch = {
      command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\node.exe',
      args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v2\\package\\dist\\src\\index.js', 'memory', 'mcp'],
    };
    const settingsPath = join(dir, 'settings.json');
    const jsonc = [
      '{',
      '  // top-level user comment',
      '  "theme": "dark",',
      '  "mcpServers": {',
      '    /* keep block comment */',
      `    "${IMCODES_MEMORY_MCP_SERVER_NAME}": {`,
      '      "command": "imcodes", // inline command comment',
      '      "args": ["memory", "mcp"], /* inline args comment */',
      '      "env": { "CUSTOM_ENV": "keep-me", "URL": "https://example.com//not-a-comment", },',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    await writeFile(settingsPath, jsonc, 'utf8');

    const cliMock = vi.fn(async () => {
      throw new Error('CLI must not run for JSONC structured upgrade');
    });
    const res1 = await ensureQwenMcpHasImcodesEntry({
      settingsPath,
      execFileImpl: cliMock,
      noticeMarkerPath: join(dir, 'notice-jsonc'),
      resolveLaunch: () => v2Launch,
    });
    const afterFirst = await readFile(settingsPath, 'utf8');
    const res2 = await ensureQwenMcpHasImcodesEntry({
      settingsPath,
      execFileImpl: cliMock,
      noticeMarkerPath: join(dir, 'notice-jsonc'),
      resolveLaunch: () => v2Launch,
    });

    expect(cliMock).not.toHaveBeenCalled();
    expect(res1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(res2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(afterFirst).toContain('// top-level user comment');
    expect(afterFirst).toContain('/* keep block comment */');
    expect(afterFirst).toContain('// inline command comment');
    expect(afterFirst).toContain('/* inline args comment */');
    expect(afterFirst).toContain('https://example.com//not-a-comment');
    const parsed = parseJsonc(afterFirst) as {
      theme: string;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed.theme).toBe('dark');
    expect(parsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
      command: v2Launch.command,
      args: v2Launch.args,
      env: { CUSTOM_ENV: 'keep-me', URL: 'https://example.com//not-a-comment' },
    });
  });

  it('degrades without mutating corrupt JSONC settings', async () => {
    const settingsPath = join(dir, 'corrupt-settings.json');
    const corrupt = '{ // broken comment\n  "mcpServers": { /* unterminated\n';
    await writeFile(settingsPath, corrupt, 'utf8');

    const res = await ensureQwenMcpHasImcodesEntry({
      settingsPath,
      noticeMarkerPath: join(dir, 'notice-corrupt'),
      execFileImpl: vi.fn(async () => {
        throw new Error('CLI must not run on corrupt settings');
      }),
    });

    expect(res).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
    expect(await readFile(settingsPath, 'utf8')).toBe(corrupt);
  });

  it('respects project-scope custom override over user-scope daemon entry and degrades when both names are occupied', async () => {
    const v2Launch = {
      command: '/opt/imcodes/daemon-runtime/releases/v2/node',
      args: ['/opt/imcodes/daemon-runtime/releases/v2/package/dist/src/index.js', 'memory', 'mcp'],
    };
    const conflictName = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
    const userSettingsPath = join(dir, 'user-settings.json');
    const projectSettingsPath = join(dir, 'project-settings.json');
    const userRaw = JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'imcodes',
          args: ['memory', 'mcp'],
          env: { USER_ONLY: 'keep' },
        },
      },
    }, null, 2);
    await writeFile(userSettingsPath, userRaw, 'utf8');
    await writeFile(projectSettingsPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'custom-project-server',
          args: ['--project'],
        },
      },
    }), 'utf8');

    const cliMock = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'mcp' && args[1] === 'add') return { stdout: '', stderr: '' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const shadowed = await ensureQwenMcpHasImcodesEntry({
      settingsPath: userSettingsPath,
      projectSettingsPath,
      execFileImpl: cliMock,
      noticeMarkerPath: join(dir, 'notice-proj-1'),
      resolveLaunch: () => v2Launch,
    });

    expect(shadowed).toMatchObject({
      serverName: conflictName,
      changed: true,
      degraded: false,
      safeToAllow: true,
    });
    expect(cliMock).toHaveBeenCalledTimes(1);
    expect(cliMock.mock.calls[0]?.[1]).toEqual(['mcp', 'add', conflictName, v2Launch.command, ...v2Launch.args]);
    expect(await readFile(userSettingsPath, 'utf8')).toBe(userRaw);

    // When both primary and conflict names are occupied by non-daemon entries, fail closed.
    await writeFile(projectSettingsPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'custom-primary', args: [] },
        [conflictName]: { command: 'custom-conflict', args: [] },
      },
    }), 'utf8');
    const cliFailClosed = vi.fn(async () => {
      throw new Error('CLI must not add when both names are occupied');
    });
    const bothOccupied = await ensureQwenMcpHasImcodesEntry({
      settingsPath: userSettingsPath,
      projectSettingsPath,
      execFileImpl: cliFailClosed,
      noticeMarkerPath: join(dir, 'notice-proj-2'),
      resolveLaunch: () => v2Launch,
    });
    expect(cliFailClosed).not.toHaveBeenCalled();
    expect(bothOccupied).toMatchObject({
      serverName: conflictName,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
    expect(await readFile(userSettingsPath, 'utf8')).toBe(userRaw);
  });

  it.skipIf(process.platform === 'win32')('preserves 0o600 permissions on settings and backup under umask 0o022', async () => {
    const v2Launch = {
      command: '/opt/imcodes/daemon-runtime/releases/v2/node',
      args: ['/opt/imcodes/daemon-runtime/releases/v2/package/dist/src/index.js', 'memory', 'mcp'],
    };
    const settingsPath = join(dir, 'private-settings.json');
    await writeFile(settingsPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'imcodes',
          args: ['memory', 'mcp'],
          env: { SECRET_TOKEN: 'keep-private' },
        },
      },
    }, null, 2), 'utf8');
    await chmod(settingsPath, 0o600);

    const prevUmask = process.umask(0o022);
    try {
      const res = await ensureQwenMcpHasImcodesEntry({
        settingsPath,
        noticeMarkerPath: join(dir, 'notice-perm'),
        resolveLaunch: () => v2Launch,
        execFileImpl: vi.fn(async () => {
          throw new Error('CLI must not run');
        }),
      });
      expect(res).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
      const backups = (await readdir(dir)).filter((name) => name.startsWith('private-settings.json.imcodes-backup-'));
      expect(backups).toHaveLength(1);
      expect((await stat(join(dir, backups[0]!))).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(prevUmask);
    }
  });

  it('upgrades winning project-scope entry on production path without injecting settingsPath/projectSettingsPath and preserves shadowed user entries', async () => {
    const v2Launch = {
      command: '/opt/imcodes/daemon-runtime/releases/v2/node',
      args: ['/opt/imcodes/daemon-runtime/releases/v2/package/dist/src/index.js', 'memory', 'mcp'],
    };
    const fakeHome = join(dir, 'home');
    const projectA = join(dir, 'project-a');
    const projectB = join(dir, 'project-b');
    const projectC = join(dir, 'project-c');
    await mkdir(join(fakeHome, '.qwen'), { recursive: true });
    await mkdir(join(projectA, '.qwen'), { recursive: true });
    await mkdir(join(projectB, '.qwen'), { recursive: true });
    await mkdir(projectC, { recursive: true });
    await mkdir(join(fakeHome, '.imcodes'), { recursive: true });

    vi.stubEnv('VITEST', '');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('QWEN_HOME', '');
    vi.stubEnv('IMCODES_HOME', join(fakeHome, '.imcodes'));

    const userPath = join(fakeHome, '.qwen', 'settings.json');
    const projectAPath = join(projectA, '.qwen', 'settings.json');
    const projectBPath = join(projectB, '.qwen', 'settings.json');

    // Helper simulating Qwen 0.14.5 merged `mcp list` in the invoked cwd.
    const makeListExec = (calls: Array<{ args: string[]; cwd?: string }>) => vi.fn(
      async (_file: string, args: string[], opts: { cwd?: string }) => {
        calls.push({ args, cwd: opts?.cwd });
        if (args.join(' ') === 'mcp list') {
          const readMcp = async (p: string) => {
            try {
              const raw = await readFile(p, 'utf8');
              const parsed = parseJsonc(raw) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
              return parsed.mcpServers ?? {};
            } catch {
              return {};
            }
          };
          const merged = {
            ...(await readMcp(userPath)),
            ...(opts?.cwd ? await readMcp(join(opts.cwd, '.qwen', 'settings.json')) : {}),
          };
          return {
            stdout: JSON.stringify({
              servers: Object.entries(merged).map(([name, cfg]) => ({
                name,
                command: cfg.command,
                args: cfg.args ?? [],
              })),
            }),
            stderr: '',
          };
        }
        throw new Error(`unexpected unscoped CLI mutation: ${args.join(' ')}`);
      },
    );

    // Case 1: Both user and projectA have stale daemon `imcodes` — only projectA upgrades.
    const userStaleRaw = JSON.stringify({
      mcpServers: { [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'imcodes', args: ['memory', 'mcp'] } },
    }, null, 2);
    const projectAStaleRaw = JSON.stringify({
      mcpServers: { [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'imcodes', args: ['memory', 'mcp'], env: { PROJ: 'a' } } },
    }, null, 2);
    await writeFile(userPath, userStaleRaw, 'utf8');
    await writeFile(projectAPath, projectAStaleRaw, 'utf8');
    const calls1: Array<{ args: string[]; cwd?: string }> = [];
    const exec1 = makeListExec(calls1);

    const r1 = await ensureQwenMcpHasImcodesEntry({
      cwd: projectA,
      execFileImpl: exec1,
      noticeMarkerPath: join(dir, 'notice-prod-1'),
      resolveLaunch: () => v2Launch,
    });
    const r1Repeat = await ensureQwenMcpHasImcodesEntry({
      cwd: projectA,
      execFileImpl: exec1,
      noticeMarkerPath: join(dir, 'notice-prod-1'),
      resolveLaunch: () => v2Launch,
    });
    expect(r1).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(r1Repeat).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: false, degraded: false, safeToAllow: true });
    expect(await readFile(userPath, 'utf8')).toBe(userStaleRaw);
    const parsedA = JSON.parse(await readFile(projectAPath, 'utf8'));
    expect(parsedA.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({ ...v2Launch, env: { PROJ: 'a' } });
    expect(calls1.every((c) => c.cwd === projectA)).toBe(true);
    expect(calls1.some((c) => c.args[1] === 'add')).toBe(false);

    // Case 2: User has custom entry, projectB has stale daemon `imcodes` — only projectB upgrades, never calls `mcp add`.
    const userCustomRaw = JSON.stringify({
      mcpServers: { [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'my-custom-mcp', args: ['--mine'] } },
    }, null, 2);
    await writeFile(userPath, userCustomRaw, 'utf8');
    await writeFile(projectBPath, JSON.stringify({
      mcpServers: { [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'imcodes', args: ['memory', 'mcp'] } },
    }, null, 2), 'utf8');
    const calls2: Array<{ args: string[]; cwd?: string }> = [];
    const exec2 = makeListExec(calls2);

    const r2 = await ensureQwenMcpHasImcodesEntry({
      cwd: projectB,
      execFileImpl: exec2,
      noticeMarkerPath: join(dir, 'notice-prod-2'),
      resolveLaunch: () => v2Launch,
    });
    expect(r2).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(await readFile(userPath, 'utf8')).toBe(userCustomRaw);
    expect(JSON.parse(await readFile(projectBPath, 'utf8')).mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual(v2Launch);
    expect(calls2.some((c) => c.args[1] === 'add')).toBe(false);

    // Case 3: Different session dir (projectC without project settings) upgrades user-level stale daemon entry.
    await writeFile(userPath, userStaleRaw, 'utf8');
    const calls3: Array<{ args: string[]; cwd?: string }> = [];
    const exec3 = makeListExec(calls3);
    const r3 = await ensureQwenMcpHasImcodesEntry({
      cwd: projectC,
      execFileImpl: exec3,
      noticeMarkerPath: join(dir, 'notice-prod-3'),
      resolveLaunch: () => v2Launch,
    });
    expect(r3).toMatchObject({ serverName: IMCODES_MEMORY_MCP_SERVER_NAME, changed: true, degraded: false, safeToAllow: true });
    expect(JSON.parse(await readFile(userPath, 'utf8')).mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual(v2Launch);
    expect(calls3.every((c) => c.cwd === projectC)).toBe(true);

    // Case 4: Unverifiable ownership (CLI reports daemon entry, user has custom, project has none) -> degrade without calling `mcp add`.
    await writeFile(userPath, userCustomRaw, 'utf8');
    const execMismatch = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return {
          stdout: JSON.stringify({
            servers: [{ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'imcodes', args: ['memory', 'mcp'] }],
          }),
          stderr: '',
        };
      }
      throw new Error(`must not call unscoped CLI mutation: ${args.join(' ')}`);
    });
    const r4 = await ensureQwenMcpHasImcodesEntry({
      cwd: projectC,
      execFileImpl: execMismatch,
      noticeMarkerPath: join(dir, 'notice-prod-4'),
      resolveLaunch: () => v2Launch,
    });
    expect(r4).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
    expect(await readFile(userPath, 'utf8')).toBe(userCustomRaw);
    expect(execMismatch).toHaveBeenCalledTimes(1);

    // Case 5: Unknown/missing source when writable scopes exist -> degrade without calling `mcp add`.
    await writeFile(userPath, JSON.stringify({ mcpServers: {} }), 'utf8');
    const execUnknownSource = vi.fn(async (_file: string, args: string[]) => {
      if (args.join(' ') === 'mcp list') {
        return {
          stdout: JSON.stringify({
            servers: [{ name: IMCODES_MEMORY_MCP_SERVER_NAME, command: 'imcodes', args: ['memory', 'mcp'] }],
          }),
          stderr: '',
        };
      }
      throw new Error(`must not call unscoped CLI mutation: ${args.join(' ')}`);
    });
    const r5 = await ensureQwenMcpHasImcodesEntry({
      cwd: projectC,
      execFileImpl: execUnknownSource,
      noticeMarkerPath: join(dir, 'notice-prod-5'),
      resolveLaunch: () => v2Launch,
    });
    expect(r5).toMatchObject({
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      changed: false,
      degraded: true,
      safeToAllow: false,
      reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
    });
    expect(execUnknownSource).toHaveBeenCalledTimes(1);
  });
});
