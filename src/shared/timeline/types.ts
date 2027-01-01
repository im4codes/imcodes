/**
 * Shared structured timeline event types.
 * Used by daemon emitters and web timeline consumers.
 */

import type {
  ContextAuthorityDecision,
  MemoryRecallInjectionSurface,
  MemoryRecallRuntimeFamily,
  MemoryRecallSourceKind,
  ProcessedContextClass,
  ProcessedContextProjectionStatus,
} from '../../../shared/context-types.js';
import { TIMELINE_EVENT_FILE_CHANGE } from '../../../shared/file-change.js';
import { EXECUTION_CLONE_TIMELINE } from '../../../shared/execution-clone.js';
import { AGENT_DELEGATION_REPLY_TIMELINE_EVENT } from '../../../shared/agent-delegation.js';
import { QUICK_COLLAB_TIMELINE_EVENTS } from '../../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  hasRenderableQuickCollabVotePayload,
} from '../../../shared/quick-collab-votes.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  hasRenderableQuickCollabAddApprovalPayload,
} from '../../../shared/quick-collab-approvals.js';
import {
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  hasRenderableDriftAlertPayload,
} from '../../../shared/advisory-council-drift.js';
import {
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  hasRenderableImportantMemoryReceiptPayload,
} from '../../../shared/important-memory.js';
import {
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  hasRenderableVoiceSummaryPayload,
} from '../../../shared/live-control-voice-summary.js';
import { NATIVE_COLLABORATION_POLICY_TIMELINE_EVENT } from '../../../shared/native-collaboration-policy.js';
import { SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT } from '../../../shared/supervision-assignment-start.js';
import { TASK_PAIR_TIMELINE_EVENT, stripTaskPairMarkersForDisplay } from '../../../shared/task-pair.js';
import {
  parseSupervisionExecutionStateDetailsFromText,
  stripSupervisionExecutionMarkersForDisplay,
  type SupervisionExecutionState,
} from '../../../shared/supervision-config.js';
import type { TimelineDetailRef, TimelineEventCompleteness } from '../../../shared/timeline-protocol.js';
import { isVisibleSessionStatePayload } from '../../../shared/session-activity-types.js';
import type {
  PeerAuditRuntimeDisposition,
  PeerAuditTerminalOutcome,
  PeerAuditTrigger,
  PeerAuditVerdict,
} from '../../../shared/peer-audit.js';

export type TimelineEventType =
  | 'user.message'
  | 'assistant.text'
  | 'assistant.thinking'
  | 'tool.call'
  | 'tool.result'
  | typeof TIMELINE_EVENT_FILE_CHANGE
  | 'mode.state'
  | 'session.state'
  | 'terminal.snapshot'
  | 'command.ack'
  | 'transport.queue.snapshot'
  | 'transport.queue.delivery'
  | 'transport.queue.receipt'
  | 'transport.queue.failure'
  | 'transport.queue.reset'
  | 'agent.status'
  | 'usage.update'
  | 'ask.question'
  | 'memory.context'
  // Structured peer-audit terminal result. This is intentionally distinct
  // from user/assistant chat so it cannot be mistaken for a new task or fed
  // back into supervision/model context.
  | 'peer_audit.result'
  | 'peer_audit.status'
  // Durable, user-visible projection of a structured delegation reply. The
  // provider notification remains separate so this event never becomes model
  // input or a supervision task candidate.
  | typeof AGENT_DELEGATION_REPLY_TIMELINE_EVENT
  // Hidden durable evidence that a project Brain's native-agent request was
  // refused or re-routed because it tried to hand project task work to a
  // provider-native agent. Never model input and never a task candidate.
  | typeof NATIVE_COLLABORATION_POLICY_TIMELINE_EVENT
  | typeof SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT
  // Marker-driven task pair event (applied or recorded marker), rendered as a chip.
  | typeof TASK_PAIR_TIMELINE_EVENT
  // Quick-Collab @Agent display-only outbound group echo and 1-hop mirrored reply.
  // Never fed back as model input and never wakes the origin session AI.
  | typeof QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND
  | typeof QUICK_COLLAB_TIMELINE_EVENTS.REPLY
  | typeof QUICK_COLLAB_VOTE_TIMELINE_EVENT
  | typeof QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT
  | typeof ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT
  | typeof LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT
  | typeof IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT
  // Emitted once per memory-compression call (NOT manual /compact, which is
  // forwarded to the SDK transport unchanged). Carries the backend+model that
  // did the compression plus token telemetry. Persisted to JSONL history for
  // operator queries; the web UI renders this event COLLAPSED by default —
  // a small one-liner in the chat stream that the user clicks to expand.
  | 'memory.compression'
  // Emitted when an ephemeral execution clone reaches a terminal state
  // (reply collected, pane death, hard timeout, explicit destroy, or GC sweep).
  // Lets orchestrators stop waiting on a worker that ended without a reply.
  | typeof EXECUTION_CLONE_TIMELINE.TERMINAL;

