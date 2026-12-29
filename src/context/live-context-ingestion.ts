import { createHash } from 'node:crypto';
import type { ContextTargetRef, LocalContextEvent } from '../../shared/context-types.js';
import type { TimelineEvent } from '../daemon/timeline-event.js';
import { isUserDeletedTimelineEvent, preferTimelineEvent } from '../shared/timeline/merge.js';
import { QUICK_COLLAB_TIMELINE_EVENTS } from '../../shared/quick-collab-agents.js';
import type { SessionRecord } from '../store/session-store.js';
import { ContextStoreError, getContextStoreClient } from '../store/context-store-worker-client.js';
import { CONTEXT_STORE_RPC_ERROR, CONTEXT_STORE_RPC_SELF_HEAL, CONTEXT_STORE_RPC_TIMEOUT_MS } from '../../shared/context-store-rpc.js';
import type { TransportContextBootstrap } from '../agent/runtime-context-bootstrap.js';
import { MaterializationCoordinator, type MaterializationCoordinatorOptions } from './materialization-coordinator.js';
import { isMemoryNoiseTurn } from '../../shared/memory-noise-patterns.js';
import { createMemoryConfigResolver, rememberMemoryConfigProjectDir } from './memory-config-resolver.js';
import { scheduleMarkdownMemoryIngest } from './md-ingest-worker.js';
import { subscribeRuntimeMemoryCacheInvalidation } from './runtime-memory-cache-bus.js';
import { serializeContextTarget } from './context-keys.js';
import { incrementCounter } from '../util/metrics.js';
import { createConcurrencyGate } from '../util/concurrency.js';
import { isSessionModelSwitchCommandText } from '../../shared/session-control-commands.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import { flushPendingMemoryShortRefsIfEnabled } from './memory-short-ref.js';
import { listConnectedProviderIds } from '../agent/provider-registry.js';

const BOOTSTRAP_CACHE_MS = 30_000;
const INGEST_RETRY_BUFFER_MAX_EVENTS = 256;
/**
 * Wall-clock TTL for a buffered retry entry. INVARIANT (audit H-A): this MUST
 * outlast a full worker self-heal outage, else an event buffered at the START of
 * an outage is TTL-dropped just as the worker recovers — systematic ingest loss
 * across a single self-heal cycle. Worst-case outage from a hung worker = up to
 * `consecutiveTimeoutsBeforeRespawn` awaited R4 timeouts (the longest tier)
 * BEFORE the watchdog respawns + the respawn cooldown it then holds + warmup.
 * Derive it from the self-heal constants (NOT a bare literal) so the invariant
 * cannot silently regress if the cooldown is retuned. Was previously a bare
 * `60_000` === `respawnCooldownMs`, which violated this invariant.
 */
export const INGEST_RETRY_WALL_CLOCK_TTL_MS =
  CONTEXT_STORE_RPC_SELF_HEAL.respawnCooldownMs
  + CONTEXT_STORE_RPC_SELF_HEAL.consecutiveTimeoutsBeforeRespawn * CONTEXT_STORE_RPC_TIMEOUT_MS.r4Background
  + 30_000;
const INGEST_RETRY_BACKOFF_BASE_MS = 250;
const INGEST_RETRY_BACKOFF_MAX_MS = 5_000;
const INGEST_RETRY_DRAIN_MAX_SESSIONS_CONCURRENT = 8;

type FlushRetryBufferResult = { status: 'drained' } | { status: 'blocked'; error: unknown };

interface PreparedTimelineIngest {
  event: TimelineEvent;
  target: ContextTargetRef;
  mapped: Pick<LocalContextEvent, 'eventType' | 'content' | 'metadata'>;
  createdAt: number;
  stableEventId: string;
}

type PreparedTimelineAction =
  | { kind: 'ingest'; prepared: PreparedTimelineIngest }
  | { kind: 'prepare'; event: TimelineEvent; scheduleMarkdownIngest: boolean }
  | { kind: 'idle'; event: TimelineEvent; target: ContextTargetRef }
  | { kind: 'toolEvidence'; event: TimelineEvent; target: ContextTargetRef; filteredReason: 'hidden' | 'error' | null }
  | { kind: 'noop'; event: TimelineEvent };

type RetryableTimelineAction = Exclude<PreparedTimelineAction, { kind: 'noop' }>;

export type LiveContextMaterializationAdmissionReason = 'shutdown' | 'upgrade-pending' | 'test-reset';

let materializationAdmissionClosedReason: LiveContextMaterializationAdmissionReason | null = null;
let activeLiveContextIngestion: LiveContextIngestion | null = null;

export function registerActiveLiveContextIngestion(instance: LiveContextIngestion | null): void {
  activeLiveContextIngestion = instance;
}

/**
 * Best-effort final flush for a session being closed/archived so short 1–4
 * event sessions never lose context to idle gating.
 */
export async function flushActiveSessionContextForClose(sessionName: string, now = Date.now()): Promise<boolean> {
  const instance = activeLiveContextIngestion;
  if (!instance || !isMemoryDaemonEnabled()) return false;
  return instance.flushSessionTargetForClose(sessionName, now);
}

export function closeLiveContextMaterializationAdmission(reason: LiveContextMaterializationAdmissionReason): void {
  materializationAdmissionClosedReason = reason;
}

export function reopenLiveContextMaterializationAdmission(): void {
  materializationAdmissionClosedReason = null;
}

export function isLiveContextMaterializationAdmissionOpen(): boolean {
  return materializationAdmissionClosedReason === null;
}

export interface LiveContextIngestionOptions extends MaterializationCoordinatorOptions {
  sessionLookup: (sessionName: string) => SessionRecord | undefined;
  sessionLister?: () => SessionRecord[];
  resolveBootstrap: (record: SessionRecord) => Promise<TransportContextBootstrap>;
  shouldIngestTimelineEvent?: (event: TimelineEvent, session: SessionRecord) => boolean;
  onError?: (error: unknown, event: TimelineEvent) => void;
}

