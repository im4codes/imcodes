import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { type ExecFileOptions } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import logger from '../util/logger.js';
import {
  IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL,
  IMCODES_MEMORY_MCP_POSIX_SHELL,
  isImcodesMemoryMcpLaunch,
  resolveImcodesMemoryMcpLaunch,
  type ImcodesMemoryMcpLaunchSpec,
} from '../agent/providers/getDefaultMcpServers.js';
import { parseJsonc, patchJsoncMcpServerLaunch } from './jsonc-patch.js';
import {
  isExactDaemonMcpEntry,
  isExactImcodesMemoryMcpLaunch,
  isOwnedDaemonMcpEntry,
  mergeDaemonMcpEntry,
  writePrivateBackupAndReplace,
} from './mcp-config-entry.js';
import { IMCODES_MCP_PARENT_PID_ENV } from './mcp-stdio-lifecycle.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import { MEMORY_MCP_PROVIDER_STATUS_REASON } from '../../shared/memory-ws.js';
import { execFileOffMain as execFileAsync } from '../util/exec-helper.js';

function noticeMarker(): string { return join(resolveImcodesHome(), 'qwen-mcp-notice-shown'); }
const DAEMON_CONFLICT_SERVER_NAME = `${IMCODES_MEMORY_MCP_SERVER_NAME}-daemon`;
const QWEN_POSIX_WRAPPER_PREFIXES = [
  `${IMCODES_MEMORY_MCP_POSIX_SHELL} -c ${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@" `,
  `${IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL} -c ${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@" `,
] as const;

export interface QwenMcpEnsureOptions {
  execFileImpl?: (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>;
  qwenBinary?: string;
  noticeMarkerPath?: string;
  /** Optional working directory for resolving project `.qwen/settings.json` and running `qwen mcp` commands. */
  cwd?: string;
  /** Optional explicit Qwen user settings path (defaults to ~/.qwen/settings.json outside Vitest). */
  settingsPath?: string;
  /** Optional project-scoped Qwen settings path (shallow-merged over user settings). */
  projectSettingsPath?: string;
  resolveLaunch?: () => ImcodesMemoryMcpLaunchSpec;
}

export interface QwenMcpEnsureResult {
  serverName: string;
  changed: boolean;
  degraded: boolean;
  safeToAllow: boolean;
  reason?: string;
}

function defaultQwenSettingsPath(): string | undefined {
  const qwenHome = process.env.QWEN_HOME?.trim();
  if (qwenHome) return join(qwenHome, '.qwen', 'settings.json');
  if (process.env.VITEST === 'true') return undefined;
  return join(homedir(), '.qwen', 'settings.json');
}

function defaultQwenProjectSettingsPath(
  cwd: string | undefined,
  userPath: string | undefined,
): string | undefined {
  const resolvedCwd = cwd?.trim();
  if (!resolvedCwd) return undefined;
  const candidate = join(resolve(resolvedCwd), '.qwen', 'settings.json');
  if (userPath && resolve(candidate) === resolve(userPath)) return undefined;
  return candidate;
}

function formatQwenTextLaunch(launch: ImcodesMemoryMcpLaunchSpec): string {
  return [launch.command, ...launch.args].join(' ');
}

function isUnquotedImcodesMemoryMcpText(rawCommandText: string): boolean {
  const trimmed = rawCommandText.trim();
  if (!trimmed) return false;
  const matchedPrefix = QWEN_POSIX_WRAPPER_PREFIXES.find((prefix) => trimmed.startsWith(prefix));
  const unwrapped = matchedPrefix
    ? trimmed.slice(matchedPrefix.length).trim()
    : trimmed;
  if (/^(?:.+[\\/])?imcodes(?:\.(?:cmd|exe|bat))? memory mcp$/i.test(unwrapped)) {
    return true;
  }
  return /^(?:.+[\\/])?node(?:\.exe)?\s+(?:.+[\\/])?dist[\\/](?:src[\\/])?index\.js memory mcp$/i.test(unwrapped);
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
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await mkdir(lockPath, { recursive: false });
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
  throw new Error(`timed out waiting for Qwen MCP lock ${lockPath}`);
}

interface QwenMcpListedServer {
  name: string;
  command?: string;
  args?: string[];
  rawCommandText?: string;
  hasExtraFields?: boolean;
}

const LAUNCH_ONLY_JSON_KEYS = new Set(['name', 'serverName', 'id', 'command', 'commandOrUrl', 'args', 'type', 'transport', 'status']);

function execOutput(result: { stdout: string; stderr: string } | string): string {
  if (typeof result === 'string') return result;
  return `${result.stdout}\n${result.stderr}`;
}

function isSameDaemonServer(server: QwenMcpListedServer | undefined): boolean {
  if (!server) return false;
  if (server.rawCommandText !== undefined) {
    return isUnquotedImcodesMemoryMcpText(server.rawCommandText);
  }
  return isImcodesMemoryMcpLaunch(server.command, server.args);
}

function isExactDaemonListedServer(
  server: QwenMcpListedServer | undefined,
  launch: ImcodesMemoryMcpLaunchSpec,
): boolean {
  if (!server) return false;
  if (server.rawCommandText !== undefined) {
    return server.rawCommandText.trim() === formatQwenTextLaunch(launch);
  }
  return isExactImcodesMemoryMcpLaunch(server.command, server.args, launch);
}

function parseQwenMcpList(output: string): Map<string, QwenMcpListedServer> | null {
  const trimmed = output.trim();
  if (!trimmed || /no\s+mcp\s+servers\s+configured/i.test(trimmed)) return new Map();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const servers = new Map<string, QwenMcpListedServer>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!value || typeof value !== 'object') return;
      const record = value as Record<string, unknown>;
      const name = record.name ?? record.serverName ?? record.id;
      if (typeof name === 'string' && name.trim()) {
        const command = typeof record.command === 'string'
          ? record.command
          : typeof record.commandOrUrl === 'string'
            ? record.commandOrUrl
            : undefined;
        const args = Array.isArray(record.args)
          ? record.args.filter((arg): arg is string => typeof arg === 'string')
          : undefined;
        const hasExtraFields = Object.keys(record).some((key) => !LAUNCH_ONLY_JSON_KEYS.has(key));
        servers.set(name.trim(), { name: name.trim(), command, args, hasExtraFields });
      }
      for (const key of ['servers', 'mcpServers']) visit(record[key]);
    };
    visit(parsed);
    return servers;
  } catch {
    return parseQwenMcpListText(trimmed);
  }
}