/**
 * Timeline events that are LAST-VALUE signals, not conversation.
 *
 * Only the newest instance of each is ever meaningful — the session state line,
 * the token counter, the agent status pill all show "now", never a history of
 * superseded values. They are also overwhelmingly the bulk of the stream:
 * `session.state` alone is roughly two thirds of all stored events, and this
 * whole group is ~84%, so retaining every superseded copy costs storage and
 * page budget for rows that can never be rendered.
 *
 * Membership is deliberately a SHORT allowlist rather than "everything that is
 * not conversation": anything not named here is retained as history. A new
 * event type must therefore be opted IN to being discarded, so forgetting to
 * classify one keeps data instead of deleting it.
 */
export const TIMELINE_LAST_VALUE_TYPES = [
  'session.state',
  'mode.state',
  'agent.status',
  'usage.update',
  'memory.context',
  'terminal.snapshot',
  'command.ack',
] as const satisfies readonly TimelineEventType[];

/**
 * Timeline events the chat can actually draw.
 *
 * This is an ALLOWLIST on purpose. The first version was a denylist of "types
 * that render as null", and it drifted immediately: `peer_audit.status` returns
 * null explicitly, while `ask.question`, `memory.compression` and
 * `execution_clone.terminal` have no case at all and fall through to
 * `default: return null`. None were listed, so each of them still produced a
 * ViewItem that drew nothing — which is what makes the pane show a "load
 * earlier messages" button above an empty scroller, and what makes the cache
 * layer believe the pane has content when it does not.
 *
 * An allowlist fails in the safe direction: a NEW event type added without a
 * renderer is treated as not-renderable, which is exactly what it is. Adding a
 * renderer means adding it here, next to the switch it mirrors.
 *
 * Mirrors the `ChatEvent` switch in `web/src/components/ChatView.tsx`, plus
 * `assistant.text`, which is rendered through the assistant-block path rather
 * than that switch. `ChatView.render-contract.test.tsx` fails if the two drift.
 */
export const TIMELINE_CHAT_RENDERABLE_TYPES: readonly string[] = [
  'user.message',
  'assistant.text',
  'peer_audit.result',
  AGENT_DELEGATION_REPLY_TIMELINE_EVENT,
  'tool.call',
  'tool.result',
  'mode.state',
  'session.state',
  'memory.context',
  'terminal.snapshot',
  TIMELINE_EVENT_FILE_CHANGE,
  TASK_PAIR_TIMELINE_EVENT,
  QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
  QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  'ask.question',
];

/**
 * Types the chat draws only when the tool-detail preference is on.
 * Mirrors the preference-only subset of `TOOL_LIKE_EVENT_TYPES` in ChatView.
 * `tool.call` / `tool.result` are intentionally absent: simple mode still
 * projects them into the compact activity rail, so they always create a
 * ViewItem even when their detailed cards are disabled.
 */
export const TIMELINE_PREFERENCE_DEPENDENT_TYPES: readonly string[] = [
  'file.change',
  'memory.context',
  'assistant.thinking',
];

/**
 * Is THIS event guaranteed to put something on screen?
 *
 * Type alone cannot answer that, which is what the previous version got wrong.
 * A deleted message is re-emitted as `hidden: true` and persisted, so it can sit
 * at the top of a restored window looking like a perfectly renderable
 * `assistant.text` — while ChatView discards it before anything else
 * (`!event.hidden` is the first clause of its filter). A cache layer that
 * believes the pane has content then stops repairing it, and the pane stays
 * blank.
 *
 * Deliberately CONSERVATIVE — "guaranteed", not "possibly":
 *  - last-value signals are shown only in certain states (a plain running/idle
 *    `session.state` is filtered out),
 *  - tool-like rows depend on a user preference this layer does not know.
 * Both are treated as "cannot be counted on", so the worst case is an extra
 * window read rather than a pane left blank.
 */
/**
 * The exact text an `assistant.text` row contributes to the chat.
 *
 * `buildViewItems` trims and collapses runs of blank lines, then SKIPS the row
 * when nothing is left. Providers really do emit empty completions (Cursor
 * headless, Kimi and Gemini all forward accumulated text with no non-empty
 * guard), and those rows are persisted — so a blank assistant row can sit at
 * the top of a restored window looking like content.
 *
 * Defined once here so the view and the cache cannot disagree about what
 * "blank" means.
 */
export interface AssistantTextDisplayProjection {
  text: string;
  executionState: SupervisionExecutionState | null;
}

/**
 * Project one raw assistant completion into user-visible text and its active
 * execution status. Both values intentionally come from the supervision
 * parser's shared authored-line scanner, so presentation cannot accidentally
 * grant authority to quoted, inline, or fenced marker examples.
 */
