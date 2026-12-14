/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { MachineListItem } from '../../src/api/machines.js';

const linkedMachines: MachineListItem[] = [];
vi.mock('../../src/hooks/useMachines.js', () => ({
  useMachines: () => ({ machines: linkedMachines }),
}));

afterEach(() => { linkedMachines.length = 0; });

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const terminalViewMountSpy = vi.fn();

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: (props: any) => {
    terminalViewMountSpy(props);
    return <div data-testid="terminal-view-stub" data-session={props.sessionName} />;
  },
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => <div data-testid="file-browser-stub" />,
}));

const chatViewPropsSpy = vi.fn();

vi.mock('../../src/components/ChatView.js', () => ({
  ChatView: (props: any) => {
    chatViewPropsSpy(props);
    return null;
  },
}));

const sessionControlsSpy = vi.fn((props: any) => (
  <div
    class="controls-wrapper"
    data-testid="session-controls"
    data-model={props.activeSession?.modelDisplay ?? ''}
    data-effort={props.activeSession?.effort ?? ''}
    data-quota={props.activeSession?.quotaLabel ?? ''}
    data-state={props.activeSession?.state ?? ''}
    data-queued={(props.activeSession?.transportPendingMessages ?? []).join('|')}
  >
    <div ref={props.inputRef} data-testid="session-composer" role="textbox" />
  </div>
));
const usageFooterSpy = vi.fn((props: any) => (
  <div
    data-testid="usage-footer"
    data-quota={props.quotaLabel ?? ''}
    data-state={props.sessionState ?? ''}
    data-model={props.modelOverride ?? ''}
    data-pending-user-send={String(!!props.pendingUserSend)}
  />
));
let timelineEventsMock: any[] = [];
let activeToolCallMock = false;
let activeThinkingTsMock: number | null = null;

vi.mock('../../src/components/SessionControls.js', () => ({
  SessionControls: (props: any) => sessionControlsSpy(props),
}));

vi.mock('../../src/components/UsageFooter.js', () => ({
  UsageFooter: (props: any) => usageFooterSpy(props),
}));

vi.mock('../../src/thinking-utils.js', () => ({
  getActiveThinkingTs: () => activeThinkingTsMock,
  getActiveStatusText: () => null,
  hasActiveToolCall: () => activeToolCallMock,
  getTailSessionStateInfo: (events: Array<{ type: string; ts?: number; payload?: Record<string, unknown> }>) => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'session.state') {
        return { state: String(events[i].payload?.state ?? ''), ts: events[i].ts ?? null };
      }
    }
    return { state: null, ts: null };
  },
  getTailSessionState: (events: Array<{ type: string; payload?: Record<string, unknown> }>) => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'session.state') return String(events[i].payload?.state ?? '');
    }
    return null;
  },
}));

const addOptimisticUserMessageSpy = vi.fn();
const markOptimisticFailedSpy = vi.fn();
const retryOptimisticMessageSpy = vi.fn();
const loadOlderEventsSpy = vi.fn();
const useTimelineSpy = vi.fn();

vi.mock('../../src/hooks/useTimeline.js', () => ({
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  useTimeline: (...args: any[]) => {
    useTimelineSpy(...args);
    return {
      events: timelineEventsMock,
      refreshing: false,
      // Provide the optimistic helpers so the onSend / retry handlers don't
      // blow up when a test triggers user interaction. Real behavior is
      // covered by the useTimeline unit tests.
      addOptimisticUserMessage: addOptimisticUserMessageSpy,
      markOptimisticFailed: markOptimisticFailedSpy,
      retryOptimisticMessage: retryOptimisticMessageSpy,
      // Older-history pagination — must be forwarded to ChatView so scroll-to-top loads history.
      loadingOlder: false,
      hasOlderHistory: true,
      loadOlderEvents: loadOlderEventsSpy,
    };
  },
}));

vi.mock('../../src/hooks/useSwipeBack.js', () => ({
  useSwipeBack: () => ({ current: null }),
}));

vi.mock('../../src/components/QuickInputPanel.js', () => ({
  useQuickData: () => ({
    data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
    loaded: true,
    recordHistory: vi.fn(),
    addCommand: vi.fn(),
    addPhrase: vi.fn(),
    removeCommand: vi.fn(),
    removePhrase: vi.fn(),
    removeHistory: vi.fn(),
    removeSessionHistory: vi.fn(),
    clearHistory: vi.fn(),
    clearSessionHistory: vi.fn(),
  }),
}));

vi.mock('../../src/git-status-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/git-status-store.js')>();
  return {
    ...actual,
    useSharedGitChanges: () => [],
    useSharedGitChangesCount: () => 0,
  };
});

import { SubSessionWindow } from '../../src/components/SubSessionWindow.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import { REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_INSTALL_MSG } from '@shared/remote-desktop-install.js';

function makeSubSession(overrides: Partial<SubSession> = {}): SubSession {
  return {
    id: 'sub-1',
    serverId: 'srv-1',
    type: 'shell',
    shellBin: '/bin/bash',
    cwd: '/tmp',
    ccSessionId: null,
    geminiSessionId: null,
    parentSession: 'deck_myapp_brain',
    label: 'worker',
    ccPresetId: null,
    sessionName: 'deck_sub_sub-1',
    state: 'running',
    ...overrides,
  };
}

function rectWithBottom(bottom: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: bottom,
    top: 0,
    right: 0,
    bottom,
    left: 0,
    toJSON: () => ({}),
  };
}

function rectAt(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    width: 320,
    height,
    top,
    right: 320,
    bottom: top + height,
    left: 0,
    toJSON: () => ({}),
  };
}

function setElementRect(el: HTMLElement, top: number, height: number): void {
  el.getBoundingClientRect = () => rectAt(top, height);
}



// Unmount after every test, so no window keeps a pending frame or timer past
// the file and fires into a torn-down jsdom.
afterEach(() => cleanup());

