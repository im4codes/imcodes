/**
 * Process-session idle-drain automation queue.
 *
 * Extracted from `command-handler.ts` to keep the host file shrink-only.
 * Cron entries (`cron:<scheduleId>:...`) are persisted in SQLite (`process_cron_queue`),
 * bound to `sessionInstanceId`/`runtimeEpoch`, ordered by occurrence timestamp
 * (`cronOrder`) so late older async preCheck callbacks never overwrite newer fires,
 * exempt from TTL expiry, and cancelled on stop/clear/remove/instance-replacement.
 * Non-cron process automation entries retain their lightweight in-memory behavior.
 */

import { extractCronExecutionId, extractCronScheduleId } from '../../shared/cron-types.js';
import { isServerLinkResyncStatePayload } from '../../shared/session-activity-types.js';
import type { SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { timelineEmitter } from './timeline-emitter.js';
import { notifyCronRecipientDelivered } from './cron-superseded-tracker.js';
import { getTransportQueueStore, type ProcessCronQueueRecord } from './transport-queue-store.js';

export const MAX_PROCESS_AUTOMATION_QUEUE_DEPTH = 50;
const MAX_PROCESS_PRE_WRITE_RETRIES = 3;

export interface ProcessAutomationQueueEntryOptions {
  commandId?: string;
  /** Comparable occurrence order timestamp (higher/newer wins on coalescing). */
  cronOrder?: number;
  /** Optional metadata persisted with durable cron entries for timeline card rendering. */
  userMessageMetadata?: Record<string, unknown>;
  /** Bound instance captured at enqueue time; mismatch cancels delivery. */
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | null;
  beforeTyping?: () => boolean;
  onBeforePtyWrite?: () => void;
  onBeforeFirstByte?: () => void;
  onBeforeDispatch?: () => void;
  onPreWriteError?: () => void;
  onTyped?: () => void;
  onAborted?: () => void;
  /** Called when an older queued cron entry is coalesced/replaced by a newer fire of the same job. */
  onSuperseded?: () => void;
}

export interface QueuedProcessAutomationMessage<TOptions extends ProcessAutomationQueueEntryOptions = ProcessAutomationQueueEntryOptions> {
  text: string;
  options?: TOptions;
  /** Bound session instance at enqueue time so same-name replacement never drains stale work. */
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | null;
  cronOrder?: number;
  /** True when restored from SQLite after daemon restart without live caller callbacks. */
  rehydrated?: boolean;
  /** Per-session clear generation captured when this entry was enqueued/rehydrated. */
  clearGen?: number;
  /** Set when cleared/cancelled so an in-flight shifted drain aborts before PTY write. */
  cancelled?: boolean;
  /** Bounded retry count after proven pre-write errors (e.g. ENOENT). */
  preWriteRetryCount?: number;
}

export interface ProcessAutomationQueueHost<TOptions extends ProcessAutomationQueueEntryOptions = ProcessAutomationQueueEntryOptions> {
  getSession: (sessionName: string) => SessionRecord | undefined;
  sendMessage: (sessionName: string, text: string, options?: TOptions) => Promise<boolean>;
}

export interface ProcessCronSupersededHookEvent {
  sessionName: string;
  commandId: string;
  executionId?: string;
}

export interface ProcessCronRecoveredDrainEvent {
  sessionName: string;
  commandId: string;
  scheduleId: string;
  executionId?: string;
}

export interface ProcessCronRecoveredDrainHandle {
  markDelivered?: () => void;
  cancel?: () => void;
}

export interface ProcessCronLifecycleHooks {
  onSuperseded?: (event: ProcessCronSupersededHookEvent) => void;
  onRecoveredDrain?: (event: ProcessCronRecoveredDrainEvent) => ProcessCronRecoveredDrainHandle | void;
}

const processAutomationQueues = new Map<string, QueuedProcessAutomationMessage<any>[]>();
const processQueueClearGen = new Map<string, number>();
const processAutomationDrainInFlight = new Set<string>();
const scheduledProcessAutomationDrains = new Set<string>();
let processAutomationHooksRegistered = false;
let activeHost: ProcessAutomationQueueHost<any> | null = null;
let cronLifecycleHooks: ProcessCronLifecycleHooks | null = null;

export function setProcessCronLifecycleHooks(hooks: ProcessCronLifecycleHooks | null): void {
  cronLifecycleHooks = hooks;
}

export function registerProcessAutomationQueueHost<TOptions extends ProcessAutomationQueueEntryOptions>(
  host: ProcessAutomationQueueHost<TOptions>,
): void {
  activeHost = host;
}

export function scheduleProcessAutomationDrain(
  sessionName: string,
  hostOverride?: ProcessAutomationQueueHost<any>,
): void {
  if (!processAutomationQueues.has(sessionName)) {
    // Lazily check SQLite so restart-recovered process cron items drain on first idle edge.
    try {
      const persisted = getTransportQueueStore().listProcessCron(sessionName);
      if (persisted.length === 0) return;
    } catch {
      return;
    }
  }
  if (scheduledProcessAutomationDrains.has(sessionName)) return;
  scheduledProcessAutomationDrains.add(sessionName);
  queueMicrotask(() => {
    scheduledProcessAutomationDrains.delete(sessionName);
    void drainProcessAutomationQueue(sessionName, hostOverride);
  });
}

export function ensureProcessAutomationQueueHooks<TOptions extends ProcessAutomationQueueEntryOptions>(
  host?: ProcessAutomationQueueHost<TOptions>,
): void {
  if (host) activeHost = host;
  if (processAutomationHooksRegistered) return;
  processAutomationHooksRegistered = true;
  if (typeof timelineEmitter.on === 'function') {
    timelineEmitter.on((e) => {
      if (
        e.type === 'session.state'
        && !isServerLinkResyncStatePayload(e.payload)
        && (e.payload as Record<string, unknown>).state === 'idle'
      ) {
        scheduleProcessAutomationDrain(e.sessionId);
      }
    });
  }
}

function matchesSessionInstance(
  item: Pick<QueuedProcessAutomationMessage<any>, 'sessionInstanceId' | 'runtimeEpoch'>,
  record: SessionRecord,
): boolean {
  if (item.sessionInstanceId && record.sessionInstanceId && item.sessionInstanceId !== record.sessionInstanceId) {
    return false;
  }
  if (item.sessionInstanceId && !record.sessionInstanceId) {
    return false;
  }
  if (item.runtimeEpoch && record.runtimeEpoch && item.runtimeEpoch !== record.runtimeEpoch) {
    return false;
  }
  return true;
}

function recordToQueuedMessage(row: ProcessCronQueueRecord): QueuedProcessAutomationMessage<any> {
  let userMessageMetadata: Record<string, unknown> | undefined;
  if (row.userMessageMetadataJson) {
    try {
      const parsed = JSON.parse(row.userMessageMetadataJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        userMessageMetadata = parsed as Record<string, unknown>;
      }
    } catch {
      userMessageMetadata = undefined;
    }
  }
  return {
    text: row.text,
    sessionInstanceId: row.sessionInstanceId,
    runtimeEpoch: row.runtimeEpoch,
    cronOrder: row.cronOrder,
    rehydrated: true,
    clearGen: processQueueClearGen.get(row.sessionName) ?? 0,
    options: {
      commandId: row.commandId,
      cronOrder: row.cronOrder,
      sessionInstanceId: row.sessionInstanceId,
      runtimeEpoch: row.runtimeEpoch,
      ...(userMessageMetadata ? { userMessageMetadata } : {}),
    },
  };
}

/** Merge any SQLite-persisted cron entries not yet present in the in-memory queue. */
function rehydrateProcessCronQueue(sessionName: string): void {
  let rows: ProcessCronQueueRecord[];
  try {
    rows = getTransportQueueStore().listProcessCron(sessionName);
  } catch (err) {
    logger.warn({ err, sessionName }, 'Failed reading persisted process cron queue');
    return;
  }
  if (rows.length === 0) return;
  let queue = processAutomationQueues.get(sessionName);
  if (!queue) {
    queue = [];
    processAutomationQueues.set(sessionName, queue);
  }
  const existingIds = new Set(queue.map((item) => item.options?.commandId).filter(Boolean));
  for (const row of rows) {
    if (existingIds.has(row.commandId)) continue;
    queue.push(recordToQueuedMessage(row));
    existingIds.add(row.commandId);
  }
}

export function rehydrateAllProcessCronQueues(): number {
  let rows: ProcessCronQueueRecord[];
  try {
    rows = getTransportQueueStore().listProcessCron();
  } catch {
    return 0;
  }
  let added = 0;
  for (const row of rows) {
    let queue = processAutomationQueues.get(row.sessionName);
    if (!queue) {
      queue = [];
      processAutomationQueues.set(row.sessionName, queue);
    }
    if (queue.some((item) => item.options?.commandId === row.commandId)) continue;
    queue.push(recordToQueuedMessage(row));
    added += 1;
  }
  return added;
}

function notifySuperseded(sessionName: string, commandId: string | undefined, executionId?: string | null): void {
  if (!commandId) return;
  try {
    cronLifecycleHooks?.onSuperseded?.({
      sessionName,
      commandId,
      executionId: executionId ?? extractCronExecutionId(commandId),
    });
  } catch (err) {
    logger.warn({ err, sessionName, commandId }, 'Process cron onSuperseded lifecycle hook threw');
  }
}

export async function drainProcessAutomationQueue(
  sessionName: string,
  hostOverride?: ProcessAutomationQueueHost<any>,
): Promise<void> {
  if (processAutomationDrainInFlight.has(sessionName)) return;
  rehydrateProcessCronQueue(sessionName);
  const queue = processAutomationQueues.get(sessionName);
  if (!queue || queue.length === 0) return;

  const host = hostOverride ?? activeHost;
  if (!host) return;
  const record = host.getSession(sessionName);
  if (!record) {
    processAutomationQueues.delete(sessionName);
    try {
      getTransportQueueStore().clearProcessCronForSession(sessionName);
    } catch {
      // Best-effort cleanup when session is gone.
    }
    for (const item of queue) {
      item.options?.onAborted?.();
    }
    return;
  }
  if (record.state === 'stopped') return;

  processAutomationDrainInFlight.add(sessionName);
  let currentNext: QueuedProcessAutomationMessage<any> | null = null;
  let retryAfterFinally = false;
  let retryEntry: QueuedProcessAutomationMessage<any> | null = null;
  let activeCancelRecovered: (() => void) | undefined;
  let activeOnPreWriteError: (() => void) | undefined;
  try {
    while (queue.length > 0) {
      retryAfterFinally = false;
      retryEntry = null;
      activeCancelRecovered = undefined;
      activeOnPreWriteError = undefined;
      const next = queue.shift()!;
      currentNext = next;
      const commandId = next.options?.commandId;
      const cronSchedule = extractCronScheduleId(commandId);
      if (!matchesSessionInstance(next, record)) {
        if (cronSchedule && commandId) {
          try { getTransportQueueStore().deleteProcessCron(sessionName, commandId); } catch {}
        }
        logger.info({ sessionName, commandId }, 'Dropping queued process automation message for replaced session instance');
        next.options?.onAborted?.();
        currentNext = null;
        continue;
      }
      if (next.options?.beforeTyping && !next.options.beforeTyping()) {
        if (cronSchedule && commandId) {
          try { getTransportQueueStore().deleteProcessCron(sessionName, commandId); } catch {}
        }
        next.options.onAborted?.();
        currentNext = null;
        continue;
      }
      let recoveredHandle: ProcessCronRecoveredDrainHandle | undefined;
      let recoveredSettled = false;
      const cancelRecoveredOnce = () => {
        if (recoveredSettled || !recoveredHandle) return;
        recoveredSettled = true;
        recoveredHandle.cancel?.();
      };
      const markRecoveredDeliveredOnce = () => {
        if (recoveredSettled || !recoveredHandle) return;
        recoveredSettled = true;
        recoveredHandle.markDelivered?.();
      };
      const shouldRecoverCommandResult = Boolean(
        cronSchedule
        && commandId
        && next.rehydrated
        && next.options?.userMessageMetadata?.cronRun,
      );
      if (shouldRecoverCommandResult && cronSchedule && commandId) {
        try {
          const maybeHandle = cronLifecycleHooks?.onRecoveredDrain?.({
            sessionName,
            commandId,
            scheduleId: cronSchedule,
            executionId: extractCronExecutionId(commandId),
          });
          if (maybeHandle) {
            recoveredHandle = maybeHandle;
            activeCancelRecovered = cancelRecoveredOnce;
          }
        } catch (err) {
          logger.warn({ err, sessionName, commandId }, 'Process cron onRecoveredDrain hook threw');
        }
      }
      const entryClearGen = next.clearGen ?? (processQueueClearGen.get(sessionName) ?? 0);
      let claimedRow: ProcessCronQueueRecord | null = null;
      const isInstanceAndClearValid = (): boolean => {
        if (next.cancelled) return false;
        if ((processQueueClearGen.get(sessionName) ?? 0) !== entryClearGen) return false;
        const live = host.getSession(sessionName);
        if (!live || live.state === 'stopped') return false;
        return matchesSessionInstance(next, live);
      };
      const origBeforeTyping = next.options?.beforeTyping;
      const origOnBeforePtyWrite = next.options?.onBeforePtyWrite;
      const origOnBeforeFirstByte = next.options?.onBeforeFirstByte;
      const origOnBeforeDispatch = next.options?.onBeforeDispatch;
      const origOnPreWriteError = next.options?.onPreWriteError;
      activeOnPreWriteError = origOnPreWriteError;
      const origOnTyped = next.options?.onTyped;
      const validateAndClaimForDispatch = () => {
        if (!isInstanceAndClearValid()) {
          throw new Error(`process cron cancelled or session replaced before terminal dispatch for ${sessionName}`);
        }
        if (cronSchedule && commandId && !claimedRow) {
          claimedRow = getTransportQueueStore().claimProcessCronForWrite(sessionName, commandId);
          if (!claimedRow) {
            throw new Error(`process cron already claimed or removed before terminal dispatch for ${sessionName}`);
          }
        }
      };
      const sendOptions = {
        ...next.options,
        beforeTyping: () => {
          if (!isInstanceAndClearValid()) return false;
          if (cronSchedule && commandId && !claimedRow) {
            try {
              if (!getTransportQueueStore().getProcessCron(sessionName, commandId)) return false;
            } catch {
              return false;
            }
          }
          if (origBeforeTyping && !origBeforeTyping()) return false;
          return true;
        },
        onBeforePtyWrite: () => {
          if (!isInstanceAndClearValid()) {
            throw new Error(`process cron cancelled or session replaced before PTY write for ${sessionName}`);
          }
          if (cronSchedule && commandId && !claimedRow) {
            try {
              if (!getTransportQueueStore().getProcessCron(sessionName, commandId)) {
                throw new Error(`process cron already removed or superseded before PTY write for ${sessionName}`);
              }
            } catch (err) {
              throw err instanceof Error ? err : new Error(String(err));
            }
          }
          origOnBeforePtyWrite?.();
        },
        onBeforeDispatch: () => {
          validateAndClaimForDispatch();
          origOnBeforeDispatch?.();
        },
        onBeforeFirstByte: () => {
          if (!claimedRow) {
            validateAndClaimForDispatch();
          }
          origOnBeforeFirstByte?.();
        },
        onPreWriteError: () => {
          let canRetry = false;
          let supersededByNewer = false;
          let supersededCommandId = commandId;
          let supersededExecutionId: string | null | undefined = extractCronExecutionId(commandId);
          if (claimedRow) {
            const rowToRestore = claimedRow;
            claimedRow = null;
            if (isInstanceAndClearValid()) {
              try {
                const res = getTransportQueueStore().restoreProcessCron(rowToRestore);
                if (res.supersededByNewer) {
                  supersededByNewer = true;
                  supersededCommandId = rowToRestore.commandId;
                  supersededExecutionId = rowToRestore.executionId;
                } else if (res.restored) {
                  canRetry = true;
                }
              } catch (restoreErr) {
                logger.warn({ err: restoreErr, sessionName, commandId }, 'Failed restoring process cron row after pre-write error');
              }
            }
          } else if (cronSchedule && commandId && isInstanceAndClearValid()) {
            // Unclaimed pre-write failure (e.g. tmux probe or paste-buffer prep threw before dispatch):
            // retry under the same bounded policy while the row remains persisted for this instance.
            try {
              if (getTransportQueueStore().getProcessCron(sessionName, commandId)) {
                canRetry = true;
              }
            } catch (lookupErr) {
              logger.warn({ err: lookupErr, sessionName, commandId }, 'Failed checking process cron row after pre-claim error');
            }
          }

          if (supersededByNewer) {
            cancelRecoveredOnce();
            origOnPreWriteError?.();
            notifySuperseded(sessionName, supersededCommandId, supersededExecutionId);
            return;
          }

          if (canRetry) {
            const nextRetryCount = (next.preWriteRetryCount ?? 0) + 1;
            if (nextRetryCount <= MAX_PROCESS_PRE_WRITE_RETRIES) {
              let q = processAutomationQueues.get(sessionName);
              if (!q) {
                q = [];
                processAutomationQueues.set(sessionName, q);
              }
              const preservedOptions = (recoveredHandle?.markDelivered || recoveredHandle?.cancel)
                ? {
                    ...next.options,
                    onTyped: () => {
                      origOnTyped?.();
                      markRecoveredDeliveredOnce();
                    },
                    onAborted: () => {
                      cancelRecoveredOnce();
                      next.options?.onAborted?.();
                    },
                    onSuperseded: () => {
                      cancelRecoveredOnce();
                      next.options?.onSuperseded?.();
                    },
                  }
                : next.options;
              const requeued: QueuedProcessAutomationMessage<any> = {
                ...next,
                rehydrated: false,
                preWriteRetryCount: nextRetryCount,
                options: preservedOptions,
              };
              q.unshift(requeued);
              retryAfterFinally = true;
              retryEntry = requeued;
              // Defer caller pre-write rollback/authority settlement until a terminal outcome.
              return;
            }
          }

          origOnPreWriteError?.();
        },
        onTyped: () => {
          if (cronSchedule && commandId) {
            notifyCronRecipientDelivered(sessionName, commandId);
          }
          origOnTyped?.();
          markRecoveredDeliveredOnce();
        },
      };
      let delivered = false;
      try {
        delivered = await host.sendMessage(sessionName, next.text, sendOptions);
      } catch (sendErr) {
        if (!retryAfterFinally) cancelRecoveredOnce();
        // Keep a restored pre-write row if it was put back; otherwise ensure no stale row lingers on hard errors.
        if (cronSchedule && commandId && !claimedRow && !retryAfterFinally && !isInstanceAndClearValid()) {
          try { getTransportQueueStore().deleteProcessCron(sessionName, commandId); } catch {}
        }
        throw sendErr;
      }
      currentNext = null;
      if (!delivered) {
        if (!retryAfterFinally) cancelRecoveredOnce();
        if (cronSchedule && commandId && !claimedRow && !retryAfterFinally) {
          try { getTransportQueueStore().deleteProcessCron(sessionName, commandId); } catch {}
        }
        if (retryAfterFinally) break;
        next.options?.onAborted?.();
        continue;
      }
      if (cronSchedule && commandId && !claimedRow) {
        try { getTransportQueueStore().deleteProcessCron(sessionName, commandId); } catch {}
      }
      break; // Deliver one queued turn per idle transition.
    }
  } catch (err) {
    if (!retryAfterFinally) {
      activeCancelRecovered?.();
      currentNext?.options?.onAborted?.();
    }
    logger.warn({ err, sessionName }, 'Failed to deliver queued process automation message');
  } finally {
    processAutomationDrainInFlight.delete(sessionName);
    if (queue.length === 0 && processAutomationQueues.get(sessionName) === queue) {
      processAutomationQueues.delete(sessionName);
    }
    const pendingRetryEntry = retryEntry as QueuedProcessAutomationMessage<any> | null;
    if (retryAfterFinally && pendingRetryEntry) {
      const liveState = host.getSession(sessionName)?.state;
      const cancelRecovered = activeCancelRecovered as (() => void) | undefined;
      const onPreWriteErr = activeOnPreWriteError as (() => void) | undefined;
      if (!pendingRetryEntry.cancelled && liveState === 'idle') {
        scheduleProcessAutomationDrain(sessionName, hostOverride);
      } else if (pendingRetryEntry.cancelled) {
        cancelRecovered?.();
        if (liveState === 'idle' && processAutomationQueues.has(sessionName)) {
          scheduleProcessAutomationDrain(sessionName, hostOverride);
        }
      } else if (!liveState || liveState === 'stopped') {
        pendingRetryEntry.cancelled = true;
        onPreWriteErr?.();
        if (pendingRetryEntry.options?.onAborted) {
          pendingRetryEntry.options.onAborted();
        } else {
          cancelRecovered?.();
        }
      }
    }
  }
}

/**
 * Enqueue a process automation message without TTL expiry.
 * Canonical cron entries (`cron:<scheduleId>:...`) persist durably in SQLite,
 * bind to the live `sessionInstanceId`/`runtimeEpoch`, and compare `cronOrder`
 * so a late older async callback never replaces a newer pending fire.
 */
export function enqueueProcessAutomationMessage<TOptions extends ProcessAutomationQueueEntryOptions>(
  sessionName: string,
  text: string,
  options: TOptions | undefined,
  host: ProcessAutomationQueueHost<TOptions>,
): { depth: number; supersededCount: number; staleCronSuperseded?: boolean } {
  ensureProcessAutomationQueueHooks(host);
  const record = host.getSession(sessionName);
  const sessionInstanceId = options?.sessionInstanceId !== undefined
    ? options.sessionInstanceId
    : (record?.sessionInstanceId ?? null);
  const runtimeEpoch = options?.runtimeEpoch !== undefined
    ? options.runtimeEpoch
    : (record?.runtimeEpoch ?? null);
  const cronSchedule = extractCronScheduleId(options?.commandId);
  const cronOrder = typeof options?.cronOrder === 'number' && Number.isFinite(options.cronOrder)
    ? options.cronOrder
    : Date.now();

  if (cronSchedule) {
    rehydrateProcessCronQueue(sessionName);
  }

  let queue = processAutomationQueues.get(sessionName);
  if (!queue) {
    queue = [];
    processAutomationQueues.set(sessionName, queue);
  }

  // Persist cron entries atomically FIRST: if SQLite fails, throw so callers never confirm durable receipt.
  let dbSuperseded: Array<{ commandId: string; executionId: string | null }> = [];
  if (cronSchedule && options?.commandId) {
    const res = getTransportQueueStore().enqueueProcessCron({
      sessionName,
      commandId: options.commandId,
      scheduleId: cronSchedule,
      executionId: extractCronExecutionId(options.commandId) ?? null,
      sessionInstanceId,
      runtimeEpoch,
      cronOrder,
      text,
      userMessageMetadataJson: options.userMessageMetadata ? JSON.stringify(options.userMessageMetadata) : null,
      now: Date.now(),
    });
    if (res.staleCronSuperseded) {
      try { options.onSuperseded?.(); } catch (err) {
        logger.warn({ err, sessionName, commandId: options.commandId }, 'Process automation queue onSuperseded callback threw');
      }
      notifySuperseded(sessionName, options.commandId, extractCronExecutionId(options.commandId));
      return { depth: queue.length, supersededCount: 0, staleCronSuperseded: true };
    }
    dbSuperseded = res.superseded;
  } else if (cronSchedule) {
    const hasNewer = queue.some((item) => (
      extractCronScheduleId(item.options?.commandId) === cronSchedule
      && (typeof item.cronOrder === 'number' ? item.cronOrder : 0) > cronOrder
    ));
    if (hasNewer) {
      try { options?.onSuperseded?.(); } catch {}
      return { depth: queue.length, supersededCount: 0, staleCronSuperseded: true };
    }
  }

  const superseded: QueuedProcessAutomationMessage<any>[] = [];
  if (cronSchedule) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (extractCronScheduleId(queue[i]?.options?.commandId) === cronSchedule) {
        const [removed] = queue.splice(i, 1);
        if (removed) {
          removed.cancelled = true;
          superseded.push(removed);
        }
      }
    }
  }
  if (queue.length >= MAX_PROCESS_AUTOMATION_QUEUE_DEPTH) {
    const evictIdx = queue.findIndex((item) => !extractCronScheduleId(item.options?.commandId));
    if (evictIdx >= 0) {
      const [evicted] = queue.splice(evictIdx, 1);
      evicted?.options?.onAborted?.();
    } else {
      if (cronSchedule && options?.commandId) {
        try { getTransportQueueStore().deleteProcessCron(sessionName, options.commandId); } catch {}
      }
      throw new Error(`process automation queue full for ${sessionName} (${MAX_PROCESS_AUTOMATION_QUEUE_DEPTH})`);
    }
  }
  queue.push({
    text,
    options,
    sessionInstanceId,
    runtimeEpoch,
    cronOrder,
    clearGen: processQueueClearGen.get(sessionName) ?? 0,
  });
  const notifiedIds = new Set<string>();
  for (const old of superseded) {
    try {
      old.options?.onSuperseded?.();
    } catch (err) {
      logger.warn({ err, sessionName, commandId: old.options?.commandId }, 'Process automation queue onSuperseded callback threw');
    }
    const oldCmdId = old.options?.commandId;
    if (oldCmdId) {
      notifiedIds.add(oldCmdId);
      notifySuperseded(sessionName, oldCmdId);
    }
  }
  for (const row of dbSuperseded) {
    if (!notifiedIds.has(row.commandId)) {
      notifySuperseded(sessionName, row.commandId, row.executionId);
    }
  }
  return { depth: queue.length, supersededCount: Math.max(superseded.length, dbSuperseded.length) };
}

