/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../../src/types.js';
import type { TimelineEvent, WsClient } from '../../src/ws-client.js';

const cancelSessionViaHttpMock = vi.fn(async () => undefined);
const sendSessionViaHttpMock = vi.fn(async () => undefined);
const previewAttachmentMock = vi.fn(async () => undefined);
const downloadAttachmentToCenterMock = vi.fn(async () => undefined);
const apiFetchMock = vi.fn(async () => ({ jobs: [] }));
const relayApiFetchMock = vi.fn(async () => ({ jobs: [] }));
const reorderSubSessionsMock = vi.fn(async () => undefined);
const listCloudDocsApiMock = vi.fn(async () => ({ folders: [], docs: [] }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    cancelSessionViaHttp: (...args: unknown[]) => cancelSessionViaHttpMock(...(args as [])),
    sendSessionViaHttp: (...args: unknown[]) => sendSessionViaHttpMock(...(args as [])),
    previewAttachment: (...args: unknown[]) => previewAttachmentMock(...(args as [])),
    downloadAttachmentToCenter: (...args: unknown[]) => downloadAttachmentToCenterMock(...(args as [])),
    apiFetch: (...args: unknown[]) => apiFetchMock(...(args as [])),
    reorderSubSessions: (...args: unknown[]) => reorderSubSessionsMock(...(args as [])),
    listCloudDocsApi: (...args: unknown[]) => listCloudDocsApiMock(...(args as [])),
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
    getUserPref: vi.fn(async () => null),
    saveUserPref: vi.fn(async () => undefined),
  };
});

vi.mock('../../src/multi-relay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/multi-relay.js')>();
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...(args as [])),
  };
});

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: (props: any) => (
    <div data-testid="mock-file-browser" data-server-id={props.serverId ?? ''} data-session-name={props.sessionName ?? ''} />
  ),
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: (props: any) => (
    <div data-testid="mock-file-browser" data-server-id={props.serverId ?? ''} data-session-name={props.sessionName ?? ''} />
  ),
}));

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: () => <div data-testid="mock-terminal-view" />,
}));

import { SubSessionCard } from '../../src/components/SubSessionCard.js';
import { ChatView } from '../../src/components/ChatView.js';
import { SessionControls } from '../../src/components/SessionControls.js';
import { CronManager } from '../../src/pages/CronManager.js';
import { SubSessionBar } from '../../src/components/SubSessionBar.js';
import { dispatchOpenQuickCollabManager } from '../../src/hooks/useQuickCollabAgents.js';
import { buildQuickCollabAllComposerReference } from '@shared/quick-collab-agents.js';
import { useState } from 'preact/hooks';
import { __resetTimelineCacheForTests } from '../../src/hooks/useTimeline.js';
import { DAEMON_STATS_MSG } from '@shared/daemon-stats.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

function makeWs(serverId: string, externalRelayOrigin: string | null = null, explicitAccountUserId?: string | null) {
  const listeners = new Set<(msg: any) => void>();
  return {
    connected: true,
    targetsServer: vi.fn((sid: string) => sid === serverId),
    getServerId: vi.fn(() => serverId),
    getExternalRelayOrigin: vi.fn(() => externalRelayOrigin),
    getExplicitAccountUserId: vi.fn(() => explicitAccountUserId),
    sendSessionCommandUrgent: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionMessage: vi.fn(() => true),
    send: vi.fn(),
    subscribeTimelineSession: vi.fn(),
    unsubscribeTimelineSession: vi.fn(),
    sendTimelineHistoryRequest: vi.fn(() => 'req-hist'),
    sendTimelinePageRequest: vi.fn(() => 'req-page'),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
    onMessage: vi.fn((fn: (msg: any) => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    }),
    onSessionMessage: vi.fn(() => () => {}),
    emit(msg: any) {
      for (const fn of listeners) fn(msg);
    },
  };
}

