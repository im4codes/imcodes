/**
 * Server-side WebSocket RPC correlation for Mini-Apps Runtime operations.
 * Mirrors `server/src/ws/advisory-council-rpc.ts` to keep `server/src/ws/bridge.ts` thin.
 */
import { randomUUID } from 'node:crypto';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_ERROR_CODES,
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
  type MiniAppErrorCode,
  type MiniAppWsRpcAction,
  type MiniAppWsRpcOutcome,
} from '../../../shared/mini-apps.js';

export interface MiniAppsRpcParams {
  action: MiniAppWsRpcAction;
  appId?: string;
  lines?: number;
  keepBookmark?: boolean;
  ephemeral?: boolean;
  archiveBase64?: string;
  preserveData?: boolean;
  autoStart?: boolean;
  pinned?: boolean;
  startImmediately?: boolean;
}

interface PendingMiniAppsRpc {
  serverId: string;
  action: MiniAppWsRpcAction;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: MiniAppWsRpcOutcome) => void;
}

const VALID_ERROR_CODES: ReadonlySet<string> = new Set(MINI_APPS_ERROR_CODES);
const pendingRpcs = new Map<string, PendingMiniAppsRpc>();

function normalizeErrorCode(raw: unknown): MiniAppErrorCode {
  return typeof raw === 'string' && VALID_ERROR_CODES.has(raw)
    ? (raw as MiniAppErrorCode)
    : MINI_APP_ERROR_CODE.INTERNAL_ERROR;
}

export function forwardMiniAppsRpc(
  serverId: string,
  sendToDaemonDirect: (payload: string) => boolean,
  params: MiniAppsRpcParams,
  timeoutMs?: number,
): Promise<MiniAppWsRpcOutcome> {
  const requestId = `mar_${randomUUID()}`;
  const defaultTimeout = params.action === MINI_APPS_WS_MESSAGE_TYPES.DEPLOY
    ? MINI_APPS_LIMITS.DEPLOY_RPC_TIMEOUT_MS
    : params.action === MINI_APPS_WS_MESSAGE_TYPES.BACKUP
      ? MINI_APPS_LIMITS.BACKUP_RPC_TIMEOUT_MS
      : MINI_APPS_LIMITS.RPC_TIMEOUT_MS;
  const effectiveTimeoutMs = Math.max(100, timeoutMs ?? defaultTimeout);

  const frame: Record<string, unknown> = {
    type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
    requestId,
    action: params.action,
    ...(params.appId !== undefined ? { appId: params.appId } : {}),
    ...(params.lines !== undefined ? { lines: params.lines } : {}),
    ...(params.keepBookmark !== undefined ? { keepBookmark: params.keepBookmark } : {}),
    ...(params.ephemeral === true ? { ephemeral: true } : {}),
    ...(params.archiveBase64 !== undefined ? { archiveBase64: params.archiveBase64 } : {}),
    ...(params.preserveData !== undefined ? { preserveData: params.preserveData } : {}),
    ...(params.autoStart !== undefined ? { autoStart: params.autoStart } : {}),
    ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
    ...(params.startImmediately !== undefined ? { startImmediately: params.startImmediately } : {}),
  };

  return new Promise<MiniAppWsRpcOutcome>((resolve) => {
    const timer = setTimeout(() => {
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: 'timeout',
        message: 'Timed out waiting for daemon mini-apps response',
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    pendingRpcs.set(requestId, {
      serverId,
      action: params.action,
      timer,
      resolve,
    });

    let sent = false;
    try {
      sent = sendToDaemonDirect(JSON.stringify(frame)) === true;
    } catch {
      sent = false;
    }
    if (!sent) {
      clearTimeout(timer);
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: 'daemon_offline',
        message: 'Target daemon is offline',
      });
    }
  });
}

export function handleMiniAppsWsMessage(
  serverId: string,
  msg: Record<string, unknown>,
): boolean {
  if (msg.type !== MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT) {
    return false;
  }
  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
  const pending = requestId ? pendingRpcs.get(requestId) : undefined;
  if (!pending || pending.serverId !== serverId) {
    return true;
  }
  clearTimeout(pending.timer);
  pendingRpcs.delete(requestId);

  const raw = msg.result;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    pending.resolve({
      ok: false,
      error: MINI_APP_ERROR_CODE.INTERNAL_ERROR,
      message: 'Malformed daemon mini-apps reply',
    });
    return true;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true) {
    pending.resolve({
      ok: true,
      data: obj.data,
    });
    return true;
  }
  pending.resolve({
    ok: false,
    error: normalizeErrorCode(obj.error),
    message: typeof obj.message === 'string' ? obj.message : 'Mini-app operation failed',
    ...(obj.data !== undefined ? { data: obj.data } : {}),
  });
  return true;
}

export function __clearPendingMiniAppsRpcsForTests(): void {
  for (const pending of pendingRpcs.values()) {
    clearTimeout(pending.timer);
  }
  pendingRpcs.clear();
}

export function __pendingMiniAppsRpcCountForTests(): number {
  return pendingRpcs.size;
}