/** Discard all queued process automation & persisted cron entries for a stopped/cleared/removed session. */
export function clearProcessAutomationQueue(sessionName: string, reason = 'stopped'): number {
  processQueueClearGen.set(sessionName, (processQueueClearGen.get(sessionName) ?? 0) + 1);
  const queue = processAutomationQueues.get(sessionName) ?? [];
  processAutomationQueues.delete(sessionName);
  scheduledProcessAutomationDrains.delete(sessionName);
  let dbCleared = 0;
  try {
    dbCleared = getTransportQueueStore().clearProcessCronForSession(sessionName).length;
  } catch (err) {
    logger.warn({ err, sessionName, reason }, 'Failed clearing persisted process cron queue');
  }
  for (const item of queue) {
    item.cancelled = true;
    try {
      item.options?.onAborted?.();
    } catch (err) {
      logger.warn({ err, sessionName, reason }, 'Process automation queue onAborted callback threw');
    }
  }
  return Math.max(queue.length, dbCleared);
}

export function hasProcessAutomationQueuePending(sessionName: string): boolean {
  return (processAutomationQueues.get(sessionName)?.length ?? 0) > 0
    || processAutomationDrainInFlight.has(sessionName);
}

export function getProcessAutomationQueueDepth(sessionName: string): number {
  rehydrateProcessCronQueue(sessionName);
  return processAutomationQueues.get(sessionName)?.length ?? 0;
}

export function clearProcessAutomationQueuesForTest(): void {
  processAutomationQueues.clear();
  processQueueClearGen.clear();
  processAutomationDrainInFlight.clear();
  scheduledProcessAutomationDrains.clear();
}