describe('SubSessionWindow metadata wiring', () => {
  const ws = {
    onMessage: vi.fn(() => () => undefined),
    subscribeTerminal: vi.fn(),
    unsubscribeTerminal: vi.fn(),
    sendSnapshotRequest: vi.fn(),
    sendResize: vi.fn(),
    // The real client always exposes the daemon capability snapshot;
    // SubSessionWindow's own DaemonRemoteDesktopControl reads it on mount.
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
  } as any;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    timelineEventsMock = [];
    activeToolCallMock = false;
  });

  it('cancels its pending resize frame and chat-scroll timer when the window unmounts', () => {
    const frames: number[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
      frames.push(frames.length + 9_000);
      return frames[frames.length - 1]!;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const clearSpy = vi.spyOn(window, 'clearTimeout');
    try {
      const view = render(
        <SubSessionWindow
          sub={makeSubSession({ type: 'codex-sdk', sessionInstanceId: 'window-instance-raf', runtimeEpoch: 'window-runtime-raf' })}
          ws={ws}
          connected={true}
          active={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={1}
          onFocus={vi.fn()}
        />,
      );
      const scheduled = [...frames];
      clearSpy.mockClear();
      view.unmount();
      // Every frame this window scheduled is cancelled, and the chat-scroll timer is cleared.
      for (const frame of scheduled) expect(cafSpy).toHaveBeenCalledWith(frame);
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('always scopes task pairs to its canonical session and forwards a separate split visit key', () => {
    const baseProps = {
      sub: makeSubSession({ type: 'codex-sdk' }),
      ws,
      connected: true,
      active: true,
      onDiff: vi.fn(),
      onHistory: vi.fn(),
      onMinimize: vi.fn(),
      onClose: vi.fn(),
      onRestart: vi.fn(),
      onRename: vi.fn(),
      zIndex: 1,
      onFocus: vi.fn(),
    };
    const view = render(<SubSessionWindow {...baseProps} />);
    expect(chatViewPropsSpy.mock.calls.at(-1)?.[0]).toMatchObject({ scopeTaskPairs: true, hideTaskPairPanel: false });
    view.rerender(<SubSessionWindow {...baseProps} taskPairPanelVisitKey="split-task" />);
    expect(chatViewPropsSpy.mock.calls.at(-1)?.[0]).toMatchObject({ scopeTaskPairs: true, hideTaskPairPanel: false, sessionId: baseProps.sub.sessionName, taskPairPanelVisitKey: 'split-task' });
    view.rerender(<SubSessionWindow {...baseProps} showTaskPairPanel={false} taskPairPanelVisitKey="split-task" />);
    expect(chatViewPropsSpy.mock.calls.at(-1)?.[0]).toMatchObject({ scopeTaskPairs: false, hideTaskPairPanel: true, sessionId: baseProps.sub.sessionName });
  });

  it('shows the pair task title as the main heading and keeps the session subtitle and role visible', () => {
    const view = render(
      <SubSessionWindow
        sub={makeSubSession({ label: 'Executor window' })}
        ws={ws}
        connected={true}
        active={true}
        pairTaskTitle="Investigate the long-running handoff"
        pairRole="executor"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.subsession-title')?.textContent).toBe('Investigate the long-running handoff');
    expect(view.container.querySelector('.subsession-subtitle')?.textContent).toContain('Executor window');
    expect(view.container.querySelector('.subsession-pair-role')?.textContent).toBe('taskPair.panel_executor');
    view.rerender(
      <SubSessionWindow
        sub={makeSubSession({ label: 'Executor window' })}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.subsession-subtitle')).toBeNull();
    expect(view.container.querySelector('.subsession-pair-role')).toBeNull();
  });

  it('projects canonical peer-audit identity/model metadata into SessionControls', () => {
    render(
      <SubSessionWindow
        sub={makeSubSession({
          type: 'codex-sdk',
          sessionInstanceId: 'window-instance-1',
          runtimeEpoch: 'window-runtime-1',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
        })}
        sharedState={{ effectiveRole: 'participant', status: 'active', activeDispatchId: 'dispatch-window-1' }}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(props.activeSession).toMatchObject({
      name: 'deck_sub_sub-1',
      sessionInstanceId: 'window-instance-1',
      runtimeEpoch: 'window-runtime-1',
      activeModel: 'gpt-5.6',
      providerId: 'openai',
      sharedState: expect.objectContaining({
        effectiveRole: 'participant',
        activeDispatchId: 'dispatch-window-1',
      }),
    });
  });

  it('exposes the accent color as a CSS variable on the window root', () => {
    const { container } = render(
      <SubSessionWindow
        sub={makeSubSession()}
        ws={ws}
        connected={true}
        active={true}
        accentColor="#34d399"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    const root = container.querySelector('.subsession-window') as HTMLElement;
    expect(root.style.getPropertyValue('--subsession-accent-color')).toBe('#34d399');
  });

  it('renders and highlights all eight desktop resize handles, including the bottom corners', () => {
    const { container } = render(
      <SubSessionWindow
        sub={makeSubSession()}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      const handle = container.querySelector(`.resize-${dir}`) as HTMLElement | null;
      expect(handle).not.toBeNull();
      expect(handle?.className).toContain('resize-handle');
      expect(handle?.className).toContain('resize-hover-surface');
    }
    const layer = container.querySelector('.resize-handle-layer') as HTMLElement | null;
    expect(layer).not.toBeNull();
    expect(layer?.parentElement?.lastElementChild).toBe(layer);

    const southEast = container.querySelector('.resize-se') as HTMLElement;
    fireEvent.mouseEnter(southEast);
    expect(southEast.className).toContain('is-pointer-hovered');
    fireEvent.mouseLeave(southEast);
    expect(southEast.className).not.toContain('is-pointer-hovered');
  });

  it('focuses an inactive desktop window before allowing hide/minimize actions', () => {
    const onFocus = vi.fn();
    const onMinimize = vi.fn();
    const view = render(
      <SubSessionWindow
        sub={makeSubSession()}
        ws={ws}
        connected={true}
        active={false}
        desktopLayoutCapable={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={onMinimize}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={onFocus}
      />,
    );

    const root = view.container.querySelector('.subsession-window') as HTMLElement;
    expect(root.className).not.toContain('subsession-window-active');

    fireEvent.mouseDown(view.container.querySelector('button[aria-label="window.hide"]') as HTMLButtonElement);

    expect(onFocus).toHaveBeenCalledOnce();
    expect(onMinimize).not.toHaveBeenCalled();

    view.rerender(
      <SubSessionWindow
        sub={makeSubSession()}
        ws={ws}
        connected={true}
        active={true}
        desktopLayoutCapable={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={onMinimize}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={onFocus}
      />,
    );

    expect((view.container.querySelector('.subsession-window') as HTMLElement).className).toContain('subsession-window-active');
    fireEvent.click(view.container.querySelector('button[aria-label="window.hide"]') as HTMLButtonElement);
    expect(onMinimize).not.toHaveBeenCalled();

    fireEvent.click(view.container.querySelector('button[aria-label="window.hide"]') as HTMLButtonElement);
    expect(onMinimize).toHaveBeenCalledOnce();
  });

  it('passes model, level, and quota metadata through for transport sub-sessions', async () => {
    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      label: 'codex-sub',
      effort: 'high' as any,
      modelDisplay: 'gpt-5.4',
      quotaLabel: '5h 11% 2h03m 4/6 14:40 · 7d 50% 1d04h 4/8 15:48',
      quotaMeta: { primary: { usedPercent: 11, windowDurationMins: 300 } },
      planLabel: 'Pro',
      supervisionMode: 'supervised_audit',
      supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const controls = document.querySelector('[data-testid="session-controls"]') as HTMLElement | null;
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(controls?.dataset.model).toBe('gpt-5.4');
      expect(controls?.dataset.effort).toBe('high');
      expect(controls?.dataset.quota).toContain('5h 11%');
      expect(footer?.dataset.quota).toContain('5h 11%');
      expect(sessionControlsSpy.mock.calls.at(-1)?.[0].activeSession).toMatchObject({
        quotaLabel: expect.stringContaining('5h 11%'),
        quotaMeta: { primary: { usedPercent: 11, windowDurationMins: 300 } },
        supervisionMode: 'supervised_audit',
        supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
      });
      expect(usageFooterSpy.mock.calls.at(-1)?.[0]).toMatchObject({
        quotaLabel: expect.stringContaining('5h 11%'),
        quotaMeta: { primary: { usedPercent: 11, windowDurationMins: 300 } },
        planLabel: 'Pro',
      });
      const chatViewProps = chatViewPropsSpy.mock.calls.at(-1)?.[0];
      expect(chatViewProps).not.toHaveProperty('quotaLabel');
      expect(chatViewProps).not.toHaveProperty('quotaMeta');
      expect(chatViewProps).not.toHaveProperty('supervisionHeartbeat');
    });
  });

  it('passes streaming assistant text through to the sub-session window ChatView', async () => {
    timelineEventsMock = [{
      eventId: 'stream-1',
      sessionId: 'deck_sub_sub-1',
      type: 'assistant.text',
      payload: { text: 'window partial stream', streaming: true },
    }];

    render(
      <SubSessionWindow
        sub={makeSubSession({
          type: 'codex-sdk',
          runtimeType: 'transport' as any,
          state: 'running',
        } as any)}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const props = chatViewPropsSpy.mock.calls.at(-1)?.[0];
      expect(props.events).toEqual(timelineEventsMock);
      expect(props.events[0].payload).toMatchObject({ text: 'window partial stream', streaming: true });
    });
  });

  it('forwards a pending optimistic send for immediate sub-session status feedback', async () => {
    timelineEventsMock = [
      { eventId: 'idle', sessionId: 'deck_sub_sub-1', ts: 1, type: 'session.state', payload: { state: 'idle' } },
      { eventId: 'pending', sessionId: 'deck_sub_sub-1', ts: 2, type: 'user.message', payload: { text: 'just sent', pending: true, commandId: 'cmd-now' } },
    ];

    render(
      <SubSessionWindow
        sub={makeSubSession({
          type: 'codex-sdk',
          runtimeType: 'transport' as any,
          state: 'idle',
        } as any)}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(footer?.dataset.pendingUserSend).toBe('true');
    });
  });

  it('forwards older-history pagination (onLoadOlder / hasOlderHistory / loadingOlder) to the ChatView', async () => {
    // Regression: the sub-session window never forwarded these, so ChatView's
    // scroll-to-top loader no-op'd and older history could not be loaded in a
    // sub-session (it worked in the main SessionPane, which does forward them).
    render(
      <SubSessionWindow
        sub={makeSubSession({
          type: 'codex-sdk',
          runtimeType: 'transport' as any,
          state: 'running',
        } as any)}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const props = chatViewPropsSpy.mock.calls.at(-1)?.[0];
      expect(props.onLoadOlder).toBe(loadOlderEventsSpy);
      expect(props.hasOlderHistory).toBe(true);
      expect(props.loadingOlder).toBe(false);
    });
  });

  it('keeps the usage footer mounted for idle-looking agent sub-sessions without usage', async () => {
    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      state: 'stopped',
      modelDisplay: undefined,
      quotaLabel: undefined,
      planLabel: undefined,
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(footer?.dataset.state).toBe('stopped');
    });
  });

  it('passes detected timeline model to the usage footer when session metadata has no modelDisplay', async () => {
    timelineEventsMock = [
      { type: 'usage.update', payload: { model: 'gpt-5.5' } },
    ];
    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
      modelDisplay: undefined,
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(footer?.dataset.model).toBe('gpt-5.5');
    });
  });

  it('passes active/requested transport model to the usage footer before timeline fallback', async () => {
    timelineEventsMock = [
      { type: 'usage.update', payload: { inputTokens: 1, cacheTokens: 0, contextWindow: 258_400 } },
    ];
    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
      activeModel: 'gpt-5.5',
      requestedModel: 'gpt-5.4',
      modelDisplay: undefined,
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(footer?.dataset.model).toBe('gpt-5.5');
    });
  });

  it('passes queued transport messages through to shared session controls for sub-sessions', async () => {
    const sub = makeSubSession({
      type: 'claude-code-sdk',
      runtimeType: 'transport' as any,
      transportPendingMessages: ['queued one', 'queued two'],
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const controls = document.querySelector('[data-testid="session-controls"]') as HTMLElement | null;
      expect(controls?.dataset.queued).toBe('queued one|queued two');
    });
  });

  it('renders session controls directly without a drag wrapper that can swallow interactions', async () => {
    const sub = makeSubSession({
      type: 'claude-code-sdk',
      runtimeType: 'transport' as any,
    } as any);

    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const controls = container.querySelector('[data-testid="session-controls"]') as HTMLElement | null;
      expect(controls).toBeTruthy();
      expect(controls?.parentElement?.style.cursor).not.toBe('grab');
    });
  });

  it('skips terminal subscription for copilot-sdk sub-sessions when runtimeType is omitted', async () => {
    const sub = makeSubSession({
      type: 'copilot-sdk',
      runtimeType: undefined,
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(sessionControlsSpy).toHaveBeenCalled();
    });
    expect(ws.subscribeTerminal).not.toHaveBeenCalled();
  });

  it('uses authoritative outer idle when stale timeline running has no active work', async () => {
    timelineEventsMock = [
      { type: 'session.state', payload: { state: 'running' } },
      { type: 'assistant.text', payload: { text: 'done', streaming: false } },
      { type: 'usage.update', payload: { inputTokens: 1, outputTokens: 1 } },
    ];

    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = document.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      expect(footer?.dataset.state).toBe('idle');
    });
  });

  it('clears the sub-session controls sweep when authoritative timeline idle beats stale running metadata', async () => {
    timelineEventsMock = [
      { type: 'session.state', ts: 10, payload: { state: 'running' } },
      { type: 'assistant.text', ts: 20, payload: { text: 'done', streaming: false } },
      {
        type: 'session.state',
        ts: 21,
        payload: {
          state: 'idle',
          authoritative: true,
          blockingWorkCount: 0,
          activeWorkCount: 0,
          activeToolCount: 0,
          busyReasons: [],
        },
      },
    ];

    const sub = makeSubSession({
      type: 'opencode-sdk',
      runtimeType: 'transport' as any,
      state: 'running',
    } as any);

    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const footer = container.querySelector('[data-testid="usage-footer"]') as HTMLElement | null;
      const controls = container.querySelector('[data-testid="session-controls"]') as HTMLElement | null;
      expect(footer?.dataset.state).toBe('idle');
      expect(controls?.dataset.state).toBe('idle');
    });
  });

  it('keeps footer visible while a tool call is active even without usage or running state', async () => {
    activeToolCallMock = true;

    const sub = makeSubSession({
      type: 'codex-sdk',
      runtimeType: 'transport' as any,
      state: null,
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-testid="usage-footer"]')).toBeTruthy();
    });
  });
});

