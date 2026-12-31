/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../../src/types.js';
import type { WsClient } from '../../src/ws-client.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

const cancelSessionViaHttpMock = vi.fn(async () => undefined);
const sendSessionViaHttpMock = vi.fn(async () => undefined);
const apiFetchMock = vi.fn(async () => ({ ok: true }));
const relayApiFetchMock = vi.fn(async () => ({ ok: true }));

let capturedChatViewProps: Record<string, any> | null = null;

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
    apiFetch: (...args: unknown[]) => apiFetchMock(...(args as [])),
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

vi.mock('../../src/components/ChatView.js', () => ({
  ChatView: (props: Record<string, any>) => {
    capturedChatViewProps = props;
    return <div data-testid="mock-chat-view" />;
  },
}));

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: () => <div data-testid="mock-terminal-view" />,
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => <div data-testid="mock-file-browser" />,
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => <div data-testid="mock-file-browser" />,
}));

import { SubSessionCard } from '../../src/components/SubSessionCard.js';
import { SessionPane } from '../../src/components/SessionPane.js';
import { SubSessionWindow } from '../../src/components/SubSessionWindow.js';
import { CloudDocsMainChatFloat } from '../../src/components/CloudDocsMainChatFloat.js';
import { SessionControls } from '../../src/components/SessionControls.js';
import {
  getReconnectOutboxEntries,
  getReconnectOutboxSize,
  resetReconnectOutboxForTests,
} from '../../src/util/reconnect-send-outbox.js';
import { __resetTimelineCacheForTests } from '../../src/hooks/useTimeline.js';

function makeWs(serverId: string, externalRelayOrigin: string | null = null, accountUserId: string | null = 'acct-other') {
  return {
    connected: true,
    targetsServer: vi.fn((sid: string) => sid === serverId),
    getServerId: vi.fn(() => serverId),
    getExternalRelayOrigin: vi.fn(() => externalRelayOrigin),
    getExplicitAccountUserId: vi.fn(() => accountUserId),
    getAccountUserId: vi.fn(() => accountUserId),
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
    onMessage: vi.fn(() => () => {}),
    onSessionMessage: vi.fn(() => () => {}),
  };
}

