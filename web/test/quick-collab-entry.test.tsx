/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_FIELD,
  QUICK_COLLAB_SEND_STATUS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import type { SessionInfo } from '../src/types.js';
import type { TimelineEvent } from '../src/ws-client.js';

const { relayApiFetchMock, mockPrimaryBaseUrl } = vi.hoisted(() => ({
  relayApiFetchMock: vi.fn(),
  mockPrimaryBaseUrl: { value: 'https://primary-a.example' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts?.count !== undefined) return `${key}:${String(opts.count)}`;
      if (opts?.max !== undefined) return `${key}:${String(opts.max)}`;
      if (opts?.target) return `${key}:${String(opts.target)}`;
      if (opts?.server) return `${key}:${String(opts.server)}`;
      return key;
    },
  }),
}));

vi.mock('../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  getApiBaseUrl: () => mockPrimaryBaseUrl.value,
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  uploadFile: vi.fn(),
}));

vi.mock('../src/multi-relay.js', async () => {
  const actual = await vi.importActual<typeof import('../src/multi-relay.js')>('../src/multi-relay.js');
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
  };
});

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

import { setFileRelayUser } from '../src/r2-relay-preference.js';
import { SessionControls, readComposerElementText } from '../src/components/SessionControls.js';
import { ChatView } from '../src/components/ChatView.js';
import { useQuickCollabAgents, __resetQuickCollabAgentsCacheForTests } from '../src/hooks/useQuickCollabAgents.js';
import { dispatchCollabJump } from '../src/util/collab-jump.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

function makeAgent(overrides: Partial<QuickCollabAgentDto> = {}): QuickCollabAgentDto {
  return {
    id: 'qca_1',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_app_brain',
    targetServerId: 'srv-2',
    targetSessionKey: 'deck_api_brain',
    targetSessionId: 'ses-2',
    targetKind: 'main',
    customAlias: 'ApiBot',
    defaultName: 'srv-2:api',
    effectiveAlias: 'ApiBot',
    serverName: 'Server Two',
    online: true,
    sessionLabel: 'api',
    projectName: 'api',
    subLabel: null,
    parentSession: null,
    state: 'idle',
    agentType: 'claude-code',
    missing: false,
    sortOrder: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSession(name = 'deck_app_brain'): SessionInfo {
  return {
    name,
    project: 'app',
    role: 'brain',
    agentType: 'claude-code',
    state: 'idle',
    runtimeType: 'transport',
  };
}

function makeWs(externalRelayOrigin: string | null = null) {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendSessionMessage: vi.fn().mockReturnValue('cmd_1'),
    sendInput: vi.fn(),
    requestSessionList: vi.fn(),
    subscribeTransportSession: vi.fn(),
    unsubscribeTransportSession: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
    getExternalRelayOrigin: () => externalRelayOrigin,
  };
}

const quickData = {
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
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  __resetQuickCollabAgentsCacheForTests();
  relayApiFetchMock.mockReset();
  mockPrimaryBaseUrl.value = 'https://primary-a.example';
  setFileRelayUser('user-a');
});

afterEach(() => {
  cleanup();
  setFileRelayUser(null);
  vi.restoreAllMocks();
});

