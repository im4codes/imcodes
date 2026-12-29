/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render as preactRender } from 'preact';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { ChatEmptyStarter } from '../../src/components/ChatEmptyStarter.js';
import {
  CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY,
  getChatStarterCards,
} from '../../src/components/chat-starter-prompts.js';

const mockT = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: mockT,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

const dispatchSessionSendMock = vi.fn();
vi.mock('../../src/session-send-transport.js', () => ({
  dispatchSessionSend: (...args: unknown[]) => dispatchSessionSendMock(...args),
}));

const addOptimisticUserMessageMock = vi.fn();
const markOptimisticFailedMock = vi.fn();
const scrollToBottomMock = vi.fn();
const requestRefreshMock = vi.fn();

const useTimelineState = {
  events: [] as Array<Record<string, unknown>>,
  loading: false,
  refreshing: false,
  historyStatus: { state: 'idle', steps: [] },
  loadingOlder: false,
  hasOlderHistory: false,
};

vi.mock('../../src/hooks/useTimeline.js', () => ({
  useTimeline: () => ({
    ...useTimelineState,
    addOptimisticUserMessage: (...args: unknown[]) => addOptimisticUserMessageMock(...args),
    markOptimisticFailed: (...args: unknown[]) => markOptimisticFailedMock(...args),
    removeOptimisticMessage: vi.fn(),
    retryOptimisticMessage: vi.fn(),
    loadOlderEvents: vi.fn(),
    historyGap: null,
    loadMessageContext: vi.fn(),
    loadedTimelineRanges: [],
    forceRefresh: vi.fn(),
  }),
  requestActiveTimelineRefreshAfterUserAction: () => requestRefreshMock(),
}));

