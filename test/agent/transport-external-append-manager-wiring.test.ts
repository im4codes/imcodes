import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import type { AliasSendAudit } from '../../shared/alias-types.js';
import {
  CHAT_MESSAGE_ORIGINS,
  USER_MESSAGE_ORIGIN_FIELDS,
} from '../../shared/chat-message-origin.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import {
  drainTransportResendQueueForDispatch,
  getTransportRuntime,
  launchTransportSession,
  stopTransportRuntimeSession,
} from '../../src/agent/session-manager.js';
import type {
  ProviderError,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ToolCallEvent,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import {
  clearAllResend,
  enqueueResend,
  getResendCount,
} from '../../src/daemon/transport-resend-queue.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import * as store from '../../src/store/session-store.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';

type ActiveNotificationResult =
  (typeof AGENT_DELEGATION_NOTIFICATION_RESULTS)[keyof typeof AGENT_DELEGATION_NOTIFICATION_RESULTS];

interface ControllableProviderHandle {
  provider: TransportProvider;
  emitComplete: (text?: string) => void;
  emitAskOpen: (toolId: string) => void;
  emitAskClosed: (toolId: string) => void;
  resolveAppend: (result: ActiveNotificationResult) => void;
  waitForProviderSend: (expectedCalls?: number) => Promise<void>;
  waitForNotifyAppend: (expectedCalls?: number) => Promise<void>;
}

const providerState = vi.hoisted(() => ({
  current: null as TransportProvider | null,
}));

vi.mock('../../src/agent/provider-registry.js', () => ({
  ensureProviderConnected: async () => providerState.current,
  getProvider: () => providerState.current,
  registerProviderRoute: vi.fn(),
  unregisterProviderRoute: vi.fn(),
}));

vi.mock('../../src/agent/runtime-context-bootstrap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/runtime-context-bootstrap.js')>();
  return {
    ...actual,
    resolveTransportContextBootstrap: async () => ({ namespace: undefined, diagnostics: [] }),
    buildTransportStartupMemory: async () => undefined,
  };
});

vi.mock('../../src/daemon/session-resource-service.js', () => ({
  registerTmuxSessionResource: async () => undefined,
  releaseSessionChildResources: async () => ({ released: 0, failed: 0 }),
  releaseSessionResources: async () => ({ released: 0, failed: 0 }),
  initializeSessionResourceLifecycle: async () => ({ released: 0, preserved: 0, failed: 0 }),
  resourceOwnerEnv: () => ({}),
}));

function makeActor(id: string): SharedActorEnvelope {
  return {
    version: 1,
    actionId: `act-${id}`,
    queuedAt: 1700000000000,
    snapshot: {
      target: { kind: 'main', serverId: 'srv-peer', sessionName: 'deck_e2e_peer_brain' },
      actor: { userId: 'u-peer', displayName: 'Peer Agent', role: 'participant' },
    },
  } as unknown as SharedActorEnvelope;
}

const sampleAliasAudit: AliasSendAudit = {
  version: 1,
  resolved: [{ alias: 'ops', value: 'ops-val' }],
} as unknown as AliasSendAudit;

