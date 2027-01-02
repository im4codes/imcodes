/**
 * `imcodes apps` CLI command suite.
 *
 * Delegates lifecycle operations (`create`, `start`, `stop`, `restart`, `status`,
 * `schema`, `uninstall`) to the live daemon over authenticated loopback IPC
 * (`/mini-apps/rpc`) so zero split-brain or duplicate unmanaged child processes
 * can ever occur. Read-only `list`, `logs`, and `backup` gracefully fall back
 * to offline local-store access when the daemon is not running.
 */
import { resolve } from 'node:path';
import {
  MINI_APPS_LIMITS,
  isValidMiniAppId,
  isValidMiniAppPort,
  type MiniAppRecord,
} from '../../shared/mini-apps.js';
import { exportMiniAppBackup } from '../daemon/mini-apps/backup.js';
import { readMiniAppLogTail } from '../daemon/mini-apps/log-rotator.js';
import { callMiniAppsHookRpc, type MiniAppsRpcResponse } from '../daemon/mini-apps/local-ipc.js';
import { MiniAppStore } from '../daemon/mini-apps/store.js';

export interface MiniAppsCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunMiniAppsCliOptions {
  home?: string;
  cwd?: string;
  invokeRpc?: (request: Record<string, unknown>) => Promise<MiniAppsRpcResponse>;
}

const USAGE = `Usage: imcodes apps <command> [args] [options]

Commands:
  list [--json]
  status <appId> [--json]
  create <appId> [--name <name>] [--description <text>] [--port <18400-18999>]
         [--no-start] [--auto-start] [--no-bookmark] [--unpinned] [--bookmark-path <path>] [--json]
  start <appId> [--json]
  stop <appId> [--json]
  restart <appId> [--json]
  logs <appId> [--lines <n>] [--json]
  schema <appId> [--json]
  backup <appId> [--out <path>] [--json]
  deploy <appId> --server <targetServerId> [--preserve-data|--no-preserve-data]
         [--auto-start] [--no-start] [--unpinned] [--json]
  uninstall <appId> [--keep-bookmark] [--json]
`;

