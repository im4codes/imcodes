import { CHANNEL_LIMITS } from '../../../shared/channel-plugins.js';
import type { TimelineEvent } from '../timeline-event.js';
import { timelineEmitter } from '../timeline-emitter.js';

export interface ChannelTimelineLike {
  on(handler: (e: TimelineEvent) => void): () => void;
}

export interface ChannelReplyWatcherOptions {
  sessionName: string;
  startTs?: number;
  timeoutMs?: number;
  timeline?: ChannelTimelineLike;
  onReply(replyText: string, timedOut: boolean): Promise<void> | void;
}

export interface ChannelReplyWatcherHandle {
  cancel(): void;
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
 * Never blocks session.send or /stop. Drops oldest watcher capacity check fail-closed.
 */
export function watchChannelReply(opts: ChannelReplyWatcherOptions): ChannelReplyWatcherHandle | null {
  if (activeWatchers.size >= CHANNEL_LIMITS.MAX_REPLY_WATCHERS) {
    return null;
  }
  const timeline = opts.timeline ?? timelineEmitter;
  const startTs = opts.startTs ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? CHANNEL_LIMITS.REPLY_WATCHER_TIMEOUT_MS;

  let turnActivity = false;
  let latestText = '';
  let terminalText = '';
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: () => void = () => {};

  const cleanup = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsub();
    activeWatchers.delete(handle);
  };

  const finish = (timedOut: boolean) => {
    if (settled) return;
    const text = terminalText.trim() || latestText.trim();
    cleanup();
    if (!text && !timedOut) return;
    void Promise.resolve(opts.onReply(text, timedOut)).catch(() => {});
  };

  const onEvent = (e: TimelineEvent) => {
    if (settled || e.sessionId !== opts.sessionName) return;
    if (typeof e.ts === 'number' && e.ts < startTs) return;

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
    if (e.type === 'session.state' && e.payload.state === 'stopped') {
      finish(false);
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
  };

  unsub = timeline.on(onEvent);
  timer = setTimeout(() => finish(true), timeoutMs);
  timer.unref?.();
  activeWatchers.add(handle);
  return handle;
}
