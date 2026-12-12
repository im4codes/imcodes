// Per-pod pending-RPC registry for MACHINE_EXEC (10.6). A relay request registers
// a pending entry keyed by correlationId and bound to the target server id + the
// target's WS connection generation at dispatch time. A MACHINE_EXEC_RESULT is
// accepted ONLY from that exact (serverId, generation) with a matching in-flight
// correlationId; everything else is dropped and counted. A new connection
// generation abandons all prior-generation pendings as `indeterminate`.
import type {
  MachineExecChunkFrame,
  MachineExecListResultFrame,
  MachineExecResultFrame,
  MachineExecStopResultFrame,
  RemoteExecOutputChunk,
  RemoteExecResult,
} from '../../../shared/remote-exec.js';

interface PendingSimple<T> {
  targetServerId: string;
  generation: number;
  resolve: (result: T | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

function registerSimple<T>(
  map: Map<string, PendingSimple<T>>,
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number,
): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (map.get(correlationId)?.timer === timer) map.delete(correlationId);
      resolve(null);
    }, deadlineMs);
    timer.unref?.();
    map.set(correlationId, { targetServerId, generation, resolve, timer });
  });
}

function resolveSimple<T>(
  map: Map<string, PendingSimple<T>>,
  fromServerId: string,
  fromGeneration: number,
  correlationId: string,
  result: T,
): boolean {
  const entry = map.get(correlationId);
  if (!entry || entry.targetServerId !== fromServerId || entry.generation !== fromGeneration) {
    return false;
  }
  map.delete(correlationId);
  clearTimeout(entry.timer);
  entry.resolve(result);
  return true;
}

function cancelSimple<T>(map: Map<string, PendingSimple<T>>, correlationId: string): boolean {
  const entry = map.get(correlationId);
  if (!entry) return false;
  map.delete(correlationId);
  clearTimeout(entry.timer);
  entry.resolve(null);
  return true;
}

const pendingList = new Map<string, PendingSimple<MachineExecListResultFrame>>();
const pendingStop = new Map<string, PendingSimple<MachineExecStopResultFrame>>();

export function registerPendingExecList(
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number,
): Promise<MachineExecListResultFrame | null> {
  return registerSimple(pendingList, targetServerId, correlationId, generation, deadlineMs);
}

export function resolvePendingExecList(
  fromServerId: string,
  fromGeneration: number,
  result: MachineExecListResultFrame,
): boolean {
  return resolveSimple(pendingList, fromServerId, fromGeneration, result.correlationId, result);
}

export function cancelPendingExecList(correlationId: string): boolean {
  return cancelSimple(pendingList, correlationId);
}

export function registerPendingExecStop(
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number,
): Promise<MachineExecStopResultFrame | null> {
  return registerSimple(pendingStop, targetServerId, correlationId, generation, deadlineMs);
}

export function resolvePendingExecStop(
  fromServerId: string,
  fromGeneration: number,
  result: MachineExecStopResultFrame,
): boolean {
  return resolveSimple(pendingStop, fromServerId, fromGeneration, result.correlationId, result);
}

export function cancelPendingExecStop(correlationId: string): boolean {
  return cancelSimple(pendingStop, correlationId);
}

interface PendingExec {
  targetServerId: string;
  generation: number;
  resolve: (result: RemoteExecResult | null) => void;
  onChunk?: (chunk: RemoteExecOutputChunk) => void;
  nextChunkSeq: number;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingExec>();
let droppedResults = 0;
let droppedChunks = 0;

/** Metrics accessor (diagnostics / tests). */
export function machineExecRegistryStats(): { inFlight: number; droppedResults: number; droppedChunks: number } {
  return { inFlight: pending.size, droppedResults, droppedChunks };
}

/**
 * Register a pending exec. Resolves with the node's result, or `null` if the
 * deadline elapses (→ the relay reports `dispatched_no_result` / indeterminate).
 */
export function registerPendingExec(
  targetServerId: string,
  correlationId: string,
  generation: number,
  deadlineMs: number,
  onChunk?: (chunk: RemoteExecOutputChunk) => void,
): Promise<RemoteExecResult | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pending.get(correlationId)?.timer === timer) pending.delete(correlationId);
      resolve(null);
    }, deadlineMs);
    timer.unref?.();
    pending.set(correlationId, { targetServerId, generation, resolve, onChunk, nextChunkSeq: 0, timer });
  });
}

