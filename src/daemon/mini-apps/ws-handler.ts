/**
 * Daemon-side WebSocket RPC handler for Mini-Apps Runtime management.
 * Wired thinly in `src/daemon/lifecycle.ts` alongside Advisory Council RPC frames
 * (keeps `src/daemon/command-handler.ts` untouched).
 */
import { readFileSync, statSync } from 'node:fs';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
  MiniAppError,
  isMiniAppWsRpcAction,
  isValidMiniAppId,
  sanitizeMiniAppDownloadFilename,
  type MiniAppBackupRpcPayload,
  type MiniAppLogsResponse,
  type MiniAppRecord,
  type MiniAppSchemaResponse,
  type MiniAppWsRpcAction,
  type MiniAppWsRpcOutcome,
} from '../../../shared/mini-apps.js';
import logger from '../../util/logger.js';
import { getActiveServerLink, type ActiveServerLink } from '../active-server-link.js';
import {
  fetchMiniAppSchema,
  getMiniAppsRuntimeManager,
  readMiniAppLogTailWithMeta,
  type MiniAppsRuntimeManager,
} from './index.js';

export interface MiniAppsWsHandlerDeps {
  getManager?: () => MiniAppsRuntimeManager | null;
  getServerLink?: () => ActiveServerLink | null;
  fetchSchema?: typeof fetchMiniAppSchema;
}

const MAX_LIST_HEALTH_CONCURRENCY = 4;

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

