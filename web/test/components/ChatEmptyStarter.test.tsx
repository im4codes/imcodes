/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render as preactRender } from 'preact';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { ChatEmptyStarter } from '../../src/components/ChatEmptyStarter.js';
import { IdentityQuickTemplates } from '../../src/components/IdentityQuickTemplates.js';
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
    onOpenIdentitySettings?: () => void;
    starterDisabled?: boolean;
    sessionId?: string | null;
  }) => (
    <div
      data-testid="mock-chat-view"
      data-session-id={props.sessionId ?? ''}
      data-has-starter={props.onStarterPrompt ? 'true' : 'false'}
      data-has-identity-link={props.onOpenIdentitySettings ? 'true' : 'false'}
      data-starter-disabled={props.starterDisabled ? 'true' : 'false'}
    >
      {props.onStarterPrompt && (
        <ChatEmptyStarter
          nonDeveloperMode={nonDevModeState.enabled}
          disabled={props.starterDisabled}
          onSelectPrompt={props.onStarterPrompt}
          onOpenIdentitySettings={props.onOpenIdentitySettings}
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

describe('ChatEmptyStarter & IdentityQuickTemplates', () => {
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

  it('renders 4 starter cards with featured card 1, dev/non-dev card 3 variants, and conditional identity link', () => {
    const onSelect = vi.fn();
    const onOpenIdentity = vi.fn();

    const { getByTestId, queryByTestId, rerender } = render(
      <ChatEmptyStarter
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onOpenIdentitySettings={onOpenIdentity}
      />,
    );

    const card1 = getByTestId('chat-starter-card-identity');
    expect(card1.className).toContain('is-featured');
    expect(getByTestId('chat-starter-card-computer')).toBeTruthy();
    expect(getByTestId('chat-starter-card-task_pair').textContent).toContain('task_pair_dev.title');
    expect(getByTestId('chat-starter-card-automation')).toBeTruthy();

    fireEvent.click(getByTestId('chat-starter-open-identity'));
    expect(onOpenIdentity).toHaveBeenCalledTimes(1);

    rerender(
      <ChatEmptyStarter
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onOpenIdentitySettings={onOpenIdentity}
      />,
    );
    expect(getByTestId('chat-starter-card-task_pair').textContent).toContain('task_pair_non_dev.title');
    expect(queryByTestId('chat-starter-open-identity')).toBeNull();
  });

  it('prevents double-click duplicate sends and respects disconnected disabled state', () => {
    const onSelect = vi.fn(() => true);
    const { getByTestId, rerender } = render(
      <ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={onSelect} />,
    );

    const card1 = getByTestId('chat-starter-card-identity') as HTMLButtonElement;
    fireEvent.click(card1);
    fireEvent.click(card1);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY);
    expect(card1.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(card1.disabled).toBe(false);

    // Synchronous false unlocks immediately without leaving the button stuck.
    const failingSelect = vi.fn(() => false);
    rerender(<ChatEmptyStarter nonDeveloperMode={false} onSelectPrompt={failingSelect} />);
    const card2 = getByTestId('chat-starter-card-computer') as HTMLButtonElement;
    fireEvent.click(card2);
    expect(failingSelect).toHaveBeenCalledTimes(1);
    expect(card2.disabled).toBe(false);

    // Disconnected state disables every card and shows hint.
    const disconnectedSelect = vi.fn();
    rerender(
      <ChatEmptyStarter nonDeveloperMode={false} disabled={true} onSelectPrompt={disconnectedSelect} />,
    );
    for (const def of getChatStarterCards(false)) {
      const btn = getByTestId(`chat-starter-card-${def.id}`) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      fireEvent.click(btn);
    }
    expect(disconnectedSelect).not.toHaveBeenCalled();
    expect(getByTestId('chat-starter-disconnected')).toBeTruthy();
  });

  it('renders IdentityQuickTemplates with 3 chips and optional guided setup button', () => {
    const onInsert = vi.fn();
    const onGuided = vi.fn();
    const { getByTestId, queryByTestId, rerender } = render(
      <IdentityQuickTemplates onInsertTemplate={onInsert} />,
    );
    expect(queryByTestId('identity-guided-setup-btn')).toBeNull();
    fireEvent.click(getByTestId('identity-template-concise'));
    fireEvent.click(getByTestId('identity-template-split_audit'));
    fireEvent.click(getByTestId('identity-template-deliverables'));
    expect(onInsert).toHaveBeenCalledTimes(3);

    rerender(<IdentityQuickTemplates onInsertTemplate={onInsert} onGuidedSetup={onGuided} />);
    fireEvent.click(getByTestId('identity-guided-setup-btn'));
    expect(onGuided).toHaveBeenCalledTimes(1);
  });

  it('gates SessionPane starter sending across disconnected, HTTP error, throw, relay origin, read-only, and shell sessions', () => {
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
    fireEvent.click(getByTestId('chat-starter-card-identity'));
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

    // 3. Synchronous throw adds zero dangling optimistic bubble.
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
      expect(getByTestId('mock-chat-view').getAttribute('data-has-identity-link')).toBe('false');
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
    expect(getByTestId('mock-chat-view').getAttribute('data-has-identity-link')).toBe('true');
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
    expect(getByTestId('mock-chat-view').getAttribute('data-has-identity-link')).toBe('true');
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

    // Minimal dialog stand-in subscribed directly to the real store hook (no act wrapping).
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
      // 1. Mount connected active participant pane + open dialog.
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

      // 2. Commit disconnect via native preact.render (NO act flushing passive effects).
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
      // Store must already be unregistered synchronously before any passive effect runs.
      expect(hasStarterPromptSender(key)).toBe(false);
      btnBeforeDisconnect.click();
      expect(onClose).not.toHaveBeenCalled();
      expect(dispatchSessionSendMock).not.toHaveBeenCalled();
      expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

      // 3. Reconnect, then commit active -> revoked via native preact.render.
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

      // 4. Restore active + connected -> button works, closes first then sends ONCE.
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

  it('maintains exact chat_starter key parity across all 7 locales with instant computer action and zero work-report wording', () => {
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
    }
  });
});
