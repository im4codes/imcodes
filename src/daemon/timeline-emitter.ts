import { inIncognitoContext, isIncognitoSessionName } from '../../shared/session-incognito-context.js';
import { isIncognitoSession, INCOGNITO_TIMELINE_PAYLOAD, SESSION_INCOGNITO_MAX_BUFFER } from '../../shared/session-incognito-types.js';
/**
 * Timeline event bus — per-session seq counter, ring buffer, replay.
 * Singleton: import { timelineEmitter } from './timeline-emitter.js'
 */

import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { resolve, basename } from 'path';
import { tmpdir } from 'os';
import { performance } from 'node:perf_hooks';
import type { TimelineEvent, TimelineEventType, TimelineSource, TimelineConfidence } from './timeline-event.js';
import { timelineStore } from './timeline-store.js';
import { isUserDeletedTimelineEvent, preferTimelineEvent } from '../shared/timeline/merge.js';
import { isMemoryNoiseTurn } from '../../shared/memory-noise-patterns.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { getSession } from '../store/session-store.js';
import { registerSessionStateProbeObserver } from '../store/session-state-probe-events.js';
import logger from '../util/logger.js';
import { incrementCounter } from '../util/metrics.js';
import { recordTimelineEmit } from './latency-tracer.js';
import {
  TIMELINE_RESPONSE_SOURCES,
  TIMELINE_TERMINAL_SESSION_STATES,
  type TimelineResponseSource,
} from '../../shared/timeline-protocol.js';
import { TIMELINE_DELIVERY_METRICS } from '../../shared/timeline-delivery-telemetry.js';
import { isSessionModelSwitchCommandText } from '../../shared/session-control-commands.js';
import { recordAssistantFileReadGrants } from './session-file-read-grants.js';
import { recordTimelineEventActivityEpoch } from './shared-machine-authority-context.js';

/** Pattern matching temp file instruction: "Read and execute all instructions in @<path>" */
const TEMP_FILE_RE = /^Read and execute all instructions in @(.+\.imcodes-prompt-[0-9a-f]+\.md)$/;
/**
 * Maximum size for inlining a temp-file user.message into the event payload.
 *
 * The `readFileSync` call below runs on the daemon main thread inside the
 * high-frequency `emit()` hot path. For tiny prompt files (the common case)
 * the cost is sub-millisecond, but pathological tmux paste paths can push
 * many MB of text through this route. Cap at 64 KiB and fall back to the
 * original `@<path>` ref text — web clients can resolve the body via the
 * file-preview pool out-of-band. PR-B may extend this to push the read into
 * the calling routers entirely; this guard alone removes the worst-case
 * 50ms+ main-thread stall.
 */
const MAX_TEMP_FILE_INLINE_BYTES = 64 * 1024;
/** Only allow reading temp files from /tmp or project directories (prevent path traversal). */
function isTrustedTempPath(filePath: string): boolean {
  const resolved = resolve(filePath);
  const name = basename(resolved);
  // Must match the exact temp file naming pattern
  if (!/^\.imcodes-prompt-[0-9a-f]+\.md$/.test(name)) return false;
  // Must be in /tmp or a project directory (no .. traversal)
  const tmp = tmpdir();
  if (resolved.startsWith(tmp + '/') || resolved.startsWith(tmp + '\\') || resolved.startsWith('/tmp/') || resolved.startsWith('/private/tmp/')) return true;
  // Project directory: resolved path should not contain .. and file is at root of some dir
  if (filePath !== resolved) return false; // path contained .. or was relative
  return true;
}

const MAX_BUFFER = SESSION_INCOGNITO_MAX_BUFFER;

/**
 * Latest-value signals are snapshots.  Providers and terminal probes can call
 * emit repeatedly with freshly allocated payload objects, so reference
 * equality cannot suppress unchanged frames.  Sort object keys recursively to
 * make the fingerprint independent of construction order.
 */
