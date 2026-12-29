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
  __resetChatStarterSkippedForTests,
  buildStarterSeriesPrompt,
  CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY,
  CHAT_STARTER_SKIP_STORAGE_KEY,
  getChatStarterSeriesQuestions,
  isChatStarterSkipped,
  markChatStarterSkipped,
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
          sessionId={props.sessionId}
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

describe('ChatEmptyStarter (3-question AskQuestion onboarding series)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dispatchSessionSendMock.mockReset();
    addOptimisticUserMessageMock.mockReset();
    markOptimisticFailedMock.mockReset();
    scrollToBottomMock.mockReset();
    requestRefreshMock.mockReset();
    __resetStarterPromptSenderStoreForTests();
    __resetChatStarterSkippedForTests();
    nonDevModeState.enabled = false;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders 3-question AskQuestion multi-question series with pager, custom inputs, dev/non-dev defaults, and structured prompt submission', () => {
    const onSelect = vi.fn(() => true);
    const onSkip = vi.fn();

    const { getByTestId, container, rerender } = render(
      <ChatEmptyStarter
        sessionId="srv-1:deck_demo_brain"
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onSkip={onSkip}
      />,
    );

    const card = getByTestId('chat-empty-starter');
    expect(card.tagName).toBe('FORM');
    expect(card.className).toContain('chat-event');
    expect(card.className).toContain('ask-question-timeline-card');
    expect(card.className).toContain('ask-question-timeline-card-interactive');
    expect(card.className).toContain('is-multi-questions');
    expect(card.getAttribute('data-chat-empty')).toBe('true');

    const grid = container.querySelector('.ask-question-timeline-list.ask-questions-grid.is-multi');
    expect(grid).toBeTruthy();
    const counter = container.querySelector('.ask-pager-counter');
    expect(counter?.textContent).toContain('"current":1');
    expect(counter?.textContent).toContain('"total":3');

    const items = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    expect(items).toHaveLength(3);

    const q1Radios = Array.from(items[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const q2Radios = Array.from(items[1]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const q3Radios = Array.from(items[2]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(q1Radios).toHaveLength(4);
    expect(q2Radios).toHaveLength(3);
    expect(q3Radios).toHaveLength(5);

    // Dev defaults: Q1=dev (0), Q2=technical (1), Q3=browser_bing (0).
    expect(q1Radios[0]!.checked).toBe(true);
    expect(q2Radios[0]!.checked).toBe(false);
    expect(q2Radios[1]!.checked).toBe(true);
    expect(q3Radios[0]!.checked).toBe(true);
    expect(items[1]!.textContent).toContain('tone.options.plain.label');
    expect(items[1]!.textContent).toContain('tone.options.technical.label');
    expect(items[1]!.textContent).toContain('tone.options.english.label');
    expect(items[1]!.textContent).not.toContain('balanced');
    expect(items[1]!.textContent).not.toContain('fast');
    expect(items[1]!.textContent).not.toContain('careful');
    expect(items[2]!.textContent).toContain('task_pair_dev.label');

    // Distinct radio group names across all 3 questions.
    expect(q1Radios[0]!.name).not.toBe(q2Radios[0]!.name);
    expect(q2Radios[0]!.name).not.toBe(q3Radios[0]!.name);
    expect(q1Radios[0]!.name).not.toBe(q3Radios[0]!.name);

    // Customize selections + custom inputs (including Q2 name/red-line note) and submit once.
    fireEvent.click(q1Radios[1]!); // ops
    fireEvent.click(q2Radios[2]!); // english
    fireEvent.click(q3Radios[1]!); // desktop_file
    const q1Input = getByTestId('chat-starter-input-role') as HTMLInputElement;
    const q2Input = getByTestId('chat-starter-input-tone') as HTMLInputElement;
    const q3Input = getByTestId('chat-starter-input-demo') as HTMLInputElement;
    fireEvent.input(q1Input, { target: { value: 'Kubernetes clusters' } });
    fireEvent.input(q2Input, { target: { value: 'Call me Boss; no emojis' } });
    fireEvent.input(q3Input, { target: { value: 'add timestamp' } });

    const submitBtn = getByTestId('chat-starter-submit') as HTMLButtonElement;
    expect(submitBtn.className).toContain('ask-btn-submit');
    fireEvent.click(submitBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    const firstPrompt = onSelect.mock.calls[0]![0] as string;
    expect(firstPrompt).toContain('chat_starter.series.prompt_intro');
    expect(firstPrompt).toContain('chat_starter.series.role.options.ops.label');
    expect(firstPrompt).toContain('Kubernetes clusters');
    expect(firstPrompt).toContain('chat_starter.series.tone.options.english.label');
    expect(firstPrompt).toContain('Call me Boss; no emojis');
    expect(firstPrompt).toContain('chat_starter.series.demo.options.desktop_file.action_prompt');
    expect(firstPrompt).toContain('add timestamp');
    expect(firstPrompt).toContain('chat_starter.series.prompt_identity_rule');

    act(() => {
      vi.advanceTimersByTime(650);
    });

    // Switch to non-developer mode: Q1 defaults to office (2), Q2 defaults to plain (0), Q3 task_pair uses non-dev variant.
    rerender(
      <ChatEmptyStarter
        sessionId="srv-1:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSkip={onSkip}
      />,
    );
    const nonDevItems = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    const ndQ1Radios = Array.from(nonDevItems[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const ndQ2Radios = Array.from(nonDevItems[1]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const ndQ3Radios = Array.from(nonDevItems[2]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(ndQ1Radios[2]!.checked).toBe(true);
    expect(ndQ2Radios[0]!.checked).toBe(true);
    expect(ndQ2Radios[1]!.checked).toBe(false);
    expect(nonDevItems[2]!.textContent).toContain('task_pair_non_dev.label');

    // Selecting identity_only sends identity-only instruction with no demo action.
    fireEvent.click(ndQ3Radios[4]!);
    fireEvent.click(submitBtn);
    const identityOnlyPrompt = onSelect.mock.calls[1]![0] as string;
    expect(identityOnlyPrompt).toContain('chat_starter.series.role.options.office.label');
    expect(identityOnlyPrompt).toContain('chat_starter.series.tone.options.plain.label');
    expect(identityOnlyPrompt).toContain('chat_starter.series.demo.options.identity_only.action_prompt');
    expect(identityOnlyPrompt).not.toContain('browser_bing.action_prompt');
    expect(identityOnlyPrompt).not.toContain('desktop_file.action_prompt');

    // Skip button uses ask-btn-cancel and calls onSkip.
    const skipBtn = getByTestId('chat-starter-skip') as HTMLButtonElement;
    expect(skipBtn.className).toContain('ask-btn-cancel');
    fireEvent.click(skipBtn);
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('isolates radio group names across multiple resident empty ChatEmptyStarter instances and guards IME/button Enter', () => {
    const onSelectA = vi.fn(() => true);
    const onSelectB = vi.fn(() => true);
    const onSkipA = vi.fn();

    const { getAllByTestId } = render(
      <>
        <ChatEmptyStarter sessionId="a" nonDeveloperMode={false} onSelectPrompt={onSelectA} onSkip={onSkipA} />
        <ChatEmptyStarter sessionId="b" nonDeveloperMode={false} onSelectPrompt={onSelectB} />
      </>,
    );

    const cards = getAllByTestId('chat-empty-starter');
    const q1A = Array.from(cards[0]!.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    const q1B = Array.from(cards[1]!.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    expect(q1A[0]!.name).not.toBe(q1B[0]!.name);

    fireEvent.click(q1A[1]!);
    fireEvent.click(q1B[3]!);
    expect(q1A[1]!.checked).toBe(true);
    expect(q1B[3]!.checked).toBe(true);

    // IME composition Enter inside input must NOT submit.
    const inputA = cards[0]!.querySelector('[data-testid="chat-starter-input-role"]') as HTMLInputElement;
    fireEvent.keyDown(inputA, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(inputA, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(inputA);
    fireEvent.keyDown(inputA, { key: 'Enter' });
    fireEvent.submit(cards[0]!);
    expect(onSelectA).not.toHaveBeenCalled();

    // Enter on pager button or skip button must NOT submit.
    const nextBtn = cards[0]!.querySelector('.ask-pager-btn.is-next') as HTMLButtonElement;
    const skipBtn = cards[0]!.querySelector('[data-testid="chat-starter-skip"]') as HTMLButtonElement;
    fireEvent.keyDown(nextBtn, { key: 'Enter' });
    fireEvent.keyDown(skipBtn, { key: 'Enter' });
    expect(onSelectA).not.toHaveBeenCalled();

    // After composition ends, normal Enter in input submits.
    fireEvent.compositionEnd(inputA);
    fireEvent.keyDown(inputA, { key: 'Enter' });
    expect(onSelectA).toHaveBeenCalledTimes(1);
    expect(onSelectB).not.toHaveBeenCalled();
  });

  it('prevents double-click duplicate sends, unlocks immediately on false/throw/rejected-promise/false-promise, and keeps Skip enabled while disconnected', async () => {
    const onSelect = vi.fn(() => true);
    const onSkip = vi.fn();
    const { getByTestId, rerender } = render(
      <ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={onSelect} onSkip={onSkip} />,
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

    const returningFalse = vi.fn(() => false);
    rerender(<ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={returningFalse} onSkip={onSkip} />);
    fireEvent.click(submitBtn);
    expect(returningFalse).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(false);

    const throwingSelect = vi.fn(() => {
      throw new Error('sync boom');
    });
    rerender(<ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={throwingSelect} onSkip={onSkip} />);
    fireEvent.click(submitBtn);
    expect(throwingSelect).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(false);

    let resolveFalse!: (val: boolean) => void;
    const asyncFalse = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveFalse = resolve;
    }));
    rerender(<ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={asyncFalse} onSkip={onSkip} />);
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      resolveFalse(false);
    });
    expect(submitBtn.disabled).toBe(false);

    let rejectPromise!: (err: unknown) => void;
    const asyncReject = vi.fn(() => new Promise<boolean>((_resolve, reject) => {
      rejectPromise = reject;
    }));
    rerender(<ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={asyncReject} onSkip={onSkip} />);
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      rejectPromise(new Error('async boom'));
    });
    expect(submitBtn.disabled).toBe(false);

    // Disconnected disables submit, shows hint, AND still allows skipping.
    const disconnectedSelect = vi.fn();
    rerender(
      <ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} disabled={true} onSelectPrompt={disconnectedSelect} onSkip={onSkip} />,
    );
    expect(submitBtn.disabled).toBe(true);
    fireEvent.submit(getByTestId('chat-empty-starter'));
    expect(disconnectedSelect).not.toHaveBeenCalled();
    expect(getByTestId('chat-starter-disconnected').className).toContain('ask-status');

    const skipBtn = getByTestId('chat-starter-skip') as HTMLButtonElement;
    expect(skipBtn.disabled).toBe(false);
    fireEvent.click(skipBtn);
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('scopes skip persistence with buildPaneSessionKey across servers/relays and falls back gracefully when sessionStorage throws', () => {
    const keyA = buildPaneSessionKey('srv_a', 'deck_cd_brain', null);
    const keyB = buildPaneSessionKey('srv_b', 'deck_cd_brain', null);
    const keyRelay = buildPaneSessionKey('srv_a', 'deck_cd_brain', 'https://relay-a.example');

    expect(isChatStarterSkipped(keyA)).toBe(false);
    markChatStarterSkipped(keyA);
    expect(isChatStarterSkipped(keyA)).toBe(true);
    expect(isChatStarterSkipped(keyB)).toBe(false);
    expect(isChatStarterSkipped(keyRelay)).toBe(false);
    expect(JSON.parse(sessionStorage.getItem(CHAT_STARTER_SKIP_STORAGE_KEY) ?? '[]')).toContain(keyA);

    // Storage throwing falls back cleanly to memory.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    expect(() => markChatStarterSkipped(keyB)).not.toThrow();
    expect(isChatStarterSkipped(keyB)).toBe(true);
    expect(isChatStarterSkipped(keyRelay)).toBe(false);
  });

  it('includes Q2-only custom text in buildStarterSeriesPrompt even when all radio selections are empty', () => {
    const questions = getChatStarterSeriesQuestions(false);
    const prompt = buildStarterSeriesPrompt({
      questions,
      selections: [new Set(), new Set(), new Set()],
      texts: ['', 'Call me Alice; avoid emojis', ''],
      t: mockT,
    });
    expect(prompt).toContain('chat_starter.series.tone.header: Call me Alice; avoid emojis');
    expect(prompt).toContain('chat_starter.series.prompt_identity_rule');
    expect(prompt).toContain('chat_starter.series.demo.options.identity_only.action_prompt');
  });

  it('gates SessionPane starter sending across disconnected, HTTP error, immediate unlock on sync throw, relay origin, read-only, and shell sessions', () => {
    const ws = { connected: true } as unknown as WsClient;
    const keyA = buildPaneSessionKey('srv_a', 'deck_demo_brain', 'https://relay-a.example');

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

    expect(invokeStarterPromptSender(keyA, 'Immediate retry after throw')).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(2);
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);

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

  it('maintains exact chat_starter key parity across all 7 locales with pruned legacy card keys and complete 3-question series prompts', () => {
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
    const expectedLeafKeys = new Set<string>([
      'title',
      'disconnected_hint',
      'skip',
      'submit',
      'identity_guided_button',
      'cards.identity.prompt',
      'series.prompt_intro',
      'series.prompt_identity_rule',
      'series.prompt_demo_heading',
    ]);
    for (const nonDev of [false, true]) {
      for (const qDef of getChatStarterSeriesQuestions(nonDev)) {
        expectedLeafKeys.add(qDef.headerKey.replace(/^chat_starter\./, ''));
        expectedLeafKeys.add(qDef.questionKey.replace(/^chat_starter\./, ''));
        for (const opt of qDef.options) {
          expectedLeafKeys.add(opt.labelKey.replace(/^chat_starter\./, ''));
          expectedLeafKeys.add(opt.descKey.replace(/^chat_starter\./, ''));
          if (opt.actionPromptKey) {
            expectedLeafKeys.add(opt.actionPromptKey.replace(/^chat_starter\./, ''));
          }
        }
      }
    }
    const expectedSortedKeys = [...expectedLeafKeys].sort();

    for (const locale of locales) {
      const json = JSON.parse(
        readFileSync(resolve(import.meta.dirname, `../../src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { chat_starter?: Record<string, any> };
      expect(json.chat_starter, `${locale} missing chat_starter`).toBeTruthy();
      const keys = flattenKeys(json.chat_starter!);
      expect(keys, `${locale} key set must match exact live chat_starter keys (zero dead keys)`).toEqual(expectedSortedKeys);
      expect(json.chat_starter!.subtitle, `${locale} still has dead key subtitle`).toBeUndefined();
      expect(json.chat_starter!.series?.style, `${locale} still has obsolete series.style`).toBeUndefined();

      expect(json.chat_starter!.skip, `${locale} missing skip`).toBeTruthy();
      expect(json.chat_starter!.submit, `${locale} missing submit`).toBeTruthy();
      expect(json.chat_starter!.identity_guided_button, `${locale} missing identity_guided_button`).toBeTruthy();
      const identityPrompt = String(json.chat_starter!.cards?.identity?.prompt ?? '');
      expect(identityPrompt, `${locale} missing cards.identity.prompt`).toContain('session_identity_set');
      expect(
        /汇报与审计把关|稽核把關偏好|update\/review style|preferencia de estilo y revisión|предпочтения по стилю и проверке|説明とレビューの好み|설명·검토 선호도/iu.test(identityPrompt),
        `${locale} identity prompt must not ask user to pick review/audit style`,
      ).toBe(false);

      const serialized = JSON.stringify(json.chat_starter);
      expect(forbidden.test(serialized), `${locale} contains forbidden work-report term`).toBe(false);

      const demoOpts = json.chat_starter!.series.demo.options;
      expect(demoOpts.browser_bing.action_prompt).toContain('https://www.bing.com');
      expect(demoOpts.desktop_file.action_prompt).toContain('IM.codes 欢迎体验.md');
      expect(demoOpts.automation.action_prompt).toContain('Deliverables');
      expect(json.chat_starter!.series.prompt_identity_rule).toContain('session_identity_set');
    }
  });
});
