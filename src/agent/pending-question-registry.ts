/**
 * Provider-agnostic registry for interactive AskUserQuestion pauses.
 *
 * Different transport SDKs expose a "the model is asking the user something"
 * hook differently (claude-code-sdk: `canUseTool`; others: elicitation/approval
 * callbacks). What they share is the SHAPE of the interaction:
 *
 *   1. The hook is awaited — return a promise to PAUSE the model.
 *   2. The promise resolves when the user answers, or falls back after a wait
 *      window (so the model never hangs forever).
 *   3. The answer is delivered out-of-band (the daemon's `ask.answer` →
 *      `answerPendingQuestion`).
 *
 * This class owns that lifecycle (per session): pending promise, timeout, abort,
 * idempotent settle, and teardown release. The provider only supplies its own
 * result type `R` and the concrete result values (e.g. an SDK PermissionResult).
 *
 * To add interactive questions to a new provider:
 *   private questions = new PendingQuestionRegistry<MyResult>();
 *   // in the ask/permission hook:
 *   return this.questions.wait(sessionId, { timeoutMs, fallback, signal });
 *   // expose the daemon-facing answer entrypoint:
 *   answerPendingQuestion(sessionId, answer) {
 *     return this.questions.resolve(sessionId, mapAnswerToResult(answer));
 *   }
 *   // on session end / disconnect:
 *   this.questions.release(sessionId);   // or releaseAll()
 */

/** Outcome of attempting to resolve a pending question in place. */
export type ResolvedQuestionStatus = 'resolved' | 'no_pending' | 'mismatch' | 'failed';
export type ResolvedQuestionAsyncStatus = ResolvedQuestionStatus | 'unconfirmed';

export class ExplicitQuestionReplyRejectionError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'ExplicitQuestionReplyRejectionError';
    if (typeof httpStatus === 'number' && Number.isFinite(httpStatus)) {
      this.httpStatus = httpStatus;
    }
  }
}

/**
 * Distinguish an explicit provider/HTTP rejection (safe to restore pending and
 * retry) from ambiguous transport/proxy failures (`ECONNRESET`, `fetch failed`,
 * `AbortError`, `408`, `502`, `503`, `504`, etc.) where OpenCode may already
 * have received and processed the submission.
 */
export function isExplicitQuestionReplyRejection(error: unknown, httpStatus?: number): boolean {
  const effectiveStatus = error instanceof ExplicitQuestionReplyRejectionError
    ? (error.httpStatus ?? httpStatus)
    : httpStatus;
  if (typeof effectiveStatus === 'number' && Number.isFinite(effectiveStatus)) {
    if (effectiveStatus >= 400 && effectiveStatus < 500) {
      return effectiveStatus !== 408;
    }
    return effectiveStatus === 500 || effectiveStatus === 501;
  }
  return error instanceof ExplicitQuestionReplyRejectionError;
}

/**
 * Inspect a full HeyApi / OpenCode SDK response (`{ data, error, response }` or void)
 * and throw either {@link ExplicitQuestionReplyRejectionError} for confirmed
 * provider rejections or a non-explicit error for ambiguous transport/gateway failures.
 */
