/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as haptics from '../../src/util/haptics.js';
import { h } from 'preact';
import { useEffect } from 'preact/hooks';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

const chatScrollBottomSpy = vi.fn();
const chatViewPropsSpy = vi.fn();
const terminalScrollBottomSpy = vi.fn();
const terminalViewPropsSpy = vi.fn();
let timelineEvents = [{ type: 'assistant.text', payload: { text: 'hello' } }];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../../src/components/ChatView.js', () => ({
  ChatView: (props: any) => {
    chatViewPropsSpy(props);
    const { onScrollBottomFn } = props;
    useEffect(() => {
      onScrollBottomFn?.(chatScrollBottomSpy);
    }, [onScrollBottomFn]);
    return <div style={{ height: '1200px' }}>chat</div>;
  },
}));

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: (props: any) => {
    terminalViewPropsSpy(props);
    const { onScrollBottomFn } = props;
    useEffect(() => {
      onScrollBottomFn?.(terminalScrollBottomSpy);
    }, [onScrollBottomFn]);
    return null;
  },
}));

const addOptimisticUserMessageSpy = vi.fn();
const markOptimisticFailedSpy = vi.fn();
const retryOptimisticMessageSpy = vi.fn();
const useTimelineSpy = vi.fn();

vi.mock('../../src/hooks/useTimeline.js', () => ({
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  useTimeline: (...args: unknown[]) => {
    useTimelineSpy(...args);
    return {
      events: timelineEvents,
      refreshing: false,
      // Exposed so the card's onSend / handleResendFailed handlers exercise
      // real wiring. Shell sub-sessions deliberately skip useTimeline and the
      // card falls back to no-op; that path is covered by its own test.
      addOptimisticUserMessage: addOptimisticUserMessageSpy,
      markOptimisticFailed: markOptimisticFailedSpy,
      retryOptimisticMessage: retryOptimisticMessageSpy,
    };
  },
}));

const sessionControlsSpy = vi.fn((props: any) => (
  <div data-testid="session-controls" data-queued={(props.activeSession?.transportPendingMessages ?? []).join('|')}>
    <button type="button" data-testid="session-controls-open-overlay" onClick={() => props.onOverlayOpenChange?.(true)}>open overlay</button>
    <button type="button" data-testid="session-controls-close-overlay" onClick={() => props.onOverlayOpenChange?.(false)}>close overlay</button>
  </div>
));

vi.mock('../../src/components/SessionControls.js', () => ({
  SessionControls: (props: any) => sessionControlsSpy(props),
}));

const { cancelSessionViaHttpSpy } = vi.hoisted(() => ({
  cancelSessionViaHttpSpy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    cancelSessionViaHttp: (...args: unknown[]) => cancelSessionViaHttpSpy(...args),
  };
});

import { takeTrackedShareCancel } from '../../src/share-cancel-feedback.js';
import { resetReconnectOutboxForTests } from '../../src/util/reconnect-send-outbox.js';
import { SubSessionCard } from '../../src/components/SubSessionCard.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

function makeSubSession(overrides: Partial<SubSession> = {}): SubSession {
  return {
    id: 'sub-card-1',
    serverId: 'srv-1',
    type: 'claude-code',
    shellBin: null,
    cwd: '/tmp',
    label: 'worker',
    ccSessionId: null,
    geminiSessionId: null,
    parentSession: 'deck_proj_brain',
    ccPresetId: null,
    sessionName: 'deck_sub_sub-card-1',
    state: 'running',
    ...overrides,
  };
}

