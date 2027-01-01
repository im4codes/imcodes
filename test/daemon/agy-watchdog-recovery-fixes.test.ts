import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendHandoffNoteToPack,
  buildAgyWatchdogHandoffNote,
  formatRecentToolCallsForHandoff,
} from '../../src/daemon/agy-watchdog-handoff-hint.js';
import {
  mergeLiveUsageIntoHistoryEvents,
  resolvePreferredLiveUsageEvent,
} from '../../src/daemon/timeline-history-selection.js';
import { TimelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import {
  FAILED_QUEUE_ENTRY_RETENTION_MS,
  TransportQueueStore,
} from '../../src/daemon/transport-queue-store.js';
import { AgyAcpProvider } from '../../src/agent/providers/agy-acp.js';
import { AgyForegroundOwnership } from '../../src/agent/agy-foreground-ownership.js';
import type { AgyTranscriptRow } from '../../src/agent/agy-transcript-bridge.js';
import type { CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';
import logger from '../../src/util/logger.js';

function makeAgySessionState(acpSessionId = 'native-conv-fixes-1') {
  const foreground = new AgyForegroundOwnership();
  foreground.authoritative = true;
  return {
    routeId: 'route-fixes-1',
    acpSessionId,
    loaded: true,
    modeApplied: true,
    promptInFlight: true,
    replaying: false,
    cancelled: false,
    stoppedByCancel: false,
    turnGeneration: 1,
    settledGeneration: 0,
    activePromptGenerations: new Set<number>([1]),
    activePromptAdmissions: new Set<string>(),
    currentMessageId: null,
    currentText: '',
    toolCalls: new Map(),
    emittedToolSignatures: new Map<string, string>(),
    lastStatusSignature: null,
    lastActivityAt: 1_000,
    lastTurnUsage: undefined as Record<string, unknown> | undefined,
    agyReactive: false,
    agyReactiveLastActivityAt: 1_000,
    agyNativeToolOrder: [],
    agySettledAcpToolCallIds: new Set<string>(),
    agyUnmatchedAcpSettlements: [],
    agyBridges: new Map(),
    agyForeground: foreground,
    agyNativeUsedInTurn: undefined as boolean | undefined,
    agyStreamTimeoutAt: undefined as number | undefined,
    agyStreamTimeoutCount: undefined as number | undefined,
    agyRetryableErrorAt: undefined as number | undefined,
    agyRetryableErrorCount: undefined as number | undefined,
  };
}

function makeUsageEvent(overrides: Partial<TimelineEvent> & { epoch: number; seq: number; ts: number; eventId: string }): TimelineEvent {
  return {
    sessionId: 'deck_agy_usage_brain',
    type: 'usage.update',
    payload: { inputTokens: 0, contextWindow: 1_000_000 },
    source: 'daemon',
    confidence: 'high',
    ...overrides,
  };
}

describe('AGY watchdog recovery handoff hint', () => {
  it('builds a concise redacted note with optional timeout and retryable error counts', () => {
    const base = buildAgyWatchdogHandoffNote({ minutes: 12 });
    expect(base).toContain('12 minute(s)');
    expect(base).not.toContain('stream idle timeout');
    expect(base).not.toContain('retryable API error');
    expect(base).toMatch(/raw video\/media/i);
    expect(base).toMatch(/contact sheets|smaller incremental batches/i);

    const withBoth = buildAgyWatchdogHandoffNote({
      minutes: 12,
      streamTimeoutCount: 2,
      retryableErrorCount: 1,
    });
    expect(withBoth).toContain('2 upstream stream idle timeouts');
    expect(withBoth).toContain('1 retryable API error');
    expect(withBoth).not.toMatch(/https?:\/\//i);
  });

  it('appends notes without dropping empty-pack fallback and leaves manual handoffs untouched', () => {
    const pack: CrossVendorHandoffPack = {
      text: 'Prior conversation summary',
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 100, seq: 10, ts: 1_000 },
      createdAt: 1_000,
      tokenCount: 10,
    };
    expect(appendHandoffNoteToPack(pack, undefined, {
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: pack.cutoff,
    })).toBe(pack);

    const note = buildAgyWatchdogHandoffNote({ minutes: 12, streamTimeoutCount: 1, retryableErrorCount: 2 });
    const appended = appendHandoffNoteToPack(pack, note, {
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: pack.cutoff,
    });
    expect(appended?.text).toContain('Prior conversation summary');
    expect(appended?.text).toContain(note);
    expect((appended?.tokenCount ?? 0)).toBeGreaterThan(pack.tokenCount);

    // Preserved queued-message drains still carry the recovery note even if the pack build yielded empty.
    const noteOnly = appendHandoffNoteToPack(undefined, note, {
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 200, seq: 0, ts: 2_000 },
    });
    expect(noteOnly?.text).toBe(note);
    expect(noteOnly?.sourceAgentType).toBe('agy-sdk');
    expect(noteOnly?.sourceRuntimeType).toBe('transport');
  });
});

describe('AGY non-timeout retryable ERROR_MESSAGE visibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs redacted warn, increments retryable counter, emits retrying status without overriding stream timeout, and clears on live output', () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgySessionState();
    (provider as any).sessions.set(state.routeId, state);
    (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);

    const statuses: Array<{ status: string; label?: string }> = [];
    provider.onStatus((_sid, update) => {
      statuses.push({ status: update.status, label: update.label });
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const makeRawRow = (stepIndex: number): AgyTranscriptRow => ({
      step_index: stepIndex,
      source: 'SYSTEM',
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'POST https://secret.example.invalid/v1?token=TOPSECRET 10.20.30.40: write: connection reset by peer',
      error_code: 14,
      created_at: '2027-01-01T10:02:13Z',
    });

    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, makeRawRow(42));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [warnFields, warnMsg] = warnSpy.mock.calls[0]!;
    expect(warnMsg).toBe('AGY transcript reported retryable ERROR_MESSAGE');
    expect(warnFields).toMatchObject({
      errorKind: 'retryable_error',
      errorSummary: 'connection reset by peer',
      retryableErrorCount: 1,
    });
    expect(JSON.stringify(warnFields)).not.toContain('secret.example.invalid');
    expect(JSON.stringify(warnFields)).not.toContain('10.20.30.40');
    expect(JSON.stringify(warnFields)).not.toContain('TOPSECRET');

    expect(statuses).toContainEqual({ status: 'thinking', label: 'API error — retrying...' });
    expect(provider.getSessionDiagnostics(state.routeId)).toMatchObject({
      retryableErrorCount: 1,
    });
    expect(provider.getActiveWorkSnapshot(state.routeId)).toMatchObject({
      retryableErrorCount: 1,
    });

    // If a stream idle timeout is already active, retryable errors increment count
    // without overwriting the more specific stream-timeout label.
    statuses.length = 0;
    state.agyStreamTimeoutCount = 1;
    state.agyStreamTimeoutAt = Date.now();
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, makeRawRow(43));
    expect(state.agyRetryableErrorCount).toBe(2);
    expect(statuses.some((s) => s.label === 'API error — retrying...')).toBe(false);

    // Live PLANNER_RESPONSE clears both counters cleanly.
    (provider as any).handleAgyTranscriptRow(
      state.routeId,
      state,
      state.acpSessionId,
      { step_index: 44, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' },
    );
    expect(state.agyRetryableErrorCount).toBeUndefined();
    expect(state.agyRetryableErrorAt).toBeUndefined();
    expect(state.agyStreamTimeoutCount).toBeUndefined();
    expect(state.agyStreamTimeoutAt).toBeUndefined();

    // Also verify non-empty authoritative thought chunk clears retryable-only state.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, makeRawRow(45));
    expect(state.agyRetryableErrorCount).toBe(1);
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Resuming analysis' },
      },
    });
    expect(state.agyRetryableErrorCount).toBeUndefined();
    expect(state.agyRetryableErrorAt).toBeUndefined();
  });
});