describe('SubSessionWindow terminal subscription raw mode', () => {
  const releaseHold = vi.fn();
  const ws = {
    onMessage: vi.fn(() => () => undefined),
    subscribeTerminal: vi.fn(),
    unsubscribeTerminal: vi.fn(),
    holdTerminalRaw: vi.fn(() => releaseHold),
    sendSnapshotRequest: vi.fn(),
    sendResize: vi.fn(),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
  } as any;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    document.documentElement.classList.remove('kb-open', 'input-focused');
    document.querySelectorAll('.tab-bar').forEach((node) => node.remove());
  });

  it('on mobile only reserves the bottom sub-session button bar below the sub-session window', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const viewportHeight = window.innerHeight;
    const controls = document.createElement('div');
    controls.className = 'controls-wrapper';
    Object.defineProperty(controls, 'offsetHeight', { configurable: true, value: 132 });
    const subCardBar = document.createElement('div');
    subCardBar.className = 'subcard-bar';
    Object.defineProperty(subCardBar, 'offsetHeight', { configurable: true, value: 88 });
    setElementRect(subCardBar, viewportHeight - 88, 88);
    setElementRect(controls, viewportHeight - 132, 132);
    document.body.appendChild(controls);
    document.body.appendChild(subCardBar);

    const sub = makeSubSession();
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    const initialPanel = container.querySelector('.subsession-window') as HTMLElement | null;
    expect(initialPanel?.style.bottom).toBe('90px');
    expect(initialPanel?.style.height).toContain('90px');

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel).toBeTruthy();
      expect(panel?.style.bottom).toBe('90px');
      expect(panel?.style.height).toContain('90px');
      expect(panel?.style.zIndex).toBe('6000');
    });

    unmount();
    controls.remove();
    subCardBar.remove();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });

  it('on mobile keeps the main session tabs above the sub-session window', () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const viewportHeight = window.innerHeight;
    const tabBottom = 94;

    const tabBar = document.createElement('div');
    tabBar.className = 'tab-bar';
    const tabButton = document.createElement('button');
    tabButton.setAttribute('role', 'tab');
    tabButton.getBoundingClientRect = () => rectWithBottom(tabBottom);
    tabBar.appendChild(tabButton);
    document.body.appendChild(tabBar);

    const subCardBar = document.createElement('div');
    subCardBar.className = 'subcard-bar';
    Object.defineProperty(subCardBar, 'offsetHeight', { configurable: true, value: 88 });
    setElementRect(subCardBar, viewportHeight - 88, 88);
    document.body.appendChild(subCardBar);

    const sub = makeSubSession();
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    try {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.top).toBe('96px');
      expect(panel?.style.bottom).toBe('90px');
      expect(panel?.style.left).toBe('4px');
      expect(panel?.style.right).toBe('4px');
      expect(panel?.style.width).toBe('calc(var(--imcodes-ui-vw, 100%) - 8px)');
      expect(panel?.style.maxWidth).toBe('calc(var(--imcodes-ui-vw, 100%) - 8px)');
      expect(panel?.style.height).toBe(`calc(${viewportHeight - 96 - 90}px)`);
    } finally {
      unmount();
      subCardBar.remove();
      tabBar.remove();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  });

  it('on mobile ignores both main and sub-window composer controls when reserving bottom space', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const viewportHeight = window.innerHeight;

    const mainControls = document.createElement('div');
    mainControls.className = 'controls-wrapper';
    Object.defineProperty(mainControls, 'offsetHeight', { configurable: true, value: 148 });
    const subCardBar = document.createElement('div');
    subCardBar.className = 'subcard-bar';
    Object.defineProperty(subCardBar, 'offsetHeight', { configurable: true, value: 72 });
    setElementRect(subCardBar, viewportHeight - 72, 72);
    setElementRect(mainControls, viewportHeight - 148, 148);
    document.body.appendChild(mainControls);
    document.body.appendChild(subCardBar);

    const sub = makeSubSession();
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const internalControls = container.querySelector('.subsession-window .controls-wrapper') as HTMLElement | null;
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(internalControls).toBeTruthy();
      expect(panel?.style.bottom).toBe('74px');
      expect(panel?.style.height).toContain('74px');
    });

    unmount();
    mainControls.remove();
    subCardBar.remove();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });

  it('on mobile does not reserve main controls height when no external sub-session bar exists', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const viewportHeight = window.innerHeight;
    const controls = document.createElement('div');
    controls.className = 'controls-wrapper';
    Object.defineProperty(controls, 'offsetHeight', { configurable: true, value: 132 });
    setElementRect(controls, viewportHeight - 132, 132);
    document.body.appendChild(controls);

    const sub = makeSubSession();
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.bottom).toBe('2px');
      expect(panel?.style.height).toContain('2px');
    });

    unmount();
    controls.remove();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });

  it('on mobile releases the sub-session bar reserve when the keyboard hides that bar', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const viewportHeight = window.innerHeight;
    let subCardBarTop = viewportHeight - 88;
    let subCardBarHeight = 88;
    const subCardBar = document.createElement('div');
    subCardBar.className = 'subcard-bar';
    Object.defineProperty(subCardBar, 'offsetHeight', { configurable: true, get: () => subCardBarHeight });
    subCardBar.getBoundingClientRect = () => rectAt(subCardBarTop, subCardBarHeight);
    document.body.appendChild(subCardBar);

    const sub = makeSubSession();
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.bottom).toBe('90px');
    });

    subCardBarTop = 0;
    subCardBarHeight = 0;
    document.documentElement.classList.add('input-focused');
    window.dispatchEvent(new Event('resize'));

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.bottom).toBe('2px');
      expect(panel?.style.height).toContain('2px');
    });

    unmount();
    subCardBar.remove();
    document.documentElement.classList.remove('input-focused');
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });
  it('clamps a persisted off-screen window back into the visible viewport', async () => {
    localStorage.setItem('rcc_subsession_sub-1', JSON.stringify({
      geom: { x: 5000, y: 5000, w: 620, h: 480 },
      viewMode: 'chat',
    }));

    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel).toBeTruthy();
      expect(panel?.style.left).toBe(`${window.innerWidth - 620}px`);
      expect(panel?.style.top).toBe(`${window.innerHeight - 100 - 480}px`);
    });
  });

  it('clamps upward drag to the session tab button bottom', async () => {
    const tabBar = document.createElement('div');
    tabBar.className = 'tab-bar';
    const tabButton = document.createElement('button');
    tabButton.setAttribute('role', 'tab');
    tabButton.getBoundingClientRect = () => rectWithBottom(44);
    tabBar.appendChild(tabButton);
    document.body.appendChild(tabBar);
    localStorage.setItem('rcc_subsession_sub-1', JSON.stringify({
      geom: { x: 100, y: 120, w: 620, h: 480 },
      viewMode: 'chat',
    }));

    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    const header = container.querySelector('.subsession-header') as HTMLElement | null;
    expect(header).toBeTruthy();
    fireEvent.mouseDown(header!, { clientX: 160, clientY: 130 });
    fireEvent.mouseMove(document, { clientX: 160, clientY: -200 });
    fireEvent.mouseUp(document);

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.top).toBe('44px');
    });

    tabBar.remove();
  });

  it('opens a new sub-session window at default 1120x860 centered on a 1920x1080 desktop', async () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    window.innerWidth = 1920;
    window.innerHeight = 1080;
    try {
      localStorage.removeItem('rcc_subsession_sub-1');

      const sub = makeSubSession();
      const { container } = render(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={6000}
          onFocus={vi.fn()}
        />,
      );

      await waitFor(() => {
        const panel = container.querySelector('.subsession-window') as HTMLElement | null;
        expect(panel).toBeTruthy();
        expect(panel?.style.width).toBe('1120px');
        expect(panel?.style.height).toBe('860px');
        expect(panel?.style.left).toBe('400px');
        expect(panel?.style.top).toBe('60px');
        expect(panel?.style.zIndex).toBe('6000');
        const defaultArea = 1120 * 860;
        const legacyArea = 620 * 620;
        expect(defaultArea).toBeGreaterThanOrEqual(2 * legacyArea);
      });
    } finally {
      window.innerWidth = origW;
      window.innerHeight = origH;
    }
  });

  it('clamps the default desktop window cleanly inside smaller viewports (1440x900, 1280x800, 1024x768)', async () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    const viewports = [
      { w: 1440, h: 900, expectedW: '1120px', expectedH: '800px', expectedLeft: '160px', expectedTop: '0px' },
      { w: 1280, h: 800, expectedW: '1120px', expectedH: '700px', expectedLeft: '80px', expectedTop: '0px' },
      { w: 1024, h: 768, expectedW: '1024px', expectedH: '668px', expectedLeft: '0px', expectedTop: '0px' },
    ];

    try {
      for (const vp of viewports) {
        window.innerWidth = vp.w;
        window.innerHeight = vp.h;
        localStorage.removeItem('rcc_subsession_sub-1');

        const sub = makeSubSession();
        const { container, unmount } = render(
          <SubSessionWindow
            sub={sub}
            ws={ws}
            connected={true}
            active={true}
            onDiff={vi.fn()}
            onHistory={vi.fn()}
            onMinimize={vi.fn()}
            onClose={vi.fn()}
            onRestart={vi.fn()}
            onRename={vi.fn()}
            zIndex={6000}
            onFocus={vi.fn()}
          />,
        );

        await waitFor(() => {
          const panel = container.querySelector('.subsession-window') as HTMLElement | null;
          expect(panel).toBeTruthy();
          expect(panel?.style.width).toBe(vp.expectedW);
          expect(panel?.style.height).toBe(vp.expectedH);
          expect(panel?.style.left).toBe(vp.expectedLeft);
          expect(panel?.style.top).toBe(vp.expectedTop);
          const left = parseFloat(panel!.style.left);
          const top = parseFloat(panel!.style.top);
          const width = parseFloat(panel!.style.width);
          const height = parseFloat(panel!.style.height);
          expect(left).toBeGreaterThanOrEqual(0);
          expect(left + width).toBeLessThanOrEqual(vp.w);
          expect(top).toBeGreaterThanOrEqual(0);
          expect(top + height).toBeLessThanOrEqual(vp.h - 100);
        });

        unmount();
      }
    } finally {
      window.innerWidth = origW;
      window.innerHeight = origH;
    }
  });

  it('centers default desktop window below the session tab bar on a 1920x1080 desktop', async () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    window.innerWidth = 1920;
    window.innerHeight = 1080;
    const tabBar = document.createElement('div');
    tabBar.className = 'tab-bar';
    const tabButton = document.createElement('button');
    tabButton.setAttribute('role', 'tab');
    tabButton.getBoundingClientRect = () => rectWithBottom(44);
    tabBar.appendChild(tabButton);
    document.body.appendChild(tabBar);

    try {
      localStorage.removeItem('rcc_subsession_sub-1');

      const sub = makeSubSession();
      const { container } = render(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={6000}
          onFocus={vi.fn()}
        />,
      );

      await waitFor(() => {
        const panel = container.querySelector('.subsession-window') as HTMLElement | null;
        expect(panel).toBeTruthy();
        expect(panel?.style.width).toBe('1120px');
        expect(panel?.style.height).toBe('860px');
        expect(panel?.style.left).toBe('400px');
        // bounds.y = 44, bounds.h = 1080 - 44 - 100 = 936
        // y = 44 + Math.round((936 - 860) / 2) = 44 + 38 = 82
        expect(panel?.style.top).toBe('82px');
        const top = parseFloat(panel!.style.top);
        const height = parseFloat(panel!.style.height);
        expect(top).toBeGreaterThanOrEqual(44);
        expect(top + height).toBeLessThanOrEqual(1080 - 100);
      });
    } finally {
      tabBar.remove();
      window.innerWidth = origW;
      window.innerHeight = origH;
    }
  });

  it('clamps persisted desktop geometry to a minimum 600x400 window', async () => {
    localStorage.setItem('rcc_subsession_sub-1', JSON.stringify({
      geom: { x: 120, y: 80, w: 120, h: 60 },
      viewMode: 'chat',
    }));

    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel).toBeTruthy();
      expect(panel?.style.width).toBe('600px');
      expect(panel?.style.height).toBe('400px');
    });
  });

  it('holds the shell window raw stream for its whole lifetime, regardless of focus', async () => {
    // Regression: an open shell window that lost focus used to unsubscribe and
    // freeze. It must now keep the raw PTY stream HELD the whole time it is open
    // (users pin one to the side to observe), via the ref-counted holdTerminalRaw.
    const sub = makeSubSession();

    const view = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    // Held immediately even though inactive; shell no longer uses the focus-gated
    // base subscribe, and the hold is not released while mounted.
    await waitFor(() => {
      expect(ws.holdTerminalRaw).toHaveBeenCalledWith(sub.sessionName);
    });
    expect(ws.holdTerminalRaw).toHaveBeenCalledTimes(1);
    expect(ws.subscribeTerminal).not.toHaveBeenCalled();
    expect(releaseHold).not.toHaveBeenCalled();

    // Toggling focus must NOT re-hold or release — the hold is focus-independent.
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(ws.holdTerminalRaw).toHaveBeenCalledTimes(1);
    expect(releaseHold).not.toHaveBeenCalled();

    // Closing the window releases the hold (server stops streaming when the last
    // holder unmounts).
    view.unmount();
    await waitFor(() => {
      expect(releaseHold).toHaveBeenCalledTimes(1);
    });
  });

  it('retains hidden chat state while pausing timeline and terminal subscriptions', async () => {
    const sub = makeSubSession();

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        visible={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    expect(useTimelineSpy).toHaveBeenLastCalledWith(
      sub.sessionName,
      ws,
      undefined,
      {
        isActiveSession: false,
        isVisible: false,
        subscriptionMode: 'summary',
        bootstrapWhenVisible: false,
        incognito: undefined,
        authoritativeSessionState: 'running',
      },
    );
    expect(ws.holdTerminalRaw).not.toHaveBeenCalled();
    expect(ws.subscribeTerminal).not.toHaveBeenCalled();
  });

  it('keeps non-shell windows passively subscribed when inactive', async () => {
    const sub = makeSubSession({ type: 'codex', shellBin: null });

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(ws.subscribeTerminal).toHaveBeenCalledWith(sub.sessionName, false);
    });
    expect(useTimelineSpy).toHaveBeenLastCalledWith(
      sub.sessionName,
      ws,
      undefined,
      {
        isActiveSession: false,
        isVisible: true,
        subscriptionMode: 'full',
        bootstrapWhenVisible: true,
        incognito: undefined,
        authoritativeSessionState: 'running',
      },
    );
  });

  it('does not replay an existing idle flash token when the window remounts', async () => {
    const sub = makeSubSession();
    const first = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={4}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(first.container.querySelector('.idle-flash-layer--frame')).toBeNull();
    first.unmount();

    const second = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={4}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    expect(second.container.querySelector('.idle-flash-layer--frame')).toBeNull();

    second.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={5}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    expect(second.container.querySelector('.idle-flash-layer--frame')).not.toBeNull();
  });

  it('does not replay the idle flash when the window is re-activated with the same token', async () => {
    const sub = makeSubSession();
    const view = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={4}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={5}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    expect(view.container.querySelector('.idle-flash-layer--frame')).not.toBeNull();

    vi.advanceTimersByTime(2800);

    await waitFor(() => {
      expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();
    });

    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        idleFlashToken={5}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        idleFlashToken={5}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();
  });

  it('clears in-flight idle flash when hidden mid-flash and ignores tokens arrived while hidden', () => {
    const sub = makeSubSession();
    const view = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        idleFlashToken={1}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    // Trigger flash while visible, then hide BEFORE 2700ms expires.
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        idleFlashToken={2}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).not.toBeNull();

    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        visible={false}
        idleFlashToken={2}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();

    // Another completion occurs while hidden (token 2 -> 3), then the user restores it later.
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        visible={false}
        idleFlashToken={3}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        idleFlashToken={3}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();
  });

  it('adds optimistic bubbles for transport sub-session window sends', async () => {
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    const controlsProps = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(typeof controlsProps?.onSend).toBe('function');

    // Invoke the onSend callback as SessionControls would after a successful
    // session.send dispatch.
    controlsProps.onSend(sub.sessionName, 'hello from sub', {
      commandId: 'cmd-sub-42',
      attachments: [{ kind: 'file', name: 'a.txt' }],
      extra: { foo: 'bar' },
    });

    expect(addOptimisticUserMessageSpy).toHaveBeenCalledWith('hello from sub', 'cmd-sub-42', {
      attachments: [{ kind: 'file', name: 'a.txt' }],
      resendExtra: { foo: 'bar' },
    });
  });

  it('passes active timeline turn state into sub-session controls', async () => {
    timelineEventsMock = [{
      eventId: 'sub-running-state',
      type: 'session.state',
      ts: 10,
      payload: { state: 'running' },
    }];
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any, state: 'idle' } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    const controlsProps = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(controlsProps?.activeTransportTurn).toBe(true);
  });

  it('keeps a new optimistic bubble visible when retrying a failed transport window send', async () => {
    // Also a regression: the failed optimistic bubble in a sub-session had no
    // retry button because onResendFailed was never threaded through to
    // ChatView. Transport retries must also create a fresh local bubble instead
    // of removing the failed bubble and leaving the user with no visible state.
    timelineEventsMock = [{
      eventId: 'failed-window-send',
      type: 'user.message',
      payload: {
        text: 'retry from window',
        failed: true,
        commandId: 'old-window-cmd',
        _resendExtra: { mode: 'quick' },
        attachments: [{ kind: 'file', name: 'notes.md' }],
      },
    }];
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any } as any);
    const retryWs = { ...ws, sendSessionCommand: vi.fn() } as any;
    render(
      <SubSessionWindow
        sub={sub}
        ws={retryWs}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={1}
        onFocus={vi.fn()}
      />,
    );

    const chatCall = chatViewPropsSpy.mock.calls.at(-1)?.[0] as { onResendFailed?: (commandId: string, text: string) => void };
    expect(typeof chatCall.onResendFailed).toBe('function');

    chatCall.onResendFailed?.('old-window-cmd', 'retry from window');

    expect(retryWs.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: sub.sessionName,
      text: 'retry from window',
      mode: 'quick',
    }));
    expect(retryOptimisticMessageSpy).toHaveBeenCalledWith(
      'old-window-cmd',
      expect.any(String),
      'retry from window',
      {
        attachments: [{ kind: 'file', name: 'notes.md' }],
        resendExtra: { mode: 'quick' },
      },
    );
  });
});

