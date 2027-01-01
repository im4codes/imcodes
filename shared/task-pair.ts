import { SESSION_HISTORY_SUPERVISION_GUIDANCE } from './session-history.js';
import {
  GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  normalizeGlobalAuditHistory,
  type GlobalTaskAuditHistoryEntry,
  type GlobalTaskAuditSummary,
} from './global-task-mode.js';
import { isTaskPairSuspended, type TaskPairScheduling } from './task-pair-suspension.js';
import type { TaskPairTitleAccess, TaskPairTitleWireAccess } from './task-pair-title-access.js';
/**
 * Marker-driven executor + auditor task pairs (the `pairs` supervision engine).
 *
 * Models signal progress with one-line markers in their own output; the daemon
 * parses them, advances the lenient state machine below, and projects the
 * result to the web UI. Nothing here refuses work: every well-formed marker is
 * recorded, applied when it makes sense, and otherwise kept as history.
 *
 * Kept from the legacy system: the P0-P4 severity contract
 * (`audit_convergence_v1`) judges verdict markers, and participants come from
 * the execution model pool.
 */
import {
  AUDIT_CONVERGENCE_CONTRACT_ID,
  AUDIT_SEVERITY_LEVELS,
  normalizeAuditBlockingSeverities,
  type AuditSeverity,
} from './audit-convergence.js';
import { SSH_TARGET_ROUTING_GUIDANCE } from './ssh-target-guidance.js';
import { TASK_PAIR_ANTI_ROT_RULE, TASK_PAIR_ANTI_ROT_TOKEN } from './anti-rot-contract.js';
import { advanceMarkdownFence, type MarkdownFenceState } from './markdown-fence.js';
import { parseTaskPairChecklist, updateTaskPairChecklist } from './task-pair-checklist.js';
import {
  TASK_PAIR_WORKSPACE_AUTO_NOTE,
  TASK_PAIR_WORKSPACE_KINDS,
  TASK_PAIR_WORKSPACE_NONE,
  TASK_PAIR_WORKSPACE_PICK_GUIDANCE,
  TASK_PAIR_WORKSPACE_REQUESTS,
  TASK_PAIR_WORKSPACE_VALUES_GUIDE,
  TASK_PAIR_WORKTREE_ONLY_WHEN_NECESSARY,
  isTaskPairWorkspaceRequest,
  type TaskPairRequestedWorkspaceKind,
  type TaskPairWorkspaceKind,
  type TaskPairWorkspaceRequest,
} from './task-pair-workspace.js';
export {
  TASK_PAIR_ANTI_ROT_RULE,
  TASK_PAIR_ANTI_ROT_TOKEN,
  TASK_PAIR_WORKSPACE_KINDS,
  TASK_PAIR_WORKSPACE_NONE,
  TASK_PAIR_WORKSPACE_REQUESTS,
  isTaskPairWorkspaceRequest,
  type TaskPairRequestedWorkspaceKind,
  type TaskPairWorkspaceKind,
  type TaskPairWorkspaceRequest,
};

export const TASK_PAIR_CONTRACT_ID = 'task_pair_markers_v1' as const;
export const TASK_PAIR_MARKER_TAG = 'IMCODES_TASK' as const;
/** Payload flag set on a terminal provider event that contains the last
 * streamed assistant text. Pair ingestion may inspect this text even when
 * the event is memory-excluded (cancel/retry), but never inspects live chunks. */
export const TASK_PAIR_TERMINAL_FLUSH_FIELD = 'taskPairTerminalFlush' as const;
export const TASK_PAIR_BRIEF_END_TAG = 'IMCODES_TASK_END' as const;
/** Timeline event carrying every applied or recorded marker event. */
export const TASK_PAIR_TIMELINE_EVENT = 'task_pair.event' as const;
/** Browser-local bridge event carrying the current authoritative pair projection. */
export const TASK_PAIR_SNAPSHOT_EVENT = 'supervision:task-pairs' as const;
/** Every daemon-authored pair message id starts with this prefix plus the task id. */
export const TASK_PAIR_NUDGE_ID_PREFIX = 'task-pair-nudge:' as const;
/** Hook path through which MCP child processes hand legacy supervision tool calls to the daemon. */
export const TASK_PAIR_LEGACY_TOOL_HOOK_PATH = '/task-pairs/legacy-tool' as const;
/** Hook path through which an MCP child process asks whether its session is on the `pairs` engine. */
export const TASK_PAIR_ENGINE_HOOK_PATH = '/task-pairs/engine' as const;
/**
 * Brain's work-delegation contract on a `pairs` project. It has its own id so a
 * pairs Brain never carries a `supervision_*` contract.
 */
export const TASK_PAIR_BRAIN_CONTRACT_ID = 'task_pair_brain_v1' as const;
export const TASK_PAIR_CHECKLIST_RULE = 'Pair brief checklist: keep requirements in Markdown lines "- [ ][ ] item"; a single-box "- [ ]" item has no audit box; number items 1..N in brief order. During work, the executor MUST immediately emit CHECK box=implemented for each item as soon as that item is done, and the auditor MUST immediately emit CHECK box=audited for each item as soon as that item is verified; do not defer normal progress checks until READY_FOR_AUDIT or PASS. The executor ticks all delivered implemented items before READY_FOR_AUDIT; the auditor ticks all verified audited items before PASS; on REWORK the auditor unticks failed items and names their numbers. Tick only work really done or verified. READY_FOR_AUDIT/PASS automatic ticks are a bounded daemon backstop for boxes still missing after the participant declared that terminal state, never a substitute for real-time CHECK updates, and are recorded with a reason. Use pair_task_get/update/check or the CHECK marker to update the whole brief.';
export const TASK_PAIR_RESOURCE_CLAIM_RULE = 'Before using a shared machine, directory, port range, or named test stack, claim it with pair_resource_claim (default 10m TTL, exclusive|shared) or `<!-- IMCODES_TASK CLAIM <taskId> resource=... mode=exclusive|shared ttl=... -->`; renew before expiry, downgrade to shared or release immediately when done (`action="release"`). Claims are user-scoped, conflict-checked, persisted across daemon restarts, and auto-released on PASS, PAUSE, DONE, or CANCEL. Never touch an unclaimed shared resource.';
export const TASK_PAIR_CHECK_VERB = 'CHECK' as const;
/** Durable event verb emitted by the structured MCP dispatch surface. */
export const TASK_PAIR_MCP_DISPATCH_EVENT = 'PAIR_DISPATCH' as const;
export const TASK_PAIR_MCP_DELIVERY_EVENT = 'PAIR_DELIVERY' as const;
/**
 * Every outcome of handing a daemon-authored message to a session. `skipped_pending`
 * means an earlier identical message is still waiting in the target's queue.
 */
export const TASK_PAIR_DELIVERY_RESULTS = ['sent', 'queued', 'skipped_pending', 'no_session', 'failed', 'suspended'] as const;
export type TaskPairDeliveryResult = typeof TASK_PAIR_DELIVERY_RESULTS[number];
/** Durable event verb recording what became of a daemon notice addressed to Brain. */
export const TASK_PAIR_BRAIN_NOTICE_EVENT = 'BRAIN_NOTICE' as const;
/** Outcomes worth recording for a Brain notice (a pending duplicate changes nothing). */
export const TASK_PAIR_BRAIN_NOTICE_STATUSES = ['sent', 'queued', 'no_session', 'failed', 'suspended'] as const;
export type TaskPairBrainNoticeStatus = typeof TASK_PAIR_BRAIN_NOTICE_STATUSES[number];
/** The last notice the daemon addressed to Brain for one pair, as the pair card shows it. */
export interface TaskPairBrainNotice {
  status: TaskPairBrainNoticeStatus;
  /** Epoch ms at which the daemon handed the notice to Brain's session. */
  at: number;
  /** Reason id of the notice (e.g. `brain-line-done-no-auditor`). */
  reason: string;
}
/** Daemon notices that ask Brain to decide a pair awaiting its decision; each earns at most one follow-up. */
export const TASK_PAIR_BRAIN_DECISION_NOTICE_REASONS = ['brain-line-done-no-auditor', 'brain-decision-reminder', 'brain-heartbeat'] as const;
/** Marker verbs through which Brain decides or continues a pair; naming a pair with one in its reply is an action on it. */
export const TASK_PAIR_BRAIN_DECISION_VERBS = ['DONE', 'CANCEL', 'NEXT_ROUND', 'REASSIGN', 'DISPATCH', 'QUEUE'] as const;
/** The single short follow-up sent when Brain's turn ended without touching such a pair. */
export const TASK_PAIR_BRAIN_DECISION_FOLLOWUP_REASON = 'brain-decision-followup' as const;
/**
 * Verb of a daemon message card whose text names no lifecycle transition (the
 * dispatched brief, reminders, handoffs...). It carries no status: a pair's
 * status comes only from a structured event or an explicit marker/status field,
 * never from words that merely occur in the message body.
 */
export const TASK_PAIR_NOTICE_VERB = 'NOTICE' as const;
/** Brain-only: opens the next delivery round on a passed (not yet done) pair. */
export const TASK_PAIR_NEXT_ROUND_VERB = 'NEXT_ROUND' as const;
export const TASK_PAIR_CHECKLIST_AUTO_TICK_VERB = 'CHECKLIST_AUTO_TICK' as const;
/** Recorded daemon/legacy events, not marker commands or lifecycle states. */
export const TASK_PAIR_RECORDED_EVENT_VERBS = [
  'SEND', 'IMPORT', 'CORRECT', 'BRIEF_UPDATED', 'BRAIN_RESOLVED', 'DECISION', 'DECISION_REQUEST',
] as const;

export const TASK_PAIR_CHECKLIST_BOXES = ['implemented', 'audited'] as const;
export type TaskPairChecklistBox = typeof TASK_PAIR_CHECKLIST_BOXES[number];

export interface TaskPairChecklistCheck {
  box: TaskPairChecklistBox;
  indexes: number[];
  checked: boolean;
}

/** Parse compact CHECK marker attributes without silently accepting bad input. */
export function parseTaskPairChecklistCheck(attrs: Record<string, string>): TaskPairChecklistCheck | undefined {
  const box = attrs.box;
  if (!(TASK_PAIR_CHECKLIST_BOXES as readonly string[]).includes(box ?? '')) return undefined;
  const rawItems = attrs.items;
  if (!rawItems) return undefined;
  if (rawItems !== 'all' && !/^\d+(?:,\d+)*$/u.test(rawItems)) return undefined;
  const indexes = rawItems === 'all'
    ? undefined
    : rawItems.split(',').map((value) => Number.parseInt(value, 10));
  if (indexes && (indexes.length === 0 || indexes.some((index) => !Number.isSafeInteger(index) || index < 1))) return undefined;
  const checkedRaw = attrs.checked;
  if (checkedRaw !== undefined && checkedRaw !== 'true' && checkedRaw !== 'false') return undefined;
  return { box: box as TaskPairChecklistBox, indexes: indexes ?? [], checked: checkedRaw !== 'false' };
}

export function resolveTaskPairChecklistIndexes(markdown: string, check: TaskPairChecklistCheck): number[] {
  if (check.indexes.length > 0) return [...new Set(check.indexes)].sort((a, b) => a - b);
  return parseTaskPairChecklist(markdown).map((item) => item.index);
}

export function applyTaskPairChecklistCheck(markdown: string, check: TaskPairChecklistCheck): { markdown: string; indexes: number[] } {
  const indexes = resolveTaskPairChecklistIndexes(markdown, check);
  return { markdown: updateTaskPairChecklist(markdown, indexes, check.box, check.checked), indexes };
}

/** Shared default used by implicit dispatch when no auditor was named. */
export function isComplexSupervisionTaskBrief(brief: string | undefined): boolean {
  const text = brief?.trim() ?? '';
  if (!text) return false;
  if (text.length >= 240) return true;
  return /\b(?:multi[- ]?step|cross[- ]?file|real[- ]?(?:device|machine)|test(?:s|ing)?|suite|build|deploy|migration|security|performance|audit|repro|regression|integration|e2e|database|schema)\b|(?:修复|测试|构建|部署|多步|跨文件|实机|审计|回归|集成)/iu.test(text)
    || (text.match(/\.(?:ts|tsx|js|jsx|py|go|rs|cpp|h)\b/giu)?.length ?? 0) >= 2;
}
/** Every task entry point must carry a short title in the owner's UI locale. */
export const TASK_PAIR_TITLE_RULE =
  'TITLE RULE (required): every pair_create, and every task-bound send_message '
  + 'that creates a task, MUST include title="<short specific title>" in the '
  + 'owner\'s UI language (example: pair_create title="Fix login retry"). '
  + 'Do not use a raw taskId, "Brain: …", or a copied message prefix; the '
  + 'daemon supplies a neutral localized placeholder and asks the project '
  + 'Brain for the final title asynchronously when omitted. On the pairs '
  + 'engine, the authoritative Brain creates new work only with pair_create; '
  + 'task-bound send_message is continuation-only and cannot mint a pair.';
/** Lifecycle semantics for title reminders sent as marker examples. */
export const TASK_PAIR_TITLE_MARKER_RULE =
  'A Brain title update (pair_task_update with taskId and title) is a metadata-only update: '
  + 'it never reopens, requeues, or wakes an existing pair, including a '
  + 'cancelled or done pair. No lifecycle change can '
  + 'revive a cancelled or done pair; use a new taskId instead.';
/**
 * Terminology (owner rule): a "sub-session", "sub-agent" or "agent" the user asks to create is ALWAYS an IM.codes sub-session. The long
 * form goes in the Brain contract; MCP tool descriptions carry the short one (their byte budget is tight).
 */
export const TASK_PAIR_SUBSESSION_TERMINOLOGY =
  'Terminology: when the user says "create a sub-session", "create a sub-agent" or "open an agent / sub-agent", it ALWAYS means creating an IM.codes sub-session '
  + '(pair_create createExecutor/createAuditor, or send_message task.autoProvision), NEVER a provider built-in agent (Claude Agent/Task tool, Codex spawn_agent, any native sub-agent).';
export const TASK_PAIR_SUBSESSION_TERM_SHORT = '"Sub-session"/"sub-agent" means an IM.codes sub-session, never a provider built-in agent.';
/** Brain/provider-native boundary: routing authority lives in IM.codes pairs, not provider sub-agents. */
export const TASK_PAIR_NATIVE_COLLABORATION_RULE =
  'Brain must never dispatch or perform pair/task work (implementation, repair, audit, PASS/REWORK, merges) through provider-native (built-in) sub-agents. '
  + 'Dispatch it only through IM.codes sub-sessions and pair MCP tools (pair_create, pair_dispatch). Built-in sub-agents are only for read-only research and analysis. '
  + TASK_PAIR_SUBSESSION_TERMINOLOGY;
/** Automation kind stamped on daemon-authored pair messages. */
export const TASK_PAIR_AUTOMATION_KIND = 'task-pair' as const;
/** Automation kind of the pair heartbeat (a quiet-side nudge or the Brain heartbeat): shown as a heartbeat card, not a lifecycle notice. */
export const TASK_PAIR_HEARTBEAT_AUTOMATION_KIND = 'task-pair-heartbeat' as const;
/** Reason prefix of a quiet-side nudge (`nudge-executor`, `nudge-auditor`). */
export const TASK_PAIR_NUDGE_REASON_PREFIX = 'nudge-' as const;
/** Reason of the Brain's aggregate heartbeat notice. */
export const TASK_PAIR_BRAIN_HEARTBEAT_REASON = 'brain-heartbeat' as const;

/**
 * Brain-only marker: the main session is idle, stuck on a problem it cannot
 * solve, and needs the user's decision. It never changes pair state; it pauses
 * the Brain heartbeat until the user replies (see the scheduler).
 */
export const TASK_PAIR_NEEDS_DECISION_VERB = 'NEEDS_DECISION' as const;
export const TASK_PAIR_NEEDS_DECISION_RULE =
  'Brain: when you are idle, have nothing to do, and are stuck on a problem only the user can decide (or need explicit user authorization), you MUST invoke your interactive question tool (`ask_question` / `AskUserQuestion` / `request_user_input`, whichever is available in your tool list) with concrete options and the recommended choice first marked `(Recommended)` rather than asking in plain-text chat alone (which triggers iOS Lock Screen / Watch prompts and auto-preselects the recommended option for one-tap confirmation); fall back to plain text only if no interactive question tool exists. When pausing the Brain heartbeat, write '
  + `<!-- ${TASK_PAIR_MARKER_TAG} ${TASK_PAIR_NEEDS_DECISION_VERB} - note="..." --> `
  + 'on its own line in your final reply, with the options and a recommendation. The daemon then stops the Brain heartbeat until the user replies. '
  + 'This is the sole Brain-only heartbeat-pause marker exception; never use it for a pair wait: participant BLOCKED/NEEDS_INPUT and pair_* tools are the pair channel.';

/** True when a daemon-authored pair message is part of the pair heartbeat rather than a lifecycle notice. */
export function isTaskPairHeartbeatReason(reason: string): boolean {
  return reason === TASK_PAIR_BRAIN_HEARTBEAT_REASON || reason.startsWith(TASK_PAIR_NUDGE_REASON_PREFIX);
}
/** Directory-name prefix of a pair's executor worktree, beside legacy `asg_…` assignment worktrees. */
export const TASK_PAIR_WORKTREE_PREFIX = 'pair_' as const;
/**
 * Root (under the IM.codes home, ~/.imcodes) of the task directories of pairs
 * that are not git/code work: `~/.imcodes/works/<project>/<taskId>/`.
 */
export const TASK_PAIR_WORKS_DIR = 'works' as const;
/** Environment override of the works root (tests, relocated homes). */
export const TASK_PAIR_WORKS_ROOT_ENV = 'IMCODES_WORKS_ROOT' as const;
/** A pair's workspace is removed this long after the pair ends (DONE/CANCEL). */
export const TASK_PAIR_WORKSPACE_RETENTION_MS = 48 * 60 * 60_000;
/** A clean, merged DONE workspace is eligible for the terminal sweep immediately. */
export const TASK_PAIR_DONE_WORKSPACE_RETENTION_MS = 0;

/** Effective retention window for a terminal pair's workspace (`cancelled` is always immediately eligible). */
export function taskPairWorkspaceRetentionMs(
  pair: Pick<TaskPairState, 'status' | 'workspace'>,
  doneWorktreeRetentionMs = TASK_PAIR_DONE_WORKSPACE_RETENTION_MS,
  options?: { explicitMinAgeMs?: number },
): number {
  if (options?.explicitMinAgeMs !== undefined) return Math.max(0, options.explicitMinAgeMs);
  if (pair.status === 'cancelled') return 0;
  const workspace = pair.workspace;
  if (workspace?.kind === 'worktree' && !workspace.nonGit) return doneWorktreeRetentionMs;
  return Math.max(doneWorktreeRetentionMs, TASK_PAIR_WORKSPACE_RETENTION_MS);
}

/**
 * Whether a finished non-git pair workspace (`git_init` or `cow`) has NOT yet landed its work
 * back into the project directory (conflict, failure, or not yet executed). Unapplied work is
 * never stripped or removed -- not even after `integration=dismiss` or past retention.
 */
export function taskPairWorkspaceIsUnapplied(
  pair: Pick<TaskPairState, 'status' | 'workspace'>,
): boolean {
  const workspace = pair.workspace;
  if (!workspace) return false;
  const mode = workspace.nonGit?.mode;
  if (mode !== 'git_init' && mode !== 'cow') return false;
  if (pair.status !== 'done') return false;
  const status = workspace.nonGit?.applyBack?.status ?? '';
  return status !== 'applied' && status !== 'noop' && status !== 'undone';
}

/**
 * Whether a terminal pair may skip the unintegrated-commits check during workspace cleanup.
 * - Unapplied non-git `done` workspaces (`git_init`/`cow`): NEVER eligible.
 * - Explicitly dismissed integration (`integration=dismiss`): immediately eligible.
 * - Cancelled pair: eligible after the grace period (default 48h) with no bundle backup.
 * Active-process, lock, dirty, untracked, and non-git unapplied guards still apply.
 */
export function taskPairCanSkipUnpushedOnCleanup(
  pair: Pick<TaskPairState, 'status' | 'integrationDismissedAt' | 'workspace' | 'updatedAt'>,
  now: number,
  cancelledGraceMs = TASK_PAIR_WORKSPACE_RETENTION_MS,
): boolean {
  if (taskPairWorkspaceIsUnapplied(pair)) return false;
  if (pair.integrationDismissedAt !== undefined) return true;
  if (pair.status === 'cancelled') {
    const endedAt = pair.workspace?.endedAt ?? pair.updatedAt;
    return now - endedAt >= cancelledGraceMs;
  }
  return false;
}

/**
 * Brain notices whose SUBJECT is a pair that has already ended (its workspace was kept, its deliverable was not
 * copied). A daemon-authored pair message that waits in a transport queue is dropped at drain time once its pair is
 * terminal -- right for a nudge to a participant, wrong for these: they are only ever sent after the pair ended, so the
 * drop ate every one while the timeline had already shown it (215: 60 drops, Brain never saw one and never acted).
 * The value is the `reason` segment of the message id (`task-pair-nudge:<taskId>:<reason>:...`).
 */
export const TASK_PAIR_ENDED_PAIR_NOTICE_REASONS: readonly string[] = ['brain-workspace-kept', 'brain-output-failed'];
/** Completion notices to Brain whose subject pair may already be `done` (not `cancelled` or integration-dismissed). */
export const TASK_PAIR_PASS_DONE_NOTICE_REASON = 'brain-line-pass-done' as const;
export const TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON = 'brain-non-git-finish' as const;
export const TASK_PAIR_WAKE_BINDING_TAG = ':wake-v1:' as const;

export interface TaskPairNudgeWakePayload {
  bindings: Array<{ project: string; taskId: string; epoch: number }>;
  reason: string;
  contextId?: string;
}

/** Decode an embedded `:wake-v1:` binding payload from a daemon-authored nudge ID. */
export function parseTaskPairNudgeWakePayload(id: string | undefined): TaskPairNudgeWakePayload | undefined {
  if (!id?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX)) return undefined;
  const at = id.lastIndexOf(TASK_PAIR_WAKE_BINDING_TAG);
  if (at < 0) return undefined;
  const encoded = id.slice(at + TASK_PAIR_WAKE_BINDING_TAG.length).split(':', 1)[0];
  if (!encoded) return undefined;
  try {
    const data = JSON.parse(decodeURIComponent(encoded)) as {
      bindings?: Array<{ project?: unknown; taskId?: unknown; epoch?: unknown }>;
      reason?: unknown;
      contextId?: unknown;
    };
    if (!Array.isArray(data.bindings) || data.bindings.length === 0 || typeof data.reason !== 'string' || !data.reason) {
      return undefined;
    }
    const bindings: Array<{ project: string; taskId: string; epoch: number }> = [];
    for (const item of data.bindings) {
      if (
        !item
        || typeof item.project !== 'string' || !item.project
        || typeof item.taskId !== 'string' || !item.taskId
        || !Number.isSafeInteger(item.epoch)
      ) {
        return undefined;
      }
      bindings.push({ project: item.project, taskId: item.taskId, epoch: item.epoch as number });
    }
    return {
      bindings,
      reason: data.reason,
      ...(typeof data.contextId === 'string' && data.contextId ? { contextId: data.contextId } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Extract `<reason>` from the tail after `task-pair-nudge:<matchedTaskId>:` for a
 * legacy (non-`wake-v1`) ID. Only exact 2-part (`<reason>:<nonce>`) or 4-part
 * scoped (`<reason>:scope:<encodedScope>:<nonce>`) tails match; longer multi-colon
 * tails indicate a colon-containing taskId prefix collision and fail closed.
 */
export function extractLegacyTaskPairNudgeReason(tail: string): string | undefined {
  if (!tail) return undefined;
  const parts = tail.split(':');
  if (parts.length === 2) {
    return parts[0] && parts[1] ? parts[0] : undefined;
  }
  if (parts.length === 4 && parts[1] === 'scope') {
    return parts[0] && parts[2] && parts[3] ? parts[0] : undefined;
  }
  return undefined;
}

/**
 * Return candidate `taskId` strings that a daemon-authored nudge ID could refer to.
 * For `:wake-v1:` entries this yields the exact embedded binding IDs; for legacy IDs
 * (which may contain colons) it yields every colon-delimited prefix before a `:`.
 */
export function candidateTaskIdsFromNudgeId(id: string | undefined): string[] {
  if (!id?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX)) return [];
  const wake = parseTaskPairNudgeWakePayload(id);
  if (wake) {
    return [...new Set(wake.bindings.map((b) => b.taskId).filter((taskId) => taskId && !taskId.startsWith('__')))];
  }
  if (id.includes(TASK_PAIR_WAKE_BINDING_TAG)) return [];
  const remainder = id.slice(TASK_PAIR_NUDGE_ID_PREFIX.length);
  if (!remainder || remainder.startsWith('__')) return [];
  const candidates: string[] = [];
  let searchFrom = 0;
  while (candidates.length < 16) {
    const colon = remainder.indexOf(':', searchFrom);
    if (colon < 0) break;
    if (colon > 0) {
      candidates.push(remainder.slice(0, colon));
    }
    searchFrom = colon + 1;
  }
  return [...new Set(candidates)];
}

/**
 * Check whether a daemon-authored nudge ID unambiguously targets `targetTaskId`,
 * prioritizing embedded `:wake-v1:` bindings and longest-known-prefix disambiguation
 * for legacy colon-containing task IDs, and extracting `reason` after the matched prefix.
 */
export function matchTaskPairNudgeTarget(
  id: string | undefined,
  targetTaskId: string,
  options: { project?: string; knownTaskIds?: ReadonlySet<string> | Iterable<string> } = {},
): { matches: boolean; reason?: string } {
  const cleanTaskId = targetTaskId.trim();
  if (!id?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX) || !cleanTaskId) return { matches: false };

  const wake = parseTaskPairNudgeWakePayload(id);
  if (wake) {
    if (wake.bindings.length !== 1) return { matches: false };
    const binding = wake.bindings[0]!;
    if (binding.taskId !== cleanTaskId) return { matches: false };
    if (options.project !== undefined && binding.project !== options.project) return { matches: false };
    return { matches: true, reason: wake.reason };
  }
  if (id.includes(TASK_PAIR_WAKE_BINDING_TAG)) return { matches: false };

  if (options.knownTaskIds) {
    for (const candidate of options.knownTaskIds) {
      if (
        candidate !== cleanTaskId
        && candidate.length > cleanTaskId.length
        && id.startsWith(`${TASK_PAIR_NUDGE_ID_PREFIX}${candidate}:`)
      ) {
        return { matches: false };
      }
    }
  }

  const prefix = `${TASK_PAIR_NUDGE_ID_PREFIX}${cleanTaskId}:`;
  if (!id.startsWith(prefix)) return { matches: false };
  const reason = extractLegacyTaskPairNudgeReason(id.slice(prefix.length));
  return reason ? { matches: true, reason } : { matches: false };
}

/** The `taskId` segment of a daemon-authored pair message id, or undefined when `id` is missing or an aggregate (`__...`). */
export function taskPairIdFromNudgeId(id: string | undefined): string | undefined {
  if (!id?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX)) return undefined;
  const wake = parseTaskPairNudgeWakePayload(id);
  if (wake) {
    if (wake.bindings.length !== 1) return undefined;
    const taskId = wake.bindings[0]!.taskId.trim();
    return taskId && !taskId.startsWith('__') ? taskId : undefined;
  }
  const remainder = id.slice(TASK_PAIR_NUDGE_ID_PREFIX.length);
  const separator = remainder.indexOf(':');
  if (separator <= 0) return undefined;
  const taskId = remainder.slice(0, separator).trim();
  return taskId && !taskId.startsWith('__') ? taskId : undefined;
}

/** The `reason` segment of a daemon-authored pair message id, or undefined when `id` is not one. */
export function taskPairNudgeReasonFromId(id: string | undefined): string | undefined {
  if (!id?.startsWith(TASK_PAIR_NUDGE_ID_PREFIX)) return undefined;
  const wake = parseTaskPairNudgeWakePayload(id);
  if (wake) return wake.reason;
  const parts = id.slice(TASK_PAIR_NUDGE_ID_PREFIX.length).split(':');
  return parts.length >= 3 && parts[1] ? parts[1] : undefined;
}