interface GetBootstrapOptions {
  scheduleMarkdownIngest?: boolean;
}

type BootstrapCacheEntry = {
  recordUpdatedAt: number;
  expiresAt: number;
  value: TransportContextBootstrap;
};

interface ActionClosingRef {
  closing: boolean;
}

interface BufferedTimelineEvent {
  action: RetryableTimelineAction;
  closingRef: ActionClosingRef;
  firstEnqueuedAt: number;
  nextAttemptAt: number;
  backoffMs: number;
  lastError: unknown;
}

function contextStoreBackgroundErrorCode(error: unknown): string | undefined {
  return error instanceof ContextStoreError
    ? error.code
    : error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
}

function isRetryableContextStoreBackgroundError(error: unknown): boolean {
  const code = contextStoreBackgroundErrorCode(error);
  return code === CONTEXT_STORE_RPC_ERROR.unavailable
    || code === CONTEXT_STORE_RPC_ERROR.timeout
    || code === CONTEXT_STORE_RPC_ERROR.workerError
    || code === CONTEXT_STORE_RPC_ERROR.workerExit
    || code === CONTEXT_STORE_RPC_ERROR.overloaded;
}

export class LiveContextIngestion {
  readonly coordinator: MaterializationCoordinator;

  private readonly sessionLookup: LiveContextIngestionOptions['sessionLookup'];
  private readonly resolveBootstrap: LiveContextIngestionOptions['resolveBootstrap'];
  private readonly shouldIngestTimelineEvent?: LiveContextIngestionOptions['shouldIngestTimelineEvent'];
  private readonly onError?: LiveContextIngestionOptions['onError'];
  private readonly sessionWork = new Map<string, Promise<void>>();
  private readonly bootstrapCache = new Map<string, BootstrapCacheEntry>();
  private readonly retryBuffer = new Map<string, BufferedTimelineEvent[]>();
  private readonly retryDrainTimers = new Map<string, NodeJS.Timeout>();
  private readonly inFlightSessionActions = new Map<string, Set<ActionClosingRef>>();
  private shutdownStarted = false;
  private disposed = false;
  private readonly unsubscribeCacheInvalidation: () => void;

  constructor(options: LiveContextIngestionOptions) {
    const memoryConfigResolver = options.memoryConfigResolver ?? (options.memoryConfig ? undefined : createMemoryConfigResolver({
      projectDirResolver: (_namespace, target) => {
        const sessionName = target?.kind === 'session' ? target.sessionName : undefined;
        return sessionName ? options.sessionLookup(sessionName)?.projectDir : undefined;
      },
      fallbackCwd: options.memoryConfigCwd,
    }));
    this.coordinator = new MaterializationCoordinator({
      ...options,
      ...(memoryConfigResolver ? { memoryConfigResolver } : {}),
      resolveUsageContext: options.resolveUsageContext ?? ((target) => {
        const sessionRecord = target.sessionName ? options.sessionLookup(target.sessionName) : undefined;
        const targetProjectDir = sessionRecord?.projectDir;
        const activeSessions = (options.sessionLister?.() ?? [])
          .filter((record) =>
            record.state !== 'stopped'
            && !isKnownTestSessionLike(record)
            && !record.executionCloneMetadata)
          .sort((a, b) => {
            const aSameProject = targetProjectDir && a.projectDir === targetProjectDir ? 1 : 0;
            const bSameProject = targetProjectDir && b.projectDir === targetProjectDir ? 1 : 0;
            if (aSameProject !== bSameProject) return bSameProject - aSameProject;
            return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
          });
        const availableBackends = listConnectedProviderIds();
        return {
          sessionAgentType: sessionRecord?.agentType,
          activeSessionAgentTypes: activeSessions.map((record) => record.agentType),
          ...(availableBackends.length > 0 ? { availableBackends } : {}),
        };
      }),
    });
    this.sessionLookup = options.sessionLookup;
    this.resolveBootstrap = options.resolveBootstrap;
    this.shouldIngestTimelineEvent = options.shouldIngestTimelineEvent;
    this.onError = options.onError;
    this.unsubscribeCacheInvalidation = subscribeRuntimeMemoryCacheInvalidation(() => {
      this.bootstrapCache.clear();
    });
  }

  handleTimelineEvent(event: TimelineEvent): Promise<void> {
    if (!isMemoryDaemonEnabled() || this.shutdownStarted || this.disposed) return Promise.resolve();
    const closingRef: ActionClosingRef = { closing: false };
    let refs = this.inFlightSessionActions.get(event.sessionId);
    if (!refs) {
      refs = new Set();
      this.inFlightSessionActions.set(event.sessionId, refs);
    }
    refs.add(closingRef);
    return this.enqueueSessionWork(event.sessionId, async () => {
      try {
        if (!isMemoryDaemonEnabled() || this.disposed) return;
        let action: PreparedTimelineAction;
        try {
          action = await this.prepareTimelineAction(event);
        } catch (error) {
          if (!isMemoryDaemonEnabled()) return;
          this.enqueuePrepareRetryableEvent(event, error, { scheduleMarkdownIngest: true }, closingRef);
          return;
        }

        if (action.kind === 'noop' || !isMemoryDaemonEnabled()) return;
        if (action.kind === 'toolEvidence') {
          await this.executeTimelineAction(action, closingRef);
          return;
        }

        const preFlush = await this.flushRetryBuffer(event.sessionId);
        if (!isMemoryDaemonEnabled()) return;
        if (preFlush.status === 'blocked') {
          this.enqueueRetryableAction(action, preFlush.error, closingRef);
          return;
        }
        try {
          await this.executeTimelineAction(action, closingRef);
        } catch (error) {
          this.enqueueRetryableAction(action, error, closingRef);
          return;
        }
        if (!isMemoryDaemonEnabled()) return;
        await this.flushRetryBuffer(event.sessionId);
      } finally {
        const currentRefs = this.inFlightSessionActions.get(event.sessionId);
        if (currentRefs) {
          currentRefs.delete(closingRef);
          if (currentRefs.size === 0) this.inFlightSessionActions.delete(event.sessionId);
        }
      }
    });
  }

