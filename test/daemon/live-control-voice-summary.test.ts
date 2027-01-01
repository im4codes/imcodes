import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
  LIVE_CONTROL_VOICE_SUMMARY_ERRORS,
  LIVE_CONTROL_VOICE_SUMMARY_LIMITS,
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  buildVoiceCallSummaryPayload,
  formatVoiceSummaryForHistory,
  hasRenderableVoiceSummaryPayload,
  sanitizeLiveControlVoiceSummaryPayload,
} from '../../shared/live-control-voice-summary.js';

const mockGetSession = vi.fn();
const mockEmit = vi.fn();
const mockHasEventIdPreferred = vi.fn();
const mockReadByTypesPreferred = vi.fn();
const mockReadCompletedTextTail = vi.fn();

vi.mock('../../src/store/session-store.js', () => ({
  getSession: (name: string) => mockGetSession(name),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: (...args: unknown[]) => mockEmit(...args),
  },
}));

vi.mock('../../src/daemon/timeline-store.js', () => ({
  timelineStore: {
    hasEventIdPreferred: (...args: unknown[]) => mockHasEventIdPreferred(...args),
    readByTypesPreferred: (...args: unknown[]) => mockReadByTypesPreferred(...args),
    readCompletedTextTail: (...args: unknown[]) => mockReadCompletedTextTail(...args),
  },
}));

import {
  __resetVoiceSummaryDedupForTests,
  deriveVoiceSummaryEventId,
  handleAppendVoiceSummary,
} from '../../src/daemon/live-control-voice-summary.js';
import { readSessionTextMessages } from '../../src/daemon/session-history.js';

