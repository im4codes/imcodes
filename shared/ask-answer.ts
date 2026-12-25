// Wire contract for answering an interactive AskUserQuestion card
// (`ask.answer`), shared by the daemon, the server bridge and the web.
//
// Legacy browsers send `{ type, sessionName, answer }` fire-and-forget. A
// browser that sees ASK_ANSWER_ACK_CAPABILITY_V1 in the daemon hello adds
// `commandId` (+ `toolUseId`), and the daemon then answers with a reliable
// `command.ack` describing the outcome, so a lost / refused answer is never
// presented to the user as delivered.

import { ASK_QUESTION_EVENT_ID_MAX_BYTES } from './push-notifications.js';

export const ASK_ANSWER_COMMAND = 'ask.answer' as const;

/** Wire command to explicitly cancel an active inline AskUserQuestion card. */
export const ASK_CANCEL_COMMAND = 'ask.cancel' as const;

/** Daemon `command.ack` field carrying the outcome of an `ask.cancel` command. */
export const ASK_CANCEL_OUTCOME_FIELD = 'askCancelOutcome' as const;

export const ASK_CANCEL_OUTCOMES = {
  CANCELLED: 'cancelled',
  NO_PENDING: 'no_pending',
  MISMATCH: 'mismatch',
  FAILED: 'failed',
} as const;

export type AskCancelOutcome = typeof ASK_CANCEL_OUTCOMES[keyof typeof ASK_CANCEL_OUTCOMES];

/** Canonical tracking key for a pending question identity (`toolUseId` preferred, else `event:<eventId>`). */
export function resolveAskQuestionKey(toolUseId?: string, eventId?: string): string | undefined {
  const tid = typeof toolUseId === 'string' ? toolUseId.trim() : '';
  if (tid) return tid;
  const eid = typeof eventId === 'string' ? eventId.trim() : '';
  return eid ? `event:${eid}` : undefined;
}

const askQuestionUtf8Encoder = new TextEncoder();

export interface AskQuestionIdentityLike {
  toolUseId?: string | null;
  eventId?: string | null;
  questionEventIdHash?: string | null;
}

/**
 * Strict identity matcher for interactive ask.question notifications/banners.
 * Rejects conflicts when both sides provide comparable `toolUseId`, raw `questionEventId`,
 * or bounded `questionEventIdHash`, and accepts a single-ID match only when the other ID
 * is absent on at least one side. Never pass a delivery dedup `eventId` as `eventId`.
 */
export function matchesAskQuestionIdentity(
  candidate: AskQuestionIdentityLike,
  target: AskQuestionIdentityLike,
): boolean {
  const cTool = typeof candidate.toolUseId === 'string' ? candidate.toolUseId.trim() : '';
  const tTool = typeof target.toolUseId === 'string' ? target.toolUseId.trim() : '';
  const cEvent = typeof candidate.eventId === 'string' ? candidate.eventId.trim() : '';
  const tEvent = typeof target.eventId === 'string' ? target.eventId.trim() : '';
  const cHash = typeof candidate.questionEventIdHash === 'string' ? candidate.questionEventIdHash.trim() : '';
  const tHash = typeof target.questionEventIdHash === 'string' ? target.questionEventIdHash.trim() : '';
  if (cTool && tTool && cTool !== tTool) return false;
  if (cEvent && tEvent && cEvent !== tEvent) return false;
  if (cHash && tHash && cHash !== tHash) return false;
  if (cHash && !cEvent && tEvent && !tHash && askQuestionUtf8Encoder.encode(tEvent).length <= ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return false;
  }
  if (tHash && !tEvent && cEvent && !cHash && askQuestionUtf8Encoder.encode(cEvent).length <= ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return false;
  }
  const matchesTool = Boolean(cTool && tTool && cTool === tTool);
  const matchesEvent = Boolean((cEvent && tEvent && cEvent === tEvent) || (cHash && tHash && cHash === tHash));
  return matchesTool || matchesEvent;
}

