import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import logger from '../util/logger.js';
import {
  resolveImcodesMemoryMcpLaunch,
} from '../agent/providers/getDefaultMcpServers.js';
import {
  isExactDaemonMcpEntry,
  isOwnedDaemonMcpEntry,
  mergeDaemonMcpEntry,
  writePrivateBackupAndReplace,
} from './mcp-config-entry.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import type { ProviderConfig } from '../agent/transport-provider.js';

const DAEMON_CONFLICT_SERVER_NAME = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
function noticeMarker(): string { return join(resolveImcodesHome(), 'agy-mcp-notice-shown'); }

export interface AgyMcpEnsureOptions {
  configPath?: string;
  noticeMarkerPath?: string;
  skipTestDefaultPath?: boolean;
}

export interface AgyMcpEnsureResult {
  serverName: string;
  configPath: string;
  backupPath?: string;
  changed: boolean;
  degraded: boolean;
  reason?: string;
}

export function defaultAgyMcpConfigPath(): string {
  const geminiHome = process.env.GEMINI_CLI_HOME?.trim() || homedir();
  return join(geminiHome, '.gemini', 'config', 'mcp_config.json');
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function withLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await mkdir(lockPath);
      try {
        return await fn();
      } finally {
        await rm(lockPath, { recursive: true, force: true });
      }
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`timed out waiting for lock ${lockPath}`);
}

async function writeNoticeOnce(markerPath: string, message: string): Promise<void> {
  if (await pathExists(markerPath)) return;
  await mkdir(dirname(markerPath), { recursive: true });
  await writeFile(markerPath, `${new Date().toISOString()}\n${message}\n`, 'utf8');
  logger.warn({ message }, 'Antigravity MCP auto-configuration notice');
}

export function agyMcpEnsureOptionsFromConfig(config: ProviderConfig): AgyMcpEnsureOptions {
  const configPath = typeof config.agyMcpConfigPath === 'string' && config.agyMcpConfigPath.trim()
    ? config.agyMcpConfigPath.trim()
    : undefined;
  return configPath ? { configPath, skipTestDefaultPath: false } : {};
}

export async function ensureAgyMcpConfigHasImcodesEntry(options: AgyMcpEnsureOptions = {}): Promise<AgyMcpEnsureResult> {
  const configPath = options.configPath ?? defaultAgyMcpConfigPath();
  if (!options.configPath && options.skipTestDefaultPath !== false && process.env.VITEST === 'true') {
    return {
      serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
      configPath,
      changed: false,
      degraded: true,
      reason: 'agy_mcp_autoconfig_skipped_under_test',
    };
  }
  const lockPath = `${configPath}.lock`;
  return withLock(lockPath, async () => {
    await mkdir(dirname(configPath), { recursive: true });
    let parsed: Record<string, unknown> = {};
    let raw = '';
    try {
      raw = await readFile(configPath, 'utf8');
      parsed = raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {};
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const mcpServers = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? { ...(parsed.mcpServers as Record<string, unknown>) }
      : {};
    const launch = resolveImcodesMemoryMcpLaunch();
    const primaryIsDaemon = isOwnedDaemonMcpEntry(mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME]);
    const conflictIsDaemon = isOwnedDaemonMcpEntry(mcpServers[DAEMON_CONFLICT_SERVER_NAME]);
    const ownedServerName = primaryIsDaemon
      ? IMCODES_MEMORY_MCP_SERVER_NAME
      : (conflictIsDaemon ? DAEMON_CONFLICT_SERVER_NAME : undefined);
    if (ownedServerName && isExactDaemonMcpEntry(mcpServers[ownedServerName], launch)) {
      return {
        serverName: ownedServerName,
        configPath,
        changed: false,
        degraded: false,
      };
    }

    const serverName = ownedServerName
      ?? (mcpServers[IMCODES_MEMORY_MCP_SERVER_NAME] === undefined
        ? IMCODES_MEMORY_MCP_SERVER_NAME
        : DAEMON_CONFLICT_SERVER_NAME);
    const next = {
      ...parsed,
      mcpServers: {
        ...mcpServers,
        [serverName]: mergeDaemonMcpEntry(ownedServerName ? mcpServers[ownedServerName] : undefined, launch),
      },
    };
    const backupPath = await writePrivateBackupAndReplace(configPath, raw, `${JSON.stringify(next, null, 2)}\n`);
    const message = [
      `Added Antigravity MCP entry "${serverName}" to ${configPath}.`,
      `Remove it by deleting mcpServers.${serverName} from that file.`,
      backupPath ? `Restore the previous file from ${backupPath}.` : 'No previous file existed, so no backup was needed.',
      'IM.codes supplies MCP identity through the daemon-spawned agy process environment for each managed session.',
    ].join(' ');
    await writeNoticeOnce(options.noticeMarkerPath ?? noticeMarker(), message);
    return {
      serverName,
      configPath,
      backupPath,
      changed: true,
      degraded: false,
    };
  });
}