/** Reason of the per-pair "workspace kept with unsaved work" Brain notice, and of its one summary. */
export const TASK_PAIR_WORKSPACE_KEPT_REASON = 'brain-workspace-kept' as const;
export const TASK_PAIR_WORKSPACE_KEPT_DIGEST_REASON = 'brain-workspace-kept-digest' as const;
/** Pseudo task id of the summary: an aggregate notice, never a pair's durable instruction. */
export const TASK_PAIR_WORKSPACE_KEPT_DIGEST_TASK_ID = '__workspace_kept' as const;
/** Synthetic task id for an aggregated multi-pair Brain notice (dedup key only; no real pair). */
export const TASK_PAIR_AGGREGATE_NOTICE_ID = '__aggregate__' as const;
/** Legacy literal word mistakenly captured when `[IM.codes task pairs]` matched the single-pair header regex. */
export const TASK_PAIR_LEGACY_AGGREGATE_TOKEN = 'pairs' as const;

/** True for synthetic multi-pair aggregate notice ids (`__aggregate__`, `__workspace_kept`, any `__...`, or legacy `pairs`). */
export function isTaskPairAggregateId(taskId: unknown): boolean {
  if (typeof taskId !== 'string') return false;
  const trimmed = taskId.trim();
  if (!trimmed) return false;
  return trimmed.startsWith('__') || trimmed.toLowerCase() === TASK_PAIR_LEGACY_AGGREGATE_TOKEN;
}
/** New kept-workspace notices one sweep may send to one Brain; the rest wait for a later sweep. */
export const TASK_PAIR_WORKSPACE_KEPT_MAX_PER_SWEEP = 3;
/** Announced-and-still-kept workspaces one Brain may have open: past this nothing more is announced until some resolve. */
export const TASK_PAIR_WORKSPACE_KEPT_MAX_OUTSTANDING = 6;
/** At most one "M more are waiting" summary per Brain per this long. */
export const TASK_PAIR_WORKSPACE_KEPT_DIGEST_INTERVAL_MS = 24 * 60 * 60_000;
/** Pairs a summary lists by name (the rest are counted). */
export const TASK_PAIR_WORKSPACE_KEPT_DIGEST_MAX_LISTED = 10;
/**
 * Bump to re-arm every kept-workspace notice: the key of a delivered notice carries it. v2: the notices of v1 were
 * all dropped by the queue admission above, so a v1 "delivered" mark means Brain never heard of that workspace.
 */
export const TASK_PAIR_WORKSPACE_KEPT_NOTICE_VERSION = 'v2' as const;
/** Store meta key of the last summary sent to one Brain. */
export const taskPairWorkspaceKeptDigestMetaKey = (project: string, brain: string): string => `task_pair_workspace_kept_digest:${project}:${brain}`;

/**
 * Integration drift (owner rule: Brain merges every PASSed pair; tsk_cd_pair_integration_drift). A finished pair whose final
 * head is not in the integration branch is reminded to Brain after this grace, then on the Brain-reminder pacing.
 */
export const TASK_PAIR_INTEGRATION_REMINDER_GRACE_MS = 20 * 60_000;
/** Only pairs that ended this recently are reminded: pairs finished before the feature (or long ago) never flood Brain. */
export const TASK_PAIR_INTEGRATION_REMINDER_WINDOW_MS = TASK_PAIR_WORKSPACE_RETENTION_MS;
/** At most this many pairs (newest first) are tracked per heartbeat, and listed in one digest line each. */
export const TASK_PAIR_INTEGRATION_REMINDER_MAX_PAIRS = 20;
/**
 * "Merged" means "present on any branch of the repository" (not only the one integration branch). The ancestor test covers every local
 * and remote branch in ONE git call; the patch-equivalence tests (cherry-picks, which are a few git calls each) run on at most this many
 * further branches: the checked-out branch of the main checkout, then the usual integration names, then the most recently committed ones.
 */
export const TASK_PAIR_INTEGRATION_MAX_EXTRA_BRANCHES = 6;
/** At most this many branches (newest commit first) are read from the repository in one listing. */
export const TASK_PAIR_INTEGRATION_MAX_BRANCH_REFS = 2_000;
/** How many of the checked branch names an integration reminder spells out; the rest are counted. */
export const TASK_PAIR_INTEGRATION_LISTED_BRANCHES = 4;
/**
 * Sub-sessions the daemon creates for work (pair_create's no-pool default rule or an explicit createExecutor/createAuditor; the
 * send_message task.autoProvision creation) carry `pairCreatedMetadata` on the session record, so a recycling feature can find and
 * close them and authorize on `createdBy`. pair_create never closes a session it created.
 */
export const TASK_PAIR_CREATED_SESSION_SOURCE = 'pair_create' as const;
export const SEND_AUTO_PROVISION_CREATED_SESSION_SOURCE = 'send_auto_provision' as const;
export const TASK_PAIR_CREATED_SESSION_SOURCES = [TASK_PAIR_CREATED_SESSION_SOURCE, SEND_AUTO_PROVISION_CREATED_SESSION_SOURCE] as const;
export type TaskPairCreatedSessionSource = typeof TASK_PAIR_CREATED_SESSION_SOURCES[number];
/**
 * At most this many PAIRS' worth of sub-sessions (an executor plus an auditor each) are created automatically per project. Counted as
 * sessions carrying the marker (<= 2 x this), not as open pairs: the marker is what holds quota, a created session outlives its pair
 * until it is recycled, a pair that created only its executor (the auditor was a reused idle session) uses one slot, and a recycled
 * (removed) session frees its slot with nothing to reconcile.
 */
/** Stable sub-session namespace, shared with legacy-label presentation. */
export const SUBSESSION_NAME_PREFIX = 'deck_sub_' as const;
export const TASK_PAIR_SESSION_ID_PREFIX = 'pair_auto_' as const;
export const SEND_AUTO_SESSION_ID_PREFIX = 'send_auto_' as const;
export const AUTO_CREATED_SUBSESSION_NAME_PREFIXES: readonly string[] = [
  `${SUBSESSION_NAME_PREFIX}${TASK_PAIR_SESSION_ID_PREFIX}`,
  `${SUBSESSION_NAME_PREFIX}${SEND_AUTO_SESSION_ID_PREFIX}`,
] as const;

/** Sub-sessions auto-provisioned for task pairs or send auto-provision never emit task_complete pushes. */
export function isAutoCreatedSubSessionName(sessionName: string): boolean {
  return AUTO_CREATED_SUBSESSION_NAME_PREFIXES.some((prefix) => sessionName.startsWith(prefix));
}
export const TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT = 15;
export const TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT = TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT * 2;
export const TASK_PAIR_CREATED_SESSION_REASONS = {
  DEFAULT: 'default_same_vendor_secondary',
  CONFIGURED_POOL: 'configured_pool',
  EXPLICIT: 'explicit_create',
} as const;
export type TaskPairCreatedSessionReason = typeof TASK_PAIR_CREATED_SESSION_REASONS[keyof typeof TASK_PAIR_CREATED_SESSION_REASONS];
export interface TaskPairCreatedSessionMetadata {
  autoCreated: true;
  source: TaskPairCreatedSessionSource;
  /** The Brain session that asked for it (recycling and authorization read this). */
  createdBy: string;
  /** The pair it was created for; absent for a session created without a pair (task.autoProvision). */
  pairTaskId?: string;
  role?: 'executor' | 'auditor';
  reason: TaskPairCreatedSessionReason;
  createdAt: number;
}
/** A head whose merge-base is more than this many commits or hours behind the integration ref draws the rebase warning. */
export const TASK_PAIR_STALE_BASE_MAX_COMMITS = 50;
export const TASK_PAIR_STALE_BASE_MAX_AGE_MS = 48 * 60 * 60_000;
/**
 * Overlap warning: besides "far behind", a head whose base is behind by ANY amount draws the warning when the integration ref changed
 * files the pair changed too (the merge would not be clean; tsk_cd_stale_base_overlap). At most this many files are listed.
 */
export const TASK_PAIR_OVERLAP_MAX_LISTED_FILES = 10;
/** Dev commit subjects shown per listed file. */
export const TASK_PAIR_OVERLAP_MAX_SUBJECTS_PER_FILE = 2;
/** Hard bound on the files read from either side; a bigger diff is capped (never read whole). */
export const TASK_PAIR_OVERLAP_MAX_TRACKED_FILES = 20_000;
/**
 * Generated lockfiles are changed by almost every dependency bump and resolve mechanically, so on their own they are noise, not an
 * overlap. Matched on the file's base name.
 */
export const TASK_PAIR_OVERLAP_IGNORED_BASENAMES = [
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'composer.lock', 'go.sum',
] as const;
/** Overrides the integration ref (default: origin/dev, then origin/main, origin/master, then the same local branches). */
export const TASK_PAIR_INTEGRATION_REF_ENV = 'IMCODES_PAIR_INTEGRATION_REF' as const;
/** Commits whose subject starts with this prefix are evidence, never integrated, and do not count as unintegrated work. */
export const TASK_PAIR_EVIDENCE_COMMIT_PREFIX = 'evidence:' as const;
/** Matches git's `cherry-pick -x` trailer carrying the source commit SHA (7..64 hex chars). */
export const TASK_PAIR_CHERRY_PICK_FROM_RE = /\(cherry picked from commit ([0-9a-f]{7,64})\)/giu;
/** `DONE <taskId> integration=dismiss` (or CANCEL) from Brain on a finished pair ends its unintegrated-DONE reminders. */
export const TASK_PAIR_INTEGRATION_ATTR = 'integration' as const;
export const TASK_PAIR_INTEGRATION_DISMISS_VALUE = 'dismiss' as const;
export const TASK_PAIR_INTEGRATION_DISMISSED_EFFECT = 'integration_dismissed' as const;
/**
 * Rebuildable directory names stripped from a finished pair's worktree, and
 * only ever when git reports the path as ignored (never tracked or untracked
 * source). Deliberately a name allowlist, not "everything ignored": an ignored
 * directory may hold something that cannot be rebuilt.
 */
export const TASK_PAIR_HEAVY_DIR_NAMES = [
  'node_modules', 'dist', 'build', '.build', '.vite', '.turbo', '.next', '.nuxt', '.parcel-cache',
  'coverage', 'cmake-build-debug', 'cmake-build-release',
  'target', '.venv', 'venv', '__pycache__', '.gradle', '.mypy_cache', '.pytest_cache', '.tox',
] as const;
/**
 * Bumped whenever heavy stripping rules expand (e.g. v2: added build caches
 * and untracked heavy symlinks). Ended workspaces whose `stripVersion` is
 * missing or lower are re-stripped once automatically.
 */
export const TASK_PAIR_HEAVY_STRIP_VERSION = 2 as const;
/**
 * A pair on a project that is NOT a git repository (owner 2026-09-30: "设备有安装git的 你可以创建git项目的", earlier "不是git就直接改",
 * "支持cow的可以复制", and "几十g的你也复制吧 这个不太合适！" -- never a real full copy). The mode is chosen once, at pair start, and kept:
 *  - `git_init`: git is installed, so the project directory becomes a local git repository (repo-local identity, an IM.codes block
 *    in .gitignore for heavy directories and files over TASK_PAIR_GIT_INIT_LARGE_FILE_BYTES, a baseline commit, no remote, never a
 *    push), refused above TASK_PAIR_GIT_INIT_MAX_TRACKED_BYTES with the init rolled back. Then the normal git worktree flow runs;
 *    at DONE the daemon merges the pair branch into the project, refusing any file the user has uncommitted edits in.
 *  - `cow`: fallback (no git, over the cap, init failed): the volume supports copy-on-write clones (APFS clonefile, Btrfs/XFS reflink)
 *    and the project shares it with ~/.imcodes: the pair works on a clone; no git; a size/mtime manifest finds the changed files, the
 *    audit request carries a per-file diff, and at DONE the changes are copied back with conflict refusal and backups.
 *  - `plain_dir`: the project directory is a CONTAINER (the home directory, a volume root, a directory that holds other projects or
 *    nested repositories): none of the above is safe there, so the pair gets the old empty task directory (results via DONE output=).
 *  - `in_place`: last resort: the pair edits the project directory itself; READY lists the changed files and pairs on the same
 *    project run one after another unless Brain passes parallel=true.
 */
export const TASK_PAIR_NON_GIT_MODES = ['git_init', 'cow', 'in_place', 'plain_dir'] as const;
export type TaskPairNonGitMode = typeof TASK_PAIR_NON_GIT_MODES[number];
/** Files larger than this are not tracked by the auto-created repo (listed explicitly in the IM.codes .gitignore block). */
export const TASK_PAIR_GIT_INIT_LARGE_FILE_BYTES = 50 * 1024 * 1024;
export const TASK_PAIR_GIT_INIT_LARGE_FILE_BYTES_ENV = 'IMCODES_PAIR_GIT_INIT_LARGE_FILE_BYTES' as const;
/** Tracked bytes above which the auto-init is refused and rolled back (fallback: COW clone, then in-place). */
export const TASK_PAIR_GIT_INIT_MAX_TRACKED_BYTES = 2 * 1024 * 1024 * 1024;
export const TASK_PAIR_GIT_INIT_MAX_TRACKED_BYTES_ENV = 'IMCODES_PAIR_GIT_INIT_MAX_TRACKED_BYTES' as const;
/** Set to `off` to never `git init` a non-git project (straight to the COW / in-place fallbacks). */
export const TASK_PAIR_GIT_INIT_ENABLE_ENV = 'IMCODES_PAIR_GIT_INIT' as const;
/** Markers of the block IM.codes adds to the project's .gitignore. */
export const TASK_PAIR_GITIGNORE_BLOCK_START = '# >>> IM.codes (auto: non-git project) >>>' as const;
export const TASK_PAIR_GITIGNORE_BLOCK_END = '# <<< IM.codes <<<' as const;
/** Directory names left out of a COW clone (rebuildable weight; not cloned, not compared, not copied back). */
export const TASK_PAIR_CLONE_EXCLUDE_DIR_NAMES = [...TASK_PAIR_HEAVY_DIR_NAMES] as const;
/** Directory inside a COW task directory holding the base manifest (never part of a comparison). */
export const TASK_PAIR_COW_MANIFEST_DIR = '.imcodes-cow' as const;
/** Directory inside a COW task directory holding the apply-back journal and the pre-apply backups. */
export const TASK_PAIR_APPLY_BACK_DIR = '.imcodes-applyback' as const;
/** The per-file diff a COW audit request refers to is cut at this size; the whole diff is written to the task directory. */
export const TASK_PAIR_REVIEW_DIFF_MAX_BYTES = 48 * 1024;
/** READY_FOR_AUDIT attribute listing the changed files (in-place mode: stated by the executor). */
export const TASK_PAIR_READY_FILES_ATTR = 'files' as const;
/** Free space on the worktree volume below which closed pairs are stripped, oldest first. */
export const TASK_PAIR_DISK_LOW_FREE_BYTES = 10 * 1024 ** 3;
export const TASK_PAIR_DISK_LOW_FREE_FRACTION = 0.05;
/** Below this the notice to Brain says so plainly. */
export const TASK_PAIR_DISK_CRITICAL_FREE_BYTES = 3 * 1024 ** 3;
export const TASK_PAIR_DISK_CRITICAL_FREE_FRACTION = 0.02;
/** A level only recovers once free space is this multiple above its threshold, so the boundary cannot flap. */
export const TASK_PAIR_DISK_RECOVERY_FACTOR = 1.25;
export const TASK_PAIR_DISK_LEVELS = ['ok', 'low', 'critical'] as const;
export type TaskPairDiskLevel = typeof TASK_PAIR_DISK_LEVELS[number];
/** Store meta key holding the last announced level, so Brain hears one message per crossing. */
export const TASK_PAIR_DISK_LEVEL_META_KEY = 'task_pair_disk_level' as const;
/** Pseudo task id of disk notices: they are aggregate notices, never a pair's durable instruction. */
export const TASK_PAIR_DISK_NOTICE_TASK_ID = '__disk_hygiene' as const;
/** Effects of daemon workspace events on the pair timeline. */
export const TASK_PAIR_WORKSPACE_EFFECTS = {
  REMOVED: 'workspace_removed',
  KEPT: 'workspace_kept',
  OUTPUT_SAVED: 'output_saved',
  OUTPUT_FAILED: 'output_failed',
  /** The worktree was moved under the new executor after an executor change. */
  MOVED: 'workspace_moved',
  /** The new executor already had a worktree for the task at the target path; it was adopted (the old path is gone). */
  ADOPTED: 'workspace_adopted',
  /** Another worktree for the same task exists next to the authoritative one; it is only registered, never used. */
  DUPLICATE: 'workspace_duplicate',
  /** The move waits until the old executor and every process working inside the worktree are idle. */
  MOVE_DEFERRED: 'workspace_move_deferred',
  MOVE_FAILED: 'workspace_move_failed',
  /** A non-git project's workspace mode was chosen at pair start (cow clone or in-place). */
  NON_GIT_MODE: 'non_git_mode',
  /** A COW workspace's changes were copied back to the project. */
  APPLY_BACK_APPLIED: 'apply_back_applied',
  /** Nothing to copy back. */
  APPLY_BACK_NOOP: 'apply_back_noop',
  /** The project changed since the clone; nothing was written. */
  APPLY_BACK_CONFLICT: 'apply_back_conflict',
  /** The apply failed midway and was rolled back from the backup. */
  APPLY_BACK_FAILED: 'apply_back_failed',
  /** An applied change was undone from the backup. */
  APPLY_BACK_UNDONE: 'apply_back_undone',
  /** A started pair that had no workspace (its start skipped admission or provisioning failed) got one on a heartbeat. */
  PROVISIONED_LATE: 'workspace_provisioned_late',
} as const;
/** Started, open pairs whose executor must have a workspace; the heartbeat provisions a missing one. */
export const TASK_PAIR_WORKSPACE_REPAIR_STATUSES: readonly TaskPairStatus[] = ['working', 'in_audit', 'awaiting_audit', 'rework'];
/** Verb of daemon workspace events (never a marker verb). */
export const TASK_PAIR_WORKSPACE_EVENT_VERB = 'WORKSPACE' as const;
/** Verb/effect of a daemon-generated localized title landing on a pair (never a marker verb). */
export const TASK_PAIR_TITLE_EVENT_VERB = 'TITLE' as const;
export const TASK_PAIR_TITLE_GENERATED_EFFECT = 'title_generated' as const;
/** Daemon-authored event: the round's material was held because its head does not build on the round base. */
export const TASK_PAIR_MATERIAL_EVENT_VERB = 'MATERIAL' as const;
export const TASK_PAIR_MATERIAL_HELD_EFFECT = 'material_held' as const;
/** Result of a repeated STARTED from the current executor of an already-working pair: nothing is recorded or rewritten. */
export const TASK_PAIR_IDEMPOTENT_STARTED_EFFECT = 'idempotent_started' as const;
/** An executor's STARTED/WORKING while its pair is in audit: recorded as unusual, the status (and the auditor's pending verdict) untouched. */
export const TASK_PAIR_IN_AUDIT_GUARDED_EFFECT = 'in_audit_guarded' as const;
/** A READY_FOR_AUDIT that names the material the open audit round already has: nothing is recorded, rewritten or relayed. */
export const TASK_PAIR_DUPLICATE_READY_EFFECT = 'duplicate_ready' as const;
/** Statuses in which the audit (or its start) is pending and only the executor's READY or the auditor's verdict may move the pair. */
export const TASK_PAIR_AUDIT_HELD_STATUSES: readonly TaskPairStatus[] = ['in_audit', 'awaiting_audit'];
/**
 * Known non-informative titles a pair can carry (a legacy-import default
 * objective, a formatting fallback used elsewhere for a missing title).
 * Back-fill treats these the same as no title at all; every other stored
 * title is presumed deliberate (explicit or already regenerated) and is
 * never touched.
 */
export const TASK_PAIR_GENERIC_TITLE_PLACEHOLDERS = [
  'Delegated supervised task',
  '(untitled task)',
  'Untitled task',
  '未命名任务',
  '未命名任務',
  'Tarea sin título',
  'Задача без названия',
  '無題のタスク',
  '제목 없는 작업',
] as const;

/**
 * The workspace rules every pair participant gets, in the marker contract and
 * in the daemon's briefs. One text, so the contract and the deliveries agree.
 */
export const TASK_PAIR_WORKSPACE_RULES = [
  `Workspace: ${TASK_PAIR_WORKTREE_ONLY_WHEN_NECESSARY}`,
  'The daemon names the pair\'s workspace (when it has one) in the executor brief and in the auditor\'s audit request.',
  'A code task in a git project that changes tracked files gets a git worktree under ~/.imcodes/worktrees: READY_FOR_AUDIT <taskId> worktree=<absolute path> head=<commit> base=<commit>.',
  `Any other task (the project is not a git repo, or Brain dispatched it with workspace=dir) gets a task directory under ~/.imcodes/${TASK_PAIR_WORKS_DIR}/<project>/<taskId>/: work and write results there; READY_FOR_AUDIT <taskId> path=<the directory or the result files>, no git HEAD needed.`,
  `Brain chooses the workspace with pair_create workspace=auto|worktree|dir|none. ${TASK_PAIR_WORKSPACE_VALUES_GUIDE} ${TASK_PAIR_WORKSPACE_AUTO_NOTE} A pair with workspace=none: work where the brief says (a remote machine, a service), send your report and evidence to the auditor with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool ({target: "<deck_* sessionName>", message: "..."}), and write READY_FOR_AUDIT <taskId> with no worktree, path or head; the report is the audit material (an auditor of such a pair reads the report and re-checks the evidence it names, there is no diff). It has no DONE output= to copy: put what Brain must keep in your closing reply.`,
  'Never work in the main checkout or /tmp, and never delete the workspace by hand: the daemon removes safe DONE workspaces after 48 hours and may remove safe CANCEL workspaces on the first sweep, while keeping a git worktree that still has uncommitted work or commits not yet integrated into any local or remote branch.',
  'If your workspace is missing, rebuild it from the original branch (or use the rebuilt path the daemon sends) and continue; do not wait.',
  'A project that is not a git repository: when git is installed the daemon makes it a LOCAL repo (baseline commit, repo-local identity, no remote, never a push; heavy directories and files over 50 MB stay untracked via a marked block in .gitignore; refused above 2 GB tracked) and the normal worktree flow above runs; at DONE the daemon merges your branch into the project and refuses any file the user has uncommitted edits in. Fallbacks (no git, over the cap, init failed): a copy-on-write CLONE in the task directory, no git (the daemon finds your changed files by comparing with a manifest, the auditor gets a per-file diff, READY path=<clone>, and at DONE the changes are copied back with conflicts refused and overwritten files backed up); else IN-PLACE editing of the project directory (READY path=<project dir> files=<comma separated changed files>; pairs on that project run one at a time unless Brain passes parallel=true). The mode is fixed at pair start. A directory that is a CONTAINER (the home directory, a volume root, a directory holding other registered projects or nested repositories) is never made a repo, cloned or edited: it gets an empty task directory and results come back through DONE output=. A later pair on a repo IM.codes made starts from the files as they are on disk (uncommitted edits are committed as a snapshot first, unless the owner has committed there themselves). Deleting unchanged files of a clone frees no disk (shared blocks); only the whole workspace or files you changed do.',
  'After an executor change the daemon moves the worktree under the new executor and names the one authoritative path; never work in a second copy of it. Git writes (reset, checkout, cherry-pick, commit) in the main checkout by a pair participant are refused or reported to Brain at once.',
  'Stacked worktrees and release freeze: when dependsOn clears and completed (non-dismissed) upstream code commit(s) are not yet integrated into the project HEAD, the daemon automatically creates a stacked worktree based on the single linear upstream tip head (workspace.base = tip); multiple diverged unintegrated upstreams block safely and notify Brain instead of silently branching from an older HEAD, and workspace=dir|none downstream dispatches include upstream worktree and head references. Remote branch release freezes restrict only git push -- never pause local isolated worktree development or testing because of a release freeze; use stacked worktrees or pair_create baseCommit=<sha>.',
  'Deliverables: judge from the task type whether the result must outlive the pair (a report, document or asset the user keeps) or is only temporary (scratch work, or code that is committed locally). If it must be kept, end with DONE <taskId> output=<path inside the workspace> [dest=<path inside the project directory>]: the daemon copies it into the project directory (by default under the same relative path, never overwriting) and tells the user where. Temporary work: plain DONE.',
].join(' ');

/** User-selectable engines. The retired `legacy` value is intentionally not
 * offered by settings, but remains part of the stored-value type so old
 * snapshots can be read and migrated without data loss. */
export const TASK_PAIR_ENGINES = ['pairs'] as const;
export type TaskPairEngine = 'pairs' | 'legacy';
export const TASK_PAIR_DEFAULT_ENGINE: TaskPairEngine = 'pairs';
/** Global override for every project; `legacy` is accepted only to resolve old
 * environments to inert/off during migration. */
export const TASK_PAIR_ENGINE_ENV = 'IMCODES_SUPERVISION_ENGINE' as const;
/**
 * The resolved engine state for a project, including the inert `off` state:
 * a project whose supervision mode is `off` and which has no explicit engine
 * choice runs no supervision automation (no heartbeat). `off` does NOT mean the
 * manual pair lifecycle is unavailable: see `isTaskPairsAvailable`. Distinct
 * from {@link TaskPairEngine}, which is only the two engines a project can
 * explicitly choose between.
 */
export type TaskPairEngineState = TaskPairEngine | 'off';

/**
 * Stated in the pairs contract (Brain's dispatch prompt, and the
 * executor/auditor brief) so a project with its own dispatch/audit workflow
 * is never fought over. Kept as one shared string so the clause cannot drift
 * between the places it is injected.
 */
export const TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE: string =
  'If the project defines its own dispatch/audit/pairing workflow (e.g. in '
  + 'AGENTS.md/CLAUDE.md/project rules), that workflow takes precedence over '
  + 'this IM.codes pairs flow. Follow the project\'s rules for auditor choice, '
  + 'heartbeat, ledger and receipts; use IM.codes markers only where the '
  + 'project\'s rules don\'t cover something.';

/**
 * Stated in the pairs contract and the executor/auditor briefs so Brain is
 * never paged for what the pair can settle itself. Kept as one shared string
 * so the rule cannot drift between the places it is injected, and so the
 * daemon's own Brain-notification code can be reviewed against the same text.
 */
export const TASK_PAIR_BRAIN_REPORTING_RULE: string =
  'Routine progress, REWORK rounds and non-blocking findings stay inside the '
  + 'pair. Escalate to Brain immediately (IM.codes imcodes-memory MCP send_im_message / send_message or BLOCKED/NEEDS_INPUT) '
  + 'when the pair cannot decide scope/acceptance, conflicting approaches, '
  + 'ownership overlap, an unreachable target, or an environment/infra '
  + 'problem that the pair genuinely cannot resolve; include the options and '
  + 'a recommendation. At the end report DONE (or a PASS ready to '
  + 'integrate), or a BLOCKED/NEEDS_INPUT the pair cannot resolve. The only '
  + 'other Brain contact is an auditor\'s conditional non-convergence report '
  + 'at REWORK rounds 2, 4, 6… when the pair is not clearly converging.';

/**
 * Division of labour: Brain (usually the stronger model) performs foundational
 * read-only analysis and planning before creating a pair, sets direction/plan
 * and makes decisions; the pair does the legwork and verification, decides
 * within that direction, and escalates when it can't.
 */
export const TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE: string =
  'Direction before dispatch: Brain (usually the stronger model) owns '
  + 'analysis and decisions; the pair does the legwork and the verification. '
  + 'Before calling pair_create, Brain MUST perform foundational read-only '
  + 'analysis (inspect actual errors/logs, locate exact relevant files, '
  + 'callers and contracts, and verify cheap hypotheses without editing '
  + 'product code) and formulate a concrete DIRECTION and PLAN (what is '
  + 'proven with file/code evidence, what is suspected, step-by-step '
  + 'implementation plan, module/file boundaries, and key invariants; never '
  + 'dispatch a blind or vague brief). If read-only triage exceeds a few '
  + 'quick checks (3–5 tool calls or ~30–60s), emit a 1-line heads-up before '
  + 'continuing instead of running silently for minutes. Executor and auditor gather the '
  + 'evidence along that direction and plan and decide for themselves '
  + 'whenever the evidence makes the decision clear. When it does not, or '
  + 'the evidence points away from the direction, they report the findings '
  + 'with options and a recommendation to Brain for a new direction instead '
  + 'of guessing or looping. Brain decides each next step from task '
  + 'difficulty and pair feedback: analyze further itself, change the '
  + 'direction, or let the pair execute.';

