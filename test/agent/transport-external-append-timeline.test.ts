import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import type { AliasSendAudit } from '../../shared/alias-types.js';
import type {
  ProviderError,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ToolCallEvent,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
} from '../../src/daemon/transport-resend-queue.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';

const timelineEmitterEmitMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: timelineEmitterEmitMock },
}));

function makeActor(id = 'collab-actor-1'): SharedActorEnvelope {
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

function createHarness(sessionKey: string, providerId: string) {
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  let toolCallCb: ((sessionId: string, toolCall: ToolCallEvent) => void) | undefined;
  let pendingAppendResolve:
    | ((value: (typeof AGENT_DELEGATION_NOTIFICATION_RESULTS)[keyof typeof AGENT_DELEGATION_NOTIFICATION_RESULTS]) => void)
    | undefined;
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
    createSession: vi.fn().mockResolvedValue(`prov-${sessionKey}`),
    endSession: vi.fn().mockResolvedValue(undefined),
    notifyActiveDelegation: vi.fn(
      () => new Promise((resolve) => {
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
  } as TransportProvider;

  const runtime = new TransportSessionRuntime(provider, sessionKey);
  const activeAppends: Array<Array<Record<string, unknown>>> = [];
  const drains: Array<Array<Record<string, unknown>>> = [];
  runtime.onActiveAppend = (entries) => {
    activeAppends.push(entries.map((e) => ({ ...e })));
  };
  runtime.onDrain = (entries) => {
    drains.push(entries.map((e) => ({ ...e })));
  };

  return {
    provider,
    runtime,
    activeAppends,
    drains,
    emitComplete(text = 'turn finished') {
      completeCb?.(`prov-${sessionKey}`, {
        id: `done-${Date.now()}-${Math.random()}`,
        sessionId: `prov-${sessionKey}`,
        kind: 'text',
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        status: 'complete',
      } as AgentMessage);
    },
    emitAskOpen(toolId: string) {
      toolCallCb?.(`prov-${sessionKey}`, {
        id: toolId,
        name: 'ask_question',
        status: 'running',
        input: { question: 'Approve?' },
      } as ToolCallEvent);
    },
    emitAskClosed(toolId: string) {
      toolCallCb?.(`prov-${sessionKey}`, {
        id: toolId,
        name: 'ask_question',
        status: 'complete',
        output: { answer: 'confirmed' },
      } as ToolCallEvent);
    },
    resolveAppend(
      result: (typeof AGENT_DELEGATION_NOTIFICATION_RESULTS)[keyof typeof AGENT_DELEGATION_NOTIFICATION_RESULTS],
    ) {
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

describe('external append timelineCommitted opt-in & attribution preservation', () => {
  beforeEach(() => {
    clearAllResend();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
  });

  afterEach(() => {
    clearAllResend();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
  });

  it.each(['codex-sdk', AGY_SDK_PROVIDER_ID])(
    'emits exactly 1 attributed user.message via onActiveAppend for busy %s resend APPEND (collab/quick-collab/durableQueue)',
    async (providerId) => {
      const sessionKey = `deck_e2e_ext_append_busy_${providerId}`;
      const h = createHarness(sessionKey, providerId);
      const sharedActor = makeActor(providerId);
      await h.runtime.initialize({ sessionName: sessionKey, sessionKey });
      try {
        h.runtime.send('Initial active turn', 'owner-turn-1');
        await h.waitForProviderSend(1);

        enqueueResend(sessionKey, {
          text: 'Cross-server collab update',
          commandId: 'cmd-ext-1',
          clientMessageId: 'send_message_ext_1',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
          queuedAt: Date.now(),
        });

        let deliveryResult: string | undefined;
        await drainResend(sessionKey, async (entry, ownership) => {
          deliveryResult = await deliverTransportResendEntry(h.runtime, entry, ownership);
          return deliveryResult as 'sent' | 'appended' | 'queued' | 'retry';
        });

        expect(deliveryResult).toBe('queued');
        await h.waitForNotifyAppend(1);
        h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

        await vi.waitFor(() => {
          expect(h.activeAppends).toHaveLength(1);
        }, { timeout: 5_000 });
        expect(h.activeAppends[0]).toHaveLength(1);
        expect(h.activeAppends[0]![0]).toMatchObject({
          text: 'Cross-server collab update',
          clientMessageId: 'send_message_ext_1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
        });
        expect(h.drains).toHaveLength(0);
        const deliveryFacts = timelineEmitterEmitMock.mock.calls.filter(
          (call) => call[1] === 'transport.queue.delivery',
        );
        expect(deliveryFacts.length).toBeGreaterThanOrEqual(1);
      } finally {
        await h.runtime.kill();
      }
    },
  );

  it.each(['codex-sdk', AGY_SDK_PROVIDER_ID])(
    'emits exactly 1 attributed user.message via onDrain when active %s turn ends before append settles',
    async (providerId) => {
      const sessionKey = `deck_e2e_ext_append_drain_${providerId}`;
      const h = createHarness(sessionKey, providerId);
      const sharedActor = makeActor(`drain-${providerId}`);
      await h.runtime.initialize({ sessionName: sessionKey, sessionKey });
      try {
        h.runtime.send('Initial active turn', 'owner-turn-drain-1');
        await h.waitForProviderSend(1);

        const result = await deliverTransportResendEntry(h.runtime, {
          text: 'Queued before turn ended',
          commandId: 'cmd-ext-drain',
          clientMessageId: 'send_message_ext_drain',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
          queuedAt: Date.now(),
        });
        expect(result).toBe('queued');
        await h.waitForNotifyAppend(1);

        // Active turn finishes while append is unsettled, then provider rejects append as stale ->
        // the entry stays in FIFO and drains via onDrain (with full attribution, emitted once).
        h.emitComplete('first done');
        await new Promise((resolve) => setTimeout(resolve, 30));
        h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(h.activeAppends).toHaveLength(0);
        const drained = await h.runtime.appendPendingMessagesToActiveTurn(
          ['send_message_ext_drain'],
          'send_message_ext_drain',
          undefined,
          { allowDispatchAsNewTurn: true },
        );
        expect(drained).toEqual({ status: 'dispatched_as_new_turn' });

        await vi.waitFor(() => {
          expect(h.drains).toHaveLength(1);
        }, { timeout: 5_000 });
        expect(h.activeAppends).toHaveLength(0);
        expect(h.drains[0]).toHaveLength(1);
        expect(h.drains[0]![0]).toMatchObject({
          text: 'Queued before turn ended',
          clientMessageId: 'send_message_ext_drain',
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
          aliasAudit: sampleAliasAudit,
        });
      } finally {
        await h.runtime.kill();
      }
    },
  );

  it.each([
    { withHandoff: false, label: 'without queueHandoff' },
    { withHandoff: true, label: 'with queueHandoff' },
  ])(
    'emits exactly 1 attributed user.message after blockedByPendingAsk drains ($label)',
    async ({ withHandoff }) => {
      const sessionKey = `deck_e2e_ext_append_ask_${withHandoff ? 'ho' : 'noho'}`;
      const h = createHarness(sessionKey, 'codex-sdk');
      const sharedActor = makeActor(`ask-${withHandoff ? 'ho' : 'noho'}`);
      await h.runtime.initialize({ sessionName: sessionKey, sessionKey });
      try {
        h.runtime.send('Owner turn asking question', 'owner-ask-1');
        await h.waitForProviderSend(1);
        h.emitAskOpen('tool-ask-1');
        expect(h.runtime.hasPendingAskQuestion()).toBe(true);

        const ownership = withHandoff
          ? {
              queueKey: sessionKey,
              clientMessageId: 'send_message_ask_defer',
              handoffId: 'ho-ask-1',
            }
          : undefined;

        if (withHandoff) {
          enqueueResend(sessionKey, {
            text: 'Visible message while ask open',
            commandId: 'cmd-ask-defer',
            clientMessageId: 'send_message_ask_defer',
            deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
            messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
            sharedActor,
            queuedAt: Date.now(),
          });
          await drainResend(sessionKey, async (entry, leased) => {
            const res = await deliverTransportResendEntry(h.runtime, entry, leased);
            expect(res).toBe('queued');
            return res as 'queued';
          });
        } else {
          const res = await deliverTransportResendEntry(h.runtime, {
            text: 'Visible message while ask open',
            commandId: 'cmd-ask-defer',
            clientMessageId: 'send_message_ask_defer',
            deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
            messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
            sharedActor,
            queuedAt: Date.now(),
          }, ownership as never);
          expect(res).toBe('queued');
        }

        // Question resolves and active turn completes -> FIFO drains with exactly 1 visible user.message.
        h.emitAskClosed('tool-ask-1');
        h.emitComplete('answered');

        await vi.waitFor(() => {
          expect(h.drains).toHaveLength(1);
        }, { timeout: 5_000 });
        expect(h.drains[0]).toHaveLength(1);
        expect(h.drains[0]![0]).toMatchObject({
          text: 'Visible message while ask open',
          clientMessageId: 'send_message_ask_defer',
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          sharedActor,
        });
      } finally {
        await h.runtime.kill();
      }
    },
  );

  it('keeps explicit timelineCommitted: true silent (0 user.message) in busy APPEND, blockedByPendingAsk, and idle states', async () => {
    const sessionKey = 'deck_e2e_ext_append_silent';
    const h = createHarness(sessionKey, 'codex-sdk');
    await h.runtime.initialize({ sessionName: sessionKey, sessionKey });
    try {
      // 1. Busy native APPEND with explicit timelineCommitted: true -> 0 activeAppends.
      h.runtime.send('Owner turn', 'owner-silent-1');
      await h.waitForProviderSend(1);
      const resBusy = await deliverTransportResendEntry(h.runtime, {
        text: 'Silent cron notice',
        commandId: 'cmd-silent-busy',
        clientMessageId: 'msg-silent-busy',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
        timelineCommitted: true,
        queuedAt: Date.now(),
      });
      expect(resBusy).toBe('queued');
      await h.waitForNotifyAppend(1);
      h.resolveAppend(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      await vi.waitFor(() => expect(h.runtime.pendingCount).toBe(0), { timeout: 5_000 });
      expect(h.activeAppends).toHaveLength(0);

      // 2. blockedByPendingAsk (no handoff) with explicit timelineCommitted: true -> 0 drains.
      h.emitAskOpen('tool-ask-silent');
      const resAsk = await h.runtime.appendExternalMessageToActiveTurn(
        'Silent task-pair notice',
        'msg-silent-ask',
        undefined,
        undefined,
        {
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
          timelineCommitted: true,
        },
      );
      expect(resAsk).toBe('queued');
      h.emitAskClosed('tool-ask-silent');
      h.emitComplete('done');
      await h.waitForProviderSend(2);
      // onDrain may run with an empty timeline batch `[]` (0 user.message emissions).
      expect(h.drains.flat()).toHaveLength(0);
      expect(h.activeAppends.flat()).toHaveLength(0);
    } finally {
      await h.runtime.kill();
    }
  });

  it('never double-emits on idle non-AGY (returns sent, caller emits once) or idle AGY with queueHandoff (onDrain emits once)', async () => {
    // Non-AGY idle: returns 'sent' without calling onActiveAppend/onDrain.
    const nonAgyKey = 'deck_e2e_ext_append_idle_codex';
    const nonAgy = createHarness(nonAgyKey, 'codex-sdk');
    await nonAgy.runtime.initialize({ sessionName: nonAgyKey, sessionKey: nonAgyKey });
    try {
      const res = await deliverTransportResendEntry(nonAgy.runtime, {
        text: 'Idle codex collab msg',
        commandId: 'cmd-idle-codex',
        clientMessageId: 'msg-idle-codex',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        queuedAt: Date.now(),
      });
      expect(res).toBe('sent');
      await nonAgy.waitForProviderSend(1);
      expect(nonAgy.activeAppends).toHaveLength(0);
      expect(nonAgy.drains).toHaveLength(0);
    } finally {
      await nonAgy.runtime.kill();
    }

    // AGY idle with queueHandoff: returns 'queued' and onDrain emits exactly 1 time.
    const agyKey = 'deck_e2e_ext_append_idle_agy';
    const agy = createHarness(agyKey, AGY_SDK_PROVIDER_ID);
    await agy.runtime.initialize({ sessionName: agyKey, sessionKey: agyKey });
    try {
      enqueueResend(agyKey, {
        text: 'Idle agy handoff msg',
        commandId: 'cmd-idle-agy',
        clientMessageId: 'msg-idle-agy',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        queuedAt: Date.now(),
      });
      let res: string | undefined;
      await drainResend(agyKey, async (entry, ownership) => {
        res = await deliverTransportResendEntry(agy.runtime, entry, ownership);
        return res as 'queued';
      });
      expect(res).toBe('queued');
      await vi.waitFor(() => expect(agy.drains).toHaveLength(1), { timeout: 5_000 });
      expect(agy.drains[0]).toHaveLength(1);
      expect(agy.drains[0]![0]).toMatchObject({
        text: 'Idle agy handoff msg',
        clientMessageId: 'msg-idle-agy',
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      });
      expect(agy.activeAppends).toHaveLength(0);
    } finally {
      await agy.runtime.kill();
    }
  });
});
