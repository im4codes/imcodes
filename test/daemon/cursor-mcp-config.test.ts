import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import {
  IMCODES_MEMORY_MCP_LAUNCH_ARGS,
  IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
  IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { ensureCursorMcpJsonHasImcodesEntry } from '../../src/daemon/cursor-mcp-config.js';

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('ensureCursorMcpJsonHasImcodesEntry', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'imcodes-cursor-mcp-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('merges the daemon entry, preserves user entries, backs up, and is idempotent', async () => {
    const configPath = join(dir, 'mcp.json');
    const noticeMarkerPath = join(dir, 'notice');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        user: { command: 'node', args: ['server.js'], env: { KEEP: 'yes' } },
      },
    }), 'utf8');

    const first = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const second = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));

    expect(first.changed).toBe(true);
    expect(first.degraded).toBe(false);
    expect(first.backupPath).toBeTruthy();
    expect(second.changed).toBe(false);
    expect(second.degraded).toBe(false);
    expect(parsed.mcpServers.user).toEqual({ command: 'node', args: ['server.js'], env: { KEEP: 'yes' } });
    expect(parsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({ command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND, args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS] });
    expect(await readFile(first.backupPath!, 'utf8')).toContain('"user"');
    expect(await readFile(noticeMarkerPath, 'utf8')).toContain('Remove it by deleting');
  });

  it('does not overwrite a user-authored imcodes-memory entry', async () => {
    const configPath = join(dir, 'mcp.json');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'custom', args: [] },
      },
    }), 'utf8');

    const result = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath: join(dir, 'notice') });
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));

    expect(result.serverName).toBe(`${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`);
    expect(parsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({ command: 'custom', args: [] });
    expect(parsed.mcpServers[`${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`]).toEqual({ command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND, args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS] });
  });

  it('upgrades a stale daemon-runtime release entry in place while preserving user fields on both primary and fallback names', async () => {
    const configPath = join(dir, 'mcp.json');
    const noticeMarkerPath = join(dir, 'notice');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\node.exe',
          args: ['C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\releases\\v1\\package\\dist\\src\\index.js', 'memory', 'mcp'],
          disabled: true,
          env: { CUSTOM: 'yes' },
          disabledTools: ['dangerous_tool'],
          customMeta: { keep: 1 },
        },
      },
    }), 'utf8');

    const result = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const repeat = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));

    expect(result.serverName).toBe(IMCODES_MEMORY_MCP_SERVER_NAME);
    expect(result.changed).toBe(true);
    expect(result.backupPath).toBeTruthy();
    expect(repeat.changed).toBe(false);
    expect(Object.keys(parsed.mcpServers)).toEqual([IMCODES_MEMORY_MCP_SERVER_NAME]);
    expect(parsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
      command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
      args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
      disabled: true,
      env: { CUSTOM: 'yes' },
      disabledTools: ['dangerous_tool'],
      customMeta: { keep: 1 },
    });

    // Fallback conflict server name preserves user fields too
    const conflictName = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
    const fallbackPath = join(dir, 'mcp_fallback.json');
    await writeFile(fallbackPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: { command: 'user-custom', args: [] },
        [conflictName]: {
          command: 'imcodes',
          args: ['memory', 'mcp'],
          disabled: true,
          env: { KEEP_FB: '1' },
          disabledTools: ['fb_tool'],
        },
      },
    }), 'utf8');
    const fbResult = await ensureCursorMcpJsonHasImcodesEntry({ configPath: fallbackPath, noticeMarkerPath });
    const fbRepeat = await ensureCursorMcpJsonHasImcodesEntry({ configPath: fallbackPath, noticeMarkerPath });
    const fbParsed = JSON.parse(await readFile(fallbackPath, 'utf8'));
    expect(fbResult.serverName).toBe(conflictName);
    expect(fbResult.changed).toBe(true);
    expect(fbRepeat.changed).toBe(false);
    expect(fbParsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({ command: 'user-custom', args: [] });
    expect(fbParsed.mcpServers[conflictName]).toEqual({
      command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
      args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
      disabled: true,
      env: { KEEP_FB: '1' },
      disabledTools: ['fb_tool'],
    });
  });

  it.skipIf(process.platform === 'win32')('preserves 0o600 permissions on config and backup under umask 0o022', async () => {
    const configPath = join(dir, 'mcp.json');
    const noticeMarkerPath = join(dir, 'notice');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: 'imcodes',
          args: ['memory', 'mcp'],
          env: { SECRET_TOKEN: 'keep-private' },
        },
      },
    }), 'utf8');
    await chmod(configPath, 0o600);

    const prevUmask = process.umask(0o022);
    try {
      const result = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
      expect(result.changed).toBe(true);
      expect(result.degraded).toBe(false);
      expect(result.backupPath).toBeTruthy();
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      expect((await stat(result.backupPath!)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(prevUmask);
    }
  });

  it('upgrades a legacy bare sh wrapped entry in place without creating duplicates', async () => {
    const configPath = join(dir, 'mcp.json');
    const noticeMarkerPath = join(dir, 'notice');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        [IMCODES_MEMORY_MCP_SERVER_NAME]: {
          command: IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL,
          args: ['-c', 'IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@"', 'imcodes', 'memory', 'mcp'],
        },
      },
    }), 'utf8');

    const first = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const second = await ensureCursorMcpJsonHasImcodesEntry({ configPath, noticeMarkerPath });
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));

    expect(first.serverName).toBe(IMCODES_MEMORY_MCP_SERVER_NAME);
    expect(first.changed).toBe(process.platform !== 'win32' || IMCODES_MEMORY_MCP_LAUNCH_COMMAND !== IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL);
    expect(second.changed).toBe(false);
    expect(Object.keys(parsed.mcpServers)).toEqual([IMCODES_MEMORY_MCP_SERVER_NAME]);
    expect(parsed.mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
      command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
      args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
    });
  });
});
