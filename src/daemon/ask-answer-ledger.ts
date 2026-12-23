/**
 * In-memory bookkeeping for `ask.answer` commands that carry a `commandId`.
 *
 *  - outcomes: the ack each commandId produced, so a bridge redispatch of an
 *    already-processed command re-emits the SAME ack instead of re-delivering
 *    the answer (exactly-once) or leaving the browser waiting.
 *  - answered: which question (toolUseId) already has an accepted/in-flight
 *    answer, so the same card answered from a second device (different
 *    commandId) is refused instead of steering the model twice.
 *
 * Durable cross-restart dedup of the commandId itself is handled by the caller
 * through the session command ledger; this class only needs to cover the live
 * process.
 */

import { createHash } from 'node:crypto';
import { ASK_ANSWER_ACK_ERRORS, resolveAskQuestionKey } from '../../shared/ask-answer.js';

export interface AskAnswerOutcome {
  status: 'accepted' | 'error';
  error?: string;
  extras?: Record<string, unknown>;
}

export interface LatestQuestionBinding {
  key: string;
  toolUseId?: string;
  eventId?: string;
}

export interface ProcessInterruptibleQuestion extends LatestQuestionBinding {
  sessionAuthority?: string;
}

const MAX_TRACKED = 512;

interface TrackedCommandEntry {
  state: 'pending' | 'done';
  fingerprint: string;
  outcome?: AskAnswerOutcome;
  preserveClaim?: boolean;
}

export type AskAnswerBegin =
  | { state: 'new' }
  | { state: 'pending' }
  | { state: 'conflict' }
  | { state: 'done'; outcome: AskAnswerOutcome; preserveClaim?: boolean };

export function computeAskAnswerFingerprint(input: {
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  actorKey: string;
  answer: string;
}): string {
  const questionPart = input.toolUseId
    ? input.toolUseId
    : (input.eventId ? `event:${input.eventId}` : '');
  return createHash('sha256')
    .update(`${input.sessionName}\u0000${questionPart}\u0000${input.actorKey}\u0000${input.answer}`)
    .digest('hex');
}

export class AskAnswerLedger {
  private readonly outcomes = new Map<string, TrackedCommandEntry>();
  private readonly answered = new Map<string, string>();
  private readonly asyncQuestions = new Map<string, { prompt: string; answered?: boolean; source?: 'ask_question' | 'tool_call' }>();
  private readonly failedFallbackToolResults = new Set<string>();
  private readonly answeredByToolResult = new Set<string>();
  private readonly mcpAskQuestions = new Set<string>();
  private readonly liveQuestions = new Set<string>();
  private readonly cancelledQuestions = new Set<string>();
  private readonly latestQuestionBySession = new Map<string, string>();
  private readonly latestQuestionBindingBySession = new Map<string, LatestQuestionBinding>();
  private readonly liveProcessQuestions = new Map<string, ProcessInterruptibleQuestion>();

  static resolveQuestionKey(toolUseId?: string, eventId?: string): string | undefined {
    return resolveAskQuestionKey(toolUseId, eventId);
  }

  private static questionKey(sessionName: string, toolUseId: string): string {
    return `${sessionName}\u0000${toolUseId}`;
  }

