/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { SESSION_IDENTITY_SCOPES } from '@shared/session-identity.js';
import type { TimelineEvent } from '../../src/ws-client.js';
import { buildPaneSessionKey } from '../../src/aggregate-ws-pool.js';
import {
  __resetStarterPromptSenderStoreForTests,
  invokeStarterPromptSender,
  registerStarterPromptSender,
} from '../../src/stores/starter-sender-store.js';
import { DAEMON_USER_NOTICE_CODE, attachDaemonUserNotice, formatDaemonUserNoticeEnglish } from '@shared/daemon-user-notices.js';
import {
  __resetChatStarterSkippedForTests,
  buildStarterSeriesPrompt,
  CHAT_STARTER_SKIP_STORAGE_KEY,
  getChatStarterSeriesQuestions,
  isViewItemsEligibleForChatStarter,
} from '../../src/components/chat-starter-prompts.js';
import {
  HIDDEN_PROMPT_DIRECTIVES_START,
  wrapHiddenPromptDirectives,
} from '@shared/hidden-prompt-directives.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

const nonDevMode = { enabled: false };
vi.mock('../../src/hooks/useNonDeveloperMode.js', () => ({
  useNonDeveloperMode: () => ({ enabled: nonDevMode.enabled, setEnabled: vi.fn() }),
}));

const fetchIdentityMock = vi.fn(async () => ({ content: '', revision: 0 }));
vi.mock('../../src/api.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../src/api.js');
  return {
    ...actual,
    fetchSessionIdentityProfile: (...args: unknown[]) => fetchIdentityMock(...args),
    saveSessionIdentityProfile: vi.fn(async () => ({ content: '', revision: 1 })),
    clearSessionIdentityProfile: vi.fn(async () => ({ content: '', revision: 0 })),
  };
});

vi.mock('../../src/session-identity-refresh.js', () => ({
  requestSessionIdentityRefresh: vi.fn(),
  SessionIdentityRefreshError: class extends Error {},
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../../src/session-identity-direct.js', () => ({
  fetchSessionIdentityProfileDirectFirst: (...args: unknown[]) => fetchIdentityMock(...args),
  saveSessionIdentityProfileDirectFirst: vi.fn(async () => ({ content: '', revision: 1 })),
  clearSessionIdentityProfileDirectFirst: vi.fn(async () => ({ content: '', revision: 0 })),
}));

import { SessionIdentityTabs } from '../../src/components/SessionIdentityTabs.js';
import { SessionSettingsDialog } from '../../src/components/SessionSettingsDialog.js';
import { __buildViewItemsForTests, ChatView } from '../../src/components/ChatView.js';
import { MessagePinsBar } from '../../src/components/MessagePinsBar.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../../src/stores/org-units-store.js';
import { __resetOpcOnboardingGateForTests } from '../../src/components/opc/opc-onboarding-gate.js';

function makeEvent(id: string): TimelineEvent {
  return {
    eventId: id,
    sessionId: 'deck_demo_brain',
    ts: 1000,
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload: { text: 'hello' },
  } as TimelineEvent;
}