export function projectAssistantTextForDisplay(text: unknown): AssistantTextDisplayProjection {
  const raw = String(text ?? '');
  return {
    text: stripTaskPairMarkersForDisplay(stripSupervisionExecutionMarkersForDisplay(raw))
    .trim()
      .replace(/\n{3,}/g, '\n\n'),
    executionState: parseSupervisionExecutionStateDetailsFromText(raw).state,
  };
}

export function normalizeAssistantTextForDisplay(text: unknown): string {
  return projectAssistantTextForDisplay(text).text;
}

export function isGuaranteedVisibleTimelineEvent(
  event: { type: string; hidden?: boolean; payload?: Record<string, unknown> },
  assistantProjection?: AssistantTextDisplayProjection,
): boolean {
  if (event.hidden) return false;
  if (isLastValueTimelineEventType(event.type)) return false;
  if (TIMELINE_PREFERENCE_DEPENDENT_TYPES.includes(event.type)) return false;
  if (!TIMELINE_CHAT_RENDERABLE_TYPES.includes(event.type)) return false;
  // Payload granularity, not just type: a whitespace-only assistant row is
  // dropped by buildViewItems, so counting it as content stops the repair loop
  // while the pane shows nothing.
  if (event.type === 'assistant.text') {
    const projection = assistantProjection ?? projectAssistantTextForDisplay(event.payload?.text);
    return projection.text.length > 0 || (
      projection.executionState !== null
      && event.payload?.streaming !== true
      && event.payload?.pending !== true
    );
  }
  if (event.type === QUICK_COLLAB_VOTE_TIMELINE_EVENT) {
    return hasRenderableQuickCollabVotePayload(event.payload);
  }
  if (event.type === QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT) {
    return hasRenderableQuickCollabAddApprovalPayload(event.payload);
  }
  if (event.type === ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT) {
    return hasRenderableDriftAlertPayload(event.payload);
  }
  if (event.type === LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT) {
    return hasRenderableVoiceSummaryPayload(event.payload);
  }
  if (event.type === IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT) {
    return hasRenderableImportantMemoryReceiptPayload(event.payload);
  }
  return true;
}

export function isNeverRenderedTimelineEventType(type: string): boolean {
  return !TIMELINE_CHAT_RENDERABLE_TYPES.includes(type);
}

export function isLastValueTimelineEventType(type: string): boolean {
  return (TIMELINE_LAST_VALUE_TYPES as readonly string[]).includes(type);
}

/** True when a timeline event is a transient last-value signal rather than durable history. */
export function isLastValueTimelineEvent(event: { type: string; payload?: unknown }): boolean {
  if (!isLastValueTimelineEventType(event.type)) return false;
  if (event.type === 'session.state' && isVisibleSessionStatePayload(event.payload)) return false;
  return true;
}

export const TIMELINE_HISTORY_CONTENT_TYPES = [
  'user.message',
  'assistant.text',
  'assistant.thinking',
  'tool.call',
  'tool.result',
  TIMELINE_EVENT_FILE_CHANGE,
  'mode.state',
  'terminal.snapshot',
  'command.ack',
  'transport.queue.snapshot',
  'transport.queue.delivery',
  'transport.queue.receipt',
  'transport.queue.failure',
  'transport.queue.reset',
  'agent.status',
  'usage.update',
  'ask.question',
  'memory.context',
  'peer_audit.result',
  'peer_audit.status',
  AGENT_DELEGATION_REPLY_TIMELINE_EVENT,
  // Hidden, but restored with history so a reloaded dispatch card still shows
  // the assignment's live status instead of the status frozen at send time.
  SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
  TASK_PAIR_TIMELINE_EVENT,
  QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
  QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  'memory.compression',
] as const satisfies readonly TimelineEventType[];

/** Payload schema for the `memory.compression` timeline event.
 *  Pinned here so daemon emit + web render share one source of truth. */
export interface MemoryCompressionTimelinePayload {
  backend: string;
  model: string;
  /** True when primary backend failed and we fell through to backup. */
  usedBackup: boolean;
  /** False ⇒ local-fallback path (no LLM ran); operators usually want to
   *  filter these out of cost analysis. */
  fromSdk: boolean;
  /** Materialization trigger that started the compression. */
  trigger?: string;
  /** Compression mode passed to compressWithSdk. */
  mode?: 'auto' | 'manual';
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  targetTokens: number;
  durationMs: number;
  /** Outcome category — same enum as the context_compression_runs table. */
  outcome: 'success' | 'fallback' | 'error' | 'admission_closed' | 'noop';
  /** When `outcome ≠ 'success'`, the classified compression error code. */
  errorCode?: string;
  /** Linked durable projection id when the run produced one. */
  projectionId?: string;
}

