import type {
  ExternalMcpResultFrame,
  ExternalMcpResultPayload,
} from '../../../shared/external-mcp.js';

interface PendingExternalMcp {
  targetServerId: string;
  generation: number;
  resolve: (result: ExternalMcpResultPayload | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingExternalMcp>();
let droppedResults = 0;

export function externalMcpRegistryStats(): { inFlight: number; droppedResults: number } {
  return { inFlight: pending.size, droppedResults };
}

export function registerPendingExternalMcp(
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number,
): Promise<ExternalMcpResultPayload | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pending.get(correlationId)?.timer === timer) pending.delete(correlationId);
      resolve(null);
    }, deadlineMs);
    timer.unref?.();
    pending.set(correlationId, { targetServerId, generation, resolve, timer });
  });
}

export function resolvePendingExternalMcp(
  fromServerId: string,
  fromGeneration: number,
  result: ExternalMcpResultFrame,
): boolean {
  const entry = pending.get(result.correlationId);
  if (!entry || entry.targetServerId !== fromServerId || entry.generation !== fromGeneration) {
    droppedResults++;
    return false;
  }
  pending.delete(result.correlationId);
  clearTimeout(entry.timer);
  const { type: _type, ...payload } = result;
  entry.resolve(payload);
  return true;
}

export function cancelPendingExternalMcp(correlationId: string): boolean {
  const entry = pending.get(correlationId);
  if (!entry) return false;
  pending.delete(correlationId);
  clearTimeout(entry.timer);
  entry.resolve(null);
  return true;
}

function abandonExternalMcp(targetServerId: string, keepGeneration?: number): number {
  let abandoned = 0;
  for (const [id, entry] of pending) {
    if (entry.targetServerId === targetServerId && entry.generation !== keepGeneration) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(null);
      abandoned++;
    }
  }
  return abandoned;
}

export function abandonExternalMcpPriorGenerations(targetServerId: string, keepGeneration: number): number {
  return abandonExternalMcp(targetServerId, keepGeneration);
}

/** Abandon every already-dispatched request when the target node disconnects or execution stops. */
export function abandonAllExternalMcpForTarget(targetServerId: string): number {
  return abandonExternalMcp(targetServerId);
}