describe('SubSessionWindow mobile vertical gap, 95% cssZoom, and visualViewport shrink', () => {
  const ws = {
    onMessage: vi.fn(() => () => undefined),
    subscribeTerminal: vi.fn(),
    unsubscribeTerminal: vi.fn(),
    holdTerminalRaw: vi.fn(() => vi.fn()),
    sendSnapshotRequest: vi.fn(),
    sendResize: vi.fn(),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
  } as any;
  const originalUserAgent = navigator.userAgent;
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;
  let tabBar: HTMLDivElement | null = null;
  let subCardBar: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useRealTimers();
    cleanup();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    tabBar?.remove();
    tabBar = null;
    subCardBar?.remove();
    subCardBar = null;
    document.documentElement.style.removeProperty('--imcodes-ui-zoom');
    document.documentElement.classList.remove('kb-open', 'input-focused');
    window.innerHeight = originalInnerHeight;
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: originalVisualViewport });
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });

  it('on mobile clears the outer tab-bar bottom, reserves 2px vertical gaps, and handles 95% cssZoom and visualViewport keyboard shrink', async () => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    window.innerHeight = 844;

    let vvHeight = 844;
    const vvTarget = new EventTarget();
    Object.defineProperty(vvTarget, 'height', { configurable: true, get: () => vvHeight });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vvTarget });

    tabBar = document.createElement('div');
    tabBar.className = 'tab-bar';
    tabBar.getBoundingClientRect = () => rectWithBottom(48);
    const tabButton = document.createElement('button');
    tabButton.setAttribute('role', 'tab');
    tabButton.getBoundingClientRect = () => rectWithBottom(43);
    tabBar.appendChild(tabButton);
    document.body.appendChild(tabBar);

    let barTop = 844 - 83;
    let barHeight = 83;
    subCardBar = document.createElement('div');
    subCardBar.className = 'subcard-bar';
    Object.defineProperty(subCardBar, 'offsetHeight', { configurable: true, get: () => barHeight });
    subCardBar.getBoundingClientRect = () => rectAt(barTop, barHeight);
    document.body.appendChild(subCardBar);

    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.top).toBe('50px');
      expect(panel?.style.bottom).toBe('85px');
      expect(panel?.style.height).toBe('calc(709px)');
    });

    // 95% cssZoom scales viewport & bar reserves without losing the 2px exterior vertical gaps
    document.documentElement.style.setProperty('--imcodes-ui-zoom', '0.95');
    window.dispatchEvent(new CustomEvent('imcodes:uiScaleChanged'));
    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.top).toBe('53px');
      expect(panel?.style.bottom).toBe('89px');
      expect(panel?.style.height).toBe('calc(746px)');
    });

    // Reset zoom and shrink visualViewport for mobile keyboard open (844 -> 420)
    document.documentElement.style.removeProperty('--imcodes-ui-zoom');
    vvHeight = 420;
    barTop = 0;
    barHeight = 0;
    document.documentElement.classList.add('kb-open', 'input-focused');
    vvTarget.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('resize'));

    await waitFor(() => {
      const panel = container.querySelector('.subsession-window') as HTMLElement | null;
      expect(panel?.style.top).toBe('50px');
      expect(panel?.style.bottom).toBe('2px');
      expect(panel?.style.height).toBe('calc(368px)');
    });
  });
});

