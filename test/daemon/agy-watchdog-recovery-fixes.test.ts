import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendHandoffNoteToPack,
  buildAgyWatchdogHandoffNote,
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
