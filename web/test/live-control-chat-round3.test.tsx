/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveControlDock } from '../src/components/LiveControlDock.js';
import { liveControlBrainBridge } from '../src/lib/live-control/brain-bridge.js';
import { createLiveControlBrainHostAdapter } from '../src/lib/live-control/brain-host-adapter.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { liveControlSessionHub } from '../src/lib/live-control/session-hub.js';
import { AggregateWsPool } from '../src/aggregate-ws-pool.js';
import type { LiveControlProvider } from '@shared/live-control.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mockProviders: FakeProvider[] = [];

class FakeProvider implements LiveControlProvider {
  readonly id = 'mock';
  readonly providerType = 'minicpm-o' as const;
  connectCalls = 0;
  disconnectCalls = 0;
  spokenEvents: string[] = [];
  sentTexts: string[] = [];
  deferredConnect: Promise<void> | null = null;
  resolveConnect: (() => void) | null = null;
  rejectConnect: ((err: Error) => void) | null = null;
  ready = false;

  constructor(private readonly makeDeferred: () => boolean) {
    mockProviders.push(this);
  }

  async connect(opts?: { events?: { onStateChange?: (state: 'connected' | 'disconnected' | 'error') => void } }): Promise<void> {
    this.connectCalls += 1;
    if (this.makeDeferred()) {
      this.deferredConnect = new Promise<void>((resolve, reject) => {
        this.resolveConnect = resolve;
        this.rejectConnect = reject;
      });
      await this.deferredConnect;
    }
    this.ready = true;
    opts?.events?.onStateChange?.('connected');
  }

  isReady(): boolean {
    return this.ready;
  }

  async sendAudioChunk(): Promise<void> {}
  async sendVisionFrame(): Promise<void> {}
  async sendToolResult(): Promise<void> {}
  async sendText(text: string): Promise<void> {
    this.sentTexts.push(text);
  }
  async sendSpokenEvent(text: string): Promise<void> {
    this.spokenEvents.push(text);
  }
  async interrupt(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    this.ready = false;
  }
}

let deferNextConnect = false;
vi.mock('../src/lib/live-control/provider-registry.js', () => ({
  createLiveControlProvider: () => new FakeProvider(() => {
    const val = deferNextConnect;
    deferNextConnect = false;
    return val;
  }),
}));

vi.mock('../src/lib/live-control/audio-io.js', () => ({
  LiveAudioIo: class {
    setMuted() {}
    interrupt() {}
    dispose() {}
    isPlaybackActive() { return false; }
    async resume() {}
    async startCapture() {}
    enqueuePlayback() {}
  },
}));

vi.mock('../src/api/live-control.js', () => ({
  getLiveControlConfig: vi.fn(async () => ({ ok: true, activeProfileId: 'p1', profiles: [] })),
  saveLiveControlConfig: vi.fn(async () => ({ ok: true, activeProfileId: 'p1', profiles: [] })),
  invokeLiveControlComputerUse: vi.fn(),
}));