describe('ChatEmptyStarter integration across SessionIdentityTabs, SessionSettingsDialog, and ChatView', () => {
  beforeEach(() => {
    nonDevMode.enabled = false;
    __resetStarterPromptSenderStoreForTests();
    __resetChatStarterSkippedForTests();
    __resetOpcOnboardingGateForTests();
    __resetOrgUnitsStoreForTests();
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units: [], bindings: [] });
    fetchIdentityMock.mockReset();
    fetchIdentityMock.mockResolvedValue({ content: '', revision: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders only a single plain secondary guided-setup button in SessionIdentityTabs footer without template chips or draft mutations', async () => {
    const onGuided = vi.fn();
    const { getByTestId, queryByTestId, getByLabelText, container, rerender } = render(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        onGuidedSetup={onGuided}
      />,
    );

    const guidedBtn = await waitFor(() => getByTestId('identity-guided-setup-btn') as HTMLButtonElement);
    expect(guidedBtn.className).toBe('btn btn-secondary');
    expect(guidedBtn.textContent).toBe('chat_starter.identity_guided_button');
    expect(queryByTestId('identity-quick-templates')).toBeNull();
    expect(container.querySelector('[data-testid^="identity-template-"]')).toBeNull();

    // Unsaved draft text stays completely untouched before and after clicking the guided button.
    const textarea = getByLabelText('session-identity-content') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'unsaved user draft' } });
    fireEvent.click(guidedBtn);
    expect(onGuided).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('unsaved user draft');

    // Disabled state disables the button.
    rerender(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        disabled={true}
        onGuidedSetup={onGuided}
      />,
    );
    expect((getByTestId('identity-guided-setup-btn') as HTMLButtonElement).disabled).toBe(true);

    // Pair scope never shows the guided-setup button.
    rerender(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        scopes={[SESSION_IDENTITY_SCOPES.PAIR]}
        onGuidedSetup={onGuided}
      />,
    );
    await waitFor(() => expect(queryByTestId('identity-guided-setup-btn')).toBeNull());
  });

  it('closes SessionSettingsDialog before invoking guided setup for main sessions and hides it for sub-sessions', async () => {
    const order: string[] = [];
    const onClose = vi.fn(() => order.push('close'));
    const onGuided = vi.fn(() => order.push('guided'));

    const { getByTestId, queryByTestId, rerender } = render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_1"
        sessionName="deck_demo_brain"
        label="Demo"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession={null}
        onClose={onClose}
        onSaved={vi.fn()}
        onGuidedIdentitySetup={onGuided}
      />,
    );

    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());
    fireEvent.click(getByTestId('identity-guided-setup-btn'));
    expect(order).toEqual(['close', 'guided']);

    rerender(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_1"
        sessionName="deck_sub_123"
        subSessionId="sub_123"
        label="Worker"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession="deck_demo_brain"
        onClose={onClose}
        onSaved={vi.fn()}
        onGuidedIdentitySetup={onGuided}
      />,
    );
    await waitFor(() => expect(queryByTestId('identity-guided-setup-btn')).toBeNull());

    rerender(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_1"
        sessionName="deck_demo_brain"
        label="Demo"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession={null}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => expect(queryByTestId('identity-guided-setup-btn')).toBeNull());
  });

  it('syncs SessionSettingsDialog guided button live across disconnect, reconnect, revoke, unmount, and stale-click race per pane key', async () => {
    const keyA = buildPaneSessionKey('srv_a', 'deck_demo_brain', 'https://relay-a.example');
    const keyB = buildPaneSessionKey('srv_b', 'deck_demo_brain', 'https://relay-b.example');
    const sentA = vi.fn(() => true);
    const sentB = vi.fn(() => true);
    const order: string[] = [];
    const onClose = vi.fn(() => order.push('close'));
    const onGuided = vi.fn(() => {
      order.push('guided');
      invokeStarterPromptSender(keyB, 'guided-b');
    });

    const cleanupA = registerStarterPromptSender(keyA, sentA);
    let cleanupB = registerStarterPromptSender(keyB, sentB);

    const { getByTestId, queryByTestId } = render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_b"
        sessionName="deck_demo_brain"
        label="Demo B"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession={null}
        onClose={onClose}
        onSaved={vi.fn()}
        guidedSetupPaneKey={keyB}
        onGuidedIdentitySetup={onGuided}
      />,
    );

    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());

    act(() => { cleanupB(); });
    await waitFor(() => expect(queryByTestId('identity-guided-setup-btn')).toBeNull());

    act(() => { cleanupB = registerStarterPromptSender(keyB, sentB); });
    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());

    const staleBtn = getByTestId('identity-guided-setup-btn');
    registerStarterPromptSender(keyB, null);
    fireEvent.click(staleBtn);
    expect(onClose).not.toHaveBeenCalled();
    expect(onGuided).not.toHaveBeenCalled();
    expect(sentB).not.toHaveBeenCalled();
    expect(sentA).not.toHaveBeenCalled();

    act(() => { cleanupB = registerStarterPromptSender(keyB, sentB); });
    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());
    fireEvent.click(getByTestId('identity-guided-setup-btn'));
    expect(order).toEqual(['close', 'guided']);
    expect(sentB).toHaveBeenCalledTimes(1);
    expect(sentB).toHaveBeenCalledWith('guided-b');
    expect(sentA).not.toHaveBeenCalled();

    cleanupA();
    cleanupB();
  });

  it('gates ChatView empty starter strictly to empty non-preview main sessions and reuses AskQuestion card', () => {
    const onStarter = vi.fn();

    const { getByTestId, queryByTestId, rerender } = render(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    const starter = getByTestId('chat-empty-starter');
    expect(starter.className).toContain('ask-question-timeline-card');
    expect(queryByTestId('chat-starter-open-identity')).toBeNull();

    // Non-developer mode still renders AskQuestion starter card.
    nonDevMode.enabled = true;
    rerender(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();
    nonDevMode.enabled = false;

    // Sub-session keeps original empty placeholder with zero starter DOM.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_sub_worker1"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Preview mode keeps original placeholder.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        preview={true}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Loading state keeps loading placeholder.
    rerender(
      <ChatView
        events={[]}
        loading={true}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Non-empty timeline hides starter.
    rerender(
      <ChatView
        events={[makeEvent('e1')]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Missing onStarterPrompt keeps original placeholder.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_demo_brain"
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();
  });

  it('skips starter at account level across servers/sessions and survives unmount+remount when storage throws', () => {
    const onStarter = vi.fn();

    const { getByTestId, queryByTestId, rerender, unmount } = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv_a"
        sessionId="deck_cd_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(getByTestId('chat-empty-starter').className).toContain('is-multi-questions');

    // Skip srv_a / deck_cd_brain -> falls back immediately to quiet empty placeholder.
    fireEvent.click(getByTestId('chat-starter-skip'));
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Switching to another session on srv_b stays skipped for the same account.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv_b"
        sessionId="deck_cd_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Switching back to srv_a / deck_cd_brain -> stays skipped.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv_a"
        sessionId="deck_cd_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Different external relay account scope still shows starter; skipping survives unmount+remount when storage throws.
    __resetOpcOnboardingGateForTests();
    __resetChatStarterSkippedForTests();
    applyOrgUnitsSnapshot(
      { version: 1, updatedAt: 1, units: [], bindings: [] },
      { relayOrigin: 'https://relay-a.example' },
    );
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    rerender(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv_b"
        externalRelayOrigin="https://relay-a.example"
        sessionId="deck_cd_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();
    fireEvent.click(getByTestId('chat-starter-skip'));
    expect(queryByTestId('chat-empty-starter')).toBeNull();
    unmount();

    const remounted = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv_b"
        externalRelayOrigin="https://relay-a.example"
        sessionId="deck_cd_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(remounted.queryByTestId('chat-empty-starter')).toBeNull();
  });

  it('hides ChatEmptyStarter when a real pending ask.question is docked on an otherwise empty timeline', () => {
    const onStarter = vi.fn();
    const { queryByTestId } = render(
      <ChatView
        events={[{
          eventId: 'ask-pending-1',
          sessionId: 'deck_demo_brain',
          ts: 1000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: {
            toolUseId: 'tu-1',
            questions: [{ header: 'Q', question: 'Real question?', options: [{ label: 'Yes' }] }],
          },
        } as unknown as TimelineEvent]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();
  });

  it('does not read CHAT_STARTER_SKIP_STORAGE_KEY from sessionStorage when rendering non-empty timelines', () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    render(
      <ChatView
        events={[makeEvent('e1')]}
        loading={false}
        serverId="srv_a"
        sessionId="deck_demo_brain"
        onStarterPrompt={vi.fn()}
      />,
    );
    expect(getItemSpy.mock.calls.filter(([k]) => k === CHAT_STARTER_SKIP_STORAGE_KEY)).toHaveLength(0);
  });

  function makeWelcomeFreeModelNotice(
    eventId = 'welcome-notice-1',
    overrides?: Partial<TimelineEvent> & { payload?: Record<string, unknown> },
  ): TimelineEvent {
    const noticeText = formatDaemonUserNoticeEnglish(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL, {
      model: 'minimax-m2.5-free',
    });
    const base: TimelineEvent = {
      eventId,
      sessionId: 'deck_welcome_brain',
      ts: 1000,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: {
        ...attachDaemonUserNotice(
          DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL,
          noticeText,
          { model: 'minimax-m2.5-free' },
        ),
        streaming: false,
        memoryExcluded: true,
      },
    };
    return {
      ...base,
      ...overrides,
      payload: overrides?.payload ? { ...base.payload, ...overrides.payload } : base.payload,
    };
  }

  function makeAssistantReply(eventId: string, text: string, ts = 1001, seq = 2): TimelineEvent {
    return {
      eventId,
      sessionId: 'deck_welcome_brain',
      ts,
      seq,
      epoch: 1,
      source: 'agent',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text, streaming: false },
    };
  }

  function makeDaemonOtherNotice(
    eventId: string,
    code:
      | typeof DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR
      | typeof DAEMON_USER_NOTICE_CODE.MESSAGE_SEND_FAILED
      | typeof DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED,
    ts = 1002,
    seq = 2,
  ): TimelineEvent {
    const params = code === DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED
      ? { model: 'sonnet' }
      : { detail: 'boom' };
    return {
      eventId,
      sessionId: 'deck_welcome_brain',
      ts,
      seq,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: {
        ...attachDaemonUserNotice(code, formatDaemonUserNoticeEnglish(code, params), params),
        streaming: false,
      },
    };
  }

  it('preserves authenticated WELCOME_OPENCODE_FREE_MODEL daemonNoticeCode across buildViewItems and rejects mixed/untrusted blocks', () => {
    const welcome1 = makeWelcomeFreeModelNotice('wn-1', { ts: 1000, seq: 1 });
    const welcome2 = makeWelcomeFreeModelNotice('wn-2', { ts: 1001, seq: 2 });
    const realReply = makeAssistantReply('ar-1', 'Real assistant reply');

    // Single welcome notice -> assistant-block carries WELCOME_OPENCODE_FREE_MODEL.
    const singleItems = __buildViewItemsForTests([welcome1], false);
    expect(singleItems).toHaveLength(1);
    expect(singleItems[0]?.type).toBe('assistant-block');
    expect(singleItems[0]?.daemonNoticeCode).toBe(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL);
    expect(isViewItemsEligibleForChatStarter(singleItems)).toBe(true);

    // Multiple welcome notices only -> still eligible.
    const multiItems = __buildViewItemsForTests([welcome1, welcome2], false);
    expect(multiItems).toHaveLength(1);
    expect(multiItems[0]?.daemonNoticeCode).toBe(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL);
    expect(isViewItemsEligibleForChatStarter(multiItems)).toBe(true);

    // Normal assistant reply AFTER welcome notice -> daemon notice stays standalone and starter is ineligible.
    const noticeThenReply = __buildViewItemsForTests([welcome1, realReply], false);
    expect(noticeThenReply).toHaveLength(2);
    expect(noticeThenReply[0]?.daemonNoticeCode).toBe(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL);
    expect(noticeThenReply[1]?.daemonNoticeCode).toBeUndefined();
    expect(isViewItemsEligibleForChatStarter(noticeThenReply)).toBe(false);

    // Normal assistant reply BEFORE welcome notice -> daemon notice stays standalone and starter is ineligible.
    const replyThenNotice = __buildViewItemsForTests([realReply, welcome1], false);
    expect(replyThenNotice).toHaveLength(2);
    expect(replyThenNotice[0]?.daemonNoticeCode).toBeUndefined();
    expect(replyThenNotice[1]?.daemonNoticeCode).toBe(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL);
    expect(isViewItemsEligibleForChatStarter(replyThenNotice)).toBe(false);

    // Mixed with other daemon notice codes -> distinct daemon notices stay standalone and starter is ineligible.
    for (const code of [
      DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR,
      DAEMON_USER_NOTICE_CODE.MESSAGE_SEND_FAILED,
      DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED,
    ]) {
      const otherOnly = __buildViewItemsForTests([makeDaemonOtherNotice(`other-${code}`, code)], false);
      expect(isViewItemsEligibleForChatStarter(otherOnly), code).toBe(false);

      const mixed = __buildViewItemsForTests([welcome1, makeDaemonOtherNotice(`mix-${code}`, code)], false);
      expect(mixed, code).toHaveLength(2);
      expect(mixed[0]?.daemonNoticeCode, code).toBe(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL);
      expect(mixed[1]?.daemonNoticeCode, code).toBe(code);
      expect(isViewItemsEligibleForChatStarter(mixed), code).toBe(false);
    }

    // Untrusted source / low confidence / streaming notice -> ineligible.
    expect(
      isViewItemsEligibleForChatStarter(__buildViewItemsForTests([
        makeWelcomeFreeModelNotice('spoof-src', { source: 'agent' }),
      ], false)),
    ).toBe(false);
    expect(
      isViewItemsEligibleForChatStarter(__buildViewItemsForTests([
        makeWelcomeFreeModelNotice('low-conf', { confidence: 'low' }),
      ], false)),
    ).toBe(false);
    expect(
      isViewItemsEligibleForChatStarter(__buildViewItemsForTests([
        makeWelcomeFreeModelNotice('streaming-wn', { payload: { streaming: true } }),
      ], false)),
    ).toBe(false);

    // Direct event-shape checks for helper contract.
    expect(isViewItemsEligibleForChatStarter([])).toBe(true);
    expect(isViewItemsEligibleForChatStarter([{ type: 'event', event: welcome1 }])).toBe(true);
    expect(isViewItemsEligibleForChatStarter([{ type: 'event', event: makeWelcomeFreeModelNotice('ev-low', { confidence: 'low' }) }])).toBe(false);
    expect(isViewItemsEligibleForChatStarter([{ type: 'event', event: makeWelcomeFreeModelNotice('ev-stream', { payload: { streaming: true } }) }])).toBe(false);
    expect(isViewItemsEligibleForChatStarter([{ type: 'event', event: realReply }])).toBe(false);
  });

  it('renders ChatEmptyStarter below WELCOME_OPENCODE_FREE_MODEL notice and hides it on real activity, skip, or guards', () => {
    const notice = makeWelcomeFreeModelNotice('wn-live');
    const notice2 = makeWelcomeFreeModelNotice('wn-live-2', { ts: 1001, seq: 2 });
    const onStarter = vi.fn();

    const { getByTestId, queryByTestId, container, rerender } = render(
      <ChatView
        events={[notice]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );

    // Both the free-model notice bubble AND the starter card are rendered, with starter below the notice.
    const starter = getByTestId('chat-empty-starter');
    const noticeEl = container.querySelector('[data-event-id="wn-live"]');
    expect(noticeEl).toBeTruthy();
    expect(noticeEl!.textContent).toContain('chat.daemon_notice.welcome_opencode_free_model');
    expect(
      Boolean(noticeEl!.compareDocumentPosition(starter) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Multiple welcome notices still show starter.
    rerender(
      <ChatView
        events={[notice, notice2]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();

    // Real user.message hides starter while keeping notice.
    rerender(
      <ChatView
        events={[notice, makeEvent('u1')]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();
    expect(container.querySelector('[data-event-id="wn-live"]')).toBeTruthy();

    // Real assistant.text (after OR before notice) hides starter.
    rerender(
      <ChatView
        events={[notice, makeAssistantReply('ar-after', 'Hello!')]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();
    rerender(
      <ChatView
        events={[makeAssistantReply('ar-before', 'Earlier reply', 999, 1), notice]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Tool call hides starter.
    rerender(
      <ChatView
        events={[
          notice,
          {
            eventId: 'tc-1',
            sessionId: 'deck_welcome_brain',
            ts: 1002,
            seq: 2,
            epoch: 1,
            source: 'agent',
            confidence: 'high',
            type: 'tool.call',
            payload: { tool: 'Bash', input: 'ls' },
          } as TimelineEvent,
        ]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Other daemon notice (SESSION_INLINE_ERROR) hides starter.
    rerender(
      <ChatView
        events={[notice, makeDaemonOtherNotice('err-1', DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR)]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Sub-session, preview, loading, bootstrap-in-flight, and dockedPendingAskEntries suppress starter.
    rerender(
      <ChatView
        events={[notice]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_sub_worker1"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    rerender(
      <ChatView
        events={[notice]}
        loading={false}
        preview={true}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    rerender(
      <ChatView
        events={[notice]}
        loading={true}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    rerender(
      <ChatView
        events={[notice]}
        loading={false}
        historyStatus={{
          phase: 'bootstrap',
          steps: { cache: 'pending', daemon: 'pending', http: 'pending' },
        } as never}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    rerender(
      <ChatView
        events={[
          notice,
          {
            eventId: 'ask-pending-wn',
            sessionId: 'deck_welcome_brain',
            ts: 1005,
            seq: 5,
            epoch: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'ask.question',
            payload: {
              toolUseId: 'tu-wn',
              questions: [{ header: 'Q', question: 'Real question?', options: [{ label: 'Yes' }] }],
            },
          } as unknown as TimelineEvent,
        ]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(queryByTestId('chat-empty-starter')).toBeNull();

    // Clicking Skip hides starter while keeping the WELCOME_OPENCODE_FREE_MODEL notice visible.
    rerender(
      <ChatView
        events={[notice]}
        loading={false}
        serverId="srv_cn"
        sessionId="deck_welcome_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();
    fireEvent.click(getByTestId('chat-starter-skip'));
    expect(queryByTestId('chat-empty-starter')).toBeNull();
    expect(container.querySelector('[data-event-id="wn-live"]')).toBeTruthy();
  });

  it('renders SessionIdentityTabs and guided setup in SessionSettingsDialog for BOTH non-developer and developer modes', async () => {
    const onGuided = vi.fn();
    nonDevMode.enabled = true;
    const { getByTestId, rerender } = render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_1"
        sessionName="deck_demo_brain"
        label="Demo"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onGuidedIdentitySetup={onGuided}
      />,
    );
    await waitFor(() => {
      expect(getByTestId('identity-guided-setup-btn')).toBeTruthy();
    });

    nonDevMode.enabled = false;
    rerender(
      <SessionSettingsDialog
        surface="session"
        serverId="srv_1"
        sessionName="deck_demo_brain"
        label="Demo"
        description=""
        cwd="/repo"
        type="claude-code-sdk"
        parentSession={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onGuidedIdentitySetup={onGuided}
      />,
    );
    await waitFor(() => {
      expect(getByTestId('identity-guided-setup-btn')).toBeTruthy();
    });
  });

  it('hides starter internal directives in rendered ChatView user bubble while keeping full rawUserText on resend retry', () => {
    const t = (key: string) => key;
    const fullPrompt = buildStarterSeriesPrompt({
      questions: getChatStarterSeriesQuestions(false),
      selections: [new Set([0]), new Set([1]), new Set([0])],
      texts: ['', '', 'notes with `unclosed backtick'],
      t,
    });
    const onResendFailed = vi.fn();
    const { container } = render(
      <ChatView
        events={[{
          eventId: 'starter-msg-1',
          sessionId: 'deck_demo_brain',
          ts: 1000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: {
            text: fullPrompt,
            origin: 'user',
            failed: true,
            commandId: 'cmd-starter-1',
          },
        } as unknown as TimelineEvent]}
        loading={false}
        sessionId="deck_demo_brain"
        onResendFailed={onResendFailed}
      />,
    );

    const bubble = container.querySelector('[data-event-id="starter-msg-1"]');
    expect(bubble).toBeTruthy();
    expect(bubble!.textContent).toContain('chat_starter.series.prompt_intro');
    expect(bubble!.textContent).toContain('chat_starter.series.demo.options.browser_bing.label');
    expect(bubble!.textContent).toContain('notes with `unclosed backtick');
    expect(bubble!.textContent).not.toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(bubble!.textContent).not.toContain('prompt_identity_rule');
    expect(bubble!.textContent).not.toContain('prompt_demo_heading');
    expect(bubble!.textContent).not.toContain('browser_bing.action_prompt');

    const retryBtn = bubble!.querySelector('button.chat-user-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).toBeTruthy();
    fireEvent.click(retryBtn!);
    expect(onResendFailed).toHaveBeenCalledWith('cmd-starter-1', fullPrompt);
  });

  it('strips hidden directives from legacy MessagePinsBar pin.text in row display, search, and preview', () => {
    const rawLegacyPin = wrapHiddenPromptDirectives('Visible pin text', 'SECRET_HIDDEN_PIN_RULE');
    const { getByTestId, getByPlaceholderText, container } = render(
      <MessagePinsBar
        pins={[{
          id: 'pin-1',
          serverId: 'srv_1',
          sessionName: 'deck_demo_brain',
          eventId: 'ev-1',
          eventTs: 1000,
          eventType: 'user.message',
          text: rawLegacyPin,
          createdAt: 1000,
        }]}
        currentSessionName="deck_demo_brain"
        loading={false}
        mutating={false}
        error={null}
        locateError={null}
        onLocate={vi.fn()}
        onUnpin={vi.fn()}
        onDismissError={vi.fn()}
      />,
    );

    fireEvent.click(getByTestId('message-pins-trigger'));
    expect(container.textContent).toContain('Visible pin text');
    expect(container.textContent).not.toContain('SECRET_HIDDEN_PIN_RULE');
    expect(container.textContent).not.toContain(HIDDEN_PROMPT_DIRECTIVES_START);

    // Searching by hidden directive text must NOT match.
    const search = getByPlaceholderText('messagePins.searchPlaceholder');
    fireEvent.input(search, { target: { value: 'SECRET_HIDDEN_PIN_RULE' } });
    expect(container.textContent).toContain('messagePins.noMatches');

    fireEvent.input(search, { target: { value: 'Visible pin' } });
    const openBtn = container.querySelector('.message-pin-open') as HTMLButtonElement;
    fireEvent.click(openBtn);
    expect(document.body.textContent).toContain('Visible pin text');
    expect(document.body.textContent).not.toContain('SECRET_HIDDEN_PIN_RULE');
  });
});