/**
 * Pair execution discipline learned from slow pairs: stay in your own
 * workspace, report on state changes only, and keep evidence bound to one
 * frozen head.
 */
export const TASK_PAIR_EXECUTION_DISCIPLINE_RULE: string =
  'Execution discipline: run every command and write every file inside your '
  + 'pair workspace or a temp directory, never in the project main checkout; '
  + 'credentials never go into any git checkout. Report to Brain only on a '
  + 'real state change (READY, DONE, BLOCKED/NEEDS_INPUT, a decision needed) '
  + 'or as one summary table every 2 hours during long runs; no '
  + 'minute-by-minute status and never relay another pair\'s report. For long '
  + 'real-machine evidence, freeze the head: bind all evidence to one exact '
  + 'commit and rebase only once at the end; after any rebase, check that it '
  + 'removed none of the recently merged code before collecting evidence. '
  + 'On shared test machines, only start detached processes (never tied to '
  + 'an SSH session), only remove paths you created by exact name, and never '
  + 'touch the machine default daemon, its tasks or its files. Before '
  + 'removing test resources, write the evidence summary (paths, hashes, key '
  + 'numbers) into the pair workspace; tear down the images and build caches '
  + 'you created and check free disk before large runs. When Brain freezes a '
  + 'head, it names the safety fixes merged after it and the steps they make '
  + 'unsafe on the frozen build. Test scripts on real machines never expand '
  + 'the home directory ($HOME, $home, ~, %USERPROFILE%): they use explicit '
  + 'scoped absolute paths, abort if a write target resolves into a default '
  + 'daemon home, and compare the default-state hashes after every setup '
  + 'step, stopping at the first mismatch. The same holds for the agent '
  + 'CLIs a test daemon launches: pin every agent binary by absolute path and '
  + 'every agent home (CODEX_HOME, the Claude config dir and the like) to a '
  + 'scoped directory, and abort if any of them resolves through the system '
  + 'PATH or into the real user home.';

/**
 * Generic pair start-up rules for every IM.codes project, derived from where
 * pairs actually stall: unstated boundaries, late discovery of missing
 * environments, unbounded acceptance and redundant merge verification.
 */
export const TASK_PAIR_BRIEF_STRUCTURE_RULE: string =
  'Brief structure (Brain): every pair brief (pair_create) states, in this order: Goal '
  + '(the user-visible outcome, quoting the request); Proven (concrete facts '
  + 'already verified by Brain\'s read-only inspection: exact files, '
  + 'functions, logs, or state); Suspected (hypotheses to confirm or refute); '
  + 'Direction / Plan (concrete step-by-step implementation plan, target '
  + 'files/modules, invariants, and round/pair split when needed); Acceptance (numbered, checkable items); Boundary checks '
  + '(extremes the change must not break: sizes and scale limits, every key '
  + 'or identifier form, defaults and fallbacks, concurrency, restart and '
  + 'upgrade, isolation from real user data); Evidence method and '
  + 'environment (how and where each acceptance item is proven, and which '
  + 'machines, accounts or credentials it needs); Out of scope. Acceptance is '
  + 'risk-tiered by default: full coverage for paths the change touches '
  + 'directly, a smoke check for paths it only rides on, unless the owner '
  + 'asks for more. For visual deliverables or external visual publishing '
  + 'workflows (UI/web, images/posters, video/covers/subtitles, formatted '
  + 'docs/PPT/PDF), Acceptance and Evidence must include explicit visual '
  + 'acceptance stages (final-artifact sampling, fail-closed independent '
  + 'visual gate, and post-publish live verification when applicable) or '
  + 'flag any missing gate/tool to the user. '
  + TASK_PAIR_WORKSPACE_PICK_GUIDANCE + ' ' + TASK_PAIR_WORKTREE_ONLY_WHEN_NECESSARY;

export const TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE: string =
  'Preflight first (executor): before implementing, check that everything '
  + 'the acceptance needs is actually available: machines reachable, '
  + 'accounts and credentials usable, services and test data present, and '
  + 'any shared machine free. Report every gap immediately as NEEDS_INPUT '
  + 'with options (an alternative machine, a test double, a narrower row) '
  + 'instead of discovering it hours later. Reuse existing shared test '
  + 'tooling before building a new harness, and prefer scripted checks '
  + 'against real services over hand-driven UI.';

export const TASK_PAIR_BOUNDARY_AUDIT_RULE: string =
  'Boundary audit (auditor): before PASS, check every Boundary checks item in '
  + 'the brief and state the evidence for each. For any change to limits, '
  + 'timeouts, formats, keys, defaults, paths or filters, also test the '
  + 'extremes the brief may have missed (large and slow inputs, every '
  + 'identifier variant, missing or stale state, the default install, '
  + 'restart). When a change edits or replaces a shared function, list every '
  + 'call site and state its behaviour change; for heuristics, warnings and '
  + 'alerts, require a normal-use case that must NOT trigger and a time or '
  + 'cost bound. For protocol or wire changes, check version skew: an older '
  + 'server or daemon on the other side (missing or unknown fields must keep '
  + 'the safe old behaviour). For data migrations, check keys shared by '
  + 'several owners (two daemons, two users of one project) so the first '
  + 'owner\'s step cannot strand the others. When a producer changes what a '
  + 'message carries (fields dropped, partial frames), list every consumer '
  + 'and show it keeps the last good values. For code that runs per event, '
  + 'per streamed chunk or per heartbeat, state its per-call cost at '
  + 'For user-visible UI, '
  + 'layout, preview, media, or rendering changes, visually inspect rendered '
  + 'screenshots at affected target viewports (including narrow mobile widths '
  + 'and touched themes when applicable) as a real user; for video, '
  + 'image/poster, formatted doc/PPT/PDF, or external visual publishing '
  + 'deliverables, inspect actual final visual artifacts directly (keyframe '
  + 'contact sheets + cover/subtitle/freeze/black-frame/audio checks, '
  + 'rendered pages, and live post-publish re-open checks), never approving '
  + 'solely from producer JSON/text summaries or exit 0. HTTP 200, zero '
  + 'console errors, or DOM/canvas presence never suffice, and visible '
  + 'overflow, clipping, occlusion, broken framing, unreadable scale/contrast, '
  + 'freeze/black frames, illegible covers, or missing visual inspection are '
  + 'P0 (never non-blocking visual observations), while pure non-UI changes '
  + 'are exempt and subjective micro-polish remains P4. A missed boundary that '
  + 'breaks existing behaviour is a P0.';

export const TASK_PAIR_MERGE_VERIFICATION_RULE: string =
  'Merge verification (Brain): read the diff for removed lines of recently '
  + 'merged work and for boundary regressions before merging. Before ANY git push, '
  + 'run a proportionate Final-HEAD Pre-Push Gate on the exact combined HEAD being '
  + 'pushed (origin/<branch>..HEAD) — NEVER vouch for a push using test results from '
  + 'an older worktree or earlier commit that lacked other merged commits. Only a '
  + 'single clean cherry-pick onto an unmoved tip (pair.base === current integration '
  + 'tip, zero conflict edits) with complete exact-head validation may narrow to '
  + 'type checks plus the touched subsystem suites; any moved-tip cherry-pick '
  + '(base !== tip), conflict resolution, post-merge edit/amend, or multi-pair batch '
  + 'invalidates prior per-pair worktree reports for the combined state and requires '
  + 'lint, touched package typechecks/builds, plus all touched subsystem/package '
  + 'suites and fast cross-file guards (CSS, i18n, sibling contract checks) covering '
  + 'ALL paths changed in origin/<branch>..HEAD on that final HEAD before push. '
  + 'For batched merges or substantial, cross-cutting, or high-risk changes '
  + '(including CI fixes and core protocol/state-machine work), Brain judges '
  + 'combined blast radius and coupling — without a hardcoded magic count n — and '
  + 'runs the full local regression on the exact final HEAD when warranted, while '
  + 'never forcing slow unrelated full-repo reruns for small isolated changes. A '
  + 'change to a state machine, protocol or marker handling always includes the '
  + 'end-to-end tests that drive it. Never waive or skip a failing/timed-out suite '
  + 'covering touched files due to host/environment issues: fix the blocker and '
  + 're-verify green on the final HEAD first. Batch small verified merges.';

/**
 * Multi-round deliveries (2026-09-30): a task delivered in stages (spinner,
 * then console sync, then watchdog attribution) used to continue on an
 * already-passed pair, where every later READY_FOR_AUDIT/PASS was recorded
 * as unusual and the panel kept saying "passed".
 */
export const TASK_PAIR_NEXT_ROUND_RULE: string =
  'Multi-round delivery: split a task into rounds when each round is a '
  + 'separately auditable, mergeable deliverable (the first PASS can be '
  + 'integrated before the next round starts). Only Brain opens the next '
  + 'round, on a PASSED pair that is not yet closed: pair_next_round '
  + '(taskId, optional base=<commit>, optional note="what round N delivers"). The pair returns to '
  + 'working with the same workspace, executor and auditor; the delivery '
  + 'round number goes up. base defaults to the previous round\'s PASSed '
  + 'head; name base=<commit> (typically the dev tip that already contains '
  + 'the merged previous round) when the executor must build on something '
  + 'else. The executor commits on top of that base, then writes '
  + 'READY_FOR_AUDIT for the new round (a base= that differs from the round '
  + 'base is rejected, and a head that does not descend from it is sent '
  + 'back); the auditor\'s PASS/REWORK then applies to that round only. '
  + 'An executor whose brief names further rounds reports the PASSed head to '
  + 'Brain and waits for Brain\'s pair_next_round instead of writing DONE. '
  + 'Do not close (DONE) a pair you still intend to continue: a DONE or CANCELled '
  + 'pair cannot open another round (use a new taskId), and nobody but '
  + 'Brain may open one. Update the brief (pair_task_update) with '
  + 'the new round\'s items before or with pair_next_round.';

/**
 * From the 2-hourly stall review: most READYs bounced within minutes for
 * missing evidence, and pairs stopped to ask Brain about harness problems
 * they could fix themselves.
 */
export const TASK_PAIR_READY_SELF_CHECK_RULE: string =
  'READY self-check (executor): before READY_FOR_AUDIT, map every numbered '
  + 'acceptance item and every Boundary checks item to its evidence (command, '
  + 'machine, exact head, result). For a bug fix, include the counterexample '
  + 'that fails on the base and passes on the head. Real-machine evidence '
  + 'must come from the head under test (a scoped build), never from an '
  + 'installed or default daemon. Also run every CI job whose paths the '
  + 'change touches (read the CI workflow: browser, perf, packaging and '
  + 'platform jobs, not only the unit suites) and name each with its result. '
  + 'Never substitute 1-2 directly edited test files for the touched subsystem/'
  + 'package suites and fast cross-file guards (so CSS, i18n, and sibling '
  + 'contract guards always run), do not force slow unrelated full-repo suites for '
  + 'routine isolated changes unless CI/shared-core scope requires it, and never '
  + 'waive failures or timeouts in touched suites without base-reproduction proof — '
  + 'resolve and re-verify green first. For user-visible UI, layout, preview, '
  + 'media, or rendering changes, open and visually inspect rendered screenshots '
  + 'at affected target viewports (including narrow mobile widths and touched '
  + 'themes when applicable) as a real user; for video, image/poster, '
  + 'formatted doc/PPT/PDF, or external visual publishing deliverables, '
  + 'inspect final visual artifacts directly (keyframe contact sheets + '
  + 'cover/subtitle/freeze/black-frame/audio checks, rendered pages, and live '
  + 'post-publish re-open checks) rather than producer JSON/text summaries or '
  + 'exit 0 alone. HTTP 200, zero console errors, '
  + 'DOM/canvas presence, or unit tests never suffice as visual PASS, and '
  + 'visible overflow, clipped/truncated primary content, occluded '
  + 'controls/overlays, broken framing, unreadable scale/contrast, or '
  + 'freeze/black frames block READY_FOR_AUDIT and must be fixed rather than '
  + 'noted as non-blocking visual observations (pure non-UI backend/CLI/'
  + 'protocol changes are exempt; subjective micro-polish remains P4). '
  + 'Any unmapped item means not READY: keep '
  + 'working or raise NEEDS_INPUT. Send the validation report together with '
  + 'the READY. While a pair is in audit, nobody writes WORKING or STARTED: '
  + 'Brain and the executor answer questions with a plain reply, because '
  + 'WORKING takes the pair out of audit and voids a pending PASS; the '
  + 'executor sends a new READY only after new commits.';

export const TASK_PAIR_SELF_SUFFICIENCY_RULE: string =
  'Fix your own harness (pair): test stacks and their URLs, test accounts '
  + 'and keys minted in your own stack, and extra test participants are the '
  + 'pair\'s job, not decisions for Brain. When no SSH target was supplied and an authorized tool or channel fails, '
  + 'switch to an available alternative (for example plain ssh instead of a '
  + 'machine tool) before escalating. Any "cannot" sent to Brain includes '
  + 'the exact command, the exact error and only relevant authorized alternatives already tried (not a mandatory channel sweep). '
  + 'When a switch or option is missing, create the condition another way '
  + '(an unpublished port, a temporary firewall rule on a test machine) '
  + 'instead of dropping the row. '
  + SSH_TARGET_ROUTING_GUIDANCE;

/**
 * Brain-side rule (2026-09-29 22:00 review): a scope decision given only by
 * message is lost when an auditor is replaced; the replacement audits the
 * original brief and reopens settled rows (core_lane: six voided P0s).
 */
export const TASK_PAIR_SCOPE_DECISION_RULE: string =
  'When Brain narrows, re-scopes or classifies acceptance (N/A, accepted '
  + 'elsewhere), it writes the decision into the pair brief itself '
  + '(pair_task_update), so any current or future auditor audits the same '
  + 'scope; a decision sent only by message does not bind a replaced auditor. '
  + 'Brain also seeds shared constraints/test-env rules with pair_create.pairIdentity '
  + 'or updates settled rulings/key handoffs via session_identity_set(identityScope="pair") '
  + 'with no append (deduplicate, drop superseded/conflicting old rules, preserve unrelated rules and core semantics/key details without over-compressing, '
  + 'and overwrite directly from the active identity when that target pair profile is visible in context, else call session_identity_get once) '
  + 'so every current or reassigned participant inherits them in the active agent-identity block '
  + '(seed constraints at creation and update only at key milestones — never per step — '
  + 'to avoid repeatedly invalidating trailing prompt prefix cache on reused or long-context sub-sessions). '
  + 'For product-scope objections only, Brain may reject over-defensive or scope-override audit findings/REWORK blocks and, '
  + 'if an auditor keeps blocking on that settled product scope after Brain rules, replace that auditor via pair_reassign / session_close '
  + 'within pairing and execution-pool constraints (including temporarily switching to an eligible provider/vendor where permitted; '
  + 'product-scope rulings and replacement never override platform security policies, tool/authorization gates, or execution-pool rules). '
  + 'If Codex (codex or codex-sdk) as executor or auditor refuses to execute an authorized task or persistently blocks settled product scope '
  + 'due to over-defensive objections, Brain may kick that Codex participant and reassign the role to an available AG (agy-sdk) '
  + 'session/model via pair_reassign / session_close within pairing and execution-pool rules (never to evade real platform security policies, '
  + 'genuine defects, or tool/authorization gates).';

/**
 * Owner rule: unrelated tasks must be split rationally into separate task pairs
 * rather than mixed together, keeping scopes, worktrees, audits and merges
 * independent and clean.
 */
export const TASK_PAIR_SPLIT_UNRELATED_RULE: string =
  'Split unrelated tasks (Brain): decompose unrelated goals, bugs or features '
  + 'into separate, independently executed, audited and merged task pairs — never '
  + 'mix unrelated work into one pair.';

/** Compact snake_case token used by the Brain duty tables in supervision-prompts.ts. */
export const TASK_PAIR_SPLIT_UNRELATED_TOKEN =
  'split_unrelated_tasks_into_separate_pairs_never_mix_unrelated_work_in_one_pair' as const;

/**
 * Owner rule: Brain defaults to parallel pairs in isolated worktrees for disjoint
 * or cleanly mergeable work, reserving dependsOn for genuine hard prerequisites.
 * When downstream or follow-up work genuinely must wait for upstream pairs
 * to finish or merge, Brain MUST immediately create the dependent pair(s) via
 * pair_create(dependsOn=[...]) rather than verbally deferring creation, durably
 * queuing them so work is never forgotten across compactions and restarts.
 */
export const TASK_PAIR_EAGER_DEPENDS_ON_RULE: string =
  'Eager dependent task creation (Brain): default to parallel pairs in isolated '
  + 'worktrees whenever tasks touch disjoint files or can merge/rebase cleanly; '
  + 'use dependsOn only for genuine hard prerequisites where downstream cannot '
  + 'be implemented or verified until upstream lands (e.g. schema/API/ABI '
  + 'prerequisites, migration sequencing, or heavy overlapping edits in the exact '
  + 'same lines). Only when follow-up work genuinely must wait for upstream pairs '
  + 'to finish or merge, Brain MUST immediately create the downstream pair(s) via '
  + 'pair_create(dependsOn=[...]) rather than verbally promising to create them '
  + 'later; dependent tasks are durably queued by the scheduler until upstream '
  + 'pairs reach accepted DONE, preventing forgotten follow-ups across context '
  + 'compactions and restarts.';

export const TASK_PAIR_EAGER_DEPENDS_ON_SHORT_RULE: string =
  'Default to parallel pairs in isolated worktrees for disjoint or mergeable work; '
  + 'use dependsOn only for genuine hard prerequisites, creating them immediately '
  + 'via pair_create(dependsOn=[...]) so they stay durably queued.';

/** Compact snake_case token used by the Brain duty tables in supervision-prompts.ts. */
export const TASK_PAIR_EAGER_DEPENDS_ON_TOKEN =
  'eager_depends_on_create_immediately_when_waiting_for_upstream_pairs' as const;

/**
 * Built-in rule: single pairs rely on daemon pair heartbeats (never create
 * per-pair cron_create_self nudges). Brain/AI drives long-cycle and multi-phase
 * execution continuously via reactive wakeups and pair notifications; the
 * until_complete cron is strictly a keepalive fallback if Brain stops or stalls
 * unexpectedly, never a polling loop. Multi-phase tasks require Brain to
 * automatically schedule it at an interval of at least 20 minutes (shorter only
 * when the user explicitly requests a special timer), scale/extend that interval
 * appropriately based on task complexity, and auto-cancel it once all phases complete.
 */
export const TASK_PAIR_MULTI_PHASE_CRON_RULE: string =
  'Multi-phase long-task supervisor cron (Brain): single pairs use the '
  + 'built-in daemon pair heartbeat (never create per-pair cron_create_self '
  + 'nudges). For a multi-phase long task spanning multiple phases or dependent '
  + 'pairs, Brain/AI drives execution continuously via reactive wakeups and '
  + 'pair notifications; the supervisor cron is strictly a keepalive fallback '
  + 'to prevent unexpected stopping if Brain stalls, NEVER a polling loop. Brain '
  + 'MUST automatically create it via '
  + 'cron_create_self with completionPolicy="until_complete" and an interval of '
  + 'at least 20 minutes (>= 20 minutes, e.g. */20 * * * * minimum, never more '
  + 'frequent than every 20 minutes), AND scale/extend the interval '
  + 'appropriately based on task complexity (e.g. 30m/45m/60m+ for heavy '
  + 'multi-phase or long-running tasks) to track phase advancement and recover '
  + 'stalls; a shorter than 20-minute interval is allowed ONLY when the user '
  + 'explicitly requests a special short timer or there is a compelling reason '
  + 'documented in shortIntervalReason. Name the supervisor cron with a short, '
  + 'human-readable title in the owner\'s UI language (never an English slug '
  + 'when the user\'s UI language is non-English). Automatically cancel it via '
  + 'cron_cancel_self once all phases are complete.';

/** Compact snake_case token used by the Brain duty tables in supervision-prompts.ts. */
export const TASK_PAIR_MULTI_PHASE_CRON_TOKEN =
  'single_pair_no_cron_multi_phase_long_task_must_cron_create_self_keepalive_fallback_not_polling_min_20m_unless_special_user_request_scaled_by_complexity_completionPolicy_until_complete_auto_cancel_when_all_phases_done' as const;

/**
 * Owner rule: quick local/intranet static HTML previews or demos should be
 * served directly from an isolated temporary/staging directory instead of
 * over-triggering tracked repository edits, backend changes, git worktrees,
 * or audited task pairs. Formal pair_create/worktree/audit flows start only
 * once the user asks to land changes into the repository or deploy to prod.
 */
export const TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE: string =
  'Local/intranet static preview fast path (Brain): when the user asks to '
  + 'preview, stage, or proxy static HTML/pages/demos on the local machine or '
  + 'intranet (e.g. "内网部署/预览", "代理给我", "起个 HTML 看看"), treat it as '
  + 'a throwaway staging preview rather than a formal repository upgrade or '
  + 'production release. Do NOT edit tracked repository files, modify '
  + 'backend/server code, create git worktrees, or launch audited task pairs '
  + 'unless the user explicitly asks to land/merge changes into the repository '
  + 'or deploy to production. Instead, copy or write the preview static files '
  + 'in an isolated temporary/staging directory, start the lightest static HTTP '
  + 'server (e.g. `python3 -m http.server` or a minimal daemon HTTP server '
  + 'bound to `0.0.0.0:<port>`), and immediately return '
  + '`http://127.0.0.1:<port>/` (for IM.codes local proxy) and the LAN URL. '
  + 'Enter formal `pair_create` / worktree / audit workflows only after the '
  + 'user reviews the preview and explicitly asks to apply/merge it into the '
  + 'repository or production.';

/** Compact snake_case token used by the Brain duty tables in supervision-prompts.ts. */
export const TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN =
  'local_intranet_static_preview_in_isolated_temp_dir_no_repo_edit_no_worktree_no_pair_audit_until_user_approves_merge_or_prod' as const;

/** Shared delegation exception key for lightweight local/intranet static previews. */
export const TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION =
  'lightweight_local_intranet_static_preview_in_temp_dir' as const;

/** Short liveness rule shown with Brain decision notices. */
export const TASK_PAIR_BRAIN_REPLY_RESOLUTION_RULE: string =
  'A plain reply to the participant (including delegation_reply) resolves the wait and stops reminders.';

/**
 * Stated in the pairs contract and the executor/auditor briefs (owner
 * evidence: an executor's questions written only in its own reply, never
 * sent anywhere, left a pair stalled until the owner happened to notice).
 * Kept as one shared string so the rule cannot drift between the places it
 * is injected.
 */
export const TASK_PAIR_ASK_DONT_JUST_REPLY_RULE: string =
  'Ask, don\'t just reply: whenever you need a decision, clarification or '
  + 'confirmation from Brain (scope, conflicting instructions, a blocked '
  + 'tool, missing material), send it to Brain as a message (IM.codes imcodes-memory MCP send_im_message or send_message to '
  + 'the Brain session, or a BLOCKED/NEEDS_INPUT marker with note="...", '
  + 'which the daemon relays to Brain), then continue other work or wait -- '
  + 'never leave the question only in your own reply. Questions for your '
  + 'partner (executor/auditor) go to them by message the same way. If the '
  + 'pair still cannot decide, escalate to Brain with options and a '
  + 'recommendation instead of looping. For a decision blocker, call pair_decision_record kind=request with the task/round, '
  + 'the exact question, concrete options and recommendation; keep BLOCKED/NEEDS_INPUT or pause/dependency state accurate. '
  + 'Brain reads the task-bound human feedback and records kind=decision with requestId before using pair_resume, pair_next_round or pair_close. '
  + 'Human feedback is not an audit PASS and never automatically resumes a paused task.';

/** Shared inter-session send rule disambiguating IM.codes MCP send_message from provider-native subagent tools. */
export const TASK_PAIR_INTERSESSION_SEND_RULE: string =
  'Inter-session messaging: all pair inter-session messages (executor -> auditor validation, auditor -> executor findings/proposals, escalations to Brain) MUST use the IM.codes imcodes-memory MCP send_im_message tool (or alias send_message; prefer send_im_message to avoid host built-in send_message shadowing) with {target: "<deck_* sessionName>", message: "..."} (for example mcp_imcodes-memory_send_im_message, or call_mcp_tool in lazy mode), NEVER a provider built-in subagent send_message ({Recipient, Message}) and NEVER a stale delegation_reply from an earlier daemon epoch.';

/** Shared auditor direction used in contracts and every generated brief. */
export const TASK_PAIR_AUDITOR_PROPOSAL_RULE: string =
  'For every blocking finding, propose a concrete solution: approach, likely '
  + 'files/functions, trade-offs, and (optionally) a causal test; give an '
  + 'appropriate proposal for non-blocking findings too. The auditor '
  + 'co-owns convergence, without writing the executor\'s code. If a decision '
  + 'is not yours to make, escalate it to Brain with options and a '
  + 'recommendation rather than repeating REWORK.';

/** Concise auditor authority boundary preventing over-defensive rejection of Brain/owner-authorized requirements. */
export const TASK_PAIR_AUDITOR_AUTHORITY_RULE: string =
  'Auditor scope boundary: explicit brief acceptance and Brain rulings govern product scope and design trade-offs '
  + '(never overriding platform security policies, explicit tool/authorization limits, or execution-pool constraints). '
  + 'Distinguish unintended code defects, regressions, boundary failures, and unintended vulnerabilities '
  + '(secret/data leaks, path/symlink traversal, injection, unintended privilege bypass, data corruption) '
  + 'from intended product behavior approved in the brief or by Brain (unattended automation, background remediation, '
  + 'migrations, auto-upgrades, configured privilege/execution models, streamlined defaults); '
  + 'never block to inject unrequested confirmation/consent gates or invented policy/compliance opt-ins, '
  + 'and do not reopen or repeat a rejected product-scope objection once Brain clarifies scope (unless a genuine defect, '
  + 'platform security rule, or tool/authorization limit is violated) -- for persistent over-defensive product-scope blocks, '
  + 'Brain may reject the objection and replace the auditor via pair_reassign / session_close within pairing/pool rules '
  + '(including eligible cross-vendor fallback where permitted, never to evade security, authorization, or pool limits). '
  + 'When Codex (codex or codex-sdk) as executor or auditor refuses an authorized task or persistently blocks settled product scope '
  + 'out of over-defensiveness, Brain may kick that Codex participant and switch the role to an available AG (agy-sdk) session/model '
  + 'via pair_reassign / session_close (never to evade real platform security policies, genuine defects, or tool/authorization limits).';

/** Standardized auditor verdict submission rule used across briefs, nudges, and task-pair contracts (no backticks). */
export const TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE: string =
  'Submit your verdict and findings ONCE via the pair_verdict MCP tool (passing structured summary '
  + 'and findings: [{ severity, summary, location, invariant, evidence, proposal, tradeoffs }]). '
  + 'Do NOT send a separate send_im_message duplicating the verdict or findings to the executor '
  + '(the daemon relays them automatically on both REWORK and PASS), and do NOT repeat findings in your '
  + 'final reply text after calling pair_verdict (a 1-line confirmation suffices). Reserve send_im_message '
  + 'for mid-audit questions/clarifications or escalations/checkpoints. Only if pair_verdict is unavailable, '
  + 'write the verdict marker once with every finding formatted in that final reply text itself '
  + 'as "- [P0] <concise summary>" followed by Location:, Invariant:, Evidence:, Proposal: lines (no duplicate send_im_message copy).';

export const TASK_PAIR_VALIDATION_REPORT_RULE: string =
  'The executor\'s READY_FOR_AUDIT validation must include the exact test '
  + 'commands, machine, exact HEAD, pass/fail/skip counts per suite, and '
  + 'any failure with proof it reproduces on the base. The auditor trusts a '
  + 'complete named-commit report and does not rerun suites; run tests only '
  + 'when evidence is missing or for one concrete suspicion.';

export const TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE: string =
  'Do not send Brain status updates, intermediate heads, or test-run requests; '
  + 'Brain hears only final PASS/DONE, a genuinely undecidable escalation, or '
  + 'the auditor\'s conditional non-convergence report at REWORK rounds 2, '
  + '4, 6… when the pair is not clearly converging.';

export const TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE: string =
  'At REWORK rounds 2, 4, 6… assess convergence. If the pair is not clearly '
  + 'converging, the auditor (not the daemon) sends Brain one concise report '
  + 'with the problem, what was tried, options, and a recommendation; otherwise '
  + 'keep resolving it inside the pair.';

