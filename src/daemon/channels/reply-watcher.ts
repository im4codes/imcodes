import {
  CHANNEL_LIMITS,
  type ChannelAttachment,
} from '../../../shared/channel-plugins.js';
import type { TimelineEvent } from '../timeline-event.js';
import { timelineEmitter } from '../timeline-emitter.js';

export interface ChannelTimelineLike {
  on(handler: (e: TimelineEvent) => void): () => void;
}

export interface ChannelReplyWatcherOptions {
  sessionName: string;
  clientMessageId?: string;
  initialStatus?: 'preparing' | 'delivered' | 'queued';
  startTs?: number;
  timeoutMs?: number;
  timeline?: ChannelTimelineLike;
  onReply(replyText: string, timedOut: boolean, attachments: ChannelAttachment[]): Promise<void> | void;
}

export interface ChannelReplyWatcherHandle {
  confirm(actualStatus: 'delivered' | 'queued'): void;
  cancel(): void;
  done: Promise<void>;
}

type WatcherPhase = 'preparing' | 'waiting_queue' | 'active';

const MAX_PREPARING_BUFFER = 512;
const RECORD_DELIVERABLE_TOOL_RE = /(?:^|__|:)record_deliverable$/i;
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

function tryParseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractDeliverableCandidates(raw: unknown): Record<string, unknown>[] {
  const parsed = tryParseJson(raw);
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;

  // MCP content wrapper: { content: [{ type: 'text', text: '<json>' }] }
  if (Array.isArray(obj.content)) {
    const nested: Record<string, unknown>[] = [];
    for (const part of obj.content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
        nested.push(...extractDeliverableCandidates((part as Record<string, unknown>).text));
      }
    }
    if (nested.length > 0) return nested;
  }

  // Standard record_deliverable response: { deliverable: { items: [...] } }
  const deliverable = obj.deliverable && typeof obj.deliverable === 'object'
    ? (obj.deliverable as Record<string, unknown>)
    : obj;
  if (Array.isArray(deliverable.items)) {
    return deliverable.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  return [];
}

/**
 * Extract real ChannelAttachments strictly from a succeeded `record_deliverable`
 * tool.result payload (`output` / `detail`), matching transport-relay.ts shapes.
 */
export function extractDeliverableAttachmentsFromToolResult(payload: Record<string, unknown>): ChannelAttachment[] {
  if (payload.error !== undefined && payload.error !== null && payload.error !== '') {
    return [];
  }
  if (payload.terminalStatus === 'errored') {
    return [];
  }
  const items = [
    ...extractDeliverableCandidates(payload.output),
    ...extractDeliverableCandidates(payload.detail),
  ];
  const out: ChannelAttachment[] = [];
  for (const item of items) {
    const url = typeof item.targetUrl === 'string' && item.targetUrl.trim()
      ? item.targetUrl.trim()
      : (typeof item.url === 'string' && item.url.trim() ? item.url.trim() : undefined);
    const localPath = typeof item.targetPath === 'string' && item.targetPath.trim()
      ? item.targetPath.trim()
      : (typeof item.path === 'string' && item.path.trim() ? item.path.trim() : undefined);
    const cloudDocId = typeof item.cloudDocId === 'string' && item.cloudDocId.trim()
      ? item.cloudDocId.trim()
      : (typeof item.docId === 'string' && item.docId.trim() ? item.docId.trim() : undefined);
    const rawName = typeof item.name === 'string' && item.name.trim()
      ? item.name.trim()
      : (localPath ? localPath.split('/').pop() || 'deliverable' : (url ? url.split('/').pop()?.split('?')[0] || 'link' : 'deliverable'));
    if (!url && !localPath && !cloudDocId) continue;
    out.push({
      name: rawName,
      ...(url && (url.startsWith('http://') || url.startsWith('https://')) ? { url } : {}),
      ...(localPath ? { localPath } : {}),
      ...(cloudDocId ? { cloudDocId } : {}),
      ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}),
      ...(typeof item.sizeBytes === 'number' ? { sizeBytes: item.sizeBytes } : {}),
    });
  }
  return out;
}

/**
 * Bounded, non-blocking single-turn reply collector over timelineEmitter.
 * Supports send-callback style `preparing -> confirm('delivered' | 'queued')`
 * transition, `clientMessageId` correlation, and real `record_deliverable`
 * attachment collection from `transport-relay.ts` tool.call/tool.result events.
 */