function cleanTableLine(line: string): string {
  return line
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
    .replace(/[│┃║╎╏]/g, ' ')
    .replace(/^(?:[✓✔●○■□◆◇∙•*]\s*)+/, '')
    .replace(/^[\s|+─━\-┌┐└┘├┤┬┴┼]+|[\s|+─━\-┌┐└┘├┤┬┴┼]+$/g, '')
    .trim();
}

function cleanCommandText(commandText: string): string {
  return commandText
    .replace(/\s+\((?:stdio|sse|http|streamable-http)\)\s*(?:[-–—]\s*(?:connected|disconnected|failed|unknown|error).*)?$/i, '')
    .replace(/\s+[-–—]\s*(?:connected|disconnected|failed|unknown|error)\b.*$/i, '')
    .trim();
}

function parseQwenMcpListText(output: string): Map<string, QwenMcpListedServer> | null {
  const servers = new Map<string, QwenMcpListedServer>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = cleanTableLine(rawLine);
    if (!line) continue;
    if (/^(name|server\s*name)\b/i.test(line) && /\b(command|commandorurl|args)\b/i.test(line)) continue;
    if (/^(server|name)\s*[:=]\s*$/i.test(line)) continue;

    const colonEntry = line.match(/^([A-Za-z0-9_.-]+)\s*:\s+(.+)$/);
    const knownName = line.match(/\b(imcodes-memory(?:-daemon)?)\b\s*:?\s+(.+)$/);
    const parts = knownName
      ? [knownName[1], knownName[2]]
      : colonEntry
        ? [colonEntry[1], colonEntry[2]]
        : line.split(/\s{2,}|\t+/).filter(Boolean);
    if (parts.length < 2) continue;

    const name = parts[0]?.trim();
    const commandText = cleanCommandText(parts.slice(1).join(' ').trim());
    if (!name || !commandText || /^command\b/i.test(commandText)) continue;
    servers.set(name, { name, rawCommandText: commandText });
  }
  return servers.size > 0 ? servers : null;
}

