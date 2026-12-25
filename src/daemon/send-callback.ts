/**
 * Async external webhook callback watcher & HTTP POST dispatcher for `imcodes send --callback`.
 *
 * Registration is 100% synchronous and non-blocking so `/send-callback` and `session.send`
 * acks never wait on turn completion or webhook HTTP delivery. Watchers observe the
 * session timeline, capture the final assistant reply (handling both immediate and queued
 * turns), POST `SendCallbackPayload` once, retry transient failures, and clean up timers
 * and listeners on settle or daemon teardown.
 */
import {
  SEND_CALLBACK_ERRORS,
  SEND_CALLBACK_EVENT,
  SEND_CALLBACK_LIMITS,
  SEND_CALLBACK_STATUSES,
  SEND_CALLBACK_USER_AGENT,
  truncateUtf8,
  type SendCallbackConfig,
  type SendCallbackPayload,
  type SendCallbackStatus,
} from '../../shared/send-callback.js';
import type { TimelineEvent } from './timeline-event.js';
import { timelineEmitter } from './timeline-emitter.js';
import logger from '../util/logger.js';

export interface TimelineLike {
  on(handler: (e: TimelineEvent) => void): () => void;
}

export interface SendCallbackDeps {
  timeline?: TimelineLike;
  fetchImpl?: typeof fetch;
  now?: () => number;
  retryDelaysMs?: readonly number[];
  httpTimeoutMs?: number;
}

export interface RegisterSendCallbackInput {
  callback: SendCallbackConfig;
  dispatchId: string;
  messageId: string;
  session: string;
  label?: string;
  initialStatus: 'delivered' | 'queued';
  /** Timestamp captured before dispatch so immediately-emitted events are not skipped. */
  startTs?: number;
}

interface ActiveWatcher {
  cancel(): void;
}

const activeWatchers = new Set<ActiveWatcher>();

export function getActiveSendCallbackWatcherCount(): number {
  return activeWatchers.size;
}

export function canRegisterSendCallbackWatchers(count: number): boolean {
  return activeWatchers.size + Math.max(0, count) <= SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS;
}

export function clearSendCallbackWatchers(): void {
  for (const watcher of Array.from(activeWatchers)) {
    watcher.cancel();
  }
  activeWatchers.clear();
}

function buildRequestHeaders(custom?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (custom) {
    for (const [k, v] of Object.entries(custom)) {
      const lower = k.toLowerCase();
      if (lower === 'content-type' || lower === 'user-agent') continue;
      out[k] = v;
    }
  }
  out['Content-Type'] = 'application/json';
  out['User-Agent'] = SEND_CALLBACK_USER_AGENT;
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function deliverCallbackPayload(
  url: string,
  callback: SendCallbackConfig,
  payload: SendCallbackPayload,
  deps: SendCallbackDeps,
): Promise<void> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const retryDelays = deps.retryDelaysMs ?? SEND_CALLBACK_LIMITS.RETRY_DELAYS_MS;
  const httpTimeoutMs = deps.httpTimeoutMs ?? SEND_CALLBACK_LIMITS.HTTP_TIMEOUT_MS;
  const body = JSON.stringify(payload);
  const headers = buildRequestHeaders(callback.headers);
  // Never log header values (Authorization, X-Api-Key, etc.) — log key names only.
  const logMeta = {
    url,
    dispatchId: payload.dispatchId,
    messageId: payload.messageId,
    session: payload.session,
    status: payload.status,
    headerNames: Object.keys(callback.headers ?? {}),
  };

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(httpTimeoutMs),
      });
      if (res.ok) {
        logger.debug({ ...logMeta, attempt: attempt + 1, httpStatus: res.status }, 'Send callback delivered');
        return;
      }
      // Do not retry 4xx client rejections.
      if (res.status >= 400 && res.status < 500) {
        logger.warn({ ...logMeta, attempt: attempt + 1, httpStatus: res.status }, 'Send callback rejected by receiver (4xx, no retry)');
        return;
      }
      if (attempt < retryDelays.length) {
        logger.warn({ ...logMeta, attempt: attempt + 1, httpStatus: res.status }, 'Send callback received 5xx; retrying');
        await sleep(retryDelays[attempt]);
        continue;
      }
      logger.warn({ ...logMeta, attempt: attempt + 1, httpStatus: res.status }, 'Send callback failed after retries (5xx)');
      return;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (attempt < retryDelays.length) {
        logger.warn({ ...logMeta, attempt: attempt + 1, err: errMsg }, 'Send callback transport error; retrying');
        await sleep(retryDelays[attempt]);
        continue;
      }
      logger.warn({ ...logMeta, attempt: attempt + 1, err: errMsg }, 'Send callback failed after retries');
      return;
    }
  }
}

/**
 * Synchronously register one non-blocking callback watcher for a dispatched send.
 * Returns a handle that cancels the timer and unsubscribes the timeline listener.
 */