function timelinePayloadFingerprint(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => timelinePayloadFingerprint(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${timelinePayloadFingerprint(record[key])}`).join(',')}}`;
}

function signalFingerprintKey(sessionId: string, type: TimelineEventType): string {
  return `${sessionId}\u0000${type}`;
}

export class TimelineEmitter {
  private seqMap = new Map<string, number>();
  private buffer = new Map<string, TimelineEvent[]>();
  /** handler -> whether it also receives user-delete tombstones (see `on`). */
  private handlers = new Map<(e: TimelineEvent) => void, boolean>();
  /** Track last session.state per session to deduplicate repeated idle events */
  private lastSessionState = new Map<string, string>();
  /** Exact payload fingerprints for latest-value signal deduplication. */
  private lastSignalPayload = new Map<string, string>();
  /** Track recent user.message per session to deduplicate (text → timestamp) */
  private recentUserMsg = new Map<string, { text: string; ts: number }>();
  /** Daemon startup timestamp — changes on restart, used for epoch-based seq continuity */
  readonly epoch = Date.now();
  /**
   * In-flight `recordTurnUsage` worker RPCs, fired-and-forgotten from `emit`
   * (nothing on the heartbeat/ack/send path may await this). Tracked only so
   * a graceful shutdown can wait for them with a bounded budget instead of
   * exiting mid-write and losing the row -- the exact race a synchronous
   * write used to avoid before this became fire-and-forget.
   */
  private pendingUsageWrites = new Set<Promise<unknown>>();

  /**
   * Wait up to `budgetMs` for every currently in-flight usage-record write to
   * settle. Never blocks longer than the budget: whatever is still pending
   * at the deadline is abandoned (counted, not awaited further) so shutdown
   * itself is never at the mercy of a stalled worker.
   */
  async drainUsageWrites(budgetMs: number): Promise<{ pendingAtStart: number; abandoned: number }> {
    const pendingAtStart = this.pendingUsageWrites.size;
    if (pendingAtStart === 0) return { pendingAtStart: 0, abandoned: 0 };
    let timedOut = false;
    await Promise.race([
      Promise.allSettled([...this.pendingUsageWrites]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => { timedOut = true; resolve(); }, budgetMs);
        timer.unref?.();
      }),
    ]);
    return { pendingAtStart, abandoned: timedOut ? this.pendingUsageWrites.size : 0 };
  }

  emit(
    sessionId: string,
    type: TimelineEventType,
    payload: Record<string, unknown>,
    opts?: { source?: TimelineSource; confidence?: TimelineConfidence; eventId?: string; ts?: number; hidden?: boolean; activityEpoch?: number | null },
  ): TimelineEvent | null {
    const session = getSession(sessionId);
    const incognito = inIncognitoContext() || isIncognitoSessionName(sessionId) || isIncognitoSession(session) || isIncognitoSession(payload);
    if (incognito) payload = { ...payload, ...INCOGNITO_TIMELINE_PAYLOAD };
    const traceStart = performance.now();
    let traceTempFileMs = 0;
    let traceEventIdHashMs = 0;
    let traceEventIdPayloadBytes: number | undefined;
    let traceAppendScheduleMs = 0;
    let traceUsageMs = 0;
    let traceHandlersMs = 0;
    let traceHandlerCount = 0;
    const finishTrace = (result: 'event' | 'null' | 'synthetic') => {
      recordTimelineEmit({
        sessionId,
        type,
        result,
        durationMs: performance.now() - traceStart,
        ...(traceTempFileMs > 0 ? { tempFileMs: Number(traceTempFileMs.toFixed(3)) } : {}),
        ...(traceEventIdHashMs > 0 ? { eventIdHashMs: Number(traceEventIdHashMs.toFixed(3)) } : {}),
        ...(traceEventIdPayloadBytes !== undefined ? { eventIdPayloadBytes: traceEventIdPayloadBytes } : {}),
        ...(traceAppendScheduleMs > 0 ? { appendScheduleMs: Number(traceAppendScheduleMs.toFixed(3)) } : {}),
        ...(traceUsageMs > 0 ? { usageMs: Number(traceUsageMs.toFixed(3)) } : {}),
        ...(traceHandlersMs > 0 ? { handlersMs: Number(traceHandlersMs.toFixed(3)) } : {}),
        handlerCount: traceHandlerCount,
        stableEventId: opts?.eventId != null,
      });
    };

    // Deduplicate latest-value signals — skip repeated snapshots to avoid UI
    // churn and daemon/server bandwidth, but still return a synthetic event so
    // callers (store updates, idle callbacks) proceed. Queue-authoritative and
    // error-bearing session states intentionally retain their established edge
    // semantics: every such mutation is independently meaningful.
    if (type === 'session.state') {
      const state = String(payload.state ?? '');
      const pendingMessageVersion = typeof payload.pendingMessageVersion === 'number'
        ? payload.pendingMessageVersion
        : payload.transportPendingMessageVersion;
      const hasStructuredQueueMutation = typeof payload.queueEpoch === 'string'
        && payload.queueEpoch.trim().length > 0
        && typeof payload.queueAuthorityId === 'string'
        && payload.queueAuthorityId.trim().length > 0
        && typeof pendingMessageVersion === 'number'
        && Number.isFinite(pendingMessageVersion);
      const hasErrorMutation = 'error' in payload;
      const terminalState = TIMELINE_TERMINAL_SESSION_STATES.includes(
        state as (typeof TIMELINE_TERMINAL_SESSION_STATES)[number],
      );
      const key = signalFingerprintKey(sessionId, type);
      const fingerprint = timelinePayloadFingerprint({ state });
      if (!terminalState && !hasStructuredQueueMutation && !hasErrorMutation) {
        if (this.lastSignalPayload.get(key) === fingerprint) {
          finishTrace('synthetic');
          const synthetic = { eventId: '', sessionId, ts: Date.now(), seq: 0, epoch: this.epoch, source: opts?.source ?? 'daemon', confidence: opts?.confidence ?? 'high', type, payload } as TimelineEvent;
          if (opts && Object.prototype.hasOwnProperty.call(opts, 'activityEpoch')) {
            recordTimelineEventActivityEpoch(synthetic, opts.activityEpoch ?? null);
          }
          return synthetic;
        }
      }
      this.lastSignalPayload.set(key, fingerprint);
      this.lastSessionState.set(sessionId, state);
    } else if (type === 'agent.status' || type === 'usage.update') {
      const key = signalFingerprintKey(sessionId, type);
      const fingerprint = timelinePayloadFingerprint(payload);
      if (this.lastSignalPayload.get(key) === fingerprint) {
        finishTrace('synthetic');
        return { eventId: '', sessionId, ts: Date.now(), seq: 0, epoch: this.epoch, source: opts?.source ?? 'daemon', confidence: opts?.confidence ?? 'high', type, payload } as TimelineEvent;
      }
      this.lastSignalPayload.set(key, fingerprint);
    }

    // Reset same-state dedup on visible activity so the next idle is meaningful
    // even if the previous state was already idle. Auto-continue / compact-tail
    // paths can emit assistant/tool activity without a fresh user.message or a
    // running transition; if we keep the old `idle` fingerprint, the final idle
    // is swallowed and the UI can stay in a fake-working state until refresh.
    // A user-delete tombstone is bookkeeping, not agent/user activity.
    if (
      payload.userDeleted !== true
      && (
        type === 'user.message'
        || type === 'assistant.text'
        || type === 'tool.call'
        || type === 'tool.result'
        || (type === 'agent.status' && payload.status)
      )
    ) {
      this.lastSessionState.delete(sessionId);
      this.lastSignalPayload.delete(signalFingerprintKey(sessionId, 'session.state'));
    }

    // Deduplicate user.message — skip if same session + same text within 5s
    if (type === 'user.message') {
      const text = String(payload.text ?? '');
      const allowDuplicate = payload.allowDuplicate === true;

      // Model selection is operational session metadata, not durable project
      // knowledge. Keep the command visible in the timeline while preventing
      // both live ingestion and later history backfill from learning it.
      if (isSessionModelSwitchCommandText(text)) {
        payload = { ...payload, memoryExcluded: true };
      }

      // Resolve temp file references: replace instruction with actual file content.
      // Guard with a `statSync` size check so an oversized paste does not block
      // the emit() main thread on a multi-MB `readFileSync`. `statSync` itself
      // is < 1ms — within our budget. PR-B follow-up: push the read fully
      // into the caller (route handler) so emit() never reads files.
      const tempMatch = text.match(TEMP_FILE_RE);
      if (tempMatch && isTrustedTempPath(tempMatch[1])) {
        const tempStart = performance.now();
        try {
          const tempPath = tempMatch[1];
          const stat = statSync(tempPath);
          if (stat.size > MAX_TEMP_FILE_INLINE_BYTES) {
            logger.warn({
              sessionId,
              path: tempPath,
              size: stat.size,
              maxBytes: MAX_TEMP_FILE_INLINE_BYTES,
            }, 'timeline-emitter: temp file exceeds inline size; keeping @ref text');
            // Surface the ref so downstream consumers (UI / file-preview)
            // can still resolve the body out-of-band.
            payload = { ...payload, tempFile: tempPath, tempFileSize: stat.size };
          } else {
            const content = readFileSync(tempPath, 'utf-8');
            payload = { ...payload, text: content, tempFile: tempPath };
          }
        } catch { /* file already cleaned up or unreadable — keep original text */ }
        finally {
          traceTempFileMs += performance.now() - tempStart;
        }
      }

      const key = sessionId;
      const resolvedText = String(payload.text ?? '');
      // A hidden re-emit (a user delete of this very message) is never a duplicate
      // send: without this guard deleting a message within 5s of sending it was a
      // silent no-op that still acked "accepted".
      if (!allowDuplicate && opts?.hidden !== true) {
        const prev = this.recentUserMsg.get(key);
        const now = Date.now();
        if (prev && prev.text === resolvedText && now - prev.ts < 5_000) {
          finishTrace('null');
          return null;
        }
        this.recentUserMsg.set(key, { text: resolvedText, ts: now });
      }
    }

    if (type === 'assistant.text' && typeof payload.text === 'string' && isMemoryNoiseTurn(payload.text)) {
      payload = {
        ...payload,
        memoryExcluded: true,
        assistantKind: typeof payload.assistantKind === 'string' ? payload.assistantKind : 'error',
      };
    }

    if (type === 'assistant.text' && typeof payload.text === 'string' && opts?.hidden !== true) {
      recordAssistantFileReadGrants(sessionId, payload.text, { streaming: payload.streaming === true });
    }

    const seq = (this.seqMap.get(sessionId) ?? 0) + 1;
    this.seqMap.set(sessionId, seq);

    let ts = opts?.ts ?? Date.now();
    // Anchor a stable-eventId event to its FIRST-seen ts. Streaming assistant
    // text and its terminal update (⚠️ Turn cancelled / completion / error)
    // share one eventId; without this, a late terminal update — e.g. a delayed
    // stop-settle — is stamped with "now" and sinks below whatever the user
    // sent right after pressing Stop, flipping their order in the timeline
    // (both live via preferTimelineEvent and on reload from the persisted ts).
    const stableEventId = opts?.eventId;
    if (stableEventId != null && type !== 'usage.update' && type !== 'agent.status') {
      const prior = this.buffer.get(sessionId)?.find((e) => e.eventId === stableEventId);
      if (prior && prior.ts < ts) ts = prior.ts;
    }
    let eventId: string;
    if (opts?.eventId) {
      eventId = opts.eventId;
    } else {
      const hashStart = performance.now();
      const payloadJson = JSON.stringify(payload);
      traceEventIdPayloadBytes = Buffer.byteLength(payloadJson);
      eventId = createHash('sha1')
        .update(`${sessionId}\0${type}\0${ts}\0${payloadJson}`)
        .digest('hex')
        .slice(0, 24);
      traceEventIdHashMs += performance.now() - hashStart;
    }

    const event: TimelineEvent = {
      eventId,
      sessionId,
      ts,
      seq,
      epoch: this.epoch,
      ...(typeof session?.sessionInstanceId === 'string' && session.sessionInstanceId
        ? { sessionInstanceId: session.sessionInstanceId }
        : {}),
      ...(typeof session?.runtimeEpoch === 'string' && session.runtimeEpoch
        ? { runtimeEpoch: session.runtimeEpoch }
        : {}),
      source: opts?.source ?? 'daemon',
      confidence: opts?.confidence ?? 'high',
      type,
      payload,
      ...(opts?.hidden ? { hidden: true } : {}),
    };
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'activityEpoch')) {
      recordTimelineEventActivityEpoch(event, opts.activityEpoch ?? null);
    }

    // Ring buffer — stable eventId events replace in-place (streaming delta updates).
    //
    // Invariant: buffer is maintained in monotonically-non-decreasing seq order.
    // `replay()` relies on `buf[0].seq` as the earliest available seq to decide
    // ring-buffer vs JSONL fallback. If we left a replaced entry at its old
    // index after merging in a higher-seq update, `buf[0].seq` could leap
    // forward and force unnecessary JSONL reads — which became a latent
    // correctness bug once `timelineStore.append` went async (PR-A C1):
    // callers like supervision-automation reading via `replay()` would fall
    // through to a JSONL file that hadn't been written yet. We therefore
    // remove the replaced entry from its current index and push the merged
    // event at the end so the buffer stays seq-sorted.
    let buf = this.buffer.get(sessionId);
    if (!buf) {
      buf = [];
      this.buffer.set(sessionId, buf);
    }
    const isStableUpdate = opts?.eventId != null;
    if (isStableUpdate) {
      const existingIdx = buf.findIndex((e) => e.eventId === eventId);
      if (existingIdx >= 0) {
        const merged = preferTimelineEvent(buf[existingIdx]!, event);
        // Splice out the old slot, then push the merged event so it lands at
        // the tail. `seq` on the merged event is the higher of the two by
        // `preferTimelineEvent`'s rules, which keeps the buffer sorted.
        buf.splice(existingIdx, 1);
        buf.push(merged);
      } else {
        buf.push(event);
      }
    } else {
      buf.push(event);
    }
    if (buf.length > MAX_BUFFER) {
      buf.splice(0, buf.length - MAX_BUFFER);
    }

    // Persist to disk — skip intermediate streaming events (streaming: true with stable eventId)
    // to avoid JSONL bloat; the final version (streaming: false) will be persisted by onComplete
    const isStreamingDelta = isStableUpdate && payload.streaming === true;
    if (!incognito && !isStreamingDelta) {
      const appendStart = performance.now();
      timelineStore.append(event);
      traceAppendScheduleMs += performance.now() - appendStart;
      // Mirror per-turn `usage.update` into SQLite so operators can query
      // historical token spend without parsing JSONL. This MUST stay off the
      // daemon event loop: the context-store worker owns SQLite and a large
      // database/page cache or a stalled write must never starve ServerLink.
      // Best-effort — failures degrade usage telemetry only.
      // Final-only: streaming deltas don't reach here.
      //
      // Preserve the eventId idempotency key from the earlier path. The
      // worker-side partial UNIQUE index swallows replay duplicates (e.g.
      // gemini-watcher's deterministic stableId on daemon restart).
      if (type === 'usage.update') {
        const usageStart = performance.now();
        try {
          const sessionRecord = getSession(sessionId);
          const parentSessionName = sessionRecord?.parentSession ?? null;
          const usageRecord = {
            createdAt: ts,
            sessionName: sessionId,
            agentType: typeof payload.agentType === 'string' ? payload.agentType : null,
            provider: typeof payload.provider === 'string' ? payload.provider : null,
            model: typeof payload.model === 'string' ? payload.model : null,
            sessionKind: parentSessionName ? 'sub' : 'main',
            parentSessionName,
            metadataCompleteness: parentSessionName || !sessionId.startsWith('deck_sub_') ? 'complete' : 'partial',
            inputTokens: typeof payload.inputTokens === 'number' ? payload.inputTokens : 0,
            cacheTokens: typeof payload.cacheTokens === 'number' ? payload.cacheTokens : 0,
            outputTokens: typeof payload.outputTokens === 'number' ? payload.outputTokens : 0,
            contextWindow: typeof payload.contextWindow === 'number' ? payload.contextWindow : null,
            costUsd: typeof payload.costUsd === 'number' ? payload.costUsd : null,
            eventId,
          };
          // Keep this fire-and-forget from the emitter's synchronous API, but
          // route it through the bounded worker RPC. `run()` enforces the
          // awaited cap/timeout; a slow store rejects after its budget instead
          // of accumulating unbounded work on the main thread. Tracked in
          // pendingUsageWrites purely so shutdown can drain it -- nothing on
          // this call path (or the heartbeat/ack/send paths) ever awaits it.
          const usageWrite = getContextStoreClient()
            .run('recordTurnUsage', [usageRecord])
            .catch(() => {
              incrementCounter('mem.turn_usage.record_failed', {});
            });
          this.pendingUsageWrites.add(usageWrite);
          void usageWrite.finally(() => this.pendingUsageWrites.delete(usageWrite));
        } catch { /* swallow — telemetry must never escape */ }
        finally {
          traceUsageMs += performance.now() - usageStart;
        }
      }
    }

    // Low-overhead per-session emit accounting. It is opt-in because labels
    // include session ids and should not add cardinality on installations that
    // do not collect delivery telemetry. It remains outside the handler loop so
    // instrumentation cannot delay liveness-critical consumers or server-link
    // delivery.
    if (process.env.IMCODES_TIMELINE_DELIVERY_METRICS === '1') {
      incrementCounter(TIMELINE_DELIVERY_METRICS.DAEMON_SESSION_EMIT, { sessionId, type });
    }

    // Notify handlers
    const handlersStart = performance.now();
    // A user-delete tombstone is persisted and broadcast to viewers, but it is
    // never new agent/user activity: only handlers that opted in (the
    // server-link forwarder) see it, so memory ingestion, supervision, task
    // pairs, cron and peer-audit cannot mistake a delete for output.
    const isTombstone = isUserDeletedTimelineEvent(event);
    for (const [h, includeUserDeleted] of this.handlers) {
      if (isTombstone && !includeUserDeleted) continue;
      traceHandlerCount += 1;
      try { h(event); } catch { /* ignore */ }
    }
    traceHandlersMs += performance.now() - handlersStart;

    finishTrace('event');
    return event;
  }

  /**
   * Subscribe to every emitted event. User-delete tombstones
   * (`isUserDeletedTimelineEvent`) are excluded unless the handler passes
   * `includeUserDeleted` -- only the consumers that mirror the timeline to
   * viewers / the server should.
   */
  on(handler: (e: TimelineEvent) => void, opts?: { includeUserDeleted?: boolean }): () => void {
    this.handlers.set(handler, opts?.includeUserDeleted === true);
    return () => { this.handlers.delete(handler); };
  }

  /** Return a copy of the live in-memory buffer for readers that need the
   * just-emitted event before the async timeline projection catches up. */
  /** Numbers only (diagnostics): how much the in-memory per-session rings hold. */
  memoryStats(): { sessions: number; bufferedEvents: number; maxSessionEvents: number } {
    let events = 0;
    let max = 0;
    for (const ring of this.buffer.values()) { events += ring.length; if (ring.length > max) max = ring.length; }
    return { sessions: this.buffer.size, bufferedEvents: events, maxSessionEvents: max };
  }

  getBufferedEvents(sessionId: string): TimelineEvent[] {
    return [...(this.buffer.get(sessionId) ?? [])];
  }

  /**
   * Replay events after a given seq for a session.
   *
   * Fast path: when the ring buffer's earliest entry already covers
   * `afterSeq + 1`, serve directly from memory — no JSONL hit. This is
   * the common case for tight WS reconnect windows and for in-process
   * readers (e.g. supervision-automation) that emit and read in the
   * same tick.
   *
   * Slow path: when older events were evicted from the buffer, read
   * the JSONL tail and MERGE with the live buffer so callers see both
   * historic events (from disk) and the still-in-buffer head — even
   * when `timelineStore.append` writes are still in flight (PR-A C1
   * made appends async; without this merge the slow path would lose
   * any event whose JSONL write hadn't landed yet).
   */
  replay(sessionId: string, afterSeq: number): { events: TimelineEvent[]; truncated: boolean; source: TimelineResponseSource } {
    const buf = this.buffer.get(sessionId) ?? [];
    // Private history is only this process's bounded ring, never a disk fallback.
    if (isIncognitoSessionName(sessionId) || isIncognitoSession(getSession(sessionId)) || buf.some(e => isIncognitoSession(e.payload))) {
      return {
        events: buf.filter(e => e.seq > afterSeq),
        truncated: buf.length > 0 && afterSeq + 1 < buf[0].seq,
        source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      };
    }

    // Fast path — buffer covers everything from afterSeq+1 forward.
    if (buf.length > 0 && (afterSeq + 1) >= buf[0].seq) {
      const events = buf.filter(e => e.seq > afterSeq);
      return { events, truncated: false, source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER };
    }

    // Slow path — buffer alone can't satisfy the request. Read JSONL
    // tail for the historic portion, then layer in any buffer event
    // not already present on disk (handles async-append in-flight
    // writes + buffer in-place stable-eventId updates).
    const fileEvents = timelineStore.read(sessionId, { epoch: this.epoch, afterSeq });
    if (buf.length === 0) {
      return { events: fileEvents, truncated: false, source: TIMELINE_RESPONSE_SOURCES.JSONL_TAIL };
    }
    const seen = new Set<string>();
    for (const e of fileEvents) seen.add(`${e.epoch}:${e.seq}`);
    const merged: TimelineEvent[] = [...fileEvents];
    for (const e of buf) {
      if (e.seq <= afterSeq) continue;
      const key = `${e.epoch}:${e.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(e);
    }
    merged.sort((a, b) => a.seq - b.seq);
    return { events: merged, truncated: false, source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER_JSONL };
  }

  /**
   * Return up to the latest `limit` non-hidden `tool.call` events for
   * `sessionId` in chronological order from the live in-memory ring buffer
   * (matching the current daemon epoch).
   */
  getRecentToolCallEvents(sessionId: string, limit = 5): TimelineEvent[] {
    const buf = this.buffer.get(sessionId);
    if (!buf || buf.length === 0 || limit <= 0) return [];
    const out: TimelineEvent[] = [];
    for (let i = buf.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const event = buf[i];
      if (!event || event.type !== 'tool.call' || event.hidden === true || event.epoch !== this.epoch) continue;
      out.push(event);
    }
    out.reverse();
    return out;
  }

  /**
   * Return the newest in-memory `usage.update` event for `sessionId` matching
   * the current daemon epoch (including streaming deltas not persisted to SQLite).
   */
  getLatestLiveUsageEvent(sessionId: string): TimelineEvent | null {
    const buf = this.buffer.get(sessionId);
    if (!buf || buf.length === 0) return null;
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const event = buf[i];
      if (event && event.type === 'usage.update' && event.epoch === this.epoch) {
        return event;
      }
    }
    return null;
  }

  /**
   * Drop all in-memory state for a session that has been permanently removed
   * (stopped/closed). Without this the per-session ring buffer + seq/state/
   * dedup maps are retained for EVERY session that ever emitted — an unbounded
   * leak as sub-sessions and discussion sessions churn (the daemon climbs to
   * multiple GB and eventually wedges). The on-disk timeline (timelineStore) is
   * untouched, so deep history still replays from it via the slow path.
   */
  forgetSession(sessionId: string): void {
    this.buffer.delete(sessionId);
    this.seqMap.delete(sessionId);
    this.lastSessionState.delete(sessionId);
    this.lastSignalPayload.delete(signalFingerprintKey(sessionId, 'session.state'));
    this.lastSignalPayload.delete(signalFingerprintKey(sessionId, 'agent.status'));
    this.lastSignalPayload.delete(signalFingerprintKey(sessionId, 'usage.update'));
    this.recentUserMsg.delete(sessionId);
  }
}

export const timelineEmitter = new TimelineEmitter();

registerSessionStateProbeObserver((sessionName, state) => {
  timelineEmitter.emit(sessionName, 'session.state', { state });
});
