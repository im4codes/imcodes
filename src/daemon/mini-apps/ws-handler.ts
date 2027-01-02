/**
 * Daemon-side WebSocket RPC handler for Mini-Apps Runtime management.
 * Wired thinly in `src/daemon/lifecycle.ts` alongside Advisory Council RPC frames
 * (keeps `src/daemon/command-handler.ts` untouched).
 */
import { readFileSync, statSync } from 'node:fs';
import {
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
  MiniAppError,
  isMiniAppWsRpcAction,
  isValidMiniAppId,
  sanitizeMiniAppDownloadFilename,
  type MiniAppBackupRpcPayload,
  type MiniAppLogsResponse,
  type MiniAppSchemaResponse,
  type MiniAppWsRpcAction,
  type MiniAppWsRpcOutcome,
} from '../../../shared/mini-apps.js';
import logger from '../../util/logger.js';
import { getActiveServerLink, type ActiveServerLink } from '../active-server-link.js';
import {
  fetchMiniAppSchema,
  getMiniAppsRuntimeManager,
  readMiniAppLogTail,
  type MiniAppsRuntimeManager,
} from './index.js';

export interface MiniAppsWsHandlerDeps {
  getManager?: () => MiniAppsRuntimeManager | null;
  getServerLink?: () => ActiveServerLink | null;
  fetchSchema?: typeof fetchMiniAppSchema;
}

function clampLogLines(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES;
  }
  return Math.max(1, Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, Math.trunc(raw)));
}

