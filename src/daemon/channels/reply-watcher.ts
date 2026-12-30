import { CHANNEL_LIMITS } from '../../../shared/channel-plugins.js';
import type { TimelineEvent } from '../timeline-event.js';
import { timelineEmitter } from '../timeline-emitter.js';

export interface ChannelTimelineLike {
  on(handler: (e: TimelineEvent) => void): () => void;
}

export interface ChannelReplyWatcherOptions {
  sessionName: string;
  clientMessageId?: string;
  initialStatus?: 'delivered' | 'queued';
  startTs?: number;
  timeoutMs?: number;
  timeline?: ChannelTimelineLike;
  onReply(replyText: string, timedOut: boolean): Promise<void> | void;
}

export interface ChannelReplyWatcherHandle {
  cancel(): void;
  done: Promise<void>;
}

const activeWatchers = new Set<ChannelReplyWatcherHandle>();

export function getActiveChannelReplyWatcherCount(): number {
  return activeWatchers.size;
}

export function clearChannelReplyWatchers(): void {
  for (const w of Array.from(activeWatchers)) {
    w.cancel();
  }
  activeWatchers.clear();
}

/**
 * Bounded, non-blocking single-turn reply collector over timelineEmitter.
 * Supports clientMessageId turn correlation (mirroring send-callback.ts) so
 * concurrent turns or pre-existing running turns never cross-bleed replies.
 */
export function watchChannelReply(opts: ChannelReplyWatcherOptions): ChannelReplyWatcherHandle | null {
  if (activeWatchers.size >= CHANNEL_LIMITS.MAX_REPLY_WATCHERS) {
    return null;
  }
  const timeline = opts.timeline ?? timelineEmitter;
  let attemptStartTs = opts.startTs ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? CHANNEL_LIMITS.REPLY_WATCHER_TIMEOUT_MS;
  const correlatedId = opts.clientMessageId;

  let phase: 'waiting_queue' | 'active' = opts.initialStatus === 'queued' ? 'waiting_queue' : 'active';
  let turnActivity = false;
  let otherMessageOwnsTurn = false;
  let latestText = '';
  let terminalText = '';
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: () => void = () => {};
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const cleanup = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsub();
    activeWatchers.delete(handle);
    resolveDone();
  };

  const finish = (timedOut: boolean) => {
    if (settled) return;
    const text = terminalText.trim() || latestText.trim();
    cleanup();
    if (!text && !timedOut) return;
    void Promise.resolve(opts.onReply(text, timedOut)).catch(() => {});
  };

  const resetTurn = (ts?: number) => {
    phase = 'active';
    attemptStartTs = typeof ts === 'number' ? ts : Date.now();
    turnActivity = false;
    otherMessageOwnsTurn = false;
    latestText = '';
    terminalText = '';
  };

  const onEvent = (e: TimelineEvent) => {
    if (settled || e.sessionId !== opts.sessionName) return;

    if (phase === 'waiting_queue') {
      if (e.type === 'transport.queue.delivery' && correlatedId && e.payload.clientMessageId === correlatedId) {
        resetTurn(e.ts);
        return;
      }
      if (e.type === 'transport.queue.failure' && correlatedId && e.payload.clientMessageId === correlatedId) {
        cleanup();
        return;
      }
      if (e.type === 'transport.queue.reset') {
        cleanup();
        return;
      }
      if (e.type === 'session.state' && e.payload.state === 'stopped') {
        finish(false);
      }
      return;
    }

    if (typeof e.ts === 'number' && e.ts < attemptStartTs) return;

    if (e.type === 'transport.queue.delivery' && typeof e.payload.clientMessageId === 'string') {
      if (correlatedId && e.payload.clientMessageId === correlatedId) {
        resetTurn(e.ts);
        return;
      }
      if (correlatedId) {
        // Another message took over the session: settle if we already saw our output, else ignore its turn.
        if (turnActivity || latestText.trim().length > 0) {
          finish(false);
          return;
        }
        otherMessageOwnsTurn = true;
        return;
      }
    }

    if (e.type === 'session.state' && e.payload.state === 'stopped') {
      finish(false);
      return;
    }

    if (otherMessageOwnsTurn) {
      if (e.type === 'session.state' && e.payload.state === 'idle') {
        otherMessageOwnsTurn = false;
      }
      return;
    }

    if (e.type === 'session.state' && e.payload.state === 'running') {
      turnActivity = true;
      return;
    }
    if (e.type === 'tool.call' || e.type === 'tool.result') {
      turnActivity = true;
      return;
    }
    if (e.type === 'assistant.text' && typeof e.payload.text === 'string') {
      turnActivity = true;
      latestText = e.payload.text;
      if (e.payload.streaming !== true) terminalText = e.payload.text;
      return;
    }
    if (e.type === 'session.state' && e.payload.state === 'idle' && (turnActivity || latestText.trim())) {
      finish(false);
    }
  };

  const handle: ChannelReplyWatcherHandle = {
    cancel() {
      if (settled) return;
      cleanup();
    },
    done,
  };

  unsub = timeline.on(onEvent);
  timer = setTimeout(() => finish(true), timeoutMs);
  timer.unref?.();
  activeWatchers.add(handle);
  return handle;
}
