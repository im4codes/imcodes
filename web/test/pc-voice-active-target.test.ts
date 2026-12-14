import { describe, expect, it, vi } from 'vitest';
import type { TimelineEvent } from '../../src/shared/timeline/types.js';
import type { SubSession } from '../src/hooks/useSubSessions.js';
import type { SessionInfo } from '../src/types.js';
import {
  dispatchGlobalVoiceTextToActiveSession,
  extractGlobalVoiceRecentMessages,
  mapSessionStateToGlobalVoiceState,
  resolveGlobalVoiceActiveTarget,
} from '../src/pc-voice-active-target.js';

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

  it('dispatches double-Tab voice text to active main or sub session and fails closed when no target', async () => {
    const sendSessionCommandUrgent = vi.fn();
    const sendSessionCommand = vi.fn();
    const onSent = vi.fn();
    const liveSubTarget = {
      serverId: 'srv-1',
      serverName: 'DevBox',
      sessionName: 'deck_sub_sub1',
      label: 'Worker Sub',
      isSub: true,
      state: 'idle' as const,
      recentMessages: [],
    };

    const okRes = await dispatchGlobalVoiceTextToActiveSession({
      ws: { sendSessionCommand, sendSessionCommandUrgent },
      serverId: 'srv-1',
      liveTarget: liveSubTarget,
      text: '  hello sub session  ',
      uiLocale: 'zh-CN',
      onSent,
    });
    expect(okRes).toEqual({ ok: true, sessionLabel: 'Worker Sub' });
    expect(sendSessionCommandUrgent).toHaveBeenCalledWith(
      'send',
      expect.objectContaining({
        sessionName: 'deck_sub_sub1',
        text: 'hello sub session',
        uiLocale: 'zh-CN',
      }),
    );
    expect(onSent).toHaveBeenCalledTimes(1);

    const noTargetRes = await dispatchGlobalVoiceTextToActiveSession({
      ws: { sendSessionCommand, sendSessionCommandUrgent },
      serverId: 'srv-1',
      liveTarget: null,
      text: 'hello',
    });
    expect(noTargetRes).toEqual({ ok: false, error: 'no_active_session' });
  });
});
