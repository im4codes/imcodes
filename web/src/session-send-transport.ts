import { sendSessionViaHttp } from './api.js';
import { normalizeRelayOrigin } from './multi-relay.js';
import { isTerminalSessionSendError } from './util/send-error-classification.js';
import type { WsClient } from './ws-client.js';
import { doesWsMatchTarget } from './ws-target-guard.js';

export type SessionSendClient = Pick<WsClient, 'sendSessionCommand'>
  & Partial<Pick<WsClient, 'sendSessionCommandUrgent' | 'getExplicitAccountUserId' | 'getAccountUserId' | 'targetsServer' | 'getExternalRelayOrigin'>>;

export interface DispatchSessionSendOptions {
  /** Expected external relay origin (`null` for primary relay). */
  externalRelayOrigin?: string | null;
  /** Explicit companion account scope for HTTP fallback when `ws` is absent. */
  accountUserId?: string | null;
  /**
   * When supplied, transient connectivity/offline HTTP fallback errors are
   * routed here instead of `onHttpFailure`, keeping genuine terminal errors
   * (400/401/403/404/413/422, target mismatch) on `onHttpFailure`.
   */
  onTransientHttpFailure?: (err: unknown) => void;
}

/**
 * Calls `sendSessionViaHttp` with `{ accountUserId }` / `{ externalRelayOrigin }`
 * only when scoped, preserving 2-arg call arity in single-account primary mode.
 */
export function sendSessionViaHttpOptionalScope(
  serverId: string,
  payload: Record<string, unknown>,
  explicitAccountUserId: string | null | undefined,
  externalRelayOrigin?: string | null,
  signal?: AbortSignal,
): Promise<void> {
  const normalizedRelay = externalRelayOrigin ? normalizeRelayOrigin(externalRelayOrigin) : null;
  if (normalizedRelay) {
    return sendSessionViaHttp(serverId, payload, {
      externalRelayOrigin: normalizedRelay,
      ...(signal ? { signal } : {}),
    });
  }
  if (explicitAccountUserId !== undefined || signal) {
    return sendSessionViaHttp(serverId, payload, {
      ...(explicitAccountUserId !== undefined ? { accountUserId: explicitAccountUserId } : {}),
      ...(signal ? { signal } : {}),
    });
  }
  return sendSessionViaHttp(serverId, payload);
}

/**
 * Send a `session.send` command over the active WebSocket using the urgent
 * path (`readyState === WebSocket.OPEN`) so probing or disconnected sockets
 * throw instead of silently dropping the frame, falling back to the HTTP
 * send endpoint on the exact target relay whenever `serverId` is available.
 */
export function dispatchSessionSend(
  ws: SessionSendClient | null | undefined,
  serverId: string | null | undefined,
  payload: Record<string, unknown>,
  onHttpFailure?: (err: unknown) => void,
  onHttpSuccess?: () => void,
  options?: DispatchSessionSendOptions,
): 'ws' | 'http' {
  const targetExternalRelayOrigin = options?.externalRelayOrigin !== undefined
    ? (options.externalRelayOrigin ? normalizeRelayOrigin(options.externalRelayOrigin) : null)
    : undefined;
  const routeHttpFailure = (httpErr: unknown) => {
    if (options?.onTransientHttpFailure && !isTerminalSessionSendError(httpErr)) {
      options.onTransientHttpFailure(httpErr);
      return;
    }
    onHttpFailure?.(httpErr);
  };
  if (ws) {
    if (!doesWsMatchTarget(ws, serverId, targetExternalRelayOrigin)) {
      throw new Error('WebSocket target server mismatch');
    }
    const effectiveRelayOrigin = targetExternalRelayOrigin !== undefined
      ? targetExternalRelayOrigin
      : (ws.getExternalRelayOrigin?.() ? normalizeRelayOrigin(ws.getExternalRelayOrigin()!) : null);
    try {
      if (typeof ws.sendSessionCommandUrgent === 'function') {
        ws.sendSessionCommandUrgent('send', payload);
      } else {
        ws.sendSessionCommand('send', payload);
      }
      return 'ws';
    } catch (err) {
      if (!serverId || isTerminalSessionSendError(err)) throw err;
      void sendSessionViaHttpOptionalScope(
        serverId,
        payload,
        effectiveRelayOrigin ? undefined : ws.getExplicitAccountUserId?.(),
        effectiveRelayOrigin,
      ).then(
        () => {
          onHttpSuccess?.();
        },
        routeHttpFailure,
      );
      return 'http';
    }
  }
  if (!serverId) {
    throw new Error('WebSocket not connected');
  }
  void sendSessionViaHttpOptionalScope(
    serverId,
    payload,
    options?.accountUserId,
    targetExternalRelayOrigin,
  ).then(
    () => {
      onHttpSuccess?.();
    },
    routeHttpFailure,
  );
  return 'http';
}
