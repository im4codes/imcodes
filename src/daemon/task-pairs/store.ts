import { TASK_PAIR_DECISION_KIND, type TaskPairDecisionRecord } from '../../../shared/task-pair-decision.js';
export type { TaskPairDecisionRecord } from '../../../shared/task-pair-decision.js';
import { isTaskPairSuspended, readPairScheduling, TASK_PAIR_SCHEDULING_FIELD, type TaskPairScheduling } from '../../../shared/task-pair-suspension.js';
import { TASK_PAIR_TITLE_ACCESS_FIELD, type TaskPairTitleAccess } from '../../../shared/task-pair-title-access.js';
/**
 * Durable store for marker-driven task pairs (`~/.imcodes/task-pairs.sqlite`).
 *
 * Deliberately separate from the legacy supervision registry so the legacy
 * engine can be removed without touching pair data. The full pair state is a
 * JSON column; the columns beside it exist only for lookups.
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeAuditBlockingSeverities } from '../../../shared/audit-convergence.js';
import { finalizeSqliteLegacyScrub } from '../../store/sqlite-secure-scrub.js';
import {
  isAppliedVerdict,
  TASK_PAIR_BRAIN_NOTICE_STATUSES,
  TASK_PAIR_DEFAULT_MAX_CONCURRENCY,
  TASK_PAIR_NO_AUDITOR,
  TASK_PAIR_PARTICIPANT_STATUSES,
  TASK_PAIR_TERMINAL_STATUSES,
  type TaskPairBrainNoticeStatus,
  type TaskPairEngine,
  type TaskPairEventSource,
  type TaskPairRole,
  type TaskPairState,
  type TaskPairStatus,
  type TaskPairResourceClaim,
  type TaskPairResourceMode,
} from '../../../shared/task-pair.js';
import { assertNotRealImcodesPathInTests } from '../../util/test-home-guard.js';
import { imcodesStateDir } from '../../util/imcodes-state-dir.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';
import {
  GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  normalizeGlobalAuditHistory,
  type GlobalTaskAuditHistoryEntry,
} from '../../../shared/global-task-mode.js';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

export const TASK_PAIRS_DB_PATH_ENV = 'IMCODES_TASK_PAIRS_DB_PATH' as const;
const TERMINAL_PAIR_RETENTION_MS = 30 * 24 * 60 * 60_000;
const EVENT_RETENTION_MS = 90 * 24 * 60 * 60_000;

export function resolveTaskPairsDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env[TASK_PAIRS_DB_PATH_ENV]?.trim() || join(imcodesStateDir(env), 'task-pairs.sqlite');
}

/** Per-side liveness bookkeeping kept beside the pure pair state. */
export interface TaskPairLiveness {
  silenceExecutor: number;
  silenceAuditor: number;
  /** Last progress (marker or final assistant output) per side, epoch ms. */
  progressExecutorAt: number;
  progressAuditorAt: number;
  /** Any visible participant activity (messages, tool calls, or markers). */
  activityExecutorAt?: number;
  activityAuditorAt?: number;
  /** Last time the fast both-idle check (scheduler.ts) sent a nudge; dedupes against the ordinary heartbeat tick's own check of the same idle spell. */
  bothIdleNudgedAt?: number;
  /** Number of both-idle fast nudges in the current idle spell.  This durable
   * watermark survives an activity timestamp rewrite/race, so a fast poll
   * cannot reopen the same spell every threshold interval. */
  bothIdleNudgeCount?: number;
  /** Durable Brain reminder state; survives daemon restart and retries while busy. */
  brainWaitKey?: string;
  brainWaitStartedAt?: number;
  brainReminderCount?: number;
  brainReminderLastAt?: number;
  brainReminderDue?: boolean;
  brainReminderResolvedAt?: number;
  brainLastActivityAt?: number;
  brainReminderLastDecisionAt?: number;
  brainReminderLastDecisionReason?: string;
  /** Last aggregate Brain heartbeat/reminder delivery for this Brain session. */
  brainGlobalLastDeliveryAt?: number;
  /** Outcome of the last daemon notice addressed to Brain for this pair (what the pair card shows). */
  brainNoticeStatus?: TaskPairBrainNoticeStatus;
  brainNoticeAt?: number;
  brainNoticeReason?: string;
  /** Last participant nudge shown in the task console. */
  lastNudgedAt?: number;
  lastTickAt: number;
  /** Escalations already sent, so each is sent once. */
  notified: string[];
  /** Last daemon-authored instruction delivered to each participant. */
  lastInstructionExecutor?: string;
  lastInstructionExecutorAt?: number;
  lastInstructionAuditor?: string;
  lastInstructionAuditorAt?: number;
  /** Participant recovery/stall state; all fields are durable for restart idempotency. */
  participantRecoveryAt?: number;
  participantRecoverySession?: string;
  participantRecoveryCount?: number;
  participantRecoveryAttempts?: number;
  participantRecoveryLastAt?: number;
  participantRecoveryEpisodeKey?: string;
  participantRecoveryGenerations?: Record<string, number>;
  participantRecoveryErrorActive?: Record<string, boolean>;
  participantRecoveryEscalatedAt?: number;
  /** Runtime/restart identity for the last recovery state message delivered. */
  participantRecoveryRestartId?: string;
  /** Last healthy runtime epoch observed for each participant. */
  participantObservedExecutorEpoch?: string;
  participantObservedAuditorEpoch?: string;
  participantObservedExecutorSession?: string;
  participantObservedAuditorSession?: string;
  /** Restart handoff watermark per participant (manual/external restarts too). */
  participantRecoveryExecutorRestartId?: string;
  participantRecoveryAuditorRestartId?: string;
  /** Executor-silence escalation watermark and reminder backoff. */
  executorEscalationAt?: number;
  executorEscalationReminderCount?: number;
  executorEscalationLastAt?: number;
  phase?: string;
  phaseStartedAt?: number;
  lastMaterialAt?: number;
  stageStallPromptAt?: number;
  stageStallEscalatedAt?: number;
  /**
   * Unintegrated-DONE reminders (integration-drift.ts), durable so a restart neither repeats a burst nor restarts the grace.
   * `integrationKey` names what they concern (`<head>@<ended at>`): a different head or a reopened-and-finished-again pair starts over.
   */
  integrationKey?: string;
  integrationReminderCount?: number;
  integrationReminderLastAt?: number;
  /** The head was found integrated (ancestor or patch-equivalent) at this time: nothing more to remind or check. */
  integrationIntegratedAt?: number;
  /** Bounded retry state for a workspace-kept/unreadable notice. */
  workspaceKeptReminderKey?: string;
  workspaceKeptReminderCount?: number;
  workspaceKeptReminderLastAt?: number;
  workspaceKeptReminderDeliveredAt?: number;
  /** Latest durable decision and the last Brain reminder for an unanswered request. */
  decisionLastAt?: number;
  decisionReminderAt?: number;
}

function reconcileLegacyAuditProgressFromEvents(
  baseState: TaskPairState,
  progress: { reworkCount: number; auditHistory: GlobalTaskAuditHistoryEntry[] },
): { reworkCount: number; auditHistory: GlobalTaskAuditHistoryEntry[] } {
  const existingRework = typeof baseState.reworkCount === 'number' && Number.isFinite(baseState.reworkCount)
    ? Math.max(0, Math.floor(baseState.reworkCount))
    : 0;
  let reworkCount = Math.max(existingRework, progress.reworkCount);
  const existingHist = normalizeGlobalAuditHistory(baseState.auditHistory, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
  const history = progress.auditHistory.length >= existingHist.length
    ? [...progress.auditHistory]
    : [...existingHist];
  if (baseState.lastVerdict && isAppliedVerdict(baseState.lastVerdict.judgement)) {
    const last = history[history.length - 1];
    if (!last || last.round < baseState.lastVerdict.round || (last.round === baseState.lastVerdict.round && last.verb !== baseState.lastVerdict.verb)) {
      history.push({
        round: Math.max(0, Math.floor(Number(baseState.lastVerdict.round) || 0)),
        verb: baseState.lastVerdict.verb,
        p0: Math.max(0, Math.floor(Number(baseState.lastVerdict.counts.P0) || 0)),
        p1: Math.max(0, Math.floor(Number(baseState.lastVerdict.counts.P1) || 0)),
      });
      if (baseState.lastVerdict.verb === 'REWORK' && reworkCount === progress.reworkCount) {
        reworkCount += 1;
      }
    }
  }
  return {
    reworkCount,
    auditHistory: normalizeGlobalAuditHistory(history, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [],
  };
}

export interface StoredTaskPair {
  project: string;
  state: TaskPairState;
  liveness: TaskPairLiveness;
  queueOrder: number;
  /** Opaque, store-local CAS token: the exact persisted state_json, never a wire field. */
  revision?: string;
  legacyTaskId?: string;
}

/** A full-state write was based on an authority snapshot that no longer exists. */
export class TaskPairWriteConflictError extends Error {
  constructor(readonly project: string, readonly taskId: string) {
    super(`Task pair changed while applying update: ${project}/${taskId}`);
    this.name = 'TaskPairWriteConflictError';
  }
}

export interface TaskPairEventRecord {
  id: string;
  project: string;
  taskId: string;
  writer: string;
  role: TaskPairRole;
  verb: string;
  attrs: Record<string, string>;
  effect: string;
  unusual: boolean;
  source: TaskPairEventSource;
  fromStatus?: TaskPairStatus;
  toStatus?: TaskPairStatus;
  at: number;
}

export interface TaskPairProjectSettings {
  engine?: TaskPairEngine;
}

/** Durable Brain decisions attached to one task-pair round. */

export interface TaskPairDecisionNotification {
  id: string;
  project: string;
  taskId: string;
  decisionId: string;
  target: string;
  reason: string;
  text: string;
  attempts: number;
  lastAttemptAt?: number;
  deliveredAt?: number;
}

export type TaskPairPrivateAuthority =
  | { kind: 'owner'; authority: string; updatedAt: number }
  | { kind: 'participant'; actorUserId: string; authority: string | null; updatedAt: number };

function emptyLiveness(now: number): TaskPairLiveness {
  return {
    silenceExecutor: 0,
    silenceAuditor: 0,
    progressExecutorAt: now,
    progressAuditorAt: now,
    activityExecutorAt: now,
    activityAuditorAt: now,
    lastTickAt: now,
    notified: [],
  };
}

export type TaskPairChangeListener = (project: string, taskId: string) => void;

/**
 * Liveness fields that only record "something happened at time T". A liveness
 * update that changes nothing else is an activity stamp: it is kept in memory
 * on every event and written to SQLite at most once per interval.
 */
const LIVENESS_ACTIVITY_TIMESTAMP_KEYS: ReadonlySet<string> = new Set([
  'lastMaterialAt', 'activityExecutorAt', 'activityAuditorAt', 'progressExecutorAt', 'progressAuditorAt',
  'brainLastActivityAt', 'brainReminderResolvedAt',
]);

/** Default minimum spacing of SQLite writes for a pure activity stamp of one pair. */
export const TASK_PAIR_LIVENESS_ACTIVITY_WRITE_INTERVAL_MS = 5_000;

/** True when `next` differs from `prev` in anything other than an activity timestamp. */
export function livenessChangedBeyondActivityTimestamps(prev: TaskPairLiveness, next: TaskPairLiveness): boolean {
  const before = prev as unknown as Record<string, unknown>;
  const after = next as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (LIVENESS_ACTIVITY_TIMESTAMP_KEYS.has(key)) continue;
    const a = before[key];
    const b = after[key];
    if (a === b) continue;
    if (JSON.stringify(a) !== JSON.stringify(b)) return true;
  }
  return false;
}

interface ActivePairIndex {
  byKey: Map<string, StoredTaskPair>;
  bySession: Map<string, StoredTaskPair[]>;
  /** Every non-terminal pair in `listActivePairs` order (queue_order, updated_at). */
  ordered: StoredTaskPair[];
}

const compareActivePairs = (a: StoredTaskPair, b: StoredTaskPair): number => (
  a.queueOrder - b.queueOrder || a.state.updatedAt - b.state.updatedAt
);

let freezeSharedPairsForTests = false;
/** Tests: deep-freeze what the shared index hands out, so an accidental in-place mutation by a reader throws. */
export function setTaskPairSharedFreezeForTests(enabled: boolean): void {
  freezeSharedPairsForTests = enabled;
}
function freezeShared(pair: StoredTaskPair): StoredTaskPair {
  if (!freezeSharedPairsForTests) return pair;
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) freeze(inner);
  };
  freeze(pair.state);
  freeze(pair.liveness);
  return pair;
}

function participantsOf(pair: StoredTaskPair): string[] {
  return [...new Set([pair.state.executor, pair.state.auditor, pair.state.brain])].filter((session): session is string => !!session);
}

const ROLE_APPLYING_EFFECTS_BY_VERB: Readonly<Record<string, ReadonlySet<string>>> = {
  QUEUE: new Set(['created', 'updated', 'reopened']),
  DISPATCH: new Set(['created', 'dispatched']),
  REASSIGN: new Set(['reassigned', 'reassigned_auditor']),
  STARTED: new Set(['created']),
  WORKING: new Set(['created']),
  READY_FOR_AUDIT: new Set(['created']),
};

function isAppliedRoleAssignmentEvent(verb: string, effect: string): boolean {
  return Boolean(ROLE_APPLYING_EFFECTS_BY_VERB[verb]?.has(effect));
}