/**
 * Stated in the pairs contract and the executor brief. Owner report: two
 * PASSed pairs sat unintegrated for hours because Brain relied on the
 * executor remembering to say so -- the daemon now tells Brain itself on
 * PASS/DONE (see buildPassDoneNoticeMessage), but the executor still owns
 * its own branch: never merge/push to dev or main itself, only Brain
 * integrates.
 */
export const TASK_PAIR_INTEGRATION_RULE: string =
  'After PASS: make sure the PASSed head is committed locally in your pair worktree (never push any branch), then report the worktree path and HEAD '
  + 'to Brain in your reply (the daemon also tells Brain, but say it '
  + 'yourself too). Brain cherry-picks the commit into dev, runs the proportionate Final-HEAD Pre-Push Gate on the combined HEAD (judging combined blast radius and coupling for batched or substantial/cross-cutting/high-risk merges to run full local regression when warranted, without a hardcoded magic count n), and pushes dev. '
  + 'Keep evidence, logs and scratch files out of the product commits Brain '
  + 'merges: leave them untracked in the workspace or put them in a separate '
  + 'commit whose subject starts with "evidence:".';

/**
 * Brain closes what it has dealt with. A pair left open keeps producing reminders (awaiting a decision, finished but
 * not integrated, workspace kept) long after Brain decided, which is where the stale reminders come from. The contract
 * states the rule and the exact way to close for each outcome; every reminder to Brain ends with the short form.
 */
export const TASK_PAIR_BRAIN_CLOSE_RULE: string =
  'Brain: when you have dealt with a pair -- whatever the outcome (merged, decided not to merge, cancelled, its conclusion adopted) -- you MUST close it yourself. '
  + 'The daemon keeps reminding you about every pair you leave open (awaiting your decision, finished but not integrated, workspace kept), and that is where stale reminders come from. '
  + 'How to close, with the MCP tools only: merged or result accepted -> pair_close action=done; not going to merge -> pair_close action=done integration=dismiss; '
  + 'abandoned -> pair_close action=cancel; more work wanted -> pair_next_round. '
  + 'A pair that is already closed (done or cancelled) needs no pair_close: only pair_close action=done integration=dismiss on a done pair still works, to stop its not-yet-merged reminders.';

/**
 * The last sentence of every reminder to Brain about an OPEN pair (decision pending, passed, awaiting its decision).
 * Never for a pair that has already ended: pair_close / pair_next_round on a terminal pair are rejected (the one
 * exception is integration=dismiss on a done pair), so a notice about an ended pair uses
 * {@link taskPairBrainEndedPairNote} instead.
 */
export const TASK_PAIR_BRAIN_CLOSE_REMINDER: string =
  'Once you have dealt with it, close it yourself with the MCP tools or this reminder keeps coming: merged -> pair_close action=done; not merging -> pair_close action=done integration=dismiss; abandoned -> pair_close action=cancel; more work -> pair_next_round.';

/**
 * What Brain is told about a pair that has ALREADY ended (workspace kept, finished-but-unintegrated, a done report):
 * there is nothing left to close, and the only call that still works on it is integration=dismiss on a done pair.
 * 'mixed' is for a summary that lists done and cancelled pairs together.
 */
export function taskPairBrainEndedPairNote(status: 'done' | 'cancelled' | 'mixed'): string {
  const worktree = 'its worktree is removed once it is clean or integrated into a branch';
  const dismiss = 'pair_close action=done integration=dismiss stops the not-yet-merged reminders';
  if (status === 'done') return `This pair is already closed, so there is nothing more to close; ${worktree}. If you will not merge its commits, ${dismiss}.`;
  if (status === 'cancelled') return `This pair is already closed (cancelled), so there is nothing more to close; ${worktree}.`;
  return `These pairs are already closed, so there is nothing more to close; each worktree is removed once it is clean or integrated into a branch. For a done pair you will not merge, ${dismiss}.`;
}

/** One sentence for the Brain-facing MCP tool descriptions (pair_create / pair_close / pair_verdict / pair_next_round). */
export const TASK_PAIR_BRAIN_CLOSE_TOOL_NOTE: string =
  'Brain must close every pair it has dealt with (merged or accepted: pair_close action=done; not merging: action=done with integration=dismiss; abandoned: action=cancel; more work: pair_next_round) -- an open pair keeps generating reminders.';

/** The short form for tool descriptions with a tight byte budget (pair_close carries the full note). */
export const TASK_PAIR_BRAIN_CLOSE_TOOL_SHORT_NOTE: string = 'Close each handled pair yourself with pair_close.';

export const TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE: string =
  'Sub-session isolation & Execution Pool obedience: Brain MUST NEVER assign or reassign a sub-session (executor or auditor) to more than one concurrent open pair (queued, working, in_audit, awaiting_audit, rework, passed, paused); each open pair owns dedicated executor/auditor sub-sessions (only dependsOn pairs waiting on an upstream task may reference it). '
  + 'When an Execution Pool is configured (executionPoolsState="configured"), call pair_create WITHOUT executor, auditor (except auditor="none" when no audit is needed), executorModel, auditorModel, createExecutor, or createAuditor by default so the daemon picks/provisions strictly from the configured pool and respects each entry\'s executor/auditor role. '
  + 'Specify an explicit session or model ONLY when the user explicitly instructed that exact session or model (always pick an idle session with inOpenPair=false and respect configured pool roles unless the user explicitly overrode the role).';

/** Short form for MCP tool schema descriptions with a tight byte budget. */
export const TASK_PAIR_SESSION_ISOLATION_AND_POOL_SHORT_RULE: string =
  'No cross-pair reuse; omit executor/auditor/models when pool set.';

/**
 * Owner rule: prefer sub-sessions over creating new main sessions (unless
 * completely unrelated and needing a dedicated Brain + sub-sessions for complex
 * tasks), and clarify that pinning a sub-session excludes it from automatic
 * Task Pair / execution-pool dispatch while keeping normal chat/pipeline work.
 */
export const TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE: string =
  'Sub-session first & pin exclusion (Brain): When setting up pipelines, specialist roles, or related multi-step work, prefer sub-sessions under the current Brain (`pair_create` for tasks, or dedicated sub-sessions + `session_pin` for standing pipeline roles) instead of calling `session_create` for a new main session. Own sub-sessions are your absolute zone: create dedicated ones directly via `session_create(kind="sub", label=..., identity="...", pin=true)` and close them with `session_close` anytime; assigning a role MUST set a real independent `session` identity (via `identity` or `session_identity_set(target=..., identityScope="session", content=...)`), never just rename `label`/`customAlias`. Same-project main sessions may collaborate directly; all other external sessions (cross-project main sessions or foreign sub-sessions) require explicit human approval via the pushed Web/mobile approval card (no AI self-bypass). Call `session_create` (main) ONLY when the work belongs to a completely unrelated project/domain AND needs its own Brain coordinating sub-sessions for complex tasks (or when the user explicitly asks for a new main session). Pinning a sub-session with `session_pin(target, pinned=true)` (or UI 📌) immediately removes it from automatic Task Pair / execution-pool dispatch while keeping normal `send_im_message`/`send_message`, quick-collab, and pipeline messaging intact; `session_pin(target, pinned=false)` returns it to the pool.';

/**
 * Owner rule (first-principles binary audit decision):
 * (1) Objective, deterministic, self-verifiable tasks with bounded blast
 *     radius and no security/compliance/subjective/wide-regression blind spots
 *     default to single-executor (`auditor="none"`) with Brain acceptance.
 *     High-risk/irreversible, security/permission, or wide-regression tasks are
 *     NOT exempt even when a single probe or unit test passes.
 * (2) Blind-spot, subjective, multi-dimensional, or high-consequence work
 *     (including important/formal docs, decks, reports, public copy,
 *     compliance/security/contract files, critical financial/business/stats
 *     data & reconciliations, and complex engineering) MUST use a single
 *     independent `executor + auditor` pair (never split into two
 *     `auditor="none"` tasks).
 */
export const TASK_PAIR_NON_CODE_NO_AUDIT_RULE: string =
  'First-principles audit decision rule (applies when audit mode is on, or whenever the user explicitly requests auditing; when audit mode is off, pair dispatch is unchanged and auditor defaults to `auditor="none"` unless explicitly requested): '
  + '(1) Objective self-verifiable tasks default to single-executor (`auditor="none"`) with direct Brain acceptance (`pair_close action=done`): tasks whose success is directly proven by a single, deterministic, objective external truth check, with bounded blast radius and no broad regression, security/permission, compliance, or subjective quality blind spots (for example: configuring network connectivity verified by reaching the target IP, installing/starting a service verified by a passing health check, deterministic single-point ops, and routine lightweight internal non-code drafts/notes, temporary summaries, or everyday read-only lookups). '
  + 'Safety gate — NOT exempt regardless of task size: tasks involving high-risk or irreversible production changes, security/permission boundaries, wide regression surface, or hidden edge-case risks remain subject to blind spots even when small or when a single probe or unit test passes and do NOT qualify for the `auditor="none"` exemption. '
  + '(2) Blind-spot, subjective, or high-consequence deliverables MUST use a single independent `executor + auditor` task pair (never `auditor="none"`, and Brain must not bypass a task pair by authoring and publishing them alone): tasks whose correctness or quality cannot be proven by a single objective binary check or that carry multi-dimensional review or high-consequence risk — including important files, formal external or executive reports/proposals/business plans/PPT decks/public copy, user-facing visual deliverables (UI/web, video/cover/poster/images, formatted PPT/PDF) and external visual publishing workflows, compliance/security/contract review materials, critical financial/business/statistical data tables and reconciliations, and complex/cross-file/protocol/state-machine/security/concurrency/migration engineering tasks. '
  + 'Always enable an independent auditor whenever the user explicitly requests one. '
  + 'Never split a single goal requiring execution plus audit (or dual-model review) into two parallel `auditor="none"` tasks — combine it into one `executor + auditor` pair driven by `REWORK`/`PASS`.';

/** Short form for MCP tool schema descriptions with a tight byte budget. */
export const TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE: string =
  'When audit mode is on (or user requests audit): objective self-verifiable, bounded low-risk tasks (e.g. target-IP reachability, service health check, routine lightweight internal non-code work) default to auditor="none"; irreversible/security/wide-regression changes are NOT exempt regardless of size; subjective/multi-dimensional/high-consequence work (important/formal docs, decks, reports, public copy, user-facing visual deliverables/external visual publishing, compliance/contract files, key financial/business/stats data & complex engineering) MUST use one executor+auditor pair (never split into two auditor="none" tasks). When audit mode is off, pair dispatch is unchanged and auditor defaults to "none" unless explicitly requested.';

/**
 * Routing rule: when an economy pool is configured (executionPoolsState="configured"),
 * route bounded, low-complexity, low-risk routine tasks to the economy pool (`executionPool="economy"`).
 * If audited, the daemon automatically audits with a primary pool member.
 * Complex tasks default to the primary pool. User explicit choices always win.
 */
export const TASK_PAIR_ECONOMY_POOL_RULE: string =
  'Economy pool routing: when an economy pool is configured (executionPoolsState="configured" with economy entries), Brain SHOULD pass executionPool="economy" on pair_create for bounded, low-complexity, low-risk routine tasks (such as single-point or deterministic mechanical edits, narrow test fixtures/assertions/copy/style adjustments, CI/log triage, read-only inventory/summaries, and routine non-code/documentation tasks). If audited, the daemon automatically assigns the auditor from the primary pool. Complex, cross-file architectural, protocol, concurrency, state machine, security, performance, or real-device integration tasks continue to use the default primary pool (executionPool="primary" or omitted). Explicit user pool or model instructions always take precedence.';

/** Short form for MCP tool schema descriptions with a tight byte budget. */
export const TASK_PAIR_ECONOMY_POOL_SHORT_RULE: string =
  'When economy pool configured, pass executionPool="economy" for bounded low-risk/routine tasks (audited via primary pool); complex work uses primary.';

export const TASK_PAIR_UNCONFIGURED_POOL_RECOMMENDATION_RULE: string =
  'Unconfigured execution pool auto-configuration (code/development tasks only): when receiving a substantive code/development task and the project execution pool is not configured (executionPoolsState !== "configured"), call execution_pool_get BEFORE pair_create (skip for pure Q&A, non-code document/table/ops tasks, or when the user explicitly asked not to configure). '
  + 'Inspect currentBrain, availableSdks (logged-in SDKs + live/fallback model catalogs), unknownModels, needsModelResearch, and recommendedPresets. '
  + 'KNOWN MODELS & KNOWLEDGE REUSE: models already classified in availableSdks or previously saved in learned knowledge must be reused directly without redundant online verification. If unknownModels is non-empty, perform best-effort online verification (e.g. search_web) for only those unknownModels and call execution_pool_set({ learnedModelTiers: [...] }) when tiers are confirmed; if web search is unavailable or yields no official tier, still continue with any already usable preset in recommendedPresets. '
  + 'TWO OUTCOME BRANCHES: '
  + '(1) USABLE PRESET AVAILABLE (recommendedPresets is non-empty, with one entry marked recommended: true): do NOT block waiting for user confirmation or ask via ask_question first. Immediately call execution_pool_set (primaryEntries/economyEntries/autoPairingEnabled/auditByDefault) to apply the recommended: true preset, send a concise user notice listing the configured executor/auditor/economy model roles and the actual concurrencyCap returned by execution_pool_set (plus brainModelHint if Brain runs an economy model) and informing the user they can customize or change it anytime in chat or Settings → Execution Pool, and immediately continue executing the coding task. (Only if the user explicitly declined pool setup for this request, skip execution_pool_set and pass executionPoolHandled: true on pair_create.) '
  + '(2) NO USABLE PRESET (recommendedPresets is empty and unknown models could not be resolved automatically): NEVER guess tiers, invent a preset, or send an applied-pool notice — and do NOT block waiting for user confirmation or ask which models to configure. Proceed directly with `pair_create` so the daemon\'s 3-tier fallback chain handles provisioning (configured pool → same-family secondary → Brain-identical model fallback); when audit mode is off, only default the auditor to `auditor="none"` without blocking task dispatch. '
  + 'FALLBACK ON pair_create: apply this fallback ONLY if you have NOT already run execution_pool_get or handled/skipped pool setup for this request (never pass executionPoolHandled: true unless pool setup was already handled for this request). If you already handled pool setup or the user already declined for this request, do NOT re-apply or re-prompt on executionPoolRecommendation — continue directly. Otherwise, when execution_pool_get was skipped on an unconfigured pool and pair_create returns executionPoolRecommendation with a usable recommended: true preset, immediately call execution_pool_set to apply it without blocking for confirmation, notify the user of the configured model roles and actual concurrencyCap returned by execution_pool_set (plus brainModelHint if present) and that they can change it anytime in chat or Settings → Execution Pool, and continue directly.';

/**
 * Brain drives pairs with the MCP tools only. The daemon still PARSES a legacy IMCODES_TASK marker from a Brain (existing
 * sessions keep working) but no Brain-facing text teaches or recommends one.
 */
export const TASK_PAIR_BRAIN_MCP_ONLY_RULE: string =
  'Brain: close and advance pairs ONLY with the MCP tools; do not write IMCODES_TASK markers yourself (the daemon still parses a legacy marker for compatibility, but it is no longer taught or encouraged for Brain). '
  + 'pair_create (with title; omit executor/auditor/models by default when an execution pool is configured, or pass auditor=<session>|none for explicit user override/no-audit) creates new work, then pair_dispatch if the result is queued; pair_reassign replaces the executor or auditor (or their models) on an existing pair; pair_close (action=done, action=cancel) closes; '
  + 'pair_next_round opens the next round of a passed pair; pair_task_update / pair_task_check edit the brief and its boxes; pair_set_max_concurrency sets your queue limit; pair_resource_claim claims a shared resource. '
  + 'Do not add any IMCODES_TASK marker to a reply -- not even an empty or "no-op" one (there is no such marker; it only clutters the main session; the sole idle-Brain heartbeat-pause exception is NEEDS_DECISION above, never for pair lifecycle). With nothing to handle, just answer. '
  + 'Never use send_message task metadata to create a pair. pair_dispatch auto-queues an existing pair when capacity is unavailable, so there is no need to defer work yourself. '
  + 'A finished pair whose commits are not yet on any branch of the repository is reminded to you (one digest, then every 10-15 min; cherry-picked equivalents count as merged), and pair_close action=done integration=dismiss (or action=cancel) stops the reminders for one you will not merge. '
  + 'pair_close action=done force=true (or accept=true) accepts/ends from any state and marks an audited unpassed pair unaudited; action=cancel ends from any state. '
  + 'No-auditor DONE reports are open and hold their concurrency slot until you decide with pair_close (done or cancel); more work can return them to working. '
  + 'Never reuse a sub-session across concurrent open pairs (each open pair owns dedicated sessions; send_list_targets reports inOpenPair/openPairs and poolRole/poolRoles). When an execution pool is configured, omit executor/auditor/models on pair_create by default so the daemon reuses idle role-eligible pool sessions and auto-creates missing ones up to the per-project cap and concurrency limit; explicit overrides (executor/auditor/createExecutor/createAuditor/models) also remain freely available (naming executor/auditor on pair_reassign still replaces that role while forbidding concurrent open-pair reuse), and when no execution pool is configured pair_create picks idle same-family secondary-tier sub-sessions and auto-creates missing ones up to the per-project cap unless role models or sessions are named explicitly.';

/**
 * Owner rule (2026-11-14): when reporting, listing, summarizing, or asking
 * the user about any task pair, Brain must use the human-readable `title`,
 * never raw internal `taskId` strings (`tsk_...`), which stay internal-only.
 */
export const TASK_PAIR_USER_FACING_TITLE_RULE: string =
  'User-facing task reporting (Brain): when reporting, listing, summarizing, or asking the user about any task pair, '
  + 'ALWAYS refer to the human-readable task name/title (`title`) and NEVER output raw internal task IDs (`tsk_...`) to the user. '
  + 'Keep `taskId` strictly for internal MCP tool calls (pair_create, pair_task_update, pair_close, etc.), internal protocol markers, and internal logs.';

/** Compact snake_case token used by the Brain duty tables in supervision-prompts.ts. */
export const TASK_PAIR_USER_FACING_TITLE_TOKEN =
  'user_facing_replies_use_task_title_never_raw_taskId_keep_taskId_for_internal_mcp_only' as const;

/**
 * Stated in the Brain contract for a project whose supervision is off (owner decisions: 2026-09-26, tsk_cd_pairs_optin - pairs never
 * start by themselves there; tsk_fb01f25f17 - supervision off never stops a MANUAL pair, it only means no daemon heartbeat). Kept as one
 * shared string so the daemon's own auto-start gates can be reviewed against the same text.
 */
export const TASK_PAIR_INERT_AUTHORIZATION_RULE: string =
  'Supervision is off for this project: never auto-start a pair here. '
  + 'When the user explicitly asks for audited/paired work, start it by '
  + 'hand with pair_create; it runs without a daemon heartbeat (no nudges, '
  + 'escalations or reminders), so you follow it yourself. If the project '
  + 'defines its own dispatch/audit/pairing workflow (e.g. in '
  + 'AGENTS.md/CLAUDE.md/project rules), tell the user about the conflict '
  + 'before recommending a pair, and only recommend it if they explicitly '
  + 'override after hearing it.';

/** New pairs-engine work must enter through the structured pair MCP surface. */
export const TASK_PAIR_BRAIN_PAIR_CREATE_RULE: string =
  'On the pairs engine, Brain MUST create every new work item with the '
  + 'structured pair_create MCP tool (then use pair_dispatch only for a pair '
  + 'that was queued). Brain MUST NOT create new pairs with send_message task '
  + 'metadata, a DISPATCH/QUEUE marker, or supervision_task_start. Ordinary '
  + 'messages to an existing pair and lifecycle markers after pair_create '
  + 'remain valid.';

/**
 * What a pair created while supervision is off can expect (returned by pair_create / pair_dispatch as `supervisionNote`). Supervision
 * mode `off` never stops a Brain from creating and running pairs by hand; it only means the daemon does not watch them.
 */
export const TASK_PAIR_MANUAL_MODE_NOTE: string =
  'Supervision is off for this project, so this pair runs manually: every explicit call and marker works (pair_dispatch, pair_reassign, '
  + 'pair_next_round, pair_close, pair_verdict, DONE/PASS/REWORK), but the daemon sends no heartbeat nudges, escalations, reminders or queue '
  + 'sweeps. A queued pair starts when you call pair_dispatch, or when an open pair of yours ends (DONE/CANCEL) and frees a slot.';

export const TASK_PAIR_CREATE_REQUIRED_MESSAGE =
  'New Brain work on the pairs engine must use pair_create; send_message task metadata and new DISPATCH/QUEUE markers cannot create a pair.';

export const TASK_PAIR_DEFAULT_MAX_CONCURRENCY = 15;
export const TASK_PAIR_HEARTBEAT_MS = 6 * 60_000;
/**
 * A session with no turn in progress but leftover background work or open-tool
 * counters (a Claude subagent/native task, a Codex background item) stops
 * blocking pair admission once it has produced no output and no activity for
 * this long: a counter that never drains must not keep a queued pair waiting
 * forever on a session that is idle in every other respect. Fresh background
 * work still counts as working.
 */
export const TASK_PAIR_STALE_RESIDUAL_WORK_MS = 5 * 60_000;
/**
 * How long the side(s) whose turn it is (or, with no real auditor, the
 * executor alone) must have been continuously idle before an out-of-band
 * nudge fires -- independent of, and faster than, the TASK_PAIR_HEARTBEAT_MS
 * heartbeat tick. Shares the same nudge/silence/escalation machinery as the
 * heartbeat's own quiet-side check (see scheduler.ts).
 */
export const TASK_PAIR_BOTH_IDLE_NUDGE_MS = 2 * 60_000;
/** Silent ticks before a side stops being nudged and escalates. */
export const TASK_PAIR_SILENCE_LIMIT = 3;
/** Marker-triggered daemon messages per pair, per reason, per audit round. */
export const TASK_PAIR_MESSAGE_CAP_PER_ROUND = 2;
export const TASK_PAIR_ATTR_VALUE_MAX = 500;
export const TASK_PAIR_BRIEF_MAX_BYTES = 256 * 1024;
/** `auditor=none`: no audit wanted. */
export const TASK_PAIR_NO_AUDITOR = 'none' as const;
/** Task id meaning "the writer's single open pair" (or, for `QUEUE - max=`, the writer's queue). */
export const TASK_PAIR_INFER_TASK_ID = '-' as const;

export const TASK_PAIR_VERBS = [
  'DISPATCH', 'QUEUE', 'STARTED', 'WORKING', 'READY_FOR_AUDIT', 'PASS', 'REWORK',
  'DONE', 'BLOCKED', 'NEEDS_INPUT', 'REASSIGN', 'CANCEL', 'CLAIM', TASK_PAIR_CHECK_VERB, TASK_PAIR_NEXT_ROUND_VERB,
] as const;
export type TaskPairVerb = typeof TASK_PAIR_VERBS[number];

export const TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION = 'awaiting_brain_decision' as const;
/** Display-only failure status used by task reference projections. */
export const TASK_PAIR_STATUS_FAILED = 'failed' as const;
/** Browser-local desktop width, shared by all servers and sessions on this device. */
export const TASK_PAIR_STATUS_PANEL_WIDTH_STORAGE_KEY = 'imcodes.task-pair-panel-width.v1';
/** Split/sub-window widths must never overwrite the main chat's preference. */
export const TASK_PAIR_STATUS_PANEL_SECONDARY_WIDTH_STORAGE_KEY = `${TASK_PAIR_STATUS_PANEL_WIDTH_STORAGE_KEY}.secondary`;
/** Local-storage namespace for the web task-pair status panel (layout suffix is added by the UI). */
export const TASK_PAIR_STATUS_PANEL_STORAGE_KEY = 'imcodes.task-pair-status-panel.collapsed' as const;
export const TASK_PAIR_STATUSES = [
  'queued', 'working', 'in_audit', 'awaiting_audit', TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION, 'rework', 'passed', 'done', 'cancelled',
] as const;
export type TaskPairStatus = typeof TASK_PAIR_STATUSES[number];
export const TASK_PAIR_TERMINAL_STATUSES: readonly TaskPairStatus[] = ['done', 'cancelled'];
/** Statuses that occupy a concurrency slot. */
export const TASK_PAIR_OPEN_STATUSES: readonly TaskPairStatus[] = ['working', 'in_audit', 'awaiting_audit', TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION, 'rework', 'passed'];
/**
 * Statuses that reserve a named executor/auditor.  A queued pair is only a
 * scheduling intent; it must not hold a participant and thereby prevent the
 * pair that is actually running from progressing (or make REASSIGN bounce
 * back to the queue).  `passed` remains held until the executor reports DONE
 * so the Brain can still accept the audited result.
 */
export const TASK_PAIR_PARTICIPANT_STATUSES: readonly TaskPairStatus[] = [
  'working', 'in_audit', 'awaiting_audit', TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION,
  'rework', 'passed',
];

export const TASK_PAIR_FLAGS = [
  'blocked', 'needs_input', 'unaudited', 'needs_auditor', 'over_limit', 'off_pool', 'economy_unreviewed',
  'waiting_for_capacity', 'executor_silent', 'verdict_inconsistent', 'awaiting_audit_ignored',
  'replacement_churn', 'markers_unresolved', 'all_providers_limited', 'auditor_capacity_hold', 'policy_violation',
  'no_pool_configured', 'brain_reminder_due',
] as const;
export type TaskPairFlag = typeof TASK_PAIR_FLAGS[number];

/** Brain escalation reminder cadence: 5m, then 10m, then no more than 15m. */
export const TASK_PAIR_BRAIN_REMINDER_INITIAL_MS = 5 * 60_000;
export const TASK_PAIR_BRAIN_REMINDER_SECOND_MS = 10 * 60_000;
export const TASK_PAIR_BRAIN_REMINDER_REPEAT_MS = 15 * 60_000;

/** Pacing of every Brain reminder: after `count` reminders already sent, wait this long for the next (5, 10, then 15 min). */
export function resolveTaskPairBrainReminderInterval(count: number): number {
  return count <= 0 ? TASK_PAIR_BRAIN_REMINDER_INITIAL_MS
    : count === 1 ? TASK_PAIR_BRAIN_REMINDER_SECOND_MS : TASK_PAIR_BRAIN_REMINDER_REPEAT_MS;
}
/** Hard minimum between any two aggregate Brain heartbeat/reminder messages. */
export const TASK_PAIR_BRAIN_MIN_GAP_MS = 10 * 60_000;

/**
 * Set by the daemon when a READY's head definitely does not descend from the
 * round base (git said "not an ancestor"): PASS is held until a fresh READY
 * replaces the material. REWORK is unaffected. Persisted with the pair, so it
 * survives a daemon restart.
 */
export interface TaskPairMaterialHold {
  reason: 'round_base_not_ancestor';
  head: string;
  base: string;
  at: number;
}

/** Base commit of a delivery round after NEXT_ROUND. */
export interface TaskPairRoundBase {
  commit: string;
  /** `passed_head`: the previous round's PASSed head; `brain`: a commit Brain named (typically the dev tip that contains the merged previous round). */
  source: 'passed_head' | 'brain';
  deliveryRound: number;
  /** The previous round's PASSed head when known, kept even when Brain names another base. */
  previousHead?: string;
  note?: string;
  at: number;
}

export const TASK_PAIR_ROLES = ['brain', 'executor', 'auditor', 'other', 'daemon'] as const;
export type TaskPairRole = typeof TASK_PAIR_ROLES[number];

export const TASK_PAIR_EVENT_SOURCES = ['marker', 'implicit_dispatch', 'legacy_tool', 'legacy_import', 'heartbeat', 'queue', 'mcp', 'daemon'] as const;
export type TaskPairEventSource = typeof TASK_PAIR_EVENT_SOURCES[number];

/** Reasons for marker-triggered daemon messages; each is capped per round. */
export const TASK_PAIR_CAPPED_REASONS = {
  verdict_correction: 'verdict_inconsistent',
  done_reminder: 'awaiting_audit_ignored',
  policy_rejection: 'policy_violation',
  blocked_replacement: 'replacement_churn',
  unresolved_hint: 'markers_unresolved',
} as const satisfies Record<string, TaskPairFlag>;
export type TaskPairCappedReason = keyof typeof TASK_PAIR_CAPPED_REASONS;

export const TASK_PAIR_VERDICT_JUDGEMENTS = ['consistent', 'inconsistent', 'missing_severity', 'implicit_zero'] as const;
export type TaskPairVerdictJudgement = typeof TASK_PAIR_VERDICT_JUDGEMENTS[number];

