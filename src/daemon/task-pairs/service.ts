import { TASK_PAIR_DECISION_BRAIN_NOTICE_REASON, TASK_PAIR_DECISION_KIND, validateTaskPairDecisionDetails } from '../../../shared/task-pair-decision.js';
import {
  TASK_PAIR_CLOSE_ERROR,
  type TaskPairCloseAction,
  type TaskPairCloseResponse,
} from '../../../shared/task-pair-close.js';
import {
  TASK_PAIR_BRIEF_ERROR,
  buildGlobalTaskAuditSummary,
  extractAuditFindingsFromVerdict,
  type TaskPairBriefDecisionSummary,
  type TaskPairBriefEventSummary,
  type TaskPairBriefResponse,
  type TaskPairBriefWorkspaceSummary,
} from '../../../shared/task-pair-brief.js';
import { COLLAB_LIMITS } from '../../../shared/cross-server-collab.js';
import { pickReadableSessionDisplay } from '../../../shared/session-display.js';
import { extractFullTaskPairLiveSummary, toGlobalTaskFleetSnapshotPair } from './fleet-snapshot.js';
import { refreshPairIdentityForParticipants } from './pair-identity-refresh.js';
import { isSessionBeingDiscarded } from '../supervision-auto-provision.js';
import { taskPairBriefRevision } from '../supervision-console-pair-projection.js';
import { projectPairScheduling, type TaskPairScheduling } from '../../../shared/task-pair-suspension.js';
import { isReservedTrustedDelegationAttrKey } from '../../../shared/enterprise-delegation.js';
import { resolveEffectiveProjectName } from '../../../shared/session-scope.js';
import { findProcessesInsidePaths } from '../worktrees-migration.js';
import { buildDependencyCompletedIds, buildDependencyTitleRecord } from '../../../shared/task-pair-display.js';
import { TASK_PAIR_TITLE_ACCESS_MAX_USERS, TASK_PAIR_TITLE_ACCESS_VERSION, taskPairTitleWireAccess, isTaskPairTitleAccess } from '../../../shared/task-pair-title-access.js';
/**
 * Marker ingestion for the `pairs` supervision engine.
 *
 * One listener on the daemon timeline sees every final assistant turn of every
 * session, transport and process alike. It runs after the turn was emitted and
 * never touches relay, send acknowledgement, queue drain, `/stop` or control
 * responses; a failure here is logged and dropped.
 */
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { SUPERVISION_ID_PREFIXES } from '../../../shared/supervision-durable-identity.js';
import { timelineEmitter } from '../timeline-emitter.js';
import type { TimelineEvent } from '../timeline-event.js';
import { timelineStore } from '../timeline-store.js';
import { isProjectionBusyError, withProjectionBusyRetry } from '../timeline-projection-retry.js';
import logger from '../../util/logger.js';
import {
  TASK_PAIR_GENERIC_TITLE_PLACEHOLDERS,
  TASK_PAIR_CHECKLIST_AUTO_TICK_VERB,
  TASK_PAIR_INFER_TASK_ID,
  TASK_PAIR_NO_AUDITOR,
  TASK_PAIR_OPEN_STATUSES,
  TASK_PAIR_PARTICIPANT_STATUSES,
  TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION,
  TASK_PAIR_DISK_LEVEL_META_KEY,
  TASK_PAIR_DISK_NOTICE_TASK_ID,
  TASK_PAIR_TIMELINE_EVENT,
  TASK_PAIR_MATERIAL_EVENT_VERB,
  TASK_PAIR_MATERIAL_HELD_EFFECT,
  TASK_PAIR_DUPLICATE_READY_EFFECT,
  TASK_PAIR_HEAVY_STRIP_VERSION,
  TASK_PAIR_IDEMPOTENT_STARTED_EFFECT,
  TASK_PAIR_INTEGRATION_DISMISSED_EFFECT,
  TASK_PAIR_TITLE_EVENT_VERB,
  TASK_PAIR_WORKSPACE_EFFECTS,
  TASK_PAIR_WORKSPACE_NONE,
  TASK_PAIR_WORKSPACE_REPAIR_STATUSES,
  TASK_PAIR_WORKSPACE_EVENT_VERB,
  taskPairWorkspaceIsUnapplied,
  taskPairWorkspaceRetentionMs,
  TASK_PAIR_WORKSPACE_KEPT_DIGEST_INTERVAL_MS,
  TASK_PAIR_WORKSPACE_KEPT_DIGEST_MAX_LISTED,
  TASK_PAIR_WORKSPACE_KEPT_DIGEST_REASON,
  TASK_PAIR_WORKSPACE_KEPT_DIGEST_TASK_ID,
  TASK_PAIR_WORKSPACE_KEPT_MAX_OUTSTANDING,
  TASK_PAIR_WORKSPACE_KEPT_MAX_PER_SWEEP,
  TASK_PAIR_WORKSPACE_KEPT_NOTICE_VERSION,
  TASK_PAIR_WORKSPACE_KEPT_REASON,
  TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
  TASK_PAIR_PASS_DONE_NOTICE_REASON,
  TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
  taskPairWorkspaceKeptDigestMetaKey,
  TASK_PAIR_TERMINAL_FLUSH_FIELD,
  isComplexSupervisionTaskBrief,
  isAppliedVerdict,
  applyTaskPairMarker,
  resolveTaskPairBrainWait,
  isTerminalTaskPairStatus,
  redirectTaskPairWorkspacePath,
  TASK_PAIR_NEEDS_DECISION_VERB,
  mayContainTaskPairMarker,
  scanTaskPairMarkers,
  stripTaskPairMarkersForDisplay,
  sameTaskPairCommit,
  taskPairRoleOf,
  type TaskPairDiskLevel,
  type TaskPairEventPayload,
  type TaskPairEventSource,
  type TaskPairIntent,
  type TaskPairMarker,
  type TaskPairNonGitInfo,
  type TaskPairState,
  type TaskPairWorkspace,
  type TaskPairWorkspaceRequest,
  type TaskPairResourceMode,
  type TaskPairResourceClaim,
  type TaskPairTransition,
  TASK_PAIR_RESOURCE_CLAIM_ACTIONS,
  TASK_PAIR_RESOURCE_CLAIM_EFFECTS,
  TASK_PAIR_RESOURCE_DEFAULT_TTL_MS,
  TASK_PAIR_RESOURCE_MAX_TTL_MS,
  TASK_PAIR_RESOURCE_MIN_TTL_MS,
  TASK_PAIR_RESOURCE_MODES,
} from '../../../shared/task-pair.js';
import { parseTaskPairChecklist, taskPairChecklistCounts, updateTaskPairChecklist } from '../../../shared/task-pair-checklist.js';
import { parseTaskPairAuditDetails } from '../../../shared/task-pair-notification.js';
import { TaskPairWriteConflictError, flushTaskPairStoreLiveness, getTaskPairStore, livenessChangedBeyondActivityTimestamps, type StoredTaskPair, type TaskPairDecisionRecord, type TaskPairLiveness } from './store.js';
import { settleResumedSchedulingIfActive } from './suspension.js';
import { brainUiLocale, isPairsEngineProject, isTaskPairsAvailable, projectBrainSession, projectOfSession } from './engine.js';
import { inspectToolCallForPairMainCheckoutWrite } from './main-checkout-write-guard.js';
import { clearTaskPairFocus, noteTaskPairFocus, sendTaskPairMessage, taskPairFocusOf, taskPairMessageIdPrefix, type TaskPairDeliveryResult } from './delivery.js';
import { brainNoticeForCard } from './brain-notice.js';
import { isTaskPairMissingExplanation, taskPairMissingExplanationKey } from './decision-context.js';
import type { ArmBrainDecisionFollowUp } from './brain-decision-followup.js';
import { checkStaleBaseNotice } from './integration-drift.js';
import { resolveTaskPairMaterial, verifyTaskPairRoundBase } from './material.js';
import { formatPossibleSilentRevertWarning, inspectPossibleSilentRevert, isRewrittenHead } from './rebase-revert-guard.js';
import {
  awaitTaskPairWorktreeProbes,
  isTaskPairWorkspaceCleanupActive,
  runWithTaskPairWorkspaceCleanup,
  trackTaskPairWorktreeProbe,
} from './worktree-probe-tracker.js';
import { applyBackCow, hasUnfinishedApplyBack, rollbackApplyBack, undoApplyBack } from './non-git.js';
import { mergePairIntoProject } from './git-init.js';
import {
  copyTaskPairOutput,
  describeKeptTaskPairWorkspace,
  gitBranch as gitBranchOf,
  listTaskPairSiblingWorktrees,
  provisionTaskPairWorkspace,
  queuedWorktreeNeedsBaseReverify,
  releaseTaskPairWorkspace,
  rehomeTaskPairWorkspace,
  type TaskPairDependencyUpdate,
  type TaskPairWorkspaceRelease,
  type TaskPairWorkspaceRevisionSource,
} from './workspace.js';
import { createTaskPairBranchPatchCache, type TaskPairBranchPatchCache } from '../supervision-worktree-gc.js';
import { AMBIGUOUS_PARTICIPANT_ACTOR, readSenderOwnerMachineAuthority, readSenderParticipantTurn } from '../sender-participant-turn.js';
import { isCliControlExternalTurnBypassable } from '../cli-control-state.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_AUTHORITY_FIELD } from '../../../shared/shared-machine-authority.js';
import type { McpRuntimeCaller } from '../memory-mcp-caller.js';
import { clearTaskPairProviderError, noteTaskPairProviderError } from './provider-errors.js';
import {
  classifyDiskLevel, diskLevelRank, isDiskLevel, readWorktreeVolumeSpace, stripHeavyIgnoredDirs, stripHeavyNamedDirs, taskPairHygieneDeps,
} from './workspace-hygiene.js';
import { resolveSupervisionWorktreesRoot } from '../supervision-worktree-inspector.js';
import { isUsableTaskPairTitle, taskPairTitlePlaceholder } from './title-generator.js';
import { resolveTaskPairNudgeFromIndex } from './wake-authority.js';
import { getSession, listSessions } from '../../store/session-store.js';
import { isSubSessionPinned } from '../../../shared/subsession-pin.js';
import { getTransportQueueStore } from '../transport-queue-store.js';
import { resolveProjectAuthoritativeSupervisionSnapshot } from '../supervision-snapshot.js';
import { resolveSupervisionAuditBlockingSeverities } from '../../../shared/supervision-config.js';
import {
  buildAuditRequestMessage,
  buildAuditorAssignmentMessage,
  buildExecutorPairBrief,
  buildOutputFailedLine,
  buildWorkspaceDuplicateNotice,
  buildWorkspaceKeptDigestLine,
  buildWorkspaceKeptLine,
  buildWorkspaceMoveFailedLine,
  buildWorkspaceMovedNotice,
  buildBrainNoticeMessage,
  buildCorrectionMessage,
  buildDiskPressureMessage,
  buildDoneReminderMessage,
  buildNoAuditorDoneNotice,
  buildPassDoneNoticeMessage,
  buildPassExecutorNoticeMessage,
  buildReworkNoticeMessage,
  buildBrainReopenNoticeMessage,
  buildUntitledTaskTitleRequest,
  buildAuditorProposalNudgeMessage,
  buildConvergenceCheckpointMessage,
  buildHeldWaitReason,
  buildNonGitFinishLine,
  buildNonGitModeLine,
  buildNextRoundNoticeMessage,
  buildRoundBaseAuditLine,
  buildRoundBaseMismatchAuditorMessage,
  buildRoundBaseMismatchExecutorMessage,
} from './messages.js';

/** One row of the on-demand workspace cleanup: an ended pair, its workspace, and what was (or would be) done. */
export interface TaskPairWorkspaceGcEntry {
  taskId: string;
  title: string | null;
  status: string;
  kind: string;
  path: string;
  endedAt: number;
  action: 'would_remove' | 'removed' | 'kept' | 'too_recent' | 'absent' | 'skipped' | 'failed';
  /** Why a workspace was kept (dirty, untracked, unpushed, locked, unreadable, unapplied, active_process). */
  reason?: string;
  /** Concise error detail when `action === 'failed'`. */
  detail?: string;
}

/** Intents that need the pool, the heartbeat or the queue (see scheduler.ts). */
export interface TaskPairScheduler {
  onIntent(project: string, pair: TaskPairState, intent: TaskPairIntent): void | Promise<void>;
  /** Drain a Brain's queue after a capacity setting changes. */
  runQueue?(project: string, brain: string, opts?: { beforeDeliverBriefs?: (pair: TaskPairState) => Promise<void> }): void | Promise<void>;
  /** A consistent PASS was applied (economy-review bookkeeping). */
  flagEconomyUnreviewed?(project: string, taskId: string): void;
  /** Re-arm/clear the single aggregate Brain heartbeat after liveness changes. */
  publishBadges?(): void;
  /**
   * The liveness a Brain reply at `at` nets out to for this pair (pure): the wait is
   * cleared and the reminder refresh re-arms it for the same state, so a reply during
   * a fresh wait only moves the activity clocks.
   */
  brainReplyLiveness?(stored: StoredTaskPair, at: number): TaskPairLiveness;
  /** A notice asking Brain to decide `taskIds` was handed to its session: follow up once if the turn that gets it decides nothing. */
  armBrainDecisionFollowUp?(input: ArmBrainDecisionFollowUp): void;
}

export interface ApplyMarkerInput {
  /** Internal create-only scheduling, persisted before any dispatch intent. */
  initialScheduling?: TaskPairScheduling;
  /** Optional validated commit SHA requested on `pair_create.baseCommit`. */
  requestedBaseCommit?: string;
  project: string;
  writer: string;
  marker: Pick<TaskPairMarker, 'verb' | 'knownVerb' | 'taskId' | 'attrs' | 'brief' | 'briefMissing'>;
  source: TaskPairEventSource;
  /** Stable id for this marker occurrence: replaying it is a no-op. */
  eventId: string;
  /**
   * When true (default/omitted MCP idempotencyKey), rejected attempts record
   * under a diagnostic `:rejected:` id instead of consuming `eventId`. Explicit
   * caller keys omit this so they persist and replay under their exact id.
   */
  isolateRejectedEventId?: boolean;
  now?: number;
  /**
   * The full assistant turn text this marker was scanned from, markers not
   * stripped. Only a real user-authored turn (`ingestText`) has one; a
   * synthetic marker minted by the daemon itself (dispatch, reassign, queue
   * drain) has no prose to relay and omits it. Used to relay the executor's
   * own closing summary to Brain when a no-auditor pair reaches DONE.
   */
  turnText?: string;
  /**
   * A DISPATCH this creates with no auditor named gets one held for a short
   * grace window instead of an immediate auto-pick, in case the Brain's own
   * marker for the same taskId (naming the intended auditor) is still in
   * flight. Set only for a pair minted without real task metadata (a plain
   * send_message notice/relay) -- one opened from an explicit objective picks
   * an auditor immediately, same as before.
   */
  suppressAutoPickAuditor?: boolean;
  /** Structured MCP callers await delivery themselves so they can return receipts. */
  suppressAutomaticBrief?: boolean;
  /** Runtime assistant-timeline ingestion rejects new Brain pairs unless pair_create was used. */
  requireStructuredPairCreate?: boolean;
  /** Structured audit details passed directly from MCP pair_verdict without text truncation. */
  structuredAuditDetails?: import('../../../shared/task-pair.js').TaskPairAuditDetails;
  /** Internal non-marker provenance attrs supplied only by trusted daemon handlers (never scanned from text markers). */
  trustedEventAttrs?: Record<string, string>;
  /** Internal pre-provisioned workspace committed atomically with a queue admission DISPATCH. */
  preparedWorkspace?: TaskPairWorkspace;
  /** Re-verified dependency base/sources produced alongside `preparedWorkspace`. */
  preparedDependencyUpdate?: TaskPairDependencyUpdate;
}

export interface TaskPairBriefDelivery {
  role: 'executor' | 'auditor';
  target: string;
  status: TaskPairDeliveryResult;
}

/** How long a DISPATCH suppressed by `suppressAutoPickAuditor` waits for a
 *  race-arriving Brain marker before falling back to the normal auto-pick.
 *  Read fresh on every call (not frozen at module load) so tests can override
 *  it via IMCODES_IMPLICIT_AUDITOR_GRACE_MS regardless of import order. */