interface StructuredSettingsFile {
  path: string;
  raw: string;
  parsed: Record<string, unknown>;
  mcpServers: Record<string, unknown>;
}

async function readStructuredQwenSettings(filePath: string): Promise<StructuredSettingsFile | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    // Qwen Code 0.14.5 accepts JSONC (line/block comments and trailing commas).
    const parsed = raw.trim() ? parseJsonc(raw) as Record<string, unknown> : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const mcpServers = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? { ...(parsed.mcpServers as Record<string, unknown>) }
      : {};
    return { path: filePath, raw, parsed, mcpServers };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeMergedQwenSettings(
  file: StructuredSettingsFile,
  serverName: string,
  launch: ImcodesMemoryMcpLaunchSpec,
): Promise<boolean> {
  // Prefer minimal JSONC span patching so user comments and formatting stay intact.
  const patched = patchJsoncMcpServerLaunch(file.raw, serverName, launch.command, launch.args);
  let nextContent: string;
  if (patched !== null) {
    nextContent = patched;
  } else {
    const next = {
      ...file.parsed,
      mcpServers: {
        ...file.mcpServers,
        [serverName]: mergeDaemonMcpEntry(file.mcpServers[serverName], launch),
      },
    };
    nextContent = `${JSON.stringify(next, null, 2)}\n`;
  }
  await writePrivateBackupAndReplace(file.path, file.raw, nextContent);
  const verified = await readStructuredQwenSettings(file.path);
  return Boolean(verified && isExactDaemonMcpEntry(verified.mcpServers[serverName], launch));
}

async function writeNoticeOnce(markerPath: string, message: string): Promise<void> {
  if (await pathExists(markerPath)) return;
  await mkdir(dirname(markerPath), { recursive: true });
  await writeFile(markerPath, `${new Date().toISOString()}\n${message}\n`, 'utf8');
  logger.warn({ message }, 'Qwen MCP auto-configuration notice');
}

function degradedResult(serverName: string = IMCODES_MEMORY_MCP_SERVER_NAME): QwenMcpEnsureResult {
  return {
    serverName,
    changed: false,
    degraded: true,
    safeToAllow: false,
    reason: MEMORY_MCP_PROVIDER_STATUS_REASON.MCP_REGISTRATION_FAILED,
  };
}