function makeSub(sessionName = 'deck_sub_w1'): SubSession {
  return {
    id: 'sub-1',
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

const mismatchCases = [
  {
    name: 'wrong-server ws with omitted target relay',
    wsFactory: () => makeWs('srv-other', 'https://relay-other.example', 'acct-other'),
    targetRelay: undefined as string | undefined,
    expectedScopeRelay: undefined as string | undefined,
  },
  {
    name: 'same-server ws with mismatched external relay',
    wsFactory: () => makeWs('srv-target', 'https://relay-other.example', 'acct-other'),
    targetRelay: 'https://relay-target.example',
    expectedScopeRelay: 'https://relay-target.example',
  },
] as const;

describe('reconnect outbox sibling component cross-server/relay isolation & unreachable send guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    capturedChatViewProps = null;
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
  });

  afterEach(() => {
    cleanup();
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
  });

  it('SubSessionCard Stop does not inherit externalRelayOrigin or accountUserId from a mismatched-server ws', async () => {
    const wrongWs = makeWs('srv-other', 'https://relay-other.example', 'acct-other');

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
      />,
    );

    const stopBtn = container.querySelector('button[aria-label="session.stop"]') as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    fireEvent.click(stopBtn);

    expect(wrongWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(wrongWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(wrongWs.getAccountUserId).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelSessionViaHttpMock).toHaveBeenCalledTimes(1));
    expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-target',
      expect.objectContaining({ sessionName: 'deck_sub_w1' }),
    );
  });

  for (const tc of mismatchCases) {
    it(`SubSessionCard send isolates ${tc.name}`, async () => {
      const badWs = tc.wsFactory();
      const { container, rerender } = render(
        <SubSessionCard
          sub={makeSub()}
          ws={badWs as unknown as WsClient}
          connected={true}
          isOpen={true}
          isFocused={true}
          onOpen={vi.fn()}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          serverId="srv-target"
          {...(tc.targetRelay !== undefined ? { externalRelayOrigin: tc.targetRelay } : {})}
        />,
      );

      const input = container.querySelector('.subcard-input') as HTMLInputElement;
      input.value = 'isolated subcard send';
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(badWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(badWs.getExplicitAccountUserId).not.toHaveBeenCalled();
      expect(badWs.getAccountUserId).not.toHaveBeenCalled();
      expect(getReconnectOutboxSize()).toBe(0);

      // Disconnected mismatched ws enters outbox path directly: must still never read account/relay from badWs.
      const disconnectedBadWs = { ...tc.wsFactory(), connected: false };
      rerender(
        <SubSessionCard
          sub={makeSub()}
          ws={disconnectedBadWs as unknown as WsClient}
          connected={false}
          isOpen={true}
          isFocused={true}
          onOpen={vi.fn()}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          serverId="srv-target"
          {...(tc.targetRelay !== undefined ? { externalRelayOrigin: tc.targetRelay } : {})}
        />,
      );
      const offlineInput = container.querySelector('.subcard-input') as HTMLInputElement;
      offlineInput.value = 'offline isolated subcard send';
      fireEvent.keyDown(offlineInput, { key: 'Enter' });

      expect(disconnectedBadWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(disconnectedBadWs.getExplicitAccountUserId).not.toHaveBeenCalled();
      expect(disconnectedBadWs.getAccountUserId).not.toHaveBeenCalled();
      const queued = getReconnectOutboxEntries({
        serverId: 'srv-target',
        externalRelayOrigin: tc.expectedScopeRelay,
        sessionName: 'deck_sub_w1',
      });
      expect(queued).toHaveLength(1);
      expect(queued[0]!.externalRelayOrigin).toBe(tc.expectedScopeRelay ?? null);
      expect(queued[0]!.accountUserId).toBeNull();
      expect(queued[0]!.text).toBe('offline isolated subcard send');
    });

    it(`SessionPane handleResendFailed isolates ${tc.name}`, async () => {
      const badWs = tc.wsFactory();
      render(
        <SessionPane
          session={makeSession()}
          ws={badWs as unknown as WsClient}
          connected={true}
          isActive={true}
          viewMode="chat"
          serverId="srv-target"
          {...(tc.targetRelay !== undefined ? { externalRelayOrigin: tc.targetRelay } : {})}
          sessions={[makeSession()]}
          subSessions={[]}
          quickData={makeQuickData()}
        />,
      );

      await waitFor(() => expect(capturedChatViewProps?.onResendFailed).toBeTypeOf('function'));
      await act(async () => {
        capturedChatViewProps!.onResendFailed('cmd-old', 'retry pane');
      });

      expect(badWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(badWs.getExplicitAccountUserId).not.toHaveBeenCalled();
      expect(badWs.getAccountUserId).not.toHaveBeenCalled();
    });

    it(`SubSessionWindow handleResendFailed isolates ${tc.name}`, async () => {
      const badWs = tc.wsFactory();
      render(
        <SubSessionWindow
          sub={makeSub()}
          ws={badWs as unknown as WsClient}
          connected={true}
          active={true}
          visible={true}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
          onMinimize={vi.fn()}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          zIndex={100}
          onFocus={vi.fn()}
          serverId="srv-target"
          {...(tc.targetRelay !== undefined ? { externalRelayOrigin: tc.targetRelay } : {})}
          quickData={makeQuickData()}
        />,
      );

      await waitFor(() => expect(capturedChatViewProps?.onResendFailed).toBeTypeOf('function'));
      await act(async () => {
        capturedChatViewProps!.onResendFailed('cmd-old', 'retry window');
      });

      expect(badWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(badWs.getExplicitAccountUserId).not.toHaveBeenCalled();
      expect(badWs.getAccountUserId).not.toHaveBeenCalled();
    });

    it(`CloudDocsMainChatFloat handleResendFailed isolates ${tc.name}`, async () => {
      const badWs = tc.wsFactory();
      const { container } = render(
        <CloudDocsMainChatFloat
          visible={true}
          mainChat={{
            ws: badWs as unknown as WsClient,
            connected: true,
            serverId: 'srv-target',
            ...(tc.targetRelay !== undefined ? { externalRelayOrigin: tc.targetRelay } : {}),
            session: makeSession(),
            sessions: [makeSession()],
            subSessions: [],
            quickData: makeQuickData(),
          }}
        />,
      );

      const fab = container.querySelector('[data-testid="cloud-docs-main-chat-fab"]') as HTMLButtonElement | null;
      expect(fab).toBeTruthy();
      fireEvent.click(fab!);

      await waitFor(() => expect(capturedChatViewProps?.onResendFailed).toBeTypeOf('function'));
      await act(async () => {
        capturedChatViewProps!.onResendFailed('cmd-old', 'retry float');
      });

      expect(badWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(badWs.getExplicitAccountUserId).not.toHaveBeenCalled();
      expect(badWs.getAccountUserId).not.toHaveBeenCalled();
    });
  }

  it('SubSessionCard refuses unreachable Enter when both ws and serverId are missing', () => {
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
      />,
    );

    const input = container.querySelector('.subcard-input') as HTMLInputElement;
    input.value = 'unsendable card text';
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(getReconnectOutboxSize()).toBe(0);
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
    expect(input.value).toBe('unsendable card text');
  });

  it('SessionControls disables Send and refuses click/Enter when both ws and serverId are missing', () => {
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={null}
        connected={false}
        onSend={onSend}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[makeSession()]}
        subSessions={[]}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'unsendable';
    fireEvent.input(input);

    const sendBtn = document.querySelector('button.btn.btn-primary') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(sendBtn);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(onSend).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
    expect(getReconnectOutboxSize()).toBe(0);
    expect(input.textContent).toBe('unsendable');
  });
});