function compactRecordForList(record: MiniAppRecord): MiniAppRecord {
  const description = record.manifest.description.length > MINI_APPS_LIMITS.LIST_DESCRIPTION_MAX_LEN
    ? `${record.manifest.description.slice(0, MINI_APPS_LIMITS.LIST_DESCRIPTION_MAX_LEN - 1)}…`
    : record.manifest.description;
  return {
    manifest: {
      ...record.manifest,
      description,
      env: {},
    },
    runtime: {
      ...record.runtime,
      // Full crash logs are fetched on demand via GET /api/mini-apps/:appId.
      crashLogTail: [],
    },
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}

function resolveRpcAction(msg: Record<string, unknown>): MiniAppWsRpcAction | null {
  if (msg.type === MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST) {
    return isMiniAppWsRpcAction(msg.action) ? msg.action : null;
  }
  return isMiniAppWsRpcAction(msg.type) ? msg.type : null;
}

function deliverFrame(link: ActiveServerLink, frame: object): boolean {
  try {
    if (link.trySend) {
      return link.trySend(frame) !== false;
    }
    link.send(frame);
    return true;
  } catch (err) {
    logger.warn({ err }, 'mini-apps: failed to deliver ws rpc frame');
    return false;
  }
}

function sendRpcReply(
  link: ActiveServerLink | null,
  requestId: string,
  action: MiniAppWsRpcAction | null,
  result: MiniAppWsRpcOutcome,
): void {
  if (!link || !requestId) return;
  const reply = {
    type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
    requestId,
    result,
  };
  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(reply), 'utf8');
  } catch {
    serializedBytes = MINI_APPS_LIMITS.WS_RESPONSE_MAX_BYTES + 1;
  }

  if (serializedBytes > MINI_APPS_LIMITS.WS_RESPONSE_MAX_BYTES && result.ok) {
    const fallbackError = action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP
      ? MINI_APP_ERROR_CODE.BACKUP_TOO_LARGE
      : MINI_APP_ERROR_CODE.INTERNAL_ERROR;
    const fallbackMessage = action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP
      ? `Backup exceeds ${MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES} byte download limit`
      : 'Mini-app response exceeded transport queue budget';
    deliverFrame(link, {
      type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
      requestId,
      result: { ok: false, error: fallbackError, message: fallbackMessage },
    });
    return;
  }

  if (deliverFrame(link, reply)) {
    return;
  }

  // If delivery failed (for example, core lane queue temporarily full), immediately
  // send a tiny explicit error reply so the caller never hangs until RPC timeout.
  if (result.ok) {
    const fallbackError = action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP
      ? MINI_APP_ERROR_CODE.BACKUP_TOO_LARGE
      : MINI_APP_ERROR_CODE.INTERNAL_ERROR;
    deliverFrame(link, {
      type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
      requestId,
      result: {
        ok: false,
        error: fallbackError,
        message: 'Response could not be queued on daemon link',
      },
    });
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
    sendRpcReply(link, requestId, null, {
      ok: false,
      error: MINI_APP_ERROR_CODE.INVALID_REQUEST,
      message: 'Unsupported mini-apps RPC action',
    });
    return true;
  }

  const manager = (deps.getManager ?? getMiniAppsRuntimeManager)();
  if (!manager) {
    sendRpcReply(link, requestId, action, {
      ok: false,
      error: 'unsupported',
      message: 'Mini-Apps runtime is not initialized on this daemon',
    });
    return true;
  }

  try {
    if (action === MINI_APPS_WS_MESSAGE_TYPES.LIST) {
      const records = await manager.listApps();
      const refreshed: MiniAppRecord[] = records.map((rec) => ({ ...rec }));
      if (typeof manager.refreshHealth === 'function') {
        await runWithConcurrency(refreshed, MAX_LIST_HEALTH_CONCURRENCY, async (rec) => {
          if (rec.runtime.state === 'healthy' || rec.runtime.state === 'unhealthy') {
            rec.runtime = await manager.refreshHealth(rec.manifest.id);
          }
        });
      }
      const compacted = refreshed.map(compactRecordForList);
      sendRpcReply(link, requestId, action, { ok: true, data: compacted });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.DEPLOY) {
      const rawAppId = typeof msg.appId === 'string' && msg.appId.trim() ? msg.appId.trim() : undefined;
      if (rawAppId !== undefined && !isValidMiniAppId(rawAppId)) {
        sendRpcReply(link, requestId, action, {
          ok: false,
          error: 'invalid_app_id',
          message: 'Invalid mini-app id',
        });
        return true;
      }
      if (typeof msg.archiveBase64 !== 'string' || !msg.archiveBase64.trim()) {
        sendRpcReply(link, requestId, action, {
          ok: false,
          error: 'invalid_archive',
          message: 'archiveBase64 is required for deploy',
        });
        return true;
      }
      const maxBase64Len = Math.ceil(MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES / 3) * 4 + 16;
      if (msg.archiveBase64.length > maxBase64Len) {
        sendRpcReply(link, requestId, action, {
          ok: false,
          error: 'deploy_too_large',
          message: `Deploy archive exceeds ${MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES} byte limit`,
        });
        return true;
      }
      const archiveBuffer = Buffer.from(msg.archiveBase64, 'base64');
      if (archiveBuffer.byteLength > MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES) {
        sendRpcReply(link, requestId, action, {
          ok: false,
          error: 'deploy_too_large',
          message: `Deploy archive exceeds ${MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES} byte limit`,
        });
        return true;
      }
      const result = await manager.deployFromArchive({
        archiveBuffer,
        ...(rawAppId ? { expectedAppId: rawAppId } : {}),
        ...(typeof msg.preserveData === 'boolean' ? { preserveData: msg.preserveData } : {}),
        ...(typeof msg.autoStart === 'boolean' ? { autoStart: msg.autoStart } : {}),
        ...(typeof msg.pinned === 'boolean' ? { pinned: msg.pinned } : {}),
        ...(typeof msg.startImmediately === 'boolean' ? { startImmediately: msg.startImmediately } : {}),
      });
      sendRpcReply(link, requestId, action, { ok: true, data: result });
      return true;
    }

    const appId = typeof msg.appId === 'string' ? msg.appId.trim() : '';
    if (!isValidMiniAppId(appId)) {
      sendRpcReply(link, requestId, action, {
        ok: false,
        error: 'invalid_app_id',
        message: 'Invalid mini-app id',
      });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.GET) {
      const rawRecord = await manager.getApp(appId);
      let runtime = rawRecord.runtime;
      if (
        typeof manager.refreshHealth === 'function'
        && (runtime.state === 'healthy' || runtime.state === 'unhealthy')
      ) {
        runtime = await manager.refreshHealth(appId);
      }
      const record: MiniAppRecord = { ...rawRecord, runtime };
      sendRpcReply(link, requestId, action, { ok: true, data: record });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.START) {
      const runtime = await manager.startApp(appId);
      sendRpcReply(link, requestId, action, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.STOP) {
      const runtime = await manager.stopApp(appId);
      sendRpcReply(link, requestId, action, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.RESTART) {
      const runtime = await manager.restartApp(appId);
      sendRpcReply(link, requestId, action, { ok: true, data: runtime });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.LOGS) {
      await manager.getApp(appId);
      const requestedLines = clampLogLines(msg.lines);
      const appDirReal = manager.store.resolveSafeAppDir(appId, { mustExist: true });
      const rawTail = readMiniAppLogTailWithMeta(appDirReal, requestedLines, {
        maxBytes: MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES + 1024,
      });
      const { lines, byteTruncated } = enforceLogByteCap(
        rawTail.lines,
        MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES,
      );
      const payload: MiniAppLogsResponse = {
        appId,
        lines,
        truncated: rawTail.hasMore || byteTruncated,
        totalLines: lines.length,
      };
      sendRpcReply(link, requestId, action, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.SCHEMA) {
      const record = await manager.getApp(appId);
      const isRunning = typeof manager.isAppRunning === 'function'
        ? manager.isAppRunning(appId)
        : (
            record.runtime.pid !== null
            && record.runtime.port !== null
            && (record.runtime.state === 'healthy' || record.runtime.state === 'starting')
          );
      if (!isRunning || record.runtime.pid === null || record.runtime.port === null) {
        const payload: MiniAppSchemaResponse = {
          appId,
          available: false,
          reason: 'app_not_running',
          statusCode: null,
          schema: null,
        };
        sendRpcReply(link, requestId, action, { ok: true, data: payload });
        return true;
      }
      const snapPid = record.runtime.pid;
      const snapPort = record.runtime.port;
      const probe = deps.fetchSchema ?? fetchMiniAppSchema;
      const res = await probe(snapPort, record.manifest.schemaPath, {
        timeoutMs: MINI_APPS_LIMITS.HEALTH_PROBE_TIMEOUT_MS,
        maxBytes: MINI_APPS_LIMITS.HEALTH_PROBE_MAX_BYTES,
      });
      // Re-verify the exact running instance after the probe so a stopped/replaced app never leaks stale schema.
      const after = await manager.getApp(appId).catch(() => null);
      const stillSameRunning = Boolean(
        after
        && (typeof manager.isAppRunning !== 'function' || manager.isAppRunning(appId))
        && after.runtime.pid === snapPid
        && after.runtime.port === snapPort,
      );
      if (!stillSameRunning) {
        sendRpcReply(link, requestId, action, {
          ok: true,
          data: {
            appId,
            available: false,
            reason: 'app_not_running',
            statusCode: null,
            schema: null,
          } satisfies MiniAppSchemaResponse,
        });
        return true;
      }
      const payload: MiniAppSchemaResponse = {
        appId,
        available: res.ok,
        ...(res.ok ? {} : { reason: res.error ?? 'schema_unavailable' }),
        statusCode: res.statusCode,
        schema: res.ok ? res.body : null,
      };
      sendRpcReply(link, requestId, action, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP) {
      if (msg.ephemeral === true) {
        const { packMiniAppForDeploy } = await import('./deploy.js');
        const packed = await packMiniAppForDeploy(manager.store, appId, {
          maxArchiveBytes: MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES,
        });
        const payload: MiniAppBackupRpcPayload = {
          appId: packed.appId,
          archivePath: '',
          sizeBytes: packed.sizeBytes,
          fileCount: packed.fileCount,
          sqliteSnapshots: packed.sqliteSnapshots,
          skippedSymlinks: 0,
          createdAt: Date.now(),
          filename: packed.filename,
          dataBase64: packed.dataBase64,
        };
        sendRpcReply(link, requestId, action, { ok: true, data: payload });
        return true;
      }
      const result = await manager.exportBackup(appId);
      if (result.sizeBytes > MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES) {
        sendRpcReply(link, requestId, action, {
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
        sendRpcReply(link, requestId, action, {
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
      sendRpcReply(link, requestId, action, { ok: true, data: payload });
      return true;
    }

    if (action === MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL) {
      const keepBookmark = msg.keepBookmark === true;
      await manager.uninstallApp(appId, { keepBookmark });
      sendRpcReply(link, requestId, action, {
        ok: true,
        data: { appId, keepBookmark },
      });
      return true;
    }
  } catch (err) {
    if (err instanceof MiniAppError) {
      sendRpcReply(link, requestId, action, {
        ok: false,
        error: err.code,
        message: err.message,
      });
      return true;
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, action, requestId }, 'mini-apps: ws rpc handler failed');
    sendRpcReply(link, requestId, action, {
      ok: false,
      error: MINI_APP_ERROR_CODE.INTERNAL_ERROR,
      message,
    });
    return true;
  }

  sendRpcReply(link, requestId, action, {
    ok: false,
    error: MINI_APP_ERROR_CODE.INVALID_REQUEST,
    message: 'Unhandled mini-apps RPC action',
  });
  return true;
}
