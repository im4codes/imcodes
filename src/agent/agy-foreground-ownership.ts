import { withTimeoutOutcome } from '../util/timeout-outcome.js';
import {
  extractAgyInteractiveAnswerPayload,
  isAgyTranscriptFailureStatus,
  type AgyTranscriptCursor,
  type AgyTranscriptRow,
} from './agy-transcript-bridge.js';
import { isAgySubagentTool, isAgyInteractiveTool } from './agy-subagents.js';
import {
  collapseWhitespace,
  countUserRequestTags,
  isAgyNativeMessageWakeup,
  isNonSubagentToolFallbackRow,
  isOwnActiveTurnBackgroundTask,
  isTerminalForegroundRow,
  matchAskQuestionAnswerPayload,
  matchDeferredBody,
  matchPlainBody,
  matchSingleWrappedBody,
  parseNativeInputEnvelopes,
  promptMatchTargets,
  promptMatchesBoundCompanionBody,
  type BoundMatchablePrompt,
  type PromptAlias,
} from './agy-foreground-matching.js';

export {
  isAgyNativeMessageWakeup,
  isOwnActiveTurnBackgroundTask,
  isTerminalForegroundRow,
};

function normalizeTranscriptCursor(cursor?: AgyTranscriptCursor | number): AgyTranscriptCursor | undefined {
  if (cursor === undefined) return undefined;
  return typeof cursor === 'number' ? { incarnation: 'unscoped', byteOffset: cursor } : cursor;
}

// A failure deadline, NOT a grace period for ordering or content deduplication.
export const NATIVE_OUTPUT_DEADLINE_MS = 60_000;
const NON_SUBAGENT_TOOL_SETTLE_GRACE_MS = 2_000;
const MAX_DEFERRED_INTERACTIVE_PROMPTS = 16;

interface Prompt extends BoundMatchablePrompt {
  generation: number;
  inputStep?: number;
  bindSeq?: number;
  output?: AgyTranscriptRow;
  lastResponse?: AgyTranscriptRow;
  lastResponseAt?: number;
  terminalError?: AgyTranscriptRow;
  settling?: boolean;
  settlingSince?: number;
  timedOut?: boolean;
  ready: Promise<void>;
  resolve: () => void;
}

interface DeferredInteractivePrompt {
  text: string;
  normText: string;
  tagCount: number;
  aliases?: PromptAlias[];
}

/** Captured outbound RPC -> explicit native input -> native response. ACP
 * parent text has no turn id, so async owners must not guess from body text. */
export class AgyForegroundOwnership {
  authoritative = false;
  private prompts = new Map<number, Prompt>();
  private lane?: number;
  private retainedLane?: Prompt;
  private lastBoundGeneration = 0;
  private bindSeq = 0;
  private latestBound?: { generation: number; bindSeq: number };
  private latestBindSeq = 0;
  private turnStartGeneration?: number;
  private continuationWatermark?: AgyTranscriptCursor;
  // A completed interactive response can leave the native question open after
  // its ACP RPC and local turn have both ended. Only the next fresh prompt may
  // inherit this anchor, and only until an explicit input or peer wakeup.
  private interactiveAnchor?: number;
  private interactiveResume?: { generation: number; afterStep: number; invalidated: boolean };
  // Steered prompts registered during an interactive turn may be buffered by agy
  // behind an open ask_question and drain as USER_INPUT in the next turn.
  private deferredInteractivePrompts: DeferredInteractivePrompt[] = [];
  private lastObservedStep = -1;
  private unownedTerminalError?: AgyTranscriptRow;
  private stateChangeResolve?: () => void;
  private stateChangePromise?: Promise<void>;
  latest?: { generation: number; row: AgyTranscriptRow };
  constructor(private deadlineMs = NATIVE_OUTPUT_DEADLINE_MS) {}

  private getStateChangePromise(): Promise<void> {
    if (!this.stateChangePromise) {
      this.stateChangePromise = new Promise<void>(resolve => {
        this.stateChangeResolve = resolve;
      });
    }
    return this.stateChangePromise;
  }

  private notifyStateChange(): void {
    const resolve = this.stateChangeResolve;
    this.stateChangeResolve = undefined;
    this.stateChangePromise = undefined;
    resolve?.();
  }

  beginTurn(): void {
    this.latest = undefined;
    this.latestBound = undefined;
    this.latestBindSeq = 0;
    this.retainedLane?.resolve();
    this.retainedLane = undefined;
    this.turnStartGeneration = undefined;
    this.continuationWatermark = undefined;
    this.interactiveResume = undefined;
    if (this.interactiveAnchor === undefined) {
      this.deferredInteractivePrompts = [];
    }
    this.unownedTerminalError = undefined;
    this.notifyStateChange();
  }