function takeFlagValue(args: string[], index: number, flag: string): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } {
  const arg = args[index]!;
  const eqIdx = arg.indexOf('=');
  if (eqIdx >= 0) {
    const val = arg.slice(eqIdx + 1);
    return { ok: true, value: val, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined) {
    return { ok: false, error: `Missing value for ${flag}` };
  }
  return { ok: true, value: next, nextIndex: index + 1 };
}

function formatAppSummary(record: MiniAppRecord): string {
  const port = record.runtime.port ?? record.manifest.port ?? '-';
  const pid = record.runtime.pid ?? '-';
  const url = record.runtime.url ?? '-';
  return `${record.manifest.id}\t${record.runtime.state}\tport=${port}\tpid=${pid}\turl=${url}\t${record.manifest.name}`;
}

function formatJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function formatError(json: boolean, code: string, message: string): MiniAppsCliResult {
  if (json) {
    return {
      exitCode: 1,
      stdout: formatJson({ ok: false, code, error: message }),
      stderr: '',
    };
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `Error (${code}): ${message}\n`,
  };
}

function requireDaemonHint(code: string, message: string): string {
  if (code === 'daemon_unavailable') {
    return `IM.codes daemon is not running (${message}). Start it with \`imcodes start\`.`;
  }
  return message;
}

export async function runMiniAppsCli(
  rawArgs: string[],
  options: RunMiniAppsCliOptions = {},
): Promise<MiniAppsCliResult> {
  const args = [...rawArgs];
  const json = args.includes('--json');
  const filteredArgs = args.filter((arg) => arg !== '--json');

  if (filteredArgs.length === 0 || filteredArgs[0] === '--help' || filteredArgs[0] === '-h' || filteredArgs[0] === 'help') {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }

  const subcommand = filteredArgs[0]!;
  const rest = filteredArgs.slice(1);
  const rpc = options.invokeRpc
    ?? ((request: Record<string, unknown>) => callMiniAppsHookRpc(request, options.home ? { home: options.home } : {}));

  if (subcommand === 'list') {
    const res = await rpc({ action: 'list' });
    if (res.ok) {
      const apps = Array.isArray(res.apps) ? (res.apps as MiniAppRecord[]) : [];
      if (json) {
        return { exitCode: 0, stdout: formatJson({ ok: true, daemonRunning: true, apps }), stderr: '' };
      }
      if (apps.length === 0) {
        return { exitCode: 0, stdout: 'No mini-apps installed.\n', stderr: '' };
      }
      return { exitCode: 0, stdout: `${apps.map(formatAppSummary).join('\n')}\n`, stderr: '' };
    }
    if (res.code === 'daemon_unavailable') {
      const store = new MiniAppStore();
      const manifests = await store.listApps();
      const apps: MiniAppRecord[] = manifests.map((manifest) => ({
        manifest,
        runtime: {
          id: manifest.id,
          state: 'stopped',
          pid: null,
          port: manifest.port ?? null,
          url: null,
          startedAt: null,
          lastHealthyAt: null,
          lastExitCode: null,
          lastExitSignal: null,
          lastError: null,
          restartCountInWindow: 0,
          nextRetryAt: null,
          crashLogTail: [],
        },
      }));
      if (json) {
        return { exitCode: 0, stdout: formatJson({ ok: true, daemonRunning: false, apps }), stderr: '' };
      }
      if (apps.length === 0) {
        return { exitCode: 0, stdout: 'No mini-apps installed (daemon offline).\n', stderr: '' };
      }
      return {
        exitCode: 0,
        stdout: `(daemon offline — showing installed manifests)\n${apps.map(formatAppSummary).join('\n')}\n`,
        stderr: '',
      };
    }
    return formatError(json, res.code, res.error);
  }

  const appId = rest[0];
  if (!appId || appId.startsWith('-')) {
    return formatError(json, 'invalid_app_id', `Missing <appId> for \`imcodes apps ${subcommand}\``);
  }
  if (!isValidMiniAppId(appId)) {
    return formatError(json, 'invalid_app_id', `Invalid appId "${appId}" (expected ^[a-z0-9][a-z0-9-]{1,47}$)`);
  }
  const flagArgs = rest.slice(1);

  switch (subcommand) {
    case 'status': {
      const res = await rpc({ action: 'get', appId });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      const app = res.app as MiniAppRecord;
      if (json) {
        return { exitCode: 0, stdout: formatJson({ ok: true, app }), stderr: '' };
      }
      const lines = [
        `App: ${app.manifest.name} (${app.manifest.id})`,
        `State: ${app.runtime.state}`,
        `Port: ${app.runtime.port ?? app.manifest.port ?? '-'}`,
        `PID: ${app.runtime.pid ?? '-'}`,
        `URL: ${app.runtime.url ?? '-'}`,
        `Auto-start: ${app.manifest.autoStart ? 'yes' : 'no'}`,
        ...(app.manifest.bookmarkId ? [`Bookmark: ${app.manifest.bookmarkId}`] : []),
        ...(app.runtime.lastError ? [`Last error: ${app.runtime.lastError}`] : []),
      ];
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }

    case 'create': {
      let name: string | undefined;
      let description: string | undefined;
      let port: number | undefined;
      let noStart = false;
      let autoStart = false;
      let noBookmark = false;
      let unpinned = false;
      let bookmarkPath: string | undefined;

      for (let i = 0; i < flagArgs.length; i += 1) {
        const arg = flagArgs[i]!;
        if (arg === '--no-start') {
          noStart = true;
        } else if (arg === '--auto-start') {
          autoStart = true;
        } else if (arg === '--no-bookmark') {
          noBookmark = true;
        } else if (arg === '--unpinned') {
          unpinned = true;
        } else if (arg === '--name' || arg.startsWith('--name=')) {
          const parsed = takeFlagValue(flagArgs, i, '--name');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          name = parsed.value;
          i = parsed.nextIndex;
        } else if (arg === '--description' || arg.startsWith('--description=')) {
          const parsed = takeFlagValue(flagArgs, i, '--description');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          description = parsed.value;
          i = parsed.nextIndex;
        } else if (arg === '--port' || arg.startsWith('--port=')) {
          const parsed = takeFlagValue(flagArgs, i, '--port');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          const num = Number(parsed.value);
          if (!isValidMiniAppPort(num)) {
            return formatError(json, 'invalid_port', `Invalid port "${parsed.value}" (must be 18400-18999)`);
          }
          port = num;
          i = parsed.nextIndex;
        } else if (arg === '--bookmark-path' || arg.startsWith('--bookmark-path=')) {
          const parsed = takeFlagValue(flagArgs, i, '--bookmark-path');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          bookmarkPath = parsed.value;
          i = parsed.nextIndex;
        } else {
          return formatError(json, 'invalid_args', `Unknown flag for create: ${arg}`);
        }
      }

      const bookmark = (noBookmark || unpinned || bookmarkPath !== undefined)
        ? {
            ...(noBookmark ? { enabled: false } : {}),
            ...(unpinned ? { pinned: false } : {}),
            ...(bookmarkPath !== undefined ? { path: bookmarkPath } : {}),
          }
        : undefined;

      const res = await rpc({
        action: 'create',
        appId,
        name: name?.trim() || appId,
        ...(description !== undefined ? { description } : {}),
        ...(port !== undefined ? { port } : {}),
        autoStart,
        startImmediately: !noStart,
        ...(bookmark ? { bookmark } : {}),
      });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      const app = res.app as MiniAppRecord;
      if (json) {
        return { exitCode: 0, stdout: formatJson({ ok: true, app }), stderr: '' };
      }
      return { exitCode: 0, stdout: `Created ${app.manifest.id}\n${formatAppSummary(app)}\n`, stderr: '' };
    }

    case 'start':
    case 'stop':
    case 'restart': {
      const res = await rpc({ action: subcommand, appId });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      if (json) {
        return { exitCode: 0, stdout: formatJson(res), stderr: '' };
      }
      const rt = res.runtime as MiniAppRecord['runtime'];
      return {
        exitCode: 0,
        stdout: `${appId}: ${rt.state}${rt.port ? ` (port=${rt.port})` : ''}${rt.url ? ` ${rt.url}` : ''}\n`,
        stderr: '',
      };
    }

    case 'logs': {
      let lines = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES as number;
      for (let i = 0; i < flagArgs.length; i += 1) {
        const arg = flagArgs[i]!;
        if (arg === '--lines' || arg.startsWith('--lines=')) {
          const parsed = takeFlagValue(flagArgs, i, '--lines');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          const n = Number(parsed.value);
          if (!Number.isInteger(n) || n < 1) {
            return formatError(json, 'invalid_args', `Invalid --lines value: ${parsed.value}`);
          }
          lines = Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, n);
          i = parsed.nextIndex;
        } else {
          return formatError(json, 'invalid_args', `Unknown flag for logs: ${arg}`);
        }
      }

      const res = await rpc({ action: 'logs', appId, lines });
      if (res.ok) {
        const logLines = Array.isArray(res.lines) ? (res.lines as string[]) : [];
        if (json) {
          return { exitCode: 0, stdout: formatJson({ ok: true, daemonRunning: true, appId, lines: logLines }), stderr: '' };
        }
        return { exitCode: 0, stdout: logLines.length > 0 ? `${logLines.join('\n')}\n` : '', stderr: '' };
      }
      if (res.code === 'daemon_unavailable') {
        try {
          const store = new MiniAppStore();
          const appDirReal = store.resolveSafeAppDir(appId, { mustExist: true });
          const logLines = readMiniAppLogTail(appDirReal, lines);
          if (json) {
            return { exitCode: 0, stdout: formatJson({ ok: true, daemonRunning: false, appId, lines: logLines }), stderr: '' };
          }
          return { exitCode: 0, stdout: logLines.length > 0 ? `${logLines.join('\n')}\n` : '', stderr: '' };
        } catch (err) {
          return formatError(json, 'app_not_found', err instanceof Error ? err.message : String(err));
        }
      }
      return formatError(json, res.code, res.error);
    }

    case 'schema': {
      const res = await rpc({ action: 'schema', appId });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      return { exitCode: 0, stdout: formatJson(res), stderr: '' };
    }

    case 'backup': {
      let outputPath: string | undefined;
      for (let i = 0; i < flagArgs.length; i += 1) {
        const arg = flagArgs[i]!;
        if (arg === '--out' || arg.startsWith('--out=')) {
          const parsed = takeFlagValue(flagArgs, i, '--out');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          if (!parsed.value.trim() || /[\x00-\x1f\x7f]/.test(parsed.value)) {
            return formatError(json, 'invalid_path', 'Backup --out path must be non-empty without control characters');
          }
          outputPath = resolve(options.cwd ?? process.cwd(), parsed.value);
          i = parsed.nextIndex;
        } else {
          return formatError(json, 'invalid_args', `Unknown flag for backup: ${arg}`);
        }
      }

      const res = await rpc({
        action: 'backup',
        appId,
        ...(outputPath ? { outputPath } : {}),
      });
      if (res.ok) {
        if (json) {
          return { exitCode: 0, stdout: formatJson({ ...res, daemonRunning: true }), stderr: '' };
        }
        const backup = res.backup as { archivePath: string; sizeBytes: number; fileCount: number };
        return {
          exitCode: 0,
          stdout: `Backup written to ${backup.archivePath} (${backup.fileCount} files, ${backup.sizeBytes} bytes)\n`,
          stderr: '',
        };
      }
      if (res.code === 'daemon_unavailable') {
        try {
          const store = new MiniAppStore();
          const backup = await exportMiniAppBackup({ store, appId, outputPath });
          if (json) {
            return { exitCode: 0, stdout: formatJson({ ok: true, daemonRunning: false, backup }), stderr: '' };
          }
          return {
            exitCode: 0,
            stdout: `Backup written to ${backup.archivePath} (${backup.fileCount} files, ${backup.sizeBytes} bytes, daemon offline)\n`,
            stderr: '',
          };
        } catch (err) {
          return formatError(json, 'backup_failed', err instanceof Error ? err.message : String(err));
        }
      }
      return formatError(json, res.code, res.error);
    }

    case 'deploy': {
      let targetServerId: string | undefined;
      let preserveData = true;
      let autoStart: boolean | undefined;
      let startImmediately: boolean | undefined;
      let pinned: boolean | undefined;
      for (let i = 0; i < flagArgs.length; i += 1) {
        const arg = flagArgs[i]!;
        if (arg === '--preserve-data') {
          preserveData = true;
        } else if (arg === '--no-preserve-data') {
          preserveData = false;
        } else if (arg === '--auto-start') {
          autoStart = true;
        } else if (arg === '--no-start') {
          startImmediately = false;
        } else if (arg === '--unpinned') {
          pinned = false;
        } else if (arg === '--server' || arg.startsWith('--server=')) {
          const parsed = takeFlagValue(flagArgs, i, '--server');
          if (!parsed.ok) return formatError(json, 'invalid_args', parsed.error);
          targetServerId = parsed.value.trim();
          i = parsed.nextIndex;
        } else {
          return formatError(json, 'invalid_args', `Unknown flag for deploy: ${arg}`);
        }
      }
      if (!targetServerId) {
        return formatError(json, 'invalid_args', 'Missing required --server <targetServerId> for deploy');
      }
      const res = await rpc({
        action: 'deploy_remote',
        appId,
        targetServerId,
        preserveData,
        ...(autoStart !== undefined ? { autoStart } : {}),
        ...(startImmediately !== undefined ? { startImmediately } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
      });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      if (json) {
        return { exitCode: 0, stdout: formatJson(res), stderr: '' };
      }
      const deploy = res.deploy as {
        appId: string;
        upgraded?: boolean;
        preservedData?: boolean;
        runtime?: MiniAppRecord['runtime'];
        bookmarkId?: string | null;
      };
      const actionLabel = deploy.upgraded ? 'Updated' : 'Deployed';
      const portInfo = deploy.runtime?.port ? ` port=${deploy.runtime.port}` : '';
      const bmInfo = deploy.bookmarkId ? ` bookmark=${deploy.bookmarkId}` : '';
      return {
        exitCode: 0,
        stdout: `${actionLabel} ${deploy.appId} on server ${targetServerId} (${deploy.runtime?.state ?? 'unknown'}${portInfo}${bmInfo})\n`,
        stderr: '',
      };
    }

    case 'uninstall': {
      let keepBookmark = false;
      for (const arg of flagArgs) {
        if (arg === '--keep-bookmark') {
          keepBookmark = true;
        } else {
          return formatError(json, 'invalid_args', `Unknown flag for uninstall: ${arg}`);
        }
      }
      const res = await rpc({ action: 'uninstall', appId, keepBookmark });
      if (!res.ok) {
        return formatError(json, res.code, requireDaemonHint(res.code, res.error));
      }
      if (json) {
        return { exitCode: 0, stdout: formatJson(res), stderr: '' };
      }
      return { exitCode: 0, stdout: `Uninstalled ${appId}\n`, stderr: '' };
    }

    default:
      return formatError(json, 'invalid_action', `Unknown subcommand "${subcommand}".\n${USAGE}`);
  }
}
