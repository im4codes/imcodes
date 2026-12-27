import { sendSessionViaHttp } from './api.js';
import type { WsClient } from './ws-client.js';
import { doesWsMatchTarget } from './ws-target-guard.js';

export type SessionSendClient = Pick<WsClient, 'sendSessionCommand'>
  & Partial<Pick<WsClient, 'sendSessionCommandUrgent' | 'getExplicitAccountUserId' | 'targetsServer' | 'getExternalRelayOrigin'>>;

export interface DispatchSessionSendOptions {
  /** Expected external relay origin (`null` for primary relay). */
  externalRelayOrigin?: string | null;
}

/**
 * Calls `sendSessionViaHttp` with `{ accountUserId }` only when an explicit
 * scope is defined, preserving 2-arg call arity in single-account mode.
 */
export function sendSessionViaHttpOptionalScope(
  serverId: string,
  payload: Record<string, unknown>,
  explicitAccountUserId: string | null | undefined,
): Promise<void> {
  return explicitAccountUserId !== undefined
    ? sendSessionViaHttp(serverId, payload, { accountUserId: explicitAccountUserId })
    : sendSessionViaHttp(serverId, payload);
}

/**
 * Send a `session.send` command over the active WebSocket using the urgent
 * path (`readyState === WebSocket.OPEN`) so probing or disconnected sockets
 * throw instead of silently dropping the frame, falling back to the HTTP
 * send endpoint whenever `serverId` is available.
 */
export function dispatchSessionSend(
  ws: SessionSendClient | null | undefined,
  serverId: string | null | undefined,
  payload: Record<string, unknown>,
  onHttpFailure?: (err: unknown) => void,
  onHttpSuccess?: () => void,
  options?: DispatchSessionSendOptions,
): 'ws' | 'http' {
  if (ws) {
    if (!doesWsMatchTarget(ws, serverId, options?.externalRelayOrigin)) {
      throw new Error('WebSocket target server mismatch');
    }
    try {
      if (typeof ws.sendSessionCommandUrgent === 'function') {
        ws.sendSessionCommandUrgent('send', payload);
      } else {
        ws.sendSessionCommand('send', payload);
      }
      return 'ws';
    } catch (err) {
      if (!serverId) throw err;
      void sendSessionViaHttpOptionalScope(
        serverId,
        payload,
        ws.getExplicitAccountUserId?.(),
      ).then(
        () => {
          onHttpSuccess?.();
        },
        (httpErr) => {
          onHttpFailure?.(httpErr);
        },
      );
      return 'http';
    }
  }
  if (!serverId) {
    throw new Error('WebSocket not connected');
  }
  void sendSessionViaHttp(serverId, payload).then(
    () => {
      onHttpSuccess?.();
    },
    (httpErr) => {
      onHttpFailure?.(httpErr);
    },
  );
  return 'http';
}
