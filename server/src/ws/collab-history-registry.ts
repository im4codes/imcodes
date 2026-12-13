import {
  COLLAB_LIMITS,
  COLLAB_WS_MSG,
  collabUtf8ByteLength,
  isValidCollabHistoryKind,
  type CollabHistoryResponseFrame,
} from '../../../shared/cross-server-collab.js';

export type CollabHistoryRpcResult =
  | { ok: true; frame: CollabHistoryResponseFrame }
  | { ok: false; reason: 'abandoned' | 'timeout' };

interface PendingCollabHistory {
  targetServerId: string;
  generation: number;
  resolve: (result: CollabHistoryRpcResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingCollabHistory>();
let droppedResponses = 0;

export function collabHistoryRegistryStats(): { inFlight: number; droppedResponses: number } {
  return { inFlight: pending.size, droppedResponses };
}

export function validateCollabHistoryResponseFrame(
  raw: Record<string, unknown>,
): { ok: true; value: CollabHistoryResponseFrame } | { ok: false } {
  if (raw.type !== COLLAB_WS_MSG.HISTORY_RESPONSE) return { ok: false };
  const correlationId = typeof raw.correlationId === 'string' ? raw.correlationId.trim() : '';
  if (!correlationId || correlationId.length > COLLAB_LIMITS.MAX_ID_CHARS) return { ok: false };
  if (typeof raw.ok !== 'boolean') return { ok: false };
  if (raw.kind !== undefined && !isValidCollabHistoryKind(raw.kind)) return { ok: false };
  if (raw.sessionName !== undefined && typeof raw.sessionName !== 'string') return { ok: false };
  if (raw.error !== undefined && typeof raw.error !== 'string') return { ok: false };
  if (raw.message !== undefined && typeof raw.message !== 'string') return { ok: false };
  if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') return { ok: false };
  if (raw.messages !== undefined && !Array.isArray(raw.messages)) return { ok: false };
  if (raw.items !== undefined && !Array.isArray(raw.items)) return { ok: false };
  if (raw.events !== undefined && !Array.isArray(raw.events)) return { ok: false };
  if (collabUtf8ByteLength(JSON.stringify(raw)) > COLLAB_LIMITS.MAX_HISTORY_WIRE_BYTES) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      ...(raw as unknown as CollabHistoryResponseFrame),
      correlationId,
    },
  };
}

export function registerPendingCollabHistory(
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number = COLLAB_LIMITS.HISTORY_RPC_TIMEOUT_MS,
): Promise<CollabHistoryRpcResult> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pending.get(correlationId)?.timer === timer) pending.delete(correlationId);
      resolve({ ok: false, reason: 'timeout' });
    }, Math.max(1, deadlineMs));
    timer.unref?.();
    pending.set(correlationId, { targetServerId, generation, resolve, timer });
  });
}

export function resolvePendingCollabHistory(
  fromServerId: string,
  fromGeneration: number,
  response: CollabHistoryResponseFrame,
): boolean {
  const entry = pending.get(response.correlationId);
  if (!entry || entry.targetServerId !== fromServerId || entry.generation !== fromGeneration) {
    droppedResponses += 1;
    return false;
  }
  pending.delete(response.correlationId);
  clearTimeout(entry.timer);
  entry.resolve({ ok: true, frame: response });
  return true;
}

export function cancelPendingCollabHistory(correlationId: string): boolean {
  const entry = pending.get(correlationId);
  if (!entry) return false;
  pending.delete(correlationId);
  clearTimeout(entry.timer);
  entry.resolve({ ok: false, reason: 'abandoned' });
  return true;
}

function abandonCollabHistory(targetServerId: string, keepGeneration?: number): number {
  let abandoned = 0;
  for (const [id, entry] of pending) {
    if (entry.targetServerId === targetServerId && entry.generation !== keepGeneration) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason: 'abandoned' });
      abandoned += 1;
    }
  }
  return abandoned;
}

export function abandonCollabHistoryPriorGenerations(targetServerId: string, keepGeneration: number): number {
  return abandonCollabHistory(targetServerId, keepGeneration);
}

export function abandonAllCollabHistoryForTarget(targetServerId: string): number {
  return abandonCollabHistory(targetServerId);
}