export const TIMELINE_HISTORY_STATE_TYPES = [
  'session.state',
] as const satisfies readonly TimelineEventType[];

export type TimelineSource = 'daemon' | 'hook' | 'terminal-parse' | 'terminal-spinner';
export type TimelineConfidence = 'high' | 'medium' | 'low';

export interface TimelineEvent {
  eventId: string;
  sessionId: string;
  ts: number;
  seq: number;
  epoch: number;
  /** Optional per-session instance identifier emitted by the daemon for privacy/lifecycle isolation. */
  sessionInstanceId?: string;
  /** Optional per-launch runtime epoch UUID emitted by the daemon for privacy/lifecycle isolation. */
  runtimeEpoch?: string;
  source: TimelineSource;
  confidence: TimelineConfidence;
  type: TimelineEventType;
  payload: Record<string, unknown> & {
    completeness?: TimelineEventCompleteness;
    timelineCompleteness?: TimelineEventCompleteness;
    detailRefs?: TimelineDetailRef[];
  };
  completeness?: TimelineEventCompleteness;
  timelineCompleteness?: TimelineEventCompleteness;
  detailRefs?: TimelineDetailRef[];
  hidden?: boolean;
  /** True when the server projected this event for a minimized/summary view. */
  summary?: boolean;
}

/** Public, sanitized payload rendered for a terminal peer-audit attempt.
 * The one-time reply capability, raw envelope, provider metadata, opaque
 * attempt id, and full findings must never be included here. */
export interface PeerAuditResultTimelinePayload {
  memoryExcluded: true;
  trigger: PeerAuditTrigger;
  outcome: PeerAuditTerminalOutcome;
  auditorSessionName: string;
  auditorLabel?: string;
  elapsedMs: number;
  disposition?: PeerAuditRuntimeDisposition;
  findingsPreview?: string;
  reason?: string;
  /** 1-based final audit attempt ordinal; absent on legacy/quick events. */
  round?: number;
  /** Daemon-authoritative task identity for formal supervision audits. */
  supervisionTask?: import('../../../shared/agent-delegation.js').AgentDelegationSupervisionTaskProjection;
}

/** Public progress projection for one peer-audit attempt. Correlation uses
 * the already-public terminal result event id, never the opaque attempt id. */
export interface PeerAuditStatusTimelinePayload {
  memoryExcluded: true;
  resultEventId: string;
  trigger: PeerAuditTrigger;
  phase: import('../../../shared/peer-audit.js').PeerAuditPhase;
  auditorSessionName: string;
  auditorLabel?: string;
  disposition?: PeerAuditRuntimeDisposition;
  reason?: string;
}

/** Public timeline projection of a structured delegation reply. Capability,
 * opaque authority data, and provider notification framing are excluded. */
export interface AgentDelegationReplyTimelinePayload {
  memoryExcluded: true;
  sourceSessionName: string;
  sourceLabel?: string;
  result: string;
  /** 1-based final audit attempt ordinal; absent on legacy replies. */
  round?: number;
  /** Daemon-authoritative task identity; objective is bounded and collapsed in UI. */
  supervisionTask?: import('../../../shared/agent-delegation.js').AgentDelegationSupervisionTaskProjection;
  /** Present only when daemon authority decoded a structured audit reply. */
  verdict?: PeerAuditVerdict;
}

export interface MemoryContextTimelineItem {
  id: string;
  /** Redeemable projection/observation handle shown to users and agents. */
  ref?: string;
  projectId: string;
  /** Session whose timeline produced this projection, when provenance is known. */
  sourceSessionName?: string;
  scope?: string;
  enterpriseId?: string;
  workspaceId?: string;
  userId?: string;
  summary: string;
  projectionClass?: ProcessedContextClass;
  hitCount?: number;
  lastUsedAt?: number;
  status?: ProcessedContextProjectionStatus;
  relevanceScore?: number;
}

export interface MemoryContextTimelinePreferenceItem {
  id?: string;
  text: string;
}

export type MemoryContextTimelineStatus =
  | 'no_matches'
  | 'deduped_recently'
  | 'skipped_template_prompt'
  | 'skipped_short_prompt'
  | 'skipped_control_message'
  | 'failed';

export interface MemoryContextTimelinePayload {
  relatedToEventId?: string;
  query?: string;
  injectedText?: string;
  items: MemoryContextTimelineItem[];
  preferenceItems?: MemoryContextTimelinePreferenceItem[];
  reason?: 'message' | 'startup';
  runtimeFamily?: MemoryRecallRuntimeFamily;
  injectionSurface?: MemoryRecallInjectionSurface;
  authoritySource?: ContextAuthorityDecision['authoritySource'];
  sourceKind?: MemoryRecallSourceKind;
  status?: MemoryContextTimelineStatus;
  matchedCount?: number;
  dedupedCount?: number;
}
