import {
  isTaskPairSuspended,
  taskPairHoldsExecutionSlot,
  TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS,
  TASK_PAIR_DEPENDENCY_BLOCKED_REASON,
  TASK_PAIR_DEPENDENCY_FAILURE_REASON,
  TASK_PAIR_RESUME_REASON,
  type TaskPairScheduling,
} from '../../../shared/task-pair-suspension.js';
/**
 * Daemon-owned automation for task pairs: the pair heartbeat (D6), automatic
 * auditor replacement (D6.5), executor escalation (D6.5a), and the
 * auto-dispatching concurrency queue (D7).
 *
 * Every message goes through `sendTaskPairMessage` (append by default, with a
 * durable FIFO fallback, and one pending message per pair and reason). Liveness is judged per side: only
 * the side whose turn it is decides whether to nudge, and a silent side gets
 * at most TASK_PAIR_SILENCE_LIMIT - 1 nudges before it escalates.
 */
import {
  SUPERVISION_HEARTBEAT_KIND,
  SUPERVISION_HEARTBEAT_STATE,
} from '../../../shared/supervision-heartbeat.js';
import {
  SUPERVISION_HEARTBEAT_PROJECTION_SOURCE,
  clearSupervisionHeartbeatProjectionSource,
  setSupervisionHeartbeatProjection,
} from '../supervision-heartbeat-projection.js';
import { SUPERVISION_EXECUTION_SELECTION_SOURCES } from '../../../shared/supervision-execution-pool.js';
import { runPeriodicPass } from '../event-loop-watchdog.js';
import { isLegacySupervisionPeriodicEnabled } from '../../../shared/legacy-supervision.js';
import logger from '../../util/logger.js';
import { resolve as resolvePath } from 'node:path';
import { getSession, listSessions, type SessionRecord } from '../../store/session-store.js';
import { getTransportRuntime, isStoredTransportSession, restartSession } from '../../agent/session-manager.js';
import { isUnrecoverableAgySession } from '../../../shared/agy-agent.js';
import { isSubSessionPinned } from '../../../shared/subsession-pin.js';
import {
  TASK_PAIR_AGGREGATE_NOTICE_ID,
  TASK_PAIR_BOTH_IDLE_NUDGE_MS,
  TASK_PAIR_BRAIN_HEARTBEAT_REASON,
  TASK_PAIR_CREATED_SESSION_REASONS,
  TASK_PAIR_NUDGE_REASON_PREFIX,
  TASK_PAIR_WORKSPACE_NONE,
  hasTaskPairNeedsDecisionMarker,
  resolveTaskPairBrainReminderInterval,
  TASK_PAIR_BRAIN_MIN_GAP_MS,
  TASK_PAIR_HEARTBEAT_MS,
  TASK_PAIR_NO_AUDITOR,
  TASK_PAIR_OPEN_STATUSES,
  TASK_PAIR_PARTICIPANT_STATUSES,
  TASK_PAIR_QUEUE_STALL_NOTICE_MS,
  TASK_PAIR_SILENCE_LIMIT,
  TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION,
  compareQueuedTaskPairs,
  clearTaskPairCapacityFlags,
  isTerminalTaskPairStatus,
  taskPairSideToAct,
  type TaskPairFlag,
  type TaskPairIntent,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { TaskPairWriteConflictError, getTaskPairStore, type StoredTaskPair, type TaskPairLiveness } from './store.js';
import { emitSchedulingTimelineEvent } from './suspension.js';
import { resolveDependencyBase } from './dependency-base.js';
import { queuedWorktreeNeedsBaseReverify, taskPairProjectRoot } from './workspace.js';
import { taskPairDecisionRevision, isTaskPairMissingExplanation, taskPairMissingExplanationKey } from './decision-context.js';
import { isPairsEngineProject, projectBrainSession, projectOfSession, resolveTaskPairMaxConcurrency } from './engine.js';
import { isSessionBeingDiscarded } from '../supervision-auto-provision.js';
import { taskPairSessionLabel } from '../../../shared/task-pair-display.js';
import { buildCreationCandidateConfigs } from './session-creation.js';
import { runIntegrationDriftPass } from './integration-drift.js';
import { sendTaskPairMessage, taskPairMessageIdPrefix } from './delivery.js';
import { refreshPairIdentityForParticipants } from './pair-identity-refresh.js';
import { BrainDecisionFollowUps, type ArmBrainDecisionFollowUp } from './brain-decision-followup.js';
import { recordBrainNoticeOutcome } from './brain-notice.js';
import { hasRecentTaskPairProviderError } from './provider-errors.js';
import { mainCheckoutGuard } from './main-checkout-guard.js';
import { ensureTaskPairWorkspaceAvailable, refreshTaskPairWorkspaceHead, taskPairService, type TaskPairScheduler } from './service.js';
import {
  brainHasConfiguredPools,
  describeAuditorPoolGap,
  describeDefaultPoolGap,
  describeDefaultSelection,
  listDefaultPoolSessions,
  describeLimitedProviderFamilies,
  describePoolSyncGap,
  describeRequestedModelMiss,
  describeSessionBusy,
  isSessionBusy,
  type TaskPairPoolDeps,
  isSessionProviderLimited,
  listTaskPairCandidates,
  poolOfSession,
  providerFamilyOfSession,
  resolveBrainIdenticalProvisionConfig,
  type TaskPairPickRole,
} from './pool.js';
import {
  buildAggregatedBrainNoticeMessage,
  buildBrainHeartbeatMessage,
  buildAuditorAssignmentMessage,
  buildAuditorHandoffMessage,
  buildBrainLine,
  buildBrainLineDigestMessage,
  buildBrainNoticeMessage,
  buildDispatchTrailer,
  buildExecutorHandoffMessage,
  buildExecutorResendMessage,
  buildParticipantRecoveryMessage,
  buildNoBriefDigestMessage,
  buildNoBriefLine,
  buildHeldWaitReason,
  buildNoPoolAskMessage,
  buildNudgeMessage,
  buildQueueStallNoticeMessage,
  type PendingBrainFlagNotice,
  type PendingBrainLineNotice,
  type PendingBrainNotice,
} from './messages.js';

/** Heartbeat interval override, e.g. for real-device testing. */
export const TASK_PAIR_HEARTBEAT_ENV = 'IMCODES_TASK_PAIR_HEARTBEAT_MS' as const;
/** Both-idle nudge threshold override, e.g. for real-device testing. */
export const TASK_PAIR_BOTH_IDLE_NUDGE_ENV = 'IMCODES_TASK_PAIR_BOTH_IDLE_NUDGE_MS' as const;
/** How often the lightweight both-idle check runs; independent of, and much cheaper than, a full heartbeat tick. */
const TASK_PAIR_BOTH_IDLE_CHECK_INTERVAL_MS = 30_000;
/** Skipped heartbeat decisions are diagnostic only; persist a first sample,
 * then back off so a 30s poll cannot create an unbounded event stream. */
const TASK_PAIR_SKIPPED_DECISION_BACKOFF_MS = 10 * 60_000;
/** Bound pool discovery/provisioning so one provider or transport cannot freeze the queue. */
export const TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV = 'IMCODES_TASK_PAIR_QUEUE_OPERATION_TIMEOUT_MS' as const;
const TASK_PAIR_QUEUE_OPERATION_TIMEOUT_MS = 15_000;
/** Participant error/idle recovery threshold; override for controlled tests. */
export const TASK_PAIR_PARTICIPANT_HEALTH_ENV = 'IMCODES_TASK_PAIR_PARTICIPANT_HEALTH_MS' as const;
const TASK_PAIR_PARTICIPANT_HEALTH_MS = 2 * 60 * 60_000;
/** Stage-stall prompt threshold; override for controlled tests. */
export const TASK_PAIR_STAGE_STALL_ENV = 'IMCODES_TASK_PAIR_STAGE_STALL_MS' as const;
const TASK_PAIR_STAGE_STALL_MS = 2 * 60 * 60_000;
/** Delay between the executor stall prompt and the one Brain escalation. */
export const TASK_PAIR_STAGE_STALL_ESCALATE_ENV = 'IMCODES_TASK_PAIR_STAGE_STALL_ESCALATE_MS' as const;
const TASK_PAIR_STAGE_STALL_ESCALATE_MS = 2 * 60 * 60_000;
/** Keep one heartbeat bounded when many pairs fail together. */
const TASK_PAIR_PARTICIPANT_RECOVERY_MAX_PER_TICK = 8;
const TASK_PAIR_PARTICIPANT_RECOVERY_MAX_ATTEMPTS = 3;
const TASK_PAIR_PARTICIPANT_RECOVERY_WINDOW_MS = 5 * 60_000;
/** Once executor silence is escalated, Brain reminders back off 30/60/120m. */
const TASK_PAIR_EXECUTOR_ESCALATION_REMINDER_MS = [30 * 60_000, 60 * 60_000, 120 * 60_000] as const;
const TASK_PAIR_DECISION_REMINDER_MS = 5 * 60_000;
const TASK_PAIR_DECISION_REMINDER_STATUSES: readonly string[] = ['working', 'in_audit', 'awaiting_audit', 'rework', 'passed'];

/** Pure clock-boundary decision used by the heartbeat and fake-clock tests. */
export function taskPairDecisionReminderDue(input: {
  status: string;
  now: number;
  pairUpdatedAt?: number;
  latestRequestAt?: number;
  latestDecisionAt?: number;
  reminderAt?: number;
}): boolean {
  if (!TASK_PAIR_DECISION_REMINDER_STATUSES.includes(input.status)) return false;
  if (input.latestRequestAt === undefined) return false;
  if (input.latestDecisionAt !== undefined && input.latestDecisionAt >= input.latestRequestAt) return false;
  if (input.now - input.latestRequestAt < TASK_PAIR_DECISION_REMINDER_MS) return false;
  return input.reminderAt === undefined || input.now - input.reminderAt >= TASK_PAIR_DECISION_REMINDER_MS;
}

export { isTaskPairMissingExplanation };

/**
 * Request the responsible participant/Brain to provide problem, options,
 * and recommendation when a task is blocked without an authoritative note or request.
 * Uses the durable SQLite decision notification queue with a stable per-context key.
 */
export function checkTaskPairMissingExplanation(stored: StoredTaskPair, now = Date.now()): boolean {
  if (!isTaskPairMissingExplanation(stored)) return false;

  const pair = stored.state;
  const store = getTaskPairStore();
  const stableKey = taskPairMissingExplanationKey(stored);

  const side = pair.flagSides?.blocked || pair.flagSides?.needs_input;
  const target = (side === 'auditor' ? pair.auditor : pair.executor) || pair.executor || pair.brain;
  if (!target || target === TASK_PAIR_NO_AUDITOR) return false;

  const flagsKey = pair.flags.filter((flag) => flag === 'blocked' || flag === 'needs_input').sort().join(',') || pair.status;
  const text = `Pair ${pair.taskId} (round ${pair.round}) is flagged ${flagsKey} without a blocker note or decision request. Please supply the specific problem, options, and recommendation via pair_decision_record or update the blocker note.`;

  const result = store.enqueueDecisionNotification({
    project: stored.project,
    taskId: pair.taskId,
    decisionId: stableKey,
    target,
    reason: 'missing-explanation-request',
    text,
  });

  if (result.inserted) {
    void taskPairService.retryDecisionNotifications(now);
  }
  return result.inserted;
}

export function resolveTaskPairParticipantHealthMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[TASK_PAIR_PARTICIPANT_HEALTH_ENV]);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : TASK_PAIR_PARTICIPANT_HEALTH_MS;
}

export function resolveTaskPairStageStallMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[TASK_PAIR_STAGE_STALL_ENV]);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : TASK_PAIR_STAGE_STALL_MS;
}

export function resolveTaskPairStageStallEscalateMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[TASK_PAIR_STAGE_STALL_ESCALATE_ENV]);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : TASK_PAIR_STAGE_STALL_ESCALATE_MS;
}

export interface TaskPairSchedulerDeps {
  now?: () => number;
  isBusy?: (sessionName: string) => boolean;
  /** Test seam for the real busy predicate (session lookup, runtime snapshot, pending messages) when `isBusy` is not overridden. */
  busyProbe?: TaskPairPoolDeps;
  isLimited?: (sessionName: string) => boolean;
  pickCandidate?: (input: { brain: string; role: TaskPairPickRole; pool: 'primary' | 'economy'; exclude: ReadonlySet<string>; project: string; requestedModel?: string; avoidProviderFamily?: string }) => string | undefined;
  provision?: (input: { brain: string; role: TaskPairPickRole; pool: 'primary' | 'economy'; exclude?: ReadonlySet<string>; project: string; taskId: string; requestedModel?: string; avoidProviderFamily?: string }) => Promise<string | undefined>;
  /** Import not-yet-imported in-flight legacy tasks of `pairs` projects (idempotent). */
  importLegacy?: (now: number) => void | Promise<void>;
  poolOf?: (brain: string, sessionName: string) => 'primary' | 'economy' | undefined;
  /** Injectable participant relaunch for deterministic health/recovery tests. */
  restartParticipant?: (record: SessionRecord) => Promise<boolean>;
  mainCheckoutRoots?: () => Array<{ project: string; root: string }>;
  brainMainCheckoutActive?: (project: string) => boolean;
}

export function resolveTaskPairHeartbeatMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[TASK_PAIR_HEARTBEAT_ENV]);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : TASK_PAIR_HEARTBEAT_MS;
}

export function resolveTaskPairBothIdleNudgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[TASK_PAIR_BOTH_IDLE_NUDGE_ENV]);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : TASK_PAIR_BOTH_IDLE_NUDGE_MS;
}

/** Public pure helpers keep the cadence contract regression-testable without
 * starting a daemon timer or depending on session state. */
export { resolveTaskPairBrainReminderInterval };

export function isTaskPairBrainReminderDue(waitStartedAt: number, now: number, count = 0): boolean {
  return now - waitStartedAt >= resolveTaskPairBrainReminderInterval(count);
}

export function isTaskPairBrainReminderGapSatisfied(now: number, lastDeliveryAt = 0, lastBrainActivityAt = 0): boolean {
  const latest = Math.max(lastDeliveryAt, lastBrainActivityAt);
  return latest === 0 || now - latest >= TASK_PAIR_BRAIN_MIN_GAP_MS;
}

async function defaultImportLegacy(now: number): Promise<void> {
  // The per-heartbeat re-import pages through the WHOLE legacy registry (every task hydrated) to pick up a project that was switched to
  // `pairs` while the daemon runs. With the legacy periodic switch off (shared/legacy-supervision.ts, the default) that scan does not run
  // on every tick; the one-time import at daemon start (lifecycle.ts) still does.
  if (!isLegacySupervisionPeriodicEnabled()) return;
  const [{ importLegacyTasks }, { getSupervisionTaskRegistry }] = await Promise.all([
    import('./legacy-import.js'),
    import('../supervision-state-store.js'),
  ]);
  importLegacyTasks(getSupervisionTaskRegistry(), now);
}

function latestUnresolvedDecisionRequest(project: string, pair: TaskPairState) {
  const store = getTaskPairStore();
  const req = store.latestDecisionRequest(project, pair.taskId, Math.max(1, pair.round), pair.deliveryRound ?? 1);
  return req && !store.isDecisionResolved(req) ? req : undefined;
}

function buildRecoveryEpisodeKey(
  sessionName: string,
  record: Pick<SessionRecord, 'sessionInstanceId' | 'runtimeEpoch' | 'state' | 'error' | 'restarts'>,
  activityWatermark: number,
  recoveryGeneration = 0,
): string {
  return `${sessionName}:${record.sessionInstanceId ?? ''}:${record.runtimeEpoch ?? ''}:${record.state}:${record.error ?? ''}:${record.restarts}:${activityWatermark}:g${recoveryGeneration}`;
}

export class TaskPairAutomation implements TaskPairScheduler {
  #timer?: NodeJS.Timeout;
  #bothIdleTimer?: NodeJS.Timeout;
  #autoResumeTimer?: NodeJS.Timeout;
  #deps: TaskPairSchedulerDeps;
  #queueRuns = new Map<string, Promise<void>>();
  #inFlightProvisions = new Map<string, Promise<string | undefined>>();

  constructor(deps: TaskPairSchedulerDeps = {}) {
    this.#deps = deps;
  }

  #intervalMs = TASK_PAIR_HEARTBEAT_MS;
  #bothIdleNudgeMs = resolveTaskPairBothIdleNudgeMs();
  #nextTickAt = 0;
  #badgeSessions = new Set<string>();
  /** Main Brain heartbeat state is separate from participant pair badges. */
  #mainHeartbeatPaused = new Set<string>();
  /** Per-project engine answers reused for a moment by the per-event path (isPairsEngineProject scans the sessions). */
  readonly #pairsProjectMemo = new Map<string, { value: boolean; at: number }>();