function pairKey(project: string, taskId: string): string {
  return `${project}\u0000${taskId}`;
}

export class TaskPairStore {
  readonly #db: DatabaseSyncInstance;
  readonly #listeners = new Set<TaskPairChangeListener>();
  /**
   * The non-terminal pairs by session, kept in memory so the per-timeline-event
   * paths (which run for every streamed delta and tool event of every session)
   * never query SQLite or parse JSON. Every write path of this class either
   * invalidates it (savePair, prune) or patches the cached liveness in place
   * (saveLiveness), so it cannot outlive the row it mirrors.
   */
  #activeIndex: ActivePairIndex | undefined;
  readonly #livenessDbWriteAt = new Map<string, number>();
  readonly #legacyRoleAssignedCache = new Map<string, { executorAssignedAt?: number; auditorAssignedAt?: number }>();
  /**
   * Both owner and participant machine authority JWTs stay strictly in daemon RAM
   * (never persisted to SQLite). Participant provenance (`kind = 'participant'`,
   * `actor_user_id`) remains persisted with `authority = NULL` so restarts fail
   * closed without ever upgrading a participant pair to owner authority.
   */
  readonly #inMemoryPrivateAuthorities = new Map<string, TaskPairPrivateAuthority>();
  /**
   * Activity stamps not yet written: the newest liveness of each pair whose
   * last stamp was deferred. Every read overlays it, so a reader (or a state
   * change that re-reads the pair) never sees an older stamp than memory has;
   * a timer flushes it within one interval, and close()/flushPendingLiveness()
   * flush it on shutdown. A crash loses at most the stamps of one interval.
   */
  readonly #pendingLiveness = new Map<string, TaskPairLiveness>();
  #livenessFlushTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #projectSettingsCache = new Map<string, TaskPairProjectSettings>();
  #txDepth = 0;
  readonly #pendingNotifications: Array<{ project: string; taskId: string; wroteLiveness: boolean }> = [];

