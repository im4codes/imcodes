import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearProcessAutomationQueue,
  clearProcessAutomationQueuesForTest,
  drainProcessAutomationQueue,
  enqueueProcessAutomationMessage,
  getProcessAutomationQueueDepth,
  rehydrateAllProcessCronQueues,
  setProcessCronLifecycleHooks,
} from '../../src/daemon/process-automation-queue.js';
import {
  clearAllResend,
  enqueueResend,
  getFreshResendEntries,
} from '../../src/daemon/transport-resend-queue.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import {
  TransportSessionRuntime,
  setCronTransportDeliveredHook,
  setCronTransportSupersededHook,
  type TransportProvider,
} from '../../src/agent/transport-session-runtime.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import {
  buildCronCommandId,
  CRON_COMPLETION_POLICY,
  CRON_CONTROL_CONTRACT,
} from '../../shared/cron-types.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeProcessSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_proj_proc',
    projectName: 'proj',
    role: 'brain',
    agentType: 'claude-code',
    projectDir: '/tmp/proj',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    sessionInstanceId: 'inst-1',
    runtimeEpoch: 'epoch-1',
    ...overrides,
  };
}

function makeMockProvider(calls: string[]): {
  provider: TransportProvider;
  complete: (text?: string) => void;
} {
  let completeCb: ((sid: string, msg: { id: string; role: string; text: string; timestamp: number }) => void) | null = null;
  const provider = {
    id: 'mock-r2-provider',
    connectionMode: 'local-sdk',
    capabilities: {
      streaming: true,
      multiTurn: true,
      resume: true,
      approval: false,
      slashCommands: false,
      thinking: false,
      images: false,
      toolCalls: true,
      contextUsage: false,
    },
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn().mockResolvedValue('ps-r2'),
    endSession: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(async (_sid: string, payload: unknown) => {
      calls.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    onDelta: () => () => undefined,
    onComplete: (cb: typeof completeCb) => {
      completeCb = cb;
      return () => { completeCb = null; };
    },
    onError: () => () => undefined,
    onApprovalRequest: () => () => undefined,
    onStatus: () => () => undefined,
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
  } as unknown as TransportProvider;
  return {
    provider,
    complete: (text = 'done') => {
      completeCb?.('ps-r2', { id: `m-${Date.now()}`, role: 'assistant', text, timestamp: Date.now() });
    },
  };
}

function makeCronProjection(scheduleId: string, executionId: string) {
  return {
    scheduleId,
    name: `Cron ${scheduleId}`,
    executionId,
    completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
    taskBody: `task ${executionId}`,
    contractId: CRON_CONTROL_CONTRACT.contractId,
    contractVersion: CRON_CONTROL_CONTRACT.version,
    constraints: CRON_CONTROL_CONTRACT.constraints,
    status: 'dispatched' as const,
  };
}

describe('Round 2 cron queue durability, isolation, failure, and ordering invariants', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-cron-r2-'));
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    clearAllResend();
    clearProcessAutomationQueuesForTest();
    setProcessCronLifecycleHooks(null);
    setCronTransportDeliveredHook(null);
    setCronTransportSupersededHook(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setProcessCronLifecycleHooks(null);
    setCronTransportDeliveredHook(null);
    setCronTransportSupersededHook(null);
    clearAllResend();
    clearProcessAutomationQueuesForTest();
    resetTransportQueueStoreForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('P0-1: persists process cron entries in SQLite, survives simulated restart, cancels on stop/clear, and drops replaced session instances', async () => {
    const session = makeProcessSession();
    const cmdId = buildCronCommandId('job-proc', 'exec-1');
    const delivered: Array<{ text: string; options?: Record<string, unknown> }> = [];
    const recoveredEvents: string[] = [];
    const recoveredDelivered: string[] = [];
    const host = {
      getSession: () => session,
      sendMessage: async (_name: string, text: string, opts?: Record<string, unknown>) => {
        delivered.push({ text, options: opts });
        (opts as { onTyped?: () => void } | undefined)?.onTyped?.();
        return true;
      },
    };

    const enq = enqueueProcessAutomationMessage(session.name, 'run nightly', {
      commandId: cmdId,
      cronOrder: 1000,
      userMessageMetadata: { cronRun: { scheduleId: 'job-proc', executionId: 'exec-1', status: 'dispatched' } },
    }, host);
    expect(enq.depth).toBe(1);
    expect(getTransportQueueStore().listProcessCron(session.name)).toHaveLength(1);

    // Simulate daemon restart: drop in-memory queues completely, keep SQLite.
    clearProcessAutomationQueuesForTest();
    expect(rehydrateAllProcessCronQueues()).toBe(1);
    expect(getProcessAutomationQueueDepth(session.name)).toBe(1);

    setProcessCronLifecycleHooks({
      onRecoveredDrain: (ev) => {
        recoveredEvents.push(ev.commandId);
        return {
          markDelivered: () => recoveredDelivered.push(ev.commandId),
        };
      },
    });
    await drainProcessAutomationQueue(session.name, host);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toBe('run nightly');
    expect(recoveredEvents).toEqual([cmdId]);
    expect(recoveredDelivered).toEqual([cmdId]);
    expect(getTransportQueueStore().listProcessCron(session.name)).toHaveLength(0);

    // Same-name session replacement must drop stale persisted item without delivering.
    const cmdId2 = buildCronCommandId('job-proc', 'exec-2');
    enqueueProcessAutomationMessage(session.name, 'stale before replace', { commandId: cmdId2, cronOrder: 2000 }, host);
    clearProcessAutomationQueuesForTest();
    const replaced = makeProcessSession({ sessionInstanceId: 'inst-2', runtimeEpoch: 'epoch-2' });
    const deliveredAfterReplace: string[] = [];
    await drainProcessAutomationQueue(session.name, {
      getSession: () => replaced,
      sendMessage: async (_n, text) => {
        deliveredAfterReplace.push(text);
        return true;
      },
    });
    expect(deliveredAfterReplace).toEqual([]);
    expect(getTransportQueueStore().listProcessCron(session.name)).toHaveLength(0);

    // clearProcessAutomationQueue cancels persisted entries too.
    const cmdId3 = buildCronCommandId('job-proc', 'exec-3');
    enqueueProcessAutomationMessage(replaced.name, 'cancel me', { commandId: cmdId3, cronOrder: 3000 }, {
      getSession: () => replaced,
      sendMessage: async () => true,
    });
    expect(getTransportQueueStore().listProcessCron(replaced.name)).toHaveLength(1);
    clearProcessAutomationQueue(replaced.name, 'stopped');
    expect(getTransportQueueStore().listProcessCron(replaced.name)).toHaveLength(0);
    expect(getProcessAutomationQueueDepth(replaced.name)).toBe(0);
  });

  it('P0-2: drains two distinct queued transport cron commands in separate provider turns (never merged)', async () => {
    const calls: string[] = [];
    const { provider, complete } = makeMockProvider(calls);
    const rt = new TransportSessionRuntime(provider, 'deck_proj_sep_turns');
    await rt.initialize({ sessionKey: 'deck_proj_sep_turns' } as never);
    try {
      expect(rt.send('busy turn', 'busy-0')).toBe('sent');
      const idA = buildCronCommandId('job-a', 'exec-a', 1);
      const idB = buildCronCommandId('job-b', 'exec-b', 1);
      expect(rt.send('cron payload A', idA, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: idA,
        cronRun: makeCronProjection('job-a', 'exec-a'),
      })).toBe('queued');
      expect(rt.send('cron payload B', idB, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: idB,
        cronRun: makeCronProjection('job-b', 'exec-b'),
      })).toBe('queued');

      // Finish initial busy turn -> ONLY cron A may dispatch.
      complete('busy done');
      await new Promise((r) => setTimeout(r, 25));
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('cron payload A');
      expect(calls[1]).not.toContain('cron payload B');

      // Finish cron A -> NOW cron B dispatches in its own turn.
      complete('A done');
      await new Promise((r) => setTimeout(r, 25));
      expect(calls).toHaveLength(3);
      expect(calls[2]).toContain('cron payload B');
      expect(calls[2]).not.toContain('cron payload A');
    } finally {
      await rt.kill().catch(() => {});
    }
  });

  it('P0-4: throws on SQLite enqueue failure for transport cron entries and preserves the prior persisted row', async () => {
    const calls: string[] = [];
    const { provider } = makeMockProvider(calls);
    const rt = new TransportSessionRuntime(provider, 'deck_proj_sqlite_fail');
    await rt.initialize({ sessionKey: 'deck_proj_sqlite_fail' } as never);
    try {
      expect(rt.send('busy turn', 'busy-sql')).toBe('sent');
      const id1 = buildCronCommandId('job-sql', 'exec-1', 1);
      expect(rt.send('persisted cron 1', id1, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: id1,
        cronOrder: 1000,
        cronRun: makeCronProjection('job-sql', 'exec-1'),
      })).toBe('queued');

      const store = getTransportQueueStore();
      const spy = vi.spyOn(store, 'enqueueWithCapacityEviction').mockImplementation(() => {
        throw new Error('SQLITE_BUSY');
      });

      const id2 = buildCronCommandId('job-sql', 'exec-2', 1);
      expect(() => rt.send('failing cron 2', id2, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: id2,
        cronOrder: 2000,
        cronRun: makeCronProjection('job-sql', 'exec-2'),
      })).toThrow('SQLITE_BUSY');
      spy.mockRestore();

      // Old row must remain intact both in memory and in SQLite.
      expect(rt.pendingEntries.map((e) => e.clientMessageId)).toEqual([id1]);
      expect(store.readSnapshot('deck_proj_sqlite_fail').pendingMessageEntries.map((e) => e.clientMessageId)).toEqual([id1]);
    } finally {
      await rt.kill().catch(() => {});
    }
  });

  it('P0-6: preserves newer queued cron fire when an older async callback arrives out of order across SQLite, resend, runtime, and process queue', async () => {
    const newerOrder = 2_000_000;
    const olderOrder = 1_000_000;

    // 1. SQLite transport queue store
    const store = getTransportQueueStore();
    const sqlNew = buildCronCommandId('job-ooo', 'exec-new', 1);
    const sqlOld = buildCronCommandId('job-ooo', 'exec-old', 1);
    const rNew = store.enqueueWithCapacityEviction({
      sessionName: 'deck_proj_ooo_sql',
      clientMessageId: sqlNew,
      commandId: sqlNew,
      text: 'newer',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      nonEvictable: true,
      cronOrder: newerOrder,
      now: newerOrder,
      maxPendingEntries: 10,
      preserveExistingOnFull: false,
    });
    expect(rNew.staleCronSuperseded).toBeFalsy();
    const rOld = store.enqueueWithCapacityEviction({
      sessionName: 'deck_proj_ooo_sql',
      clientMessageId: sqlOld,
      commandId: sqlOld,
      text: 'older',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      nonEvictable: true,
      cronOrder: olderOrder,
      now: newerOrder + 500,
      maxPendingEntries: 10,
      preserveExistingOnFull: false,
    });
    expect(rOld.staleCronSuperseded).toBe(true);
    expect(store.readSnapshot('deck_proj_ooo_sql').pendingMessageEntries.map((e) => e.clientMessageId)).toEqual([sqlNew]);

    // 2. Transport resend queue
    const resendNew = enqueueResend('deck_proj_ooo_resend', {
      text: 'newer resend',
      commandId: sqlNew,
      clientMessageId: sqlNew,
      queuedAt: newerOrder,
      cronOrder: newerOrder,
      noExpiry: true,
    });
    expect(resendNew.accepted).toBe(true);
    const resendOld = enqueueResend('deck_proj_ooo_resend', {
      text: 'older resend',
      commandId: sqlOld,
      clientMessageId: sqlOld,
      queuedAt: newerOrder + 500,
      cronOrder: olderOrder,
      noExpiry: true,
    });
    expect(resendOld.accepted).toBe(true);
    expect(resendOld.staleCronSuperseded).toBe(true);
    expect(getFreshResendEntries('deck_proj_ooo_resend').map((e) => e.clientMessageId)).toEqual([sqlNew]);

    // 3. Transport runtime + superseded hook
    const supersededIds: string[] = [];
    setCronTransportSupersededHook((ev) => supersededIds.push(ev.clientMessageId));
    const calls: string[] = [];
    const { provider } = makeMockProvider(calls);
    const rt = new TransportSessionRuntime(provider, 'deck_proj_ooo_rt');
    await rt.initialize({ sessionKey: 'deck_proj_ooo_rt' } as never);
    try {
      expect(rt.send('busy', 'busy-ooo')).toBe('sent');
      rt.send('newer rt', sqlNew, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: sqlNew,
        cronOrder: newerOrder,
      });
      rt.send('older rt', sqlOld, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: sqlOld,
        cronOrder: olderOrder,
      });
      expect(rt.pendingEntries.map((e) => e.clientMessageId)).toEqual([sqlNew]);
      expect(supersededIds).toContain(sqlOld);
    } finally {
      await rt.kill().catch(() => {});
    }

    // 4. Process cron queue
    const procSuperseded: string[] = [];
    setProcessCronLifecycleHooks({ onSuperseded: (ev) => procSuperseded.push(ev.commandId) });
    const session = makeProcessSession({ name: 'deck_proj_ooo_proc' });
    const host = { getSession: () => session, sendMessage: async () => true };
    const pNew = enqueueProcessAutomationMessage(session.name, 'newer proc', { commandId: sqlNew, cronOrder: newerOrder }, host);
    expect(pNew.staleCronSuperseded).toBeFalsy();
    const pOld = enqueueProcessAutomationMessage(session.name, 'older proc', { commandId: sqlOld, cronOrder: olderOrder }, host);
    expect(pOld.staleCronSuperseded).toBe(true);
    expect(getTransportQueueStore().listProcessCron(session.name).map((r) => r.commandId)).toEqual([sqlNew]);
    expect(procSuperseded).toContain(sqlOld);
  });
});