describe('SubSessionCard', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    timelineEvents = [{ type: 'assistant.text', payload: { text: 'hello' } }];
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    localStorage.clear();
  });

  it('shows its canonical task name/status in the preview-card title', () => {
    const sub = makeSubSession();
    (window as any).__imcodesTaskPairSnapshot = { authoritative: true, serverId: sub.serverId, tasks: [{ taskId: 'header-task', title: 'Current card task', pair: { status: 'in_audit', executor: sub.sessionName } }] };
    try {
      const view = render(<SubSessionCard sub={sub} ws={null} connected isOpen={false} onOpen={vi.fn()} onDiff={vi.fn()} onHistory={vi.fn()} />);
      expect(view.container.querySelector('.subcard-label')?.textContent).toContain('Current card task');
      expect(view.container.querySelector('.subsession-task-state')?.textContent).toBe('taskPair.status.in_audit');
    } finally { delete (window as any).__imcodesTaskPairSnapshot; }
  });

  it('caps expanded model labels without shortening the control identity', () => {
    const sub = makeSubSession({ type: 'gemini', activeModel: 'gemini-4-argon-high' });
    const props = { sub, ws: null, connected: true, isOpen: false,
      quickData: { data: [], recordHistory: vi.fn() } as any,
      onOpen: vi.fn(), onDiff: vi.fn(), onHistory: vi.fn() };
    const view = render(<SubSessionCard {...props} />);
    expect(view.container.querySelector('.subcard-model')?.textContent).toBe('argon-high');
    expect(view.container.querySelector('.subcard-model')?.getAttribute('title')).toBe('gemini-4-argon-high');
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0].activeSession.activeModel).toBe('gemini-4-argon-high');
    view.rerender(<SubSessionCard {...props} sub={{ ...sub, activeModel: 'gpt-6.1-sol' }} />);
    expect(view.container.querySelector('.subcard-model')?.textContent).toBe('6.1-sol');
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0].activeSession.activeModel).toBe('gpt-6.1-sol');
    view.rerender(<SubSessionCard {...props} sub={{ ...sub, activeModel: null }} />);
    expect(view.container.querySelector('.subcard-model')).toBeNull();
  });

  it('projects canonical peer-audit identity/model metadata into compact SessionControls', () => {
    render(
      <SubSessionCard
        sub={makeSubSession({
          type: 'codex-sdk',
          sessionInstanceId: 'card-instance-1',
          runtimeEpoch: 'card-runtime-1',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
        })}
        ws={null}
        connected={true}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
        isOpen={false}
        isFocused={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(props.activeSession).toMatchObject({
      name: 'deck_sub_sub-card-1',
      sessionInstanceId: 'card-instance-1',
      runtimeEpoch: 'card-runtime-1',
      activeModel: 'gpt-5.6',
      providerId: 'openai',
    });
  });

  it('passes quota and heartbeat metadata into the compact SessionControls without restoring the removed ChatView status props', () => {
    render(
      <SubSessionCard
        sub={makeSubSession({
          type: 'codex-sdk',
          quotaLabel: '7d 55% 5d05h 9/26 18:39',
          quotaMeta: { primary: { usedPercent: 55, windowDurationMins: 10_080 } },
          supervisionMode: 'supervised_audit',
          supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
        } as any)}
        ws={null}
        connected={true}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
        isOpen={false}
        isFocused={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(sessionControlsSpy.mock.calls.at(-1)?.[0].activeSession).toMatchObject({
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: { primary: { usedPercent: 55, windowDurationMins: 10_080 } },
      supervisionMode: 'supervised_audit',
      supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
    });
    const chatViewProps = chatViewPropsSpy.mock.calls.at(-1)?.[0];
    expect(chatViewProps).toMatchObject({ preview: true });
    expect(chatViewProps).not.toHaveProperty('quotaLabel');
    expect(chatViewProps).not.toHaveProperty('quotaMeta');
    expect(chatViewProps).not.toHaveProperty('supervisionHeartbeat');
  });

  it('attaches the live timeline before closed preview hydration', async () => {
    vi.useFakeTimers();
    render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={false}
        previewHydrateDelayMs={200}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(useTimelineSpy).toHaveBeenLastCalledWith('deck_sub_sub-card-1', null, undefined, {
      isActiveSession: false,
      isVisible: false,
      subscriptionMode: 'summary',
      incognito: undefined,
      authoritativeSessionState: 'running',
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(useTimelineSpy).toHaveBeenLastCalledWith('deck_sub_sub-card-1', null, undefined, {
      isActiveSession: false,
      isVisible: true,
      subscriptionMode: 'summary',
      incognito: undefined,
      authoritativeSessionState: 'running',
    });
  });


  it('keeps an open but unfocused card passive while remaining visible', () => {
    render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={true}
        isFocused={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(useTimelineSpy).toHaveBeenLastCalledWith('deck_sub_sub-card-1', null, undefined, {
      isActiveSession: false,
      isVisible: true,
      subscriptionMode: 'summary',
      incognito: undefined,
      authoritativeSessionState: 'running',
    });
  });

  it('lets the focused preview own recovery only when no floating window owns the session', () => {
    const view = render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(useTimelineSpy).toHaveBeenLastCalledWith('deck_sub_sub-card-1', null, undefined, {
      isActiveSession: true,
      isVisible: true,
      subscriptionMode: 'summary',
      incognito: undefined,
      authoritativeSessionState: 'running',
    });

    view.rerender(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={true}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(useTimelineSpy).toHaveBeenLastCalledWith('deck_sub_sub-card-1', null, undefined, {
      isActiveSession: false,
      isVisible: true,
      subscriptionMode: 'summary',
      incognito: undefined,
      authoritativeSessionState: 'running',
    });
  });

  it('passes streaming assistant text to the card ChatView before hydration delay completes', () => {
    timelineEvents = [{
      eventId: 'stream-1',
      sessionId: 'deck_sub_sub-card-1',
      type: 'assistant.text',
      payload: { text: 'partial stream', streaming: true },
    }];

    render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={false}
        previewHydrateDelayMs={1200}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const props = chatViewPropsSpy.mock.calls.at(-1)?.[0];
    expect(props.events).toEqual(timelineEvents);
    expect(props.events[0].payload).toMatchObject({ text: 'partial stream', streaming: true });
  });

  it('forces preview scroll to bottom after sending from the card input', async () => {
    const ws = { sendSessionCommand: vi.fn() } as any;
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const preview = container.querySelector('.subcard-preview') as HTMLDivElement;
    Object.defineProperty(preview, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(preview, 'scrollHeight', { configurable: true, value: 1500 });
    Object.defineProperty(preview, 'clientHeight', { configurable: true, value: 200 });
    const input = container.querySelector('.subcard-input') as HTMLInputElement;
    input.value = 'hello';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_sub_sub-card-1',
        text: 'hello',
        commandId: expect.any(String),
      }));
      expect(preview.scrollTop).toBe(1500);
    });
    const sentPayload = ws.sendSessionCommand.mock.calls[0]?.[1];
    expect(addOptimisticUserMessageSpy).toHaveBeenCalledWith('hello', sentPayload.commandId);
  });

  it('does not render idle-flash layer for idle cards by default', () => {
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const card = container.querySelector('.subcard') as HTMLDivElement;
    expect(card.className).toContain('subcard-focused');
    expect(card.className).not.toContain('subcard-running-pulse');
    expect(container.querySelector('.idle-flash-layer--frame')).toBeNull();
  });

  it('exposes the accent color as a CSS variable on the root card', () => {
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ id: 'sub-accent', sessionName: 'deck_sub_sub-accent', state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        accentColor="#fb7185"
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const card = container.querySelector('.subcard') as HTMLElement;
    expect(card.style.getPropertyValue('--subsession-accent-color')).toBe('#fb7185');
  });

  it('renders an idle-flash layer only when the token increments after mount', () => {
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        idleFlashToken={1}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();

    view.rerender(
      <SubSessionCard
        sub={makeSubSession({ state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        idleFlashToken={2}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(view.container.querySelector('.idle-flash-layer--frame')).not.toBeNull();
  });

  it('does not replay an old idle flash token after remount', () => {
    const first = render(
      <SubSessionCard
        sub={makeSubSession({ state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        idleFlashToken={3}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    first.unmount();

    const second = render(
      <SubSessionCard
        sub={makeSubSession({ state: 'idle' })}
        ws={null}
        connected={true}
        isOpen={false}
        idleFlashToken={3}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect(second.container.querySelector('.idle-flash-layer--frame')).toBeNull();
  });

  it('does not play a delayed idle flash when focusing an already-stopped card or toggling focus mid-flash', () => {
    const sub = makeSubSession({ state: 'idle' });
    const view = render(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={false}
        idleFlashToken={1}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    // Token increments while unfocused -> must not store a deferred flash for later focus.
    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={false}
        idleFlashToken={2}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();

    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={true}
        idleFlashToken={2}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();

    // Flash starts while focused, then user focuses away mid-flash and returns -> must not replay.
    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={true}
        idleFlashToken={3}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).not.toBeNull();

    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={false}
        idleFlashToken={3}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    view.rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        isFocused={true}
        idleFlashToken={3}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.idle-flash-layer--frame')).toBeNull();
  });

  it('forces chat preview to follow when timeline events update', async () => {
    const view = render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(chatScrollBottomSpy).toHaveBeenCalled();
    });

    chatScrollBottomSpy.mockClear();
    timelineEvents = [
      { type: 'assistant.text', payload: { text: 'hello' } },
      { type: 'assistant.text', payload: { text: 'next' } },
    ];

    view.rerender(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(chatScrollBottomSpy).toHaveBeenCalled();
    });
  });

  it('forces terminal preview to follow after sending from a shell card', async () => {
    const ws = { sendSessionCommand: vi.fn() } as any;
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', shellBin: '/bin/bash' })}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    terminalScrollBottomSpy.mockClear();
    const input = container.querySelector('.subcard-input') as HTMLInputElement;
    input.value = 'echo hi';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_sub_sub-card-1',
        text: 'echo hi',
        commandId: expect.any(String),
      }));
      // Closed shell cards keep only the lightweight preview placeholder; the
      // terminal is mounted when the card/window is actually opened.
      expect(terminalScrollBottomSpy).not.toHaveBeenCalled();
    });
    expect(addOptimisticUserMessageSpy).not.toHaveBeenCalled();
  });

  it('keeps shell cards in raw terminal preview mode', async () => {
    const releaseRaw = vi.fn();
    const ws = { holdTerminalRaw: vi.fn(() => releaseRaw), onTerminalRaw: vi.fn(() => vi.fn()), subscribeTerminal: vi.fn() } as any;
    const historyApplyers: Array<(content: string) => void> = [];
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', shellBin: '/bin/bash' })}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={(_session, apply) => { historyApplyers.push(apply); }}
      />,
    );

    await waitFor(() => {
      expect(ws.holdTerminalRaw).toHaveBeenCalledWith('deck_sub_sub-card-1');
    });

    expect(terminalViewPropsSpy).not.toHaveBeenCalled();
    expect(ws.subscribeTerminal).not.toHaveBeenCalled();

    view.unmount();
    expect(releaseRaw).toHaveBeenCalledOnce();
  });

  it('keeps recent shell output visible in a closed card without mounting xterm', async () => {
    const releaseRaw = vi.fn();
    const ws = { holdTerminalRaw: vi.fn(() => releaseRaw), onTerminalRaw: vi.fn(() => vi.fn()) } as any;
    const historyApplyers: Array<(content: string) => void> = [];
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', shellBin: '/bin/bash' })}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={(_session, apply) => { historyApplyers.push(apply); }}
      />,
    );

    await waitFor(() => expect(historyApplyers.length).toBeGreaterThan(0));
    historyApplyers.at(-1)?.('\u001b[32mrecent output\u001b[0m\nsecond line');
    await waitFor(() => {
      expect(container.querySelector('.subcard-terminal-text-preview')?.textContent).toContain('recent output');
      expect(container.querySelector('.subcard-terminal-text-preview')?.textContent).toContain('second line');
    });
    expect(terminalViewPropsSpy).not.toHaveBeenCalled();
  });

  it('mounts the live terminal immediately when a shell card opens', () => {
    const ws = { holdTerminalRaw: vi.fn(() => vi.fn()), onTerminalRaw: vi.fn(() => vi.fn()) } as any;
    render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', shellBin: '/bin/bash' })}
        ws={ws}
        connected={true}
        isOpen={true}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(terminalViewPropsSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_sub_sub-card-1',
      preview: true,
    }));
  });

  it('fallback shell card cleanup unsubscribes instead of entering passive mode', async () => {
    const ws = { subscribeTerminal: vi.fn(), unsubscribeTerminal: vi.fn() } as any;
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', shellBin: '/bin/bash' })}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(ws.subscribeTerminal).toHaveBeenCalledWith('deck_sub_sub-card-1', true);
    });

    view.unmount();

    expect(ws.unsubscribeTerminal).toHaveBeenCalledWith('deck_sub_sub-card-1');
    expect(ws.subscribeTerminal).not.toHaveBeenCalledWith('deck_sub_sub-card-1', false);
  });

  it('renders the stop button in transport fallback input mode and sends direct cancel via the urgent path', async () => {
    // Stop is highest-priority — it must use sendSessionCommandUrgent so a
    // visibility/focus probe-flip (`_connected = false`) can't silently
    // drop the click. See ws-client.ts sendUrgent for the full rationale.
    const ws = { sendSessionCommand: vi.fn(), sendSessionCommandUrgent: vi.fn() } as any;
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport', state: 'running' } as any)}
        sharedState={{ effectiveRole: 'participant', status: 'active', activeDispatchId: 'dispatch-sub-1' }}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
    const stop = container.querySelector('.subcard-stop-btn') as HTMLButtonElement | null;
    expect(stop).not.toBeNull();
    fireEvent.click(stop!);

    expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    hapticSpy.mockRestore();

    await waitFor(() => {
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', {
        sessionName: 'deck_sub_sub-card-1',
        commandId: expect.any(String),
        observedDispatchId: 'dispatch-sub-1',
      });
    });
    // Stop must not be represented as a chat send.
    expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalledWith('send', expect.objectContaining({ text: '/stop' }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('send', expect.objectContaining({ text: '/stop' }));
    // The cancel is registered, so a refusal (rate limit, turn changed...) is reported to the user instead of vanishing.
    const sentCommandId = (ws.sendSessionCommandUrgent.mock.calls[0]![1] as { commandId: string }).commandId;
    expect(takeTrackedShareCancel(sentCommandId)).toBe(true);
  });

  it('uses SessionControls\' queue-aware Stop instead of a duplicate card Stop in compact mode', async () => {
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport', state: 'running' } as any)}
        ws={null}
        connected={true}
        isOpen={false}
        quickData={{} as any}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(sessionControlsSpy).toHaveBeenCalled();
    });
    expect(container.querySelector('.subcard-stop-btn')).toBeNull();
    expect(sessionControlsSpy.mock.calls.at(-1)?.[0].activeSession).toMatchObject({
      runtimeType: 'transport',
      state: 'running',
    });
  });

  it('disables the stop button for stopped transport cards', () => {
    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport', state: 'stopped' } as any)}
        ws={{ sendSessionCommand: vi.fn() } as any}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    expect((container.querySelector('.subcard-stop-btn') as HTMLButtonElement | null)?.disabled).toBe(true);
  });

  it('passes queued transport messages through to shared session controls in compact mode', async () => {
    render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport', transportPendingMessages: ['queued send'] } as any)}
        ws={null}
        connected={true}
        isOpen={false}
        quickData={{} as any}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      const controls = document.querySelector('[data-testid="session-controls"]') as HTMLElement | null;
      expect(controls?.dataset.queued).toBe('queued send');
    });
  });


  it('passes React connection state into shared session controls in compact mode', async () => {
    const ws = { connected: false, sendSessionCommand: vi.fn(), subscribeTransportSession: vi.fn(), unsubscribeTransportSession: vi.fn() } as any;
    render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport' } as any)}
        ws={ws}
        connected={true}
        isOpen={false}
        quickData={{} as any}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(sessionControlsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true }));
    });
  });

  it('uses saved codex preference as legacy fallback for compact model-less codex-sdk sessions', async () => {
    localStorage.setItem('imcodes-codex-model:deck_sub_sub-card-1', 'gpt-5.5');
    timelineEvents = [{
      type: 'usage.update',
      payload: {
        inputTokens: 166_000,
        cacheTokens: 0,
        contextWindow: 258_400,
        contextWindowSource: 'provider',
      },
    }] as any;

    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'codex-sdk', runtimeType: 'transport' as any } as any)}
        ws={null}
        connected={true}
        isOpen={false}
        quickData={{} as any}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(sessionControlsSpy).toHaveBeenCalled();
    });

    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(props.detectedModel).toBe('gpt-5.5');
    const ctxBar = container.querySelector('.subcard-ctx-bar') as HTMLElement | null;
    expect(ctxBar?.getAttribute('title')).toContain('Context: 166k / 258k (64%)');
    expect(ctxBar?.getAttribute('title')).not.toContain('/ 922k');
  });

  it('passes model metadata to compact controls and computes GPT-5.5 ctx from session metadata when usage omits model', async () => {
    timelineEvents = [{
      type: 'usage.update',
      payload: {
        inputTokens: 100_000,
        cacheTokens: 0,
        contextWindow: 258_400,
        contextWindowSource: 'provider',
      },
    }] as any;

    const { container } = render(
      <SubSessionCard
        sub={makeSubSession({
          type: 'codex-sdk',
          runtimeType: 'transport' as any,
          activeModel: 'gpt-5.5',
          requestedModel: 'gpt-5.5',
          modelDisplay: 'gpt-5.5',
        } as any)}
        ws={null}
        connected={true}
        isOpen={false}
        quickData={{} as any}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(sessionControlsSpy).toHaveBeenCalled();
    });

    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(props.activeSession.activeModel).toBe('gpt-5.5');
    expect(props.activeSession.requestedModel).toBe('gpt-5.5');
    expect(props.detectedModel).toBe('gpt-5.5');

    const ctxBar = container.querySelector('.subcard-ctx-bar') as HTMLElement | null;
    expect(ctxBar?.getAttribute('title')).toContain('Context: 100k / 258k (39%)');
  });

  it('raises the whole card above neighbors while a compact dropdown is open', async () => {
    const { container, getByTestId } = render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
      />,
    );

    const card = container.querySelector('.subcard') as HTMLDivElement;
    expect(card.className).not.toContain('subcard-overlay-open');

    fireEvent.click(getByTestId('session-controls-open-overlay'));
    expect(card.className).toContain('subcard-overlay-open');

    fireEvent.click(getByTestId('session-controls-close-overlay'));
    expect(card.className).not.toContain('subcard-overlay-open');
  });

  it('keeps compact meta controls available inside the card composer', () => {
    render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
      />,
    );

    expect(sessionControlsSpy).toHaveBeenCalled();
    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(props.compact).toBe(true);
    expect(props.hideShortcuts).toBeUndefined();
  });

  it('adds optimistic bubbles for transport sub-session card sends', () => {
    render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport' as any, type: 'claude-code-sdk' } as any)}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
      />,
    );

    const props = sessionControlsSpy.mock.calls.at(-1)?.[0];
    expect(typeof props.onSend).toBe('function');

    props.onSend('deck_sub_x', 'card-typed message', {
      commandId: 'cmd-card-1',
      attachments: [{ kind: 'file', name: 'notes.md' }],
      extra: { mode: 'quick' },
    });

    expect(addOptimisticUserMessageSpy).toHaveBeenCalledWith('card-typed message', 'cmd-card-1', {
      attachments: [{ kind: 'file', name: 'notes.md' }],
      resendExtra: { mode: 'quick' },
    });
  });

  it('keeps a new optimistic bubble visible when retrying a failed transport card send', () => {
    timelineEvents = [{
      eventId: 'failed-send',
      type: 'user.message',
      payload: {
        text: 'retry from card',
        failed: true,
        commandId: 'old-card-cmd',
        _resendExtra: { mode: 'quick' },
        attachments: [{ kind: 'file', name: 'notes.md' }],
      },
    }];
    const ws = { sendSessionCommand: vi.fn() } as any;

    render(
      <SubSessionCard
        sub={makeSubSession({ runtimeType: 'transport' as any, type: 'claude-code-sdk' } as any)}
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        quickData={{ data: [], recordHistory: vi.fn() } as any}
      />,
    );

    const props = chatViewPropsSpy.mock.calls.at(-1)?.[0] as { onResendFailed?: (commandId: string, text: string) => void };
    props.onResendFailed?.('old-card-cmd', 'retry from card');

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_sub_sub-card-1',
      text: 'retry from card',
      mode: 'quick',
    }));
    expect(retryOptimisticMessageSpy).toHaveBeenCalledWith(
      'old-card-cmd',
      expect.any(String),
      'retry from card',
      {
        attachments: [{ kind: 'file', name: 'notes.md' }],
        resendExtra: { mode: 'quick' },
      },
    );
  });

  it('renders sequence number corner badge in subcard header and updates on rerender', () => {
    const view = render(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        sequenceNumber={2}
      />,
    );
    const seq = view.getByTestId('subsession-seq-sub-card-1');
    expect(seq.tagName).toBe('SUP');
    expect(seq.classList.contains('subcard-seq')).toBe(true);
    expect(seq.textContent).toBe('2');
    expect(view.container.querySelector('.subcard-header')?.classList.contains('has-seq')).toBe(true);

    view.rerender(
      <SubSessionCard
        sub={makeSubSession()}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        sequenceNumber={5}
      />,
    );
    expect(view.getByTestId('subsession-seq-sub-card-1').textContent).toBe('5');
  });

  it('renders .incognito class on subcard when sub.incognito is true', () => {
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ incognito: true })}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    const card = view.container.querySelector('.subcard');
    expect(card?.classList.contains('incognito')).toBe(true);
  });

  it('preserves 2-arg cancelSessionViaHttp arity in single-account mode and forwards explicit accountUserId when defined', () => {
    for (const accountUserId of [undefined, null, 'usr-comp'] as const) {
      cancelSessionViaHttpSpy.mockClear();
      const ws = {
        sendSessionCommandUrgent: vi.fn(() => {
          throw new Error('ws disconnected');
        }),
        getExplicitAccountUserId: () => accountUserId,
      };
      const view = render(
        <SubSessionCard
          sub={makeSubSession({ runtimeType: 'transport' as any, type: 'claude-code-sdk', state: 'running' } as any)}
          ws={ws as any}
          serverId="srv-1"
          connected={true}
          isOpen={false}
          onOpen={vi.fn()}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
        />,
      );

      const stopBtn = view.container.querySelector('.subcard-stop-btn') as HTMLButtonElement;
      expect(stopBtn).not.toBeNull();
      fireEvent.click(stopBtn);

      expect(cancelSessionViaHttpSpy).toHaveBeenCalledTimes(1);
      if (accountUserId === undefined) {
        expect(cancelSessionViaHttpSpy.mock.calls[0]).toHaveLength(2);
        expect(cancelSessionViaHttpSpy).toHaveBeenCalledWith('srv-1', expect.objectContaining({ sessionName: 'deck_sub_sub-card-1' }));
      } else {
        expect(cancelSessionViaHttpSpy.mock.calls[0]).toHaveLength(3);
        expect(cancelSessionViaHttpSpy).toHaveBeenCalledWith(
          'srv-1',
          expect.objectContaining({ sessionName: 'deck_sub_sub-card-1' }),
          { accountUserId },
        );
      }
      view.unmount();
    }
  });

  it('keeps shell quick-input enabled when disconnected and queues sends for auto-retry without marking failed', async () => {
    const ws = {
      connected: false,
      targetsServer: (id: string) => id === 'srv-1',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: vi.fn(() => { throw new Error('WebSocket not connected'); }),
      sendSessionCommandUrgent: vi.fn(() => { throw new Error('WebSocket not connected'); }),
      subscribeTransportSession: vi.fn(),
      unsubscribeTransportSession: vi.fn(),
    } as any;
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'shell', runtimeType: 'process' } as any)}
        serverId="srv-1"
        ws={ws}
        connected={false}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    const input = view.container.querySelector('.subcard-input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(false);
    input.value = 'ls -la';
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    expect(input.value).toBe('');
    view.unmount();
    resetReconnectOutboxForTests();
  });

  it('surfaces a visible failed bubble when quick-input hits terminal Message too large or target mismatch', () => {
    resetReconnectOutboxForTests();
    addOptimisticUserMessageSpy.mockClear();
    markOptimisticFailedSpy.mockClear();
    const ws = {
      connected: true,
      targetsServer: (id: string) => id === 'srv-1',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: vi.fn(() => { throw new Error('Message too large'); }),
      sendSessionCommandUrgent: vi.fn(() => { throw new Error('Message too large'); }),
      subscribeTransportSession: vi.fn(),
      unsubscribeTransportSession: vi.fn(),
    } as any;
    const view = render(
      <SubSessionCard
        sub={makeSubSession({ type: 'claude-code', runtimeType: 'process' } as any)}
        serverId="srv-1"
        ws={ws}
        connected={true}
        isOpen={false}
        onOpen={vi.fn()}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    const input = view.container.querySelector('.subcard-input') as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = 'oversized';
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    expect(addOptimisticUserMessageSpy).toHaveBeenCalledWith('oversized', expect.any(String));
    expect(markOptimisticFailedSpy).toHaveBeenCalledWith(expect.any(String), 'Message too large');
    view.unmount();
  });
});
