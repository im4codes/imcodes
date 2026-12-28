import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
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

function makeProvider(sendImpl: (sessionId: string, completeCb: ((sid: string, msg: AgentMessage) => void) | undefined) => Promise<void>) {
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  let errorCb: ((sessionId: string, error: unknown) => void) | undefined;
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
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    cancel: vi.fn(),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    initialize: async () => {},
    createSession: async () => 'prov-sess-hc-1',
    send: async (sessionId) => sendImpl(sessionId, completeCb),
    endSession: async () => {},
    listModels: async () => [],
    onDelta: () => () => undefined,
    onComplete: (cb) => {
      completeCb = cb;
      return () => { completeCb = undefined; };
    },
    onError: (cb) => {
      errorCb = cb;
      return () => { errorCb = undefined; };
    },
    onApprovalRequest: () => undefined,
    onStatus: () => () => undefined,
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
  } as unknown as TransportProvider;
  return { provider, triggerError: (sid: string, err: unknown) => errorCb?.(sid, err) };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

describe('TransportSessionRuntime hostCollabActivity commit/release lifecycle', () => {
  beforeEach(() => {
    sessionRecords.clear();
    __resetQuickCollabHostContextForTests();
  });

  afterEach(() => {
    sessionRecords.clear();
    __resetQuickCollabHostContextForTests();
    vi.restoreAllMocks();
  });

  it('releases unseen activity on permanent pre-acceptance send failure and commits once provider accepts', async () => {
    let attempt = 0;
    const { provider } = makeProvider(async (sessionId, completeCb) => {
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
        ts: 1_000,
      }, 1_000);

      // First turn fails permanently before provider acceptance -> activity MUST remain unseen.
      const firstPrep = prepareQuickCollabHostActivityPreamble(sessionName, { now: 1_100 });
      expect(firstPrep).toBeTruthy();
      runtime.registerHostCollabActivity('cmd-fail-1', firstPrep!);
      expect(runtime.send('please review', 'cmd-fail-1', undefined, firstPrep!.text)).toBe('sent');
      await flush();

      const afterFailure = prepareQuickCollabHostActivityPreamble(sessionName, { now: 1_200 });
      expect(afterFailure).toBeTruthy();
      expect(afterFailure!.text).toContain('check flaky test');

      // Second turn is accepted by provider -> activity MUST commit and clear.
      runtime.registerHostCollabActivity('cmd-ok-2', afterFailure!);
      expect(runtime.send('please review retry', 'cmd-ok-2', undefined, afterFailure!.text)).toBe('sent');
      await flush();

      expect(prepareQuickCollabHostActivityPreamble(sessionName, { now: 1_300 })).toBeUndefined();
    } finally {
      await runtime.kill().catch(() => undefined);
    }
  });

  it('releases queued hostCollabActivity without committing when pending messages are cleared', async () => {
    let releaseFirstSend!: () => void;
    const { provider } = makeProvider(async (sessionId, completeCb) => {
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
    });

    const sessionName = 'deck_hc_clear_brain';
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
        id: 'qcc_rt_clear',
        targets: ['server'],
        body: 'check deploy logs',
        ts: 2_000,
      }, 2_000);
      const queuedPrep = prepareQuickCollabHostActivityPreamble(sessionName, { now: 2_100 });
      expect(queuedPrep).toBeTruthy();
      runtime.registerHostCollabActivity('cmd-queued-1', queuedPrep!);
      expect(runtime.send('second queued turn', 'cmd-queued-1', undefined, queuedPrep!.text)).toBe('queued');

      runtime.clearPendingMessages('user_cleared');
      releaseFirstSend();
      await flush();

      // Queued message was cleared before dispatch -> activity stays unseen.
      const stillUnseen = prepareQuickCollabHostActivityPreamble(sessionName, { now: 2_200 });
      expect(stillUnseen?.text).toContain('check deploy logs');
    } finally {
      releaseFirstSend?.();
      await runtime.kill().catch(() => undefined);
    }
  });
});