export function registerSendCallbackWatcher(
  input: RegisterSendCallbackInput,
  deps: SendCallbackDeps = {},
): ActiveWatcher {
  const url = input.callback.url;
  if (!url) throw new Error(SEND_CALLBACK_ERRORS.INVALID_URL);
  const timeline = deps.timeline ?? timelineEmitter;
  const nowFn = deps.now ?? Date.now;
  const timeoutSec = input.callback.timeoutSec ?? SEND_CALLBACK_LIMITS.DEFAULT_TIMEOUT_SEC;

  let active = input.initialStatus === 'delivered';
  let attemptStartTs = input.startTs ?? nowFn();
  let turnActivityObserved = false;
  let latestAssistantText = '';
  let terminalAssistantText = '';
  let providerErrorObserved = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: () => void = () => {};

  const watcher: ActiveWatcher = {
    cancel() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      unsub();
      activeWatchers.delete(watcher);
    },
  };

  const settle = (status: SendCallbackStatus, error?: string) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsub();
    activeWatchers.delete(watcher);

    const rawReply = terminalAssistantText.trim() || latestAssistantText.trim();
    const payload: SendCallbackPayload = {
      event: SEND_CALLBACK_EVENT,
      dispatchId: input.dispatchId,
      messageId: input.messageId,
      session: input.session,
      ...(input.label ? { label: input.label } : {}),
      status,
      reply: truncateUtf8(rawReply, SEND_CALLBACK_LIMITS.MAX_REPLY_BYTES),
      ...(input.callback.meta !== undefined ? { meta: input.callback.meta } : {}),
      ...(error ? { error } : {}),
      ts: nowFn(),
    };
    // Fire-and-forget; never throw unhandled rejection.
    void deliverCallbackPayload(url, input.callback, payload, deps).catch((err) => {
      logger.warn(
        { dispatchId: input.dispatchId, messageId: input.messageId, session: input.session, err: err instanceof Error ? err.message : String(err) },
        'Unexpected send callback delivery error',
      );
    });
  };

  const handler = (e: TimelineEvent) => {
    if (settled || e.sessionId !== input.session) return;

    if (!active) {
      if (e.type === 'transport.queue.delivery' && e.payload.clientMessageId === input.messageId) {
        active = true;
        attemptStartTs = typeof e.ts === 'number' ? e.ts : nowFn();
        turnActivityObserved = false;
        latestAssistantText = '';
        terminalAssistantText = '';
        providerErrorObserved = false;
        return;
      }
      if (e.type === 'transport.queue.failure' && e.payload.clientMessageId === input.messageId) {
        const reason = typeof e.payload.failureReason === 'string' && e.payload.failureReason.trim()
          ? e.payload.failureReason.trim()
          : typeof e.payload.dropReason === 'string' && e.payload.dropReason.trim()
            ? e.payload.dropReason.trim()
            : 'dispatch_failed';
        settle(SEND_CALLBACK_STATUSES.ERROR, `queued message failed before delivery: ${reason}`);
        return;
      }
      if (e.type === 'transport.queue.reset') {
        const reason = typeof e.payload.resetReason === 'string' && e.payload.resetReason.trim()
          ? e.payload.resetReason.trim()
          : 'reset';
        settle(SEND_CALLBACK_STATUSES.ERROR, `queued message reset before delivery: ${reason}`);
        return;
      }
      if (e.type === 'session.state' && e.payload.state === 'stopped') {
        settle(SEND_CALLBACK_STATUSES.ERROR, 'target session stopped before replying');
      }
      return;
    }

    // Active turn tracking — ignore stale events before this turn began.
    if (typeof e.ts === 'number' && e.ts < attemptStartTs) return;

    if (e.type === 'session.state' && e.payload.state === 'running') {
      turnActivityObserved = true;
      return;
    }
    if (e.type === 'tool.call' || e.type === 'tool.result') {
      turnActivityObserved = true;
      return;
    }
    if (e.type === 'assistant.text' && typeof e.payload.text === 'string') {
      turnActivityObserved = true;
      latestAssistantText = e.payload.text;
      if (e.payload.streaming !== true) terminalAssistantText = e.payload.text;
      if (typeof e.payload.providerErrorCode === 'string') providerErrorObserved = true;
      return;
    }
    if (e.type === 'session.state' && e.payload.state === 'stopped') {
      settle(SEND_CALLBACK_STATUSES.ERROR, 'target session stopped before replying');
      return;
    }
    if (
      e.type === 'session.state'
      && e.payload.state === 'idle'
      && (latestAssistantText.trim().length > 0 || providerErrorObserved || turnActivityObserved)
    ) {
      settle(providerErrorObserved ? SEND_CALLBACK_STATUSES.ERROR : SEND_CALLBACK_STATUSES.COMPLETED);
    }
  };

  unsub = timeline.on(handler);
  timer = setTimeout(() => {
    settle(SEND_CALLBACK_STATUSES.TIMEOUT, 'timed out waiting for session reply');
  }, timeoutSec * 1000);
  timer.unref?.();
  activeWatchers.add(watcher);
  return watcher;
}