/** Daemon advertises it acks `ask.answer` commands that carry a `commandId`. */
export const ASK_ANSWER_ACK_CAPABILITY_V1 = 'ask-answer-ack:v1' as const;

/**
 * Daemon advertises strict `toolUseId` question-binding enforcement for REST/background
 * `ask.answer` submissions (including surfaced/active question mismatch rejection).
 */
export const ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1 = 'ask-answer-question-binding:v1' as const;

/** `command.ack.error` values for a refused `ask.answer`. */
export const ASK_ANSWER_ACK_ERRORS = {
  EMPTY_ANSWER: 'ask_answer_empty',
  SESSION_NOT_FOUND: 'ask_answer_session_not_found',
  /** The same question (toolUseId) was already answered by another command. */
  ALREADY_ANSWERED: 'ask_answer_already_answered',
  /** The answer's toolUseId does not match the session's active/latest question. */
  QUESTION_MISMATCH: 'ask_answer_question_mismatch',
  /** REST/notification ask.answer requires a non-empty toolUseId binding. */
  TOOL_USE_ID_REQUIRED: 'ask_answer_tool_use_id_required',
  /** Concurrent or settled request reused commandId with different target, actor, or answer. */
  COMMAND_ID_CONFLICT: 'ask_answer_command_id_conflict',
  /** Connected daemon lacks strict question-binding ack support. */
  CAPABILITY_UNSUPPORTED: 'ask_answer_capability_unsupported',
  /** Remote provider reply timed out locally; outcome unknown (question remains locked until resolved). */
  DELIVERY_UNCONFIRMED: 'ask_answer_unconfirmed',
  DELIVERY_FAILED: 'ask_answer_delivery_failed',
} as const;

export type AskAnswerAckError = typeof ASK_ANSWER_ACK_ERRORS[keyof typeof ASK_ANSWER_ACK_ERRORS];

/** How an accepted answer reached the model (`command.ack.delivery`). */
export const ASK_ANSWER_DELIVERY = {
  /** Resolved the paused question; the model continues the same turn. */
  IN_PLACE: 'in_place',
  /** Sent to the provider as a new user turn. */
  SENT: 'sent',
  /** Placed at the front of the provider queue; it becomes the next turn. */
  QUEUED: 'queued',
  /** Typed into the terminal of a process (tmux) session. */
  TERMINAL: 'terminal',
} as const;

export type AskAnswerDelivery = typeof ASK_ANSWER_DELIVERY[keyof typeof ASK_ANSWER_DELIVERY];

/**
 * Browser-side wait for the answer's ack before it is reported as unconfirmed.
 * Longer than the bridge's whole redispatch budget (ACK_TIMEOUT_MS ×
 * (ACK_TIMEOUT_RETRY_LIMIT + 1) = 48s) so a slow-but-real ack always wins.
 */
export const ASK_ANSWER_ACK_WAIT_MS = 60_000;

/** Bounded UTF-8 size limit for `ask.answer` REST/command payloads. */
export const ASK_ANSWER_MAX_BYTES = 16 * 1024;

/** Boolean ack flag indicating an existing claim is still in-flight (not yet settled accepted). */
export const ASK_ANSWER_IN_PROGRESS_FIELD = 'askAnswerInProgress' as const;

/** Cross-device server→browser broadcast when an interactive question is resolved. */
export const ASK_ANSWER_RESOLVED_MSG = 'ask.answer.resolved' as const;

/** Server→browser snapshot of recently resolved interactive questions on connect/foreground sync. */
export const ASK_ANSWER_RESOLVED_SNAPSHOT_MSG = 'ask.answer.resolved_snapshot' as const;

/** Browser→server request for the recent resolved-question snapshot on foreground/reconnect sync. */
export const ASK_ANSWER_RESOLVED_SYNC_MSG = 'ask.answer.resolved_sync' as const;

export type AskQuestionResolvedDisposition = 'answered' | 'dismissed';

export interface AskAnswerResolvedItem {
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  answer?: string;
  disposition: AskQuestionResolvedDisposition;
  resolvedAt: number;
}