  #withImmediateTx<T>(fn: () => T): T {
    if (this.#txDepth > 0) {
      return fn();
    }
    this.#db.exec('BEGIN IMMEDIATE');
    this.#txDepth += 1;
    let result: T;
    try {
      result = fn();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#pendingNotifications.length = 0;
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore secondary rollback error */ }
      throw error;
    } finally {
      this.#txDepth -= 1;
    }
    this.#flushPostCommitNotifications();
    return result;
  }

  #queueOrNotifyPairSaved(project: string, taskId: string, options?: { wroteLiveness?: boolean }): void {
    const wroteLiveness = options?.wroteLiveness ?? true;
    if (this.#txDepth > 0) {
      this.#pendingNotifications.push({ project, taskId, wroteLiveness });
      return;
    }
    this.#emitPairSaved(project, taskId, wroteLiveness);
  }

  #flushPostCommitNotifications(): void {
    if (this.#pendingNotifications.length === 0) return;
    const queued = this.#pendingNotifications.splice(0);
    const merged = new Map<string, { project: string; taskId: string; wroteLiveness: boolean }>();
    for (const entry of queued) {
      const key = pairKey(entry.project, entry.taskId);
      const prev = merged.get(key);
      if (prev) {
        prev.wroteLiveness = prev.wroteLiveness || entry.wroteLiveness;
      } else {
        merged.set(key, { ...entry });
      }
    }
    for (const entry of merged.values()) {
      this.#emitPairSaved(entry.project, entry.taskId, entry.wroteLiveness);
    }
  }

  #emitPairSaved(project: string, taskId: string, wroteLiveness: boolean): void {
    if (wroteLiveness) {
      this.#pendingLiveness.delete(pairKey(project, taskId));
      this.#livenessDbWriteAt.delete(pairKey(project, taskId));
      const key = pairKey(project, taskId);
      for (const cacheKey of this.#legacyRoleAssignedCache.keys()) {
        if (cacheKey.startsWith(`${key}\u0000`)) this.#legacyRoleAssignedCache.delete(cacheKey);
      }
    }
    this.#refreshIndexEntry(project, taskId);
    for (const listener of this.#listeners) {
      try { listener(project, taskId); } catch { /* observers never break a write */ }
    }
  }

  /** Every pair write notifies listeners (badges, task console); a throwing listener is ignored. */
  onPairSaved(listener: TaskPairChangeListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  constructor(dbPath: string = resolveTaskPairsDbPath()) {
    assertNotRealImcodesPathInTests(dbPath, 'task-pairs.sqlite');
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS task_pairs (
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        brain TEXT NOT NULL,
        executor TEXT,
        auditor TEXT,
        queue_order INTEGER NOT NULL DEFAULT 0,
        legacy_task_id TEXT,
        state_json TEXT NOT NULL,
        liveness_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, task_id)
      );
      CREATE INDEX IF NOT EXISTS task_pairs_status_idx ON task_pairs (status);
      CREATE INDEX IF NOT EXISTS task_pairs_task_id_idx ON task_pairs (task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS task_pairs_legacy_idx ON task_pairs (legacy_task_id) WHERE legacy_task_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS task_pair_events (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        writer TEXT NOT NULL,
        role TEXT NOT NULL,
        verb TEXT NOT NULL,
        attrs_json TEXT NOT NULL,
        effect TEXT NOT NULL,
        unusual INTEGER NOT NULL,
        source TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_pair_events_task_idx ON task_pair_events (project, task_id, at);
      CREATE TABLE IF NOT EXISTS task_pair_queue_settings (
        brain TEXT PRIMARY KEY,
        max_concurrency INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_pair_project_settings (
        project TEXT PRIMARY KEY,
        engine TEXT,
        allowlist_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_pair_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_pair_resource_claims (
        claim_id TEXT PRIMARY KEY, project TEXT NOT NULL, task_id TEXT NOT NULL, owner TEXT NOT NULL, resource TEXT NOT NULL, mode TEXT NOT NULL, claimed_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, released_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS task_pair_resource_active_idx ON task_pair_resource_claims (resource, expires_at, released_at);
      CREATE INDEX IF NOT EXISTS task_pair_resource_tuple_idx ON task_pair_resource_claims (project, task_id, resource, owner);
      CREATE TABLE IF NOT EXISTS task_pair_decisions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'decision',
        conclusion TEXT NOT NULL,
        summary TEXT NOT NULL,
        author TEXT NOT NULL,
        related_json TEXT,
        idempotency_key TEXT,
        at INTEGER NOT NULL,
        UNIQUE (project, task_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS task_pair_decisions_task_idx ON task_pair_decisions (project, task_id, at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS task_pair_decision_notifications (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        target TEXT NOT NULL,
        reason TEXT NOT NULL,
        text TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        delivered_at INTEGER,
        UNIQUE (decision_id, target)
      );
      CREATE INDEX IF NOT EXISTS task_pair_decision_notifications_pending_idx ON task_pair_decision_notifications (delivered_at, last_attempt_at);
      CREATE TABLE IF NOT EXISTS task_pair_private_authority (
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor_user_id TEXT,
        authority TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, task_id)
      );
    `);
    // Additive and restart-safe for databases created by older daemons.
    const decisionColumns = this.#db.prepare('PRAGMA table_info(task_pair_decisions)').all() as Array<{ name: string }>;
    if (!decisionColumns.some((column) => column.name === 'details_json')) {
      try { this.#db.exec('ALTER TABLE task_pair_decisions ADD COLUMN details_json TEXT'); }
      catch (error) {
        const columns = this.#db.prepare('PRAGMA table_info(task_pair_decisions)').all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === 'details_json')) throw error;
      }
    }
    // Scrub any legacy plaintext JWTs persisted by older daemons, vacuuming freed B-tree pages and
    // verifying PRAGMA wal_checkpoint(TRUNCATE) succeeded before persisting the completion marker.
    const scrubMarkerKey = 'private_authority_ram_only_scrub_v1';
    const scrubbedMeta = this.getMeta(scrubMarkerKey) === '1';
    const deletedOwners = Number(this.#db.prepare("DELETE FROM task_pair_private_authority WHERE kind != 'participant'").run().changes ?? 0);
    const clearedParticipantTokens = Number(this.#db.prepare('UPDATE task_pair_private_authority SET authority = NULL WHERE authority IS NOT NULL').run().changes ?? 0);
    finalizeSqliteLegacyScrub({
      db: this.#db,
      isFileBacked: dbPath !== ':memory:',
      scrubbedRows: deletedOwners + clearedParticipantTokens,
      alreadyCompleted: scrubbedMeta,
      markCompleted: () => this.setMeta(scrubMarkerKey, '1'),
      clearCompleted: () => {
        this.#db.prepare('DELETE FROM task_pair_meta WHERE key = ?').run(scrubMarkerKey);
      },
    });
  }

  close(): void {
    try { this.flushPendingLiveness(); } catch { /* the database may already be gone */ }
    if (this.#livenessFlushTimer) clearTimeout(this.#livenessFlushTimer);
    this.#livenessFlushTimer = undefined;
    this.#activeIndex = undefined;
    this.#livenessDbWriteAt.clear();
    this.#legacyRoleAssignedCache.clear();
    this.#pendingLiveness.clear();
    this.#inMemoryPrivateAuthorities.clear();
    this.#db.close();
  }

  /** Writes every deferred activity stamp now (shutdown, or before something reads the file directly). */
  flushPendingLiveness(): number {
    if (this.#livenessFlushTimer) clearTimeout(this.#livenessFlushTimer);
    this.#livenessFlushTimer = undefined;
    let written = 0;
    for (const [key, liveness] of [...this.#pendingLiveness]) {
      const [project, taskId] = key.split('\u0000');
      this.saveLiveness(project!, taskId!, liveness);
      written += 1;
    }
    return written;
  }

  #scheduleLivenessFlush(minIntervalMs: number): void {
    if (this.#livenessFlushTimer || this.#pendingLiveness.size === 0) return;
    const now = Date.now();
    let due = Infinity;
    for (const key of this.#pendingLiveness.keys()) {
      due = Math.min(due, (this.#livenessDbWriteAt.get(key) ?? 0) + minIntervalMs);
    }
    const timer = setTimeout(() => {
      this.#livenessFlushTimer = undefined;
      try { this.flushPendingLiveness(); } catch { /* closed database: nothing left to write */ }
    }, Math.max(50, due - now));
    timer.unref?.();
    this.#livenessFlushTimer = timer;
  }

  /** A pair as read from its row, carrying the newest deferred activity stamp. */
  #hydrate(row: Record<string, unknown>): StoredTaskPair {
    const pair = rowToPair(row);
    const pending = this.#pendingLiveness.get(pairKey(pair.project, pair.state.taskId));
    return pending ? { ...pair, liveness: pending } : pair;
  }

  #purgeExpiredResourceClaims(now: number): void {
    this.#db.prepare('DELETE FROM task_pair_resource_claims WHERE expires_at <= ?').run(now);
  }
  #listActiveResourceClaimsInDb(now: number): TaskPairResourceClaim[] {
    this.#purgeExpiredResourceClaims(now);
    const rows = this.#db.prepare('SELECT * FROM task_pair_resource_claims WHERE released_at IS NULL AND expires_at > ? ORDER BY claimed_at').all(now) as Array<Record<string, unknown>>;
    return rows.map(resourceClaimFromRow);
  }
  #listResourceClaimsForPairInDb(project: string, taskId: string, now: number): TaskPairResourceClaim[] {
    this.#purgeExpiredResourceClaims(now);
    const rows = this.#db.prepare(
      'SELECT * FROM task_pair_resource_claims WHERE project = ? AND task_id = ? AND released_at IS NULL AND expires_at > ? ORDER BY claimed_at',
    ).all(project, taskId, now) as Array<Record<string, unknown>>;
    return rows.map(resourceClaimFromRow);
  }
  #tryClaimResourceInTx(input: { project: string; taskId: string; owner: string; resource: string; mode: TaskPairResourceMode; ttlMs: number; now?: number }): { ok: true; claim: TaskPairResourceClaim } | { ok: false; conflict: TaskPairResourceClaim } {
    const now = input.now ?? Date.now();
    const resource = input.resource.trim();
    const owner = input.owner.trim();
    if (!resource || !owner) {
      throw new Error('resource and owner must be non-empty');
    }
    this.#purgeExpiredResourceClaims(now);
    const activeRows = this.#db.prepare(
      'SELECT * FROM task_pair_resource_claims WHERE released_at IS NULL AND expires_at > ? AND resource = ? ORDER BY claimed_at',
    ).all(now, resource) as Array<Record<string, unknown>>;
    const active = activeRows.map(resourceClaimFromRow);
    const existing = active.find((claim) => !(claim.project === input.project && claim.taskId === input.taskId && claim.owner === owner));
    if (existing && (existing.mode === 'exclusive' || input.mode === 'exclusive')) {
      return { ok: false, conflict: existing };
    }
    const sameRow = this.#db.prepare(
      'SELECT * FROM task_pair_resource_claims WHERE project = ? AND task_id = ? AND resource = ? AND owner = ? ORDER BY claimed_at DESC LIMIT 1',
    ).get(input.project, input.taskId, resource, owner) as Record<string, unknown> | undefined;
    const wasActive = Boolean(sameRow && sameRow.released_at == null && Number(sameRow.expires_at) > now);
    const claim: TaskPairResourceClaim = sameRow
      ? {
          claimId: String(sameRow.claim_id),
          project: input.project,
          taskId: input.taskId,
          owner,
          resource,
          mode: input.mode,
          claimedAt: wasActive ? Number(sameRow.claimed_at) : now,
          renewedAt: now,
          expiresAt: now + input.ttlMs,
        }
      : {
          claimId: randomUUID(),
          project: input.project,
          taskId: input.taskId,
          owner,
          resource,
          mode: input.mode,
          claimedAt: now,
          renewedAt: now,
          expiresAt: now + input.ttlMs,
        };
    this.#db.prepare(
      'INSERT INTO task_pair_resource_claims (claim_id, project, task_id, owner, resource, mode, claimed_at, renewed_at, expires_at, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) '
      + 'ON CONFLICT(claim_id) DO UPDATE SET mode=excluded.mode, claimed_at=excluded.claimed_at, renewed_at=excluded.renewed_at, expires_at=excluded.expires_at, released_at=NULL '
      + 'WHERE task_pair_resource_claims.project = excluded.project AND task_pair_resource_claims.task_id = excluded.task_id AND task_pair_resource_claims.resource = excluded.resource AND task_pair_resource_claims.owner = excluded.owner',
    ).run(claim.claimId, claim.project, claim.taskId, claim.owner, claim.resource, claim.mode, claim.claimedAt, claim.renewedAt, claim.expiresAt);
    return { ok: true, claim };
  }
  #releaseResourceClaimRowsInTx(input: { project: string; taskId: string; resource?: string; owner?: string; now: number }): TaskPairResourceClaim[] {
    let resourceFilter: string | undefined;
    if (input.resource !== undefined) {
      resourceFilter = input.resource.trim();
      if (!resourceFilter) return [];
    }
    let ownerFilter: string | undefined;
    if (input.owner !== undefined) {
      ownerFilter = input.owner.trim();
      if (!ownerFilter) return [];
    }
    this.#purgeExpiredResourceClaims(input.now);
    const conditions = ['project = ?', 'task_id = ?', 'released_at IS NULL', 'expires_at > ?'];
    const params: Array<string | number> = [input.now, input.project, input.taskId, input.now];
    if (resourceFilter !== undefined) {
      conditions.push('resource = ?');
      params.push(resourceFilter);
    }
    if (ownerFilter !== undefined) {
      conditions.push('owner = ?');
      params.push(ownerFilter);
    }
    const rows = this.#db.prepare(
      `UPDATE task_pair_resource_claims SET released_at = ? WHERE ${conditions.join(' AND ')} RETURNING *`,
    ).all(...params) as Array<Record<string, unknown>>;
    return rows.map(resourceClaimFromRow);
  }
  listActiveResourceClaims(now = Date.now()): TaskPairResourceClaim[] {
    return this.#withImmediateTx(() => this.#listActiveResourceClaimsInDb(now));
  }
  listResourceClaimsForPair(project: string, taskId: string, now = Date.now()): TaskPairResourceClaim[] {
    return this.#withImmediateTx(() => this.#listResourceClaimsForPairInDb(project, taskId, now));
  }
  tryClaimResource(input: { project: string; taskId: string; owner: string; resource: string; mode: TaskPairResourceMode; ttlMs: number; now?: number }): { ok: true; claim: TaskPairResourceClaim } | { ok: false; conflict: TaskPairResourceClaim } {
    return this.#withImmediateTx(() => this.#tryClaimResourceInTx(input));
  }
  releaseResourceClaim(input: { project: string; taskId: string; resource?: string; owner?: string; now?: number }): TaskPairResourceClaim[] {
    const now = input.now ?? Date.now();
    return this.#withImmediateTx(() => this.#releaseResourceClaimRowsInTx({ ...input, now }));
  }
  releaseResourceClaims(project: string, taskId: string, now = Date.now()): TaskPairResourceClaim[] {
    return this.releaseResourceClaim({ project, taskId, now });
  }
  /** Atomically claim/renew a pair resource lock and sync `pair.state.resourceClaims` in one SQLite write tx. */
  claimPairResource(input: { project: string; taskId: string; owner: string; resource: string; mode: TaskPairResourceMode; ttlMs: number; now?: number }):
    | { ok: true; claim: TaskPairResourceClaim; pair: TaskPairState }
    | { ok: false; conflict?: TaskPairResourceClaim } {
    const now = input.now ?? Date.now();
    return this.#withImmediateTx(() => {
      const pair = this.getPair(input.project, input.taskId);
      if (!pair || ![pair.state.brain, pair.state.executor, pair.state.auditor].includes(input.owner)) {
        return { ok: false, conflict: undefined };
      }
      const result = this.#tryClaimResourceInTx({ ...input, now });
      if (!result.ok) return result;
      const resourceClaims = this.#listResourceClaimsForPairInDb(input.project, input.taskId, now);
      const saved = this.savePair(
        input.project,
        { ...pair.state, resourceClaims, updatedAt: now },
        { expectedRevision: pair.revision, liveness: pair.liveness },
      );
      return { ok: true, claim: result.claim, pair: saved.state };
    });
  }
  /** Atomically release one or all pair resource claims (with per-owner/Brain scope + idempotent tombstone check) and sync `pair.state`. */
  releasePairResource(input: { project: string; taskId: string; actor: string; resource?: string; now?: number }):
    | { ok: true; released: TaskPairResourceClaim[]; pair: TaskPairState }
    | { ok: false; reason: 'not_found' | 'forbidden' | 'validation_failed' } {
    const now = input.now ?? Date.now();
    let resourceFilter: string | undefined;
    if (input.resource !== undefined) {
      resourceFilter = input.resource.trim();
      if (!resourceFilter) return { ok: false, reason: 'validation_failed' };
    }
    return this.#withImmediateTx(() => {
      const pair = this.getPair(input.project, input.taskId);
      if (!pair) return { ok: false, reason: 'not_found' };
      const isBrain = pair.state.brain === input.actor;
      const isParticipant = isBrain || pair.state.executor === input.actor || pair.state.auditor === input.actor;
      if (!isParticipant) return { ok: false, reason: 'forbidden' };
      this.#purgeExpiredResourceClaims(now);
      if (!isBrain && resourceFilter !== undefined) {
        const unexpiredRows = this.#db.prepare(
          'SELECT owner, released_at FROM task_pair_resource_claims WHERE project = ? AND task_id = ? AND resource = ? AND expires_at > ?',
        ).all(input.project, input.taskId, resourceFilter, now) as Array<{ owner: string; released_at: number | null }>;
        const activeRows = unexpiredRows.filter((row) => row.released_at == null);
        const hasActiveByActor = activeRows.some((row) => row.owner === input.actor);
        const hasTombstoneByActor = unexpiredRows.some((row) => row.released_at != null && row.owner === input.actor);
        if (!hasActiveByActor && !hasTombstoneByActor && activeRows.length > 0) {
          return { ok: false, reason: 'forbidden' };
        }
      }
      const released = this.#releaseResourceClaimRowsInTx({
        project: input.project,
        taskId: input.taskId,
        ...(resourceFilter !== undefined ? { resource: resourceFilter } : {}),
        ...(!isBrain ? { owner: input.actor } : {}),
        now,
      });
      const remaining = this.#listResourceClaimsForPairInDb(input.project, input.taskId, now);
      const cleanup = released.length > 0
        ? buildTaskPairResourceCleanup(released, now)
        : pair.state.resourceCleanup;
      const claimsChanged = released.length > 0 || remaining.length !== (pair.state.resourceClaims?.length ?? 0);
      const saved = claimsChanged
        ? this.savePair(
            input.project,
            { ...pair.state, resourceClaims: remaining, ...(cleanup ? { resourceCleanup: cleanup } : {}), updatedAt: now },
            { expectedRevision: pair.revision, liveness: pair.liveness },
          ).state
        : pair.state;
      return { ok: true, released, pair: saved };
    });
  }

  getPair(project: string, taskId: string): StoredTaskPair | undefined {
    const row = this.#db.prepare('SELECT * FROM task_pairs WHERE project = ? AND task_id = ?').get(project, taskId) as Record<string, unknown> | undefined;
    return row ? this.#hydrate(row) : undefined;
  }

  /** Pairs with this task id in any project (a worktree's metadata names only the task). */
  findPairsByTaskId(taskId: string): StoredTaskPair[] {
    const rows = this.#db.prepare('SELECT * FROM task_pairs WHERE task_id = ?').all(taskId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /** Batched lookup of all pairs (active and terminal) matching any candidate `taskId`. */
  findPairsByTaskIds(taskIds: readonly string[]): StoredTaskPair[] {
    const unique = [...new Set(taskIds.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const results: StoredTaskPair[] = [];
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.#db.prepare(`SELECT * FROM task_pairs WHERE task_id IN (${placeholders})`).all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) results.push(this.#hydrate(row));
    }
    return results;
  }

  /**
   * All known `task_id` strings (active and terminal) equal to `taskId` or prefixed
   * with `${taskId}:`, using indexed range bounds without SQL `LIKE` wildcards.
   */
  listTaskIdsMatchingPrefix(taskId: string): string[] {
    const clean = taskId.trim();
    if (!clean) return [];
    const rows = this.#db.prepare(
      'SELECT DISTINCT task_id FROM task_pairs WHERE task_id = ? OR (task_id >= ? AND task_id < ?)',
    ).all(clean, `${clean}:`, `${clean};`) as Array<{ task_id: string }>;
    return rows.map((row) => String(row.task_id));
  }

  getPairByLegacyTaskId(legacyTaskId: string): StoredTaskPair | undefined {
    const row = this.#db.prepare('SELECT * FROM task_pairs WHERE legacy_task_id = ?').get(legacyTaskId) as Record<string, unknown> | undefined;
    return row ? this.#hydrate(row) : undefined;
  }

  /** Non-terminal pairs, optionally for one project. */
  listActivePairs(project?: string): StoredTaskPair[] {
    const terminal = TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',');
    const sql = project
      ? `SELECT * FROM task_pairs WHERE status NOT IN (${terminal}) AND project = ? ORDER BY queue_order, updated_at`
      : `SELECT * FROM task_pairs WHERE status NOT IN (${terminal}) ORDER BY queue_order, updated_at`;
    const rows = (project
      ? this.#db.prepare(sql).all(...TASK_PAIR_TERMINAL_STATUSES, project)
      : this.#db.prepare(sql).all(...TASK_PAIR_TERMINAL_STATUSES)) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /**
   * The console window of a project: at most `limit` pairs, open pairs first
   * and then the most recently finished ones, returned newest first. A plain
   * recency `LIMIT` let a long-quiet working pair fall out of the window behind
   * a long history of finished pairs, so the console silently omitted live work.
   */
  #windowQuery(columns: string): string {
    const terminal = TASK_PAIR_TERMINAL_STATUSES.map((status) => `'${status}'`).join(',');
    return `SELECT ${columns} FROM task_pairs WHERE project = ? AND task_id IN (`
      + `SELECT task_id FROM task_pairs WHERE project = ? ORDER BY (status IN (${terminal})) ASC, updated_at DESC LIMIT ?) `
      + 'ORDER BY updated_at DESC';
  }

  /** The console window of a project (see {@link #windowQuery}), newest first. */
  listPairs(project: string, limit = 200): StoredTaskPair[] {
    const rows = this.#db.prepare(this.#windowQuery('*')).all(project, project, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /**
   * Task ids of the pairs `listPairs` would return, in the same order, without
   * parsing any pair JSON (the console delta path only needs set membership).
   */
  listPairWindowIds(project: string, limit = 200): string[] {
    const rows = this.#db.prepare(this.#windowQuery('task_id')).all(project, project, limit) as Array<{ task_id: string }>;
    return rows.map((row) => String(row.task_id));
  }

  /** How many pairs the store holds for a project, any status (one indexed count, no JSON parsing). */
  countPairs(project: string): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM task_pairs WHERE project = ?').get(project) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Queued pairs of a project (few); the console recomputes their queue positions. */
  listQueuedPairs(project: string): StoredTaskPair[] {
    const rows = this.#db.prepare("SELECT * FROM task_pairs WHERE project = ? AND status = 'queued'").all(project) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /** All pairs owned by one Brain, optionally including terminal history. */
  listPairsForBrain(brain: string, project?: string, includeFinished = false, limit = 500): StoredTaskPair[] {
    const terminal = TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',');
    const filters = includeFinished ? 'brain = ?' : `brain = ? AND status NOT IN (${terminal})`;
    const values = includeFinished
      ? [brain, limit]
      : [brain, ...TASK_PAIR_TERMINAL_STATUSES, limit];
    const sql = project
      ? `SELECT * FROM task_pairs WHERE ${filters} AND project = ? ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END, queue_order, updated_at DESC LIMIT ?`
      : `SELECT * FROM task_pairs WHERE ${filters} ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END, queue_order, updated_at DESC LIMIT ?`;
    const queryValues = project
      ? (includeFinished ? [brain, project, limit] : [brain, ...TASK_PAIR_TERMINAL_STATUSES, project, limit])
      : values;
    const rows = this.#db.prepare(sql).all(...queryValues) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /** Ended pairs whose workspace still exists (ended or kept): the workspace sweep's input. */
  listEndedWorkspacePairs(): StoredTaskPair[] {
    const terminal = TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',');
    const rows = this.#db.prepare(
      `SELECT * FROM task_pairs WHERE status IN (${terminal}) AND json_extract(state_json, '$.workspace.status') IN ('ended', 'kept')`,
    ).all(...TASK_PAIR_TERMINAL_STATUSES) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /**
   * Finished (done) git-worktree pairs since `sinceMs`, newest first, that still need the unintegrated-DONE check: not dismissed and
   * not already found integrated. Filtered in SQL, so the input of the reminder pass is bounded by the pairs that can still matter,
   * never by every recently closed pair (each row carries its brief).
   */
  listRecentDonePairs(sinceMs: number, limit: number): StoredTaskPair[] {
    const rows = this.#db.prepare(
      `SELECT * FROM task_pairs WHERE status = 'done' AND updated_at >= ?
         AND json_extract(state_json, '$.workspace.kind') = 'worktree'
         AND json_extract(state_json, '$.integrationDismissedAt') IS NULL
         AND json_extract(liveness_json, '$.integrationIntegratedAt') IS NULL
       ORDER BY updated_at DESC LIMIT ?`,
    ).all(sinceMs, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /** Recent terminal (done/cancelled) pairs since `sinceMs`, newest first, for global fleet hydration. */
  listRecentTerminalPairs(sinceMs: number, limit: number): StoredTaskPair[] {
    const terminal = TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',');
    const rows = this.#db.prepare(
      `SELECT * FROM task_pairs WHERE status IN (${terminal}) AND updated_at >= ?
       ORDER BY updated_at DESC LIMIT ?`,
    ).all(...TASK_PAIR_TERMINAL_STATUSES, sinceMs, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.#hydrate(row));
  }

  /** Non-terminal pairs in which a session takes part. */
  pairsForSession(sessionName: string): StoredTaskPair[] {
    // Served from memory. The returned pairs are shared with the cache: read
    // them, never mutate them (copy `liveness` before changing it).
    return [...(this.#ensureActiveIndex().bySession.get(sessionName) ?? [])];
  }

  #ensureActiveIndex(): ActivePairIndex {
    if (this.#activeIndex) return this.#activeIndex;
    const byKey = new Map<string, StoredTaskPair>();
    const bySession = new Map<string, StoredTaskPair[]>();
    const ordered = this.listActivePairs().map(freezeShared);
    for (const pair of ordered) {
      byKey.set(pairKey(pair.project, pair.state.taskId), pair);
      for (const session of participantsOf(pair)) {
        const bucket = bySession.get(session);
        if (bucket) bucket.push(pair); else bySession.set(session, [pair]);
      }
    }
    this.#activeIndex = { byKey, bySession, ordered };
    return this.#activeIndex;
  }

  /**
   * Re-read ONE pair into the index after it was written. A write used to drop
   * the whole index, so the next per-event lookup re-read and re-parsed every
   * open pair (each carrying its full brief); now only the changed row moves.
   */
  #refreshIndexEntry(project: string, taskId: string): void {
    const index = this.#activeIndex;
    if (!index) return;
    const key = pairKey(project, taskId);
    const previous = index.byKey.get(key);
    if (previous) {
      index.byKey.delete(key);
      index.ordered.splice(index.ordered.indexOf(previous), 1);
      for (const session of participantsOf(previous)) {
        const bucket = index.bySession.get(session);
        if (!bucket) continue;
        const rest = bucket.filter((entry) => entry !== previous);
        if (rest.length > 0) index.bySession.set(session, rest); else index.bySession.delete(session);
      }
    }
    const row = this.#db.prepare('SELECT * FROM task_pairs WHERE project = ? AND task_id = ?').get(project, taskId) as Record<string, unknown> | undefined;
    const pair = row ? freezeShared(this.#hydrate(row)) : undefined;
    if (!pair || TASK_PAIR_TERMINAL_STATUSES.includes(pair.state.status)) return;
    index.byKey.set(key, pair);
    index.ordered.push(pair);
    index.ordered.sort(compareActivePairs);
    for (const session of participantsOf(pair)) {
      const bucket = [...(index.bySession.get(session) ?? []), pair].sort(compareActivePairs);
      index.bySession.set(session, bucket);
    }
  }

  /**
   * The non-terminal pairs from memory, in `listActivePairs` order. The pairs
   * are shared with the index: read them, never mutate them. For per-event and
   * per-second callers; everyone else keeps `listActivePairs` (fresh copies).
   */
  listActivePairsShared(project?: string): readonly StoredTaskPair[] {
    const all = this.#ensureActiveIndex().ordered;
    return project ? all.filter((pair) => pair.project === project) : all;
  }

  /** True when a session is reserved by an actively started pair. Queued
   * work is deliberately not a reservation: it is only a scheduling intent
   * and must not block dispatch or REASSIGN of another pair. */
  isParticipantOfOpenPair(sessionName: string, exceptTaskId?: string): boolean {
    return (this.#ensureActiveIndex().bySession.get(sessionName) ?? []).some((pair) => (
      pair.state.taskId !== exceptTaskId
      && TASK_PAIR_PARTICIPANT_STATUSES.includes(pair.state.status)
      && (pair.state.executor === sessionName || pair.state.auditor === sessionName)
    ));
  }

  #isDownstreamDependencyWaiting(pair: StoredTaskPair, targetTaskId: string, index: ActivePairIndex): boolean {
    if (pair.state.status !== 'queued' || !isTaskPairSuspended(pair.state) || pair.state.scheduling?.admitted) return false;
    const queue = [...(readPairScheduling(pair.state.scheduling)?.dependsOn ?? [])];
    if (queue.length === 0) return false;
    const visited = new Set<string>([pair.state.taskId]);
    while (queue.length > 0) {
      const depTaskId = queue.shift()!;
      if (depTaskId === targetTaskId) return true;
      if (visited.has(depTaskId)) continue;
      visited.add(depTaskId);
      const next = index.byKey.get(pairKey(pair.project, depTaskId));
      if (!next || next.state.status !== 'queued' || !isTaskPairSuspended(next.state)) continue;
      for (const parentDep of readPairScheduling(next.state.scheduling)?.dependsOn ?? []) {
        if (!visited.has(parentDep)) queue.push(parentDep);
      }
    }
    return false;
  }

  /**
   * Lists non-terminal open-pair participant conflicts (including `queued` and `paused`)
   * for `sessionName`, excluding `exceptTaskId`, explicit upstream `dependsOn`, and
   * non-executable downstream pairs strictly waiting on `exceptTaskId` via `dependsOn`.
   */
  listOpenPairParticipantConflicts(
    sessionName: string,
    options: { exceptTaskId?: string; dependsOn?: readonly string[] } = {},
  ): Array<{ pair: StoredTaskPair; role: 'executor' | 'auditor' }> {
    if (!sessionName || sessionName === TASK_PAIR_NO_AUDITOR) return [];
    const { exceptTaskId, dependsOn } = options;
    const index = this.#ensureActiveIndex();
    const conflicts: Array<{ pair: StoredTaskPair; role: 'executor' | 'auditor' }> = [];
    for (const pair of index.bySession.get(sessionName) ?? []) {
      if (TASK_PAIR_TERMINAL_STATUSES.includes(pair.state.status)) continue;
      if (pair.state.taskId === exceptTaskId) continue;
      if (dependsOn?.includes(pair.state.taskId)) continue;
      if (exceptTaskId && this.#isDownstreamDependencyWaiting(pair, exceptTaskId, index)) continue;
      if (pair.state.executor === sessionName) conflicts.push({ pair, role: 'executor' });
      else if (pair.state.auditor === sessionName) conflicts.push({ pair, role: 'auditor' });
    }
    return conflicts;
  }

  /**
   * Returns the first conflicting open pair (including `queued` and `paused`)
   * in which `sessionName` is already assigned as `executor` or `auditor`.
   * Excludes `exceptTaskId`, explicit upstream `dependsOn`, and downstream
   * dependency-waiting pairs whose `dependsOn` reaches `exceptTaskId`.
   */
  findOpenPairParticipantConflict(
    sessionName: string,
    options: { exceptTaskId?: string; dependsOn?: readonly string[] } = {},
  ): { pair: StoredTaskPair; role: 'executor' | 'auditor' } | undefined {
    return this.listOpenPairParticipantConflicts(sessionName, options)[0];
  }

  /** Full-state compare-and-update. No token means INSERT ONLY, never an unguarded overwrite. */
  savePair(project: string, state: TaskPairState, options: {
    expectedRevision?: string;
    liveness?: TaskPairLiveness;
    legacyTaskId?: string;
    /** Lifecycle marker receipt and its state transition commit together. */
    event?: TaskPairEventRecord;
    /** Atomically persist re-verified stacked dependency metadata inside the same SQLite tx. */
    resolvedDependencyUpdate?: { base?: string; sources: NonNullable<TaskPairScheduling['resolvedDependencySources']>; at: number };
    /** Release active resource claims in the exact same SQLite tx as this state transition. */
    releaseResourceClaimsAt?: number;
    /** Invoked strictly after COMMIT when `releaseResourceClaimsAt` actually released claims. */
    onResourceClaimsReleased?: (released: TaskPairResourceClaim[]) => void;
  } = {}): StoredTaskPair {
    const preExisting = this.getPair(project, state.taskId);
    const needsLegacyCheck = Boolean(preExisting && (!preExisting.state.auditProgressBackfilled || !state.auditProgressBackfilled));
    const useTx = Boolean(options.event || needsLegacyCheck || options.releaseResourceClaimsAt !== undefined || options.resolvedDependencyUpdate);
    const titleState = `CASE WHEN json_type(task_pairs.state_json, '$.${TASK_PAIR_TITLE_ACCESS_FIELD}') IS NOT NULL
      THEN json_set(excluded.state_json, '$.${TASK_PAIR_TITLE_ACCESS_FIELD}', json_extract(task_pairs.state_json, '$.${TASK_PAIR_TITLE_ACCESS_FIELD}'))
      ELSE json_remove(excluded.state_json, '$.${TASK_PAIR_TITLE_ACCESS_FIELD}') END`;
    const expected = options.expectedRevision ?? null;
    const releasedOnCommit: TaskPairResourceClaim[] = [];
    const executeWrite = (): StoredTaskPair => {
      const existing = this.getPair(project, state.taskId);
      const liveness = options.liveness ?? existing?.liveness ?? emptyLiveness(state.updatedAt);
      const queueOrder = existing?.queueOrder ?? this.#nextQueueOrder();
      const legacyTaskId = options.legacyTaskId ?? existing?.legacyTaskId;
      const needsLegacyAuditMerge = Boolean(existing && (!existing.state.auditProgressBackfilled || !state.auditProgressBackfilled));
      let stateToSave = state;
      if (existing && needsLegacyAuditMerge) {
        const progress = this.getAuditProgress(project, state.taskId, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS);
        const reconciled = reconcileLegacyAuditProgressFromEvents(existing.state, progress);
        const prevRework = typeof existing.state.reworkCount === 'number' && Number.isFinite(existing.state.reworkCount)
          ? Math.max(0, Math.floor(existing.state.reworkCount))
          : 0;
        const nextRework = typeof state.reworkCount === 'number' && Number.isFinite(state.reworkCount)
          ? Math.max(0, Math.floor(state.reworkCount))
          : 0;
        const deltaRework = Math.max(0, nextRework - prevRework);
        const incomingHist = normalizeGlobalAuditHistory(state.auditHistory, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
        const hasAuditData = Boolean(
          reconciled.reworkCount > 0
          || reconciled.auditHistory.length > 0
          || deltaRework > 0
          || incomingHist.length > 0
          || state.auditProgressBackfilled,
        );
        if (hasAuditData) {
          const mergedRework = existing.state.auditProgressBackfilled
            ? Math.max(reconciled.reworkCount, nextRework)
            : Math.max(reconciled.reworkCount + deltaRework, nextRework);
          const baseHist = [...reconciled.auditHistory];
          for (const item of incomingHist) {
            const tail = baseHist[baseHist.length - 1];
            if (!tail || item.round > tail.round || (item.round === tail.round && item.verb !== tail.verb)) {
              baseHist.push(item);
            }
          }
          const mergedHistory = normalizeGlobalAuditHistory(baseHist, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
          stateToSave = {
            ...state,
            reworkCount: mergedRework,
            auditHistory: mergedHistory,
            auditProgressBackfilled: true,
          };
        }
      }
      if (options.releaseResourceClaimsAt !== undefined) {
        const released = this.#releaseResourceClaimRowsInTx({
          project,
          taskId: stateToSave.taskId,
          now: options.releaseResourceClaimsAt,
        });
        releasedOnCommit.push(...released);
        const cleanup = released.length > 0
          ? buildTaskPairResourceCleanup(released, options.releaseResourceClaimsAt)
          : stateToSave.resourceCleanup;
        stateToSave = {
          ...stateToSave,
          resourceClaims: [],
          ...(cleanup ? { resourceCleanup: cleanup } : {}),
        };
      }
      const row = this.#db.prepare(`
      INSERT INTO task_pairs (project, task_id, status, brain, executor, auditor, queue_order, legacy_task_id, state_json, liveness_json, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? IS NULL OR EXISTS (SELECT 1 FROM task_pairs WHERE project = ? AND task_id = ? AND state_json = ?)
      ON CONFLICT (project, task_id) DO UPDATE SET
        status = excluded.status, brain = excluded.brain, executor = excluded.executor, auditor = excluded.auditor,
        legacy_task_id = excluded.legacy_task_id,
        -- Audience grants belong to the explicit metadata patch, not stale full-state copies (workspace/role/lifecycle writers).
        state_json = CASE WHEN json_type(task_pairs.state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}') IS NOT NULL
          THEN json_set(${titleState}, '$.${TASK_PAIR_SCHEDULING_FIELD}', json_extract(task_pairs.state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}'))
          ELSE json_remove(${titleState}, '$.${TASK_PAIR_SCHEDULING_FIELD}') END,
        liveness_json = excluded.liveness_json, updated_at = excluded.updated_at
      WHERE task_pairs.state_json = ?
      RETURNING *
    `).get(
      project, stateToSave.taskId, stateToSave.status, stateToSave.brain, stateToSave.executor ?? null, stateToSave.auditor ?? null,
      queueOrder, legacyTaskId ?? null, JSON.stringify(stateToSave), JSON.stringify(liveness), stateToSave.updatedAt,
      expected, project, stateToSave.taskId, expected, expected,
    ) as Record<string, unknown> | undefined;
      if (!row || (options.event && !this.recordEvent(options.event))) {
        throw new TaskPairWriteConflictError(project, state.taskId);
      }
      let finalRow = row;
      if (options.resolvedDependencyUpdate) {
        const depUpdate = options.resolvedDependencyUpdate;
        const baseState = rowToPair(row).state;
        const prevSched: TaskPairScheduling = baseState.scheduling ?? {
          epoch: 0,
          manual: false,
          dependsOn: [],
          since: depUpdate.at,
          writer: 'daemon',
        };
        const nextSched: TaskPairScheduling = {
          ...prevSched,
          resolvedDependencyBase: depUpdate.base,
          resolvedDependencySources: depUpdate.sources.length > 0 ? depUpdate.sources : undefined,
          baseConflictNotified: undefined,
          baseConflictRetryAt: undefined,
        };
        const schedRow = this.#db.prepare(
          `UPDATE task_pairs SET state_json = json_set(state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}', json(?)) WHERE project = ? AND task_id = ? RETURNING *`,
        ).get(JSON.stringify(nextSched), project, stateToSave.taskId) as Record<string, unknown> | undefined;
        if (!schedRow) {
          throw new TaskPairWriteConflictError(project, state.taskId);
        }
        finalRow = schedRow;
      }
      this.#queueOrNotifyPairSaved(project, state.taskId, { wroteLiveness: true });
      return rowToPair(finalRow);
    };
    const committed = useTx ? this.#withImmediateTx(executeWrite) : executeWrite();
    if (options.releaseResourceClaimsAt !== undefined && options.onResourceClaimsReleased) {
      options.onResourceClaimsReleased(releasedOnCommit);
    }
    return committed;
  }

  /** Atomic metadata patch: never replace lifecycle, liveness or another MCP writer's unrelated fields. */
  patchPairMetadata(project: string, taskId: string, writer: string, patch: { title?: string; brief?: string; titleAccess?: TaskPairTitleAccess }, at: number, expectedTitleAccess?: TaskPairTitleAccess): StoredTaskPair | undefined {
    const fields: Array<[string, unknown]> = [
      ...(patch.title !== undefined ? [['$.title', patch.title] as [string, unknown]] : []),
      ...(patch.brief !== undefined ? [['$.brief', patch.brief] as [string, unknown]] : []),
      ...(patch.titleAccess !== undefined ? [[`$.${TASK_PAIR_TITLE_ACCESS_FIELD}`, patch.titleAccess] as [string, unknown]] : []),
    ];
    const values = fields.flatMap(([path, value]) => [path, JSON.stringify(value)]);
    const brainOnly = patch.title !== undefined || patch.titleAccess !== undefined;
    const rolePredicate = brainOnly ? 'brain = ?' : '(brain = ? OR executor = ? OR auditor = ?)';
    const roleArgs = brainOnly ? [writer] : [writer, writer, writer];
    const cas = patch.titleAccess !== undefined ? ' AND json_extract(state_json, ?) IS json(?)' : '';
    const casArgs = patch.titleAccess !== undefined ? [`$.${TASK_PAIR_TITLE_ACCESS_FIELD}`, expectedTitleAccess ? JSON.stringify(expectedTitleAccess) : null] : [];
    const result = this.#db.prepare(`UPDATE task_pairs SET state_json = json_set(state_json, '$.updatedAt', ?${fields.map(() => ', ?, json(?)').join('')}), updated_at = ? WHERE project = ? AND task_id = ? AND ${rolePredicate}${cas}`)
      .run(at, ...values, at, project, taskId, ...roleArgs, ...casArgs);
    if (Number(result.changes) === 0) return undefined;
    this.#queueOrNotifyPairSaved(project, taskId, { wroteLiveness: false });
    return this.getPair(project, taskId);
  }

  /** CAS-only scheduling writes cannot overwrite lifecycle, materials, roles or resource claims (unless `releaseResourceClaimsAt` is explicitly requested in the same tx). */
  patchScheduling(
    project: string,
    taskId: string,
    expected: TaskPairScheduling | undefined,
    next: TaskPairScheduling,
    at: number,
    options?: { releaseResourceClaimsAt?: number },
  ): StoredTaskPair | undefined {
    const releaseAt = options?.releaseResourceClaimsAt;
    if (releaseAt === undefined) {
      const result = this.#db.prepare(`UPDATE task_pairs SET state_json = json_set(state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}', json(?), '$.updatedAt', ?), updated_at = ? WHERE project = ? AND task_id = ? AND status NOT IN (${TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',')}) AND json_extract(state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}') IS json(?)`)
        .run(JSON.stringify(next), at, at, project, taskId, ...TASK_PAIR_TERMINAL_STATUSES, expected ? JSON.stringify(expected) : null);
      if (!Number(result.changes)) return undefined;
      this.#queueOrNotifyPairSaved(project, taskId, { wroteLiveness: false });
      return this.getPair(project, taskId);
    }
    return this.#withImmediateTx(() => {
      const updatedRow = this.#db.prepare(
        `UPDATE task_pairs SET state_json = json_set(state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}', json(?), '$.updatedAt', ?), updated_at = ? WHERE project = ? AND task_id = ? AND status NOT IN (${TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',')}) AND json_extract(state_json, '$.${TASK_PAIR_SCHEDULING_FIELD}') IS json(?) RETURNING *`,
      ).get(JSON.stringify(next), at, at, project, taskId, ...TASK_PAIR_TERMINAL_STATUSES, expected ? JSON.stringify(expected) : null) as Record<string, unknown> | undefined;
      if (!updatedRow) return undefined;
      const hydrated = this.#hydrate(updatedRow);
      const released = this.#releaseResourceClaimRowsInTx({ project, taskId, now: releaseAt });
      if (released.length > 0 || (hydrated.state.resourceClaims?.length ?? 0) > 0) {
        const cleanup = released.length > 0
          ? buildTaskPairResourceCleanup(released, releaseAt)
          : hydrated.state.resourceCleanup;
        return this.savePair(
          project,
          { ...hydrated.state, resourceClaims: [], ...(cleanup ? { resourceCleanup: cleanup } : {}), updatedAt: releaseAt },
          { expectedRevision: hydrated.revision, liveness: hydrated.liveness },
        );
      }
      this.#queueOrNotifyPairSaved(project, taskId, { wroteLiveness: false });
      return hydrated;
    });
  }

  saveLiveness(project: string, taskId: string, liveness: TaskPairLiveness): void {
    this.#db.prepare('UPDATE task_pairs SET liveness_json = ? WHERE project = ? AND task_id = ?')
      .run(JSON.stringify(liveness), project, taskId);
    const key = pairKey(project, taskId);
    this.#livenessDbWriteAt.set(key, Date.now());
    this.#pendingLiveness.delete(key);
    const cached = this.#activeIndex?.byKey.get(key);
    if (cached) cached.liveness = liveness;
  }

  /**
   * Record an activity stamp for a pair on the per-event path. The in-memory
   * pair always takes `liveness`, so every reader of pairsForSession sees it;
   * SQLite is rewritten only when something beyond an activity timestamp
   * changed (a reminder cleared, a flag reset...) or the last write of this
   * pair is older than `minIntervalMs`. A crash can lose at most one interval
   * of activity timestamps, far below any heartbeat threshold.
   */
  saveLivenessActivityStamp(
    project: string,
    taskId: string,
    liveness: TaskPairLiveness,
    minIntervalMs = TASK_PAIR_LIVENESS_ACTIVITY_WRITE_INTERVAL_MS,
  ): boolean {
    const key = pairKey(project, taskId);
    const cached = this.#ensureActiveIndex().byKey.get(key);
    const previous = cached?.liveness ?? this.getPair(project, taskId)?.liveness;
    const material = !previous || livenessChangedBeyondActivityTimestamps(previous, liveness);
    const now = Date.now();
    const last = this.#livenessDbWriteAt.get(key);
    if (!material && last !== undefined && now - last < minIntervalMs) {
      if (cached) cached.liveness = liveness;
      this.#pendingLiveness.set(key, liveness);
      this.#scheduleLivenessFlush(minIntervalMs);
      return false;
    }
    this.saveLiveness(project, taskId, liveness);
    return true;
  }

  #nextQueueOrder(): number {
    const row = this.#db.prepare('SELECT COALESCE(MAX(queue_order), 0) + 1 AS next FROM task_pairs').get() as { next: number };
    return Number(row.next);
  }

  /** Insert an event once; returns false when this id was already recorded (replayed turn). */
  recordEvent(event: TaskPairEventRecord): boolean {
    const result = this.#db.prepare(`
      INSERT OR IGNORE INTO task_pair_events (id, project, task_id, writer, role, verb, attrs_json, effect, unusual, source, from_status, to_status, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id, event.project, event.taskId, event.writer, event.role, event.verb, JSON.stringify(event.attrs),
      event.effect, event.unusual ? 1 : 0, event.source, event.fromStatus ?? null, event.toStatus ?? null, event.at,
    );
    if (Number(result.changes) > 0 && isAppliedRoleAssignmentEvent(event.verb, event.effect)) {
      const prefix = `${pairKey(event.project, event.taskId)}\u0000`;
      for (const cacheKey of this.#legacyRoleAssignedCache.keys()) {
        if (cacheKey.startsWith(prefix)) this.#legacyRoleAssignedCache.delete(cacheKey);
      }
    }
    return Number(result.changes) > 0;
  }

  /**
   * Insert or update an idempotency-keyed outcome event when a prior failed
   * delivery attempt later succeeds (scoped to same project/task_id/verb,
   * and refusing to overwrite already-settled effects such as sent/queued).
   */
  upsertEvent(event: TaskPairEventRecord, options?: { unlessExistingEffects?: readonly string[] }): boolean {
    const guarded = (options?.unlessExistingEffects ?? []).filter((value) => typeof value === 'string' && value.length > 0);
    const guardClause = guarded.length > 0
      ? ` AND task_pair_events.effect NOT IN (${guarded.map(() => '?').join(', ')})`
      : '';
    const result = this.#db.prepare(`
      INSERT INTO task_pair_events (id, project, task_id, writer, role, verb, attrs_json, effect, unusual, source, from_status, to_status, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        writer = excluded.writer,
        role = excluded.role,
        attrs_json = excluded.attrs_json,
        effect = excluded.effect,
        unusual = excluded.unusual,
        source = excluded.source,
        from_status = excluded.from_status,
        to_status = excluded.to_status,
        at = excluded.at
      WHERE task_pair_events.project = excluded.project
        AND task_pair_events.task_id = excluded.task_id
        AND task_pair_events.verb = excluded.verb${guardClause}
    `).run(
      event.id, event.project, event.taskId, event.writer, event.role, event.verb, JSON.stringify(event.attrs),
      event.effect, event.unusual ? 1 : 0, event.source, event.fromStatus ?? null, event.toStatus ?? null, event.at,
      ...guarded,
    );
    if (Number(result.changes) > 0 && isAppliedRoleAssignmentEvent(event.verb, event.effect)) {
      const prefix = `${pairKey(event.project, event.taskId)}\u0000`;
      for (const cacheKey of this.#legacyRoleAssignedCache.keys()) {
        if (cacheKey.startsWith(prefix)) this.#legacyRoleAssignedCache.delete(cacheKey);
      }
    }
    return Number(result.changes) > 0;
  }

  hasEvent(id: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM task_pair_events WHERE id = ?').get(id);
  }

  getEventById(id: string): TaskPairEventRecord | null {
    const row = this.#db.prepare('SELECT * FROM task_pair_events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? eventFromRow(row) : null;
  }

  listEvents(project: string, taskId: string, limit = 100): TaskPairEventRecord[] {
    const rows = this.#db.prepare('SELECT * FROM task_pair_events WHERE project = ? AND task_id = ? ORDER BY at DESC LIMIT ?')
      .all(project, taskId, limit) as Array<Record<string, unknown>>;
    return rows.map(eventFromRow);
  }

  /**
   * Aggregate cumulative applied REWORK count (including Brain reopened-to-rework transitions)
   * and the latest `historyLimit` applied PASS/REWORK verdicts in chronological order,
   * filtering in SQL so bursts of non-audit events (e.g. CHECK updates) cannot crowd out verdicts.
   */
  getAuditProgress(
    project: string,
    taskId: string,
    historyLimit = GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  ): { reworkCount: number; auditHistory: GlobalTaskAuditHistoryEntry[] } {
    const countRow = this.#db.prepare(
      `SELECT COUNT(*) AS count
       FROM task_pair_events
       WHERE project = ? AND task_id = ?
         AND verb = 'REWORK'
         AND effect IN ('verdict', 'reopened')`,
    ).get(project, taskId) as { count?: number | bigint } | undefined;
    const reworkCount = Math.max(0, Number(countRow?.count ?? 0) || 0);

    const safeLimit = Math.max(0, Math.floor(historyLimit));
    if (safeLimit === 0) {
      return { reworkCount, auditHistory: [] };
    }
    const rows = this.#db.prepare(
      `SELECT verb, attrs_json
       FROM task_pair_events
       WHERE project = ? AND task_id = ?
         AND verb IN ('PASS', 'REWORK')
         AND effect = 'verdict'
       ORDER BY at DESC, rowid DESC
       LIMIT ?`,
    ).all(project, taskId, safeLimit) as Array<{ verb: string; attrs_json: string }>;

    const chronological: GlobalTaskAuditHistoryEntry[] = [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      const verb = row.verb === 'PASS' || row.verb === 'REWORK' ? row.verb : undefined;
      if (!verb) continue;
      let attrs: Record<string, string> = {};
      try {
        const parsed = JSON.parse(row.attrs_json);
        if (parsed && typeof parsed === 'object') attrs = parsed as Record<string, string>;
      } catch {
        attrs = {};
      }
      const parseAttr = (raw: string | undefined): number => {
        if (typeof raw !== 'string' || !raw.trim()) return 0;
        const n = Number.parseInt(raw, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      };
      chronological.push({
        round: parseAttr(attrs.__round),
        verb,
        p0: parseAttr(attrs.p0),
        p1: parseAttr(attrs.p1),
      });
    }
    return {
      reworkCount,
      auditHistory: normalizeGlobalAuditHistory(chronological, safeLimit) ?? [],
    };
  }

  /**
   * Recover role-assignment timestamps for active legacy pairs persisted before
   * `executorAssignedAt`/`auditorAssignedAt` existed, using durable `task_pair_events`.
   */
  getLegacyRoleAssignedAt(
    project: string,
    state: Pick<TaskPairState, 'taskId' | 'executor' | 'auditor' | 'executorAssignedAt' | 'auditorAssignedAt'>,
  ): { executorAssignedAt?: number; auditorAssignedAt?: number } {
    const needExec = Boolean(state.executor && state.executorAssignedAt === undefined);
    const needAud = Boolean(state.auditor && state.auditor !== TASK_PAIR_NO_AUDITOR && state.auditorAssignedAt === undefined);
    if (!needExec && !needAud) return {};
    const cacheKey = `${pairKey(project, state.taskId)}\u0000${state.executor ?? ''}\u0000${state.auditor ?? ''}`;
    const cached = this.#legacyRoleAssignedCache.get(cacheKey);
    if (cached) return cached;
    const rows = this.#db.prepare(
      `SELECT verb, writer, attrs_json, effect, at
       FROM task_pair_events
       WHERE project = ? AND task_id = ?
         AND (
           (verb = 'QUEUE' AND effect IN ('created', 'updated', 'reopened'))
           OR (verb = 'DISPATCH' AND effect IN ('created', 'dispatched'))
           OR (verb = 'REASSIGN' AND effect IN ('reassigned', 'reassigned_auditor'))
           OR (verb IN ('STARTED', 'WORKING', 'READY_FOR_AUDIT') AND effect = 'created')
         )
       ORDER BY at ASC, rowid ASC`,
    ).all(project, state.taskId) as Array<{ verb: string; writer: string; attrs_json: string; effect: string; at: number }>;
    let curExec: string | undefined;
    let curExecAt: number | undefined;
    let curAud: string | undefined;
    let curAudAt: number | undefined;
    for (const row of rows) {
      if (!isAppliedRoleAssignmentEvent(row.verb, row.effect)) continue;
      let attrs: Record<string, string>;
      try {
        attrs = JSON.parse(String(row.attrs_json)) as Record<string, string>;
      } catch {
        continue;
      }
      const at = Number(row.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const nextExec = attrs.executor
        || (row.effect === 'created' && (row.verb === 'STARTED' || row.verb === 'WORKING' || row.verb === 'READY_FOR_AUDIT')
          ? row.writer
          : undefined);
      if (nextExec && nextExec !== curExec) {
        curExec = nextExec;
        curExecAt = at;
      }
      if (attrs.auditor && attrs.auditor !== curAud) {
        curAud = attrs.auditor;
        curAudAt = attrs.auditor === TASK_PAIR_NO_AUDITOR ? undefined : at;
      }
    }
    const resolved: { executorAssignedAt?: number; auditorAssignedAt?: number } = {
      ...(needExec && curExec === state.executor && curExecAt ? { executorAssignedAt: curExecAt } : {}),
      ...(needAud && curAud === state.auditor && curAudAt ? { auditorAssignedAt: curAudAt } : {}),
    };
    if (this.#legacyRoleAssignedCache.size >= 500) this.#legacyRoleAssignedCache.clear();
    this.#legacyRoleAssignedCache.set(cacheKey, resolved);
    return resolved;
  }

  /**
   * Append one durable decision. A supplied idempotency key is unique per
   * project/task, so a retried write returns the original record unchanged.
   */
  recordDecision(input: Omit<TaskPairDecisionRecord, 'id'> & { id?: string }): { record: TaskPairDecisionRecord; created: boolean } {
    if (input.idempotencyKey) {
      const existing = this.#db.prepare('SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? AND idempotency_key = ?').get(input.project, input.taskId, input.idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) return { record: decisionFromRow(existing), created: false };
    }
    const id = input.id ?? randomUUID();
    const result = this.#db.prepare(`
      INSERT OR IGNORE INTO task_pair_decisions (id, project, task_id, round, kind, conclusion, summary, author, related_json, idempotency_key, at, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.project, input.taskId, input.round, input.kind, input.conclusion, input.summary, input.author,
      input.related ? JSON.stringify(input.related) : null, input.idempotencyKey ?? null, input.at,
      JSON.stringify({ deliveryRound: input.deliveryRound, question: input.question, options: input.options, recommendation: input.recommendation,
        requestId: input.requestId, selectedOptionId: input.selectedOptionId }),
    );
    const row = this.#db.prepare('SELECT * FROM task_pair_decisions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (row) return { record: decisionFromRow(row), created: Number(result.changes) > 0 };
    // Another writer may have won the unique idempotency key between the
    // initial lookup and INSERT OR IGNORE. Re-read by the logical key rather
    // than treating that normal race as a failed write.
    if (input.idempotencyKey) {
      const raced = this.#db.prepare('SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? AND idempotency_key = ?').get(input.project, input.taskId, input.idempotencyKey) as Record<string, unknown> | undefined;
      if (raced) return { record: decisionFromRow(raced), created: false };
    }
    throw new Error('failed to persist task pair decision');
  }

  decisionById(project: string, taskId: string, id: string): TaskPairDecisionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? AND id = ?').get(project, taskId, id) as Record<string, unknown> | undefined;
    return row ? decisionFromRow(row) : undefined;
  }

  decisionByRetryKey(project: string, taskId: string, key: string): TaskPairDecisionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? AND idempotency_key = ?').get(project, taskId, key) as Record<string, unknown> | undefined;
    return row ? decisionFromRow(row) : undefined;
  }

  latestDecisionRequest(project: string, taskId: string, round: number, deliveryRound = 1): TaskPairDecisionRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? AND round = ? AND kind = 'request' AND COALESCE(json_extract(details_json, '$.deliveryRound'), 1) = ? ORDER BY at DESC, id DESC LIMIT 1").get(project, taskId, round, deliveryRound) as Record<string, unknown> | undefined;
    return row ? decisionFromRow(row) : undefined;
  }

  isDecisionResolved(question: TaskPairDecisionRecord): boolean {
    return !!this.#db.prepare(`
      SELECT id FROM task_pair_decisions
      WHERE project = ? AND task_id = ? AND kind = 'decision'
        AND COALESCE(json_extract(details_json, '$.deliveryRound'), 1) = ?
        AND round = ?
        AND (
          json_extract(details_json, '$.requestId') = ?
          OR (json_extract(details_json, '$.requestId') IS NULL AND at >= ?)
        )
      LIMIT 1
    `).get(question.project, question.taskId, question.deliveryRound ?? 1, question.round, question.id, question.at);
  }

  latestDecision(project: string, taskId: string, round?: number): TaskPairDecisionRecord | undefined {
    const row = this.#db.prepare(
      `SELECT * FROM task_pair_decisions WHERE project = ? AND task_id = ? ${round === undefined ? '' : 'AND round = ?'} ORDER BY at DESC, id DESC LIMIT 1`,
    ).get(...(round === undefined ? [project, taskId] : [project, taskId, round])) as Record<string, unknown> | undefined;
    return row ? decisionFromRow(row) : undefined;
  }

  listDecisions(project: string, taskIds: readonly string[], limit = 20): TaskPairDecisionRecord[] {
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.#db.prepare(
      `SELECT * FROM task_pair_decisions WHERE project = ? AND task_id IN (${placeholders}) ORDER BY at DESC, id DESC LIMIT ?`,
    ).all(project, ...ids, Math.max(1, Math.floor(limit))) as Array<Record<string, unknown>>;
    return rows.map(decisionFromRow);
  }

  enqueueDecisionNotification(input: Omit<TaskPairDecisionNotification, 'id' | 'attempts' | 'lastAttemptAt' | 'deliveredAt'>): TaskPairDecisionNotification & { inserted: boolean } {
    const id = `${input.decisionId}:${input.target}`;
    const result = this.#db.prepare(`INSERT OR IGNORE INTO task_pair_decision_notifications (id, project, task_id, decision_id, target, reason, text, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(
      id, input.project, input.taskId, input.decisionId, input.target, input.reason, input.text,
    );
    const row = this.#db.prepare('SELECT * FROM task_pair_decision_notifications WHERE id = ?').get(id) as Record<string, unknown>;
    return Object.assign(decisionNotificationFromRow(row), { inserted: result.changes > 0 });
  }

  listPendingDecisionNotifications(limit = 100): TaskPairDecisionNotification[] {
    const rows = this.#db.prepare('SELECT * FROM task_pair_decision_notifications WHERE delivered_at IS NULL ORDER BY COALESCE(last_attempt_at, 0), id LIMIT ?').all(Math.max(1, Math.floor(limit))) as Array<Record<string, unknown>>;
    return rows.map(decisionNotificationFromRow);
  }

  markDecisionNotificationAttempt(id: string, at = Date.now()): void {
    this.#db.prepare('UPDATE task_pair_decision_notifications SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ? AND delivered_at IS NULL').run(at, id);
  }

  markDecisionNotificationDelivered(id: string, at = Date.now()): void {
    this.#db.prepare('UPDATE task_pair_decision_notifications SET delivered_at = ? WHERE id = ?').run(at, id);
  }

  getMaxConcurrency(brain: string): number {
    const row = this.#db.prepare('SELECT max_concurrency FROM task_pair_queue_settings WHERE brain = ?').get(brain) as { max_concurrency: number } | undefined;
    return row ? Number(row.max_concurrency) : TASK_PAIR_DEFAULT_MAX_CONCURRENCY;
  }

  setMaxConcurrency(brain: string, max: number): void {
    this.#db.prepare(`
      INSERT INTO task_pair_queue_settings (brain, max_concurrency) VALUES (?, ?)
      ON CONFLICT (brain) DO UPDATE SET max_concurrency = excluded.max_concurrency
    `).run(brain, Math.max(1, Math.floor(max)));
  }

  getProjectSettings(project: string): TaskPairProjectSettings {
    // Consulted by every engine check (isPairsEngineProject), including the
    // per-event paths: setProjectEngine is the only writer, so it is cached.
    const cached = this.#projectSettingsCache.get(project);
    if (cached) return { ...cached };
    const row = this.#db.prepare('SELECT engine FROM task_pair_project_settings WHERE project = ?').get(project) as
      { engine: string | null } | undefined;
    const engine = row?.engine === 'pairs' || row?.engine === 'legacy' ? row.engine : undefined;
    const settings: TaskPairProjectSettings = { ...(engine ? { engine } : {}) };
    this.#projectSettingsCache.set(project, settings);
    return { ...settings };
  }

  setProjectEngine(project: string, engine: TaskPairEngine, now = Date.now()): void {
    this.#db.prepare(`
      INSERT INTO task_pair_project_settings (project, engine, allowlist_json, updated_at) VALUES (?, ?, NULL, ?)
      ON CONFLICT (project) DO UPDATE SET engine = excluded.engine, updated_at = excluded.updated_at
    `).run(project, engine, now);
    this.#projectSettingsCache.delete(project);
  }

  getMeta(key: string): string | undefined {
    const row = this.#db.prepare('SELECT value FROM task_pair_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.#db.prepare('INSERT INTO task_pair_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /**
   * Idempotently backfill cumulative `reworkCount` and latest 8 `auditHistory` entries from surviving
   * `task_pair_events` into legacy `TaskPairState` rows before event retention cleanup or new verdicts.
   */
  backfillLegacyAuditProgress(options?: { project?: string; taskId?: string; inTransaction?: boolean }): number {
    const scopePair = Boolean(options?.project && options?.taskId);
    const managedTx = !options?.inTransaction;
    if (managedTx) this.#db.exec('BEGIN IMMEDIATE');
    let updatedCount = 0;
    try {
      const rows = this.#db.prepare(
        `SELECT project, task_id, state_json
         FROM task_pairs
         WHERE (? = 0 OR (project = ? AND task_id = ?))
           AND (
             json_type(state_json, '$.auditProgressBackfilled') IS NULL
             OR json_type(state_json, '$.reworkCount') IS NULL
             OR json_type(state_json, '$.auditHistory') IS NULL
           )
           AND (
             EXISTS (
               SELECT 1 FROM task_pair_events e
               WHERE e.project = task_pairs.project
                 AND e.task_id = task_pairs.task_id
                 AND e.verb IN ('PASS', 'REWORK')
                 AND e.effect IN ('verdict', 'reopened')
             )
             OR json_type(state_json, '$.lastVerdict') IS NOT NULL
           )`,
      ).all(scopePair ? 1 : 0, options?.project ?? '', options?.taskId ?? '') as Array<{
        project: string;
        task_id: string;
        state_json: string;
      }>;

      for (const row of rows) {
        let state: TaskPairState;
        try {
          state = JSON.parse(row.state_json) as TaskPairState;
        } catch {
          continue;
        }
        const progress = this.getAuditProgress(row.project, row.task_id, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS);
        const reconciled = reconcileLegacyAuditProgressFromEvents(state, progress);
        const nextState: TaskPairState = {
          ...state,
          reworkCount: reconciled.reworkCount,
          auditHistory: reconciled.auditHistory,
          auditProgressBackfilled: true,
        };
        const result = this.#db.prepare(
          'UPDATE task_pairs SET state_json = ? WHERE project = ? AND task_id = ? AND state_json = ?',
        ).run(JSON.stringify(nextState), row.project, row.task_id, row.state_json);
        if (Number(result.changes) > 0) {
          updatedCount += 1;
          this.#refreshIndexEntry(row.project, row.task_id);
        }
      }
      if (managedTx) this.#db.exec('COMMIT');
    } catch (error) {
      if (managedTx) this.#db.exec('ROLLBACK');
      throw error;
    }
    return updatedCount;
  }

  /** Drop terminal pairs older than 30 days and events older than 90 days. */
  prune(now = Date.now()): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      // Backfill legacy tasks from still-present events before retention deletes old rows.
      this.backfillLegacyAuditProgress({ inTransaction: true });
      const terminal = TASK_PAIR_TERMINAL_STATUSES.map(() => '?').join(',');
      this.#db.prepare(`DELETE FROM task_pairs WHERE status IN (${terminal}) AND updated_at < ?`)
        .run(...TASK_PAIR_TERMINAL_STATUSES, now - TERMINAL_PAIR_RETENTION_MS);
      this.#db.prepare('DELETE FROM task_pair_events WHERE at < ?').run(now - EVENT_RETENTION_MS);
      this.#db.prepare(
        'DELETE FROM task_pair_private_authority WHERE NOT EXISTS (SELECT 1 FROM task_pairs WHERE task_pairs.project = task_pair_private_authority.project AND task_pairs.task_id = task_pair_private_authority.task_id)',
      ).run();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    for (const key of this.#inMemoryPrivateAuthorities.keys()) {
      const sep = key.indexOf('\u0000');
      const project = sep >= 0 ? key.slice(0, sep) : '';
      const taskId = sep >= 0 ? key.slice(sep + 1) : '';
      const exists = this.#db.prepare('SELECT 1 FROM task_pairs WHERE project = ? AND task_id = ?').get(project, taskId);
      if (!exists) this.#inMemoryPrivateAuthorities.delete(key);
    }
    this.#activeIndex = undefined;
  }

  /**
   * Persist per-pair participant provenance (`kind='participant'`, `authority=NULL`) while keeping
   * ALL machine authority JWTs (both owner and participant) strictly in daemon RAM.
   * Participant-bound pairs fail closed after restart and can never upgrade to owner authority.
   */
  recordPrivateAuthority(
    project: string,
    taskId: string,
    entry:
      | { kind: 'owner'; authority: string; updatedAt?: number }
      | { kind: 'participant'; actorUserId: string; authority: string | null; updatedAt?: number },
  ): void {
    const now = entry.updatedAt ?? Date.now();
    const key = pairKey(project, taskId);
    if (entry.kind === 'participant') {
      const incomingActor = entry.actorUserId.trim() || 'participant';
      const incomingAuthority = typeof entry.authority === 'string' && entry.authority.trim() ? entry.authority.trim() : null;
      const existingRow = this.#db.prepare(
        'SELECT kind, actor_user_id FROM task_pair_private_authority WHERE project = ? AND task_id = ?',
      ).get(project, taskId) as { kind?: string; actor_user_id?: string | null } | undefined;
      const existingMem = this.#inMemoryPrivateAuthorities.get(key);
      const dbActor = existingRow?.kind === 'participant'
        ? ((typeof existingRow.actor_user_id === 'string' && existingRow.actor_user_id.trim()) ? existingRow.actor_user_id.trim() : 'participant')
        : null;
      const memActor = existingMem?.kind === 'participant'
        ? (existingMem.actorUserId.trim() || 'participant')
        : null;
      // Preserve real-human provenance monotonically across restarts and later non-human/other-actor updates.
      const existingRealHuman = (dbActor && dbActor !== IMCODES_EXTERNAL_CLI_SENDER)
        ? dbActor
        : ((memActor && memActor !== IMCODES_EXTERNAL_CLI_SENDER) ? memActor : null);
      let actorUserId = incomingActor;
      let authority = incomingAuthority;
      if (existingRealHuman) {
        if (incomingActor === IMCODES_EXTERNAL_CLI_SENDER) {
          actorUserId = existingRealHuman;
          authority = null;
        } else if (incomingActor !== existingRealHuman) {
          actorUserId = 'participant';
          authority = null;
        }
      } else if ((dbActor === IMCODES_EXTERNAL_CLI_SENDER || memActor === IMCODES_EXTERNAL_CLI_SENDER)
        && incomingActor !== IMCODES_EXTERNAL_CLI_SENDER) {
        authority = null;
      }
      this.#db.prepare(`
        INSERT INTO task_pair_private_authority (project, task_id, kind, actor_user_id, authority, updated_at)
        VALUES (?, ?, 'participant', ?, NULL, ?)
        ON CONFLICT (project, task_id) DO UPDATE SET
          kind = 'participant',
          actor_user_id = excluded.actor_user_id,
          authority = NULL,
          updated_at = excluded.updated_at
      `).run(project, taskId, actorUserId, now);
      this.#inMemoryPrivateAuthorities.set(key, {
        kind: 'participant',
        actorUserId,
        authority,
        updatedAt: now,
      });
      return;
    }
    const authority = entry.authority.trim();
    if (!authority) return;
    const existing = this.#db.prepare('SELECT kind FROM task_pair_private_authority WHERE project = ? AND task_id = ?')
      .get(project, taskId) as { kind?: string } | undefined;
    if (existing?.kind === 'participant' || this.#inMemoryPrivateAuthorities.get(key)?.kind === 'participant') return;
    this.#inMemoryPrivateAuthorities.set(key, { kind: 'owner', authority, updatedAt: now });
  }

  clearInMemoryPrivateAuthorities(): void {
    this.#inMemoryPrivateAuthorities.clear();
  }

  evictInMemoryOwnerAuthority(usedAuthority: string): number {
    const target = usedAuthority.trim();
    if (!target) return 0;
    let evicted = 0;
    for (const [key, val] of this.#inMemoryPrivateAuthorities.entries()) {
      if (val.kind === 'owner' && val.authority === target) {
        this.#inMemoryPrivateAuthorities.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  getPrivateAuthority(project: string, taskId: string): TaskPairPrivateAuthority | undefined {
    const key = pairKey(project, taskId);
    const row = this.#db.prepare('SELECT kind, actor_user_id, updated_at FROM task_pair_private_authority WHERE project = ? AND task_id = ?')
      .get(project, taskId) as { kind: string; actor_user_id: string | null; updated_at: number } | undefined;
    const mem = this.#inMemoryPrivateAuthorities.get(key);
    if (row?.kind === 'participant') {
      const updatedAt = Number(row.updated_at ?? 0);
      return {
        kind: 'participant',
        actorUserId: typeof row.actor_user_id === 'string' && row.actor_user_id.trim() ? row.actor_user_id.trim() : 'participant',
        authority: mem?.kind === 'participant' ? mem.authority : null,
        updatedAt,
      };
    }
    if (mem?.kind === 'owner') {
      return {
        kind: 'owner',
        authority: mem.authority,
        updatedAt: mem.updatedAt,
      };
    }
    return undefined;
  }

  /**
   * Resolve the effective private authority for delivering a task-pair message.
   * Single pairs read their stored authority; aggregate notices (`__*`) inspect every
   * covered pair and fail closed if any covered pair is participant-bound or unauthenticated.
   */
  getPrivateAuthorityForDelivery(
    target: string,
    taskId: string,
    bindings?: readonly { project: string; taskId: string }[],
    authorityBindings?: readonly { project: string; taskId: string }[],
  ): TaskPairPrivateAuthority | undefined {
    if (!taskId.startsWith('__')) {
      const explicit = bindings?.[0];
      if (explicit) return this.getPrivateAuthority(explicit.project, explicit.taskId);
      const active = this.pairsForSession(target).find((pair) => pair.state.taskId === taskId);
      if (active) return this.getPrivateAuthority(active.project, active.state.taskId);
      const roleRow = this.#db.prepare(
        'SELECT project FROM task_pairs WHERE task_id = ? AND (brain = ? OR executor = ? OR auditor = ?) ORDER BY updated_at DESC LIMIT 1',
      ).get(taskId, target, target, target) as { project: string } | undefined;
      if (roleRow) return this.getPrivateAuthority(roleRow.project, taskId);
      const fallbackRows = this.#db.prepare(
        'SELECT project FROM task_pairs WHERE task_id = ? LIMIT 2',
      ).all(taskId) as Array<{ project: string }>;
      if (fallbackRows.length === 1) return this.getPrivateAuthority(fallbackRows[0]!.project, taskId);
      return undefined;
    }

    const rawCovered = (authorityBindings && authorityBindings.length > 0)
      ? authorityBindings
      : (bindings && bindings.length > 0)
        ? bindings
        : this.pairsForSession(target)
          .filter((pair) => pair.state.brain === target)
          .map((pair) => ({ project: pair.project, taskId: pair.state.taskId }));

    if (rawCovered.length === 0) return undefined;
    const deduped = new Map<string, { project: string; taskId: string }>();
    for (const ref of rawCovered) {
      deduped.set(pairKey(ref.project, ref.taskId), ref);
    }
    const entries = [...deduped.values()].map((ref) => this.getPrivateAuthority(ref.project, ref.taskId));
    const hasParticipant = entries.some((entry) => entry?.kind === 'participant');
    if (hasParticipant) {
      const allParticipant = entries.every((entry): entry is Extract<TaskPairPrivateAuthority, { kind: 'participant' }> => entry?.kind === 'participant');
      if (!allParticipant) {
        const hasHumanParticipant = entries.some(
          (entry) => entry?.kind === 'participant' && entry.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER,
        );
        return {
          kind: 'participant',
          actorUserId: hasHumanParticipant ? 'participant' : IMCODES_EXTERNAL_CLI_SENDER,
          authority: null,
          updatedAt: Date.now(),
        };
      }
      const actors = new Set(entries.map((entry) => entry.actorUserId));
      const singleActor = actors.size === 1 ? [...actors][0]! : 'participant';
      if (singleActor === 'participant') {
        return { kind: 'participant', actorUserId: 'participant', authority: null, updatedAt: Math.max(...entries.map((entry) => entry.updatedAt)) };
      }
      const tokens = new Set(entries.map((entry) => entry.authority).filter((token): token is string => !!token));
      const allHaveToken = entries.every((entry) => !!entry.authority);
      return {
        kind: 'participant',
        actorUserId: singleActor,
        authority: allHaveToken && tokens.size === 1 ? [...tokens][0]! : null,
        updatedAt: Math.max(...entries.map((entry) => entry.updatedAt)),
      };
    }

    let freshestOwner: Extract<TaskPairPrivateAuthority, { kind: 'owner' }> | undefined;
    for (const entry of entries) {
      if (!entry || entry.kind !== 'owner') return undefined;
      if (!freshestOwner || entry.updatedAt > freshestOwner.updatedAt) freshestOwner = entry;
    }
    return freshestOwner;
  }
}

function rowToPair(row: Record<string, unknown>): StoredTaskPair {
  const raw = JSON.parse(String(row.liveness_json)) as Partial<TaskPairLiveness>;
  const progressExecutorAt = Number(raw.progressExecutorAt ?? 0);
  const progressAuditorAt = Number(raw.progressAuditorAt ?? 0);
  const liveness: TaskPairLiveness = {
    silenceExecutor: Number(raw.silenceExecutor ?? 0),
    silenceAuditor: Number(raw.silenceAuditor ?? 0),
    progressExecutorAt,
    progressAuditorAt,
    activityExecutorAt: Number(raw.activityExecutorAt ?? progressExecutorAt),
    activityAuditorAt: Number(raw.activityAuditorAt ?? progressAuditorAt),
    ...(Number.isFinite(Number(raw.bothIdleNudgedAt)) ? { bothIdleNudgedAt: Number(raw.bothIdleNudgedAt) } : {}),
    ...(Number.isFinite(Number(raw.bothIdleNudgeCount)) ? { bothIdleNudgeCount: Number(raw.bothIdleNudgeCount) } : {}),
    ...(typeof raw.brainWaitKey === 'string' ? { brainWaitKey: raw.brainWaitKey } : {}),
    ...(Number.isFinite(Number(raw.brainWaitStartedAt)) ? { brainWaitStartedAt: Number(raw.brainWaitStartedAt) } : {}),
    ...(Number.isFinite(Number(raw.brainReminderCount)) ? { brainReminderCount: Number(raw.brainReminderCount) } : {}),
    ...(Number.isFinite(Number(raw.brainReminderLastAt)) ? { brainReminderLastAt: Number(raw.brainReminderLastAt) } : {}),
    ...(raw.brainReminderDue === true ? { brainReminderDue: true } : {}),
    ...(Number.isFinite(Number(raw.brainReminderResolvedAt)) ? { brainReminderResolvedAt: Number(raw.brainReminderResolvedAt) } : {}),
    ...(Number.isFinite(Number(raw.brainLastActivityAt)) ? { brainLastActivityAt: Number(raw.brainLastActivityAt) } : {}),
    ...(Number.isFinite(Number(raw.brainReminderLastDecisionAt)) ? { brainReminderLastDecisionAt: Number(raw.brainReminderLastDecisionAt) } : {}),
    ...(typeof raw.brainReminderLastDecisionReason === 'string' ? { brainReminderLastDecisionReason: raw.brainReminderLastDecisionReason } : {}),
    ...(Number.isFinite(Number(raw.brainGlobalLastDeliveryAt)) ? { brainGlobalLastDeliveryAt: Number(raw.brainGlobalLastDeliveryAt) } : {}),
    ...((TASK_PAIR_BRAIN_NOTICE_STATUSES as readonly unknown[]).includes(raw.brainNoticeStatus) ? { brainNoticeStatus: raw.brainNoticeStatus } : {}),
    ...(Number.isFinite(Number(raw.brainNoticeAt)) ? { brainNoticeAt: Number(raw.brainNoticeAt) } : {}),
    ...(typeof raw.brainNoticeReason === 'string' ? { brainNoticeReason: raw.brainNoticeReason } : {}),
    ...(Number.isFinite(Number(raw.lastNudgedAt)) ? { lastNudgedAt: Number(raw.lastNudgedAt) } : {}),
    lastTickAt: Number(raw.lastTickAt ?? 0),
    notified: Array.isArray(raw.notified) ? raw.notified.map(String) : [],
    ...(typeof raw.lastInstructionExecutor === 'string' ? { lastInstructionExecutor: raw.lastInstructionExecutor } : {}),
    ...(Number.isFinite(Number(raw.lastInstructionExecutorAt)) ? { lastInstructionExecutorAt: Number(raw.lastInstructionExecutorAt) } : {}),
    ...(typeof raw.lastInstructionAuditor === 'string' ? { lastInstructionAuditor: raw.lastInstructionAuditor } : {}),
    ...(Number.isFinite(Number(raw.lastInstructionAuditorAt)) ? { lastInstructionAuditorAt: Number(raw.lastInstructionAuditorAt) } : {}),
    ...(Number.isFinite(Number(raw.participantRecoveryAt)) ? { participantRecoveryAt: Number(raw.participantRecoveryAt) } : {}),
    ...(typeof raw.participantRecoverySession === 'string' ? { participantRecoverySession: raw.participantRecoverySession } : {}),
    ...(Number.isFinite(Number(raw.participantRecoveryCount)) ? { participantRecoveryCount: Number(raw.participantRecoveryCount) } : {}),
    ...(Number.isFinite(Number(raw.participantRecoveryAttempts)) ? { participantRecoveryAttempts: Number(raw.participantRecoveryAttempts) } : {}),
    ...(Number.isFinite(Number(raw.participantRecoveryLastAt)) ? { participantRecoveryLastAt: Number(raw.participantRecoveryLastAt) } : {}),
    ...(typeof raw.participantRecoveryEpisodeKey === 'string' ? { participantRecoveryEpisodeKey: raw.participantRecoveryEpisodeKey } : {}),
    ...(raw.participantRecoveryGenerations && typeof raw.participantRecoveryGenerations === 'object' && !Array.isArray(raw.participantRecoveryGenerations)
      ? {
          participantRecoveryGenerations: Object.fromEntries(
            Object.entries(raw.participantRecoveryGenerations as Record<string, unknown>)
              .filter(([, v]) => Number.isFinite(Number(v)))
              .map(([k, v]) => [k, Number(v)]),
          ),
        }
      : {}),
    ...(raw.participantRecoveryErrorActive && typeof raw.participantRecoveryErrorActive === 'object' && !Array.isArray(raw.participantRecoveryErrorActive)
      ? {
          participantRecoveryErrorActive: Object.fromEntries(
            Object.entries(raw.participantRecoveryErrorActive as Record<string, unknown>)
              .filter(([, v]) => v === true)
              .map(([k]) => [k, true as const]),
          ),
        }
      : {}),
    ...(Number.isFinite(Number(raw.participantRecoveryEscalatedAt)) ? { participantRecoveryEscalatedAt: Number(raw.participantRecoveryEscalatedAt) } : {}),
    ...(typeof raw.participantRecoveryRestartId === 'string' ? { participantRecoveryRestartId: raw.participantRecoveryRestartId } : {}),
    ...(typeof raw.participantObservedExecutorEpoch === 'string' ? { participantObservedExecutorEpoch: raw.participantObservedExecutorEpoch } : {}),
    ...(typeof raw.participantObservedAuditorEpoch === 'string' ? { participantObservedAuditorEpoch: raw.participantObservedAuditorEpoch } : {}),
    ...(typeof raw.participantObservedExecutorSession === 'string' ? { participantObservedExecutorSession: raw.participantObservedExecutorSession } : {}),
    ...(typeof raw.participantObservedAuditorSession === 'string' ? { participantObservedAuditorSession: raw.participantObservedAuditorSession } : {}),
    ...(typeof raw.participantRecoveryExecutorRestartId === 'string' ? { participantRecoveryExecutorRestartId: raw.participantRecoveryExecutorRestartId } : {}),
    ...(typeof raw.participantRecoveryAuditorRestartId === 'string' ? { participantRecoveryAuditorRestartId: raw.participantRecoveryAuditorRestartId } : {}),
    ...(Number.isFinite(Number(raw.executorEscalationAt)) ? { executorEscalationAt: Number(raw.executorEscalationAt) } : {}),
    ...(Number.isFinite(Number(raw.executorEscalationReminderCount)) ? { executorEscalationReminderCount: Number(raw.executorEscalationReminderCount) } : {}),
    ...(Number.isFinite(Number(raw.executorEscalationLastAt)) ? { executorEscalationLastAt: Number(raw.executorEscalationLastAt) } : {}),
    ...(typeof raw.phase === 'string' ? { phase: raw.phase } : {}),
    ...(Number.isFinite(Number(raw.phaseStartedAt)) ? { phaseStartedAt: Number(raw.phaseStartedAt) } : {}),
    ...(Number.isFinite(Number(raw.lastMaterialAt)) ? { lastMaterialAt: Number(raw.lastMaterialAt) } : {}),
    ...(Number.isFinite(Number(raw.stageStallPromptAt)) ? { stageStallPromptAt: Number(raw.stageStallPromptAt) } : {}),
    ...(Number.isFinite(Number(raw.stageStallEscalatedAt)) ? { stageStallEscalatedAt: Number(raw.stageStallEscalatedAt) } : {}),
    ...(typeof raw.integrationKey === 'string' ? { integrationKey: raw.integrationKey } : {}),
    ...(Number.isFinite(Number(raw.integrationReminderCount)) ? { integrationReminderCount: Number(raw.integrationReminderCount) } : {}),
    ...(Number.isFinite(Number(raw.integrationReminderLastAt)) ? { integrationReminderLastAt: Number(raw.integrationReminderLastAt) } : {}),
    ...(Number.isFinite(Number(raw.integrationIntegratedAt)) ? { integrationIntegratedAt: Number(raw.integrationIntegratedAt) } : {}),
    ...(typeof raw.workspaceKeptReminderKey === 'string' ? { workspaceKeptReminderKey: raw.workspaceKeptReminderKey } : {}),
    ...(Number.isFinite(Number(raw.workspaceKeptReminderCount)) ? { workspaceKeptReminderCount: Number(raw.workspaceKeptReminderCount) } : {}),
    ...(Number.isFinite(Number(raw.workspaceKeptReminderLastAt)) ? { workspaceKeptReminderLastAt: Number(raw.workspaceKeptReminderLastAt) } : {}),
    ...(Number.isFinite(Number(raw.workspaceKeptReminderDeliveredAt)) ? { workspaceKeptReminderDeliveredAt: Number(raw.workspaceKeptReminderDeliveredAt) } : {}),
    ...(Number.isFinite(Number(raw.decisionLastAt)) ? { decisionLastAt: Number(raw.decisionLastAt) } : {}),
    ...(Number.isFinite(Number(raw.decisionReminderAt)) ? { decisionReminderAt: Number(raw.decisionReminderAt) } : {}),
  };
  const rawStateJson = String(row.state_json);
  const parsedState = JSON.parse(rawStateJson) as TaskPairState;
  return {
    project: String(row.project),
    revision: rawStateJson,
    state: {
      ...parsedState,
      blocking: normalizeAuditBlockingSeverities(parsedState.blocking),
    },
    liveness,
    queueOrder: Number(row.queue_order),
    ...(row.legacy_task_id ? { legacyTaskId: String(row.legacy_task_id) } : {}),
  };
}

function eventFromRow(row: Record<string, unknown>): TaskPairEventRecord {
  return {
    id: String(row.id),
    project: String(row.project),
    taskId: String(row.task_id),
    writer: String(row.writer),
    role: String(row.role) as TaskPairRole,
    verb: String(row.verb),
    attrs: JSON.parse(String(row.attrs_json)) as Record<string, string>,
    effect: String(row.effect),
    unusual: Number(row.unusual) === 1,
    source: String(row.source) as TaskPairEventSource,
    ...(row.from_status ? { fromStatus: String(row.from_status) as TaskPairStatus } : {}),
    ...(row.to_status ? { toStatus: String(row.to_status) as TaskPairStatus } : {}),
    at: Number(row.at),
  };
}

function decisionFromRow(row: Record<string, unknown>): TaskPairDecisionRecord {
  const rawRelated = row.related_json == null ? undefined : JSON.parse(String(row.related_json)) as unknown;
  const related = Array.isArray(rawRelated) ? rawRelated.map(String) : undefined;
  return {
    id: String(row.id),
    project: String(row.project),
    taskId: String(row.task_id),
    round: Number(row.round),
    kind: row.kind === TASK_PAIR_DECISION_KIND.REQUEST ? TASK_PAIR_DECISION_KIND.REQUEST : row.kind === TASK_PAIR_DECISION_KIND.FEEDBACK ? TASK_PAIR_DECISION_KIND.FEEDBACK : TASK_PAIR_DECISION_KIND.DECISION,
    ...(row.details_json ? JSON.parse(String(row.details_json)) : {}),
    conclusion: String(row.conclusion),
    summary: String(row.summary),
    author: String(row.author),
    at: Number(row.at),
    ...(related && related.length > 0 ? { related } : {}),
    ...(row.idempotency_key != null ? { idempotencyKey: String(row.idempotency_key) } : {}),
  };
}

function decisionNotificationFromRow(row: Record<string, unknown>): TaskPairDecisionNotification {
  return {
    id: String(row.id), project: String(row.project), taskId: String(row.task_id), decisionId: String(row.decision_id),
    target: String(row.target), reason: String(row.reason), text: String(row.text), attempts: Number(row.attempts ?? 0),
    ...(row.last_attempt_at != null ? { lastAttemptAt: Number(row.last_attempt_at) } : {}),
    ...(row.delivered_at != null ? { deliveredAt: Number(row.delivered_at) } : {}),
  };
}

function resourceClaimFromRow(row: Record<string, unknown>): TaskPairResourceClaim {
  return { claimId: String(row.claim_id), project: String(row.project), taskId: String(row.task_id), owner: String(row.owner), resource: String(row.resource), mode: String(row.mode) as TaskPairResourceMode, claimedAt: Number(row.claimed_at), renewedAt: Number(row.renewed_at), expiresAt: Number(row.expires_at) };
}

export function buildTaskPairResourceCleanup(
  released: readonly TaskPairResourceClaim[],
  now: number,
): NonNullable<TaskPairState['resourceCleanup']> {
  return {
    releasedAt: now,
    resources: released.map((claim) => claim.resource),
    checklist: released.map((claim) => `Confirm cleanup of ${claim.resource}; do not delete resources owned by another pair.`),
  };
}

let singleton: TaskPairStore | undefined;

export function getTaskPairStore(): TaskPairStore {
  singleton ??= new TaskPairStore();
  return singleton;
}

export function getInitializedTaskPairStore(): TaskPairStore | undefined {
  return singleton;
}

/** Writes the current store's deferred activity stamps (daemon shutdown); a no-op when no store was ever opened. */
export function flushTaskPairStoreLiveness(): void {
  try { singleton?.flushPendingLiveness(); } catch { /* the database may already be closed */ }
}

export function setTaskPairStoreForTests(store: TaskPairStore | undefined): void {
  try { singleton?.close?.(); } catch { /* database may already be closed */ }
  singleton = store;
}