describe('AGY authoritative usage_update and live timeline history overlay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('processes ACP usage_update under agyForeground.authoritative only while promptInFlight and not cancelled', () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgySessionState();
    (provider as any).sessions.set(state.routeId, state);
    (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);

    const usages: Array<Record<string, unknown>> = [];
    provider.onUsage((_sid, usage) => {
      usages.push(usage as unknown as Record<string, unknown>);
    });

    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 126_000,
        size: 1_000_000,
      },
    });
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      finalized: false,
      usage: { input_tokens: 126_000, model_context_window: 1_000_000 },
    });
    // Authoritative-mode ACP usage_update has no turn id, so it must not mutate
    // finalized per-turn usage fields owned by the native transcript / RPC result.
    expect(state.agyNativeUsedInTurn).toBeUndefined();
    expect(state.lastTurnUsage).toBeUndefined();

    // Suppressed when cancelled or idle.
    usages.length = 0;
    state.cancelled = true;
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 200_000,
        size: 1_000_000,
      },
    });
    state.cancelled = false;
    state.promptInFlight = false;
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 200_000,
        size: 1_000_000,
      },
    });
    expect(usages).toHaveLength(0);

    // Other authoritative-suppressed updates remain dropped.
    state.promptInFlight = true;
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: {
        sessionUpdate: 'plan_update',
        entries: [],
      },
    });
    expect(usages).toHaveLength(0);
  });

  it('buffers streaming usage.update without persisting to SQLite and pins strictly newer live usage on latest window only', () => {
    const emitter = new TimelineEmitter();
    const appendSpy = vi.spyOn(timelineStore, 'append').mockImplementation(() => {});
    const sessionId = 'deck_agy_usage_brain';

    const resetEvent = makeUsageEvent({
      eventId: 'usage-reset-1',
      epoch: emitter.epoch,
      seq: 1,
      ts: 1_000,
      payload: { inputTokens: 0, contextWindow: 1_000_000 },
    });

    const emittedLive = emitter.emit(
      sessionId,
      'usage.update',
      { inputTokens: 126_000, contextWindow: 1_000_000, streaming: true },
      { eventId: 'usage-live-1', source: 'daemon', confidence: 'high' },
    );
    expect(appendSpy).not.toHaveBeenCalled();

    const latestLive = emitter.getLatestLiveUsageEvent(sessionId);
    expect(latestLive).toEqual(emittedLive);
    expect(latestLive?.epoch).toBe(emitter.epoch);

    const preferred = resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: undefined,
      beforeTs: undefined,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: ['session.state'],
      contentTypes: ['user.message', 'usage.update'],
      existingEvents: [resetEvent],
      liveUsageEvent: latestLive,
    });
    expect(preferred).toEqual(emittedLive);

    // Filtered text-only views omit usage.update even when live usage exists.
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: undefined,
      beforeTs: undefined,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: [],
      contentTypes: ['user.message', 'assistant.text'],
      existingEvents: [resetEvent],
      liveUsageEvent: latestLive,
    })).toBeUndefined();

    const merged = mergeLiveUsageIntoHistoryEvents([resetEvent], preferred!);
    expect(merged.map((e) => e.eventId)).toEqual(['usage-reset-1', 'usage-live-1']);

    // Historical pagination (`beforeTs`) must never inject live current-epoch usage.
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: undefined,
      beforeTs: 500,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: ['usage.update'],
      existingEvents: [resetEvent],
      liveUsageEvent: latestLive,
    })).toBeUndefined();

    // Older epoch must never inject live current-epoch usage.
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: undefined,
      beforeTs: undefined,
      requestedEpoch: emitter.epoch - 10,
      currentEpoch: emitter.epoch,
      stateTypes: ['usage.update'],
      existingEvents: [resetEvent],
      liveUsageEvent: latestLive,
    })).toBeUndefined();

    // Older-than-afterTs or older-than-afterSeq live event must not be injected.
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: emittedLive.ts,
      afterSeq: undefined,
      beforeTs: undefined,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: ['usage.update'],
      existingEvents: [],
      liveUsageEvent: latestLive,
    })).toBeUndefined();
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: emittedLive.seq,
      beforeTs: undefined,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: ['usage.update'],
      existingEvents: [],
      liveUsageEvent: latestLive,
    })).toBeUndefined();

    // Older live event must not override a newer SQLite usage event.
    const newerPersisted = makeUsageEvent({
      eventId: 'usage-persisted-newer',
      epoch: emitter.epoch,
      seq: emittedLive.seq + 5,
      ts: emittedLive.ts + 5_000,
      payload: { inputTokens: 150_000, contextWindow: 1_000_000 },
    });
    expect(resolvePreferredLiveUsageEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      afterSeq: undefined,
      beforeTs: undefined,
      requestedEpoch: undefined,
      currentEpoch: emitter.epoch,
      stateTypes: ['usage.update'],
      existingEvents: [newerPersisted],
      liveUsageEvent: latestLive,
    })).toBeUndefined();
  });
});