const BASE_PROFILE = {
  id: 'p1',
  name: 'Test Voice',
  provider: 'minicpm-o' as const,
  endpointUrl: 'ws://127.0.0.1:8080/v1/realtime',
  model: 'minicpm-o',
  voice: null,
  speed: null,
  hasApiKey: false,
  maskedApiKey: null,
  extraConfig: null,
};

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('Round 3 causal counterexamples for chat realtime voice/video', () => {
  beforeEach(() => {
    mockProviders.length = 0;
    deferNextConnect = false;
    liveControlFleetRegistry.patchState({
      open: false,
      entryContext: 'single_remote',
      viewMode: 'single',
      connectionState: 'idle',
      configLoaded: true,
      profiles: [BASE_PROFILE],
      activeProfileId: 'p1',
    });
    // Ensure configLoaded flag on singleton hub is populated cleanly.
    (liveControlSessionHub as unknown as { configLoaded: boolean }).configLoaded = true;
    liveControlBrainBridge.registerHost({
      getCurrentScope: () => ({
        accountScope: 'acct-r3',
        serverId: 'srv-1',
        externalRelayOrigin: null,
        accountUserId: 'u-1',
        shareTargetKey: 'owned',
      }),
      getSessions: () => [{ name: 'deck_chat_a', state: 'idle', label: 'Chat A' }],
      getActiveSessionName: () => 'deck_chat_a',
      sendMessage: () => true,
      stopSession: () => true,
    });
  });

  afterEach(async () => {
    cleanup();
    liveControlSessionHub.closeDock();
    await flushMicrotasks();
    liveControlFleetRegistry.resetAccountState();
    liveControlBrainBridge.clearPinnedChatSession();
    liveControlBrainBridge.clearPendingVoiceSummariesForAccountReset();
  });

  it('AC1: transitions a connected desktop call directly into a connected chat call without stalling at idle', async () => {
    liveControlSessionHub.openDock('single', 'srv-1', { entryContext: 'single_remote' });
    await liveControlSessionHub.connect('p1');
    expect(mockProviders).toHaveLength(1);
    expect(liveControlFleetRegistry.getState().connectionState).toBe('connected');

    const ok = liveControlSessionHub.openChatCall('deck_chat_a', 'Chat A');
    expect(ok).toBe(true);
    await flushMicrotasks(12);

    const cur = liveControlFleetRegistry.getState();
    expect(cur.entryContext).toBe('chat');
    expect(cur.viewMode).toBe('chat');
    expect(cur.connectionState).toBe('connected');
    expect(mockProviders).toHaveLength(2);
    expect(mockProviders[0]!.disconnectCalls).toBe(1);
    expect(mockProviders[1]!.connectCalls).toBe(1);
    expect(cur.boundChatSession?.sessionName).toBe('deck_chat_a');
  });

  it('AC1: cancels stale connecting desktop call when switching to chat and ignores stale closeDock during cleanup', async () => {
    deferNextConnect = true;
    liveControlSessionHub.openDock('single', 'srv-1', { entryContext: 'single_remote' });
    const desktopConnect = liveControlSessionHub.connect('p1');
    await flushMicrotasks(4);
    expect(mockProviders).toHaveLength(1);
    const desktopProvider = mockProviders[0]!;

    // Switch to chat while desktop handshake is still pending.
    liveControlSessionHub.openChatCall('deck_chat_a', 'Chat A');
    await flushMicrotasks(10);
    // Resolve stale desktop handshake afterwards; must not overwrite chat state.
    desktopProvider.resolveConnect?.();
    await desktopConnect;
    await flushMicrotasks(10);

    const cur = liveControlFleetRegistry.getState();
    expect(cur.entryContext).toBe('chat');
    expect(cur.connectionState).toBe('connected');
    expect(mockProviders).toHaveLength(2);
    expect(mockProviders[1]!.connectCalls).toBe(1);

    // Switching desktop -> chat -> closeDock during cleanup must stay closed.
    deferNextConnect = true;
    liveControlSessionHub.openDock('single', 'srv-1', { entryContext: 'single_remote' });
    await flushMicrotasks(4);
    liveControlSessionHub.openChatCall('deck_chat_a', 'Chat A');
    liveControlSessionHub.closeDock();
    await flushMicrotasks(10);
    expect(liveControlFleetRegistry.getState().open).toBe(false);
  });

  it('AC4/5: dock rebind preserves full adapter routing (owned primary null accountUserId & share prefix) and hides for read-only/tab shares', async () => {
    type ShareT = { kind: 'server' | 'main'; id: string };
    const wsCalls: Array<{ serverId: string | null | undefined; accountUserId: string | null | undefined; isShare: boolean; shareId: string | null }> = [];
    let activeTarget: { serverId: string; shareTarget: ShareT | null; role: 'participant' | 'viewer' } = {
      serverId: 'srv-own',
      shareTarget: null,
      role: 'participant',
    };

    const adapter = createLiveControlBrainHostAdapter<ShareT>({
      getAccountScope: () => 'acct-r3',
      getAuthUserId: () => 'u-own',
      getActiveBoundTarget: () => ({
        serverId: activeTarget.serverId,
        externalRelayOrigin: null,
        accountUserId: null, // primary owned server raw accountUserId is null!
        shareTarget: activeTarget.shareTarget,
      }),
      getSelectedServerId: () => activeTarget.serverId,
      getShareTargetKey: (t) => `${t.kind}:${t.id}`,
      isReadOnlyShareTarget: (t) => Boolean(t && activeTarget.role !== 'participant'),
      canWriteVoiceSummaryTarget: (t) => {
        if (!t) return true;
        return t.kind === 'server' && activeTarget.role === 'participant';
      },
      getSessions: () => [
        { name: 'deck_a', state: 'idle', label: 'A' },
        { name: 'deck_b', state: 'idle', label: 'B' },
      ],
      getActiveSessionName: () => 'deck_b',
      getBoundWs: (serverId, opts) => {
        wsCalls.push({
          serverId,
          accountUserId: opts?.accountUserId,
          isShare: Boolean(opts?.isShare),
          shareId: opts?.shareTarget ? opts.shareTarget.id : null,
        });
        // Reject wrong routing key (u-own instead of null for primary owned server!).
        if (!opts?.isShare && opts?.accountUserId !== null) return null;
        return {
          connected: true,
          sendSessionMessage: () => true,
          subSessionStop: () => {},
          sendSessionCommandUrgent: () => {},
          sendInput: () => {},
          sendLiveControlVoiceSummary: () => true,
        };
      },
    });
    liveControlBrainBridge.registerHost(adapter);

    const scopeA = liveControlBrainBridge.getCurrentScope()!;
    expect(scopeA.accountUserId).toBe('u-own');
    expect(scopeA.routing?.accountUserId).toBeNull();
    liveControlBrainBridge.pinChatSession('deck_a', 'A', scopeA);

    // 1. Owned primary A -> B preserves routing.accountUserId === null.
    const scopeB = liveControlBrainBridge.getCurrentScope()!;
    liveControlFleetRegistry.patchState({
      open: true,
      entryContext: 'chat',
      viewMode: 'chat',
      connectionState: 'connected',
      currentChatSessionName: 'deck_b',
      currentChatSessionLabel: 'B',
      currentChatScope: scopeB,
      currentChatCanWriteVoiceSummary: liveControlBrainBridge.canWriteVoiceSummaryForScope(scopeB),
    });

    const view = render(h(LiveControlDock, {}));
    const rebindBtn = view.getByTestId('live-chat-rebind-btn');
    fireEvent.click(rebindBtn);
    expect(liveControlBrainBridge.getPinnedChatSession()?.sessionName).toBe('deck_b');
    expect(liveControlBrainBridge.getPinnedChatSession()?.scope.routing?.accountUserId).toBeNull();

    // Dispatch hits accountUserId: null (NOT u-own)!
    liveControlBrainBridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent: async () => true,
    });
    wsCalls.length = 0;
    const dispatched = liveControlBrainBridge.dispatchToBrain({ instruction: 'Run check' });
    expect(dispatched.ok).toBe(true);
    expect(wsCalls[0]).toEqual({ serverId: 'srv-own', accountUserId: null, isShare: false, shareId: null });

    // 2. Read-only viewer target: rebind button MUST be hidden.
    activeTarget = { serverId: 'srv-ro', shareTarget: { kind: 'server', id: 's-ro' }, role: 'viewer' };
    const scopeRo = liveControlBrainBridge.getCurrentScope()!;
    expect(scopeRo.shareTargetKey).toBe('share:server:s-ro');
    liveControlFleetRegistry.patchState({
      currentChatSessionName: 'deck_b',
      currentChatScope: scopeRo,
      currentChatCanWriteVoiceSummary: liveControlBrainBridge.canWriteVoiceSummaryForScope(scopeRo),
    });
    await flushMicrotasks();
    expect(view.queryByTestId('live-chat-rebind-btn')).toBeNull();

    // 3. Tab-level participant share: rebind button MUST be hidden.
    activeTarget = { serverId: 'srv-tab', shareTarget: { kind: 'main', id: 'tab-1' }, role: 'participant' };
    const scopeTab = liveControlBrainBridge.getCurrentScope()!;
    liveControlFleetRegistry.patchState({
      currentChatSessionName: 'deck_b',
      currentChatScope: scopeTab,
      currentChatCanWriteVoiceSummary: liveControlBrainBridge.canWriteVoiceSummaryForScope(scopeTab),
    });
    await flushMicrotasks();
    expect(view.queryByTestId('live-chat-rebind-btn')).toBeNull();

    // 4. Whole-server participant share: rebind button visible & preserves isShare + shareTarget.
    activeTarget = { serverId: 'srv-part', shareTarget: { kind: 'server', id: 's-part' }, role: 'participant' };
    const scopePart = liveControlBrainBridge.getCurrentScope()!;
    liveControlFleetRegistry.patchState({
      currentChatSessionName: 'deck_b',
      currentChatScope: scopePart,
      currentChatCanWriteVoiceSummary: liveControlBrainBridge.canWriteVoiceSummaryForScope(scopePart),
    });
    await flushMicrotasks();
    const partBtn = view.getByTestId('live-chat-rebind-btn');
    fireEvent.click(partBtn);
    const pinnedPart = liveControlBrainBridge.getPinnedChatSession()!;
    expect(pinnedPart.scope.shareTargetKey).toBe('share:server:s-part');
    expect(pinnedPart.scope.routing?.isShare).toBe(true);
    expect(pinnedPart.scope.routing?.shareTarget).toEqual({ kind: 'server', id: 's-part' });
  });

  it('AC4: captures text/idle arriving during connect handshake and speaks completion report exactly once after ready', async () => {
    let liveState: 'running' | 'idle' = 'running';
    liveControlBrainBridge.registerHost({
      getCurrentScope: () => ({
        accountScope: 'acct-r3',
        serverId: 'srv-1',
        externalRelayOrigin: null,
        accountUserId: 'u-1',
        shareTargetKey: 'owned',
      }),
      getSessions: () => [{ name: 'deck_chat_a', state: liveState, label: 'Chat A' }],
      getActiveSessionName: () => 'deck_chat_a',
      sendMessage: () => true,
      stopSession: () => true,
    });

    deferNextConnect = true;
    liveControlSessionHub.openChatCall('deck_chat_a', 'Chat A');
    await flushMicrotasks(4);
    expect(mockProviders).toHaveLength(1);
    const chatProvider = mockProviders[0]!;

    // During handshake, hasTrackedSessions() MUST be true!
    expect(liveControlBrainBridge.hasTrackedSessions()).toBe(true);
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);

    const eventScope = {
      accountScope: 'acct-r3',
      serverId: 'srv-1',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    liveControlBrainBridge.ingestTimelineEvent(
      { type: 'assistant.text', sessionId: 'deck_chat_a', payload: { text: 'Handshake completion summary' } },
      eventScope,
    );
    liveState = 'idle';
    liveControlBrainBridge.ingestTimelineEvent(
      { type: 'session.state', sessionId: 'deck_chat_a', payload: { state: 'idle' } },
      eventScope,
    );
    // Duplicate idle during handshake
    liveControlBrainBridge.ingestTimelineEvent(
      { type: 'session.state', sessionId: 'deck_chat_a', payload: { state: 'idle' } },
      eventScope,
    );
    expect(chatProvider.spokenEvents).toHaveLength(0);

    // Finish handshake -> should speak exactly once and clear busy pill.
    chatProvider.resolveConnect?.();
    await flushMicrotasks(12);
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(false);
    expect(chatProvider.spokenEvents).toHaveLength(1);
    expect(chatProvider.spokenEvents[0]).toContain('Handshake completion summary');

    // Duplicate idle after ready must NOT speak again.
    liveControlBrainBridge.ingestTimelineEvent(
      { type: 'session.state', sessionId: 'deck_chat_a', payload: { state: 'idle' } },
      eventScope,
    );
    await flushMicrotasks(6);
    expect(chatProvider.spokenEvents).toHaveLength(1);
  });

  it('AC5: automatically flushes offline hangup voice summary when the pooled WS emits connected (no manual flush)', async () => {
    const sentCallIds: string[] = [];
    let socketOnline = false;
    const poolHandlers = new Set<(msg: Record<string, unknown>) => void>();
    const pooledWs = {
      get connected() { return socketOnline; },
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        poolHandlers.add(fn);
        return () => poolHandlers.delete(fn);
      },
      onLatency: () => () => {},
      connect: () => {},
      disconnect: () => {},
      close: () => {},
      requestSessionList: () => {},
      requestAskResolvedSnapshot: () => {},
      sendSessionMessage: () => true,
      subSessionStop: () => {},
      sendSessionCommandUrgent: () => {},
      sendInput: () => {},
      sendLiveControlVoiceSummary: (_sessionName: string, payload: { callId: string }) => {
        if (!socketOnline) return false;
        sentCallIds.push(payload.callId);
        return true;
      },
    };

    const adapter = createLiveControlBrainHostAdapter({
      getAccountScope: () => 'acct-r3',
      getAuthUserId: () => 'u-1',
      getActiveBoundTarget: () => ({ serverId: 'srv-pool', externalRelayOrigin: null, accountUserId: null }),
      getSelectedServerId: () => 'srv-pool',
      getSessions: () => [{ name: 'deck_pool_chat', state: 'idle', label: 'Pool Chat' }],
      getActiveSessionName: () => 'deck_pool_chat',
      getBoundWs: (serverId) => serverId === 'srv-pool' ? pooledWs as never : null,
    });
    liveControlBrainBridge.registerHost(adapter);

    const pool = new AggregateWsPool();
    pool.acquire({
      key: 'srv-pool:acct-r3',
      serverId: 'srv-pool',
      accountScopeKey: 'acct-r3',
      maxEntries: 4,
      create: () => pooledWs as never,
    });
    pool.park('srv-pool:acct-r3');

    // Pin and hang up while offline -> queued (not yet sent).
    liveControlBrainBridge.pinChatSession('deck_pool_chat', 'Pool Chat');
    const sentImmediate = liveControlBrainBridge.sendVoiceSummaryOnHangup({
      callId: 'vc_pool_retry_1',
      startedAt: Date.now() - 5000,
      dispatchCount: 0,
      usedMediaModes: ['audio'],
      transcript: [{ id: 't1', role: 'user', text: 'Offline call turn', final: true, timestamp: Date.now() }],
    });
    expect(sentImmediate).toBe(false);
    liveControlBrainBridge.unbindLiveSession();
    liveControlBrainBridge.clearPinnedChatSession();
    expect(liveControlBrainBridge.hasTrackedSessions()).toBe(false);
    expect(liveControlBrainBridge.getPendingVoiceSummaryCount()).toBe(1);
    expect(sentCallIds).toEqual([]);

    // Real pooled socket reconnect event -> automatically flushes without calling flushPendingVoiceSummaries().
    socketOnline = true;
    for (const fn of poolHandlers) {
      fn({ type: 'session.event', event: 'connected', reason: 'socket_open' });
    }
    expect(sentCallIds).toEqual(['vc_pool_retry_1']);
    expect(liveControlBrainBridge.getPendingVoiceSummaryCount()).toBe(0);

    pool.evict('srv-pool:acct-r3');
  });
});