export function watchChannelReply(opts: ChannelReplyWatcherOptions): ChannelReplyWatcherHandle | null {
  if (activeWatchers.size >= CHANNEL_LIMITS.MAX_REPLY_WATCHERS) {
    return null;
  }
  const timeline = opts.timeline ?? timelineEmitter;
  let attemptStartTs = opts.startTs ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? CHANNEL_LIMITS.REPLY_WATCHER_TIMEOUT_MS;
  const correlatedId = opts.clientMessageId;

  let phase: WatcherPhase = opts.initialStatus === 'preparing'
    ? 'preparing'
    : (opts.initialStatus === 'queued' ? 'waiting_queue' : 'active');
  let turnActivity = false;
  let otherMessageOwnsTurn = false;
  let latestText = '';
  let terminalText = '';
  const deliverableToolCallIds = new Set<string>();
  const collectedAttachments: ChannelAttachment[] = [];
  const seenAttachmentKeys = new Set<string>();
  const bufferedEvents: TimelineEvent[] = [];
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: () => void = () => {};
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const addAttachments = (items: ChannelAttachment[]) => {
    for (const att of items) {
      if (collectedAttachments.length >= CHANNEL_LIMITS.MAX_ATTACHMENTS) break;
      const key = `${att.url ?? ''}|${att.localPath ?? ''}|${att.cloudDocId ?? ''}|${att.name}`;
      if (seenAttachmentKeys.has(key)) continue;
      seenAttachmentKeys.add(key);
      collectedAttachments.push(att);
    }
  };

  const cleanup = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsub();
    bufferedEvents.length = 0;
    deliverableToolCallIds.clear();
    activeWatchers.delete(handle);
    resolveDone();
  };

  const finish = (timedOut: boolean) => {
    if (settled) return;
    const text = terminalText.trim() || latestText.trim();
    const attachments = [...collectedAttachments];
    cleanup();
    if (!text && attachments.length === 0 && !timedOut) return;
    void Promise.resolve(opts.onReply(text, timedOut, attachments)).catch(() => {});
  };

  const resetTurn = (ts?: number) => {
    phase = 'active';
    attemptStartTs = typeof ts === 'number' ? ts : Date.now();
    turnActivity = false;
    otherMessageOwnsTurn = false;
    latestText = '';
    terminalText = '';
    deliverableToolCallIds.clear();
    collectedAttachments.length = 0;
    seenAttachmentKeys.clear();
  };

  const processEvent = (e: TimelineEvent) => {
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
        if (turnActivity || latestText.trim().length > 0 || collectedAttachments.length > 0) {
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
    if (e.type === 'tool.call') {
      turnActivity = true;
      const toolName = typeof e.payload.tool === 'string' ? e.payload.tool : '';
      const toolCallId = typeof e.payload.toolCallId === 'string' ? e.payload.toolCallId : '';
      if (toolCallId && RECORD_DELIVERABLE_TOOL_RE.test(toolName)) {
        deliverableToolCallIds.add(toolCallId);
      }
      return;
    }
    if (e.type === 'tool.result') {
      turnActivity = true;
      const toolCallId = typeof e.payload.toolCallId === 'string' ? e.payload.toolCallId : '';
      if (toolCallId && deliverableToolCallIds.delete(toolCallId)) {
        addAttachments(extractDeliverableAttachmentsFromToolResult(e.payload));
      }
      return;
    }
    if (e.type === 'assistant.text') {
      turnActivity = true;
      if (typeof e.payload.text === 'string') {
        latestText = e.payload.text;
        if (e.payload.streaming !== true) terminalText = e.payload.text;
      }
      return;
    }
    if (
      e.type === 'session.state'
      && e.payload.state === 'idle'
      && (turnActivity || latestText.trim().length > 0 || collectedAttachments.length > 0)
    ) {
      finish(false);
    }
  };

  const onEvent = (e: TimelineEvent) => {
    if (settled || e.sessionId !== opts.sessionName) return;
    if (phase === 'preparing') {
      if (bufferedEvents.length < MAX_PREPARING_BUFFER) bufferedEvents.push(e);
      return;
    }
    processEvent(e);
  };

  const handle: ChannelReplyWatcherHandle = {
    confirm(actualStatus: 'delivered' | 'queued') {
      if (settled || phase !== 'preparing') return;
      const buffered = bufferedEvents.splice(0, bufferedEvents.length);
      const sawOwnDelivery = correlatedId
        ? buffered.some((e) => e.type === 'transport.queue.delivery' && e.payload.clientMessageId === correlatedId)
        : false;
      phase = actualStatus === 'queued' || sawOwnDelivery ? 'waiting_queue' : 'active';
      for (const e of buffered) {
        if (settled) break;
        processEvent(e);
      }
    },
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