export function assertOpenCodeQuestionReplySucceeded(
  res: unknown,
  extractHttpStatus: (err: unknown) => number | undefined,
  label: string,
): void {
  if (res === false) {
    throw new ExplicitQuestionReplyRejectionError(`${label} rejected`);
  }
  if (res === null || typeof res !== 'object') return;
  const obj = res as Record<string, unknown>;
  const hasResponseProp = 'response' in obj;
  const respObj = obj.response && typeof obj.response === 'object'
    ? (obj.response as Record<string, unknown>)
    : undefined;
  const respStatus = typeof respObj?.status === 'number' && Number.isFinite(respObj.status)
    ? respObj.status
    : undefined;
  const errStatus = obj.error !== undefined ? extractHttpStatus(obj.error) : undefined;

  // `@opencode-ai/sdk` returns `{ error, request, response: undefined }` when fetch throws before an HTTP response arrives.
  if (hasResponseProp && obj.response === undefined) {
    if (obj.error !== undefined) {
      if (isExplicitQuestionReplyRejection(obj.error, errStatus)) {
        throw new ExplicitQuestionReplyRejectionError(`${label} rejected`, errStatus);
      }
      throw obj.error instanceof Error
        ? obj.error
        : Object.assign(new Error(`${label} transport failed`), { cause: obj.error });
    }
    if (obj.data === false) {
      throw new ExplicitQuestionReplyRejectionError(`${label} rejected`);
    }
    return;
  }

  if (respObj) {
    if (respStatus !== undefined && respStatus >= 400) {
      if (isExplicitQuestionReplyRejection(obj.error, respStatus)) {
        throw new ExplicitQuestionReplyRejectionError(`${label} rejected (HTTP ${respStatus})`, respStatus);
      }
      throw Object.assign(
        new Error(`${label} ambiguous HTTP ${respStatus}`),
        { status: respStatus, ...(obj.error !== undefined ? { cause: obj.error } : {}) },
      );
    }
    if (obj.data === false) {
      throw new ExplicitQuestionReplyRejectionError(`${label} rejected`);
    }
    if (obj.error !== undefined) {
      if (errStatus !== undefined && !isExplicitQuestionReplyRejection(obj.error, errStatus)) {
        throw Object.assign(new Error(`${label} ambiguous error (HTTP ${errStatus})`), { status: errStatus, cause: obj.error });
      }
      throw new ExplicitQuestionReplyRejectionError(`${label} rejected`, errStatus);
    }
    return;
  }

  // Legacy / minimal client mock returning `{ error }` or `{ data: false }` without a `response` field.
  if (obj.data === false) {
    throw new ExplicitQuestionReplyRejectionError(`${label} rejected`);
  }
  if (obj.error !== undefined) {
    if (errStatus !== undefined && !isExplicitQuestionReplyRejection(obj.error, errStatus)) {
      throw Object.assign(new Error(`${label} ambiguous error (HTTP ${errStatus})`), { status: errStatus, cause: obj.error });
    }
    throw new ExplicitQuestionReplyRejectionError(`${label} rejected`, errStatus);
  }
}

export interface ResolvePendingQuestionLateMeta {
  /** False when an external terminal event or session close already ended the original pending question. */
  retryable?: boolean;
}

export interface ResolvePendingQuestionOptions {
  /** Called strictly after claiming the question and BEFORE settling/dispatching to the provider; return false to abort safely. */
  onBeforeSubmit?: () => boolean;
  /** Called later when an unconfirmed (timed-out / ambiguous) provider call settles (`external_terminal` stops retries without forging `accepted`). */
  onLateSettled?: (
    outcome: 'resolved' | 'failed' | 'external_terminal',
    meta?: ResolvePendingQuestionLateMeta,
  ) => void;
  /** Called when a synchronous explicit rejection knows the original pending question is no longer retryable. */
  onSyncNonRetryableFailure?: () => void;
}

/** Daemon-facing contract a provider implements to receive AskUserQuestion answers. */
export interface InteractiveQuestionAnswerer {
  /**
   * Resolve the session's paused AskUserQuestion with the user's answer so the
   * model continues in the same turn. Returns false when nothing was pending
   * (already answered / timed out / never asked) — the caller then delivers the
   * answer some other way (e.g. as an ordinary message).
   */
  answerPendingQuestion(sessionId: string, answer: string, expectedToolUseId?: string): boolean;
  /**
   * Discriminated variant that distinguishes `no_pending` from `mismatch`
   * when an explicit `expectedToolUseId` targets a superseded/different prompt.
   */
  resolvePendingQuestion?(
    sessionId: string,
    answer: string,
    expectedToolUseId?: string,
    options?: Pick<ResolvePendingQuestionOptions, 'onBeforeSubmit'>,
  ): ResolvedQuestionStatus;
  /**
   * Async variant for providers whose question reply performs remote I/O that
   * must confirm acceptance before the daemon acknowledges delivery.
   */
  resolvePendingQuestionAsync?(
    sessionId: string,
    answer: string,
    expectedToolUseId?: string,
    options?: ResolvePendingQuestionOptions,
  ): Promise<ResolvedQuestionAsyncStatus>;
  /** True when the session currently holds an active paused question (optionally matching `expectedToolUseId`). */
  hasPendingQuestion?(sessionId: string, expectedToolUseId?: string): boolean;
}

interface Entry<R> {
  settle: (result: R) => void;
  timer: ReturnType<typeof setTimeout>;
  fallback: R;
  toolUseId?: string;
}

