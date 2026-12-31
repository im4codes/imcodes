/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { TimelineEvent, WsClient } from '../../src/ws-client.js';
import type { SessionInfo } from '../../src/types.js';
import { P2P_CONFIG_MSG } from '@shared/p2p-config-events.js';

const getUserPrefMock = vi.fn(async () => null as string | null);
const saveUserPrefMock = vi.fn(async () => undefined);
const sendSessionViaHttpMock = vi.fn(async () => undefined);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
    sendSessionViaHttp: (...args: unknown[]) => sendSessionViaHttpMock(...(args as [])),
    getUserPref: (...args: unknown[]) => getUserPrefMock(...(args as [])),
    saveUserPref: (...args: unknown[]) => saveUserPrefMock(...(args as [])),
  };
});

import {
  __getTimelineCacheForTests,
  __resetTimelineCacheForTests,
} from '../../src/hooks/useTimeline.js';
import { CloudDocsMainChatFloat, type CloudDocsMainChatContext } from '../../src/components/CloudDocsMainChatFloat.js';
import { SessionControls } from '../../src/components/SessionControls.js';

function makeSession(name = 'deck_cd_brain'): SessionInfo {
  return {
    name,
    project: 'cd',
    role: 'brain',
    label: 'cd',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    state: 'idle',
    projectDir: '/work/cd',
  };
}

function makeQuickData() {
  return {
    data: {
      history: [],
      commands: [],
      phrases: [],
    },
    loaded: true,
    loading: false,
    history: [],
    commands: [],
    phrases: [],
    reload: vi.fn(),
    recordHistory: vi.fn(),
    addCommand: vi.fn(),
    updateCommand: vi.fn(),
    removeCommand: vi.fn(),
    addPhrase: vi.fn(),
    removePhrase: vi.fn(),
    clearHistory: vi.fn(),
    removeHistoryEntry: vi.fn(),
  } as unknown as CloudDocsMainChatContext['quickData'];
}

function makeScopedWs(serverId: string, externalRelayOrigin: string | null = null) {
  const listeners = new Set<(msg: any) => void>();
  const sessionListeners = new Map<string, Set<(msg: any) => void>>();
  return {
    connected: true,
    targetsServer: vi.fn((sid: string) => sid === serverId),
    getServerId: vi.fn(() => serverId),
    getExternalRelayOrigin: vi.fn(() => externalRelayOrigin),
    getExplicitAccountUserId: vi.fn(() => `acct-${serverId}`),
    subscribeTimelineSession: vi.fn(),
    unsubscribeTimelineSession: vi.fn(),
    sendTimelineHistoryRequest: vi.fn(() => 'req-hist'),
    sendTimelinePageRequest: vi.fn(() => 'req-page'),
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendSessionMessage: vi.fn(() => true),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
    onMessage: vi.fn((fn: (msg: any) => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    }),
    onSessionMessage: vi.fn((session: string, fn: (msg: any) => void) => {
      let set = sessionListeners.get(session);
      if (!set) {
        set = new Set();
        sessionListeners.set(session, set);
      }
      set.add(fn);
      return () => { set?.delete(fn); };
    }),
    emit(msg: any) {
      for (const fn of listeners) fn(msg);
      const sess = msg?.sessionName ?? msg?.event?.sessionId;
      if (sess) {
        for (const fn of sessionListeners.get(sess) ?? []) fn(msg);
      }
    },
  };
}

