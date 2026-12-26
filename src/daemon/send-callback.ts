/**
 * Async external webhook callback watcher & HTTP POST dispatcher for `imcodes send --callback`.
 *
 * Capacity is reserved synchronously before async dispatch (`reserveSendCallbackSlots`),
 * watchers subscribe before each target dispatches (`reservation.prepare(...)`), and unused
 * slots are released in `finally` if dispatch fails or skips a target. Webhook sends use
 * `deliveryMode: 'queue'` so replies are attributed strictly to their own turn rather than
 * merged into an unrelated active turn via `append`.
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

export interface PrepareSendCallbackInput {
  callback: SendCallbackConfig;
  dispatchId: string;
  messageId: string;
  session: string;
  label?: string;
  startTs?: number;
}

export interface ActiveWatcher {
  cancel(): void;
}

export interface PreparedWatcher extends ActiveWatcher {
  confirm(initialStatus: 'delivered' | 'queued'): void;
  markDelivered(): void;
  markFailed(reason?: string): void;
}

export interface SendCallbackReservation {
  prepare(input: PrepareSendCallbackInput, deps?: SendCallbackDeps): PreparedWatcher;
  release(): void;
}

interface ReservationState {
  remaining: number;
}

const MAX_PREPARING_BUFFER = 512;

const activeWatchers = new Set<ActiveWatcher>();
const activeReservations = new Set<ReservationState>();

function getReservedSlotCount(): number {
  let total = 0;
  for (const r of activeReservations) total += r.remaining;
  return total;
}

export function getActiveSendCallbackWatcherCount(): number {
  return activeWatchers.size;
}

export function canRegisterSendCallbackWatchers(count: number): boolean {
  return activeWatchers.size + getReservedSlotCount() + Math.max(0, count) <= SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS;
}

/**
 * Atomically reserve `count` watcher slots before any `await` in dispatch.
 * Returns `null` if capacity would be exceeded.
 */
export function reserveSendCallbackSlots(count: number): SendCallbackReservation | null {
  const needed = Math.max(0, count);
  if (!canRegisterSendCallbackWatchers(needed)) return null;
  const state: ReservationState = { remaining: needed };
  if (needed > 0) activeReservations.add(state);

  return {
    prepare(input: PrepareSendCallbackInput, deps: SendCallbackDeps = {}): PreparedWatcher {
      if (state.remaining <= 0) {
        throw new Error(SEND_CALLBACK_ERRORS.CAPACITY_EXCEEDED);
      }
      state.remaining -= 1;
      if (state.remaining === 0) activeReservations.delete(state);
      return createWatcher(input, 'preparing', deps);
    },
    release(): void {
      state.remaining = 0;
      activeReservations.delete(state);
    },
  };
}

