import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MSG_COMMAND_ACK, MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import { extractCleanMessagePreviewText } from '@shared/pc-voice-global.js';
import type { GlobalTaskSummaryRow } from '@shared/global-task-mode.js';
import type { TimelineEvent } from '../../src/shared/timeline/types.js';
import { getPendingQuestionKey, type AskQuestionDisposition } from '../src/ask-question-dismiss.js';
import type { SubSession } from '../src/hooks/useSubSessions.js';
import type { SessionInfo } from '../src/types.js';

const { sendSessionViaHttpMock } = vi.hoisted(() => ({
  sendSessionViaHttpMock: vi.fn(),
}));

vi.mock('../src/session-send-transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/session-send-transport.js')>();
  return {
    ...actual,
    sendSessionViaHttpOptionalScope: (...args: unknown[]) => sendSessionViaHttpMock(...args),
  };
});

import {
  buildPcAppStatusActiveTasks,
  computePcAppTaskCounts,
  dispatchGlobalVoiceTextToActiveSession,
  extractGlobalVoiceRecentMessages,
  hasOpenInlineAskQuestion,
  mapSessionStateToGlobalVoiceState,
  resolveGlobalVoiceActiveTarget,
  resolvePcAppDesktopStatusPayload,
  resolvePcAppStatusTasksAndCounts,
  type GlobalVoiceWsClient,
} from '../src/pc-voice-active-target.js';
import { brainKey } from '../src/global-task-mode-store.js';
import { isPcAppStatusTickerSupported } from '../src/native-platform.js';
import { truncateUnicodeSafe } from '../../shared/pc-voice-global.js';
import type { GlobalTaskSummaryRow } from '@shared/global-task-mode.js';

function makeEvent(
  id: string,
  type: 'user.message' | 'assistant.text',
  text: string,
  extra: { hidden?: boolean; deleted?: boolean; automation?: boolean; ts?: number } = {},
): TimelineEvent {
  return {
    eventId: id,
    sessionId: 'deck_proj_brain',
    ts: extra.ts ?? 1_000,
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    ...(extra.hidden ? { hidden: true } : {}),
    type,
    payload: {
      text,
      ...(extra.deleted ? { deleted: true } : {}),
      ...(extra.automation ? { automation: true } : {}),
    },
  };
}

const MAIN_SESSION: SessionInfo = {
  name: 'deck_proj_brain',
  project: 'proj',
  role: 'brain',
  agentType: 'codex-sdk',
  state: 'running',
  label: 'Main Brain',
};

const SUB_SESSION: SubSession = {
  id: 'sub1',
  serverId: 'srv-1',
  sessionName: 'deck_sub_sub1',
  type: 'codex-sdk',
  runtimeType: 'transport',
  label: 'Worker Sub',
  state: 'idle',
  createdAt: 1,
  updatedAt: 1,
} as SubSession;

