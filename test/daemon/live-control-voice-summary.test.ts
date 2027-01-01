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
    readByTypesPreferred: (...args: unknown[]) => mockReadByTypesPreferred(...args),
    readCompletedTextTail: (...args: unknown[]) => mockReadCompletedTextTail(...args),
  },
}));

import {
  __resetVoiceSummaryDedupForTests,
  handleAppendVoiceSummary,
} from '../../src/daemon/live-control-voice-summary.js';
import { readSessionTextMessages } from '../../src/daemon/session-history.js';

describe('live-control voice summary shared contract & daemon handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetVoiceSummaryDedupForTests();
    mockGetSession.mockReturnValue({ name: 'deck_test_brain' });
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

  it('persists once idempotently with zero wakeup and checks session ownership', async () => {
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
      { source: 'daemon', confidence: 'high' },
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

  it('deduplicates against already-persisted SQLite timeline rows after restart', async () => {
    const serverLink = { send: vi.fn() } as never;
    mockReadByTypesPreferred.mockResolvedValueOnce([
      {
        eventId: 'ev_existing',
        type: LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
        ts: 2000,
        payload: { callId: 'vc_restart_1' },
      },
    ]);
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