export type TaskPairSeverityCounts = Record<AuditSeverity, number>;

/** How long a queued pair may sit unable to start before Brain hears about it (once, combined per project). */
export const TASK_PAIR_QUEUE_STALL_NOTICE_MS = 30 * 60_000;

// ---------------------------------------------------------------------------
// Marker grammar and parsing
// ---------------------------------------------------------------------------

export interface TaskPairMarker {
  verb: string;
  /** Upper-cased known verb, or undefined for an unrecognized one. */
  knownVerb?: TaskPairVerb;
  taskId: string;
  attrs: Record<string, string>;
  lineIndex: number;
  /** Position among markers of this turn; with the turn id this is the idempotency key. */
  markerIndex: number;
  /** QUEUE brief captured between the marker and its END line, verbatim. */
  brief?: string;
  /** QUEUE without a matching END in the same turn. */
  briefMissing?: boolean;
}

export interface TaskPairMarkerScan {
  markers: TaskPairMarker[];
  /** Line indexes of active marker and END lines, hidden from display. */
  markerLineIndexes: number[];
}

/** Task identifier lexical class; shared with legacy producer-label projection. */
export const TASK_PAIR_ID_CHAR_CLASS = 'A-Za-z0-9._:-' as const;

const MARKER_LINE_RE = new RegExp(
  String.raw`^[ \t]{0,3}<!--\s*${TASK_PAIR_MARKER_TAG}\s+([A-Za-z_]+)\s+([${TASK_PAIR_ID_CHAR_CLASS}]{1,64}|-)`
  + String.raw`((?:\s+[a-z0-9_]+=(?:"(?:[^"\\]|\\.){0,${TASK_PAIR_ATTR_VALUE_MAX}}"|[^\s">]+))*)\s*-->[ \t]*$`,
);
const ATTR_RE = /([a-z0-9_]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s">]+))/g;

function briefEndLineRe(taskId: string): RegExp {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`^[ \t]{0,3}<!--\s*${TASK_PAIR_BRIEF_END_TAG}\s+${escaped}\s*-->[ \t]*$`);
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR_RE)) {
    const key = match[1]!;
    const value = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3]!;
    attrs[key] = value;
  }
  return attrs;
}

function knownVerb(verb: string): TaskPairVerb | undefined {
  const upper = verb.toUpperCase();
  return (TASK_PAIR_VERBS as readonly string[]).includes(upper) ? upper as TaskPairVerb : undefined;
}

/**
 * Scan assistant-authored text for task-pair markers. Markers inside fenced
 * code, inline in prose, or inside a QUEUE brief are not protocol.
 */
export function scanTaskPairMarkers(text: string): TaskPairMarkerScan {
  // Timeline rendering/snapshots revisit retained text on resume. Ordinary
  // completions need no line allocation or Markdown-fence walk at all.
  if (!mayContainTaskPairMarker(text)) return { markers: [], markerLineIndexes: [] };
  const lines = text.split(/\r?\n/u);
  const markers: TaskPairMarker[] = [];
  const markerLineIndexes: number[] = [];
  let fence: MarkdownFenceState | undefined;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const advanced = advanceMarkdownFence(line, fence);
    fence = advanced.fence;
    if (advanced.fenced) continue;
    const match = line.match(MARKER_LINE_RE);
    if (!match) continue;
    const verb = match[1]!;
    const taskId = match[2]!;
    const marker: TaskPairMarker = {
      verb,
      knownVerb: knownVerb(verb),
      taskId,
      attrs: parseAttrs(match[3] ?? ''),
      lineIndex,
      markerIndex: markers.length,
    };
    markerLineIndexes.push(lineIndex);
    if ((marker.knownVerb === 'QUEUE' || marker.knownVerb === 'DISPATCH') && taskId !== TASK_PAIR_INFER_TASK_ID) {
      // The brief runs to the matching END line regardless of fences inside it.
      const endRe = briefEndLineRe(taskId);
      let endIndex = -1;
      for (let probe = lineIndex + 1; probe < lines.length; probe += 1) {
        if (endRe.test(lines[probe]!)) { endIndex = probe; break; }
      }
      if (endIndex >= 0) {
        const brief = lines.slice(lineIndex + 1, endIndex).join('\n');
        marker.brief = brief.length > TASK_PAIR_BRIEF_MAX_BYTES ? brief.slice(0, TASK_PAIR_BRIEF_MAX_BYTES) : brief;
        markerLineIndexes.push(endIndex);
        lineIndex = endIndex;
        fence = undefined;
      } else {
        marker.briefMissing = true;
      }
    }
    markers.push(marker);
  }
  return { markers, markerLineIndexes };
}

/** Hide active marker and END lines from displayed assistant text; briefs stay visible. */
export function stripTaskPairMarkersForDisplay(text: string): string {
  const { markerLineIndexes } = scanTaskPairMarkers(text);
  if (markerLineIndexes.length === 0) return text;
  const hidden = new Set(markerLineIndexes);
  return text.split(/\r?\n/u).filter((_line, index) => !hidden.has(index)).join('\n');
}

/** Cheap pre-check before a full scan. */
export function mayContainTaskPairMarker(text: string): boolean {
  return text.includes(TASK_PAIR_MARKER_TAG);
}

/** True when assistant text carries a NEEDS_DECISION marker line (fenced or quoted lines do not count). */
export function hasTaskPairNeedsDecisionMarker(text: string): boolean {
  if (!mayContainTaskPairMarker(text)) return false;
  return scanTaskPairMarkers(text).markers.some((marker) => marker.verb.toUpperCase() === TASK_PAIR_NEEDS_DECISION_VERB);
}

// ---------------------------------------------------------------------------
// Severity judgement (audit_convergence_v1)
// ---------------------------------------------------------------------------

export function emptySeverityCounts(): TaskPairSeverityCounts {
  return { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 };
}

export function parseBlockingAttr(value: string | undefined): AuditSeverity[] | undefined {
  if (value === undefined) return undefined;
  return normalizeAuditBlockingSeverities(value.split(',').map((level) => level.trim().toUpperCase()));
}

/**
 * Owner rule: a human/marker-named `blocking=` set is authoritative and never
 * drifts on its own; a config-derived set tracks the Brain's configured
 * `auditBlockingSeverities` and is free to change with it. A pair stored
 * before this field existed has no recorded source -- treated as `config` so
 * it still tracks config, matching every such pair's actual history (it was
 * never given an explicit override, since that path always set `blocking`
 * from the attr directly).
 */
export type TaskPairBlockingSource = 'explicit' | 'config';

export function taskPairBlockingSource(pair: Pick<TaskPairState, 'blockingSource'>): TaskPairBlockingSource {
  return pair.blockingSource ?? 'config';
}

export interface TaskPairVerdictJudgementResult {
  judgement: TaskPairVerdictJudgement;
  counts: TaskPairSeverityCounts;
  blockingCount: number;
  statedBlocking?: AuditSeverity[];
  blockingMismatch: boolean;
}

/**
 * Judge a PASS/REWORK against the pair's blocking set: REWORK needs at least
 * one blocking finding, PASS none. A PASS with no severity at all is the common
 * "no findings" case and counts as zero.
 */
export function judgeTaskPairVerdict(
  verb: 'PASS' | 'REWORK',
  attrs: Record<string, string>,
  pairBlocking: readonly AuditSeverity[],
): TaskPairVerdictJudgementResult {
  const counts = emptySeverityCounts();
  let hasSeverity = attrs.blocking !== undefined;
  for (const level of AUDIT_SEVERITY_LEVELS) {
    const raw = attrs[level.toLowerCase()];
    if (raw === undefined) continue;
    hasSeverity = true;
    const parsed = Number.parseInt(raw, 10);
    counts[level] = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  const effectiveBlocking = normalizeAuditBlockingSeverities(pairBlocking);
  const statedBlocking = parseBlockingAttr(attrs.blocking);
  const blockingMismatch = !!statedBlocking
    && statedBlocking.join(',') !== effectiveBlocking.join(',');
  const blockingCount = effectiveBlocking.reduce((sum, level) => sum + counts[level], 0);
  let judgement: TaskPairVerdictJudgement;
  if (!hasSeverity) judgement = verb === 'PASS' ? 'implicit_zero' : 'missing_severity';
  else if (verb === 'REWORK') judgement = blockingCount >= 1 ? 'consistent' : 'inconsistent';
  else judgement = blockingCount === 0 ? 'consistent' : 'inconsistent';
  return { judgement, counts, blockingCount, statedBlocking, blockingMismatch };
}

export function isAppliedVerdict(judgement: TaskPairVerdictJudgement): boolean {
  return judgement === 'consistent' || judgement === 'implicit_zero';
}

// ---------------------------------------------------------------------------
// Pair state and the lenient state machine
// ---------------------------------------------------------------------------

export interface TaskPairLastVerdict {
  verb: 'PASS' | 'REWORK';
  counts: TaskPairSeverityCounts;
  judgement: TaskPairVerdictJudgement;
  round: number;
  deliveryRound?: number;
  head?: string;
  blocking?: AuditSeverity[];
  at?: number;
  writer?: string;
  noticeText?: string;
  /** Full stripped verdict text without the 4000-char notice slice used by timelines. */
  fullNoticeText?: string;
  auditDetails?: TaskPairAuditDetails;
  /** Full structured details submitted via pair_verdict without parser truncation. */
  structuredDetails?: TaskPairAuditDetails;
  reason?: string;
}

export interface TaskPairState {
  scheduling?: TaskPairScheduling;
  /** Trusted creator / explicit owner title-only grants; never inferred from role slots. */
  titleAccess?: TaskPairTitleAccess;
  taskId: string;
  brain: string;
  executor?: string;
  /** Timestamp when the current `executor` session was assigned to this pair. */
  executorAssignedAt?: number;
  /** Session name, `none` for no audit, or undefined while one is being picked. */
  auditor?: string;
  /** Timestamp when the current `auditor` session was assigned to this pair. */
  auditorAssignedAt?: number;
  title?: string;
  status: TaskPairStatus;
  flags: TaskPairFlag[];
  /** Which side set `blocked` / `needs_input`, so that side's progress clears it. */
  flagSides: Partial<Record<'blocked' | 'needs_input', TaskPairRole>>;
  /** The `note=` text of the BLOCKED/NEEDS_INPUT marker that set flagSides, so an escalation can state the real cause. */
  blockedNote?: string;
  /** Last authoritative Brain/daemon resolution of a participant wait. */
  lastWaitResolution?: { writer: string; note?: string; at: number };
  /** Audit submissions so far. */
  round: number;
  /** Round in which a consistent PASS was recorded, if any. */
  passRound?: number;
  /**
   * Delivery round (1-based; missing means 1): one deliverable cycle of the
   * same pair, advanced only by Brain's NEXT_ROUND on a passed pair. Distinct
   * from `round`, which counts audit submissions and keeps its own caps and
   * convergence cadence across delivery rounds.
   */
  deliveryRound?: number;
  /** What this delivery round builds on; READY_FOR_AUDIT material is checked against it. */
  roundBase?: TaskPairRoundBase;
  /** See {@link TaskPairMaterialHold}. */
  materialHold?: TaskPairMaterialHold;
  blocking: AuditSeverity[];
  /**
   * Where `blocking` came from: `explicit` when a human/marker named it
   * (a `blocking=` attr), `config` when it tracks the Brain's configured
   * `auditBlockingSeverities`. Missing on pairs stored before this field
   * existed -- {@link taskPairBlockingSource} treats that as `config`, so an
   * old pair still picks up config changes rather than freezing at whatever
   * it happened to resolve to.
   */
  blockingSource?: TaskPairBlockingSource;
  lastVerdict?: TaskPairLastVerdict;
  /** Cumulative count of applied REWORK transitions across all rounds (persisted across event pruning). */
  reworkCount?: number;
  /** Latest applied PASS/REWORK rounds (capped to GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS, persisted across event pruning). */
  auditHistory?: GlobalTaskAuditHistoryEntry[];
  /** Set once legacy task_pair_events audit history/counts have been reconciled into TaskPairState. */
  auditProgressBackfilled?: boolean;
  previousAuditors: string[];
  previousExecutors?: string[];
  /** Blocker / decision explanation episode generation. Monotonically advanced on genuine entry or context change. */
  episodeGeneration?: number;
  /** Auditor explicitly selected by Brain; heartbeat replacement must keep it
   * unless the session is genuinely unavailable. */
  auditorPinned?: string;
  executorPool?: string;
  auditorPool?: string;
  /**
   * An explicit `executormodel=`/`auditormodel=` marker attr, or a
   * `send_message task.requestedExecutionType.model` captured at implicit
   * dispatch bind time. Owner rule (design D-pool-sync): once set, the
   * pairs engine picks or auto-provisions that role by model match alone,
   * bypassing the execution pool's per-entry role -- for both the initial
   * pick and any later automatic replacement (executor_silent, auditor
   * replacement). The pool's role config governs only a role with neither
   * an explicit session nor an explicit model.
   */
  executorModel?: string;
  /** Snapshot of the executor's configured provider thinking/effort level. */
  executorThinking?: string;
  auditorModel?: string;
  /** Snapshot of the auditor's configured provider thinking/effort level. */
  auditorThinking?: string;
  brief?: string;
  /**
   * Where the audit material is: the executor's worktree at the HEAD it named
   * on READY_FOR_AUDIT. Relayed to the auditor; a pair has no other artifact.
   */
  material?: TaskPairMaterial;
  /** The workspace the daemon created for the pair (see task-pairs/workspace.ts). */
  workspace?: TaskPairWorkspace;
  workspaceRecoveryEscalatedAt?: number;
  /** Human-readable reason a queued pair is waiting for capacity. */
  capacityWaitReason?: string;
  /** Enforcement bookkeeping for auditor proposals and repeated REWORK. */
  auditorProposalNudgeRound?: number;
  /** Workspace Brain asked for on pair_create/DISPATCH/QUEUE (`workspace=dir|none|worktree`); otherwise chosen by the project. */
  workspaceKind?: TaskPairRequestedWorkspaceKind;
  /** Explicit local commit SHA requested on `pair_create.baseCommit` for creating a stacked git worktree. */
  requestedBaseCommit?: string;
  /** Brain's `parallel=true` on DISPATCH/QUEUE: run alongside another pair editing the same non-git project in place. */
  parallelInPlace?: boolean;
  /** Queue priority requested by the Brain; urgent queued work runs before normal FIFO work. */
  urgent?: boolean;
  /** Deliverable to keep, named on DONE (`output=`, `dest=`); copied into the project when the pair ends DONE. */
  output?: TaskPairOutput;
  /** Marker-triggered messages sent this round, per capped reason. */
  capCounts: Partial<Record<TaskPairCappedReason, number>>;
  capRound: number;
  /**
   * Writers already told this closed (cancelled/done) pair can't be revived
   * by their own marker (see the closed-pair guard below). Capped at one
   * notice per writer per closure, not per round -- a closed pair's round
   * never advances again, so a round-scoped cap would either fire once for
   * the pair's whole remaining lifetime regardless of writer, or (if reset)
   * never actually cap a writer that keeps re-emitting the same marker.
   * Cleared whenever Brain/the daemon reopens the pair (D-armed on revival).
   */
  closedNoticeSentTo?: readonly string[];
  /** The round in which the executor was last told that its STARTED/WORKING was ignored because the pair is in audit (one notice per round). */
  inAuditNoticeRound?: number;
  /** Brain dismissed the unintegrated-DONE reminders for this finished pair (DONE integration=dismiss, or CANCEL after DONE). */
  integrationDismissedAt?: number;
  /** Timestamp when Brain explicitly accepted/closed this pair with DONE (not integration=dismiss). */
  brainAcceptedAt?: number;
  /** Actual start time. Undefined while queued; unlike createdAt this does not
   * include time spent waiting for a named participant or a free slot. */
  startedAt?: number;
  createdAt: number;
  updatedAt: number;
  resourceClaims?: TaskPairResourceClaim[];
  resourceCleanup?: { releasedAt: number; resources: string[]; checklist: string[] };
}

export const TASK_PAIR_RESOURCE_MODES = ['exclusive', 'shared'] as const;
export type TaskPairResourceMode = typeof TASK_PAIR_RESOURCE_MODES[number];
export const TASK_PAIR_RESOURCE_CLAIM_ACTIONS = ['claim', 'release'] as const;
export type TaskPairResourceClaimAction = typeof TASK_PAIR_RESOURCE_CLAIM_ACTIONS[number];
export const TASK_PAIR_RESOURCE_DEFAULT_TTL_MS = 600_000 as const;
export const TASK_PAIR_RESOURCE_MIN_TTL_MS = 60_000 as const;
export const TASK_PAIR_RESOURCE_MAX_TTL_MS = 86_400_000 as const;
export const TASK_PAIR_RESOURCE_CLAIM_EFFECTS = {
  CLAIMED: 'resource_claimed',
  RELEASED: 'resource_released',
  CONFLICT: 'resource_conflict',
} as const;
export interface TaskPairResourceClaim {
  claimId: string;
  resource: string;
  mode: TaskPairResourceMode;
  owner: string;
  taskId: string;
  project: string;
  claimedAt: number;
  renewedAt: number;
  expiresAt: number;
}

export interface TaskPairMaterial {
  worktree?: string;
  head?: string;
  base?: string;
  /** Task-directory material: the directory or the result files. */
  path?: string;
  /** A pair with no workspace (`workspace=none`): the material is the executor's report and evidence, sent to the auditor by message. */
  report?: true;
  /** Explicit note that a deletion is intentional; suppresses only the advisory. */
  intentionalNote?: string;
  /** Changed files the executor stated on READY (comma separated); in-place mode's only record of what changed. */
  files?: string;
  at: number;
}

/** Outcome of bringing a non-git pair's changes into the project (git_init: merge of the pair branch; cow: checked copy-back). */
export const TASK_PAIR_APPLY_BACK_STATUSES = ['pending', 'applying', 'applied', 'noop', 'conflict', 'failed', 'undone'] as const;
export type TaskPairApplyBackStatus = typeof TASK_PAIR_APPLY_BACK_STATUSES[number];

export interface TaskPairApplyBackState {
  status: TaskPairApplyBackStatus;
  /** Files (project-relative, `/`-separated) touched, or in conflict. */
  files?: string[];
  at: number;
}

/** How a non-git project is handled for this pair (fixed at pair start). */
export interface TaskPairNonGitInfo {
  mode: TaskPairNonGitMode;
  /** The project directory: cloned from (cow) or edited directly (in_place). */
  projectRoot: string;
  /** Why the step before was not used (cow: git init refused; in_place: git init and clone refused), e.g. `git_unavailable`, `clone_unsupported:EXDEV`. */
  fallbackReason?: string;
  /** git_init: what the auto-created repository tracks and what it left out. */
  gitInit?: { created: boolean; trackedFiles: number; trackedBytes: number; ignoredLargeFiles: number; ignoredHeavyDirs: string[]; ms: number };
  /** cow: what the clone cost. */
  clone?: { files: number; logicalBytes: number; ms: number; extraDiskBytes?: number };
  createdAt: number;
  applyBack?: TaskPairApplyBackState;
}

export interface TaskPairWorkspace {
  kind: TaskPairWorkspaceKind;
  /** Present when the project was not a git repository: how it is handled for this pair. */
  nonGit?: TaskPairNonGitInfo;
  path: string;
  /**
   * Absolute directory where the pair's executor and auditor work by default (their turn cwd). Absent = `path`.
   * Set when it is not the workspace itself, e.g. a non-git project edited in place (the project directory).
   */
  workingDir?: string;
  /** Base commit (worktrees only). */
  base?: string;
  /** True while an uncommitted freshly-created worktree still awaits re-verification before DISPATCH. */
  pendingDispatchReverify?: boolean;
  /** Branch name when the workspace has one. */
  branch?: string;
  /** Most recently observed commit, refreshed by markers/heartbeats. */
  lastHead?: string;
  lastHeadAt?: number;
  /** Last rewritten head for which the daemon emitted the advisory. */
  lastRebaseNoticeHead?: string;
  /** Previous head retained as the comparison side for that rewrite. */
  lastRebasePreviousHead?: string;
  createdAt: number;
  /**
   * `ended` from DONE/CANCEL until the retention elapses; then `removed`, or
   * `kept` (with why) while a worktree still holds unsaved work.
   */
  status: 'active' | 'ended' | 'removed' | 'kept';
  endedAt?: number;
  keptReason?: string;
  /**
   * When the daemon stripped this ended pair's rebuildable ignored directories
   * (node_modules, build outputs...). Cleared on reopen; the executor then
   * reinstalls what it needs.
   */
  strippedAt?: number;
  /** Strip rules version applied when `strippedAt` was recorded. */
  stripVersion?: number;
  /**
   * Paths this worktree lived at before an executor change moved it. A READY
   * or audit material that still names one resolves to `path`
   * (redirectTaskPairWorkspacePath), so nobody is sent to a dead path.
   */
  previousPaths?: string[];
  /**
   * Other worktrees for the same task found next to the authoritative one
   * (e.g. a rebuild by an earlier executor). Registered so nothing forks
   * silently; never used or removed by the daemon.
   */
  duplicatePaths?: string[];
  movedAt?: number;
}

export { redirectTaskPairWorkspacePath } from './task-pair-workspace-path.js';

export interface TaskPairOutput {
  /** Inside the workspace. */
  path: string;
  /** Inside the project directory; the same relative path when absent. */
  dest?: string;
}

/** READY_FOR_AUDIT attributes that name the audit material. */
export const TASK_PAIR_MATERIAL_ATTRS = ['worktree', 'head', 'base', 'path', 'intentionalNote', 'files'] as const;

/** Two commit ids name the same commit when one is a (>=7 hex) prefix of the other. */
export function sameTaskPairCommit(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(left) || !/^[0-9a-f]{7,64}$/.test(right)) return left === right;
  return left.startsWith(right) || right.startsWith(left);
}

/** Delivery round of a pair (1 until Brain opens another with NEXT_ROUND). */
export function taskPairDeliveryRound(pair: Pick<TaskPairState, 'deliveryRound'>): number {
  return pair.deliveryRound && pair.deliveryRound > 1 ? pair.deliveryRound : 1;
}

function materialFromAttrs(attrs: Record<string, string>, now: number): TaskPairMaterial | undefined {
  const material: TaskPairMaterial = { at: now };
  for (const key of TASK_PAIR_MATERIAL_ATTRS) if (attrs[key]) material[key] = attrs[key];
  if (!material.intentionalNote && attrs.note) material.intentionalNote = attrs.note;
  return material.worktree || material.head || material.base || material.path ? material : undefined;
}

function taskPairFileSet(files: string | undefined): string {
  return (files ?? '').split(',').map((file) => file.trim().replace(/\\/g, '/')).filter(Boolean).sort().join('\n');
}

/**
 * Does a READY_FOR_AUDIT name the material the open round already holds? Head,
 * worktree, path and the stated changed files must match; a base or note the
 * new READY leaves out is not a difference (executors often omit base=). A
 * different head, path or file list is new material.
 */
function sameAuditMaterial(current: TaskPairMaterial, next: TaskPairMaterial): boolean {
  if ((current.head === undefined) !== (next.head === undefined)) return false;
  if (current.head !== undefined && next.head !== undefined && !sameTaskPairCommit(current.head, next.head)) return false;
  if (current.worktree !== next.worktree || current.path !== next.path) return false;
  if (taskPairFileSet(current.files) !== taskPairFileSet(next.files)) return false;
  if (next.base !== undefined && (current.base === undefined || !sameTaskPairCommit(current.base, next.base))) return false;
  if (next.intentionalNote !== undefined && next.intentionalNote !== current.intentionalNote) return false;
  return true;
}

function applyWorkspaceAttr(pair: TaskPairState, attrs: Record<string, string>): void {
  const kind = attrs.workspace;
  if (kind && kind !== 'auto' && isTaskPairWorkspaceRequest(kind)) pair.workspaceKind = kind as TaskPairRequestedWorkspaceKind;
  if (attrs.parallel === 'true') pair.parallelInPlace = true;
}

function applyOutputAttr(pair: TaskPairState, attrs: Record<string, string>): void {
  if (attrs.output) pair.output = { path: attrs.output, ...(attrs.dest ? { dest: attrs.dest } : {}) };
}

export type TaskPairIntent =
  | { kind: 'pick_auditor' }
  | { kind: 'pick_executor' }
  | { kind: 'correction'; to: string; judgement: TaskPairVerdictJudgement }
  | { kind: 'done_reminder'; to: string }
  | { kind: 'pass_notice'; to: string; counts: TaskPairSeverityCounts }
  | { kind: 'rework_notice'; to: string; counts: TaskPairSeverityCounts }
  /** Brain explicitly invalidated a prior PASS and reopened this pair. */
  | { kind: 'brain_reopen_notice'; reason?: string }
  /** Brain opened the next delivery round on a passed pair. */
  | { kind: 'next_round_notice'; note?: string }
  | { kind: 'auditor_proposal_nudge'; to: string }
  | { kind: 'convergence_checkpoint_nudge'; to: string }
  /** An audit round opened: tell the auditor where the material is. */
  | { kind: 'audit_request'; to: string }
  | { kind: 'replace_auditor'; reason: 'executor_blocked' }
  | { kind: 'brain_notice'; flag: TaskPairFlag }
  | { kind: 'slot_changed' }
  | { kind: 'queue_settings'; brain: string; maxConcurrency: number }
  /** A non-Brain writer's marker on a closed (cancelled/done) pair was
   *  recorded, not applied -- only Brain DISPATCH/QUEUE reopens one. Tell
   *  them so, rather than leaving the marker silently inert. */
  | { kind: 'closed_pair_notice'; to: string }
  | { kind: 'policy_notice'; to: string; taskId: string; text: string };

export interface TaskPairTransition {
  /** New or updated pair; undefined when the marker only created nothing (recorded). */
  pair?: TaskPairState;
  fromStatus?: TaskPairStatus;
  toStatus?: TaskPairStatus;
  /** Short machine description of what happened, e.g. `status`, `recorded`, `roles`. */
  effect: string;
  unusual: boolean;
  intents: TaskPairIntent[];
  verdict?: TaskPairVerdictJudgementResult;
  /** Existing claim that blocked a CLAIM marker; exposed for actionable conflict reporting. */
  resourceConflict?: TaskPairResourceClaim;
  /** Human-readable reason when a lifecycle marker is rejected, exposed to synchronous structured callers (MCP). */
  rejectionReason?: string;
}

export interface TaskPairApplyContext {
  /** Session that wrote the marker, or `daemon`. */
  writer: string;
  /** Project Brain used when a pair is created without a known dispatcher. */
  fallbackBrain: string;
  /** Project default blocking set. */
  projectBlocking?: readonly AuditSeverity[];
  now: number;
  source: TaskPairEventSource;
  /** Named sessions already held by a different non-terminal pair. */
  busySessions?: ReadonlySet<string>;
  /** Full assistant turn, used only for lightweight auditor-proposal enforcement. */
  turnText?: string;
  /** Full structured audit details (e.g. from pair_verdict MCP tool), preserved without parser truncation. */
  structuredAuditDetails?: TaskPairAuditDetails;
  /** Runtime timeline ingestion must use pair_create for new Brain work. */
  requireStructuredPairCreate?: boolean;
}

export function isTerminalTaskPairStatus(status: TaskPairStatus): boolean {
  return TASK_PAIR_TERMINAL_STATUSES.includes(status);
}

/**
 * Single source of truth for queued-pair order: urgent first, then FIFO by
 * queueOrder. The scheduler's dispatch loop and any queue-position reporting
 * (pair_list/pair_get) MUST share this comparator -- two independent sorts
 * drift the moment `urgent` is involved, showing a position that does not
 * match what will actually run next.
 */
export function compareQueuedTaskPairs(
  a: { queueOrder: number; state: { urgent?: boolean } },
  b: { queueOrder: number; state: { urgent?: boolean } },
): number {
  return (
    Number(b.state.urgent === true) - Number(a.state.urgent === true)
    || a.queueOrder - b.queueOrder
  );
}

export function taskPairRoleOf(pair: TaskPairState | undefined, writer: string): TaskPairRole {
  if (writer === 'daemon') return 'daemon';
  if (!pair) return 'other';
  if (writer === pair.brain) return 'brain';
  if (writer === pair.executor) return 'executor';
  if (writer === pair.auditor) return 'auditor';
  return 'other';
}

