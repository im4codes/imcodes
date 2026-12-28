import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { PROVIDER_ERROR_CODES, type TransportProvider } from '../../src/agent/transport-provider.js';
import type { SessionRecord } from '../../src/store/session-store.js';

const sessionRecords = vi.hoisted(() => new Map<string, SessionRecord>());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn() },
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: (name: string) => sessionRecords.get(name),
  };
});

import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';
import {
  __resetQuickCollabHostContextForTests,
  prepareQuickCollabHostActivityPreamble,
  recordQuickCollabHostOutbound,
  recordQuickCollabHostReply,
} from '../../src/daemon/quick-collab-host-context.js';

function makeSessionRecord(name: string): SessionRecord {
  return {
    name,
    projectName: 'proj',
    role: 'brain',
    agentType: AGY_SDK_PROVIDER_ID,
    projectDir: '/tmp/proj',
    state: 'running',
    restarts: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as SessionRecord;
}

function makeProvider(
  sendImpl: (
    sessionId: string,
    payload: Record<string, unknown>,
    completeCb: ((sid: string, msg: AgentMessage) => void) | undefined,
  ) => Promise<void>,
  notifyImpl?: (sessionId: string, notification: { text: string }) => Promise<string>,
) {
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  const provider: TransportProvider = {
    id: AGY_SDK_PROVIDER_ID,
    displayName: 'Mock AG',
    connectionMode: 'sdk',
    sessionOwnership: 'managed',
    capabilities: {
      streaming: true,
      reasoning: false,
      toolCalling: true,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
      ...(notifyImpl
        ? { activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE }
        : {}),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    cancel: vi.fn(),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    initialize: async () => {},
    createSession: async () => 'prov-sess-hc-1',
    send: async (sessionId, payload) => sendImpl(sessionId, payload as unknown as Record<string, unknown>, completeCb),
    ...(notifyImpl ? { notifyActiveDelegation: async (sid: string, n: { text: string }) => notifyImpl(sid, n) } : {}),
    endSession: async () => {},
    listModels: async () => [],
    onDelta: () => () => undefined,
    onComplete: (cb) => {
      completeCb = cb;
      return () => { completeCb = undefined; };
    },
    onError: () => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: () => () => undefined,
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
  } as unknown as TransportProvider;
  return { provider };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 35));

describe('TransportSessionRuntime hostCollabActivity & wakeup coverage lifecycle', () => {
  beforeEach(() => {
    sessionRecords.clear();
    __resetQuickCollabHostContextForTests();
  });

  afterEach(() => {
    sessionRecords.clear();
    __resetQuickCollabHostContextForTests();
    vi.restoreAllMocks();
  });

  it('prepares activity at real dispatch time, releases on pre-acceptance failure, and commits on acceptance', async () => {
    const now = Date.now();
    const seenPayloads: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const { provider } = makeProvider(async (sessionId, payload, completeCb) => {
      seenPayloads.push(payload);
      attempt += 1;
      if (attempt === 1) {
        throw {
          code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message: 'fatal pre-acceptance rejection',
          recoverable: false,
        };
      }
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'done',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    });

    const sessionName = 'deck_hc_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({
        sessionKey: sessionName,
        sessionName,
        label: 'Brain',
      });

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_rt_1',
        targets: ['mini'],
        body: 'check flaky test',
        ts: now,
      }, now);

      // First turn fails permanently before acceptance -> injected, NOT committed.
      expect(runtime.send('please review', 'cmd-fail-1')).toBe('sent');
      await flush();
      expect(String(seenPayloads[0]?.messagePreamble ?? '')).toContain('check flaky test');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 10 })?.text).toContain('check flaky test');

      // Second turn is accepted -> injected AND committed.
      expect(runtime.send('please review retry', 'cmd-ok-2')).toBe('sent');
      await flush();
      expect(String(seenPayloads[1]?.messagePreamble ?? '')).toContain('check flaky test');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 20 })).toBeUndefined();
    } finally {
      await runtime.kill().catch(() => undefined);
    }
  });

  it('keeps activity unseen across queued edits and clearPendingMessages, and injects on edited dispatch', async () => {
    const now = Date.now();
    let releaseFirstSend!: () => void;
    const seenPayloads: Array<Record<string, unknown>> = [];
    const { provider } = makeProvider(async (sessionId, payload, completeCb) => {
      seenPayloads.push(payload);
      if (seenPayloads.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
      }
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'done',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    });

    const sessionName = 'deck_hc_edit_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({
        sessionKey: sessionName,
        sessionName,
        label: 'Brain',
      });

      expect(runtime.send('first active turn', 'cmd-active')).toBe('sent');
      await flush();

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_rt_edit',
        targets: ['server'],
        body: 'check deploy logs',
        ts: now,
      }, now);
      expect(runtime.send('original queued text', 'cmd-queued-1')).toBe('queued');
      expect(runtime.editPendingMessage('cmd-queued-1', 'edited queued text')).toBe(true);
      // Editing MUST NOT consume unseen activity.
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 10 })?.text).toContain('check deploy logs');

      // Releasing active turn dispatches the edited message WITH unseen activity and commits it.
      releaseFirstSend();
      await flush();
      expect(String(seenPayloads.at(-1)?.userMessage ?? '')).toContain('edited queued text');
      expect(String(seenPayloads.at(-1)?.messagePreamble ?? '')).toContain('check deploy logs');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 20 })).toBeUndefined();

      // Queued-then-cleared case MUST leave new activity unseen.
      let releaseSecond!: () => void;
      provider.send = async (sessionId, payload) => {
        seenPayloads.push(payload as unknown as Record<string, unknown>);
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
        void sessionId;
      };
      expect(runtime.send('blocking turn', 'cmd-block-2')).toBe('sent');
      await flush();
      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_rt_clear',
        targets: ['server'],
        body: 'survives clearPendingMessages',
        ts: now + 30,
      }, now + 30);
      expect(runtime.send('to be cleared', 'cmd-clear-2')).toBe('queued');
      runtime.clearPendingMessages('user_cleared');
      releaseSecond!();
      await flush();
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 40 })?.text).toContain('survives clearPendingMessages');
    } finally {
      releaseFirstSend?.();
      await runtime.kill().catch(() => undefined);
    }
  });

  it('includes unseen activity on native active-turn APPEND and commits only when delivered', async () => {
    const now = Date.now();
    let releaseFirstSend!: () => void;
    const appendedTexts: string[] = [];
    let notifyOutcome = AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    const { provider } = makeProvider(
      async (sessionId, _payload, completeCb) => {
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
        queueMicrotask(() => {
          completeCb?.(sessionId, {
            role: 'assistant',
            content: 'done',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        });
      },
      async (_sid, notification) => {
        appendedTexts.push(notification.text);
        return notifyOutcome;
      },
    );

    const sessionName = 'deck_hc_append_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({
        sessionKey: sessionName,
        sessionName,
        label: 'Brain',
      });

      expect(runtime.send('active turn', 'cmd-a1')).toBe('sent');
      await flush();

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_append_1',
        targets: ['mini'],
        body: 'check native append',
        ts: now,
      }, now);
      expect(runtime.send('steer message', 'cmd-append-1', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      })).toBe('queued');

      // First append attempt returns STALE -> activity stays unseen.
      const first = await runtime.appendPendingMessagesToActiveTurn(['cmd-append-1'], 'notif-1');
      expect(first.status).toBe('stale');
      expect(appendedTexts[0]).toContain('check native append');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 10 })?.text).toContain('check native append');

      // Second append attempt returns DELIVERED -> activity commits.
      notifyOutcome = AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      const second = await runtime.appendPendingMessagesToActiveTurn(['cmd-append-1'], 'notif-2');
      expect(second.status).toBe('delivered');
      expect(appendedTexts[1]).toContain('check native append');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 20 })).toBeUndefined();
    } finally {
      releaseFirstSend?.();
      await runtime.kill().catch(() => undefined);
    }
  });

  it('never injects or consumes unseen activity for /compact, /clear, /stop, or /model', async () => {
    const now = Date.now();
    const seenPayloads: Array<Record<string, unknown>> = [];
    const { provider } = makeProvider(async (sessionId, payload, completeCb) => {
      seenPayloads.push(payload);
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'ok',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    });

    const sessionName = 'deck_hc_ctrl_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({
        sessionKey: sessionName,
        sessionName,
        label: 'Brain',
      });

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_ctrl_1',
        targets: ['mini'],
        body: 'must survive slash controls',
        ts: now,
      }, now);

      for (const ctrl of ['/compact', '/clear', '/stop', '/model']) {
        expect(runtime.send(ctrl, `cmd-${ctrl}`)).toBe('sent');
        await flush();
      }
      for (const payload of seenPayloads) {
        expect(String(payload.messagePreamble ?? '')).not.toContain('must survive slash controls');
      }
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 50 })?.text).toContain('must survive slash controls');
    } finally {
      await runtime.kill().catch(() => undefined);
    }
  });

  it('commits self-host quickCollabWakeupCoverage only on provider acceptance (not on queued/clear or pre-acceptance failure)', async () => {
    const now = Date.now();
    const seenPayloads: Array<Record<string, unknown>> = [];
    let failNext = true;
    const { provider } = makeProvider(async (sessionId, payload, completeCb) => {
      seenPayloads.push(payload);
      if (failNext) {
        failNext = false;
        throw {
          code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message: 'wakeup rejected before acceptance',
          recoverable: false,
        };
      }
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'ack',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    });

    const sessionName = 'deck_hc_wk_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({
        sessionKey: sessionName,
        sessionName,
        label: 'Brain',
      });

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_wk_1',
        targets: ['mini'],
        body: 'original wakeup prompt',
        ts: now,
      }, now);
      recordQuickCollabHostReply(sessionName, {
        id: 'qcm_wk_1',
        correlationId: 'qcc_wk_1',
        fromAlias: 'mini',
        replyText: 'wakeup reply text',
        ts: now + 10,
      }, now + 10);

      // Synchronous 'sent' followed by pre-acceptance failure MUST leave covered IDs unseen.
      expect(runtime.send('fanin body', 'cmd-wk-fail', undefined, undefined, {
        quickCollabWakeupCoverage: { messageIds: ['qcm_wk_1'], correlationIds: ['qcc_wk_1'] },
      })).toBe('sent');
      await flush();
      expect(String(seenPayloads[0]?.messagePreamble ?? '')).not.toContain('original wakeup prompt');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 20 })?.text).toContain('wakeup reply text');

      // Accepted wakeup commits exact covered IDs and prevents late replay.
      expect(runtime.send('fanin body retry', 'cmd-wk-ok', undefined, undefined, {
        quickCollabWakeupCoverage: { messageIds: ['qcm_wk_1'], correlationIds: ['qcc_wk_1'] },
      })).toBe('sent');
      await flush();
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 30 })).toBeUndefined();

      // Late mirror for already-accepted wakeup ID is ignored.
      recordQuickCollabHostReply(sessionName, {
        id: 'qcm_wk_1',
        correlationId: 'qcc_wk_1',
        fromAlias: 'mini',
        replyText: 'wakeup reply text',
        ts: now + 40,
      }, now + 40);
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 50 })).toBeUndefined();
    } finally {
      await runtime.kill().catch(() => undefined);
    }
  });

  it('clears quickCollabWakeupCoverage in memory and SQLite when a queued fan-in is edited', async () => {
    const now = Date.now();
    let releaseFirstSend!: () => void;
    const seenPayloads: Array<Record<string, unknown>> = [];
    const { provider } = makeProvider(async (sessionId, payload, completeCb) => {
      seenPayloads.push(payload);
      if (seenPayloads.length === 1) {
        await new Promise<void>((resolve) => { releaseFirstSend = resolve; });
      }
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'ok',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    });

    const sessionName = 'deck_hc_wk_edit_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    const store = getTransportQueueStore();
    try {
      await runtime.initialize({ sessionKey: sessionName, sessionName, label: 'Brain' });
      expect(runtime.send('blocking turn', 'cmd-wk-edit-block')).toBe('sent');
      await flush();

      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_wk_edit',
        targets: ['mini'],
        body: 'old wakeup prompt must survive edit',
        ts: now,
      }, now);
      recordQuickCollabHostReply(sessionName, {
        id: 'qcm_wk_edit',
        correlationId: 'qcc_wk_edit',
        fromAlias: 'mini',
        replyText: 'old wakeup reply must survive edit',
        ts: now + 10,
      }, now + 10);

      // Persist durable queue material so SQLite edit stripping is exercised directly.
      const handoff = { handoffId: 'ho-wk-edit', clientMessageId: 'cmd-wk-edit' };
      store.enqueue({
        sessionName,
        clientMessageId: 'cmd-wk-edit',
        commandId: 'cmd-wk-edit',
        text: 'fanin wakeup text',
        placement: 'back',
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'cmd-wk-edit',
          text: 'fanin wakeup text',
          quickCollabWakeupCoverage: { messageIds: ['qcm_wk_edit'], correlationIds: ['qcc_wk_edit'] },
        }),
      });
      expect(runtime.send('fanin wakeup text', 'cmd-wk-edit', undefined, undefined, {
        quickCollabWakeupCoverage: { messageIds: ['qcm_wk_edit'], correlationIds: ['qcc_wk_edit'] },
        queueHandoff: handoff as any,
      })).toBe('queued');

      expect(runtime.editPendingMessage('cmd-wk-edit', 'brand new plain text')).toBe(true);
      const afterEditMaterial = store.readPrivateDispatchMaterial(sessionName, 'cmd-wk-edit', null);
      expect(afterEditMaterial).toBeTruthy();
      expect(JSON.parse(afterEditMaterial!).quickCollabWakeupCoverage).toBeUndefined();

      // In-memory entry no longer excludes old wakeup IDs — edited plain turn delivers them cleanly.
      const pending = runtime.pendingEntriesForResend.find((e) => e.clientMessageId === 'cmd-wk-edit');
      expect(pending?.quickCollabWakeupCoverage).toBeUndefined();
      // Replace edited message with a commandMode turn check: edit stripping guarantees old IDs are NOT excluded.
      releaseFirstSend();
      await flush();
      expect(String(seenPayloads.at(-1)?.userMessage ?? '')).toContain('brand new plain text');
      expect(String(seenPayloads.at(-1)?.messagePreamble ?? '')).toContain('old wakeup reply must survive edit');
    } finally {
      releaseFirstSend?.();
      await runtime.kill().catch(() => undefined);
    }
  });

  it('never injects or consumes unseen activity for peerAudit, delegationReply, or commandMode (normal or native APPEND)', async () => {
    const now = Date.now();
    let releaseBlocking!: () => void;
    const seenPayloads: Array<Record<string, unknown>> = [];
    const appendedTexts: string[] = [];
    const { provider } = makeProvider(
      async (sessionId, payload, completeCb) => {
        seenPayloads.push(payload);
        if (String(payload.userMessage ?? '').includes('blocking active')) {
          await new Promise<void>((resolve) => { releaseBlocking = resolve; });
        }
        queueMicrotask(() => {
          completeCb?.(sessionId, {
            role: 'assistant',
            content: 'ok',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        });
      },
      async (_sid, notification) => {
        appendedTexts.push(notification.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      },
    );

    const sessionName = 'deck_hc_private_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({ sessionKey: sessionName, sessionName, label: 'Brain' });
      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_priv_1',
        targets: ['mini'],
        body: 'private turns must not swallow this',
        ts: now,
      }, now);

      // Normal dispatch: peerAudit, delegationReply, commandMode stay byte-clean.
      expect(runtime.send('audit brief', 'cmd-pa-1', undefined, undefined, {
        peerAudit: { auditId: 'pa-1', role: 'auditor' } as any,
      })).toBe('sent');
      await flush();
      expect(runtime.send('delegation reply', 'cmd-dr-1', undefined, undefined, {
        delegationReply: { delegationId: 'del-1' },
      })).toBe('sent');
      await flush();
      expect(runtime.send('raw command', 'cmd-cm-1', undefined, undefined, {
        commandMode: true,
      })).toBe('sent');
      await flush();
      expect(runtime.send('scheduled cron check', 'cmd-sys-1', undefined, undefined, {
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      })).toBe('sent');
      await flush();
      expect(runtime.send('peer group message', 'cmd-agent-1', undefined, undefined, {
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      })).toBe('sent');
      await flush();
      for (const payload of seenPayloads) {
        expect(String(payload.messagePreamble ?? '')).not.toContain('private turns must not swallow this');
      }
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 10 })?.text).toContain('private turns must not swallow this');

      // Native active-turn APPEND: peerAudit, commandMode, SYSTEM cron, and AGENT peer stay byte-clean.
      expect(runtime.send('blocking active', 'cmd-blk-priv', undefined, undefined, { commandMode: true })).toBe('sent');
      await flush();
      expect(runtime.send('audit append', 'cmd-pa-app', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        peerAudit: { auditId: 'pa-2', role: 'auditor' } as any,
      })).toBe('queued');
      expect(runtime.send('cmd append', 'cmd-cm-app', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        commandMode: true,
      })).toBe('queued');
      expect(runtime.send('cron append', 'cmd-sys-app', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      })).toBe('queued');
      expect(runtime.send('peer append', 'cmd-agent-app', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      })).toBe('queued');
      await runtime.appendPendingMessagesToActiveTurn(['cmd-pa-app'], 'n-pa');
      await runtime.appendPendingMessagesToActiveTurn(['cmd-cm-app'], 'n-cm');
      await runtime.appendPendingMessagesToActiveTurn(['cmd-sys-app'], 'n-sys');
      await runtime.appendPendingMessagesToActiveTurn(['cmd-agent-app'], 'n-agent');
      for (const t of appendedTexts) {
        expect(t).not.toContain('private turns must not swallow this');
      }
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 20 })?.text).toContain('private turns must not swallow this');

      releaseBlocking!();
      await flush();
      // Subsequent ordinary user send receives and commits the unseen activity.
      expect(runtime.send('normal user message', 'cmd-norm-priv')).toBe('sent');
      await flush();
      expect(String(seenPayloads.at(-1)?.messagePreamble ?? '')).toContain('private turns must not swallow this');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 30 })).toBeUndefined();
    } finally {
      releaseBlocking?.();
      await runtime.kill().catch(() => undefined);
    }
  });

  it('splits mixed SYSTEM+USER batches in FIFO drain and native batch APPEND without leaking activity to SYSTEM', async () => {
    const now = Date.now();
    let releaseBlocking!: () => void;
    const seenPayloads: Array<Record<string, unknown>> = [];
    const appendedTexts: string[] = [];
    const { provider } = makeProvider(
      async (sessionId, payload, completeCb) => {
        seenPayloads.push(payload);
        if (String(payload.userMessage ?? '').includes('block mixed')) {
          await new Promise<void>((resolve) => { releaseBlocking = resolve; });
        }
        queueMicrotask(() => {
          completeCb?.(sessionId, {
            role: 'assistant',
            content: 'ok',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        });
      },
      async (_sid, notification) => {
        appendedTexts.push(notification.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      },
    );

    const sessionName = 'deck_hc_mixed_brain';
    sessionRecords.set(sessionName, makeSessionRecord(sessionName));
    const runtime = new TransportSessionRuntime(provider, sessionName);
    try {
      await runtime.initialize({ sessionKey: sessionName, sessionName, label: 'Brain' });

      // 1. Mixed FIFO drain: [SYSTEM cron, USER] -> SYSTEM runs first WITHOUT activity, USER runs next WITH activity once.
      expect(runtime.send('block mixed fifo', 'cmd-mb-1', undefined, undefined, { commandMode: true })).toBe('sent');
      await flush();
      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_mixed_fifo',
        targets: ['mini'],
        body: 'mixed fifo activity',
        ts: now,
      }, now);
      expect(runtime.send('cron job msg', 'cmd-mf-sys', undefined, undefined, {
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      })).toBe('queued');
      expect(runtime.send('user followup msg', 'cmd-mf-user')).toBe('queued');
      releaseBlocking();
      await flush();
      await flush();

      const sysTurn = seenPayloads.find((p) => String(p.userMessage ?? '').includes('cron job msg'));
      const userTurn = seenPayloads.find((p) => String(p.userMessage ?? '').includes('user followup msg'));
      expect(sysTurn).toBeTruthy();
      expect(userTurn).toBeTruthy();
      expect(String(sysTurn!.messagePreamble ?? '')).not.toContain('mixed fifo activity');
      expect(String(userTurn!.messagePreamble ?? '')).toContain('mixed fifo activity');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 10 })).toBeUndefined();

      // 2. Mixed native batch APPEND: [SYSTEM cron, USER] -> SYSTEM append stays clean, USER append receives activity once.
      expect(runtime.send('block mixed append', 'cmd-mb-2', undefined, undefined, { commandMode: true })).toBe('sent');
      await flush();
      recordQuickCollabHostOutbound(sessionName, {
        id: 'qcc_mixed_append',
        targets: ['mini'],
        body: 'mixed append activity',
        ts: now + 20,
      }, now + 20);
      expect(runtime.send('append cron msg', 'cmd-ma-sys', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      })).toBe('queued');
      expect(runtime.send('append user msg', 'cmd-ma-user', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      })).toBe('queued');

      const res = await runtime.appendPendingMessagesToActiveTurn(['cmd-ma-sys', 'cmd-ma-user'], 'notif-mixed');
      expect(res.status).toBe('delivered');
      expect(appendedTexts).toHaveLength(2);
      expect(appendedTexts[0]).toContain('append cron msg');
      expect(appendedTexts[0]).not.toContain('mixed append activity');
      expect(appendedTexts[1]).toContain('append user msg');
      expect(appendedTexts[1]).toContain('mixed append activity');
      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: now + 30 })).toBeUndefined();
    } finally {
      releaseBlocking?.();
      await runtime.kill().catch(() => undefined);
    }
  });
});