describe('TransportQueueStore.pruneExpiredTerminalEntries', () => {
  let tmpDir: string;
  let store: TransportQueueStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'imcodes-queue-prune-'));
    store = new TransportQueueStore(join(tmpDir, 'transport-queue.sqlite'));
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prunes terminal entries at or older than 24h, cleans orphaned private material, bumps only affected session versions, and preserves live and recent rows', () => {
    expect(FAILED_QUEUE_ENTRY_RETENTION_MS).toBe(24 * 60 * 60 * 1000);
    const now = 1_800_000_000_000;
    const cutoff = now - FAILED_QUEUE_ENTRY_RETENTION_MS;
    const db = (store as any).db;

    const insertRow = (
      sessionName: string,
      clientMessageId: string,
      status: string,
      updatedAt: number,
      withPrivateMaterial: boolean,
    ) => {
      store.enqueue({
        sessionName,
        clientMessageId,
        text: `msg-${clientMessageId}`,
        now: updatedAt - 10,
        ...(withPrivateMaterial
          ? { privateMaterialJson: JSON.stringify({ attachments: [{ id: clientMessageId, name: 'a.txt', size: 1, mimeType: 'text/plain', path: '/tmp/a.txt' }] }) }
          : {}),
      });
      db.prepare(`UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?`)
        .run(status, updatedAt, sessionName, clientMessageId);
    };

    const sAffected = 'deck_prune_affected_brain';
    const sRecentOnly = 'deck_prune_recent_brain';

    insertRow(sAffected, 'old-failed', 'failed', cutoff - 1, true);
    insertRow(sAffected, 'boundary-expired', 'expired', cutoff, true);
    insertRow(sAffected, 'old-evicted', 'capacity_evicted', cutoff - 5_000, false);
    insertRow(sAffected, 'old-cancelled', 'cancelled', cutoff - 10_000, false);
    insertRow(sAffected, 'recent-failed', 'failed', cutoff + 1, true);
    insertRow(sAffected, 'old-queued', 'queued', cutoff - 7 * 24 * 60 * 60 * 1000, true);
    insertRow(sAffected, 'old-handoff', 'handoff_inflight', cutoff - 7 * 24 * 60 * 60 * 1000, true);

    insertRow(sRecentOnly, 'recent-only-failed', 'failed', cutoff + 60_000, true);

    const readVersion = (sessionName: string): number =>
      Number((db.prepare('SELECT pending_message_version AS v FROM queue_meta WHERE session_name = ?').get(sessionName) as { v: number }).v);
    const affectedVersionBefore = readVersion(sAffected);
    const recentVersionBefore = readVersion(sRecentOnly);

    const result = store.pruneExpiredTerminalEntries(now);
    expect(result.prunedCount).toBe(4);
    expect(result.sessions).toEqual([sAffected]);

    const remainingAffected = db.prepare(`SELECT client_message_id AS id FROM queue_entries WHERE session_name = ? ORDER BY client_message_id`)
      .all(sAffected)
      .map((r: { id: string }) => r.id);
    expect(remainingAffected).toEqual(['old-handoff', 'old-queued', 'recent-failed']);

    const remainingPrivateAffected = db.prepare(`SELECT client_message_id AS id FROM queue_private_material WHERE session_name = ? ORDER BY client_message_id`)
      .all(sAffected)
      .map((r: { id: string }) => r.id);
    expect(remainingPrivateAffected).toEqual(['old-handoff', 'old-queued', 'recent-failed']);

    expect(readVersion(sAffected)).toBe(affectedVersionBefore + 1);
    expect(readVersion(sRecentOnly)).toBe(recentVersionBefore);

    // Idempotent on subsequent sweeps.
    expect(store.pruneExpiredTerminalEntries(now)).toEqual({ prunedCount: 0, sessions: [] });
  });
});