  private static addBoundedKey(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    while (set.size > MAX_TRACKED) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  /**
   * Register a command bound to its request `fingerprint` (session + question + actor + answer).
   * - `new`: first sighting; caller must later `settle`.
   * - `conflict`: `commandId` already exists (pending or done) with a different fingerprint.
   * - `pending`: exact-match command still in flight; ack is coming.
   * - `done`: exact-match command already settled; caller may replay `outcome`.
   */
  begin(commandId: string, fingerprint = ''): AskAnswerBegin {
    const known = this.outcomes.get(commandId);
    if (known === undefined) {
      this.outcomes.set(commandId, { state: 'pending', fingerprint });
      evictOldest(this.outcomes);
      return { state: 'new' };
    }
    if (known.fingerprint !== fingerprint) {
      return { state: 'conflict' };
    }
    return known.state === 'pending'
      ? { state: 'pending' }
      : { state: 'done', outcome: known.outcome!, preserveClaim: known.preserveClaim };
  }

  /**
   * Claim the question for this command, distinguishing an active/unconfirmed
   * in-flight holder from an already authoritatively answered question.
   */
  claimQuestionStatus(
    sessionName: string,
    toolUseId: string,
    commandId: string,
    binding?: { toolUseId?: string; eventId?: string },
  ): 'claimed' | 'in_flight' | 'already_answered' | 'cancelled' {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (
      this.cancelledQuestions.has(key)
      || this.isQuestionCancelledForTarget(sessionName, binding?.toolUseId ?? toolUseId, binding?.eventId)
    ) {
      return 'cancelled';
    }
    if (this.asyncQuestions.get(key)?.answered || this.answeredByToolResult.has(key)) return 'already_answered';
    const holder = this.answered.get(key);
    if (holder !== undefined && holder !== commandId) {
      const holderEntry = this.outcomes.get(holder);
      if (
        !holderEntry
        || holderEntry.state === 'pending'
        || holderEntry.outcome?.error === ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED
      ) {
        return 'in_flight';
      }
      return 'already_answered';
    }
    this.answered.set(key, commandId);
    evictOldest(this.answered);
    return 'claimed';
  }

  /**
   * Claim the question for this command. Returns false when a DIFFERENT command
   * already holds it (accepted, in-flight, or unconfirmed).
   */
  claimQuestion(sessionName: string, toolUseId: string, commandId: string): boolean {
    return this.claimQuestionStatus(sessionName, toolUseId, commandId) === 'claimed';
  }

  /** Release a held question claim after explicit confirmed delivery failure. */
  releaseQuestionClaim(sessionName: string, toolUseId: string, commandId: string): void {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (this.answered.get(key) === commandId) {
      this.answered.delete(key);
    }
  }

  /**
   * Upgrade a settled `DELIVERY_UNCONFIRMED` ledger entry to an authoritative outcome
   * only if `commandId` and `expectedFingerprint` still match the exact original submission.
   */
  updateSettledOutcomeIfMatches(
    commandId: string,
    expectedFingerprint: string,
    outcome: AskAnswerOutcome,
    opts?: { preserveClaim?: boolean },
  ): boolean {
    const cur = this.outcomes.get(commandId);
    if (!cur || cur.state !== 'done' || cur.fingerprint !== expectedFingerprint) {
      return false;
    }
    if (cur.outcome?.error !== ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED) {
      return false;
    }
    cur.outcome = outcome;
    cur.preserveClaim = outcome.status === 'accepted' || opts?.preserveClaim === true;
    return true;
  }

  /** Record the final outcome; release the question claim unless delivery is accepted or held as unconfirmed. */
  settle(
    commandId: string,
    sessionName: string,
    toolUseId: string | undefined,
    outcome: AskAnswerOutcome,
    opts?: { preserveClaim?: boolean },
  ): void {
    const prev = this.outcomes.get(commandId);
    const preserveClaim = outcome.status === 'accepted' || opts?.preserveClaim === true;
    this.outcomes.set(commandId, {
      state: 'done',
      fingerprint: prev?.fingerprint ?? '',
      outcome,
      preserveClaim,
    });
    evictOldest(this.outcomes);
    if (outcome.status === 'accepted' && toolUseId) {
      const question = this.asyncQuestions.get(AskAnswerLedger.questionKey(sessionName, toolUseId));
      if (question) question.answered = true;
      this.clearProcessInterruptibleQuestion(sessionName, toolUseId);
    }
    if (!preserveClaim && toolUseId) {
      this.releaseQuestionClaim(sessionName, toolUseId, commandId);
    }
  }

  private recordLatestQuestionBinding(
    trimmedSession: string,
    trimmedId: string,
    binding?: { toolUseId?: string; eventId?: string },
  ): void {
    const trimmedToolUseId = typeof binding?.toolUseId === 'string' && binding.toolUseId.trim()
      ? binding.toolUseId.trim()
      : (!binding ? trimmedId : undefined);
    const trimmedEventId = typeof binding?.eventId === 'string' && binding.eventId.trim()
      ? binding.eventId.trim()
      : undefined;
    this.latestQuestionBySession.set(trimmedSession, trimmedId);
    evictOldest(this.latestQuestionBySession);
    this.latestQuestionBindingBySession.set(trimmedSession, {
      key: trimmedId,
      ...(trimmedToolUseId ? { toolUseId: trimmedToolUseId } : {}),
      ...(trimmedEventId ? { eventId: trimmedEventId } : {}),
    });
    evictOldest(this.latestQuestionBindingBySession);
  }

  /** Record the newest ask.question identity surfaced for a session so older superseded questions can be rejected. */
  recordQuestion(
    sessionName: string,
    toolUseId: string,
    binding?: { toolUseId?: string; eventId?: string },
  ): void {
    const trimmedSession = sessionName.trim();
    const trimmedId = toolUseId.trim();
    if (!trimmedSession || !trimmedId) return;
    this.recordLatestQuestionBinding(trimmedSession, trimmedId, binding);
    AskAnswerLedger.addBoundedKey(this.liveQuestions, AskAnswerLedger.questionKey(trimmedSession, trimmedId));
  }

  getLatestQuestionBinding(sessionName: string): LatestQuestionBinding | undefined {
    return this.latestQuestionBindingBySession.get(sessionName.trim());
  }

  /**
   * Record a live, blocking, non-replayed question on a process/tmux session
   * that is eligible for physical `Escape` interruption until superseded by
   * user input, resolved, failed, cancelled, or replaced by a new session instance.
   */
  recordProcessInterruptibleQuestion(
    sessionName: string,
    key: string,
    binding?: { toolUseId?: string; eventId?: string },
    sessionAuthority?: string,
  ): void {
    const trimmedSession = sessionName.trim();
    const trimmedKey = key.trim();
    if (!trimmedSession || !trimmedKey) return;
    const trimmedToolUseId = typeof binding?.toolUseId === 'string' && binding.toolUseId.trim()
      ? binding.toolUseId.trim()
      : undefined;
    const trimmedEventId = typeof binding?.eventId === 'string' && binding.eventId.trim()
      ? binding.eventId.trim()
      : undefined;
    this.liveProcessQuestions.set(trimmedSession, {
      key: trimmedKey,
      ...(trimmedToolUseId ? { toolUseId: trimmedToolUseId } : {}),
      ...(trimmedEventId ? { eventId: trimmedEventId } : {}),
      ...(sessionAuthority ? { sessionAuthority } : {}),
    });
    evictOldest(this.liveProcessQuestions);
  }

  getProcessInterruptibleQuestion(sessionName: string): ProcessInterruptibleQuestion | undefined {
    return this.liveProcessQuestions.get(sessionName.trim());
  }

  clearProcessInterruptibleQuestion(sessionName: string, key?: string): void {
    const trimmedSession = sessionName.trim();
    if (!trimmedSession) return;
    if (key === undefined) {
      this.liveProcessQuestions.delete(trimmedSession);
      return;
    }
    const trimmedKey = key.trim();
    const cur = this.liveProcessQuestions.get(trimmedSession);
    if (!cur || !trimmedKey) return;
    if (
      cur.key === trimmedKey
      || cur.toolUseId === trimmedKey
      || cur.eventId === trimmedKey
      || `event:${cur.eventId}` === trimmedKey
    ) {
      this.liveProcessQuestions.delete(trimmedSession);
    }
  }

  private getMatchingNonConflictingBinding(
    sessionName: string,
    toolUseId?: string,
    eventId?: string,
  ): LatestQuestionBinding | undefined {
    const binding = this.latestQuestionBindingBySession.get(sessionName.trim());
    if (!binding) return undefined;
    const tidMatches = Boolean(toolUseId && binding.toolUseId === toolUseId);
    const eidMatches = Boolean(eventId && binding.eventId === eventId);
    if (!tidMatches && !eidMatches) return undefined;
    if (tidMatches && eventId && binding.eventId && binding.eventId !== eventId) return undefined;
    if (eidMatches && toolUseId && binding.toolUseId && binding.toolUseId !== toolUseId) return undefined;
    return binding;
  }

  /**
   * Resolve any incoming `(toolUseId, eventId)` pair to the canonical question key
   * recorded by the latest matching non-conflicting binding so `event:<id>` and
   * `<toolUseId>` share one ownership slot across answer/cancel claims and checks.
   */
  resolveCanonicalQuestionKey(sessionName: string, toolUseId?: string, eventId?: string): string | undefined {
    const trimmedToolUseId = typeof toolUseId === 'string' && toolUseId.trim() ? toolUseId.trim() : undefined;
    const trimmedEventId = typeof eventId === 'string' && eventId.trim() ? eventId.trim() : undefined;
    const fallbackKey = AskAnswerLedger.resolveQuestionKey(trimmedToolUseId, trimmedEventId);
    const binding = this.getMatchingNonConflictingBinding(sessionName, trimmedToolUseId, trimmedEventId);
    return binding ? binding.key : fallbackKey;
  }

  private getQuestionAliasKeys(sessionName: string, toolUseId?: string, eventId?: string): string[] {
    const trimmedToolUseId = typeof toolUseId === 'string' && toolUseId.trim() ? toolUseId.trim() : undefined;
    const trimmedEventId = typeof eventId === 'string' && eventId.trim() ? eventId.trim() : undefined;
    const keys = new Set<string>();
    const direct = AskAnswerLedger.resolveQuestionKey(trimmedToolUseId, trimmedEventId);
    if (direct) keys.add(direct);
    if (trimmedToolUseId) keys.add(trimmedToolUseId);
    if (trimmedEventId) keys.add(`event:${trimmedEventId}`);
    const binding = this.getMatchingNonConflictingBinding(sessionName, trimmedToolUseId, trimmedEventId);
    if (binding) {
      keys.add(binding.key);
      if (binding.toolUseId) keys.add(binding.toolUseId);
      if (binding.eventId) keys.add(`event:${binding.eventId}`);
    }
    return [...keys];
  }

  hasAnswerClaim(sessionName: string, toolUseId: string): boolean {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    return Boolean(this.answered.has(key) || this.answeredByToolResult.has(key) || this.asyncQuestions.get(key)?.answered);
  }

  hasAnswerClaimForTarget(sessionName: string, toolUseId?: string, eventId?: string): boolean {
    return this.getQuestionAliasKeys(sessionName, toolUseId, eventId)
      .some((alias) => this.hasAnswerClaim(sessionName, alias));
  }

  markQuestionCancelled(sessionName: string, toolUseId: string): void {
    const trimmedSession = sessionName.trim();
    const trimmedId = toolUseId.trim();
    if (!trimmedSession || !trimmedId) return;
    const key = AskAnswerLedger.questionKey(trimmedSession, trimmedId);
    this.liveQuestions.delete(key);
    this.clearProcessInterruptibleQuestion(trimmedSession, trimmedId);
    AskAnswerLedger.addBoundedKey(this.cancelledQuestions, key);
  }

  markQuestionCancelledForTarget(
    sessionName: string,
    toolUseId?: string,
    eventId?: string,
    claimedKey?: string,
  ): void {
    if (claimedKey) this.markQuestionCancelled(sessionName, claimedKey);
    for (const alias of this.getQuestionAliasKeys(sessionName, toolUseId, eventId)) {
      this.markQuestionCancelled(sessionName, alias);
    }
  }

  isQuestionCancelled(sessionName: string, toolUseId: string): boolean {
    return this.cancelledQuestions.has(AskAnswerLedger.questionKey(sessionName, toolUseId));
  }

  isQuestionCancelledForTarget(sessionName: string, toolUseId?: string, eventId?: string): boolean {
    return this.getQuestionAliasKeys(sessionName, toolUseId, eventId)
      .some((alias) => this.isQuestionCancelled(sessionName, alias));
  }

  /** Whether a live non-async blocking question was surfaced in the current daemon process. */
  hasQuestion(sessionName: string, toolUseId: string): boolean {
    const trimmedSession = sessionName.trim();
    const trimmedId = toolUseId.trim();
    if (!trimmedSession || !trimmedId) return false;
    return this.liveQuestions.has(AskAnswerLedger.questionKey(trimmedSession, trimmedId));
  }

  recordAsyncQuestion(
    sessionName: string,
    toolUseId: string,
    prompt: string,
    source: 'ask_question' | 'tool_call' = 'ask_question',
    binding?: { toolUseId?: string; eventId?: string },
  ): void {
    const trimmedSession = sessionName.trim();
    const trimmedId = toolUseId.trim();
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    this.liveQuestions.delete(AskAnswerLedger.questionKey(trimmedSession, trimmedId));
    if (source === 'tool_call' && this.failedFallbackToolResults.has(key)) return;
    const existing = this.asyncQuestions.get(key);
    if (!existing) {
      this.asyncQuestions.set(key, { prompt, source });
      evictOldest(this.asyncQuestions);
      if (trimmedSession && trimmedId) {
        this.recordLatestQuestionBinding(trimmedSession, trimmedId, binding);
      }
      return;
    }
    if (source === 'ask_question') {
      existing.prompt = prompt;
      existing.source = 'ask_question';
      if (trimmedSession && trimmedId) {
        this.recordLatestQuestionBinding(trimmedSession, trimmedId, binding);
      }
    }
  }

  /**
   * Populate the recoverable async prompt cache from persisted timeline history
   * without mutating `latestQuestionBySession`, `latestQuestionBindingBySession`,
   * or live blocking question state so an active newer question stays cancellable.
   */
  cacheRecoveredAsyncQuestion(
    sessionName: string,
    toolUseId: string,
    prompt: string,
    source: 'ask_question' | 'tool_call' = 'ask_question',
  ): void {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (source === 'tool_call' && this.failedFallbackToolResults.has(key)) return;
    const existing = this.asyncQuestions.get(key);
    if (!existing) {
      this.asyncQuestions.set(key, { prompt, source });
      evictOldest(this.asyncQuestions);
      return;
    }
    if (source === 'ask_question') {
      existing.prompt = prompt;
      existing.source = 'ask_question';
    }
  }

  markFailedToolResult(sessionName: string, toolUseId: string): void {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    this.liveQuestions.delete(AskAnswerLedger.questionKey(sessionName.trim(), toolUseId.trim()));
    this.clearProcessInterruptibleQuestion(sessionName, toolUseId);
    AskAnswerLedger.addBoundedKey(this.failedFallbackToolResults, key);
    const existing = this.asyncQuestions.get(key);
    if (existing && existing.source === 'tool_call') {
      this.asyncQuestions.delete(key);
    }
  }

  isFailedFallbackToolResult(sessionName: string, toolUseId: string): boolean {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (!this.failedFallbackToolResults.has(key)) return false;
    return this.asyncQuestions.get(key)?.source !== 'ask_question';
  }

  markMcpAskQuestion(sessionName: string, toolUseId: string): void {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    AskAnswerLedger.addBoundedKey(this.mcpAskQuestions, key);
  }

  isMcpAskQuestion(sessionName: string, toolUseId: string): boolean {
    return this.mcpAskQuestions.has(AskAnswerLedger.questionKey(sessionName, toolUseId));
  }

  markToolResultAnswered(sessionName: string, toolUseId: string): void {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (this.mcpAskQuestions.has(key)) return;
    AskAnswerLedger.addBoundedKey(this.answeredByToolResult, key);
    this.liveQuestions.delete(AskAnswerLedger.questionKey(sessionName.trim(), toolUseId.trim()));
    this.clearProcessInterruptibleQuestion(sessionName, toolUseId);
    const existing = this.asyncQuestions.get(key);
    if (existing) {
      existing.answered = true;
    }
  }

  isToolResultAnswered(sessionName: string, toolUseId: string): boolean {
    const key = AskAnswerLedger.questionKey(sessionName, toolUseId);
    if (this.mcpAskQuestions.has(key)) return false;
    return this.answeredByToolResult.has(key);
  }

  getAsyncQuestion(sessionName: string, toolUseId: string): string | undefined {
    return this.asyncQuestions.get(AskAnswerLedger.questionKey(sessionName, toolUseId))?.prompt;
  }

  getLatestQuestion(sessionName: string): string | undefined {
    return this.latestQuestionBySession.get(sessionName.trim());
  }

  clear(): void {
    this.outcomes.clear();
    this.answered.clear();
    this.latestQuestionBySession.clear();
    this.latestQuestionBindingBySession.clear();
    this.liveProcessQuestions.clear();
    this.asyncQuestions.clear();
    this.failedFallbackToolResults.clear();
    this.answeredByToolResult.clear();
    this.mcpAskQuestions.clear();
    this.liveQuestions.clear();
    this.cancelledQuestions.clear();
  }
}

function evictOldest<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKED) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}