/** Deliver one strictly ordered live fragment to the matching pending request. */
export function resolvePendingExecChunk(
  fromServerId: string,
  fromGeneration: number,
  frame: MachineExecChunkFrame,
): boolean {
  const entry = pending.get(frame.correlationId);
  if (!entry
    || entry.targetServerId !== fromServerId
    || entry.generation !== fromGeneration
    || frame.seq !== entry.nextChunkSeq) {
    droppedChunks++;
    return false;
  }
  entry.nextChunkSeq++;
  try {
    entry.onChunk?.({ seq: frame.seq, stream: frame.stream, chunk: frame.chunk });
  } catch {
    // A disconnected HTTP/MCP consumer must not corrupt the authoritative exec.
  }
  return true;
}

/**
 * Resolve a pending exec from a daemon result. Accepts ONLY when the correlationId
 * matches an in-flight entry AND the delivering connection's (serverId, generation)
 * equals the one the request was dispatched on. Returns true if delivered.
 */
export function resolvePendingExec(
  fromServerId: string,
  fromGeneration: number,
  result: MachineExecResultFrame,
): boolean {
  const correlationId = result.correlationId;
  const entry = pending.get(correlationId);
  if (!entry || entry.targetServerId !== fromServerId || entry.generation !== fromGeneration) {
    droppedResults++;
    return false;
  }
  pending.delete(correlationId);
  clearTimeout(entry.timer);
  // `RemoteExecResult` keeps the historical requestId field for route/MCP
  // consumers. The trusted wire identity is correlationId, so derive requestId
  // server-side rather than accepting a second caller-controlled identity.
  entry.resolve({ requestId: correlationId, ...result });
  return true;
}

/**
 * Cancel a single in-flight pending without delivering a result — used when the
 * relay could not actually hand the frame to the socket (send failed / offline /
 * generation changed between register and send). The awaiting relay treats a
 * `null` resolution as `not_dispatched` when it also knows the send never landed.
 * Idempotent: a no-op if the entry is already gone (e.g. deadline fired).
 */
export function cancelPendingExec(correlationId: string): boolean {
  const entry = pending.get(correlationId);
  if (!entry) return false;
  pending.delete(correlationId);
  clearTimeout(entry.timer);
  entry.resolve(null);
  return true;
}

/**
 * Abandon EVERY in-flight pending for a target regardless of generation — used on
 * revocation / forced disconnect. Each resolves to `null` so an exec that was
 * already sent surfaces as indeterminate (`dispatched_no_result`) rather than a
 * fabricated success/failure. Returns the number abandoned.
 */
export function abandonAllForTarget(targetServerId: string): number {
  let abandoned = 0;
  for (const [id, entry] of pending) {
    if (entry.targetServerId === targetServerId) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(null); // → dispatched_no_result (indeterminate)
      abandoned++;
    }
  }
  for (const map of [pendingList, pendingStop] as const) {
    for (const [id, entry] of map) {
      if (entry.targetServerId === targetServerId) {
        map.delete(id);
        clearTimeout(entry.timer);
        (entry.resolve as (v: null) => void)(null);
        abandoned++;
      }
    }
  }
  return abandoned;
}

/** Abandon all pendings for a target's prior generations (reconnect / disconnect). */
export function abandonPriorGenerations(targetServerId: string, keepGeneration: number): number {
  let abandoned = 0;
  for (const [id, entry] of pending) {
    if (entry.targetServerId === targetServerId && entry.generation !== keepGeneration) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(null); // → dispatched_no_result (indeterminate)
      abandoned++;
    }
  }
  for (const map of [pendingList, pendingStop] as const) {
    for (const [id, entry] of map) {
      if (entry.targetServerId === targetServerId && entry.generation !== keepGeneration) {
        map.delete(id);
        clearTimeout(entry.timer);
        (entry.resolve as (v: null) => void)(null);
        abandoned++;
      }
    }
  }
  return abandoned;
}