describe('AGY watchdog handoff recent tool calls, zero-clobber usage guard, and clearTerminalFailedEntries', () => {
  let tmpDir: string;
  let store: TransportQueueStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'imcodes-queue-clear-failed-'));
    store = new TransportQueueStore(join(tmpDir, 'transport-queue.sqlite'));
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('formats up to the last 5 unredacted tool calls (preserving exact paths, VideoOptions, and commands) and appends them to the watchdog note', () => {
    const events: TimelineEvent[] = [
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 1, ts: 1, eventId: 'e1', source: 'daemon', confidence: 'high', payload: { tool: 'read_file', input: { Path: '/home/k/old-0.txt' } } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 2, ts: 2, eventId: 'e2', source: 'daemon', confidence: 'high', payload: { tool: 'read_file', input: { Path: '/home/k/hidden.mp4' } }, hidden: true },
      { sessionId: 's', type: 'assistant.text', epoch: 1, seq: 3, ts: 3, eventId: 'e3', source: 'daemon', confidence: 'high', payload: { text: 'not a tool call' } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 4, ts: 4, eventId: 'e4', source: 'daemon', confidence: 'high', payload: { tool: 'read_file', input: { Path: '/home/k/demo/raw-recording.mp4', VideoOptions: { StartTime: 0, EndTime: 60000, ContentLayers: ['frames', 'audio'] } } } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 5, ts: 5, eventId: 'e5', source: 'daemon', confidence: 'high', payload: { tool: 'run_command', input: { CommandLine: 'ffmpeg -i /home/k/demo/raw-recording.mp4 -t 15 /home/k/demo/slice.mp4\n&& ls -la' } } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 6, ts: 6, eventId: 'e6', source: 'daemon', confidence: 'high', payload: { raw: { title: 'exec_remote', rawInput: { nodeId: '2519154400', command: 'uname -a' } } } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 7, ts: 7, eventId: 'e7', source: 'daemon', confidence: 'high', payload: { tool: 'search_web', input: { query: 'a'.repeat(300) } } },
      { sessionId: 's', type: 'tool.call', epoch: 1, seq: 8, ts: 8, eventId: 'e8', source: 'daemon', confidence: 'high', payload: { tool: 'read_file', input: { Path: '/home/k/0123456789abcdef0123456789abcdef01234567/out.mp4' } } },
    ];

    const lines = formatRecentToolCallsForHandoff(events);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain('/home/k/demo/raw-recording.mp4');
    expect(lines[0]).toContain('VideoOptions={"StartTime":0,"EndTime":60000,"ContentLayers":["frames","audio"]}');
    expect(lines[1]).toContain('ffmpeg -i /home/k/demo/raw-recording.mp4 -t 15 /home/k/demo/slice.mp4 && ls -la');
    expect(lines[2]).toBe('exec_remote: command=uname -a nodeId=2519154400');
    expect(Array.from(lines[3]!).length).toBeLessThanOrEqual(220);
    expect(lines[3]!.endsWith('…')).toBe(true);
    // Owner ruling: same-session handoff must NOT scrub real hex40 paths/SHAs.
    expect(lines[4]).toBe('read_file: Path=/home/k/0123456789abcdef0123456789abcdef01234567/out.mp4');
    expect(lines.join('\n')).not.toContain('hidden.mp4');
    expect(lines.join('\n')).not.toContain('old-0.txt');

    const note = buildAgyWatchdogHandoffNote({ minutes: 12, streamTimeoutCount: 2, recentToolCalls: lines });
    expect(note).toContain('Recent tool calls immediately before the stall:');
    expect(note).toContain('do not blindly re-run an interrupted long-running command without checking its live status first');
    expect(note).toContain('/home/k/0123456789abcdef0123456789abcdef01234567/out.mp4');

    const emitter = new TimelineEmitter();
    emitter.emit('deck_ring_test', 'tool.call', { tool: 't1', input: { Path: '/tmp/1' } });
    emitter.emit('deck_ring_test', 'tool.call', { tool: 't_hidden', input: { Path: '/tmp/h' } }, { hidden: true });
    emitter.emit('deck_ring_test', 'tool.call', { tool: 't2', input: { Path: '/tmp/2' } });
    emitter.emit('deck_ring_test', 'tool.call', { tool: 't3', input: { Path: '/tmp/3' } });
    expect(emitter.getRecentToolCallEvents('deck_ring_test', 2).map((e) => (e.payload as { tool: string }).tool)).toEqual(['t2', 't3']);
  });

  it('ignores regressive 0-token mid-turn authoritative ACP usage_update once positive usage was seen, while allowing 0 on fresh turns and resetting per turn', () => {
    const provider = new AgyAcpProvider();
    const emitted: Array<{ inputTokens?: number; contextWindow?: number }> = [];
    provider.onUsage((_sid, update) => {
      emitted.push({
        inputTokens: update.usage?.input_tokens,
        contextWindow: update.usage?.model_context_window,
      });
    });
    const state = makeAgySessionState('native-zero-clobber');
    const emitAuth = (provider as any).emitAuthoritativeAgyUsageUpdate.bind(provider) as (
      routeId: string,
      s: ReturnType<typeof makeAgySessionState>,
      u: Record<string, unknown>,
    ) => void;

    // 1. Fresh turn with no prior positive usage: 0 is allowed.
    emitAuth('route-fixes-1', state, { used: 0, input_tokens: 0, size: 1_000_000 });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({ inputTokens: 0, contextWindow: 1_000_000 });

    // 2. Positive update sets live floor without mutating lastTurnUsage or agyNativeUsedInTurn.
    emitAuth('route-fixes-1', state, { used: 126_000, size: 1_000_000 });
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({ inputTokens: 126_000, contextWindow: 1_000_000 });
    expect(state.lastTurnUsage).toBeUndefined();
    expect(state.agyNativeUsedInTurn).toBeUndefined();

    // 3. Spurious mid-turn 0-token updates (both raw used=0 and explicit input_tokens=0) are ignored.
    emitAuth('route-fixes-1', state, { used: 0, size: 1_000_000 });
    emitAuth('route-fixes-1', state, { used: 0, input_tokens: 0, size: 1_000_000 });
    expect(emitted).toHaveLength(2);

    // 4. Higher positive usage continues emitting cleanly.
    emitAuth('route-fixes-1', state, { used: 140_000, size: 1_000_000 });
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toEqual({ inputTokens: 140_000, contextWindow: 1_000_000 });

    // 5. After compaction reset, floor resets cleanly so 0 is accepted again.
    (provider as any).handleAgyTranscriptRow('route-fixes-1', state, state.acpSessionId, {
      stepIndex: 99,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      content: '# Resuming from a compaction\nsummary text',
    } as AgyTranscriptRow);
    const countAfterCompact = emitted.length;
    emitAuth('route-fixes-1', state, { used: 0, input_tokens: 0, size: 1_000_000 });
    expect(emitted).toHaveLength(countAfterCompact + 1);
    expect(emitted.at(-1)?.inputTokens).toBe(0);
  });

  it('clearTerminalFailedEntries removes only terminal failed statuses and orphaned private material for one session while preserving live queued and handoff_inflight rows', () => {
    const now = 1_800_000_000_000;
    const db = (store as any).db;
    const insertRow = (sessionName: string, id: string, status: string, withPrivate = true) => {
      store.enqueue({
        sessionName,
        clientMessageId: id,
        text: `msg-${id}`,
        now,
        ...(withPrivate
          ? { privateMaterialJson: JSON.stringify({ attachments: [{ id, name: 'a.txt', size: 1, mimeType: 'text/plain', path: '/tmp/a.txt' }] }) }
          : {}),
      });
      db.prepare('UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?')
        .run(status, now, sessionName, id);
    };

    const target = 'deck_clear_target_brain';
    const other = 'deck_clear_other_brain';
    insertRow(target, 't-failed', 'failed');
    insertRow(target, 't-expired', 'expired');
    insertRow(target, 't-evicted', 'capacity_evicted');
    insertRow(target, 't-cancelled', 'cancelled');
    insertRow(target, 't-queued', 'queued');
    insertRow(target, 't-handoff', 'handoff_inflight');
    insertRow(other, 'o-failed', 'failed');

    const vBefore = Number((db.prepare('SELECT pending_message_version AS v FROM queue_meta WHERE session_name = ?').get(target) as { v: number }).v);
    const cleared = store.clearTerminalFailedEntries(target, now + 10);
    expect(cleared.clearedCount).toBe(4);
    expect(cleared.snapshot.pendingMessageVersion).toBe(vBefore + 1);
    expect(cleared.snapshot.failedMessageEntries).toEqual([]);
    expect(cleared.snapshot.pendingMessageEntries.map((e) => e.clientMessageId).sort()).toEqual(['t-handoff', 't-queued']);

    const remainingPrivate = db.prepare('SELECT client_message_id AS id FROM queue_private_material WHERE session_name = ? ORDER BY client_message_id')
      .all(target)
      .map((r: { id: string }) => r.id);
    expect(remainingPrivate).toEqual(['t-handoff', 't-queued']);

    // Other session untouched.
    const otherRemaining = db.prepare('SELECT client_message_id AS id FROM queue_entries WHERE session_name = ?')
      .all(other)
      .map((r: { id: string }) => r.id);
    expect(otherRemaining).toEqual(['o-failed']);

    // Idempotent no-op does not bump version again.
    const noop = store.clearTerminalFailedEntries(target, now + 20);
    expect(noop.clearedCount).toBe(0);
    expect(noop.snapshot.pendingMessageVersion).toBe(vBefore + 1);
  });
});
