import {
  MOBILE_ASSISTANT_PUBSUB_CHANNEL,
  normalizeCommandId,
  normalizeDeviceId,
  type MobileAssistantResultPubSubMessage,
} from '../../../shared/mobile-assistant.js';
import type { ClusterPubSubBus } from '../enterprise-contract.js';
import { getClusterPubSubBus } from '../enterprise-host.js';
import logger from '../util/logger.js';

export interface MobileAssistantCommandOutcome {
  ok: boolean;
  data?: unknown;
  errorCode?: string;
  errorMessage?: string;
  completedAt: number;
}

interface PendingWaiter {
  userId: string;
  resolve: (outcome: MobileAssistantCommandOutcome | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const waiters = new Map<string, PendingWaiter>();
let clusterBus: ClusterPubSubBus | null = null;
let clusterUnsubscribe: (() => void | Promise<void>) | null = null;
let clusterPodId: string | null = null;

function resolveActiveBus(): ClusterPubSubBus | null {
  return clusterBus ?? getClusterPubSubBus();
}

function parsePubSubPayload(raw: string): MobileAssistantResultPubSubMessage | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const commandId = normalizeCommandId(rec.commandId);
    const deviceId = normalizeDeviceId(rec.deviceId);
    const userId = typeof rec.userId === 'string' ? rec.userId.trim() : '';
    if (!commandId || !deviceId || !userId || typeof rec.ok !== 'boolean') return null;
    const completedAt =
      typeof rec.completedAt === 'number' && Number.isFinite(rec.completedAt)
        ? Math.trunc(rec.completedAt)
        : Date.now();
    return {
      commandId,
      userId,
      deviceId,
      ok: rec.ok,
      ...(rec.data !== undefined ? { data: rec.data } : {}),
      ...(typeof rec.errorCode === 'string' ? { errorCode: rec.errorCode } : {}),
      ...(typeof rec.errorMessage === 'string' ? { errorMessage: rec.errorMessage } : {}),
      completedAt,
    };
  } catch {
    return null;
  }
}

function resolveLocalWaiter(msg: MobileAssistantResultPubSubMessage): boolean {
  const waiter = waiters.get(msg.commandId);
  if (!waiter) return false;
  // Strictly match owning userId so cross-user messages can never resolve a waiter.
  if (waiter.userId !== msg.userId) return false;
  waiters.delete(msg.commandId);
  clearTimeout(waiter.timer);
  waiter.resolve({
    ok: msg.ok,
    ...(msg.data !== undefined ? { data: msg.data } : {}),
    ...(msg.errorCode !== undefined ? { errorCode: msg.errorCode } : {}),
    ...(msg.errorMessage !== undefined ? { errorMessage: msg.errorMessage } : {}),
    completedAt: msg.completedAt,
  });
  return true;
}

/**
 * Subscribe this pod to cross-pod mobile assistant command completion events.
 */
export async function startMobileAssistantCluster(options: {
  bus?: ClusterPubSubBus | null;
  podId?: string | null;
} = {}): Promise<void> {
  await stopMobileAssistantCluster();
  clusterPodId = options.podId?.trim() || null;
  const bus = options.bus !== undefined ? options.bus : getClusterPubSubBus();
  clusterBus = bus;
  if (!bus) return;
  try {
    clusterUnsubscribe = await bus.subscribe(MOBILE_ASSISTANT_PUBSUB_CHANNEL, (payload) => {
      const parsed = parsePubSubPayload(payload);
      if (parsed) resolveLocalWaiter(parsed);
    });
  } catch (err) {
    logger.warn(
      { err, channel: MOBILE_ASSISTANT_PUBSUB_CHANNEL, podId: clusterPodId },
      'Failed to subscribe to mobile assistant cluster channel',
    );
    clusterUnsubscribe = null;
  }
}

export async function stopMobileAssistantCluster(): Promise<void> {
  const unsub = clusterUnsubscribe;
  clusterUnsubscribe = null;
  clusterBus = null;
  clusterPodId = null;
  if (unsub) {
    try {
      await unsub();
    } catch {
      // Best-effort teardown during shutdown.
    }
  }
}

export interface MobileAssistantWaitHandle {
  promise: Promise<MobileAssistantCommandOutcome | null>;
  cancel: () => void;
}

/**
 * Register a waiter before emitting WS/push wake signals so immediate device
 * replies cannot race ahead of the waiter registration.
 */
export function registerMobileAssistantWaiter(params: {
  commandId: string;
  userId: string;
  timeoutMs: number;
}): MobileAssistantWaitHandle {
  const existing = waiters.get(params.commandId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.resolve(null);
    waiters.delete(params.commandId);
  }
  let resolveFn: (outcome: MobileAssistantCommandOutcome | null) => void = () => {};
  const promise = new Promise<MobileAssistantCommandOutcome | null>((resolve) => {
    resolveFn = resolve;
  });
  const timer = setTimeout(() => {
    const active = waiters.get(params.commandId);
    if (!active) return;
    waiters.delete(params.commandId);
    active.resolve(null);
  }, Math.max(1, Math.trunc(params.timeoutMs)));
  timer.unref?.();
  waiters.set(params.commandId, {
    userId: params.userId,
    resolve: resolveFn,
    timer,
  });
  return {
    promise,
    cancel: () => {
      const active = waiters.get(params.commandId);
      if (!active || active.timer !== timer) return;
      waiters.delete(params.commandId);
      clearTimeout(timer);
      active.resolve(null);
    },
  };
}

/**
 * Resolve any waiter on this pod and broadcast completion across pods via pubsub.
 */
export async function publishMobileAssistantCommandResult(
  msg: MobileAssistantResultPubSubMessage,
): Promise<void> {
  resolveLocalWaiter(msg);
  const bus = resolveActiveBus();
  if (!bus) return;
  const serialized = JSON.stringify(msg);
  // Skip oversized payloads rather than failing an already-persisted DB completion.
  if (Buffer.byteLength(serialized, 'utf8') > 7_500) {
    // Send a compact wake stub without large result data; caller can fetch from DB if needed.
    const compact: MobileAssistantResultPubSubMessage = {
      commandId: msg.commandId,
      userId: msg.userId,
      deviceId: msg.deviceId,
      ok: msg.ok,
      ...(msg.errorCode !== undefined ? { errorCode: msg.errorCode } : {}),
      ...(msg.errorMessage !== undefined ? { errorMessage: msg.errorMessage } : {}),
      completedAt: msg.completedAt,
    };
    try {
      await bus.publish(MOBILE_ASSISTANT_PUBSUB_CHANNEL, JSON.stringify(compact));
    } catch (err) {
      logger.warn(
        { err, commandId: msg.commandId, podId: clusterPodId },
        'Failed to publish compact mobile assistant result over pubsub',
      );
    }
    return;
  }
  try {
    await bus.publish(MOBILE_ASSISTANT_PUBSUB_CHANNEL, serialized);
  } catch (err) {
    logger.warn(
      { err, commandId: msg.commandId, podId: clusterPodId },
      'Failed to publish mobile assistant result over pubsub',
    );
  }
}

export function resetMobileAssistantHubForTests(): void {
  for (const waiter of waiters.values()) {
    clearTimeout(waiter.timer);
    waiter.resolve(null);
  }
  waiters.clear();
}