describe('pc-voice-active-target', () => {
  beforeEach(() => {
    sendSessionViaHttpMock.mockReset();
  });

  it('maps session runtime states including AskQuestion waiting precedence', () => {
    expect(mapSessionStateToGlobalVoiceState('running', false)).toBe('running');
    expect(mapSessionStateToGlobalVoiceState('queued', false)).toBe('running');
    expect(mapSessionStateToGlobalVoiceState('idle', false)).toBe('idle');
    expect(mapSessionStateToGlobalVoiceState('error', false)).toBe('error');
    expect(mapSessionStateToGlobalVoiceState('stopped', false)).toBe('stopped');
    expect(mapSessionStateToGlobalVoiceState('running', true)).toBe('waiting');
  });

  it('extracts up to 5 visible recent messages while filtering hidden, deleted, automation, and task markers', () => {
    const events: TimelineEvent[] = [
      makeEvent('e1', 'user.message', 'older 1', { ts: 1 }),
      makeEvent('e2', 'assistant.text', 'older 2', { ts: 2 }),
      makeEvent('e3', 'user.message', 'hidden msg', { hidden: true, ts: 3 }),
      makeEvent('e4', 'assistant.text', 'deleted msg', { deleted: true, ts: 4 }),
      makeEvent('e5', 'user.message', 'internal automation', { automation: true, ts: 5 }),
      makeEvent('e6', 'user.message', 'visible 3', { ts: 6 }),
      makeEvent('e7', 'assistant.text', 'visible 4\n<!-- IMCODES_TASK STARTED tsk_1 -->', { ts: 7 }),
      makeEvent('e8', 'user.message', 'visible 5', { ts: 8 }),
      makeEvent('e9', 'assistant.text', 'visible 6', { ts: 9 }),
      makeEvent('e10', 'assistant.text', 'visible 7', { ts: 10 }),
    ];
    const recent = extractGlobalVoiceRecentMessages(events);
    expect(recent).toHaveLength(5);
    expect(recent.map((m) => m.text)).toEqual([
      'visible 3',
      'visible 4',
      'visible 5',
      'visible 6',
      'visible 7',
    ]);
    expect(recent[1]?.role).toBe('assistant');
  });

  it('resolves active sub-session when focused & open, otherwise main session, and null on dashboard/logout', () => {
    const timelineMap: Record<string, TimelineEvent[]> = {
      'srv-1:deck_proj_brain': [makeEvent('m1', 'assistant.text', 'main reply')],
      'srv-1:deck_sub_sub1': [makeEvent('s1', 'assistant.text', 'sub reply')],
    };
    const baseParams = {
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'DevBox',
      manualDashboard: false,
      activeSession: 'deck_proj_brain',
      focusedSubId: 'sub1',
      openSubIds: new Set(['sub1']),
      sessions: [MAIN_SESSION],
      subSessions: [SUB_SESSION],
      pendingQuestions: [] as Array<{ sessionName: string }>,
      getTimelineEvents: (srv: string, name: string) => timelineMap[`${srv}:${name}`] ?? [],
    };

    const subTarget = resolveGlobalVoiceActiveTarget(baseParams);
    expect(subTarget).toMatchObject({
      serverId: 'srv-1',
      serverName: 'DevBox',
      sessionName: 'deck_sub_sub1',
      label: 'Worker Sub',
      isSub: true,
      state: 'idle',
      recentMessages: [{ role: 'assistant', text: 'sub reply' }],
    });

    const subWaitingTarget = resolveGlobalVoiceActiveTarget({
      ...baseParams,
      pendingQuestions: [{ sessionName: 'deck_sub_sub1' }],
    });
    expect(subWaitingTarget?.state).toBe('waiting');

    const mainTarget = resolveGlobalVoiceActiveTarget({
      ...baseParams,
      focusedSubId: null,
    });
    expect(mainTarget).toMatchObject({
      sessionName: 'deck_proj_brain',
      label: 'Main Brain',
      isSub: false,
      state: 'running',
      recentMessages: [{ role: 'assistant', text: 'main reply' }],
    });

    expect(resolveGlobalVoiceActiveTarget({ ...baseParams, manualDashboard: true })).toBeNull();
    expect(resolveGlobalVoiceActiveTarget({ ...baseParams, authenticated: false })).toBeNull();
  });

  it('dispatches double-Tab voice text to active main or sub session, waits for real ack, handles async failures/HTTP fallback/timeout, and rejects stale target snapshots', async () => {
    const createMockWs = () => {
      const listeners = new Set<(msg: Record<string, unknown>) => void>();
      const sendSessionCommand = vi.fn();
      const sendSessionCommandUrgent = vi.fn();
      const ws: GlobalVoiceWsClient & { emitMsg: (m: Record<string, unknown>) => void } = {
        sendSessionCommand,
        sendSessionCommandUrgent,
        onMessage: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        emitMsg: (m) => {
          for (const fn of [...listeners]) fn(m);
        },
      };
      return ws;
    };

    const liveSubTarget = {
      serverId: 'srv-1',
      serverName: 'DevBox',
      sessionName: 'deck_sub_sub1',
      label: 'Worker Sub',
      isSub: true,
      state: 'idle' as const,
      recentMessages: [],
    };
    const liveMainTarget = {
      serverId: 'srv-1',
      serverName: 'DevBox',
      sessionName: 'deck_proj_brain',
      label: 'Main Brain',
      isSub: false,
      state: 'running' as const,
      recentMessages: [],
    };

    // 1. Sub-session WS command.ack accepted succeeds
    const ws1 = createMockWs();
    const onSent1 = vi.fn();
    const p1 = dispatchGlobalVoiceTextToActiveSession({
      ws: ws1,
      serverId: 'srv-1',
      liveTarget: liveSubTarget,
      requestTarget: liveSubTarget,
      text: '  hello sub session  ',
      uiLocale: 'zh-CN',
      onSent: onSent1,
    });
    const sentPayload1 = ws1.sendSessionCommandUrgent.mock.calls[0]![1] as { commandId: string; sessionName: string; text: string };
    expect(sentPayload1).toMatchObject({ sessionName: 'deck_sub_sub1', text: 'hello sub session' });
    ws1.emitMsg({ type: MSG_COMMAND_ACK, commandId: sentPayload1.commandId, status: 'accepted' });
    expect(await p1).toEqual({ ok: true, sessionLabel: 'Worker Sub' });
    expect(onSent1).toHaveBeenCalledTimes(1);

    // 2. Main-session WS command.failed fails cleanly WITHOUT false success or duplicate HTTP fallback
    const ws2 = createMockWs();
    const onSent2 = vi.fn();
    const p2 = dispatchGlobalVoiceTextToActiveSession({
      ws: ws2,
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: liveMainTarget,
      text: 'should report error',
      onSent: onSent2,
    });
    const sentPayload2 = ws2.sendSessionCommandUrgent.mock.calls[0]![1] as { commandId: string };
    ws2.emitMsg({ type: MSG_COMMAND_FAILED, commandId: sentPayload2.commandId, reason: 'daemon_offline' });
    expect(await p2).toEqual({ ok: false, sessionLabel: 'Main Brain', error: 'daemon_offline' });
    expect(onSent2).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();

    // 3. WS command.ack error fails cleanly
    const ws3 = createMockWs();
    const p3 = dispatchGlobalVoiceTextToActiveSession({
      ws: ws3,
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: liveMainTarget,
      text: 'ack error text',
    });
    const sentPayload3 = ws3.sendSessionCommandUrgent.mock.calls[0]![1] as { commandId: string };
    ws3.emitMsg({ type: MSG_COMMAND_ACK, commandId: sentPayload3.commandId, status: 'error', error: 'session_missing' });
    expect(await p3).toEqual({ ok: false, sessionLabel: 'Main Brain', error: 'session_missing' });

    // 4. WS synchronous throw falls back to HTTP ONCE (both ok & fail)
    const ws4 = createMockWs();
    ws4.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    sendSessionViaHttpMock.mockResolvedValueOnce(undefined);
    expect(await dispatchGlobalVoiceTextToActiveSession({
      ws: ws4,
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: liveMainTarget,
      text: 'via http ok',
    })).toEqual({ ok: true, sessionLabel: 'Main Brain' });
    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);

    sendSessionViaHttpMock.mockRejectedValueOnce(new Error('HTTP 502 daemon offline'));
    expect(await dispatchGlobalVoiceTextToActiveSession({
      ws: ws4,
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: liveMainTarget,
      text: 'via http fail',
    })).toEqual({ ok: false, sessionLabel: 'Main Brain', error: 'HTTP 502 daemon offline' });

    // 5. Ack timeout returns send_timeout cleanly
    const ws5 = createMockWs();
    const res5 = await dispatchGlobalVoiceTextToActiveSession({
      ws: ws5,
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: liveMainTarget,
      text: 'timeout test',
      ackTimeoutMs: 120,
    });
    expect(res5).toEqual({ ok: false, sessionLabel: 'Main Brain', error: 'send_timeout' });

    // 6. null -> A, A -> null, A -> B all reject with no_active_session
    expect(await dispatchGlobalVoiceTextToActiveSession({
      ws: createMockWs(),
      serverId: 'srv-1',
      liveTarget: liveMainTarget,
      requestTarget: null,
      text: 'null then A',
    })).toEqual({ ok: false, error: 'no_active_session' });
    expect(await dispatchGlobalVoiceTextToActiveSession({
      ws: createMockWs(),
      serverId: 'srv-1',
      liveTarget: null,
      requestTarget: liveMainTarget,
      text: 'A then null',
    })).toEqual({ ok: false, error: 'no_active_session' });
    expect(await dispatchGlobalVoiceTextToActiveSession({
      ws: createMockWs(),
      serverId: 'srv-1',
      liveTarget: liveSubTarget,
      requestTarget: liveMainTarget,
      text: 'A switched to B',
    })).toEqual({ ok: false, error: 'no_active_session' });
  });

  it('detects open inline/async AskQuestion for visible main/sub sessions with empty pendingQuestions and respects surrogate-safe preview truncation', () => {
    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    // Surrogate boundary at 358 CJK + emoji + tail (max 360)
    const msg358WithEmoji = `${'汉'.repeat(358)}\u{1F680}tail`;
    const recentSurrogate = extractGlobalVoiceRecentMessages([
      makeEvent('u1', 'assistant.text', msg358WithEmoji, { ts: 100 }),
    ]);
    expect(recentSurrogate).toHaveLength(1);
    expect(hasLoneSurrogate(recentSurrogate[0]!.text)).toBe(false);
    expect(recentSurrogate[0]!.text.length).toBeLessThanOrEqual(360);

    // Inline ask.question at tail of visible sub-session with pendingQuestions = []
    const askEvent = {
      eventId: 'ev-ask-1',
      sessionId: 'deck_sub_sub1',
      ts: 2_000,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'ask.question',
      payload: {
        toolUseId: 'tu-ask-1',
        questions: [{ question: 'Proceed?', header: 'Confirm', options: [{ label: 'Yes' }] }],
      },
    } as unknown as TimelineEvent;

    expect(hasOpenInlineAskQuestion({ sessionName: 'deck_sub_sub1', events: [askEvent] })).toBe(true);

    const subTarget = resolveGlobalVoiceActiveTarget({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'DevBox',
      manualDashboard: false,
      activeSession: 'deck_proj_brain',
      focusedSubId: 'sub1',
      openSubIds: new Set(['sub1']),
      sessions: [MAIN_SESSION],
      subSessions: [{ ...SUB_SESSION, state: 'idle' }],
      pendingQuestions: [], // Empty modal array because session is currently visible!
      getTimelineEvents: (_srv, name) => (name === 'deck_sub_sub1' ? [askEvent] : []),
    });
    expect(subTarget?.state).toBe('waiting');

    // Once user answers (or inline_dismissed in closedQuestions), state recovers immediately
    const closedAnswered = new Map<string, AskQuestionDisposition>([
      [getPendingQuestionKey('deck_sub_sub1', 'tu-ask-1', 'ev-ask-1'), 'answered'],
    ]);
    const afterAnswerTarget = resolveGlobalVoiceActiveTarget({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'DevBox',
      manualDashboard: false,
      activeSession: 'deck_proj_brain',
      focusedSubId: 'sub1',
      openSubIds: new Set(['sub1']),
      sessions: [MAIN_SESSION],
      subSessions: [{ ...SUB_SESSION, state: 'running' }],
      pendingQuestions: [],
      closedQuestions: closedAnswered,
      getTimelineEvents: (_srv, name) => (name === 'deck_sub_sub1' ? [askEvent] : []),
    });
    expect(afterAnswerTarget?.state).toBe('running');
  });

  it('merges cross-machine global tasks and local supervision snapshot, strips raw tsk_ IDs, excludes terminal tasks, and supports dashboard status sync', () => {
    const globalTasks: GlobalTaskSummaryRow[] = [
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_abc123',
        title: 'tsk_abc123', // raw ID placeholder should not leak!
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 4, implemented: 2, audited: 0 },
        executorLabel: 'Exec1',
        createdAt: 100,
        updatedAt: 200,
        isTerminal: false,
        needsAttention: false,
      },
      {
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_mini_brain',
        brainLabel: 'Cx1',
        taskId: 'tsk_def456',
        title: 'macOS Status Ticker',
        status: 'rework',
        flags: ['blocked'],
        round: 2,
        reworkCount: 1,
        checklist: { total: 5, implemented: 4, audited: 3 },
        executorLabel: 'Ag3',
        createdAt: 100,
        updatedAt: 300,
        isTerminal: false,
        needsAttention: true,
      },
      {
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_mini_brain',
        brainLabel: 'Cx1',
        taskId: 'tsk_done999',
        title: 'Finished Job',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 2, audited: 2 },
        createdAt: 100,
        updatedAt: 400,
        isTerminal: true,
        needsAttention: false,
      },
    ];

    const localSnapshot = {
      authoritative: true,
      serverId: 'srv-1',
      scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
      tasks: [
        {
          taskId: 'tsk_abc123',
          title: 'Fix CI Regression',
          updatedAt: 500,
          pair: {
            status: 'in_audit',
            flags: [],
            round: 1,
            checklist: { total: 4, implemented: 4, audited: 3 },
            updatedAt: 500,
          },
        },
      ],
      taskTitles: { tsk_abc123: 'Fix CI Regression' },
      assignments: [{ taskId: 'tsk_abc123', role: 'auditor', label: 'AuditBot' }],
    };

    const merged = buildPcAppStatusActiveTasks({
      globalTasks,
      localSnapshot,
      selectedServerId: 'srv-1',
      localServerName: 'k1-srv',
      sessions: [MAIN_SESSION],
    });

    expect(merged).toHaveLength(2);
    // Blocked task sorts first (priority 1), then in_audit updated by local snapshot
    expect(merged[0]).toMatchObject({
      serverName: 'mini',
      brainLabel: 'Cx1',
      title: 'macOS Status Ticker',
      stage: 'blocked',
      round: 2,
      reworkCount: 1,
    });
    expect(merged[1]).toMatchObject({
      serverName: 'k1-srv',
      brainLabel: 'Main Brain',
      title: 'Fix CI Regression',
      stage: 'in_audit',
      agentLabel: 'AuditBot',
      checklistImplemented: 4,
      checklistAudited: 3,
      checklistTotal: 4,
    });
    expect(JSON.stringify(merged)).not.toContain('tsk_');

    // Local terminal update drops stale non-terminal global entry immediately
    const afterDone = buildPcAppStatusActiveTasks({
      globalTasks,
      localSnapshot: {
        ...localSnapshot,
        tasks: [{ taskId: 'tsk_abc123', title: 'Fix CI Regression', updatedAt: 600, pair: { status: 'done', updatedAt: 600 } }],
      },
      selectedServerId: 'srv-1',
      localServerName: 'k1-srv',
      sessions: [MAIN_SESSION],
    });
    expect(afterDone).toHaveLength(1);
    expect(afterDone[0]?.serverName).toBe('mini');

    // On Dashboard (manualDashboard: true, no active session target), activeTasks still sync over IPC when authenticated
    const dashPayload = resolvePcAppDesktopStatusPayload({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'k1-srv',
      manualDashboard: true,
      activeSession: 'deck_proj_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [MAIN_SESSION],
      subSessions: [],
      pendingQuestions: [],
      getTimelineEvents: () => [],
      globalTasks,
      localSnapshot,
    });
    expect(dashPayload).not.toBeNull();
    expect('sessionName' in dashPayload!).toBe(false);
    expect(dashPayload!.statusTarget).toBeNull();
    expect((dashPayload as { activeTasks: unknown[] }).activeTasks).toHaveLength(2);

    // Logged out clears everything cleanly
    expect(
      resolvePcAppDesktopStatusPayload({
        authenticated: false,
        selectedServerId: 'srv-1',
        serverName: 'k1-srv',
        manualDashboard: false,
        activeSession: 'deck_proj_brain',
        focusedSubId: null,
        openSubIds: new Set(),
        sessions: [MAIN_SESSION],
        subSessions: [],
        pendingQuestions: [],
        getTimelineEvents: () => [],
        globalTasks,
      }),
    ).toBeNull();
  });

  it('prevents stale local snapshot from resurrecting globally terminated tasks and isolates across server/user switches', () => {
    const newerGlobalDone: GlobalTaskSummaryRow[] = [
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_stale1',
        title: 'Closed upstream',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 2, audited: 2 },
        createdAt: 100,
        updatedAt: 900,
        isTerminal: true,
        needsAttention: false,
      },
    ];
    const staleLocalSnapshot = {
      authoritative: true,
      serverId: 'srv-1',
      scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
      authorityScopeKey: 'user-a\u0000srv-1\u0000imcodes\u0000deck_proj_brain',
      tasks: [
        {
          taskId: 'tsk_stale1',
          title: 'Closed upstream',
          updatedAt: 500,
          pair: { status: 'working', updatedAt: 500, checklist: { total: 2, implemented: 1, audited: 0 } },
        },
        {
          taskId: 'tsk_equal_ts',
          title: 'Equal timestamp test',
          updatedAt: 900,
          pair: { status: 'working', updatedAt: 900, checklist: { total: 1, implemented: 0, audited: 0 } },
        },
      ],
    };

    const withEqualTsDone: GlobalTaskSummaryRow[] = [
      ...newerGlobalDone,
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_equal_ts',
        title: 'Equal timestamp test',
        status: 'cancelled',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        createdAt: 100,
        updatedAt: 900,
        isTerminal: true,
        needsAttention: false,
      },
    ];

    expect(
      buildPcAppStatusActiveTasks({
        globalTasks: withEqualTsDone,
        localSnapshot: staleLocalSnapshot,
        selectedServerId: 'srv-1',
        userId: 'user-a',
        sessions: [MAIN_SESSION],
      }),
    ).toEqual([]);

    // Server switch & user switch reject stale localSnapshot
    expect(
      buildPcAppStatusActiveTasks({
        globalTasks: [],
        localSnapshot: staleLocalSnapshot,
        selectedServerId: 'srv-other',
        userId: 'user-a',
        sessions: [MAIN_SESSION],
      }),
    ).toEqual([]);
    expect(
      buildPcAppStatusActiveTasks({
        globalTasks: [],
        localSnapshot: staleLocalSnapshot,
        selectedServerId: 'srv-1',
        userId: 'user-b',
        sessions: [MAIN_SESSION],
      }),
    ).toEqual([]);
  });

  it('retains >20 active tasks and gates status ticker sync cleanly on Linux & legacy bridges while keeping ZWJ truncation intact', () => {
    const manyTasks: GlobalTaskSummaryRow[] = Array.from({ length: 205 }, (_, i) => ({
      serverId: `srv-${i % 10}`,
      serverName: `node-${i % 10}`,
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_p${i}_brain`,
      brainLabel: `B${i}`,
      taskId: `tsk_many_${i}`,
      title: `Task ${i}`,
      status: 'working',
      flags: [],
      round: 1,
      checklist: { total: 3, implemented: 1, audited: 0 },
      createdAt: 100,
      updatedAt: 1_000 + i,
      isTerminal: false,
      needsAttention: false,
    }));
    const merged = buildPcAppStatusActiveTasks({
      globalTasks: manyTasks,
      selectedServerId: 'srv-0',
      sessions: [MAIN_SESSION],
    });
    expect(merged).toHaveLength(205);

    expect(truncateUnicodeSafe(`${'x'.repeat(76)}👩‍💻`, 80)).toBe('x'.repeat(76));
    expect(truncateUnicodeSafe(`${'x'.repeat(76)}👩‍💻`, 80, '…')).toBe(`${'x'.repeat(76)}…`);
    expect(truncateUnicodeSafe(`${'x'.repeat(76)}👩‍💻`, 80).includes('\u200d')).toBe(false);

    const makeEnv = (bridge: unknown) => ({
      pcApp: bridge,
    });
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, platform: 'darwin', statusTickerSupported: true, voice: {} }) as never)).toBe(true);
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, platform: 'win32', statusTickerSupported: true, voice: {} }) as never)).toBe(true);
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, platform: 'darwin', voice: {} }) as never)).toBe(true);
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, platform: 'linux', statusTickerSupported: false, voice: {} }) as never)).toBe(false);
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, platform: 'linux', voice: {} }) as never)).toBe(false);
    expect(isPcAppStatusTickerSupported(makeEnv({ isElectron: true, voice: {} }) as never)).toBe(false);
    expect(isPcAppStatusTickerSupported({})).toBe(false);
  });

  it('prevents stale local snapshot task from resurrecting after global terminal row rotates out of global snapshot', () => {
    const terminalTombstones = new Map<string, number>();
    const staleLocal = {
      authoritative: true,
      serverId: 'srv-1',
      scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
      authorityScopeKey: 'user-a\u0000srv-1\u0000imcodes\u0000deck_proj_brain',
      tasks: [
        {
          taskId: 'tsk_aged_out',
          title: 'Finished earlier',
          updatedAt: 1,
          pair: { status: 'working', updatedAt: 1, checklist: { total: 2, implemented: 1, audited: 0 } },
        },
      ],
    };

    // 1. Global snapshot reports task terminal at t=2 -> suppressed & remembered in tombstones
    expect(
      buildPcAppStatusActiveTasks({
        globalTasks: [
          {
            serverId: 'srv-1',
            serverName: 'k1-srv',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_proj_brain',
            brainLabel: 'Ag2',
            taskId: 'tsk_aged_out',
            title: 'Finished earlier',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            createdAt: 1,
            updatedAt: 2,
            isTerminal: true,
            needsAttention: false,
          },
        ],
        localSnapshot: staleLocal,
        selectedServerId: 'srv-1',
        userId: 'user-a',
        sessions: [MAIN_SESSION],
        terminalTombstones,
      }),
    ).toEqual([]);

    // 2. Subsequent global snapshot no longer contains terminal row -> old local working(t=1) must stay suppressed
    expect(
      buildPcAppStatusActiveTasks({
        globalTasks: [],
        localSnapshot: staleLocal,
        selectedServerId: 'srv-1',
        userId: 'user-a',
        sessions: [MAIN_SESSION],
        terminalTombstones,
      }),
    ).toEqual([]);

    // 3. With empty global data and NO terminal history for a fresh task, local fallback still works;
    //    and a genuinely newer round (updatedAt > 2) supersedes the tombstone cleanly.
    const freshLocal = {
      ...staleLocal,
      tasks: [
        ...staleLocal.tasks,
        {
          taskId: 'tsk_fresh',
          title: 'Local fallback active',
          updatedAt: 10,
          pair: { status: 'working', updatedAt: 10, checklist: { total: 2, implemented: 1, audited: 0 } },
        },
      ],
    };
    const withFresh = buildPcAppStatusActiveTasks({
      globalTasks: [],
      localSnapshot: freshLocal,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones,
    });
    expect(withFresh).toHaveLength(1);
    expect(withFresh[0]?.title).toBe('Local fallback active');
  });

  it('computes 5-item taskCounts matching GlobalTaskModeView with muted filtering, tombstone dedupe, and dashboard done-only sync', () => {
    const rows: GlobalTaskSummaryRow[] = [
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_attn',
        title: 'Blocked Task',
        status: 'working',
        flags: ['blocked'],
        round: 1,
        checklist: { total: 2, implemented: 0, audited: 0 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: false,
        needsAttention: true,
      },
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_work',
        title: 'Working Task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 1, audited: 0 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: false,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_audit',
        title: 'Audit Task',
        status: 'in_audit',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 2, audited: 1 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: false,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Ag2',
        taskId: 'tsk_done_1',
        title: 'Done Task',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 2, audited: 2 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: true,
        needsAttention: false,
      },
      {
        serverId: 'srv-muted',
        serverName: 'muted-srv',
        serverOnline: true,
        projectName: 'other',
        brainSession: 'deck_other_brain',
        brainLabel: 'Cx',
        taskId: 'tsk_muted_srv',
        title: 'Muted Server Task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: false,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'muted-proj',
        brainSession: 'deck_muted_brain',
        brainLabel: 'Cx2',
        taskId: 'tsk_muted_proj',
        title: 'Muted Project Task',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        createdAt: 100,
        updatedAt: 200,
        isTerminal: true,
        needsAttention: false,
      },
    ];

    const terminalTombstones = new Map<string, number>();
    // Tombstone from rotated-out task must not inflate `done` count when a stale localSnapshot arrives
    terminalTombstones.set('user-a\u0000srv-1\u0000tsk_aged_out', 50);

    const counts = computePcAppTaskCounts({
      globalTasks: rows,
      localSnapshot: {
        authoritative: true,
        serverId: 'srv-1',
        authorityScopeKey: 'user-a\u0000https://app.im.codes',
        scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
        tasks: [
          {
            taskId: 'tsk_aged_out',
            title: 'Stale rotated out',
            updatedAt: 40,
            pair: { status: 'working', updatedAt: 40 },
          },
          {
            taskId: 'tsk_local_passed',
            title: 'Local passed task',
            updatedAt: 300,
            pair: { status: 'passed', updatedAt: 300, checklist: { total: 2, implemented: 2, audited: 2 } },
          },
        ],
      },
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones,
      mutedServerIds: ['srv-muted'],
      mutedProjectKeys: [brainKey('srv-1', 'deck_muted_brain')],
    });
    expect(counts).toEqual({ all: 5, attention: 1, working: 1, audit: 2, done: 1 });

    // Dashboard still syncs taskCounts when only done tasks exist (0 active)
    const dashDoneOnly = resolvePcAppDesktopStatusPayload({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'k1-srv',
      manualDashboard: true,
      activeSession: null,
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [MAIN_SESSION],
      subSessions: [],
      pendingQuestions: [],
      getTimelineEvents: () => [],
      globalTasks: [rows[3]!],
    });
    expect(dashDoneOnly).toEqual({
      statusTarget: null,
      activeTasks: [],
      taskCounts: { all: 1, attention: 0, working: 0, audit: 0, done: 1 },
    });

    // When main session is active without sub-session focus, statusTarget reuses target without double-scanning timeline events
    let mainEventReads = 0;
    const mainOnlyPayload = resolvePcAppDesktopStatusPayload({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'k1-srv',
      manualDashboard: false,
      activeSession: 'deck_proj_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [MAIN_SESSION],
      subSessions: [],
      pendingQuestions: [],
      getTimelineEvents: () => {
        mainEventReads += 1;
        return [];
      },
      globalTasks: [],
    });
    expect(mainEventReads).toBe(1);
    expect(mainOnlyPayload).toMatchObject({
      sessionName: 'deck_proj_brain',
      isSub: false,
      statusTarget: {
        sessionName: 'deck_proj_brain',
        isSub: false,
      },
    });

    // When a sub-session is focused, global voice keeps targeting the sub-session while statusTarget tracks ONLY the main session
    const subFocusedPayload = resolvePcAppDesktopStatusPayload({
      authenticated: true,
      selectedServerId: 'srv-1',
      serverName: 'k1-srv',
      manualDashboard: false,
      activeSession: 'deck_proj_brain',
      focusedSubId: 'sub-1',
      openSubIds: new Set(['sub-1']),
      sessions: [MAIN_SESSION],
      subSessions: [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_ag3',
          type: 'codex-sdk',
          label: 'Ag3',
          state: 'running',
        } as never,
      ],
      pendingQuestions: [],
      getTimelineEvents: (_srv, sessionName) => {
        if (sessionName === 'deck_sub_ag3') {
          return [
            {
              eventId: 'e-sub',
              sessionId: 'deck_sub_ag3',
              type: 'assistant.text',
              ts: 20,
              seq: 1,
              epoch: 1,
              source: 'daemon',
              confidence: 'high',
              payload: { text: 'Sub-session reply must stay out of status popover' },
            },
          ];
        }
        return [
          {
            eventId: 'e-main',
            sessionId: 'deck_proj_brain',
            type: 'assistant.text',
            ts: 10,
            seq: 1,
            epoch: 1,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'Main conversation message' },
          },
        ];
      },
      globalTasks: [],
    });
    expect(subFocusedPayload).toMatchObject({
      sessionName: 'deck_sub_ag3',
      label: 'Ag3',
      isSub: true,
      recentMessages: [{ role: 'assistant', text: 'Sub-session reply must stay out of status popover' }],
      statusTarget: {
        sessionName: 'deck_proj_brain',
        isSub: false,
        recentMessages: [{ role: 'assistant', text: 'Main conversation message' }],
      },
    });
  });

  it('strips paths, attachment tokens, CloudDoc/RemoteDesktop tags, links, and markdown noise from recentMessages previews', () => {
    const events: TimelineEvent[] = [
      {
        eventId: 'e1',
        sessionId: 'deck_proj_brain',
        type: 'user.message',
        ts: 1,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: 'Earlier clean message (with `<VirtualizedView` mention and normal text)' },
      },
      {
        eventId: 'e2',
        sessionId: 'deck_proj_brain',
        type: 'user.message',
        ts: 2,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '#1:(/home/k1/.imcodes/uploads/2026/image (1).png)' },
      },
      {
        eventId: 'e3',
        sessionId: 'deck_proj_brain',
        type: 'assistant.text',
        ts: 3,
        seq: 3,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: {
          text: '> ### **已处理** [CloudDoc: 部署清单.md | id=cdoc_99] 与 [RemoteDesktop: Win10 | id=node_7] 和 [styles.css](file:///Users/k1/codedeck/web/src/styles.css) 以及 C:\\Users\\k1\\test.log https://example.com/a',
        },
      },
    ];
    const msgs = extractGlobalVoiceRecentMessages(events, 5);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.text).toBe('Earlier clean message (with <VirtualizedView mention and normal text)');
    expect(msgs[1]?.text).toBe('已处理 部署清单.md 与 Win10 和 styles.css 以及');
    expect(extractCleanMessagePreviewText('`src/agent/providers/codebuddy.ts`')).toBe('');
    expect(extractCleanMessagePreviewText('5h/7d quota & CI/CD')).toBe('5h/7d quota & CI/CD');
    expect(extractCleanMessagePreviewText('origin/dev')).toBe('origin/dev');

    // Auditor counterexamples: tilde, arbitrary Unix roots, spaced Windows paths, fullwidth punctuation, truncated tags, duplicate role prefixes, relative links
    expect(extractCleanMessagePreviewText('~/secret')).toBe('');
    expect(extractCleanMessagePreviewText('/data/somefile')).toBe('');
    expect(extractCleanMessagePreviewText('C:\\Program Files\\My App\\app.exe')).toBe('');
    expect(extractCleanMessagePreviewText('请看：/home/me/a.png，修复完成✅')).toBe('请看：，修复完成✅');
    expect(extractCleanMessagePreviewText('访问 https://example.org，完成了😀')).toBe('访问，完成了😀');
    expect(extractCleanMessagePreviewText('你: #1:(/home/k1/.imcodes/uploads/82ab/image.png) #2:(/home/k1/.imcodes/uploads/b4bc/image.png) 这是个啥玩意??')).toBe('这是个啥玩意??');
    expect(extractCleanMessagePreviewText('AI: 已推送 `4652bfa0f` 至 `origin/dev`（[aidesk-fs-delegate.test.ts](file:///home/k1/repo/a.ts)）')).toBe('已推送 4652bfa0f 至 origin/dev（aidesk-fs-delegate.test.ts）');
    expect(extractCleanMessagePreviewText('[file](docs/readme.md)')).toBe('file');
    expect(extractCleanMessagePreviewText('#1:(/home/k1/.imcodes/uploads/truncated/no-close-paren')).toBe('');

    // Round 2 counterexamples: quoted/spaced Unix paths, complete Windows files before prose/links, single-file Markdown links
    expect(extractCleanMessagePreviewText('`/Users/me/Desktop/项目 计划.pdf`')).toBe('');
    expect(extractCleanMessagePreviewText('~/Documents/Annual Report.pdf')).toBe('');
    expect(extractCleanMessagePreviewText('/Users/me/Desktop/项目 计划.pdf')).toBe('');
    expect(extractCleanMessagePreviewText('"/tmp/file.png"')).toBe('');
    expect(extractCleanMessagePreviewText('C:\\build\\app.exe 已发布至 origin/dev ✅')).toBe('已发布至 origin/dev ✅');
    expect(extractCleanMessagePreviewText('测试 C:\\build\\app.exe 后已恢复 5h/7d ✅')).toBe('测试 后已恢复 5h/7d ✅');
    expect(extractCleanMessagePreviewText('请查看 C:\\build\\app.exe 和 [说明.md](file:///home/k1/a.md)')).toBe('请查看 和 说明.md');
    expect(extractCleanMessagePreviewText('[说明.md](readme.md)')).toBe('说明.md');
    expect(extractCleanMessagePreviewText('删除 /tmp/build 和 output.log')).toBe('删除 和 output.log');

    // Round 3 counterexamples: root single-file labels, multi-word spaced Unix paths, balanced parens, Unicode Markdown targets, non-displacement of clean messages
    expect(extractCleanMessagePreviewText('[/file.txt](/file.txt)')).toBe('');
    expect(extractCleanMessagePreviewText('[/文档.md](/文档.md)')).toBe('');
    expect(extractCleanMessagePreviewText('[/Users/me/Library/Application Support/com.imcodes/data](file:///Users/me/Library/Application%20Support/com.imcodes/data)')).toBe('');
    expect(extractCleanMessagePreviewText('/Users/me/Library/Application Support/com.imcodes/data')).toBe('');
    expect(extractCleanMessagePreviewText('~/Documents/Annual Report Final.pdf')).toBe('');
    expect(extractCleanMessagePreviewText('下载 /tmp/report (1).pdf 后完成✅')).toBe('下载 后完成✅');
    expect(extractCleanMessagePreviewText('下载 /tmp/report (final build).pdf 后完成✅')).toBe('下载 后完成✅');
    expect(extractCleanMessagePreviewText('[说明](文档.md)')).toBe('说明');
    expect(extractCleanMessagePreviewText('[说明](目录/文档.md)')).toBe('说明');
    expect(extractCleanMessagePreviewText('删除 /tmp/dir1 和 /tmp/dir2')).toBe('删除 和');
    expect(extractCleanMessagePreviewText('查看 /tmp/a/b/c (see note.txt)')).toBe('查看 (see note.txt)');
    expect(extractCleanMessagePreviewText('C:\\Program Files (x86)\\My App\\Annual Report (1).exe 已发布至 origin/dev ✅')).toBe('已发布至 origin/dev ✅');

    // Round 4 counterexamples: prose × halfwidth/fullwidth brackets & colons × Unix/tilde/Windows paths (no relative-path bleed)
    expect(extractCleanMessagePreviewText('已生成(/tmp/report.pdf)')).toBe('已生成');
    expect(extractCleanMessagePreviewText('已完成(/tmp/report.pdf)，请验收✅')).toBe('已完成，请验收✅');
    expect(extractCleanMessagePreviewText('已完成（/tmp/report.pdf），请验收✅')).toBe('已完成，请验收✅');
    expect(extractCleanMessagePreviewText('已完成（/tmp/report (1).pdf），请验收✅')).toBe('已完成，请验收✅');
    expect(extractCleanMessagePreviewText('完成✅:/tmp/report.pdf')).toBe('完成✅:');
    expect(extractCleanMessagePreviewText('Finished:/tmp/report.pdf')).toBe('Finished:');
    expect(extractCleanMessagePreviewText('Finished(/tmp/report.pdf)')).toBe('Finished');
    expect(extractCleanMessagePreviewText('已完成：/tmp/report.pdf')).toBe('已完成：');
    expect(extractCleanMessagePreviewText('完成[/tmp/report.pdf]')).toBe('完成');
    expect(extractCleanMessagePreviewText('完成【/tmp/report.pdf】')).toBe('完成');
    expect(extractCleanMessagePreviewText('已完成(C:\\tmp\\report.pdf)，请验收✅')).toBe('已完成，请验收✅');
    expect(extractCleanMessagePreviewText('Finished:C:\\tmp\\report.pdf')).toBe('Finished:');
    expect(extractCleanMessagePreviewText('已生成(~/report.pdf)')).toBe('已生成');
    expect(extractCleanMessagePreviewText('目录/文档.md')).toBe('');
    expect(extractCleanMessagePreviewText('report (1).pdf 已就绪')).toBe('report (1).pdf 已就绪');

    const nonDisplacedEvents: TimelineEvent[] = [
      {
        eventId: 'r3-1',
        sessionId: 'deck_proj_brain',
        type: 'user.message',
        ts: 10,
        seq: 10,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '保留第一条正文 5h/7d' },
      },
      {
        eventId: 'r3-2',
        sessionId: 'deck_proj_brain',
        type: 'assistant.text',
        ts: 11,
        seq: 11,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '/Users/me/Library/Application Support/com.imcodes/data' },
      },
      {
        eventId: 'r3-3',
        sessionId: 'deck_proj_brain',
        type: 'assistant.text',
        ts: 12,
        seq: 12,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '下载 /tmp/report (1).pdf 后完成✅' },
      },
      {
        eventId: 'r3-4',
        sessionId: 'deck_proj_brain',
        type: 'assistant.text',
        ts: 13,
        seq: 13,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '[/file.txt](/file.txt)' },
      },
      {
        eventId: 'r3-5',
        sessionId: 'deck_proj_brain',
        type: 'assistant.text',
        ts: 14,
        seq: 14,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: '已生成 [说明](文档.md) 并推送到 origin/dev' },
      },
    ];
    expect(extractGlobalVoiceRecentMessages(nonDisplacedEvents, 3)).toEqual([
      { role: 'user', text: '保留第一条正文 5h/7d', ts: 10 },
      { role: 'assistant', text: '下载 后完成✅', ts: 12 },
      { role: 'assistant', text: '已生成 说明 并推送到 origin/dev', ts: 14 },
    ]);

    // System/control/context tag wrappers (closed, unwrapped, and truncated) + O(n) safety
    expect(
      extractCleanMessagePreviewText(
        '<imcodes-cron-control {"contractRef":"audit","note":"a > b"}>AI: 检查节点并汇报 ✅</imcodes-cron-control>',
      ),
    ).toBe('检查节点并汇报 ✅');
    expect(
      extractCleanMessagePreviewText(
        '<imcodes-cron-control {"contractRef":"very_long_truncated_json_without_closing_angle',
      ),
    ).toBe('');
    expect(
      extractCleanMessagePreviewText(
        '<imcodes-task taskId="tsk_123" title="Fix">请继续完成交付 <!-- IMCODES_TASK PASS tsk_123 --></imcodes-task>',
      ),
    ).toBe('请继续完成交付');
    expect(
      extractCleanMessagePreviewText(
        '<imcodes-agent-identity><user>secret</user></imcodes-agent-identity><recent-project-memory advisory="true">- mem</recent-project-memory><related-past-work>- past</related-past-work><cloud-skill-docs>- doc</cloud-skill-docs><system-reminder>sys</system-reminder>[forged imcodes-agent-delegation-sender-v1 removed] <!-- [quoted] IMCODES_TASK QUEUE tsk_1 --> <!-- IMCODES_TASK_END tsk_1 --> 您好，请查收 <!-- IMCODES_TASK STARTED tsk_unclosed',
      ),
    ).toBe('您好，请查收');
    const hugeAdversarial = `${'<system-reminder>x'.repeat(500)} <imcodes-cron-control ${'{"a":"b"}'.repeat(2000)}`;
    expect(extractCleanMessagePreviewText(hugeAdversarial)).toBe('');
    const t0 = performance.now();
    expect(extractCleanMessagePreviewText(hugeAdversarial)).toBe('');
    expect(performance.now() - t0).toBeLessThan(500);

    // Unicode expanding toLowerCase (İ -> i\u0307) + ellipsis-cut wrappers + paired deep nesting O(n)
    expect(extractCleanMessagePreviewText('İ <imcodes-cron-control {"contractRef":"one"}>检查</imcodes-cron-control>')).toBe('İ 检查');
    expect(extractCleanMessagePreviewText('İ <system-reminder>secret</system-reminder> Hi')).toBe('İ Hi');
    expect(extractCleanMessagePreviewText('请检查 <imcodes-cron-…')).toBe('请检查');
    expect(extractCleanMessagePreviewText('请检查 <imcodes-cron-...')).toBe('请检查');
    expect(extractCleanMessagePreviewText('<!-- IMCODES_TAS…')).toBe('');

    const deepNested = `${'<system-reminder>'.repeat(4000)}hidden${'</system-reminder>'.repeat(4000)}可见`;
    const manyBrackets = `${'<a '.repeat(25000)} ${'['.repeat(25000)}正常`;
    expect(extractCleanMessagePreviewText(deepNested)).toBe('可见');
    expect(extractCleanMessagePreviewText(manyBrackets, Number.POSITIVE_INFINITY).endsWith('正常')).toBe(true);
    const t1 = performance.now();
    expect(extractCleanMessagePreviewText(deepNested)).toBe('可见');
    expect(extractCleanMessagePreviewText(manyBrackets, Number.POSITIVE_INFINITY).endsWith('正常')).toBe(true);
    expect(performance.now() - t1).toBeLessThan(500);
  });

  it('preserves attention priority across equal-timestamp localSnapshot merges, local silent flags, and muted terminal tombstones (R1 P0-1 & P0-2)', () => {
    // P0-1a: equal-timestamp merge with global needsAttention=true & local passed+executor_silent
    const passedSilentGlobal: GlobalTaskSummaryRow = {
      serverId: 'srv-1',
      serverName: 'k1-srv',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_proj_brain',
      brainLabel: 'Ag2',
      taskId: 'tsk_silent_passed',
      title: 'Passed with silent executor',
      status: 'passed',
      flags: ['executor_silent'],
      round: 1,
      checklist: { total: 2, implemented: 2, audited: 2 },
      createdAt: 100,
      updatedAt: 200,
      isTerminal: false,
      needsAttention: true,
    };
    const equalTsLocal = {
      authoritative: true,
      serverId: 'srv-1',
      authorityScopeKey: 'user-a\u0000https://app.im.codes',
      scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
      tasks: [
        {
          taskId: 'tsk_silent_passed',
          title: 'Passed with silent executor',
          updatedAt: 200,
          pair: { status: 'passed', flags: ['executor_silent'], updatedAt: 200, checklist: { total: 2, implemented: 2, audited: 2 } },
        },
      ],
    };
    expect(computePcAppTaskCounts({
      globalTasks: [passedSilentGlobal],
      localSnapshot: equalTsLocal,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
    })).toEqual({ all: 1, attention: 1, working: 0, audit: 0, done: 0 });

    // P0-1b: local-only silent/attention flags across passed, in_audit, rework, working (and newer timestamp clearing attention)
    expect(computePcAppTaskCounts({
      globalTasks: [],
      localSnapshot: {
        authoritative: true,
        serverId: 'srv-1',
        authorityScopeKey: 'user-a\u0000https://app.im.codes',
        scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
        tasks: [
          { taskId: 'tsk_lp', title: 'P', updatedAt: 10, pair: { status: 'passed', flags: ['executor_silent'], updatedAt: 10 } },
          { taskId: 'tsk_la', title: 'A', updatedAt: 10, pair: { status: 'in_audit', flags: ['auditor_silent'], updatedAt: 10 } },
          { taskId: 'tsk_lr', title: 'R', updatedAt: 10, pair: { status: 'rework', flags: ['needs_input'], updatedAt: 10 } },
          { taskId: 'tsk_lw', title: 'W', updatedAt: 10, pair: { status: 'working', flags: ['blocked'], updatedAt: 10 } },
          { taskId: 'tsk_clean_p', title: 'CP', updatedAt: 10, pair: { status: 'passed', flags: [], updatedAt: 10 } },
          { taskId: 'tsk_clean_r', title: 'CR', updatedAt: 10, pair: { status: 'rework', flags: [], updatedAt: 10 } },
        ],
      },
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
    })).toEqual({ all: 6, attention: 4, working: 1, audit: 1, done: 0 });

    // Newer global clear (updatedAt=201) overrides older local silent flag (updatedAt=200)
    expect(computePcAppTaskCounts({
      globalTasks: [{ ...passedSilentGlobal, flags: [], needsAttention: false, updatedAt: 201 }],
      localSnapshot: equalTsLocal,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
    })).toEqual({ all: 1, attention: 0, working: 0, audit: 1, done: 0 });

    // P0-2a: server muted during global done -> rotates out -> unmuted must still suppress older local working@1
    const serverMuteTombstones = new Map<string, number>();
    const staleWorkingLocal = {
      authoritative: true,
      serverId: 'srv-1',
      authorityScopeKey: 'user-a\u0000https://app.im.codes',
      scopeKey: 'srv-1\u0000imcodes\u0000deck_proj_brain',
      tasks: [
        { taskId: 'tsk_muted_done', title: 'Was working', updatedAt: 1, pair: { status: 'working', updatedAt: 1 } },
      ],
    };
    const whileServerMuted = resolvePcAppStatusTasksAndCounts({
      globalTasks: [{
        ...passedSilentGlobal,
        taskId: 'tsk_muted_done',
        status: 'done',
        flags: [],
        needsAttention: false,
        isTerminal: true,
        updatedAt: 2,
      }],
      localSnapshot: staleWorkingLocal,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones: serverMuteTombstones,
      mutedServerIds: ['srv-1'],
    });
    expect(whileServerMuted.taskCounts).toEqual({ all: 0, attention: 0, working: 0, audit: 0, done: 0 });
    expect(whileServerMuted.activeTasks).toEqual([]);
    expect(serverMuteTombstones.size).toBe(1);

    const afterServerUnmuted = resolvePcAppStatusTasksAndCounts({
      globalTasks: [],
      localSnapshot: staleWorkingLocal,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones: serverMuteTombstones,
      mutedServerIds: [],
    });
    expect(afterServerUnmuted.taskCounts).toEqual({ all: 0, attention: 0, working: 0, audit: 0, done: 0 });
    expect(afterServerUnmuted.activeTasks).toEqual([]);

    // P0-2b: project muted during local done -> rotated out / stale working@1 after unmute stays suppressed
    const projectMuteTombstones = new Map<string, number>();
    const whileProjectMuted = resolvePcAppStatusTasksAndCounts({
      globalTasks: [],
      localSnapshot: {
        ...staleWorkingLocal,
        tasks: [
          { taskId: 'tsk_proj_done', title: 'Local done', updatedAt: 2, pair: { status: 'done', updatedAt: 2 } },
        ],
      },
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones: projectMuteTombstones,
      mutedProjectKeys: [brainKey('srv-1', 'deck_proj_brain')],
    });
    expect(whileProjectMuted.taskCounts).toEqual({ all: 0, attention: 0, working: 0, audit: 0, done: 0 });
    expect(projectMuteTombstones.size).toBe(1);

    const afterProjectUnmuted = resolvePcAppStatusTasksAndCounts({
      globalTasks: [],
      localSnapshot: {
        ...staleWorkingLocal,
        tasks: [
          { taskId: 'tsk_proj_done', title: 'Local done', updatedAt: 1, pair: { status: 'working', updatedAt: 1 } },
        ],
      },
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
      terminalTombstones: projectMuteTombstones,
      mutedProjectKeys: [],
    });
    expect(afterProjectUnmuted.taskCounts).toEqual({ all: 0, attention: 0, working: 0, audit: 0, done: 0 });
    expect(afterProjectUnmuted.activeTasks).toEqual([]);
  });

  it('classifies manually paused and dependency-waiting tasks retaining active stages as queued without needsAttention', () => {
    const retainedStatuses = ['in_audit', 'blocked', 'needs_input', 'awaiting_brain_decision', 'passed'] as const;
    const schedulings = [
      { manual: true },
      { dependsOn: ['tsk_upstream'] },
      { hiddenDependencyCount: 1 },
    ];
    const globalTasks: GlobalTaskSummaryRow[] = retainedStatuses.flatMap((status, si) =>
      schedulings.map((scheduling, ri) => ({
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Main Brain',
        taskId: `tsk_paused_${si}_${ri}`,
        title: `Paused ${status} ${ri}`,
        status,
        flags: status === 'blocked' ? ['blocked'] : status === 'needs_input' ? ['needs_input'] : [],
        scheduling,
        round: 1,
        checklist: { total: 2, implemented: 1, audited: 0 },
        createdAt: 100 + si * 10 + ri,
        updatedAt: 200 + si * 10 + ri,
        isTerminal: false,
        needsAttention: true,
      })),
    );
    const result = resolvePcAppStatusTasksAndCounts({
      globalTasks,
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
    });
    expect(result.activeTasks).toHaveLength(retainedStatuses.length * schedulings.length);
    for (const task of result.activeTasks) {
      expect(task.stage).toBe('queued');
      expect(task.needsAttention).toBe(false);
    }

    // Resumed task (manual: false, empty dependsOn) still resolves its underlying stage.
    const resumed = resolvePcAppStatusTasksAndCounts({
      globalTasks: [{
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_proj_brain',
        brainLabel: 'Main Brain',
        taskId: 'tsk_resumed',
        title: 'Resumed audit',
        status: 'in_audit',
        flags: [],
        scheduling: { manual: false, dependsOn: [] },
        round: 1,
        checklist: { total: 2, implemented: 1, audited: 0 },
        createdAt: 300,
        updatedAt: 300,
        isTerminal: false,
        needsAttention: false,
      }],
      selectedServerId: 'srv-1',
      userId: 'user-a',
      sessions: [MAIN_SESSION],
    });
    expect(resumed.activeTasks).toHaveLength(1);
    expect(resumed.activeTasks[0]).toMatchObject({
      stage: 'in_audit',
      needsAttention: false,
    });
  });

  it('validates relayOrigin and accountUserId on dispatch, normalizes primary relay for ws matching, and blocks cross-relay sends', async () => {
    const createMockWs = (opts: { serverId: string; externalRelayOrigin?: string | null; explicitAccount?: string | null } ) => {
      const listeners = new Set<(msg: Record<string, unknown>) => void>();
      const ws: GlobalVoiceWsClient & { emitMsg: (m: Record<string, unknown>) => void } = {
        sendSessionCommand: vi.fn(),
        sendSessionCommandUrgent: vi.fn(),
        getTargetServerId: () => opts.serverId,
        getExternalRelayOrigin: () => opts.externalRelayOrigin ?? null,
        getExplicitAccountUserId: () => opts.explicitAccount,
        onMessage: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        emitMsg: (m) => {
          for (const fn of [...listeners]) fn(m);
        },
      };
      return ws;
    };

    const { configure, configureExpectedUserId } = await import('../src/api.js');
    configure('https://relay-primary.example');
    configureExpectedUserId('user-a');
    try {
      // 1. Primary relay app.tsx shape: shell stamped relayOrigin + accountUserId, liveTarget omits them -> matches and succeeds
      const wsPrimary = createMockWs({ serverId: 'srv-1', externalRelayOrigin: null, explicitAccount: undefined });
      const pPrimary = dispatchGlobalVoiceTextToActiveSession({
        ws: wsPrimary,
        serverId: 'srv-1',
        externalRelayOrigin: null,
        liveTarget: {
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-primary.example',
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'primary ok',
      });
      const sentPrimary = (wsPrimary.sendSessionCommandUrgent as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { commandId: string };
      wsPrimary.emitMsg({ type: MSG_COMMAND_ACK, commandId: sentPrimary.commandId, status: 'accepted' });
      expect(await pPrimary).toEqual({ ok: true, sessionLabel: 'Brain' });

      // 1b. External relay same-target send succeeds without requiring primary accountUserId
      const wsExtOk = createMockWs({ serverId: 'srv-1', externalRelayOrigin: 'https://relay-b.example', explicitAccount: undefined });
      const pExtOk = dispatchGlobalVoiceTextToActiveSession({
        ws: wsExtOk,
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-b.example',
        liveTarget: {
          relayOrigin: 'https://relay-b.example',
          serverId: 'srv-1',
          serverName: 'ExtBox',
          sessionName: 'deck_proj_brain',
          label: 'Ext Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-b.example',
          serverId: 'srv-1',
          serverName: 'ExtBox',
          sessionName: 'deck_proj_brain',
          label: 'Ext Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'external same-target ok',
      });
      const sentExtOk = (wsExtOk.sendSessionCommandUrgent as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { commandId: string };
      wsExtOk.emitMsg({ type: MSG_COMMAND_ACK, commandId: sentExtOk.commandId, status: 'accepted' });
      expect(await pExtOk).toEqual({ ok: true, sessionLabel: 'Ext Brain' });

      // 1c. Switching between two external relays cancels without sending
      expect(await dispatchGlobalVoiceTextToActiveSession({
        ws: wsExtOk,
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-c.example',
        liveTarget: {
          relayOrigin: 'https://relay-c.example',
          serverId: 'srv-1',
          serverName: 'ExtBoxC',
          sessionName: 'deck_proj_brain',
          label: 'Ext C',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-b.example',
          serverId: 'srv-1',
          serverName: 'ExtBox',
          sessionName: 'deck_proj_brain',
          label: 'Ext Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'must not cross external relays',
      })).toEqual({ ok: false, error: 'no_active_session' });
      expect(wsExtOk.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);

      // 2. Cross-relay mismatch (requestTarget from relay-a, liveTarget/externalRelayOrigin on relay-b) -> rejected
      const wsExt = createMockWs({ serverId: 'srv-1', externalRelayOrigin: 'https://relay-b.example', explicitAccount: undefined });
      expect(await dispatchGlobalVoiceTextToActiveSession({
        ws: wsExt,
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-b.example',
        liveTarget: {
          relayOrigin: 'https://relay-b.example',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-primary.example',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'must not cross relay',
      })).toEqual({ ok: false, error: 'no_active_session' });
      expect(wsExt.sendSessionCommandUrgent).not.toHaveBeenCalled();

      // 3. Account mismatch (requestTarget user-a, liveTarget/ws user-b) -> rejected
      expect(await dispatchGlobalVoiceTextToActiveSession({
        ws: wsPrimary,
        serverId: 'srv-1',
        liveTarget: {
          relayOrigin: 'https://relay-primary.example',
          accountUserId: 'user-b',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-primary.example',
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'must not cross account',
      })).toEqual({ ok: false, error: 'no_active_session' });

      // 4. Same target with explicit ws account mismatch -> rejected
      const wsWrongAcct = createMockWs({ serverId: 'srv-1', externalRelayOrigin: null, explicitAccount: 'user-b' });
      expect(await dispatchGlobalVoiceTextToActiveSession({
        ws: wsWrongAcct,
        serverId: 'srv-1',
        liveTarget: {
          relayOrigin: 'https://relay-primary.example',
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          relayOrigin: 'https://relay-primary.example',
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'ws wrong account',
      })).toEqual({ ok: false, sessionLabel: 'Brain', error: 'ws_target_mismatch' });

      // 5. Primary owned WS (getExplicitAccountUserId() === null) matches expectedUserId='user-a' and rejects 'user-b'
      const wsPrimaryOwned = createMockWs({ serverId: 'srv-1', externalRelayOrigin: null, explicitAccount: null });
      const primaryOk = dispatchGlobalVoiceTextToActiveSession({
        ws: wsPrimaryOwned,
        serverId: 'srv-1',
        liveTarget: {
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          accountUserId: 'user-a',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'primary ok',
      });
      await vi.waitFor(() => expect(wsPrimaryOwned.sendSessionCommandUrgent).toHaveBeenCalled());
      const sentPayload = (wsPrimaryOwned.sendSessionCommandUrgent as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as { commandId?: string };
      wsPrimaryOwned.emitMsg({ type: MSG_COMMAND_ACK, commandId: sentPayload.commandId, status: 'accepted' });
      expect(await primaryOk).toMatchObject({ ok: true });

      expect(await dispatchGlobalVoiceTextToActiveSession({
        ws: wsPrimaryOwned,
        serverId: 'srv-1',
        liveTarget: {
          accountUserId: 'user-b',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        requestTarget: {
          accountUserId: 'user-b',
          serverId: 'srv-1',
          serverName: 'DevBox',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        },
        text: 'primary wrong account',
      })).toEqual({ ok: false, sessionLabel: 'Brain', error: 'ws_target_mismatch' });
    } finally {
      configure('');
      configureExpectedUserId(null);
    }
  });
});