  dispose(): void {
    this.shutdownStarted = true;
    this.disposed = true;
    this.unsubscribeCacheInvalidation();
    this.bootstrapCache.clear();
    for (const timer of this.retryDrainTimers.values()) clearTimeout(timer);
    this.retryDrainTimers.clear();
    for (const queue of this.retryBuffer.values()) {
      for (const entry of queue) {
        incrementCounter('mem.ingest.buffer.disposed_drop');
        this.onError?.(entry.lastError, timelineActionEvent(entry.action));
      }
    }
    this.retryBuffer.clear();
    this.sessionWork.clear();
    this.inFlightSessionActions.clear();
  }

  async flushDueTargets(now = Date.now()): Promise<void> {
    if (!isLiveContextMaterializationAdmissionOpen() || !isMemoryDaemonEnabled()) return;
    flushPendingMemoryShortRefsIfEnabled();
    for (const job of await this.coordinator.scheduleDueTargets(now)) {
      if (!isLiveContextMaterializationAdmissionOpen() || !isMemoryDaemonEnabled()) return;
      await this.coordinator.materializeTarget(job.target, job.trigger, now);
    }
    if (!isLiveContextMaterializationAdmissionOpen() || !isMemoryDaemonEnabled()) return;
    await this.coordinator.materializeDueMasterSummaries(now);
  }

