/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/preact';
import type { TimelineEvent, WsClient } from '../src/ws-client.js';
import { doesWsMatchTarget } from '../src/ws-target-guard.js';

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    sendSessionViaHttp: vi.fn(async () => undefined),
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
  };
});

import { sendSessionViaHttp } from '../src/api.js';
import {
  __getTimelineCacheForTests,
  __getTimelineCacheKeysForTests,
  __clearPersistedTimelineSnapshotsForTests,
  __resetTimelineCacheForTests,
  __setTimelineCacheForTests,
  ingestTimelineEventForCache,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import { dispatchSessionSend } from '../src/session-send-transport.js';
import { dispatchGlobalVoiceTextToActiveSession } from '../src/pc-voice-active-target.js';

const sendSessionViaHttpMock = vi.mocked(sendSessionViaHttp);

function makeFakeWs(opts: {
  serverId: string;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  connected?: boolean;
}) {
  const messageListeners = new Set<(msg: any) => void>();
  const sessionListeners = new Map<string, Set<(msg: any) => void>>();
  const getExplicitAccountUserId = vi.fn(() => opts.accountUserId);
  const ws = {
    connected: opts.connected ?? true,
    targetsServer: vi.fn((sid: string) => sid === opts.serverId),
    getServerId: vi.fn(() => opts.serverId),
    getExternalRelayOrigin: vi.fn(() => opts.externalRelayOrigin ?? null),
    getExplicitAccountUserId,
    subscribeTimelineSession: vi.fn(),
    unsubscribeTimelineSession: vi.fn(),
    sendTimelineHistoryRequest: vi.fn(() => 'req-hist'),
    sendTimelinePageRequest: vi.fn(() => 'req-page'),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    onSessionMessage: vi.fn((session: string, fn: (msg: any) => void) => {
      let set = sessionListeners.get(session);
      if (!set) {
        set = new Set();
        sessionListeners.set(session, set);
      }
      set.add(fn);
      return () => { set?.delete(fn); };
    }),
    onMessage: vi.fn((fn: (msg: any) => void) => {
      messageListeners.add(fn);
      return () => { messageListeners.delete(fn); };
    }),
    emit(msg: any) {
      for (const fn of messageListeners) fn(msg);
      const sess = msg?.sessionName ?? msg?.event?.sessionId;
      if (sess) {
        for (const fn of sessionListeners.get(sess) ?? []) fn(msg);
      }
    },
  };
  return ws;
}

function makeTimelineEvent(overrides: Partial<TimelineEvent> & { eventId: string; sessionId: string }): TimelineEvent {
  return {
    type: 'assistant.text',
    ts: Date.now(),
    epoch: 1,
    seq: 1,
    source: 'daemon',
    confidence: 'high',
    payload: { text: 'hello' },
    ...overrides,
  };
}

describe('Cross-server & cross-relay WS target isolation', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    sendSessionViaHttpMock.mockReset();
    sendSessionViaHttpMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
  });

  it('doesWsMatchTarget enforces serverId and normalized externalRelayOrigin while staying mock-compatible', () => {
    expect(doesWsMatchTarget(null, 'srv-a')).toBe(false);
    expect(doesWsMatchTarget(undefined, 'srv-a')).toBe(false);

    const miniWs = makeFakeWs({ serverId: 'mini', externalRelayOrigin: null });
    expect(doesWsMatchTarget(miniWs, 'mini')).toBe(true);
    expect(doesWsMatchTarget(miniWs, 'mini', null)).toBe(true);
    expect(doesWsMatchTarget(miniWs, 'server')).toBe(false);
    expect(doesWsMatchTarget(miniWs, 'mini', 'https://relay-b.example')).toBe(false);

    const extWs = makeFakeWs({ serverId: 'mini', externalRelayOrigin: 'https://relay-b.example/' });
    expect(doesWsMatchTarget(extWs, 'mini', 'https://relay-b.example')).toBe(true);
    expect(doesWsMatchTarget(extWs, 'mini', null)).toBe(false);
    expect(doesWsMatchTarget(extWs, 'mini', 'https://relay-c.example')).toBe(false);

    // Lightweight mock omitting targetsServer/getExternalRelayOrigin stays accepted
    expect(doesWsMatchTarget({}, 'srv-a', 'https://relay-b.example')).toBe(true);
  });

  it('useTimeline blocks wrong-server WS from subscribing, requesting history, registering listeners, or polluting target cache', async () => {
    const miniWs = makeFakeWs({ serverId: 'mini', externalRelayOrigin: null, accountUserId: 'acct-mini' });
    const serverWs = makeFakeWs({ serverId: 'server', externalRelayOrigin: null });

    const { rerender } = renderHook(
      ({ ws, serverId }: { ws: WsClient | null; serverId: string }) =>
        useTimeline('deck_cd_brain', ws, serverId, {
          isActiveSession: true,
          isVisible: true,
          bootstrapWhenVisible: true,
        }),
      { initialProps: { ws: miniWs as unknown as WsClient, serverId: 'server' } },
    );

    await act(async () => {
      miniWs.emit({
        type: 'timeline.event',
        event: makeTimelineEvent({
          eventId: 'ev-leak-from-mini',
          sessionId: 'deck_cd_brain',
          payload: { text: 'SECRET FROM MINI' },
        }),
      });
    });

    expect(miniWs.subscribeTimelineSession).not.toHaveBeenCalled();
    expect(miniWs.sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(miniWs.sendTimelinePageRequest).not.toHaveBeenCalled();
    expect(miniWs.onSessionMessage).not.toHaveBeenCalled();
    expect(miniWs.onMessage).not.toHaveBeenCalled();
    expect(miniWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(__getTimelineCacheForTests('server:deck_cd_brain') ?? []).toHaveLength(0);

    // Switching to the matching server WS connects normally without any leaked mini event
    rerender({ ws: serverWs as unknown as WsClient, serverId: 'server' });
    expect(serverWs.subscribeTimelineSession).toHaveBeenCalled();
    expect(__getTimelineCacheForTests('server:deck_cd_brain') ?? []).toHaveLength(0);
  });

  it('useTimeline blocks same-serverId WS from a mismatched external relay origin', async () => {
    const extWs = makeFakeWs({ serverId: 'srv-1', externalRelayOrigin: 'https://relay-b.example' });

    renderHook(() =>
      useTimeline('deck_cd_brain', extWs as unknown as WsClient, 'srv-1', {
        externalRelayOrigin: null,
        isActiveSession: true,
        isVisible: true,
        bootstrapWhenVisible: true,
      }),
    );

    await act(async () => {
      extWs.emit({
        type: 'timeline.event',
        event: makeTimelineEvent({
          eventId: 'ev-ext-leak',
          sessionId: 'deck_cd_brain',
          payload: { text: 'EXT RELAY LEAK' },
        }),
      });
    });

    expect(extWs.subscribeTimelineSession).not.toHaveBeenCalled();
    expect(extWs.sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(extWs.onSessionMessage).not.toHaveBeenCalled();
    expect(extWs.onMessage).not.toHaveBeenCalled();
    expect(__getTimelineCacheForTests('srv-1:deck_cd_brain') ?? []).toHaveLength(0);
  });

  it('ingestTimelineEventForCache isolates externalRelayOrigin live events from primary relay cache', () => {
    ingestTimelineEventForCache(
      makeTimelineEvent({ eventId: 'ev-primary', sessionId: 'deck_cd_brain', seq: 1, payload: { text: 'PRIMARY' } }),
      'srv-1',
      { live: true },
    );
    ingestTimelineEventForCache(
      makeTimelineEvent({ eventId: 'ev-relay-b', sessionId: 'deck_cd_brain', seq: 1, payload: { text: 'RELAY-B' } }),
      'srv-1',
      { live: true, externalRelayOrigin: 'https://relay-b.example/' },
    );

    const primaryEvents = __getTimelineCacheForTests('srv-1:deck_cd_brain') ?? [];
    expect(primaryEvents.map((e) => e.eventId)).toEqual(['ev-primary']);
    const allKeys = __getTimelineCacheKeysForTests();
    const relayKey = allKeys.find((k) => k.includes('https://relay-b.example'));
    expect(relayKey).toBeTruthy();
    expect((__getTimelineCacheForTests(relayKey!) ?? []).map((e) => e.eventId)).toEqual(['ev-relay-b']);
  });

  it('dispatchSessionSend rejects mismatched WS serverId/relay without sending or leaking accountUserId, while null WS falls back to HTTP', async () => {
    const miniWs = makeFakeWs({ serverId: 'mini', externalRelayOrigin: null, accountUserId: 'companion-mini' });
    expect(() =>
      dispatchSessionSend(miniWs as unknown as WsClient, 'server', { sessionName: 'deck_cd_brain', text: 'hi' }),
    ).toThrow(/mismatch/i);
    expect(miniWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(miniWs.sendSessionCommand).not.toHaveBeenCalled();
    expect(miniWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();

    const extWs = makeFakeWs({ serverId: 'srv-1', externalRelayOrigin: 'https://relay-b.example', accountUserId: 'ext-user' });
    expect(() =>
      dispatchSessionSend(
        extWs as unknown as WsClient,
        'srv-1',
        { sessionName: 'deck_cd_brain', text: 'hi' },
        undefined,
        undefined,
        { externalRelayOrigin: null },
      ),
    ).toThrow(/mismatch/i);
    expect(extWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(extWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();

    // Null WS (cold switch) continues to legally fall back to HTTP
    const transport = dispatchSessionSend(null, 'server', { sessionName: 'deck_cd_brain', text: 'cold-ok' });
    expect(transport).toBe('http');
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('server', { sessionName: 'deck_cd_brain', text: 'cold-ok' });
  });

  it('dispatchGlobalVoiceTextToActiveSession rejects mismatched WS without sending, HTTP fallback, or reading wrong accountUserId', async () => {
    const miniWs = makeFakeWs({ serverId: 'mini', externalRelayOrigin: null, accountUserId: 'companion-mini' });
    const res = await dispatchGlobalVoiceTextToActiveSession({
      ws: miniWs as unknown as WsClient,
      serverId: 'server',
      liveTarget: {
        serverId: 'server',
        serverName: 'Server',
        sessionName: 'deck_cd_brain',
        label: 'cd',
        state: 'idle',
      } as any,
      text: 'voice message',
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('ws_target_mismatch');
    expect(miniWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(miniWs.sendSessionCommand).not.toHaveBeenCalled();
    expect(miniWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();

    const extWs = makeFakeWs({ serverId: 'srv-1', externalRelayOrigin: 'https://relay-b.example', accountUserId: 'ext-user' });
    const resRelay = await dispatchGlobalVoiceTextToActiveSession({
      ws: extWs as unknown as WsClient,
      serverId: 'srv-1',
      externalRelayOrigin: null,
      liveTarget: {
        serverId: 'srv-1',
        serverName: 'Srv 1',
        sessionName: 'deck_cd_brain',
        label: 'cd',
        state: 'idle',
      } as any,
      text: 'voice message',
    });
    expect(resRelay.ok).toBe(false);
    expect(resRelay.error).toBe('ws_target_mismatch');
    expect(extWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(extWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
  });

  it('routes null-WS and urgent-send-throw HTTP fallbacks to externalRelayOrigin for both dispatchSessionSend and voice send (Round 1 P0 #1)', async () => {
    // 1. dispatchSessionSend with null WS on external relay
    const t1 = dispatchSessionSend(
      null,
      'srv-1',
      { sessionName: 'deck_cd_brain', text: 'ext-null' },
      undefined,
      undefined,
      { externalRelayOrigin: 'https://relay-b.example/' },
    );
    expect(t1).toBe('http');
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      { sessionName: 'deck_cd_brain', text: 'ext-null' },
      { externalRelayOrigin: 'https://relay-b.example' },
    );

    // 2. dispatchSessionSend with matching external-relay WS whose urgent send throws
    sendSessionViaHttpMock.mockClear();
    const extWsThrowing = makeFakeWs({
      serverId: 'srv-1',
      externalRelayOrigin: 'https://relay-b.example',
      accountUserId: 'must-not-be-sent',
    });
    extWsThrowing.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('socket not open');
    });
    const t2 = dispatchSessionSend(
      extWsThrowing as unknown as WsClient,
      'srv-1',
      { sessionName: 'deck_cd_brain', text: 'ext-throw' },
      undefined,
      undefined,
      { externalRelayOrigin: 'https://relay-b.example/' },
    );
    expect(t2).toBe('http');
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      { sessionName: 'deck_cd_brain', text: 'ext-throw' },
      { externalRelayOrigin: 'https://relay-b.example' },
    );

    // 3. dispatchGlobalVoiceTextToActiveSession with null WS on external relay
    sendSessionViaHttpMock.mockClear();
    const v1 = await dispatchGlobalVoiceTextToActiveSession({
      ws: null,
      serverId: 'srv-1',
      externalRelayOrigin: 'https://relay-b.example/',
      liveTarget: { serverId: 'srv-1', serverName: 'Srv 1', sessionName: 'deck_cd_brain', label: 'cd', state: 'idle' } as any,
      text: 'voice-null',
    });
    expect(v1.ok).toBe(true);
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_cd_brain', text: 'voice-null' }),
      { externalRelayOrigin: 'https://relay-b.example' },
    );

    // 4. dispatchGlobalVoiceTextToActiveSession with matching external-relay WS whose urgent send throws
    sendSessionViaHttpMock.mockClear();
    const v2 = await dispatchGlobalVoiceTextToActiveSession({
      ws: extWsThrowing as unknown as WsClient,
      serverId: 'srv-1',
      externalRelayOrigin: 'https://relay-b.example/',
      liveTarget: { serverId: 'srv-1', serverName: 'Srv 1', sessionName: 'deck_cd_brain', label: 'cd', state: 'idle' } as any,
      text: 'voice-throw',
    });
    expect(v2.ok).toBe(true);
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_cd_brain', text: 'voice-throw' }),
      { externalRelayOrigin: 'https://relay-b.example' },
    );
  });

  it('useTimeline isolates external relay cold-switch cache reads when ws is null (Round 1 P0 #2)', () => {
    __setTimelineCacheForTests('srv-1:deck_cd_brain', [
      makeTimelineEvent({ eventId: 'primary-only', sessionId: 'deck_cd_brain', payload: { text: 'PRIMARY SECRET' } }),
    ]);

    const { result } = renderHook(() =>
      useTimeline('deck_cd_brain', null, 'srv-1', {
        externalRelayOrigin: 'https://relay-b.example/',
        isActiveSession: true,
        isVisible: true,
        bootstrapWhenVisible: true,
      }),
    );

    expect(result.current.events.map((e) => e.eventId)).toEqual([]);
  });
});
