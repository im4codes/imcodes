import { randomUUID } from 'node:crypto';
import {
  CHANNEL_LIMITS,
  CHANNEL_WS_TYPES,
} from '../../../shared/channel-plugins.js';
import type { ClusterPubSubBus } from '../enterprise-contract.js';
import { getClusterPubSubBus } from '../enterprise-host.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { WsBridge } from '../ws/bridge.js';
import logger from '../util/logger.js';

export const CHANNEL_CLUSTER_RPC_CHANNEL = 'channel_plugins.rpc';
export const CHANNEL_CLUSTER_RPC_ACK_CHANNEL = 'channel_plugins.rpc_ack';

export interface ChannelAskAnswerAck {
  status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
  error?: string;
  delivery?: string;
}

export interface ChannelBotTestAck {
  ok: boolean;
  message?: string;
  detail?: Record<string, unknown>;
}

type ChannelClusterRpcRequest =
  | {
      kind: 'ask_answer';
      originPodId: string;
      requestId: string;
      serverId: string;
      actorUserId: string;
      payload: Record<string, unknown>;
    }
  | {
      kind: 'bot_test';
      originPodId: string;
      requestId: string;
      serverId: string;
      botId: string;
    };

type ChannelClusterRpcAck =
  | {
      kind: 'ask_answer';
      originPodId: string;
      requestId: string;
      result: ChannelAskAnswerAck;
    }
  | {
      kind: 'bot_test';
      originPodId: string;
      requestId: string;
      result: ChannelBotTestAck;
    };

let injectedBus: ClusterPubSubBus | null = null;
let injectedPodId: string | null = null;
let unsubscribeRpc: (() => void) | null = null;
let unsubscribeAck: (() => void) | null = null;

const pendingRpcAcks = new Map<string, { onAck: (ack: ChannelClusterRpcAck) => void }>();
const pendingDaemonBotTests = new Map<string, { botId: string; ownerUserId?: string; onResult: (res: ChannelBotTestAck) => void }>();

function getBus(): ClusterPubSubBus | null {
  return injectedBus ?? getClusterPubSubBus();
}

function getPodId(): string {
  return injectedPodId ?? getPodIdentity();
}

/** Test-only injection hook for deterministic multi-pod unit tests. */
export function setChannelClusterBusForTest(bus: ClusterPubSubBus | null, podId?: string | null): void {
  stopChannelClusterListener();
  injectedBus = bus;
  injectedPodId = podId ?? null;
}

export function stopChannelClusterListener(): void {
  try { unsubscribeRpc?.(); } catch { /* ignore */ }
  try { unsubscribeAck?.(); } catch { /* ignore */ }
  unsubscribeRpc = null;
  unsubscribeAck = null;
  pendingRpcAcks.clear();
  pendingDaemonBotTests.clear();
}

export async function dispatchLocalDaemonBotTest(
  serverId: string,
  botId: string,
  timeoutMs = CHANNEL_LIMITS.RPC_TIMEOUT_MS,
): Promise<ChannelBotTestAck | null> {
  const bridge = WsBridge.find(serverId);
  if (!bridge || !bridge.isDaemonConnected()) return null;

  const requestId = randomUUID();
  const resPromise = new Promise<ChannelBotTestAck>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingDaemonBotTests.delete(requestId);
      resolve({ ok: false, message: 'daemon_test_timeout' });
    }, timeoutMs);
    timer.unref?.();
    pendingDaemonBotTests.set(requestId, {
      botId,
      onResult: (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingDaemonBotTests.delete(requestId);
        resolve(res);
      },
    });
  });

  const sent = bridge.sendToDaemon(JSON.stringify({
    type: CHANNEL_WS_TYPES.TEST_BOT,
    requestId,
    botId,
  }));
  if (sent === false) {
    pendingDaemonBotTests.delete(requestId);
    return { ok: false, message: 'daemon_offline' };
  }
  return await resPromise;
}

export function resolveDaemonBotTestResult(
  botId: string,
  requestId: string,
  result: ChannelBotTestAck,
): boolean {
  const pending = pendingDaemonBotTests.get(requestId);
  if (!pending || pending.botId !== botId) return false;
  pending.onResult(result);
  return true;
}

async function handleRpcRequest(raw: string): Promise<void> {
  let req: ChannelClusterRpcRequest;
  try {
    req = JSON.parse(raw) as ChannelClusterRpcRequest;
  } catch {
    return;
  }
  if (!req || typeof req.requestId !== 'string' || typeof req.serverId !== 'string') return;
  if (req.originPodId === getPodId()) return;

  const bus = getBus();
  if (!bus) return;

  if (req.kind === 'ask_answer') {
    const bridge = WsBridge.find(req.serverId);
    if (!bridge || !bridge.isDaemonConnected()) return;
    const result = await bridge.dispatchAskAnswerAndAwaitAck(req.payload, { actorUserId: req.actorUserId });
    const ack: ChannelClusterRpcAck = {
      kind: 'ask_answer',
      originPodId: req.originPodId,
      requestId: req.requestId,
      result,
    };
    try { await bus.publish(CHANNEL_CLUSTER_RPC_ACK_CHANNEL, JSON.stringify(ack)); } catch { /* ignore */ }
    return;
  }

  if (req.kind === 'bot_test') {
    const localRes = await dispatchLocalDaemonBotTest(req.serverId, req.botId);
    if (!localRes) return;
    const ack: ChannelClusterRpcAck = {
      kind: 'bot_test',
      originPodId: req.originPodId,
      requestId: req.requestId,
      result: localRes,
    };
    try { await bus.publish(CHANNEL_CLUSTER_RPC_ACK_CHANNEL, JSON.stringify(ack)); } catch { /* ignore */ }
  }
}

