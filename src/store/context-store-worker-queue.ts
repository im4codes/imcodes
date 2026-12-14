import { performance } from 'node:perf_hooks';
import type { ContextStoreRpcPriority } from '../../shared/context-store-rpc.js';

export interface ContextStoreQueueSchedulerOptions<T> {
  execute: (req: T) => void;
  maxRequestsPerDrainSlice?: number;
  maxDrainSliceMs?: number;
  now?: () => number;
  schedule?: (fn: () => void) => void;
}

export interface ContextStoreQueueScheduler<T> {
  enqueue: (priority: ContextStoreRpcPriority, req: T) => void;
  hasQueued: () => boolean;
  totalQueued: () => number;
  drain: () => void;
}

/**
 * Priority-aware bounded-slice scheduler for context-store worker requests.
 * High and normal requests always preempt low requests, even when a drain slice
 * yields early on the time budget (`maxDrainSliceMs`).
 */
export function createContextStoreQueueScheduler<T>(
  options: ContextStoreQueueSchedulerOptions<T>,
): ContextStoreQueueScheduler<T> {
  const maxRequestsPerSlice = options.maxRequestsPerDrainSlice ?? 32;
  const maxSliceMs = options.maxDrainSliceMs ?? 8;
  const now = options.now ?? (() => performance.now());
  const schedule = options.schedule ?? ((fn) => { setImmediate(fn); });

  const queues: Record<ContextStoreRpcPriority, T[]> = {
    high: [],
    normal: [],
    low: [],
  };
  let draining = false;

  function hasQueued(): boolean {
    return queues.high.length > 0 || queues.normal.length > 0 || queues.low.length > 0;
  }

  function totalQueued(): number {
    return queues.high.length + queues.normal.length + queues.low.length;
  }

  function scheduleDrain(): void {
    if (draining) return;
    draining = true;
    schedule(drain);
  }

  function drain(): void {
    let processed = 0;
    const sliceStart = now();
    for (; processed < maxRequestsPerSlice;) {
      const req = queues.high.shift() ?? queues.normal.shift();
      if (!req) break;
      options.execute(req);
      processed += 1;
      if (now() - sliceStart >= maxSliceMs && hasQueued()) break;
    }
    // Any remaining high/normal work MUST preempt low work across slice yields,
    // regardless of whether the slice ended on request count or time budget.
    if (queues.high.length > 0 || queues.normal.length > 0) {
      draining = false;
      scheduleDrain();
      return;
    }
    const low = queues.low.shift();
    if (low) options.execute(low);

    draining = false;
    if (hasQueued()) scheduleDrain();
  }

  return {
    enqueue(priority: ContextStoreRpcPriority, req: T): void {
      queues[priority].push(req);
      scheduleDrain();
    },
    hasQueued,
    totalQueued,
    drain,
  };
}
