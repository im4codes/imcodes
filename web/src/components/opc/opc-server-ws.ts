import { MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import { WsClient } from '../../ws-client.js';
import { doesWsMatchTarget } from '../../ws-target-guard.js';

export interface EnsureOpcServerWsInput {
  serverId: string;
  baseUrl?: string | null;
  accountUserId?: string | null;
  getExistingWs: (serverId: string) => WsClient | null;
  timeoutMs?: number;
}

export interface AcquiredOpcServerWs {
  ws: WsClient | null;
  release: () => void;
}

/**
 * Reuse an already-bound connected WS for `serverId`, or transiently connect a
 * scoped `WsClient` for a cold target server during OPC activation / council
 * probing without disturbing `App()`'s active `wsRef`.
 */
export async function acquireOpcServerWs(
  input: EnsureOpcServerWsInput,
): Promise<AcquiredOpcServerWs> {
  const cleanId = input.serverId.trim();
  if (!cleanId) return { ws: null, release: () => {} };

  const existing = input.getExistingWs(cleanId);
  if (existing && existing.connected && doesWsMatchTarget(existing, cleanId)) {
    return { ws: existing, release: () => {} };
  }

  const baseUrl = input.baseUrl?.trim();
  if (!baseUrl) {
    return { ws: null, release: () => {} };
  }

  const client = new WsClient(baseUrl, cleanId, {
    ...(input.accountUserId ? { accountUserId: input.accountUserId } : {}),
  });
  const timeoutMs = input.timeoutMs ?? 8_000;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      client.disconnect();
    } catch {
      // Ignore disconnect errors during cleanup.
    }
  };

  try {
    const connected = await new Promise<boolean>((resolve) => {
      if (client.connected) {
        resolve(true);
        return;
      }
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let poll: ReturnType<typeof setInterval> | null = null;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        unsub?.();
        resolve(ok);
      };
      const unsub = client.onMessage((msg) => {
        if (msg.type === MSG_DAEMON_ONLINE || msg.type === 'session_list') {
          finish(client.connected);
        } else if (msg.type === 'error' && !client.connected) {
          finish(false);
        }
      });
      poll = setInterval(() => {
        if (client.connected) finish(true);
      }, 100);
      timer = setTimeout(() => finish(client.connected), timeoutMs);
      client.connect();
    });

    if (!connected || !client.connected || !doesWsMatchTarget(client, cleanId)) {
      release();
      return { ws: null, release: () => {} };
    }
    return { ws: client, release };
  } catch {
    release();
    return { ws: null, release: () => {} };
  }
}