export class PendingQuestionRegistry<R> {
  private readonly pending = new Map<string, Entry<R>>();

  /**
   * Pause for an answer. Returns a promise the SDK hook should return/await.
   * Resolves with the answered result (via {@link resolve}), or `fallback` on
   * timeout / abort / teardown.
   */
  wait(sessionId: string, opts: { timeoutMs: number; fallback: R; signal?: AbortSignal; toolUseId?: string }): Promise<R> {
    // Defensively clear any stale pending for this session so its promise can't
    // leak (a session should only have one open question at a time).
    this.release(sessionId);

    const normalizedToolUseId = typeof opts.toolUseId === 'string' && opts.toolUseId.trim()
      ? opts.toolUseId.trim()
      : undefined;

    return new Promise<R>((resolve) => {
      let settled = false;
      const settle = (result: R) => {
        if (settled) return;
        settled = true;
        const current = this.pending.get(sessionId);
        if (current && current.settle === settle) {
          clearTimeout(current.timer);
          this.pending.delete(sessionId);
        }
        resolve(result);
      };
      const timer = setTimeout(() => settle(opts.fallback), opts.timeoutMs);
      timer.unref?.();
      this.pending.set(sessionId, {
        settle,
        timer,
        fallback: opts.fallback,
        ...(normalizedToolUseId ? { toolUseId: normalizedToolUseId } : {}),
      });
      opts.signal?.addEventListener('abort', () => settle(opts.fallback), { once: true });
    });
  }

  /** True if the session currently has a paused question (optionally matching `expectedToolUseId`). */
  has(sessionId: string, expectedToolUseId?: string): boolean {
    const entry = this.pending.get(sessionId);
    if (!entry) return false;
    const trimmedExpected = typeof expectedToolUseId === 'string' && expectedToolUseId.trim()
      ? expectedToolUseId.trim()
      : undefined;
    if (!trimmedExpected) return true;
    return entry.toolUseId === trimmedExpected;
  }

  /** ToolUseId associated with the active pending question, if any. */
  getPendingToolUseId(sessionId: string): string | undefined {
    return this.pending.get(sessionId)?.toolUseId;
  }

  /**
   * Bind a concrete `toolUseId` onto an already-pending anonymous wait entry
   * (when a provider hook such as `canUseTool` omitted `toolUseID` and the
   * correlated stream `tool_use` frame arrives/claims it).
   */
  bindToolUseId(sessionId: string, toolUseId: string): boolean {
    const entry = this.pending.get(sessionId);
    const trimmed = toolUseId.trim();
    if (!entry || entry.toolUseId || !trimmed) return false;
    entry.toolUseId = trimmed;
    return true;
  }

  /**
   * Resolve the session's pending question, verifying `expectedToolUseId` when
   * provided so an old notification reply cannot settle a different question.
   * When `onBeforeSubmit` returns `false`, leaves the entry untouched and returns `'failed'`.
   */
  resolveIfMatches(
    sessionId: string,
    result: R,
    expectedToolUseId?: string,
    onBeforeSubmit?: () => boolean,
  ): ResolvedQuestionStatus {
    const entry = this.pending.get(sessionId);
    if (!entry) return 'no_pending';
    const trimmedExpected = typeof expectedToolUseId === 'string' && expectedToolUseId.trim()
      ? expectedToolUseId.trim()
      : undefined;
    if (trimmedExpected && entry.toolUseId !== trimmedExpected) {
      return 'mismatch';
    }
    if (onBeforeSubmit && !onBeforeSubmit()) {
      return 'failed';
    }
    entry.settle(result);
    return 'resolved';
  }

  /** Resolve the session's pending question with a concrete result. */
  resolve(sessionId: string, result: R, expectedToolUseId?: string): boolean {
    return this.resolveIfMatches(sessionId, result, expectedToolUseId) === 'resolved';
  }

  /** Resolve the session's pending question (if any) with its fallback. */
  release(sessionId: string): void {
    this.pending.get(sessionId)?.settle(this.pending.get(sessionId)!.fallback);
  }

  /** Release every pending question (e.g. on provider disconnect). */
  releaseAll(): void {
    for (const sessionId of [...this.pending.keys()]) this.release(sessionId);
  }
}