export async function ensureQwenMcpHasImcodesEntry(options: QwenMcpEnsureOptions = {}): Promise<QwenMcpEnsureResult> {
  const qwenBinary = options.qwenBinary ?? 'qwen';
  const run = options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, opts) as Promise<{ stdout: string; stderr: string }>);
  const lockPath = join(resolveImcodesHome(), 'qwen-mcp.lock');
  try {
    return await withLock(lockPath, async () => {
      const launch = (options.resolveLaunch ?? resolveImcodesMemoryMcpLaunch)();
      const hasExplicitStructuredScope = Boolean(options.projectSettingsPath || options.settingsPath);
      const userPath = options.settingsPath ?? defaultQwenSettingsPath();
      const effectiveCwd = options.cwd?.trim() || (process.env.VITEST === 'true' ? undefined : process.cwd());
      const projectPath = options.projectSettingsPath
        ?? (hasExplicitStructuredScope ? undefined : defaultQwenProjectSettingsPath(effectiveCwd, userPath));
      const execOpts: ExecFileOptions = {
        windowsHide: true,
        timeout: 10_000,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      };
      const userFile = userPath ? await readStructuredQwenSettings(userPath) : null;
      const projectFile = projectPath ? await readStructuredQwenSettings(projectPath) : null;

      // Shallow-merge user -> project so a project-level entry strictly shadows
      // any lower-priority user entry of the same name while preserving its source file.
      const effective = new Map<string, { entry: unknown; source: StructuredSettingsFile }>();
      for (const [name, entry] of Object.entries(userFile?.mcpServers ?? {})) {
        effective.set(name, { entry, source: userFile! });
      }
      for (const [name, entry] of Object.entries(projectFile?.mcpServers ?? {})) {
        effective.set(name, { entry, source: projectFile! });
      }
      const filePrimary = effective.get(IMCODES_MEMORY_MCP_SERVER_NAME);
      const fileConflict = effective.get(DAEMON_CONFLICT_SERVER_NAME);

      // 1. Explicit structured scope(s) supplied: resolve and patch solely from merged files.
      if (hasExplicitStructuredScope) {
        const primaryOwned = isOwnedDaemonMcpEntry(filePrimary?.entry);
        const conflictOwned = isOwnedDaemonMcpEntry(fileConflict?.entry);
        const ownedServerName = primaryOwned
          ? IMCODES_MEMORY_MCP_SERVER_NAME
          : (conflictOwned ? DAEMON_CONFLICT_SERVER_NAME : undefined);

        if (ownedServerName) {
          const owned = effective.get(ownedServerName)!;
          if (isExactDaemonMcpEntry(owned.entry, launch)) {
            return {
              serverName: ownedServerName,
              changed: false,
              degraded: false,
              safeToAllow: true,
            };
          }
          const verified = await writeMergedQwenSettings(owned.source, ownedServerName, launch);
          if (!verified) return degradedResult(ownedServerName);
          return {
            serverName: ownedServerName,
            changed: true,
            degraded: false,
            safeToAllow: true,
          };
        }

        // Both primary and conflict names are occupied by non-daemon entries -> fail closed.
        if (filePrimary && fileConflict) {
          return degradedResult(DAEMON_CONFLICT_SERVER_NAME);
        }

        // Fall through to CLI add using whichever name is free in the effective merged view.
        const serverName = filePrimary ? DAEMON_CONFLICT_SERVER_NAME : IMCODES_MEMORY_MCP_SERVER_NAME;
        await run(qwenBinary, [
          'mcp',
          'add',
          serverName,
          launch.command,
          ...launch.args,
        ], execOpts);
        const message = [
          `Added Qwen MCP server "${serverName}".`,
          `Remove it manually with qwen mcp remove ${serverName} if you no longer want it.`,
          'IM.codes never removes user MCP entries automatically.',
          'IM.codes supplies MCP identity through the daemon-spawned qwen process environment for each managed session.',
        ].join(' ');
        await writeNoticeOnce(options.noticeMarkerPath ?? noticeMarker(), message);
        return {
          serverName,
          changed: true,
          degraded: false,
          safeToAllow: true,
        };
      }

      // 2. Production/CLI path: consult `qwen mcp list` in the effective session cwd
      //    AND cross-check source ownership against merged user -> project settings so:
      //    - project-level daemon entries are upgraded in projectFile (never userFile),
      //    - shadowed user custom entries are never overwritten via unscoped `mcp add`,
      //    - entries with unverifiable ownership degrade cleanly instead of overwriting.
      const listed = await run(qwenBinary, ['mcp', 'list'], execOpts);
      const servers = parseQwenMcpList(execOutput(listed));
      if (!servers) {
        logger.warn({ provider: 'qwen' }, 'Unable to parse qwen mcp list output; continuing with MCP degraded');
        return degradedResult(IMCODES_MEMORY_MCP_SERVER_NAME);
      }
      const existingPrimary = servers.get(IMCODES_MEMORY_MCP_SERVER_NAME);
      const existingConflict = servers.get(DAEMON_CONFLICT_SERVER_NAME);
      const primaryOwned = isSameDaemonServer(existingPrimary);
      const conflictOwned = isSameDaemonServer(existingConflict);
      const ownedServerName = primaryOwned
        ? IMCODES_MEMORY_MCP_SERVER_NAME
        : (conflictOwned ? DAEMON_CONFLICT_SERVER_NAME : undefined);
      const ownedServer = ownedServerName ? servers.get(ownedServerName) : undefined;
      const fileOwned = ownedServerName ? effective.get(ownedServerName) : undefined;
      const hasWritableScope = Boolean(userPath || projectPath);

      if (ownedServerName && isExactDaemonListedServer(ownedServer, launch)) {
        if (fileOwned && !isOwnedDaemonMcpEntry(fileOwned.entry)) {
          logger.warn(
            { provider: 'qwen', serverName: ownedServerName },
            'Qwen MCP effective entry ownership conflicts with CLI list; degrading instead of trusting',
          );
          return degradedResult(ownedServerName);
        }
        return {
          serverName: ownedServerName,
          changed: false,
          degraded: false,
          safeToAllow: true,
        };
      }

      // When a winning user/project entry is known, patch ONLY that winning source file
      // (preserving JSONC comments, user fields, and 0o600 permissions) and re-verify via CLI.
      if (ownedServerName && fileOwned) {
        if (!isOwnedDaemonMcpEntry(fileOwned.entry)) {
          logger.warn(
            { provider: 'qwen', serverName: ownedServerName },
            'Qwen MCP CLI entry does not match owned winning settings file; degrading instead of overwriting',
          );
          return degradedResult(ownedServerName);
        }
        const verifiedFile = await writeMergedQwenSettings(fileOwned.source, ownedServerName, launch);
        if (!verifiedFile) return degradedResult(ownedServerName);
        const verifyList = await run(qwenBinary, ['mcp', 'list'], execOpts);
        const verifiedServers = parseQwenMcpList(execOutput(verifyList));
        if (!isExactDaemonListedServer(verifiedServers?.get(ownedServerName), launch)) {
          return degradedResult(ownedServerName);
        }
        return {
          serverName: ownedServerName,
          changed: true,
          degraded: false,
          safeToAllow: true,
        };
      }

      // Never overwrite an existing entry via unscoped `qwen mcp add` when writable scopes
      // are active but the owning source cannot be verified, or when extra user fields exist.
      if (ownedServerName && (hasWritableScope || ownedServer?.hasExtraFields)) {
        logger.warn(
          { provider: 'qwen', serverName: ownedServerName, hasWritableScope, hasExtraFields: Boolean(ownedServer?.hasExtraFields) },
          'Qwen MCP entry source cannot be verified for lossless upgrade; degrading instead of overwriting',
        );
        return degradedResult(ownedServerName);
      }

      const primaryOccupied = Boolean(existingPrimary || filePrimary);
      const conflictOccupied = Boolean(existingConflict || fileConflict);

      // Both primary and conflict names occupied by non-daemon entries -> fail closed.
      if (!ownedServerName && primaryOccupied && conflictOccupied) {
        return degradedResult(DAEMON_CONFLICT_SERVER_NAME);
      }

      const serverName = ownedServerName
        ?? (primaryOccupied ? DAEMON_CONFLICT_SERVER_NAME : IMCODES_MEMORY_MCP_SERVER_NAME);
      await run(qwenBinary, [
        'mcp',
        'add',
        serverName,
        launch.command,
        ...launch.args,
      ], execOpts);

      if (ownedServerName) {
        const verifyList = await run(qwenBinary, ['mcp', 'list'], execOpts);
        const verifiedServers = parseQwenMcpList(execOutput(verifyList));
        const verifiedEntry = verifiedServers?.get(serverName);
        if (!isExactDaemonListedServer(verifiedEntry, launch)) {
          logger.warn(
            { provider: 'qwen', serverName, expectedCommand: launch.command, actualCommand: verifiedEntry?.command },
            'Qwen MCP upgrade verification did not reflect the current launch command; degrading',
          );
          return degradedResult(serverName);
        }
      }
      const message = [
        `Added Qwen MCP server "${serverName}".`,
        `Remove it manually with qwen mcp remove ${serverName} if you no longer want it.`,
        'IM.codes never removes user MCP entries automatically.',
        'IM.codes supplies MCP identity through the daemon-spawned qwen process environment for each managed session.',
      ].join(' ');
      await writeNoticeOnce(options.noticeMarkerPath ?? noticeMarker(), message);
      return {
        serverName,
        changed: true,
        degraded: false,
        safeToAllow: true,
      };
    });
  } catch (err) {
    logger.warn({ provider: 'qwen', err }, 'Qwen MCP auto-configuration failed; continuing without managed MCP registration');
    return degradedResult(IMCODES_MEMORY_MCP_SERVER_NAME);
  }
}