  register(
    generation: number,
    text: string,
    shareActiveTurn = false,
    continuationCursor?: AgyTranscriptCursor | number,
    companionAliases?: readonly string[],
  ): void {
    let resolve!: () => void;
    const ready = new Promise<void>(r => { resolve = r; });
    const hasIncompletePrompt = [...this.prompts.values()].some(p => !p.output && !p.timedOut)
      || Boolean(this.retainedLane && !this.retainedLane.output && !this.retainedLane.timedOut);
    const startsFreshForegroundTurn = !shareActiveTurn || !hasIncompletePrompt;
    if (startsFreshForegroundTurn || this.turnStartGeneration === undefined) {
      this.turnStartGeneration = generation;
    }
    if (startsFreshForegroundTurn) {
      if (this.interactiveAnchor !== undefined) {
        this.interactiveResume = {
          generation,
          afterStep: Math.max(this.interactiveAnchor, this.lastObservedStep),
          invalidated: false,
        };
        this.interactiveAnchor = undefined;
      } else {
        this.interactiveResume = undefined;
        this.deferredInteractivePrompts = [];
      }
    }
    if (shareActiveTurn) {
      // A shared-turn continuation (e.g., ask_question answer or mid-turn steer)
      // invalidates any earlier pending interactive/tool response as a terminal candidate.
      for (const existing of this.prompts.values()) {
        if (!existing.output && existing.lastResponse?.tool_calls?.length) {
          existing.lastResponse = undefined;
        }
      }
      if (this.retainedLane && !this.retainedLane.output && this.retainedLane.lastResponse?.tool_calls?.length) {
        this.retainedLane.lastResponse = undefined;
      }
    }
    const nextWatermark = normalizeTranscriptCursor(continuationCursor);
    if (startsFreshForegroundTurn) {
      this.continuationWatermark = nextWatermark;
    } else if (nextWatermark) {
      this.continuationWatermark = !this.continuationWatermark || this.continuationWatermark.incarnation !== nextWatermark.incarnation
        ? nextWatermark
        : {
            incarnation: nextWatermark.incarnation,
            byteOffset: Math.max(this.continuationWatermark.byteOffset, nextWatermark.byteOffset),
          };
    }
    const normText = collapseWhitespace(text);
    const tagCount = countUserRequestTags(text);
    const aliases = companionAliases
      ?.map(alias => ({
        text: alias,
        normText: collapseWhitespace(alias),
        tagCount: countUserRequestTags(alias),
      }))
      .filter(a => a.text.length > 0 && a.text !== text && a.normText.length > 0);
    this.prompts.set(generation, {
      generation,
      text,
      normText,
      tagCount,
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ready,
      resolve,
    });
  }

  private activeLanePrompt(): Prompt | undefined {
    if (this.lane !== undefined) return this.prompts.get(this.lane);
    return this.retainedLane;
  }

  hasActiveLane(): boolean {
    const prompt = this.activeLanePrompt();
    return Boolean(prompt && prompt.inputStep !== undefined && !prompt.output && !prompt.timedOut);
  }

  hasBoundInput(generation: number): boolean {
    return this.prompts.get(generation)?.inputStep !== undefined;
  }

  /** True when the current foreground turn has an unbound prompt and no active bound lane. */
  hasUnboundForegroundPrompt(): boolean {
    if (this.turnStartGeneration === undefined || this.activeLanePrompt()) return false;
    return [...this.prompts.values()].some(
      p => p.generation >= this.turnStartGeneration! && p.inputStep === undefined && !p.output && !p.timedOut,
    );
  }

  private currentTurnBoundLeader(): { generation: number; bindSeq: number } | undefined {
    if (!this.latestBound) return undefined;
    if (this.turnStartGeneration !== undefined && this.latestBound.generation < this.turnStartGeneration) {
      return undefined;
    }
    return this.latestBound;
  }

  hasBoundSuccessor(generation: number): boolean {
    const leader = this.currentTurnBoundLeader();
    if (leader) {
      if (leader.generation === generation) return false;
      const prompt = this.prompts.get(generation);
      if (prompt?.bindSeq !== undefined) {
        return leader.bindSeq > prompt.bindSeq;
      }
      return leader.generation > generation;
    }
    return this.lastBoundGeneration > generation;
  }

  resolveAggregateGeneration(fallbackGeneration: number): number {
    const leader = this.currentTurnBoundLeader();
    if (leader && this.prompts.has(leader.generation)) {
      return leader.generation;
    }
    if (this.lastBoundGeneration > 0 && this.prompts.has(this.lastBoundGeneration)) {
      return this.lastBoundGeneration;
    }
    return fallbackGeneration;
  }