function makeSub(id = 'sub-1', sessionName = 'deck_sub_w1'): SubSession {
  return {
    id,
    sessionName,
    type: 'codex-sdk',
    runtimeType: 'transport',
    state: 'running',
    label: 'Worker 1',
    parentSession: 'deck_cd_brain',
    cwd: '/work/cd',
    createdAt: 1,
  } as SubSession;
}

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
    data: { history: [], commands: [], phrases: [] },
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
  } as any;
}

describe('Batch 6 — SubSessionCard / ChatView / SessionControls / CronManager / SubSessionBar isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    __resetTimelineCacheForTests();
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = undefined;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    __resetTimelineCacheForTests();
  });

  it('P0-08: SubSessionCard Stop HTTP fallback passes externalRelayOrigin and omits accountUserId', async () => {
    const extWs = makeWs('srv-1', 'https://relay-b.example/', 'acct-ext-99');
    extWs.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('ws_closed');
    });

    const { container } = render(
      <SubSessionCard
        sub={makeSub()}
        ws={extWs as unknown as WsClient}
        connected={true}
        isOpen={true}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-1"
        externalRelayOrigin="https://relay-b.example/"
      />,
    );

    const stopBtn = container.querySelector('button[aria-label="session.stop"]') as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    fireEvent.click(stopBtn);

    await waitFor(() => expect(cancelSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_sub_w1' }),
      { externalRelayOrigin: 'https://relay-b.example' },
    );
  });

  it('P0-08 (P2-21): SubSessionCard blocks sendSessionCommandUrgent when ws targets a different server', async () => {
    const wrongWs = makeWs('srv-other', null, 'acct-other');

    const { container } = render(
      <SubSessionCard
        sub={makeSub()}
        ws={wrongWs as unknown as WsClient}
        connected={true}
        isOpen={true}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-target"
        externalRelayOrigin="https://relay-target.example"
      />,
    );

    const stopBtn = container.querySelector('button[aria-label="session.stop"]') as HTMLButtonElement;
    fireEvent.click(stopBtn);

    expect(wrongWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-target',
      expect.objectContaining({ sessionName: 'deck_sub_w1' }),
      { externalRelayOrigin: 'https://relay-target.example' },
    );
  });

  it('P0-09: ChatView keeps explicit externalRelayOrigin when ws=null (disconnected) for attachment preview and hides End Discussion', async () => {
    const events: TimelineEvent[] = [
      {
        eventId: 'ev-att-1',
        sessionId: 'deck_cd_brain',
        type: 'user.message',
        ts: 1000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        payload: {
          text: 'See file',
          attachments: [
            {
              id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              originalName: 'report.txt',
              mime: 'text/plain',
              size: 42,
              daemonPath: '/tmp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/report.txt',
            },
          ],
        },
      },
      {
        eventId: 'ev-qc-1',
        sessionId: 'deck_cd_brain',
        type: 'assistant.text',
        ts: 2000,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        payload: {
          text: 'Collab reply',
          quickCollabThreadId: 'thread-ext-1',
          quickCollabWokeTargets: ['helper'],
        },
      },
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        ws={null}
        sessionId="deck_cd_brain"
        serverId="srv-1"
        externalRelayOrigin="https://relay-b.example/"
      />,
    );

    const previewBtn = container.querySelector('.chat-attachment-dl') as HTMLButtonElement;
    expect(previewBtn).toBeTruthy();
    fireEvent.click(previewBtn);

    await waitFor(() => expect(previewAttachmentMock).toHaveBeenCalledTimes(1));
    expect(previewAttachmentMock).toHaveBeenCalledWith(
      'srv-1',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'deck_cd_brain',
      { externalRelayOrigin: 'https://relay-b.example' },
    );

    // QuickCollab end-discussion button must remain hidden on external relay even when ws is disconnected
    expect(container.querySelector('[data-testid="quick-collab-end-discussion-btn"]')).toBeNull();
  });

  it('P2-09: ChatView isolates chatFilePanelOpen per (serverId, sessionId)', () => {
    localStorage.setItem('chatFilePanelOpen:srv-a:deck_cd_brain', '1');
    localStorage.setItem('chatFilePanelOpen:srv-b:deck_cd_brain', '0');

    const wsA = makeWs('srv-a');
    const wsB = makeWs('srv-b');
    const view = render(
      <ChatView
        events={[]}
        loading={false}
        ws={wsA as unknown as WsClient}
        serverId="srv-a"
        sessionId="deck_cd_brain"
        workdir="/repo"
      />,
    );
    expect(view.container.querySelector('[data-testid="mock-file-browser"]')?.getAttribute('data-server-id')).toBe('srv-a');

    view.rerender(
      <ChatView
        events={[]}
        loading={false}
        ws={wsB as unknown as WsClient}
        serverId="srv-b"
        sessionId="deck_cd_brain"
        workdir="/repo"
      />,
    );
    expect(view.container.querySelector('[data-testid="mock-file-browser"]')).toBeNull();
  });

  it('P1-23: SessionControls only opens quick-collab modal when keyboardActive !== false and event target matches', async () => {
    const wsA = makeWs('srv-a', null, 'acct-a');
    const wsB = makeWs('srv-b', null, 'acct-b');
    const session = makeSession('deck_cd_brain');

    const { container } = render(
      <div>
        <div data-testid="pane-a">
          <SessionControls
            ws={wsA as unknown as WsClient}
            activeSession={session}
            quickData={makeQuickData()}
            sessions={[session]}
            subSessions={[]}
            serverId="srv-a"
            keyboardActive={false}
          />
        </div>
        <div data-testid="pane-b">
          <SessionControls
            ws={wsB as unknown as WsClient}
            activeSession={session}
            quickData={makeQuickData()}
            sessions={[session]}
            subSessions={[]}
            serverId="srv-b"
            keyboardActive={true}
          />
        </div>
      </div>,
    );

    // Dispatch targeting hidden pane-a (keyboardActive=false) must NOT open any modal
    act(() => {
      dispatchOpenQuickCollabManager({ serverId: 'srv-a', sessionName: 'deck_cd_brain' });
    });
    expect(document.querySelectorAll('[data-testid="quick-collab-modal"]')).toHaveLength(0);

    // Dispatch targeting active pane-b opens exactly one modal
    act(() => {
      dispatchOpenQuickCollabManager({ serverId: 'srv-b', sessionName: 'deck_cd_brain' });
    });

    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid="quick-collab-modal"]')).toHaveLength(1);
    });
  });

  it('P1-24: SessionControls ignores supervision:task-pairs scopeReset from another serverId', async () => {
    const ws = makeWs('srv-b', null, 'acct-b');
    const session = makeSession('deck_cd_brain');
    render(
      <SessionControls
        ws={ws as unknown as WsClient}
        activeSession={session}
        quickData={makeQuickData()}
        sessions={[session]}
        subSessions={[]}
        serverId="srv-b"
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: {
          serverId: 'srv-b',
          authoritative: true,
          tasks: [{ taskId: 'tsk_b1', title: 'Server B task', status: 'working', pair: { status: 'working' } }],
          assignments: [],
        },
      }));
    });

    // Cross-server scopeReset from srv-a must NOT clear srv-b's references
    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: { serverId: 'srv-a', scopeReset: true },
      }));
    });

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '%';
    fireEvent.input(input);
    await waitFor(() => {
      expect(document.body.textContent).toContain('Server B task');
    });
  });

  it('P1-21: CronManager routes externalRelayOrigin via relayApiFetch without accountUserId and drops stale loadJobs responses', async () => {
    let resolveFirst: ((v: { jobs: unknown[] }) => void) | null = null;
    relayApiFetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFirst = resolve;
    }));
    apiFetchMock.mockResolvedValueOnce({
      jobs: [{
        id: 'job-primary',
        server_id: 'srv-2',
        name: 'Primary Job',
        cron_expr: '0 * * * *',
        project_name: 'proj',
        target_role: 'brain',
        action: JSON.stringify({ type: 'command', command: 'echo ok' }),
        status: 'active',
        last_run_at: null,
        next_run_at: null,
        expires_at: null,
        created_at: 1,
      }],
    });

    const view = render(
      <CronManager
        serverId="srv-1"
        externalRelayOrigin="https://relay-b.example/"
        accountUserId="should-not-leak"
        projectName="proj"
        sessions={[]}
        onBack={vi.fn()}
      />,
    );

    expect(relayApiFetchMock).toHaveBeenCalledWith(
      'https://relay-b.example',
      expect.stringContaining('/api/cron?serverId=srv-1'),
      undefined,
    );

    // Switch to primary relay companion account
    view.rerender(
      <CronManager
        serverId="srv-2"
        externalRelayOrigin={null}
        accountUserId="comp-42"
        projectName="proj"
        sessions={[]}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => expect(view.container.textContent).toContain('Primary Job'));
    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/cron?serverId=srv-2'),
      expect.objectContaining({ accountUserId: 'comp-42' }),
    );

    // Late stale response from srv-1 must NOT overwrite srv-2 jobs
    await act(async () => {
      resolveFirst?.({
        jobs: [{
          id: 'job-stale',
          server_id: 'srv-1',
          name: 'STALE RELAY JOB',
          cron_expr: '0 * * * *',
          project_name: 'proj',
          target_role: 'brain',
          action: JSON.stringify({ type: 'command', command: 'echo stale' }),
          status: 'active',
          last_run_at: null,
          next_run_at: null,
          expires_at: null,
          created_at: 1,
        }],
      });
    });

    expect(view.container.textContent).toContain('Primary Job');
    expect(view.container.textContent).not.toContain('STALE RELAY JOB');
  });

  it('P1-21: SubSessionBar ignores DAEMON_STATS_MSG from mismatched ws', () => {
    const wrongWs = makeWs('srv-wrong');
    const { container } = render(
      <SubSessionBar
        subSessions={[]}
        openIds={new Set()}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        ws={wrongWs as unknown as WsClient}
        connected={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-right"
      />,
    );

    act(() => {
      wrongWs.emit({ type: DAEMON_STATS_MSG, cpu: 99, memUsed: 1024, memTotal: 2048 });
    });

    expect(container.textContent).not.toContain('99%');
  });

  it('REWORK P0-1: SubSessionCard rerenders on externalRelayOrigin-only change (same sub, serverId, ws=null)', async () => {
    const sub = makeSub();
    const onOpen = vi.fn();
    const onDiff = vi.fn();
    const onHistory = vi.fn();

    const view = render(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={true}
        isFocused={true}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        serverId="srv-1"
        externalRelayOrigin={null}
      />,
    );

    // Change ONLY externalRelayOrigin while keeping sub, ws=null, serverId identical
    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={true}
        isFocused={true}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        serverId="srv-1"
        externalRelayOrigin="https://relay-c.example/"
      />,
    );

    const stopBtn = view.container.querySelector('button[aria-label="session.stop"]') as HTMLButtonElement;
    fireEvent.click(stopBtn);

    await waitFor(() => expect(cancelSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_sub_w1' }),
      { externalRelayOrigin: 'https://relay-c.example' },
    );
  });

  it('REWORK P0-2: SubSessionCard direct send with ws=null forwards externalRelayOrigin to HTTP fallback', async () => {
    const { container } = render(
      <SubSessionCard
        sub={makeSub()}
        ws={null}
        connected={false}
        isOpen={true}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-1"
        externalRelayOrigin="https://relay-send.example/"
      />,
    );

    const input = container.querySelector('.subcard-input') as HTMLInputElement;
    expect(input).toBeTruthy();
    input.value = 'hello ext relay';
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ sessionName: 'deck_sub_w1', text: 'hello ext relay' }),
      expect.objectContaining({
        externalRelayOrigin: 'https://relay-send.example',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('REWORK P0-3: CronManager remounts cleanly on scope change so delayed PATCH/history from A cannot overwrite B', async () => {
    let resolvePatchA: (() => void) | null = null;
    const jobA = {
      id: 'job-same',
      server_id: 'srv-a',
      name: 'Server A Job',
      cron_expr: '0 * * * *',
      project_name: 'proj',
      target_role: 'brain',
      action: JSON.stringify({ type: 'command', command: 'echo a' }),
      status: 'active',
      last_run_at: null,
      next_run_at: null,
      expires_at: null,
      created_at: 1,
    };
    const jobB = {
      ...jobA,
      server_id: 'srv-b',
      name: 'Server B Job',
    };

    apiFetchMock.mockImplementation((url: string, opts?: { method?: string }) => {
      if (url.includes('/status') && opts?.method === 'PATCH') {
        return new Promise<void>((resolve) => {
          resolvePatchA = resolve;
        });
      }
      if (url.includes('serverId=srv-a')) return Promise.resolve({ jobs: [jobA] });
      if (url.includes('serverId=srv-b')) return Promise.resolve({ jobs: [jobB] });
      return Promise.resolve({ jobs: [] });
    });

    const view = render(
      <CronManager
        serverId="srv-a"
        projectName="proj"
        sessions={[]}
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => expect(view.container.textContent).toContain('Server A Job'));

    const pauseBtn = view.container.querySelector('.cron-task-actions button') as HTMLButtonElement;
    expect(pauseBtn).toBeTruthy();
    fireEvent.click(pauseBtn);
    await waitFor(() => expect(resolvePatchA).toBeTruthy());

    // Switch to srv-b while srv-a's PATCH is still in flight
    view.rerender(
      <CronManager
        serverId="srv-b"
        projectName="proj"
        sessions={[]}
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => expect(view.container.textContent).toContain('Server B Job'));

    const callsBeforeResolve = apiFetchMock.mock.calls.length;
    await act(async () => {
      resolvePatchA?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Resolving old PATCH from srv-a must NOT trigger a reload or clobber srv-b
    expect(apiFetchMock.mock.calls.length).toBe(callsBeforeResolve);
    expect(view.container.textContent).toContain('Server B Job');
    expect(view.container.textContent).not.toContain('Server A Job');
  });

  it('REWORK P0-4: clicking a real @all capsule inside ChatView opens only the owning SessionControls', async () => {
    const wsA = makeWs('srv-a', null, 'acct-a');
    const wsB = makeWs('srv-b', null, 'acct-b');
    const session = makeSession('deck_cd_brain');
    const allMarker = buildQuickCollabAllComposerReference('all');
    const events: TimelineEvent[] = [
      {
        eventId: 'ev-all-1',
        sessionId: 'deck_cd_brain',
        type: 'assistant.text',
        ts: 1000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        payload: { text: `Check ${allMarker}` },
      },
    ];

    function Harness({ serverId, ws }: { serverId: string; ws: WsClient }) {
      const [nonce, setNonce] = useState(0);
      return (
        <div data-testid={`owner-${serverId}`}>
          <ChatView
            events={events}
            loading={false}
            ws={ws}
            serverId={serverId}
            sessionId="deck_cd_brain"
            onOpenQuickCollabManager={() => setNonce((n) => n + 1)}
          />
          <SessionControls
            ws={ws}
            activeSession={session}
            quickData={makeQuickData()}
            sessions={[session]}
            subSessions={[]}
            serverId={serverId}
            quickCollabOpenNonce={nonce}
          />
        </div>
      );
    }

    const { container } = render(
      <div>
        <Harness serverId="srv-a" ws={wsA as unknown as WsClient} />
        <Harness serverId="srv-b" ws={wsB as unknown as WsClient} />
      </div>,
    );

    const chipA = container.querySelector('[data-testid="owner-srv-a"] [data-testid="chat-quick-collab-all-chip"]') as HTMLButtonElement;
    expect(chipA).toBeTruthy();
    fireEvent.click(chipA);

    await waitFor(() => {
      expect(document.querySelectorAll('[data-testid="quick-collab-modal"]')).toHaveLength(1);
    });
  });
});