describe('SubSessionWindow desktop file-browser stack integration', () => {
  const ws = {
    onMessage: vi.fn(() => () => undefined),
    subscribeTerminal: vi.fn(),
    unsubscribeTerminal: vi.fn(),
    sendSnapshotRequest: vi.fn(),
    sendResize: vi.fn(),
    // The real client always exposes the daemon capability snapshot;
    // SubSessionWindow's own DaemonRemoteDesktopControl reads it on mount.
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
  } as any;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    timelineEventsMock = [];
    activeToolCallMock = false;
  });

  it('portals the mobile file browser outside the lower sub-session stacking context', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any } as any);
    const { container, unmount } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={6000}
        onFocus={vi.fn()}
      />,
    );

    try {
      const subWindow = container.querySelector('.subsession-window') as HTMLElement | null;
      const toggle = container.querySelector('button[title="picker.files"]') as HTMLButtonElement | null;
      expect(subWindow).toBeTruthy();
      expect(toggle).toBeTruthy();
      toggle!.click();

      await waitFor(() => {
        const overlay = document.body.querySelector('.mobile-fb-overlay') as HTMLElement | null;
        expect(overlay).toBeTruthy();
        expect(overlay?.parentElement).toBe(document.body);
        expect(subWindow?.contains(overlay)).toBe(false);
        expect(overlay?.style.zIndex).toBe('');
      });
    } finally {
      unmount();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  });

  it('uses desktopFileBrowserZIndex for the floating child file-browser when supplied', async () => {
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any } as any);
    const { container, rerender } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        desktopFileBrowserZIndex={5777}
        onDesktopFileBrowserOpen={vi.fn()}
        onDesktopFileBrowserClose={vi.fn()}
        onDesktopFileBrowserFocus={vi.fn()}
        onFocus={vi.fn()}
      />,
    );
    // Click the file-browser toggle button (📁 in the header) to open it.
    const toggle = container.querySelector('button[title="picker.files"]') as HTMLButtonElement | null;
    expect(toggle).toBeTruthy();
    toggle!.click();
    await waitFor(() => {
      const fbPanel = document.querySelector(`[data-testid="floating-panel-subsession-filebrowser:${sub.id}"]`) as HTMLElement | null;
      expect(fbPanel).toBeTruthy();
      expect(fbPanel?.style.zIndex).toBe('5777');
    });
    // Re-render with no override → fallback to zIndex+1 path.
    rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
      />,
    );
  });

  it('fires onDesktopFileBrowserOpen on open and onDesktopFileBrowserClose on close (desktop only)', async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onFocus = vi.fn();
    const sub = makeSubSession({ type: 'claude-code-sdk', runtimeType: 'transport' as any } as any);
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
        onDesktopFileBrowserOpen={onOpen}
        onDesktopFileBrowserClose={onClose}
        onDesktopFileBrowserFocus={onFocus}
      />,
    );
    // The mount-time effect should fire onClose once (showFileBrowser starts false).
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    onClose.mockClear();
    onOpen.mockClear();

    const toggle = container.querySelector('button[title="picker.files"]') as HTMLButtonElement | null;
    toggle!.click();
    await waitFor(() => {
      expect(onOpen).toHaveBeenCalled();
    });

    toggle!.click(); // close again
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
  });
});

describe('SubSessionWindow remote-desktop quick-open', () => {
  let confirmSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    confirmSpy.mockRestore();
  });

  function wsWithCapabilities(capabilities: string[]) {
    const sent: unknown[] = [];
    return {
      onMessage: vi.fn(() => () => undefined),
      subscribeTerminal: vi.fn(),
      unsubscribeTerminal: vi.fn(),
      sendSnapshotRequest: vi.fn(),
      sendResize: vi.fn(),
      getDaemonCapabilitySnapshot: vi.fn(() => ({ capabilities })),
      onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
      send: vi.fn((message: unknown) => { sent.push(message); }),
      sent,
    } as any;
  }

  it.each([
    { daemonOnline: true, target: 'srv-1' },
    { daemonOnline: false, target: 'linked-node' },
  ])("routes the sub-session's remote-desktop button to $target", ({ daemonOnline, target }) => {
    const ws = wsWithCapabilities([REMOTE_DESKTOP_CAPABILITY]);
    const sub = makeSubSession();
    const onOpenRemoteDesktop = vi.fn();
    if (!daemonOnline) linkedMachines.push({
      serverId: 'linked-node', displayName: 'Linked Node', refName: '', hostServerId: 'srv-1',
      online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY],
    });
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        daemonOnline={daemonOnline}
        onOpenRemoteDesktop={onOpenRemoteDesktop}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const header = container.querySelector('.subsession-header') as HTMLElement;
    const buttons = Array.from(header.querySelectorAll('button'));
    const rdIndex = buttons.findIndex((b) => b.classList.contains('daemon-remote-desktop-btn'));
    const filesIndex = buttons.findIndex((b) => b.getAttribute('title') === 'picker.files');
    expect(rdIndex, 'remote-desktop button must be present').toBeGreaterThanOrEqual(0);
    expect(filesIndex, 'file-browser toggle must still be present').toBeGreaterThanOrEqual(0);
    expect(rdIndex, 'remote-desktop button must render to the LEFT of the file-browser toggle').toBeLessThan(filesIndex);

    buttons[rdIndex].click();
    expect(onOpenRemoteDesktop).toHaveBeenCalledTimes(1);
    // "This sub-session's own machine" — the same serverId its own FileBrowser is rooted on.
    expect(onOpenRemoteDesktop.mock.calls[0][0]).toMatchObject({ serverId: target });
  });

  function renderWithoutDaemonRemoteDesktop(remoteDesktopCanSetUp: boolean) {
    // A Linux/macOS daemon: it advertises no remote-desktop capability of its
    // own, because the controlled node on that computer serves it.
    const ws = wsWithCapabilities([]);
    const sub = makeSubSession();
    return render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        daemonOnline={true}
        onOpenRemoteDesktop={vi.fn()}
        remoteDesktopCanSetUp={remoteDesktopCanSetUp}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );
  }

  it('still offers remote desktop on a daemon without its own (Linux/macOS), left of the file-browser toggle', () => {
    const { container } = renderWithoutDaemonRemoteDesktop(true);
    const buttons = [...container.querySelectorAll('button')];
    const rd = container.querySelector('.daemon-remote-desktop-btn');
    const files = container.querySelector('button[title="picker.files"]');
    expect(rd?.getAttribute('title')).toBe('remote_desktop.setup_button_hint');
    expect(files).toBeTruthy();
    expect(buttons.indexOf(rd as HTMLButtonElement)).toBeLessThan(buttons.indexOf(files as HTMLButtonElement));
  });

  it('renders no setup button on a daemon shared with this user, but keeps the file-browser toggle', () => {
    const { container } = renderWithoutDaemonRemoteDesktop(false);
    expect(container.querySelector('.daemon-remote-desktop-btn')).toBeNull();
    expect(container.querySelector('button[title="picker.files"]')).toBeTruthy();
  });

  it('asks for confirmation and triggers the real install flow when the machine is not yet activated', async () => {
    const ws = wsWithCapabilities([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY]);
    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        daemonOnline={true}
        onOpenRemoteDesktop={vi.fn()}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const rdButton = container.querySelector('.daemon-remote-desktop-btn') as HTMLButtonElement;
    expect(rdButton).toBeTruthy();
    rdButton.click();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(ws.sent).toEqual([{ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }]);
    });
  });

  it('does nothing when the user declines the install confirmation', () => {
    const ws = wsWithCapabilities([REMOTE_DESKTOP_INSTALLABLE_CAPABILITY]);
    confirmSpy.mockReturnValue(false);
    const sub = makeSubSession();
    const { container } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        daemonOnline={true}
        onOpenRemoteDesktop={vi.fn()}
        active={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5010}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const rdButton = container.querySelector('.daemon-remote-desktop-btn') as HTMLButtonElement;
    rdButton.click();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(ws.sent).toEqual([]);
  });
});