  private boundCompanionCandidates(): Prompt[] {
    const candidates: Prompt[] = [];
    const active = this.activeLanePrompt();
    if (active && active.inputStep !== undefined && !active.output && !active.timedOut && active.text) {
      candidates.push(active);
    }
    for (const p of this.prompts.values()) {
      if (p !== active && p.inputStep !== undefined && !p.output && !p.timedOut && p.text) {
        candidates.push(p);
      }
    }
    if (
      this.retainedLane
      && !candidates.includes(this.retainedLane)
      && this.retainedLane.inputStep !== undefined
      && !this.retainedLane.output
      && !this.retainedLane.timedOut
      && this.retainedLane.text
    ) {
      candidates.push(this.retainedLane);
    }
    return candidates;
  }

  private findBoundCompanionPrompt(candidateBody: string | undefined, isPlain: boolean): Prompt | undefined {
    if (!candidateBody) return undefined;
    const candidates = this.boundCompanionCandidates();
    if (candidates.length === 0) return undefined;
    return candidates.find(p => promptMatchesBoundCompanionBody(p, candidateBody, isPlain));
  }

  private matchAndConsumeDeferredPrompts(candidateBody: string, normBody: string, isPlain: boolean): boolean {
    if (this.deferredInteractivePrompts.length === 0 || !normBody) return false;
    const matched = matchDeferredBody(candidateBody, this.deferredInteractivePrompts, isPlain);
    if (matched.length === 0) return false;
    const consumed = new Set(matched.map(entry => entry.prompt));
    this.deferredInteractivePrompts = this.deferredInteractivePrompts.filter(entry => !consumed.has(entry));
    return true;
  }

  private matchAndConsumeDeferredEnvelope(content: string, normRaw: string): boolean {
    if (this.deferredInteractivePrompts.length === 0 || !normRaw) return false;
    const envelopes = parseNativeInputEnvelopes(content);
    if (envelopes.kind === 'invalid') return false;
    const matched = new Set<DeferredInteractivePrompt>();
    const remaining = () => this.deferredInteractivePrompts.filter(entry => !matched.has(entry));
    for (const body of envelopes.bodies) {
      const pool = remaining();
      if (pool.length === 0) return false;
      const hits = matchDeferredBody(body, pool, envelopes.kind === 'plain');
      if (hits.length === 0) return false;
      for (const hit of hits) matched.add(hit.prompt);
    }
    if (matched.size === 0) return false;
    this.deferredInteractivePrompts = this.deferredInteractivePrompts.filter(entry => !matched.has(entry));
    return true;
  }

  private advanceForDeferredInput(stepIndex: number): boolean {
    const active = this.activeLanePrompt();
    if (active && active.inputStep !== undefined && !active.output && !active.timedOut) {
      active.inputStep = Math.max(active.inputStep, stepIndex);
      if (active.lastResponse && active.lastResponse.step_index <= active.inputStep) {
        active.lastResponse = undefined;
        active.lastResponseAt = undefined;
      }
      return true;
    }
    const resume = this.activeInteractiveResume();
    if (resume) {
      resume.afterStep = Math.max(resume.afterStep, stepIndex);
      return true;
    }
    if (this.interactiveAnchor !== undefined) {
      return true;
    }
    return false;
  }

  private bindMatchedPrompt(prompt: Prompt, inputStep: number, boundBody: string): void {
    this.lane = prompt.generation;
    prompt.inputStep = inputStep;
    if (boundBody) {
      this.interactiveResume = undefined;
      prompt.boundBody = boundBody;
      prompt.boundNormBody = collapseWhitespace(boundBody);
    }
    prompt.bindSeq = ++this.bindSeq;
    this.latestBound = { generation: prompt.generation, bindSeq: prompt.bindSeq };
    this.lastBoundGeneration = Math.max(this.lastBoundGeneration, prompt.generation);
    if (this.retainedLane && this.retainedLane.generation !== prompt.generation) {
      const superseded = this.retainedLane;
      this.retainedLane = undefined;
      superseded.resolve();
    }
  }

  private clearActiveLane(): void {
    this.lane = undefined;
    if (this.retainedLane) {
      const superseded = this.retainedLane;
      this.retainedLane = undefined;
      superseded.resolve();
    }
  }

  private getTurnLatest(): { generation: number; row: AgyTranscriptRow } | undefined {
    if (!this.latest) return undefined;
    const turnFloor = this.turnStartGeneration ?? 0;
    if (this.latest.generation < turnFloor) return undefined;
    const leader = this.currentTurnBoundLeader();
    if (leader && this.latest.generation !== leader.generation) return undefined;
    return this.latest;
  }