describe('Quick-Collab Phase 2 entry-level causal tests', () => {
  it('routes leading-@ via quick-collab API without calling onSend, while mid-sentence @ uses normal send with resolvedQuickCollabAgents', async () => {
    const agent = makeAgent();
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        return { agents: [agent] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        return {
          correlationId: 'corr-1',
          results: [{
            serverId: agent.targetServerId,
            sessionKey: agent.targetSessionKey,
            kind: agent.targetKind,
            alias: agent.effectiveAlias,
            messageId: 'msg-1',
            status: QUICK_COLLAB_SEND_STATUS.DELIVERED,
          }],
        };
      }
      return {};
    });

    const ws = makeWs();
    const onSend = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        onSend={onSend}
      />,
    );

    await waitFor(() => {
      expect(view.getByTestId('quick-collab-badge-count').textContent).toBe('1');
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    expect(input).not.toBeNull();

    // 1. Leading-@ group send defaults wakeHostOnReply=true and stays true after send
    input.textContent = '@ApiBot check build status';
    fireEvent.input(input);
    const wakeToggle = view.getByTestId('quick-collab-wake-host-toggle');
    expect(wakeToggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(relayApiFetchMock).toHaveBeenCalledWith(
        null,
        `${QUICK_COLLAB_API_PATH}/send?serverId=srv-host`,
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const firstSendCall = relayApiFetchMock.mock.calls.find((c) => String(c[1]).includes('/send?'));
    expect(JSON.parse(String(firstSendCall?.[2]?.body ?? '{}')).wakeHostOnReply).toBe(true);
    expect(ws.sendSessionMessage).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(readComposerElementText(input).trim()).toBe('');
    });
    // Re-type leading @ and confirm wakeHostOnReply stayed ON (true)
    input.textContent = '@ApiBot follow up';
    fireEvent.input(input);
    expect(view.getByTestId('quick-collab-wake-host-toggle').getAttribute('aria-pressed')).toBe('true');
    // Explicit opt-out sends wakeHostOnReply: false
    fireEvent.click(view.getByTestId('quick-collab-wake-host-toggle'));
    expect(view.getByTestId('quick-collab-wake-host-toggle').getAttribute('aria-pressed')).toBe('false');
    relayApiFetchMock.mockClear();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      const optOutCall = relayApiFetchMock.mock.calls.find((c) => String(c[1]).includes('/send?'));
      expect(optOutCall).toBeTruthy();
      expect(JSON.parse(String(optOutCall?.[2]?.body ?? '{}')).wakeHostOnReply).toBe(false);
    });
    await waitFor(() => {
      expect(readComposerElementText(input).trim()).toBe('');
    });

    // 2. Mid-sentence @ normal send attaches resolvedQuickCollabAgents
    relayApiFetchMock.mockClear();
    input.textContent = 'please ask @ApiBot about the deploy';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(relayApiFetchMock).not.toHaveBeenCalled();
    const sendCall = onSend.mock.calls[0]!;
    expect(JSON.stringify(sendCall)).toContain(QUICK_COLLAB_SEND_FIELD);
    expect(JSON.stringify(sendCall)).toContain('deck_api_brain');
  });

  it('preserves newer draft on delayed group send response and forwards quotes cleanly in quick-collab sends', async () => {
    const agent = makeAgent();
    const sentBodies: string[] = [];
    const sendDef = deferred<{
      correlationId: string;
      results: Array<{
        serverId: string;
        sessionKey: string;
        kind: 'main';
        alias: string;
        messageId: string;
        status: 'delivered';
      }>;
    }>();

    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: RequestInit) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        return { agents: [agent] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        if (init?.body) {
          const parsed = JSON.parse(String(init.body)) as { body?: string };
          if (typeof parsed.body === 'string') sentBodies.push(parsed.body);
        }
        return sendDef.promise;
      }
      return {};
    });

    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        quotes={['quoted snippet']}
      />,
    );

    await waitFor(() => {
      expect(view.getByTestId('quick-collab-badge-count').textContent).toBe('1');
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;

    // 1. Quotes are unblocked and formatted into the quick-collab group send body
    input.textContent = '@ApiBot with quote';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(sentBodies).toEqual(['> quoted snippet\n\nwith quote']);
    });

    // Resolve the first send, then test delayed response draft preservation without quotes.
    await act(async () => {
      sendDef.resolve({
        correlationId: 'corr-quote',
        results: [{
          serverId: agent.targetServerId,
          sessionKey: agent.targetSessionKey,
          kind: 'main',
          alias: agent.effectiveAlias,
          messageId: 'msg-quote',
          status: 'delivered',
        }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const sendDef2 = deferred<{
      correlationId: string;
      results: Array<{
        serverId: string;
        sessionKey: string;
        kind: 'main';
        alias: string;
        messageId: string;
        status: 'delivered';
      }>;
    }>();
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        return { agents: [agent] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        return sendDef2.promise;
      }
      return {};
    });

    // 2. Without quotes, delayed response does NOT overwrite newer draft typed in-flight
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        quotes={[]}
      />,
    );

    input.textContent = '@ApiBot first msg';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(relayApiFetchMock.mock.calls.filter((c) => String(c[1]).includes('/send?')).length).toBeGreaterThanOrEqual(2);
    });

    // User edits composer while HTTP send is still in flight
    input.textContent = 'newer draft in flight';
    fireEvent.input(input);

    await act(async () => {
      sendDef2.resolve({
        correlationId: 'corr-late',
        results: [{
          serverId: agent.targetServerId,
          sessionKey: agent.targetSessionKey,
          kind: 'main',
          alias: agent.effectiveAlias,
          messageId: 'msg-late',
          status: 'delivered',
        }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(readComposerElementText(input).trim()).toBe('newer draft in flight');

    // 3. Session switch while in-flight preserves new session's draft and suppresses stale warning
    const switchDef = deferred<never>();
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        return { agents: [agent] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        return switchDef.promise;
      }
      return {};
    });
    input.textContent = '@ApiBot switch test';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(relayApiFetchMock.mock.calls.filter((c) => String(c[1]).includes('/send?')).length).toBe(3);
    });

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_other_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        quotes={[]}
      />,
    );
    input.textContent = 'other session draft';
    fireEvent.input(input);

    await act(async () => {
      switchDef.reject(new Error('stale window error'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(readComposerElementText(input).trim()).toBe('other session draft');
    expect(view.queryByText('stale window error')).toBeNull();
  });

  it('isolates useQuickCollabAgents cache & requests by account and relay, and hides quick-collab entry on external relay windows', async () => {
    const aUser1 = makeAgent({ id: 'qca_u1', effectiveAlias: 'UserOneBot' });
    const aUser2 = makeAgent({ id: 'qca_u2', effectiveAlias: 'UserTwoBot' });
    const aRelayB = makeAgent({ id: 'qca_rb', effectiveAlias: 'RelayBBot' });

    let activeDataset = [aUser1];
    relayApiFetchMock.mockImplementation(async (origin: unknown, path: string) => {
      if (origin === 'https://relay-b.example') return { agents: [aRelayB] };
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) return { agents: activeDataset };
      return {};
    });

    function Probe({ accountScope, relayOrigin }: { accountScope: string; relayOrigin: string | null }) {
      const qc = useQuickCollabAgents(null, 'srv-same', 'deck_same_brain', { accountScope, relayOrigin });
      return <div data-testid="qc-probe">{qc.agents.map((a) => a.effectiveAlias).join(',')}</div>;
    }

    const { rerender } = render(<Probe accountScope="user-a" relayOrigin="https://relay-a.example" />);
    await waitFor(() => expect(screen.getByTestId('qc-probe').textContent).toBe('UserOneBot'));

    // Switching account on the same serverId/sessionKey MUST NOT show UserOneBot's cached roster
    activeDataset = [aUser2];
    rerender(<Probe accountScope="user-b" relayOrigin="https://relay-a.example" />);
    expect(screen.getByTestId('qc-probe').textContent).toBe('');
    await waitFor(() => expect(screen.getByTestId('qc-probe').textContent).toBe('UserTwoBot'));

    // Switching relay origin with the same serverId/sessionKey/account isolates cache and passes relayOrigin
    rerender(<Probe accountScope="user-a" relayOrigin="https://relay-b.example" />);
    await waitFor(() => expect(screen.getByTestId('qc-probe').textContent).toBe('RelayBBot'));
    expect(relayApiFetchMock).toHaveBeenCalledWith(
      'https://relay-b.example',
      expect.stringContaining(`${QUICK_COLLAB_API_PATH}/agents?`),
      expect.any(Object),
    );

    // Invalid relay origin fails closed (makes zero new requests)
    const callsBeforeInvalid = relayApiFetchMock.mock.calls.length;
    rerender(<Probe accountScope="user-a" relayOrigin="not a url" />);
    expect(screen.getByTestId('qc-probe').textContent).toBe('');
    expect(relayApiFetchMock.mock.calls.length).toBe(callsBeforeInvalid);

    // External relay SessionControls hides badge and does NOT fall back to primary
    cleanup();
    relayApiFetchMock.mockClear();
    const extWs = makeWs('https://external-relay.example');
    const extView = render(
      <SessionControls
        ws={extWs as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
      />,
    );
    expect(extView.queryByTestId('quick-collab-trigger-desktop')).toBeNull();
    expect(extView.queryByTestId('quick-collab-trigger-mobile')).toBeNull();
    expect(relayApiFetchMock).not.toHaveBeenCalled();
  });

  it('isolates real SessionControls across switchable primary relays and forwards explicit WsClient accountUserId', async () => {
    const aPrimaryA = makeAgent({ id: 'qca_pa', effectiveAlias: 'PrimaryABot' });
    const aPrimaryB = makeAgent({ id: 'qca_pb', effectiveAlias: 'PrimaryBBot' });
    const aCompanion = makeAgent({ id: 'qca_comp', effectiveAlias: 'CompanionBot' });

    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: { accountUserId?: string | null }) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        return {
          correlationId: 'corr-scope',
          results: [{
            serverId: 'srv-2',
            sessionKey: 'deck_api_brain',
            kind: 'main',
            alias: 'CompanionBot',
            messageId: 'msg-scope',
            status: QUICK_COLLAB_SEND_STATUS.DELIVERED,
          }],
        };
      }
      if (init?.accountUserId === 'companion-1') return { agents: [aCompanion] };
      if (mockPrimaryBaseUrl.value === 'https://primary-b.example') return { agents: [aPrimaryB] };
      return { agents: [aPrimaryA] };
    });

    const primaryWs = { ...makeWs(null), getExplicitAccountUserId: () => undefined as string | null | undefined };
    const view = render(
      <SessionControls
        ws={primaryWs as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
      />,
    );
    await waitFor(() => expect(view.getByTestId('quick-collab-badge-count').textContent).toBe('1'));
    const callsOnPrimaryA = relayApiFetchMock.mock.calls.filter((c) => String(c[1]).includes('/agents?')).length;
    expect(callsOnPrimaryA).toBe(1);

    // Switching primary relay URL with identical userId/serverId/sessionKey MUST refetch (never reuse __primary__ cache)
    mockPrimaryBaseUrl.value = 'https://primary-b.example';
    view.rerender(
      <SessionControls
        ws={{ ...primaryWs }}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
      />,
    );
    await waitFor(() => {
      const calls = relayApiFetchMock.mock.calls.filter((c) => String(c[1]).includes('/agents?'));
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });

    // Explicit companion accountUserId on WsClient MUST forward accountUserId on both list and send
    const companionWs = { ...makeWs(null), getExplicitAccountUserId: () => 'companion-1' };
    relayApiFetchMock.mockClear();
    view.rerender(
      <SessionControls
        ws={companionWs as any}
        activeSession={makeSession('deck_app_brain')}
        connected
        serverId="srv-host"
        quickData={quickData as any}
      />,
    );
    await waitFor(() => {
      expect(relayApiFetchMock).toHaveBeenCalledWith(
        null,
        expect.stringContaining(`${QUICK_COLLAB_API_PATH}/agents?`),
        expect.objectContaining({ accountUserId: 'companion-1' }),
      );
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    input.textContent = '@CompanionBot ping';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(relayApiFetchMock).toHaveBeenCalledWith(
        null,
        `${QUICK_COLLAB_API_PATH}/send?serverId=srv-host`,
        expect.objectContaining({ method: 'POST', accountUserId: 'companion-1' }),
      );
    });
  });

  it('notifies unavailable when clicking a quick-collab capsule targeting a known-but-offline server, while preserving legacy jumps and aggregate navigation', () => {
    const navigateToTargetServerAndSession = vi.fn();
    const notifyUnavailable = vi.fn();
    const trySelectAggregateTab = vi.fn(() => true);

    const servers = [
      { id: 'srv-on', name: 'OnlineBox', status: 'online', lastHeartbeatAt: Date.now() },
      { id: 'srv-off', name: 'OfflineBox', status: 'offline', lastHeartbeatAt: 1000 },
    ];

    // Quick-collab capsule -> known-but-offline server triggers unavailable toast (single-server & aggregate)
    expect(dispatchCollabJump(
      { serverId: 'srv-off', sessionName: 'deck_app_brain', requireOnline: true },
      { servers, isAggregateViewActive: true, trySelectAggregateTab, navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(false);
    expect(notifyUnavailable).toHaveBeenCalledWith('OfflineBox');
    expect(trySelectAggregateTab).not.toHaveBeenCalled();
    expect(navigateToTargetServerAndSession).not.toHaveBeenCalled();

    // Legacy non-quick-collab jump preserves existing navigation behavior
    notifyUnavailable.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv-off', sessionName: 'deck_app_brain' },
      { servers, navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv-off', 'deck_app_brain');
    expect(notifyUnavailable).not.toHaveBeenCalled();

    // Online cross-server sub-session resolves through aggregate workspace
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv-on', sessionName: 'deck_sub_w99', requireOnline: true },
      { servers, isAggregateViewActive: true, trySelectAggregateTab, navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv-on', 'deck_sub_w99', {
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    });
  });

  it('renders OUTBOUND and REPLY quick-collab cards via ChatView with clickable header capsule jumping with requireOnline', () => {
    const onCollabJump = vi.fn();
    const events: TimelineEvent[] = [
      {
        eventId: 'evt-qc-out',
        sessionId: 'deck_app_brain',
        ts: 1700000001000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
        payload: {
          correlationId: 'corr-1',
          originServerId: 'srv-host',
          originSessionKey: 'deck_app_brain',
          displayText: '@ApiBot check',
          body: 'check',
          targets: [{
            messageId: 'm1',
            serverId: 'srv-2',
            sessionKey: 'deck_api_brain',
            kind: 'main',
            alias: 'ApiBot',
            status: 'delivered',
          }],
          createdAt: 1700000001000,
        },
      },
      {
        eventId: 'evt-qc-reply',
        sessionId: 'deck_app_brain',
        ts: 1700000002000,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
        payload: {
          messageId: 'm1',
          correlationId: 'corr-1',
          originServerId: 'srv-host',
          originSessionKey: 'deck_app_brain',
          fromServerId: 'srv-2',
          fromServerName: 'Server Two',
          fromSessionKey: 'deck_sub_worker1',
          fromKind: 'sub',
          fromAlias: 'WorkerOne',
          replyText: 'All green',
          hopCount: 1,
          createdAt: 1700000002000,
        },
      },
    ];

    const view = render(
      <ChatView
        visible
        events={events}
        loading={false}
        sessionId="deck_app_brain"
        serverId="srv-host"
        onCollabJump={onCollabJump}
      />,
    );

    const outCard = view.getByTestId('quick-collab-outbound-card');
    expect(outCard.textContent).toContain('check');
    expect(outCard.textContent).toContain('quick_collab.status_delivered');

    const replyCard = view.getByTestId('quick-collab-reply-card');
    expect(replyCard.textContent).toContain('All green');
    const replyChip = replyCard.querySelector('[data-testid="chat-quick-collab-chip"]') as HTMLButtonElement;
    expect(replyChip).not.toBeNull();
    fireEvent.click(replyChip);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv-2',
      sessionName: 'deck_sub_worker1',
      requireOnline: true,
    });
  });

  it('renders both legacy verbose and new slim <imcodes-quick-collab-inbound> user.message events as QuickCollabInboundCard without raw XML or hijacking quoted user prose', () => {
    const onCollabJump = vi.fn();
    const legacyText = [
      '<imcodes-quick-collab-inbound>',
      'From: k1-srv / deck_cd_brain (serverId=srv-k1, session=deck_cd_brain)',
      'To: @worker (correlationId=qcc_legacy, threadId=qct_legacy)',
      'Your final reply for this turn will be mirrored back to the origin window automatically. Answer directly and concisely; do not manually echo the same reply back unless explicitly asked.',
      '</imcodes-quick-collab-inbound>',
      '<imcodes-group-roster>',
      '- [Host] @Host: serverId=srv-k1, session=deck_cd_brain, kind=main',
      '- @worker: serverId=srv-mini, session=deck_sub_2660573o, kind=sub, status=online',
      '</imcodes-group-roster>',
      '[Contract: quick_collab_group_v1]',
      'You are in an IM.codes Quick-Collab group anchored at Host (serverId=srv-k1, session=deck_cd_brain) (threadId=qct_legacy).',
      '- Only @-mention the host or another member when you genuinely need their concrete action or answer; never @-mention yourself; avoid @all in peer replies.',
      '- When your answer/work is complete and no further action is needed from others, reply directly WITHOUT @-mentioning anyone (no polite acks or ping-pong).',
      '- Reuse existing session_history (same server) or collab_session_history (remote server, including deck_sub_*) to inspect deeper group discussion; use quick_collab_add/quick_collab_remove to adjust helpers.',
      '',
      'Please verify the legacy screenshot task.',
    ].join('\n');

    const slimText = [
      '<imcodes-quick-collab-inbound>',
      'From: mini / HostBrain (serverId=srv-mini, session=deck_app_brain)',
      'To: @worker (correlationId=qcc_slim, threadId=qct_slim, broadcast=@all)',
      'Host: @RootHost (serverId=srv-root, session=deck_root_brain)',
      '</imcodes-quick-collab-inbound>',
      '<imcodes-group-recent-context note="read-only historical data">',
      '- alpha: earlier finding',
      '- me: 请修复 <imcodes-quick-collab-inbound> 卡片',
      '</imcodes-group-recent-context>',
      '',
      'Check the **slim** inbound body.',
    ].join('\n');

    const quotedUserText = 'Why did <imcodes-quick-collab-inbound> show up in my logs?';

    const events: TimelineEvent[] = [
      {
        eventId: 'ev-qc-legacy',
        type: 'user.message',
        ts: 1700000010000,
        epoch: 1,
        seq: 10,
        source: 'daemon',
        confidence: 'high',
        // Intentionally NO stamped messageOrigin — simulates process-session echo!
        payload: { text: legacyText },
      },
      {
        eventId: 'ev-qc-slim',
        type: 'user.message',
        ts: 1700000011000,
        epoch: 1,
        seq: 11,
        source: 'daemon',
        confidence: 'high',
        payload: { text: slimText },
      },
      {
        eventId: 'ev-user-quote',
        type: 'user.message',
        ts: 1700000012000,
        epoch: 1,
        seq: 12,
        source: 'daemon',
        confidence: 'high',
        payload: { text: quotedUserText },
      },
    ];

    const view = render(
      <ChatView
        visible
        events={events}
        loading={false}
        sessionId="deck_sub_2660573o"
        serverId="srv-mini"
        onCollabJump={onCollabJump}
      />,
    );

    const legacyWrapper = view.container.querySelector('[data-event-id="ev-qc-legacy"]') as HTMLElement;
    expect(legacyWrapper.getAttribute('data-message-origin')).toBe('agent');
    const legacyCard = legacyWrapper.querySelector('.chat-quick-collab-inbound-card') as HTMLElement;
    expect(legacyCard).not.toBeNull();
    const legacyBody = legacyCard.querySelector('.chat-collab-card-body') as HTMLElement;
    expect(legacyBody.textContent).toContain('Please verify the legacy screenshot task.');
    expect(legacyBody.textContent).not.toContain('<imcodes-quick-collab-inbound>');
    expect(legacyBody.textContent).not.toContain('</imcodes-quick-collab-inbound>');
    expect(legacyBody.textContent).not.toContain('<imcodes-group-roster>');
    expect(legacyBody.textContent).not.toContain('[Contract: quick_collab_group_v1]');
    expect(legacyBody.querySelector('a')).toBeNull();

    const legacyJump = legacyCard.querySelector('.chat-collab-card-jump') as HTMLButtonElement;
    // Visible source label must NOT leak raw deck_cd_brain; falls back to project name 'cd'.
    expect(legacyJump.textContent).toContain('k1-srv · cd');
    expect(legacyJump.textContent).not.toContain('deck_cd_brain');
    fireEvent.click(legacyJump);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv-k1',
      sessionName: 'deck_cd_brain',
      serverName: 'k1-srv',
      requireOnline: true,
    });

    // Expand details drawer on slim card and verify structured metadata + raw envelope
    const slimWrapper = view.container.querySelector('[data-event-id="ev-qc-slim"]') as HTMLElement;
    expect(slimWrapper.getAttribute('data-message-origin')).toBe('agent');
    const slimCard = slimWrapper.querySelector('.chat-quick-collab-inbound-card') as HTMLElement;
    expect(slimCard.textContent).toContain('@all');
    expect(slimCard.querySelector('.chat-collab-card-body')?.textContent).toContain('Check the slim inbound body.');

    const toggle = slimCard.querySelector('.chat-collab-card-toggle') as HTMLButtonElement;
    fireEvent.click(toggle);
    const details = slimCard.querySelector('.chat-collab-card-details') as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain('srv-mini');
    expect(details.textContent).toContain('deck_app_brain');
    expect(details.textContent).toContain('qcc_slim');
    expect(details.textContent).toContain('qct_slim');
    expect(details.textContent).toContain('srv-root');
    expect(details.textContent).toContain('earlier finding');
    expect(details.querySelector('pre')?.textContent).toContain('<imcodes-quick-collab-inbound>');

    // Ordinary user prose quoting the tag must remain a regular human user message
    const userWrapper = view.container.querySelector('[data-event-id="ev-user-quote"]') as HTMLElement;
    expect(userWrapper.getAttribute('data-message-origin')).toBe('user');
    expect(userWrapper.querySelector('.chat-quick-collab-inbound-card')).toBeNull();
  });

  it('gives @all quick-collab strip chip distinct focused vs unfocused styles in dark/light CSS and toggles is-active on focus move', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { AtPicker } = await import('../src/components/AtPicker.js');

    const darkCss = readStylesheetWithImports(path.resolve(__dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(path.resolve(__dirname, '../src/styles-light.css'));

    // Preserve .chat-quick-collab-chip.is-all styling
    expect(darkCss).toContain('.chat-quick-collab-chip.is-all {');

    const darkAllIdx = darkCss.indexOf('.quick-collab-strip-chip.is-all {');
    const darkAllActiveIdx = darkCss.indexOf('.quick-collab-strip-chip.is-all.is-active {');
    expect(darkAllIdx).toBeGreaterThan(-1);
    expect(darkAllActiveIdx).toBeGreaterThan(darkAllIdx);

    const darkAllBlock = darkCss.slice(darkAllIdx, darkCss.indexOf('}', darkAllIdx) + 1);
    const darkAllActiveBlock = darkCss.slice(darkAllActiveIdx, darkCss.indexOf('}', darkAllActiveIdx) + 1);
    expect(darkAllActiveBlock).toContain('border-color: #38bdf8');
    expect(darkAllActiveBlock).toContain('background: rgba(14, 165, 233, 0.34)');
    expect(darkAllActiveBlock).toContain('color: #f0f9ff');
    expect(darkAllActiveBlock).not.toBe(darkAllBlock);

    const lightActiveIdx = lightCss.indexOf('html[data-theme="light"] .quick-collab-strip-chip.is-active {');
    const lightAllIdx = lightCss.indexOf('html[data-theme="light"] .quick-collab-strip-chip.is-all {');
    const lightAllActiveIdx = lightCss.indexOf('html[data-theme="light"] .quick-collab-strip-chip.is-all.is-active {');
    expect(lightActiveIdx).toBeGreaterThan(-1);
    expect(lightAllIdx).toBeGreaterThan(-1);
    expect(lightAllActiveIdx).toBeGreaterThan(lightAllIdx);

    const lightAllActiveBlock = lightCss.slice(lightAllActiveIdx, lightCss.indexOf('}', lightAllActiveIdx) + 1);
    expect(lightAllActiveBlock).toContain('border-color: #0284c7');
    expect(lightAllActiveBlock).toContain('background: rgba(14, 165, 233, 0.24)');
    expect(lightAllActiveBlock).toContain('color: #0c4a6e');

    // DOM focus/blur class toggle via ArrowRight and ArrowDown
    const makeAgent = (id: string, alias: string): QuickCollabAgentDto => ({
      id,
      ownerUserId: 'u1',
      serverId: 'srv-1',
      serverName: 'Server 1',
      targetKind: 'main',
      targetSessionKey: `deck_${id}_brain`,
      displayName: alias,
      effectiveAlias: alias,
      alias,
      source: 'user',
      missing: false,
      wakeOnMention: false,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as QuickCollabAgentDto);

    const ws = { connected: true, send: vi.fn(), onMessage: () => () => {} };
    render(
      <AtPicker
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={ws as any}
        quickCollabAgents={[makeAgent('alpha', 'Alpha'), makeAgent('beta', 'Beta')]}
        onSelectQuickCollabAgent={vi.fn()}
        onSelectQuickCollabAll={vi.fn()}
        onOpenQuickCollabManager={vi.fn()}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible={true}
      />,
    );

    const allChip = screen.getByTestId('at-picker-quick-all-chip');
    const alphaChip = screen.getByTestId('at-picker-quick-agent-alpha');
    expect(allChip.classList.contains('is-active')).toBe(true);
    expect(allChip.getAttribute('aria-selected')).toBe('true');

    fireEvent.mouseEnter(alphaChip);
    expect(allChip.classList.contains('is-active')).toBe(false);
    expect(allChip.getAttribute('aria-selected')).toBe('false');
    expect(alphaChip.classList.contains('is-active')).toBe(true);
    expect(alphaChip.getAttribute('aria-selected')).toBe('true');

    fireEvent.mouseEnter(allChip);
    expect(allChip.classList.contains('is-active')).toBe(true);
    expect(allChip.getAttribute('aria-selected')).toBe('true');

    // Keyboard ArrowRight moves highlight off @all to Alpha
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(allChip.classList.contains('is-active')).toBe(false);
    expect(allChip.getAttribute('aria-selected')).toBe('false');
    expect(alphaChip.classList.contains('is-active')).toBe(true);
    expect(alphaChip.getAttribute('aria-selected')).toBe('true');

    // Back to @all, then ArrowDown moves focus out of the quick-collab strip
    fireEvent.keyDown(document, { key: 'ArrowLeft' });
    expect(allChip.classList.contains('is-active')).toBe(true);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(allChip.classList.contains('is-active')).toBe(false);
    expect(allChip.getAttribute('aria-selected')).toBe('false');
  });

  it('routes @ -> Sub-window picks to Quick-Collab capsules for unpinned, pinned, mid-sentence, and sub-to-main sends, while keeping legacy fallback without serverId', async () => {
    const pinnedPeer = makeAgent({
      id: 'qca_peer',
      hostServerId: 'srv-host',
      hostSessionKey: 'deck_sub_sup_auto_1',
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_peer_1',
      targetKind: 'sub',
      customAlias: 'CustomPeer',
      effectiveAlias: 'CustomPeer',
      subLabel: 'Raw peer',
      defaultName: 'Host:app:Raw peer',
    });
    const sendPayloads: Array<Record<string, unknown>> = [];
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: { body?: string }) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        const isSubHost = path.includes('deck_sub_sup_auto_1');
        return { agents: isSubHost ? [pinnedPeer] : [] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        const parsed = init?.body ? JSON.parse(init.body) : {};
        sendPayloads.push(parsed);
        return {
          correlationId: 'corr-sub',
          results: [{
            serverId: 'srv-host',
            sessionKey: parsed.targets?.[0]?.sessionKey ?? 'deck_sub_sup_auto_1',
            kind: 'sub',
            alias: parsed.targets?.[0]?.alias ?? 'Auto-economy',
            messageId: 'msg-sub-1',
            status: QUICK_COLLAB_SEND_STATUS.DELIVERED,
          }],
        };
      }
      return {};
    });

    const openAgentsPicker = async (container: HTMLElement, input: HTMLDivElement) => {
      const text = readComposerElementText(input);
      input.textContent = text ? `${text}@` : '@';
      fireEvent.input(input);
      const category = await waitFor(() => {
        const el = [...container.querySelectorAll('[role="option"]')].find(
          (node) => node.textContent?.includes('delegation.picker.agents'),
        );
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      fireEvent.click(category);
    };

    const ws = makeWs();
    const onSend = vi.fn();
    const subSessions = [
      {
        id: 'sup_auto_1',
        sessionName: 'deck_sub_sup_auto_1',
        type: 'codex-sdk',
        label: 'Auto economy',
        state: 'idle',
        parentSession: 'deck_app_brain',
      },
      {
        id: 'peer_1',
        sessionName: 'deck_sub_peer_1',
        type: 'claude-code',
        label: 'Raw peer',
        state: 'idle',
        parentSession: 'deck_app_brain',
      },
    ];

    // 1. Main window -> unpinned sub-session with spaces ('Auto economy')
    const mainView = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_app_brain')}
        sessions={[makeSession('deck_app_brain')]}
        subSessions={subSessions as any}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        onSend={onSend}
      />,
    );
    const mainInput = mainView.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    await openAgentsPicker(mainView.container, mainInput);
    const autoOption = await waitFor(() => {
      const el = [...mainView.container.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent?.includes('Auto economy'),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(autoOption);

    await waitFor(() => {
      expect(readComposerElementText(mainInput)).toContain('@(srv-host/deck_sub_sup_auto_1)-(Auto-economy)');
    });
    expect(mainView.container.textContent).not.toContain('delegation.chip_label');

    mainInput.textContent = `${readComposerElementText(mainInput)}check status`;
    fireEvent.input(mainInput);
    await new Promise((r) => setTimeout(r, 180));
    fireEvent.keyDown(mainInput, { key: 'Enter' });

    await waitFor(() => {
      expect(sendPayloads.length).toBe(1);
    });
    expect(sendPayloads[0]).toMatchObject({
      hostServerId: 'srv-host',
      hostSessionKey: 'deck_app_brain',
      body: 'check status',
      targets: [{ serverId: 'srv-host', sessionKey: 'deck_sub_sup_auto_1', alias: 'Auto-economy' }],
    });
    expect(onSend).not.toHaveBeenCalled();

    // 2. Mid-sentence mention from @ -> Sub-window attaches resolvedQuickCollabAgents without legacy prompt
    mainInput.textContent = 'please ask ';
    fireEvent.input(mainInput);
    await openAgentsPicker(mainView.container, mainInput);
    const autoOptionMid = await waitFor(() => {
      const el = [...mainView.container.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent?.includes('Auto economy'),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(autoOptionMid);
    await waitFor(() => {
      expect(readComposerElementText(mainInput)).toContain('@(srv-host/deck_sub_sup_auto_1)-(Auto-economy)');
    });
    mainInput.textContent = `${readComposerElementText(mainInput)}about CI`;
    fireEvent.input(mainInput);
    await new Promise((r) => setTimeout(r, 180));
    fireEvent.keyDown(mainInput, { key: 'Enter' });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    const midCallSerialized = JSON.stringify(onSend.mock.calls[0]);
    expect(midCallSerialized).toContain(QUICK_COLLAB_SEND_FIELD);
    expect(midCallSerialized).toContain('deck_sub_sup_auto_1');
    expect(midCallSerialized).toContain('Auto-economy');
    expect(midCallSerialized).not.toContain('代理委派编排者');
    mainView.unmount();

    // 3. Sub-session window -> main session displays project 'app' (not 'brain') & pinned sibling reuses CustomPeer
    const subView = render(
      <SessionControls
        ws={ws as any}
        activeSession={{
          ...makeSession('deck_sub_sup_auto_1'),
          label: 'Auto economy',
          parentSession: 'deck_app_brain',
        } as any}
        sessions={[makeSession('deck_app_brain')]}
        subSessions={subSessions as any}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        onSend={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(subView.getByTestId('quick-collab-badge-count').textContent).toBe('1');
    });
    const subInput = subView.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    await openAgentsPicker(subView.container, subInput);
    const appMainOption = await waitFor(() => {
      const el = [...subView.container.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent?.includes('app') && !node.textContent?.includes('Auto economy'),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(appMainOption.textContent).not.toContain('deck_app_brain');
    expect(appMainOption.textContent?.trim().startsWith('app')).toBe(true);
    fireEvent.click(appMainOption);
    await waitFor(() => {
      expect(readComposerElementText(subInput)).toContain('@(srv-host/deck_app_brain)-(app)');
    });

    await openAgentsPicker(subView.container, subInput);
    const peerOption = await waitFor(() => {
      const el = [...subView.container.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent?.includes('Raw peer'),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(peerOption);
    await waitFor(() => {
      expect(readComposerElementText(subInput)).toContain('@(srv-host/deck_sub_peer_1)-(CustomPeer)');
    });
    subView.unmount();

    // 4. Legacy fallback preserved when serverId is absent (quickCollabAvailable === false)
    const fallbackView = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession('deck_app_brain')}
        sessions={[makeSession('deck_app_brain')]}
        subSessions={subSessions as any}
        connected
        quickData={quickData as any}
        onSend={vi.fn()}
      />,
    );
    const fbInput = fallbackView.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    await openAgentsPicker(fallbackView.container, fbInput);
    const fbOption = await waitFor(() => {
      const el = [...fallbackView.container.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent?.includes('Auto economy'),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(fbOption);
    await waitFor(() => {
      expect(fallbackView.container.textContent).toContain('delegation.chip_label');
    });
    expect(readComposerElementText(fbInput)).not.toContain('@(srv-host/');
  });
});