describe('live-control voice summary shared contract & daemon handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetVoiceSummaryDedupForTests();
    mockGetSession.mockReturnValue({ name: 'deck_test_brain' });
    mockHasEventIdPreferred.mockResolvedValue(false);
    mockReadByTypesPreferred.mockResolvedValue([]);
    mockReadCompletedTextTail.mockResolvedValue([]);
  });

  it('rejects empty calls and invalid callIds cleanly', () => {
    expect(buildVoiceCallSummaryPayload({
      callId: 'vc_empty',
      startedAt: 1000,
      turns: [{ role: 'system', text: 'ignored' }, { role: 'user', text: '   ' }],
    })).toBeNull();

    const invalid = sanitizeLiveControlVoiceSummaryPayload({
      callId: 'bad id with spaces!',
      startedAt: 1000,
      endedAt: 2000,
      turns: [{ role: 'user', text: 'hi', ts: 1000 }],
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toBe(LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST);
    }
  });

  it('clamps oversized turns, summary, and total payload bytes', () => {
    const hugeTurns = Array.from({ length: 65 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `turn-${i}-` + 'x'.repeat(900),
      ts: 1000 + i,
    }));
    const res = sanitizeLiveControlVoiceSummaryPayload({
      callId: 'vc_big_1',
      startedAt: 1000,
      endedAt: 9000,
      dispatchCount: 3,
      usedMediaModes: ['audio', 'camera', 'screen', 'invalid'],
      summary: 's'.repeat(3000),
      turns: hugeTurns,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.turns.length).toBeLessThanOrEqual(LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurns);
    expect(res.payload.truncatedTurns).toBe(true);
    expect(res.payload.summary.length).toBeLessThanOrEqual(LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxSummaryChars);
    expect(res.payload.usedMediaModes).toEqual(['audio', 'camera', 'screen']);
    expect(res.payload.memoryExcluded).toBe(true);
    for (const turn of res.payload.turns) {
      expect(turn.text.length).toBeLessThanOrEqual(LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurnChars);
    }
    const bytes = new TextEncoder().encode(JSON.stringify(res.payload)).length;
    expect(bytes).toBeLessThanOrEqual(LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTotalBytes);
  });

  it('persists once idempotently with deterministic eventId and checks session ownership', async () => {
    const send = vi.fn();
    const serverLink = { send } as never;

    const payload = buildVoiceCallSummaryPayload({
      callId: 'vc_dedup_1',
      startedAt: 1000,
      endedAt: 5000,
      dispatchCount: 1,
      usedMediaModes: ['audio', 'camera'],
      turns: [
        { role: 'user', text: 'Check the logs', ts: 1100 },
        { role: 'assistant', text: 'Checking now', ts: 2200 },
      ],
    });
    expect(payload).not.toBeNull();
    expect(hasRenderableVoiceSummaryPayload(payload)).toBe(true);

    mockGetSession.mockReturnValueOnce(undefined);
    const missing = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 'cmd_missing',
      sessionName: 'deck_unknown_brain',
      payload,
    }, serverLink);
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe(LIVE_CONTROL_VOICE_SUMMARY_ERRORS.SESSION_NOT_FOUND);
    expect(mockEmit).not.toHaveBeenCalled();

    const expectedEventId = deriveVoiceSummaryEventId('deck_test_brain', 'vc_dedup_1');
    const first = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 'cmd_1',
      sessionName: 'deck_test_brain',
      payload,
    }, serverLink);
    expect(first).toEqual({ ok: true, deduplicated: false });
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(
      'deck_test_brain',
      LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
      payload,
      { source: 'daemon', confidence: 'high', eventId: expectedEventId },
    );

    const dup = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 'cmd_2',
      sessionName: 'deck_test_brain',
      payload,
    }, serverLink);
    expect(dup).toEqual({ ok: true, deduplicated: true });
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent same-callId requests so only one emit fires', async () => {
    let resolveLookup!: (v: boolean) => void;
    mockHasEventIdPreferred.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveLookup = resolve; }),
    );
    const serverLink = { send: vi.fn() } as never;
    const cmd = {
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      sessionName: 'deck_test_brain',
      payload: {
        callId: 'vc_race_1',
        startedAt: 1000,
        endedAt: 2000,
        turns: [{ role: 'user', text: 'Concurrent retry', ts: 1500 }],
      },
    };

    const p1 = handleAppendVoiceSummary({ ...cmd, commandId: 'c1' }, serverLink);
    const p2 = handleAppendVoiceSummary({ ...cmd, commandId: 'c2' }, serverLink);
    resolveLookup(false);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.deduplicated, r2.deduplicated].sort()).toEqual([false, true]);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockHasEventIdPreferred).toHaveBeenCalledTimes(1);
  });

  it('fails closed when exact lookup errors and isolates identical callIds across sessions', async () => {
    const serverLink = { send: vi.fn() } as never;
    mockHasEventIdPreferred.mockRejectedValueOnce(new Error('projection_busy'));
    const failed = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 'cmd_fail',
      sessionName: 'deck_test_brain',
      payload: {
        callId: 'vc_err_1',
        startedAt: 1000,
        endedAt: 2000,
        turns: [{ role: 'user', text: 'Should not emit on lookup failure', ts: 1500 }],
      },
    }, serverLink);
    expect(failed.ok).toBe(false);
    expect(mockEmit).not.toHaveBeenCalled();

    mockHasEventIdPreferred.mockResolvedValue(false);
    mockGetSession.mockReturnValue({ name: 'other' });
    const s1 = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 's1',
      sessionName: 'deck_a_brain',
      payload: { callId: 'vc_shared', startedAt: 1, endedAt: 2, turns: [{ role: 'user', text: 'A', ts: 1 }] },
    }, serverLink);
    const s2 = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 's2',
      sessionName: 'deck_b_brain',
      payload: { callId: 'vc_shared', startedAt: 1, endedAt: 2, turns: [{ role: 'user', text: 'B', ts: 1 }] },
    }, serverLink);
    expect(s1.deduplicated).toBe(false);
    expect(s2.deduplicated).toBe(false);
    expect(mockEmit).toHaveBeenCalledTimes(2);
    expect(deriveVoiceSummaryEventId('deck_a_brain', 'vc_shared'))
      .not.toBe(deriveVoiceSummaryEventId('deck_b_brain', 'vc_shared'));
  });

  it('deduplicates against already-persisted SQLite timeline rows after restart (no 100-row cap)', async () => {
    const serverLink = { send: vi.fn() } as never;
    const expectedEventId = deriveVoiceSummaryEventId('deck_test_brain', 'vc_restart_1');
    mockHasEventIdPreferred.mockResolvedValueOnce(true);
    const res = await handleAppendVoiceSummary({
      type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
      commandId: 'cmd_restart',
      sessionName: 'deck_test_brain',
      payload: {
        callId: 'vc_restart_1',
        startedAt: 1000,
        endedAt: 2000,
        turns: [{ role: 'user', text: 'Persisted before restart', ts: 1500 }],
      },
    }, serverLink);
    expect(res).toEqual({ ok: true, deduplicated: true });
    expect(mockHasEventIdPreferred).toHaveBeenCalledWith('deck_test_brain', expectedEventId);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('includes concise voice call summary text in session_history', async () => {
    const payload = buildVoiceCallSummaryPayload({
      callId: 'vc_hist_1',
      startedAt: 1000,
      endedAt: 11000,
      dispatchCount: 1,
      usedMediaModes: ['audio', 'screen'],
      turns: [
        { role: 'user', text: 'Fix the failing test', ts: 1500 },
        { role: 'assistant', text: 'Dispatched to current session', ts: 3000 },
      ],
    })!;
    expect(formatVoiceSummaryForHistory(payload)).toContain('Voice Call Summary');
    mockReadByTypesPreferred.mockResolvedValueOnce([
      {
        eventId: 'ev_vs_1',
        type: LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
        ts: 12000,
        hidden: false,
        payload,
      },
    ]);
    const messages = await readSessionTextMessages('deck_test_brain', 10);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('assistant');
    expect(messages[0]?.text).toContain('[Voice Call Summary');
    expect(messages[0]?.text).toContain('screen');
  });
});