  #isPairsProject(project: string): boolean {
    const now = Date.now();
    const memo = this.#pairsProjectMemo.get(project);
    if (memo && now - memo.at < 1_000) return memo.value;
    const value = isPairsEngineProject(project);
    this.#pairsProjectMemo.set(project, { value, at: now });
    return value;
  }
  /** One follow-up when Brain's turn ends without deciding a pair awaiting its decision. */
  readonly #decisionFollowUps = new BrainDecisionFollowUps({
    now: () => this.#now(),
    send: (brain, reason, text) => sendTaskPairMessage(brain, TASK_PAIR_AGGREGATE_NOTICE_ID, reason, text),
  });
  armBrainDecisionFollowUp(input: ArmBrainDecisionFollowUp): void {
    // A follow-up nudge to the Brain is daemon-initiated automation: with supervision off (no heartbeat) the Brain is never chased.
    if (!isPairsEngineProject(projectOfSession(input.brain))) return;
    this.#decisionFollowUps.arm(input);
  }
  #mainHeartbeatPauseCleared = new Set<string>();
  #mainHeartbeatDelivered = new Map<string, string>();
  #mainHeartbeatPending = new Set<string>();
  #mainHeartbeatSessions = new Set<string>();
  #startupParticipantCheckDone = false;
  #participantRecovery = new Map<string, Promise<boolean>>();
  #recoverySeenThisTick = new Set<string>();
  #participantRecoveryNoticeKeys = new Set<string>();
  #recoveryCountThisTick = 0;

  #suspensionListener?: () => void;
  #suspensionRefresh?: Promise<void>;
  #suspensionRefreshAgain = false;
  #suspensionStopped = false;
  #processingAutoResumes = false;
  #schedulingPendingResumes = false;
  #inFlightResumeTasks = new Set<string>();
  #pendingResumePromises = new Set<Promise<void>>();
  async waitForSuspensionIdle(): Promise<void> {
    while (this.#suspensionRefresh || this.#pendingResumePromises.size > 0) {
      const pending: Array<Promise<unknown>> = [];
      if (this.#suspensionRefresh) pending.push(this.#suspensionRefresh);
      for (const p of this.#pendingResumePromises) pending.push(p);
      await Promise.allSettled(pending);
    }
  }

  /** Durable/event-driven dependency reconciliation. Never calls a model merely to check a dependency. */
  reconcileSuspensions(): Promise<void> {
    if (this.#suspensionStopped) return Promise.resolve();
    if (this.#processingAutoResumes || this.#schedulingPendingResumes) {
      if (this.#suspensionRefresh) this.#suspensionRefreshAgain = true;
      return this.#suspensionRefresh ?? Promise.resolve();
    }
    this.#processAutoResumesSync();
    const startedResumes = this.#schedulePendingResumes();
    let refresh: Promise<void>;
    if (this.#suspensionRefresh) {
      this.#suspensionRefreshAgain = true;
      refresh = this.#suspensionRefresh;
    } else {
      const run = async () => {
        do {
          this.#suspensionRefreshAgain = false;
          await this.#reconcileSuspensionsOnce();
        } while (this.#suspensionRefreshAgain && !this.#suspensionStopped);
      };
      this.#suspensionRefresh = Promise.resolve().then(run).finally(() => { this.#suspensionRefresh = undefined; });
      refresh = this.#suspensionRefresh;
    }
    if (startedResumes.length === 0) return refresh;
    return Promise.allSettled([refresh, ...startedResumes]).then(() => undefined);
  }

  /** An async automatic action belongs to the scheduling epoch that started it. */
  #scheduleStillCurrent(project: string, pair: TaskPairState): boolean {
    const current = getTaskPairStore().getPair(project, pair.taskId)?.state;
    return !!current && !isTerminalTaskPairStatus(current.status) && !isTaskPairSuspended(current)
      && (current.scheduling?.epoch ?? 0) === (pair.scheduling?.epoch ?? 0);
  }

  #occupiesSlot(stored: StoredTaskPair): boolean {
    return taskPairHoldsExecutionSlot(stored.state, (name) => this.#liveBusy(name));
  }

  async #notifyBaseConflict(input: {
    project: string;
    taskId: string;
    brain: string;
    expectedScheduling: TaskPairScheduling | undefined;
    detail: string;
    dedupeScope: string;
    requireDependsOn: boolean;
    messagePrefix: string;
  }): Promise<void> {
    const { project, taskId, brain, expectedScheduling, detail, dedupeScope, requireDependsOn, messagePrefix } = input;
    if (expectedScheduling?.baseConflictNotified || (expectedScheduling?.baseConflictRetryAt ?? 0) > this.#now()) return;
    const store = getTaskPairStore();
    const baseEpoch = expectedScheduling?.epoch ?? 0;
    const nextSched: TaskPairScheduling = expectedScheduling
      ? { ...expectedScheduling, baseConflictNotified: true, baseConflictRetryAt: undefined }
      : { epoch: 0, manual: false, dependsOn: [], since: this.#now(), writer: 'daemon', baseConflictNotified: true };
    const saved = store.patchScheduling(project, taskId, expectedScheduling, nextSched, this.#now());
    if (!saved) return;
    let notifyResult: Awaited<ReturnType<typeof sendTaskPairMessage>> = 'failed';
    try {
      notifyResult = await sendTaskPairMessage(
        brain,
        taskId,
        TASK_PAIR_DEPENDENCY_BLOCKED_REASON,
        `${messagePrefix} ${taskId}: ${detail}`,
        dedupeScope,
      );
    } catch {
      notifyResult = 'failed';
    }
    if (notifyResult !== 'sent' && notifyResult !== 'queued' && notifyResult !== 'skipped_pending') {
      const latest = store.getPair(project, taskId)?.state.scheduling;
      if (latest && latest.epoch === baseEpoch && latest.baseConflictNotified && (!requireDependsOn || latest.dependsOn.length > 0)) {
        store.patchScheduling(
          project,
          taskId,
          latest,
          {
            ...latest,
            baseConflictNotified: undefined,
            baseConflictRetryAt: this.#now() + TASK_PAIR_BOTH_IDLE_CHECK_INTERVAL_MS,
          },
          this.#now(),
        );
      }
    }
  }

  #syncAutoResumeTimer(earliestAutoResumeAt: number | undefined): void {
    if (this.#autoResumeTimer) {
      clearTimeout(this.#autoResumeTimer);
      this.#autoResumeTimer = undefined;
    }
    if (this.#suspensionStopped || earliestAutoResumeAt === undefined) return;
    const delay = Math.min(
      Math.max(0, earliestAutoResumeAt - this.#now()),
      TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS,
    );
    this.#autoResumeTimer = setTimeout(() => {
      this.#autoResumeTimer = undefined;
      if (this.#suspensionStopped) return;
      void this.reconcileSuspensions().catch((err) => logger.warn({ err }, 'pair auto-resume reconciliation failed'));
    }, delay);
    this.#autoResumeTimer.unref?.();
  }

  /**
   * Synchronously clear expired manual-pause timers and arm the next single-shot timer.
   * Never awaits delivery, dependency base resolution, or queue admission so an in-flight
   * async reconciliation pass for another pair cannot delay an expired pause or timer arming.
   */
  #processAutoResumesSync(): boolean {
    if (this.#suspensionStopped || this.#processingAutoResumes) return false;
    this.#processingAutoResumes = true;
    const store = getTaskPairStore();
    let changed = false;
    let earliestAutoResumeAt: number | undefined;
    try {
      for (const original of store.listActivePairsShared()) {
        if (this.#suspensionStopped) break;
        const s = original.state.scheduling;
        if (!s || !s.manual || typeof s.autoResumeAt !== 'number' || !Number.isFinite(s.autoResumeAt)) continue;
        const now = this.#now();
        if (now >= s.autoResumeAt) {
          const next: TaskPairScheduling = {
            ...s,
            epoch: s.epoch + 1,
            manual: false,
            autoResumeAt: undefined,
            resumePending: s.dependsOn.length === 0,
            admitted: false,
            since: now,
            ...(s.dependsOn.length === 0 ? { note: undefined } : {}),
          };
          const saved = store.patchScheduling(original.project, original.state.taskId, s, next, now);
          if (!saved) continue;
          changed = true;
          emitSchedulingTimelineEvent(saved, {
            writer: 'daemon',
            role: 'daemon',
            verb: 'RESUME',
            eventId: `auto-resume:${saved.state.taskId}:${next.epoch}`,
          });
        } else {
          earliestAutoResumeAt = earliestAutoResumeAt === undefined
            ? s.autoResumeAt
            : Math.min(earliestAutoResumeAt, s.autoResumeAt);
        }
      }
    } finally {
      this.#processingAutoResumes = false;
      this.#syncAutoResumeTimer(earliestAutoResumeAt);
    }
    return changed;
  }

  /**
   * Synchronously admit eligible `resumePending` pairs and dispatch each delivery
   * independently (deduped per task) so a slow or hung delivery for one pair never
   * blocks another pair whose pause timer or dependencies have already cleared.
   */
  #schedulePendingResumes(): Array<Promise<void>> {
    if (this.#suspensionStopped || this.#schedulingPendingResumes) return [];
    this.#schedulingPendingResumes = true;
    const started: Array<Promise<void>> = [];
    const store = getTaskPairStore();
    try {
      for (const original of store.listActivePairsShared()) {
        if (this.#suspensionStopped) break;
        const stored = store.getPair(original.project, original.state.taskId) ?? original;
        let s = stored.state.scheduling;
        if (!s || s.manual || s.dependsOn.length || !s.resumePending || (s.resumeRetryAt ?? 0) > this.#now()) continue;
        const key = `${stored.project}\0${stored.state.taskId}\0${s.epoch}`;
        if (this.#inFlightResumeTasks.has(key)) continue;
        const busy = [stored.state.executor, stored.state.auditor].some((name) => !!name && name !== TASK_PAIR_NO_AUDITOR && this.#liveBusy(name));
        if (busy) continue;
        if (!s.admitted && stored.state.status !== 'queued') {
          const occupied = store.listActivePairsShared(stored.project).filter((p) => p.state.brain === stored.state.brain && p.state.taskId !== stored.state.taskId && this.#occupiesSlot(p)).length;
          if (occupied >= resolveTaskPairMaxConcurrency(stored.state.brain)) continue;
          const saved = store.patchScheduling(stored.project, stored.state.taskId, s, { ...s, admitted: true }, this.#now());
          if (!saved) continue;
          s = saved.state.scheduling!;
        }
        this.#inFlightResumeTasks.add(key);
        const delivery = this.#deliverAdmittedResume(stored.project, stored.state.taskId, stored.state, s, key)
          .catch((err) => logger.warn({ err, project: stored.project, taskId: stored.state.taskId }, 'pair resume delivery failed'))
          .finally(() => {
            this.#inFlightResumeTasks.delete(key);
            this.#pendingResumePromises.delete(delivery);
          });
        this.#pendingResumePromises.add(delivery);
        started.push(delivery);
      }
    } finally {
      this.#schedulingPendingResumes = false;
    }
    return started;
  }

  async #deliverAdmittedResume(
    project: string,
    taskId: string,
    state: TaskPairState,
    s: TaskPairScheduling,
    dedupKey: string,
  ): Promise<void> {
    const store = getTaskPairStore();
    let saved: StoredTaskPair | undefined;
    try {
      let result: 'sent' | 'queued' | 'skipped_pending' | 'no_session' | 'failed' | 'suspended' = 'sent';
      const side = taskPairSideToAct({ ...state, scheduling: undefined });
      const target = side === 'auditor' ? state.auditor : side === 'executor' ? state.executor : undefined;
      if (state.status !== 'queued' && target && target !== TASK_PAIR_NO_AUDITOR) {
        try {
          result = await sendTaskPairMessage(
            target,
            taskId,
            TASK_PAIR_RESUME_REASON,
            `Resume ${taskId} at its existing ${state.status} stage. Preserve its round, material and workspace; do not create a new task or repeat completed work.`,
            `epoch-${s.epoch}`,
          );
        } catch {
          result = 'failed';
        }
      }
      if (result !== 'sent' && result !== 'queued' && result !== 'skipped_pending') {
        // A missing/disconnected target is still waiting, not executing. Release
        // admission and back off so the save listener cannot spin on its own CAS.
        store.patchScheduling(
          project,
          taskId,
          s,
          { ...s, admitted: false, resumeRetryAt: this.#now() + TASK_PAIR_BOTH_IDLE_CHECK_INTERVAL_MS },
          this.#now(),
        );
        return;
      }
      saved = store.patchScheduling(
        project,
        taskId,
        s,
        { ...s, resumePending: false, admitted: false, note: undefined, resumeRetryAt: undefined, resumedAt: this.#now() },
        this.#now(),
      );
      if (!saved) return;
      emitSchedulingTimelineEvent(saved, {
        writer: 'daemon',
        role: 'daemon',
        verb: 'RESUME',
        eventId: `resume-settled:${saved.state.taskId}:${s.epoch}`,
      });
      const now = this.#now();
      store.saveLiveness(saved.project, saved.state.taskId, {
        ...saved.liveness,
        activityExecutorAt: now,
        activityAuditorAt: now,
        lastTickAt: now,
        phaseStartedAt: now,
        stageStallPromptAt: undefined,
        stageStallEscalatedAt: undefined,
        silenceExecutor: 0,
        silenceAuditor: 0,
        bothIdleNudgedAt: undefined,
        bothIdleNudgeCount: 0,
      });
    } finally {
      // Release the epoch dedup key before entering runQueue so subsequent pause/resume
      // epochs on the same pair are never blocked by unrelated queue preparation work.
      this.#inFlightResumeTasks.delete(dedupKey);
    }
    await this.runQueue(saved.project, saved.state.brain);
  }

  async #reconcileSuspensionsOnce(): Promise<void> {
    this.#processAutoResumesSync();
    const store = getTaskPairStore();
    for (const original of store.listActivePairsShared()) {
      if (this.#suspensionStopped) return;
      this.#healStaleCapacityFlags(original.project, original.state.taskId);
      if (!original.state.scheduling) continue;
      let stored = store.getPair(original.project, original.state.taskId) ?? original;
      let s = stored.state.scheduling;
      if (!s) continue;
      if (s.dependsOn.length) {
        const deps = s.dependsOn.map((id) => store.getPair(stored.project, id));
        if (deps.some((dep) => !dep || dep.state.status === 'cancelled')) {
          if (!s.failureNotified) {
            const saved = store.patchScheduling(stored.project, stored.state.taskId, s, { ...s, failureNotified: true }, this.#now());
            if (saved) await sendTaskPairMessage(saved.state.brain, saved.state.taskId, TASK_PAIR_DEPENDENCY_FAILURE_REASON,
              `Dependency unavailable/cancelled; ${saved.state.taskId} remains waiting. Inspect dependencies or update the wait; no automatic retry will wake its workers.`, `epoch-${s.epoch}`);
          }
          continue;
        }
        // PASS is not completion: only the Brain's accepted DONE unlocks work.
        if (deps.every((dep) => dep?.state.status === 'done')) {
          const presentDeps = deps.filter((dep): dep is StoredTaskPair => Boolean(dep));
          const requireSingleBase = stored.state.workspaceKind !== 'dir'
            && stored.state.workspaceKind !== TASK_PAIR_WORKSPACE_NONE
            && !stored.state.requestedBaseCommit;
          const resolution = await resolveDependencyBase({
            projectRoot: taskPairProjectRoot(stored.state),
            deps: presentDeps,
            requireSingleBase,
          });
          if (!resolution.ok) {
            await this.#notifyBaseConflict({
              project: stored.project,
              taskId: stored.state.taskId,
              brain: stored.state.brain,
              expectedScheduling: s,
              detail: `${resolution.detail}. ${stored.state.taskId} remains waiting instead of branching from an older HEAD. Integrate or pass an explicit baseCommit to proceed.`,
              dedupeScope: `epoch-${s.epoch}-base-conflict`,
              requireDependsOn: true,
              messagePrefix: 'Cannot auto-stack worktree for',
            });
            continue;
          }
          const next = {
            ...s,
            dependsOn: [],
            resumePending: !s.manual,
            admitted: false,
            baseConflictNotified: undefined,
            baseConflictRetryAt: undefined,
            ...(resolution.base ? { resolvedDependencyBase: resolution.base } : { resolvedDependencyBase: undefined }),
            ...(resolution.sources.length > 0 ? { resolvedDependencySources: resolution.sources } : { resolvedDependencySources: undefined }),
            ...(!s.manual ? { note: undefined } : {}),
          };
          const saved = store.patchScheduling(stored.project, stored.state.taskId, s, next, this.#now());
          if (!saved) continue;
          stored = saved; s = next;
          emitSchedulingTimelineEvent(saved, {
            writer: 'daemon',
            role: 'daemon',
            verb: 'RESUME',
            eventId: `deps-cleared:${saved.state.taskId}:${next.epoch}`,
          });
        }
      }
    }
    const started = this.#schedulePendingResumes();
    if (started.length > 0) await Promise.allSettled(started);
  }

  start(intervalMs = resolveTaskPairHeartbeatMs()): void {
    if (this.#timer) return;
    this.#suspensionStopped = false;
    this.#intervalMs = intervalMs;
    this.#nextTickAt = this.#now() + intervalMs;
    this.#suspensionListener = getTaskPairStore().onPairSaved(() => {
      void this.reconcileSuspensions().catch((err) => logger.warn({ err }, 'pair suspension reconciliation failed'));
    });
    void this.reconcileSuspensions().catch((err) => logger.warn({ err }, 'pair suspension startup reconciliation failed'));
    this.publishBadges();
    // Admit queued work immediately after a daemon restart instead of waiting
    // for the first heartbeat interval.
    void this.#runQueueSweep().catch((error) => logger.warn({ err: error }, 'task-pair: initial queue sweep failed'));
    this.#timer = setInterval(() => {
      void runPeriodicPass('task-pair-heartbeat', () => this.tick()).catch((error) => logger.warn({ err: error }, 'task-pair: heartbeat tick failed'));
    }, intervalMs);
    this.#timer.unref?.();
    // Independent, much cheaper than a full tick: skips legacy import, queue
    // running, and workspace refresh, so an idle pair does not have to wait
    // for the next full heartbeat to be nudged.
    this.#bothIdleTimer = setInterval(() => {
      void this.#runQueueSweep().catch((error) => logger.warn({ err: error }, 'task-pair: queue sweep failed'));
      void runPeriodicPass('task-pair-both-idle', () => this.checkBothIdlePairs()).catch((error) => logger.warn({ err: error }, 'task-pair: both-idle check failed'));
    }, TASK_PAIR_BOTH_IDLE_CHECK_INTERVAL_MS);
    this.#bothIdleTimer.unref?.();
  }

  stop(): void {
    this.#suspensionStopped = true;
    this.#suspensionListener?.();
    this.#suspensionListener = undefined;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    if (this.#bothIdleTimer) clearInterval(this.#bothIdleTimer);
    this.#bothIdleTimer = undefined;
    if (this.#autoResumeTimer) clearTimeout(this.#autoResumeTimer);
    this.#autoResumeTimer = undefined;
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }

  /** Report persisted double-bookings once, without cancelling or rewriting them. */
  #reportStartupParticipantConflicts(): void {
    const bySession = new Map<string, StoredTaskPair[]>();
    for (const stored of getTaskPairStore().listActivePairs()) {
      if (!isPairsEngineProject(stored.project)) continue;
      if (!TASK_PAIR_PARTICIPANT_STATUSES.includes(stored.state.status)) continue;
      for (const session of [stored.state.executor, stored.state.auditor]) {
        if (!session || session === TASK_PAIR_NO_AUDITOR) continue;
        const list = bySession.get(session) ?? [];
        list.push(stored);
        bySession.set(session, list);
      }
    }
    const conflicts = [...bySession.entries()]
      .map(([session, pairs]) => ({ session, pairs: pairs.filter((pair, index) => pairs.findIndex((other) => other.state.taskId === pair.state.taskId) === index) }))
      .filter((entry) => entry.pairs.length > 1);
    if (conflicts.length === 0) return;
    const byBrain = new Map<string, string[]>();
    for (const conflict of conflicts) {
      const line = `${conflict.session}: ${conflict.pairs.map((pair) => pair.state.taskId).join(', ')}`;
      for (const pair of conflict.pairs) {
        const lines = byBrain.get(pair.state.brain) ?? [];
        if (!lines.includes(line)) lines.push(line);
        byBrain.set(pair.state.brain, lines);
      }
    }
    for (const [brain, lines] of byBrain) {
      void sendTaskPairMessage(
        brain,
        '__startup__',
        'participant-conflicts-startup',
        `Startup detected existing open-pair double-booking (no pair was cancelled): ${lines.join('; ')}. Resolve the assignments; future dispatches will wait instead of double-booking.`,
      ).catch(() => { /* delivery logs its own failure */ });
    }
  }
  /** Busy state as of the tick's first look at a session (see tick()). */
  #tickBusy?: Map<string, boolean>;
  #busy(session: string): boolean {
    const known = this.#tickBusy?.get(session);
    if (known !== undefined) return known;
    const busy = this.#liveBusy(session);
    this.#tickBusy?.set(session, busy);
    return busy;
  }
  /**
   * Busy right now, never the tick snapshot.  A tick spans awaits (git, disk),
   * and timeline events call publishBadges() in between; the Brain heartbeat
   * must judge the Brain at the moment it would send, not at the tick's first look.
   */
  #liveBusy(session: string): boolean {
    return (this.#deps.isBusy ?? ((name) => isSessionBusy(name, this.#deps.busyProbe)))(session);
  }

  #pauseMainHeartbeat(sessionId: string): void {
    this.#mainHeartbeatPaused.add(sessionId);
    this.#mainHeartbeatPauseCleared.delete(sessionId);
    this.publishBadges();
  }

  /**
   * Feed the main-session timeline into the pairs heartbeat.  This is called
   * by lifecycle's single timeline listener so a user reply re-arms the
   * projection without reviving the retired legacy supervision engine.
   */
  observeTimelineEvent(event: { sessionId: string; type: string; payload: Record<string, unknown> }): void {
    this.#decisionFollowUps.observe(event);
    // Called for every timeline event of every session (streamed deltas
    // included): only the pairs this session takes part in are looked at, from
    // the store's in-memory index, so an unrelated session costs one Map lookup.
    const related = getTaskPairStore().pairsForSession(event.sessionId);
    if (related.length === 0) return;
    const activePairs = related.filter((stored) => this.#isPairsProject(stored.project));
    const pairs = activePairs.filter((stored) => (
      stored.state.brain === event.sessionId
    ));
    const participantPairs = activePairs.filter((stored) => (
      stored.state.executor === event.sessionId || stored.state.auditor === event.sessionId
    ));
    if (pairs.length === 0 && participantPairs.length === 0) return;
    // A real Brain reply (chat text, marker delivery, or a user message from
    // the main session) resolves the current reminder immediately, even when
    // the event arrives through the lifecycle observer rather than pair
    // service ingestion.
    const replyText = String(event.payload.text ?? event.payload.message ?? '').trim();
    if (replyText && event.type !== 'agent.status' && event.type !== 'session.state') {
      const at = this.#now();
      for (const stored of pairs) {
        // The reply clears the wait and the refresh that follows re-arms it for
        // the same state: net, only the activity clock moved. Use that end
        // state so a reply during a wait is one throttled stamp, not a clear
        // write plus a re-arm write per streamed delta.
        const next = this.brainReplyLiveness({ ...stored, liveness: { ...stored.liveness, brainLastActivityAt: at } }, at);
        // Once the reminder is resolved, every further reply only moves the
        // activity clock: keep it in memory and rewrite SQLite once per interval.
        getTaskPairStore().saveLivenessActivityStamp(stored.project, stored.state.taskId, next);
      }
    }
    if (event.type === 'agent.status') {
      const status = String(event.payload.status ?? '').toLowerCase();
      if (status === 'needs_input' || status === 'supervision_needs_input') this.#pauseMainHeartbeat(event.sessionId);
    } else if (event.type === 'assistant.text' && pairs.length > 0 && event.payload.streaming !== true
      && event.payload.automation !== true && hasTaskPairNeedsDecisionMarker(String(event.payload.text ?? ''))) {
      // The main session is idle and stuck: it needs the user's decision (see TASK_PAIR_NEEDS_DECISION_RULE).
      this.#pauseMainHeartbeat(event.sessionId);
    } else if (event.type === 'session.state') {
      const state = String(event.payload.state ?? '').toLowerCase();
      if (state === 'running' || state === 'idle') this.publishBadges();
      if (state === 'idle') {
        const keys = new Set(participantPairs.map((stored) => `${stored.project}\u0000${stored.state.brain}`));
        for (const key of keys) {
          const [project, brain] = key.split('\u0000');
          if (project && brain) void this.runQueue(project, brain).catch((error) => logger.warn({ err: error, project, brain }, 'task-pair: idle queue admission failed'));
        }
        if (participantPairs.some((stored) => {
          const s = stored.state.scheduling;
          return !!s && !s.manual && s.dependsOn.length === 0 && s.resumePending === true;
        })) {
          void this.reconcileSuspensions().catch((error) => logger.warn({ err: error, sessionId: event.sessionId }, 'task-pair: idle suspension reconciliation failed'));
        }
      }
    } else if (event.type === 'user.message' && event.payload.automation !== true
      && String(event.payload.text ?? '').trim()) {
      this.#mainHeartbeatPaused.delete(event.sessionId);
      this.#mainHeartbeatPauseCleared.add(event.sessionId);
      this.publishBadges();
    }
  }

  /** Safety admission sweep; bounded to 30s so missed lifecycle events cannot stall a queue. */
  async #runQueueSweep(): Promise<void> {
    await this.reconcileSuspensions();
    const keys = new Set<string>();
    for (const stored of getTaskPairStore().listActivePairs()) {
      if (isPairsEngineProject(stored.project) && stored.state.status === 'queued') {
        keys.add(`${stored.project}\u0000${stored.state.brain}`);
      }
    }
    for (const key of keys) {
      const [project, brain] = key.split('\u0000');
      if (project && brain) await this.runQueue(project, brain);
    }
  }
  /**
   * A real, structured rate/usage limit (`provider_rate_limited`, a weekly
   * quota, `availability=limited`, ...). This is the ONLY case that fails
   * over to a different provider family: the session cannot serve this
   * account's quota at all, so retrying it (same or different work) will not
   * help until the provider says otherwise.
   */
  #rateLimited(session: string): boolean {
    return (this.#deps.isLimited ?? ((name) => isSessionProviderLimited(name)))(session);
  }

  /**
   * A transient provider refusal (owner correction, tsk_cd_limit_failover
   * addendum 2): "Selected model is at capacity" and similar overload/rate-
   * limit-shaped HTTP errors are NOT a quota limit -- the same session
   * typically works again within a heartbeat or two. This never fails over
   * or switches provider; the affected side just backs off (held without a
   * wasted nudge it cannot answer) and is retried on the next heartbeat.
   */
  #capacityLimited(session: string): boolean {
    return hasRecentTaskPairProviderError(session, this.#now(), this.#intervalMs);
  }
  #poolOf(brain: string, session: string) { return (this.#deps.poolOf ?? ((b, s) => poolOfSession(b, s)))(brain, session); }

  #queueOperationTimeoutMs(): number {
    const raw = Number(process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV]);
    return Number.isFinite(raw) && raw >= 1 ? raw : TASK_PAIR_QUEUE_OPERATION_TIMEOUT_MS;
  }

  #participantHealthMs(): number { return resolveTaskPairParticipantHealthMs(); }
  #stageStallMs(): number { return resolveTaskPairStageStallMs(); }
  #stageStallEscalateMs(): number { return resolveTaskPairStageStallEscalateMs(); }

  async #withQueueTimeout<T>(operation: Promise<T>, label: string, taskId: string, onTimeout?: () => void): Promise<T | undefined> {
    const timeoutMs = this.#queueOperationTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            logger.info({ taskId, label, timeoutMs }, 'task-pair: queue operation timed out');
            try { onTimeout?.(); } catch { /* ignore */ }
            resolve(undefined);
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      logger.info({ err: error, taskId, label }, 'task-pair: queue operation failed');
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #queueProvision(input: { brain: string; role: TaskPairPickRole; pool: 'primary' | 'economy'; exclude?: ReadonlySet<string>; project: string; taskId: string; requestedModel?: string; avoidProviderFamily?: string; dependsOn?: readonly string[] }): Promise<string | undefined> {
    const key = `${input.project}\0${input.taskId}\0${input.role}`;
    const existing = this.#inFlightProvisions.get(key);
    if (existing) return existing;
    const promise = (async () => {
      if (this.#deps.provision) {
        return this.#withQueueTimeout(this.#deps.provision(input), 'provision', input.taskId);
      }
      return this.#provision(input, { perCandidateTimeout: true });
    })().finally(() => {
      if (this.#inFlightProvisions.get(key) === promise) this.#inFlightProvisions.delete(key);
    });
    this.#inFlightProvisions.set(key, promise);
    return promise;
  }

  #clearRecoveredErrorNotices(stored: StoredTaskPair): void {
    const pair = stored.state;
    const store = getTaskPairStore();
    const current = store.getPair(stored.project, pair.taskId);
    if (!current) return;
    const recoveredNames: string[] = [];
    for (const name of [pair.executor, pair.auditor]) {
      if (!name || name === TASK_PAIR_NO_AUDITOR) continue;
      const record = getSession(name);
      if (!record || record.state === 'error') continue;
      const hadActiveError = current.liveness.participantRecoveryErrorActive?.[name] === true;
      const hasStaleNotice = current.liveness.notified.some((item) => (
        (item.startsWith(`participant-recovery:${name}:`) || item.startsWith(`participant-recovery-cap:${name}:`))
        && item.includes(':error:')
      ));
      if (hadActiveError || hasStaleNotice) {
        recoveredNames.push(name);
      }
    }
    if (recoveredNames.length === 0) return;
    const isStaleErrorNotice = (item: string) => (
      recoveredNames.some((name) => (
        (item.startsWith(`participant-recovery:${name}:`) || item.startsWith(`participant-recovery-cap:${name}:`))
        && item.includes(':error:')
      ))
    );
    for (const key of [...this.#participantRecoveryNoticeKeys]) {
      if (isStaleErrorNotice(key)) this.#participantRecoveryNoticeKeys.delete(key);
    }
    const nextGenerations = { ...current.liveness.participantRecoveryGenerations };
    const nextErrorActive = { ...current.liveness.participantRecoveryErrorActive };
    for (const name of recoveredNames) {
      nextGenerations[name] = (nextGenerations[name] ?? 0) + 1;
      delete nextErrorActive[name];
    }
    store.saveLiveness(stored.project, pair.taskId, {
      ...current.liveness,
      participantRecoveryGenerations: nextGenerations,
      participantRecoveryErrorActive: Object.keys(nextErrorActive).length > 0 ? nextErrorActive : undefined,
      notified: current.liveness.notified.filter((item) => !isStaleErrorNotice(item)),
    });
  }

  /**
   * Recover a participant whose provider is in an error state (or whose
   * acting turn has gone idle without any material activity for the bounded
   * health window).  This intentionally excludes Brain, queued pairs and
   * sessions that still report busy: a long legitimate provider operation is
   * not a crash.  restartSession carries the durable three-in-five-minute
   * restart budget, so daemon ticks cannot create an unbounded restart loop.
   */
  async #recoverParticipant(stored: StoredTaskPair, now: number): Promise<boolean> {
    if (!this.#scheduleStillCurrent(stored.project, stored.state)) return true;
    const pair = stored.state;
    if (!TASK_PAIR_OPEN_STATUSES.includes(pair.status)
      || pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
      || pair.status === 'passed') return false;
    const actingSide = taskPairSideToAct(pair);
    if (!actingSide) return false;
    const waitingOnBrainFlags = (pair.flags.includes('needs_input') || pair.flags.includes('blocked')) && !pair.lastWaitResolution;
    const waitingOnBrain = waitingOnBrainFlags || !!latestUnresolvedDecisionRequest(stored.project, pair);
    const candidates: Array<{ side: 'executor' | 'auditor'; name: string | undefined; activityAt: number | undefined }> = [
      { side: 'executor', name: pair.executor, activityAt: stored.liveness.activityExecutorAt ?? stored.liveness.progressExecutorAt },
      { side: 'auditor', name: pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? pair.auditor : undefined, activityAt: stored.liveness.activityAuditorAt ?? stored.liveness.progressAuditorAt },
    ];
    for (const candidate of candidates) {
      if (!candidate.name || (candidate.side !== actingSide && getSession(candidate.name)?.state !== 'error')) continue;
      if (this.#recoverySeenThisTick.has(candidate.name)) continue;
      if (this.#recoveryCountThisTick >= TASK_PAIR_PARTICIPANT_RECOVERY_MAX_PER_TICK) return false;
      const record = getSession(candidate.name);
      if (!record || this.#busy(candidate.name)) continue;
      const crashed = record.state === 'error';
      const transportNoCustomRestart = isStoredTransportSession(record) && !this.#deps.restartParticipant;
      // Transport sessions are provider-managed: tmux restartSession() is a no-op returning false.
      // Never treat healthy idle transport sessions or participants waiting on Brain as needing tmux recovery.
      const silent = !waitingOnBrain
        && !transportNoCustomRestart
        && record.state === 'idle'
        && candidate.side === actingSide
        && now - (candidate.activityAt ?? pair.updatedAt) >= this.#participantHealthMs();
      if (!crashed && !silent) continue;
      const latest = getTaskPairStore().getPair(stored.project, pair.taskId);
      const priorAttempts = latest?.liveness.participantRecoveryAttempts ?? 0;
      const priorAt = latest?.liveness.participantRecoveryLastAt ?? 0;
      const activityWatermark = candidate.activityAt ?? 0;
      const recoveryGeneration = latest?.liveness.participantRecoveryGenerations?.[candidate.name] ?? 0;
      const episodeKey = buildRecoveryEpisodeKey(candidate.name, record, activityWatermark, recoveryGeneration);
      const nextErrorActive = crashed
        ? { ...latest?.liveness.participantRecoveryErrorActive, [candidate.name]: true as const }
        : latest?.liveness.participantRecoveryErrorActive;
      const priorBudgetEpisodeKey = latest?.liveness.participantRecoveryEpisodeKey;
      const episodeChangedSinceLastAttempt = priorBudgetEpisodeKey !== episodeKey;
      const recoveryKey = `participant-recovery:${episodeKey}`;
      const capKey = `participant-recovery-cap:${episodeKey}`;
      const windowElapsed = priorAt > 0 && now - priorAt >= TASK_PAIR_PARTICIPANT_RECOVERY_WINDOW_MS;
      const resetWindowBudget = episodeChangedSinceLastAttempt && windowElapsed;

      if (transportNoCustomRestart && crashed) {
        this.#recoverySeenThisTick.add(candidate.name);
        const alreadyNotified = !!latest && (
          latest.liveness.notified.includes(recoveryKey)
          || this.#participantRecoveryNoticeKeys.has(recoveryKey)
        );
        if (!alreadyNotified && latest) {
          this.#participantRecoveryNoticeKeys.add(recoveryKey);
          getTaskPairStore().saveLiveness(stored.project, pair.taskId, {
            ...latest.liveness,
            participantRecoveryLastAt: now,
            participantRecoveryEpisodeKey: episodeKey,
            participantRecoveryErrorActive: nextErrorActive,
            notified: [...latest.liveness.notified, recoveryKey],
          });
          this.#queueLineNotice(latest.state, 'participant-recovery-failed', `Participant ${candidate.name} is in an error state for ${pair.taskId}; transport sessions require provider recovery or Brain intervention.`);
        }
        return true;
      }

      const effectivePriorAttempts = resetWindowBudget ? 0 : priorAttempts;
      if (effectivePriorAttempts >= TASK_PAIR_PARTICIPANT_RECOVERY_MAX_ATTEMPTS) {
        // Never overwrite participantRecoveryEpisodeKey on a cap skip: a new episode first
        // observed inside the cooldown window must remain distinct so it gets a recovery
        // attempt once the 5-minute window elapses.
        if (latest && !latest.liveness.notified.includes(capKey) && !this.#participantRecoveryNoticeKeys.has(capKey)) {
          this.#participantRecoveryNoticeKeys.add(capKey);
          getTaskPairStore().saveLiveness(stored.project, pair.taskId, {
            ...latest.liveness,
            ...(crashed ? { participantRecoveryErrorActive: nextErrorActive } : {}),
            participantRecoveryEscalatedAt: now,
            notified: [...latest.liveness.notified, capKey],
          });
          this.#queueLineNotice(latest.state, 'participant-recovery-cap', `Participant ${candidate.name} exceeded the automatic recovery limit for ${pair.taskId}; Brain intervention is required.`);
        }
        return true;
      }
      this.#recoverySeenThisTick.add(candidate.name);
      this.#recoveryCountThisTick += 1;
      const attemptAt = now;
      if (resetWindowBudget) this.#participantRecoveryNoticeKeys.delete(capKey);
      if (latest) {
        getTaskPairStore().saveLiveness(stored.project, pair.taskId, {
          ...latest.liveness,
          participantRecoveryAttempts: effectivePriorAttempts + 1,
          participantRecoveryLastAt: attemptAt,
          participantRecoveryEpisodeKey: episodeKey,
          ...(resetWindowBudget ? { notified: latest.liveness.notified.filter((item) => item !== capKey) } : {}),
          ...(crashed ? { participantRecoveryErrorActive: nextErrorActive } : {}),
          participantRecoveryEscalatedAt: undefined,
        });
      }
      const restart = this.#deps.restartParticipant ?? restartSession;
      let inFlight = this.#participantRecovery.get(candidate.name);
      if (!inFlight) {
        inFlight = Promise.resolve(restart(record)).catch((error) => {
          logger.warn({ err: error, session: candidate.name, taskId: pair.taskId }, 'task-pair: participant recovery failed');
          return false;
        }).finally(() => { this.#participantRecovery.delete(candidate.name!); });
        this.#participantRecovery.set(candidate.name, inFlight);
      }
      const ok = await inFlight;
      const fresh = getTaskPairStore().getPair(stored.project, pair.taskId);
      if (!fresh) return ok;
      if (!this.#scheduleStillCurrent(stored.project, pair)) return true;
      // One notice per participant/pair recovery episode, not one per tick or
      // one per retry in the bounded restart window.  The durable key also
      // survives a daemon restart without re-spamming Brain.
      const restarted = getSession(candidate.name);
      const postEpisodeKey = restarted
        ? buildRecoveryEpisodeKey(candidate.name, restarted, activityWatermark, recoveryGeneration)
        : episodeKey;
      const key = recoveryKey;
      const postKey = `participant-recovery:${postEpisodeKey}`;
      const wasNotified = fresh.liveness.notified.includes(key) || this.#participantRecoveryNoticeKeys.has(key);
      const restartId = restarted?.runtimeEpoch
        ?? `${candidate.name}:${restarted?.restarts ?? priorAttempts}:${attemptAt}`;
      const recoveryAlreadyDelivered = fresh.liveness.participantRecoveryRestartId === restartId;
      const addedKeys = [
        ...(!wasNotified ? [key] : []),
        ...(!ok && postKey !== key && !fresh.liveness.notified.includes(postKey) ? [postKey] : []),
      ];
      const next = {
        ...fresh.liveness,
        ...(!ok ? { participantRecoveryEpisodeKey: postEpisodeKey } : {}),
        ...(ok ? {
          participantRecoveryAt: now,
          participantRecoverySession: candidate.name,
          participantRecoveryCount: (fresh.liveness.participantRecoveryCount ?? 0) + 1,
        } : {}),
        ...(addedKeys.length > 0 ? { notified: [...fresh.liveness.notified, ...addedKeys] } : {}),
        ...(ok ? {
          participantRecoveryRestartId: restartId,
          ...(candidate.side === 'executor'
            ? { participantObservedExecutorSession: candidate.name, participantObservedExecutorEpoch: restartId, participantRecoveryExecutorRestartId: restartId }
            : { participantObservedAuditorSession: candidate.name, participantObservedAuditorEpoch: restartId, participantRecoveryAuditorRestartId: restartId }),
        } : {}),
      };
      getTaskPairStore().saveLiveness(stored.project, pair.taskId, next);
      if (ok) {
        const instruction = candidate.side === 'executor' ? fresh.liveness.lastInstructionExecutor : fresh.liveness.lastInstructionAuditor;
        // The runtime epoch/restart id is durable, so a daemon restart or a
        // retry after a failed transport cannot duplicate this state handoff.
        if (!recoveryAlreadyDelivered) {
          await sendTaskPairMessage(
            candidate.name,
            pair.taskId,
            'recovery-resume',
            buildParticipantRecoveryMessage(fresh.state, candidate.side, instruction),
            undefined, [{ project: stored.project, taskId: pair.taskId, epoch: pair.scheduling?.epoch ?? 0 }],
          );
        }
        if (!wasNotified) {
          this.#participantRecoveryNoticeKeys.add(key);
          this.#queueLineNotice(fresh.state, 'participant-recovered', `Participant ${candidate.name} was automatically restarted and its last pair instruction was re-delivered for ${pair.taskId}.`);
        }
        return true;
      }
      if (!wasNotified) {
        this.#participantRecoveryNoticeKeys.add(key);
        if (postKey !== key) this.#participantRecoveryNoticeKeys.add(postKey);
        this.#queueLineNotice(fresh.state, 'participant-recovery-failed', `Participant ${candidate.name} could not be automatically recovered for ${pair.taskId}; the restart budget or provider state requires Brain intervention.`);
      }
      // The attempt (including a bounded failure) handled this pair for the
      // tick.  Do not run the ordinary heartbeat with the stale pre-recovery
      // liveness snapshot and clobber the durable attempt counter.
      return true;
    }
    return false;
  }

  /** Prompt an executor once for a stalled implementing/validation phase, then escalate once. */
  async #checkStageStall(stored: StoredTaskPair, now: number): Promise<void> {
    if (!this.#scheduleStillCurrent(stored.project, stored.state)) return;
    const pair = stored.state;
    if (!['working', 'in_audit', 'awaiting_audit', 'rework'].includes(pair.status)) return;
    const store = getTaskPairStore();
    let liveness = stored.liveness;
    const phase = pair.status;
    const phaseChanged = liveness.phase !== phase;
    if (phaseChanged || liveness.phaseStartedAt === undefined || liveness.lastMaterialAt === undefined) {
      liveness = {
        ...liveness,
        phase,
        phaseStartedAt: phaseChanged ? pair.updatedAt : (liveness.phaseStartedAt ?? pair.updatedAt),
        lastMaterialAt: liveness.lastMaterialAt ?? pair.updatedAt,
        ...(phaseChanged ? { stageStallPromptAt: undefined, stageStallEscalatedAt: undefined } : {}),
      };
      store.saveLiveness(stored.project, pair.taskId, liveness);
    }
    if (this.#busy(pair.executor ?? '') || now - (liveness.lastMaterialAt ?? pair.updatedAt) < this.#stageStallMs()) return;
    if (liveness.stageStallPromptAt === undefined) {
      const prompt = `Pair ${pair.taskId} has had no material progress in ${phase} for ${Math.round((now - (liveness.lastMaterialAt ?? pair.updatedAt)) / 60_000)} minutes. Report blockers + options or progress now.`;
      liveness = { ...liveness, stageStallPromptAt: now };
      store.saveLiveness(stored.project, pair.taskId, liveness);
      if (pair.executor) await sendTaskPairMessage(pair.executor, pair.taskId, 'stage-stall-prompt', prompt);
      return;
    }
    if (liveness.stageStallEscalatedAt === undefined && now - liveness.stageStallPromptAt >= this.#stageStallEscalateMs()) {
      const escalated = { ...liveness, stageStallEscalatedAt: now };
      store.saveLiveness(stored.project, pair.taskId, escalated);
      this.#queueLineNotice(pair, 'stage-stall', `Pair ${pair.taskId} has stalled in ${phase}: no material event since ${new Date(liveness.lastMaterialAt ?? pair.updatedAt).toISOString()}, and the executor prompt received no progress after the escalation window.`);
    }
  }

  /** Remind Brain about an unanswered participant request, at most once per five minutes. */
  #checkPendingDecision(stored: StoredTaskPair, now: number): void {
    const pair = stored.state;
    if (!TASK_PAIR_DECISION_REMINDER_STATUSES.includes(pair.status) || isTaskPairSuspended(pair)) return;
    const store = getTaskPairStore();
    const latestRequest = latestUnresolvedDecisionRequest(stored.project, pair);
    if (!latestRequest) return;
    if (!taskPairDecisionReminderDue({
      status: pair.status, now, pairUpdatedAt: pair.updatedAt,
      latestRequestAt: latestRequest.at, latestDecisionAt: undefined, reminderAt: stored.liveness.decisionReminderAt,
    })) return;
    store.saveLiveness(stored.project, pair.taskId, { ...stored.liveness, decisionReminderAt: now });
    this.#queueLineNotice(
      pair,
      'decision-pending',
      `Pair ${pair.taskId} has an unanswered ${latestRequest.kind} for round ${Math.max(1, pair.round)} since ${new Date(latestRequest.at).toISOString()}; Brain must record the final decision with pair_decision_record.`,
    );
  }

  /**
   * Keep an escalated executor from disappearing forever.  The first Brain
   * escalation is immediate; subsequent reminders are durable and back off
   * 30m, 60m, then a capped 120m interval until executor progress clears it.
   */
  #checkEscalatedExecutor(stored: StoredTaskPair, now: number): void {
    const pair = stored.state;
    const live = stored.liveness;
    if (!pair.flags.includes('executor_silent') || !pair.executor) return;
    const escalatedAt = live.executorEscalationAt;
    if (!escalatedAt || live.progressExecutorAt > escalatedAt) return;
    const count = live.executorEscalationReminderCount ?? 0;
    const interval = TASK_PAIR_EXECUTOR_ESCALATION_REMINDER_MS[Math.min(count, TASK_PAIR_EXECUTOR_ESCALATION_REMINDER_MS.length - 1)]!;
    const since = live.executorEscalationLastAt ?? escalatedAt;
    if (now - since < interval) return;
    const next = {
      ...live,
      executorEscalationReminderCount: count + 1,
      executorEscalationLastAt: now,
    };
    getTaskPairStore().saveLiveness(stored.project, pair.taskId, next);
    const silentFor = Math.max(0, now - (live.lastMaterialAt ?? escalatedAt));
    this.#queueLineNotice(
      pair,
      'executor-silent-followup',
      `Executor ${pair.executor} remains silent on ${pair.taskId} for ${Math.round(silentFor / 60_000)} minutes after escalation; last material event was ${new Date(live.lastMaterialAt ?? escalatedAt).toISOString()}. Choose pair_reassign, pair_close action=done force=true only after commit, or pair_close action=cancel.`,
    );
  }

  /**
   * External/session-manager restarts do not pass through #recoverParticipant.
   * Track each participant's runtime epoch and deliver the same durable handoff
   * when an otherwise healthy/idle session is replaced.  The observed epoch is
   * initialized silently, so existing pairs are not spammed on upgrade; every
   * later epoch change is delivered once and persisted before sending.
   */
  async #detectExternalParticipantRestart(stored: StoredTaskPair): Promise<boolean> {
    const pair = stored.state;
    let live = getTaskPairStore().getPair(stored.project, pair.taskId)?.liveness ?? stored.liveness;
    let changed = false;
    let delivered = false;
    for (const candidate of [
      { role: 'executor' as const, name: pair.executor, observed: 'participantObservedExecutorEpoch' as const, observedSession: 'participantObservedExecutorSession' as const, watermark: 'participantRecoveryExecutorRestartId' as const },
      { role: 'auditor' as const, name: pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? pair.auditor : undefined, observed: 'participantObservedAuditorEpoch' as const, observedSession: 'participantObservedAuditorSession' as const, watermark: 'participantRecoveryAuditorRestartId' as const },
    ]) {
      if (!candidate.name) continue;
      if (!this.#scheduleStillCurrent(stored.project, pair)) return delivered;
      const record = getSession(candidate.name);
      const epoch = record?.runtimeEpoch;
      if (!epoch || record.state === 'error') continue;
      if (live[candidate.observedSession] !== undefined && live[candidate.observedSession] !== candidate.name) {
        live = { ...live, [candidate.observedSession]: candidate.name, [candidate.observed]: epoch };
        changed = true;
        continue;
      }
      if (live[candidate.observed] === undefined) {
        live = { ...live, [candidate.observedSession]: candidate.name, [candidate.observed]: epoch };
        changed = true;
        continue;
      }
      if (live[candidate.observed] === epoch) {
        if (live[candidate.observedSession] === undefined) {
          live = { ...live, [candidate.observedSession]: candidate.name };
          changed = true;
        }
        continue;
      }
      live = { ...live, [candidate.observed]: epoch };
      changed = true;
      if (live[candidate.watermark] === epoch) continue;
      live = { ...live, [candidate.watermark]: epoch, participantRecoveryRestartId: epoch };
      getTaskPairStore().saveLiveness(stored.project, pair.taskId, live);
      await sendTaskPairMessage(
        candidate.name,
        pair.taskId,
        'recovery-resume',
        buildParticipantRecoveryMessage(pair, candidate.role, candidate.role === 'executor' ? live.lastInstructionExecutor : live.lastInstructionAuditor),
        undefined, [{ project: stored.project, taskId: pair.taskId, epoch: pair.scheduling?.epoch ?? 0 }],
      );
      delivered = true;
    }
    if (changed && !delivered) getTaskPairStore().saveLiveness(stored.project, pair.taskId, live);
    return delivered;
  }

  #logQueueSkip(project: string, pair: TaskPairState, reason: string): void {
    logger.info({ project, taskId: pair.taskId, reason }, 'task-pair: queue skipped pair');
  }

  #pick(input: { brain: string; role: TaskPairPickRole; pool: 'primary' | 'economy'; exclude: ReadonlySet<string>; project: string; requestedModel?: string; avoidProviderFamily?: string; exceptTaskId?: string; dependsOn?: readonly string[] }): string | undefined {
    if (this.#deps.pickCandidate) return this.#deps.pickCandidate(input);
    return listTaskPairCandidates(input)[0]?.name;
  }

  async #provision(
    input: { brain: string; role: TaskPairPickRole; pool: 'primary' | 'economy'; exclude?: ReadonlySet<string>; project: string; taskId: string; requestedModel?: string; avoidProviderFamily?: string; dependsOn?: readonly string[] },
    opts?: { perCandidateTimeout?: boolean },
  ): Promise<string | undefined> {
    if (this.#deps.provision) return this.#deps.provision(input);
    const parent = getSession(input.brain);
    if (!parent) return undefined;
    const targetPool = input.role === 'auditor' ? 'primary' : input.pool;
    const resolved = buildCreationCandidateConfigs(
      parent,
      input.requestedModel ? { model: input.requestedModel } : undefined,
      {
        role: input.role,
        pool: targetPool,
        ...(input.avoidProviderFamily ? { avoidProviderFamily: input.avoidProviderFamily } : {}),
      },
    );
    if (!resolved.ok) return undefined;
    const { createPairSubSession, discardCreatedSessionIfUnassigned, provisionSupervisionTarget } = await import('../supervision-auto-provision.js');
    for (let i = 0; i < resolved.candidates.length; i += 1) {
      const candidate = resolved.candidates[i]!;
      const idempotencyKey = i === 0
        ? `task-pair:${input.project}:${input.taskId}:${input.role}:${this.#now()}`
        : `task-pair:${input.project}:${input.taskId}:${input.role}:${this.#now()}:fallback-${i}`;
      const controller = opts?.perCandidateTimeout ? new AbortController() : undefined;
      let timedOut = false;
      type ProvisionAttemptOutcome =
        | { ok: true; target: { name: string; sessionInstanceId?: string }; created?: boolean; evidence?: { origin?: string } }
        | { ok: false; reason: string };
      const attemptPromise: Promise<ProvisionAttemptOutcome> = candidate.config.runtimeType === 'process'
        ? createPairSubSession({
            parentSessionName: input.brain,
            config: candidate.config,
            label: taskPairSessionLabel(input.role),
            idempotencyKey,
            ...(controller ? { signal: controller.signal } : {}),
            metadata: {
              createdBy: input.brain,
              pairTaskId: input.taskId,
              role: input.role,
              reason: candidate.reason,
            },
          })
        : provisionSupervisionTarget({
            parentSessionName: input.brain,
            pool: targetPool,
            pairTaskId: input.taskId,
            pairDependsOn: input.dependsOn,
            ...(input.exclude?.size ? { excludeSessionNames: [...input.exclude] } : {}),
            ...(controller ? { signal: controller.signal } : {}),
            // Pool entries stay pool-scoped; secondary/Brain-identical fallbacks
            // and explicitly requested models use manual_explicit with full config
            // so they bypass the pool-membership gate when higher tiers fail.
            ...(input.requestedModel || candidate.reason !== TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL
              ? { provenance: 'manual_explicit' as const, requestedExecutionConfig: candidate.config }
              : { requestedCapabilityId: candidate.config.capabilityId }),
            idempotencyKey,
            taskPairOnDemand: true,
          });
      if (controller) {
        void attemptPromise.then(async (late) => {
          if (!timedOut || !late?.ok) return;
          const wasCreated = late.created === true || late.evidence?.origin === 'spawned';
          if (!wasCreated) return;
          const targetName = late.target.name;
          try {
            const [{ stopSubSession }, { getActiveServerLink }] = await Promise.all([
              import('../subsession-manager.js'),
              import('../active-server-link.js'),
            ]);
            await discardCreatedSessionIfUnassigned(targetName, {
              expectedInstanceId: late.target.sessionInstanceId,
              getSession,
              stopSubSession: (name) => stopSubSession(name, getActiveServerLink()),
            });
          } catch (error) {
            logger.warn({ err: error, targetName, taskId: input.taskId }, 'task-pair: failed to clean up late timed-out provision');
          }
        }).catch(() => undefined);
      }
      const result = opts?.perCandidateTimeout
        ? await this.#withQueueTimeout(attemptPromise, `provision:${candidate.config.model}`, input.taskId, () => {
            timedOut = true;
            controller?.abort();
          })
        : await attemptPromise;
      if (!result) continue;
      if (result.ok) return result.target.name;
      if (
        result.reason === 'parent_unavailable'
        || result.reason === 'cap_reached'
        || result.reason === 'auto_created_cap_reached'
        || result.reason === 'max_spawned'
        || result.reason === 'max_concurrency'
      ) {
        break;
      }
    }
    return undefined;
  }

  // ---- intents from marker ingestion ------------------------------------

  async onIntent(project: string, pair: TaskPairState, intent: TaskPairIntent): Promise<void> {
    if (isTaskPairSuspended(getTaskPairStore().getPair(project, pair.taskId)?.state ?? pair) && intent.kind !== 'slot_changed') return;
    switch (intent.kind) {
      case 'pick_auditor':
      case 'replace_auditor':
        await this.replaceAuditor(project, pair.taskId, intent.kind === 'replace_auditor' ? 'executor blocked on the auditor' : 'no auditor named');
        break;
      case 'pick_executor':
        await this.#pickExecutor(project, pair.taskId);
        break;
      case 'slot_changed':
        await this.runQueue(project, pair.brain);
        break;
      default:
        break;
    }
    this.#checkPools(project, pair.taskId);
    this.publishBadges();
  }

  // ---- heartbeat ---------------------------------------------------------

  async tick(): Promise<void> {
    await this.reconcileSuspensions();
    const now = this.#now();
    const store = getTaskPairStore();
    await taskPairService.retryDecisionNotifications(now);
    const activeForGuard = store.listActivePairs().filter((pair) => isPairsEngineProject(pair.project));
    const derivedRoots = [...new Set(activeForGuard.map((pair) => pair.project))].map((project) => {
      const sessions = listSessions();
      const session = sessions.find((candidate) => candidate.projectName === project && candidate.role === 'brain') ?? sessions.find((candidate) => candidate.projectName === project);
      return session?.projectDir ? { project, root: session.projectDir } : undefined;
    }).filter((target): target is { project: string; root: string } => !!target);
    for (const target of this.#deps.mainCheckoutRoots?.() ?? derivedRoots) {
      const brainActive = this.#deps.brainMainCheckoutActive?.(target.project)
        ?? activeForGuard.some((pair) => pair.project === target.project && (pair.liveness.brainLastActivityAt ?? 0) >= now - 30_000);
      const notice = await mainCheckoutGuard.inspect(target.project, target.root, { brainActive });
      if (notice) {
        const pairs = activeForGuard.filter((pair) => pair.project === target.project);
        const detail = (notice.credentialPaths.length ? 'Credential-like paths have priority: ' + notice.credentialPaths.join(', ') + '. ' : '') + 'Main checkout changed outside the pair workspace: ' + notice.paths.join(', ') + '. Do not auto-delete; move work to the pair workspace.';
        // Writers are not attributed (the owner edits this checkout too), so
        // only Brain is told; participants must not act on others' paths.
        for (const recipient of new Set(pairs.map((pair) => pair.state.brain).filter((name): name is string => !!name))) {
          const covered = pairs.filter((pair) => pair.state.brain === recipient).map((pair) => ({ project: pair.project, taskId: pair.state.taskId }));
          void sendTaskPairMessage(recipient, '__main-checkout__', 'main-checkout-guard', detail, undefined, undefined, covered);
        }
      }
    }
    // A project switched back to `pairs` while the daemon runs gets its
    // in-flight legacy tasks on the next tick, not only at the next start.
    try {
      await (this.#deps.importLegacy ?? defaultImportLegacy)(now);
    } catch (error) {
      logger.warn({ err: error }, 'task-pair: legacy import failed');
    }
    if (!this.#startupParticipantCheckDone) {
      this.#startupParticipantCheckDone = true;
      this.#reportStartupParticipantConflicts();
    }
    // Finished pairs whose head never reached the integration branch: reminded to Brain (integration-drift.ts). In the
    // background and one pass at a time -- git must never hold the heartbeat -- and it asks git only for pairs whose
    // reminder is due.
    void runPeriodicPass('task-pair-integration-drift', () => runIntegrationDriftPass(now)).catch((error) => logger.warn({ err: error }, 'task-pair: integration drift pass failed'));
    const brains = new Map<string, string>();
    // One busy snapshot per tick: the nudge this tick queues for one pair must
    // not make the same idle session look busy for its other pairs.
    this.#tickBusy = new Map();
    // Brain notices raised this tick are collected and sent as one message
    // per Brain (see #queueNotice), instead of one per pair -- a single pool
    // outage or import batch must not spam Brain with N separate escalations.
    this.#pendingNotices = new Map();
    this.#recoverySeenThisTick.clear();
    this.#recoveryCountThisTick = 0;
    try {
    for (const stored of store.listActivePairs()) {
        if (!isPairsEngineProject(stored.project) || isTaskPairSuspended(stored.state)) continue;
        brains.set(stored.state.brain, stored.project);
        try {
          await ensureTaskPairWorkspaceAvailable(stored.project, stored.state.taskId);
          await refreshTaskPairWorkspaceHead(stored.project, stored.state.taskId);
          if (isTaskPairSuspended(store.getPair(stored.project, stored.state.taskId)?.state ?? stored.state)) continue;
          // A participant that is not a session at all cannot be nudged, restarted or recovered: Brain is told its name instead.
          this.#clearRecoveredErrorNotices(stored);
          const freshStored = store.getPair(stored.project, stored.state.taskId) ?? stored;
          const missingParticipant = this.#reportMissingParticipants(freshStored);
          const externallyRecovered = !missingParticipant && await this.#detectExternalParticipantRestart(freshStored);
          const recovered = missingParticipant || externallyRecovered || await this.#recoverParticipant(freshStored, now);
          if (!recovered) {
            this.#checkEscalatedExecutor(freshStored, now);
            // The follow-up reminder updates liveness immediately; refresh the
            // stored pair before the ordinary heartbeat so its stale snapshot
            // cannot overwrite the reminder count/timestamp in the same tick.
            const afterEscalation = store.getPair(stored.project, stored.state.taskId) ?? stored;
            await this.#tickPair(afterEscalation, now);
          }
          const current = store.getPair(stored.project, stored.state.taskId) ?? stored;
          this.#checkPendingDecision(current, now);
          checkTaskPairMissingExplanation(current, now);
          if (!missingParticipant) await this.#checkStageStall(current, now);
        } catch (error) {
          logger.warn({ err: error, taskId: stored.state.taskId }, 'task-pair: pair tick failed');
        }
      }
      for (const [brain, project] of brains) {
        await this.runQueue(project, brain);
        await this.#checkQueueStalls(project, brain, now);
        await this.#checkNoPoolAsk(project, brain, now);
      }
    } finally {
      this.#tickBusy = undefined;
      await this.#flushPendingNotices();
      this.#pendingNotices = undefined;
    }
    // Workspaces of pairs that ended a week ago go (hourly at most).
    await taskPairService.sweepWorkspaces(now);
    // Free space on the worktree volume: the reclaim (if any) runs in the background.
    await taskPairService.checkDiskPressure(now);
    store.prune(now);
    this.#nextTickAt = now + this.#intervalMs;
    this.publishBadges();
  }

  /**
   * Brain notices raised outside a tick (marker-driven, e.g. `onIntent`) send
   * at once, as before. Notices raised during a tick's pair loop or queue run
   * are collected here and flushed as one message per Brain when the tick
   * ends, so N pairs hitting the same pool outage in one heartbeat produce
   * one notice, not N.
   */
  #pendingNotices?: Map<string, PendingBrainNotice[]>;

  #queueNotice(pair: TaskPairState, flag: TaskPairFlag, detail?: string): void {
    if (this.#pendingNotices) {
      const list = this.#pendingNotices.get(pair.brain) ?? [];
      list.push({ pair, flag, detail });
      this.#pendingNotices.set(pair.brain, list);
      return;
    }
    void sendTaskPairMessage(pair.brain, pair.taskId, `brain-${flag}`, buildBrainNoticeMessage(pair, flag, detail));
  }

  /**
   * Same batching as {@link #queueNotice} for a notice with no backing flag
   * (e.g. a queued pair with no brief): a batch of these (a legacy import
   * that lands many brief-less pairs at once) must not spam Brain one message
   * per pair either.
   */
  #queueLineNotice(pair: TaskPairState, reason: string, text: string): void {
    if (this.#pendingNotices) {
      const list = this.#pendingNotices.get(pair.brain) ?? [];
      list.push({ pair, text, reason });
      this.#pendingNotices.set(pair.brain, list);
      return;
    }
    void sendTaskPairMessage(pair.brain, pair.taskId, reason, buildBrainLine(pair, text));
  }

  #retainAuditorNotice(project: string, stored: StoredTaskPair, text: string, key: string): void {
    if (stored.liveness.notified.includes(key)) return;
    const liveness = { ...stored.liveness, notified: [...stored.liveness.notified, key] };
    getTaskPairStore().saveLiveness(project, stored.state.taskId, liveness);
    this.#queueLineNotice(stored.state, 'auditor-reassignment-held', text);
  }

  async #flushPendingNotices(): Promise<void> {
    const pending = this.#pendingNotices;
    if (!pending) return;
    for (const [brain, allEntries] of pending) {
      const entries = allEntries.filter((e) => !getTaskPairStore().pairsForSession(brain).some((p) => p.state.taskId === e.pair.taskId && isTaskPairSuspended(p.state)));
      if (entries.length === 0) continue;
      const expected = (pair: TaskPairState) => getTaskPairStore().pairsForSession(pair.brain)
        .filter((stored) => stored.state.taskId === pair.taskId)
        .map((stored) => ({ project: stored.project, taskId: pair.taskId, epoch: pair.scheduling?.epoch ?? 0 }));
      const lineEntries = entries.filter((entry): entry is PendingBrainLineNotice => 'text' in entry);
      const flagEntries = entries.filter((entry): entry is PendingBrainFlagNotice => !('text' in entry));
      // Line notices batch per reason: N brief-less pairs found in one
      // heartbeat get one digest naming them all plus one example marker,
      // never the same marker repeated once per pair (the actual 215 spam).
      const lineByReason = new Map<string, PendingBrainLineNotice[]>();
      for (const notice of lineEntries) {
        const list = lineByReason.get(notice.reason) ?? [];
        list.push(notice);
        lineByReason.set(notice.reason, list);
      }
      for (const [reason, group] of lineByReason) {
        if (group.length === 1) {
          const notice = group[0]!;
          await sendTaskPairMessage(brain, notice.pair.taskId, notice.reason, buildBrainLine(notice.pair, notice.text), undefined, expected(notice.pair));
        } else if (reason === 'brain-no_brief') {
          await sendTaskPairMessage(brain, TASK_PAIR_AGGREGATE_NOTICE_ID, `${reason}-digest`, buildNoBriefDigestMessage(group.map((notice) => notice.pair.taskId)), undefined, group.flatMap((notice) => expected(notice.pair)));
        } else {
          await sendTaskPairMessage(brain, TASK_PAIR_AGGREGATE_NOTICE_ID, `${reason}-digest`, buildBrainLineDigestMessage(reason, group), undefined, group.flatMap((notice) => expected(notice.pair)));
        }
      }
      if (flagEntries.length === 1) {
        const notice = flagEntries[0]!;
        await sendTaskPairMessage(brain, notice.pair.taskId, `brain-${notice.flag}`, buildBrainNoticeMessage(notice.pair, notice.flag, notice.detail), undefined, expected(notice.pair));
      } else if (flagEntries.length > 1) {
        await sendTaskPairMessage(brain, TASK_PAIR_AGGREGATE_NOTICE_ID, 'brain-aggregate', buildAggregatedBrainNoticeMessage(flagEntries), undefined, flagEntries.flatMap((notice) => expected(notice.pair)));
      }
    }
  }

  /**
   * Session badges: every executor/auditor of an open pair shows the pair
   * heartbeat countdown; sessions that left every open pair are cleared.
   */
  publishBadges(): void {
    const next = new Set<string>();
    const mainPairs = new Map<string, StoredTaskPair[]>();
    const now = this.#now();
    // One engine answer per project per call: it walks the session store, and
    // this loop used to ask it once per open pair.
    const pairsEngine = new Map<string, boolean>();
    const isPairsProject = (project: string): boolean => {
      let value = pairsEngine.get(project);
      if (value === undefined) { value = isPairsEngineProject(project); pairsEngine.set(project, value); }
      return value;
    };
    // Served from the store's in-memory index (read-only): this runs on every
    // pair change and session state change, and used to re-read and re-parse
    // every open pair -- briefs included -- from SQLite each time.
    for (const original of getTaskPairStore().listActivePairsShared()) {
      if (isTaskPairSuspended(original.state)) continue;
      const stored = this.#refreshBrainReminder(original, now);
      if (!TASK_PAIR_OPEN_STATUSES.includes(stored.state.status) || !isPairsProject(stored.project)) continue;
      for (const session of [stored.state.executor, stored.state.auditor]) {
        if (session && session !== TASK_PAIR_NO_AUDITOR) next.add(session);
      }
      const brain = stored.state.brain || projectBrainSession(stored.project);
      const list = mainPairs.get(brain) ?? [];
      list.push(stored);
      mainPairs.set(brain, list);
    }
    const nextHeartbeatAt = Math.max(this.#nextTickAt, this.#now());
    for (const session of next) {
      setSupervisionHeartbeatProjection(session, {
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.PAIR,
        nextHeartbeatAt,
        updatedAt: this.#now(),
      }, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.PAIR);
    }
    for (const session of this.#badgeSessions) {
      if (!next.has(session)) clearSupervisionHeartbeatProjectionSource(session, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.PAIR);
    }
    this.#badgeSessions = next;

    const mainSessions = new Set<string>();
    for (const [brain, pairs] of mainPairs) {
      const brainRecord = getSession(brain);
      if (!brainRecord || brainRecord.role !== 'brain') continue;
      const actionable = pairs.filter((pair) => this.#mainHeartbeatNeedsAction(pair));
      const hasNeedsInput = pairs.some((pair) => pair.state.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION || pair.state.flags.includes('needs_input'));
      if (actionable.length === 0 && !hasNeedsInput) continue;
      mainSessions.add(brain);
      const explicitlyPaused = this.#mainHeartbeatPaused.has(brain);
      const awaitingDecisionPause = hasNeedsInput && !this.#mainHeartbeatPauseCleared.has(brain);
      if (explicitlyPaused || awaitingDecisionPause) {
        setSupervisionHeartbeatProjection(brain, {
          state: SUPERVISION_HEARTBEAT_STATE.PAUSED_NEEDS_INPUT,
          kind: SUPERVISION_HEARTBEAT_KIND.PAIR,
          updatedAt: this.#now(),
        }, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.BRAIN);
        if (explicitlyPaused) {
          for (const due of actionable.filter((pair) => pair.liveness.brainReminderDue)) this.#recordReminderSkip(due, 'brain_needs_input', now);
          continue;
        }
        // Awaiting-decision is shown as paused for the legacy projection, but
        // a due cadence reminder is still delivered through the aggregate
        // heartbeat.  Until the first due point, keep the projection paused.
        if (awaitingDecisionPause && !actionable.some((pair) => pair.liveness.brainReminderDue)) continue;
      }
      const brainBusy = actionable.length > 0 && this.#liveBusy(brain);
      if (actionable.length === 0 || brainBusy) {
        if (brainBusy) {
          for (const due of actionable.filter((pair) => pair.liveness.brainReminderDue)) this.#recordReminderSkip(due, 'brain_busy', now);
        }
        clearSupervisionHeartbeatProjectionSource(brain, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.BRAIN);
        continue;
      }
      if (!awaitingDecisionPause) {
        const nextHeartbeatAt = Math.max(this.#nextTickAt, this.#now());
        setSupervisionHeartbeatProjection(brain, {
          state: SUPERVISION_HEARTBEAT_STATE.ARMED,
          kind: SUPERVISION_HEARTBEAT_KIND.PAIR,
          nextHeartbeatAt,
          updatedAt: this.#now(),
        }, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.BRAIN);
      }
      this.#deliverMainHeartbeat(brain, actionable);
    }
    for (const brain of this.#mainHeartbeatSessions) {
      if (!mainSessions.has(brain)) {
        clearSupervisionHeartbeatProjectionSource(brain, SUPERVISION_HEARTBEAT_PROJECTION_SOURCE.BRAIN);
        this.#mainHeartbeatPauseCleared.delete(brain);
        this.#mainHeartbeatPending.delete(brain);
      }
    }
    // A NEEDS_DECISION pause lasts until the user replies, also across stretches where no pair
    // needs the Brain; it ends once the Brain has no open pair left (all tasks finished).
    for (const brain of this.#mainHeartbeatPaused) if (!mainPairs.has(brain)) this.#mainHeartbeatPaused.delete(brain);
    this.#mainHeartbeatSessions = mainSessions;
    for (const brain of this.#mainHeartbeatDelivered.keys()) {
      if (!mainSessions.has(brain)) this.#mainHeartbeatDelivered.delete(brain);
    }
  }

  #mainHeartbeatNeedsAction(stored: StoredTaskPair): boolean {
    const pair = stored.state;
    if (stored.liveness.brainReminderDue) return true;
    if (pair.status === 'passed') return true;
    return pair.flags.some((flag) => [
      'blocked', 'needs_input', 'needs_auditor', 'executor_silent', 'verdict_inconsistent',
      'awaiting_audit_ignored', 'replacement_churn', 'markers_unresolved', 'all_providers_limited',
      'auditor_capacity_hold', 'no_pool_configured', 'policy_violation', 'waiting_for_capacity',
    ].includes(flag) && !(
      (flag === 'blocked' || flag === 'needs_input') && pair.lastWaitResolution
    ));
  }

  #deliverMainHeartbeat(brain: string, storedPairs: readonly StoredTaskPair[]): void {
    const candidatePairs = storedPairs.filter((stored) => {
      if (stored.liveness.brainReminderDue || stored.state.status !== 'passed') return true;
      const held = [stored.state.executor, stored.state.auditor]
        .filter((session): session is string => !!session && session !== TASK_PAIR_NO_AUDITOR)
        .some((session) => hasRecentTaskPairProviderError(session, this.#now(), this.#intervalMs));
      return !held;
    });
    // The projection may remain armed while a pair waits for its next
    // cadence slot, but idling the Brain must never itself trigger delivery.
    // Only a durable reminderDue slot can enter the aggregate message.
    for (const candidate of candidatePairs.filter((stored) => !stored.liveness.brainReminderDue)) {
      this.#recordReminderSkip(candidate, 'cadence_not_due', this.#now());
    }
    const deliveryPairs = candidatePairs.filter((stored) => stored.liveness.brainReminderDue);
    if (deliveryPairs.length === 0) return;
    const store = getTaskPairStore();
    const allBrainPairs = store.listActivePairs().filter((stored) => (
      isPairsEngineProject(stored.project) && stored.state.brain === brain
    ));
    const now = this.#now();
    // The ten-minute gate is global to a Brain session, not independently
    // reset for each pair.  Persisting the watermark on every pair makes the
    // gate survive restart and prevents a second pair from bypassing it.
    const lastDeliveryValues = allBrainPairs
      .map((stored) => stored.liveness.brainGlobalLastDeliveryAt)
      .filter((at): at is number => at !== undefined);
    const activityValues = allBrainPairs
      .map((stored) => stored.liveness.brainLastActivityAt)
      .filter((at): at is number => at !== undefined);
    const globalLastDelivery = lastDeliveryValues.length > 0 ? Math.max(...lastDeliveryValues) : undefined;
    const globalActivity = activityValues.length > 0 ? Math.max(...activityValues) : undefined;
    if (!isTaskPairBrainReminderGapSatisfied(now, globalLastDelivery, globalActivity)) {
      for (const due of deliveryPairs.filter((pair) => pair.liveness.brainReminderDue)) {
        this.#recordReminderSkip(due, 'min_gap', now);
      }
      return;
    }
    const fingerprint = deliveryPairs.map((stored) => {
      const pair = stored.state;
      return `${pair.taskId}:${pair.status}:${pair.round}:${pair.flags.join(',')}:r${stored.liveness.brainReminderCount ?? 0}:d${stored.liveness.brainReminderDue ? 1 : 0}`;
    }).sort().join('|');
    if (!fingerprint || this.#mainHeartbeatDelivered.get(brain) === fingerprint) return;
    if (this.#mainHeartbeatPending.has(brain)) {
      for (const due of deliveryPairs.filter((pair) => pair.liveness.brainReminderDue)) this.#recordReminderSkip(due, 'delivery_pending', this.#now());
      return;
    }
    this.#mainHeartbeatPending.add(brain);
    // Reserve the shared watermark before handing off the async send.  The
    // delivery helper awaits its transport, so a second scheduler tick can
    // otherwise enter this method before the success continuation persists
    // the timestamp and bypass the global ten-minute gate.  Reserving on all
    // active pairs makes the boundary durable and visible immediately; a
    // definitive transport failure below clears only this reservation.
    const reservationAt = now;
    const reservationPairs = allBrainPairs;
    for (const stored of reservationPairs) {
      store.saveLiveness(stored.project, stored.state.taskId, {
        ...stored.liveness,
        brainGlobalLastDeliveryAt: reservationAt,
      });
    }
    const clearReservation = (): void => {
      for (const reserved of reservationPairs) {
        const current = store.getPair(reserved.project, reserved.state.taskId);
        if (current?.liveness.brainGlobalLastDeliveryAt !== reservationAt) continue;
        store.saveLiveness(reserved.project, reserved.state.taskId, {
          ...current.liveness,
          brainGlobalLastDeliveryAt: undefined,
        });
      }
    };
    const onlyAwaitingDecision = deliveryPairs.length === 1 && deliveryPairs[0]!.state.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION;
    const aggregateReason = onlyAwaitingDecision ? 'brain-decision-reminder' : TASK_PAIR_BRAIN_HEARTBEAT_REASON;
    void sendTaskPairMessage(brain, TASK_PAIR_AGGREGATE_NOTICE_ID, aggregateReason, buildBrainHeartbeatMessage(deliveryPairs.map((stored) => stored.state)), undefined, deliveryPairs.map((p) => ({ project: p.project, taskId: p.state.taskId, epoch: p.state.scheduling?.epoch ?? 0 })))
      .then((result) => {
        // An aggregate names no single pair, so the delivery layer cannot
        // attribute it: record what became of it on every pair it covered.
        for (const covered of deliveryPairs) recordBrainNoticeOutcome(covered, aggregateReason, result);
        this.armBrainDecisionFollowUp({
          brain,
          taskIds: deliveryPairs.filter((covered) => covered.state.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION).map((covered) => covered.state.taskId),
          messageIdPrefix: taskPairMessageIdPrefix(TASK_PAIR_AGGREGATE_NOTICE_ID, aggregateReason),
          result,
        });
        if (result === 'sent' || result === 'queued' || result === 'skipped_pending') {
          const at = this.#now();
          const post = deliveryPairs.map((stored) => {
            const pair = stored.state;
            const reminder = stored.liveness.brainReminderDue;
            const count = (stored.liveness.brainReminderCount ?? 0) + (reminder ? 1 : 0);
            return `${pair.taskId}:${pair.status}:${pair.round}:${pair.flags.join(',')}:r${count}:d0`;
          }).sort().join('|');
          this.#mainHeartbeatDelivered.set(brain, post);
          // Advance the global watermark for every active pair sharing this
          // Brain, including pairs not present in this aggregate's actionable
          // subset. This is the atomic logical boundary for the min-gap gate.
          const activeNow = store.listActivePairs().filter((candidate) => (
            isPairsEngineProject(candidate.project) && candidate.state.brain === brain
          ));
          for (const stored of activeNow) {
            const due = deliveryPairs.find((candidate) => candidate.project === stored.project && candidate.state.taskId === stored.state.taskId);
            store.saveLiveness(stored.project, stored.state.taskId, {
              ...stored.liveness,
              brainGlobalLastDeliveryAt: at,
              ...(due?.liveness.brainReminderDue ? {
                brainReminderDue: false,
                brainReminderLastAt: at,
                brainReminderCount: (stored.liveness.brainReminderCount ?? 0) + 1,
                brainReminderLastDecisionAt: undefined,
                brainReminderLastDecisionReason: undefined,
              } : {}),
            });
            if (due?.liveness.brainReminderDue) {
              this.#recordLivenessDecision({ ...stored, liveness: { ...stored.liveness, brainGlobalLastDeliveryAt: at } }, 'REMIND', 'sent', 'brain_idle', at);
            }
          }
        } else {
          // A missing target or failed transport did not deliver a heartbeat;
          // do not leave a speculative reservation suppressing reminders.
          clearReservation();
        }
      })
      .finally(() => { this.#mainHeartbeatPending.delete(brain); })
      .catch(() => {
        // test and provider transports may reject before delivery.ts can
        // normalize the result; clear the reservation so the next tick can
        // retry instead of suppressing all future reminders for ten minutes.
        clearReservation();
      });
  }

  #brainWaitKey(pair: TaskPairState): string | undefined {
    const relevant = pair.flags.filter((flag) => flag === 'blocked' || flag === 'needs_input').sort().join(',');
    if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) return `awaiting:${pair.round}:${relevant}`;
    if (pair.status === 'passed') return `passed:${pair.round}`;
    if (relevant) return `flags:${pair.round}:${relevant}`;
    return undefined;
  }

  #refreshBrainReminder(stored: StoredTaskPair, now: number): StoredTaskPair {
    const next = this.projectBrainReminder(stored, now);
    if (next === stored.liveness) return stored;
    getTaskPairStore().saveLiveness(stored.project, stored.state.taskId, next);
    return { ...stored, liveness: next };
  }

  /**
   * The liveness a Brain reply at `at` leaves for this pair. A reply resolves
   * the current wait and the reminder refresh right after it re-arms the same
   * wait for the same state; when the wait is already fresh (armed for this
   * state, nothing reminded yet) that round trip changes nothing but the
   * activity clocks, so only those move. Otherwise the wait is cleared and
   * re-armed exactly as before, which is a material change. Pure.
   */
  brainReplyLiveness(stored: StoredTaskPair, at: number): TaskPairLiveness {
    const key = this.#brainWaitKey(stored.state);
    const live = stored.liveness;
    if (key && live.brainWaitKey === key && live.brainWaitStartedAt === Math.min(stored.state.updatedAt, at)
      && (live.brainReminderCount ?? 0) === 0 && live.brainReminderLastAt === undefined
      && !live.brainReminderDue && live.brainReminderResolvedAt === undefined) {
      return { ...live, brainLastActivityAt: at, lastMaterialAt: at };
    }
    const cleared: TaskPairLiveness = {
      ...live, brainLastActivityAt: at, lastMaterialAt: at, brainWaitKey: undefined, brainWaitStartedAt: undefined,
      brainReminderCount: 0, brainReminderLastAt: undefined, brainReminderDue: undefined, brainReminderResolvedAt: at,
      brainReminderLastDecisionAt: undefined, brainReminderLastDecisionReason: undefined,
    };
    return this.projectBrainReminder({ ...stored, liveness: cleared }, at);
  }

  /**
   * The liveness a Brain-reminder refresh leaves for this pair: the same object
   * when nothing changes. Pure, so the per-event paths can ask what a Brain
   * reply nets out to (clear the wait, then re-arm it for the same state)
   * without writing the intermediate step or publishing badges for it.
   */
  projectBrainReminder(stored: StoredTaskPair, now: number): TaskPairLiveness {
    const key = this.#brainWaitKey(stored.state);
    const current = stored.liveness;
    if (!key) {
      if (!current.brainWaitKey && !current.brainReminderDue) return current;
      return { ...current, brainWaitKey: undefined, brainWaitStartedAt: undefined, brainReminderCount: 0, brainReminderLastAt: undefined, brainReminderDue: undefined, brainReminderResolvedAt: undefined, brainReminderLastDecisionAt: undefined, brainReminderLastDecisionReason: undefined };
    }
    let next = current;
    if (current.brainWaitKey !== key) {
      next = { ...current, brainWaitKey: key, brainWaitStartedAt: Math.min(stored.state.updatedAt, now), brainReminderCount: 0, brainReminderLastAt: undefined, brainReminderDue: undefined, brainReminderResolvedAt: undefined, brainReminderLastDecisionAt: undefined, brainReminderLastDecisionReason: undefined };
    } else if (current.brainWaitStartedAt === undefined) {
      next = { ...current, brainWaitStartedAt: Math.min(stored.state.updatedAt, now), brainReminderCount: current.brainReminderCount ?? 0 };
    }
    const started = next.brainReminderLastAt ?? next.brainWaitStartedAt ?? now;
    const count = next.brainReminderCount ?? 0;
    const gapElapsed = isTaskPairBrainReminderGapSatisfied(now, next.brainReminderLastAt, next.brainLastActivityAt);
    // A transient provider-capacity hold is not a Brain decision wait.  Keep
    // the durable wait key, but defer its cadence until capacity clears so a
    // held executor does not receive an unrelated aggregate heartbeat.
    const heldByProvider = [stored.state.executor, stored.state.auditor]
      .filter((session): session is string => !!session && session !== TASK_PAIR_NO_AUDITOR)
      .some((session) => hasRecentTaskPairProviderError(session, now, this.#intervalMs));
    const cadenceEligible = !heldByProvider
      && !stored.state.flags.includes('waiting_for_capacity')
      && !stored.state.flags.includes('all_providers_limited');
    const due = cadenceEligible && !next.brainReminderResolvedAt && gapElapsed
      && isTaskPairBrainReminderDue(started, now, count) && !next.brainReminderDue;
    if (due) next = { ...next, brainReminderDue: true };
    return next;
  }

  #recordLivenessDecision(stored: StoredTaskPair, verb: 'NUDGE' | 'REMIND', effect: string, reason: string, at: number): void {
    if (verb === 'NUDGE' && effect === 'skipped') {
      logger.info({ taskId: stored.state.taskId, verb, effect, reason }, 'task-pair: nudge skipped (not persisted)');
      return;
    }
    if (verb === 'REMIND' && effect === 'skipped') {
      const recent = getTaskPairStore().listEvents(stored.project, stored.state.taskId, 200)
        .find((event) => event.verb === verb && event.effect === 'skipped' && event.attrs.reason === reason);
      if (recent && at - recent.at < TASK_PAIR_SKIPPED_DECISION_BACKOFF_MS) return;
    }
    const id = `heartbeat:${verb.toLowerCase()}:${stored.project}:${stored.state.taskId}:${at}:${reason}`;
    getTaskPairStore().recordEvent({
      id, project: stored.project, taskId: stored.state.taskId, writer: 'daemon', role: 'daemon', verb,
      attrs: { reason }, effect, unusual: false, source: 'heartbeat', fromStatus: stored.state.status, toStatus: stored.state.status, at,
    });
    logger.info({ taskId: stored.state.taskId, verb, effect, reason }, `task-pair: ${verb.toLowerCase()} decision`);
  }

  #recordReminderSkip(stored: StoredTaskPair, reason: string, at: number): void {
    const live = stored.liveness;
    if (!live.brainReminderDue && reason !== 'cadence_not_due') return;
    if (live.brainReminderLastDecisionReason === reason) return;
    const next = { ...live, brainReminderLastDecisionAt: at, brainReminderLastDecisionReason: reason };
    getTaskPairStore().saveLiveness(stored.project, stored.state.taskId, next);
    this.#recordLivenessDecision({ ...stored, liveness: next }, 'REMIND', 'skipped', reason, at);
  }

  async #tickPair(stored: StoredTaskPair, now: number): Promise<void> {
    if (!this.#scheduleStillCurrent(stored.project, stored.state)) return;
    if (stored.state.scheduling?.resumedAt && now - stored.state.scheduling.resumedAt < this.#intervalMs) return;
    let pair = stored.state;
    const store = getTaskPairStore();
    // Owner report (tsk_cd_limit_failover addendum) + capacity flag self-heal:
    // clear stale capacity/provider wait flags and `needs_auditor` once healthy
    // roles are assigned or the pair is no longer queued.
    stored = this.#healStaleCapacityFlags(stored.project, pair.taskId) ?? stored;
    pair = stored.state;
    const side = taskPairSideToAct(pair);
    const liveness: TaskPairLiveness = { ...stored.liveness, notified: [...stored.liveness.notified] };
    const previousTick = liveness.lastTickAt;
    liveness.lastTickAt = now;
    if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
      store.saveLiveness(stored.project, pair.taskId, liveness);
      return;
    }
    if (!side) { store.saveLiveness(stored.project, pair.taskId, liveness); return; }

    const session = side === 'executor' ? pair.executor : pair.auditor;
    if (side === 'auditor' && (!session || session === TASK_PAIR_NO_AUDITOR)) {
      store.saveLiveness(stored.project, pair.taskId, liveness);
      await this.replaceAuditor(stored.project, pair.taskId, 'no auditor');
      return;
    }
    if (!session) { store.saveLiveness(stored.project, pair.taskId, liveness); return; }

    // A REAL rate/usage limit is reassigned at once, preferring a different
    // provider family so a whole-family outage does not just hand the pair to
    // another session behind the same limit. Only when no replacement at all
    // is available does the pair wait, flagged and aggregated to Brain rather
    // than escalated per pair.
    //
    // Owner correction (tsk_cd_limit_failover addendum 2): a transient
    // provider refusal ("Selected model is at capacity") is NOT a rate limit
    // and never fails over -- it is treated exactly like ordinary silence
    // below (held without a nudge it cannot answer, escalated only once the
    // silence limit is reached), just retried on the same session.
    if (this.#rateLimited(session)) {
      store.saveLiveness(stored.project, pair.taskId, liveness);
      if (side === 'auditor') await this.replaceAuditor(stored.project, pair.taskId, 'auditor hit a provider usage limit', { dueToLimit: true });
      else await this.#replaceExecutor(stored.project, pair.taskId, 'executor hit a provider usage limit', { dueToLimit: true });
      return;
    }
    const capacityLimited = this.#capacityLimited(session);

    // A pair is stuck only when *both* participants have been quiet since the
    // previous heartbeat -- a tick-boundary comparison, correct at this 6-
    // minute granularity (unlike an absolute duration: a check this
    // infrequent cannot otherwise tell "idle the whole window" from "just
    // became active moments before this tick runs"). The faster, absolute-
    // duration-based #maybeNudgeBothIdle (checkBothIdlePairs, every 30s)
    // normally already handles this sooner; reached here too so `.tick()`
    // alone (as tests drive it) still covers it without that faster timer
    // running, deduped via liveness.bothIdleNudgedAt so the two never both
    // fire for the same idle spell.
    if (await this.#maybeNudgeBothQuietSinceTick(stored, pair, liveness, previousTick, now)) return;
    // Even a resolved async helper yields to markers/reassignment. An obsolete
    // tick applies no state/liveness or role-dependent actions; next tick recomputes.
    const afterAwait = store.getPair(stored.project, pair.taskId);
    if (!afterAwait || afterAwait.revision !== stored.revision) return;
    Object.assign(liveness, afterAwait.liveness, { lastTickAt: Math.max(now, afterAwait.liveness.lastTickAt) });

    const progressAt = side === 'executor' ? liveness.progressExecutorAt : liveness.progressAuditorAt;
    const activityAt = side === 'executor'
      ? (liveness.activityExecutorAt ?? progressAt)
      : (liveness.activityAuditorAt ?? progressAt);
    // An escalated executor that is working on this pair again can be escalated
    // again if it later goes silent.
    if (side === 'executor' && progressAt > previousTick && pair.flags.includes('executor_silent')) {
      stored = store.savePair(stored.project, { ...pair, flags: pair.flags.filter((flag) => flag !== 'executor_silent'), updatedAt: now }, { expectedRevision: stored.revision, liveness });
      pair = stored.state;
    }
    if (side === 'auditor' && progressAt > previousTick && pair.flags.includes('auditor_capacity_hold')) {
      stored = store.savePair(stored.project, { ...pair, flags: pair.flags.filter((flag) => flag !== 'auditor_capacity_hold'), updatedAt: now }, { expectedRevision: stored.revision, liveness });
      pair = stored.state;
    }
    if (this.#busy(session) || progressAt > previousTick || activityAt > previousTick) {
      store.saveLiveness(stored.project, pair.taskId, liveness);
      return;
    }
    // This side flagged itself blocked/needs_input: escalate once with the
    // real cause (owner report: never the generic no-auditor text when a
    // named, present participant is simply stuck) instead of nudging.
    const flagSide = pair.flagSides.blocked === side || pair.flagSides.needs_input === side;
    const flagged = flagSide && (pair.flags.includes('blocked') || pair.flags.includes('needs_input'));
    if (flagged) {
      store.saveLiveness(stored.project, pair.taskId, liveness);
      this.#escalateBlocked(stored.project, pair.taskId, side);
      return;
    }

    const silence = (side === 'executor' ? liveness.silenceExecutor : liveness.silenceAuditor) + 1;
    if (side === 'executor') liveness.silenceExecutor = silence;
    else liveness.silenceAuditor = silence;
    store.saveLiveness(stored.project, pair.taskId, liveness);

    if (silence < TASK_PAIR_SILENCE_LIMIT) {
      // A capacity-limited session cannot answer right now; a nudge would
      // just fail again. Silently back off and retry on the next heartbeat.
      if (!capacityLimited) {
        liveness.lastNudgedAt = now;
        store.saveLiveness(stored.project, pair.taskId, liveness);
        await sendTaskPairMessage(session, pair.taskId, `${TASK_PAIR_NUDGE_REASON_PREFIX}${side}`, buildNudgeMessage(pair, side));
        this.#recordLivenessDecision({ ...stored, liveness }, 'NUDGE', 'sent', `heartbeat_${side}`, now);
      } else {
        this.#recordLivenessDecision({ ...stored, liveness }, 'NUDGE', 'skipped', `capacity_${side}`, now);
      }
      return;
    }
    if (silence === TASK_PAIR_SILENCE_LIMIT) {
      if (side === 'auditor' && capacityLimited) {
        // Owner correction: a capacity error is never grounds to switch the
        // auditor, however long it persists -- only a REAL rate limit fails
        // over. Tell Brain once; the pair keeps retrying the same auditor.
        this.#escalateCapacityAuditor(stored.project, pair.taskId);
      } else if (side === 'auditor') {
        await this.replaceAuditor(stored.project, pair.taskId, `auditor silent for ${TASK_PAIR_SILENCE_LIMIT} heartbeats`);
      } else {
        const because = capacityLimited
          ? `hit a provider capacity error for ${TASK_PAIR_SILENCE_LIMIT} heartbeats`
          : `silent for ${TASK_PAIR_SILENCE_LIMIT} heartbeats`;
        this.#escalateExecutor(stored.project, pair.taskId, `executor ${because}`);
      }
    }
    // Past the limit: no more nudges until that side makes progress or is reassigned.
  }

  /**
   * Lightweight, frequent (default every 30s, see start()) check independent
   * of the 6-minute heartbeat tick: every open pair whose side(s) to act have
   * ALL been idle for at least TASK_PAIR_BOTH_IDLE_NUDGE_MS gets nudged at
   * once, instead of waiting for the next full heartbeat.
   */
  async checkBothIdlePairs(): Promise<void> {
    const now = this.#now();
    for (const stored of getTaskPairStore().listActivePairs()) {
      if (!isPairsEngineProject(stored.project)) continue;
      try {
        await this.#maybeNudgeBothIdle(stored.project, stored.state.taskId, now);
      } catch (error) {
        logger.warn({ err: error, taskId: stored.state.taskId }, 'task-pair: both-idle check failed');
      }
    }
  }

  /**
   * Absolute-duration version, meaningful at this method's fine (30s) polling
   * granularity: the side(s) whose turn it is (in_audit with a real auditor:
   * the auditor; otherwise the executor -- with no real auditor at all,
   * "both idle" collapses to the executor alone) have ALL been continuously
   * idle for at least the both-idle threshold. See #maybeNudgeBothQuietSinceTick
   * for the coarser, tick-boundary version #tickPair uses instead (a check
   * this infrequent cannot reliably measure a sub-interval duration).
   */
  async #maybeNudgeBothIdle(project: string, taskId: string, now: number): Promise<boolean> {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored) return false;
    const pair = stored.state;
    if (!TASK_PAIR_OPEN_STATUSES.includes(pair.status)) return false;
    // A status with no side to act (awaiting Brain's decision) is not "both
    // idle": the executor has reported and the ball is in Brain's court. The
    // ordinary heartbeat already returns for it; without the same gate here the
    // fast path fell back to the executor, which re-reported DONE on every nudge
    // and kept resetting the idle spell (a nudge every ~2.5 minutes).
    if (!taskPairSideToAct(pair)) return false;
    const executor = pair.executor;
    if (!executor) return false;
    const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? pair.auditor : undefined;
    const isHeld = (sessionName: string) => this.#busy(sessionName) || this.#rateLimited(sessionName) || this.#capacityLimited(sessionName);
    const liveness = stored.liveness;
    const executorIdleSince = liveness.activityExecutorAt ?? liveness.progressExecutorAt;
    // The shared idle spell begins when the LAST participant became idle.
    const idleSince = auditor
      ? Math.max(executorIdleSince, liveness.activityAuditorAt ?? liveness.progressAuditorAt)
      : executorIdleSince;
    if (now - idleSince < this.#bothIdleNudgeMs) return false;
    if (isHeld(executor) || (auditor && isHeld(auditor))) {
      this.#recordLivenessDecision(stored, 'NUDGE', 'skipped', 'participant_held', now);
      return false;
    }
    // The fast trigger fires once per uninterrupted idle spell. Keep a
    // durable count as well as the timestamp: an activity/liveness rewrite
    // racing this check must not turn the same idle spell into an unbounded
    // stream of threshold-paced nudges. The ordinary heartbeat remains
    // responsible for its normal silence cadence and escalation.
    // Equality is a valid re-arm boundary: activity can share the same
    // millisecond as the nudge. Activity normally clears this marker, while
    // the strict comparison is an additional safe guard for older records.
    if ((liveness.bothIdleNudgeCount ?? 0) > 0) return false;
    if (liveness.bothIdleNudgedAt !== undefined && liveness.bothIdleNudgedAt > idleSince) return false;
    return this.#nudgeBothIdleTarget(stored.project, pair, liveness, now);
  }

  /**
   * Coarse, tick-boundary version: "quiet since the previous heartbeat"
   * (compared against the tick BOUNDARY, not an absolute duration -- correct
   * at the 6-minute granularity #tickPair runs at; an absolute-duration check
   * this infrequent cannot otherwise tell "idle the whole window" from "just
   * became active moments before this tick runs", which the fast, 30s
   * #maybeNudgeBothIdle instead measures directly). Skips entirely once the
   * fast check already covered the same idle spell (liveness.bothIdleNudgedAt
   * recent), so the two never both send a nudge for it.
   */
  async #maybeNudgeBothQuietSinceTick(
    stored: StoredTaskPair, pair: TaskPairState, liveness: TaskPairLiveness, previousTick: number, now: number,
  ): Promise<boolean> {
    const executor = pair.executor;
    if (!executor) return false;
    const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? pair.auditor : undefined;
    const isHeld = (sessionName: string) => this.#busy(sessionName) || this.#rateLimited(sessionName) || this.#capacityLimited(sessionName);
    const executorQuiet = !isHeld(executor) && (liveness.activityExecutorAt ?? liveness.progressExecutorAt) <= previousTick;
    // With no real auditor, "both idle" collapses to the executor alone.
    const auditorQuiet = auditor
      ? !isHeld(auditor) && (liveness.activityAuditorAt ?? liveness.progressAuditorAt) <= previousTick
      : true;
    if (!executorQuiet || !auditorQuiet) return false;
    // The fast nudge counts as one silence tick. Do not also send the normal
    // heartbeat nudge when it happened within the last heartbeat interval.
    // It is still handled so #tickPair does not fall through and double-count.
    if (liveness.bothIdleNudgedAt !== undefined && now - liveness.bothIdleNudgedAt < this.#intervalMs) return true;
    return this.#nudgeBothIdleTarget(stored.project, pair, liveness, now);
  }

  /**
   * Shared send/escalate step once a caller has determined the relevant
   * side(s) are both idle: nudges whoever holds the ball (in_audit with a
   * real auditor: the auditor; otherwise the executor), reusing the same
   * liveness counters and TASK_PAIR_SILENCE_LIMIT escalation as the ordinary
   * single-side quiet check. Never acts on a side already flagged
   * blocked/needs_input (its own dedicated path escalates that), or once the
   * executor is already flagged `executor_silent` (no more nudges until it
   * makes progress or is reassigned -- mirrors the single-side check below).
   * Returns true when it sent a nudge or escalated.
   */
  async #nudgeBothIdleTarget(project: string, pair: TaskPairState, liveness: TaskPairLiveness, now: number): Promise<boolean> {
    const executor = pair.executor;
    if (!executor || !this.#scheduleStillCurrent(project, pair)) return false;
    // Defence in depth for every caller: no acting side, no nudge target.
    const side = taskPairSideToAct(pair);
    if (!side) {
      this.#recordLivenessDecision({ project, state: pair, liveness, queueOrder: 0 }, 'NUDGE', 'skipped', 'no_side_to_act', now);
      return false;
    }
    const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? pair.auditor : undefined;
    if (pair.flagSides.blocked || pair.flagSides.needs_input) {
      this.#recordLivenessDecision({ project, state: pair, liveness, queueOrder: 0 }, 'NUDGE', 'skipped', 'participant_flagged', now);
      return false;
    }
    if (pair.flags.includes('executor_silent')) {
      this.#recordLivenessDecision({ project, state: pair, liveness, queueOrder: 0 }, 'NUDGE', 'skipped', 'executor_already_escalated', now);
      return false;
    }

    const target = side === 'auditor' && auditor ? 'auditor' : 'executor';
    const targetSession = target === 'auditor' ? auditor! : executor;
    const silence = (target === 'executor' ? liveness.silenceExecutor : liveness.silenceAuditor) + 1;
    const nextLiveness: TaskPairLiveness = {
      ...liveness,
      notified: [...liveness.notified],
      bothIdleNudgedAt: now,
      bothIdleNudgeCount: (liveness.bothIdleNudgeCount ?? 0) + 1,
      lastNudgedAt: now,
      ...(target === 'executor' ? { silenceExecutor: silence } : { silenceAuditor: silence }),
    };
    getTaskPairStore().saveLiveness(project, pair.taskId, nextLiveness);

    if (silence < TASK_PAIR_SILENCE_LIMIT) {
      const repeat = silence > 1
        ? `This is repeated quiet heartbeat ${silence}; take ownership now.`
        : 'Both sides are idle; take ownership of the next action now.';
      await sendTaskPairMessage(targetSession, pair.taskId, `${TASK_PAIR_NUDGE_REASON_PREFIX}${target}`, buildNudgeMessage(pair, target, repeat));
      this.#recordLivenessDecision({ project, state: pair, liveness: nextLiveness, queueOrder: 0 }, 'NUDGE', 'sent', 'both_idle', now);
    } else if (silence === TASK_PAIR_SILENCE_LIMIT) {
      this.#recordLivenessDecision({ project, state: pair, liveness: nextLiveness, queueOrder: 0 }, 'NUDGE', 'escalated', 'both_idle_silence_limit', now);
      if (target === 'auditor') await this.replaceAuditor(project, pair.taskId, `auditor silent for ${TASK_PAIR_SILENCE_LIMIT} both-idle checks`);
      else this.#escalateExecutor(project, pair.taskId, `both executor and auditor idle for ${TASK_PAIR_SILENCE_LIMIT} both-idle checks`);
    }
    return true;
  }

  /**
   * Owner correction (tsk_cd_limit_failover, r1 audit): a capacity-limited
   * auditor is retried on the same session forever, never replaced -- unlike
   * a real rate limit (replaceAuditor with dueToLimit) or ordinary silence
   * (replaceAuditor). One notice per round, not one per heartbeat.
   */
  #escalateCapacityAuditor(project: string, taskId: string): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.state.flags.includes('auditor_capacity_hold')) return;
    const state = { ...stored.state, flags: [...stored.state.flags, 'auditor_capacity_hold' as TaskPairFlag], updatedAt: this.#now() };
    store.savePair(project, state, { expectedRevision: stored.revision });
    this.#queueNotice(state, 'auditor_capacity_hold', `auditor ${state.auditor} hit a provider capacity error for ${TASK_PAIR_SILENCE_LIMIT} heartbeats; retrying on the same session`);
  }

  /**
   * The acting side flagged itself BLOCKED/NEEDS_INPUT: tell Brain the real
   * cause (owner report: "auditor <session> BLOCKED: <note>", never the
   * generic no-auditor text) once per round, not every heartbeat.
   */
  #escalateBlocked(project: string, taskId: string, side: 'executor' | 'auditor'): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored) return;
    const pair = stored.state;
    const flag = pair.flagSides.blocked === side ? 'blocked' : 'needs_input';
    const key = `${flag}:${side}:${pair.round}`;
    if (stored.liveness.notified.includes(key)) return;
    store.saveLiveness(project, taskId, { ...stored.liveness, notified: [...stored.liveness.notified, key] });
    const session = side === 'executor' ? pair.executor : pair.auditor;
    const verb = flag === 'blocked' ? 'BLOCKED' : 'NEEDS_INPUT';
    const detail = `${side} ${session ?? '(unknown)'} ${verb}${pair.blockedNote ? `: ${pair.blockedNote}` : ''}`;
    this.#queueNotice(pair, flag, detail);
  }

  #escalateExecutor(project: string, taskId: string, reason: string): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.state.flags.includes('executor_silent')) return;
    const now = this.#now();
    const state = { ...stored.state, flags: [...stored.state.flags, 'executor_silent' as TaskPairFlag], updatedAt: now };
    store.savePair(project, state, { expectedRevision: stored.revision,
      liveness: {
        ...stored.liveness,
        executorEscalationAt: now,
        executorEscalationReminderCount: 0,
        executorEscalationLastAt: undefined,
      },
    });
    logger.info({ taskId, reason }, 'task-pair: executor escalated to Brain');
    this.#queueNotice(state, 'executor_silent');
  }

  // ---- auditor replacement ------------------------------------------------

  async replaceAuditor(project: string, taskId: string, reason: string, opts: { dueToLimit?: boolean } = {}): Promise<boolean> {
    if (isTaskPairSuspended(getTaskPairStore().getPair(project, taskId)?.state ?? {})) return false;
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || isTerminalTaskPairStatus(stored.state.status) || stored.state.auditor === TASK_PAIR_NO_AUDITOR) return false;
    const pair = stored.state;
    const hadRealAuditor = !!pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR;
    const auditorRecord = pair.auditor ? getSession(pair.auditor) : undefined;
    const auditorUnavailable = !auditorRecord || auditorRecord.state === 'error';
    const executorWaitingForOwner = reason === 'executor blocked on the auditor'
      && (pair.flags.includes('blocked') || pair.flags.includes('needs_input') || pair.flags.includes('executor_silent'))
      && (pair.flagSides.blocked === 'executor' || pair.flagSides.needs_input === 'executor' || pair.flags.includes('executor_silent'));
    // A BLOCKED/NEEDS_INPUT report is an escalation to Brain, not evidence
    // that a healthy auditor is lost.  Do not bounce the auditor while the
    // owner is deciding; retain the pair's working/in_audit state.
    if (!opts.dueToLimit && hadRealAuditor && !auditorUnavailable
      && (executorWaitingForOwner || (pair.auditorPinned === pair.auditor))) {
      const key = `auditor-reassignment-held:${pair.round}:${reason}`;
      this.#retainAuditorNotice(project, stored,
        executorWaitingForOwner
          ? `Executor is waiting for Brain/owner input; healthy auditor ${pair.auditor} remains assigned.`
          : `Brain-pinned auditor ${pair.auditor} remains assigned while healthy; automatic replacement is suppressed.`, key);
      return false;
    }
    // Owner report (tsk_cd_limit_failover addendum): a "there is no auditor"
    // pick must never fire, or leave needs_auditor set, once a real auditor
    // is actually assigned. `executor_blocked`/limited/silent reasons are
    // legitimate replacements of an existing auditor and are unaffected.
    if (!opts.dueToLimit && (reason === 'no auditor' || reason === 'no auditor named') && hadRealAuditor) {
      if (pair.flags.includes('needs_auditor')) {
        store.savePair(project, { ...pair, flags: pair.flags.filter((flag) => flag !== 'needs_auditor'), updatedAt: this.#now() }, { expectedRevision: stored.revision });
      }
      return true;
    }
    // Starting an audit on a pair that has no auditor counts against Brain's
    // open-pair limit, so a batch (e.g. imported legacy work) is audited a few
    // at a time in queue order instead of provisioning an auditor for each.
    // Replacing an existing auditor starts nothing new and is never held.
    if (!pair.auditor && pair.status === 'in_audit'
      && this.#activeAudits(project, pair.brain, taskId) >= resolveTaskPairMaxConcurrency(pair.brain)) {
      if (!pair.flags.includes('waiting_for_capacity')) {
        store.savePair(project, { ...pair, flags: [...pair.flags, 'waiting_for_capacity'], updatedAt: this.#now() }, { expectedRevision: stored.revision });
      }
      return false;
    }
    // Owner rule: an initial pick (never had a real auditor yet) with no
    // pool configured and no named auditor model cannot be picked or
    // provisioned at all -- ask the user instead of guessing. A dueToLimit
    // replacement of an auditor that DID exist is a different case (that
    // session was bound somehow before) and is unaffected.
    if (!hadRealAuditor && this.#needsUserPoolChoice(pair.brain, pair.auditorModel, 1, new Set([pair.brain, ...(pair.executor ? [pair.executor] : [])]))) {
      await this.#flagNoPoolAndNotify(project, taskId, pair.brain);
      return false;
    }
    const exclude = new Set<string>([pair.brain, ...(pair.executor ? [pair.executor] : []), ...(pair.auditor ? [pair.auditor] : []), ...pair.previousAuditors]);
    // A limit-triggered replacement drops a named model pin: retrying the
    // exact model that just got limited can never succeed, and the point of
    // failover is to keep going, not to wait on that specific model.
    const requestedModel = opts.dueToLimit ? undefined : pair.auditorModel;
    const avoidProviderFamily = opts.dueToLimit && hadRealAuditor ? providerFamilyOfSession(pair.auditor!) : undefined;
    const pickInput = { brain: pair.brain, role: 'auditor' as const, pool: 'primary' as const, exclude, project, requestedModel, avoidProviderFamily, exceptTaskId: pair.taskId, dependsOn: pair.scheduling?.dependsOn };
    const picked = this.#pick(pickInput);
    const next = picked ?? await this.#provision({ ...pickInput, taskId });
    if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, taskId)?.revision !== stored.revision) return false;
    // Injectable pickers are used by tests and integrations, so enforce the
    // same idle/non-reserved contract here as the default pool picker.
    if (next && this.#isUnusableCandidate(next, exclude, pair.taskId, pair.scheduling?.dependsOn)) {
      this.#retainAuditorNotice(project, stored,
        `No idle auditor is available; retained ${pair.auditor ?? '(none)'} and left pair status ${pair.status}.`,
        `auditor-reassignment-held:${pair.round}:no-idle-candidate`);
      return false;
    }
    if (!next) {
      if (opts.dueToLimit) {
        // The current (limited) auditor is EXCLUDED from `exclude` above so
        // the pick never re-selects it -- but it must stay IN this scan, or
        // the very session we are replacing because it is limited is never
        // counted as a limited family.
        const limitedScanExclude = new Set<string>([pair.brain, ...pair.previousAuditors]);
        const limited = describeLimitedProviderFamilies({ brain: pair.brain, role: 'auditor', pool: 'primary', exclude: limitedScanExclude });
        if (limited) {
          const key = `all_providers_limited:${pair.round}`;
          if (stored.liveness.notified.includes(key)) return false;
          const state = pair.flags.includes('all_providers_limited') ? pair : { ...pair, flags: [...pair.flags, 'all_providers_limited' as TaskPairFlag], updatedAt: this.#now() };
          store.savePair(project, state, { expectedRevision: stored.revision, liveness: { ...stored.liveness, notified: [...stored.liveness.notified, key] } });
          this.#queueNotice(state, 'all_providers_limited', `auditor ${pair.auditor} limited; no cross-family replacement available (${limited.text})`);
          return false;
        }
      }
      const key = `needs_auditor:${pair.round}`;
      if (stored.liveness.notified.includes(key)) return false;
      const state = pair.flags.includes('needs_auditor') ? pair : { ...pair, flags: [...pair.flags, 'needs_auditor' as TaskPairFlag], updatedAt: this.#now() };
      store.savePair(project, state, { expectedRevision: stored.revision, liveness: { ...stored.liveness, notified: [...stored.liveness.notified, key] } });
      // Owner rule (design D-pool-sync): an explicitly named auditor model
      // bypasses pool roles entirely, so a miss here is a pool-config gap,
      // not a role gap -- name the requested model instead of guessing.
      const gap = requestedModel
        ? describeRequestedModelMiss(requestedModel)
        : describeAuditorPoolGap({ brain: pair.brain });
      this.#queueNotice(state, 'needs_auditor', gap);
      return false;
    }
    const previousAuditor = pair.auditor;
    const auditorPool = this.#poolOf(pair.brain, next);
    const result = taskPairService.applyMarker({
      project,
      writer: 'daemon',
      marker: {
        verb: 'REASSIGN',
        knownVerb: 'REASSIGN',
        taskId,
        attrs: { auditor: next, ...(auditorPool ? { auditorpool: auditorPool } : {}) },
      },
      source: 'heartbeat',
      now: this.#now(),
      eventId: `heartbeat:${project}:${taskId}:reassign:${next}:${this.#now()}`,
    });
    const updatedStored = this.#healStaleCapacityFlags(project, taskId) ?? store.getPair(project, taskId);
    const updated = updatedStored?.state;
    if (!updated || !result.pair) return false;
    await refreshPairIdentityForParticipants(updated, { targets: [next] });
    await sendTaskPairMessage(next, taskId, 'handoff', buildAuditorHandoffMessage(updated), undefined, [{ project, taskId: updated.taskId, epoch: updated.scheduling?.epoch ?? 0 }]);
    if (updated.executor) await sendTaskPairMessage(updated.executor, taskId, 'resend', buildExecutorResendMessage(updated, previousAuditor), undefined, [{ project, taskId: updated.taskId, epoch: updated.scheduling?.epoch ?? 0 }]);
    const defaultNote = this.#defaultSelectionNote(updated.brain, [{ session: next, named: !!requestedModel }]);
    if (defaultNote) logger.info({ project, taskId, auditor: next, source: SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY }, 'task-pair: auditor picked by the no-pool default');
    await sendTaskPairMessage(updated.brain, taskId, 'brain-line-reassign', buildBrainLine(updated, `auditor ${previousAuditor ?? '(none)'} → ${next}: ${reason}.${defaultNote}`), undefined, [{ project, taskId: updated.taskId, epoch: updated.scheduling?.epoch ?? 0 }]);
    return true;
  }

  /**
   * Executor equivalent of {@link replaceAuditor}: only reached today from a
   * limit-triggered failover (`#tickPair`). Hands the new executor the
   * pair's existing workspace and state, and records the change in the pair
   * events via the same REASSIGN marker path.
   */
  async #replaceExecutor(project: string, taskId: string, reason: string, opts: { dueToLimit?: boolean } = {}): Promise<boolean> {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || isTerminalTaskPairStatus(stored.state.status) || !stored.state.executor) return false;
    const pair = stored.state;
    const pool = pair.executorPool === 'economy' ? 'economy' as const : 'primary' as const;
    const exclude = new Set<string>([pair.brain, pair.executor!, ...(pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? [pair.auditor] : [])]);
    const requestedModel = opts.dueToLimit ? undefined : pair.executorModel;
    const avoidProviderFamily = opts.dueToLimit ? providerFamilyOfSession(pair.executor!) : undefined;
    const pickInput = { brain: pair.brain, role: 'executor' as const, pool, exclude, project, requestedModel, avoidProviderFamily, exceptTaskId: pair.taskId, dependsOn: pair.scheduling?.dependsOn };
    const candidate = this.#pick(pickInput) ?? await this.#provision({ ...pickInput, taskId });
    if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, taskId)?.revision !== stored.revision) return false;
    const next = candidate && !this.#isUnusableCandidate(candidate, exclude, pair.taskId, pair.scheduling?.dependsOn) ? candidate : undefined;
    if (!next) {
      if (opts.dueToLimit) {
        // See replaceAuditor: the limited executor itself must stay IN this
        // scan even though it is excluded from the pick.
        const limitedScanExclude = new Set<string>([pair.brain, ...(pair.auditor ? [pair.auditor] : [])]);
        const limited = describeLimitedProviderFamilies({ brain: pair.brain, role: 'executor', pool, exclude: limitedScanExclude });
        if (limited) {
          const key = `all_providers_limited:${pair.round}`;
          if (stored.liveness.notified.includes(key)) return false;
          const state = pair.flags.includes('all_providers_limited') ? pair : { ...pair, flags: [...pair.flags, 'all_providers_limited' as TaskPairFlag], updatedAt: this.#now() };
          store.savePair(project, state, { expectedRevision: stored.revision, liveness: { ...stored.liveness, notified: [...stored.liveness.notified, key] } });
          this.#queueNotice(state, 'all_providers_limited', `executor ${pair.executor} limited; no cross-family replacement available (${limited.text})`);
          return false;
        }
      }
      this.#flagOnce(project, taskId, 'waiting_for_capacity', requestedModel ? describeRequestedModelMiss(requestedModel) : describePoolSyncGap(pair.brain));
      return false;
    }
    const previousExecutor = pair.executor;
    const executorPool = this.#poolOf(pair.brain, next);
    const result = taskPairService.applyMarker({
      project,
      writer: 'daemon',
      marker: {
        verb: 'REASSIGN',
        knownVerb: 'REASSIGN',
        taskId,
        attrs: { executor: next, ...(executorPool ? { executorpool: executorPool } : {}) },
      },
      source: 'heartbeat',
      now: this.#now(),
      eventId: `heartbeat:${project}:${taskId}:reassign-executor:${next}:${this.#now()}`,
    });
    const updatedStored = this.#healStaleCapacityFlags(project, taskId) ?? store.getPair(project, taskId);
    const updated = updatedStored?.state;
    if (!updated || !result.pair) return false;
    await refreshPairIdentityForParticipants(updated, { targets: [next] });
    await sendTaskPairMessage(next, taskId, 'executor-handoff', buildExecutorHandoffMessage(updated, previousExecutor, reason), undefined, [{ project, taskId: updated.taskId, epoch: updated.scheduling?.epoch ?? 0 }]);
    await sendTaskPairMessage(updated.brain, taskId, 'brain-line-reassign', buildBrainLine(updated, `executor ${previousExecutor ?? '(none)'} → ${next}: ${reason}.`), undefined, [{ project, taskId: updated.taskId, epoch: updated.scheduling?.epoch ?? 0 }]);
    return true;
  }

  #isUnusableCandidate(candidate: string, exclude: ReadonlySet<string>, exceptTaskId: string, dependsOn?: readonly string[]): boolean {
    const record = getSession(candidate);
    if (record && isSubSessionPinned(record)) {
      return true;
    }
    if (record && isUnrecoverableAgySession({ ...record, hasLiveRuntime: () => Boolean(getTransportRuntime(candidate)?.providerSessionId) })) {
      return true;
    }
    return exclude.has(candidate)
      || this.#busy(candidate)
      || !!getTaskPairStore().findOpenPairParticipantConflict(candidate, { exceptTaskId, dependsOn });
  }

  /** Brain's pairs in this project whose audit is running (an auditor is assigned). */
  #activeAudits(project: string, brain: string, exceptTaskId: string): number {
    return getTaskPairStore().listActivePairs(project).filter((stored) => (
      stored.state.brain === brain
      && stored.state.taskId !== exceptTaskId
      && stored.state.status === 'in_audit'
      && !!stored.state.auditor
      && stored.state.auditor !== TASK_PAIR_NO_AUDITOR
    )).length;
  }

  async #pickExecutor(project: string, taskId: string): Promise<void> {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.state.executor) return;
    const pair = stored.state;
    const requestedModel = pair.executorModel;
    if (this.#needsUserPoolChoice(pair.brain, requestedModel, 1, new Set([pair.brain, ...(pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? [pair.auditor] : [])]))) {
      await this.#flagNoPoolAndNotify(project, taskId, pair.brain);
      return;
    }
    const pool = pair.executorPool === 'economy' ? 'economy' as const : 'primary' as const;
    const exclude = new Set<string>([pair.brain, ...(pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? [pair.auditor] : [])]);
    const pickInput = { brain: pair.brain, role: 'executor' as const, pool, exclude, project, requestedModel, exceptTaskId: pair.taskId, dependsOn: pair.scheduling?.dependsOn };
    const candidate = this.#pick(pickInput)
      ?? await this.#queueProvision({ ...pickInput, taskId });
    if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, taskId)?.revision !== stored.revision) return;
    const next = candidate && !this.#isUnusableCandidate(candidate, exclude, pair.taskId, pair.scheduling?.dependsOn) ? candidate : undefined;
    if (!next) {
      this.#flagOnce(
        project, taskId, 'waiting_for_capacity',
        requestedModel ? describeRequestedModelMiss(requestedModel) : describePoolSyncGap(pair.brain),
      );
      return;
    }
    taskPairService.applyMarker({
      project,
      writer: 'daemon',
      marker: { verb: 'REASSIGN', knownVerb: 'REASSIGN', taskId, attrs: { executor: next } },
      source: 'heartbeat',
      now: this.#now(),
      eventId: `heartbeat:${project}:${taskId}:executor:${next}:${this.#now()}`,
    });
    const defaultNote = this.#defaultSelectionNote(pair.brain, [{ session: next, named: !!requestedModel }]);
    if (defaultNote) logger.info({ project, taskId, executor: next, source: SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY }, 'task-pair: executor picked by the no-pool default');
    // A dispatch that named no executor briefs the one picked for it.
    await taskPairService.briefParticipants(project, taskId);
  }

  #healStaleCapacityFlags(project: string, taskId: string): StoredTaskPair | undefined {
    const store = getTaskPairStore();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const stored = store.getPair(project, taskId);
      if (!stored) return undefined;
      const pair = stored.state;
      const isTerminal = isTerminalTaskPairStatus(pair.status);
      const hasHealthyExecutor = Boolean(
        pair.executor && !this.#rateLimited(pair.executor) && !this.#capacityLimited(pair.executor),
      );
      const hasHealthyAuditor = pair.auditor === TASK_PAIR_NO_AUDITOR
        || (Boolean(pair.auditor) && !this.#rateLimited(pair.auditor!) && !this.#capacityLimited(pair.auditor!));
      const inAuditWithoutAuditor = pair.status === 'in_audit' && !pair.auditor;
      const clearQueuedWait = isTerminal || (pair.status !== 'queued' && !inAuditWithoutAuditor);
      const clearNoPool = isTerminal || (pair.status !== 'queued' && Boolean(pair.executor) && Boolean(pair.auditor));
      const clearAuditorFlags = isTerminal || hasHealthyAuditor;
      const clearAllProvidersLimited = isTerminal || (hasHealthyExecutor && hasHealthyAuditor);

      const next: TaskPairState = { ...pair, flags: [...pair.flags], updatedAt: this.#now() };
      let changed = false;
      if (clearQueuedWait && clearAuditorFlags && clearNoPool && clearAllProvidersLimited) {
        changed = clearTaskPairCapacityFlags(next, { includeAuditor: true });
      } else {
        if (clearQueuedWait && next.capacityWaitReason !== undefined) {
          delete next.capacityWaitReason;
          changed = true;
        }
        const filtered = next.flags.filter((flag) => {
          if (flag === 'waiting_for_capacity' && clearQueuedWait) return false;
          if (flag === 'no_pool_configured' && clearNoPool) return false;
          if ((flag === 'needs_auditor' || flag === 'auditor_capacity_hold') && clearAuditorFlags) return false;
          if (flag === 'all_providers_limited' && clearAllProvidersLimited) return false;
          return true;
        });
        if (filtered.length !== next.flags.length) {
          next.flags = filtered;
          changed = true;
        }
      }
      if (!changed) return stored;
      try {
        return store.savePair(project, next, { expectedRevision: stored.revision });
      } catch (error) {
        if (error instanceof TaskPairWriteConflictError && attempt < 2) continue;
        throw error;
      }
    }
    return store.getPair(project, taskId);
  }

  #flagOnce(project: string, taskId: string, flag: TaskPairFlag, detail?: string): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || isTerminalTaskPairStatus(stored.state.status) || stored.state.flags.includes(flag)) return;
    const state = { ...stored.state, flags: [...stored.state.flags, flag], updatedAt: this.#now() };
    store.savePair(project, state, { expectedRevision: stored.revision });
    this.#queueNotice(state, flag, detail);
  }

  /**
   * Like {@link #flagOnce} but never notifies Brain: a queued pair unable to
   * start yet is common and usually self-resolving, so per-pair noise here
   * would spam Brain for an ordinary transient gap. {@link #checkQueueStalls}
   * is the only path that tells Brain about this, and only once it has
   * actually persisted.
   */
  #flagQuiet(project: string, taskId: string, flag: TaskPairFlag, detail?: string): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || isTerminalTaskPairStatus(stored.state.status)) return;
    if (flag === 'waiting_for_capacity' && stored.state.status !== 'queued' && !(stored.state.status === 'in_audit' && !stored.state.auditor)) {
      return;
    }
    const hasFlag = stored.state.flags.includes(flag);
    const nextReason = flag === 'waiting_for_capacity' && detail !== undefined ? detail : stored.state.capacityWaitReason;
    if (hasFlag && nextReason === stored.state.capacityWaitReason) return;
    const next = {
      ...stored.state,
      flags: hasFlag ? stored.state.flags : [...stored.state.flags, flag],
      ...(flag === 'waiting_for_capacity' && detail !== undefined ? { capacityWaitReason: detail } : {}),
      updatedAt: this.#now(),
    };
    store.savePair(project, next, { expectedRevision: stored.revision });
  }

  /**
   * Owner rule: a project with no execution pool configured uses the
   * no-pool default -- its idle same-vendor secondary-tier sub-sessions (see
   * pool.ts isDefaultSecondarySession). Only when fewer of those exist than
   * the roles still to fill (`need`, not counting `exclude`: the Brain and
   * the sessions already named) can nothing be picked at all -- ask the user.
   * A busy default session is an ordinary capacity wait, not a question.
   * Injected `pickCandidate`/`provision` deps stand in for a real pool (the
   * seam every other pool-backed pick test already relies on), so this never
   * fires while either is overridden.
   */
  #needsUserPoolChoice(brain: string, requestedModel: string | undefined, need = 1, exclude: ReadonlySet<string> = new Set([brain])): boolean {
    if (requestedModel || need <= 0) return false;
    if (this.#deps.pickCandidate || this.#deps.provision) return false;
    if (brainHasConfiguredPools(brain)) return false;
    const parent = getSession(brain);
    if (parent && resolveBrainIdenticalProvisionConfig(parent)) return false;
    return listDefaultPoolSessions(brain, new Set([brain, ...exclude])).length < need;
  }

  /**
   * When the daemon (not the user) picked a participant while no pool is configured, the visible reason: which session and why it
   * qualified (idle, same vendor, secondary tier). Empty when the pick came from a configured pool, a named session or a named model.
   */
  #defaultSelectionNote(brain: string, picks: ReadonlyArray<{ session: string | undefined; named: boolean }>): string {
    if (this.#deps.pickCandidate || this.#deps.provision || brainHasConfiguredPools(brain)) return '';
    const reasons = picks
      .filter((pick): pick is { session: string; named: boolean } => !!pick.session && pick.session !== TASK_PAIR_NO_AUDITOR && !pick.named)
      .map((pick) => describeDefaultSelection(brain, pick.session));
    return reasons.length ? ` Selected by default (${SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY}): ${reasons.join('; ')}.` : '';
  }

  /** Flags the pair (idempotent) and tries the one combined, rate-limited ask-the-user notice for its project. */
  async #flagNoPoolAndNotify(project: string, taskId: string, brain: string): Promise<void> {
    this.#flagQuiet(project, taskId, 'no_pool_configured');
    await this.#checkNoPoolAsk(project, brain, this.#now());
  }

  /**
   * One combined, rate-limited notice per project for every pair currently
   * unable to start because no execution pool is configured and no model
   * was named for one of its roles. Fires promptly (unlike the queue-stall
   * notice, there is nothing to wait out here -- the pair can never resolve
   * this on its own) but never repeats faster than the same cooldown used
   * for the stall notice, and stops entirely once a pool is configured.
   */
  async #checkNoPoolAsk(project: string, brain: string, now: number): Promise<void> {
    if (brainHasConfiguredPools(brain)) return;
    const store = getTaskPairStore();
    const waiting = store.listActivePairs(project).filter((stored) => (
      stored.state.brain === brain && !isTaskPairSuspended(stored.state) && stored.state.flags.includes('no_pool_configured')
    ));
    if (waiting.length === 0) return;
    const key = `no_pool_ask_notice:${project}:${brain}`;
    const lastSent = Number(store.getMeta(key) ?? 0);
    if (now - lastSent < TASK_PAIR_QUEUE_STALL_NOTICE_MS) return;
    store.setMeta(key, String(now));
    await sendTaskPairMessage(
      brain, TASK_PAIR_AGGREGATE_NOTICE_ID, 'brain-no-pool-ask',
      buildNoPoolAskMessage(project, waiting.map((stored) => stored.state), describeDefaultPoolGap(brain, 2, listDefaultPoolSessions(brain).length)),
    );
  }

  /**
   * One combined, rate-limited notice per Brain for queued pairs that have
   * been unable to start for a long time (owner correction: a queue miss is
   * ordinary and self-resolving; only a persistent one is worth Brain's
   * attention, and never one message per pair).
   */
  async #checkQueueStalls(project: string, brain: string, now: number): Promise<void> {
    const store = getTaskPairStore();
    const queued = store.listActivePairs(project).filter((stored) => (
      stored.state.brain === brain && stored.state.status === 'queued' && !isTaskPairSuspended(stored.state)
    ));
    // Queue misses are recorded per pair. Report once any queued work has
    // remained capacity-blocked for the stall interval; the scheduler may
    // continue past a miss when a later pair needs a different role/model.
    const stalledHead = queued.some((stored) => (
      stored.state.flags.includes('waiting_for_capacity') && now - stored.state.updatedAt >= TASK_PAIR_QUEUE_STALL_NOTICE_MS
    ));
    if (!stalledHead) return;
    const key = `queue_stall_notice:${project}:${brain}`;
    const lastSent = Number(store.getMeta(key) ?? 0);
    if (now - lastSent < TASK_PAIR_QUEUE_STALL_NOTICE_MS) return;
    store.setMeta(key, String(now));
    await sendTaskPairMessage(
      brain, TASK_PAIR_AGGREGATE_NOTICE_ID, 'brain-queue-stall',
      buildQueueStallNoticeMessage(queued.map((stored) => stored.state), now),
    );
  }

  /** Pool bookkeeping after role changes: record pools, flag off-pool and unreviewed economy work. */
  #checkPools(project: string, taskId: string): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored) return;
    const pair = stored.state;
    let changed = false;
    const next = { ...pair, flags: [...pair.flags] };
    if (pair.executor && !pair.executorPool) {
      const pool = this.#poolOf(pair.brain, pair.executor);
      if (pool) { next.executorPool = pool; changed = true; }
    }
    if (pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR && !pair.auditorPool) {
      const pool = this.#poolOf(pair.brain, pair.auditor);
      if (pool) { next.auditorPool = pool; changed = true; }
    }
    if (changed) store.savePair(project, next, { expectedRevision: stored.revision });
  }

  /** Called after a PASS is applied: economy work passed outside the primary pool is flagged once. */
  flagEconomyUnreviewed(project: string, taskId: string): void {
    const stored = getTaskPairStore().getPair(project, taskId);
    if (!stored) return;
    const pair = stored.state;
    if (pair.status === 'passed' && pair.executorPool === 'economy' && pair.auditorPool !== 'primary') {
      this.#flagOnce(project, taskId, 'economy_unreviewed');
    }
  }

  // ---- queue ---------------------------------------------------------------

  async runQueue(
    project: string,
    brain: string,
    opts?: { beforeDeliverBriefs?: (pair: TaskPairState) => Promise<void> },
  ): Promise<void> {
    const key = `${project}\u0000${brain}`;
    const running = this.#queueRuns.get(key);
    // Operations in a run are individually bounded, so waiting for an older
    // run cannot become an unbounded queue freeze. Re-run after it drains so a
    // trigger that arrived while the queue was settling is not lost.
    if (running) {
      await running;
      if (!this.#queueRuns.has(key)) await this.runQueue(project, brain, opts);
      return;
    }
    const run = this.#runQueueOnce(project, brain, opts).finally(() => this.#queueRuns.delete(key));
    this.#queueRuns.set(key, run);
    await run;
  }

  async #runQueueOnce(
    project: string,
    brain: string,
    opts?: { beforeDeliverBriefs?: (pair: TaskPairState) => Promise<void> },
  ): Promise<void> {
    const store = getTaskPairStore();
    const max = resolveTaskPairMaxConcurrency(brain);
    const pairs = store.listActivePairs(project).filter((pair) => pair.state.brain === brain);
    for (const active of pairs) {
      if (active.state.status !== 'queued') {
        this.#healStaleCapacityFlags(project, active.state.taskId);
      }
    }
    let open = pairs.filter((pair) => this.#occupiesSlot(pair)).length;
    const queued = pairs.filter((pair) => pair.state.status === 'queued' && !isTaskPairSuspended(pair.state)).sort(compareQueuedTaskPairs);
    for (const stored of queued) {
      if (open >= max) {
        this.#flagQuiet(project, stored.state.taskId, 'waiting_for_capacity', `waiting for concurrency capacity (${open}/${max} open pairs)`);
        return;
      }
      let pair = stored.state;
      if (!this.#scheduleStillCurrent(project, pair)) continue;
      // A brief-less pair imported from legacy supervision has no real work to
      // start: park it (one batched Brain notice) until Brain adds a brief.
      // A bare DISPATCH that was auto-queued (no brief, no legacy id) is
      // legitimate and starts below, briefed like an immediate DISPATCH.
      if (pair.brief === undefined && stored.legacyTaskId) {
        this.#flagOnceWithKey(stored, 'no_brief', buildNoBriefLine(pair.taskId));
        this.#logQueueSkip(project, pair, 'legacy pair has no brief');
        continue;
      }
      // A session named explicitly on QUEUE (executor=/auditor=) is reserved
      // even while queued. If it is held by another pair (active, suspended, or
      // ahead in queue order) or busy right now, this pair waits for it rather
      // than silently substituting an auto-pick.
      const namedParticipantConflict = (session: string | undefined) => {
        if (!session || session === TASK_PAIR_NO_AUDITOR) return undefined;
        return store.listOpenPairParticipantConflicts(session, {
          exceptTaskId: pair.taskId,
          dependsOn: pair.scheduling?.dependsOn,
        }).find((conflict) => {
          const holderState = conflict.pair.state;
          return holderState.status !== 'queued'
            || isTaskPairSuspended(holderState)
            || compareQueuedTaskPairs(conflict.pair, stored) < 0;
        })?.pair;
      };
      const heldEntry = [pair.executor, pair.auditor]
        .filter((session): session is string => !!session && session !== TASK_PAIR_NO_AUDITOR)
        .map((session) => ({ session, holder: namedParticipantConflict(session) }))
        .find((entry) => !!entry.holder);
      const heldSession = heldEntry?.session;
      const busyReasonsOf = (session: string | false | undefined): string => {
        if (!session || this.#deps.isBusy) return '';
        const reasons = describeSessionBusy(session, this.#deps.busyProbe);
        return reasons.length ? `: ${reasons.join(', ')}` : '';
      };
      const busySession = !heldSession && [pair.executor, pair.auditor]
        .filter((session): session is string => !!session && session !== TASK_PAIR_NO_AUDITOR)
        .find((session) => this.#busy(session));
      if (heldSession || busySession) {
        const holder = heldEntry?.holder;
        const detail = heldSession
          ? buildHeldWaitReason(heldSession, holder?.state, this.#now())
          : `waiting for ${busySession} (session busy${busyReasonsOf(busySession)})`;
        this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity', detail);
        this.#logQueueSkip(project, pair, detail);
        continue;
      }
      // Owner rule: no execution pool configured and no model named for a
      // role this pair still needs -- nothing can be picked or provisioned
      // for it, and it cannot resolve on its own. Unlike an ordinary
      // capacity miss, this pair never blocks pairs behind it: it cannot
      // start regardless of order, so later queued pairs are still tried.
      // The default needs one distinct session per role still to fill (an executor and an auditor are never the same session).
      const defaultNeed = (!pair.executor && !pair.executorModel ? 1 : 0)
        + (!pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR && !pair.auditorModel ? 1 : 0);
      const named = new Set<string>([brain, ...[pair.executor, pair.auditor].filter((entry): entry is string => !!entry && entry !== TASK_PAIR_NO_AUDITOR)]);
      if (this.#needsUserPoolChoice(brain, undefined, defaultNeed, named)) {
        await this.#flagNoPoolAndNotify(project, pair.taskId, brain);
        this.#logQueueSkip(project, pair, 'no execution pool configured');
        continue;
      }
      const expected = store.getPair(project, pair.taskId);
      if (!expected || expected.state.brain !== brain || expected.state.status !== 'queued' || isTaskPairSuspended(expected.state)) continue;
      pair = expected.state;
      let expectedRevision = expected.revision;
      const pool = pair.executorPool === 'economy' ? 'economy' as const : 'primary' as const;
      const executorExclude = new Set<string>([brain, ...(pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? [pair.auditor] : [])]);
      let executor = pair.executor
        ?? this.#pick({ brain, role: 'executor', pool, exclude: executorExclude, project, requestedModel: pair.executorModel, exceptTaskId: pair.taskId, dependsOn: pair.scheduling?.dependsOn });
      if (!executor) {
        this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity');
        expectedRevision = store.getPair(project, pair.taskId)?.revision ?? expectedRevision;
        executor = await this.#queueProvision({ brain, role: 'executor', pool, exclude: executorExclude, project, taskId: pair.taskId, requestedModel: pair.executorModel, dependsOn: pair.scheduling?.dependsOn });
      }
      if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, pair.taskId)?.revision !== expectedRevision) continue;
      const selectedExecutor = executor ? getSession(executor) : undefined;
      const auditorExclude = executor ? new Set<string>([brain, executor]) : new Set<string>([brain]);
      const auditorAvoidFamily = executor ? providerFamilyOfSession(executor) : undefined;
      let auditor = pair.auditor;
      if (!auditor && executor) {
        auditor = this.#pick({ brain, role: 'auditor', pool: 'primary', exclude: auditorExclude, project, requestedModel: pair.auditorModel, avoidProviderFamily: auditorAvoidFamily, exceptTaskId: pair.taskId, dependsOn: pair.scheduling?.dependsOn });
        if (!auditor) {
          this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity');
          expectedRevision = store.getPair(project, pair.taskId)?.revision ?? expectedRevision;
          auditor = await this.#queueProvision({ brain, role: 'auditor', pool: 'primary', exclude: auditorExclude, project, taskId: pair.taskId, requestedModel: pair.auditorModel, avoidProviderFamily: auditorAvoidFamily, dependsOn: pair.scheduling?.dependsOn });
        }
      }
      if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, pair.taskId)?.revision !== expectedRevision) continue;
      const selectedAuditor = auditor && auditor !== TASK_PAIR_NO_AUDITOR ? getSession(auditor) : undefined;
      if (!executor || !auditor || executor === auditor) {
        // No per-pair notice here (owner correction): a queue miss is common
        // and self-resolving as soon as a matching session frees up or is
        // provisioned. Brain hears about it only via the combined, rate-
        // limited stall notice (see #checkQueueStalls) once it has actually
        // persisted a long time.
        const detail = !executor ? 'waiting for an executor from the configured pool' : !auditor ? 'waiting for an auditor from the configured pool' : 'waiting for distinct executor and auditor sessions';
        this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity', detail);
        this.#logQueueSkip(project, pair, detail);
        continue;
      }
      // Pairs that edit the same non-git project directory in place run one after another (Brain overrides with parallel=true).
      const inPlaceHolder = this.#inPlaceHolder(pair, executor);
      if (inPlaceHolder) {
        const detail = `waiting for ${inPlaceHolder.state.taskId} (it edits ${inPlaceHolder.state.workspace?.nonGit?.projectRoot} in place; pass parallel=true on DISPATCH to run alongside)`;
        this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity', detail);
        this.#logQueueSkip(project, pair, detail);
        continue;
      }
      const expectedEpoch = pair.scheduling?.epoch ?? 0;
      if (!this.#scheduleStillCurrent(project, pair) || store.getPair(project, pair.taskId)?.revision !== expectedRevision) continue;
      // Prepare the workspace BEFORE flipping the pair to `working` or sending
      // any brief. `this.#queueRuns` serializes admission per (project, brain),
      // so the pair remains `queued` (retaining its participant reservation and
      // retrying cleanly on failure) without ever exposing a working-without-
      // workspace state.
      const needsAsyncWorkspace = pair.workspaceKind !== TASK_PAIR_WORKSPACE_NONE
        && (!pair.workspace || pair.workspace.status !== 'active' || queuedWorktreeNeedsBaseReverify(pair));
      let prepared: Awaited<ReturnType<typeof taskPairService.prepareWorkspace>> = { ok: true, workspace: pair.workspace };
      if (needsAsyncWorkspace) {
        prepared = await taskPairService.prepareWorkspace(project, pair.taskId, { executor, auditor });
        if (!prepared.ok) {
          const detail = `workspace preparation failed: ${prepared.detail}`;
          this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity', detail);
          this.#logQueueSkip(project, pair, detail);
          if (prepared.dependencyBlocked) {
            const latestPair = store.getPair(project, pair.taskId)?.state;
            if (latestPair) {
              const baseEpoch = latestPair.scheduling?.epoch ?? 0;
              await this.#notifyBaseConflict({
                project,
                taskId: pair.taskId,
                brain: latestPair.brain,
                expectedScheduling: latestPair.scheduling,
                detail: `${prepared.detail}. ${pair.taskId} remains queued instead of branching from an older HEAD.`,
                dedupeScope: `epoch-${baseEpoch}-provision-base-conflict`,
                requireDependsOn: false,
                messagePrefix: 'Cannot provision stacked worktree for',
              });
            }
          }
          continue;
        }
        const afterPrepare = store.getPair(project, pair.taskId);
        if (!afterPrepare
          || afterPrepare.revision !== expectedRevision
          || afterPrepare.state.status !== 'queued'
          || isTaskPairSuspended(afterPrepare.state)
          || (afterPrepare.state.scheduling?.epoch ?? 0) !== expectedEpoch
          || !this.#scheduleStillCurrent(project, afterPrepare.state)) {
          taskPairService.reconcileUncommittedWorkspace(project, pair.taskId, prepared, this.#now());
          continue;
        }
      }
      const isSelectedCandidateStillValid = (name: string, snapshot: SessionRecord | undefined): boolean => {
        if (isSessionBeingDiscarded(name)) return false;
        if (!snapshot) return true;
        const current = getSession(name);
        if (!current) return false;
        if (isSubSessionPinned(current)) return false;
        if (snapshot.sessionInstanceId && current.sessionInstanceId !== snapshot.sessionInstanceId) return false;
        if (current.state !== 'idle' || this.#busy(name) || this.#rateLimited(name) || this.#capacityLimited(name)) return false;
        return true;
      };
      if (
        !isSelectedCandidateStillValid(executor, selectedExecutor)
        || (auditor !== TASK_PAIR_NO_AUDITOR && !isSelectedCandidateStillValid(auditor, selectedAuditor))
      ) {
        if (needsAsyncWorkspace) {
          taskPairService.reconcileUncommittedWorkspace(project, pair.taskId, prepared, this.#now());
        }
        const detail = 'waiting for replacement session (selected candidate is no longer valid or available)';
        this.#flagQuiet(project, pair.taskId, 'waiting_for_capacity', detail);
        this.#logQueueSkip(project, pair, detail);
        continue;
      }
      const result = taskPairService.applyMarker({
        project,
        writer: 'daemon',
        marker: { verb: 'DISPATCH', knownVerb: 'DISPATCH', taskId: pair.taskId, attrs: { executor, auditor } },
        source: 'queue',
        now: this.#now(),
        eventId: `queue:${project}:${pair.taskId}:dispatch:${this.#now()}`,
        ...(prepared.workspace ? { preparedWorkspace: prepared.workspace } : {}),
        ...(prepared.dependencyUpdate ? { preparedDependencyUpdate: prepared.dependencyUpdate } : {}),
      });
      const dispatchedStored = this.#healStaleCapacityFlags(project, pair.taskId) ?? store.getPair(project, pair.taskId);
      const dispatched = dispatchedStored?.state;
      const adoptedPrepared = Boolean(
        dispatched
        && result.pair
        && dispatched.status === 'working'
        && (!prepared.workspace || dispatched.workspace?.path === prepared.workspace.path),
      );
      if (!dispatched || !result.pair || !adoptedPrepared) {
        if (prepared.created && prepared.workspace) {
          taskPairService.reconcileUncommittedWorkspace(project, pair.taskId, prepared, this.#now());
        }
        continue;
      }
      const cleaned = dispatched;
      open += 1;
      if (prepared.created && prepared.nonGit) {
        await taskPairService.notifyNonGitWorkspaceProvisioned(project, cleaned, prepared.nonGit, prepared.brainNotice);
      }
      if (opts?.beforeDeliverBriefs) {
        await opts.beforeDeliverBriefs(cleaned);
      } else {
        await refreshPairIdentityForParticipants(cleaned);
      }
      if (pair.brief !== undefined) {
        // The executor's worktree was already committed atomically with `working`.
        await sendTaskPairMessage(executor, pair.taskId, 'dispatch', `${pair.brief}${buildDispatchTrailer(cleaned)}`, undefined, [{ project, taskId: pair.taskId, epoch: expectedEpoch }]);
        if (auditor !== TASK_PAIR_NO_AUDITOR) await sendTaskPairMessage(auditor, pair.taskId, 'auditor-assigned', buildAuditorAssignmentMessage(cleaned), undefined, [{ project, taskId: pair.taskId, epoch: expectedEpoch }]);
      } else {
        // DISPATCH never required a brief (unlike QUEUE); a queued pair that
        // reached here without one -- a bare DISPATCH the queue could not
        // start right away -- is briefed the same way an immediate DISPATCH
        // always was, instead of stalling for a brief it was never going to get.
        await taskPairService.briefParticipants(project, pair.taskId);
      }
      const defaultNote = this.#defaultSelectionNote(brain, [
        { session: executor, named: !!pair.executor || !!pair.executorModel },
        { session: auditor, named: !!pair.auditor || !!pair.auditorModel },
      ]);
      if (defaultNote) logger.info({ project, taskId: pair.taskId, executor, auditor, source: SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY }, 'task-pair: participants picked by the no-pool default');
      await sendTaskPairMessage(brain, pair.taskId, 'brain-line-dispatch', buildBrainLine(cleaned, `dispatched from the queue: executor ${executor}, auditor ${auditor}.${defaultNote}`), undefined, [{ project, taskId: pair.taskId, epoch: pair.scheduling?.epoch ?? 0 }]);
    }
  }

  /**
   * Another open pair that is editing, in place, the same non-git project directory this pair's executor works in. The
   * in-place mode has no isolation, so two such pairs would edit the same files at the same time; the second waits. A
   * git worktree, a git-init'd project and a COW clone never serialize (git and the copy-back catch conflicts).
   */
  #inPlaceHolder(pair: TaskPairState, executor: string): StoredTaskPair | undefined {
    if (pair.parallelInPlace || pair.workspaceKind === 'dir' || pair.workspaceKind === 'none') return undefined;
    const projectDir = getSession(executor)?.projectDir;
    if (!projectDir) return undefined;
    const root = resolvePath(projectDir);
    return getTaskPairStore().listActivePairs().find((candidate) => (
      candidate.state.taskId !== pair.taskId
      && TASK_PAIR_OPEN_STATUSES.includes(candidate.state.status)
      && candidate.state.workspace?.nonGit?.mode === 'in_place'
      && candidate.state.workspace.status === 'active'
      && resolvePath(candidate.state.workspace.nonGit.projectRoot) === root
    ));
  }

  /**
   * The integrity check of an open pair: every assigned session must exist in the session store. A pair pointing at a name that is not
   * a session (it was removed, or never survived creation) is told to Brain once per missing name, naming it and saying what to do;
   * the pair is left as is for Brain to reassign or cancel. Returns true when a participant is missing.
   */
  #reportMissingParticipants(stored: StoredTaskPair): boolean {
    const pair = stored.state;
    if (!TASK_PAIR_OPEN_STATUSES.includes(pair.status)) return false;
    let missing = false;
    for (const [role, name] of [['executor', pair.executor], ['auditor', pair.auditor]] as const) {
      if (!name || name === TASK_PAIR_NO_AUDITOR || getSession(name)) continue;
      missing = true;
      this.#flagOnceWithKey(
        getTaskPairStore().getPair(stored.project, pair.taskId) ?? stored,
        `missing_session:${name}`,
        `The ${role} session ${name} of pair ${pair.taskId} does not exist (it was removed or never started), so nothing can reach it. Reassign the ${role} with pair_reassign (or cancel the pair with pair_close action=cancel).`,
      );
    }
    return missing;
  }

  #flagOnceWithKey(stored: StoredTaskPair, key: string, text: string): void {
    if (stored.liveness.notified.includes(key)) return;
    getTaskPairStore().saveLiveness(stored.project, stored.state.taskId, { ...stored.liveness, notified: [...stored.liveness.notified, key] });
    this.#queueLineNotice(stored.state, `brain-${key}`, text);
  }
}

export const taskPairAutomation = new TaskPairAutomation();
