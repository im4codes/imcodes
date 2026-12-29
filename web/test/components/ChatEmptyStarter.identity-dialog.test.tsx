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

  it('shows IdentityQuickTemplates only when loaded, empty, enabled, non-pair, and inserts into draft without overwriting non-empty text', async () => {
    const onGuided = vi.fn();
    const { getByTestId, queryByTestId, getByLabelText, rerender } = render(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        onGuidedSetup={onGuided}
      />,
    );

    await waitFor(() => expect(getByTestId('identity-quick-templates')).toBeTruthy());
    fireEvent.click(getByTestId('identity-guided-setup-btn'));
    expect(onGuided).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('identity-template-concise'));
    const textarea = getByLabelText('session-identity-content') as HTMLTextAreaElement;
    expect(textarea.value).toBe('chat_starter.identity_templates.concise_text');
    // Now non-empty: quick templates must hide so existing content can never be overwritten.
    expect(queryByTestId('identity-quick-templates')).toBeNull();

    // Clearing restores templates; disabled hides them.
    fireEvent.input(textarea, { target: { value: '' } });
    await waitFor(() => expect(getByTestId('identity-quick-templates')).toBeTruthy());
    rerender(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        disabled={true}
        onGuidedSetup={onGuided}
      />,
    );
    expect(queryByTestId('identity-quick-templates')).toBeNull();

    // Pair scope never renders quick templates.
    rerender(
      <SessionIdentityTabs
        serverId="srv_1"
        sessionName="deck_demo_brain"
        projectKey="github.com/acme/demo"
        scopes={[SESSION_IDENTITY_SCOPES.PAIR]}
        onGuidedSetup={onGuided}
      />,
    );
    await waitFor(() => expect(queryByTestId('identity-quick-templates')).toBeNull());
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

    // Without callback, button stays hidden even on a main session.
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

    // Initially available while connected.
    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());

    // Disconnect / revoke / unmount on keyB hides button live even while keyA remains online.
    act(() => { cleanupB(); });
    await waitFor(() => expect(queryByTestId('identity-guided-setup-btn')).toBeNull());

    // Reconnect on keyB restores button live.
    act(() => { cleanupB = registerStarterPromptSender(keyB, sentB); });
    await waitFor(() => expect(getByTestId('identity-guided-setup-btn')).toBeTruthy());

    // Race guard: if keyB unregisters before click handler runs (before re-render),
    // clicking must NOT close the dialog and must NOT send anything.
    const staleBtn = getByTestId('identity-guided-setup-btn');
    registerStarterPromptSender(keyB, null);
    fireEvent.click(staleBtn);
    expect(onClose).not.toHaveBeenCalled();
    expect(onGuided).not.toHaveBeenCalled();
    expect(sentB).not.toHaveBeenCalled();
    expect(sentA).not.toHaveBeenCalled();

    // Restore keyB, then click succeeds: closes first, then sends ONCE to keyB only.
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

  it('gates ChatView empty starter strictly to empty non-preview main sessions and hides identity link in non-developer mode', () => {
    const onStarter = vi.fn();
    const onIdentity = vi.fn();

    const { getByTestId, queryByTestId, rerender } = render(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
        onOpenIdentitySettings={onIdentity}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();
    expect(getByTestId('chat-starter-open-identity')).toBeTruthy();

    // Non-developer mode hides direct identity settings link even when prop is supplied.
    nonDevMode.enabled = true;
    rerender(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_demo_brain"
        onStarterPrompt={onStarter}
        onOpenIdentitySettings={onIdentity}
      />,
    );
    expect(getByTestId('chat-empty-starter')).toBeTruthy();
    expect(queryByTestId('chat-starter-open-identity')).toBeNull();
    nonDevMode.enabled = false;

    // Sub-session keeps original empty placeholder with zero starter DOM.
    rerender(
      <ChatView
        events={[]}
        loading={false}
        sessionId="deck_sub_worker1"
        onStarterPrompt={onStarter}
        onOpenIdentitySettings={onIdentity}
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
        onOpenIdentitySettings={onIdentity}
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
        onOpenIdentitySettings={onIdentity}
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
        onOpenIdentitySettings={onIdentity}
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