const nonDevModeState = { enabled: false };
vi.mock('../../src/hooks/useNonDeveloperMode.js', () => ({
  useNonDeveloperMode: () => ({
    enabled: nonDevModeState.enabled,
    setEnabled: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useExecutionRouting.js', () => ({
  useExecutionRouting: () => ({
    limits: { maxConcurrency: 2 },
    templateSessionName: null,
  }),
}));

vi.mock('../../src/hooks/useExecutionCloneLaunch.js', () => ({
  useExecutionCloneLaunch: () => ({
    state: { phase: 'idle' },
    launch: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/usePendingDaemonModelSwitch.js', () => ({
  usePendingDaemonModelSwitch: (session: unknown) => session,
}));

vi.mock('../../src/hooks/usePendingTaskQuote.js', () => ({
  usePendingTaskQuote: () => [null, vi.fn()],
}));

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: () => <div data-testid="mock-terminal-view" />,
}));

vi.mock('../../src/components/StableSessionControls.js', () => ({
  StableSessionControls: () => <div data-testid="mock-session-controls" />,
}));

vi.mock('../../src/components/UsageFooter.js', () => ({
  UsageFooter: () => <div data-testid="mock-usage-footer" />,
}));

vi.mock('../../src/components/ChatView.js', () => ({
  ChatView: (props: {
    onStarterPrompt?: (prompt: string) => boolean | void;
    starterDisabled?: boolean;
    sessionId?: string | null;
  }) => (
    <div
      data-testid="mock-chat-view"
      data-session-id={props.sessionId ?? ''}
      data-has-starter={props.onStarterPrompt ? 'true' : 'false'}
      data-starter-disabled={props.starterDisabled ? 'true' : 'false'}
    >
      {props.onStarterPrompt && (
        <ChatEmptyStarter
          nonDeveloperMode={nonDevModeState.enabled}
          disabled={props.starterDisabled}
          onSelectPrompt={props.onStarterPrompt}
        />
      )}
    </div>
  ),
}));

import { SessionPane } from '../../src/components/SessionPane.js';
import { buildPaneSessionKey } from '../../src/aggregate-ws-pool.js';
import {
  __resetStarterPromptSenderStoreForTests,
  hasStarterPromptSender,
  invokeStarterPromptSender,
  useHasStarterPromptSender,
} from '../../src/stores/starter-sender-store.js';
import type { SessionInfo } from '../../src/types.js';
import type { WsClient } from '../../src/ws-client.js';

function makeSession(overrides?: Partial<SessionInfo>): SessionInfo {
  return {
    name: 'deck_demo_brain',
    project: 'demo',
    role: 'brain',
    agentType: 'claude-code-sdk',
    state: 'idle',
    ...overrides,
  } as SessionInfo;
}

describe('ChatEmptyStarter (AskQuestion reuse)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dispatchSessionSendMock.mockReset();
    addOptimisticUserMessageMock.mockReset();
    markOptimisticFailedMock.mockReset();
    scrollToBottomMock.mockReset();
    requestRefreshMock.mockReset();
    __resetStarterPromptSenderStoreForTests();
    nonDevModeState.enabled = false;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('reuses AskQuestion timeline card markup, pre-selects recommended card 0, sends selected prompt, and switches card 3 for dev vs non-dev', () => {
    const onSelect = vi.fn(() => true);

    const { getByTestId, container, rerender } = render(
      <ChatEmptyStarter
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
      />,
    );

    const card = getByTestId('chat-empty-starter');
    expect(card.tagName).toBe('FORM');
    expect(card.className).toContain('chat-event');
    expect(card.className).toContain('ask-question-timeline-card');
    expect(card.className).toContain('ask-question-timeline-card-interactive');
    expect(card.getAttribute('data-chat-empty')).toBe('true');

    const options = Array.from(container.querySelectorAll('.ask-question-timeline-option'));
    expect(options).toHaveLength(4);
    const radios = Array.from(container.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(radios).toHaveLength(4);
    expect(radios[0]!.checked).toBe(true);
    expect(radios[1]!.checked).toBe(false);
    expect(options[0]!.className).toContain('ask-option-selected');
    expect(options[2]!.textContent).toContain('task_pair_dev.title');

    // Default submit sends card 0 (recommended identity setup).
    const submitBtn = getByTestId('chat-starter-submit') as HTMLButtonElement;
    expect(submitBtn.className).toContain('ask-btn-submit');
    fireEvent.click(submitBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY);

    act(() => {
      vi.advanceTimersByTime(650);
    });

    // Switch to option 1 (instant local computer action) and submit.
    fireEvent.click(radios[1]!);
    expect(radios[1]!.checked).toBe(true);
    expect(radios[0]!.checked).toBe(false);
    fireEvent.click(submitBtn);
    expect(onSelect).toHaveBeenLastCalledWith('chat_starter.cards.computer.prompt');

    act(() => {
      vi.advanceTimersByTime(650);
    });

    // Switch to non-developer mode -> card 3 updates and preserves selected option.
    rerender(
      <ChatEmptyStarter
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
      />,
    );
    const nonDevOptions = Array.from(container.querySelectorAll('.ask-question-timeline-option'));
    expect(nonDevOptions[2]!.textContent).toContain('task_pair_non_dev.title');
    fireEvent.click(container.querySelectorAll('input[type="radio"]')[2]!);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onSelect).toHaveBeenLastCalledWith('chat_starter.cards.task_pair_non_dev.prompt');
  });

  it('isolates radio group names across multiple resident empty ChatEmptyStarter instances in the same document', () => {
    const onSelectA = vi.fn(() => true);
    const onSelectB = vi.fn(() => true);

    const { getAllByTestId } = render(
      <>
        <ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={onSelectA} />
        <ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={onSelectB} />
      </>,
    );

    const cards = getAllByTestId('chat-empty-starter');
    const radiosA = Array.from(cards[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const radiosB = Array.from(cards[1]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];

    expect(radiosA[0]!.name).toBeTruthy();
    expect(radiosB[0]!.name).toBeTruthy();
    expect(radiosA[0]!.name).not.toBe(radiosB[0]!.name);

    fireEvent.click(radiosA[1]!);
    fireEvent.click(radiosB[3]!);
    expect(radiosA[1]!.checked).toBe(true);
    expect(radiosB[3]!.checked).toBe(true);

    fireEvent.click(cards[0]!.querySelector('[data-testid="chat-starter-submit"]')!);
    fireEvent.click(cards[1]!.querySelector('[data-testid="chat-starter-submit"]')!);
    expect(onSelectA).toHaveBeenCalledWith('chat_starter.cards.computer.prompt');
    expect(onSelectB).toHaveBeenCalledWith('chat_starter.cards.automation.prompt');
  });

  it('prevents double-click duplicate sends, unlocks immediately on false/throw/rejected-promise/false-promise, and respects disconnected state', async () => {
    const onSelect = vi.fn(() => true);
    const { getByTestId, rerender } = render(
      <ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={onSelect} />,
    );

    const submitBtn = getByTestId('chat-starter-submit') as HTMLButtonElement;
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(submitBtn.disabled).toBe(false);

    // Synchronous false unlocks immediately.
    const returningFalse = vi.fn(() => false);
    rerender(<ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={returningFalse} />);
    fireEvent.click(submitBtn);
    expect(returningFalse).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(false);

    // Synchronous throw unlocks immediately.
    const throwingSelect = vi.fn(() => {
      throw new Error('sync boom');
    });
    rerender(<ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={throwingSelect} />);
    fireEvent.click(submitBtn);
    expect(throwingSelect).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(false);

    // Promise resolving to false unlocks immediately without waiting 600ms.
    let resolveFalse!: (val: boolean) => void;
    const asyncFalse = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveFalse = resolve;
    }));
    rerender(<ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={asyncFalse} />);
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      resolveFalse(false);
    });
    expect(submitBtn.disabled).toBe(false);

    // Rejected Promise unlocks immediately without waiting 600ms.
    let rejectPromise!: (err: unknown) => void;
    const asyncReject = vi.fn(() => new Promise<boolean>((_resolve, reject) => {
      rejectPromise = reject;
    }));
    rerender(<ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={asyncReject} />);
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      rejectPromise(new Error('async boom'));
    });
    expect(submitBtn.disabled).toBe(false);

    // Disconnected state disables submit and shows existing .ask-status hint.
    const disconnectedSelect = vi.fn();
    rerender(
      <ChatEmptyStarter nonDeveloperMode={false} disabled={true} onSelectPrompt={disconnectedSelect} />,
    );
    expect(submitBtn.disabled).toBe(true);
    fireEvent.submit(getByTestId('chat-empty-starter'));
    expect(disconnectedSelect).not.toHaveBeenCalled();
    const hint = getByTestId('chat-starter-disconnected');
    expect(hint.className).toContain('ask-status');
  });

  it('gates SessionPane starter sending across disconnected, HTTP error, immediate unlock on sync throw, relay origin, read-only, and shell sessions', () => {
    const ws = { connected: true } as unknown as WsClient;
    const keyA = buildPaneSessionKey('srv_a', 'deck_demo_brain', 'https://relay-a.example');

    // 1. Disconnected main session: starter disabled, sender not registered, no dispatch or bubble.
    const { getByTestId, rerender } = render(
      <SessionPane
        serverId="srv_a"
        serverName="Server A"
        externalRelayOrigin="https://relay-a.example"
        session={makeSession()}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={null}
        connected={false}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={keyA}
        onSettings={vi.fn()}
      />,
    );
    expect(getByTestId('mock-chat-view').getAttribute('data-starter-disabled')).toBe('true');
    expect(hasStarterPromptSender(keyA)).toBe(false);
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(invokeStarterPromptSender(keyA, 'should not send')).toBe(false);
    expect(dispatchSessionSendMock).not.toHaveBeenCalled();
    expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

    // 2. Connected main session with externalRelayOrigin: forwards relay origin and marks async HTTP failure.
    let capturedOnError: ((err: unknown) => void) | undefined;
    dispatchSessionSendMock.mockImplementationOnce((_ws, _srv, _payload, onError) => {
      capturedOnError = onError as (err: unknown) => void;
    });
    rerender(
      <SessionPane
        serverId="srv_a"
        serverName="Server A"
        externalRelayOrigin="https://relay-a.example"
        session={makeSession()}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={keyA}
        onSettings={vi.fn()}
      />,
    );
    expect(hasStarterPromptSender(keyA)).toBe(true);
    expect(invokeStarterPromptSender(keyA, mockT(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY))).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(1);
    expect(dispatchSessionSendMock.mock.calls[0]?.[1]).toBe('srv_a');
    expect(dispatchSessionSendMock.mock.calls[0]?.[2]).toMatchObject({
      sessionName: 'deck_demo_brain',
      text: CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY,
    });
    expect(dispatchSessionSendMock.mock.calls[0]?.[5]).toEqual({ externalRelayOrigin: 'https://relay-a.example' });
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);

    capturedOnError?.(new Error('HTTP 503'));
    expect(markOptimisticFailedMock).toHaveBeenCalledWith(expect.any(String), 'HTTP 503');

    // 3. Synchronous throw adds zero dangling optimistic bubble AND unlocks immediately (no 600ms lock).
    act(() => {
      vi.advanceTimersByTime(650);
    });
    dispatchSessionSendMock.mockClear();
    addOptimisticUserMessageMock.mockClear();
    dispatchSessionSendMock.mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    expect(invokeStarterPromptSender(keyA, 'Retry prompt')).toBe(false);
    expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

    // Immediate retry without advancing timers succeeds right away!
    expect(invokeStarterPromptSender(keyA, 'Immediate retry after throw')).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(2);
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);

    // 4. Read-only share viewer hides starter and clears sender registration.
    rerender(
      <SessionPane
        serverId="srv_a"
        serverName="Server A"
        externalRelayOrigin="https://relay-a.example"
        session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'viewer' } as never })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={keyA}
      />,
    );
    expect(getByTestId('mock-chat-view').getAttribute('data-has-starter')).toBe('false');
    expect(hasStarterPromptSender(keyA)).toBe(false);

    // 5. Shell session hides starter and clears sender registration.
    rerender(
      <SessionPane
        serverId="srv_a"
        serverName="Server A"
        externalRelayOrigin="https://relay-a.example"
        session={makeSession({ agentType: 'shell' })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="terminal"
        quickData={{} as never}
        starterSenderKey={keyA}
      />,
    );
    expect(hasStarterPromptSender(keyA)).toBe(false);
  });

  it('enforces canSharedActorControlSession for revoked, expired, target-unavailable, missing-status, active-participant, owner, and outgoing shares', () => {
    const ws = { connected: true } as unknown as WsClient;
    const key = buildPaneSessionKey('srv_share', 'deck_demo_brain', null);

    // Blocked incoming grants — even with effectiveRole='participant'.
    const blockedStates = [
      { targetKind: 'main', status: 'revoked', effectiveRole: 'participant' },
      { targetKind: 'main', status: 'expired', effectiveRole: 'participant' },
      { targetKind: 'main', status: 'target-unavailable', effectiveRole: 'participant' },
      { targetKind: 'main', effectiveRole: 'participant' },
      { targetKind: 'main', status: 'active', effectiveRole: 'viewer' },
    ];

    const { getByTestId, rerender, unmount } = render(
      <SessionPane
        serverId="srv_share"
        serverName="Shared"
        session={makeSession({ sharedState: blockedStates[0] as never })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={key}
        onSettings={vi.fn()}
      />,
    );

    for (const sharedState of blockedStates) {
      rerender(
        <SessionPane
          serverId="srv_share"
          serverName="Shared"
          session={makeSession({ sharedState: sharedState as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
          onSettings={vi.fn()}
        />,
      );
      expect(getByTestId('mock-chat-view').getAttribute('data-has-starter')).toBe('false');
      expect(hasStarterPromptSender(key)).toBe(false);
      expect(invokeStarterPromptSender(key, 'blocked')).toBe(false);
      expect(dispatchSessionSendMock).not.toHaveBeenCalled();
      expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();
    }

    // Active participant IS allowed, then live downgrade active -> revoked immediately locks it down.
    rerender(
      <SessionPane
        serverId="srv_share"
        serverName="Shared"
        session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={key}
        onSettings={vi.fn()}
      />,
    );
    expect(getByTestId('mock-chat-view').getAttribute('data-has-starter')).toBe('true');
    expect(hasStarterPromptSender(key)).toBe(true);

    rerender(
      <SessionPane
        serverId="srv_share"
        serverName="Shared"
        session={makeSession({ sharedState: { targetKind: 'main', status: 'revoked', effectiveRole: 'participant' } as never })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={key}
        onSettings={vi.fn()}
      />,
    );
    expect(getByTestId('mock-chat-view').getAttribute('data-has-starter')).toBe('false');
    expect(hasStarterPromptSender(key)).toBe(false);
    expect(invokeStarterPromptSender(key, 'after revoke')).toBe(false);
    expect(dispatchSessionSendMock).not.toHaveBeenCalled();

    // Outgoing share (owner sharing their own tab out) stays allowed even if recipient status is revoked/viewer.
    rerender(
      <SessionPane
        serverId="srv_share"
        serverName="Shared"
        session={makeSession({ sharedState: { outgoing: true, status: 'revoked', effectiveRole: 'viewer' } as never })}
        sessions={[makeSession()]}
        subSessions={[]}
        ws={ws}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as never}
        starterSenderKey={key}
        onSettings={vi.fn()}
      />,
    );
    expect(getByTestId('mock-chat-view').getAttribute('data-has-starter')).toBe('true');
    expect(hasStarterPromptSender(key)).toBe(true);
    expect(invokeStarterPromptSender(key, 'owner send')).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(1);

    // Unmount unregisters sender immediately.
    unmount();
    expect(hasStarterPromptSender(key)).toBe(false);
  });

  it('isolates registered starter senders for same-name main sessions across serverId and externalRelayOrigin', () => {
    const wsA = { connected: true } as unknown as WsClient;
    const wsB = { connected: true } as unknown as WsClient;
    const keyA = buildPaneSessionKey('srv_a', 'deck_demo_brain', 'https://relay-a.example');
    const keyB = buildPaneSessionKey('srv_b', 'deck_demo_brain', 'https://relay-b.example');
    expect(keyA).not.toBe(keyB);

    render(
      <>
        <SessionPane
          serverId="srv_a"
          serverName="Server A"
          externalRelayOrigin="https://relay-a.example"
          session={makeSession({ name: 'deck_demo_brain' })}
          sessions={[makeSession({ name: 'deck_demo_brain' })]}
          subSessions={[]}
          ws={wsA}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={keyA}
        />
        <SessionPane
          serverId="srv_b"
          serverName="Server B"
          externalRelayOrigin="https://relay-b.example"
          session={makeSession({ name: 'deck_demo_brain' })}
          sessions={[makeSession({ name: 'deck_demo_brain' })]}
          subSessions={[]}
          ws={wsB}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={keyB}
        />
      </>,
    );

    expect(hasStarterPromptSender(keyA)).toBe(true);
    expect(hasStarterPromptSender(keyB)).toBe(true);

    expect(invokeStarterPromptSender(keyB, 'Hello B')).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(1);
    expect(dispatchSessionSendMock.mock.calls[0]?.[0]).toBe(wsB);
    expect(dispatchSessionSendMock.mock.calls[0]?.[1]).toBe('srv_b');
    expect(dispatchSessionSendMock.mock.calls[0]?.[5]).toEqual({ externalRelayOrigin: 'https://relay-b.example' });
  });

  it('unregisters synchronously at commit via useLayoutEffect before passive effects flush on disconnect and grant revoke', () => {
    const ws = { connected: true } as unknown as WsClient;
    const key = buildPaneSessionKey('srv_race', 'deck_demo_brain', null);
    const paneRoot = document.createElement('div');
    const dialogRoot = document.createElement('div');
    document.body.appendChild(paneRoot);
    document.body.appendChild(dialogRoot);

    const order: string[] = [];
    const onClose = vi.fn(() => order.push('close'));
    const onGuided = () => {
      if (!hasStarterPromptSender(key)) return;
      onClose();
      order.push('send');
      invokeStarterPromptSender(key, mockT(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY));
    };

    function DialogProbe() {
      const available = useHasStarterPromptSender(key);
      if (!available) return null;
      return (
        <button type="button" data-testid="race-guided-btn" onClick={onGuided}>
          guided
        </button>
      );
    }

    try {
      preactRender(
        <SessionPane
          serverId="srv_race"
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
        />,
        paneRoot,
      );
      preactRender(<DialogProbe />, dialogRoot);
      expect(hasStarterPromptSender(key)).toBe(true);
      const btnBeforeDisconnect = dialogRoot.querySelector('[data-testid="race-guided-btn"]') as HTMLButtonElement;
      expect(btnBeforeDisconnect).toBeTruthy();

      preactRender(
        <SessionPane
          serverId="srv_race"
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={false}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
        />,
        paneRoot,
      );
      expect(hasStarterPromptSender(key)).toBe(false);
      btnBeforeDisconnect.click();
      expect(onClose).not.toHaveBeenCalled();
      expect(dispatchSessionSendMock).not.toHaveBeenCalled();
      expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

      preactRender(
        <SessionPane
          serverId="srv_race"
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
        />,
        paneRoot,
      );
      expect(hasStarterPromptSender(key)).toBe(true);

      preactRender(
        <SessionPane
          serverId="srv_race"
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'revoked', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
        />,
        paneRoot,
      );
      expect(hasStarterPromptSender(key)).toBe(false);
      btnBeforeDisconnect.click();
      expect(onClose).not.toHaveBeenCalled();
      expect(dispatchSessionSendMock).not.toHaveBeenCalled();
      expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

      preactRender(
        <SessionPane
          serverId="srv_race"
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={ws}
          connected={true}
          isActive={true}
          viewMode="chat"
          quickData={{} as never}
          starterSenderKey={key}
        />,
        paneRoot,
      );
      expect(hasStarterPromptSender(key)).toBe(true);
      btnBeforeDisconnect.click();
      expect(order).toEqual(['close', 'send']);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(dispatchSessionSendMock).toHaveBeenCalledTimes(1);
      expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);
    } finally {
      preactRender(null, dialogRoot);
      preactRender(null, paneRoot);
      dialogRoot.remove();
      paneRoot.remove();
    }
  });

  it('maintains exact chat_starter key parity across all 7 locales with pruned obsolete keys and intact prompts', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [key, val] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${key}` : key;
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          out.push(...flattenKeys(val as Record<string, unknown>, next));
        } else {
          out.push(next);
        }
      }
      return out.sort();
    };
    const forbidden = /工作汇报|工作報告|work reports?|informe de trabajo|отч[её]т о работе|業務報告|업무 보고/i;
    let enKeys: string[] | null = null;
    for (const locale of locales) {
      const json = JSON.parse(
        readFileSync(resolve(import.meta.dirname, `../../src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { chat_starter?: Record<string, unknown> };
      expect(json.chat_starter, `${locale} missing chat_starter`).toBeTruthy();
      const keys = flattenKeys(json.chat_starter!);
      if (enKeys === null) enKeys = keys;
      expect(keys, `${locale} key mismatch`).toEqual(enKeys);

      expect(json.chat_starter!.identity_guided_button, `${locale} missing identity_guided_button`).toBeTruthy();
      expect(json.chat_starter!.identity_templates, `${locale} still has obsolete identity_templates`).toBeUndefined();
      expect(json.chat_starter!.open_identity_settings, `${locale} still has obsolete open_identity_settings`).toBeUndefined();
      expect(json.chat_starter!.recommended_badge, `${locale} still has obsolete recommended_badge`).toBeUndefined();

      const serialized = JSON.stringify(json.chat_starter);
      expect(forbidden.test(serialized), `${locale} contains forbidden work-report term`).toBe(false);

      const cards = json.chat_starter!.cards as Record<string, { prompt: string }>;
      expect(cards.computer.prompt).toContain('ask_question');
      expect(cards.computer.prompt).toContain('https://www.bing.com');
      expect(cards.computer.prompt).toContain('IM.codes 欢迎体验.md');
      expect(cards.identity.prompt).toContain('ask_question');
      expect(cards.identity.prompt).toContain('session_identity_set');
      expect(cards.automation.prompt).toContain('ask_question');
      expect(cards.automation.prompt).toContain('Deliverables');
      expect(getChatStarterCards(false)).toHaveLength(4);
    }
  });
});
