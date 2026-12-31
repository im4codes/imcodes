import {
  CHAT_MESSAGE_ORIGINS,
  USER_MESSAGE_ORIGIN_FIELDS,
  classifyUserMessageOrigin,
  type ChatMessageOrigin,
} from '../../shared/chat-message-origin.js';
import { SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX } from '../../shared/sdk-subagent-status.js';

export interface TurnOriginEntryLike {
  clientMessageId?: string;
  text?: string;
  messageOrigin?: ChatMessageOrigin;
  peerAudit?: unknown;
  delegationReply?: unknown;
  supervisionReference?: unknown;
  commandMode?: boolean;
  askQuestionAutoNudge?: boolean;
  askDeferredInternal?: boolean;
  askAnswer?: boolean;
  askAsyncAnswer?: boolean;
  /** True when the entry originated from an explicit in-place human answer without full text payload. */
  explicitHumanOrigin?: boolean;
  cronRun?: unknown;
  p2pRunId?: string;
  automation?: boolean;
  automationKind?: string;
  externalEventSource?: string;
}

export interface SessionUserTriggerRuntimeLike {
  isCurrentTurnUserTriggered?: () => boolean | null;
}

/**
 * Determine whether a single dispatched/appended turn entry represents a turn
 * directly triggered by a human user message (including human ask answers),
 * excluding all daemon/automation/agent/peer-audit/delegation/subagent-wake origins.
 */
export function isUserTriggeredTurnEntry(entry: TurnOriginEntryLike): boolean {
  if (entry.askQuestionAutoNudge === true) return false;
  if (entry.askDeferredInternal === true) return false;
  if (entry.peerAudit || entry.delegationReply || entry.supervisionReference) return false;
  if (entry.commandMode === true) return false;
  if (
    typeof entry.clientMessageId === 'string'
    && entry.clientMessageId.startsWith(`${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:`)
  ) {
    return false;
  }
  const payload: Record<string, unknown> = {
    ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
    ...(entry.messageOrigin ? { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: entry.messageOrigin } : {}),
    ...(entry.cronRun !== undefined ? { cronRun: entry.cronRun } : {}),
    ...(typeof entry.p2pRunId === 'string' ? { [USER_MESSAGE_ORIGIN_FIELDS.P2P_RUN_ID]: entry.p2pRunId } : {}),
    ...(entry.automation === true ? { [USER_MESSAGE_ORIGIN_FIELDS.AUTOMATION]: true } : {}),
    ...(typeof entry.automationKind === 'string' ? { [USER_MESSAGE_ORIGIN_FIELDS.AUTOMATION_KIND]: entry.automationKind } : {}),
    ...(typeof entry.externalEventSource === 'string' ? { externalEventSource: entry.externalEventSource } : {}),
  };
  return classifyUserMessageOrigin(payload) === CHAT_MESSAGE_ORIGINS.USER;
}

const lastProcessTurnUserTriggered = new Map<string, boolean>();

export function recordProcessSessionUserTriggeredTurn(
  sessionName: string,
  userTriggered: boolean,
): void {
  const key = sessionName.trim();
  if (!key) return;
  lastProcessTurnUserTriggered.set(key, userTriggered);
}

export function clearProcessSessionUserTriggeredTurn(sessionName: string): void {
  const key = sessionName.trim();
  if (!key) return;
  lastProcessTurnUserTriggered.delete(key);
}

export function resetProcessSessionUserTriggeredTurnsForTests(): void {
  lastProcessTurnUserTriggered.clear();
}

/**
 * Resolve whether the live session's active (or most recently delivered) turn
 * was directly triggered by a human user message.
 * Returns `null` when unknown (e.g. immediately after daemon restart before any new dispatch).
 */
export function resolveSessionUserTriggeredTurn(
  sessionName: string,
  runtime?: SessionUserTriggerRuntimeLike | null,
): boolean | null {
  if (runtime && typeof runtime.isCurrentTurnUserTriggered === 'function') {
    const live = runtime.isCurrentTurnUserTriggered();
    if (typeof live === 'boolean') return live;
  }
  const key = sessionName.trim();
  if (!key) return null;
  return lastProcessTurnUserTriggered.has(key)
    ? lastProcessTurnUserTriggered.get(key)!
    : null;
}