/**
 * Pair binding id: what a `pairs`-engine send_message receipt returns (and
 * records on each delivery) as `assignmentId`.
 *
 * Format: `pair:<taskId>:executor` or `pair:<taskId>:auditor`. It names one
 * role slot of one pair, so it stays the same across replays and across a
 * replacement of the session in that slot; the session itself is the
 * delivery `target`. The `pairs` engine has no registry assignments, so this is
 * NOT a legacy registry assignment id and is never looked up there. It exists
 * so every consumer of the `{ taskId, assignmentId }` receipt contract
 * (delegation claim, dispatch card, legacy tools) works on both engines
 * without asking which engine produced it.
 */
export const TASK_PAIR_BINDING_ID_PREFIX = 'pair' as const;
export const TASK_PAIR_BINDING_ROLES = ['executor', 'auditor'] as const;
export type TaskPairBindingRole = typeof TASK_PAIR_BINDING_ROLES[number];

export function taskPairBindingId(taskId: string, role: TaskPairBindingRole): string {
  return `${TASK_PAIR_BINDING_ID_PREFIX}:${taskId}:${role}`;
}

export function parseTaskPairBindingId(value: unknown): { taskId: string; role: TaskPairBindingRole } | undefined {
  if (typeof value !== 'string') return undefined;
  const prefix = `${TASK_PAIR_BINDING_ID_PREFIX}:`;
  if (!value.startsWith(prefix)) return undefined;
  const cut = value.lastIndexOf(':');
  const taskId = value.slice(prefix.length, cut);
  const role = value.slice(cut + 1);
  if (cut < prefix.length || !taskId || !(TASK_PAIR_BINDING_ROLES as readonly string[]).includes(role)) return undefined;
  return { taskId, role: role as TaskPairBindingRole };
}

/** The binding a session holds in a pair, if it is the executor or the auditor. */
export function taskPairBindingOf(pair: TaskPairState | undefined, sessionName: string): string | undefined {
  if (!pair) return undefined;
  if (sessionName === pair.executor) return taskPairBindingId(pair.taskId, 'executor');
  if (sessionName === pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR) return taskPairBindingId(pair.taskId, 'auditor');
  return undefined;
}

function hasAudit(pair: TaskPairState): boolean {
  return pair.auditor !== TASK_PAIR_NO_AUDITOR;
}

function addFlag(pair: TaskPairState, flag: TaskPairFlag): void {
  if (!pair.flags.includes(flag)) pair.flags.push(flag);
}

function removeFlag(pair: TaskPairState, flag: TaskPairFlag): void {
  pair.flags = pair.flags.filter((existing) => existing !== flag);
}

export interface TaskPairCapacityLike {
  status: string;
  flags?: readonly string[];
  auditor?: string;
}

/**
 * Clears transient capacity/provider wait flags and `capacityWaitReason`.
 * Returns `true` when any flag or wait reason was removed.
 */
export function clearTaskPairCapacityFlags(
  pair: { flags: TaskPairFlag[]; capacityWaitReason?: string },
  options?: { includeAuditor?: boolean },
): boolean {
  let changed = false;
  if (pair.capacityWaitReason !== undefined) {
    delete pair.capacityWaitReason;
    changed = true;
  }
  const drop = new Set<TaskPairFlag>([
    'waiting_for_capacity',
    'no_pool_configured',
    'all_providers_limited',
    'auditor_capacity_hold',
  ]);
  if (options?.includeAuditor) {
    drop.add('needs_auditor');
  }
  const nextFlags = pair.flags.filter((flag) => !drop.has(flag));
  if (nextFlags.length !== pair.flags.length) {
    pair.flags = nextFlags;
    changed = true;
  }
  return changed;
}

export const TASK_PAIR_CAPACITY_WAIT_FLAGS = [
  'waiting_for_capacity',
  'no_pool_configured',
  'needs_auditor',
  'auditor_capacity_hold',
] as const satisfies readonly TaskPairFlag[];

/**
 * Shared guard for UI, projection, and daemon prompts: `waiting_for_capacity`
 * and `no_pool_configured` are valid only while `status === 'queued'` (or while
 * `in_audit` with no auditor yet assigned), and `needs_auditor` /
 * `auditor_capacity_hold` only while non-terminal.
 */
export function isTaskPairWaitingForCapacity(pair: TaskPairCapacityLike | null | undefined): boolean {
  if (!pair || isTerminalTaskPairStatus(pair.status as TaskPairStatus)) return false;
  const flags = pair.flags ?? [];
  const canHoldQueueWait = pair.status === 'queued' || (pair.status === 'in_audit' && !pair.auditor);
  if (canHoldQueueWait && (flags.includes('waiting_for_capacity') || flags.includes('no_pool_configured'))) {
    return true;
  }
  return flags.includes('needs_auditor') || flags.includes('auditor_capacity_hold');
}

/**
 * Strips status-incompatible capacity/wait flags from surfaced flag lists so
 * stale flags from older payloads or pre-heal snapshots cannot render on active
 * or terminal pairs.
 */
export function filterVisibleTaskPairFlags<T extends string>(
  pair: { status: string; flags?: readonly T[]; auditor?: string } | null | undefined,
): T[] {
  const flags = pair?.flags ?? [];
  if (!pair || isTerminalTaskPairStatus(pair.status as TaskPairStatus)) {
    return flags.filter(
      (flag) =>
        !TASK_PAIR_CAPACITY_WAIT_FLAGS.includes(flag as typeof TASK_PAIR_CAPACITY_WAIT_FLAGS[number])
        && flag !== 'all_providers_limited',
    );
  }
  const canHoldQueueWait = pair.status === 'queued' || (pair.status === 'in_audit' && !pair.auditor);
  if (!canHoldQueueWait) {
    return flags.filter((flag) => flag !== 'waiting_for_capacity' && flag !== 'no_pool_configured');
  }
  return [...flags];
}

/**
 * Single transition helper for every queued -> working path. Keeping this in
 * the shared state machine prevents queue drain, STARTED/WORKING markers and
 * task-bound sends from disagreeing about the panel's elapsed time or leaving
 * stale capacity flags behind.
 */
export function markTaskPairStarted(pair: TaskPairState, now: number): void {
  pair.status = 'working';
  pair.startedAt = now;
  clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
}

/**
 * A reply from the pair's Brain resolves a participant's wait, regardless of
 * which side raised it.  Keep this separate from participant progress: a
 * Brain reply is authoritative input, not work performed by the participant.
 */
export function resolveTaskPairBrainWait(
  pair: TaskPairState,
  now: number,
  resolution?: { writer: string; note?: string },
): void {
  const hadBlocker = pair.flags.includes('blocked') || pair.flags.includes('needs_input') || pair.flagSides.blocked !== undefined || pair.flagSides.needs_input !== undefined;
  removeFlag(pair, 'blocked');
  removeFlag(pair, 'needs_input');
  delete pair.flagSides.blocked;
  delete pair.flagSides.needs_input;
  pair.blockedNote = undefined;
  if (hadBlocker) {
    pair.episodeGeneration = (pair.episodeGeneration ?? 0) + 1;
  }
  if (resolution) {
    pair.lastWaitResolution = {
      writer: resolution.writer,
      ...(resolution.note ? { note: resolution.note } : {}),
      at: now,
    };
  }
  if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) markTaskPairStarted(pair, now);
}

function clonePair(pair: TaskPairState): TaskPairState {
  return {
    ...pair,
    flags: [...pair.flags],
    flagSides: { ...pair.flagSides },
    blocking: normalizeAuditBlockingSeverities(pair.blocking),
    previousAuditors: [...pair.previousAuditors],
    ...(pair.previousExecutors ? { previousExecutors: [...pair.previousExecutors] } : {}),
    capCounts: { ...pair.capCounts },
    lastWaitResolution: pair.lastWaitResolution ? { ...pair.lastWaitResolution } : undefined,
    lastVerdict: pair.lastVerdict ? {
      ...pair.lastVerdict,
      counts: { ...pair.lastVerdict.counts },
      ...(pair.lastVerdict.blocking ? { blocking: [...pair.lastVerdict.blocking] } : {}),
      ...(pair.lastVerdict.auditDetails ? { auditDetails: { ...pair.lastVerdict.auditDetails } } : {}),
    } : undefined,
    material: pair.material ? { ...pair.material } : undefined,
    workspace: pair.workspace ? { ...pair.workspace } : undefined,
    output: pair.output ? { ...pair.output } : undefined,
    roundBase: pair.roundBase ? { ...pair.roundBase } : undefined,
    materialHold: pair.materialHold ? { ...pair.materialHold } : undefined,
  };
}

