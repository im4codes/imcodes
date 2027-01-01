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
  buildGuidedIdentityPrompt,
  buildStarterSeriesPrompt,
  CHAT_STARTER_FEATURES_FOLLOWUP_KEY,
  CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY,
  CHAT_STARTER_SKIP_STORAGE_KEY,
  getChatStarterSeriesQuestions,
  isChatStarterSkipped,
  markChatStarterSkipped,
} from '../../src/components/chat-starter-prompts.js';
import {
  HIDDEN_PROMPT_DIRECTIVES_END,
  HIDDEN_PROMPT_DIRECTIVES_START,
} from '@shared/hidden-prompt-directives.js';
import { parseTimelineDisplayText } from '../../src/timeline-display-text.js';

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

  it('renders 3-question AskQuestion onboarding across 2 steps with pager reset, Back/Next preservation, dev/non-dev defaults, and single combined prompt submission', () => {
    const onSelect = vi.fn(() => true);
    const onSkip = vi.fn();

    const { getByTestId, queryByTestId, container, rerender } = render(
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
    expect(card.getAttribute('data-starter-step')).toBe('1');

    // Step 1 shows step indicator (1/2) and mobile pager (1/2) across ONLY Q1 + Q2.
    const stepIndicator = getByTestId('chat-starter-step-indicator');
    expect(stepIndicator.textContent).toContain('chat_starter.step_indicator');
    expect(stepIndicator.textContent).toContain('"current":1');
    expect(stepIndicator.textContent).toContain('"total":2');

    const grid = container.querySelector('.ask-question-timeline-list.ask-questions-grid.is-multi');
    expect(grid).toBeTruthy();
    const pagerCounter = container.querySelector('.ask-question-pager .ask-pager-counter');
    expect(pagerCounter?.textContent).toContain('"current":1');
    expect(pagerCounter?.textContent).toContain('"total":2');
    expect(queryByTestId('chat-starter-submit')).toBeNull();
    expect(queryByTestId('chat-starter-back')).toBeNull();
    expect(container.querySelector('[data-starter-question="demo"]')).toBeNull();

    const items = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    expect(items).toHaveLength(2);

    const q1Radios = Array.from(items[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const q2Radios = Array.from(items[1]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(q1Radios).toHaveLength(4);
    expect(q2Radios).toHaveLength(3);

    // Dev defaults: Q1=dev (0), Q2=technical (1).
    expect(q1Radios[0]!.checked).toBe(true);
    expect(q2Radios[0]!.checked).toBe(false);
    expect(q2Radios[1]!.checked).toBe(true);
    expect(items[1]!.textContent).toContain('tone.options.plain.label');
    expect(items[1]!.textContent).toContain('tone.options.technical.label');
    expect(items[1]!.textContent).toContain('tone.options.english.label');
    expect(items[1]!.textContent).not.toContain('balanced');
    expect(items[1]!.textContent).not.toContain('fast');
    expect(items[1]!.textContent).not.toContain('careful');
    expect(q1Radios[0]!.name).not.toBe(q2Radios[0]!.name);

    // Customize Q1 + Q2 + advance pager to Q2 on mobile, then click Next -> Step 2.
    fireEvent.click(q1Radios[1]!); // ops
    fireEvent.click(q2Radios[2]!); // english
    const q1Input = getByTestId('chat-starter-input-role') as HTMLInputElement;
    const q2Input = getByTestId('chat-starter-input-tone') as HTMLInputElement;
    fireEvent.input(q1Input, { target: { value: 'Kubernetes clusters' } });
    fireEvent.input(q2Input, { target: { value: 'Call me Boss; no emojis' } });
    const q1RadioName = q1Radios[0]!.name;
    const q2RadioName = q2Radios[0]!.name;
    fireEvent.click(container.querySelector('.ask-question-pager .ask-pager-btn.is-next') as HTMLButtonElement);
    expect(grid?.getAttribute('data-active-index')).toBe('1');

    const nextBtn = getByTestId('chat-starter-next') as HTMLButtonElement;
    expect(nextBtn.type).toBe('button');
    expect(nextBtn.className).toContain('ask-btn-submit');
    fireEvent.click(nextBtn);

    // Step 2 renders ONLY Q3 in single-question layout with NO is-multi grid and NO inner 1/1 pager.
    expect(card.getAttribute('data-starter-step')).toBe('2');
    expect(card.className).not.toContain('is-multi-questions');
    expect(container.querySelector('.ask-questions-grid.is-multi')).toBeNull();
    expect(container.querySelector('.ask-question-pager')).toBeNull();
    expect(queryByTestId('chat-starter-next')).toBeNull();
    expect(getByTestId('chat-starter-step-indicator').textContent).toContain('"current":2');
    expect(getByTestId('chat-starter-step-indicator').textContent).toContain('"total":2');
    expect(container.querySelector('[data-starter-question="role"]')).toBeNull();
    expect(container.querySelector('[data-starter-question="tone"]')).toBeNull();

    const step2Items = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    expect(step2Items).toHaveLength(1);
    const q3Radios = Array.from(step2Items[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(q3Radios).toHaveLength(5);
    expect(q3Radios[0]!.checked).toBe(true);
    expect(step2Items[0]!.textContent).toContain('task_pair_dev.label');
    expect(q3Radios[0]!.name).not.toBe(q1RadioName);
    expect(q3Radios[0]!.name).not.toBe(q2RadioName);

    fireEvent.click(q3Radios[1]!); // desktop_file
    const q3Input = getByTestId('chat-starter-input-demo') as HTMLInputElement;
    fireEvent.input(q3Input, { target: { value: 'add timestamp' } });

    // Back -> Step 1 preserves Q1 + Q2 and resets mobile pager back to index 0 (Q1).
    const backBtn = getByTestId('chat-starter-back') as HTMLButtonElement;
    expect(backBtn.type).toBe('button');
    expect(backBtn.className).toContain('ask-btn-cancel');
    fireEvent.click(backBtn);
    expect(card.getAttribute('data-starter-step')).toBe('1');
    expect(container.querySelector('.ask-question-timeline-list.ask-questions-grid.is-multi')?.getAttribute('data-active-index')).toBe('0');
    const backQ1Radios = Array.from(container.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    const backQ2Radios = Array.from(container.querySelectorAll('[data-starter-question="tone"] input[type="radio"]')) as HTMLInputElement[];
    expect(backQ1Radios[1]!.checked).toBe(true);
    expect(backQ2Radios[2]!.checked).toBe(true);
    expect((getByTestId('chat-starter-input-role') as HTMLInputElement).value).toBe('Kubernetes clusters');
    expect((getByTestId('chat-starter-input-tone') as HTMLInputElement).value).toBe('Call me Boss; no emojis');

    // Return Next -> Step 2 preserves Q3 selection + custom text.
    fireEvent.click(getByTestId('chat-starter-next'));
    const resumedQ3Radios = Array.from(container.querySelectorAll('[data-starter-question="demo"] input[type="radio"]')) as HTMLInputElement[];
    expect(resumedQ3Radios[1]!.checked).toBe(true);
    expect((getByTestId('chat-starter-input-demo') as HTMLInputElement).value).toBe('add timestamp');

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
    expect(firstPrompt).toContain('chat_starter.series.demo.options.desktop_file.label');
    expect(firstPrompt).toContain('add timestamp');
    expect(firstPrompt).toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(firstPrompt).toContain('chat_starter.series.prompt_identity_rule');
    expect(firstPrompt).toContain('chat_starter.series.prompt_demo_heading');
    expect(firstPrompt).toContain('chat_starter.series.demo.options.desktop_file.action_prompt');
    expect(firstPrompt).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    const visibleFirst = parseTimelineDisplayText(firstPrompt);
    expect(visibleFirst).toContain('chat_starter.series.prompt_intro');
    expect(visibleFirst).toContain('chat_starter.series.demo.options.desktop_file.label');
    expect(visibleFirst).toContain('add timestamp');
    expect(visibleFirst).not.toContain('prompt_identity_rule');
    expect(visibleFirst).not.toContain('prompt_demo_heading');
    expect(visibleFirst).not.toContain('desktop_file.action_prompt');
    expect(visibleFirst).not.toContain('prompt_features_followup');
    expect(visibleFirst).not.toContain(HIDDEN_PROMPT_DIRECTIVES_START);

    act(() => {
      vi.advanceTimersByTime(650);
    });

    // External switch to non-developer mode resets cleanly back to Step 1 with non-dev defaults.
    rerender(
      <ChatEmptyStarter
        sessionId="srv-1:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSkip={onSkip}
      />,
    );
    expect(card.getAttribute('data-starter-step')).toBe('1');
    const nonDevItems = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    expect(nonDevItems).toHaveLength(2);
    const ndQ1Radios = Array.from(nonDevItems[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    const ndQ2Radios = Array.from(nonDevItems[1]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(ndQ1Radios[2]!.checked).toBe(true);
    expect(ndQ2Radios[0]!.checked).toBe(true);
    expect(ndQ2Radios[1]!.checked).toBe(false);

    // Advance to Step 2 and verify Q3 task_pair uses non-dev variant.
    fireEvent.click(getByTestId('chat-starter-next'));
    const ndStep2Items = Array.from(container.querySelectorAll('.ask-question-timeline-item'));
    const ndQ3Radios = Array.from(ndStep2Items[0]!.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(ndStep2Items[0]!.textContent).toContain('task_pair_non_dev.label');

    // Selecting identity_only STILL sends to AI so the LLM saves user identity via MCP session_identity_set.
    fireEvent.click(ndQ3Radios[4]!);
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(onSelect).toHaveBeenCalledTimes(2);
    const secondPrompt = onSelect.mock.calls[1]![0] as string;
    expect(secondPrompt).toContain('chat_starter.series.prompt_identity_rule');
    expect(secondPrompt).toContain('chat_starter.series.demo.options.identity_only.action_prompt');
    expect(secondPrompt).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    const visibleSecond = parseTimelineDisplayText(secondPrompt);
    expect(visibleSecond).toContain('chat_starter.series.role.options.office.label');
    expect(visibleSecond).toContain('chat_starter.series.demo.options.identity_only.label');
    expect(visibleSecond).not.toContain('prompt_identity_rule');
    expect(visibleSecond).not.toContain('identity_only.action_prompt');
    expect(visibleSecond).not.toContain('prompt_features_followup');
    expect(visibleSecond).not.toContain(HIDDEN_PROMPT_DIRECTIVES_START);

    // Skip button uses ask-btn-cancel and calls onSkip.
    const skipBtn = getByTestId('chat-starter-skip') as HTMLButtonElement;
    expect(skipBtn.className).toContain('ask-btn-cancel');
    fireEvent.click(skipBtn);
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('enables Developer Mode when Q1 selects dev in non-developer mode, handles async failure with retry, and cancels stale callbacks on skip/disconnect/unmount', async () => {
    const onSelect = vi.fn(() => true);
    const onSkip = vi.fn();
    let rejectDevMode!: (err: unknown) => void;
    const failingSetNonDev = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectDevMode = reject;
    }));

    const { getByTestId, queryByTestId, rerender, unmount } = render(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={failingSetNonDev}
        onSkip={onSkip}
      />,
    );

    // Default office on Step 1 -> Next -> Submit does NOT call setNonDeveloperMode(false).
    fireEvent.click(getByTestId('chat-starter-next'));
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(failingSetNonDev).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(650);
    });

    // Go back, select Q1=dev, advance to Step 2, submit -> rejection shows alert on Step 2 and unlocks Back/Submit for retry.
    fireEvent.click(getByTestId('chat-starter-back'));
    const q1Radios = Array.from(document.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    fireEvent.click(q1Radios[0]!);
    fireEvent.click(getByTestId('chat-starter-next'));
    const submitBtn = getByTestId('chat-starter-submit') as HTMLButtonElement;
    const backBtn = getByTestId('chat-starter-back') as HTMLButtonElement;
    fireEvent.click(submitBtn);
    expect(failingSetNonDev).toHaveBeenCalledWith(false);
    expect(submitBtn.disabled).toBe(true);
    expect(backBtn.disabled).toBe(true);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => {
      rejectDevMode(new Error('pref write 500'));
    });
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('2');
    expect(getByTestId('chat-starter-error').textContent).toContain('dev_mode_save_failed');
    expect(getByTestId('chat-starter-error').textContent).toContain('pref write 500');
    expect(submitBtn.disabled).toBe(false);
    expect(backBtn.disabled).toBe(false);
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Retry while pending -> Skip cancels stale callback.
    let resolveSkipped!: () => void;
    const pendingSetNonDev1 = vi.fn(() => new Promise<void>((resolve) => { resolveSkipped = resolve; }));
    rerender(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={pendingSetNonDev1}
        onSkip={onSkip}
      />,
    );
    fireEvent.click(submitBtn);
    expect(pendingSetNonDev1).toHaveBeenCalledTimes(1);
    expect(getByTestId('chat-starter-back').hasAttribute('disabled')).toBe(true);
    expect((getByTestId('chat-starter-skip') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(getByTestId('chat-starter-skip'));
    expect(onSkip).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSkipped();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Pending -> disconnect cancels stale callback even after reconnect.
    let resolveDisconnected!: () => void;
    const pendingSetNonDev2 = vi.fn(() => new Promise<void>((resolve) => { resolveDisconnected = resolve; }));
    rerender(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        disabled={false}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={pendingSetNonDev2}
        onSkip={onSkip}
      />,
    );
    fireEvent.click(submitBtn);
    rerender(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        disabled={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={pendingSetNonDev2}
        onSkip={onSkip}
      />,
    );
    rerender(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        disabled={false}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={pendingSetNonDev2}
        onSkip={onSkip}
      />,
    );
    await act(async () => {
      resolveDisconnected();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Pending -> unmount cancels stale callback.
    let resolveUnmounted!: () => void;
    const pendingSetNonDev3 = vi.fn(() => new Promise<void>((resolve) => { resolveUnmounted = resolve; }));
    rerender(
      <ChatEmptyStarter
        sessionId="srv-dev:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={pendingSetNonDev3}
        onSkip={onSkip}
      />,
    );
    fireEvent.click(submitBtn);
    unmount();
    await act(async () => {
      resolveUnmounted();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Success path calls onSetNonDeveloperMode(false) and dispatches prompt.
    let resolveOk!: () => void;
    const okSetNonDev = vi.fn(() => new Promise<void>((resolve) => { resolveOk = resolve; }));
    const view2 = render(
      <ChatEmptyStarter
        sessionId="srv-dev-ok:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={okSetNonDev}
      />,
    );
    const q1RadiosOk = Array.from(view2.container.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    fireEvent.click(q1RadiosOk[0]!);
    fireEvent.click(view2.getByTestId('chat-starter-next'));
    fireEvent.click(view2.getByTestId('chat-starter-submit'));
    expect(okSetNonDev).toHaveBeenCalledWith(false);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveOk();
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('preserves Step 2 and Q1/Q2/Q3 answers and retries dev-mode save across synchronous optimistic nonDeveloperMode true -> false re-render', async () => {
    const onSelect = vi.fn(() => true);
    let rejectAttempt1!: (err: unknown) => void;
    let resolveAttempt2!: () => void;
    let callCount = 0;
    const setNonDevMock = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectAttempt1 = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveAttempt2 = resolve;
      });
    });

    const { getByTestId, rerender } = render(
      <ChatEmptyStarter
        sessionId="srv-opt:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={setNonDevMock}
      />,
    );

    const q1Radios = Array.from(document.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    const q2Radios = Array.from(document.querySelectorAll('[data-starter-question="tone"] input[type="radio"]')) as HTMLInputElement[];
    const toneInput = getByTestId('chat-starter-input-tone') as HTMLInputElement;

    // Choose dev + plain + custom name on Step 1, then advance to Step 2 and choose identity_only.
    fireEvent.click(q1Radios[0]!); // dev
    fireEvent.click(q2Radios[0]!); // plain
    fireEvent.input(toneInput, { target: { value: 'Call me Alice' } });
    fireEvent.click(getByTestId('chat-starter-next'));
    const q3Radios = Array.from(document.querySelectorAll('[data-starter-question="demo"] input[type="radio"]')) as HTMLInputElement[];
    fireEvent.click(q3Radios[4]!); // identity_only

    // Submit 1 -> simulate real usePref optimistic mutate flipping nonDeveloperMode true -> false immediately.
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(setNonDevMock).toHaveBeenCalledTimes(1);
    expect(setNonDevMock).toHaveBeenCalledWith(false);
    rerender(
      <ChatEmptyStarter
        sessionId="srv-opt:deck_demo_brain"
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={setNonDevMock}
      />,
    );

    // Reject attempt 1 while prop stays optimistically false (no confirmed rollback value case).
    await act(async () => {
      rejectAttempt1(new Error('pref write 500'));
    });
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('2');
    expect(getByTestId('chat-starter-error').textContent).toContain('dev_mode_save_failed');
    expect(onSelect).not.toHaveBeenCalled();

    // User's original Step 2 + Step 1 answers must still be intact (not reset to Step 1 / technical + browser_bing).
    const afterQ3 = Array.from(document.querySelectorAll('[data-starter-question="demo"] input[type="radio"]')) as HTMLInputElement[];
    expect(afterQ3[4]!.checked).toBe(true);
    fireEvent.click(getByTestId('chat-starter-back'));
    const afterQ1 = Array.from(document.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    const afterQ2 = Array.from(document.querySelectorAll('[data-starter-question="tone"] input[type="radio"]')) as HTMLInputElement[];
    expect(afterQ1[0]!.checked).toBe(true);
    expect(afterQ2[0]!.checked).toBe(true);
    expect((getByTestId('chat-starter-input-tone') as HTMLInputElement).value).toBe('Call me Alice');
    fireEvent.click(getByTestId('chat-starter-next'));
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('2');

    // Retry submit while prop is still optimistically false -> MUST retry onSetNonDeveloperMode(false) and send 0 prompts before success.
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(setNonDevMock).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();

    // Resolve retry -> sends exactly 1 message with original dev + plain + custom name + identity_only (NO browser_bing).
    await act(async () => {
      resolveAttempt2();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    const sentPrompt = onSelect.mock.calls[0]![0] as string;
    expect(sentPrompt).toContain('chat_starter.series.role.options.dev.label');
    expect(sentPrompt).toContain('chat_starter.series.tone.options.plain.label');
    expect(sentPrompt).toContain('Call me Alice');
    expect(sentPrompt).toContain('chat_starter.series.demo.options.identity_only.label');
    expect(sentPrompt).toContain('chat_starter.series.demo.options.identity_only.action_prompt');
    expect(sentPrompt).not.toContain('browser_bing');
    expect(sentPrompt).not.toContain('technical');
    expect(parseTimelineDisplayText(sentPrompt)).not.toContain('prompt_identity_rule');

    // Switching sessionId clears the anchor, resets back to Step 1, and loads fresh real nonDeveloperMode defaults.
    rerender(
      <ChatEmptyStarter
        sessionId="srv-opt:deck_other_brain"
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={setNonDevMock}
      />,
    );
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('1');
    const otherQ2 = Array.from(document.querySelectorAll('[data-starter-question="tone"] input[type="radio"]')) as HTMLInputElement[];
    expect(otherQ2[1]!.checked).toBe(true); // dev default technical
  });

  it('does not redundantly re-save dev mode when onSelectPrompt returns false after dev-mode save already succeeded', async () => {
    const onSelect = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    let resolveDev!: () => void;
    const setNonDevMock = vi.fn(() => new Promise<void>((resolve) => { resolveDev = resolve; }));

    const { getByTestId, rerender } = render(
      <ChatEmptyStarter
        sessionId="srv-send-retry:deck_demo_brain"
        nonDeveloperMode={true}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={setNonDevMock}
      />,
    );

    const q1Radios = Array.from(document.querySelectorAll('[data-starter-question="role"] input[type="radio"]')) as HTMLInputElement[];
    fireEvent.click(q1Radios[0]!); // dev
    fireEvent.click(getByTestId('chat-starter-next'));
    const q3Radios = Array.from(document.querySelectorAll('[data-starter-question="demo"] input[type="radio"]')) as HTMLInputElement[];
    fireEvent.click(q3Radios[4]!); // identity_only
    fireEvent.click(getByTestId('chat-starter-submit'));
    rerender(
      <ChatEmptyStarter
        sessionId="srv-send-retry:deck_demo_brain"
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onSetNonDeveloperMode={setNonDevMock}
      />,
    );
    await act(async () => { resolveDev(); });
    expect(setNonDevMock).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Answers remain intact and retrying the failed send does NOT re-call onSetNonDeveloperMode.
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(setNonDevMock).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect.mock.calls[1]![0]).toContain('identity_only.action_prompt');
    expect(onSelect.mock.calls[1]![0]).not.toContain('browser_bing');
  });

  it('isolates radio group names across multiple resident empty ChatEmptyStarter instances and guards IME/button Enter across both steps', () => {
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

    // IME composition Enter inside Step 1 input must NOT advance or submit.
    const inputA = cards[0]!.querySelector('[data-testid="chat-starter-input-role"]') as HTMLInputElement;
    fireEvent.keyDown(inputA, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(inputA, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(inputA);
    fireEvent.keyDown(inputA, { key: 'Enter' });
    fireEvent.submit(cards[0]!);
    expect(cards[0]!.getAttribute('data-starter-step')).toBe('1');
    expect(onSelectA).not.toHaveBeenCalled();

    // Enter on pager button, skip button, or next button must NOT advance or submit via form handler.
    const pagerNextBtn = cards[0]!.querySelector('.ask-pager-btn.is-next') as HTMLButtonElement;
    const skipBtn = cards[0]!.querySelector('[data-testid="chat-starter-skip"]') as HTMLButtonElement;
    const nextBtn = cards[0]!.querySelector('[data-testid="chat-starter-next"]') as HTMLButtonElement;
    fireEvent.keyDown(pagerNextBtn, { key: 'Enter' });
    fireEvent.keyDown(skipBtn, { key: 'Enter' });
    fireEvent.keyDown(nextBtn, { key: 'Enter' });
    expect(cards[0]!.getAttribute('data-starter-step')).toBe('1');
    expect(onSelectA).not.toHaveBeenCalled();

    // After composition ends, normal Enter on Step 1 advances to Step 2 WITHOUT submitting.
    fireEvent.compositionEnd(inputA);
    fireEvent.keyDown(inputA, { key: 'Enter' });
    expect(cards[0]!.getAttribute('data-starter-step')).toBe('2');
    expect(cards[1]!.getAttribute('data-starter-step')).toBe('1');
    expect(onSelectA).not.toHaveBeenCalled();

    // IME composition Enter inside Step 2 input must NOT submit.
    const demoInputA = cards[0]!.querySelector('[data-testid="chat-starter-input-demo"]') as HTMLInputElement;
    fireEvent.keyDown(demoInputA, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(demoInputA, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(demoInputA);
    fireEvent.keyDown(demoInputA, { key: 'Enter' });
    fireEvent.submit(cards[0]!);
    expect(onSelectA).not.toHaveBeenCalled();

    // After composition ends, normal Enter on Step 2 submits once.
    fireEvent.compositionEnd(demoInputA);
    fireEvent.keyDown(demoInputA, { key: 'Enter' });
    expect(onSelectA).toHaveBeenCalledTimes(1);
    expect(onSelectB).not.toHaveBeenCalled();
  });

  it('prevents double-click duplicate sends, unlocks immediately on false/throw/rejected-promise/false-promise, and keeps Skip enabled while disconnected', async () => {
    const onSelect = vi.fn(() => true);
    const onSkip = vi.fn();
    const { getByTestId, rerender } = render(
      <ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} onSelectPrompt={onSelect} onSkip={onSkip} />,
    );

    // Disconnected on Step 1 disables Next, shows hint, AND still allows skipping.
    rerender(
      <ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} disabled={true} onSelectPrompt={onSelect} onSkip={onSkip} />,
    );
    expect((getByTestId('chat-starter-next') as HTMLButtonElement).disabled).toBe(true);
    expect(getByTestId('chat-starter-disconnected').className).toContain('ask-status');
    fireEvent.submit(getByTestId('chat-empty-starter'));
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('1');
    expect((getByTestId('chat-starter-skip') as HTMLButtonElement).disabled).toBe(false);

    // Reconnect -> advance to Step 2.
    rerender(
      <ChatEmptyStarter sessionId="s1" nonDeveloperMode={false} disabled={false} onSelectPrompt={onSelect} onSkip={onSkip} />,
    );
    fireEvent.click(getByTestId('chat-starter-next'));

    const submitBtn = getByTestId('chat-starter-submit') as HTMLButtonElement;
    const backBtn = getByTestId('chat-starter-back') as HTMLButtonElement;
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(true);
    expect(backBtn.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(submitBtn.disabled).toBe(false);
    expect(backBtn.disabled).toBe(false);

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

    // Disconnected on Step 2 disables submit, shows hint, AND still allows skipping.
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

  it('includes hidden identity_rule for identity_only when Q1/Q2 answered and omits it when Q1/Q2 are empty, while always appending hidden features_followup', () => {
    const questions = getChatStarterSeriesQuestions(false);
    const identityOnly = buildStarterSeriesPrompt({
      questions,
      selections: [new Set([0]), new Set([1]), new Set([4])],
      texts: ['', 'Call me Alice; avoid emojis', ''],
      t: mockT,
    });
    expect(identityOnly).toContain('chat_starter.series.prompt_identity_rule');
    expect(identityOnly).toContain('chat_starter.series.demo.options.identity_only.action_prompt');
    expect(identityOnly).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    const identityOnlyVisible = parseTimelineDisplayText(identityOnly);
    expect(identityOnlyVisible).toContain('chat_starter.series.prompt_intro');
    expect(identityOnlyVisible).toContain('Call me Alice; avoid emojis');
    expect(identityOnlyVisible).not.toContain('prompt_identity_rule');
    expect(identityOnlyVisible).not.toContain('identity_only.action_prompt');
    expect(identityOnlyVisible).not.toContain('prompt_features_followup');

    const identityOnlyNoQ1Q2 = buildStarterSeriesPrompt({
      questions,
      selections: [new Set(), new Set(), new Set([4])],
      texts: ['', '', ''],
      t: mockT,
    });
    expect(identityOnlyNoQ1Q2).not.toContain('prompt_identity_rule');
    expect(identityOnlyNoQ1Q2).not.toContain('identity_only.action_prompt');
    expect(identityOnlyNoQ1Q2).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    expect(parseTimelineDisplayText(identityOnlyNoQ1Q2)).not.toContain('prompt_features_followup');

    const q1q2Only = buildStarterSeriesPrompt({
      questions,
      selections: [new Set([0]), new Set([1]), new Set()],
      texts: ['', '', ''],
      t: mockT,
    });
    expect(q1q2Only).toContain('chat_starter.series.prompt_identity_rule');
    expect(q1q2Only).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    expect(q1q2Only.indexOf('prompt_identity_rule')).toBeLessThan(q1q2Only.indexOf('prompt_features_followup'));
    expect(parseTimelineDisplayText(q1q2Only)).not.toContain('prompt_features_followup');

    const customQ3Only = buildStarterSeriesPrompt({
      questions,
      selections: [new Set(), new Set(), new Set()],
      texts: ['', '', 'Show me a quick shortcut'],
      t: mockT,
    });
    expect(customQ3Only).toContain('Show me a quick shortcut');
    expect(customQ3Only).not.toContain('prompt_identity_rule');
    expect(customQ3Only).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);

    const demoOnlyNoIdentity = buildStarterSeriesPrompt({
      questions,
      selections: [new Set(), new Set(), new Set([0])],
      texts: ['', '', ''],
      t: mockT,
    });
    expect(demoOnlyNoIdentity).not.toContain('prompt_identity_rule');
    expect(demoOnlyNoIdentity).toContain('chat_starter.series.demo.options.browser_bing.action_prompt');
    expect(demoOnlyNoIdentity).toContain(CHAT_STARTER_FEATURES_FOLLOWUP_KEY);
    expect(demoOnlyNoIdentity.indexOf('browser_bing.action_prompt')).toBeLessThan(demoOnlyNoIdentity.indexOf('prompt_features_followup'));
  });

  it('wraps buildGuidedIdentityPrompt directives and hides internal instructions even when custom Q3 text has an unclosed backtick', () => {
    const questions = getChatStarterSeriesQuestions(false);
    const starterPrompt = buildStarterSeriesPrompt({
      questions,
      selections: [new Set([0]), new Set([1]), new Set([0])],
      texts: ['', '', 'repo uses `foo'],
      t: mockT,
    });
    expect(starterPrompt).toContain('chat_starter.series.prompt_identity_rule');
    expect(starterPrompt).toContain('chat_starter.series.demo.options.browser_bing.action_prompt');
    const starterVisible = parseTimelineDisplayText(starterPrompt);
    expect(starterVisible).toContain('repo uses `foo');
    expect(starterVisible).not.toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(starterVisible).not.toContain('prompt_identity_rule');
    expect(starterVisible).not.toContain('browser_bing.action_prompt');

    const guidedPrompt = buildGuidedIdentityPrompt(mockT);
    expect(guidedPrompt).toContain('chat_starter.identity_guided_button');
    expect(guidedPrompt).toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(guidedPrompt).toContain(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY);
    expect(parseTimelineDisplayText(guidedPrompt)).toBe('chat_starter.identity_guided_button');
  });

  it('gates SessionPane starter sending across disconnected, HTTP error, immediate unlock on sync throw, relay origin, read-only, and shell sessions', () => {
    const ws = { connected: true } as unknown as WsClient;
    const keyA = buildPaneSessionKey('srv_a', 'deck_demo_brain', 'https://relay-a.example');

    // Truly unreachable target (no ws AND no serverId) disables starter and skips registration.
    const { getByTestId, rerender } = render(
      <SessionPane
        serverId={undefined as unknown as string}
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
    expect((getByTestId('chat-starter-next') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('chat-starter-next'));
    fireEvent.submit(getByTestId('chat-empty-starter'));
    expect(getByTestId('chat-empty-starter').getAttribute('data-starter-step')).toBe('1');
    expect(invokeStarterPromptSender(keyA, 'should not send')).toBe(false);
    expect(dispatchSessionSendMock).not.toHaveBeenCalled();
    expect(addOptimisticUserMessageMock).not.toHaveBeenCalled();

    // Disconnected with serverId stays reachable for reconnect-outbox queueing.
    rerender(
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
    expect(getByTestId('mock-chat-view').getAttribute('data-starter-disabled')).toBe('false');
    expect(hasStarterPromptSender(keyA)).toBe(true);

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
    expect(dispatchSessionSendMock.mock.calls[0]?.[5]).toEqual({
      externalRelayOrigin: 'https://relay-a.example',
      onTransientHttpFailure: expect.any(Function),
    });
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);

    capturedOnError?.(new Error('HTTP 503'));
    expect(markOptimisticFailedMock).toHaveBeenCalledWith(expect.any(String), 'HTTP 503');

    act(() => {
      vi.advanceTimersByTime(650);
    });
    dispatchSessionSendMock.mockClear();
    addOptimisticUserMessageMock.mockClear();
    dispatchSessionSendMock.mockImplementationOnce(() => {
      throw new Error('Message too large');
    });
    expect(invokeStarterPromptSender(keyA, 'Retry prompt')).toBe(false);
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(1);
    expect(markOptimisticFailedMock).toHaveBeenCalledWith(expect.any(String), 'Message too large');

    expect(invokeStarterPromptSender(keyA, 'Immediate retry after throw')).toBe(true);
    expect(dispatchSessionSendMock).toHaveBeenCalledTimes(2);
    expect(addOptimisticUserMessageMock).toHaveBeenCalledTimes(2);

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
    expect(dispatchSessionSendMock.mock.calls[0]?.[5]).toEqual({
      externalRelayOrigin: 'https://relay-b.example',
      onTransientHttpFailure: expect.any(Function),
    });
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

      // With serverId still present, disconnecting keeps starter registered for offline queue.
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
      expect(hasStarterPromptSender(key)).toBe(true);

      // Dropping both ws and serverId makes target unreachable and unregisters synchronously via useLayoutEffect.
      preactRender(
        <SessionPane
          serverId={undefined as unknown as string}
          serverName="Race"
          session={makeSession({ sharedState: { targetKind: 'main', status: 'active', effectiveRole: 'participant' } as never })}
          sessions={[makeSession()]}
          subSessions={[]}
          ws={null}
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
      'next',
      'back',
      'step_indicator',
      'submit',
      'identity_guided_button',
      'dev_mode_save_failed',
      'cards.identity.prompt',
      'series.prompt_intro',
      'series.prompt_identity_rule',
      'series.prompt_demo_heading',
      'series.prompt_features_followup',
      'opc_chairman.title',
      'opc_chairman.subtitle',
      'opc_chairman.custom_placeholder',
      'opc_chairman.submit',
      'opc_chairman.prompt_intro',
      'opc_chairman.prompt_identity_rule',
      'opc_chairman.report_style.header',
      'opc_chairman.report_style.question',
      'opc_chairman.report_style.options.concise.label',
      'opc_chairman.report_style.options.concise.desc',
      'opc_chairman.report_style.options.detailed.label',
      'opc_chairman.report_style.options.detailed.desc',
      'opc_chairman.report_style.options.bullets.label',
      'opc_chairman.report_style.options.bullets.desc',
      'opc_chairman.approval_habit.header',
      'opc_chairman.approval_habit.question',
      'opc_chairman.approval_habit.options.auto_high_risk.label',
      'opc_chairman.approval_habit.options.auto_high_risk.desc',
      'opc_chairman.approval_habit.options.plan_first.label',
      'opc_chairman.approval_habit.options.plan_first.desc',
      'opc_chairman.approval_habit.options.daily_digest.label',
      'opc_chairman.approval_habit.options.daily_digest.desc',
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
      expect(json.chat_starter!.next, `${locale} missing next`).toBeTruthy();
      expect(json.chat_starter!.back, `${locale} missing back`).toBeTruthy();
      expect(json.chat_starter!.step_indicator, `${locale} missing step_indicator`).toContain('{{current}}');
      expect(json.chat_starter!.step_indicator, `${locale} step_indicator missing total`).toContain('{{total}}');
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

      const featuresFollowup = String(json.chat_starter!.series.prompt_features_followup ?? '');
      expect(featuresFollowup, `${locale} prompt_features_followup must be non-empty`).toBeTruthy();
      expect(featuresFollowup, `${locale} prompt_features_followup must reference imcodes guide list --lang ${locale}`).toContain(`imcodes guide list --lang ${locale}`);
      expect(featuresFollowup, `${locale} prompt_features_followup must reference imcodes-guide skill`).toContain('imcodes-guide');
      expect(featuresFollowup, `${locale} prompt_features_followup must reference chapter lookup via imcodes guide <chapter> --lang ${locale}`).toMatch(new RegExp(`imcodes guide <[^>]+> --lang ${locale}`));
      expect(featuresFollowup, `${locale} prompt_features_followup must reference ask_question`).toContain('ask_question');
      expect(/(?<![A-Za-z0-9])OCU(?![A-Za-z0-9])/.test(featuresFollowup), `${locale} must not use public OCU`).toBe(false);

      const demoOpts = json.chat_starter!.series.demo.options;
      expect(demoOpts.browser_bing.action_prompt).toContain('https://www.bing.com');
      expect(demoOpts.browser_bing.action_prompt).toContain('xdg-open');
      expect(demoOpts.desktop_file.action_prompt).toContain('IM.codes 欢迎体验.md');
      expect(demoOpts.automation.action_prompt).toContain('Deliverables');
      expect(demoOpts.identity_only.action_prompt).toBeTruthy();

      const identityRule = String(json.chat_starter!.series.prompt_identity_rule ?? '');
      expect(identityRule, `${locale} prompt_identity_rule must call session_identity_set`).toContain('session_identity_set');
      expect(identityRule, `${locale} prompt_identity_rule must specify identityScope: "user"`).toContain('identityScope: "user"');
      expect(identityRule, `${locale} prompt_identity_rule must specify append: true`).toContain('append: true');
      expect(/\bsession\b|\bproject\b|工作階段|会话|專案|项目/i.test(identityRule.replace(/session_identity_set/g, '')), `${locale} prompt_identity_rule must target user only`).toBe(false);

      const promptIntro = String(json.chat_starter!.series.prompt_intro ?? '');
      const roleQuestion = String(json.chat_starter!.series.role.question ?? '');
      expect(/this session|这次新会话|這個工作階段|esta sesión|эту сессию|このセッション|이 세션/i.test(`${promptIntro} ${roleQuestion}`), `${locale} Q1/intro must refer to personal IM.codes use, not this session`).toBe(false);

      expect(json.chat_starter!.dev_mode_save_failed).toContain('{{error}}');
      expect(json.chat_starter!.profile_heading).toBeUndefined();
      expect(json.chat_starter!.saved_identity_notice).toBeUndefined();
      expect(json.chat_starter!.saved_identity_dev_notice).toBeUndefined();
      expect(json.chat_starter!.identity_save_failed).toBeUndefined();

      // Real-locale leak check: parsed visible prompt must never expose directives.
      const realT = (key: string) => {
        const parts = key.split('.');
        let cur: unknown = json;
        for (const p of parts) {
          cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[p] : undefined;
        }
        return typeof cur === 'string' ? cur : key;
      };
      const realFull = buildStarterSeriesPrompt({
        questions: getChatStarterSeriesQuestions(false),
        selections: [new Set([0]), new Set([1]), new Set([0])],
        texts: ['', '', ''],
        t: realT,
      });
      const realVisible = parseTimelineDisplayText(realFull);
      expect(realFull, `${locale} raw prompt`).toContain('session_identity_set');
      expect(realFull, `${locale} raw prompt`).toContain('xdg-open');
      expect(realFull, `${locale} raw prompt`).toContain('imcodes guide');
      for (const leaked of ['session_identity_set', 'HIDDEN_DIRECTIVES', 'xdg-open', 'append: true', 'identityScope', 'imcodes guide', 'imcodes-guide', 'ask_question']) {
        expect(realVisible, `${locale} leaked ${leaked}`).not.toContain(leaked);
      }
    }
  });
});