  private async raceWithDeadline<T>(
    promise: Promise<T>,
    deadline: number,
  ): Promise<{ kind: 'done'; value: T } | { kind: 'timeout' }> {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { kind: 'timeout' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then((value) => ({ kind: 'done' as const, value })),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runBoundedMaterialize(
    target: ContextTargetRef,
    now: number,
    deadline: number,
  ): Promise<{ kind: 'done'; summaryWritten: boolean } | { kind: 'timeout' } | { kind: 'err' }> {
    const remainingMs = deadline - Date.now();
    if (!isMemoryDaemonEnabled() || remainingMs <= 0) return { kind: 'timeout' };
    let cancelled = false;
    let activeClaim: { jobId: string; claimOwner: string } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const client = getContextStoreClient();
    const run = this.coordinator
      .materializeTarget(target, 'manual', now, {
        isCancelled: () => cancelled,
        onClaimed: (jobId, claimOwner) => {
          activeClaim = { jobId, claimOwner };
        },
      })
      .then((res) => ({ kind: 'done' as const, summaryWritten: Boolean(res.summaryProjection) }))
      .catch(() => ({ kind: 'err' as const }));
    try {
      return await Promise.race([
        run,
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timer = setTimeout(() => {
            cancelled = true;
            if (activeClaim) {
              void client
                .run<boolean>('releaseClaimedContextJob', [activeClaim.jobId, Date.now(), activeClaim.claimOwner])
                .catch(() => {});
            }
            resolve({ kind: 'timeout' });
          }, remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private markSessionActionsClosing(sessionName?: string): void {
    if (sessionName !== undefined) {
      const refs = this.inFlightSessionActions.get(sessionName);
      if (refs) {
        for (const ref of refs) ref.closing = true;
      }
      const queue = this.retryBuffer.get(sessionName);
      if (queue) {
        for (const entry of queue) entry.closingRef.closing = true;
      }
      return;
    }
    for (const refs of this.inFlightSessionActions.values()) {
      for (const ref of refs) ref.closing = true;
    }
    for (const queue of this.retryBuffer.values()) {
      for (const entry of queue) entry.closingRef.closing = true;
    }
  }

  private async markExistingDirtyTargetsBounded(
    deadline: number,
    options?: { sessionName?: string; allowZeroBudgetMark?: boolean },
  ): Promise<{ timedOut: boolean; dirtyTargets: Awaited<ReturnType<MaterializationCoordinator['listDirtyTargets']>> }> {
    const remaining = deadline - Date.now();
    const bypassRace = options?.allowZeroBudgetMark === true;
    if (!bypassRace && remaining <= 0) {
      return { timedOut: true, dirtyTargets: [] };
    }
    const listPromise = this.coordinator.listDirtyTargets().catch(() => []);
    const listOutcome = bypassRace
      ? { kind: 'done' as const, value: await listPromise }
      : await this.raceWithDeadline(listPromise, deadline);
    if (listOutcome.kind === 'timeout') {
      return { timedOut: true, dirtyTargets: [] };
    }
    const matched = options?.sessionName
      ? listOutcome.value.filter((entry) => entry.target.kind === 'session' && entry.target.sessionName === options.sessionName)
      : listOutcome.value;
    if (matched.length > 0) {
      const keys = matched.map((entry) => serializeContextTarget(entry.target));
      const markPromise = getContextStoreClient().run('addPendingForceFlushTargets', [keys]).catch(() => {});
      if (bypassRace) {
        await markPromise;
      } else {
        const markOutcome = await this.raceWithDeadline(markPromise, deadline);
        if (markOutcome.kind === 'timeout') {
          return { timedOut: true, dirtyTargets: matched };
        }
      }
    }
    return { timedOut: false, dirtyTargets: matched };
  }

  /**
   * Flush a single closing/archiving session target immediately, bypassing the
   * per-turn idle event/token floor and cooldown so short sessions preserve
   * their final summary. Drains queued sessionWork and retry buffers first
   * under one unified deadline, and binds deferred force-flush marking to the
   * closing actions (never permanently poisoning future same-name sessions).
   */
  async flushSessionTargetForClose(sessionName: string, now = Date.now(), budgetMs = 3_000): Promise<boolean> {
    if (!isMemoryDaemonEnabled() || this.disposed) return false;
    const clampedBudgetMs = Math.max(0, budgetMs);
    const deadline = Date.now() + clampedBudgetMs;
    const session = this.sessionLookup(sessionName);
    if (!session) return false;
    const closingSessionCreatedAt = session.createdAt;
    this.markSessionActionsClosing(sessionName);

    // Snapshot & mark already-dirty targets up front so timeouts still recover them.
    const initialMark = await this.markExistingDirtyTargetsBounded(deadline, {
      sessionName: session.name,
      allowZeroBudgetMark: clampedBudgetMs === 0,
    });
    if (clampedBudgetMs === 0 || initialMark.timedOut) return false;

    const pendingWork = this.sessionWork.get(sessionName);
    if (pendingWork) {
      const workOutcome = await this.raceWithDeadline(pendingWork.catch(() => {}), deadline);
      if (workOutcome.kind === 'timeout') return false;
    }
    const retryTimer = this.retryDrainTimers.get(sessionName);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryDrainTimers.delete(sessionName);
    }
    if (this.retryBuffer.has(sessionName)) {
      if (deadline - Date.now() <= 0) return false;
      const retryResult = await this.flushRetryBuffer(sessionName, { forceDue: true, deadline }).catch(() => ({ status: 'blocked' as const }));
      if (retryResult.status === 'blocked' || this.retryBuffer.has(sessionName) || deadline - Date.now() <= 0) {
        return false;
      }
    }
    if (deadline - Date.now() <= 0) return false;
    const bootstrapPromise = this.getBootstrap(session, { scheduleMarkdownIngest: false });
    const bootstrapOutcome = await this.raceWithDeadline(bootstrapPromise, deadline);
    if (bootstrapOutcome.kind === 'timeout') {
      void bootstrapPromise
        .then(async (bootstrap) => {
          if (this.disposed || !isMemoryDaemonEnabled()) return;
          const liveSession = this.sessionLookup(session.name);
          if (liveSession && liveSession.createdAt !== closingSessionCreatedAt) return;
          const lateTarget = toSessionTarget(session.name, bootstrap);
          if (await this.hasDirtyTarget(lateTarget)) {
            await getContextStoreClient().run('addPendingForceFlushTargets', [[serializeContextTarget(lateTarget)]]).catch(() => {});
          }
        })
        .catch(() => {});
      return false;
    }
    const target = toSessionTarget(session.name, bootstrapOutcome.value);
    const dirtyOutcome = await this.raceWithDeadline(this.hasDirtyTarget(target), deadline);
    if (dirtyOutcome.kind === 'timeout' || !dirtyOutcome.value) return false;
    const targetKey = serializeContextTarget(target);
    const markOutcome = await this.raceWithDeadline(
      getContextStoreClient().run('addPendingForceFlushTargets', [[targetKey]]).catch(() => {}),
      deadline,
    );
    if (markOutcome.kind === 'timeout' || deadline - Date.now() <= 0) return false;
    const outcome = await this.runBoundedMaterialize(target, now, deadline);
    return outcome.kind === 'done' ? outcome.summaryWritten : false;
  }

  /**
   * Bounded shutdown flush: freezes new intake, FIRST marks already-dirty
   * target keys (so a slow retry/sessionWork never strands other short
   * sessions), drains `sessionWork` and `retryBuffer` strictly inside the
   * unified deadline (racing every retry action and store call), then refreshes
   * dirty targets and materializes only while remaining budget > 0.
   */
  async flushDirtyTargetsForShutdown(now = Date.now(), budgetMs = 3_000): Promise<number> {
    if (!isMemoryDaemonEnabled() || this.disposed) return 0;
    this.shutdownStarted = true;
    const clampedBudgetMs = Math.max(0, budgetMs);
    const deadline = Date.now() + clampedBudgetMs;
    for (const timer of this.retryDrainTimers.values()) clearTimeout(timer);
    this.retryDrainTimers.clear();
    this.markSessionActionsClosing();

    // Mark already-dirty targets BEFORE waiting on any slow sessionWork/retry so
    // an expiring retry never strands other already-staged short sessions.
    const initialMark = await this.markExistingDirtyTargetsBounded(deadline, {
      allowZeroBudgetMark: clampedBudgetMs === 0,
    });
    if (clampedBudgetMs === 0 || initialMark.timedOut) return 0;

    const pendingWork = [...this.sessionWork.values()];
    if (pendingWork.length > 0) {
      const workOutcome = await this.raceWithDeadline(Promise.allSettled(pendingWork), deadline);
      if (workOutcome.kind === 'timeout') return 0;
    }
    for (const sessionId of [...this.retryBuffer.keys()]) {
      if (!isMemoryDaemonEnabled() || deadline - Date.now() <= 0) return 0;
      const retryResult = await this.flushRetryBuffer(sessionId, { forceDue: true, deadline }).catch(() => ({ status: 'blocked' as const }));
      if (retryResult.status === 'blocked' && deadline - Date.now() <= 0) return 0;
    }
    for (const timer of this.retryDrainTimers.values()) clearTimeout(timer);
    this.retryDrainTimers.clear();

    if (deadline - Date.now() <= 0) return 0;
    const refreshed = await this.markExistingDirtyTargetsBounded(deadline);
    if (refreshed.timedOut || refreshed.dirtyTargets.length === 0) return 0;
    let flushed = 0;
    for (const entry of refreshed.dirtyTargets) {
      if (!isMemoryDaemonEnabled() || deadline - Date.now() <= 0) break;
      const outcome = await this.runBoundedMaterialize(entry.target, now, deadline);
      if (outcome.kind === 'timeout') break;
      if (outcome.kind === 'done' && outcome.summaryWritten) flushed += 1;
    }
    return flushed;
  }

  /**
   * Retry drains of different sessions that run in the background (this sweep and every session's own backoff timer) share ONE bound: when
   * many sessions are failing for the same reason (a saturated or restarting store) their timers fall due together, and without a shared
   * bound each would drain at once, which is exactly the load that keeps the store overloaded.
   */
  private readonly retryDrainGate = createConcurrencyGate(INGEST_RETRY_DRAIN_MAX_SESSIONS_CONCURRENT);

  async flushAllRetryBuffers(options: { forceDue?: boolean } = {}): Promise<void> {
    if (!isMemoryDaemonEnabled()) return;
    const sessionIds = [...this.retryBuffer.keys()];
    await Promise.all(sessionIds.map((sessionId) => this.enqueueSessionWork(sessionId, async () => {
      if (!isMemoryDaemonEnabled()) return;
      await this.retryDrainGate.run(() => this.flushRetryBuffer(sessionId, { forceDue: options.forceDue }));
    })));
  }

  async backfillSessionFromEvents(sessionName: string, events: TimelineEvent[]): Promise<void> {
    if (!isMemoryDaemonEnabled()) return;
    const session = this.sessionLookup(sessionName);
    if (!session || events.length === 0) return;
    const backfillEvents = dedupeTimelineEventsByLogicalId(events);
    let bootstrap: TransportContextBootstrap;
    try {
      bootstrap = await this.getBootstrap(session, { scheduleMarkdownIngest: false });
    } catch (error) {
      if (isRetryableContextStoreBackgroundError(error)) {
        this.enqueuePrepareBackfillEvents(backfillEvents, session, error);
        return;
      }
      throw error;
    }
    const target = toSessionTarget(session.name, bootstrap);
    if (!isMemoryDaemonEnabled()) return;
    try {
      if (await this.hasAnyActivity(target)) return;
    } catch (error) {
      if (isRetryableContextStoreBackgroundError(error)) {
        this.enqueuePreparedBackfillEvents(backfillEvents, session, target, error);
        return;
      }
      throw error;
    }
    if (!isMemoryDaemonEnabled()) return;

    let lastTs = Date.now();
    let staged = 0;
    for (let index = 0; index < backfillEvents.length; index += 1) {
      if (!isMemoryDaemonEnabled()) return;
      const event = backfillEvents[index];
      if (this.shouldIngestTimelineEvent && !this.shouldIngestTimelineEvent(event, session)) continue;
      const mapped = mapTimelineEvent(event);
      if (!mapped) continue;
      const prepared = this.prepareTimelineIngest(event, target, mapped);
      try {
        await this.processPreparedTimelineIngest(prepared);
        staged += 1;
        lastTs = event.ts;
      } catch (error) {
        if (isRetryableContextStoreBackgroundError(error)) {
          this.enqueuePreparedBackfillEvents(backfillEvents, session, target, error, index);
          break;
        }
        throw error;
      }
    }
    if (staged > 0) {
      if (isLiveContextMaterializationAdmissionOpen()
        && isMemoryDaemonEnabled()
        && await this.coordinator.canMaterializeTarget(target, lastTs)
        && isMemoryDaemonEnabled()) {
        await this.coordinator.materializeTarget(target, 'recovery', lastTs);
      }
    }
  }

  private async prepareTimelineAction(
    event: TimelineEvent,
    options: GetBootstrapOptions = {},
  ): Promise<PreparedTimelineAction> {
    if (!isMemoryDaemonEnabled()) return { kind: 'noop', event };
    const session = this.sessionLookup(event.sessionId);
    if (!session) return { kind: 'noop', event };
    if (this.shouldIngestTimelineEvent && !this.shouldIngestTimelineEvent(event, session)) return { kind: 'noop', event };
    const bootstrap = await this.getBootstrap(session, options);
    const target = toSessionTarget(session.name, bootstrap);

    if (event.type === 'session.state') {
      return { kind: 'idle', event, target };
    }

    if (event.type === 'tool.result') {
      return {
        kind: 'toolEvidence',
        event,
        target,
        filteredReason: toolResultEvidenceFilteredReason(event),
      };
    }

    const mapped = mapTimelineEvent(event);
    if (!mapped) return { kind: 'noop', event };
    return {
      kind: 'ingest',
      prepared: this.prepareTimelineIngest(event, target, mapped),
    };
  }

  private async executeTimelineAction(action: PreparedTimelineAction, closingRef?: ActionClosingRef): Promise<void> {
    if (!isMemoryDaemonEnabled()) return;
    switch (action.kind) {
      case 'noop':
        return;
      case 'idle': {
        const { event, target } = action;
        if (this.shutdownStarted || closingRef?.closing) return;
      const state = typeof event.payload.state === 'string' ? event.payload.state : '';
      if (state === 'idle'
        && isLiveContextMaterializationAdmissionOpen()
        && isMemoryDaemonEnabled()
        && await this.hasDirtyTarget(target)
        && isMemoryDaemonEnabled()
        && await this.coordinator.canMaterializeIdleTarget(target, event.ts)
        && isMemoryDaemonEnabled()) {
        await this.coordinator.materializeTarget(target, 'idle', event.ts);
      }
      return;
      }
      case 'toolEvidence':
      if (action.filteredReason) {
        this.coordinator.recordFilteredSkillReviewToolIteration(action.filteredReason);
      } else {
        this.coordinator.recordSkillReviewToolIteration(action.target);
      }
      return;
      case 'prepare': {
        const preparedAction = await this.prepareTimelineAction(action.event, {
          scheduleMarkdownIngest: action.scheduleMarkdownIngest,
        });
        if (preparedAction.kind === 'prepare' || !isMemoryDaemonEnabled()) return;
        await this.executeTimelineAction(preparedAction, closingRef);
        return;
      }
      case 'ingest': {
    const result = await this.processPreparedTimelineIngest(action.prepared);
    if (this.shutdownStarted || closingRef?.closing) {
      await getContextStoreClient().run('addPendingForceFlushTargets', [[serializeContextTarget(action.prepared.target)]]).catch(() => {});
      return;
    }
    if (result.trigger === 'threshold'
      && isLiveContextMaterializationAdmissionOpen()
      && isMemoryDaemonEnabled()
      && await this.coordinator.canMaterializeTarget(action.prepared.target, action.prepared.event.ts, { allowSafetyValve: true })
      && isMemoryDaemonEnabled()) {
      await this.coordinator.materializeTarget(action.prepared.target, 'threshold', action.prepared.event.ts);
    }
        return;
      }
    }
  }


  private enqueuePrepareRetryableEvent(
    event: TimelineEvent,
    error: unknown,
    options: { scheduleMarkdownIngest: boolean },
    closingRef?: ActionClosingRef,
  ): boolean {
    if (!isRetryableContextStoreBackgroundError(error)) {
      this.onError?.(error, event);
      return false;
    }
    return this.enqueueRetryableAction({
      kind: 'prepare',
      event,
      scheduleMarkdownIngest: options.scheduleMarkdownIngest,
    }, error, closingRef);
  }

  private enqueueRetryableAction(
    action: RetryableTimelineAction,
    error: unknown,
    closingRef?: ActionClosingRef,
  ): boolean {
    if (!isRetryableContextStoreBackgroundError(error)) {
      this.onError?.(error, timelineActionEvent(action));
      return false;
    }
    return this.enqueueRetryableEntry(action, error, { closingRef });
  }

  private enqueuePreparedRetryableEvent(
    prepared: PreparedTimelineIngest,
    error: unknown,
    _attempts = 0,
    closingRef?: ActionClosingRef,
  ): boolean {
    return this.enqueueRetryableEntry({ kind: 'ingest', prepared }, error, { closingRef });
  }

  private enqueueRetryableEntry(
    action: RetryableTimelineAction,
    error: unknown,
    options: { firstEnqueuedAt?: number; nextAttemptAt?: number; backoffMs?: number; closingRef?: ActionClosingRef } = {},
  ): boolean {
    const event = timelineActionEvent(action);
    if (!isRetryableContextStoreBackgroundError(error)) {
      this.onError?.(error, event);
      return false;
    }
    const queue = this.retryBuffer.get(event.sessionId) ?? [];
    if (queue.length >= INGEST_RETRY_BUFFER_MAX_EVENTS) {
      const dropped = queue.shift();
      if (dropped) {
        incrementCounter('mem.ingest.buffer.overflow_drop', { policy: 'drop_oldest' });
        this.onError?.(dropped.lastError, timelineActionEvent(dropped.action));
      }
    }
    const now = Date.now();
    queue.push({
      action,
      closingRef: options.closingRef ?? { closing: false },
      firstEnqueuedAt: options.firstEnqueuedAt ?? now,
      nextAttemptAt: options.nextAttemptAt ?? now,
      backoffMs: options.backoffMs ?? INGEST_RETRY_BACKOFF_BASE_MS,
      lastError: error,
    });
    this.retryBuffer.set(event.sessionId, queue);
    this.scheduleRetryDrainForSession(event.sessionId);
    return true;
  }

  private enqueuePreparedBackfillEvents(
    events: TimelineEvent[],
    session: SessionRecord,
    target: ContextTargetRef,
    error: unknown,
    startIndex = 0,
  ): void {
    for (let retryIndex = startIndex; retryIndex < events.length; retryIndex += 1) {
      const retryEvent = events[retryIndex];
      if (this.shouldIngestTimelineEvent && !this.shouldIngestTimelineEvent(retryEvent, session)) continue;
      const retryMapped = mapTimelineEvent(retryEvent);
      if (!retryMapped) continue;
      this.enqueueRetryableEntry(
        {
          kind: 'ingest',
          prepared: this.prepareTimelineIngest(retryEvent, target, retryMapped),
        },
        error,
      );
    }
  }

  private enqueuePrepareBackfillEvents(
    events: TimelineEvent[],
    session: SessionRecord,
    error: unknown,
    startIndex = 0,
  ): void {
    for (let retryIndex = startIndex; retryIndex < events.length; retryIndex += 1) {
      const retryEvent = events[retryIndex];
      if (this.shouldIngestTimelineEvent && !this.shouldIngestTimelineEvent(retryEvent, session)) continue;
      if (!mapTimelineEvent(retryEvent)) continue;
      this.enqueueRetryableEntry(
        { kind: 'prepare', event: retryEvent, scheduleMarkdownIngest: false },
        error,
      );
    }
  }

  private async flushRetryBuffer(
    sessionId: string,
    options: { forceDue?: boolean; deadline?: number } = {},
  ): Promise<FlushRetryBufferResult> {
    const queue = this.retryBuffer.get(sessionId);
    if (!queue || queue.length === 0) return { status: 'drained' };
    // Preserve buffered entries across a disabled window without launching RPCs or tight timers.
    if (!isMemoryDaemonEnabled()) return { status: 'blocked', error: queue[0]!.lastError };
    while (queue.length > 0) {
      if (!isMemoryDaemonEnabled()) {
        this.retryBuffer.set(sessionId, queue);
        return { status: 'blocked', error: queue[0]!.lastError };
      }
      if (options.deadline !== undefined && Date.now() >= options.deadline) {
        this.retryBuffer.set(sessionId, queue);
        return { status: 'blocked', error: queue[0]!.lastError };
      }
      const entry = queue.shift()!;
      const now = Date.now();
      if (!options.forceDue && entry.nextAttemptAt > now) {
        queue.unshift(entry);
        this.retryBuffer.set(sessionId, queue);
        this.scheduleRetryDrainForSession(sessionId, entry.nextAttemptAt - now);
        return { status: 'blocked', error: entry.lastError };
      }
      if (now - entry.firstEnqueuedAt > INGEST_RETRY_WALL_CLOCK_TTL_MS) {
        incrementCounter('mem.ingest.buffer.ttl_expired_drop');
        this.onError?.(entry.lastError, timelineActionEvent(entry.action));
        continue;
      }
      if (options.deadline !== undefined) {
        const actionPromise = this.executeTimelineAction(entry.action, entry.closingRef);
        const outcome = await this.raceWithDeadline(
          actionPromise.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
          options.deadline,
        );
        if (outcome.kind === 'timeout') {
          entry.closingRef.closing = true;
          // Do not blindly re-run the still-in-flight action (avoids duplicates);
          // if it later rejects with a retryable error while alive, re-queue it.
          void actionPromise.catch((error: unknown) => {
            if (!this.disposed && isRetryableContextStoreBackgroundError(error)) {
              this.enqueueRetryableEntry(entry.action, error, {
                firstEnqueuedAt: entry.firstEnqueuedAt,
                backoffMs: Math.min(entry.backoffMs * 2, INGEST_RETRY_BACKOFF_MAX_MS),
                closingRef: entry.closingRef,
              });
            }
          });
          if (queue.length > 0) this.retryBuffer.set(sessionId, queue);
          else this.retryBuffer.delete(sessionId);
          return { status: 'blocked', error: new Error('retry_flush_deadline_exceeded') };
        }
        if (!outcome.value.ok) {
          const error = outcome.value.error;
          if (isRetryableContextStoreBackgroundError(error)) {
            const nextBackoffMs = Math.min(entry.backoffMs * 2, INGEST_RETRY_BACKOFF_MAX_MS);
            const nextAttemptAt = Date.now() + entry.backoffMs;
            incrementCounter('mem.ingest.buffer.transient_retry');
            queue.unshift({
              ...entry,
              nextAttemptAt,
              backoffMs: nextBackoffMs,
              lastError: error,
            });
            this.retryBuffer.set(sessionId, queue);
            this.scheduleRetryDrainForSession(sessionId, entry.backoffMs);
            return { status: 'blocked', error };
          }
          this.onError?.(error, timelineActionEvent(entry.action));
        }
        continue;
      }
      try {
        await this.executeTimelineAction(entry.action, entry.closingRef);
      } catch (error) {
        if (isRetryableContextStoreBackgroundError(error)) {
          const nextBackoffMs = Math.min(entry.backoffMs * 2, INGEST_RETRY_BACKOFF_MAX_MS);
          const nextAttemptAt = Date.now() + entry.backoffMs;
          incrementCounter('mem.ingest.buffer.transient_retry');
          queue.unshift({
            ...entry,
            nextAttemptAt,
            backoffMs: nextBackoffMs,
            lastError: error,
          });
          this.retryBuffer.set(sessionId, queue);
          this.scheduleRetryDrainForSession(sessionId, entry.backoffMs);
          return { status: 'blocked', error };
        }
        this.onError?.(error, timelineActionEvent(entry.action));
      }
    }
    this.retryBuffer.delete(sessionId);
    return { status: 'drained' };
  }

  private enqueueSessionWork(sessionId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.sessionWork.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.sessionWork.set(sessionId, next);
    return next;
  }

  private scheduleRetryDrainForSession(sessionId: string, delayMs = INGEST_RETRY_BACKOFF_BASE_MS): void {
    if (!isMemoryDaemonEnabled() || this.shutdownStarted || this.disposed || this.retryDrainTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.retryDrainTimers.delete(sessionId);
      if (!isMemoryDaemonEnabled()) return;
      void this.enqueueSessionWork(sessionId, async () => {
        if (!isMemoryDaemonEnabled()) return;
        await this.retryDrainGate.run(() => this.flushRetryBuffer(sessionId));
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.retryDrainTimers.set(sessionId, timer);
  }

  private prepareTimelineIngest(
    event: TimelineEvent,
    target: ContextTargetRef,
    mapped: Pick<LocalContextEvent, 'eventType' | 'content' | 'metadata'>,
  ): PreparedTimelineIngest {
    return {
      event,
      target,
      mapped,
      createdAt: event.ts,
      stableEventId: stableContextEventId(event, target, mapped),
    };
  }

  private async processPreparedTimelineIngest(prepared: PreparedTimelineIngest): Promise<Awaited<ReturnType<MaterializationCoordinator['ingestEvent']>>> {
    return this.coordinator.ingestEvent({
      id: prepared.stableEventId,
      target: prepared.target,
      eventType: prepared.mapped.eventType,
      content: prepared.mapped.content,
      metadata: prepared.mapped.metadata,
      createdAt: prepared.createdAt,
    });
  }

  private async getBootstrap(
    session: SessionRecord,
    options: GetBootstrapOptions = {},
  ): Promise<TransportContextBootstrap> {
    const cached = this.bootstrapCache.get(session.name);
    if (cached && cached.recordUpdatedAt === session.updatedAt && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const value = await this.resolveBootstrap(session);
    rememberMemoryConfigProjectDir(value.namespace, session.projectDir);
    if (options.scheduleMarkdownIngest !== false) {
      scheduleMarkdownMemoryIngest({ projectDir: session.projectDir, namespace: value.namespace });
    }
    this.bootstrapCache.set(session.name, {
      recordUpdatedAt: session.updatedAt,
      expiresAt: Date.now() + BOOTSTRAP_CACHE_MS,
      value,
    });
    return value;
  }

  private async hasDirtyTarget(target: ContextTargetRef): Promise<boolean> {
    if (!isMemoryDaemonEnabled()) return false;
    return (await this.coordinator.listDirtyTargets(target.namespace)).some((entry) =>
      entry.target.kind === target.kind && entry.target.sessionName === target.sessionName,
    );
  }

  private async hasAnyActivity(target: ContextTargetRef): Promise<boolean> {
    if (!isMemoryDaemonEnabled()) return false;
    if (await this.hasDirtyTarget(target)) return true;
    if (!isMemoryDaemonEnabled()) return false;
    // Target-specific activity gate: avoid suppressing backfill for one
    // session just because another target in the same namespace has summaries.
    const client = getContextStoreClient();
    if (await client.run<number | undefined>('getLatestRecentSummaryUpdatedAtForTarget', [target]) !== undefined) return true;
    if (!isMemoryDaemonEnabled()) return false;
    if ((await client.run<LocalContextEvent[]>('listContextEvents', [target])).length > 0) return true;
    if (!isMemoryDaemonEnabled()) return false;
    return (await client.run<LocalContextEvent[]>('listArchivedEventsForTarget', [target, 0, 1])).length > 0;
  }
}


// When an explicit `eventId` is present, the staged id is derived ONLY from
// `{ target, eventId }` — the timeline `type`/mapped event type are deliberately
// EXCLUDED. This is the spec-mandated idempotency contract (spec
// context-store-access): live/retry/backfill replays of the same logical
// `eventId` MUST collapse to the same staged id even when replayed timeline
// metadata differs. Excluding the type is the contract, NOT a missing-type bug;
// adding the type back would break replay idempotency.
function stableContextEventId(
  event: TimelineEvent,
  target: ContextTargetRef,
  mapped: Pick<LocalContextEvent, 'eventType' | 'content' | 'metadata'>,
): string {
  const targetKey = serializeContextTarget(target);
  const eventId = event.eventId?.trim();
  if (eventId) {
    return `timeline:${createHash('sha256').update(JSON.stringify({
      target: targetKey,
      eventId,
    })).digest('hex').slice(0, 48)}`;
  }
  const source = JSON.stringify({
    target: targetKey,
    sessionId: event.sessionId,
    ts: event.ts,
    seq: event.seq,
    epoch: event.epoch,
    timelineType: event.type,
    type: mapped.eventType,
    content: mapped.content ?? '',
  });
  return `timeline:${createHash('sha256').update(source).digest('hex').slice(0, 48)}`;
}

function dedupeTimelineEventsByLogicalId(events: TimelineEvent[]): TimelineEvent[] {
  const output: TimelineEvent[] = [];
  const byLogicalId = new Map<string, number>();
  for (const event of events) {
    const eventId = event.eventId?.trim();
    if (!eventId) {
      output.push(event);
      continue;
    }
    const key = `${event.sessionId}\0${event.type}\0${eventId}`;
    const existingIndex = byLogicalId.get(key);
    if (existingIndex === undefined) {
      byLogicalId.set(key, output.length);
      output.push(event);
      continue;
    }
    // Reuse the shared same-eventId comparator so backfill dedupe matches the
    // timeline emitter/replay semantics: full/non-streaming/final wins over a
    // newer streaming/preview version (a weaker ts/seq-only pick would select
    // the newer streaming delta, which mapTimelineEvent then drops → lost event).
    output[existingIndex] = preferTimelineEvent(output[existingIndex]!, event);
  }
  return output;
}

function timelineActionEvent(action: PreparedTimelineAction): TimelineEvent {
  return action.kind === 'ingest' ? action.prepared.event : action.event;
}

function toolResultEvidenceFilteredReason(event: TimelineEvent): 'hidden' | 'error' | null {
  if (event.hidden === true || event.payload.hidden === true) return 'hidden';
  if (event.payload.error !== undefined && event.payload.error !== null && event.payload.error !== false) return 'error';
  const exitCode = event.payload.exit_code ?? event.payload.exitCode ?? event.payload.code;
  if (typeof exitCode === 'number' && exitCode !== 0) return 'error';
  if (event.payload.success === false) return 'error';
  return null;
}

function toSessionTarget(sessionName: string, bootstrap: TransportContextBootstrap): ContextTargetRef {
  return {
    namespace: bootstrap.namespace,
    kind: 'session',
    sessionName,
  };
}

function mapTimelineEvent(event: TimelineEvent): Pick<LocalContextEvent, 'eventType' | 'content' | 'metadata'> | null {
  // A message the user deleted must never become memory, live or via backfill.
  if (isUserDeletedTimelineEvent(event)) return null;
  switch (event.type) {
    case 'user.message': {
      if (event.payload.memoryExcluded === true) return null;
      const text = stringifyContent(event.payload.text);
      if (text && isSessionModelSwitchCommandText(text)) return null;
      return {
        eventType: 'user.turn',
        content: text,
        metadata: { timelineType: event.type },
      };
    }
    case 'assistant.text': {
      const text = stringifyContent(event.payload.text);
      // Provider failures are emitted as assistant.text for the current-turn
      // diagnostic, but are not model output.  The explicit marker is present
      // on new events; providerErrorCode/recoverable also protects persisted
      // rows written by older daemons that predate memoryExcluded.
      if (
        event.payload.streaming === true
        || event.payload.memoryExcluded === true
        || (typeof event.payload.providerErrorCode === 'string' && event.payload.providerErrorCode.length > 0)
        || typeof event.payload.providerErrorRecoverable === 'boolean'
      ) return null;
      if (isMemoryNoiseTurn(text)) return null;
      return {
        eventType: 'assistant.turn',
        content: text,
        metadata: { timelineType: event.type, streaming: false },
      };
    }
    case 'assistant.thinking':
      return {
        eventType: 'assistant.thinking',
        content: stringifyContent(event.payload.text),
        metadata: { timelineType: event.type },
      };
    case 'tool.call':
    case 'tool.result':
      return null;
    case 'ask.question':
      return {
        eventType: 'question',
        content: stringifyContent(event.payload.text ?? event.payload.question),
        metadata: { timelineType: event.type },
      };
    case QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND: {
      if (event.payload.memoryExcluded === true) return null;
      const content = stringifyContent(event.payload.displayText) ?? stringifyContent(event.payload.body);
      if (!content) return null;
      return {
        eventType: 'user.turn',
        content: `[Quick-Collab Outbound] ${content}`,
        metadata: {
          timelineType: event.type,
          quickCollab: true,
          ...(typeof event.payload.correlationId === 'string' ? { correlationId: event.payload.correlationId } : {}),
        },
      };
    }
    case QUICK_COLLAB_TIMELINE_EVENTS.REPLY: {
      if (event.payload.memoryExcluded === true) return null;
      const replyText = stringifyContent(event.payload.replyText);
      if (!replyText) return null;
      const from = stringifyContent(event.payload.banner)
        ?? stringifyContent(event.payload.fromAlias)
        ?? 'agent';
      return {
        eventType: 'assistant.turn',
        content: `[Quick-Collab Reply from ${from}]: ${replyText}`,
        metadata: {
          timelineType: event.type,
          quickCollab: true,
          ...(typeof event.payload.messageId === 'string' ? { messageId: event.payload.messageId } : {}),
          ...(typeof event.payload.correlationId === 'string' ? { correlationId: event.payload.correlationId } : {}),
        },
      };
    }
    default:
      return null;
  }
}

function stringifyContent(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