export function clearSendCallbackWatchers(): void {
  for (const r of Array.from(activeReservations)) {
    r.remaining = 0;
  }
  activeReservations.clear();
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

function sanitizeCallbackError(errMsg: string, url: string): string {
  let out = errMsg;
  if (url && out.includes(url)) {
    out = out.split(url).join('[redacted-url]');
  }
  // Strip any other embedded query string or URL credentials defensively.
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]');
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
  // Never log webhook URL (may contain credentials in path/query) or header values.
  const logMeta = {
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
      const errMsg = sanitizeCallbackError(err instanceof Error ? err.message : String(err), url);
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

type WatcherPhase = 'preparing' | 'waiting_queue' | 'active';

function createWatcher(
  input: PrepareSendCallbackInput,
  initialPhase: WatcherPhase,
  deps: SendCallbackDeps = {},
): PreparedWatcher {
  const url = input.callback.url;
  if (!url) throw new Error(SEND_CALLBACK_ERRORS.INVALID_URL);
  const timeline = deps.timeline ?? timelineEmitter;
  const nowFn = deps.now ?? Date.now;
  const timeoutSec = input.callback.timeoutSec ?? SEND_CALLBACK_LIMITS.DEFAULT_TIMEOUT_SEC;

  let phase: WatcherPhase = initialPhase;
  let attemptStartTs = input.startTs ?? nowFn();
  let processDeliveredAtTs: number | null = null;
  let turnActivityObserved = false;
  let latestAssistantText = '';
  let terminalAssistantText = '';
  let providerErrorObserved = false;
  let otherMessageOwnsTurn = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: () => void = () => {};
  const bufferedEvents: TimelineEvent[] = [];

  const cleanup = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsub();
    bufferedEvents.length = 0;
    activeWatchers.delete(watcher);
  };

  const settle = (status: SendCallbackStatus, error?: string) => {
    if (settled) return;
    const rawReply = terminalAssistantText.trim() || latestAssistantText.trim();
    cleanup();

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
        {
          dispatchId: input.dispatchId,
          messageId: input.messageId,
          session: input.session,
          err: sanitizeCallbackError(err instanceof Error ? err.message : String(err), url),
        },
        'Unexpected send callback delivery error',
      );
    });
  };

  const processEvent = (e: TimelineEvent) => {
    if (settled || e.sessionId !== input.session) return;

    if (phase === 'waiting_queue') {
      if (e.type === 'transport.queue.delivery' && e.payload.clientMessageId === input.messageId) {
        phase = 'active';
        attemptStartTs = typeof e.ts === 'number' ? e.ts : nowFn();
        turnActivityObserved = false;
        latestAssistantText = '';
        terminalAssistantText = '';
        providerErrorObserved = false;
        otherMessageOwnsTurn = false;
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

    if (e.type === 'transport.queue.delivery' && typeof e.payload.clientMessageId === 'string') {
      if (e.payload.clientMessageId === input.messageId) {
        attemptStartTs = typeof e.ts === 'number' ? e.ts : nowFn();
        turnActivityObserved = false;
        latestAssistantText = '';
        terminalAssistantText = '';
        providerErrorObserved = false;
        otherMessageOwnsTurn = false;
        return;
      }
      // Another message took over the session: settle if our turn already emitted output,
      // otherwise ignore the other turn's events to prevent cross-message bleed.
      if (turnActivityObserved || latestAssistantText.trim().length > 0 || providerErrorObserved) {
        settle(providerErrorObserved ? SEND_CALLBACK_STATUSES.ERROR : SEND_CALLBACK_STATUSES.COMPLETED);
        return;
      }
      otherMessageOwnsTurn = true;
      return;
    }

    if (e.type === 'session.state' && e.payload.state === 'stopped') {
      settle(SEND_CALLBACK_STATUSES.ERROR, 'target session stopped before replying');
      return;
    }

    if (otherMessageOwnsTurn) {
      if (e.type === 'session.state' && e.payload.state === 'idle') {
        otherMessageOwnsTurn = false;
      }
      return;
    }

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
    if (
      e.type === 'session.state'
      && e.payload.state === 'idle'
      && (latestAssistantText.trim().length > 0 || providerErrorObserved || turnActivityObserved)
    ) {
      settle(providerErrorObserved ? SEND_CALLBACK_STATUSES.ERROR : SEND_CALLBACK_STATUSES.COMPLETED);
    }
  };

  const handler = (e: TimelineEvent) => {
    if (settled || e.sessionId !== input.session) return;
    if (phase === 'preparing') {
      if (bufferedEvents.length < MAX_PREPARING_BUFFER) bufferedEvents.push(e);
      return;
    }
    processEvent(e);
  };

  const watcher: PreparedWatcher = {
    cancel() {
      if (settled) return;
      cleanup();
    },
    confirm(initialStatus: 'delivered' | 'queued') {
      if (settled || phase !== 'preparing') return;
      const buffered = bufferedEvents.splice(0, bufferedEvents.length);
      const sawOwnDelivery = buffered.some(
        (e) => e.type === 'transport.queue.delivery' && e.payload.clientMessageId === input.messageId,
      );
      if (initialStatus === 'queued' && processDeliveredAtTs !== null) {
        phase = 'active';
        attemptStartTs = processDeliveredAtTs;
        turnActivityObserved = false;
        latestAssistantText = '';
        terminalAssistantText = '';
        providerErrorObserved = false;
        otherMessageOwnsTurn = false;
      } else {
        phase = initialStatus === 'queued' || sawOwnDelivery ? 'waiting_queue' : 'active';
      }
      for (const e of buffered) {
        if (settled) break;
        processEvent(e);
      }
    },
    markDelivered() {
      if (settled) return;
      if (phase === 'preparing') {
        processDeliveredAtTs = nowFn();
        return;
      }
      if (phase === 'waiting_queue') {
        phase = 'active';
        attemptStartTs = nowFn();
        turnActivityObserved = false;
        latestAssistantText = '';
        terminalAssistantText = '';
        providerErrorObserved = false;
        otherMessageOwnsTurn = false;
      }
    },
    markFailed(reason?: string) {
      if (settled) return;
      settle(SEND_CALLBACK_STATUSES.ERROR, reason ?? 'queued process message aborted before delivery');
    },
  };

  unsub = timeline.on(handler);
  timer = setTimeout(() => {
    settle(SEND_CALLBACK_STATUSES.TIMEOUT, 'timed out waiting for session reply');
  }, timeoutSec * 1000);
  timer.unref?.();
  activeWatchers.add(watcher);
  return watcher;
}

/**
 * Synchronously register one non-blocking callback watcher for an already-dispatched send.
 * Returns a handle that cancels the timer and unsubscribes the timeline listener.
 */
export function registerSendCallbackWatcher(
  input: RegisterSendCallbackInput,
  deps: SendCallbackDeps = {},
): ActiveWatcher {
  return createWatcher(
    input,
    input.initialStatus === 'queued' ? 'waiting_queue' : 'active',
    deps,
  );
}