  private getAdoptableLane(generation: number): Prompt | undefined {
    if (this.hasBoundSuccessor(generation)) return undefined;
    if (
      this.retainedLane
      && this.retainedLane.generation < generation
      && !this.retainedLane.output
      && !this.retainedLane.timedOut
    ) {
      return this.retainedLane;
    }
    const active = this.lane !== undefined ? this.prompts.get(this.lane) : undefined;
    if (
      active
      && active.generation < generation
      && active.inputStep !== undefined
      && !active.output
      && !active.timedOut
    ) {
      return active;
    }
    for (const candidate of this.prompts.values()) {
      if (
        candidate.generation < generation
        && candidate.inputStep !== undefined
        && !candidate.output
        && !candidate.timedOut
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  private activeInteractiveResume(): { generation: number; afterStep: number; invalidated: boolean } | undefined {
    const resume = this.interactiveResume;
    if (!resume || resume.invalidated) return undefined;
    const prompt = this.prompts.get(resume.generation);
    if (!prompt || prompt.output || prompt.timedOut) return undefined;
    return resume;
  }

  private activeBackgroundTaskAfterStep(): number | undefined {
    const resume = this.activeInteractiveResume();
    if (resume) return resume.afterStep;
    const prompt = this.activeLanePrompt();
    if (prompt && prompt.inputStep !== undefined && !prompt.output && !prompt.timedOut) {
      return prompt.inputStep;
    }
    return undefined;
  }

  isNativeMessageWakeup(row: AgyTranscriptRow, conversationId?: string): boolean {
    return isAgyNativeMessageWakeup(row, conversationId, this.activeBackgroundTaskAfterStep());
  }

  hasInteractiveContinuation(): boolean {
    return this.interactiveAnchor !== undefined;
  }

  clearInteractiveAnchor(): void {
    this.interactiveAnchor = undefined;
  }

  isBehindContinuationWatermark(cursorOrByteEnd?: AgyTranscriptCursor | number): boolean {
    const watermark = this.continuationWatermark;
    const cursor = normalizeTranscriptCursor(cursorOrByteEnd);
    if (!watermark || !cursor) return false;
    return cursor.incarnation === watermark.incarnation && cursor.byteOffset <= watermark.byteOffset;
  }

  /** A stale or preempted inferred lane must not publish foreground prose. */
  suppressUnownedContinuationRow(row: AgyTranscriptRow): boolean {
    if (!this.interactiveResume) {
      // beginTurn() has run, but we may still be draining old rows before
      // registering the outbound prompt. Do not fill the new turn's buffer.
      return this.interactiveAnchor !== undefined && this.turnStartGeneration === undefined;
    }
    const resumePrompt = this.prompts.get(this.interactiveResume.generation);
    if (resumePrompt && (resumePrompt.output || resumePrompt.timedOut)) {
      // The prompt owning interactiveResume has already completed; do not
      // suppress subsequent reactive steps before releaseTurn().
      return false;
    }
    const prompt = resumePrompt ?? this.retainedLane;
    return prompt?.lastResponse !== row && prompt?.output !== row;
  }

  private invalidateInteractiveContinuation(): void {
    this.interactiveAnchor = undefined;
    this.deferredInteractivePrompts = [];
    const resume = this.interactiveResume;
    if (!resume || resume.invalidated) return;
    resume.invalidated = true;
    const prompt = this.prompts.get(resume.generation) ?? this.retainedLane;
    if (!prompt || prompt.generation !== resume.generation || prompt.output) return;
    // Inference is not a matched USER_INPUT. Discard even a previously
    // observed tool candidate so settle() cannot later publish foreign output.
    prompt.inputStep = undefined;
    prompt.lastResponse = undefined;
    prompt.lastResponseAt = undefined;
    if (this.latestBound?.generation === resume.generation) this.latestBound = undefined;
    if (this.lane === resume.generation || this.retainedLane?.generation === resume.generation) {
      this.clearActiveLane();
    }
    this.notifyStateChange();
  }

  private recordLatest(prompt: Prompt, row: AgyTranscriptRow): void {
    const seq = prompt.bindSeq ?? 0;
    if (!this.latest || seq > this.latestBindSeq || (seq === this.latestBindSeq && prompt.generation >= this.latest.generation)) {
      this.latest = { generation: prompt.generation, row };
      this.latestBindSeq = seq;
      this.interactiveAnchor = isTerminalForegroundRow(row) && row.tool_calls?.some(
        call => typeof call?.name === 'string' && isAgyInteractiveTool(call.name),
      ) ? row.step_index : undefined;
    }
  }

  private attributeLastResponse(prompt: Prompt, allowNonSubagentToolFallback = false): AgyTranscriptRow | undefined {
    prompt.settling = true;
    prompt.settlingSince ??= Date.now();
    if (
      !prompt.output
      && prompt.lastResponse
      && (isTerminalForegroundRow(prompt.lastResponse)
        || (allowNonSubagentToolFallback && isNonSubagentToolFallbackRow(prompt.lastResponse)))
    ) {
      prompt.output = prompt.lastResponse;
      this.recordLatest(prompt, prompt.output);
      if (this.lane === prompt.generation) this.lane = undefined;
      if (this.retainedLane?.generation === prompt.generation) this.retainedLane = undefined;
      prompt.resolve();
      this.notifyStateChange();
    }
    return prompt.output;
  }

  observe(row: AgyTranscriptRow, cursorOrByteEnd?: AgyTranscriptCursor | number, conversationId?: string): boolean {
    const previousObservedStep = this.lastObservedStep;
    this.lastObservedStep = Math.max(this.lastObservedStep, row.step_index);
    const cursor = normalizeTranscriptCursor(cursorOrByteEnd);
    const resume = this.activeInteractiveResume();
    const watermark = this.continuationWatermark;
    const explicitInput = row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT';
    const peerWakeup = this.isNativeMessageWakeup(row, conversationId);
    const askAnswerPayload = extractAgyInteractiveAnswerPayload(row);
    // An ask_question GENERIC(DONE) answer row can be allocated with an earlier
    // step_index than an intervening notification and written later at a newer
    // byteOffset. Validate it against continuationWatermark before any
    // step_index gate so Incident #1/#2/#3 bind reliably.
    if (askAnswerPayload) {
      if (watermark && !cursor) return false;
      if (this.isBehindContinuationWatermark(cursor)) return false;
      const unbound = [...this.prompts.values()].filter(p => p.inputStep === undefined && p.text);
      const matched = matchAskQuestionAnswerPayload(askAnswerPayload, unbound);
      if (matched.length > 0) {
        const bindStep = Math.max(row.step_index, previousObservedStep);
        for (const entry of matched) {
          this.bindMatchedPrompt(entry.prompt, bindStep, entry.boundBody);
        }
        this.notifyStateChange();
      }
      return false;
    }
    if (resume && row.step_index <= resume.afterStep) return false;
    if (resume && cursor && watermark && cursor.incarnation === watermark.incarnation && cursor.byteOffset <= watermark.byteOffset) {
      // A previously unseen input/peer boundary may have been appended between
      // the preflight drain and the cursor snapshot. It cannot bind this RPC,
      // but must still revoke the inferred continuation before a later row.
      if (explicitInput) {
        const content = row.content ?? '';
        const normRaw = collapseWhitespace(content);
        if (!this.matchAndConsumeDeferredEnvelope(content, normRaw)) {
          this.invalidateInteractiveContinuation();
        }
      } else if (peerWakeup) {
        this.invalidateInteractiveContinuation();
      }
      return false;
    }
    if (explicitInput) {
      const content = row.content ?? '';
      let unbound = [...this.prompts.values()].filter(p => p.inputStep === undefined && p.text);
      const normRaw = collapseWhitespace(content);

      // 1. Direct raw payload fidelity (exact, trimmed, or whitespace-normalized full equality).
      if (content && normRaw && unbound.length > 0) {
        const exactRaw = unbound.find(p =>
          promptMatchTargets(p).some(t => t.normText.length > 0 && (content === t.text || content.trim() === t.text.trim())),
        ) ?? unbound.find(p =>
          promptMatchTargets(p).some(t => t.normText.length > 0 && normRaw === t.normText),
        );
        if (exactRaw) {
          this.interactiveAnchor = undefined;
          this.bindMatchedPrompt(exactRaw, row.step_index, content);
          this.notifyStateChange();
          return false;
        }
      }

      // 2. Parse single/coalesced wrapped <USER_REQUEST> envelopes or plain text.
      const envelopes = content ? parseNativeInputEnvelopes(content) : { kind: 'invalid' as const, bodies: [] };
      if (envelopes.kind === 'invalid') {
        if (this.findBoundCompanionPrompt(content, true)) {
          this.invalidateInteractiveContinuation();
          return false;
        }
        this.invalidateInteractiveContinuation();
        this.clearActiveLane();
        this.notifyStateChange();
        return false;
      }

      if (envelopes.kind === 'wrapped') {
        let stateChanged = false;
        let matchedCurrent = false;
        let matchedDeferred = false;
        let matchedCompanion = false;
        let unmatchedForeign = false;
        for (const body of envelopes.bodies) {
          unbound = unbound.filter(p => p.inputStep === undefined);
          const matched = unbound.length > 0 ? matchSingleWrappedBody(body, unbound) : [];
          if (matched.length > 0) {
            for (const entry of matched) {
              this.bindMatchedPrompt(entry.prompt, row.step_index, entry.boundBody);
            }
            matchedCurrent = true;
            stateChanged = true;
          } else if (this.findBoundCompanionPrompt(body, false)) {
            matchedCompanion = true;
          } else if (this.matchAndConsumeDeferredPrompts(body, collapseWhitespace(body), false)) {
            matchedDeferred = true;
            stateChanged = true;
          } else {
            unmatchedForeign = true;
          }
        }
        if (unmatchedForeign) {
          this.invalidateInteractiveContinuation();
          this.clearActiveLane();
          stateChanged = true;
        } else if (matchedCurrent) {
          this.interactiveAnchor = undefined;
        } else if (matchedDeferred) {
          if (!this.advanceForDeferredInput(row.step_index)) {
            this.invalidateInteractiveContinuation();
            this.clearActiveLane();
          }
        } else if (matchedCompanion) {
          this.interactiveAnchor = undefined;
          if (this.interactiveResume) this.interactiveResume.invalidated = true;
        }
        if (stateChanged) this.notifyStateChange();
        return false;
      }

      // envelopes.kind === 'plain'
      const matchedPlain = normRaw && unbound.length > 0 ? matchPlainBody(content, normRaw, unbound) : [];
      if (matchedPlain.length > 0) {
        this.interactiveAnchor = undefined;
        for (const entry of matchedPlain) {
          this.bindMatchedPrompt(entry.prompt, row.step_index, entry.boundBody);
        }
        this.notifyStateChange();
        return false;
      }
      if (this.findBoundCompanionPrompt(content, true)) {
        this.interactiveAnchor = undefined;
        if (this.interactiveResume) this.interactiveResume.invalidated = true;
        return false;
      }
      if (this.matchAndConsumeDeferredPrompts(content, normRaw, true)) {
        if (!this.advanceForDeferredInput(row.step_index)) {
          this.invalidateInteractiveContinuation();
          this.clearActiveLane();
        }
        this.notifyStateChange();
        return false;
      }
      this.invalidateInteractiveContinuation();
      this.clearActiveLane();
      this.notifyStateChange();
      return false;
    } else if (row.type === 'USER_INPUT') {
      const prompt = this.activeLanePrompt();
      if (prompt && !prompt.output && prompt.lastResponse?.tool_calls?.length) {
        prompt.lastResponse = undefined;
        prompt.lastResponseAt = undefined;
      }
      return false;
    } else if (peerWakeup) {
      this.invalidateInteractiveContinuation();
      const prompt = this.activeLanePrompt();
      if (!prompt || prompt.output) {
        this.lane = undefined;
        this.retainedLane = undefined;
      }
      return false;
    } else if (row.type === 'SYSTEM_ERROR' || row.type === 'ERROR_MESSAGE' || (row.type !== 'GENERIC' && isAgyTranscriptFailureStatus(row.status))) {
      if (row.step_index > previousObservedStep && !this.isBehindContinuationWatermark(cursor)) {
        if (row.type !== 'ERROR_MESSAGE') {
          this.interactiveAnchor = undefined;
        }
        if (row.type === 'SYSTEM_ERROR' || row.type === 'ERROR_MESSAGE') {
          const prompt = this.activeLanePrompt();
          if (prompt && prompt.inputStep !== undefined && !prompt.output && row.step_index > prompt.inputStep) {
            prompt.terminalError = row;
            this.notifyStateChange();
          } else if (this.turnStartGeneration !== undefined) {
            this.unownedTerminalError = row;
            this.notifyStateChange();
          }
        }
      }
      return false;
    } else if (row.type === 'PLANNER_RESPONSE') {
      if (
        row.step_index > previousObservedStep
        && !this.isBehindContinuationWatermark(cursor)
        && !isAgyTranscriptFailureStatus(row.status)
        && this.unownedTerminalError
        && row.step_index > this.unownedTerminalError.step_index
      ) {
        this.unownedTerminalError = undefined;
      }
      let prompt = this.activeLanePrompt();
      if (resume && watermark && !cursor) return false;
      if (!prompt && resume && !resume.invalidated) {
        const candidates = [...this.prompts.values()].filter(p => !p.output && !p.timedOut);
        const candidate = candidates[0];
        if (candidates.length === 1 && candidate.generation === resume.generation && candidate.inputStep === undefined) {
          this.bindMatchedPrompt(candidate, resume.afterStep, '');
          prompt = candidate;
        }
      }
      if (!prompt || prompt.inputStep === undefined || row.step_index <= prompt.inputStep) {
        if (
          !prompt
          && !resume
          && row.step_index > previousObservedStep
          && (!row.status || row.status === 'DONE')
          && !this.isBehindContinuationWatermark(cursor)
        ) {
          const hasInteractiveTool = !row.tool_calls?.some(call => typeof call?.name === 'string' && isAgySubagentTool(call.name))
            && Boolean(row.tool_calls?.some(call => typeof call?.name === 'string' && isAgyInteractiveTool(call.name)));
          if (hasInteractiveTool) {
            this.interactiveAnchor = row.step_index;
          } else if (
            this.interactiveAnchor !== undefined
            && row.step_index > this.interactiveAnchor
          ) {
            this.interactiveAnchor = undefined;
          }
        }
        return false;
      }
      if (
        row.tool_calls?.length
        && cursor
        && this.continuationWatermark
        && cursor.incarnation === this.continuationWatermark.incarnation
        && cursor.byteOffset <= this.continuationWatermark.byteOffset
      ) {
        return false;
      }
      if (
        !isAgyTranscriptFailureStatus(row.status)
        && !this.isBehindContinuationWatermark(cursor)
        && prompt.terminalError
        && row.step_index > prompt.terminalError.step_index
      ) {
        prompt.terminalError = undefined;
      }
      prompt.lastResponse = row;
      prompt.lastResponseAt = Date.now();
      if (!row.tool_calls?.length || (prompt.settling && isTerminalForegroundRow(row))) {
        prompt.output = row;
        this.recordLatest(prompt, prompt.output);
        if (this.lane === prompt.generation) this.lane = undefined;
        if (this.retainedLane?.generation === prompt.generation) this.retainedLane = undefined;
        prompt.resolve();
        this.notifyStateChange();
        return true;
      }
      if (prompt.settling) {
        this.notifyStateChange();
      }
      return false;
    }
    return false;
  }

  getTerminalError(generation: number): AgyTranscriptRow | undefined {
    return this.prompts.get(generation)?.terminalError ?? this.unownedTerminalError;
  }

  settle(generation: number): AgyTranscriptRow | undefined {
    const prompt = this.prompts.get(generation);
    if (!prompt) return undefined;
    prompt.settling = true;
    prompt.settlingSince ??= Date.now();
    if (prompt.terminalError && !prompt.output && !prompt.lastResponse) {
      return undefined;
    }
    if (prompt.inputStep !== undefined || prompt.output) {
      return this.attributeLastResponse(prompt);
    }
    const turnLatest = this.getTurnLatest();
    if (turnLatest) return turnLatest.row;
    const adoptable = this.getAdoptableLane(generation);
    return adoptable ? this.attributeLastResponse(adoptable) : undefined;
  }

  async output(generation: number): Promise<AgyTranscriptRow | undefined> {
    const endAt = Number.isFinite(this.deadlineMs) && this.deadlineMs > 0
      ? Date.now() + this.deadlineMs
      : undefined;
    while (true) {
      const prompt = this.prompts.get(generation);
      if (!prompt) return undefined;
      if (prompt.output) return prompt.output;
      if (this.hasBoundSuccessor(generation)) return undefined;
      if (prompt.settling && (prompt.terminalError || (prompt.inputStep === undefined && this.unownedTerminalError))) {
        return undefined;
      }
      if (prompt.inputStep === undefined) {
        const turnLatest = this.getTurnLatest();
        if (turnLatest) return turnLatest.row;
      }
      const adoptable = prompt.inputStep === undefined ? this.getAdoptableLane(generation) : undefined;
      const graceCandidate = prompt.inputStep !== undefined ? prompt : adoptable;
      const gracePeriodMs = Number.isFinite(this.deadlineMs) && this.deadlineMs > 0
        ? Math.min(NON_SUBAGENT_TOOL_SETTLE_GRACE_MS, this.deadlineMs)
        : NON_SUBAGENT_TOOL_SETTLE_GRACE_MS;
      const graceEndAt = graceCandidate?.settling
        && graceCandidate.inputStep !== undefined
        && isNonSubagentToolFallbackRow(graceCandidate.lastResponse)
        ? Math.max(graceCandidate.settlingSince ?? Date.now(), graceCandidate.lastResponseAt ?? 0) + gracePeriodMs
        : undefined;
      const stateWait = this.getStateChangePromise();
      const waitPromise = adoptable
        ? Promise.race([prompt.ready, adoptable.ready, stateWait])
        : Promise.race([prompt.ready, stateWait]);
      const now = Date.now();
      const remainingDeadlineMs = endAt === undefined ? this.deadlineMs : endAt - now;
      const remainingGraceMs = graceEndAt === undefined ? undefined : Math.max(0, graceEndAt - now);
      const waitMs = remainingGraceMs === undefined
        ? remainingDeadlineMs
        : Number.isFinite(remainingDeadlineMs)
          ? Math.min(remainingDeadlineMs, remainingGraceMs)
          : remainingGraceMs;
      const timedOut = waitMs <= 0 && (endAt !== undefined || graceEndAt !== undefined)
        ? true
        : (await withTimeoutOutcome(waitPromise, waitMs)).timedOut;
      if (timedOut) {
        const current = this.prompts.get(generation);
        if (!current) return undefined;
        if (current.output) return current.output;
        if (this.hasBoundSuccessor(generation)) return undefined;
        const settledNow = Date.now();
        const activeCandidate = current.inputStep !== undefined ? current : adoptable;
        if (
          graceEndAt !== undefined
          && activeCandidate?.settling
          && activeCandidate.inputStep !== undefined
          && isNonSubagentToolFallbackRow(activeCandidate.lastResponse)
        ) {
          const latestGraceEndAt = Math.max(activeCandidate.settlingSince ?? settledNow, activeCandidate.lastResponseAt ?? 0) + gracePeriodMs;
          if (settledNow >= latestGraceEndAt) {
            return this.attributeLastResponse(activeCandidate, true);
          }
          if (endAt === undefined || settledNow < endAt) {
            continue;
          }
        }
        if (endAt !== undefined && settledNow < endAt) {
          continue;
        }
        if (
          current.inputStep !== undefined
          && (isTerminalForegroundRow(current.lastResponse) || isNonSubagentToolFallbackRow(current.lastResponse))
        ) {
          return this.attributeLastResponse(current, true);
        }
        if (current.inputStep === undefined) {
          const settled = this.settle(generation);
          if (settled) return settled;
          if (adoptable && isNonSubagentToolFallbackRow(adoptable.lastResponse)) {
            return this.attributeLastResponse(adoptable, true);
          }
        }
        current.timedOut = true;
        if (this.interactiveResume?.generation === generation) this.invalidateInteractiveContinuation();
        if (adoptable) {
          adoptable.timedOut = true;
          if (this.lane === adoptable.generation) this.lane = undefined;
          if (this.retainedLane?.generation === adoptable.generation) {
            this.retainedLane = undefined;
            adoptable.resolve();
          }
        }
        return undefined;
      }
    }
  }

  release(generation: number): void {
    const prompt = this.prompts.get(generation);
    this.prompts.delete(generation);
    if (this.prompts.size === 0) {
      this.lane = undefined;
      this.retainedLane?.resolve();
      this.retainedLane = undefined;
      this.notifyStateChange();
      return;
    }
    if (this.lane === generation) {
      const hasPendingLaterUnboundPrompt = [...this.prompts.values()].some(
        p => p.generation > generation && p.inputStep === undefined && !p.output && !p.timedOut,
      );
      if (
        prompt
        && prompt.inputStep !== undefined
        && !prompt.output
        && !prompt.timedOut
        && !this.hasBoundSuccessor(generation)
        && hasPendingLaterUnboundPrompt
      ) {
        // Keep the live bound lane reachable for an absorbed successor within the same
        // turn if this prompt's RPC releases before the native PLANNER_RESPONSE lands.
        this.retainedLane = prompt;
      }
      this.lane = undefined;
    }
    this.notifyStateChange();
  }

  releaseTurn(): void {
    if (this.interactiveAnchor !== undefined) {
      const newlyDeferred: DeferredInteractivePrompt[] = [];
      for (const prompt of this.prompts.values()) {
        if (
          prompt.inputStep === undefined
          && !prompt.output
          && !prompt.timedOut
          && prompt.text
          && prompt.normText
        ) {
          newlyDeferred.push({
            text: prompt.text,
            normText: prompt.normText,
            tagCount: prompt.tagCount ?? countUserRequestTags(prompt.text),
            ...(prompt.aliases ? { aliases: prompt.aliases } : {}),
          });
        }
      }
      if (newlyDeferred.length > 0) {
        const combined = [...this.deferredInteractivePrompts, ...newlyDeferred];
        this.deferredInteractivePrompts = combined.length > MAX_DEFERRED_INTERACTIVE_PROMPTS
          ? combined.slice(combined.length - MAX_DEFERRED_INTERACTIVE_PROMPTS)
          : combined;
      }
    } else {
      this.deferredInteractivePrompts = [];
    }
    for (const prompt of this.prompts.values()) prompt.resolve();
    this.retainedLane?.resolve();
    this.prompts.clear();
    this.lane = undefined;
    this.retainedLane = undefined;
    this.lastBoundGeneration = 0;
    this.latestBound = undefined;
    this.latestBindSeq = 0;
    this.turnStartGeneration = undefined;
    this.continuationWatermark = undefined;
    this.interactiveResume = undefined;
    this.unownedTerminalError = undefined;
    this.latest = undefined;
    this.notifyStateChange();
  }

  clear(): void {
    this.releaseTurn();
    this.interactiveAnchor = undefined;
    this.deferredInteractivePrompts = [];
    this.lastObservedStep = -1;
    this.authoritative = false;
  }
}