function resolveImplicitAuditorGraceMs(): number {
  const raw = parseInt(process.env.IMCODES_IMPLICIT_AUDITOR_GRACE_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5_000;
}

/** The text names this task id as a whole token (so `T1` is not found in `T10`; trailing punctuation is fine). */
function mentionsTaskId(text: string, taskId: string): boolean {
  if (!text || !text.includes(taskId)) return false;
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`, 'u').test(text);
}

const TASK_PAIR_MARKER_DEDUP_WINDOW_MS = 15_000;
/** Workspace-kept notices are one-shot; failed/unreadable delivery gets a small durable retry budget. */
const TASK_PAIR_WORKSPACE_KEPT_REMINDER_MAX_ATTEMPTS = 3;
const TASK_PAIR_WORKSPACE_KEPT_REMINDER_RETRY_MS = 15 * 60_000;
/** How long a new worktree waits for a low-disk reclaim before it is created anyway. */
const DISK_PREFLIGHT_WAIT_MS = 90_000;
/** Heartbeat free-space check cadence: statfs is cheap, the reclaim it may start is not. */
const DISK_CHECK_INTERVAL_MS = 60_000;

function stableMarkerAttrs(attrs: Record<string, string>): string {
  return JSON.stringify(Object.entries(attrs)
    .filter(([key]) => !key.startsWith('__'))
    .sort(([a], [b]) => a.localeCompare(b)));
}

/** Marker attributes that explain why a pair was cancelled, if supplied. */
function cancellationReason(attrs: Record<string, string>): string | undefined {
  for (const key of ['reason', 'note', 'cause', 'why']) {
    const value = attrs[key]?.trim();
    if (value) return value.slice(0, 500);
  }
  return undefined;
}

function isDuplicateVerdictMarker(
  store: ReturnType<typeof getTaskPairStore>,
  existing: StoredTaskPair | undefined,
  input: ApplyMarkerInput,
  now: number,
): boolean {
  const verb = input.marker.knownVerb;
  if (!existing || (verb !== 'PASS' && verb !== 'REWORK' && verb !== 'READY_FOR_AUDIT')) return false;
  const head = input.marker.attrs.head
    ?? existing.state.material?.head
    ?? '';
  const round = String(existing.state.round);
  const attrs = stableMarkerAttrs(input.marker.attrs);
  return store.listEvents(existing.project, existing.state.taskId, 200).some((event) => {
    if (event.writer !== input.writer || event.verb !== verb) return false;
    if (now - event.at < 0 || now - event.at > TASK_PAIR_MARKER_DEDUP_WINDOW_MS) return false;
    if ((event.attrs.__round ?? '') !== round || (event.attrs.__head ?? '') !== head) return false;
    // Only a copy of the marker that produced the CURRENT state is a
    // duplicate: after an intervening transition (READY -> REWORK -> READY)
    // an identical-looking marker is a new, legitimate round.
    if (event.toStatus && event.toStatus !== existing.state.status) return false;
    return stableMarkerAttrs(event.attrs) === attrs;
  });
}

function isLikelyValidationReport(text: string | undefined): boolean {
  const value = text?.trim() ?? '';
  if (!value) return false;
  return /\b(?:validation|test(?:s|ing)?|typecheck|lint|build|suite)\b/iu.test(value)
    && /\b(?:pass(?:ed)?|fail(?:ed)?|success(?:ful)?|result|output|skip(?:ped)?)\b/iu.test(value);
}

function readyHasValidationReport(store: ReturnType<typeof getTaskPairStore>, stored: StoredTaskPair, attrs: Record<string, string>): boolean {
  if (Object.entries(attrs).some(([key, value]) => /report|validation/iu.test(key) && value.trim().length > 0)) return true;
  const auditor = stored.state.auditor;
  const executor = stored.state.executor;
  if (!auditor || auditor === TASK_PAIR_NO_AUDITOR || !executor) return true;
  // READY advances the round, while the executor normally sends the report
  // immediately before READY. Accept either the newly opened round or its
  // predecessor; a later report in the current round is also valid.
  const acceptedRounds = new Set([String(stored.state.round), String(Math.max(0, stored.state.round - 1))]);
  return store.listEvents(stored.project, stored.state.taskId, 500).some((event) => (
    event.verb === 'SEND'
    && event.writer === executor
    && event.attrs.target === auditor
    && acceptedRounds.has(event.attrs.__round ?? '')
    && Object.entries(event.attrs).some(([key, value]) => key !== 'target' && key !== '__round' && value.trim().length > 0
      && /report|validation/iu.test(key))
  ));
}

function readyMarkerForPair(pair: TaskPairState): string {
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} -->`;
  const workspace = pair.workspace;
  if (workspace?.nonGit?.mode === 'cow') return `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} path=${workspace.path} -->`;
  if (workspace?.nonGit?.mode === 'in_place') return `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} path=${workspace.nonGit.projectRoot} files=<comma separated changed files> -->`;
  if (workspace?.kind === 'worktree') {
    return `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} worktree=${workspace.path} head=${workspace.lastHead ?? pair.material?.head ?? '<commit>'} base=${workspace.base ?? pair.material?.base ?? '<commit>'} -->`;
  }
  return `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} path=${workspace?.path ?? pair.material?.path ?? '<task-directory>'} -->`;
}

const WORKSPACE_REVISION_SOURCE_LABEL: Record<TaskPairWorkspaceRevisionSource, string> = {
  branch: 'its own branch',
  lastHead: 'the last observed head',
  materialHead: "the material relay's head",
  base: 'the recorded base',
  requestedBase: 'the requested baseCommit',
  dependencyBase: 'the unintegrated upstream dependency head',
  default: "the project's default branch",
  directory: 'a fresh task directory',
  clone: 'a copy-on-write clone of the project',
};

/**
 * A READY written after the worktree moved under a new executor may still name
 * the old path (the executor's own memory of it): store the current one, so the
 * pair never carries material that points at a dead path.
 */
function redirectMaterialToCurrentWorkspace(pair: TaskPairState): TaskPairState {
  const { material, workspace } = pair;
  if (!material || !workspace?.previousPaths?.length) return pair;
  const worktree = material.worktree ? redirectTaskPairWorkspacePath(workspace, material.worktree) : undefined;
  const path = material.path ? redirectTaskPairWorkspacePath(workspace, material.path) : undefined;
  if (worktree === material.worktree && path === material.path) return pair;
  return { ...pair, material: { ...material, ...(worktree ? { worktree } : {}), ...(path ? { path } : {}) } };
}

export async function ensureTaskPairWorkspaceAvailable(project: string, taskId: string): Promise<void> {
  const store = getTaskPairStore();
  const stored = store.getPair(project, taskId);
  if (!stored || !stored.state.executor) return;
  // Brain chose no workspace: there is nothing to provision, rebuild or repair.
  if (stored.state.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return;
  // A started pair with no workspace at all (its start skipped admission, or
  // provisioning failed then): give it one, once, instead of returning here and
  // leaving its executor to work wherever it happens to be.
  if (!stored.state.workspace) {
    await taskPairService.provisionMissingWorkspace(project, taskId);
    return;
  }
  // An executor change (REASSIGN, limit failover, restart-recovered queue start)
  // leaves the worktree under the previous executor: settle it before deciding
  // whether the path is missing.
  await taskPairService.settleWorkspaceOwner(project, taskId, { notify: true });
  const settled = store.getPair(project, taskId);
  if (!settled || !settled.state.workspace) return;
  const workspace = settled.state.workspace;
  const present = await stat(workspace.path).then(() => true).catch(() => false);
  if (present) return;
  const provision = await provisionTaskPairWorkspace(project, settled.state).catch(() => ({ ok: false as const, detail: 'workspace rebuild failed' }));
  if (!provision.ok) {
    if (!stored.state.workspaceRecoveryEscalatedAt) {
      const result = await sendTaskPairMessage(stored.state.brain, taskId, 'brain-workspace-unrecoverable', `Workspace for ${taskId} is missing and could not be rebuilt. Recovery sources exhausted; inspect the original branch/commit or provide a new workspace.`);
      if (result === 'sent' || result === 'queued' || result === 'skipped_pending') {
        const fresh = store.getPair(project, taskId);
        if (fresh && fresh.state.executor === settled.state.executor && fresh.state.workspace?.path === workspace.path) {
          store.savePair(project, { ...fresh.state, workspaceRecoveryEscalatedAt: Date.now(), updatedAt: Date.now() }, { expectedRevision: fresh.revision });
        }
      }
    }
    return;
  }
  const now = Date.now();
  const rebuilt = {
    kind: provision.kind, path: provision.path, ...(provision.base ? { base: provision.base } : {}), ...(provision.branch ? { branch: provision.branch } : {}),
    ...(provision.nonGit ? { nonGit: provision.nonGit } : {}), ...(provision.workingDir ? { workingDir: provision.workingDir } : {}),
    createdAt: now, status: 'active' as const,
  };
  const fresh = store.getPair(project, taskId);
  if (!fresh || fresh.state.executor !== settled.state.executor || fresh.state.workspace?.path !== workspace.path
    || isTerminalTaskPairStatus(fresh.state.status)) return;
  const next = { ...fresh.state, workspace: rebuilt, workspaceRecoveryEscalatedAt: undefined, updatedAt: now };
  store.savePair(project, next, { expectedRevision: fresh.revision });
  const notice = `Workspace for ${taskId} was rebuilt from ${WORKSPACE_REVISION_SOURCE_LABEL[provision.source]}: ${provision.path}`;
  if (next.executor) await sendTaskPairMessage(next.executor, taskId, 'workspace-rebuilt', notice);
  if (next.auditor && next.auditor !== TASK_PAIR_NO_AUDITOR) await sendTaskPairMessage(next.auditor, taskId, 'workspace-rebuilt', notice);
}

export function refreshTaskPairWorkspaceHead(
  project: string,
  taskId: string,
  options?: { allowTerminal?: boolean },
): Promise<void> {
  const allowTerminal = options?.allowTerminal === true;
  if (!allowTerminal && isTaskPairWorkspaceCleanupActive(project, taskId)) {
    return Promise.resolve();
  }
  const initialStored = getTaskPairStore().getPair(project, taskId);
  if (!allowTerminal && initialStored && isTerminalTaskPairStatus(initialStored.state.status)) {
    return Promise.resolve();
  }
  return trackTaskPairWorktreeProbe(project, taskId, (async () => {
    try {
      const store = getTaskPairStore();
      const stored = store.getPair(project, taskId);
      const workspace = stored?.state.workspace;
      if (!stored || !workspace || workspace.kind !== 'worktree' || workspace.status === 'removed') return;
      if (!allowTerminal && (isTerminalTaskPairStatus(stored.state.status) || isTaskPairWorkspaceCleanupActive(project, taskId))) return;
      const material = await resolveTaskPairMaterial(stored.state);
      if (!material.head) return;
      const now = Date.now();
      if (workspace.lastHead === material.head && workspace.lastHeadAt) return;
      const previousHead = workspace.lastHead;
      // Re-read: resolveTaskPairMaterial was an async gap, and something else
      // (endWorkspace ending the pair, a self-heal rebuild) may have mutated the
      // workspace while it ran. Merge lastHead onto FRESH state, never onto the
      // snapshot captured before the gap -- writing that back would silently
      // clobber whatever changed (e.g. reopen an 'ended' workspace to 'active').
      const latest = store.getPair(project, taskId);
      const latestWorkspace = latest?.state.workspace;
      if (!latest || !latestWorkspace || latestWorkspace.status === 'removed' || latestWorkspace.path !== workspace.path
        || latest.state.executor !== stored.state.executor) return;
      const terminal = isTerminalTaskPairStatus(latest.state.status);
      if (!allowTerminal && terminal) return;
      const nextWorkspace = {
        ...latestWorkspace,
        lastHead: material.head,
        lastHeadAt: now,
      };
      store.savePair(
        project,
        {
          ...latest.state,
          workspace: nextWorkspace,
          // Never advance updatedAt on a terminal pair; endWorkspace checks
          // pair.updatedAt === now to guard retention and output= copy.
          updatedAt: terminal ? latest.state.updatedAt : Math.max(latest.state.updatedAt, now),
        },
        {
          expectedRevision: latest.revision,
          ...(terminal ? {} : { liveness: { ...latest.liveness, lastMaterialAt: now } }),
        },
      );
      // Head persistence and marker/audit handoff must never wait for the
      // warning-only rewrite probe. Capture the old head and material, then do
      // the bounded git inspection asynchronously after the durable write.
      if (!terminal && previousHead && previousHead !== material.head) {
        queueWorkspaceRewriteCheck(project, latest.state, taskId, material, previousHead);
      }
    } catch (error) {
      // Best-effort cache refresh: the async gap above can outlive the pair's
      // store (test teardown, daemon shutdown). Losing lastHead is harmless --
      // it is re-derived on the next marker -- but an unhandled rejection here
      // is not.
      logger.warn({ err: error, taskId }, 'task-pair: workspace head refresh failed');
    }
  })());
}

/** Detect a rewritten head after persistence; advisory work is fail-open and never blocks READY. */
function queueWorkspaceRewriteCheck(
  project: string,
  pair: TaskPairState,
  taskId: string,
  material: Awaited<ReturnType<typeof resolveTaskPairMaterial>>,
  previousHead: string,
): void {
  if (isTerminalTaskPairStatus(pair.status)) return;
  void trackTaskPairWorktreeProbe(project, taskId, (async () => {
    if (!await isRewrittenHead(material.worktree!, previousHead, material.head!)) return;
    const store = getTaskPairStore();
    const latest = store.getPair(project, taskId);
    const workspace = latest?.state.workspace;
    if (!latest || !workspace || workspace.status === 'removed' || isTerminalTaskPairStatus(latest.state.status)
      || workspace.lastRebaseNoticeHead === material.head) return;
    store.savePair(project, {
      ...latest.state,
      workspace: {
        ...workspace,
        lastRebaseNoticeHead: material.head,
        lastRebasePreviousHead: previousHead,
      },
      updatedAt: Math.max(latest.state.updatedAt, Date.now()),
    }, { expectedRevision: latest.revision });
    queueRebaseWarning(project, latest.state, taskId, material, previousHead);
  })().catch((error) => logger.warn({ err: error, taskId }, 'task-pair: rewrite probe failed')));
}

/** Run the advisory after state delivery; never delay marker/audit handoff. */
function queueRebaseWarning(
  project: string,
  pair: TaskPairState,
  taskId: string,
  material: Awaited<ReturnType<typeof resolveTaskPairMaterial>>,
  previousHead: string,
): void {
  const store = getTaskPairStore();
  const readActivePair = (): TaskPairState | undefined => {
    const latest = store.getPair(project, taskId);
    if (!latest || isTerminalTaskPairStatus(latest.state.status)) return undefined;
    if (!latest.state.workspace || latest.state.workspace.status === 'removed') return undefined;
    if (material.worktree && latest.state.workspace.path !== material.worktree) return undefined;
    return latest.state;
  };
  if (!readActivePair()) return;
  void trackTaskPairWorktreeProbe(project, taskId, (async () => {
    const warning = formatPossibleSilentRevertWarning(await inspectPossibleSilentRevert({
      ...material,
      base: previousHead,
      ownershipBase: material.base,
      ownershipHead: previousHead,
    }));
    if (!warning) return;
    const beforeAuditor = readActivePair();
    if (!beforeAuditor) return;
    if (beforeAuditor.auditor && beforeAuditor.auditor !== TASK_PAIR_NO_AUDITOR) {
      await sendTaskPairMessage(beforeAuditor.auditor, taskId, 'rebase-revert-warning', warning);
    }
    const beforeBrain = readActivePair();
    if (!beforeBrain) return;
    await sendTaskPairMessage(beforeBrain.brain, taskId, 'rebase-revert-warning', warning);
  })().catch((error) => logger.warn({ err: error, taskId }, 'task-pair: rebase advisory failed')));
}

/** Audit requests are sent first; this only catches a rewrite observed between refreshes. */
function queueAuditRebaseWarning(project: string, pair: TaskPairState, material: Awaited<ReturnType<typeof resolveTaskPairMaterial>>): void {
  if (isTerminalTaskPairStatus(pair.status)) return;
  void trackTaskPairWorktreeProbe(project, pair.taskId, (async () => {
    const initial = getTaskPairStore().getPair(project, pair.taskId);
    const workspace = initial?.state.workspace;
    if (!initial || !workspace || workspace.kind !== 'worktree' || workspace.status === 'removed'
      || isTerminalTaskPairStatus(initial.state.status) || !material.head) return;
    if (workspace.lastRebaseNoticeHead === material.head) return;
    const previousHead = workspace.lastHead;
    if (!previousHead || previousHead === material.head || !(await isRewrittenHead(workspace.path, previousHead, material.head))) return;
    const latest = getTaskPairStore().getPair(project, pair.taskId);
    if (!latest?.state.workspace || latest.state.workspace.status === 'removed'
      || isTerminalTaskPairStatus(latest.state.status) || latest.state.workspace.lastRebaseNoticeHead === material.head) return;
    const now = Date.now();
    getTaskPairStore().savePair(project, {
      ...latest.state,
      workspace: {
        ...latest.state.workspace,
        lastHead: material.head,
        lastHeadAt: now,
        lastRebaseNoticeHead: material.head,
        lastRebasePreviousHead: previousHead,
      },
      updatedAt: Math.max(latest.state.updatedAt, now),
    }, { expectedRevision: latest.revision });
    queueRebaseWarning(project, latest.state, pair.taskId, material, previousHead);
  })().catch((error) => logger.warn({ err: error, taskId: pair.taskId }, 'task-pair: audit rebase advisory failed')));
}

let terminalStreamRecoveryStarted = false;

export function resetTaskPairTerminalStreamRecoveryForTests(): void {
  terminalStreamRecoveryStarted = false;
}

/**
 * Capture the caller's live turn machine authority (owner or restricted participant)
 * and persist it privately in task-pairs.sqlite. Participant turns always fail closed
 * and can never be upgraded to owner authority.
 */
export function captureTaskPairCallerAuthority(
  project: string,
  taskId: string,
  callerSessionName: string | null | undefined,
  options?: {
    caller?: Pick<McpRuntimeCaller, 'isParticipantTurn' | 'userId' | 'participantAuthority'>;
    stamped?: Record<string, unknown>;
  },
): void {
  if (!project || !taskId || taskId.startsWith('__')) return;
  const store = getTaskPairStore();
  if (options?.caller?.isParticipantTurn) {
    const rawUserId = options.caller.userId?.trim() || '';
    const participantAuthority = typeof options.caller.participantAuthority === 'string' && options.caller.participantAuthority.trim()
      ? options.caller.participantAuthority.trim()
      : null;
    const isAmbiguousNonHumanCaller = (!rawUserId || rawUserId === AMBIGUOUS_PARTICIPANT_ACTOR)
      && !participantAuthority
      && readSenderParticipantTurn(callerSessionName)?.hasHumanParticipant === false;
    store.recordPrivateAuthority(project, taskId, {
      kind: 'participant',
      actorUserId: isAmbiguousNonHumanCaller ? IMCODES_EXTERNAL_CLI_SENDER : (rawUserId || AMBIGUOUS_PARTICIPANT_ACTOR),
      authority: participantAuthority,
    });
    return;
  }
  const participantTurn = readSenderParticipantTurn(callerSessionName);
  if (participantTurn) {
    const isNonHumanTurn = participantTurn.hasHumanParticipant === false
      || participantTurn.pureExternalCli === true
      || participantTurn.actorUserId === IMCODES_EXTERNAL_CLI_SENDER;
    // Bare caller.isParticipantTurn=false never bypasses alone; CLI control or confirmed unshared host
    // must still hold an active lease with zero live real human collaborators.
    const isBypassable = isNonHumanTurn
      && isCliControlExternalTurnBypassable(participantTurn, listSessions(), readSenderParticipantTurn);
    if (!isBypassable) {
      store.recordPrivateAuthority(project, taskId, {
        kind: 'participant',
        actorUserId: isNonHumanTurn ? IMCODES_EXTERNAL_CLI_SENDER : participantTurn.actorUserId,
        authority: participantTurn.authority,
      });
      return;
    }
  }
  const stamped = options?.stamped;
  if (stamped) {
    const sharedActor = stamped.sharedActor && typeof stamped.sharedActor === 'object'
      ? stamped.sharedActor as { effectiveActorRole?: unknown; actorUserId?: unknown }
      : undefined;
    const sharedAuth = typeof stamped[SHARED_MACHINE_AUTHORITY_FIELD] === 'string' && String(stamped[SHARED_MACHINE_AUTHORITY_FIELD]).trim()
      ? String(stamped[SHARED_MACHINE_AUTHORITY_FIELD]).trim()
      : null;
    if (sharedActor?.effectiveActorRole === 'participant' || sharedAuth) {
      const actorUserId = typeof sharedActor?.actorUserId === 'string' && sharedActor.actorUserId.trim()
        ? sharedActor.actorUserId.trim()
        : AMBIGUOUS_PARTICIPANT_ACTOR;
      store.recordPrivateAuthority(project, taskId, {
        kind: 'participant',
        actorUserId,
        authority: sharedActor?.effectiveActorRole === 'participant' ? sharedAuth : null,
      });
      return;
    }
    const rawOwner = stamped[OWNER_MACHINE_AUTHORITY_FIELD];
    if (typeof rawOwner === 'string' && rawOwner.trim()) {
      store.recordPrivateAuthority(project, taskId, { kind: 'owner', authority: rawOwner.trim() });
      return;
    }
  }
  const ownerAuthority = readSenderOwnerMachineAuthority(callerSessionName);
  if (ownerAuthority) {
    store.recordPrivateAuthority(project, taskId, { kind: 'owner', authority: ownerAuthority });
  }
}

export class TaskPairService {
  static readonly TITLE_REQUEST_RETRY_MS = 5 * 60_000;
  #titleRequestFlushes = new Map<string, Promise<void>>();
  #unsubscribe?: () => void;
  #scheduler?: TaskPairScheduler;
  /** Bounded notices for unknown task ids, which have no pair state for persisted caps. */
  #policyNoticeKeys = new Set<string>();
  #recentBrainDispatch = new Map<string, { taskId: string; at: number }>();
  /**
   * Background work `applyMarker` starts and does not await (running intents,
   * briefing participants, ending a workspace) -- each can still be mid-flight,
   * awaiting its own I/O, after the call that started it has returned. Tracked
   * here so `waitForIdle` (called by `dispose`, and by tests before they close
   * the store) can drain it instead of leaving it to resolve against a store
   * that already closed, which would otherwise throw as an unhandled rejection
   * -- or, in a test, land on the next test's assertions.
   */
  #pending = new Set<Promise<unknown>>();

  /** Track a fire-and-forget background operation so it can be drained later. */
  #track<T>(promise: Promise<T>): void {
    this.#pending.add(promise);
    // Attaching a handler here -- regardless of whether anything ever drains
    // the set -- is what stops Node from treating a late rejection as
    // unhandled, even if it settles long after the caller moved on.
    promise.finally(() => this.#pending.delete(promise)).catch(() => { /* already logged at the call site */ });
  }

  /** Claim or renew a resource lock atomically with pair state sync. */
  claimResource(input: { project: string; taskId: string; owner: string; resource: string; mode: TaskPairResourceMode; ttlMs: number; now?: number }):
    | { ok: true; claim: TaskPairResourceClaim; pair: TaskPairState }
    | { ok: false; conflict?: TaskPairResourceClaim } {
    return getTaskPairStore().claimPairResource(input);
  }

  /** Release one resource claim (or all claims owned by the caller / pair) atomically. */
  releaseResource(input: { project: string; taskId: string; actor: string; resource?: string; now?: number }):
    | { ok: true; released: TaskPairResourceClaim[]; pair: TaskPairState }
    | { ok: false; reason: 'not_found' | 'forbidden' | 'validation_failed' } {
    return getTaskPairStore().releasePairResource(input);
  }

  /** Persist a request/final decision and notify the Brain (and both participants for a final decision), excluding the author. */
  recordDecision(input: Omit<TaskPairDecisionRecord, 'id' | 'at'> & { at?: number }): { record: TaskPairDecisionRecord; created: boolean; notified: string[] } {
    const store = getTaskPairStore();
    const pair = store.getPair(input.project, input.taskId);
    if (!pair) throw new Error('task pair not found');
    validateTaskPairDecisionDetails(input);
    const deliveryRound = input.deliveryRound ?? pair.state.deliveryRound ?? 1;
    if (input.selectedOptionId && !input.requestId) throw new Error('A selected option requires a question reference');
    if (input.requestId) {
      const parent = store.decisionById(input.project, input.taskId, input.requestId);
      if (!parent || parent.kind !== TASK_PAIR_DECISION_KIND.REQUEST || parent.round !== input.round || (parent.deliveryRound ?? 1) !== deliveryRound) throw new Error('Decision request does not match this task round');
      if (input.selectedOptionId && !parent.options?.some((option) => option.id === input.selectedOptionId)) throw new Error('Unknown decision option');
    }
    const result = store.recordDecision({ ...input, deliveryRound, at: input.at ?? Date.now() });
    if (!result.created) return { ...result, notified: [] };
    if (input.author && input.author !== 'human' && input.author !== 'daemon') {
      captureTaskPairCallerAuthority(input.project, input.taskId, input.author);
    }
    const fresh = store.getPair(input.project, input.taskId);
    if (fresh) {
      store.saveLiveness(input.project, input.taskId, {
        ...fresh.liveness,
        decisionLastAt: result.record.at,
        decisionReminderAt: undefined,
      });
    }
    const targets = input.kind === 'decision'
      ? [pair.state.brain, pair.state.executor, pair.state.auditor]
      : [pair.state.brain];
    const uniqueTargets = [...new Set(targets.filter((target): target is string => !!target && target !== TASK_PAIR_NO_AUDITOR && target !== input.author))];
    const questionLine = input.question
      ? (input.kind === TASK_PAIR_DECISION_KIND.FEEDBACK
        ? `\nOriginal participant blocker question (context only; verify against repo facts, not asserted by the human): ${input.question}`
        : `\nQuestion: ${input.question}`)
      : '';
    const message = `${input.kind === TASK_PAIR_DECISION_KIND.DECISION ? 'Final decision' : input.kind === TASK_PAIR_DECISION_KIND.FEEDBACK ? 'Human feedback' : 'Decision request'} recorded for ${input.taskId} (${pair.state.title ?? input.taskId}) round ${input.round}: ${input.conclusion}. ${input.summary}`
      + questionLine
      + (input.options?.length ? `\nOptions: ${input.options.map((option) => `${option.id}: ${option.label}`).join('; ')}` : '')
      + (input.recommendation ? `\nRecommendation: ${input.recommendation}` : '')
      + (input.requestId ? `\nRelated question: ${input.requestId}` : '')
      + (input.kind === TASK_PAIR_DECISION_KIND.FEEDBACK ? '\nThis is human feedback, not an audit verdict or automatic resume. Record your ruling and use the existing pair resume/next-round APIs as appropriate.' : '');
    for (const target of uniqueTargets) store.enqueueDecisionNotification({
      project: input.project, taskId: input.taskId, decisionId: result.record.id, target,
      reason: target === pair.state.brain ? TASK_PAIR_DECISION_BRAIN_NOTICE_REASON : `decision-${input.kind}`, text: message,
    });
    this.#track(this.retryDecisionNotifications());
    emitTaskPairDaemonEvent(pair.state, {
      eventId: `decision:${result.record.id}`,
      verb: input.kind === 'decision' ? 'DECISION' : 'DECISION_REQUEST',
      effect: 'decision_recorded', source: 'mcp', fromStatus: pair.state.status, toStatus: pair.state.status, unusual: false,
    });
    return { ...result, notified: uniqueTargets };
  }

  /** Deliver persisted decision notifications; failed/no-session rows remain for heartbeat retry. */
  #decisionFlush?: Promise<void>;
  #decisionFlushAgain = false;
  retryDecisionNotifications(now = Date.now()): Promise<void> {
    this.#decisionFlushAgain = true;
    if (this.#decisionFlush) return this.#decisionFlush;
    this.#decisionFlush = (async () => {
      do { this.#decisionFlushAgain = false; await this.#flushDecisionNotifications(now); }
      while (this.#decisionFlushAgain);
    })().finally(() => { this.#decisionFlush = undefined; });
    return this.#decisionFlush;
  }

  async #flushDecisionNotifications(now: number): Promise<void> {
    const store = getTaskPairStore();
    let pendingList: ReturnType<typeof store.listPendingDecisionNotifications> = [];
    try { pendingList = store.listPendingDecisionNotifications(100); } catch { return; }
    for (const pending of pendingList) {
      if (pending.reason === 'missing-explanation-request') {
        const stored = store.getPair(pending.project, pending.taskId);
        if (!stored || !isTaskPairMissingExplanation(stored)) {
          // The blocker is no longer missing an explanation (e.g. note provided, resolved, unblocked).
          // Retire this obsolete outbox row without delivering.
          try { store.markDecisionNotificationDelivered(pending.id, now); } catch { return; }
          continue;
        }
        const currentKey = taskPairMissingExplanationKey(stored);
        if (pending.decisionId !== currentKey) {
          // The pending notification belongs to a stale context/episode (e.g. earlier delivery round or different revision).
          // Retire this obsolete outbox row without delivering.
          try { store.markDecisionNotificationDelivered(pending.id, now); } catch { return; }
          continue;
        }
        const side = stored.state.flagSides?.blocked || stored.state.flagSides?.needs_input;
        const currentTarget = (side === 'auditor' ? stored.state.auditor : stored.state.executor) || stored.state.executor || stored.state.brain;
        if (currentTarget !== pending.target) {
          try { store.markDecisionNotificationDelivered(pending.id, now); } catch { return; }
          continue;
        }
      }
      try { store.markDecisionNotificationAttempt(pending.id, now); } catch { return; }
      let status: TaskPairDeliveryResult = 'failed';
      try { status = await sendTaskPairMessage(pending.target, pending.taskId, pending.reason, pending.text, pending.decisionId); } catch { /* retain the row for the next heartbeat */ }
      // skipped_pending can be only the process-local in-flight gate; the
      // original send may still fail, so keep this row pending for retry.
      if (status === 'sent' || status === 'queued') {
        try { store.markDecisionNotificationDelivered(pending.id, now); } catch { return; }
      }
    }
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Waits for every currently-tracked background operation, draining transitively (settling one can start another). */
  async waitForIdle(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }

  init(): void {
    if (this.#unsubscribe) return;
    // A daemon restarted mid-copy-back / mid-merge: roll back what was half done and run it again.
    this.#track(this.#resumeNonGitFinishes().catch((error: unknown) => logger.warn({ err: error }, 'task-pair: non-git finish resume failed')));
    // A provider may have emitted a terminal replacement just before this
    // daemon restarted. Re-scan only the recent, explicitly flagged terminal
    // stream snapshots; live chunks and ordinary history are never parsed.
    if (!terminalStreamRecoveryStarted) {
      terminalStreamRecoveryStarted = true;
      this.#track(this.#recoverTerminalStreamMarkers().catch((error: unknown) => logger.warn({ err: error }, 'task-pair: terminal stream recovery failed')));
    }
    this.#unsubscribe = timelineEmitter.on((event) => {
      // Activity is stamped synchronously so a heartbeat cannot race a just
      // emitted message/tool event. Marker parsing remains deferred off the
      // provider/watcher call stack.
      if (event.type === 'session.state') {
        noteTaskPairProviderError(event);
      } else if (event.type === 'user.message' || event.type === 'tool.call' || event.type === 'tool.result') {
        // A participant's git write in the main checkout is reported at once; a pre-tool hook (claude-code-sdk) refuses it earlier.
        // Own try/catch and first: neither this check nor the activity stamp may prevent the other.
        if (event.type === 'tool.call') {
          try { inspectToolCallForPairMainCheckoutWrite(event.sessionId, event.payload); } catch (error) { logger.warn({ err: error, session: event.sessionId }, 'task-pair: main-checkout write check failed'); }
        }
        this.recordActivity(event.sessionId, event.ts ?? Date.now(), {
          automation: (event.payload as Record<string, unknown>).automation === true,
        });
      } else if (event.type === 'assistant.text') {
        // Daemon-authored automation (including task-pair delivery and
        // recovery notices) is not participant progress. Counting it as
        // activity re-arms the both-idle fast poll and can create a new nudge
        // every threshold interval while both participants remain silent.
        this.recordActivity(event.sessionId, event.ts ?? Date.now(), {
          automation: (event.payload as Record<string, unknown>).automation === true,
        });
        setImmediate(() => {
          try {
            this.handleTimelineEvent(event);
          } catch (error) {
            logger.warn({ err: error, session: event.sessionId }, 'task-pair: marker ingestion failed');
          }
        });
      }
    });
  }

  async #recoverTerminalStreamMarkers(): Promise<void> {
    const cutoff = Date.now() - 15 * 60_000;
    const sessions = listSessions();
    for (const session of sessions) {
      const project = projectOfSession(session.name);
      if (!project || !isTaskPairsAvailable(project)) continue;
      let events: TimelineEvent[];
      try {
        events = await withProjectionBusyRetry(() => timelineStore.readCompletedTextTail(session.name, 50));
      } catch (err) {
        if (isProjectionBusyError(err)) {
          logger.warn({ err, session: session.name }, 'TaskPairService: skipped terminal marker recovery due to busy timeline projection');
          continue;
        }
        // Projection startup can lag daemon startup; the JSONL reader is a
        // bounded fallback only for non-busy projection unavailability.
        try {
          events = timelineStore.read(session.name, { limit: 50 });
        } catch (fallbackErr) {
          logger.warn({ err: fallbackErr, session: session.name }, 'TaskPairService: terminal marker JSONL fallback failed');
          continue;
        }
      }
      for (const event of events) {
        // Only replay a snapshot produced by an earlier daemon epoch. This
        // keeps a service re-init in the same process from re-ingesting a
        // currently live terminal event while still recovering a pre-restart
        // cancellation.
        if (event.type !== 'assistant.text' || event.ts < cutoff || event.epoch === timelineEmitter.epoch) continue;
        const payload = event.payload as Record<string, unknown>;
        if (payload[TASK_PAIR_TERMINAL_FLUSH_FIELD] !== true) continue;
        this.handleTimelineEvent(event);
      }
    }
  }

  /** Unsubscribes first (no new background work starts), then drains whatever was already in flight. */
  async dispose(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    await this.waitForIdle();
    // Activity stamps deferred in memory reach the database before exit.
    flushTaskPairStoreLiveness();
  }

  setScheduler(scheduler: TaskPairScheduler | undefined): void {
    this.#scheduler = scheduler;
  }

  /** Returns and consumes a marker DISPATCH seen immediately before send_message. */
  recentBrainDispatch(project: string, brain: string, target: string): string | undefined {
    const key = `${project}\u0000${brain}\u0000${target}`;
    const focus = this.#recentBrainDispatch.get(key);
    if (!focus || Date.now() - focus.at > 10_000) return undefined;
    this.#recentBrainDispatch.delete(key);
    return focus.taskId;
  }

  /**
   * (a) An existing OPEN pair the message text names, when the sender is
   * that pair's Brain or a participant of it. An explicit reference like
   * this is unambiguous regardless of whether the send also carries real
   * task metadata of its own, so callers check it unconditionally.
   */
  resolveMentionedOpenPair(project: string, sender: string, text: string): string | undefined {
    for (const stored of getTaskPairStore().listActivePairs(project)) {
      const state = stored.state;
      if (!TASK_PAIR_OPEN_STATUSES.includes(state.status)) continue;
      if (sender !== state.brain && sender !== state.executor && sender !== state.auditor) continue;
      if (mentionsTaskId(text, state.taskId)) return state.taskId;
    }
    return undefined;
  }

  /**
   * (b) The one open pair of this Brain whose executor or auditor slot the
   * target already holds -- a message to a session already working on a
   * pair continues that pair rather than starting a new task. More than one
   * match is ambiguous (which one continues?) and returns undefined.
   *
   * Only for a send with no real task metadata of its own (a plain
   * send_message, or one carrying no objective): an EXPLICIT new objective
   * is "clearly new work" (see bullet 2) even for a target already busy with
   * something else, and must still open its own pair -- callers must not
   * call this when the send itself names an objective.
   */
  resolveSingleParticipantOpenPair(sender: string, target: string): string | undefined {
    // This lookup is the continuation path for a plain Brain send.  It must
    // cover every durable non-terminal state, not only states that consume a
    // concurrency slot: queued, passed, and awaiting-brain-decision pairs
    // still own their executor/auditor until an explicit terminal decision.
    const matches = getTaskPairStore().pairsForSession(target).filter((stored) => {
      const state = stored.state;
      return state.brain === sender && TASK_PAIR_PARTICIPANT_STATUSES.includes(state.status)
        && (state.executor === target || state.auditor === target);
    });
    return matches.length === 1 ? matches[0]!.state.taskId : undefined;
  }

  handleTimelineEvent(event: TimelineEvent): void {
    if (event.type !== 'assistant.text') return;
    const payload = event.payload as Record<string, unknown>;
    const terminalFlush = payload[TASK_PAIR_TERMINAL_FLUSH_FIELD] === true;
    if (payload.streaming === true || ((payload.automation === true || payload.memoryExcluded === true) && !terminalFlush)) return;
    const text = typeof payload.text === 'string' ? payload.text : '';
    const writer = event.sessionId;
    const project = projectOfSession(writer);
    if (!project || !isTaskPairsAvailable(project)) return;
    const now = event.ts ?? Date.now();
    clearTaskPairProviderError(writer);
    this.recordProgress(writer, now, text);
    this.backfillTitlesOnce(project);
    if (!mayContainTaskPairMarker(text)) return;
    // Marker parsing remains a compatibility lifecycle path; new Brain work
    // is fail-closed at the pair-aware send_message/MCP entry points.
    this.ingestText(project, writer, text, event.eventId, now);
  }

  ingestText(project: string, writer: string, text: string, turnId: string, now = Date.now(), requireStructuredPairCreate = false): TaskPairTransition[] {
    const { markers } = scanTaskPairMarkers(text);
    const results: TaskPairTransition[] = [];
    for (const marker of markers) {
      // Brain's NEEDS_DECISION pauses the Brain heartbeat in the scheduler; it is not a pair transition.
      if (marker.verb.toUpperCase() === TASK_PAIR_NEEDS_DECISION_VERB) continue;
      results.push(this.applyMarker({
        project, writer, marker, source: 'marker', eventId: `${turnId}:${marker.markerIndex}`, now, turnText: text,
        ...(requireStructuredPairCreate ? { requireStructuredPairCreate: true } : {}),
      }));
    }
    return results;
  }

  /** Resolve `-` to the writer's single non-terminal pair in the project. */
  resolveTaskId(project: string, writer: string, taskId: string, verb?: string): string | undefined {
    if (taskId !== TASK_PAIR_INFER_TASK_ID) return taskId;
    if (verb === 'QUEUE') return taskId;
    const own = getTaskPairStore().listActivePairs(project).filter((pair) => (
      pair.state.executor === writer || pair.state.auditor === writer
    ));
    return own.length === 1 ? own[0]!.state.taskId : undefined;
  }

  applyMarker(input: ApplyMarkerInput): TaskPairTransition & { settled?: Promise<void> } {
    for (let attempt = 0; ; attempt += 1) {
      try { return this.#applyMarkerOnce(input); }
      catch (error) {
        if (!(error instanceof TaskPairWriteConflictError) || attempt >= 2 || getTaskPairStore().hasEvent(input.eventId)) throw error;
      }
    }
  }

  #applyMarkerOnce(input: ApplyMarkerInput): TaskPairTransition & { settled?: Promise<void> } {
    // Persist the configured thinking level on the pair at the point a role
    // is named.  This is the durable fallback for queue/replay paths where a
    // later session-list refresh may no longer contain the participant.
    // Explicit marker attributes win; live session config is authoritative
    // when the marker omitted the optional field.
    const executor = input.marker.attrs.executor;
    const auditor = input.marker.attrs.auditor;
    const executorThinking = executor && executor !== TASK_PAIR_NO_AUDITOR ? getSession(executor)?.effort?.trim() : undefined;
    const auditorThinking = auditor && auditor !== TASK_PAIR_NO_AUDITOR ? getSession(auditor)?.effort?.trim() : undefined;
    if ((executorThinking && !input.marker.attrs.executorthinking) || (auditorThinking && !input.marker.attrs.auditorthinking)) {
      input = {
        ...input,
        marker: {
          ...input.marker,
          attrs: {
            ...input.marker.attrs,
            ...(executorThinking && !input.marker.attrs.executorthinking ? { executorthinking: executorThinking } : {}),
            ...(auditorThinking && !input.marker.attrs.auditorthinking ? { auditorthinking: auditorThinking } : {}),
          },
        },
      };
    }
    const store = getTaskPairStore();
    const now = input.now ?? Date.now();
    if (store.hasEvent(input.eventId)) return { effect: 'replayed', unusual: false, intents: [] };
    const taskId = this.resolveTaskId(input.project, input.writer, input.marker.taskId, input.marker.knownVerb);
    const existing = taskId && taskId !== TASK_PAIR_INFER_TASK_ID ? store.getPair(input.project, taskId) : undefined;
    if (input.marker.knownVerb === 'CLAIM' && existing) {
      const hasResourceAttr = Object.prototype.hasOwnProperty.call(input.marker.attrs, 'resource');
      const resource = hasResourceAttr ? input.marker.attrs.resource!.trim() : '';
      const actionAttr = input.marker.attrs.action?.trim().toLowerCase();
      if (hasResourceAttr && !resource) {
        const effect = actionAttr === TASK_PAIR_RESOURCE_CLAIM_ACTIONS[1] ? 'validation_failed' : TASK_PAIR_RESOURCE_CLAIM_EFFECTS.CONFLICT;
        store.recordEvent({ id: input.eventId, project: input.project, taskId: existing.state.taskId, writer: input.writer, role: taskPairRoleOf(existing.state, input.writer), verb: 'CLAIM', attrs: input.marker.attrs, effect, unusual: true, source: input.source, fromStatus: existing.state.status, toStatus: existing.state.status, at: now });
        const transition = { pair: existing.state, fromStatus: existing.state.status, toStatus: existing.state.status, effect, unusual: true, intents: [] } as TaskPairTransition;
        this.#emitEvent(input, existing.state.taskId, taskPairRoleOf(existing.state, input.writer), transition, transition.pair);
        return transition;
      }
      if (actionAttr === TASK_PAIR_RESOURCE_CLAIM_ACTIONS[1]) {
        const rel = this.releaseResource({
          project: input.project,
          taskId: existing.state.taskId,
          actor: input.writer,
          ...(hasResourceAttr ? { resource } : {}),
          now,
        });
        const effect = rel.ok ? TASK_PAIR_RESOURCE_CLAIM_EFFECTS.RELEASED : rel.reason;
        store.recordEvent({ id: input.eventId, project: input.project, taskId: existing.state.taskId, writer: input.writer, role: taskPairRoleOf(existing.state, input.writer), verb: 'CLAIM', attrs: input.marker.attrs, effect, unusual: !rel.ok, source: input.source, fromStatus: existing.state.status, toStatus: existing.state.status, at: now });
        const transition = { pair: rel.ok ? rel.pair : existing.state, fromStatus: existing.state.status, toStatus: existing.state.status, effect, unusual: !rel.ok, intents: [] } as TaskPairTransition;
        this.#emitEvent(input, existing.state.taskId, taskPairRoleOf(existing.state, input.writer), transition, transition.pair);
        return transition;
      }
      const validAction = !actionAttr || actionAttr === TASK_PAIR_RESOURCE_CLAIM_ACTIONS[0];
      const rawMode = input.marker.attrs.mode;
      const mode = (TASK_PAIR_RESOURCE_MODES as readonly string[]).includes(rawMode ?? '') ? rawMode as TaskPairResourceMode : undefined;
      const raw = input.marker.attrs.ttl !== undefined ? Number(input.marker.attrs.ttl) : TASK_PAIR_RESOURCE_DEFAULT_TTL_MS;
      const ttlMs = Number.isFinite(raw) ? Math.max(TASK_PAIR_RESOURCE_MIN_TTL_MS, Math.min(TASK_PAIR_RESOURCE_MAX_TTL_MS, raw < 1000 ? raw * 1000 : raw)) : TASK_PAIR_RESOURCE_DEFAULT_TTL_MS;
      const claimed = validAction && resource && mode ? this.claimResource({ project: input.project, taskId: existing.state.taskId, owner: input.writer, resource, mode, ttlMs, now }) : { ok: false as const };
      const effect = claimed.ok ? TASK_PAIR_RESOURCE_CLAIM_EFFECTS.CLAIMED : TASK_PAIR_RESOURCE_CLAIM_EFFECTS.CONFLICT;
      const resourceConflict = !claimed.ok && 'conflict' in claimed ? claimed.conflict : undefined;
      store.recordEvent({ id: input.eventId, project: input.project, taskId: existing.state.taskId, writer: input.writer, role: taskPairRoleOf(existing.state, input.writer), verb: 'CLAIM', attrs: input.marker.attrs, effect, unusual: !claimed.ok, source: input.source, fromStatus: existing.state.status, toStatus: existing.state.status, at: now });
      const transition = { pair: claimed.ok ? claimed.pair : existing.state, fromStatus: existing.state.status, toStatus: existing.state.status, effect, unusual: !claimed.ok, intents: [], ...(resourceConflict ? { resourceConflict } : {}) } as TaskPairTransition;
      this.#emitEvent(input, existing.state.taskId, taskPairRoleOf(existing.state, input.writer), transition, transition.pair); return transition;
    }
    // A marker can be observed twice (the assistant reply and a relay copy).
    // Treat an identical participant verdict/material marker in the same round
    // as one occurrence, while allowing a later round or a different head to
    // advance normally.
    if (isDuplicateVerdictMarker(store, existing, input, now)) {
      return { effect: 'replayed', unusual: false, intents: [] };
    }
    // Read on both pair creation (newPair()) and a config-derived pair's next
    // round (READY_FOR_AUDIT starting a new round, applyTaskPairMarker), so
    // an open pair picks up a Brain config change without a restart.
    const projectBlocking = taskId
      ? resolveSupervisionAuditBlockingSeverities(
          resolveProjectAuthoritativeSupervisionSnapshot(input.project, listSessions()),
        )
      : undefined;
    const namedSessions = [input.marker.attrs.executor, input.marker.attrs.auditor]
      .filter((session): session is string => !!session && session !== TASK_PAIR_NO_AUDITOR);
    if (
      input.marker.knownVerb === 'DISPATCH'
      || input.marker.knownVerb === 'QUEUE'
      || input.marker.knownVerb === 'REASSIGN'
    ) {
      const slotEntries: Array<['executor' | 'auditor', string | undefined]> = [
        ['executor', input.marker.attrs.executor],
        ['auditor', input.marker.attrs.auditor],
      ];
      const existingOpen = existing && !isTerminalTaskPairStatus(existing.state.status)
        ? existing.state
        : undefined;
      const discardingTarget = slotEntries.find(([slotName, session]) => {
        if (!session || session === TASK_PAIR_NO_AUDITOR) return false;
        if (!isSessionBeingDiscarded(session)) return false;
        return existingOpen?.[slotName] !== session;
      })?.[1];
      if (discardingTarget) {
        const rejected: TaskPairTransition = {
          effect: 'recorded',
          unusual: true,
          intents: [{
            kind: 'policy_notice',
            to: input.writer,
            taskId: taskId ?? input.marker.taskId,
            text: `cannot assign '${discardingTarget}': sub-session is currently being discarded after timeout/cancel; choose another sub-session`,
          }],
        };
        this.#emitEvent(input, taskId ?? input.marker.taskId, taskPairRoleOf(existing?.state, input.writer), rejected, existing?.state);
        this.#track(this.#executeIntents(input.project, existing?.state, rejected.intents));
        return rejected;
      }
      const pinnedTarget = slotEntries.find(([slotName, session]) => {
        if (!session || session === TASK_PAIR_NO_AUDITOR) return false;
        const record = getSession(session);
        if (!record || !isSubSessionPinned(record)) return false;
        // Continuing an already-bound role on the same open (e.g. queued) pair is allowed;
        // new bindings or cross-role swaps onto a pinned sub-session remain blocked.
        return existingOpen?.[slotName] !== session;
      })?.[1];
      if (pinnedTarget) {
        const rejected: TaskPairTransition = {
          effect: 'recorded',
          unusual: true,
          intents: [{
            kind: 'policy_notice',
            to: input.writer,
            taskId: taskId ?? input.marker.taskId,
            text: `cannot assign '${pinnedTarget}': sub-session is pinned and excluded from task pairs; unpin via session_pin(target="${pinnedTarget}", pinned=false) or choose another sub-session`,
          }],
        };
        this.#emitEvent(input, taskId ?? input.marker.taskId, taskPairRoleOf(existing?.state, input.writer), rejected, existing?.state);
        this.#track(this.#executeIntents(input.project, existing?.state, rejected.intents));
        return rejected;
      }
    }
    const busySessions = new Set(namedSessions.filter((session) => store.isParticipantOfOpenPair(session, taskId)));
    const transition = taskId
      ? applyTaskPairMarker(existing?.state, { ...input.marker, taskId }, {
          writer: input.writer,
          fallbackBrain: projectBrainSession(input.project),
          projectBlocking,
          now,
          source: input.source,
          turnText: input.turnText,
          ...(input.structuredAuditDetails ? { structuredAuditDetails: input.structuredAuditDetails } : {}),
          ...(input.requireStructuredPairCreate ? { requireStructuredPairCreate: true } : {}),
          ...(busySessions.size > 0 ? { busySessions } : {}),
        })
      : { effect: 'unresolved', unusual: true, intents: [] as TaskPairIntent[] } satisfies TaskPairTransition;
    const role = taskPairRoleOf(existing?.state ?? transition.pair, input.writer);
    // An executor that writes STARTED again while its pair is already working
    // changes nothing: no event row, no pair rewrite, no console push, no git
    // head refresh. It still counts as the executor's progress, so it is
    // stamped like any other activity (throttled, in memory first).
    if (existing && this.#isIdempotentStarted(input, existing, transition, role)) {
      store.saveLivenessActivityStamp(input.project, existing.state.taskId, this.#livenessAfterMarker(existing.liveness, transition, role, now));
      this.settleResumedPairIfActive(input.project, existing.state.taskId, { actor: input.writer, now });
      return { effect: TASK_PAIR_IDEMPOTENT_STARTED_EFFECT, fromStatus: 'working', toStatus: 'working', unusual: false, intents: [] };
    }
    // The same READY_FOR_AUDIT again while its round is open changes nothing:
    // no event row, no pair rewrite, no relay to the auditor. It is still the
    // executor's activity, so it is stamped like any other.
    if (existing && transition.effect === TASK_PAIR_DUPLICATE_READY_EFFECT) {
      store.saveLivenessActivityStamp(input.project, existing.state.taskId, this.#livenessAfterMarker(existing.liveness, transition, role, now));
      return { effect: TASK_PAIR_DUPLICATE_READY_EFFECT, fromStatus: existing.state.status, toStatus: existing.state.status, unusual: false, intents: [] };
    }
    const eventPair = transition.pair ?? existing?.state;
    const eventHead = input.marker.attrs.head ?? existing?.state.material?.head ?? eventPair?.material?.head ?? '';
    const eventRound = input.marker.knownVerb === 'READY_FOR_AUDIT'
      ? String(eventPair?.round ?? existing?.state.round ?? '')
      : String(existing?.state.round ?? eventPair?.round ?? '');
    const sanitizedMarkerAttrs: Record<string, string> = {};
    for (const [attrKey, attrValue] of Object.entries(input.marker.attrs)) {
      if (!isReservedTrustedDelegationAttrKey(attrKey)) sanitizedMarkerAttrs[attrKey] = attrValue;
    }
    const baseEventAttrs = (input.marker.knownVerb === 'PASS' || input.marker.knownVerb === 'REWORK' || input.marker.knownVerb === 'READY_FOR_AUDIT')
      ? { ...sanitizedMarkerAttrs, __round: eventRound, __head: eventHead }
      : sanitizedMarkerAttrs;
    const eventAttrs = input.trustedEventAttrs
      ? { ...baseEventAttrs, ...input.trustedEventAttrs }
      : baseEventAttrs;
    // Never let a rejected omitted-key structured MCP attempt consume the
    // canonical default idempotency key of a future valid transition.
    const storedEventId = input.isolateRejectedEventId && transition.unusual && transition.effect === 'recorded'
      ? `${input.eventId}:rejected:${now}:${randomUUID()}`
      : input.eventId;
    const event: Parameters<typeof store.recordEvent>[0] = {
      id: storedEventId,
      project: input.project,
      taskId: taskId ?? input.marker.taskId,
      writer: input.writer,
      role,
      verb: input.marker.knownVerb ?? input.marker.verb,
      attrs: eventAttrs,
      effect: transition.effect,
      unusual: transition.unusual,
      ...(transition.resourceConflict ? { resourceConflict: transition.resourceConflict } : {}),
      source: input.source,
      ...(transition.fromStatus ? { fromStatus: transition.fromStatus } : {}),
      ...(transition.toStatus ? { toStatus: transition.toStatus } : {}),
      at: now,
    };
    if (!transition.pair && !store.recordEvent(event)) return { effect: 'replayed', unusual: false, intents: [] };
    let stored: StoredTaskPair | undefined = existing;
    const autoReleaseTerminal = Boolean(
      transition.pair && transition.toStatus && isTerminalTaskPairStatus(transition.toStatus)
      && (!transition.fromStatus || !isTerminalTaskPairStatus(transition.fromStatus)),
    );
    const autoReleasePassed = Boolean(
      transition.pair && transition.toStatus === 'passed' && transition.fromStatus !== 'passed',
    );
    let releasedOnCommit: TaskPairResourceClaim[] = [];
    if (transition.pair) {
      if (!existing && input.initialScheduling) transition.pair.scheduling = input.initialScheduling;
      if (!existing && input.requestedBaseCommit) transition.pair.requestedBaseCommit = input.requestedBaseCommit;
      if (transition.verdict && transition.pair.lastVerdict) {
        const fullNoticeText = input.turnText ? stripTaskPairMarkersForDisplay(input.turnText).trim() : '';
        const noticeText = fullNoticeText.slice(0, 4000);
        const auditDetails = noticeText ? parseTaskPairAuditDetails(noticeText) : undefined;
        if (noticeText && !transition.pair.lastVerdict.noticeText) transition.pair.lastVerdict.noticeText = noticeText;
        if (fullNoticeText && !transition.pair.lastVerdict.fullNoticeText) transition.pair.lastVerdict.fullNoticeText = fullNoticeText;
        if (auditDetails && !transition.pair.lastVerdict.auditDetails) transition.pair.lastVerdict.auditDetails = auditDetails;
        if (input.structuredAuditDetails && !transition.pair.lastVerdict.structuredDetails) {
          transition.pair.lastVerdict.structuredDetails = input.structuredAuditDetails;
        }
        if (auditDetails?.reason && !transition.pair.lastVerdict.reason) transition.pair.lastVerdict.reason = auditDetails.reason;
        if (input.structuredAuditDetails?.reason && !transition.pair.lastVerdict.reason) {
          transition.pair.lastVerdict.reason = input.structuredAuditDetails.reason;
        }
      }
      // Any marker that reopens a terminal pair (STARTED/WORKING/QUEUE,
      // READY_FOR_AUDIT, or a new verdict) must also reopen its retained
      // workspace. These paths do not pass through ensureWorkspace, so clear
      // the old retention timestamp here before the next terminal transition.
      const reopensWorkspace = existing?.state.workspace
        && existing.state.workspace.status !== 'removed'
        && isTerminalTaskPairStatus(existing.state.status)
        && transition.toStatus !== undefined
        && !isTerminalTaskPairStatus(transition.toStatus);
      const workspace = transition.pair.workspace;
      const applyPreparedWorkspace = Boolean(
        input.preparedWorkspace && (!workspace || workspace.status === 'removed' || queuedWorktreeNeedsBaseReverify(transition.pair.status === 'working' && existing ? existing.state : transition.pair)),
      );
      const withPrepared = applyPreparedWorkspace
        ? { ...transition.pair, workspace: input.preparedWorkspace! }
        : transition.pair;
      const pairToSave = reopensWorkspace && workspace
        ? {
            ...withPrepared,
            workspace: { ...workspace, status: 'active' as const, endedAt: undefined, keptReason: undefined, strippedAt: undefined, stripVersion: undefined },
          }
        : withPrepared;
      stored = store.savePair(input.project, redirectMaterialToCurrentWorkspace(pairToSave), {
        expectedRevision: existing?.revision,
        event,
        liveness: this.#livenessAfterMarker(existing?.liveness, transition, role, now),
        ...(applyPreparedWorkspace && input.preparedDependencyUpdate
          ? { resolvedDependencyUpdate: { ...input.preparedDependencyUpdate, at: now } }
          : {}),
        ...((autoReleaseTerminal || autoReleasePassed)
          ? {
              releaseResourceClaimsAt: now,
              onResourceClaimsReleased: (released) => { releasedOnCommit = released; },
            }
          : {}),
      });
      transition.pair = stored.state;
      if (input.writer !== 'daemon' && input.source !== 'queue') {
        captureTaskPairCallerAuthority(input.project, stored.state.taskId, input.writer);
      }
      if (busySessions.size > 0) stored = this.#noteParticipantConflicts(input.project, stored, busySessions);
      if (!isTerminalTaskPairStatus(stored.state.status)) {
        this.#track(refreshTaskPairWorkspaceHead(input.project, stored.state.taskId));
      }
    }
    // A head handed to audit or PASSed on a base far behind the integration branch: warn once (background, never a gate).
    if (stored && transition.pair && !isTerminalTaskPairStatus(stored.state.status)) {
      const staleStage = input.marker.knownVerb === 'READY_FOR_AUDIT' && transition.toStatus === 'in_audit' ? 'ready'
        : input.marker.knownVerb === 'PASS' && transition.toStatus === 'passed' ? 'pass' : undefined;
      if (staleStage) {
        this.#track(trackTaskPairWorktreeProbe(
          input.project,
          stored.state.taskId,
          checkStaleBaseNotice(input.project, stored.state.taskId, staleStage),
        ));
      }
    }
    if (stored && transition.pair && this.#shouldAutoTickChecklist(input.marker.knownVerb, transition, stored.state)) {
      stored = this.#autoTickChecklist(input.project, stored, input.eventId, now, input.marker.knownVerb!);
      transition.pair = stored.state;
    }
    // READY is intentionally accepted even when the executor forgot to send
    // the exact-revision validation report.  Nudge once per round immediately
    // so the auditor does not sit in a material-backed round with no evidence.
    if (stored && input.marker.knownVerb === 'READY_FOR_AUDIT'
      && transition.toStatus === 'in_audit'
      && input.writer === stored.state.executor
      && !readyHasValidationReport(store, stored, input.marker.attrs)) {
      const key = `validation-report:${stored.state.round}`;
      if (!stored.liveness.notified.includes(key)) {
        store.saveLiveness(input.project, stored.state.taskId, {
          ...stored.liveness,
          notified: [...stored.liveness.notified, key],
        });
        this.#track(sendTaskPairMessage(
          input.writer,
          stored.state.taskId,
          'validation-report',
          `READY_FOR_AUDIT for ${stored.state.taskId} was accepted, but no validation report was sent to the auditor in round ${stored.state.round}. Please send your exact-head validation report to ${stored.state.auditor ?? 'the auditor'} now.`,
        ));
      }
    }
    if (stored && input.marker.attrs.title && stored.state.brain === input.writer
      && isUsableTaskPairTitle(input.marker.attrs.title, stored.state.taskId)) {
      this.#clearTitleRequest(stored.state.brain, stored.state.taskId);
    }
    if (stored && (input.marker.knownVerb === 'QUEUE' || input.marker.knownVerb === 'DISPATCH')
      && (transition.effect === 'created' || transition.effect === 'dispatched' || transition.effect === 'reopened')) {
      this.ensureTaskPairTitle(
        input.project,
        stored.state.taskId,
        stored.state.brief ?? (input.turnText ? stripTaskPairMarkersForDisplay(input.turnText) : undefined),
        input.writer,
        { emitEvent: false },
      );
    }
    if (stored && !transition.unusual && transition.effect !== 'ignored' && input.marker.knownVerb
      && (input.marker.knownVerb === 'STARTED' || input.marker.knownVerb === 'WORKING' || input.marker.knownVerb === 'CHECK'
        || input.marker.knownVerb === 'READY_FOR_AUDIT' || input.marker.knownVerb === 'PASS' || input.marker.knownVerb === 'REWORK'
        || input.marker.knownVerb === 'BLOCKED' || input.marker.knownVerb === 'NEEDS_INPUT' || input.marker.knownVerb === 'DONE')) {
      stored = this.settleResumedPairIfActive(input.project, stored.state.taskId, {
        actor: input.writer,
        preTransitionState: existing?.state,
        now,
      }) ?? stored;
      if (transition.pair) transition.pair = stored.state;
    }
    if (stored && transition.effect === TASK_PAIR_INTEGRATION_DISMISSED_EFFECT && stored.state.workspace) {
      const dismissedTaskId = stored.state.taskId;
      this.#track(runWithTaskPairWorkspaceCleanup(input.project, dismissedTaskId, async () => {
        await this.#stripClosedWorkspace(input.project, dismissedTaskId);
        const latest = store.getPair(input.project, dismissedTaskId);
        if (!latest?.state.workspace || !isTerminalTaskPairStatus(latest.state.status)) return;
        const releaseAt = Date.now();
        await this.#releaseEndedWorkspace(latest, releaseAt, taskPairWorkspaceRetentionMs(latest.state), false);
      }).catch((error: unknown) => logger.warn({ err: error, taskId: dismissedTaskId }, 'task-pair: dismiss cleanup failed')));
    }
    this.#emitEvent(input, taskId ?? input.marker.taskId, role, transition, stored?.state ?? existing?.state);
    const holdsAutoPickAuditor = input.suppressAutoPickAuditor
      && transition.intents.some((intent) => intent.kind === 'pick_auditor');
    // A named participant held by another pair is deliberately parked. Do
    // not recursively ask a queue runner to dispatch it immediately; the
    // holding pair's terminal slot change (or the next heartbeat) will retry.
    const busyQueued = busySessions.size > 0 && stored?.state.status === 'queued';
    const immediateIntents = transition.intents.filter((intent) => (
      !(holdsAutoPickAuditor && intent.kind === 'pick_auditor')
      && !(busyQueued && intent.kind === 'slot_changed')
      && !(input.source === 'mcp' && intent.kind === 'policy_notice' && intent.to === input.writer)
    ));
    const callSettle: Promise<unknown>[] = [];
    const intentsPromise = this.#executeIntents(input.project, stored?.state, immediateIntents);
    this.#track(intentsPromise);
    if (input.marker.knownVerb === 'REASSIGN') {
      callSettle.push(intentsPromise);
    }
    // A terminal transition always frees its named participant and must wake
    // queue admission immediately, even when the transition's slot_changed
    // intent was suppressed because this pair had observed a stale binding.
    const hasImmediateSlotWake = immediateIntents.some((intent) => intent.kind === 'slot_changed');
    if (stored && !hasImmediateSlotWake
      && transition.toStatus && isTerminalTaskPairStatus(transition.toStatus)
      && transition.fromStatus && !isTerminalTaskPairStatus(transition.fromStatus)) {
      if (this.#scheduler?.runQueue) this.#track(Promise.resolve(this.#scheduler.runQueue(input.project, stored.state.brain)));
    }
    if (holdsAutoPickAuditor && stored) this.#track(this.#gracePickAuditor(input.project, stored.state.taskId));
    // A pair Brain opens (DISPATCH marker, plain or task-tagged dispatch) tells
    // its participants what a pair is. The queue sends its own brief. A
    // REASSIGN that hands executor or auditor to someone new tells the newly
    // assigned role(s) too (without re-briefing unchanged roles, and delivering
    // the authoritative audit request when an in_audit pair swaps auditors).
    // A DISPATCH or REASSIGN that landed on `queued` has no active turn to
    // brief -- the queue runner briefs it once it actually starts.
    if (stored && !input.suppressAutomaticBrief && input.source !== 'queue' && transition.toStatus !== 'queued'
      && input.marker.knownVerb === 'DISPATCH' && (transition.effect === 'created' || transition.effect === 'dispatched')) {
      this.#track((async () => {
        await refreshPairIdentityForParticipants(stored.state);
        await this.briefParticipants(input.project, stored.state.taskId);
      })());
    }
    if (stored && (transition.effect === 'reassigned' || transition.effect === 'reassigned_auditor')) {
      const oldExecutor = existing?.state.executor;
      const newExecutor = stored.state.executor;
      const oldAuditor = existing?.state.auditor;
      const newAuditor = stored.state.auditor;
      const executorChanged = !!newExecutor && newExecutor !== oldExecutor;
      const auditorChanged = !!newAuditor && newAuditor !== TASK_PAIR_NO_AUDITOR && newAuditor !== oldAuditor;

      if (oldExecutor && oldExecutor !== newExecutor) {
        clearTaskPairFocus(oldExecutor, stored.state.taskId);
      }
      if (oldAuditor && oldAuditor !== newAuditor && oldAuditor !== TASK_PAIR_NO_AUDITOR) {
        clearTaskPairFocus(oldAuditor, stored.state.taskId);
      }
      if (transition.toStatus !== 'queued') {
        if (executorChanged) noteTaskPairFocus(newExecutor, stored.state.taskId);
        if (auditorChanged) noteTaskPairFocus(newAuditor, stored.state.taskId);
      }

      if (!input.suppressAutomaticBrief && input.source !== 'queue' && input.source !== 'heartbeat'
        && transition.toStatus !== 'queued') {
        const roles = new Set<TaskPairBriefDelivery['role']>();
        if (executorChanged) roles.add('executor');
        if (auditorChanged) roles.add('auditor');
        const deliverAuditRequest = auditorChanged && stored.state.status === 'in_audit';
        if (roles.size > 0 || deliverAuditRequest) {
          const handoff = (async () => {
            const targets = [
              ...(roles.has('executor') && stored.state.executor ? [stored.state.executor] : []),
              ...(roles.has('auditor') && stored.state.auditor && stored.state.auditor !== TASK_PAIR_NO_AUDITOR ? [stored.state.auditor] : []),
            ];
            if (targets.length > 0) {
              await refreshPairIdentityForParticipants(stored.state, { targets });
            }
            if (roles.size > 0) {
              await this.briefParticipantsWithReceipts(input.project, stored.state.taskId, roles);
            }
            if (deliverAuditRequest) {
              const latest = store.getPair(input.project, stored.state.taskId)?.state ?? stored.state;
              if (latest.status === 'in_audit' && latest.auditor === newAuditor) {
                await this.#deliverAuditRequest(input.project, latest, newAuditor);
              }
            }
          })();
          this.#track(handoff);
          if (input.marker.knownVerb === 'REASSIGN') callSettle.push(handoff);
        }
      }

      if (oldExecutor && newExecutor && oldExecutor !== newExecutor) {
        const replacedExec = sendTaskPairMessage(
          oldExecutor,
          stored.state.taskId,
          'task-pair-reassigned',
          `You have been replaced as executor of task ${stored.state.taskId} by ${newExecutor}. Please stop working on this task and do not call pair tools for it.`,
        );
        this.#track(replacedExec);
        if (input.marker.knownVerb === 'REASSIGN') callSettle.push(replacedExec);
      }
      if (oldAuditor && newAuditor && oldAuditor !== newAuditor && oldAuditor !== TASK_PAIR_NO_AUDITOR) {
        const replacedAud = sendTaskPairMessage(
          oldAuditor,
          stored.state.taskId,
          'task-pair-reassigned',
          `You have been replaced as auditor of task ${stored.state.taskId} by ${newAuditor}.`,
        );
        this.#track(replacedAud);
        if (input.marker.knownVerb === 'REASSIGN') callSettle.push(replacedAud);
      }
    }
    // Brain's explicit marker can still start a queued pair by hand. It must end
    // up exactly like an admitted pair: workspace provisioned, brief delivered.
    if (stored && !input.suppressAutomaticBrief && input.source !== 'queue' && transition.fromStatus === 'queued'
      && transition.toStatus && transition.toStatus !== 'queued' && !isTerminalTaskPairStatus(transition.toStatus)) {
      this.#track((async () => {
        await refreshPairIdentityForParticipants(stored.state);
        await this.briefParticipants(input.project, stored.state.taskId);
      })());
    }
    // A pair that just ended (DONE, CANCEL, DONE force=true): its workspace
    // starts its retention and a deliverable named on DONE is kept.
    if (stored && autoReleaseTerminal) {
      if (releasedOnCommit.length > 0 && stored.state.resourceCleanup) {
        this.#track(sendTaskPairMessage(stored.state.executor ?? stored.state.brain, stored.state.taskId, 'resource-cleanup', 'Claims released for ' + stored.state.taskId + '. Cleanup checklist: ' + stored.state.resourceCleanup.checklist.join(' | ')));
      }
      this.#cleanupTaskPairQueuesOnTerminal(input.project, stored.state, now);
      const closedTaskId = stored.state.taskId;
      const retention = this.#endWorkspaceRetention(input.project, closedTaskId, now);
      const cleanup = retention.then(() => this.#cleanupClosedWorkspace(input.project, closedTaskId, now));
      this.#track(cleanup);
      callSettle.push(retention);
    }
    if (stored && autoReleasePassed) {
      this.#scheduler?.flagEconomyUnreviewed?.(input.project, stored.state.taskId);
    }
    // A no-auditor pair has no PASS for Brain to learn about instead: relay
    // the executor's own closing-reply prose (the marker line stripped out)
    // as the completion notice, so Brain never has to poll a pair it can't
    // watch an auditor finish for it.
    if (stored && input.marker.knownVerb === 'DONE' && transition.toStatus === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
      && transition.fromStatus !== TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION && stored.state.auditor === TASK_PAIR_NO_AUDITOR
      && input.writer !== stored.state.brain) {
      const summary = input.turnText ? stripTaskPairMarkersForDisplay(input.turnText) : '';
      const brain = stored.state.brain;
      const taskId = stored.state.taskId;
      this.#track(sendTaskPairMessage(brain, taskId, 'brain-line-done-no-auditor', buildNoAuditorDoneNotice(stored.state, summary))
        .then((result) => this.#scheduler?.armBrainDecisionFollowUp?.({
          brain, taskIds: [taskId], messageIdPrefix: taskPairMessageIdPrefix(taskId, 'brain-line-done-no-auditor'), result,
        })));
    }
    let notifiedList = stored ? [...stored.liveness.notified] : [];
    // An audited pair's PASS (and, as a backstop, its later DONE) gets Brain
    // a notice with the verdict and material by itself -- owner report: two
    // PASSed pairs sat unintegrated for hours because Brain relied on the
    // executor remembering to say so (mirrors the no-auditor DONE relay
    // above). Exactly one per pair per round: whichever transition catches
    // it first.
    if (stored && stored.state.auditor && stored.state.auditor !== TASK_PAIR_NO_AUDITOR
      && input.writer !== stored.state.brain
      && ((transition.toStatus === 'passed' && transition.fromStatus !== 'passed')
        || (input.marker.knownVerb === 'DONE' && transition.toStatus === 'done' && transition.fromStatus !== 'done'))) {
      const key = `pass-done-notice:${stored.state.round}`;
      if (!notifiedList.includes(key)) {
        notifiedList = [...notifiedList, key];
        store.saveLiveness(input.project, stored.state.taskId, { ...stored.liveness, notified: notifiedList });
        this.#track(sendTaskPairMessage(
          stored.state.brain, stored.state.taskId, TASK_PAIR_PASS_DONE_NOTICE_REASON,
          buildPassDoneNoticeMessage(stored.state),
          undefined,
          [{ project: input.project, taskId: stored.state.taskId, epoch: stored.state.scheduling?.epoch ?? 0 }],
        ));
      }
    }
    // Fire Advisory Council background drift milestone check once per pair per round
    // for ALL completion paths (audited PASS, no-auditor DONE awaiting decision, or DONE -> done).
    if (stored && stored.state.brain
      && ((transition.toStatus === 'passed' && transition.fromStatus !== 'passed')
        || (input.marker.knownVerb === 'DONE' && transition.toStatus === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
          && transition.fromStatus !== TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION
          && stored.state.auditor === TASK_PAIR_NO_AUDITOR)
        || (input.marker.knownVerb === 'DONE' && transition.toStatus === 'done' && transition.fromStatus !== 'done'))) {
      const driftKey = `drift-milestone:${stored.state.round}`;
      if (!notifiedList.includes(driftKey)) {
        notifiedList = [...notifiedList, driftKey];
        store.saveLiveness(input.project, stored.state.taskId, { ...stored.liveness, notified: notifiedList });
        const milestoneEventKey = `task-pair:${stored.state.taskId}:round:${stored.state.round}`;
        void import('../advisory-council-drift-watchdog.js')
          .then(({ defaultAdvisoryCouncilDriftWatchdog }) => defaultAdvisoryCouncilDriftWatchdog.onMilestone(
            stored.state.brain,
            { eventKey: milestoneEventKey },
          ))
          .catch(() => {});
      }
    }
    if (input.marker.knownVerb === 'DISPATCH' && transition.pair?.executor
      && input.writer === transition.pair.brain) {
      this.#recentBrainDispatch.set(`${input.project}\u0000${transition.pair.brain}\u0000${transition.pair.executor}`, { taskId: transition.pair.taskId, at: Date.now() });
    }
    return callSettle.length > 0
      ? { ...transition, settled: Promise.allSettled(callSettle).then(() => undefined) }
      : transition;
  }

  /**
   * Drop stale queued/failed task-pair nudges for participants of a pair that
   * just reached a terminal status, preserving completion/workspace notices.
   */
  #cleanupTaskPairQueuesOnTerminal(project: string, pair: TaskPairState, now: number): void {
    try {
      const queueStore = getTransportQueueStore();
      const pairStore = getTaskPairStore();
      const matchingTaskIds = pairStore.listTaskIdsMatchingPrefix(pair.taskId);
      const pairsByTaskId = new Map<string, StoredTaskPair[]>();
      for (const candidate of pairStore.findPairsByTaskIds(matchingTaskIds)) {
        const bucket = pairsByTaskId.get(candidate.state.taskId);
        if (bucket) bucket.push(candidate);
        else pairsByTaskId.set(candidate.state.taskId, [candidate]);
      }

      const matcherFor = (sessionName: string) => (rawId: string) => {
        const attr = resolveTaskPairNudgeFromIndex(rawId, pairsByTaskId, sessionName, project);
        if (!attr || attr.ambiguous || !attr.pair) return { matches: false };
        if (attr.pair.project !== project || attr.pair.state.taskId !== pair.taskId) {
          return { matches: false };
        }
        return { matches: true, reason: attr.reason };
      };

      const workerTargets = new Set<string>();
      for (const participant of [pair.executor, pair.auditor]) {
        if (participant && participant !== TASK_PAIR_NO_AUDITOR) {
          workerTargets.add(participant);
        }
      }
      if (pair.status === 'cancelled') {
        if (pair.brain) workerTargets.add(pair.brain);
        for (const target of workerTargets) {
          queueStore.dropTaskPairEntries(target, pair.taskId, {
            includeFailed: true,
            preserveReasons: TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
            project,
            knownTaskIds: matchingTaskIds,
            matchesEntry: matcherFor(target),
            now,
          });
        }
        return;
      }
      for (const target of workerTargets) {
        if (target === pair.brain) continue;
        queueStore.dropTaskPairEntries(target, pair.taskId, {
          includeFailed: true,
          preserveReasons: TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
          project,
          knownTaskIds: matchingTaskIds,
          matchesEntry: matcherFor(target),
          now,
        });
      }
      if (pair.brain) {
        queueStore.dropTaskPairEntries(pair.brain, pair.taskId, {
          includeFailed: true,
          preserveReasons: [
            ...TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
            TASK_PAIR_PASS_DONE_NOTICE_REASON,
            TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
            'brain-line-done-no-auditor',
          ],
          project,
          knownTaskIds: matchingTaskIds,
          matchesEntry: matcherFor(pair.brain),
          now,
        });
      }
    } catch (err) {
      logger.warn({ err, taskId: pair.taskId, status: pair.status }, 'task-pairs: failed to clean terminal queue entries');
    }
  }

  #shouldAutoTickChecklist(
    verb: TaskPairMarker['knownVerb'],
    transition: TaskPairTransition,
    pair: TaskPairState,
  ): boolean {
    if (!pair.brief) return false;
    if (verb === 'READY_FOR_AUDIT' && transition.toStatus === 'in_audit') {
      return parseTaskPairChecklist(pair.brief).some((item) => !item.implemented);
    }
    if (verb === 'PASS' && transition.toStatus === 'passed') {
      return parseTaskPairChecklist(pair.brief).some((item) => !item.implemented || !item.audited);
    }
    if (verb === 'DONE') {
      if (pair.auditor === TASK_PAIR_NO_AUDITOR) {
        return (transition.toStatus === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION || transition.toStatus === 'done')
          && parseTaskPairChecklist(pair.brief).some((item) => !item.implemented);
      }
      return transition.toStatus === 'done'
        && !pair.flags.includes('unaudited')
        && parseTaskPairChecklist(pair.brief).some((item) => !item.implemented || !item.audited);
    }
    return false;
  }

  #autoTickChecklist(
    project: string,
    stored: StoredTaskPair,
    parentEventId: string,
    now: number,
    markerVerb: string,
  ): StoredTaskPair {
    const store = getTaskPairStore();
    let current = stored;
    const reason = markerVerb === 'READY_FOR_AUDIT'
      ? 'ready_for_audit_backstop'
      : markerVerb === 'PASS'
        ? 'pass_backstop'
        : 'done_backstop';
    const shouldTickAudit = markerVerb === 'PASS'
      || (markerVerb === 'DONE'
        && current.state.auditor !== TASK_PAIR_NO_AUDITOR
        && !current.state.flags.includes('unaudited'));
    const boxes = shouldTickAudit ? ['implemented', 'audited'] as const : ['implemented'] as const;
    for (const box of boxes) {
      const items = parseTaskPairChecklist(current.state.brief ?? '')
        .filter((item) => !item[box])
        .map((item) => item.index);
      if (items.length === 0) continue;
      const previous = current.state;
      const markdown = updateTaskPairChecklist(previous.brief ?? '', items, box, true);
      if (markdown === (previous.brief ?? '')) continue;
      const next = { ...previous, brief: markdown, updatedAt: now };
      current = store.savePair(project, next, { expectedRevision: current.revision, liveness: current.liveness });
      const eventId = `${parentEventId}:checklist-auto:${box}`;
      const role = taskPairRoleOf(previous, 'daemon');
      const notice = `Daemon checklist backstop (${reason}) filled ${box} items ${items.join(',')}; no participant CHECK was received for these items before ${markerVerb}.`;
      if (store.recordEvent({
        id: eventId,
        project,
        taskId: previous.taskId,
        writer: 'daemon',
        role,
        verb: TASK_PAIR_CHECKLIST_AUTO_TICK_VERB,
        attrs: { box, items: items.join(','), checked: 'true', reason, notice },
        effect: 'checklist_auto_tick',
        unusual: false,
        source: 'daemon',
        fromStatus: previous.status,
        toStatus: next.status,
        at: now,
      })) {
        emitTaskPairDaemonEvent(current.state, {
          eventId,
          verb: TASK_PAIR_CHECKLIST_AUTO_TICK_VERB,
          effect: 'checklist_auto_tick',
          source: 'daemon',
          fromStatus: previous.status,
          toStatus: next.status,
          unusual: false,
          checklistAutoTickReason: reason,
          checklistAutoTickNotice: notice,
        });
      }
    }
    return current;
  }

  /** Keep an explicitly named participant queued and tell its Brain once per holder pair. */
  #noteParticipantConflicts(project: string, stored: StoredTaskPair, busySessions: ReadonlySet<string>): StoredTaskPair {
    const store = getTaskPairStore();
    const conflicts = store.listActivePairs()
      .filter((candidate) => candidate.project !== project || candidate.state.taskId !== stored.state.taskId)
      .filter((candidate) => busySessions.has(candidate.state.executor ?? '') || busySessions.has(candidate.state.auditor ?? ''))
      .filter((candidate) => !isTerminalTaskPairStatus(candidate.state.status));
    if (conflicts.length === 0) return stored;
    const details = conflicts.map((candidate) => {
      const held = [candidate.state.executor, candidate.state.auditor]
        .filter((session): session is string => !!session && busySessions.has(session));
      const ageMs = Math.max(0, Date.now() - candidate.state.updatedAt);
      const age = ageMs < 60_000 ? `${Math.floor(ageMs / 1_000)}s`
        : ageMs < 3_600_000 ? `${Math.floor(ageMs / 60_000)}m`
          : `${Math.floor(ageMs / 3_600_000)}h`;
      return `${held.join('/')} held by ${candidate.state.taskId} (status ${candidate.state.status}, age ${age})`;
    });
    const current = stored.state;
    // The wait reason is computed here too: this arrival suppresses the immediate queue run
    // (see #executeIntents), which is what normally writes it, so without it the pair would keep
    // showing no reason, or the reason of whatever it waited for before (a REASSIGN onto a held
    // session), until the next 30 s sweep. Whenever the holder named now differs from the stored
    // reason, the stored one is replaced. Same wording as the scheduler's (buildHeldWaitReason).
    const firstConflict = conflicts[0]!;
    const firstHeld = [firstConflict.state.executor, firstConflict.state.auditor]
      .find((session): session is string => !!session && busySessions.has(session));
    const heldReason = firstHeld ? buildHeldWaitReason(firstHeld, firstConflict.state, Date.now()) : undefined;
    const needsFlag = current.status === 'queued' && !current.flags.includes('waiting_for_capacity');
    const heldSessionChanged = heldReason !== undefined
      && !current.capacityWaitReason?.startsWith(`waiting for ${firstHeld} (busy in ${firstConflict.state.taskId}`);
    const needsReason = current.status === 'queued' && heldSessionChanged;
    const nextState = needsFlag || needsReason
      ? {
          ...current,
          flags: needsFlag ? [...current.flags, 'waiting_for_capacity' as const] : current.flags,
          ...(needsReason ? { capacityWaitReason: heldReason } : {}),
          updatedAt: Date.now(),
        }
      : current;
    const fresh = conflicts;
    const freshKeys = fresh
      .map((candidate) => `participant_busy:${candidate.state.taskId}`)
      .filter((key) => !stored.liveness.notified.includes(key));
    const liveness = freshKeys.length > 0
      ? { ...stored.liveness, notified: [...stored.liveness.notified, ...freshKeys] }
      : stored.liveness;
    const saved = nextState !== current || liveness !== stored.liveness
      ? store.savePair(project, nextState, { expectedRevision: stored.revision, liveness })
      : stored;
    if (freshKeys.length > 0) {
      this.#track(sendTaskPairMessage(
        saved.state.brain,
        saved.state.taskId,
        'participant-busy',
        `Named participant conflict: ${details.join('; ')}. ${saved.state.taskId} remains queued and will start when the holding pair ends.`,
      ));
    }
    return saved;
  }

  /**
   * Id for a pair the Brain opened through send_message without naming one.
   * With a seed (caller + idempotency key) the id is derived from it, so a
   * replayed send lands on the same pair instead of opening a second one.
   */
  mintTaskId(project: string, seed?: string): string {
    const store = getTaskPairStore();
    const idFor = (entropy: string) => `${SUPERVISION_ID_PREFIXES.task}_${
      createHash('sha256').update(`${project}\0${entropy}`).digest('hex').slice(0, 10)}`;
    if (seed) return idFor(`seed:${seed}`);
    for (;;) {
      const id = idFor(randomUUID());
      if (!store.getPair(project, id)) return id;
    }
  }

  /** Ask the queue to try to admit waiting pairs now (its normal, capacity-checked path). */
  #requestQueueAdmission(project: string, brain: string): void {
    const runQueue = this.#scheduler?.runQueue;
    if (runQueue) this.#track(Promise.resolve(runQueue.call(this.#scheduler, project, brain)));
  }

  /**
   * Compatibility ingestion for task metadata. The runtime pairs timeline
   * rejects new Brain pairs through this path; structured pair_create is the
   * only creation route. Existing-pair continuation remains supported.
   */
  implicitDispatch(input: {
    project?: string; sender: string; target: string; taskId: string; auditor?: string; title?: string; titleExplicit?: boolean; eventId: string;
    /** Optional report metadata carried by executor -> auditor sends. */
    reportAttrs?: Record<string, string>;
    message?: string;
    /** Owner rule (design D-pool-sync): a bound `task.requestedExecutionType.model` on the initial send_message dispatch, kept so a later automatic executor replacement still honors it instead of falling back to the allowlist. */
    executorModel?: string;
    auditorModel?: string;
    executionPool?: 'primary' | 'economy';
    /** The workspace Brain asked for on pair_create (auto = the daemon's default rule, not stored). */
    workspace?: TaskPairWorkspaceRequest;
    /** Optional validated commit SHA requested on `pair_create.baseCommit`. */
    requestedBaseCommit?: string;
    suppressAutomaticBrief?: boolean;
    /** True only for the structured pair_create MCP operation. */
    structuredPairCreate?: true;
    /** True only for a send carrying real task metadata (task.objective).
     *  A pair minted for a plain send_message (no metadata) has none of the
     *  Brain's own task description -- see suppressAutoPickAuditor. */
    hasObjective?: boolean;
    /** The send's own text (objective, or the plain message as a fallback):
     *  stored as the pair's brief when this creates a new pair with none, so
     *  pair_task_get and a later re-dispatch/REASSIGN still have the actual
     *  brief to hand the executor -- not just a title (owner report,
     *  tsk_cd_pair_implicit_duplicates: stored an empty brief). Never
     *  overwrites an existing pair's brief (the `existing` branch above
     *  never reaches this call at all). */
    brief?: string;
    /** Internal non-marker provenance attrs supplied only by trusted daemon handlers. */
    trustedEventAttrs?: Record<string, string>;
  }): TaskPairTransition | undefined {
    const project = input.project ?? projectOfSession(input.sender) ?? projectOfSession(input.target);
    if (!project || !isTaskPairsAvailable(project)) return undefined;
    const store = getTaskPairStore();
    const existing = store.getPair(project, input.taskId);
    if (existing) {
      if (input.sender !== 'daemon') {
        captureTaskPairCallerAuthority(project, input.taskId, input.sender);
      }
      this.ensureTaskPairTitle(project, input.taskId, input.brief ?? existing.state.brief ?? existing.state.title, input.sender, { mechanicalTitle: input.titleExplicit !== true });
      if (input.sender === existing.state.brain
        && (input.target === existing.state.executor
          || (existing.state.auditor && existing.state.auditor !== TASK_PAIR_NO_AUDITOR && input.target === existing.state.auditor))) {
        const resolved = this.resolveBrainReply(project, input.taskId, input.sender, input.target, input.eventId);
        if (resolved) {
          this.settleResumedPairIfActive(project, input.taskId, { actor: input.target });
          noteTaskPairFocus(input.target, input.taskId);
          return resolved;
        }
      }
      // A queued pair is NOT started by a task-bound send (owner report,
      // tsk_cd_implicit_working_no_workspace): a status flip here skipped
      // admission -- no capacity check, no workspace, no brief -- and left a
      // "working" pair whose executor had nowhere to work. The message itself
      // is still delivered (this is only bookkeeping); the queue admits the pair
      // through its one path, and the request below makes that happen now
      // when there is capacity instead of at the next heartbeat.
      const queuedExecutorTraffic = existing.state.status === 'queued'
        && (input.sender === existing.state.executor || input.target === existing.state.executor);
      if (queuedExecutorTraffic) this.#requestQueueAdmission(project, existing.state.brain);
      // Record only: ordinary traffic (materials to the auditor, replies,
      // Brain messages) never changes a pair's roles or status.
      const state = existing.state;
      if (input.sender === state.brain && state.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
        const resumed = this.applyMarker({
          project, writer: input.sender,
          marker: { verb: 'WORKING', knownVerb: 'WORKING', taskId: input.taskId, attrs: {} },
          source: 'implicit_dispatch', eventId: input.eventId,
        });
        this.settleResumedPairIfActive(project, input.taskId, { actor: input.target });
        noteTaskPairFocus(input.target, input.taskId);
        return resumed;
      }
      const counterpart = input.sender === state.executor ? state.auditor
        : input.sender === state.auditor ? state.executor
          : undefined;
      const unusual = input.sender !== state.brain && input.target !== counterpart;
      const at = Date.now();
      const report = input.reportAttrs ?? (isLikelyValidationReport(input.message) ? { report: 'true' } : undefined);
      const summaryHash = input.message?.trim()
        ? createHash('sha256').update(input.message.trim()).digest('hex').slice(0, 16)
        : undefined;
      const partnerRelay = input.target === state.brain && !!counterpart && !!summaryHash
        && store.listEvents(project, input.taskId, 100).some((event) => (
          event.verb === 'SEND'
          && event.writer === counterpart
          && event.attrs.target === state.brain
          && event.attrs.__round === String(state.round)
          && event.attrs.__summaryHash === summaryHash
          && at - event.at >= 0
          && at - event.at <= TASK_PAIR_MARKER_DEDUP_WINDOW_MS
        ));
      const sendAttrs = {
        target: input.target,
        ...(report ?? {}),
        ...(summaryHash ? { __summaryHash: summaryHash } : {}),
        __round: String(state.round),
      };
      store.recordEvent({
        id: input.eventId, project, taskId: input.taskId, writer: input.sender,
        role: taskPairRoleOf(state, input.sender), verb: 'SEND', attrs: sendAttrs,
        effect: partnerRelay ? 'relay_suppressed' : 'recorded', unusual: partnerRelay ? false : unusual,
        source: 'implicit_dispatch', fromStatus: state.status, toStatus: state.status,
        at,
      });
      // A report sent to the auditor is useful evidence, but it does not open
      // the material-backed audit round.  Remind both sides exactly once in
      // the current round: the executor gets the marker format, while the
      // auditor is told to wait for READY rather than ask Brain.
      const reportBeforeReady = !!report
        && input.sender === state.executor
        && input.target === state.auditor
        && state.auditor !== undefined
        && state.auditor !== TASK_PAIR_NO_AUDITOR
        && !store.listEvents(project, input.taskId, 500).some((event) => (
          event.verb === 'READY_FOR_AUDIT' && event.attrs.__round === String(state.round)
        ));
      if (reportBeforeReady) {
        const key = `ready-marker-reminder:${state.round}`;
        if (!existing.liveness.notified.includes(key)) {
          const nextLiveness = { ...existing.liveness, notified: [...existing.liveness.notified, key] };
          store.saveLiveness(project, input.taskId, nextLiveness);
          const ready = readyMarkerForPair(state);
          void sendTaskPairMessage(
            input.sender,
            input.taskId,
            'ready-marker-reminder',
            `Validation report received for ${state.taskId}, but this round is not in audit yet. Send READY_FOR_AUDIT now with the exact workspace/head/base: ${ready}`,
          );
          void sendTaskPairMessage(
            state.auditor!,
            input.taskId,
            'ready-marker-wait',
            `Validation report received for ${state.taskId}. Wait for the executor's READY_FOR_AUDIT marker for round ${state.round}; do not ask Brain for the audit window.`,
          );
        }
      }
      // A task-tagged send is progress on that pair, and its target now works on it.
      this.recordPairProgress(project, input.taskId, input.sender, at);
      if (input.sender === state.brain) {
        this.settleResumedPairIfActive(project, input.taskId, { actor: input.target, now: at });
      }
      noteTaskPairFocus(input.target, input.taskId);
      return { effect: 'recorded', unusual, intents: [] };
    }
    const transition = this.applyMarker({
      project,
      writer: input.sender,
      marker: {
        verb: 'DISPATCH', knownVerb: 'DISPATCH', taskId: input.taskId,
        attrs: {
          executor: input.target,
          ...(input.auditor ? { auditor: input.auditor } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.executorModel ? { executormodel: input.executorModel } : {}),
          ...(input.auditorModel ? { auditormodel: input.auditorModel } : {}),
          ...(input.executionPool ? { pool: input.executionPool } : {}),
          ...(input.workspace && input.workspace !== 'auto' ? { workspace: input.workspace } : {}),
        },
        ...(input.brief ? { brief: input.brief } : {}),
      },
      source: input.structuredPairCreate ? 'mcp' : 'implicit_dispatch',
      eventId: input.eventId,
      suppressAutomaticBrief: input.suppressAutomaticBrief,
      ...(input.requestedBaseCommit ? { requestedBaseCommit: input.requestedBaseCommit } : {}),
      ...(input.trustedEventAttrs ? { trustedEventAttrs: input.trustedEventAttrs } : {}),
      // Only when named the auditor is applied immediately as before; a bare
      // dispatch with none holds the auto-pick for the grace window unless
      // this send itself carried a real objective (clearly new work, no
      // reason to wait).
      // A task-bound objective is audited only when it crosses the shared
      // complexity threshold. Small requests remain lightweight unless the
      // user explicitly named an auditor.
      ...(!input.auditor && (!input.hasObjective || !isComplexSupervisionTaskBrief(input.brief))
        ? { suppressAutoPickAuditor: true } : {}),
    });
    this.ensureTaskPairTitle(project, input.taskId, input.brief, input.sender, { mechanicalTitle: input.titleExplicit !== true });
    return transition;
  }

  /** Resolve participant waits from an authoritative Brain reply. */
  resolveBrainReply(
    project: string,
    taskId: string,
    writer: string,
    target: string,
    messageId: string,
  ): TaskPairTransition | undefined {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.state.brain !== writer
      || (target !== stored.state.executor
        && (stored.state.auditor === undefined || stored.state.auditor === TASK_PAIR_NO_AUDITOR || target !== stored.state.auditor))) return undefined;
    const hadWait = stored.state.flags.includes('blocked')
      || stored.state.flags.includes('needs_input')
      || stored.state.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION;
    if (!hadWait) return undefined;
    const now = Date.now();
    const next = { ...stored.state, flags: [...stored.state.flags], flagSides: { ...stored.state.flagSides }, updatedAt: now };
    resolveTaskPairBrainWait(next, now);
    const liveness = {
      ...stored.liveness,
      brainLastActivityAt: now,
      brainWaitKey: undefined,
      brainWaitStartedAt: undefined,
      brainReminderCount: 0,
      brainReminderLastAt: undefined,
      brainReminderDue: undefined,
      brainReminderResolvedAt: now,
      brainReminderLastDecisionAt: undefined,
      brainReminderLastDecisionReason: undefined,
    };
    store.savePair(project, next, { expectedRevision: stored.revision, liveness });
    const eventId = `brain-resolved:${messageId}`;
    if (!store.recordEvent({
      id: eventId, project, taskId, writer, role: 'brain', verb: 'BRAIN_RESOLVED',
      attrs: { messageId, target }, effect: 'brain_resolved', unusual: false,
      source: 'implicit_dispatch', fromStatus: stored.state.status, toStatus: next.status, at: now,
    })) return { effect: 'replayed', unusual: false, intents: [] };
    emitTaskPairDaemonEvent(next, {
      eventId, verb: 'BRAIN_RESOLVED', effect: 'brain_resolved', source: 'implicit_dispatch',
      fromStatus: stored.state.status, toStatus: next.status, unusual: false,
    });
    this.#scheduler?.publishBadges?.();
    return { pair: next, fromStatus: stored.state.status, toStatus: next.status, effect: 'brain_resolved', unusual: false, intents: [] };
  }

  /**
   * Final assistant output is progress for the pair it is about: every pair
   * whose task id it names; otherwise the writer's only open pair; otherwise
   * the pair the writer was last messaged about. A session in several pairs
   * that works on one of them does not keep the others looking alive.
   */
  recordProgress(writer: string, now: number, text = ''): void {
    const own = getTaskPairStore().pairsForSession(writer)
      .filter((pair) => pair.state.executor === writer || pair.state.auditor === writer);
    const named = own.filter((pair) => mentionsTaskId(text, pair.state.taskId));
    const open = own.filter((pair) => TASK_PAIR_OPEN_STATUSES.includes(pair.state.status));
    const focus = taskPairFocusOf(writer);
    const targets = named.length > 0 ? named
      : open.length === 1 ? open
        : open.filter((pair) => pair.state.taskId === focus);
    for (const pair of targets) this.#stampProgress(pair, writer, now);
  }

  /** Progress by one participant on one known pair (a task-tagged call or send). */
  recordPairProgress(project: string, taskId: string, writer: string, now: number): void {
    const pair = getTaskPairStore().getPair(project, taskId);
    if (pair) this.#stampProgress(pair, writer, now);
  }

  /** Settle a `resumePending` pair once Brain dispatches its active participant or the active participant emits pair progress. */
  settleResumedPairIfActive(
    project: string,
    taskId: string,
    opts: { actor?: string; preTransitionState?: TaskPairState; now?: number },
  ): StoredTaskPair | undefined {
    const now = opts.now ?? Date.now();
    const saved = settleResumedSchedulingIfActive(project, taskId, { ...opts, now });
    if (!saved) return undefined;
    getTaskPairStore().saveLiveness(saved.project, saved.state.taskId, {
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
      bothIdleNudgeCount: undefined,
    });
    this.#scheduler?.publishBadges?.();
    return saved;
  }

  /** Record non-marker activity for every open pair the participant owns. */
  recordActivity(writer: string, now: number, options: { automation?: boolean } = {}): void {
    if (options.automation === true) return;
    // Runs for every tool event, user message and streamed delta of every
    // session: pairsForSession is an in-memory lookup and #stampActivity only
    // hits SQLite when something beyond an activity timestamp changed or the
    // pair was last written more than an interval ago.
    const pairs = getTaskPairStore().pairsForSession(writer)
      .filter((pair) => TASK_PAIR_OPEN_STATUSES.includes(pair.state.status));
    let brainStateChanged = false;
    for (const pair of pairs) {
      const material = this.#stampActivity(pair, writer, now);
      if (material && pair.state.brain === writer) brainStateChanged = true;
    }
    // Badges follow pair/reminder state, not the activity clock: a Brain
    // reply that clears a reminder is a material change, a bare timestamp
    // refresh is not.
    if (brainStateChanged) this.#scheduler?.publishBadges?.();
  }

  #stampProgress(pair: StoredTaskPair, writer: string, now: number): void {
    const liveness = { ...pair.liveness };
    liveness.lastMaterialAt = now;
    if (pair.state.brain === writer) {
      liveness.brainLastActivityAt = now;
      liveness.brainWaitKey = undefined;
      liveness.brainWaitStartedAt = undefined;
      liveness.brainReminderCount = 0;
      liveness.brainReminderResolvedAt = now;
      liveness.brainReminderDue = undefined;
      liveness.brainReminderLastAt = undefined;
    }
    if (pair.state.executor === writer) {
      liveness.progressExecutorAt = now;
      liveness.activityExecutorAt = now;
      liveness.silenceExecutor = 0;
      liveness.executorEscalationAt = undefined;
      liveness.executorEscalationReminderCount = 0;
      liveness.executorEscalationLastAt = undefined;
      liveness.bothIdleNudgedAt = undefined;
      liveness.bothIdleNudgeCount = undefined;
    }
    if (pair.state.auditor === writer) {
      liveness.progressAuditorAt = now;
      liveness.activityAuditorAt = now;
      liveness.silenceAuditor = 0;
      liveness.bothIdleNudgedAt = undefined;
      liveness.bothIdleNudgeCount = undefined;
    }
    const nextState = pair.state.executor === writer && pair.state.flags.includes('executor_silent')
      ? { ...pair.state, flags: pair.state.flags.filter((flag) => flag !== 'executor_silent'), updatedAt: now }
      : pair.state;
    // A stamp that changes no pair state is only liveness: it goes through the
    // throttled path instead of rewriting the whole pair row (brief included)
    // and pushing a console delta for every final assistant message.
    if (nextState === pair.state) getTaskPairStore().saveLivenessActivityStamp(pair.project, pair.state.taskId, liveness);
    else getTaskPairStore().savePair(pair.project, nextState, { expectedRevision: pair.revision, liveness });
  }

  /** Returns true when the stamp changed more than an activity timestamp. */
  #stampActivity(pair: StoredTaskPair, writer: string, now: number): boolean {
    const liveness = { ...pair.liveness };
    liveness.lastMaterialAt = now;
    // Any real Brain reply resolves the current wait immediately.  A later
    // state transition starts a new wait key and therefore a fresh 5-minute
    // cadence; this is deliberately durable so a restart cannot re-remind.
    const foldBrainReply = pair.state.brain === writer && !!this.#scheduler?.brainReplyLiveness;
    if (pair.state.brain === writer) {
      liveness.brainLastActivityAt = now;
      if (!foldBrainReply) {
        liveness.brainWaitKey = undefined;
        liveness.brainWaitStartedAt = undefined;
        liveness.brainReminderCount = 0;
        liveness.brainReminderResolvedAt = now;
        liveness.brainReminderDue = undefined;
        liveness.brainReminderLastAt = undefined;
      }
    }
    if (pair.state.executor === writer) {
      liveness.activityExecutorAt = now;
      liveness.silenceExecutor = 0;
      liveness.executorEscalationAt = undefined;
      liveness.executorEscalationReminderCount = 0;
      liveness.executorEscalationLastAt = undefined;
      liveness.bothIdleNudgedAt = undefined;
      liveness.bothIdleNudgeCount = undefined;
    }
    if (pair.state.auditor === writer) {
      liveness.activityAuditorAt = now;
      liveness.silenceAuditor = 0;
      liveness.bothIdleNudgedAt = undefined;
      liveness.bothIdleNudgeCount = undefined;
    }
    // Clearing executor_silent is a state change: persist it immediately.
    // Plain activity timestamps go through the throttled stamp path.
    if (pair.state.executor === writer && pair.state.flags.includes('executor_silent')) {
      const nextState = { ...pair.state, flags: pair.state.flags.filter((flag) => flag !== 'executor_silent'), updatedAt: now };
      getTaskPairStore().savePair(pair.project, nextState, { expectedRevision: pair.revision, liveness });
      return true;
    }
    // A Brain reply clears the wait and the badge refresh right after it re-arms
    // the same wait for the same state. Fold the two: only when the net result
    // differs beyond the activity clocks (a reminder was already sent, a due
    // flag was set) is this a material change worth a write and a badge pass.
    const net = foldBrainReply ? this.#scheduler!.brainReplyLiveness!({ ...pair, liveness }, now) : liveness;
    const material = livenessChangedBeyondActivityTimestamps(pair.liveness, net);
    getTaskPairStore().saveLivenessActivityStamp(pair.project, pair.state.taskId, net);
    return material;
  }

  /** A repeated STARTED from the current executor of a working pair whose transition is a strict no-op. */
  #isIdempotentStarted(input: ApplyMarkerInput, existing: StoredTaskPair, transition: TaskPairTransition, role: string): boolean {
    if (input.marker.knownVerb !== 'STARTED' || input.source !== 'marker' || role !== 'executor') return false;
    if (existing.state.status !== 'working') return false;
    if (transition.effect !== 'status' || transition.fromStatus !== 'working' || transition.toStatus !== 'working') return false;
    if (transition.unusual || transition.intents.length > 0 || !transition.pair) return false;
    return JSON.stringify({ ...existing.state, updatedAt: 0 }) === JSON.stringify({ ...transition.pair, updatedAt: 0 });
  }

  #livenessAfterMarker(
    liveness: TaskPairLiveness | undefined,
    transition: TaskPairTransition,
    role: string,
    now: number,
  ): TaskPairLiveness {
    const next: TaskPairLiveness = liveness
      ? { ...liveness, notified: [...liveness.notified] }
      : { silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: now, progressAuditorAt: now, activityExecutorAt: now, activityAuditorAt: now, lastTickAt: now, notified: [] };
    const phase = transition.toStatus ?? transition.pair?.status;
    if (phase && next.phase !== phase) {
      next.phase = phase;
      next.phaseStartedAt = now;
      next.stageStallPromptAt = undefined;
      next.stageStallEscalatedAt = undefined;
    } else if (phase && next.phaseStartedAt === undefined) {
      next.phase = phase;
      next.phaseStartedAt = now;
    }
    next.lastMaterialAt = now;
    if (role === 'executor') { next.progressExecutorAt = now; next.silenceExecutor = 0; }
    if (role === 'auditor') { next.progressAuditorAt = now; next.silenceAuditor = 0; }
    if (role === 'executor') next.activityExecutorAt = now;
    if (role === 'auditor') next.activityAuditorAt = now;
    if (role === 'executor') {
      next.executorEscalationAt = undefined;
      next.executorEscalationReminderCount = 0;
      next.executorEscalationLastAt = undefined;
    }
    if (role === 'brain') {
      next.brainLastActivityAt = now;
      next.brainWaitKey = undefined;
      next.brainWaitStartedAt = undefined;
      next.brainReminderCount = 0;
      next.brainReminderResolvedAt = now;
      next.brainReminderDue = undefined;
      next.brainReminderLastAt = undefined;
    }
    next.bothIdleNudgedAt = undefined;
    next.bothIdleNudgeCount = undefined;
    // A finished pair that is worked on again is no longer "integrated" or reminded about: its next DONE starts over.
    if (transition.toStatus !== undefined && transition.toStatus !== 'done') {
      next.integrationKey = undefined;
      next.integrationReminderCount = undefined;
      next.integrationReminderLastAt = undefined;
      next.integrationIntegratedAt = undefined;
    }
    // A new delivery round starts both sides with a clean slate: the pair
    // sat idle in `passed`, and neither that nor the previous round's silence
    // may count against the new round.
    if (transition.effect === 'next_round') {
      next.silenceExecutor = 0;
      next.silenceAuditor = 0;
      next.progressExecutorAt = now;
      next.progressAuditorAt = now;
      next.activityExecutorAt = now;
      next.activityAuditorAt = now;
      next.executorEscalationAt = undefined;
      next.executorEscalationReminderCount = 0;
      next.executorEscalationLastAt = undefined;
    }
    // A new auditor starts with a clean slate.
    if (transition.effect === 'reassigned_auditor') {
      next.silenceAuditor = 0;
      next.progressAuditorAt = now;
      next.activityAuditorAt = now;
    }
    return next;
  }

  #emitEvent(
    input: ApplyMarkerInput,
    taskId: string,
    role: TaskPairEventPayload['role'],
    transition: TaskPairTransition,
    pair: TaskPairState | undefined,
  ): void {
    const noticeText = input.turnText ? stripTaskPairMarkersForDisplay(input.turnText).trim().slice(0, 4000) : '';
    const auditDetails = noticeText ? parseTaskPairAuditDetails(noticeText) : undefined;
    if (pair?.lastVerdict) {
      if (noticeText && !pair.lastVerdict.noticeText) pair.lastVerdict.noticeText = noticeText;
      if (auditDetails && !pair.lastVerdict.auditDetails) pair.lastVerdict.auditDetails = auditDetails;
      if (auditDetails?.reason && !pair.lastVerdict.reason) pair.lastVerdict.reason = auditDetails.reason;
    }
    emitTaskPairTimelineEvent({
      taskId,
      verb: input.marker.knownVerb ?? input.marker.verb,
      writer: input.writer,
      role,
      source: input.source,
      effect: transition.effect,
      ...(transition.fromStatus ? { fromStatus: transition.fromStatus } : {}),
      ...(transition.toStatus ?? pair?.status ? { toStatus: transition.toStatus ?? pair?.status } : {}),
      ...(transition.toStatus === 'cancelled' ? {
        cancelActor: input.writer,
        cancelSource: input.source,
        ...(cancellationReason(input.marker.attrs) ? { cancelReason: cancellationReason(input.marker.attrs) } : {}),
        cancelProvenanceTrusted: true,
      } : {}),
      unusual: transition.unusual,
      ...(transition.resourceConflict ? { resourceConflict: transition.resourceConflict } : {}),
      ...(transition.verdict ? { severityCounts: transition.verdict.counts, verdictJudgement: transition.verdict.judgement } : {}),
      ...(noticeText ? { noticeText } : {}),
      ...(pair?.blockedNote ? { blockedNote: pair.blockedNote } : {}),
      ...(auditDetails ? { auditDetails } : {}),
    }, pair, input.eventId);
  }

  async #executeIntents(project: string, pair: TaskPairState | undefined, intents: readonly TaskPairIntent[]): Promise<void> {
    for (const intent of intents) {
      if (intent.kind === 'queue_settings') {
        getTaskPairStore().setMaxConcurrency(intent.brain, intent.maxConcurrency);
        // Avoid creating an empty run while this turn is still ingesting its
        // following QUEUE/DISPATCH markers; that would defer the first real
        // queue event and let a later urgent item overtake it.
        const hasQueued = getTaskPairStore().listActivePairs(project).some((stored) => (
          stored.state.brain === intent.brain && stored.state.status === 'queued'
        ));
        if (hasQueued) await this.#scheduler?.runQueue?.(project, intent.brain);
        continue;
      }
      if (intent.kind === 'policy_notice') {
        const key = `${intent.taskId}\u0000${intent.to}`;
        if (pair) {
          await sendTaskPairMessage(intent.to, pair.taskId, 'policy-rejection', intent.text);
        } else if (!this.#policyNoticeKeys.has(key)) {
          this.#policyNoticeKeys.add(key);
          if (this.#policyNoticeKeys.size > 500) this.#policyNoticeKeys.delete(this.#policyNoticeKeys.values().next().value!);
          await sendTaskPairMessage(intent.to, intent.taskId, 'policy-rejection', intent.text);
        }
        continue;
      }
      if (!pair) continue;
      try {
        switch (intent.kind) {
          case 'correction':
            await sendTaskPairMessage(intent.to, pair.taskId, 'correction', buildCorrectionMessage(pair, intent.judgement));
            break;
          case 'done_reminder':
            await sendTaskPairMessage(intent.to, pair.taskId, 'done-reminder', buildDoneReminderMessage(pair));
            break;
          case 'closed_pair_notice':
            await sendTaskPairMessage(intent.to, pair.taskId, 'closed-pair', `${pair.taskId} is ${pair.status} -- only Brain can reopen it. Your marker was recorded but not applied.`);
            break;
          case 'pass_notice':
            await sendTaskPairMessage(intent.to, pair.taskId, 'pass', buildPassExecutorNoticeMessage(pair, intent.counts));
            break;
          case 'rework_notice':
            await sendTaskPairMessage(intent.to, pair.taskId, 'rework', buildReworkNoticeMessage(pair, intent.counts));
            break;
          case 'brain_reopen_notice': {
            const recipients = [pair.executor, pair.auditor]
              .filter((target): target is string => !!target && target !== TASK_PAIR_NO_AUDITOR);
            await Promise.all([...new Set(recipients)].map((target) => sendTaskPairMessage(
              target, pair.taskId, 'brain-reopen', buildBrainReopenNoticeMessage(pair, intent.reason),
            )));
            break;
          }
          case 'next_round_notice': {
            const recipients = [pair.executor, pair.auditor]
              .filter((target): target is string => !!target && target !== TASK_PAIR_NO_AUDITOR);
            await Promise.all([...new Set(recipients)].map((target) => sendTaskPairMessage(
              target, pair.taskId, 'next-round', buildNextRoundNoticeMessage(pair, intent.note),
            )));
            break;
          }
          case 'auditor_proposal_nudge':
            await sendTaskPairMessage(intent.to, pair.taskId, 'auditor-proposal-nudge', buildAuditorProposalNudgeMessage(pair));
            break;
          case 'convergence_checkpoint_nudge':
            await sendTaskPairMessage(intent.to, pair.taskId, 'convergence-checkpoint', buildConvergenceCheckpointMessage(pair));
            break;
          case 'brain_notice':
            await sendTaskPairMessage(pair.brain, pair.taskId, `brain-${intent.flag}`, buildBrainNoticeMessage(pair, intent.flag));
            break;
          case 'audit_request': {
            await this.#deliverAuditRequest(project, pair, intent.to);
            break;
          }
          default:
            await this.#scheduler?.onIntent(project, pair, intent);
        }
      } catch (error) {
        logger.warn({ err: error, taskId: pair.taskId, intent: intent.kind }, 'task-pair: intent failed');
      }
    }
  }

  async #deliverAuditRequest(project: string, pair: TaskPairState, target: string): Promise<void> {
    const material = await resolveTaskPairMaterial(pair);
    if (material.source === 'pending' || (!material.worktree && !material.path && !material.report)) {
      if (pair.executor) await sendTaskPairMessage(pair.executor, pair.taskId, 'material-pending', `Material is pending for ${pair.taskId}; resend READY_FOR_AUDIT with worktree=<absolute path> head=<commit> (or path=<task directory>).`);
      await sendTaskPairMessage(target, pair.taskId, 'audit-request', `Material pending for ${pair.taskId}; the executor must resend READY_FOR_AUDIT with an explicit workspace path and head.`);
      return;
    }
    const roundBase = await verifyTaskPairRoundBase(pair, material);
    if (roundBase.status === 'not_ancestor') {
      // The state machine cannot run git; a head that does not build
      // on this round's base is sent back instead of audited.
      this.#holdMaterialOutsideBase(project, pair, roundBase.head, roundBase.base);
      if (pair.executor) await sendTaskPairMessage(pair.executor, pair.taskId, 'material-base-mismatch', buildRoundBaseMismatchExecutorMessage(pair, roundBase.head, roundBase.base));
      await sendTaskPairMessage(target, pair.taskId, 'audit-request', buildRoundBaseMismatchAuditorMessage(pair, roundBase.head, roundBase.base));
      return;
    }
    await sendTaskPairMessage(target, pair.taskId, 'audit-request', buildAuditRequestMessage(pair, material, buildRoundBaseAuditLine(pair, roundBase)));
    queueAuditRebaseWarning(project, pair, material);
  }

  /** Fires the `pick_auditor` intent held by `suppressAutoPickAuditor` if the
   *  grace window elapses with no real auditor -- i.e. the Brain's marker
   *  never arrived (or arrived with no auditor of its own), same outcome as
   *  an ordinary immediate pick, just delayed. */
  async #gracePickAuditor(project: string, taskId: string): Promise<void> {
    const graceMs = resolveImplicitAuditorGraceMs();
    // A real setTimeout, even at 0ms, waits for Node's timer phase, which can
    // lag behind microtasks/setImmediate under load -- exactly the busy-daemon
    // scenario this feature exists for. Skip it entirely when grace is
    // disabled instead of racing that phase.
    if (graceMs > 0) {
      await new Promise<void>((resolve) => {
        // #track (the caller) covers a bounded drain on shutdown/dispose; this
        // must not ALSO hold the process open on its own in the meantime.
        setTimeout(resolve, graceMs).unref();
      });
    }
    const latest = getTaskPairStore().getPair(project, taskId);
    if (!latest || latest.state.auditor) return;
    await this.#executeIntents(project, latest.state, [{ kind: 'pick_auditor' }]);
  }

  #settleInFlight = new Map<string, Promise<TaskPairState | undefined>>();
  #settleReported = new Set<string>();
  /** A deferred move (busy session / process inside) is retried at most once a minute: the process probe is not free. */
  #settleBackoffUntil = new Map<string, number>();

  /**
   * Keep one authoritative workspace under the pair's CURRENT executor: after
   * an executor change the worktree is moved under the new executor (see
   * rehomeTaskPairWorkspace), a same-task worktree found beside it is
   * registered as a duplicate, and the pair's material naming the old path is
   * rewritten to the new one. Serialised per pair (the brief and the heartbeat
   * both call it) and idempotent: an unchanged pair costs two path compares.
   * Returns the pair as stored afterwards.
   */
  settleWorkspaceOwner(project: string, taskId: string, options: { notify: boolean }): Promise<TaskPairState | undefined> {
    const key = `${project}\u0000${taskId}`;
    const running = this.#settleInFlight.get(key);
    if (running) return running;
    const promise = this.#settleWorkspaceOwner(project, taskId, options).finally(() => { this.#settleInFlight.delete(key); });
    this.#settleInFlight.set(key, promise);
    return promise;
  }

  async #settleWorkspaceOwner(project: string, taskId: string, options: { notify: boolean }): Promise<TaskPairState | undefined> {
    const store = getTaskPairStore();
    const currentStored = store.getPair(project, taskId);
    const current = currentStored?.state;
    const workspace = current?.workspace;
    if (!current || !workspace || workspace.kind !== 'worktree' || workspace.status === 'removed' || !current.executor) return current;
    const backoffKey = `${project}\u0000${taskId}`;
    if ((this.#settleBackoffUntil.get(backoffKey) ?? 0) > Date.now()) return current;
    const result = await rehomeTaskPairWorkspace(current);
    if (result.action === 'deferred') this.#settleBackoffUntil.set(backoffKey, Date.now() + 60_000);
    else if (result.action === 'failed') this.#settleBackoffUntil.set(backoffKey, Date.now() + 5 * 60_000);
    else this.#settleBackoffUntil.delete(backoffKey);
    if (result.action === 'unchanged') return current;
    const latestStored = store.getPair(project, taskId);
    const latest = latestStored?.state;
    if (!latest) return undefined;
    // A newer executor change, or a rebuild, landed while git ran: this result describes a stale pair.
    if (latest.executor !== current.executor || latest.workspace?.path !== workspace.path) return latest;
    const now = Date.now();
    const reportOnce = (kind: string, detail: string): boolean => {
      const reportKey = `${project}\u0000${taskId}\u0000${kind}\u0000${detail}`;
      if (this.#settleReported.has(reportKey)) return false;
      this.#settleReported.add(reportKey);
      return true;
    };
    switch (result.action) {
      case 'moved':
      case 'adopted': {
        const previousPaths = [...new Set([...(latest.workspace.previousPaths ?? []), result.from])];
        // The executor may have branched off the detached start since the workspace was recorded: keep the branch current.
        const branch = result.action === 'moved' ? result.branch : await gitBranchOf(result.to);
        const moved = { ...latest.workspace, path: result.to, previousPaths, movedAt: now, ...(branch ? { branch } : {}) };
        const siblings = await listTaskPairSiblingWorktrees({ ...latest, workspace: moved }).catch(() => [] as string[]);
        const authority = store.getPair(project, taskId);
        const currentAuthoritative = authority?.state;
        if (!currentAuthoritative?.workspace || currentAuthoritative.executor !== current.executor
          || currentAuthoritative.workspace.path !== workspace.path || currentAuthoritative.workspace.status === 'removed') return currentAuthoritative;
        const freshMoved = { ...currentAuthoritative.workspace, path: result.to, previousPaths: [...new Set([...(currentAuthoritative.workspace.previousPaths ?? []), result.from])], movedAt: now, ...(branch ? { branch } : {}) };
        const next: TaskPairState = {
          ...currentAuthoritative,
          workspace: { ...freshMoved, ...(siblings.length ? { duplicatePaths: siblings } : { duplicatePaths: undefined }) },
          ...(currentAuthoritative.material ? { material: {
            ...currentAuthoritative.material,
            ...(currentAuthoritative.material.worktree ? { worktree: redirectTaskPairWorkspacePath(freshMoved, currentAuthoritative.material.worktree) } : {}),
            ...(currentAuthoritative.material.path ? { path: redirectTaskPairWorkspacePath(freshMoved, currentAuthoritative.material.path) } : {}),
          } } : {}),
          updatedAt: Math.max(currentAuthoritative.updatedAt, now),
        };
        store.savePair(project, next, { expectedRevision: authority?.revision });
        this.#recordWorkspaceEvent(project, next, result.action === 'moved' ? TASK_PAIR_WORKSPACE_EFFECTS.MOVED : TASK_PAIR_WORKSPACE_EFFECTS.ADOPTED, { from: result.from, to: result.to }, {}, false);
        if (options.notify) {
          const text = buildWorkspaceMovedNotice(next, result.from, result.to, result.action === 'adopted');
          if (next.executor) await sendTaskPairMessage(next.executor, taskId, 'workspace-moved', text);
          if (next.auditor && next.auditor !== TASK_PAIR_NO_AUDITOR) await sendTaskPairMessage(next.auditor, taskId, 'workspace-moved', text);
        }
        if (siblings.length && reportOnce('duplicate', siblings.join('|'))) {
          await sendTaskPairMessage(next.brain, taskId, 'brain-workspace-duplicate', buildWorkspaceDuplicateNotice(next));
        }
        return next;
      }
      case 'duplicate': {
        const already = latest.workspace.duplicatePaths?.includes(result.duplicate);
        if (already) return latest;
        const next: TaskPairState = {
          ...latest,
          workspace: { ...latest.workspace, duplicatePaths: [...new Set([...(latest.workspace.duplicatePaths ?? []), result.duplicate])] },
          updatedAt: Math.max(latest.updatedAt, now),
        };
        store.savePair(project, next, { expectedRevision: latestStored?.revision });
        this.#recordWorkspaceEvent(project, next, TASK_PAIR_WORKSPACE_EFFECTS.DUPLICATE, { kept: result.kept, duplicate: result.duplicate }, {}, true);
        const text = buildWorkspaceDuplicateNotice(next);
        if (options.notify && next.executor) await sendTaskPairMessage(next.executor, taskId, 'workspace-duplicate', text);
        if (reportOnce('duplicate', result.duplicate)) await sendTaskPairMessage(next.brain, taskId, 'brain-workspace-duplicate', text);
        return next;
      }
      case 'deferred':
        // Not an error: both sides are mid-work. One timeline entry per pair and holder, then quiet retries.
        if (reportOnce('deferred', `${result.reason}:${result.detail}`)) {
          this.#recordWorkspaceEvent(project, latest, TASK_PAIR_WORKSPACE_EFFECTS.MOVE_DEFERRED, { reason: result.reason, detail: result.detail }, {}, false);
        }
        return latest;
      case 'failed':
        if (reportOnce('failed', result.detail)) {
          this.#recordWorkspaceEvent(project, latest, TASK_PAIR_WORKSPACE_EFFECTS.MOVE_FAILED, { detail: result.detail }, {}, true);
          await sendTaskPairMessage(latest.brain, taskId, 'brain-workspace-move-failed', buildWorkspaceMoveFailedLine(latest, result.detail));
        }
        return latest;
    }
  }

  /**
   * The pair's workspace, created once per pair and recorded on it; a reopened
   * pair takes its ended workspace back. Returns the pair as stored afterwards
   * (re-read: markers may have landed while git ran).
   */
  async notifyNonGitWorkspaceProvisioned(
    project: string,
    pair: TaskPairState,
    nonGit: TaskPairNonGitInfo,
    brainNotice?: string,
  ): Promise<void> {
    this.#recordWorkspaceEvent(
      project,
      pair,
      TASK_PAIR_WORKSPACE_EFFECTS.NON_GIT_MODE,
      { mode: nonGit.mode, ...(nonGit.fallbackReason ? { reason: nonGit.fallbackReason } : {}) },
      {},
      false,
    );
    const line = brainNotice ?? buildNonGitModeLine(pair, nonGit);
    if (line) await sendTaskPairMessage(pair.brain, pair.taskId, 'brain-non-git-mode', line);
  }

  /**
   * Prepare a workspace for a pair BEFORE committing its externally visible
   * `working` transition (used by queue admission so a failed provision never
   * leaves a pair `working` without a workspace or dispatches a brief for it).
   */
  async prepareWorkspace(
    project: string,
    taskId: string,
    overrides: { executor?: string; auditor?: string } = {},
  ): Promise<
    | {
      ok: true;
      workspace?: TaskPairWorkspace;
      created?: boolean;
      nonGit?: TaskPairNonGitInfo;
      brainNotice?: string;
      dependencyUpdate?: TaskPairDependencyUpdate;
    }
    | { ok: false; detail: string; dependencyBlocked?: boolean }
  > {
    const store = getTaskPairStore();
    const current = store.getPair(project, taskId)?.state;
    if (!current || isTerminalTaskPairStatus(current.status)) {
      return { ok: false, detail: 'pair is not active' };
    }
    const candidate: TaskPairState = {
      ...current,
      ...(overrides.executor ? { executor: overrides.executor } : {}),
      ...(overrides.auditor ? { auditor: overrides.auditor } : {}),
    };
    if (!candidate.executor) return { ok: false, detail: 'no executor yet' };
    if (candidate.workspaceKind === TASK_PAIR_WORKSPACE_NONE) {
      return { ok: true, workspace: undefined };
    }
    if (candidate.workspace && candidate.workspace.status !== 'removed') {
      const needsReverify = queuedWorktreeNeedsBaseReverify(candidate);
      if (candidate.workspace.status === 'active' && !needsReverify) {
        return { ok: true, workspace: candidate.workspace };
      }
      if (!needsReverify) {
        const workspace: TaskPairWorkspace = { ...candidate.workspace, status: 'active' };
        delete workspace.endedAt;
        delete workspace.keptReason;
        delete workspace.strippedAt;
        delete workspace.stripVersion;
        return {
          ok: true,
          workspace,
        };
      }
    }
    await this.checkDiskPressure(Date.now(), { force: true, waitMs: DISK_PREFLIGHT_WAIT_MS }).catch(() => undefined);
    const provision = await provisionTaskPairWorkspace(project, candidate).catch((error: unknown) => ({
      ok: false as const,
      detail: error instanceof Error ? error.message : 'workspace provisioning failed',
    }));
    if (!provision.ok) {
      logger.warn({ taskId, detail: provision.detail }, 'task-pair: executor workspace not created');
      return {
        ok: false,
        detail: provision.detail,
        ...('dependencyBlocked' in provision && provision.dependencyBlocked ? { dependencyBlocked: true } : {}),
      };
    }
    return {
      ok: true,
      created: true,
      workspace: {
        kind: provision.kind,
        path: provision.path,
        ...(provision.base ? { base: provision.base } : {}),
        ...(provision.branch ? { branch: provision.branch } : {}),
        ...(provision.nonGit ? { nonGit: provision.nonGit } : {}),
        ...(provision.workingDir ? { workingDir: provision.workingDir } : {}),
        createdAt: Date.now(),
        status: 'active',
      },
      ...(provision.nonGit ? { nonGit: provision.nonGit } : {}),
      ...(provision.brainNotice ? { brainNotice: provision.brainNotice } : {}),
      ...(provision.dependencyUpdate ? { dependencyUpdate: provision.dependencyUpdate } : {}),
    };
  }

  /**
   * Reconcile a freshly created workspace when queue admission did not commit
   * `working` with that workspace (pair cancelled/finished, suspended, or
   * revision/epoch moved while `prepareWorkspace` was in flight).
   *
   * Only acts when `prepared.created` is true (never touches a workspace that
   * was merely reused/reopened from an existing record) and never overwrites a
   * different workspace already adopted by another transition. Terminal pairs
   * register it as `ended` so `sweepWorkspaces` reclaims it safely; active or
   * queued pairs register it as `active` so a later retry reuses it (or a
   * subsequent cancel ends it cleanly).
   */
  reconcileUncommittedWorkspace(
    project: string,
    taskId: string,
    prepared: { ok: true; workspace?: TaskPairWorkspace; created?: boolean; dependencyUpdate?: TaskPairDependencyUpdate },
    now: number,
  ): void {
    if (!prepared.created || !prepared.workspace) return;
    const store = getTaskPairStore();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = store.getPair(project, taskId);
      if (!fresh) {
        logger.warn({ project, taskId, path: prepared.workspace.path }, 'task-pair: uncommitted workspace has no pair record to attach to');
        return;
      }
      const existing = fresh.state.workspace;
      if (existing && existing.status !== 'removed') {
        if (existing.path !== prepared.workspace.path) {
          logger.warn(
            { project, taskId, existingPath: existing.path, uncommittedPath: prepared.workspace.path },
            'task-pair: uncommitted workspace differs from already-adopted workspace; leaving both untouched',
          );
          return;
        }
        // Only update a same-path record when it is still an uncommitted /
        // pending-reverify workspace for this pair so an interrupted replacement
        // (e.g. A -> C followed by a second pause/cancel) persists the actual
        // prepared base instead of leaving stale A in SQLite. Never overwrite an
        // already-dispatched working workspace.
        if (!existing.pendingDispatchReverify && !queuedWorktreeNeedsBaseReverify(fresh.state)) {
          return;
        }
      }
      const needsReverify = prepared.workspace.kind === 'worktree' && Boolean(
        prepared.dependencyUpdate
        || fresh.state.requestedBaseCommit
        || fresh.state.scheduling?.dependsOn.length
        || fresh.state.scheduling?.resolvedDependencyBase
        || fresh.state.scheduling?.resolvedDependencySources?.length,
      );
      const workspace: TaskPairWorkspace = isTerminalTaskPairStatus(fresh.state.status)
        ? { ...prepared.workspace, status: 'ended', endedAt: now, pendingDispatchReverify: undefined }
        : {
            ...prepared.workspace,
            status: 'active',
            ...(needsReverify ? { pendingDispatchReverify: true } : {}),
          };
      try {
        store.savePair(project, { ...fresh.state, workspace }, { expectedRevision: fresh.revision });
        return;
      } catch {
        // Concurrent revision bump; re-read and re-classify (e.g. queued -> cancelled).
      }
    }
    logger.warn({ project, taskId, path: prepared.workspace.path }, 'task-pair: failed to attach uncommitted workspace after revision retries');
  }

  async ensureWorkspace(project: string, taskId: string): Promise<TaskPairState | undefined> {
    const store = getTaskPairStore();
    const currentStored = store.getPair(project, taskId);
    const current = currentStored?.state;
    if (!current || !current.executor || isTerminalTaskPairStatus(current.status)) return current;
    // workspace=none: nothing is created, on disk or in the pair record. Never provisioned later either.
    if (current.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return current;
    if (current.workspace && current.workspace.status !== 'removed') {
      // The brief that follows an executor change carries the path itself, so
      // the move needs no separate notice here.
      await this.settleWorkspaceOwner(project, taskId, { notify: false });
      const fresh = store.getPair(project, taskId);
      if (!fresh || isTerminalTaskPairStatus(fresh.state.status)) return fresh?.state;
      const existing = fresh.state.workspace;
      if (!existing || existing.status === 'active') return fresh.state;
      const { endedAt: _endedAt, keptReason: _keptReason, strippedAt: _strippedAt, stripVersion: _stripVersion, ...workspace } = existing;
      // A reopen starts a fresh retention window; the next terminal transition
      // must not inherit the previous terminal timestamp or keep reason.
      const reopened: TaskPairState = {
        ...fresh.state,
        workspace: { ...workspace, status: 'active', endedAt: undefined, keptReason: undefined, strippedAt: undefined, stripVersion: undefined },
      };
      store.savePair(project, reopened, { expectedRevision: fresh.revision });
      return reopened;
    }
    // Before a new worktree is created: make room from finished pairs if the
    // volume is short. Never blocks provisioning for long or fails it.
    const prepared = await this.prepareWorkspace(project, taskId);
    const latest = store.getPair(project, taskId);
    if (!latest) return undefined;
    if (latest.state.executor !== current.executor || isTerminalTaskPairStatus(latest.state.status)
      || (latest.state.workspace && latest.state.workspace.status !== 'removed')) return latest.state;
    if (!prepared.ok || !prepared.workspace) return latest.state;
    const now = Date.now();
    const next: TaskPairState = {
      ...latest.state,
      workspace: prepared.workspace,
    };
    const saved = store.savePair(project, next, {
      expectedRevision: latest.revision,
      ...(prepared.dependencyUpdate ? { resolvedDependencyUpdate: { ...prepared.dependencyUpdate, at: now } } : {}),
    });
    if (prepared.created && prepared.nonGit) {
      await this.notifyNonGitWorkspaceProvisioned(project, saved.state, prepared.nonGit, prepared.brainNotice);
    }
    return saved.state;
  }

  /**
   * Repair pass: a started, open pair that has no workspace gets one now, and its
   * participants are told where it is; when it cannot be created, Brain hears
   * about it once. Legacy-imported pairs keep their own worktrees and are left alone.
   */
  async provisionMissingWorkspace(project: string, taskId: string): Promise<void> {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.legacyTaskId || !stored.state.executor || stored.state.workspace) return;
    if (stored.state.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return;
    if (!TASK_PAIR_WORKSPACE_REPAIR_STATUSES.includes(stored.state.status)) return;
    const pair = await this.ensureWorkspace(project, taskId);
    const workspace = pair?.workspace;
    if (pair && workspace) {
      const latest = store.getPair(project, taskId);
      if (latest?.state.workspaceRecoveryEscalatedAt) store.savePair(project, { ...latest.state, workspaceRecoveryEscalatedAt: undefined, updatedAt: Date.now() }, { expectedRevision: latest.revision });
      this.#recordWorkspaceEvent(project, pair, TASK_PAIR_WORKSPACE_EFFECTS.PROVISIONED_LATE, { path: workspace.path, kind: workspace.kind }, {}, true);
      const notice = `${pair.taskId} had no workspace when it started. Its workspace is now ready at ${workspace.path}. Work and commit there; if you began elsewhere, move that work into it.`;
      if (pair.executor) await sendTaskPairMessage(pair.executor, pair.taskId, 'workspace-provisioned', notice);
      if (pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR) await sendTaskPairMessage(pair.auditor, pair.taskId, 'workspace-provisioned', notice);
      return;
    }
    const latest = store.getPair(project, taskId);
    if (!latest || latest.state.workspace || latest.state.workspaceRecoveryEscalatedAt) return;
    const result = await sendTaskPairMessage(latest.state.brain, taskId, 'brain-workspace-unprovisioned', `${taskId} is ${latest.state.status} but has no workspace and the daemon could not create one. Check the project directory and disk space, or provide a workspace; this notice is sent once.`);
    if (result === 'sent' || result === 'queued' || result === 'skipped_pending') {
      const current = store.getPair(project, taskId);
      if (current) store.savePair(project, { ...current.state, workspaceRecoveryEscalatedAt: Date.now(), updatedAt: Date.now() }, { expectedRevision: current.revision });
    }
  }

  /**
   * The pair ended: its workspace starts the retention period (the sweep
   * removes it later), and a deliverable named on DONE is copied into the
   * project directory and shown to the user.
   */
  async endWorkspace(project: string, taskId: string, now: number): Promise<void> {
    await this.#endWorkspaceRetention(project, taskId, now);
    await this.#cleanupClosedWorkspace(project, taskId, now);
  }

  async #cleanupClosedWorkspace(project: string, taskId: string, now: number): Promise<void> {
    let shouldSweep = false;
    await runWithTaskPairWorkspaceCleanup(project, taskId, async () => {
      const preRefresh = getTaskPairStore().getPair(project, taskId)?.state;
      if (
        preRefresh?.status === 'done'
        && preRefresh.workspace?.kind === 'worktree'
        && preRefresh.workspace.status !== 'removed'
        && (!preRefresh.material?.head || !preRefresh.workspace.lastHead)
      ) {
        await refreshTaskPairWorkspaceHead(project, taskId, { allowTerminal: true });
        await awaitTaskPairWorktreeProbes(project, taskId);
      }
      // A non-git project's pair brings its work into the project first (git_init: merge; cow: checked copy-back).
      await this.finishNonGitWorkspace(project, taskId);
      // Defense-in-depth drain before stripping/sweeping so our own
      // `git -C <worktree>` subprocesses never trip active-process checks.
      await awaitTaskPairWorktreeProbes(project, taskId);
      // After the deliverable copy: an `output=` path may live inside a directory
      // that is about to be stripped.
      const stripped = await this.#stripClosedWorkspace(project, taskId);
      // CANCEL keeps its existing first-sweep semantics. If hygiene could not
      // complete, leave the workspace for the normal retry path rather than
      // allowing the immediate removal pass to skip that safety signal.
      const latestStored = getTaskPairStore().getPair(project, taskId);
      const latest = latestStored?.state;
      shouldSweep = Boolean(stripped && latest?.status === 'done' && !latest.workspace?.nonGit);
    });
    if (!shouldSweep) return;
    // Run outside the per-pair cleanup lock to keep lock ordering strictly
    // acyclic (`#sweepTail -> pairLock`, never `pairLock -> #sweepTail`) and
    // prevent `#stripBacklogInBackground()` from inheriting this pair's token.
    // A terminal transition is already serialized through the pair store. Run
    // one bounded, fail-safe sweep now so clean merged worktrees do not wait
    // for the hourly scheduler. Dirty/unmerged/locked/unknown workspaces still
    // go through the same release gate and remain retained.
    await this.sweepWorkspaces(now, { force: true, announceKept: false });
  }

  async #endWorkspaceRetention(project: string, taskId: string, now: number): Promise<void> {
    const store = getTaskPairStore();
    const pairStored = store.getPair(project, taskId);
    const pair = pairStored?.state;
    // Ending is scheduled after the marker is persisted.  A Brain can reopen
    // the pair before this asynchronous continuation runs; never apply the
    // old terminal transition to that new open state.
    if (!pair || !isTerminalTaskPairStatus(pair.status) || pair.updatedAt !== now) return;
    try {
      let next = pair;
      if (pair.workspace && pair.workspace.status !== 'removed') {
        next = { ...pair, workspace: { ...pair.workspace, status: 'ended', endedAt: now } };
        store.savePair(project, next, { expectedRevision: pairStored?.revision });
      }
      if (next.status !== 'done' || !next.output) return;
      const beforeCopy = store.getPair(project, taskId)?.state;
      if (!beforeCopy || !isTerminalTaskPairStatus(beforeCopy.status)
        || beforeCopy.updatedAt !== now || beforeCopy.workspace?.endedAt !== now) return;
      const copied = await copyTaskPairOutput(next);
      // Reopening can happen while the copy is in flight.  Do not publish a
      // stale workspace event or notify Brain for a newer pair generation.
      const latestStored = store.getPair(project, taskId);
      const latest = latestStored?.state;
      if (!latest || !isTerminalTaskPairStatus(latest.status)
        || latest.updatedAt !== now || latest.workspace?.endedAt !== now) return;
      const effect = copied.ok ? TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_SAVED : TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_FAILED;
      this.#recordWorkspaceEvent(project, latest, effect, {
        output: next.output.path,
        ...(copied.ok ? { dest: copied.dest } : { reason: copied.reason }),
      }, copied.ok ? { outputPath: copied.dest } : { outputError: copied.reason }, !copied.ok);
      if (!copied.ok) await sendTaskPairMessage(latest.brain, taskId, 'brain-output-failed', buildOutputFailedLine(latest, copied.reason));
    } catch (error) {
      logger.warn({ err: error, taskId }, 'task-pair: ending the workspace failed');
    }
  }

  #nonGitLocks = new Map<string, Promise<unknown>>();

  #withNonGitLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#nonGitLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.#nonGitLocks.set(key, next);
    void next.finally(() => { if (this.#nonGitLocks.get(key) === next) this.#nonGitLocks.delete(key); }).catch(() => undefined);
    return next;
  }

  /**
   * DONE on a non-git project's pair: bring its work into the project. git_init: merge the pair branch into the project's
   * branch (refusing files with uncommitted user edits). cow: copy the changed files back (refusing files the project changed
   * since the clone; overwritten files backed up). in_place: nothing to do (the edits are already there). Idempotent and
   * retried by the hourly sweep while it is refused; Brain is told each time the outcome changes, never on a repeat.
   */
  async finishNonGitWorkspace(project: string, taskId: string): Promise<void> {
    const store = getTaskPairStore();
    const pairStored = store.getPair(project, taskId);
    const pair = pairStored?.state;
    const workspace = pair?.workspace;
    const nonGit = workspace?.nonGit;
    if (!pair || !workspace || !nonGit || pair.status !== 'done' || (nonGit.mode !== 'git_init' && nonGit.mode !== 'cow') || workspace.status === 'removed') return;
    const previous = nonGit.applyBack?.status;
    if (previous === 'applied' || previous === 'noop' || previous === 'undone') return;
    await this.#withNonGitLock(`${nonGit.mode}:${nonGit.projectRoot}`, async () => {
      const again = store.getPair(project, taskId)?.state;
      if (!again?.workspace?.nonGit || again.status !== 'done') return;
      const before = again.workspace.nonGit.applyBack;
      if (before && (before.status === 'applied' || before.status === 'noop' || before.status === 'undone')) return;
      this.#saveApplyBack(project, taskId, { status: 'applying', at: Date.now() });
      let outcome: { status: 'applied' | 'noop' | 'conflict' | 'failed'; files: string[]; detail?: string };
      try {
        if (nonGit.mode === 'git_init') {
          const merged = await mergePairIntoProject(nonGit.projectRoot, workspace.path, taskId);
          outcome = merged.status === 'merged' ? { status: 'applied', files: merged.files, detail: merged.fastForward ? 'fast-forward' : 'merge commit' }
            : merged.status === 'noop' ? { status: 'noop', files: [], detail: merged.detail }
              : merged.status === 'failed' ? { status: 'failed', files: [], detail: merged.detail }
                : { status: 'conflict', files: merged.files, detail: merged.detail };
        } else {
          // An apply that a restart cut short is rolled back first; then it runs again from the exact pre-apply state.
          if (await hasUnfinishedApplyBack(workspace.path)) await rollbackApplyBack(workspace.path);
          const applied = await applyBackCow(workspace.path);
          outcome = applied.status === 'applied' ? { status: 'applied', files: applied.files, ...(applied.deleted.length ? { detail: `${applied.deleted.length} deleted` } : {}) }
            : applied.status === 'noop' ? { status: 'noop', files: [] }
              : applied.status === 'conflict' ? { status: 'conflict', files: applied.conflicts.map((conflict) => `${conflict.path} (${conflict.reason})`) }
                : { status: 'failed', files: applied.files, detail: `${applied.detail}${applied.rolledBack ? ' (rolled back)' : ' (rollback incomplete)'}` };
        }
      } catch (error) {
        outcome = { status: 'failed', files: [], detail: error instanceof Error ? error.message : 'unexpected error' };
      }
      const repeat = before?.status === outcome.status && (before.files ?? []).join('\n') === outcome.files.join('\n');
      this.#saveApplyBack(project, taskId, { status: outcome.status, files: outcome.files, at: Date.now() });
      if (repeat && outcome.status !== 'applied') return; // a refused merge retried by the sweep: no second notice for the same thing
      const latestStored = store.getPair(project, taskId);
      const latest = latestStored?.state;
      if (!latest) return;
      const effect = outcome.status === 'applied' ? TASK_PAIR_WORKSPACE_EFFECTS.APPLY_BACK_APPLIED
        : outcome.status === 'noop' ? TASK_PAIR_WORKSPACE_EFFECTS.APPLY_BACK_NOOP
          : outcome.status === 'conflict' ? TASK_PAIR_WORKSPACE_EFFECTS.APPLY_BACK_CONFLICT : TASK_PAIR_WORKSPACE_EFFECTS.APPLY_BACK_FAILED;
      this.#recordWorkspaceEvent(project, latest, effect, { mode: nonGit.mode, files: String(outcome.files.length) }, {}, outcome.status === 'conflict' || outcome.status === 'failed');
      await sendTaskPairMessage(
        latest.brain, taskId, TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
        buildNonGitFinishLine(latest, nonGit.mode === 'git_init' ? 'git_init' : 'cow', outcome),
        undefined,
        [{ project, taskId, epoch: latest.scheduling?.epoch ?? 0 }],
      );
    });
  }

  #saveApplyBack(project: string, taskId: string, applyBack: NonNullable<NonNullable<TaskPairState['workspace']>['nonGit']>['applyBack']): void {
    const store = getTaskPairStore();
    const latestStored = store.getPair(project, taskId);
    const latest = latestStored?.state;
    if (!latest?.workspace?.nonGit) return;
    store.savePair(project, { ...latest, workspace: { ...latest.workspace, nonGit: { ...latest.workspace.nonGit, applyBack } } }, { expectedRevision: latestStored?.revision });
  }

  /** Undo a copy-back from its backup (cow only: a git_init merge is undone with git). Files the user changed since are left alone. */
  async undoNonGitApply(project: string, taskId: string): Promise<{ ok: boolean; detail: string; skipped?: string[] }> {
    const store = getTaskPairStore();
    const pairStored = store.getPair(project, taskId);
    const pair = pairStored?.state;
    const nonGit = pair?.workspace?.nonGit;
    if (!pair?.workspace || !nonGit || nonGit.mode !== 'cow') return { ok: false, detail: 'only a COW workspace has a backup to undo from (a merged git_init pair is undone with git revert)' };
    if (nonGit.applyBack?.status !== 'applied') return { ok: false, detail: `nothing to undo (apply-back status ${nonGit.applyBack?.status ?? 'none'})` };
    const result = await this.#withNonGitLock(`cow:${nonGit.projectRoot}`, () => undoApplyBack(pair.workspace!.path));
    this.#saveApplyBack(project, taskId, { status: 'undone', files: result.restored.concat(result.removed), at: Date.now() });
    const latest = store.getPair(project, taskId)?.state ?? pair;
    this.#recordWorkspaceEvent(project, latest, TASK_PAIR_WORKSPACE_EFFECTS.APPLY_BACK_UNDONE, { restored: String(result.restored.length), removed: String(result.removed.length) }, {}, result.skipped.length > 0);
    return { ok: result.ok, detail: `restored ${result.restored.length}, removed ${result.removed.length}${result.skipped.length ? `, left alone ${result.skipped.length} (changed since)` : ''}`, skipped: result.skipped.map((entry) => entry.path) };
  }

  /** After a restart (and hourly): finish or retry the copy-back / merge of every finished non-git pair that has not landed. */
  async #resumeNonGitFinishes(): Promise<void> {
    const store = getTaskPairStore();
    for (const stored of store.listEndedWorkspacePairs()) {
      const nonGit = stored.state.workspace?.nonGit;
      if (!nonGit || (nonGit.mode !== 'git_init' && nonGit.mode !== 'cow') || stored.state.status !== 'done') continue;
      const status = nonGit.applyBack?.status;
      if (status === 'applied' || status === 'noop' || status === 'undone') continue;
      await this.finishNonGitWorkspace(stored.project, stored.state.taskId);
    }
  }

  #lastSweepAt = 0;
  #sweepTail: Promise<void> = Promise.resolve();

  /** The retention event itself, so a restart cannot re-arm a delivered notice and a later pair/retention event cannot inherit its suppression. */
  #workspaceKeptKey(pair: TaskPairState, reason: string): string {
    const workspace = pair.workspace!;
    return `${workspace.path}\u0000${workspace.endedAt ?? pair.updatedAt}\u0000${reason}\u0000${TASK_PAIR_WORKSPACE_KEPT_NOTICE_VERSION}`;
  }

  /** Has this kept workspace still to be announced (never delivered, attempts left, retry interval over)? */
  #workspaceKeptNoticeDue(project: string, pair: TaskPairState, now: number, reason: string): boolean {
    if (!pair.workspace) return false;
    const current = getTaskPairStore().getPair(project, pair.taskId);
    if (!current) return false;
    if (current.state.integrationDismissedAt !== undefined) return false;
    const previous = current.liveness;
    const same = previous.workspaceKeptReminderKey === this.#workspaceKeptKey(pair, reason);
    if (same && previous.workspaceKeptReminderDeliveredAt !== undefined) return false;
    if ((same ? (previous.workspaceKeptReminderCount ?? 0) : 0) >= TASK_PAIR_WORKSPACE_KEPT_REMINDER_MAX_ATTEMPTS) return false;
    return !(same && previous.workspaceKeptReminderLastAt !== undefined
      && now - previous.workspaceKeptReminderLastAt < TASK_PAIR_WORKSPACE_KEPT_REMINDER_RETRY_MS);
  }

  /**
   * Deliver one retained-workspace notice, with bounded retry when the Brain was offline/unreadable. What to do with
   * the workspace is Brain's judgement for this task: the message carries what it needs and lists the options.
   */
  async #notifyWorkspaceKept(
    project: string,
    pair: TaskPairState,
    now: number,
    reason: string,
    branchPatchCache?: TaskPairBranchPatchCache,
  ): Promise<void> {
    if (!this.#workspaceKeptNoticeDue(project, pair, now, reason)) return;
    const store = getTaskPairStore();
    const previous = store.getPair(project, pair.taskId)!.liveness;
    const key = this.#workspaceKeptKey(pair, reason);
    const same = previous.workspaceKeptReminderKey === key;
    const count = same ? (previous.workspaceKeptReminderCount ?? 0) : 0;
    const detail = await describeKeptTaskPairWorkspace(pair, branchPatchCache ? { branchPatchCache } : undefined).catch(() => ({}));
    const result = await sendTaskPairMessage(pair.brain, pair.taskId, TASK_PAIR_WORKSPACE_KEPT_REASON, buildWorkspaceKeptLine(pair, reason, { now, ...detail }));
    const delivered = result === 'sent' || result === 'queued' || result === 'skipped_pending';
    store.saveLiveness(project, pair.taskId, {
      ...store.getPair(project, pair.taskId)?.liveness ?? previous,
      workspaceKeptReminderKey: key,
      workspaceKeptReminderCount: count + 1,
      workspaceKeptReminderLastAt: now,
      ...(delivered ? { workspaceKeptReminderDeliveredAt: now } : { workspaceKeptReminderDeliveredAt: undefined }),
    });
  }

  /**
   * Announce the workspaces this sweep kept, without flooding Brain. Each is a decision for Brain, so each keeps its
   * own message -- but a sweep sends a Brain at most MAX_PER_SWEEP of them, and none while MAX_OUTSTANDING announced
   * ones are still open (a Brain that has not acted on those is not given more). The rest wait for later sweeps and
   * are summarised in one message, at most once a day.
   */
  async #announceKeptWorkspaces(
    kept: ReadonlyArray<{ project: string; pair: TaskPairState; reason: string }>,
    now: number,
    branchPatchCache?: TaskPairBranchPatchCache,
  ): Promise<void> {
    if (kept.length === 0) return;
    const store = getTaskPairStore();
    const groups = new Map<string, { project: string; brain: string; items: Array<{ pair: TaskPairState; reason: string }> }>();
    for (const entry of kept) {
      if (!this.#workspaceKeptNoticeDue(entry.project, entry.pair, now, entry.reason)) continue;
      const key = `${entry.project}\u0000${entry.pair.brain}`;
      const group = groups.get(key) ?? { project: entry.project, brain: entry.pair.brain, items: [] };
      group.items.push({ pair: entry.pair, reason: entry.reason });
      groups.set(key, group);
    }
    const endedAt = (pair: TaskPairState): number => pair.workspace?.endedAt ?? pair.updatedAt;
    for (const group of groups.values()) {
      const open = store.listEndedWorkspacePairs().filter((stored) => {
        const workspace = stored.state.workspace;
        return stored.project === group.project && stored.state.brain === group.brain && workspace?.status === 'kept'
          && stored.state.integrationDismissedAt === undefined
          && stored.liveness.workspaceKeptReminderDeliveredAt !== undefined
          && stored.liveness.workspaceKeptReminderKey?.endsWith(`\u0000${TASK_PAIR_WORKSPACE_KEPT_NOTICE_VERSION}`) === true;
      });
      const allowance = Math.max(0, Math.min(TASK_PAIR_WORKSPACE_KEPT_MAX_PER_SWEEP, TASK_PAIR_WORKSPACE_KEPT_MAX_OUTSTANDING - open.length));
      const due = group.items.sort((a, b) => endedAt(a.pair) - endedAt(b.pair));
      for (const item of due.slice(0, allowance)) await this.#notifyWorkspaceKept(group.project, item.pair, now, item.reason, branchPatchCache);
      const deferred = due.slice(allowance);
      if (deferred.length === 0) continue;
      const metaKey = taskPairWorkspaceKeptDigestMetaKey(group.project, group.brain);
      const last = Number(store.getMeta(metaKey));
      if (Number.isFinite(last) && last > 0 && now - last < TASK_PAIR_WORKSPACE_KEPT_DIGEST_INTERVAL_MS) continue;
      const result = await sendTaskPairMessage(group.brain, TASK_PAIR_WORKSPACE_KEPT_DIGEST_TASK_ID, TASK_PAIR_WORKSPACE_KEPT_DIGEST_REASON, buildWorkspaceKeptDigestLine({
        deferred: deferred.map((item) => ({
          taskId: item.pair.taskId, title: item.pair.title, reason: item.reason, endedDays: Math.max(0, Math.floor((now - endedAt(item.pair)) / (24 * 60 * 60_000))),
        })),
        announcedOpen: open.map((stored) => ({ taskId: stored.state.taskId, title: stored.state.title })),
        maxListed: TASK_PAIR_WORKSPACE_KEPT_DIGEST_MAX_LISTED,
      }), undefined, undefined, due.map((item) => ({ project: group.project, taskId: item.pair.taskId })));
      if (result === 'sent' || result === 'queued' || result === 'skipped_pending') store.setMeta(metaKey, String(now));
    }
  }

  /**
   * Remove safe terminal workspaces: DONE pairs wait out the retention
   * period, while CANCEL pairs are eligible on the first sweep. A worktree
   * that still holds unsaved work is kept (Brain is told once) and retried on
   * later sweeps. Runs at most hourly unless forced.
   */
  async sweepWorkspaces(now: number, options: { force?: boolean; announceKept?: boolean } = {}): Promise<void> {
    if (!options.force && now - this.#lastSweepAt < 60 * 60_000) return;
    this.#lastSweepAt = now;
    const run = this.#sweepTail.then(() => this.#runSweepWorkspaces(now, options));
    this.#sweepTail = run.then(() => undefined, () => undefined);
    await run;
  }

  async #runSweepWorkspaces(now: number, options: { force?: boolean; announceKept?: boolean } = {}): Promise<void> {
    const store = getTaskPairStore();
    this.#track(this.#resumeNonGitFinishes().catch((error: unknown) => logger.warn({ err: error }, 'task-pair: non-git finish retry failed')));
    const branchPatchCache = createTaskPairBranchPatchCache();
    const endedCandidates = store.listEndedWorkspacePairs();
    for (const stored of endedCandidates) {
      const workspace = stored.state.workspace;
      if (workspace?.kind === 'worktree' && !workspace.nonGit && workspace.base) {
        branchPatchCache.registerWorktreeBase(workspace.path, workspace.base);
      }
    }
    const keptThisSweep: Array<{ project: string; pair: TaskPairState; reason: string }> = [];
    for (const stored of endedCandidates) {
      const pair = stored.state;
      const workspace = pair.workspace;
      if (!workspace || !isTerminalTaskPairStatus(pair.status)) continue;
      // Immediate DONE retention applies only to git worktrees. COW/dir
      // workspaces still need their post-terminal copy-back/undo/conflict
      // evidence window before the normal retention sweep may remove them.
      const retentionMs = taskPairWorkspaceRetentionMs(pair);
      if (now - (workspace.endedAt ?? pair.updatedAt) < retentionMs) continue;
      try {
        const outcome = await this.#releaseEndedWorkspace(stored, now, retentionMs, false, branchPatchCache);
        if (outcome?.kept) keptThisSweep.push(outcome.kept);
      } catch (error) {
        logger.warn({ err: error, taskId: pair.taskId }, 'task-pair: workspace sweep failed');
      }
    }
    if (options.announceKept !== false) {
      try {
        await this.#announceKeptWorkspaces(keptThisSweep, now, branchPatchCache);
      } catch (error) {
        logger.warn({ err: error }, 'task-pair: kept-workspace announcement failed');
      }
    }
    // Pairs that ended before stripping existed, or whose strip failed or was
    // interrupted by a restart, are stripped now -- in the background, after
    // this sweep's git inspections finish so our own child git processes never
    // trip the per-entry active-process check.
    this.#stripBacklogInBackground();
    // Periodic backstop: wake the supervision worktree GC scheduler for ended-pair projects
    // even when no pair ever hit `firstKeep`, so legacy `asg_*` and orphan `pair_*` shells
    // continue to be reclaimed automatically.
    if (!options.force) {
      const gcProjects = new Set<string>(endedCandidates.map((stored) => stored.project));
      const allSessions = listSessions();
      for (const session of allSessions) {
        const name = resolveEffectiveProjectName(session, allSessions);
        if (name) gcProjects.add(name);
      }
      if (gcProjects.size > 0) {
        try {
          const { getSupervisionTaskRegistry } = await import('../supervision-state-store.js');
          const registry = getSupervisionTaskRegistry();
          for (const project of gcProjects) registry.requestWorktreeGc(project, now);
        } catch (error) {
          logger.debug({ err: error }, 'task-pair: periodic worktree gc wake skipped');
        }
      }
    }
  }

  /**
   * Release one ended pair's workspace now (its retention, or the caller's minimum age, has elapsed) and record the outcome. The ONE
   * implementation of the safety rules: the hourly sweep and the on-demand gc both come through here, so a worktree that still holds
   * unsaved work or commits no branch has is kept either way. `dryRun` decides exactly the same but removes and records nothing.
   */
  async #releaseEndedWorkspace(
    stored: StoredTaskPair,
    now: number,
    retentionMs: number,
    dryRun: boolean,
    branchPatchCache?: TaskPairBranchPatchCache,
  ): Promise<{ released: TaskPairWorkspaceRelease; kept?: { project: string; pair: TaskPairState; reason: string } } | undefined> {
    const store = getTaskPairStore();
    const pair = stored.state;
    const workspace = pair.workspace;
    if (!workspace || !isTerminalTaskPairStatus(pair.status)) return undefined;
    return await runWithTaskPairWorkspaceCleanup(stored.project, pair.taskId, async () => {
      const refreshed = store.getPair(stored.project, pair.taskId)?.state;
      if (!refreshed?.workspace || !isTerminalTaskPairStatus(refreshed.status)
        || refreshed.workspace.status === 'removed'
        || refreshed.workspace.endedAt !== workspace.endedAt) return undefined;
      const releaseDeps = {
        now,
        ...(dryRun ? { dryRun: true } : {}),
        ...(branchPatchCache ? { branchPatchCache } : {}),
        beforeRemove: () => {
          const currentStored = store.getPair(stored.project, pair.taskId);
          const current = currentStored?.state;
          return Boolean(current?.workspace
            && (current.workspace.status === 'ended' || current.workspace.status === 'kept')
            && isTerminalTaskPairStatus(current.status)
            && current.workspace.endedAt === workspace.endedAt
            && now - (current.workspace.endedAt ?? current.updatedAt) >= retentionMs);
        },
      };
      const released = await releaseTaskPairWorkspace(refreshed, releaseDeps);
      if (dryRun || released.action === 'absent' || released.action === 'skipped') return { released };
      const latestStored = store.getPair(stored.project, pair.taskId);
      const latest = latestStored?.state;
      if (!latest?.workspace || latest.workspace.path !== workspace.path || latest.workspace.endedAt !== workspace.endedAt) return { released };
      if (!latest.workspace || !isTerminalTaskPairStatus(latest.status)) return { released };
      const firstKeep = released.action === 'kept' && latest.workspace.status !== 'kept';
      const next: TaskPairState = {
        ...latest,
        workspace: released.action === 'kept'
          ? { ...latest.workspace, status: 'kept', keptReason: released.reason }
          : { ...latest.workspace, status: 'removed' },
      };
      store.savePair(stored.project, next, { expectedRevision: latestStored?.revision });
      if (released.action === 'removed') {
        this.#recordWorkspaceEvent(stored.project, next, TASK_PAIR_WORKSPACE_EFFECTS.REMOVED, { path: workspace.path }, {}, false);
      } else if (firstKeep) {
        this.#recordWorkspaceEvent(stored.project, next, TASK_PAIR_WORKSPACE_EFFECTS.KEPT, { path: workspace.path, reason: released.reason }, {}, true);
        // The worktree GC backstop removes it too once the work is saved.
        const { getSupervisionTaskRegistry } = await import('../supervision-state-store.js');
        getSupervisionTaskRegistry().requestWorktreeGc(stored.project);
      }
      return released.action === 'kept' ? { released, kept: { project: stored.project, pair: next, reason: released.reason } } : { released };
    });
  }

  /**
   * On-demand cleanup of the workspaces of pairs that have ENDED (done / cancelled), without changing the safety gates.
   * Open pairs are never listed. The checks are the sweep's own (a worktree with uncommitted or untracked files, commits no branch
   * has, a lock, or a non-git pair whose work has not landed is kept and the reason is returned). `dryRun` (the default of the MCP
   * tool) removes nothing. At most `limit` pairs are examined per call, oldest end first.
   */
  async gcWorkspaces(
    project: string,
    brain: string,
    options: { dryRun: boolean; minAgeMs: number; now?: number; limit?: number },
  ): Promise<TaskPairWorkspaceGcEntry[]> {
    const now = options.now ?? Date.now();
    const limit = Math.max(1, options.limit ?? 50);
    const store = getTaskPairStore();
    const candidates = store.listEndedWorkspacePairs()
      .filter((stored) => stored.project === project && stored.state.brain === brain && stored.state.workspace && isTerminalTaskPairStatus(stored.state.status))
      .sort((a, b) => (a.state.workspace!.endedAt ?? a.state.updatedAt) - (b.state.workspace!.endedAt ?? b.state.updatedAt))
      .slice(0, limit);
    const branchPatchCache = createTaskPairBranchPatchCache();
    for (const stored of candidates) {
      const workspace = stored.state.workspace;
      if (workspace?.kind === 'worktree' && !workspace.nonGit && workspace.base) {
        branchPatchCache.registerWorktreeBase(workspace.path, workspace.base);
      }
    }
    const evaluateCandidate = async (stored: StoredTaskPair): Promise<TaskPairWorkspaceGcEntry> => {
      const pair = stored.state;
      const workspace = pair.workspace!;
      const endedAt = workspace.endedAt ?? pair.updatedAt;
      const base = { taskId: pair.taskId, title: pair.title ?? null, status: pair.status, kind: workspace.kind, path: workspace.path, endedAt };
      const retentionMs = taskPairWorkspaceRetentionMs(pair, options.minAgeMs, { explicitMinAgeMs: options.minAgeMs });
      if (now - endedAt < retentionMs) return { ...base, action: 'too_recent' };
      try {
        const outcome = await this.#releaseEndedWorkspace(stored, now, retentionMs, options.dryRun, branchPatchCache);
        const released = outcome?.released;
        if (!released) return { ...base, action: 'absent' };
        return released.action === 'kept'
          ? { ...base, action: 'kept', reason: released.reason }
          : { ...base, action: released.action === 'removed' ? (options.dryRun ? 'would_remove' : 'removed') : released.action };
      } catch (error) {
        logger.warn({ err: error, taskId: pair.taskId }, 'task-pair: workspace gc failed');
        const detail = (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
        return { ...base, action: 'failed', ...(detail ? { detail } : {}) };
      }
    };
    if (!options.dryRun || candidates.length <= 1) {
      const entries: TaskPairWorkspaceGcEntry[] = [];
      for (const stored of candidates) entries.push(await evaluateCandidate(stored));
      return entries;
    }
    const entries = new Array<TaskPairWorkspaceGcEntry>(candidates.length);
    const workerCount = Math.min(8, candidates.length);
    let nextIndex = 0;
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= candidates.length) return;
        entries[idx] = await evaluateCandidate(candidates[idx]!);
      }
    }));
    return entries;
  }

  /**
   * A definite "head is not a descendant of the round base": besides
   * withholding the audit relay, hold PASS on the pair itself (persisted, so a
   * restart keeps it) until a fresh READY replaces the material. A separate
   * state field rather than clearing pair.material: the "no material -> no
   * verdict" rule would also block the auditor's REWORK, which must stay
   * possible, and a new pair flag would have to be threaded through every
   * flag enumeration. Re-read first: a newer READY may already have replaced
   * the material while git was running.
   */
  #holdMaterialOutsideBase(project: string, pair: TaskPairState, head: string, base: string): void {
    const store = getTaskPairStore();
    const latestStored = store.getPair(project, pair.taskId);
    const latest = latestStored?.state;
    if (!latest || latest.status !== 'in_audit' || latest.materialHold) return;
    if (!latest.material?.head || !sameTaskPairCommit(latest.material.head, head)) return;
    const at = Date.now();
    const next: TaskPairState = { ...latest, materialHold: { reason: 'round_base_not_ancestor', head, base, at }, updatedAt: at };
    store.savePair(project, next, { expectedRevision: latestStored?.revision });
    const eventId = `material:${pair.taskId}:${TASK_PAIR_MATERIAL_HELD_EFFECT}:${at}`;
    store.recordEvent({
      id: eventId, project, taskId: pair.taskId, writer: 'daemon', role: 'daemon', verb: TASK_PAIR_MATERIAL_EVENT_VERB,
      attrs: { head, base }, effect: TASK_PAIR_MATERIAL_HELD_EFFECT, unusual: true, source: 'heartbeat', fromStatus: next.status, toStatus: next.status, at,
    });
    emitTaskPairDaemonEvent(next, {
      eventId, verb: TASK_PAIR_MATERIAL_EVENT_VERB, effect: TASK_PAIR_MATERIAL_HELD_EFFECT, source: 'heartbeat', fromStatus: next.status, toStatus: next.status, unusual: true,
    });
  }

  #stripBacklogRun?: Promise<void>;

  #stripBacklogInBackground(): void {
    if (this.#stripBacklogRun) return;
    const run = (async () => {
      const store = getTaskPairStore();
      for (const stored of store.listEndedWorkspacePairs()) {
        const ws = stored.state.workspace;
        if (ws?.strippedAt !== undefined && (ws.stripVersion ?? 0) >= TASK_PAIR_HEAVY_STRIP_VERSION) continue;
        await this.#stripClosedWorkspace(stored.project, stored.state.taskId);
      }
    })().catch((error: unknown) => logger.warn({ err: error }, 'task-pair: workspace strip backlog failed'))
      .finally(() => { if (this.#stripBacklogRun === run) this.#stripBacklogRun = undefined; });
    this.#stripBacklogRun = run;
    this.#track(run);
  }

  /**
   * A finished pair's rebuildable, git-ignored heavy directories go at once
   * (node_modules, build outputs); its commits, tracked files and uncommitted
   * work stay for the retention sweep to judge. Returns true when it stripped.
   * An open or reopened pair is never touched: eligibility is re-read before
   * every directory.
   */
  async #stripClosedWorkspace(project: string, taskId: string): Promise<boolean> {
    const store = getTaskPairStore();
    const pairStored = store.getPair(project, taskId);
    const pair = pairStored?.state;
    const workspace = pair?.workspace;
    if (!pair || !workspace || (workspace.kind !== 'worktree' && workspace.kind !== 'dir') || !isTerminalTaskPairStatus(pair.status)) return false;
    if (workspace.status !== 'ended' && workspace.status !== 'kept') return false;
    if (workspace.strippedAt !== undefined && (workspace.stripVersion ?? 0) >= TASK_PAIR_HEAVY_STRIP_VERSION) return false;
    if (taskPairWorkspaceIsUnapplied(pair)) return false;
    return await runWithTaskPairWorkspaceCleanup(project, taskId, async () => {
      const endedAt = workspace.endedAt;
      const isStoreEligible = (): boolean => {
        const currentStored = store.getPair(project, taskId);
        const current = currentStored?.state;
        return Boolean(current?.workspace
          && isTerminalTaskPairStatus(current.status)
          && !taskPairWorkspaceIsUnapplied(current)
          && (current.workspace.status === 'ended' || current.workspace.status === 'kept')
          && current.workspace.endedAt === endedAt
          && (current.workspace.strippedAt === undefined || (current.workspace.stripVersion ?? 0) < TASK_PAIR_HEAVY_STRIP_VERSION));
      };
      try {
        const deps = taskPairHygieneDeps();
        const hasProcess = deps.hasProcessInside
          ?? (async (targetPath: string) => (await findProcessesInsidePaths([targetPath])).length > 0);
        // Re-verify active processes AND store eligibility before every single stripped entry.
        const stillEligible = async (): Promise<boolean> => {
          if (!isStoreEligible()) return false;
          if (await hasProcess(workspace.path)) return false;
          return isStoreEligible();
        };
        if (!(await stillEligible())) return false;
        const output = pair.output?.path;
        const keepPaths = [...(deps.keepPaths ?? []), ...(output ? [isAbsolute(output) ? output : resolvePath(workspace.path, output)] : [])];
        // A git worktree strips what git reports as ignored; a plain task directory has no ignore list, so only directories
        // named in the shared heavy list go, never a file.
        const result = workspace.kind === 'dir'
          ? await stripHeavyNamedDirs(workspace.path, { remove: deps.remove, stillEligible, keepPaths })
          : await stripHeavyIgnoredDirs(workspace.path, { ...deps, stillEligible, keepPaths });
        // Unreadable git state: leave it unstripped so a later sweep retries.
        // A directory that could not be removed leaves the pair unstripped, so the next sweep retries it.
        if (!result.ok || result.aborted || result.skipped.some((entry) => entry.reason === 'error' || entry.reason === 'type_changed' || entry.reason === 'tracked' || entry.reason === 'not_ignored') || !isStoreEligible()) return false;
        const latestStored = store.getPair(project, taskId);
        const latest = latestStored?.state;
        if (!latest?.workspace) return false;
        store.savePair(
          project,
          { ...latest, workspace: { ...latest.workspace, strippedAt: Date.now(), stripVersion: TASK_PAIR_HEAVY_STRIP_VERSION } },
          { expectedRevision: latestStored?.revision },
        );
        if (result.removed.length > 0) logger.info({ taskId, removed: result.removed.length }, 'task-pair: stripped finished workspace');
        return true;
      } catch (error) {
        logger.warn({ err: error, taskId }, 'task-pair: workspace strip failed');
        return false;
      }
    });
  }

  #diskRun?: Promise<void>;
  #lastDiskCheckAt = 0;

  /**
   * Free-space guard for the worktree volume. Below the low threshold, finished
   * pairs are stripped oldest first until it recovers; Brain hears one message
   * per threshold crossing (not per heartbeat). Open pairs are never touched.
   * `waitMs` bounds how long the caller waits for the reclaim (0: not at all).
   */
  async checkDiskPressure(now: number, options: { force?: boolean; waitMs?: number } = {}): Promise<void> {
    const waitMs = options.waitMs ?? 0;
    const wait = async (run: Promise<void>): Promise<void> => {
      if (waitMs <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([run, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
      if (timer) clearTimeout(timer);
    };
    if (this.#diskRun) return wait(this.#diskRun);
    if (!options.force && now - this.#lastDiskCheckAt < DISK_CHECK_INTERVAL_MS) return;
    this.#lastDiskCheckAt = now;
    const run = this.#runDiskCheck()
      .catch((error: unknown) => logger.warn({ err: error }, 'task-pair: disk check failed'))
      .finally(() => { if (this.#diskRun === run) this.#diskRun = undefined; });
    this.#diskRun = run;
    this.#track(run);
    return wait(run);
  }

  async #runDiskCheck(): Promise<void> {
    const store = getTaskPairStore();
    const deps = taskPairHygieneDeps();
    const root = deps.worktreesRoot ?? resolveSupervisionWorktreesRoot(process.env);
    const before = await readWorktreeVolumeSpace(root, deps);
    if (!before) return;
    const storedLevel = store.getMeta(TASK_PAIR_DISK_LEVEL_META_KEY);
    const announced: TaskPairDiskLevel = isDiskLevel(storedLevel) ? storedLevel : 'ok';
    const level = classifyDiskLevel(before, announced);
    if (level === 'ok') {
      if (announced !== 'ok') store.setMeta(TASK_PAIR_DISK_LEVEL_META_KEY, 'ok');
      return;
    }
    // Finished pairs only, oldest first. Their eligibility is re-checked per directory.
    const closed = store.listEndedWorkspacePairs()
      .filter((stored) => (stored.state.workspace?.kind === 'worktree' || stored.state.workspace?.kind === 'dir')
        && (stored.state.workspace.strippedAt === undefined || (stored.state.workspace.stripVersion ?? 0) < TASK_PAIR_HEAVY_STRIP_VERSION))
      .sort((a, b) => (a.state.workspace?.endedAt ?? a.state.updatedAt) - (b.state.workspace?.endedAt ?? b.state.updatedAt));
    let after = before;
    const strippedBrains = new Set<string>();
    let strippedPairs = 0;
    for (const stored of closed) {
      if (await this.#stripClosedWorkspace(stored.project, stored.state.taskId)) {
        strippedPairs += 1;
        strippedBrains.add(stored.state.brain);
      }
      const reading = await readWorktreeVolumeSpace(root, deps);
      if (reading) after = reading;
      if (classifyDiskLevel(after, level) === 'ok') break;
    }
    const settled = classifyDiskLevel(after, level);
    // Persist before announcing: a failed send must not repeat next heartbeat.
    store.setMeta(TASK_PAIR_DISK_LEVEL_META_KEY, settled);
    if (diskLevelRank(level) <= diskLevelRank(announced)) return;
    const brains = new Set<string>();
    for (const stored of store.listActivePairs()) if (isPairsEngineProject(stored.project)) brains.add(stored.state.brain);
    if (brains.size === 0) for (const brain of strippedBrains) brains.add(brain);
    const text = buildDiskPressureMessage({
      level, freeBeforeBytes: before.freeBytes, freeAfterBytes: after.freeBytes, totalBytes: before.totalBytes, strippedPairs,
    });
    const pairsByBrain = new Map<string, Array<{ project: string; taskId: string }>>();
    for (const stored of store.listActivePairs()) {
      if (!isPairsEngineProject(stored.project)) continue;
      const list = pairsByBrain.get(stored.state.brain) ?? [];
      list.push({ project: stored.project, taskId: stored.state.taskId });
      pairsByBrain.set(stored.state.brain, list);
    }
    for (const brain of brains) {
      await sendTaskPairMessage(brain, TASK_PAIR_DISK_NOTICE_TASK_ID, 'brain-disk-pressure', text, undefined, undefined, pairsByBrain.get(brain));
    }
  }

  #recordWorkspaceEvent(
    project: string,
    pair: TaskPairState,
    effect: string,
    attrs: Record<string, string>,
    payload: Pick<TaskPairEventPayload, 'outputPath' | 'outputError'>,
    unusual: boolean,
  ): void {
    const at = Date.now();
    const eventId = `workspace:${pair.taskId}:${effect}:${at}`;
    getTaskPairStore().recordEvent({
      id: eventId, project, taskId: pair.taskId, writer: 'daemon', role: 'daemon', verb: TASK_PAIR_WORKSPACE_EVENT_VERB,
      attrs, effect, unusual, source: 'heartbeat', fromStatus: pair.status, toStatus: pair.status, at,
    });
    emitTaskPairDaemonEvent(pair, {
      eventId, verb: TASK_PAIR_WORKSPACE_EVENT_VERB, effect, source: 'heartbeat', fromStatus: pair.status, toStatus: pair.status, unusual, ...payload,
    });
  }

  /** Tell a pair's executor and auditor what the pair is and where the work lives. */
  async briefParticipants(project: string, taskId: string): Promise<void> {
    await this.briefParticipantsWithReceipts(project, taskId);
  }

  /** Deliver the canonical pair briefs and expose per-participant outcomes to
   * structured callers. Existing marker/scheduler callers continue to use the
   * void wrapper above. */
  async briefParticipantsWithReceipts(
    project: string,
    taskId: string,
    roles?: ReadonlySet<TaskPairBriefDelivery['role']>,
  ): Promise<TaskPairBriefDelivery[]> {
    const deliveries: TaskPairBriefDelivery[] = [];
    const epoch = getTaskPairStore().getPair(project, taskId)?.state.scheduling?.epoch ?? 0;
    const bindings = [{ project, taskId, epoch }];
    try {
      const pair = await this.ensureWorkspace(project, taskId);
      if (!pair) return deliveries;
      if (pair.executor && (!roles || roles.has('executor'))) {
        try {
          const status = await sendTaskPairMessage(pair.executor, pair.taskId, 'pair-brief', buildExecutorPairBrief(pair), undefined, bindings);
          deliveries.push({ role: 'executor', target: pair.executor, status });
        } catch (error) {
          logger.warn({ err: error, taskId, role: 'executor' }, 'task-pair: executor brief failed');
          deliveries.push({ role: 'executor', target: pair.executor, status: 'failed' });
        }
      }
      if (pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR && (!roles || roles.has('auditor'))) {
        try {
          const status = await sendTaskPairMessage(pair.auditor, pair.taskId, 'auditor-assigned', buildAuditorAssignmentMessage(pair), undefined, bindings);
          deliveries.push({ role: 'auditor', target: pair.auditor, status });
        } catch (error) {
          logger.warn({ err: error, taskId, role: 'auditor' }, 'task-pair: auditor brief failed');
          deliveries.push({ role: 'auditor', target: pair.auditor, status: 'failed' });
        }
      }
    } catch (error) {
      logger.warn({ err: error, taskId }, 'task-pair: participant brief failed');
      const state = getTaskPairStore().getPair(project, taskId)?.state;
      const recordedRoles = new Set(deliveries.map((d) => d.role));
      if (state?.executor && (!roles || roles.has('executor')) && !recordedRoles.has('executor')) {
        deliveries.push({ role: 'executor', target: state.executor, status: 'failed' });
      }
      if (state?.auditor && state.auditor !== TASK_PAIR_NO_AUDITOR && (!roles || roles.has('auditor')) && !recordedRoles.has('auditor')) {
        deliveries.push({ role: 'auditor', target: state.auditor, status: 'failed' });
      }
    }
    return deliveries;
  }

  /**
   * Enforce the title invariant at every pair entry point. The placeholder is
   * saved synchronously so the task panel never falls back to a raw id. The
   * daemon asks the project's Brain for the title; it never calls a provider
   * itself and never delays dispatch.
   */
  ensureTaskPairTitle(
    project: string,
    taskId: string,
    sourceText: string | undefined,
    _creator?: string,
    options: { mechanicalTitle?: boolean; emitEvent?: boolean } = {},
  ): void {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored) return;
    const source = sourceText?.trim() || `Supervised task ${taskId}`;
    if (isUsableTaskPairTitle(stored.state.title, taskId, source, options.mechanicalTitle === true)) return;
    const locale = brainUiLocale(project);
    const placeholder = locale
      ? taskPairTitlePlaceholder(locale)
      : TASK_PAIR_GENERIC_TITLE_PLACEHOLDERS[1];
    let pair = stored.state;
    if (pair.title !== placeholder) {
      pair = { ...pair, title: placeholder, updatedAt: Date.now() };
      store.savePair(project, pair, { expectedRevision: stored.revision });
      if (options.emitEvent !== false) this.#recordTitleEvent(project, pair, 'title_placeholder');
    }
    // A Brain request must be authored in the owner's UI language.  When the
    // locale has not arrived yet, persist the pending id but wait for the
    // later backfill pass rather than sending an English/unknown-language
    // request.
    if (locale) this.#queueTitleRequest(project, pair.brain, pair.taskId, locale);
  }

  #titleMetaKey(brain: string): string {
    return `task_pair_title_request:${brain}`;
  }

  #readTitleRequest(brain: string): { pending: string[]; lastAttemptAt?: number } {
    const raw = getTaskPairStore().getMeta(this.#titleMetaKey(brain));
    if (!raw) return { pending: [] };
    try {
      const parsed = JSON.parse(raw) as { pending?: unknown; lastAttemptAt?: unknown };
      return {
        pending: Array.isArray(parsed.pending) ? parsed.pending.map(String).filter(Boolean) : [],
        ...(Number.isFinite(Number(parsed.lastAttemptAt)) ? { lastAttemptAt: Number(parsed.lastAttemptAt) } : {}),
      };
    } catch {
      return { pending: [] };
    }
  }

  #writeTitleRequest(brain: string, state: { pending: string[]; lastAttemptAt?: number }): void {
    getTaskPairStore().setMeta(this.#titleMetaKey(brain), JSON.stringify(state));
  }

  #clearTitleRequest(brain: string, taskId: string): void {
    const state = this.#readTitleRequest(brain);
    if (!state.pending.includes(taskId)) return;
    state.pending = state.pending.filter((id) => id !== taskId);
    this.#writeTitleRequest(brain, state);
  }

  #queueTitleRequest(project: string, brain: string, taskId: string, locale?: string): void {
    const state = this.#readTitleRequest(brain);
    if (!state.pending.includes(taskId)) state.pending.push(taskId);
    this.#writeTitleRequest(brain, state);
    const key = `${project}\0${brain}`;
    if (this.#titleRequestFlushes.has(key)) return;
    // Defer one microtask so several markers in the same assistant turn are
    // coalesced into one Brain request instead of racing separate sends.
    const promise = Promise.resolve()
      .then(() => this.#flushTitleRequest(brain, locale))
      .finally(() => this.#titleRequestFlushes.delete(key));
    this.#titleRequestFlushes.set(key, promise);
    this.#track(promise);
  }

  async #flushTitleRequest(brain: string, locale?: string): Promise<void> {
    const record = getSession(brain);
    if (!record || record.state === 'stopped' || record.state === 'error') return;
    const state = this.#readTitleRequest(brain);
    if (state.pending.length === 0) return;
    const now = Date.now();
    if (state.lastAttemptAt !== undefined && now - state.lastAttemptAt < TaskPairService.TITLE_REQUEST_RETRY_MS) return;
    state.lastAttemptAt = now;
    this.#writeTitleRequest(brain, state);
    // A pair can become terminal after its title request was queued.  Filter
    // the durable batch at send time as well as at enqueue time so a delayed
    // reminder never asks Brain to revive a cancelled/done pair.
    const activeIds = new Set(getTaskPairStore().listActivePairs()
      .filter((storedPair) => storedPair.state.brain === brain)
      .map((storedPair) => storedPair.state.taskId));
    const pending = state.pending.filter((taskId) => activeIds.has(taskId));
    if (pending.length !== state.pending.length) {
      state.pending = pending;
      this.#writeTitleRequest(brain, state);
    }
    if (pending.length === 0) return;
    const ids = pending.slice(0, 100);
    await sendTaskPairMessage(
      brain,
      'title-request',
      'title-request',
      buildUntitledTaskTitleRequest(ids, locale),
    );
  }

  /** Called only with a verified creator or an explicit owner-turn grant. Never accepts marker attrs. */
  grantTaskPairTitle(project: string, taskId: string, serverId: string, userIds: string[], writer: string, title?: string): StoredTaskPair | undefined {
    const store = getTaskPairStore();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const stored = store.getPair(project, taskId);
      if (!stored || stored.state.brain !== writer || !serverId || userIds.some((id) => !id.trim())
        || (title !== undefined && !isUsableTaskPairTitle(title, taskId))) return undefined;
      const previous = stored.state.titleAccess;
      if (previous && (!isTaskPairTitleAccess(previous) || previous.serverId !== serverId)) return undefined;
      const users = [...new Set([...(previous?.userIds ?? []), ...userIds])];
      if (users.length > TASK_PAIR_TITLE_ACCESS_MAX_USERS) return undefined;
      if (users.length === (previous?.userIds.length ?? 0) && title === undefined) return stored;
      const saved = store.patchPairMetadata(project, taskId, writer, { ...(title !== undefined ? { title: title.trim() } : {}), titleAccess: { version: TASK_PAIR_TITLE_ACCESS_VERSION, serverId, userIds: users } }, Date.now(), previous);
      if (!saved) continue; // A concurrent grant won: re-read and merge, never replace its audience.
      this.#recordTitleEvent(project, saved.state, 'title_generated');
      if (title !== undefined) this.#clearTitleRequest(saved.state.brain, taskId);
      return saved;
    }
    return undefined;
  }

  /** Brain-only title setter used by pair_task_update and title markers. */
  setTaskPairTitle(project: string, taskId: string, title: string, writer: string): StoredTaskPair | undefined {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || stored.state.brain !== writer || !isUsableTaskPairTitle(title, taskId)) return undefined;
    const saved = store.patchPairMetadata(project, taskId, writer, { title: title.trim() }, Date.now());
    if (!saved) return undefined;
    this.#recordTitleEvent(project, saved.state, 'title_generated');
    this.#clearTitleRequest(saved.state.brain, taskId);
    return saved;
  }

  #recordTitleEvent(project: string, pair: TaskPairState, effect: 'title_placeholder' | 'title_generated'): void {
    const at = Date.now();
    const eventId = `title:${pair.taskId}:${effect}:${at}`;
    getTaskPairStore().recordEvent({
      id: eventId, project, taskId: pair.taskId, writer: 'daemon', role: 'daemon', verb: TASK_PAIR_TITLE_EVENT_VERB,
      attrs: { title: pair.title ?? '' }, effect, unusual: false,
      source: 'heartbeat', fromStatus: pair.status, toStatus: pair.status, at,
    });
    emitTaskPairDaemonEvent(pair, {
      eventId, verb: TASK_PAIR_TITLE_EVENT_VERB, effect,
      source: 'heartbeat', fromStatus: pair.status, toStatus: pair.status, unusual: false,
    });
  }

  #backfilledTitleProjects = new Set<string>();

  /** Back-fill missing/mechanical titles once per project per daemon run. */
  backfillTitlesOnce(project: string): void {
    if (this.#backfilledTitleProjects.has(project)) return;
    // Wait for the browser to persist the owner's UI locale; otherwise the
    // neutral placeholder would be latched forever and could not be localized
    // when the first session.send arrives.
    if (!brainUiLocale(project)) return;
    this.#backfilledTitleProjects.add(project);
    for (const stored of getTaskPairStore().listActivePairs(project)) {
      const pair = stored.state;
      if (isUsableTaskPairTitle(pair.title, pair.taskId, pair.brief, true)) continue;
      this.ensureTaskPairTitle(project, pair.taskId, pair.brief ?? pair.title, pair.brain, { mechanicalTitle: true });
    }
  }

  /** Test/diagnostic view of a project's pairs. */
  listPairs(project: string): StoredTaskPair[] {
    return getTaskPairStore().listPairs(project);
  }

  /**
   * Close or cancel a task pair on behalf of the machine's owner via the UI.
   * Reuses the authoritative marker state machine (`CANCEL` / `DONE`),
   * releasing resource claims, cleaning queues, ending workspaces, and
   * projecting live updates cleanly.
   */
  async closePairFromUi(input: {
    taskId: string;
    action: TaskPairCloseAction;
    force?: boolean;
    integration?: string;
    requestId?: string;
  }): Promise<TaskPairCloseResponse> {
    const taskId = input.taskId.trim();
    if (!taskId || (input.action !== 'cancel' && input.action !== 'done')) {
      return { ok: false, error: TASK_PAIR_CLOSE_ERROR.INVALID_REQUEST };
    }
    const store = getTaskPairStore();
    const matches = store.findPairsByTaskId(taskId);
    if (matches.length === 0) {
      return { ok: false, taskId, error: TASK_PAIR_CLOSE_ERROR.NOT_FOUND };
    }
    const stored = matches.find((pair) => !isTerminalTaskPairStatus(pair.state.status)) ?? matches[0]!;
    const dismissesDoneIntegration = stored.state.status === 'done'
      && input.action === 'done'
      && input.integration === 'dismiss';
    if (isTerminalTaskPairStatus(stored.state.status) && !dismissesDoneIntegration) {
      return {
        ok: false,
        taskId,
        status: stored.state.status,
        error: TASK_PAIR_CLOSE_ERROR.ALREADY_TERMINAL,
      };
    }
    const verb = input.action === 'done' ? 'DONE' as const : 'CANCEL' as const;
    const attrs: Record<string, string> = {};
    if (verb === 'DONE') {
      if (input.force !== false) attrs.force = 'true';
      if (input.integration) attrs.integration = input.integration;
    }
    const requestKey = input.requestId?.trim() || `${Date.now()}:${randomUUID()}`;
    const eventId = `ui:pair-${verb.toLowerCase()}:${stored.project}:${taskId}:${requestKey}`;
    const transition = this.applyMarker({
      project: stored.project,
      writer: 'daemon',
      marker: { verb, knownVerb: verb, taskId, attrs },
      source: 'daemon',
      eventId,
      suppressAutomaticBrief: true,
    });
    if (transition.settled) await transition.settled;
    const after = store.getPair(stored.project, taskId)?.state;
    if (!after) {
      return { ok: false, taskId, error: TASK_PAIR_CLOSE_ERROR.NOT_FOUND };
    }
    if (transition.unusual && transition.effect === 'recorded') {
      return { ok: false, taskId, status: after.status, error: TASK_PAIR_CLOSE_ERROR.REJECTED };
    }
    const endedAt = after.workspace?.endedAt ?? (isTerminalTaskPairStatus(after.status) ? after.updatedAt : undefined);
    return {
      ok: true,
      taskId,
      status: after.status,
      effect: transition.effect,
      projectName: stored.project,
      brainSession: after.brain,
      ...(after.title ? { title: after.title } : {}),
      updatedAt: after.updatedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
    };
  }

  /** Read the current brief and checklist progress for a task pair on demand. */
  getPairBriefForUi(taskIdInput: string): TaskPairBriefResponse {
    const taskId = taskIdInput.trim();
    if (!taskId) {
      return { ok: false, error: TASK_PAIR_BRIEF_ERROR.INVALID_REQUEST };
    }
    const matches = getTaskPairStore().findPairsByTaskId(taskId);
    if (matches.length === 0) {
      return { ok: false, taskId, error: TASK_PAIR_BRIEF_ERROR.NOT_FOUND };
    }
    const stored = matches.find((pair) => !isTerminalTaskPairStatus(pair.state.status)) ?? matches[0]!;
    const brief = typeof stored.state.brief === 'string' ? stored.state.brief : '';
    const briefRevision = brief
      ? createHash('sha1').update(brief).digest('hex').slice(0, 16)
      : undefined;
    const parsedItems = brief ? parseTaskPairChecklist(brief) : [];
    const checklistItems = parsedItems.map((item) => ({
      n: item.index,
      text: item.text,
      impl: item.implemented,
      aud: item.audited,
    }));
    const lastAudit = extractAuditFindingsFromVerdict(stored.state.lastVerdict, stored.state.blocking);
    const snap = toGlobalTaskFleetSnapshotPair(stored);
    const fullLiveSummary = extractFullTaskPairLiveSummary(stored);
    const brainRecord = stored.state.brain ? getSession(stored.state.brain) : undefined;
    const brainLabel = pickReadableSessionDisplay(
      [brainRecord?.label, brainRecord?.projectName, stored.project],
      stored.state.brain,
    );
    const ws = stored.state.workspace;
    const workspace: TaskPairBriefWorkspaceSummary | undefined = ws
      ? {
          kind: ws.kind,
          path: ws.path,
          ...(ws.workingDir ? { workingDir: ws.workingDir } : {}),
          ...(ws.base ? { base: ws.base } : {}),
          ...(ws.lastHead ? { head: ws.lastHead } : {}),
          ...(ws.branch ? { branch: ws.branch } : {}),
        }
      : (stored.state.workspaceKind === TASK_PAIR_WORKSPACE_NONE ? { kind: TASK_PAIR_WORKSPACE_NONE } : undefined);
    const store = getTaskPairStore();
    const recentEvents: TaskPairBriefEventSummary[] = store
      .listEvents(stored.project, taskId, COLLAB_LIMITS.MAX_TASK_DETAIL_EVENT_ITEMS)
      .map((ev) => ({
        verb: ev.verb,
        role: ev.role,
        writer: ev.writer,
        effect: ev.effect,
        ...(ev.fromStatus ? { fromStatus: ev.fromStatus } : {}),
        ...(ev.toStatus ? { toStatus: ev.toStatus } : {}),
        at: ev.at,
      }));
    const decisionsSummary: TaskPairBriefDecisionSummary[] = store
      .listDecisions(stored.project, [taskId], COLLAB_LIMITS.MAX_TASK_DETAIL_EVENT_ITEMS)
      .map((dec) => ({
        id: dec.id,
        kind: dec.kind,
        round: dec.round,
        summary: dec.summary,
        conclusion: dec.conclusion,
        author: dec.author,
        at: dec.at,
      }));
    return {
      ok: true,
      taskId,
      projectName: snap.projectName,
      title: snap.title,
      status: snap.status,
      flags: snap.flags,
      round: snap.round,
      brainSession: snap.brain,
      ...(brainLabel ? { brainLabel } : {}),
      ...(snap.executorLabel ? { executorLabel: snap.executorLabel } : {}),
      ...(snap.auditorLabel ? { auditorLabel: snap.auditorLabel } : {}),
      ...(snap.executorModel ? { executorModel: snap.executorModel } : {}),
      ...(snap.auditorModel ? { auditorModel: snap.auditorModel } : {}),
      ...(snap.auditor ? { auditor: snap.auditor } : {}),
      ...(fullLiveSummary ? { liveSummary: fullLiveSummary } : {}),
      ...(snap.scheduling ? { scheduling: snap.scheduling } : {}),
      ...(workspace ? { workspace } : {}),
      ...(recentEvents.length > 0 ? { recentEvents } : {}),
      ...(decisionsSummary.length > 0 ? { decisionsSummary } : {}),
      brief,
      ...(briefRevision ? { briefRevision } : {}),
      checklist: snap.checklist,
      checklistItems,
      ...(snap.reworkCount !== undefined ? { reworkCount: snap.reworkCount } : {}),
      ...(snap.auditHistory ? { auditHistory: snap.auditHistory } : {}),
      ...(lastAudit ? { lastAudit } : {}),
      ...(snap.startedAt !== undefined ? { startedAt: snap.startedAt } : {}),
      ...(snap.endedAt !== undefined ? { endedAt: snap.endedAt } : {}),
      createdAt: snap.createdAt,
      updatedAt: stored.state.updatedAt,
    };
  }

  isActive(pair: TaskPairState): boolean {
    return !isTerminalTaskPairStatus(pair.status);
  }
}

/**
 * Project one pair event onto the timelines of the writer and every
 * participant (executor, auditor, Brain), with the pair's current roles.
 */
export function emitTaskPairTimelineEvent(
  base: Omit<TaskPairEventPayload, 'title' | 'executor' | 'auditor' | 'round' | 'deliveryRound' | 'flags' | 'blocking' | 'executorPool' | 'auditorPool'>,
  pair: TaskPairState | undefined,
  eventId: string,
): void {
  const store = getTaskPairStore();
  const brainPairs = pair?.brain && (pair.scheduling?.dependsOn.length || pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION)
    ? store.pairsForSession(pair.brain)
    : undefined;
  const project = pair?.brain
    ? (brainPairs?.find((stored) => stored.state.taskId === pair.taskId)?.project ?? brainPairs?.[0]?.project ?? getSession(pair.brain)?.projectName)
    : undefined;
  const lookupDepState = (id: string) =>
    brainPairs?.find((stored) => stored.state.taskId === id)?.state ?? (project ? store.getPair(project, id)?.state : undefined);
  const dependencyTitles = pair?.scheduling?.dependsOn.length
    ? buildDependencyTitleRecord(pair.scheduling.dependsOn, lookupDepState)
    : undefined;
  const completedDepIds = pair?.scheduling?.dependsOn.length
    ? buildDependencyCompletedIds(pair.scheduling.dependsOn, lookupDepState)
    : undefined;
  const payload: TaskPairEventPayload = {
    ...base,
    ...(pair ? {
      ...(pair.scheduling ? { scheduling: projectPairScheduling(pair.scheduling, dependencyTitles, completedDepIds) } : {}),
      ...(pair.title ? { title: pair.title } : {}),
      ...(pair.brain ? { brain: pair.brain } : {}),
      ...(pair.titleAccess ? { titleAccess: taskPairTitleWireAccess(pair.titleAccess) } : {}),
      ...(pair.executor ? { executor: pair.executor } : {}),
      ...(pair.auditor ? { auditor: pair.auditor } : {}),
      round: pair.round,
      ...(pair.deliveryRound && pair.deliveryRound > 1 ? { deliveryRound: pair.deliveryRound } : {}),
      flags: pair.flags,
      blocking: pair.blocking,
      ...(pair.executorPool ? { executorPool: pair.executorPool } : {}),
      ...(pair.auditorPool ? { auditorPool: pair.auditorPool } : {}),
      ...(pair.executorModel ? { executorModel: pair.executorModel } : {}),
      ...(pair.executorThinking ? { executorThinking: pair.executorThinking } : {}),
      ...(pair.auditor === TASK_PAIR_NO_AUDITOR ? { auditorModel: TASK_PAIR_NO_AUDITOR } : pair.auditorModel ? { auditorModel: pair.auditorModel } : {}),
      ...(pair.auditorThinking ? { auditorThinking: pair.auditorThinking } : {}),
      ...(pair.brief ? { briefRevision: taskPairBriefRevision(pair.brief) } : {}),
      checklist: pair.brief ? taskPairChecklistCounts(pair.brief) : { total: 0, implemented: 0, audited: 0 },
    } : {}),
  };
  if (base.effect === 'next_round' || base.effect === 'reopened') {
    payload.lastAudit = null;
  } else if (
    pair?.lastVerdict
    && isAppliedVerdict(pair.lastVerdict.judgement)
    && !((base.verb === 'PASS' || base.verb === 'REWORK') && base.effect === 'recorded')
  ) {
    const projectedAudit = buildGlobalTaskAuditSummary(pair.lastVerdict, pair.blocking);
    if (projectedAudit) payload.lastAudit = projectedAudit;
  }
  if (pair?.lastVerdict) {
    if (!payload.severityCounts) payload.severityCounts = pair.lastVerdict.counts;
    if (!payload.verdictJudgement) payload.verdictJudgement = pair.lastVerdict.judgement;
    if (payload.toStatus === 'rework' || pair.status === 'rework') {
      if (!payload.noticeText && pair.lastVerdict.noticeText) payload.noticeText = pair.lastVerdict.noticeText;
      if (!payload.auditDetails) {
        if (pair.lastVerdict.auditDetails) {
          payload.auditDetails = pair.lastVerdict.auditDetails;
        } else if (payload.noticeText) {
          payload.auditDetails = parseTaskPairAuditDetails(payload.noticeText);
        }
      }
    }
  }
  for (const [role, session] of [['executor', pair?.executor], ['auditor', pair?.auditor]] as const) {
    if (!session || session === TASK_PAIR_NO_AUDITOR) continue;
    const record = getSession(session);
    if (role === 'executor') {
      if (record?.label) payload.executorLabel = record.label;
      const model = record?.activeModel?.trim() || record?.requestedModel?.trim();
      if (model) payload.executorModel = model;
      if (record?.effort) payload.executorThinking = record.effort;
      if (record?.state) payload.executorState = record.state;
    } else {
      if (record?.label) payload.auditorLabel = record.label;
      const model = record?.activeModel?.trim() || record?.requestedModel?.trim();
      if (model) payload.auditorModel = model;
      if (record?.effort) payload.auditorThinking = record.effort;
      if (record?.state) payload.auditorState = record.state;
    }
  }
  // A pair waiting on Brain: say what became of the last notice to Brain, so
  // the card is not mistaken for a delivery (it only projects the event).
  if (pair?.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION && pair.brain) {
    const owner = (brainPairs ?? getTaskPairStore().pairsForSession(pair.brain)).find((stored) => stored.state.taskId === pair.taskId && stored.state.brain === pair.brain);
    const brainNotice = brainNoticeForCard(owner);
    if (brainNotice) payload.brainNotice = brainNotice;
  }
  const targets = new Set<string>(base.writer === 'daemon' ? [] : [base.writer]);
  for (const session of [pair?.executor, pair?.auditor, pair?.brain]) {
    if (session && session !== TASK_PAIR_NO_AUDITOR) targets.add(session);
  }
  for (const session of targets) {
    timelineEmitter.emit(session, TASK_PAIR_TIMELINE_EVENT, payload as unknown as Record<string, unknown>, {
      source: 'daemon', confidence: 'high', eventId: `${TASK_PAIR_TIMELINE_EVENT}:${eventId}:${session}`,
    });
  }
}

/** A daemon-authored pair event (not a marker), e.g. a data correction. */
export function emitTaskPairDaemonEvent(
  pair: TaskPairState,
  event: Pick<TaskPairEventPayload, 'verb' | 'effect' | 'source' | 'fromStatus' | 'toStatus' | 'unusual' | 'outputPath' | 'outputError' | 'checklistAutoTickReason' | 'checklistAutoTickNotice'> & { eventId: string },
): void {
  const { eventId, ...rest } = event;
  emitTaskPairTimelineEvent({ taskId: pair.taskId, writer: 'daemon', role: 'daemon', ...rest }, pair, eventId);
}

export const taskPairService = new TaskPairService();
