import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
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
});