describe('SDK window startup budget', () => {
  const ws = {
    onMessage: vi.fn(() => () => undefined), subscribeTerminal: vi.fn(), unsubscribeTerminal: vi.fn(),
    sendSnapshotRequest: vi.fn(), sendResize: vi.fn(), getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
  } as any;
  it('mounts visible SDK composers while deferring controls for hidden windows', () => {
    const windows = Array.from({ length: 19 }, (_, index) => makeSubSession({
      id: `sdk-${index}`, sessionName: `deck_sub_sdk-${index}`, type: index % 2 ? 'claude-code-sdk' : 'codex-sdk',
      runtimeType: 'transport', providerId: index % 2 ? 'claude-code-sdk' : 'codex-sdk', providerSessionId: `provider-${index}`,
      requestedModel: 'gpt-5', activeModel: 'gpt-5', cwd: '/workspace/project', state: 'idle',
    }));
    const beforeTimeline = useTimelineSpy.mock.calls.length;
    const beforeControls = sessionControlsSpy.mock.calls.length;
    render(<>{windows.map((sub, index) => <SubSessionWindow key={sub.id} sub={sub} ws={ws} connected active={index === 0} visible={index < 9} onDiff={vi.fn()} onHistory={vi.fn()} onMinimize={vi.fn()} onClose={vi.fn()} onRestart={vi.fn()} onRename={vi.fn()} zIndex={5000 + index} onFocus={vi.fn()} serverId="srv-1" />)}</>);
    const timelineCalls = useTimelineSpy.mock.calls.slice(beforeTimeline);
    expect(timelineCalls.length).toBeLessThanOrEqual(38);
    const rendersBySession = new Map<string, number>();
    for (const [sessionName] of timelineCalls) rendersBySession.set(sessionName, (rendersBySession.get(sessionName) ?? 0) + 1);
    expect(rendersBySession.size).toBe(19);
    expect(Math.max(...rendersBySession.values())).toBeLessThanOrEqual(2);
    expect(timelineCalls.filter(([, , , options]) => options.subscriptionMode === 'full').length).toBeGreaterThanOrEqual(9);
    expect(timelineCalls.filter(([, , , options]) => options.subscriptionMode === 'summary').length).toBeGreaterThanOrEqual(10);
    const controlCalls = sessionControlsSpy.mock.calls.slice(beforeControls);
    expect(controlCalls.length).toBeGreaterThanOrEqual(9);
    expect(controlCalls.some(([props]) => props.activeSession?.name === 'deck_sub_sdk-9')).toBe(false);
    expect(controlCalls.some(([props]) => props.activeSession?.name === 'deck_sub_sdk-18')).toBe(false);
  });
  it('does not throw for incomplete transport metadata', () => {
    expect(() => render(<SubSessionWindow sub={makeSubSession({ id: 'sdk-missing', sessionName: 'deck_sub_sdk-missing', type: 'codex-sdk', runtimeType: null, providerId: null, providerSessionId: null, state: 'unknown' })} ws={ws} connected active visible onDiff={vi.fn()} onHistory={vi.fn()} onMinimize={vi.fn()} onClose={vi.fn()} onRestart={vi.fn()} onRename={vi.fn()} zIndex={5000} onFocus={vi.fn()} serverId="srv-1" />)).not.toThrow();
  });
  it('enables history bootstrap when an on-screen window receives focus', () => {
    const sub = makeSubSession({ id: 'sdk-focus', sessionName: 'deck_sub_sdk-focus', type: 'codex-sdk', runtimeType: 'transport' });
    const view = render(<SubSessionWindow sub={sub} ws={ws} connected active={false} visible onDiff={vi.fn()} onHistory={vi.fn()} onMinimize={vi.fn()} onClose={vi.fn()} onRestart={vi.fn()} onRename={vi.fn()} zIndex={5000} onFocus={vi.fn()} serverId="srv-1" />);
    expect(useTimelineSpy.mock.calls.at(-1)?.[3]).toMatchObject({ isActiveSession: false, isVisible: true, subscriptionMode: 'full', bootstrapWhenVisible: true });
    view.rerender(<SubSessionWindow sub={sub} ws={ws} connected active visible onDiff={vi.fn()} onHistory={vi.fn()} onMinimize={vi.fn()} onClose={vi.fn()} onRestart={vi.fn()} onRename={vi.fn()} zIndex={5000} onFocus={vi.fn()} serverId="srv-1" />);
    expect(useTimelineSpy.mock.calls.at(-1)?.[3]).toMatchObject({ isActiveSession: true, isVisible: true, subscriptionMode: 'full', bootstrapWhenVisible: true });
  });

  it('keeps the composer visible for an on-screen inactive desktop window', () => {
    render(<SubSessionWindow
      sub={makeSubSession({ id: 'inactive-composer', sessionName: 'deck_sub_inactive-composer', type: 'codex-sdk', runtimeType: 'transport' })}
      ws={ws}
      connected={true}
      active={false}
      visible={true}
      onDiff={vi.fn()}
      onHistory={vi.fn()}
      onMinimize={vi.fn()}
      onClose={vi.fn()}
      onRestart={vi.fn()}
      onRename={vi.fn()}
      zIndex={5000}
      onFocus={vi.fn()}
      serverId="srv-1"
    />);

    expect(screen.getByTestId('session-composer')).toBeTruthy();
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      keyboardActive: false,
      activeSession: { name: 'deck_sub_inactive-composer' },
    });
  });

  it('keeps onInputRef registered across visible chat/terminal mode toggles and clears it only when hidden', async () => {
    const onInputRef = vi.fn();
    const sub = makeSubSession({
      id: 'mode-reg-1',
      sessionName: 'deck_sub_mode-reg-1',
      type: 'codex',
      runtimeType: 'process',
    });

    const view = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onInputRef={onInputRef}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const lastEl = onInputRef.mock.calls.at(-1)?.[0] as HTMLElement | null;
      expect(lastEl).not.toBeNull();
      expect(lastEl?.closest('.subsession-window')?.getAttribute('data-view-mode')).toBe('chat');
      expect(lastEl?.closest('.subsession-window')?.getAttribute('data-subsession-id')).toBe('mode-reg-1');
    });

    onInputRef.mockClear();

    // Switch to terminal mode -> element stays registered so parent retains terminal mode ownership
    const modeBtn = document.querySelector('.subsession-mode-btn') as HTMLButtonElement;
    expect(modeBtn).toBeTruthy();
    fireEvent.click(modeBtn);

    await waitFor(() => {
      expect(onInputRef).toHaveBeenCalled();
      const lastEl = onInputRef.mock.calls.at(-1)?.[0] as HTMLElement | null;
      expect(lastEl).not.toBeNull();
      expect(lastEl?.closest('.subsession-window')?.getAttribute('data-view-mode')).toBe('terminal');
    });
    expect(onInputRef.mock.calls.some(([el]) => el === null)).toBe(false);

    // Switch back to chat mode -> still registered and reflects data-view-mode="chat"
    onInputRef.mockClear();
    fireEvent.click(modeBtn);
    await waitFor(() => {
      const lastEl = onInputRef.mock.calls.at(-1)?.[0] as HTMLElement | null;
      expect(lastEl?.closest('.subsession-window')?.getAttribute('data-view-mode')).toBe('chat');
    });

    // Hide window -> clears registration cleanly so hidden windows do not leave stale refs
    onInputRef.mockClear();
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        visible={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onInputRef={onInputRef}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(onInputRef).toHaveBeenCalledWith(null);
    });
  });

  it('adds .incognito class and badge on SubSessionWindow when sub.incognito is true', () => {
    const sub: any = {
      id: 'sub-win-priv',
      sessionName: 'deck_sub_sub-win-priv',
      type: 'claude-code-sdk',
      runtimeType: 'transport',
      label: 'Priv Win',
      state: 'idle',
      cwd: '/tmp',
      parentSession: 'deck_main_brain',
      incognito: true,
    };
    const ws: any = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      subscribeTerminal: vi.fn(),
      unsubscribeTerminal: vi.fn(),
      sendSnapshotRequest: vi.fn(),
      sendResize: vi.fn(),
      getDaemonCapabilitySnapshot: vi.fn(() => null),
      onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
    };
    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );
    const win = document.querySelector('.subsession-window[data-subsession-id="sub-win-priv"]');
    expect(win?.classList.contains('incognito')).toBe(true);
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]?.activeSession?.incognito).toBe(true);
  });

  it('passes hideWorkflowControls and subSessionId to SessionControls for sub-session windows', () => {
    const sub = makeSubSession({
      id: 'sub-workflow-hidden',
      sessionName: 'deck_sub_workflow_hidden',
      type: 'claude-code-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
      cwd: '/repo',
    } as any);

    render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      subSessionId: 'sub-workflow-hidden',
      hideWorkflowControls: true,
    });
  });

  it('forwards onChatScrollFn and triggers chat scroll-to-bottom on visible/active transitions without affecting shell sub-sessions', async () => {
    const scrollBottomSpy = vi.fn();
    let registeredScrollFn: (() => void) | null = null;
    const onChatScrollFn = vi.fn((fn: () => void) => { registeredScrollFn = fn; });
    const sub = makeSubSession({
      id: 'sub-scroll-focus',
      sessionName: 'deck_sub_scroll_focus',
      type: 'claude-code-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
      cwd: '/repo',
    } as any);

    chatViewPropsSpy.mockImplementation((props: any) => {
      props.onScrollBottomFn?.(scrollBottomSpy);
    });

    try {
      const view = render(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={false}
          visible={false}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          onChatScrollFn={onChatScrollFn}
          zIndex={5000}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );

      // Minimized/hidden startup keeps ChatView unmounted until visible=true
      expect(onChatScrollFn).not.toHaveBeenCalled();
      expect(scrollBottomSpy).not.toHaveBeenCalled();

      // Transition visible=true, active=false -> ChatView mounts and registers onChatScrollFn (not active yet)
      view.rerender(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={false}
          visible={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          onChatScrollFn={onChatScrollFn}
          zIndex={5000}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
      expect(onChatScrollFn).toHaveBeenCalled();
      expect(scrollBottomSpy).not.toHaveBeenCalled();

      // Calling registered parent callback invokes underlying ChatView scroll fn
      registeredScrollFn?.();
      expect(scrollBottomSpy).toHaveBeenCalledTimes(1);
      scrollBottomSpy.mockClear();

      // Transition active=true -> scrolls chat to bottom
      view.rerender(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          onChatScrollFn={onChatScrollFn}
          zIndex={5000}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
      await waitFor(() => expect(scrollBottomSpy).toHaveBeenCalled());

      // Unrelated re-render while remaining visible & active must NOT re-trigger auto scroll
      scrollBottomSpy.mockClear();
      view.rerender(
        <SubSessionWindow
          sub={sub}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          onChatScrollFn={onChatScrollFn}
          zIndex={5010}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
      expect(scrollBottomSpy).not.toHaveBeenCalled();

      // Shell sub-session (terminal mode) handles visible/active cleanly without throwing
      const shellSub = makeSubSession({
        id: 'sub-shell-only',
        sessionName: 'deck_sub_shell_only',
        type: 'shell',
        viewMode: 'terminal',
        state: 'idle',
      } as any);
      render(
        <SubSessionWindow
          sub={shellSub}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5000}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
    } finally {
      chatViewPropsSpy.mockReset();
    }
  });

  it('keeps manual message quotes intact when pendingTaskQuote attaches and replaces across task jumps', () => {
    chatViewPropsSpy.mockClear();
    const onConsumed = vi.fn();
    const sub = makeSubSession({
      id: 'sub-task-quote',
      sessionName: 'deck_sub_task_quote',
      type: 'claude-code-sdk',
      runtimeType: 'transport' as any,
      state: 'idle',
    });

    const { rerender } = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
        pendingTaskQuote={{ quote: '[Regarding task "Task A"]', nonce: 10 }}
        onPendingTaskQuoteConsumed={onConsumed}
      />,
    );
    expect(onConsumed).not.toHaveBeenCalled();

    rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
        pendingTaskQuote={{ quote: '[Regarding task "Task A"]', nonce: 10 }}
        onPendingTaskQuoteConsumed={onConsumed}
      />,
    );
    expect(onConsumed).toHaveBeenCalledWith(10);
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]?.taskQuote).toBe('[Regarding task "Task A"]');

    const chatProps = chatViewPropsSpy.mock.calls.at(-1)?.[0];
    chatProps?.onQuote?.('[Regarding task "Task A"]');
    rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
        pendingTaskQuote={{ quote: '[Regarding task "Task B"]', nonce: 11 }}
        onPendingTaskQuoteConsumed={onConsumed}
      />,
    );
    expect(onConsumed).toHaveBeenCalledWith(11);
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]?.taskQuote).toBe('[Regarding task "Task B"]');
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0]?.quotes).toEqual(['[Regarding task "Task A"]']);
  });

  it('does not mount TerminalView in chat mode and mounts it only when visible in terminal mode', async () => {
    terminalViewMountSpy.mockClear();
    const sub = makeSubSession({
      id: 'lazy-term-1',
      sessionName: 'deck_sub_lazy-term-1',
      type: 'codex',
      runtimeType: 'process',
    });

    const view = render(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={true}
        visible={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    expect(document.querySelector('[data-testid="terminal-view-stub"]')).toBeNull();
    expect(terminalViewMountSpy).not.toHaveBeenCalled();

    const modeBtn = document.querySelector('.subsession-mode-btn') as HTMLButtonElement;
    expect(modeBtn).toBeTruthy();
    fireEvent.click(modeBtn);

    await waitFor(() => {
      expect(document.querySelector('[data-testid="terminal-view-stub"]')).not.toBeNull();
    });

    // Hiding the window unmounts TerminalView to release xterm/canvas memory.
    view.rerender(
      <SubSessionWindow
        sub={sub}
        ws={ws}
        connected={true}
        active={false}
        visible={false}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-testid="terminal-view-stub"]')).toBeNull();
    });
  });

  it('calls onViewModeChange before onPendingQuestion/onReconcilePendingQuestions and clears stale pending questions when fresh history arrives', async () => {
    const order: string[] = [];
    const onViewModeChange = vi.fn((sessionName: string, mode: 'terminal' | 'chat') => {
      order.push(`viewMode:${sessionName}:${mode}`);
    });
    const onPendingQuestion = vi.fn((sessionName: string, q: unknown) => {
      order.push(`pending:${sessionName}:${q ? (q as { toolUseId?: string }).toolUseId : 'null'}`);
    });
    const onReconcilePendingQuestions = vi.fn((sessionName: string, snap: { trailing: { toolUseId?: string } | null; asyncQuestions: Array<{ toolUseId?: string }> }) => {
      order.push(`reconcile:${sessionName}:${snap.trailing?.toolUseId ?? 'null'}:${snap.asyncQuestions.length}`);
    });

    const baseTs = Date.now();
    const staleEvents = [
      {
        eventId: 'evt-stale-1',
        type: 'ask.question',
        ts: baseTs - 1000,
        sessionId: 'deck_sub_stale',
        payload: {
          toolUseId: 'toolu_stale_blocking',
          waitMs: 5000,
          questions: [{ question: 'Stale?', options: [{ label: 'Yes' }] }],
        },
      },
      {
        eventId: 'evt-stale-async',
        type: 'ask.question',
        ts: baseTs - 999,
        sessionId: 'deck_sub_stale',
        payload: {
          toolUseId: 'toolu_stale_async',
          nonBlocking: true,
          waitMs: 5000,
          questions: [{ question: 'Stale async?', options: [{ label: 'Ok' }] }],
        },
      },
    ];
    timelineEventsMock = staleEvents;

    const sub = {
      id: 'sub-stale',
      sessionName: 'deck_sub_stale',
      parentSession: 'deck_parent',
      label: 'Helper',
      type: 'claude-code-sdk',
      runtimeType: 'transport' as const,
      state: 'idle',
      cwd: '/tmp/proj',
      description: null,
      ccSessionId: null,
      ccPresetId: null,
      geminiModel: null,
      createdAt: 1,
    };

    const view = render(
      <SubSessionWindow
        sub={sub as any}
        ws={null}
        connected={false}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onViewModeChange={onViewModeChange}
        onPendingQuestion={onPendingQuestion}
        onReconcilePendingQuestions={onReconcilePendingQuestions}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(onViewModeChange).toHaveBeenCalledWith('deck_sub_stale', 'chat');
      expect(onReconcilePendingQuestions).toHaveBeenCalledTimes(1);
    });
    expect(order[0]).toBe('viewMode:deck_sub_stale:chat');
    expect(order[1]).toBe('reconcile:deck_sub_stale:toolu_stale_blocking:1');

    // Fresh history resolves both questions; reconcile receives trailing: null and asyncQuestions: []
    timelineEventsMock = [
      ...staleEvents,
      {
        eventId: 'evt-answer-1',
        type: 'user.message',
        ts: 1002,
        sessionId: 'deck_sub_stale',
        payload: { text: 'Yes', askToolUseId: 'toolu_stale_blocking' },
      },
      {
        eventId: 'evt-answer-2',
        type: 'user.message',
        ts: 1003,
        sessionId: 'deck_sub_stale',
        payload: { text: 'Ok', askToolUseId: 'toolu_stale_async' },
      },
    ];
    view.rerender(
      <SubSessionWindow
        sub={sub as any}
        ws={null}
        connected={false}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onViewModeChange={onViewModeChange}
        onPendingQuestion={onPendingQuestion}
        onReconcilePendingQuestions={onReconcilePendingQuestions}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(onReconcilePendingQuestions).toHaveBeenLastCalledWith(
        'deck_sub_stale',
        expect.objectContaining({
          trailing: null,
          asyncQuestions: [],
        }),
      );
    });

    // Legacy fallback without onReconcilePendingQuestions still receives explicit null
    view.rerender(
      <SubSessionWindow
        sub={sub as any}
        ws={null}
        connected={false}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onPendingQuestion={onPendingQuestion}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );
    await waitFor(() => {
      expect(onPendingQuestion).toHaveBeenLastCalledWith('deck_sub_stale', null);
    });
  });

  it('suppresses modal history recovery for suppressPush and >30m async prompts while surfacing fresh prompts', async () => {
    const onReconcilePendingQuestions = vi.fn();
    const now = Date.now();
    const sub = {
      id: 'sub-sup',
      sessionName: 'deck_sub_sup',
      parentSession: 'deck_parent',
      label: 'Helper',
      type: 'claude-code-sdk',
      runtimeType: 'transport' as const,
      state: 'idle',
      cwd: '/tmp/proj',
      description: null,
      ccSessionId: null,
      ccPresetId: null,
      geminiModel: null,
      createdAt: 1,
    };

    timelineEventsMock = [
      {
        eventId: 'evt-old-async',
        type: 'ask.question',
        ts: now - 31 * 60 * 1000,
        sessionId: 'deck_sub_sup',
        payload: {
          toolUseId: 'toolu_old_async',
          nonBlocking: true,
          questions: [{ question: 'Expired async?' }],
        },
      },
      {
        eventId: 'evt-sup-async',
        type: 'ask.question',
        ts: now - 1000,
        sessionId: 'deck_sub_sup',
        payload: {
          toolUseId: 'toolu_sup_async',
          nonBlocking: true,
          suppressPush: true,
          questions: [{ question: 'Suppressed async?' }],
        },
      },
      {
        eventId: 'evt-sup-raw',
        type: 'tool.call',
        ts: now - 500,
        sessionId: 'deck_sub_sup',
        payload: {
          tool: 'Run ask_question',
          toolCallId: 'tc_sup_raw',
          suppressPush: true,
          input: { question: 'Suppressed raw?', options: ['A', 'B'] },
        },
      },
    ];

    const view = render(
      <SubSessionWindow
        sub={sub as any}
        ws={null}
        connected={false}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onReconcilePendingQuestions={onReconcilePendingQuestions}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(onReconcilePendingQuestions).toHaveBeenLastCalledWith(
        'deck_sub_sup',
        expect.objectContaining({ trailing: null, asyncQuestions: [] }),
      );
    });

    // Adding a fresh unsuppressed async prompt surfaces only that fresh prompt.
    timelineEventsMock = [
      ...timelineEventsMock,
      {
        eventId: 'evt-fresh-async',
        type: 'ask.question',
        ts: now,
        sessionId: 'deck_sub_sup',
        payload: {
          toolUseId: 'toolu_fresh_async',
          nonBlocking: true,
          questions: [{ question: 'Fresh async?' }],
        },
      },
    ];
    view.rerender(
      <SubSessionWindow
        sub={sub as any}
        ws={null}
        connected={false}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onReconcilePendingQuestions={onReconcilePendingQuestions}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const last = onReconcilePendingQuestions.mock.calls.at(-1)?.[1] as {
        trailing: unknown;
        asyncQuestions: Array<{ toolUseId: string }>;
      } | undefined;
      expect(last?.trailing).toBeNull();
      expect(last?.asyncQuestions.map((q) => q.toolUseId)).toEqual(['toolu_fresh_async']);
    });
  });

  it('wires concurrent shell and script SubSessionWindows via dedicated TerminalTransports while keeping non-shell AI agents on legacy mode', () => {
    const fakeWs = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onTerminalRaw: vi.fn(() => () => {}),
      subscribeTerminal: vi.fn(),
      holdTerminalRaw: vi.fn(() => () => {}),
      sendSnapshotRequest: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;

    terminalViewMountSpy.mockClear();
    render(
      <div>
        <SubSessionWindow
          sub={{ id: 'sh1', sessionName: 'deck_sub_sh1', type: 'shell', state: 'idle', label: 'Shell 1', cwd: '/tmp', parentSession: null } as any}
          ws={fakeWs}
          connected={true}
          active={true}
          visible={true}
          defaultViewMode="terminal"
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5000}
          onFocus={vi.fn()}
          serverId="srv-1"
        />
        <SubSessionWindow
          sub={{ id: 'sc1', sessionName: 'deck_sub_sc1', type: 'script', state: 'idle', label: 'Script 1', cwd: '/tmp', parentSession: null } as any}
          ws={fakeWs}
          connected={true}
          active={false}
          visible={true}
          defaultViewMode="terminal"
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5001}
          onFocus={vi.fn()}
          serverId="srv-1"
        />
        <SubSessionWindow
          sub={{ id: 'cc1', sessionName: 'deck_sub_cc1', type: 'claude-code', state: 'idle', label: 'CC 1', cwd: '/tmp', parentSession: null } as any}
          ws={fakeWs}
          connected={true}
          active={true}
          visible={true}
          defaultViewMode="terminal"
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5002}
          onFocus={vi.fn()}
          serverId="srv-1"
        />
      </div>,
    );

    const calls = terminalViewMountSpy.mock.calls.map((c) => c[0] as any);
    const shProps = calls.find((p) => p.sessionName === 'deck_sub_sh1');
    const scProps = calls.find((p) => p.sessionName === 'deck_sub_sc1');
    const ccProps = calls.find((p) => p.sessionName === 'deck_sub_cc1');

    expect(shProps?.transport).toBeDefined();
    expect(shProps?.active).toBe(true);
    expect(typeof shProps?.onDiff).toBe('function');
    shProps.transport.sendInput('pwd\n');
    expect(fakeWs.sendInput).toHaveBeenCalledWith('deck_sub_sh1', 'pwd\n');

    expect(scProps?.transport).toBeDefined();
    // Unfocused visible script sub-window still stays active and raw-held
    expect(scProps?.active).toBe(true);
    expect(scProps?.mobileInput).toBe(true);
    scProps.transport.sendResize(120, 40);
    expect(fakeWs.sendResize).toHaveBeenCalledWith('deck_sub_sc1', 120, 40);

    expect(ccProps?.transport).toBeUndefined();
  });

  it('flips TerminalView autoFocus from false to true when a visible shell SubSessionWindow becomes active while preserving shortcuts bar', () => {
    terminalViewMountSpy.mockClear();
    sessionControlsSpy.mockClear();
    const fakeWs = {
      connected: true,
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      sendSnapshotRequest: vi.fn(),
      onTerminalRaw: vi.fn(() => vi.fn()),
      onMessage: vi.fn(() => vi.fn()),
      subSessionSetModel: vi.fn(),
    } as any;

    const { rerender } = render(
      <SubSessionWindow
        sub={{ id: 'sh-refocus', sessionName: 'deck_sub_sh_refocus', type: 'shell', state: 'idle', label: 'Shell', cwd: '/tmp', parentSession: null } as any}
        ws={fakeWs}
        connected={true}
        active={false}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5000}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const firstProps = terminalViewMountSpy.mock.calls.at(-1)?.[0] as any;
    expect(firstProps?.active).toBe(true);
    expect(firstProps?.autoFocus).toBe(false);

    rerender(
      <SubSessionWindow
        sub={{ id: 'sh-refocus', sessionName: 'deck_sub_sh_refocus', type: 'shell', state: 'idle', label: 'Shell', cwd: '/tmp', parentSession: null } as any}
        ws={fakeWs}
        connected={true}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5001}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const focusedProps = terminalViewMountSpy.mock.calls.at(-1)?.[0] as any;
    expect(focusedProps?.active).toBe(true);
    expect(focusedProps?.autoFocus).toBe(true);
    expect(focusedProps?.desktopPasteShortcut).toBe(true);
    const controlsProps = sessionControlsSpy.mock.calls.at(-1)?.[0] as any;
    expect(controlsProps?.hideShortcuts).toBe(false);
    expect(controlsProps?.activeSession?.agentType).toBe('shell');

    // Read-only viewer share keeps desktopPasteShortcut disabled
    rerender(
      <SubSessionWindow
        sub={{ id: 'sh-refocus', sessionName: 'deck_sub_sh_refocus', type: 'shell', state: 'idle', label: 'Shell', cwd: '/tmp', parentSession: null } as any}
        ws={fakeWs}
        connected={true}
        active={true}
        visible={true}
        defaultViewMode="terminal"
        sharedState={{ outgoing: false, effectiveRole: 'viewer' } as any}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5002}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );
    const readOnlyProps = terminalViewMountSpy.mock.calls.at(-1)?.[0] as any;
    expect(readOnlyProps?.readOnly).toBe(true);
    expect(readOnlyProps?.desktopPasteShortcut).toBe(false);
  });

  it('forwards onCollabJump to sub-session ChatView without altering onRemoteDesktopClick', () => {
    chatViewPropsSpy.mockClear();
    const onCollabJump = vi.fn();
    const onRemoteDesktopClick = vi.fn();
    const fakeWs = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onTerminalRaw: vi.fn(() => () => {}),
      sendSnapshotRequest: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      subscribeTerminal: vi.fn(),
    } as any;
    render(
      <SubSessionWindow
        sub={{ id: 'sub-collab', sessionName: 'deck_sub_collab', type: 'claude-code-sdk', runtimeType: 'transport', state: 'idle', label: 'Collab', cwd: '/tmp', parentSession: null } as any}
        ws={fakeWs}
        connected={true}
        active={true}
        visible={true}
        defaultViewMode="chat"
        onCollabJump={onCollabJump}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        zIndex={5003}
        onFocus={vi.fn()}
        serverId="srv-1"
      />,
    );

    const chatProps = chatViewPropsSpy.mock.calls.at(-1)?.[0] as any;
    expect(typeof chatProps?.onCollabJump).toBe('function');
    expect(typeof chatProps?.onRemoteDesktopClick).toBe('function');
    chatProps.onCollabJump({ serverId: 'srv-2', sessionName: 'deck_p_brain', project: 'p' });
    chatProps.onRemoteDesktopClick('node-2');
    expect(onCollabJump).toHaveBeenCalledWith({ serverId: 'srv-2', sessionName: 'deck_p_brain', project: 'p' });
    expect(onRemoteDesktopClick).toHaveBeenCalledWith('node-2');
  });

  it('clears stale thinking/tool/running state when sub authoritative idle is newer than timeline tail, without breaking fresh turns', () => {
    const prevEvents = timelineEventsMock;
    const prevTool = activeToolCallMock;
    const prevThinking = activeThinkingTsMock;
    const onLiveSessionStateChange = vi.fn();
    usageFooterSpy.mockClear();
    sessionControlsSpy.mockClear();

    try {
      // Stale Cx10 tail: thinking at 10_000, tool active, session.state=running at 12_000, while sub settled idle at 20_000
      timelineEventsMock = [
        { eventId: 'e-think', sessionId: 'deck_sub_sub-cx10', ts: 10_000, epoch: 1, seq: 21, type: 'assistant.thinking', payload: {} },
        { eventId: 'e-state', sessionId: 'deck_sub_sub-cx10', ts: 12_000, epoch: 1, seq: 22, type: 'session.state', payload: { state: 'running' } },
      ];
      activeThinkingTsMock = 10_000;
      activeToolCallMock = true;

      const subStale = makeSubSession({
        id: 'sub-cx10',
        sessionName: 'deck_sub_sub-cx10',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        authoritativeIdleAt: 20_000,
      });

      const view = render(
        <SubSessionWindow
          sub={subStale}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onLiveSessionStateChange={onLiveSessionStateChange}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5004}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );

      const staleFooter = usageFooterSpy.mock.calls.at(-1)?.[0] as any;
      const staleControls = sessionControlsSpy.mock.calls.at(-1)?.[0] as any;
      expect(staleFooter?.sessionState).toBe('idle');
      expect(staleFooter?.activeThinkingTs).toBeNull();
      expect(staleFooter?.activeToolCall).toBe(false);
      expect(staleControls?.activeSession?.state).toBe('idle');
      expect(staleControls?.activeThinking).toBe(false);
      expect(onLiveSessionStateChange).not.toHaveBeenCalledWith('running');

      // New turn starting AFTER authoritativeIdleAt (30_000 > 20_000) must keep live thinking/running visible
      usageFooterSpy.mockClear();
      sessionControlsSpy.mockClear();
      timelineEventsMock = [
        { eventId: 'e-new-think', sessionId: 'deck_sub_sub-cx10', ts: 30_000, epoch: 1, seq: 68, type: 'assistant.thinking', payload: {} },
        { eventId: 'e-new-state', sessionId: 'deck_sub_sub-cx10', ts: 30_000, epoch: 1, seq: 69, type: 'session.state', payload: { state: 'running' } },
      ];
      activeThinkingTsMock = 30_000;
      activeToolCallMock = false;

      view.rerender(
        <SubSessionWindow
          sub={subStale}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onLiveSessionStateChange={onLiveSessionStateChange}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5004}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );

      const freshFooter = usageFooterSpy.mock.calls.at(-1)?.[0] as any;
      const freshControls = sessionControlsSpy.mock.calls.at(-1)?.[0] as any;
      expect(freshFooter?.sessionState).toBe('running');
      expect(freshFooter?.activeThinkingTs).toBe(30_000);
      expect(freshControls?.activeSession?.state).toBe('running');
      expect(freshControls?.activeThinking).toBe(true);

      // Historical idle@10 followed by thinking@40_000 (without any running frame) must NOT write back 'idle' to App
      onLiveSessionStateChange.mockClear();
      usageFooterSpy.mockClear();
      sessionControlsSpy.mockClear();
      timelineEventsMock = [
        { eventId: 'e-old-idle', sessionId: 'deck_sub_sub-cx10', ts: 10_000, epoch: 1, seq: 10, type: 'session.state', payload: { state: 'idle' } },
        { eventId: 'e-think-only', sessionId: 'deck_sub_sub-cx10', ts: 40_000, epoch: 1, seq: 11, type: 'assistant.thinking', payload: {} },
      ];
      activeThinkingTsMock = 40_000;
      activeToolCallMock = false;
      const subThinkingOnly = makeSubSession({
        id: 'sub-cx10',
        sessionName: 'deck_sub_sub-cx10',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'running',
        authoritativeIdleAt: undefined,
      });
      view.rerender(
        <SubSessionWindow
          sub={subThinkingOnly}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onLiveSessionStateChange={onLiveSessionStateChange}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5004}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
      expect(onLiveSessionStateChange).not.toHaveBeenCalledWith('idle');
      expect((usageFooterSpy.mock.calls.at(-1)?.[0] as any)?.sessionState).toBe('running');
      expect((usageFooterSpy.mock.calls.at(-1)?.[0] as any)?.activeThinkingTs).toBe(40_000);

      // Weak idle (state='idle' WITHOUT authoritativeIdleAt) preserves open thinking and tool.call
      usageFooterSpy.mockClear();
      timelineEventsMock = [
        { eventId: 'e-t', sessionId: 'deck_sub_sub-cx10', ts: 10_000, epoch: 1, seq: 12, type: 'assistant.thinking', payload: {} },
        { eventId: 'e-tool', sessionId: 'deck_sub_sub-cx10', ts: 10_500, epoch: 1, seq: 13, type: 'tool.call', payload: { toolCallId: 'A', tool: 'Bash' } },
        { eventId: 'e-weak-idle', sessionId: 'deck_sub_sub-cx10', ts: 11_000, epoch: 1, seq: 14, type: 'session.state', payload: { state: 'idle' } },
      ];
      activeThinkingTsMock = 10_000;
      activeToolCallMock = true;
      view.rerender(
        <SubSessionWindow
          sub={{ ...subThinkingOnly, state: 'idle', authoritativeIdleAt: undefined }}
          ws={ws}
          connected={true}
          active={true}
          visible={true}
          onLiveSessionStateChange={onLiveSessionStateChange}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={5004}
          onFocus={vi.fn()}
          serverId="srv-1"
        />,
      );
      expect((usageFooterSpy.mock.calls.at(-1)?.[0] as any)?.activeThinkingTs).toBe(10_000);
      expect((usageFooterSpy.mock.calls.at(-1)?.[0] as any)?.activeToolCall).toBe(true);
    } finally {
      timelineEventsMock = prevEvents;
      activeToolCallMock = prevTool;
      activeThinkingTsMock = prevThinking;
    }
  });
});