describe('Cross-server & cross-relay composer / main-chat float isolation', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    sessionStorage.clear();
    localStorage.clear();
    getUserPrefMock.mockReset();
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockReset();
    sendSessionViaHttpMock.mockReset();
    sendSessionViaHttpMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    __resetTimelineCacheForTests();
  });

  it('CloudDocsMainChatFloat rejects mismatched stale WS captured during hot switch (mini -> server) and never pollutes server:deck_cd_brain', async () => {
    const miniWs = makeScopedWs('mini');
    const serverWs = makeScopedWs('server');
    const session = makeSession('deck_cd_brain');
    const quickData = makeQuickData();

    const { rerender } = render(
      <CloudDocsMainChatFloat
        mainChat={{
          session,
          sessions: [session],
          subSessions: [],
          ws: miniWs as unknown as WsClient,
          connected: true,
          serverId: 'mini',
          externalRelayOrigin: null,
          quickData,
        }}
        surface="remote_desktop"
      />,
    );

    miniWs.subscribeTimelineSession.mockClear();
    miniWs.sendTimelineHistoryRequest.mockClear();
    miniWs.onMessage.mockClear();
    miniWs.onSessionMessage.mockClear();

    // Simulate exact hot-switch stale frame: serverId flipped to 'server' while ws is still miniWs and connected=true
    rerender(
      <CloudDocsMainChatFloat
        mainChat={{
          session,
          sessions: [session],
          subSessions: [],
          ws: miniWs as unknown as WsClient,
          connected: true,
          serverId: 'server',
          externalRelayOrigin: null,
          quickData,
        }}
        surface="remote_desktop"
      />,
    );

    await act(async () => {
      miniWs.emit({
        type: 'timeline.event',
        event: {
          eventId: 'ev-cross-leak',
          sessionId: 'deck_cd_brain',
          type: 'assistant.text',
          ts: Date.now(),
          epoch: 1,
          seq: 99,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'CROSS SERVER LEAK' },
        } as TimelineEvent,
      });
    });

    expect(miniWs.subscribeTimelineSession).not.toHaveBeenCalled();
    expect(miniWs.sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(miniWs.onSessionMessage).not.toHaveBeenCalled();
    expect(miniWs.onMessage).not.toHaveBeenCalled();
    expect(__getTimelineCacheForTests('server:deck_cd_brain') ?? []).toHaveLength(0);

    // Once matching serverWs arrives, subscribe succeeds cleanly with zero mini leak
    rerender(
      <CloudDocsMainChatFloat
        mainChat={{
          session,
          sessions: [session],
          subSessions: [],
          ws: serverWs as unknown as WsClient,
          connected: true,
          serverId: 'server',
          externalRelayOrigin: null,
          quickData,
        }}
        surface="remote_desktop"
      />,
    );
    expect(serverWs.subscribeTimelineSession).toHaveBeenCalled();
    expect(__getTimelineCacheForTests('server:deck_cd_brain') ?? []).toHaveLength(0);
  });

  it('SessionControls isolates draft and attachment storage keys per (externalRelayOrigin, serverId) for same-named deck_cd_brain', async () => {
    const miniWs = makeScopedWs('mini');
    const serverWs = makeScopedWs('server');
    const extWs = makeScopedWs('mini', 'https://relay-b.example/');
    const session = makeSession('deck_cd_brain');
    const quickData = makeQuickData();

    sessionStorage.setItem('rcc_draft_attachments_mini:session:deck_cd_brain', JSON.stringify([
      { path: '/tmp/mini.png', name: 'mini.png', seq: 1, id: 'att-mini', serverId: 'mini' },
    ]));
    sessionStorage.setItem('rcc_draft_attachments_server:session:deck_cd_brain', JSON.stringify([
      { path: '/tmp/server.png', name: 'server.png', seq: 1, id: 'att-server', serverId: 'server' },
    ]));
    sessionStorage.setItem('rcc_draft_attachments_relay:https://relay-b.example:mini:session:deck_cd_brain', JSON.stringify([
      { path: '/tmp/ext.png', name: 'ext.png', seq: 1, id: 'att-ext', serverId: 'mini' },
    ]));

    const view = render(
      <SessionControls
        ws={miniWs as unknown as WsClient}
        activeSession={session}
        quickData={quickData}
        sessions={[session]}
        subSessions={[]}
        serverId="mini"
      />,
    );

    const miniInput = screen.getByRole('textbox') as HTMLDivElement;
    miniInput.textContent = 'draft for mini';
    fireEvent.input(miniInput);
    await waitFor(() => expect(view.container.querySelector('.attachment-badge-name')?.textContent).toBe('mini.png'));

    // Switching to server saves mini's draft under mini's scoped key and hydrates server's attachments/draft separately
    view.rerender(
      <SessionControls
        ws={serverWs as unknown as WsClient}
        activeSession={session}
        quickData={quickData}
        sessions={[session]}
        subSessions={[]}
        serverId="server"
      />,
    );
    await waitFor(() => expect(sessionStorage.getItem('rcc_draft_mini:session:deck_cd_brain')).toBe('draft for mini'));
    await waitFor(() => expect(view.container.querySelector('.attachment-badge-name')?.textContent).toBe('server.png'));
    expect(sessionStorage.getItem('rcc_draft_server:session:deck_cd_brain')).toBeNull();
    const serverInput = screen.getByRole('textbox') as HTMLDivElement;
    serverInput.textContent = 'draft for server';
    fireEvent.input(serverInput);

    // External relay sharing the exact same serverId 'mini' stays isolated from primary 'mini' and 'server'
    view.rerender(
      <SessionControls
        ws={extWs as unknown as WsClient}
        activeSession={session}
        quickData={quickData}
        sessions={[session]}
        subSessions={[]}
        serverId="mini"
      />,
    );
    await waitFor(() => expect(sessionStorage.getItem('rcc_draft_server:session:deck_cd_brain')).toBe('draft for server'));
    expect(sessionStorage.getItem('rcc_draft_mini:session:deck_cd_brain')).toBe('draft for mini');
    await waitFor(() => expect(view.container.querySelector('.attachment-badge-name')?.textContent).toBe('ext.png'));
    expect(sessionStorage.getItem('rcc_draft_relay:https://relay-b.example:mini:session:deck_cd_brain')).toBeNull();
  });

  it('SessionControls blocks sendSessionMessage and P2P_CONFIG_MSG.SAVE over a mismatched server WS', async () => {
    getUserPrefMock.mockImplementation(async (key?: string) => {
      if (key === 'p2p_session_config:server:deck_cd_brain') {
        return JSON.stringify({ sessions: { deck_sub_w1: { enabled: true, mode: 'audit' } }, rounds: 2 });
      }
      return null;
    });
    const wrongWs = makeScopedWs('mini');
    const session = makeSession('deck_cd_brain');
    const onSend = vi.fn();

    render(
      <SessionControls
        ws={wrongWs as unknown as WsClient}
        activeSession={session}
        quickData={makeQuickData()}
        sessions={[session]}
        subSessions={[]}
        serverId="server"
        onSend={onSend}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const p2pSaveCalls = wrongWs.send.mock.calls.filter(([msg]) => msg?.type === P2P_CONFIG_MSG.SAVE);
    expect(p2pSaveCalls).toHaveLength(0);

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'must not go to mini';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(wrongWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(wrongWs.sendSessionCommand).not.toHaveBeenCalled();
    expect(wrongWs.getExplicitAccountUserId).not.toHaveBeenCalled();
  });

  it('SessionControls isolates external relay drafts, attachments, and null-WS HTTP fallback when ws is null (Round 1 P0 #1 & #2)', async () => {
    const session = makeSession('deck_cd_brain');
    sessionStorage.setItem('rcc_draft_srv-1:session:deck_cd_brain', 'PRIMARY DRAFT');
    sessionStorage.setItem('rcc_draft_attachments_srv-1:session:deck_cd_brain', JSON.stringify([
      { path: '/tmp/primary.png', name: 'primary.png', seq: 1, id: 'att-primary', serverId: 'srv-1' },
    ]));
    sessionStorage.setItem('rcc_draft_relay:https://relay-b.example:srv-1:session:deck_cd_brain', 'EXT DRAFT');
    sessionStorage.setItem('rcc_draft_attachments_relay:https://relay-b.example:srv-1:session:deck_cd_brain', JSON.stringify([
      { path: '/tmp/ext-cold.png', name: 'ext-cold.png', seq: 1, id: 'att-ext-cold', serverId: 'srv-1' },
    ]));

    const view = render(
      <SessionControls
        ws={null}
        connected={false}
        activeSession={session}
        quickData={makeQuickData()}
        sessions={[session]}
        subSessions={[]}
        serverId="srv-1"
        externalRelayOrigin="https://relay-b.example/"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    await waitFor(() => expect(input.textContent).toBe('EXT DRAFT'));
    await waitFor(() => expect(view.container.querySelector('.attachment-badge-name')?.textContent).toBe('ext-cold.png'));

    // Cold-switch HTTP send must target externalRelayOrigin, NOT primary relay
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    await waitFor(() => expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_cd_brain' }),
      expect.objectContaining({
        externalRelayOrigin: 'https://relay-b.example',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('app.tsx static guard: cloudDocsMainChatContext uses boundRenderWs/boundRenderConnected/activeAggregateRelayUrl, zero render-phase ws={wsRef.current}, and scoped ingest/sessionsServerIdRef', () => {
    const appSrc = readFileSync(resolve(__dirname, '../../src/app.tsx'), 'utf8');

    const ctxMatch = appSrc.match(/const cloudDocsMainChatContext = useMemo[\s\S]*?\}, \[([^\]]+)\]\);/);
    expect(ctxMatch).toBeTruthy();
    expect(ctxMatch![0]).toContain('ws: boundRenderWs');
    expect(ctxMatch![0]).toContain('connected: boundRenderConnected');
    expect(ctxMatch![0]).toContain('externalRelayOrigin: activeAggregateRelayUrl');
    expect(ctxMatch![1]).toContain('boundRenderWs');
    expect(ctxMatch![1]).toContain('boundRenderConnected');
    expect(ctxMatch![1]).toContain('activeAggregateRelayUrl');

    // No JSX prop ws={wsRef.current} or ws: wsRef.current anywhere in app.tsx
    expect(appSrc).not.toMatch(/ws=\{wsRef\.current/);
    expect(appSrc).toMatch(/dispatchGlobalVoiceTextToActiveSession\(\{[\s\S]*?ws:\s*getCurrentBoundWs\(liveTarget\.serverId,\s*liveTarget\)[\s\S]*?externalRelayOrigin:\s*liveTarget\.externalRelayOrigin/);
    expect(appSrc.match(/\bws:\s*wsRef\.current\b/g) ?? []).toHaveLength(0);

    // No unconditional render-time overwrite of sessionsServerIdRef
    expect(appSrc).not.toMatch(/\n  sessionsServerIdRef\.current = selectedServerId;\n/);

    // Live timeline.event ingest must scope by targetServerId + externalRelayOrigin
    expect(appSrc).toMatch(/ingestTimelineEventForCache\(event,\s*targetServerId,\s*\{[\s\S]*?externalRelayOrigin:\s*activeRelayOriginForSocket/);
  });
});