function sliceUtf8Tail(line: string, maxBytes: number): string {
  const rawBuf = Buffer.from(line, 'utf8');
  if (rawBuf.length <= maxBytes) return line;
  let start = rawBuf.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so the sliced tail stays valid UTF-8.
  while (start < rawBuf.length && (rawBuf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return rawBuf.subarray(start).toString('utf8');
}

function enforceLogByteCap(
  lines: string[],
  maxBytes: number,
): { lines: string[]; byteTruncated: boolean } {
  let totalBytes = 0;
  let startIdx = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const sepBytes = i < lines.length - 1 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8') + sepBytes;
    if (totalBytes + lineBytes > maxBytes) {
      if (startIdx === lines.length) {
        return { lines: [sliceUtf8Tail(line, maxBytes)], byteTruncated: true };
      }
      return { lines: lines.slice(startIdx), byteTruncated: true };
    }
    totalBytes += lineBytes;
    startIdx = i;
  }
  return { lines, byteTruncated: false };
}

function resolveRpcAction(msg: Record<string, unknown>): MiniAppWsRpcAction | null {
  if (msg.type === MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST) {
    return isMiniAppWsRpcAction(msg.action) ? msg.action : null;
  }
  return isMiniAppWsRpcAction(msg.type) ? msg.type : null;
}

function sendRpcReply(
  link: ActiveServerLink | null,
  requestId: string,
  result: MiniAppWsRpcOutcome,
): void {
  if (!link || !requestId) return;
  const reply = {
    type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
    requestId,
    result,
  };
  try {
    if (link.trySend) {
      link.trySend(reply);
    } else {
      link.send(reply);
    }
  } catch (err) {
    logger.warn({ err, requestId }, 'mini-apps: failed to send ws rpc result');
  }
}

export function isMiniAppsWsRpcFrame(msg: Record<string, unknown>): boolean {
  return (
    msg.type === MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST
    || isMiniAppWsRpcAction(msg.type)
  );
}

export async function handleMiniAppsWsRpcRequest(
  msg: Record<string, unknown>,
  deps: MiniAppsWsHandlerDeps = {},
): Promise<boolean> {
  if (!isMiniAppsWsRpcFrame(msg)) return false;

  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
  const link = (deps.getServerLink ?? getActiveServerLink)();
  if (!requestId) return true;

  const action = resolveRpcAction(msg);
  if (!action) {
    sendRpcReply(link, requestId, {
      ok: false,
      error: 'invalid_request',
      message: 'Unsupported mini-apps RPC action',
    });
    return true;
  }

  const manager = (deps.getManager ?? getMiniAppsRuntimeManager)();
  if (!manager) {
    sendRpcReply(link, requestId, {
      ok: false,
      error: 'unsupported',
      message: 'Mini-Apps runtime is not initialized on this daemon',
    });
    return true;
  }

  try {
    if (action === MINI_APPS_WS_MESSAGE_TYPES.LIST) {
      const records = await manager.listApps();
      sendRpcReply(link, requestId, { ok: true, data: records });
      return true;
    }

    const appId = typeof msg.appId === 'string' ? msg.appId.trim() : '';
    if (!isValidMiniAppId(appId)) {
      sendRpcReply(link, requestId, {
        ok: false,
        error: 'invalid_app_id',
        message: 'Invalid mini-app id',
      });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.GET) {
      const record = await manager.getApp(appId);
      sendRpcReply(link, requestId, { ok: true, data: record });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.START) {
      const runtime = await manager.startApp(appId);
      sendRpcReply(link, requestId, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.STOP) {
      const runtime = await manager.stopApp(appId);
      sendRpcReply(link, requestId, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.RESTART) {
      const runtime = await manager.restartApp(appId);
      sendRpcReply(link, requestId, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.LOGS) {
      // Ensure the app exists before inspecting its log directory.
      await manager.getApp(appId);
      const requestedLines = clampLogLines(msg.lines);
      const probeLines = requestedLines < MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES
        ? requestedLines + 1
        : MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES;
      const appDirReal = manager.store.resolveSafeAppDir(appId, { mustExist: true });
      // Read slightly past the cap so trailing CRLF stripping never hides disk-level byte truncation.
      const rawLines = readMiniAppLogTail(appDirReal, probeLines, {
        maxBytes: MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES + 1024,
      });
      const lineTruncated = requestedLines < MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES
        && rawLines.length > requestedLines;
      const sliced = lineTruncated ? rawLines.slice(-requestedLines) : rawLines;
      const { lines, byteTruncated } = enforceLogByteCap(
        sliced,
        MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES,
      );
      const payload: MiniAppLogsResponse = {
        appId,
        lines,
        truncated: lineTruncated || byteTruncated,
        totalLines: lines.length,
      };
      sendRpcReply(link, requestId, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.SCHEMA) {
      const record = await manager.getApp(appId);
      if (record.runtime.port === null || record.runtime.state === 'stopped') {
        const payload: MiniAppSchemaResponse = {
          appId,
          available: false,
          reason: 'app_not_running',
          statusCode: null,
          schema: null,
        };
        sendRpcReply(link, requestId, { ok: true, data: payload });
        return true;
      }
      const probe = deps.fetchSchema ?? fetchMiniAppSchema;
      const res = await probe(record.runtime.port, record.manifest.schemaPath, {
        timeoutMs: MINI_APPS_LIMITS.HEALTH_PROBE_TIMEOUT_MS,
        maxBytes: MINI_APPS_LIMITS.HEALTH_PROBE_MAX_BYTES,
      });
      const payload: MiniAppSchemaResponse = {
        appId,
        available: res.ok,
        ...(res.ok ? {} : { reason: res.error ?? 'schema_unavailable' }),
        statusCode: res.statusCode,
        schema: res.ok ? res.body : null,
      };
      sendRpcReply(link, requestId, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP) {
      const result = await manager.exportBackup(appId);
      if (result.sizeBytes > MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES) {
        sendRpcReply(link, requestId, {
          ok: false,
          error: 'backup_too_large',
          message: `Backup exceeds ${MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES} byte download limit`,
          data: {
            appId: result.appId,
            archivePath: result.archivePath,
            sizeBytes: result.sizeBytes,
          },
        });
        return true;
      }
      const statSize = statSync(result.archivePath).size;
      if (statSize > MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES) {
        sendRpcReply(link, requestId, {
          ok: false,
          error: 'backup_too_large',
          message: `Backup exceeds ${MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES} byte download limit`,
          data: {
            appId: result.appId,
            archivePath: result.archivePath,
            sizeBytes: statSize,
          },
        });
        return true;
      }
      const archiveBytes = readFileSync(result.archivePath);
      const payload: MiniAppBackupRpcPayload = {
        ...result,
        sizeBytes: archiveBytes.byteLength,
        filename: sanitizeMiniAppDownloadFilename(appId, result.createdAt),
        dataBase64: archiveBytes.toString('base64'),
      };
      sendRpcReply(link, requestId, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL) {
      const keepBookmark = msg.keepBookmark === true;
      await manager.uninstallApp(appId, { keepBookmark });
      sendRpcReply(link, requestId, {
        ok: true,
        data: { appId, keepBookmark },
      });
      return true;
    }
  } catch (err) {
    if (err instanceof MiniAppError) {
      sendRpcReply(link, requestId, {
        ok: false,
        error: err.code,
        message: err.message,
      });
      return true;
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, action, requestId }, 'mini-apps: ws rpc handler failed');
    sendRpcReply(link, requestId, {
      ok: false,
      error: 'internal_error',
      message,
    });
    return true;
  }

  sendRpcReply(link, requestId, {
    ok: false,
    error: 'invalid_request',
    message: 'Unhandled mini-apps RPC action',
  });
  return true;
}