function handleRpcAck(raw: string): void {
  let ack: ChannelClusterRpcAck;
  try {
    ack = JSON.parse(raw) as ChannelClusterRpcAck;
  } catch {
    return;
  }
  if (!ack || ack.originPodId !== getPodId() || typeof ack.requestId !== 'string') return;
  const pending = pendingRpcAcks.get(ack.requestId);
  if (!pending) return;
  pending.onAck(ack);
}

export async function startChannelClusterListener(): Promise<boolean> {
  if (unsubscribeRpc && unsubscribeAck) return true;
  const bus = getBus();
  if (!bus) return false;
  try {
    unsubscribeAck = await bus.subscribe(CHANNEL_CLUSTER_RPC_ACK_CHANNEL, (msg) => {
      handleRpcAck(msg);
    });
    unsubscribeRpc = await bus.subscribe(CHANNEL_CLUSTER_RPC_CHANNEL, (msg) => {
      void handleRpcRequest(msg).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'channel cluster rpc handler failed');
      });
    });
    return true;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to subscribe channel cluster RPC');
    stopChannelClusterListener();
    return false;
  }
}

export async function dispatchAskAnswerCluster(
  serverId: string,
  payload: Record<string, unknown>,
  opts: { actorUserId: string; timeoutMs?: number },
): Promise<ChannelAskAnswerAck> {
  const localBridge = WsBridge.find(serverId);
  if (localBridge?.isDaemonConnected()) {
    return localBridge.dispatchAskAnswerAndAwaitAck(payload, {
      actorUserId: opts.actorUserId,
      timeoutMs: opts.timeoutMs,
    });
  }

  const bus = getBus();
  if (!bus || !unsubscribeAck) {
    return { status: 'offline', error: 'daemon_offline' };
  }

  const requestId = randomUUID();
  const timeoutMs = Math.max(200, Math.min(opts.timeoutMs ?? CHANNEL_LIMITS.RPC_TIMEOUT_MS, 30_000));
  const ackPromise = new Promise<ChannelAskAnswerAck>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingRpcAcks.delete(requestId);
      resolve({ status: 'offline', error: 'cluster_ack_timeout' });
    }, timeoutMs);
    timer.unref?.();
    pendingRpcAcks.set(requestId, {
      onAck: (ack) => {
        if (ack.kind !== 'ask_answer' || settled) return;
        settled = true;
        clearTimeout(timer);
        pendingRpcAcks.delete(requestId);
        resolve(ack.result);
      },
    });
  });

  const req: ChannelClusterRpcRequest = {
    kind: 'ask_answer',
    originPodId: getPodId(),
    requestId,
    serverId,
    actorUserId: opts.actorUserId,
    payload,
  };
  try {
    await bus.publish(CHANNEL_CLUSTER_RPC_CHANNEL, JSON.stringify(req));
    return await ackPromise;
  } catch (err) {
    pendingRpcAcks.delete(requestId);
    return { status: 'send_failed', error: err instanceof Error ? err.message : String(err) };
  }
}

export async function dispatchDaemonBotTestCluster(
  serverId: string,
  botId: string,
  timeoutMs = CHANNEL_LIMITS.RPC_TIMEOUT_MS,
): Promise<ChannelBotTestAck> {
  const localRes = await dispatchLocalDaemonBotTest(serverId, botId, timeoutMs);
  if (localRes) return localRes;

  const bus = getBus();
  if (!bus || !unsubscribeAck) {
    return { ok: false, message: 'daemon_offline' };
  }

  const requestId = randomUUID();
  const ackPromise = new Promise<ChannelBotTestAck>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingRpcAcks.delete(requestId);
      resolve({ ok: false, message: 'daemon_offline' });
    }, timeoutMs);
    timer.unref?.();
    pendingRpcAcks.set(requestId, {
      onAck: (ack) => {
        if (ack.kind !== 'bot_test' || settled) return;
        settled = true;
        clearTimeout(timer);
        pendingRpcAcks.delete(requestId);
        resolve(ack.result);
      },
    });
  });

  const req: ChannelClusterRpcRequest = {
    kind: 'bot_test',
    originPodId: getPodId(),
    requestId,
    serverId,
    botId,
  };
  try {
    await bus.publish(CHANNEL_CLUSTER_RPC_CHANNEL, JSON.stringify(req));
    return await ackPromise;
  } catch (err) {
    pendingRpcAcks.delete(requestId);
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