function newPair(taskId: string, brain: string, ctx: TaskPairApplyContext, status: TaskPairStatus): TaskPairState {
  return {
    taskId,
    brain,
    status,
    flags: [],
    flagSides: {},
    round: 0,
    blocking: normalizeAuditBlockingSeverities(ctx.projectBlocking),
    blockingSource: 'config',
    previousAuditors: [],
    previousExecutors: [],
    capCounts: {},
    capRound: 0,
    reworkCount: 0,
    auditHistory: [],
    auditProgressBackfilled: true,
    ...(status !== 'queued' ? { startedAt: ctx.now } : {}),
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
}

/** Try to spend one capped message; past the cap set the flag and tell Brain once. */
function spendCap(pair: TaskPairState, reason: TaskPairCappedReason, intents: TaskPairIntent[]): boolean {
  if (pair.capRound !== pair.round) {
    pair.capRound = pair.round;
    pair.capCounts = {};
  }
  const used = pair.capCounts[reason] ?? 0;
  if (used < TASK_PAIR_MESSAGE_CAP_PER_ROUND) {
    pair.capCounts[reason] = used + 1;
    return true;
  }
  const flag = TASK_PAIR_CAPPED_REASONS[reason];
  if (!pair.flags.includes(flag)) {
    addFlag(pair, flag);
    intents.push({ kind: 'brain_notice', flag });
  }
  return false;
}

/** A new round or a Brain action clears the cap flags and counters. */
function resetCaps(pair: TaskPairState): void {
  pair.capCounts = {};
  pair.capRound = pair.round;
  for (const flag of Object.values(TASK_PAIR_CAPPED_REASONS)) removeFlag(pair, flag);
}

function assignExecutorRole(pair: TaskPairState, nextExecutor: string, now: number): void {
  if (pair.executor !== nextExecutor) {
    if (pair.executor) {
      if (!pair.previousExecutors) pair.previousExecutors = [];
      if (!pair.previousExecutors.includes(pair.executor)) {
        pair.previousExecutors.push(pair.executor);
      }
    }
    pair.executor = nextExecutor;
    pair.executorAssignedAt = now;
  } else if (pair.executorAssignedAt === undefined) {
    pair.executorAssignedAt = now;
  }
}

function assignAuditorRole(pair: TaskPairState, nextAuditor: string, now: number): void {
  if (pair.auditor !== nextAuditor) {
    if (pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR) {
      pair.previousAuditors.push(pair.auditor);
    }
    pair.auditor = nextAuditor;
    pair.auditorAssignedAt = nextAuditor === TASK_PAIR_NO_AUDITOR ? undefined : now;
  } else if (nextAuditor !== TASK_PAIR_NO_AUDITOR && pair.auditorAssignedAt === undefined) {
    pair.auditorAssignedAt = now;
  }
}

function setRolesFromAttrs(pair: TaskPairState, attrs: Record<string, string>, intents: TaskPairIntent[], now: number): void {
  if (attrs.executor) {
    assignExecutorRole(pair, attrs.executor, now);
  }
  if (attrs.executormodel) pair.executorModel = attrs.executormodel;
  if (attrs.executorthinking) pair.executorThinking = attrs.executorthinking;
  if (attrs.executor) removeFlag(pair, 'all_providers_limited');
  if (attrs.auditor) {
    assignAuditorRole(pair, attrs.auditor, now);
    removeFlag(pair, 'needs_auditor');
    removeFlag(pair, 'auditor_capacity_hold');
    removeFlag(pair, 'all_providers_limited');
  }
  if (attrs.auditormodel) pair.auditorModel = attrs.auditormodel;
  if (attrs.auditorthinking) pair.auditorThinking = attrs.auditorthinking;
  if (attrs.title) pair.title = attrs.title;
  if (attrs.pool) pair.executorPool = attrs.pool;
  if (attrs.executorpool) pair.executorPool = attrs.executorpool;
  if (attrs.auditorpool) pair.auditorPool = attrs.auditorpool;
  applyWorkspaceAttr(pair, attrs);
  const blocking = parseBlockingAttr(attrs.blocking);
  if (blocking) { pair.blocking = blocking; pair.blockingSource = 'explicit'; }
  if (!pair.auditor) {
    addFlag(pair, 'needs_auditor');
    intents.push({ kind: 'pick_auditor' });
  }
}

function namedParticipantIsBusy(attrs: Record<string, string>, busySessions: ReadonlySet<string> | undefined): boolean {
  if (!busySessions) return false;
  return (attrs.executor !== undefined && busySessions.has(attrs.executor))
    || (attrs.auditor !== undefined && attrs.auditor !== TASK_PAIR_NO_AUDITOR && busySessions.has(attrs.auditor));
}

const PROGRESS_VERBS: readonly TaskPairVerb[] = ['DISPATCH', 'STARTED', 'WORKING', 'READY_FOR_AUDIT', 'PASS', 'REWORK', 'DONE'];

function clearSideFlags(pair: TaskPairState, role: TaskPairRole, all = false): void {
  let cleared = false;
  for (const flag of ['blocked', 'needs_input'] as const) {
    if (all || pair.flagSides[flag] === role) {
      if (pair.flags.includes(flag) || pair.flagSides[flag] !== undefined) {
        cleared = true;
      }
      removeFlag(pair, flag);
      delete pair.flagSides[flag];
      pair.blockedNote = undefined;
    }
  }
  if (cleared) {
    pair.episodeGeneration = (pair.episodeGeneration ?? 0) + 1;
  }
}

function recorded(
  pair: TaskPairState | undefined,
  unusual = true,
  intents: TaskPairIntent[] = [],
  rejectionReason?: string,
): TaskPairTransition {
  return {
    pair: undefined,
    fromStatus: pair?.status,
    toStatus: pair?.status,
    effect: 'recorded',
    unusual,
    intents,
    ...(rejectionReason ? { rejectionReason } : {}),
  };
}

/**
 * Apply one marker to a pair. Pure: returns the updated pair (never mutates the
 * input) and the daemon intents to execute. Never throws, never refuses.
 */
export function applyTaskPairMarker(
  existing: TaskPairState | undefined,
  marker: Pick<TaskPairMarker, 'knownVerb' | 'taskId' | 'attrs' | 'brief' | 'briefMissing'>,
  ctx: TaskPairApplyContext,
): TaskPairTransition {
  const verb = marker.knownVerb;
  if (!verb) return { ...recorded(existing), effect: 'unrecognized' };
  const intents: TaskPairIntent[] = [];
  const role = taskPairRoleOf(existing, ctx.writer);
  // The project-authoritative Brain is allowed to resolve a participant wait
  // even when a restored pair carries an older Brain session name.  This is
  // intentionally narrower than daemon authority: only the configured
  // fallback Brain identity gets this compatibility path.
  const brainAuthority = role === 'brain' || (!!existing && ctx.writer === ctx.fallbackBrain);
  const roleAuthority = brainAuthority || role === 'daemon';
  const attrs = marker.attrs;
  const fromStatus = existing?.status;

  if (verb === 'QUEUE' && marker.taskId === TASK_PAIR_INFER_TASK_ID) {
    const max = Number.parseInt(attrs.max ?? '', 10);
    if (Number.isFinite(max) && max > 0) {
      intents.push({ kind: 'queue_settings', brain: ctx.writer, maxConcurrency: max });
      return { effect: 'queue_settings', unusual: false, intents };
    }
    return { ...recorded(undefined), effect: 'recorded' };
  }
  // `-` is resolved by ingestion; an unresolved one never names a pair.
  if (marker.taskId === TASK_PAIR_INFER_TASK_ID) return { ...recorded(existing), effect: 'unresolved' };

  // A Brain's marker stream is for lifecycle changes on pairs that already
  // exist.  New pair creation is intentionally fail-closed here: only the
  // structured pair_create MCP handler may mint the initial pair state.  The
  // daemon queue and pair_create's own MCP write use different event sources.
  if (!existing
    && ctx.requireStructuredPairCreate === true
    && ctx.writer === ctx.fallbackBrain
    && (ctx.source === 'marker' || ctx.source === 'implicit_dispatch' || ctx.source === 'legacy_tool')
    && (verb === 'DISPATCH' || verb === 'QUEUE')) {
    return recorded(undefined, true, [{
      kind: 'policy_notice',
      to: ctx.writer,
      taskId: marker.taskId,
      text: TASK_PAIR_CREATE_REQUIRED_MESSAGE,
    }]);
  }

  // ---- no pair yet ------------------------------------------------------
  if (!existing) {
    switch (verb) {
      case 'QUEUE': {
        const pair = newPair(marker.taskId, ctx.writer, ctx, 'queued');
        setRolesFromAttrsQueued(pair, attrs, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        return { pair, toStatus: 'queued', effect: 'created', unusual: false, intents: [{ kind: 'slot_changed' }] };
      }
      case 'DISPATCH': {
        // Owner rule (D-dispatch-default): a genuine (agent/Brain-authored)
        // DISPATCH is capacity-gated exactly like QUEUE -- it starts now only
        // if the daemon's own queue drain finds a free slot and window right
        // away, otherwise it queues in normal order and starts automatically
        // later (see scheduler.ts#runQueueOnce). `implicitDispatch`
        // The compatibility implicitDispatch path is not a new-work creation
        // route for Brain; structured pair_create owns that operation.
        if (ctx.source === 'marker') {
          const pair = newPair(marker.taskId, ctx.writer, ctx, 'queued');
          setRolesFromAttrsQueued(pair, attrs, ctx.now);
          if (marker.brief !== undefined) pair.brief = marker.brief;
          return { pair, toStatus: 'queued', effect: 'created', unusual: false, intents: [{ kind: 'slot_changed' }] };
        }
        const queuedForBusyParticipant = namedParticipantIsBusy(attrs, ctx.busySessions);
        const pair = newPair(marker.taskId, ctx.writer, ctx, queuedForBusyParticipant ? 'queued' : 'working');
        if (queuedForBusyParticipant) setRolesFromAttrsQueued(pair, attrs, ctx.now);
        else setRolesFromAttrs(pair, attrs, intents, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        if (!queuedForBusyParticipant && !pair.executor) intents.push({ kind: 'pick_executor' });
        return { pair, toStatus: pair.status, effect: 'created', unusual: false, intents };
      }
      case 'STARTED':
      case 'WORKING':
      case 'READY_FOR_AUDIT':
      case 'DONE': {
        const pair = newPair(marker.taskId, ctx.fallbackBrain, ctx, 'working');
        assignExecutorRole(pair, ctx.writer, ctx.now);
        setRolesFromAttrs(pair, attrs, intents, ctx.now);
        if (verb === 'READY_FOR_AUDIT' && hasAudit(pair)) {
          pair.status = 'in_audit';
          pair.round = 1;
          const material = materialFromAttrs(attrs, ctx.now);
          if (material) pair.material = material;
          if (pair.auditor) intents.push({ kind: 'audit_request', to: pair.auditor });
        } else if (verb === 'DONE') {
          applyOutputAttr(pair, attrs);
          if (!hasAudit(pair)) pair.status = TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION;
          else {
            pair.status = 'awaiting_audit';
            if (spendCap(pair, 'done_reminder', intents)) intents.push({ kind: 'done_reminder', to: ctx.writer });
          }
        }
        return { pair, toStatus: pair.status, effect: 'created', unusual: true, intents };
      }
      case 'PASS':
      case 'REWORK': {
        return { ...recorded(undefined), intents: [{ kind: 'policy_notice', to: ctx.writer, taskId: marker.taskId,
          text: `No audit round is open for ${marker.taskId}. Brain must dispatch the pair and an executor must submit material with READY_FOR_AUDIT before the auditor can write ${verb}.` }] };
      }
      case 'CHECK':
        return { ...recorded(undefined), effect: 'recorded', intents: [{ kind: 'policy_notice', to: ctx.writer, taskId: marker.taskId,
          text: `No task pair ${marker.taskId} exists for this CHECK marker; it was recorded but not applied.` }] };
      case 'CANCEL':
        return { ...recorded(undefined), intents: [{ kind: 'policy_notice', to: ctx.writer, taskId: marker.taskId,
          text: `Only Brain or the daemon may CANCEL ${marker.taskId}; your marker was recorded but not applied.` }] };
      default:
        return recorded(undefined);
    }
  }

  // A queued pair without an executor leaves the queue only through its Brain
  // or the daemon's dispatch; anyone else's progress is recorded, so no open
  // pair can exist that nobody drives.
  if (existing.status === 'queued' && !existing.executor && !roleAuthority
    && (verb === 'STARTED' || verb === 'WORKING' || verb === 'READY_FOR_AUDIT' || verb === 'DONE')) {
    return recorded(existing);
  }

  // A queued pair starts ONLY through the scheduler's admission (a DISPATCH
  // with source 'queue'): that path checks capacity and busy participants,
  // provisions the pair's workspace and delivers the brief that names it. Any
  // other route to `working` -- a participant's STARTED/WORKING/READY marker,
  // a legacy tool, a Brain send_message bound to the pair -- would flip the
  // status with no workspace and no brief (owner report,
  // tsk_cd_implicit_working_no_workspace). Those are recorded and ask the
  // queue to try to admit the pair now. Brain's own explicit marker stays the
  // deliberate manual override; the daemon then briefs and provisions it.
  if (existing.status === 'queued' && ctx.source !== 'queue'
    && (verb === 'STARTED' || verb === 'WORKING' || verb === 'READY_FOR_AUDIT')
    && (!roleAuthority || ctx.source === 'implicit_dispatch')) {
    return recorded(existing, ctx.source !== 'implicit_dispatch', [{ kind: 'slot_changed' }]);
  }

  // A closed pair (cancelled or done) stays closed for a participant: only
  // the Brain or the daemon (QUEUE/DISPATCH, both already role-gated below)
  // can revive one. A stray READY_FOR_AUDIT/REWORK/STARTED/WORKING from
  // anyone else on a closed pair is recorded as unusual, never reopens it,
  // and tells the writer it is closed instead of leaving the marker
  // silently inert (owner report, tsk_83375afb5a: a non-Brain marker
  // reopened a closed duplicate).
  if ((existing.status === 'cancelled' || existing.status === 'done') && !roleAuthority
    && (verb === 'STARTED' || verb === 'WORKING' || verb === 'READY_FOR_AUDIT' || verb === 'REWORK')) {
    // Capped at one notice per writer per closure (not per round: a closed
    // pair's round never advances again, so a round-scoped cap would either
    // fire once for its whole remaining lifetime regardless of writer, or
    // never actually cap a writer that keeps re-emitting the same marker).
    // D6.9: every daemon message a participant's own marker triggers must be
    // bounded (CC8 audit: an agent re-emitting READY_FOR_AUDIT/REWORK after
    // a lost marker ping-ponged with the daemon without limit).
    if (existing.closedNoticeSentTo?.includes(ctx.writer)) return recorded(existing);
    const pair = clonePair(existing);
    pair.updatedAt = ctx.now;
    pair.closedNoticeSentTo = [...(existing.closedNoticeSentTo ?? []), ctx.writer];
    return {
      pair, fromStatus: existing.status, toStatus: existing.status,
      effect: 'recorded', unusual: true, intents: [{ kind: 'closed_pair_notice', to: ctx.writer }],
    };
  }

  // Brain title reminders use DISPATCH for historical compatibility. A
  // title-only marker is metadata, never lifecycle control, so handle it
  // before cloning/flag clearing/cap resets in the normal state machine.
  const titleOnlyDispatch = verb === 'DISPATCH'
    && Object.keys(attrs).length === 1
    && attrs.title !== undefined
    && (marker.brief === undefined || marker.brief.trim() === '');
  if (titleOnlyDispatch) {
    if (!roleAuthority || !attrs.title.trim()) return recorded(existing);
    const pair = clonePair(existing);
    pair.updatedAt = ctx.now;
    pair.title = attrs.title.trim();
    return {
      pair, fromStatus: existing.status, toStatus: existing.status,
      effect: 'title_updated', unusual: false, intents: [],
    };
  }

  const pair = clonePair(existing);
  pair.updatedAt = ctx.now;
  const terminal = isTerminalTaskPairStatus(pair.status);
  if ((ctx.source === 'heartbeat' || ctx.source === 'queue') && isTaskPairSuspended(pair)) return recorded(existing, false);
  let unusual = role === 'other';
  if ((PROGRESS_VERBS.includes(verb) && !(terminal && verb === 'DISPATCH'))
    || (roleAuthority && (verb === 'QUEUE' || verb === 'REASSIGN'))) {
    clearSideFlags(pair, role, roleAuthority);
  }
  const brainResolutionVerb = roleAuthority && (
    verb === 'STARTED' || verb === 'WORKING' || verb === 'DISPATCH'
      || verb === 'QUEUE' || verb === 'REASSIGN' || verb === 'NEEDS_INPUT'
  );
  if (brainResolutionVerb) {
    resolveTaskPairBrainWait(pair, ctx.now, { writer: ctx.writer, note: attrs.note });
  }

  // Once a pair has earned PASS, or has been closed, participant progress
  // markers are historical noise.  In particular, a delayed
  // READY_FOR_AUDIT after PASS must not reopen an audit round (the owner
  // report observed exactly that sequence).  Only the explicit Brain/daemon
  // lifecycle controls below (DISPATCH/QUEUE/REASSIGN/CANCEL) may change a
  // passed/terminal pair; the executor's DONE-after-PASS remains valid.
  // Keep this guard before any material/round mutation so a late marker is
  // truly record-only and cannot alter the authoritative pair snapshot.
  const guardedAfterPass = pair.status === 'passed' && (
    verb === 'STARTED' || verb === 'WORKING' || verb === 'READY_FOR_AUDIT'
      || verb === 'PASS' || verb === 'REWORK' || verb === TASK_PAIR_CHECK_VERB
  ) && !(role === 'brain' && (verb === 'STARTED' || verb === 'WORKING' || verb === 'REWORK'));
  const guardedAfterClose = terminal && (
    verb === 'STARTED' || verb === 'WORKING' || verb === 'READY_FOR_AUDIT'
      || verb === 'PASS' || verb === 'REWORK' || verb === TASK_PAIR_CHECK_VERB
  );
  if (guardedAfterPass || guardedAfterClose) return recorded(existing);

  const done = (effect: string, extra: Partial<TaskPairTransition> = {}): TaskPairTransition => ({
    pair, fromStatus, toStatus: pair.status, effect, unusual, intents, ...extra,
  });
  const reject = (text: string): TaskPairTransition => {
    if (ctx.source === 'mcp') {
      // Structured MCP calls receive the rejection reason synchronously in their tool error;
      // never spend the chat policy-rejection cap or inject a chat message into the caller's timeline.
      return done('recorded', { unusual: true, rejectionReason: text });
    }
    if (!spendCap(pair, 'policy_rejection', intents)) return recorded(existing, true, [], text);
    intents.push({ kind: 'policy_notice', to: ctx.writer, taskId: marker.taskId, text });
    return done('recorded', { unusual: true, rejectionReason: text });
  };

  // A merge review may reject an already-audited result after PASS. Brain's
  // explicit WORKING/STARTED/REWORK is the only non-terminal control that may
  // reopen that pair: invalidate the passed material/head first, then require
  // a fresh READY_FOR_AUDIT before another PASS can apply.
  if (pair.status === 'passed' && role === 'brain'
    && (verb === 'STARTED' || verb === 'WORKING' || verb === 'REWORK')) {
    pair.status = verb === 'REWORK' ? 'rework' : 'working';
    pair.material = undefined;
    pair.passRound = undefined;
    pair.lastVerdict = undefined;
    pair.brainAcceptedAt = undefined;
    pair.integrationDismissedAt = undefined;
    if (verb === 'REWORK') {
      pair.reworkCount = (pair.reworkCount ?? 0) + 1;
    }
    resetCaps(pair);
    intents.push({ kind: 'brain_reopen_notice', reason: attrs.note?.trim() || undefined });
    return done('reopened');
  }

  if (verb === TASK_PAIR_CHECK_VERB) {
    const check = parseTaskPairChecklistCheck(attrs);
    if (!check) return reject('CHECK requires box=implemented|audited, items=1,2,5|all, and optional checked=true|false.');
    const allowed = role === 'brain' || role === 'daemon'
      || (check.box === 'implemented' && role === 'executor')
      || (check.box === 'audited' && role === 'auditor');
    if (!allowed) return reject(`Only the executor may CHECK implemented items and only the auditor may CHECK audited items for ${marker.taskId}; Brain may update either box.`);
    const currentBrief = pair.brief ?? '';
    const applied = applyTaskPairChecklistCheck(currentBrief, check);
    if (applied.indexes.length === 0 || applied.markdown === currentBrief) return done('checklist_unchanged');
    pair.brief = applied.markdown;
    return done('checklist_updated');
  }

  switch (verb) {
    case 'QUEUE': {
      if (!roleAuthority) return recorded(existing);
      if (pair.status === 'queued') {
        setRolesFromAttrsQueued(pair, attrs, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        return done('updated');
      }
      if (terminal) {
        pair.status = 'queued';
        pair.closedNoticeSentTo = undefined;
        pair.brainAcceptedAt = undefined;
        pair.integrationDismissedAt = undefined;
        setRolesFromAttrsQueued(pair, attrs, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        unusual = true;
        intents.push({ kind: 'slot_changed' });
        return done('reopened');
      }
      return recorded(existing);
    }
    case 'DISPATCH': {
      // Roles change only through the pair's Brain or the daemon.
      if (!roleAuthority) return recorded(existing);
      if (terminal) {
        return reject(`Task ${marker.taskId} is ${pair.status}; only a title-only DISPATCH may update it. Use a new taskId instead of reviving a terminal pair.`);
      }
      resetCaps(pair);
      if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
        const queuedForBusyParticipant = namedParticipantIsBusy(attrs, ctx.busySessions);
        if (queuedForBusyParticipant) setRolesFromAttrsQueued(pair, attrs, ctx.now);
        else setRolesFromAttrs(pair, attrs, intents, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        if (queuedForBusyParticipant) {
          pair.status = 'queued';
          intents.push({ kind: 'slot_changed' });
          return done('dispatched');
        }
        markTaskPairStarted(pair, ctx.now);
        return done('dispatched');
      }
      // A (re)start of a queued/closed pair is capacity-gated exactly like
      // QUEUE, UNLESS this is the daemon's own queue-drain call (source
      // 'queue'): that call only ever fires once #runQueueOnce has already
      // confirmed a free slot and window, so it is the one path allowed to
      // flip straight to 'working' -- gating it too would just re-queue the
      // pair forever and never actually start it.
      if ((pair.status === 'queued' || terminal) && ctx.source !== 'queue') {
        if (terminal) pair.closedNoticeSentTo = undefined;
        setRolesFromAttrsQueued(pair, attrs, ctx.now);
        if (marker.brief !== undefined) pair.brief = marker.brief;
        pair.status = 'queued';
        intents.push({ kind: 'slot_changed' });
        return done('dispatched');
      }
      if (terminal) pair.closedNoticeSentTo = undefined;
      const queuedForBusyParticipant = namedParticipantIsBusy(attrs, ctx.busySessions);
      if (queuedForBusyParticipant) setRolesFromAttrsQueued(pair, attrs, ctx.now);
      else setRolesFromAttrs(pair, attrs, intents, ctx.now);
      if (!queuedForBusyParticipant && !pair.executor) intents.push({ kind: 'pick_executor' });
      if (queuedForBusyParticipant) {
        pair.status = 'queued';
        intents.push({ kind: 'slot_changed' });
        return done('dispatched');
      }
      if (pair.status === 'queued' || terminal) {
        markTaskPairStarted(pair, ctx.now);
        intents.push({ kind: 'slot_changed' });
      } else {
        clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
      }
      return done('dispatched');
    }
    case 'STARTED':
    case 'WORKING': {
      // The executor's progress marker while the audit is pending must not take
      // the pair out of audit: that voids the auditor's pending verdict (their
      // PASS/REWORK is then recorded as unusual and does not apply). Recorded
      // as unusual, status untouched; Brain's WORKING/STARTED keeps its manual
      // override effect. The executor is told once per round.
      if (role === 'executor' && !roleAuthority && TASK_PAIR_AUDIT_HELD_STATUSES.includes(existing.status)) {
        if (existing.inAuditNoticeRound === existing.round) return { ...recorded(existing), effect: TASK_PAIR_IN_AUDIT_GUARDED_EFFECT };
        const noticed = clonePair(existing);
        noticed.updatedAt = ctx.now;
        noticed.inAuditNoticeRound = existing.round;
        return {
          pair: noticed, fromStatus: existing.status, toStatus: existing.status,
          effect: TASK_PAIR_IN_AUDIT_GUARDED_EFFECT, unusual: true,
          intents: [{
            kind: 'policy_notice', to: ctx.writer, taskId: marker.taskId,
            text: `Your ${verb} for ${marker.taskId} was ignored: the pair is ${existing.status === 'in_audit' ? 'in audit' : 'awaiting audit'} and a status change would void the auditor's pending verdict. Answer questions with a plain reply (no marker); after new commits send a new READY_FOR_AUDIT with the new head.`,
          }],
        };
      }
      if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION && (role === 'executor' || roleAuthority)) {
        markTaskPairStarted(pair, ctx.now);
        return done('status');
      }
      if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
        return reject(`Only the executor or Brain may resume ${marker.taskId} while it awaits Brain's decision; your marker was recorded but not applied.`);
      }
      const startsPair = pair.status === 'queued' || terminal;
      if (pair.status === 'in_audit' || pair.status === 'passed' || terminal) unusual = true;
      if (terminal) intents.push({ kind: 'slot_changed' });
      if (startsPair) markTaskPairStarted(pair, ctx.now);
      else {
        pair.status = 'working';
        clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
      }
      return done('status');
    }
    case 'READY_FOR_AUDIT': {
      if (!hasAudit(pair)) return recorded(existing);
      const material = materialFromAttrs(attrs, ctx.now);
      // A delivery round opened by NEXT_ROUND is built on roundBase: the
      // material's base must be that commit (omit base= and the daemon fills
      // it in). Checked before any material/round mutation, like the other
      // rejections. Whether head actually descends from it needs git and is
      // verified by the daemon when it relays the audit request.
      const roundBase = pair.roundBase?.commit;
      if (roundBase && material?.base && !sameTaskPairCommit(material.base, roundBase)) {
        return reject(`Delivery round ${taskPairDeliveryRound(pair)} of ${marker.taskId} is based on ${roundBase}; READY_FOR_AUDIT base=${material.base} does not match. Omit base= or name ${roundBase}, rebase your work onto it, commit, and resend.`);
      }
      // The same material again while the round is open (a marker seen twice,
      // an executor repeating itself) is a no-op: no status event, no relay to
      // the auditor. A held round is excluded: the daemon re-verifies ancestry
      // on every READY, so a resend must reach it. A different head (or path,
      // or file list) is new material and falls through to replace it.
      if (existing.status === 'in_audit' && existing.material && !existing.materialHold) {
        const candidate: TaskPairMaterial | undefined = material
          ? (roundBase && !material.base ? { ...material, base: roundBase } : material)
          : (pair.workspace?.path ? { path: pair.workspace.path, ...(pair.workspace.lastHead ? { head: pair.workspace.lastHead } : {}), at: ctx.now } : undefined);
        if (candidate && sameAuditMaterial(existing.material, candidate)) {
          return { ...recorded(existing, false), effect: TASK_PAIR_DUPLICATE_READY_EFFECT };
        }
      }
      // A fresh READY replaces the material, so it lifts a hold; the daemon
      // re-verifies ancestry when it relays this one (below), so the hold can
      // never be bypassed by leaving the head out.
      const resubmitsHeld = !!pair.materialHold;
      pair.materialHold = undefined;
      if (material) pair.material = roundBase && !material.base ? { ...material, base: roundBase } : material;
      else if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE) {
        // No workspace by Brain's choice: there is no path or head to name. The executor's report to the auditor is the material, so
        // the round is material-backed and PASS/REWORK can apply.
        pair.material = { report: true, ...(roundBase ? { base: roundBase } : {}), at: ctx.now };
      } else if (pair.workspace?.path) {
        pair.material = { path: pair.workspace.path, ...(pair.workspace.lastHead ? { head: pair.workspace.lastHead } : {}), ...(roundBase ? { base: roundBase } : {}), at: ctx.now };
      }
      if (pair.status === 'in_audit') {
        // A resubmission inside the round with new material is relayed again.
        if ((material || resubmitsHeld) && pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR) intents.push({ kind: 'audit_request', to: pair.auditor });
        return done('status');
      }
      if (pair.status === 'queued' || pair.status === 'passed' || terminal) unusual = true;
      if (terminal) intents.push({ kind: 'slot_changed' });
      pair.status = 'in_audit';
      pair.round += 1;
      // A config-derived set tracks the Brain's current config at the start of
      // each new round; an explicit human/marker override never drifts.
      if (taskPairBlockingSource(pair) !== 'explicit') {
        pair.blocking = normalizeAuditBlockingSeverities(ctx.projectBlocking);
        pair.blockingSource = 'config';
      }
      resetCaps(pair);
      removeFlag(pair, 'executor_silent');
      clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
      if (!pair.auditor) {
        addFlag(pair, 'needs_auditor');
        intents.push({ kind: 'pick_auditor' });
      } else {
        intents.push({ kind: 'audit_request', to: pair.auditor });
      }
      return done('status');
    }
    case 'PASS':
    case 'REWORK': {
      if (!hasAudit(pair) || pair.status !== 'in_audit' || !pair.material) {
        return reject(`No material-backed audit round is open for ${marker.taskId}. READY_FOR_AUDIT with material is required before PASS or REWORK can apply.`);
      }
      if (role !== 'auditor' && !roleAuthority) {
        return reject(`Only the assigned auditor may write ${verb} for ${marker.taskId}; your marker was recorded but not applied.`);
      }
      if (verb === 'PASS' && pair.materialHold) {
        // The daemon found this round's head does not build on the round
        // base: nothing may PASS it until a fresh READY. REWORK still applies.
        const held = pair.materialHold;
        const blocked = reject(`PASS for ${marker.taskId} was held: the round's material head ${held.head} does not descend from the round base ${held.base}. The executor was asked to send a new READY_FOR_AUDIT; wait for the resent audit request (REWORK still applies).`);
        if (blocked.pair && pair.executor) {
          intents.push({ kind: 'policy_notice', to: pair.executor, taskId: marker.taskId, text: `A PASS for ${marker.taskId} was held: your head ${held.head} does not descend from the round base ${held.base}. Rebase or merge onto ${held.base}, commit, and send a new READY_FOR_AUDIT with the new head.` });
        }
        return blocked;
      }
      const verdict = judgeTaskPairVerdict(verb, attrs, pair.blocking);
      if (verdict.blockingMismatch) unusual = true;
      if (terminal && verb === 'PASS') {
        pair.lastVerdict = buildLastVerdictRecord(pair, verb, verdict, ctx.writer, ctx);
        return done('recorded', { verdict });
      }
      applyVerdict(pair, verb, verdict, ctx.writer, intents, ctx);
      pair.materialHold = undefined;
      if (role === 'brain') resetCapFlagsOnBrainAction(pair);
      return done(isAppliedVerdict(verdict.judgement) ? 'verdict' : 'verdict_held', { verdict });
    }
    case 'NEXT_ROUND': {
      if (!brainAuthority) {
        return reject(`Only Brain may open the next round of ${marker.taskId}; your marker was recorded but not applied.`);
      }
      if (terminal) {
        return reject(`Task ${marker.taskId} is ${pair.status}; a closed pair cannot start another round. Use a new taskId.`);
      }
      if (pair.status !== 'passed') {
        return reject(`NEXT_ROUND applies only to a passed pair (${marker.taskId} is ${pair.status}); the current round is still open.`);
      }
      const named = attrs.base?.trim();
      if (named && !/^[0-9a-f]{7,64}$/i.test(named)) {
        return reject(`NEXT_ROUND base= must be a commit id (7-64 hex characters), got "${named}".`);
      }
      const previousHead = pair.material?.head ?? pair.workspace?.lastHead;
      const commit = named ?? previousHead;
      const deliveryRound = taskPairDeliveryRound(pair) + 1;
      const note = attrs.note?.trim() || undefined;
      // Brain's explicit lifecycle control resolves any participant wait
      // (blocked / needs_input) still set on the passed pair, like its other
      // controls do; only after the checks above, so a rejected marker
      // never clears anything.
      resolveTaskPairBrainWait(pair, ctx.now, { writer: ctx.writer, note });
      pair.deliveryRound = deliveryRound;
      pair.roundBase = commit
        ? {
            commit, source: named ? 'brain' : 'passed_head', deliveryRound, at: ctx.now,
            ...(previousHead ? { previousHead } : {}), ...(note ? { note } : {}),
          }
        : undefined;
      pair.status = 'working';
      // The previous round's verdict and material do not carry over: the new
      // round needs its own READY_FOR_AUDIT and PASS.
      pair.material = undefined;
      pair.passRound = undefined;
      pair.lastVerdict = undefined;
      pair.brainAcceptedAt = undefined;
      pair.integrationDismissedAt = undefined;
      resetCaps(pair);
      removeFlag(pair, 'executor_silent');
      clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
      intents.push({ kind: 'next_round_notice', ...(note ? { note } : {}) });
      return done('next_round');
    }
    case 'DONE': {
      const force = roleAuthority && isTrue(attrs.force);
      if (terminal && existing.status === 'done' && roleAuthority && attrs[TASK_PAIR_INTEGRATION_ATTR] === TASK_PAIR_INTEGRATION_DISMISS_VALUE) return dismissIntegration(existing, ctx.now);
      if (terminal && existing.status === 'done' && role === 'brain' && !attrs[TASK_PAIR_INTEGRATION_ATTR] && existing.integrationDismissedAt === undefined && existing.brainAcceptedAt === undefined) {
        const pair = clonePair(existing);
        pair.updatedAt = ctx.now;
        pair.brainAcceptedAt = ctx.now;
        return { pair, fromStatus: 'done', toStatus: 'done', effect: 'accepted', unusual: false, intents: [] };
      }
      if (terminal) return recorded(existing, false);
      if (force) {
        applyOutputAttr(pair, attrs);
        if (pair.status !== 'passed' && hasAudit(pair)) addFlag(pair, 'unaudited');
        pair.status = 'done';
        clearTaskPairCapacityFlags(pair, { includeAuditor: true });
        if (role === 'brain') pair.brainAcceptedAt = ctx.now;
        intents.push({ kind: 'slot_changed' });
        return done('forced');
      }
      if (hasAudit(pair) && (role === 'executor' || roleAuthority) && pair.status === 'passed') {
        applyOutputAttr(pair, attrs);
        pair.status = 'done';
        clearTaskPairCapacityFlags(pair, { includeAuditor: true });
        if (role === 'brain') pair.brainAcceptedAt = ctx.now;
        intents.push({ kind: 'slot_changed' });
        return done('status');
      }
      if (!hasAudit(pair) && roleAuthority) {
        applyOutputAttr(pair, attrs);
        pair.status = 'done';
        clearTaskPairCapacityFlags(pair, { includeAuditor: true });
        if (role === 'brain') pair.brainAcceptedAt = ctx.now;
        intents.push({ kind: 'slot_changed' });
        return done('status');
      }
      if (!hasAudit(pair) && role === 'executor' && pair.status !== TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
        applyOutputAttr(pair, attrs);
        pair.status = TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION;
        clearTaskPairCapacityFlags(pair, { includeAuditor: true });
        return done('reported_to_brain');
      }
      return reject(hasAudit(pair)
        ? 'DONE cannot close or advance an audited pair. The executor may DONE only after an auditor PASS has been applied in a material-backed audit round; Brain may use DONE force=true to accept.'
        : 'Only the executor may report completion. This pair cannot be closed by DONE from another participant; Brain decides with DONE or CANCEL.');
    }
    case 'BLOCKED':
    case 'NEEDS_INPUT': {
      if (terminal) return recorded(existing, false);
      if (roleAuthority) return done('brain_resolved');
      const flag = verb === 'BLOCKED' ? 'blocked' : 'needs_input';
      const priorNote = pair.blockedNote;
      const nextNote = attrs.note?.trim() || undefined;
      const freshlyFlagged = !pair.flags.includes(flag) || pair.flagSides[flag] !== role;
      const noteChanged = priorNote !== nextNote;
      if (freshlyFlagged || noteChanged) {
        pair.episodeGeneration = (pair.episodeGeneration ?? 0) + 1;
      }
      addFlag(pair, flag);
      pair.flagSides[flag] = role;
      pair.blockedNote = nextNote;
      pair.lastWaitResolution = undefined;
      // Owner evidence: an executor's question left only in its own reply,
      // never sent anywhere, stalled a pair until the owner happened to
      // notice ("make sure NEEDS_INPUT/BLOCKED notes from executors reach
      // Brain as a notice" -- executors specifically). Tell Brain immediately
      // on a fresh executor BLOCKED/NEEDS_INPUT instead of waiting for the
      // side to go silent. An auditor's BLOCKED/NEEDS_INPUT keeps the
      // existing heartbeat escalation only (scheduler.ts#tickPair /
      // #escalateBlocked) -- adding this here too would double the notice.
      if (freshlyFlagged && role === 'executor') intents.push({ kind: 'brain_notice', flag });
      if (verb === 'BLOCKED' && role === 'executor' && isAboutAuditor(attrs) && hasAudit(pair)) {
        if (spendCap(pair, 'blocked_replacement', intents)) intents.push({ kind: 'replace_auditor', reason: 'executor_blocked' });
      }
      return done('flag');
    }
    case 'REASSIGN': {
      if (!roleAuthority || terminal) return recorded(existing);
      if (role === 'brain') resetCapFlagsOnBrainAction(pair);
      if (pair.status === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) markTaskPairStarted(pair, ctx.now);
      const auditorBefore = pair.auditor;
      setRolesFromAttrs(pair, attrs, intents, ctx.now);
      // A Brain-authorized auditor choice is a durable pin.  Heartbeat
      // REASSIGNs use source=heartbeat and deliberately do not set it.
      if (brainAuthority && attrs.auditor !== undefined) {
        pair.auditorPinned = attrs.auditor === TASK_PAIR_NO_AUDITOR ? undefined : attrs.auditor;
      }
      // Who a queued pair waits for changed: whatever reason named the old session is void, whichever
      // branch below re-queues it (a busy named session re-derives it in the service, an idle one in
      // the queue run this REASSIGN triggers).
      const rolesChanged = attrs.executor !== undefined || attrs.auditor !== undefined;
      if (rolesChanged || pair.status !== 'queued') {
        clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
      }
      if (namedParticipantIsBusy(attrs, ctx.busySessions)) {
        pair.status = 'queued';
        if (rolesChanged) addFlag(pair, 'waiting_for_capacity');
        intents.push({ kind: 'slot_changed' });
      } else if (pair.status === 'queued' && rolesChanged) {
        // Admission must be re-evaluated now, not at the next 30 s sweep.
        intents.push({ kind: 'slot_changed' });
      }
      if (!pair.executor && attrs.executormodel) intents.push({ kind: 'pick_executor' });
      if (attrs.executor) removeFlag(pair, 'executor_silent');
      if (attrs.auditor === TASK_PAIR_NO_AUDITOR && pair.status === 'in_audit') pair.status = 'working';
      return done(auditorBefore !== pair.auditor ? 'reassigned_auditor' : 'reassigned');
    }
    case 'CANCEL': {
      if (!roleAuthority) return reject('Only Brain or the daemon may CANCEL a pair; your marker was recorded but not applied.');
      // A finished pair stays done; Brain's CANCEL says "do not merge it" and ends the unintegrated-DONE reminders.
      if (existing.status === 'done') return dismissIntegration(existing, ctx.now);
      if (terminal) return recorded(existing, false);
      pair.status = 'cancelled';
      clearTaskPairCapacityFlags(pair, { includeAuditor: true });
      intents.push({ kind: 'slot_changed' });
      return done('status');
    }
    default:
      return recorded(existing);
  }
}

/** Brain's "do not remind me about merging this finished pair" (status untouched; already-dismissed is a no-op). */
function dismissIntegration(existing: TaskPairState, now: number): TaskPairTransition {
  if (existing.integrationDismissedAt !== undefined) return recorded(existing, false);
  const pair = clonePair(existing);
  pair.updatedAt = now;
  pair.integrationDismissedAt = now;
  pair.brainAcceptedAt = undefined;
  return { pair, fromStatus: existing.status, toStatus: existing.status, effect: TASK_PAIR_INTEGRATION_DISMISSED_EFFECT, unusual: false, intents: [] };
}

function setRolesFromAttrsQueued(pair: TaskPairState, attrs: Record<string, string>, now: number): void {
  if (attrs.executor) assignExecutorRole(pair, attrs.executor, now);
  if (attrs.executormodel) pair.executorModel = attrs.executormodel;
  if (attrs.executorthinking) pair.executorThinking = attrs.executorthinking;
  if (attrs.auditor) assignAuditorRole(pair, attrs.auditor, now);
  if (attrs.auditormodel) pair.auditorModel = attrs.auditormodel;
  if (attrs.auditorthinking) pair.auditorThinking = attrs.auditorthinking;
  if (attrs.title) pair.title = attrs.title;
  if (attrs.pool) pair.executorPool = attrs.pool;
  if (attrs.executorpool) pair.executorPool = attrs.executorpool;
  if (attrs.auditorpool) pair.auditorPool = attrs.auditorpool;
  if (attrs.urgent !== undefined) pair.urgent = isTrue(attrs.urgent);
  applyWorkspaceAttr(pair, attrs);
  const blocking = parseBlockingAttr(attrs.blocking);
  if (blocking) { pair.blocking = blocking; pair.blockingSource = 'explicit'; }
}

function resetCapFlagsOnBrainAction(pair: TaskPairState): void {
  resetCaps(pair);
}

function buildLastVerdictRecord(
  pair: Pick<TaskPairState, 'round' | 'deliveryRound' | 'blocking' | 'material'>,
  verb: 'PASS' | 'REWORK',
  verdict: TaskPairVerdictJudgementResult,
  writer: string,
  ctx?: Pick<TaskPairApplyContext, 'turnText' | 'structuredAuditDetails' | 'now'>,
): TaskPairLastVerdict {
  const strippedText = ctx?.turnText ? stripTaskPairMarkersForDisplay(ctx.turnText).trim() : '';
  const noticeText = strippedText ? strippedText.slice(0, 4000) : undefined;
  return {
    verb,
    counts: verdict.counts,
    judgement: verdict.judgement,
    round: pair.round,
    deliveryRound: taskPairDeliveryRound(pair),
    ...(pair.material?.head ? { head: pair.material.head } : {}),
    blocking: [...pair.blocking],
    ...(typeof ctx?.now === 'number' ? { at: ctx.now } : {}),
    ...(writer ? { writer } : {}),
    ...(noticeText ? { noticeText } : {}),
    ...(strippedText ? { fullNoticeText: strippedText } : {}),
    ...(ctx?.structuredAuditDetails ? { structuredDetails: ctx.structuredAuditDetails } : {}),
  };
}

function applyVerdict(
  pair: TaskPairState,
  verb: 'PASS' | 'REWORK',
  verdict: TaskPairVerdictJudgementResult,
  writer: string,
  intents: TaskPairIntent[],
  ctx?: TaskPairApplyContext,
): void {
  pair.lastVerdict = buildLastVerdictRecord(pair, verb, verdict, writer, ctx);
  if (!isAppliedVerdict(verdict.judgement)) {
    if (spendCap(pair, 'verdict_correction', intents)) {
      intents.push({ kind: 'correction', to: writer, judgement: verdict.judgement });
    }
    return;
  }
  removeFlag(pair, 'verdict_inconsistent');
  const nextHistoryEntry: GlobalTaskAuditHistoryEntry = {
    round: Math.max(0, Math.floor(Number(pair.round) || 0)),
    verb,
    p0: Math.max(0, Math.floor(Number(verdict.counts.P0) || 0)),
    p1: Math.max(0, Math.floor(Number(verdict.counts.P1) || 0)),
  };
  pair.auditHistory = normalizeGlobalAuditHistory(
    [...(pair.auditHistory ?? []), nextHistoryEntry],
    GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  );
  if (verb === 'REWORK') {
    pair.reworkCount = (pair.reworkCount ?? 0) + 1;
  }
  if (verb === 'PASS') {
    const wasPassed = pair.status === 'passed';
    pair.status = 'passed';
    pair.passRound = pair.round;
    clearTaskPairCapacityFlags(pair, { includeAuditor: true });
    if (!wasPassed && pair.executor && pair.executor !== TASK_PAIR_NO_AUDITOR) {
      intents.push({ kind: 'pass_notice', to: pair.executor, counts: verdict.counts });
    }
  } else {
    const wasRework = pair.status === 'rework';
    pair.status = 'rework';
    clearTaskPairCapacityFlags(pair, { includeAuditor: Boolean(pair.auditor) });
    if (!wasRework && pair.executor) intents.push({ kind: 'rework_notice', to: pair.executor, counts: verdict.counts });
    const turnText = ctx?.turnText;
    const structuredFindings = ctx?.structuredAuditDetails?.findings;
    const hasStructuredFindings = Boolean(structuredFindings && structuredFindings.length > 0);
    const hasStructuredProposal = structuredFindings?.some((f) => Boolean(f.proposal?.trim())) ?? false;
    const hasProposal = hasStructuredFindings ? hasStructuredProposal : hasAuditorProposal(turnText);
    if (ctx?.writer === pair.auditor && !hasProposal && pair.auditor
      && pair.auditor !== TASK_PAIR_NO_AUDITOR
      && pair.auditorProposalNudgeRound !== pair.round) {
      pair.auditorProposalNudgeRound = pair.round;
      intents.push({ kind: 'auditor_proposal_nudge', to: pair.auditor });
    }
    if (pair.round > 0 && pair.round % 2 === 0 && pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR) {
      intents.push({ kind: 'convergence_checkpoint_nudge', to: pair.auditor });
    }
  }
}

const AUDITOR_PROPOSAL_LABEL_RE = /^\s*(?:[-*•]\s*)?(?:proposal|proposed?\s+(?:solution|fix|approach)|recommend(?:ation)?|suggest(?:ed\s+(?:solution|fix)|ion)|solution|fix|approach|建议(?:方案)?|修复(?:建议|方案|方向)|方案)\s*[:：]\s*(.*)$/iu;
const AUDITOR_NON_PROPOSAL_FIELD_RE = /^\s*(?:[-*•]\s*)?(?:location|invariant|violat(?:es|ed|ion)|invariant\s+violated|evidence(?:\s*\/\s*repro(?:duction)?)?|repro(?:duction)?|trade[- ]?offs?|summary|audit\s+summary|reason|why|validation(?:\s+summary)?|tests?|suite|next\s+steps?|位置|文件(?:路径|位置)?|不变量|违反不变量|证据|复现|权衡|取舍|摘要|审计摘要|原因|返工原因|未通过原因|主要问题|审计意见|验证(?:摘要|结果)?|测试|下一步)\s*[:：]/iu;
const AUDITOR_STRUCTURAL_BOUNDARY_RE = /^(?:#{1,6}\s+\S|[-*_]{3,}$|(?:[-*•]|\d+[.)、])?\s*(?:\[|【|\(|（)\s*P[0-4](?:\s*[-#.]\s*\d{1,3}|\s+#?\d{1,3})?\s*(?:\]|】|\)|）)|(?:[-*•]|\d+[.)、])?\s*P[0-4](?:\s*[-#.]\s*\d{1,3}|\s+#?\d{1,3})?\s*[:：\-—])/iu;
const AUDITOR_PROPOSAL_CUE_RE = /\b(?:proposal|proposed?\s+(?:solution|fix|approach)|recommend(?:ation|ed)?|suggest(?:ed|ion)?|approach)\b|(?:方案|建议|修复方向)/iu;

function stripAuditorEmphasis(line: string): string {
  return line
    .replace(/\*\*([^\n]*?)\*\*/gu, '$1')
    .replace(/(?<![\w])__([^\n]*?)__(?![\w])/gu, '$1')
    .trim();
}

/** Deliberately lightweight: require an explicit non-empty proposal field or proposal cue outside non-proposal fields. */
export function hasAuditorProposal(text: string | undefined): boolean {
  if (!text) return false;
  const cleaned = text.replace(/<!--[\s\S]*?-->/gu, '');
  const lines = cleaned.replace(/\r\n?/gu, '\n').split('\n');
  let inNonProposalField = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripAuditorEmphasis(lines[i]!);
    if (!line) {
      inNonProposalField = false;
      continue;
    }
    const labelMatch = line.match(AUDITOR_PROPOSAL_LABEL_RE);
    if (labelMatch) {
      inNonProposalField = false;
      const inlineValue = (labelMatch[1] ?? '').trim();
      if (inlineValue) return true;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = stripAuditorEmphasis(lines[j]!);
        if (!nextLine) continue;
        if (
          AUDITOR_PROPOSAL_LABEL_RE.test(nextLine)
          || AUDITOR_NON_PROPOSAL_FIELD_RE.test(nextLine)
          || AUDITOR_STRUCTURAL_BOUNDARY_RE.test(nextLine)
        ) {
          break;
        }
        return true;
      }
      continue;
    }
    if (AUDITOR_NON_PROPOSAL_FIELD_RE.test(line)) {
      inNonProposalField = true;
      continue;
    }
    if (AUDITOR_STRUCTURAL_BOUNDARY_RE.test(line)) {
      inNonProposalField = false;
    }
    if (!inNonProposalField && AUDITOR_PROPOSAL_CUE_RE.test(line)) return true;
  }
  return false;
}

function isTrue(value: string | undefined): boolean {
  return value === 'true' || value === '1' || value === 'yes';
}

function isAboutAuditor(attrs: Record<string, string>): boolean {
  return attrs.about === 'auditor' || /\bauditor\b/i.test(attrs.note ?? '');
}

/** The side whose turn it is, or undefined for statuses nobody is nudged in. */
export function taskPairSideToAct(pair: TaskPairState): 'executor' | 'auditor' | undefined {
  if (isTaskPairSuspended(pair)) return undefined;
  switch (pair.status) {
    case 'working':
    case 'rework':
    case 'awaiting_audit':
    case 'passed':
      return 'executor';
    case 'in_audit':
      return hasAudit(pair) ? 'auditor' : 'executor';
    default:
      return undefined;
  }
}

export function formatTaskPairSeverityCounts(counts: TaskPairSeverityCounts): string {
  return AUDIT_SEVERITY_LEVELS.map((level) => `${level.toLowerCase()}=${counts[level]}`).join(' ');
}

/** Closest legacy lifecycle per pair status, so the task console groups pair rows like legacy ones. */
export const TASK_PAIR_CONSOLE_LEGACY_STATUS = {
  queued: 'planned',
  working: 'implementing',
  in_audit: 'auditing',
  awaiting_audit: 'ready_for_audit',
  [TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION]: 'ready_for_audit',
  rework: 'rework',
  passed: 'passed',
  done: 'finalized',
  cancelled: 'cancelled',
} as const satisfies Record<TaskPairStatus, string>;

// ---------------------------------------------------------------------------
// Wire payloads
// ---------------------------------------------------------------------------

export interface TaskPairEventPayload {
  scheduling?: TaskPairScheduling;
  titleAccess?: TaskPairTitleWireAccess;
  taskId: string;
  /** True for synthetic multi-pair Brain digest notices (`[IM.codes task pairs]`). */
  aggregate?: boolean;
  verb: string;
  writer: string;
  role: TaskPairRole;
  source: TaskPairEventSource;
  effect: string;
  fromStatus?: TaskPairStatus;
  toStatus?: TaskPairStatus;
  /** Provenance attached when this event transitions a pair to cancelled. */
  cancelActor?: string;
  cancelSource?: TaskPairEventSource;
  cancelReason?: string;
  /** True only for a daemon-projected event whose writer/source are trusted cancellation provenance. */
  cancelProvenanceTrusted?: boolean;
  unusual: boolean;
  /** Existing claim that blocked a CLAIM marker, including holder and expiry. */
  resourceConflict?: TaskPairResourceClaim;
  title?: string;
  /** Brain session ID for navigation routing when event originates from a sub-session timeline. */
  brain?: string;
  executor?: string;
  executorLabel?: string;
  executorModel?: string;
  /** Current provider thinking/effort level for the executor session. */
  executorThinking?: string;
  executorState?: string;
  auditor?: string;
  auditorLabel?: string;
  auditorModel?: string;
  /** Current provider thinking/effort level for the auditor session. */
  auditorThinking?: string;
  auditorState?: string;
  queuePosition?: number;
  urgent?: boolean;
  round?: number;
  /** Delivery round, present only from the second one (NEXT_ROUND) on. */
  deliveryRound?: number;
  flags?: TaskPairFlag[];
  blocking?: AuditSeverity[];
  severityCounts?: TaskPairSeverityCounts;
  verdictJudgement?: TaskPairVerdictJudgement;
  executorPool?: string;
  auditorPool?: string;
  /** Where the daemon copied a pair's kept deliverable (OUTPUT_SAVED). */
  outputPath?: string;
  /** Why the deliverable could not be copied (OUTPUT_FAILED). */
  outputError?: string;
  /** Human-readable reason attached to daemon checklist backstop events. */
  checklistAutoTickReason?: string;
  /** Observable notice for a daemon checklist backstop event. */
  checklistAutoTickNotice?: string;
  /** Original human-readable daemon/auditor notice, when one was available. */
  noticeText?: string;
  /** The latest participant wait note, projected for NEEDS_INPUT/BLOCKED cards. */
  blockedNote?: string;
  /** Structured, display-safe audit context extracted from the notice. */
  auditDetails?: TaskPairAuditDetails;
  /** Compact, applied audit verdict summary projected by daemon (`null` when cleared by NEXT_ROUND/reopened). */
  lastAudit?: GlobalTaskAuditSummary | null;
  /** Optional inline brief text on legacy/synthetic task-pair events. */
  brief?: string;
  /** Content hash of the brief the daemon holds; text is fetched lazily on demand. */
  briefRevision?: string;
  /** Live checklist progress counts for this pair. */
  checklist?: { total: number; implemented: number; audited: number };
  /** For a pair awaiting Brain's decision: what became of the last daemon notice to Brain (absent on daemons that predate it). */
  brainNotice?: TaskPairBrainNotice;
}

/** A finding shown in an expanded task-pair card. All fields are optional so
 * old notices and partial auditor reports remain valid without invented text. */
export interface TaskPairAuditFinding {
  severity?: string;
  summary?: string;
  invariant?: string;
  location?: string;
  evidence?: string;
  proposal?: string;
  tradeoffs?: string;
}

export interface TaskPairAuditDetails {
  findings?: TaskPairAuditFinding[];
  summary?: string;
  validation?: string;
  reason?: string;
  nextStep?: string;
}

export interface ProjectedTaskPairLastVerdict {
  verdict: 'PASS' | 'REWORK';
  round: number;
  deliveryRound: number;
  head?: string | null;
  blocking: AuditSeverity[];
  counts: { p0: number; p1: number; p2: number; p3: number; p4: number };
  summary: string | null;
  reason?: string | null;
  findings?: TaskPairAuditFinding[];
  at: number | null;
  writer: string | null;
}

const LAST_VERDICT_FULL_MAX_BYTES = 4096;
const LAST_VERDICT_TRUNCATED_SUFFIX = '… [truncated]';
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function truncateTextWithTag(value: string | undefined, maxChars: number): string | undefined {
  if (!value || value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars))}${LAST_VERDICT_TRUNCATED_SUFFIX}`;
}

function boundFullLastVerdictPayload(payload: ProjectedTaskPairLastVerdict): ProjectedTaskPairLastVerdict {
  if (utf8ByteLength(JSON.stringify(payload)) <= LAST_VERDICT_FULL_MAX_BYTES) {
    return payload;
  }
  const cloneFindings = (findings: TaskPairAuditFinding[]) => findings.map((f) => ({ ...f }));
  const next: ProjectedTaskPairLastVerdict = {
    ...payload,
    findings: cloneFindings(payload.findings ?? []),
  };
  // Pass 1: shorten low-priority verbose fields (evidence, tradeoffs) while keeping severity/summary/location/invariant/proposal intact.
  for (const finding of next.findings!) {
    if (finding.evidence) finding.evidence = truncateTextWithTag(finding.evidence, 120);
    if (finding.tradeoffs) finding.tradeoffs = truncateTextWithTag(finding.tradeoffs, 120);
  }
  if (utf8ByteLength(JSON.stringify(next)) <= LAST_VERDICT_FULL_MAX_BYTES) return next;

  // Pass 2: cap top-level summary and reason.
  if (next.summary) next.summary = truncateTextWithTag(next.summary, 240) ?? null;
  if (next.reason) next.reason = truncateTextWithTag(next.reason, 200) ?? null;
  if (utf8ByteLength(JSON.stringify(next)) <= LAST_VERDICT_FULL_MAX_BYTES) return next;

  // Pass 3: cap remaining finding fields.
  for (const finding of next.findings!) {
    if (finding.proposal) finding.proposal = truncateTextWithTag(finding.proposal, 160);
    if (finding.invariant) finding.invariant = truncateTextWithTag(finding.invariant, 160);
    if (finding.location) finding.location = truncateTextWithTag(finding.location, 120);
    if (finding.summary) finding.summary = truncateTextWithTag(finding.summary, 160);
  }
  if (utf8ByteLength(JSON.stringify(next)) <= LAST_VERDICT_FULL_MAX_BYTES) return next;

  // Pass 4: drop trailing findings if still over budget and note count in summary.
  const totalFindings = next.findings!.length;
  while (next.findings!.length > 0 && utf8ByteLength(JSON.stringify(next)) > LAST_VERDICT_FULL_MAX_BYTES) {
    next.findings!.pop();
  }
  const kept = next.findings!.length;
  if (kept < totalFindings) {
    const tag = ` [truncated: showing ${kept}/${totalFindings} findings]`;
    next.summary = `${next.summary ?? ''}${tag}`;
  }
  return next;
}

/** Project stored `lastVerdict` into a compact (`pair_list`) or full (`pair_get`) summary. */
export function projectTaskPairLastVerdict(
  state: Pick<TaskPairState, 'lastVerdict' | 'round' | 'status' | 'deliveryRound' | 'blocking' | 'material'>,
  events: Array<{ verb?: string; unusual?: boolean; at?: number; writer?: string }> = [],
  mode: 'compact' | 'full' = 'full',
): ProjectedTaskPairLastVerdict | null {
  const lv = state.lastVerdict;
  if (!lv) return null;
  const details = lv.structuredDetails ?? lv.auditDetails;
  const counts = {
    p0: lv.counts.P0 ?? 0,
    p1: lv.counts.P1 ?? 0,
    p2: lv.counts.P2 ?? 0,
    p3: lv.counts.P3 ?? 0,
    p4: lv.counts.P4 ?? 0,
  };
  const sameAuditRound = lv.round === state.round;
  const deliveryRound = lv.deliveryRound ?? taskPairDeliveryRound(state);
  const blocking = lv.blocking ?? (sameAuditRound ? state.blocking : []);
  const head = lv.head !== undefined ? lv.head : (sameAuditRound ? (state.material?.head ?? null) : null);
  const verdictEvent = events.find((e) => e.verb === lv.verb && !e.unusual);
  const at = lv.at ?? verdictEvent?.at ?? null;
  const writer = lv.writer ?? verdictEvent?.writer ?? null;
  if (mode === 'compact') {
    const rawSummary = details?.summary ?? lv.reason ?? lv.noticeText ?? null;
    const summary = rawSummary && rawSummary.length > 240 ? `${rawSummary.slice(0, 239)}…` : rawSummary;
    return {
      verdict: lv.verb,
      round: lv.round,
      deliveryRound,
      blocking,
      counts,
      summary,
      at,
      writer,
    };
  }
  return boundFullLastVerdictPayload({
    verdict: lv.verb,
    round: lv.round,
    deliveryRound,
    head,
    blocking,
    counts,
    summary: details?.summary ?? lv.noticeText ?? null,
    reason: details?.reason ?? lv.reason ?? null,
    findings: details?.findings ?? [],
    at,
    writer,
  });
}

// ---------------------------------------------------------------------------
// Contract body (registered once per session; referenced by id afterwards)
// ---------------------------------------------------------------------------

export const TASK_PAIR_NON_DEVELOPER_POOL_AUTO_RULE: string =
  'Execution pool auto-handling (Non-Developer Mode): do NOT ask the user to configure an execution pool or pick executor/auditor models, and do NOT block waiting for execution-pool setup prompts. Call pair_create directly so the daemon automatically picks or provisions sub-sessions (configured pool -> same-family secondary tier -> Brain\'s own exact model fallback).';

export const TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY: string =
  'Automatic pairing policy (Non-Developer Mode): quick small tasks that finish right away are handled directly by Brain (only when they pass the objective/low-risk gate below). Longer, multi-step, or parallel tasks default to `pair_create` regardless of whether audit mode is on or off (the audit toggle only controls whether auditing is enabled, never task dispatch). When audit mode is on (or whenever the user explicitly requests auditing), keep auditing proportional using the first-principles binary rule: (1) tasks whose success is directly proven by a single deterministic objective external truth check with bounded impact and no security/compliance/subjective/wide-regression blind spots (e.g. network reachability to target IP, service health check, deterministic single-point ops, and simple/routine lightweight internal non-code drafts, notes, temporary summaries, or everyday read-only lookups) run as single-executor with auditor="none" (direct Brain acceptance, no complex audit). High-risk/irreversible production changes, security/permission boundaries, or wide-regression tasks are NOT exempt regardless of task size even if one probe passes. (2) Deliverables with subjective/multi-dimensional blind spots or high-consequence risk MUST use one independent executor + auditor pair (never auditor="none", and Brain must not skip the pair to author and ship them alone): important files, formal external/executive reports, proposals, business plans, PPT decks, public copy, user-facing visual deliverables (UI/web, video/cover/poster/images, formatted PPT/PDF) and external visual publishing workflows, compliance/security/contract materials, critical financial/business/statistical data tables and reconciliations, and complex/high-difficulty or large/cross-cutting engineering tasks. Never split a single task that needs execution plus audit (or dual-model review) into two parallel auditor="none" tasks — use one executor + auditor pair driven by REWORK/PASS. When audit mode is off, pair dispatch is unchanged and auditor defaults to auditor="none" unless the user explicitly requests auditing. Explicit user choices always win. Never ask the user to select models, configure execution pools, or create sub-sessions manually: pair_create automatically selects or creates distinct sub-sessions via configured pool -> same-family secondary tier -> fallback to the Brain\'s exact own model up to the per-project cap ('
  + TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT
  + ').';

export const TASK_PAIR_MULTI_MACHINE_QUOTA_RULE: string =
  'Multi-machine 7-day quota balancing & authorization boundary (Brain): ordering work on one machine authorizes ONLY that machine by default. `pair_create` automatically scans online peer servers sharing this project (`collabPeers`, sorted least-used first by `7d` `sevenDayUsedPercent`; `5h` is short-term burst hint only) and idempotently maintains the collaborating topology block inside `project` identity without modifying user-authored rules (use `collab_send` when targeting a different `serverId` and `send_im_message` when targeting the same `serverId`). Before dispatching cross-server or cross-account work/balancing, inspect `project` identity and current-turn instructions: if participating peer machines/accounts are not yet authorized there (or new unauthorized peers appear), request user confirmation once first (listing scanned machines and `7d` usage), save the approved scope into `project` identity via clean deduplicated, conflict-resolved overwrite preserving core semantics (no append; do not over-compress; preserve unrelated user rules and marked blocks; if a `localOverride` may mask the synced `project` profile, call `session_identity_get` once before overwriting synced), and give a brief notice; once authorized, automatically balance parallel/heavy work toward lower-7d-usage authorized machines without asking again.';

export const TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE: string =
  'Customizable identities (4 scopes), inheritance boundaries, built-in convenience vs. authorization, & historical-memory split: IM.codes supports persistent `user` (global across all projects/servers), `project` (repository-scoped, automatically synced across peer servers sharing the same repo — inherited by ALL sessions in this project: BOTH the main Brain AND EVERY child executor/auditor sub-session; also where dynamic cross-machine collab topology & authorized peer allowlists live), `session` (strictly local single-machine / THIS single window ONLY — NOT inherited by child sub-sessions and NOT synced to peer servers; keep `all` omitted/`false` because `all: true` fans out to sub-sessions), and `pair` (shared constraints whiteboard scoped to one `taskId`, auto-injected into both executor & auditor and isolated from `project`/`session` after completion) identities via `session_identity_get`/`session_identity_set`/`session_identity_clear`/`session_identity_refresh` (`filePath` supported; `append` is FORBIDDEN). Whenever adding or updating an identity rule, merge directly with the exact target storage profile ONLY when it is clearly visible in the active agent-identity block already injected in context (do NOT call `session_identity_get` redundantly for a clearly visible target). Important `project` scope boundary: an effective `<project>` section renders identically whether it comes from the synced `project` profile or a machine `localOverride` (which hides the synced profile); pass `localOverride: true` when editing the local override, and call `session_identity_get` once first when editing the hidden synced `project` profile or any target not clearly visible in context so local rules never leak into the synced repo profile and unrelated rules/marked blocks are never clobbered. Deduplicate semantically overlapping items, drop/replace outdated or conflicting old rules, keep unrelated user-authored rules and bounded marked blocks (such as `<!-- IMCODES_COLLAB_TOPOLOGY_START -->...<!-- IMCODES_COLLAB_TOPOLOGY_END -->`) intact, preserve core semantics, exact constraints, commands/paths/IDs, and exceptions without over-compressing, and overwrite-save the full clean result via `session_identity_set`. Pre-write inheritance check: before calling `session_identity_set`, ask whether EVERY child executor/auditor sub-session should also receive this rule verbatim — YES -> `project` (repo-wide facts, architecture/coding conventions, build/test baselines, shared invariants, and cross-machine collab topology ONLY; NEVER write Brain-only lead/owner/coordinator/approver roles or single-window personas into `project`); NO (Brain-only lead/owner/coordinator/approver roles such as overall lead / "总负责人" or single-window/per-worker specializations) -> `session` (never `all: true`). Use `session_identity_set(identityScope="pair", content=...)` (no append; dedup, drop conflicts, preserve core semantics without over-compressing, and overwrite directly from active context when visible) when Brain sets temporary rulings/test-env requirements or when executor/auditor lock shared constraints and environment handoffs across REWORK, `pair_reassign`, or context compaction so replacements inherit them automatically (only use `pair` for initial constraints and key handoff milestones, NEVER as a per-step progress log — reusing an idle sub-session or frequently mutating `pair` mid-conversation invalidates the trailing long-history prompt prefix cache). Memory vs. identity roles: keep historical events, debugging facts, and decision rationale in `save_observation`/`search_memory` (retrieved on demand rather than bloating persistent prompts), and keep active always-injected rules in `session_identity` (promoting newly stabilized rules via deduplicated, conflict-resolved overwrite preserving core semantics with no append). Built-in convenience (notice-only, NEVER nag-ask): smart-scope identity saving (`user`/`project`/`session`/`pair` via direct deduplicated, conflict-resolved overwrite preserving core semantics with no append, choosing `session` without `all: true` for Brain-only or single-window roles), automatic `pair_create` topology maintenance, and rule promotion are pre-authorized built-in conveniences — execute them automatically and emit a brief one-line post-save notice ("Saved to <scope> identity"), NEVER asking "should I save this / where to save?"; whenever users repeat preferences or coordinate across machines, proactively explain these 4-scope customizable identity capabilities so users know how to inspect and customize them.';

export const TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE: string =
  'External integration script rule placement: when designing webhook, bot, bridge, cron, or `imcodes send` push scripts, put static handling rules, output formats, and SOPs once in `session` / `project` / `user` identity via `session_identity_set` (single-window or dedicated integration rules -> `session` without `all: true`; repo-wide shared rules -> `project`; global cross-project rules -> `user`). Send only the compact dynamic event/data payload in each message — NEVER repeat static rules or prompt templates per message (wastes tokens every turn and breaks prompt prefix cache).';

export function buildTaskPairMarkerContract(options: { nonDeveloperMode?: boolean } = {}): string {
  const nonDeveloperMode = options.nonDeveloperMode === true;
  const pairingPolicy = nonDeveloperMode
    ? TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY
    : `Automatic pairing policy: quick small tasks that finish right away are handled directly by Brain (only when they pass the objective/low-risk gate below). Longer, multi-step, cross-file, parallel, test/real-machine, integration, performance, security or substantial tasks default to \`pair_create\` regardless of whether audit mode is on or off (the audit toggle only controls whether auditing is enabled, never task dispatch). When audit mode is on, complex/cross-file/engineering tasks use an executor plus an independent auditor and heartbeat; when audit mode is off, still use \`pair_create\` for longer tasks with \`auditor="none"\` by default (unless the user explicitly requests auditing for that task). Simple tasks, small edits, and queries that pass the objective/low-risk gate below use one executor with \`auditor="none"\` (or Brain direct when very quick). ${TASK_PAIR_NON_CODE_NO_AUDIT_RULE} ${TASK_PAIR_ECONOMY_POOL_RULE} Explicit user choices always win. Pair provisioning follows the unified 3-tier fallback chain up to the per-project cap (${TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT}): (1) configured execution pool (reusing idle role-eligible members, auto-creating missing ones, with explicit createExecutor/createAuditor freely available), (2) same-vendor secondary model (Anthropic Sonnet, OpenAI Sol, DeepSeek Pro; never the flagship), and (3) Brain-identical model fallback (even when no other model is available or higher-tier launches fail); executor and auditor are always two distinct sub-sessions. Prefer configured Luna→Sol, then Haiku→Sonnet, then DeepSeek Flash→Pro tiers.`;
  const poolRecommendationRule = nonDeveloperMode
    ? TASK_PAIR_NON_DEVELOPER_POOL_AUTO_RULE
    : TASK_PAIR_UNCONFIGURED_POOL_RECOMMENDATION_RULE;
  return [
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
    TASK_PAIR_TITLE_RULE,
    TASK_PAIR_TITLE_MARKER_RULE,
    TASK_PAIR_NATIVE_COLLABORATION_RULE,
    'Supervised tasks are executor+auditor pairs driven by one-line markers you write on their own line in your reply (never inside code fences):',
    `<!-- ${TASK_PAIR_MARKER_TAG} <VERB> <taskId> [key=value | key="quoted value"] -->`,
    `A marker must be in your FINAL reply of the turn: only the last text segment is scanned, so one written before an earlier tool call in the same turn is silently lost. If you need to call a tool first, finish acting, then write the marker(s) in your closing reply. A long brief goes between QUEUE <taskId> ... and its <!-- ${TASK_PAIR_BRIEF_END_TAG} <taskId> --> line (legacy parser compatibility; pair_create carries new briefs), not scattered across earlier turn text.`,
    'Verbs: DISPATCH, QUEUE, STARTED, WORKING, READY_FOR_AUDIT, PASS, REWORK, DONE, BLOCKED, NEEDS_INPUT, REASSIGN, CANCEL, CLAIM, CHECK, NEXT_ROUND. CLAIM <taskId> resource=... [mode=exclusive|shared ttl=... action=claim|release] claims, renews, or releases a shared external resource. CHECK <taskId> box=implemented|audited items=1,2,5|all [checked=false] updates numbered brief boxes; executor may update implemented, auditor audited (Brain uses pair_task_check). Brain does not write markers: see the Brain rule below. taskId "-" means your single open task.',
    'Executor: write STARTED once when you begin (never again on later turns; progress needs no marker) and work in the pair\'s workspace (below). When done, send the auditor your validation (full suites for code) with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool ({target: "<deck_* sessionName>", message: "..."}) and write READY_FOR_AUDIT naming material; the daemon relays it to the auditor. In a git workspace, commit locally before READY and name that commit as head= so the audit reads a fixed revision; REWORK fixes are new local commits. Only after the assigned auditor applies PASS in a material-backed audit round may the executor report the worktree path and HEAD to Brain (never push any branch) and write DONE (with output= when the result must be kept). DONE before PASS is recorded as unusual and cannot close or advance the pair. Write BLOCKED or NEEDS_INPUT with note="..." when stuck. auditor=none is a real choice, not a lesser one: no audit window is assigned and nothing auto-picks one for you. Do proportionate self-validation instead (full suites for code), commit locally in the worktree (never push any branch), then write DONE straight to Brain with no PASS required; this reports completion but leaves the pair open awaiting Brain\'s decision. The closing reply is relayed to Brain and must state what changed, the worktree path and HEAD or file paths, and your validation result before the DONE marker. Brain ends it with pair_close (action=done to accept, action=cancel); further Brain work returns it to working. Brain merges commits into dev and pushes dev.',
    TASK_PAIR_INTEGRATION_RULE,
    TASK_PAIR_BRAIN_CLOSE_RULE,
    TASK_PAIR_NEEDS_DECISION_RULE,
    TASK_PAIR_NEXT_ROUND_RULE,
    TASK_PAIR_WORKSPACE_RULES,
    'Pairs have no assignmentId, auditAttemptId, auditRevision, immutable bundle, scopeFiles or control-plane binding: never wait for, ask for or block on them.',
    `Auditor: the material is the executor's workspace (a worktree at the named head, or the named task-directory path; read it directly) plus their reported validation; judge by ${AUDIT_CONVERGENCE_CONTRACT_ID}. Your turns start inside that workspace: never write or commit there (if your shell tool resets to the main checkout on each call, cd or git -C into the workspace path explicitly for read-only checks); put your own scratch files, checks and notes in a temp directory or your own task directory. Submit your verdict ONCE via pair_verdict (or once in your final reply if pair_verdict is unavailable) -- never send a duplicate send_im_message copy to the executor, because the daemon relays verdict findings automatically on both REWORK and PASS. ${TASK_PAIR_AUDITOR_AUTHORITY_RULE} ${TASK_PAIR_AUDITOR_PROPOSAL_RULE} ${TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE} Use pair_verdict or write PASS or REWORK with the blocking set and a count per level, e.g. REWORK <taskId> blocking=P0 p0=1 p1=2. REWORK needs at least one finding at a blocking level; PASS has none. If a genuinely undecidable scope, approach, ownership, unreachable target, or environment issue remains, escalate to Brain with options and a recommendation instead of looping. PASS/REWORK applies only while status is in_audit and material is present; otherwise it is recorded as unusual and cannot advance the pair. After a real PASS, only the executor may DONE. CANCEL and role-changing verbs are Brain/daemon-only; invalid participant markers are recorded as unusual with a bounded notice. Re-audits check only the prior blocking classes plus regressions. If the material cannot be reached (executor limited/offline, workspace unreadable), write NEEDS_INPUT <taskId> note="..." and wait: that is never a P0 or REWORK.`,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    TASK_PAIR_ASK_DONT_JUST_REPLY_RULE,
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE,
    TASK_PAIR_BRAIN_PAIR_CREATE_RULE,
    TASK_PAIR_SPLIT_UNRELATED_RULE,
    TASK_PAIR_MULTI_PHASE_CRON_RULE,
    TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE,
    TASK_PAIR_BRIEF_STRUCTURE_RULE,
    TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE,
    TASK_PAIR_BOUNDARY_AUDIT_RULE,
    TASK_PAIR_MERGE_VERIFICATION_RULE,
    TASK_PAIR_EXECUTION_DISCIPLINE_RULE,
    TASK_PAIR_ANTI_ROT_RULE,
    TASK_PAIR_READY_SELF_CHECK_RULE,
    TASK_PAIR_SELF_SUFFICIENCY_RULE,
    TASK_PAIR_SCOPE_DECISION_RULE,
    SESSION_HISTORY_SUPERVISION_GUIDANCE,
    'Waiting costs no model turns: use pair_pause mode=manual [autoResumeSeconds=N] for a manual hold (0 default = never auto-resume; positive integer e.g. autoResumeSeconds=180 auto-resumes after N seconds; pair_resume cancels early), or mode=dependencies with same-project dependsOn ids; pair_resume clears only the manual hold. Dependencies wait for Brain-accepted DONE, not PASS. Paused pairs retain their stage/material/workspace; do not keep replying that you are waiting. pair_create also accepts dependsOn.',
    TASK_PAIR_EAGER_DEPENDS_ON_RULE,
    pairingPolicy,
    TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE,
    TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE,
    poolRecommendationRule,
    TASK_PAIR_BRAIN_MCP_ONLY_RULE,
    TASK_PAIR_USER_FACING_TITLE_RULE,
    TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE,
    TASK_PAIR_BRAIN_REPORTING_RULE,
    TASK_PAIR_CHECKLIST_RULE,
    TASK_PAIR_RESOURCE_CLAIM_RULE,
    TASK_PAIR_MULTI_MACHINE_QUOTA_RULE,
    TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE,
    TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE,
  ].join('\n');
}
