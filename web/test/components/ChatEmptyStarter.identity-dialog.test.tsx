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
import { ChatView } from '../../src/components/ChatView.js';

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
    fetchIdentityMock.mockReset();
    fetchIdentityMock.mockResolvedValue({ content: '', revision: 0 });
  });

  afterEach(() => {
    cleanup();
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
});