function createControllableProvider(providerId: string): ControllableProviderHandle {
  let activeSessionId = `prov-${providerId}`;
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  let toolCallCb: ((sessionId: string, toolCall: ToolCallEvent) => void) | undefined;
  let pendingAppendResolve: ((value: ActiveNotificationResult) => void) | undefined;

  const provider: TransportProvider = {
    id: providerId,
    connectionMode: 'persistent',
    sessionOwnership: 'provider',
    capabilities: {
      streaming: true,
      toolCalling: false,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
      activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    send: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn(async (config: { sessionKey?: string }) => {
      activeSessionId = `prov-${config.sessionKey ?? providerId}`;
      return activeSessionId;
    }),
    endSession: vi.fn().mockResolvedValue(undefined),
    listModels: vi.fn().mockResolvedValue({ models: [] }),
    notifyActiveDelegation: vi.fn(
      () => new Promise<ActiveNotificationResult>((resolve) => {
        pendingAppendResolve = resolve;
      }),
    ),
    onDelta: (_cb: (sessionId: string, delta: MessageDelta) => void) => () => undefined,
    onComplete: (cb: (sessionId: string, message: AgentMessage) => void) => {
      completeCb = cb;
      return () => undefined;
    },
    onError: (_cb: (sessionId: string, error: ProviderError) => void) => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: (_cb: (sessionId: string, status: ProviderStatusUpdate) => void) => () => undefined,
    onUsage: (_cb: (sessionId: string, update: ProviderUsageUpdate) => void) => () => undefined,
    onToolCall: (cb: (sessionId: string, toolCall: ToolCallEvent) => void) => {
      toolCallCb = cb;
      return () => undefined;
    },
    respondApproval: vi.fn().mockResolvedValue(undefined),
  } as unknown as TransportProvider;

  return {
    provider,
    emitComplete(text = 'turn finished') {
      completeCb?.(activeSessionId, {
        id: `done-${Date.now()}-${Math.random()}`,
        sessionId: activeSessionId,
        kind: 'text',
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        status: 'complete',
      } as AgentMessage);
    },
    emitAskOpen(toolId: string) {
      toolCallCb?.(activeSessionId, {
        id: toolId,
        name: 'ask_question',
        status: 'running',
        input: { question: 'Approve?' },
      } as ToolCallEvent);
    },
    emitAskClosed(toolId: string) {
      toolCallCb?.(activeSessionId, {
        id: toolId,
        name: 'ask_question',
        status: 'complete',
        output: { answer: 'confirmed' },
      } as ToolCallEvent);
    },
    resolveAppend(result: ActiveNotificationResult) {
      const fn = pendingAppendResolve;
      pendingAppendResolve = undefined;
      fn?.(result);
    },
    async waitForProviderSend(expectedCalls = 1) {
      await vi.waitFor(() => {
        expect((provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(expectedCalls);
      }, { timeout: 5_000 });
    },
    async waitForNotifyAppend(expectedCalls = 1) {
      await vi.waitFor(() => {
        expect((provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(expectedCalls);
      }, { timeout: 5_000 });
    },
  };
}

interface CapturedUserMessage {
  sessionName: string;
  payload: Record<string, unknown>;
  opts?: { eventId?: string; source?: string; confidence?: string };
}

function collectUserMessages(
  emitSpy: ReturnType<typeof vi.spyOn>,
  sessionName: string,
): CapturedUserMessage[] {
  return emitSpy.mock.calls
    .filter((call) => call[0] === sessionName && call[1] === 'user.message')
    .map((call) => ({
      sessionName: call[0] as string,
      payload: (call[2] ?? {}) as Record<string, unknown>,
      opts: call[3] as { eventId?: string; source?: string; confidence?: string } | undefined,
    }));
}

function userMessagesForId(
  emitSpy: ReturnType<typeof vi.spyOn>,
  sessionName: string,
  clientMessageId: string,
): CapturedUserMessage[] {
  const expectedEventId = `transport-user:${clientMessageId}`;
  return collectUserMessages(emitSpy, sessionName).filter(
    (event) => event.payload.clientMessageId === clientMessageId || event.opts?.eventId === expectedEventId,
  );
}

function expectSingleAttributedUserMessage(
  emitSpy: ReturnType<typeof vi.spyOn>,
  expected: {
    sessionName: string;
    clientMessageId: string;
    text: string;
    origin: string;
    sharedActor?: SharedActorEnvelope;
    aliasAudit?: AliasSendAudit;
  },
): void {
  const all = collectUserMessages(emitSpy, expected.sessionName);
  const idless = all.filter(
    (event) => !event.payload.clientMessageId && !event.opts?.eventId,
  );
  expect(idless).toHaveLength(0);

  const matches = userMessagesForId(emitSpy, expected.sessionName, expected.clientMessageId);
  expect(matches).toHaveLength(1);
  const [event] = matches;
  expect(event!.opts?.eventId).toBe(`transport-user:${expected.clientMessageId}`);
  expect(event!.payload.text).toBe(expected.text);
  expect(event!.payload.clientMessageId).toBe(expected.clientMessageId);
  expect(event!.payload[USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]).toBe(expected.origin);
  if (expected.sharedActor) {
    expect(event!.payload.sharedActor).toEqual(expected.sharedActor);
  }
  if (expected.aliasAudit) {
    expect(event!.payload.aliasAudit).toEqual(expected.aliasAudit);
  }
}

describe('transport external append real session-manager + timelineEmitter wiring', () => {
  let home: string;
  let emitSpy: ReturnType<typeof vi.spyOn>;
  const launchedNames = new Set<string>();

  async function launchControlled(sessionName: string, providerId: string): Promise<ControllableProviderHandle> {
    const handle = createControllableProvider(providerId);
    providerState.current = handle.provider;
    launchedNames.add(sessionName);
    await launchTransportSession({
      name: sessionName,
      projectName: 'e2e_ext_wiring',
      role: 'brain',
      agentType: providerId as 'codex-sdk' | typeof AGY_SDK_PROVIDER_ID,
      projectDir: home,
      fresh: true,
      identityPrompt: 'fixture',
    });
    return handle;
  }

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), 'imcodes-ext-append-mgr-'));
    mkdirSync(path.join(home, '.imcodes'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('IMCODES_HOME', path.join(home, '.imcodes'));
    clearAllResend();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    store.resetSessionStoreAuthorityForTests();
    await store.loadStore({ probe: false });
    emitSpy = vi.spyOn(timelineEmitter, 'emit');
  }, 30_000);

  afterEach(async () => {
    const names = new Set([...launchedNames, ...store.listSessions().map(({ name }) => name)]);
    await Promise.all([...names].map((name) => stopTransportRuntimeSession(name).catch(() => {})));
    launchedNames.clear();
    providerState.current = null;
    emitSpy?.mockRestore();
    clearAllResend();
    await store.flushStore().catch(() => {});
    await drainSessionTestPersistence();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    store.resetSessionStoreAuthorityForTests();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }, 30_000);

  it.each(['codex-sdk', AGY_SDK_PROVIDER_ID])(
    'emits exactly 1 attributed user.message on busy %s native APPEND acceptance via real onActiveAppend wiring',
    async (providerId) => {
      const sessionName = `deck_e2e_mgr_busy_${providerId}_brain`;
      const h = await launchControlled(sessionName, providerId);
      const runtime = getTransportRuntime(sessionName)!;
      const sharedActor = makeActor(`mgr-busy-${providerId}`);

      runtime.send('Initial active turn', 'owner-turn-busy-1', undefined, undefined, {
        timelineCommitted: true,
      });
      await h.waitForProviderSend(1);

      enqueueResend(sessionName, {
        text: 'Cross-server collab update',
        commandId: 'cmd-mgr-busy-1',
        clientMessageId: 'send_msg_mgr_busy_1',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        sharedActor,
        aliasAudit: sampleAliasAudit,
        recipient: runtime.recipientIdentity,
        queuedAt: Date.now(),
      });

      await drainTransportResendQueueForDispatch(sessionName);
      await h.waitForNotifyAppend(1);
      // Not yet emitted before provider settles.
      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(0);

      h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      await vi.waitFor(() => {
        expect(userMessagesForId(emitSpy, sessionName, 'send_msg_mgr_busy_1')).toHaveLength(1);
      }, { timeout: 5_000 });

      expectSingleAttributedUserMessage(emitSpy, {
        sessionName,
        clientMessageId: 'send_msg_mgr_busy_1',
        text: 'Cross-server collab update',
        origin: CHAT_MESSAGE_ORIGINS.AGENT,
        sharedActor,
        aliasAudit: sampleAliasAudit,
      });
      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(1);
    },
  );

  it.each(['codex-sdk', AGY_SDK_PROVIDER_ID])(
    'emits exactly 1 attributed user.message on busy %s APPEND falling back to real onDrain wiring',
    async (providerId) => {
      const sessionName = `deck_e2e_mgr_drain_${providerId}_brain`;
      const h = await launchControlled(sessionName, providerId);
      const runtime = getTransportRuntime(sessionName)!;
      const sharedActor = makeActor(`mgr-drain-${providerId}`);

      runtime.send('Initial active turn', 'owner-turn-drain-1', undefined, undefined, {
        timelineCommitted: true,
      });
      await h.waitForProviderSend(1);

      enqueueResend(sessionName, {
        text: 'Fallback drain message',
        commandId: 'cmd-mgr-drain-1',
        clientMessageId: 'send_msg_mgr_drain_1',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        sharedActor,
        aliasAudit: sampleAliasAudit,
        recipient: runtime.recipientIdentity,
        queuedAt: Date.now(),
      });

      await drainTransportResendQueueForDispatch(sessionName);
      await h.waitForNotifyAppend(1);

      // Active turn ends before append settles -> STALE -> drains through real onDrain.
      h.emitComplete('first done');
      await new Promise((resolve) => setTimeout(resolve, 30));
      h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(0);

      const drained = await runtime.appendPendingMessagesToActiveTurn(
        ['send_msg_mgr_drain_1'],
        'send_msg_mgr_drain_1',
        undefined,
        { allowDispatchAsNewTurn: true },
      );
      expect(drained).toEqual({ status: 'dispatched_as_new_turn' });

      await vi.waitFor(() => {
        expect(userMessagesForId(emitSpy, sessionName, 'send_msg_mgr_drain_1')).toHaveLength(1);
      }, { timeout: 5_000 });

      expectSingleAttributedUserMessage(emitSpy, {
        sessionName,
        clientMessageId: 'send_msg_mgr_drain_1',
        text: 'Fallback drain message',
        origin: CHAT_MESSAGE_ORIGINS.AGENT,
        sharedActor,
        aliasAudit: sampleAliasAudit,
      });
      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(1);
    },
  );

  it.each([
    { withHandoff: false, label: 'without queueHandoff' },
    { withHandoff: true, label: 'with queueHandoff' },
  ])(
    'emits exactly 1 attributed user.message after blockedByPendingAsk drains ($label)',
    async ({ withHandoff }) => {
      const sessionName = `deck_e2e_mgr_ask_${withHandoff ? 'ho' : 'noho'}_brain`;
      const h = await launchControlled(sessionName, 'codex-sdk');
      const runtime = getTransportRuntime(sessionName)!;
      const sharedActor = makeActor(`mgr-ask-${withHandoff ? 'ho' : 'noho'}`);

      runtime.send('Owner turn asking question', 'owner-ask-1', undefined, undefined, {
        timelineCommitted: true,
      });
      await h.waitForProviderSend(1);
      h.emitAskOpen('tool-ask-1');
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      const clientMessageId = `send_msg_mgr_ask_${withHandoff ? 'ho' : 'noho'}`;
      if (withHandoff) {
        enqueueResend(sessionName, {
          text: 'Visible message while ask open',
          commandId: `cmd-${clientMessageId}`,
          clientMessageId,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
          recipient: runtime.recipientIdentity,
          queuedAt: Date.now(),
        });
        await drainTransportResendQueueForDispatch(sessionName);
      } else {
        const res = await deliverTransportResendEntry(runtime, {
          text: 'Visible message while ask open',
          commandId: `cmd-${clientMessageId}`,
          clientMessageId,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
          queuedAt: Date.now(),
        });
        expect(res).toBe('queued');
      }

      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(0);
      h.emitAskClosed('tool-ask-1');
      h.emitComplete('answered');

      await vi.waitFor(() => {
        expect(userMessagesForId(emitSpy, sessionName, clientMessageId)).toHaveLength(1);
      }, { timeout: 5_000 });

      expectSingleAttributedUserMessage(emitSpy, {
        sessionName,
        clientMessageId,
        text: 'Visible message while ask open',
        origin: CHAT_MESSAGE_ORIGINS.AGENT,
        sharedActor,
        aliasAudit: sampleAliasAudit,
      });
      expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(1);
    },
  );

  it('emits exactly 1 attributed user.message on idle codex-sdk (sent) and idle agy-sdk with queueHandoff (queued->drain)', async () => {
    const codexSession = 'deck_e2e_mgr_idle_codex_brain';
    const codex = await launchControlled(codexSession, 'codex-sdk');
    const codexRuntime = getTransportRuntime(codexSession)!;
    const codexActor = makeActor('mgr-idle-codex');

    enqueueResend(codexSession, {
      text: 'Idle codex collab msg',
      commandId: 'cmd-mgr-idle-codex',
      clientMessageId: 'msg_mgr_idle_codex',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor: codexActor,
      aliasAudit: sampleAliasAudit,
      recipient: codexRuntime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(codexSession);
    await codex.waitForProviderSend(1);
    expectSingleAttributedUserMessage(emitSpy, {
      sessionName: codexSession,
      clientMessageId: 'msg_mgr_idle_codex',
      text: 'Idle codex collab msg',
      origin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor: codexActor,
      aliasAudit: sampleAliasAudit,
    });
    expect(collectUserMessages(emitSpy, codexSession)).toHaveLength(1);

    const agySession = 'deck_e2e_mgr_idle_agy_brain';
    const agy = await launchControlled(agySession, AGY_SDK_PROVIDER_ID);
    const agyRuntime = getTransportRuntime(agySession)!;
    const agyActor = makeActor('mgr-idle-agy');

    enqueueResend(agySession, {
      text: 'Idle agy handoff msg',
      commandId: 'cmd-mgr-idle-agy',
      clientMessageId: 'msg_mgr_idle_agy',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor: agyActor,
      aliasAudit: sampleAliasAudit,
      recipient: agyRuntime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(agySession);
    await agy.waitForProviderSend(1);
    await vi.waitFor(() => {
      expect(userMessagesForId(emitSpy, agySession, 'msg_mgr_idle_agy')).toHaveLength(1);
    }, { timeout: 5_000 });
    expectSingleAttributedUserMessage(emitSpy, {
      sessionName: agySession,
      clientMessageId: 'msg_mgr_idle_agy',
      text: 'Idle agy handoff msg',
      origin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor: agyActor,
      aliasAudit: sampleAliasAudit,
    });
    expect(collectUserMessages(emitSpy, agySession)).toHaveLength(1);
  });

  it('keeps explicit timelineCommitted: true completely silent (0 user.message including ID-less merges) across idle, busy APPEND, and blockedByPendingAsk', async () => {
    // 1. Idle codex-sdk (sent path)
    const idleCodexSession = 'deck_e2e_mgr_silent_idle_codex_brain';
    const idleCodex = await launchControlled(idleCodexSession, 'codex-sdk');
    const idleCodexRuntime = getTransportRuntime(idleCodexSession)!;
    enqueueResend(idleCodexSession, {
      text: 'Silent idle codex notice',
      commandId: 'cmd-silent-idle-codex',
      clientMessageId: 'msg_silent_idle_codex',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      timelineCommitted: true,
      recipient: idleCodexRuntime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(idleCodexSession);
    await idleCodex.waitForProviderSend(1);
    expect(collectUserMessages(emitSpy, idleCodexSession)).toHaveLength(0);

    // 2. Idle agy-sdk (queueHandoff -> drain path)
    const idleAgySession = 'deck_e2e_mgr_silent_idle_agy_brain';
    const idleAgy = await launchControlled(idleAgySession, AGY_SDK_PROVIDER_ID);
    const idleAgyRuntime = getTransportRuntime(idleAgySession)!;
    enqueueResend(idleAgySession, {
      text: 'Silent idle agy notice',
      commandId: 'cmd-silent-idle-agy',
      clientMessageId: 'msg_silent_idle_agy',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      timelineCommitted: true,
      recipient: idleAgyRuntime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(idleAgySession);
    await idleAgy.waitForProviderSend(1);
    await vi.waitFor(() => expect(idleAgyRuntime.pendingCount).toBe(0), { timeout: 5_000 });
    expect(collectUserMessages(emitSpy, idleAgySession)).toHaveLength(0);

    // 3. Busy native APPEND + blockedByPendingAsk drain (no handoff)
    const busySession = 'deck_e2e_mgr_silent_busy_brain';
    const busy = await launchControlled(busySession, 'codex-sdk');
    const busyRuntime = getTransportRuntime(busySession)!;
    busyRuntime.send('Owner turn', 'owner-silent-busy', undefined, undefined, {
      timelineCommitted: true,
    });
    await busy.waitForProviderSend(1);

    enqueueResend(busySession, {
      text: 'Silent busy cron notice',
      commandId: 'cmd-silent-busy',
      clientMessageId: 'msg_silent_busy',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      timelineCommitted: true,
      recipient: busyRuntime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(busySession);
    await busy.waitForNotifyAppend(1);
    busy.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await vi.waitFor(() => expect(busyRuntime.pendingCount).toBe(0), { timeout: 5_000 });
    expect(collectUserMessages(emitSpy, busySession)).toHaveLength(0);

    busy.emitAskOpen('tool-ask-silent');
    const resAsk = await busyRuntime.appendExternalMessageToActiveTurn(
      'Silent task-pair notice',
      'msg_silent_ask',
      undefined,
      undefined,
      {
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
        timelineCommitted: true,
      },
    );
    expect(resAsk).toBe('queued');
    busy.emitAskClosed('tool-ask-silent');
    busy.emitComplete('done');
    await busy.waitForProviderSend(2);
    expect(collectUserMessages(emitSpy, busySession)).toHaveLength(0);
  });

  it('does not double-emit when an already-projected message is recovered/replayed while busy or idle', async () => {
    const sessionName = 'deck_e2e_mgr_replay_recovery_brain';
    const h = await launchControlled(sessionName, 'codex-sdk');
    const runtime = getTransportRuntime(sessionName)!;
    const sharedActor = makeActor('mgr-replay');

    // First delivery while busy: emits exactly 1 attributed user.message.
    runtime.send('Owner turn', 'owner-replay-1', undefined, undefined, {
      timelineCommitted: true,
    });
    await h.waitForProviderSend(1);

    enqueueResend(sessionName, {
      text: 'Visible message with retry',
      commandId: 'cmd-replay-1',
      clientMessageId: 'msg_replay_1',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor,
      aliasAudit: sampleAliasAudit,
      recipient: runtime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(sessionName);
    await h.waitForNotifyAppend(1);
    h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await vi.waitFor(() => {
      expect(userMessagesForId(emitSpy, sessionName, 'msg_replay_1')).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(getTransportQueueStore().hasDeliveryTombstone(sessionName, 'msg_replay_1')).toBe(true);

    // Recovery 1: re-enqueue same already-projected message with timelineCommitted: true while busy.
    enqueueResend(sessionName, {
      text: 'Visible message with retry',
      commandId: 'cmd-replay-1',
      clientMessageId: 'msg_replay_1',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor,
      aliasAudit: sampleAliasAudit,
      timelineCommitted: true,
      recipient: runtime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(sessionName);
    await vi.waitFor(() => expect(getResendCount(sessionName)).toBe(0), { timeout: 5_000 });

    // Complete active turn, then verify Recovery 2 while idle (sent path with timelineCommitted: true).
    h.emitComplete('turn 1 done');
    await vi.waitFor(() => expect(runtime.sending).toBe(false), { timeout: 5_000 });

    enqueueResend(sessionName, {
      text: 'Visible message with retry',
      commandId: 'cmd-replay-1',
      clientMessageId: 'msg_replay_1',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor,
      aliasAudit: sampleAliasAudit,
      timelineCommitted: true,
      recipient: runtime.recipientIdentity,
      queuedAt: Date.now(),
    });
    await drainTransportResendQueueForDispatch(sessionName);
    await vi.waitFor(() => expect(getResendCount(sessionName)).toBe(0), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Across initial busy append + busy recovery + idle recovery: still strictly 1 user.message.
    expectSingleAttributedUserMessage(emitSpy, {
      sessionName,
      clientMessageId: 'msg_replay_1',
      text: 'Visible message with retry',
      origin: CHAT_MESSAGE_ORIGINS.AGENT,
      sharedActor,
      aliasAudit: sampleAliasAudit,
    });
    expect(collectUserMessages(emitSpy, sessionName)).toHaveLength(1);
  });
});
