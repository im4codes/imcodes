/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/preact';
import { useSubSessions, buildSubSessionRebuildInputs, type SubSession } from '../src/hooks/useSubSessions.js';
import { createSubSession, listSubSessions, patchSubSession } from '../src/api.js';
import {
  isIncognitoTimelineSession,
  syncIncognitoTimelineSessions,
  ingestTimelineEventForCache,
  __getTimelineCacheForTests,
  __resetTimelineCacheForTests,
} from '../src/hooks/useTimeline.js';
import { SESSION_INCOGNITO_UNSUPPORTED } from '../../shared/session-incognito-types.js';
import { CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE } from '../../shared/cc-presets.js';

vi.mock('../src/api.js', () => ({
  listSubSessions: vi.fn().mockResolvedValue([]),
  createSubSession: vi.fn(),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

type MsgHandler = (msg: any) => void;

function createMockWs() {
  const handlers: MsgHandler[] = [];
  return {
    ws: {
      subSessionRebuildAll: vi.fn(),
      subSessionStart: vi.fn(),
      subSessionStop: vi.fn(),
      subSessionClose: vi.fn(),
      subSessionRestart: vi.fn(),
      subSessionRename: vi.fn(),
      onMessage: vi.fn((fn: MsgHandler) => {
        handlers.push(fn);
        return () => {
          const i = handlers.indexOf(fn);
          if (i >= 0) handlers.splice(i, 1);
        };
      }),
      send: vi.fn(),
    } as any,
    emit(msg: any) {
      for (const h of [...handlers]) h(msg);
    },
  };
}

let apiRef: ReturnType<typeof useSubSessions> | null = null;

function Harness({ serverId = 'srv1', ws, connected }: { serverId?: string | null; ws: any; connected: boolean }) {
  apiRef = useSubSessions(serverId, ws, connected, null);
  return null;
}

describe('useSubSessions incognito lifecycle', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    __resetTimelineCacheForTests();
    localStorage.clear();
    sessionStorage.clear();
    apiRef = null;
  });

  it('creates ephemeral incognito sub-session, survives main session_list sync, skips DB PATCH on rename, blocks restart, survives disconnect/reconnect, and cleans up only on manual close/remove', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subinc01',
      sessionName: 'deck_sub_subinc01',
      subSession: {
        id: 'subinc01',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/secret',
        label: 'Secret',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: true,
      },
    } as any);

    const { ws, emit } = createMockWs();
    const view = render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    let created: SubSession | null = null;
    await act(async () => {
      created = await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'Secret', {
        parentSession: 'deck_main_brain',
        incognito: true,
      });
    });

    expect(created).toBeTruthy();
    expect(created!.incognito).toBe(true);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(true);
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.start',
      id: 'subinc01',
      sessionType: 'claude-code-sdk',
      cwd: '/tmp/secret',
      incognito: true,
    }));
    expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.incognito).toBe(true);

    // Main session_list reconciliation MUST NOT evict active incognito sub-sessions from timeline registry
    syncIncognitoTimelineSessions('srv1', [{ name: 'deck_main_brain', incognito: false }]);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(true);

    // Rename skips DB patch for incognito sub-session
    await act(async () => {
      await apiRef!.rename('subinc01', 'Renamed Secret');
    });
    expect(patchSubSession).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith({
      type: 'subsession.rename',
      sessionName: 'deck_sub_subinc01',
      label: 'Renamed Secret',
    });

    // Restart is blocked for incognito sub-session
    act(() => {
      apiRef!.restart('subinc01');
    });
    expect(ws.subSessionRestart).not.toHaveBeenCalled();

    // subsession.removed evicts sub-session and forgets incognito timeline key
    act(() => {
      emit({ type: 'subsession.removed', id: 'subinc01', sessionName: 'deck_sub_subinc01' });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subinc01')).toBe(false);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(false);

    // Disconnect (!connected) & reconnect + PG list refresh MUST preserve remaining incognito sub-sessions and their memory timelines
    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'Secret 2', { incognito: true });
    });
    expect(apiRef!.subSessions.length).toBe(1);
    ingestTimelineEventForCache({
      eventId: 'inc-ev-1',
      sessionId: 'deck_sub_subinc01',
      epoch: 1,
      seq: 1,
      ts: Date.now(),
      type: 'assistant.text',
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'SECRET-MEMORY-MSG', streaming: false, incognito: true },
    }, 'srv1');
    expect(__getTimelineCacheForTests('srv1:deck_sub_subinc01')?.length).toBe(1);

    // buildSubSessionRebuildInputs must never emit incognito sub-sessions
    expect(buildSubSessionRebuildInputs(apiRef!.subSessions)).toEqual([]);

    view.rerender(<Harness ws={ws} connected={false} />);
    await waitFor(() => expect(apiRef!.subSessions).toHaveLength(1));
    expect(apiRef!.subSessions[0]?.incognito).toBe(true);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(true);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subinc01')?.some((e) => e.eventId === 'inc-ev-1')).toBe(true);

    // Reconnect and PG listSubSessions (which omits incognito) must still preserve it
    vi.mocked(listSubSessions).mockResolvedValueOnce([{
      id: 'dbsub1',
      server_id: 'srv1',
      type: 'shell',
      shell_bin: '/bin/zsh',
      cwd: '/tmp/proj',
      label: 'Normal Shell',
      closed_at: null,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: 'deck_main_brain',
    } as any]);
    view.rerender(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef!.subSessions.some((s) => s.id === 'dbsub1')).toBe(true));
    expect(apiRef!.subSessions.some((s) => s.id === 'subinc01' && s.incognito === true)).toBe(true);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subinc01')?.some((e) => e.eventId === 'inc-ev-1')).toBe(true);

    // Runtime session.error after live creation (even mentioning incognito) must NOT close or wipe an active incognito sub-session
    act(() => {
      emit({
        type: 'subsession.created',
        id: 'subinc01',
        sessionName: 'deck_sub_subinc01',
        sessionType: 'claude-code-sdk',
        state: 'idle',
        incognito: true,
      });
      emit({
        type: 'session.error',
        id: 'subinc01',
        sessionName: 'deck_sub_subinc01',
        message: 'Transient incognito turn error',
      });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subinc01')).toBe(true);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(true);

    // Manual close clears only on explicit close / subsession.removed
    await act(async () => {
      await apiRef!.close('subinc01');
    });
    expect(ws.subSessionStop).toHaveBeenCalledWith('deck_sub_subinc01');
    act(() => {
      emit({ type: 'subsession.removed', id: 'subinc01', sessionName: 'deck_sub_subinc01' });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subinc01')).toBe(false);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subinc01')).toBe(false);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subinc01')).toBeUndefined();
  });

  it('preserves incognito sub-sessions and RAM timelines across switching between servers and back without writing to localStorage', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subsrv1',
      sessionName: 'deck_sub_subsrv1',
      subSession: {
        id: 'subsrv1',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/secret',
        label: 'Srv1 Incog',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: true,
      },
    } as any);
    vi.mocked(listSubSessions).mockResolvedValue([]);

    const { ws, emit } = createMockWs();
    const view = render(<Harness serverId="srv1" ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'Srv1 Incog', {
        parentSession: 'deck_main_brain',
        incognito: true,
      });
    });
    ingestTimelineEventForCache({
      eventId: 'srv1-msg-1',
      sessionId: 'deck_sub_subsrv1',
      epoch: 1,
      seq: 1,
      ts: Date.now(),
      type: 'assistant.text',
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'SRV1-SECRET-KEEP', streaming: false, incognito: true },
    }, 'srv1');

    // Switch to srv2 (disconnect old ws -> connect srv2)
    view.rerender(<Harness serverId="srv2" ws={ws} connected={false} />);
    view.rerender(<Harness serverId="srv2" ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef!.subSessions).toEqual([]));
    // srv1 timeline cache & registry must still be intact in memory
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subsrv1')).toBe(true);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subsrv1')?.map((e) => e.eventId)).toEqual(['srv1-msg-1']);

    // Switch back to srv1
    view.rerender(<Harness serverId="srv1" ws={ws} connected={false} />);
    expect(apiRef!.subSessions.some((s) => s.id === 'subsrv1' && s.incognito === true)).toBe(true);
    view.rerender(<Harness serverId="srv1" ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef!.loadedServerId).toBe('srv1'));
    expect(apiRef!.subSessions.some((s) => s.id === 'subsrv1' && s.incognito === true)).toBe(true);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subsrv1')?.map((e) => e.eventId)).toEqual(['srv1-msg-1']);
    expect(JSON.stringify({ ...localStorage })).not.toContain('subsrv1');
    expect(JSON.stringify({ ...localStorage })).not.toContain('SRV1-SECRET-KEEP');

    // Explicit manual close on srv1 clears everything
    await act(async () => {
      await apiRef!.close('subsrv1');
    });
    act(() => {
      emit({ type: 'subsession.removed', id: 'subsrv1', sessionName: 'deck_sub_subsrv1' });
    });
    expect(apiRef!.subSessions).toEqual([]);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subsrv1')).toBe(false);
    expect(__getTimelineCacheForTests('srv1:deck_sub_subsrv1')).toBeUndefined();
  });

  it('removes rejected incognito sub-session on targeted or untargeted session.error and clears incognito timeline registration', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subnocap',
      sessionName: 'deck_sub_subnocap',
      subSession: {
        id: 'subnocap',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/secret',
        label: 'NoCap',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: true,
      },
    } as any);

    const { ws, emit } = createMockWs();
    render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'NoCap', {
        parentSession: 'deck_main_brain',
        incognito: true,
      });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subnocap')).toBe(true);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subnocap')).toBe(true);

    // Untargeted session.error from stale daemon removes pending incognito sub-session
    act(() => {
      emit({ type: 'session.error', message: SESSION_INCOGNITO_UNSUPPORTED });
    });
    expect(apiRef!.subSessions).toEqual([]);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subnocap')).toBe(false);

    // Targeted session.error with id/sessionName also removes cleanly
    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'NoCap 2', {
        parentSession: 'deck_main_brain',
        incognito: true,
      });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subnocap')).toBe(true);
    act(() => {
      emit({
        type: 'session.error',
        id: 'subnocap',
        sessionName: 'deck_sub_subnocap',
        message: SESSION_INCOGNITO_UNSUPPORTED,
      });
    });
    expect(apiRef!.subSessions).toEqual([]);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subnocap')).toBe(false);
  });

  it('updates incognito BYOK sub-session model and preset metadata on subsession.created without losing incognito state', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subbyok',
      sessionName: 'deck_sub_subbyok',
      subSession: {
        id: 'subbyok',
        server_id: 'srv1',
        type: 'codex-sdk',
        shell_bin: null,
        cwd: '/tmp/secret-byok',
        label: 'BYOK Secret',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: true,
      },
    } as any);

    const { ws, emit } = createMockWs();
    render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('codex-sdk', undefined, '/tmp/secret-byok', 'BYOK Secret', {
        parentSession: 'deck_main_brain',
        ccPresetId: 'byok-preset-1',
        incognito: true,
      });
    });

    act(() => {
      emit({
        type: 'subsession.created',
        id: 'subbyok',
        sessionName: 'deck_sub_subbyok',
        sessionType: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        providerSessionId: 'should-remain-null',
        ccPresetId: 'byok-preset-1',
        codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
        requestedModel: 'gpt-6.2-sol',
        activeModel: 'gpt-6.2-sol',
        modelDisplay: 'gpt-6.2-sol',
        state: 'idle',
        incognito: true,
      });
    });

    act(() => {
      emit({
        type: 'subsession.created',
        id: 'subbyok',
        sessionName: 'deck_sub_subbyok',
        sessionType: 'codex-sdk',
        runtimeType: 'transport',
        ccPresetId: 'byok-preset-1',
        codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
        requestedModel: 'gpt-6.2-astra',
        activeModel: 'gpt-6.2-astra',
        modelDisplay: 'gpt-6.2-astra',
        state: 'idle',
        incognito: true,
      });
    });

    const updated = apiRef!.subSessions.find((s) => s.id === 'subbyok');
    expect(updated).toMatchObject({
      id: 'subbyok',
      incognito: true,
      ccPresetId: 'byok-preset-1',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      requestedModel: 'gpt-6.2-astra',
      activeModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
      providerSessionId: null,
    });
    expect(buildSubSessionRebuildInputs(apiRef!.subSessions)).toEqual([]);
  });

  it('transitions stale-cache starting codex-sdk sub-sessions out of starting on CODEX_UNSUPPORTED_PRESET_PROTOCOL session.error', async () => {
    vi.mocked(createSubSession)
      .mockResolvedValueOnce({
        id: 'subchat1',
        sessionName: 'deck_sub_subchat1',
        subSession: {
          id: 'subchat1',
          server_id: 'srv1',
          type: 'codex-sdk',
          shell_bin: null,
          cwd: '/tmp/proj',
          label: 'Stale Chat Sub',
          closed_at: null,
          cc_session_id: null,
          gemini_session_id: null,
          parent_session: 'deck_main_brain',
          cc_preset: 'Chat Preset',
        },
      } as any)
      .mockResolvedValueOnce({
        id: 'subchatinc',
        sessionName: 'deck_sub_subchatinc',
        subSession: {
          id: 'subchatinc',
          server_id: 'srv1',
          type: 'codex-sdk',
          shell_bin: null,
          cwd: '/tmp/proj',
          label: 'Stale Chat Incognito',
          closed_at: null,
          cc_session_id: null,
          gemini_session_id: null,
          parent_session: 'deck_main_brain',
          cc_preset: 'Chat Preset',
          incognito: true,
        },
      } as any);

    const { ws, emit } = createMockWs();
    render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('codex-sdk', undefined, '/tmp/proj', 'Stale Chat Sub', {
        parentSession: 'deck_main_brain',
        ccPreset: 'Chat Preset',
      });
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subchat1')?.state).toBe('starting');

    act(() => {
      emit({
        type: 'session.error',
        id: 'subchat1',
        sessionName: 'deck_sub_subchat1',
        project: 'deck_main_brain',
        errorCode: CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
        message: 'Preset "Chat Preset" uses OpenAI Chat Completions and is unsupported by Codex',
      });
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subchat1')?.state).toBe('error');

    await act(async () => {
      await apiRef!.create('codex-sdk', undefined, '/tmp/proj', 'Stale Chat Incognito', {
        parentSession: 'deck_main_brain',
        ccPreset: 'Chat Preset',
        incognito: true,
      });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subchatinc')).toBe(true);

    act(() => {
      emit({
        type: 'session.error',
        id: 'subchatinc',
        sessionName: 'deck_sub_subchatinc',
        project: 'deck_main_brain',
        errorCode: CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
        incognito: true,
        message: 'Preset "Chat Preset" uses OpenAI Chat Completions and is unsupported by Codex',
      });
    });
    expect(apiRef!.subSessions.some((s) => s.id === 'subchatinc')).toBe(false);
    expect(isIncognitoTimelineSession('srv1', 'deck_sub_subchatinc')).toBe(false);
  });

  it('audit pin cross tab: committed WS pin invalidates older in-flight timeout and negative ACK rollback while solo timeout still rolls back', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subinc01',
      sessionName: 'deck_sub_subinc01',
      subSession: {
        id: 'subinc01',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/secret',
        label: 'Secret',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: true,
      },
    } as any);

    const { ws, emit } = createMockWs();
    const sentFrames: Array<Record<string, unknown>> = [];
    ws.connected = true;
    ws.sendChecked = vi.fn((frame: Record<string, unknown>) => {
      sentFrames.push(frame);
      return true;
    });

    render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/secret', 'Secret', {
        parentSession: 'deck_main_brain',
        incognito: true,
      });
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toBeNull();

    // 1. Tab A initiates pin=true (ACK lost). While A waits, Tab B commits { pinned: true, uiLocale: 'ja' }.
    // When A times out locally at 5s, committed state from B MUST remain intact!
    vi.useFakeTimers();
    try {
      let pA!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
      act(() => {
        pA = apiRef!.setSubSessionPinned('subinc01', true);
      });
      expect(sentFrames).toHaveLength(1);
      act(() => {
        emit({
          type: 'subsession.pin_updated',
          id: 'subinc01',
          sessionName: 'deck_sub_subinc01',
          incognito: true,
          applied: true,
          ok: true,
          pinned: true,
          transportConfig: { pinned: true, uiLocale: 'ja' },
          pinOpId: 'tabB',
        });
      });
      expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toEqual({ pinned: true, uiLocale: 'ja' });

      await act(async () => {
        vi.advanceTimersByTime(5000);
        await pA;
      });
      expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toEqual({ pinned: true, uiLocale: 'ja' });

      // 2. Tab A initiates unpin=false. Tab B commits { pinned: true, uiLocale: 'ko' }.
      // Tab A receives unapplied negative ACK -> MUST NOT roll back B's commit!
      let pA2!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
      act(() => {
        pA2 = apiRef!.setSubSessionPinned('subinc01', false);
      });
      const opA2 = sentFrames[1]?.pinOpId;
      act(() => {
        emit({
          type: 'subsession.pin_updated',
          id: 'subinc01',
          sessionName: 'deck_sub_subinc01',
          incognito: true,
          applied: true,
          ok: true,
          pinned: true,
          transportConfig: { pinned: true, uiLocale: 'ko' },
          pinOpId: 'tabB2',
        });
      });
      await act(async () => {
        emit({
          type: 'subsession.pin_updated',
          id: 'subinc01',
          sessionName: 'deck_sub_subinc01',
          incognito: true,
          applied: false,
          ok: false,
          error: 'daemon_rejected',
          pinOpId: opA2,
        });
        await pA2;
      });
      expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toEqual({ pinned: true, uiLocale: 'ko' });

      // 3. No competing B commit: Tab A initiates unpin=false, times out locally -> MUST roll back to prevPinned=true!
      let pSolo!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
      act(() => {
        pSolo = apiRef!.setSubSessionPinned('subinc01', false);
      });
      expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toEqual({ uiLocale: 'ko' });
      await act(async () => {
        vi.advanceTimersByTime(5000);
        await pSolo;
      });
      expect(apiRef!.subSessions.find((s) => s.id === 'subinc01')?.transportConfig).toEqual({ uiLocale: 'ko', pinned: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('audit duplicate version rollback: duplicate v11 or stale v10 WS frame does not cancel failed non-incognito PATCH rollback, while newer v12 prevents rollback', async () => {
    vi.mocked(createSubSession).mockResolvedValue({
      id: 'subnorm01',
      sessionName: 'deck_sub_subnorm01',
      subSession: {
        id: 'subnorm01',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/norm',
        label: 'Normal',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        incognito: false,
      },
    } as any);

    const { ws, emit } = createMockWs();
    render(<Harness ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef).toBeTruthy());

    await act(async () => {
      await apiRef!.create('claude-code-sdk', undefined, '/tmp/norm', 'Normal', {
        parentSession: 'deck_main_brain',
      });
    });

    // Establish authoritative v11 { pinned: true, uiLocale: 'ja' }
    act(() => {
      emit({
        type: 'subsession.pin_updated',
        id: 'subnorm01',
        sessionName: 'deck_sub_subnorm01',
        pinned: true,
        transportConfig: { pinned: true, uiLocale: 'ja' },
        transportConfigVersion: 11,
      });
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfig).toEqual({ pinned: true, uiLocale: 'ja' });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfigVersion).toBe(11);

    // 1. Duplicate v11 WS frame during pending unpin PATCH that subsequently fails -> MUST roll back to pinned:true
    let rejectPatch1!: (err: Error) => void;
    vi.mocked(patchSubSession).mockImplementationOnce(() => new Promise((_res, rej) => { rejectPatch1 = rej; }));
    let p1!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
    act(() => {
      p1 = apiRef!.setSubSessionPinned('subnorm01', false);
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfig).toEqual({ uiLocale: 'ja' });
    act(() => {
      emit({
        type: 'subsession.pin_updated',
        id: 'subnorm01',
        sessionName: 'deck_sub_subnorm01',
        pinned: true,
        transportConfig: { pinned: true, uiLocale: 'ja' },
        transportConfigVersion: 11,
      });
    });
    await act(async () => {
      rejectPatch1(new Error('network_down'));
      await p1;
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });

    // 2. Stale v10 WS frame during pending unpin PATCH that fails -> MUST roll back to pinned:true
    let rejectPatch2!: (err: Error) => void;
    vi.mocked(patchSubSession).mockImplementationOnce(() => new Promise((_res, rej) => { rejectPatch2 = rej; }));
    let p2!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
    act(() => {
      p2 = apiRef!.setSubSessionPinned('subnorm01', false);
    });
    act(() => {
      emit({
        type: 'subsession.pin_updated',
        id: 'subnorm01',
        sessionName: 'deck_sub_subnorm01',
        pinned: true,
        transportConfig: { pinned: true, uiLocale: 'en' },
        transportConfigVersion: 10,
      });
    });
    await act(async () => {
      rejectPatch2(new Error('network_down'));
      await p2;
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });

    // 3. Newer v12 WS frame during pending unpin PATCH that fails -> MUST preserve newer v12 { uiLocale: 'ko' } (no rollback!)
    let rejectPatch3!: (err: Error) => void;
    vi.mocked(patchSubSession).mockImplementationOnce(() => new Promise((_res, rej) => { rejectPatch3 = rej; }));
    let p3!: Promise<{ ok: boolean; confirmed: boolean; error?: string }>;
    act(() => {
      p3 = apiRef!.setSubSessionPinned('subnorm01', false);
    });
    act(() => {
      emit({
        type: 'subsession.pin_updated',
        id: 'subnorm01',
        sessionName: 'deck_sub_subnorm01',
        pinned: false,
        transportConfig: { uiLocale: 'ko' },
        transportConfigVersion: 12,
      });
    });
    await act(async () => {
      rejectPatch3(new Error('network_down'));
      await p3;
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfig).toEqual({ uiLocale: 'ko' });
    expect(apiRef!.subSessions.find((s) => s.id === 'subnorm01')?.transportConfigVersion).toBe(12);
  });

  it('prefers exact id over colliding sessionName in setSubSessionPinned and subsession.pin_updated', async () => {
    vi.mocked(listSubSessions).mockResolvedValueOnce([
      {
        id: 'abc',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/a',
        label: 'A',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        transportConfig: { pinned: true },
        transportConfigVersion: 2,
      } as any,
      {
        id: 'deck_sub_abc',
        server_id: 'srv1',
        type: 'claude-code-sdk',
        shell_bin: null,
        cwd: '/tmp/b',
        label: 'B',
        closed_at: null,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_main_brain',
        transportConfig: { pinned: false },
        transportConfigVersion: 3,
      } as any,
    ]);
    vi.mocked(patchSubSession).mockClear();
    vi.mocked(patchSubSession).mockResolvedValueOnce({
      ok: true,
      transportConfig: { pinned: true },
      transportConfigVersion: 4,
    } as any);

    const { ws, emit } = createMockWs();
    render(<Harness serverId="srv1" ws={ws} connected={true} />);
    await waitFor(() => expect(apiRef?.subSessions.length).toBe(2));
    // Ensure A precedes B in list order so a naive `id === x || sessionName === x` would hit A first.
    expect(apiRef!.subSessions.map((s) => s.id)).toEqual(['abc', 'deck_sub_abc']);

    await act(async () => {
      await apiRef!.setSubSessionPinned('deck_sub_abc', true);
    });
    expect(patchSubSession).toHaveBeenCalledTimes(1);
    expect(patchSubSession).toHaveBeenCalledWith('srv1', 'deck_sub_abc', { pinned: true });
    expect(apiRef!.subSessions.find((s) => s.id === 'abc')?.transportConfigVersion).toBe(2);
    expect(apiRef!.subSessions.find((s) => s.id === 'abc')?.transportConfig).toEqual({ pinned: true });
    expect(apiRef!.subSessions.find((s) => s.id === 'deck_sub_abc')?.transportConfigVersion).toBe(4);
    expect(apiRef!.subSessions.find((s) => s.id === 'deck_sub_abc')?.transportConfig).toEqual({ pinned: true });

    // WS pin_updated for B must update only B, leaving A untouched.
    act(() => {
      emit({
        type: 'subsession.pin_updated',
        id: 'deck_sub_abc',
        sessionName: 'deck_sub_deck_sub_abc',
        pinned: false,
        transportConfig: { pinned: false },
        transportConfigVersion: 5,
      });
    });
    expect(apiRef!.subSessions.find((s) => s.id === 'abc')?.transportConfigVersion).toBe(2);
    expect(apiRef!.subSessions.find((s) => s.id === 'abc')?.transportConfig).toEqual({ pinned: true });
    expect(apiRef!.subSessions.find((s) => s.id === 'deck_sub_abc')?.transportConfigVersion).toBe(5);
    expect(apiRef!.subSessions.find((s) => s.id === 'deck_sub_abc')?.transportConfig).toEqual({ pinned: false });
  });
});
