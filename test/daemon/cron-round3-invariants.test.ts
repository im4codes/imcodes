import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSession = vi.fn();
const mockListSessions = vi.fn<() => unknown[]>(() => []);
const mockGetTransportRuntime = vi.fn();
const mockDetectStatusAsync = vi.fn(async () => 'idle');
const mockSendProcessMessage = vi.fn(async () => 'queued' as const);

vi.mock('../../src/store/session-store.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
  listSessions: (...args: unknown[]) => mockListSessions(...args),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  sessionName: vi.fn((project: string, role: string) => `deck_${project}_${role}`),
  getTransportRuntime: (...args: unknown[]) => mockGetTransportRuntime(...args),
  ensureTransportRuntimeAvailable: (...args: unknown[]) => mockGetTransportRuntime(...args),
  ensureTransportRuntimeForPendingResend: vi.fn().mockResolvedValue(undefined),
  drainTransportResendQueueForDispatch: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatusAsync: (...args: unknown[]) => mockDetectStatusAsync(...args),
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: (...args: unknown[]) => mockSendProcessMessage(...args),
}));

vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({
  startP2pRun: vi.fn(),
}));

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  clearProcessAutomationQueue,
  clearProcessAutomationQueuesForTest,
  drainProcessAutomationQueue,
  enqueueProcessAutomationMessage,
  setProcessCronLifecycleHooks,
} from '../../src/daemon/process-automation-queue.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import {
  __resetCronRecoveryStateForTests,
  __setCronPreCheckLogDirForTests,
  __setCronPreCheckRunnerForTests,
  __setCronProcessCommandSenderForTests,
  __setCronSendDispatcherForTests,
  executeCronJob,
  handleCronPreCheckCallbackRequest,
  initializeCronRuntime,
} from '../../src/daemon/cron-executor.js';
import {
  notifyCronRecipientDelivered,
  notifyCronRecipientSuperseded,
  markCronSendPending,
  commitCronSendDeliveries,
  resetCronSupersededTrackerForTests,
} from '../../src/daemon/cron-superseded-tracker.js';
import {
  TransportSessionRuntime,
  setCronTransportDeliveredHook,
  setCronTransportSupersededHook,
  type TransportProvider,
} from '../../src/agent/transport-session-runtime.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { execWithPreWriteHook } from '../../src/util/exec-helper.js';
import {
  buildCronCommandId,
  CRON_COMPLETION_POLICY,
  CRON_CONTROL_CONTRACT,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_MSG,
  CRON_SUPERSEDED_DETAIL,
  type CronDispatchMessage,
} from '../../shared/cron-types.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeProcSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_proj_proc_r3',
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

function makeMockProvider(calls: string[]): { provider: TransportProvider; complete: (text?: string) => void } {
  let completeCb: ((sid: string, msg: { id: string; role: string; text: string; timestamp: number }) => void) | null = null;
  const provider = {
    id: 'mock-r3-provider',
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
    createSession: vi.fn().mockResolvedValue('ps-r3'),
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
      completeCb?.('ps-r3', { id: `m-${Date.now()}`, role: 'assistant', text, timestamp: Date.now() });
    },
  };
}

describe('Round 3 cron queue safety, cold-start recovery, per-recipient supersede, and ingress ordering', () => {
  let tempDir: string;
  const serverSent: Array<Record<string, unknown>> = [];
  const serverLink = {
    send: vi.fn((msg: Record<string, unknown>) => { serverSent.push(msg); }),
    trySend: vi.fn((msg: Record<string, unknown>) => { serverSent.push(msg); return true; }),
    isConnected: () => true,
  } as any;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-cron-r3-'));
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    clearProcessAutomationQueuesForTest();
    __resetCronRecoveryStateForTests();
    __setCronPreCheckLogDirForTests(join(tempDir, 'logs'));
    __setCronPreCheckRunnerForTests(null);
    __setCronProcessCommandSenderForTests(null);
    __setCronSendDispatcherForTests(null);
    setProcessCronLifecycleHooks(null);
    setCronTransportDeliveredHook(null);
    setCronTransportSupersededHook(null);
    serverSent.length = 0;
    vi.clearAllMocks();
    mockDetectStatusAsync.mockResolvedValue('idle');
    mockSendProcessMessage.mockResolvedValue('queued');
    mockGetTransportRuntime.mockReturnValue(undefined);
  });

  afterEach(() => {
    __resetCronRecoveryStateForTests();
    __setCronPreCheckLogDirForTests(null);
    __setCronPreCheckRunnerForTests(null);
    __setCronProcessCommandSenderForTests(null);
    __setCronSendDispatcherForTests(null);
    setProcessCronLifecycleHooks(null);
    setCronTransportDeliveredHook(null);
    setCronTransportSupersededHook(null);
    resetCronSupersededTrackerForTests();
    clearProcessAutomationQueuesForTest();
    resetTransportQueueStoreForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('P0-1 (R2/R3): blocks cancelled/replaced items even after onBeforePtyWrite via onBeforeFirstByte, claims atomically, and ordered restore never coexists with newer job', async () => {
    let liveSession = makeProcSession();
    const cmdCancel = buildCronCommandId('job-r3-cancel', 'exec-1');
    let releaseAsyncPrep!: () => void;
    const asyncPrep = new Promise<void>((r) => { releaseAsyncPrep = r; });
    const writtenTexts: string[] = [];

    const host = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, text: string, opts?: Record<string, unknown>) => {
        const bt = opts?.beforeTyping as (() => boolean) | undefined;
        if (bt && !bt()) return false;
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        // Simulate async paste-buffer / prompt-file prep between onBeforePtyWrite and first PTY byte.
        await asyncPrep;
        (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
        writtenTexts.push(text);
        return true;
      },
    };

    enqueueProcessAutomationMessage(liveSession.name, 'old text before replace', { commandId: cmdCancel, cronOrder: 100 }, host);
    const drainPromise = drainProcessAutomationQueue(liveSession.name, host);
    // Stop/clear and replace session AFTER onBeforePtyWrite ran, BEFORE onBeforeFirstByte!
    await Promise.resolve();
    clearProcessAutomationQueue(liveSession.name, 'stopped');
    liveSession = makeProcSession({ sessionInstanceId: 'inst-2', runtimeEpoch: 'epoch-2' });
    releaseAsyncPrep();
    await drainPromise;
    expect(writtenTexts).toEqual([]);

    // Atomic claim on onBeforeFirstByte: simulate daemon dying right after first byte (before sendMessage returns).
    const cmdClaim = buildCronCommandId('job-r3-claim', 'exec-2');
    enqueueProcessAutomationMessage(liveSession.name, 'once-only text', { commandId: cmdClaim, cronOrder: 200 }, host);
    let rowCountDuringFirstByte = -1;
    const crashHost = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, text: string, opts?: Record<string, unknown>) => {
        const bt = opts?.beforeTyping as (() => boolean) | undefined;
        expect(bt?.()).toBe(true);
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(1);
        (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
        rowCountDuringFirstByte = getTransportQueueStore().listProcessCron(liveSession.name).length;
        writtenTexts.push(text);
        throw new Error('simulated crash after first PTY byte');
      },
    };
    await drainProcessAutomationQueue(liveSession.name, crashHost);
    expect(rowCountDuringFirstByte).toBe(0);
    expect(writtenTexts).toEqual(['once-only text']);
    clearProcessAutomationQueuesForTest();
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);

    // Proven pre-write error restores row when no newer occurrence exists and exhausts bounded same-idle retries cleanly.
    const cmdRestore = buildCronCommandId('job-r3-restore', 'exec-3');
    let restoreAttempts = 0;
    enqueueProcessAutomationMessage(liveSession.name, 'retryable pre-write', { commandId: cmdRestore, cronOrder: 300 }, host);
    await drainProcessAutomationQueue(liveSession.name, {
      getSession: () => liveSession,
      sendMessage: async (_name, _text, opts) => {
        restoreAttempts += 1;
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
        expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);
        (opts?.onPreWriteError as (() => void) | undefined)?.();
        throw new Error('pre-write lock fail');
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(restoreAttempts).toBe(4);
    expect(getTransportQueueStore().listProcessCron(liveSession.name).map((r) => r.commandId)).toEqual([cmdRestore]);

    // Ordered transactional restore: claim older, enqueue newer of same schedule, then roll back older -> MUST NOT coexist with newer!
    const supersededOld: string[] = [];
    setProcessCronLifecycleHooks({ onSuperseded: (ev) => supersededOld.push(ev.commandId) });
    const cmdOld = buildCronCommandId('job-r3-ord', 'exec-old');
    const cmdNew = buildCronCommandId('job-r3-ord', 'exec-new');
    clearProcessAutomationQueue(liveSession.name, 'reset');
    enqueueProcessAutomationMessage(liveSession.name, 'older body', { commandId: cmdOld, cronOrder: 1000 }, host);
    await drainProcessAutomationQueue(liveSession.name, {
      getSession: () => liveSession,
      sendMessage: async (_name, _text, opts) => {
        (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
        // Concurrent newer trigger of the same schedule enqueues while older is claimed!
        enqueueProcessAutomationMessage(liveSession.name, 'newer body', { commandId: cmdNew, cronOrder: 2000 }, host);
        // Older fails before writing any PTY byte -> attempts restore.
        (opts?.onPreWriteError as (() => void) | undefined)?.();
        throw new Error('older pre-write failed');
      },
    });
    expect(getTransportQueueStore().listProcessCron(liveSession.name).map((r) => r.commandId)).toEqual([cmdNew]);
    expect(supersededOld).toContain(cmdOld);
  });

  it('P0-2 (R2): cold start initializeCronRuntime wires ServerLink and recovery hooks without any new cron dispatch or test setter (process + transport + async callback + skips structured send)', async () => {
    const proc = makeProcSession();
    mockGetSession.mockReturnValue(proc);
    const cmdRecovered = buildCronCommandId('job-cold-proc', 'exec-cp-1');
    const cmdSendOnly = buildCronCommandId('job-cold-send', 'exec-cs-1');
    const store = getTransportQueueStore();

    // Pre-populate SQLite before "cold start" (no executeCronJob, no __setActiveCronServerLinkForTests).
    store.enqueueProcessCron({
      sessionName: proc.name,
      commandId: cmdRecovered,
      scheduleId: 'job-cold-proc',
      executionId: 'exec-cp-1',
      sessionInstanceId: proc.sessionInstanceId,
      runtimeEpoch: proc.runtimeEpoch,
      cronOrder: 1000,
      text: 'cold command',
      userMessageMetadataJson: JSON.stringify({
        cronRun: { scheduleId: 'job-cold-proc', executionId: 'exec-cp-1', status: 'dispatched' },
      }),
      now: 1000,
    });
    store.enqueueProcessCron({
      sessionName: proc.name,
      commandId: cmdSendOnly,
      scheduleId: 'job-cold-send',
      executionId: 'exec-cs-1',
      sessionInstanceId: proc.sessionInstanceId,
      runtimeEpoch: proc.runtimeEpoch,
      cronOrder: 1000,
      text: 'cold structured send (no cronRun)',
      userMessageMetadataJson: null,
      now: 1001,
    });

    const rawToken = 'cold-start-cb-tok';
    store.registerCronPreCheckCallback({
      tokenHash: createHash('sha256').update(rawToken).digest('hex'),
      serverId: 'srv-1',
      jobId: 'job-cold-cb',
      jobName: 'cold-cb',
      executionId: 'exec-cb-cold',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: proc.name,
      completionPolicy: null,
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'cb {{stdout}}',
        preCheck: { script: 'true', triggerOn: { nonZeroExit: true }, asyncCallback: true },
      }),
      createdAt: 500,
      expiresAt: Date.now() + 60_000,
    });

    // Production cold-start wiring:
    initializeCronRuntime(serverLink);

    // 1. Drain recovered command cron -> attaches collector and reports final reply.
    await drainProcessAutomationQueue(proc.name, {
      getSession: () => proc,
      sendMessage: async (_n, _t, opts) => {
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    });
    const t = Date.now();
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'COLD PROC REPLY', streaming: false }, { ts: t + 5 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: t + 6 });
    expect(serverSent.some((m) => m.jobId === 'job-cold-proc' && m.executionId === 'exec-cp-1' && String(m.detail ?? '').includes('COLD PROC REPLY'))).toBe(true);

    // 2. Drain recovered structured send (no cronRun) -> must NOT attach assistant collector.
    await drainProcessAutomationQueue(proc.name, {
      getSession: () => proc,
      sendMessage: async (_n, _t, opts) => {
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    });
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'SHOULD NOT CAPTURE', streaming: false }, { ts: t + 20 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: t + 21 });
    expect(serverSent.some((m) => m.jobId === 'job-cold-send')).toBe(false);

    // 3. Cold-start async preCheck callback arrives with NO prior executeCronJob -> reports final reply.
    let cbOpts: { onTyped?: () => void } | undefined;
    __setCronProcessCommandSenderForTests(async (_n, _t, opts) => {
      cbOpts = opts;
      return 'queued';
    });
    const cbRes = await handleCronPreCheckCallbackRequest({
      token: rawToken,
      payload: { exitCode: 1, stdout: 'alert', stderr: '' },
    });
    expect(cbRes.ok).toBe(true);
    cbOpts?.onTyped?.();
    const t2 = Date.now();
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'COLD CB REPLY', streaming: false }, { ts: t2 + 5 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: t2 + 6 });
    expect(serverSent.some((m) => m.jobId === 'job-cold-cb' && m.executionId === 'exec-cb-cold' && String(m.detail ?? '').includes('COLD CB REPLY'))).toBe(true);

    // 4. Cold-start transport cron drain (with cronRun) attaches collector without executeCronJob.
    const calls: string[] = [];
    const { provider } = makeMockProvider(calls);
    const rt = new TransportSessionRuntime(provider, 'deck_proj_cold_rt');
    await rt.initialize({ sessionKey: 'deck_proj_cold_rt' } as never);
    try {
      const rtCmd = buildCronCommandId('job-cold-rt', 'exec-rt-1', 1);
      store.enqueueWithCapacityEviction({
        sessionName: 'deck_proj_cold_rt',
        clientMessageId: rtCmd,
        commandId: rtCmd,
        text: 'cold rt cmd',
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        now: 1000,
        maxPendingEntries: 10,
        preserveExistingOnFull: false,
        privateMaterialJson: JSON.stringify({
          text: 'cold rt cmd',
          commandId: rtCmd,
          cronRun: {
            scheduleId: 'job-cold-rt',
            name: 'Cold RT',
            executionId: 'exec-rt-1',
            completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
            taskBody: 'cold rt cmd',
            contractId: CRON_CONTROL_CONTRACT.contractId,
            contractVersion: CRON_CONTROL_CONTRACT.version,
            constraints: CRON_CONTROL_CONTRACT.constraints,
            status: 'dispatched',
          },
        }),
      });
      expect(rt.rehydratePendingFromStore()).toBe(1);
      rt.setStatus?.('idle');
      await new Promise((r) => setTimeout(r, 25));
      const t3 = Date.now();
      timelineEmitter.emit('deck_proj_cold_rt', 'assistant.text', { text: 'COLD RT REPLY', streaming: false }, { ts: t3 + 5 });
      timelineEmitter.emit('deck_proj_cold_rt', 'session.state', { state: 'idle' }, { ts: t3 + 6 });
      expect(serverSent.some((m) => m.jobId === 'job-cold-rt' && m.executionId === 'exec-rt-1' && String(m.detail ?? '').includes('COLD RT REPLY'))).toBe(true);
    } finally {
      await rt.kill().catch(() => {});
    }
  });

  it('P0-3 (R2): tracks UUID-keyed transport send supersede by canonical commandId and preserves delivered broadcast recipients instead of whole-execution skipped_ok', async () => {
    initializeCronRuntime(serverLink);

    // 1. Broadcast: recipient A delivered, recipient B queued -> when B is superseded, status is partial (NOT skipped_ok).
    const proc = makeProcSession();
    mockGetSession.mockReturnValue(proc);
    mockListSessions.mockReturnValue([proc]);
    __setCronSendDispatcherForTests(async () => ({
      dispatchId: 'disp-bc-1',
      status: 'dispatched',
      deliveries: [
        { target: 'deck_proj_a', messageId: 'uuid-a' as any, status: 'delivered' },
        { target: 'deck_proj_b', messageId: 'uuid-b' as any, status: 'queued' },
      ],
    }));
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-bc',
      executionId: 'exec-bc-1',
      jobName: 'broadcast',
      projectName: 'proj',
      targetRole: 'brain',
      dispatchedAt: 1000,
      action: { type: 'send', target: 'all', message: 'ping', broadcast: true },
    } as CronDispatchMessage, serverLink);

    // Supersede ONLY recipient B using a UUID clientMessageId in TransportSessionRuntime.
    const calls: string[] = [];
    const { provider } = makeMockProvider(calls);
    const rt = new TransportSessionRuntime(provider, 'deck_proj_b');
    await rt.initialize({ sessionKey: 'deck_proj_b' } as never);
    try {
      expect(rt.send('busy', 'busy-bc')).toBe('sent');
      const oldCmd = buildCronCommandId('job-bc', 'exec-bc-1');
      const newCmd = buildCronCommandId('job-bc', 'exec-bc-2');
      // Plain UUID clientMessageId, canonical cron ID in commandId!
      rt.send('ping 1', 'uuid-b-plain-1', undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: oldCmd,
        cronOrder: 1000,
      });
      rt.send('ping 2', 'uuid-b-plain-2', undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: newCmd,
        cronOrder: 2000,
      });
    } finally {
      await rt.kill().catch(() => {});
    }

    expect(serverSent.some((m) => m.jobId === 'job-bc' && m.executionId === 'exec-bc-1' && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK)).toBe(false);
    const partialMsg = serverSent.find((m) => m.jobId === 'job-bc' && m.executionId === 'exec-bc-1' && m.status === 'partial');
    expect(partialMsg).toBeTruthy();
    const parsedDetail = JSON.parse(String(partialMsg!.detail)) as { deliveries: Array<{ target: string; status: string }> };
    expect(parsedDetail.deliveries).toEqual([
      expect.objectContaining({ target: 'deck_proj_a', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_proj_b', status: 'superseded' }),
    ]);

    // 2. Simulate daemon restart (reset all in-memory state, keep SQLite ledger!) and supersede B again on a fresh broadcast.
    __setCronSendDispatcherForTests(async () => ({
      dispatchId: 'disp-bc-restart',
      status: 'dispatched',
      deliveries: [
        { target: 'deck_proj_ra', messageId: 'uuid-ra' as any, status: 'delivered' },
        { target: 'deck_proj_rb', messageId: 'uuid-rb' as any, status: 'queued' },
      ],
    }));
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-bc-r',
      executionId: 'exec-bc-r1',
      jobName: 'broadcast-restart',
      projectName: 'proj',
      targetRole: 'brain',
      dispatchedAt: 1000,
      action: { type: 'send', target: 'all', message: 'ping', broadcast: true },
    } as CronDispatchMessage, serverLink);
    // Wipe ALL in-memory tracker/hook state to simulate daemon restart.
    __resetCronRecoveryStateForTests();
    serverSent.length = 0;
    initializeCronRuntime(serverLink);
    notifyCronRecipientSuperseded('deck_proj_rb', buildCronCommandId('job-bc-r', 'exec-bc-r1'));
    expect(serverSent.some((m) => m.jobId === 'job-bc-r' && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK)).toBe(false);
    const restartedPartial = serverSent.find((m) => m.jobId === 'job-bc-r' && m.status === 'partial');
    expect(restartedPartial).toBeTruthy();
    expect(JSON.parse(String(restartedPartial!.detail)).deliveries).toEqual([
      expect.objectContaining({ target: 'deck_proj_ra', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_proj_rb', status: 'superseded' }),
    ]);

    // 3. Queued recipient delivers BEFORE supersede -> subsequent supersede must NOT flip it.
    serverSent.length = 0;
    markCronSendPending('job-bc-del', 'exec-bc-d1');
    commitCronSendDeliveries({
      jobId: 'job-bc-del',
      executionId: 'exec-bc-d1',
      dispatchId: 'disp-d1',
      deliveries: [
        { target: 'deck_proj_da', status: 'delivered' },
        { target: 'deck_proj_db', status: 'queued' },
      ],
    });
    expect(notifyCronRecipientDelivered('deck_proj_db', buildCronCommandId('job-bc-del', 'exec-bc-d1'))).toBe(true);
    notifyCronRecipientSuperseded('deck_proj_db', buildCronCommandId('job-bc-del', 'exec-bc-d1'));
    expect(serverSent.some((m) => m.jobId === 'job-bc-del')).toBe(false);

    // 4. Supersede arrives BEFORE broadcast send returns and commits deliveries -> merged cleanly as partial.
    markCronSendPending('job-bc-early', 'exec-bc-e1');
    notifyCronRecipientSuperseded('deck_proj_eb', buildCronCommandId('job-bc-early', 'exec-bc-e1'));
    const earlyMerged = commitCronSendDeliveries({
      jobId: 'job-bc-early',
      executionId: 'exec-bc-e1',
      dispatchId: 'disp-e1',
      deliveries: [
        { target: 'deck_proj_ea', status: 'delivered' },
        { target: 'deck_proj_eb', status: 'queued' },
      ],
    });
    expect(earlyMerged.mergedPreSuperseded).toBe(true);
    expect(earlyMerged.allSuperseded).toBe(false);
    expect(earlyMerged.deliveries).toEqual([
      expect.objectContaining({ target: 'deck_proj_ea', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_proj_eb', status: 'superseded' }),
    ]);

    // 5. Single queued recipient -> when superseded, whole execution becomes skipped_ok.
    __setCronSendDispatcherForTests(async () => ({
      dispatchId: 'disp-one-1',
      status: 'dispatched',
      deliveries: [{ target: 'deck_proj_only', messageId: 'uuid-only' as any, status: 'queued' }],
    }));
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-one',
      executionId: 'exec-one-1',
      jobName: 'single',
      projectName: 'proj',
      targetRole: 'brain',
      dispatchedAt: 1000,
      action: { type: 'send', target: 'w1', message: 'ping' },
    } as CronDispatchMessage, serverLink);
    notifyCronRecipientSuperseded('deck_proj_only', buildCronCommandId('job-one', 'exec-one-1'));
    expect(serverSent.some((m) => (
      m.jobId === 'job-one'
      && m.executionId === 'exec-one-1'
      && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK
      && m.detail === CRON_SUPERSEDED_DETAIL
    ))).toBe(true);
  });

  it('P0-4 (R2): uses ingress dispatchedAt order so an older slow sync preCheck finishing after a newer direct command cannot overwrite it', async () => {
    const proc = makeProcSession({ state: 'running' });
    mockGetSession.mockReturnValue(proc);
    mockDetectStatusAsync.mockResolvedValue('streaming');
    const host = { getSession: () => proc, sendMessage: async () => true };
    __setCronProcessCommandSenderForTests(async (_n, text, opts) => {
      const res = enqueueProcessAutomationMessage(proc.name, text, opts, host);
      return res.staleCronSuperseded ? 'aborted' : 'queued';
    });

    let releaseOldPreCheck!: () => void;
    const oldPreCheckGate = new Promise<void>((r) => { releaseOldPreCheck = r; });
    __setCronPreCheckRunnerForTests(async () => {
      await oldPreCheckGate;
      return { exitCode: 1, timedOut: false, durationMs: 50, stdout: 'old-alert', stderr: '', truncated: false };
    });

    // Occurrence #1 (dispatchedAt=1000) starts slow sync preCheck.
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-sync-ooo',
      executionId: 'exec-old-sync',
      jobName: 'sync-ooo',
      projectName: 'proj',
      targetRole: 'brain',
      dispatchedAt: 1000,
      action: {
        type: 'command',
        command: 'OLD {{stdout}}',
        preCheck: { script: 'check', triggerOn: { nonZeroExit: true } },
      },
    } as CronDispatchMessage, serverLink);

    // User removes preCheck; occurrence #2 (dispatchedAt=2000) fires directly and queues immediately.
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-sync-ooo',
      executionId: 'exec-new-direct',
      jobName: 'sync-ooo',
      projectName: 'proj',
      targetRole: 'brain',
      dispatchedAt: 2000,
      action: { type: 'command', command: 'NEW DIRECT' },
    } as CronDispatchMessage, serverLink);

    expect(getTransportQueueStore().listProcessCron(proc.name).map((r) => r.executionId)).toEqual(['exec-new-direct']);

    // Now old sync preCheck finishes LATE; it must keep dispatchedAt=1000 and NOT overwrite exec-new-direct.
    releaseOldPreCheck();
    for (let i = 0; i < 40; i += 1) {
      if (serverSent.some((m) => m.executionId === 'exec-old-sync' && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK)) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(getTransportQueueStore().listProcessCron(proc.name).map((r) => r.executionId)).toEqual(['exec-new-direct']);
    expect(serverSent.some((m) => m.executionId === 'exec-old-sync' && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK)).toBe(true);
  });

  it('P0-1 (R4): execWithPreWriteHook runs onBeforeDispatch synchronously BEFORE spawning backend write and keeps onWriteMayHaveStarted post-spawn', async () => {
    let liveSession = makeProcSession();
    const order: string[] = [];
    const cmdCancel = buildCronCommandId('job-r4-exec-cancel', 'exec-1');
    const host = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, _text: string, opts?: Record<string, unknown>) => {
        (opts?.onBeforePtyWrite as (() => void) | undefined)?.();
        // Cancel BEFORE execWithPreWriteHook invokes backend write.
        clearProcessAutomationQueue(liveSession.name, 'stopped');
        await execWithPreWriteHook(
          async () => { order.push('backend_write'); },
          () => {
            order.push('post_spawn_mark');
            (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
          },
          () => {
            order.push('before_dispatch');
            (opts?.onBeforeDispatch as (() => void) | undefined)?.();
          },
        );
        return true;
      },
    };
    enqueueProcessAutomationMessage(liveSession.name, 'must not spawn', { commandId: cmdCancel, cronOrder: 100 }, host);
    await drainProcessAutomationQueue(liveSession.name, host);
    expect(order).toEqual(['before_dispatch']);

    // Committed case: backend writes AFTER onBeforeDispatch already deleted SQLite row; crash leaves 0 rows.
    const orderOk: string[] = [];
    let rowCountAtBackendRun = -1;
    const cmdOk = buildCronCommandId('job-r4-exec-ok', 'exec-2');
    enqueueProcessAutomationMessage(liveSession.name, 'spawn once', { commandId: cmdOk, cronOrder: 200 }, host);
    await drainProcessAutomationQueue(liveSession.name, {
      getSession: () => liveSession,
      sendMessage: async (_name, _text, opts) => {
        await execWithPreWriteHook(
          async () => {
            rowCountAtBackendRun = getTransportQueueStore().listProcessCron(liveSession.name).length;
            orderOk.push('backend_write');
            throw new Error('ambiguous post-spawn crash');
          },
          () => {
            orderOk.push('post_spawn_mark');
            (opts?.onBeforeFirstByte as (() => void) | undefined)?.();
          },
          () => {
            orderOk.push('before_dispatch');
            (opts?.onBeforeDispatch as (() => void) | undefined)?.();
          },
        );
        return true;
      },
    });
    expect(orderOk).toEqual(['before_dispatch', 'backend_write', 'post_spawn_mark']);
    expect(rowCountAtBackendRun).toBe(0);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);

    // Proven OS pre-spawn error (ENOENT) does NOT fire onWriteMayHaveStarted, allowing safe ordered restore.
    const orderEn: string[] = [];
    const cmdEn = buildCronCommandId('job-r4-exec-enoent', 'exec-3');
    enqueueProcessAutomationMessage(liveSession.name, 'retry enoent', { commandId: cmdEn, cronOrder: 300 }, host);
    await drainProcessAutomationQueue(liveSession.name, {
      getSession: () => liveSession,
      sendMessage: async (_name, _text, opts) => {
        let writeMayHaveStarted = false;
        try {
          await execWithPreWriteHook(
            async () => {
              orderEn.push('spawn_enoent');
              const err = Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
              throw err;
            },
            () => {
              writeMayHaveStarted = true;
              orderEn.push('post_spawn_mark');
            },
            () => {
              orderEn.push('before_dispatch');
              (opts?.onBeforeDispatch as (() => void) | undefined)?.();
            },
          );
        } catch (err) {
          if (!writeMayHaveStarted) (opts?.onPreWriteError as (() => void) | undefined)?.();
          throw err;
        }
        return true;
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(orderEn).toEqual([
      'before_dispatch', 'spawn_enoent',
      'before_dispatch', 'spawn_enoent',
      'before_dispatch', 'spawn_enoent',
      'before_dispatch', 'spawn_enoent',
    ]);
    expect(getTransportQueueStore().listProcessCron(liveSession.name).map((r) => r.commandId)).toEqual([cmdEn]);
  });

  it('P0-2 (R5): safely rolled-back ENOENT process cron retries immediately on the still-idle session without a second idle event and keeps result tracking alive', async () => {
    const liveSession = makeProcSession({ state: 'idle' });
    mockGetSession.mockReturnValue(liveSession);
    const cmdId = buildCronCommandId('job-r5-enoent-retry', 'exec-r5-1');
    let attempts = 0;
    let aborted = false;
    let typed = false;
    const host = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, _text: string, opts?: Record<string, unknown>) => {
        attempts += 1;
        if (attempts === 1) {
          let writeMayHaveStarted = false;
          try {
            await execWithPreWriteHook(
              async () => {
                throw Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
              },
              () => { writeMayHaveStarted = true; },
              () => { (opts?.onBeforeDispatch as (() => void) | undefined)?.(); },
            );
          } catch (err) {
            if (!writeMayHaveStarted) (opts?.onPreWriteError as (() => void) | undefined)?.();
            throw err;
          }
        }
        (opts?.onBeforeDispatch as (() => void) | undefined)?.();
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    };
    enqueueProcessAutomationMessage(liveSession.name, 'retry same idle cycle', {
      commandId: cmdId,
      cronOrder: 500,
      userMessageMetadata: { cronRun: { scheduleId: 'job-r5-enoent-retry', executionId: 'exec-r5-1', status: 'dispatched' } },
      onAborted: () => { aborted = true; },
      onTyped: () => { typed = true; },
    }, host);
    await drainProcessAutomationQueue(liveSession.name, host);
    // Wait for the microtask retry scheduled in finally (NO second idle event emitted!).
    await new Promise((r) => setTimeout(r, 25));
    expect(attempts).toBe(2);
    expect(aborted).toBe(false);
    expect(typed).toBe(true);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);

    // Also verify a rehydrated entry preserves its single recoveredHandle collector across retry.
    const rehydratedCmdId = buildCronCommandId('job-r5-rehyd-retry', 'exec-r5-2');
    let recoveredCalls = 0;
    let recoveredDelivered = 0;
    let recoveredCancelled = 0;
    let rehydAttempts = 0;
    setProcessCronLifecycleHooks({
      onRecoveredDrain: () => {
        recoveredCalls += 1;
        return {
          markDelivered: () => { recoveredDelivered += 1; },
          cancel: () => { recoveredCancelled += 1; },
        };
      },
    });
    getTransportQueueStore().enqueueProcessCron({
      sessionName: liveSession.name,
      commandId: rehydratedCmdId,
      scheduleId: 'job-r5-rehyd-retry',
      executionId: 'exec-r5-2',
      sessionInstanceId: liveSession.sessionInstanceId,
      runtimeEpoch: liveSession.runtimeEpoch,
      cronOrder: 600,
      text: 'rehydrated retry body',
      userMessageMetadataJson: JSON.stringify({
        cronRun: { scheduleId: 'job-r5-rehyd-retry', executionId: 'exec-r5-2', status: 'dispatched' },
      }),
      now: Date.now(),
    });
    const rehydHost = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, _text: string, opts?: Record<string, unknown>) => {
        rehydAttempts += 1;
        if (rehydAttempts === 1) {
          let writeMayHaveStarted = false;
          try {
            await execWithPreWriteHook(
              async () => {
                throw Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
              },
              () => { writeMayHaveStarted = true; },
              () => { (opts?.onBeforeDispatch as (() => void) | undefined)?.(); },
            );
          } catch (err) {
            if (!writeMayHaveStarted) (opts?.onPreWriteError as (() => void) | undefined)?.();
            throw err;
          }
        }
        (opts?.onBeforeDispatch as (() => void) | undefined)?.();
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    };
    await drainProcessAutomationQueue(liveSession.name, rehydHost);
    await new Promise((r) => setTimeout(r, 25));
    expect(rehydAttempts).toBe(2);
    expect(recoveredCalls).toBe(1);
    expect(recoveredCancelled).toBe(0);
    expect(recoveredDelivered).toBe(1);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);
  });

  it('P0 (R6): unified safe pre-write lifecycle covers pre-claim failure, defers authority settlement across retry, and cancels recovered collector when superseded while waiting', async () => {
    const liveSession = makeProcSession({ state: 'idle' });
    mockGetSession.mockReturnValue(liveSession);

    // 1) Pre-claim prep failure (claimedRow === null, row still in SQLite): retries on same idle cycle and keeps authority unsettled.
    const preClaimCmd = buildCronCommandId('job-r6-preclaim', 'exec-r6-1');
    const preClaimEvents: string[] = [];
    const preClaimHost = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, _text: string, opts?: Record<string, unknown>) => {
        if (preClaimEvents.length === 0) {
          preClaimEvents.push('prep_fail');
          (opts?.onPreWriteError as (() => void) | undefined)?.();
          throw new Error('tmux load-buffer failed before dispatch');
        }
        preClaimEvents.push('dispatch');
        (opts?.onBeforeDispatch as (() => void) | undefined)?.();
        preClaimEvents.push('typed');
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    };
    enqueueProcessAutomationMessage(liveSession.name, 'pre-claim retry', {
      commandId: preClaimCmd,
      cronOrder: 100,
      onPreWriteError: () => { preClaimEvents.push('settle-authority'); },
      onAborted: () => { preClaimEvents.push('aborted'); },
      onTyped: () => { preClaimEvents.push('onTyped'); },
    }, preClaimHost);
    await drainProcessAutomationQueue(liveSession.name, preClaimHost);
    await new Promise((r) => setTimeout(r, 25));
    expect(preClaimEvents).toEqual(['prep_fail', 'dispatch', 'typed', 'onTyped']);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);

    // 2) Claimed post-dispatch ENOENT retry: MUST NOT call origOnPreWriteError (settle-authority) between attempts.
    const claimedCmd = buildCronCommandId('job-r6-claimed', 'exec-r6-2');
    const claimedEvents: string[] = [];
    let claimedAttempts = 0;
    const claimedHost = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, _text: string, opts?: Record<string, unknown>) => {
        claimedAttempts += 1;
        if (claimedAttempts === 1) {
          let writeMayHaveStarted = false;
          try {
            await execWithPreWriteHook(
              async () => {
                throw Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
              },
              () => { writeMayHaveStarted = true; },
              () => {
                claimedEvents.push('dispatch');
                (opts?.onBeforeDispatch as (() => void) | undefined)?.();
              },
            );
          } catch (err) {
            if (!writeMayHaveStarted) (opts?.onPreWriteError as (() => void) | undefined)?.();
            throw err;
          }
        }
        claimedEvents.push('dispatch');
        (opts?.onBeforeDispatch as (() => void) | undefined)?.();
        claimedEvents.push('typed');
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    };
    enqueueProcessAutomationMessage(liveSession.name, 'claimed retry', {
      commandId: claimedCmd,
      cronOrder: 200,
      onPreWriteError: () => { claimedEvents.push('settle-authority'); },
      onAborted: () => { claimedEvents.push('aborted'); },
      onTyped: () => { claimedEvents.push('onTyped'); },
    }, claimedHost);
    await drainProcessAutomationQueue(liveSession.name, claimedHost);
    await new Promise((r) => setTimeout(r, 25));
    expect(claimedEvents).toEqual(['dispatch', 'dispatch', 'typed', 'onTyped']);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);

    // 3) Rehydrated entry waiting for retry gets superseded by newer occurrence -> old collector MUST cancel, new delivers once.
    const oldCmd = buildCronCommandId('job-r6-sup', 'exec-old');
    const newCmd = buildCronCommandId('job-r6-sup', 'exec-new');
    const supEvents: string[] = [];
    let oldCollectorCancelled = 0;
    let oldCollectorDelivered = 0;
    let oldRecoveredCalls = 0;
    let newDelivered = 0;
    setProcessCronLifecycleHooks({
      onRecoveredDrain: (ev) => {
        if (ev.commandId === oldCmd) {
          oldRecoveredCalls += 1;
          return {
            markDelivered: () => { oldCollectorDelivered += 1; },
            cancel: () => { oldCollectorCancelled += 1; },
          };
        }
        return undefined;
      },
      onSuperseded: (ev) => { supEvents.push(`superseded:${ev.commandId}`); },
    });
    getTransportQueueStore().enqueueProcessCron({
      sessionName: liveSession.name,
      commandId: oldCmd,
      scheduleId: 'job-r6-sup',
      executionId: 'exec-old',
      sessionInstanceId: liveSession.sessionInstanceId,
      runtimeEpoch: liveSession.runtimeEpoch,
      cronOrder: 300,
      text: 'old rehydrated',
      userMessageMetadataJson: JSON.stringify({
        cronRun: { scheduleId: 'job-r6-sup', executionId: 'exec-old', status: 'dispatched' },
      }),
      now: Date.now(),
    });
    const supHost = {
      getSession: () => liveSession,
      sendMessage: async (_name: string, text: string, opts?: Record<string, unknown>) => {
        if (text === 'old rehydrated') {
          (opts?.onBeforeDispatch as (() => void) | undefined)?.();
          (opts?.onPreWriteError as (() => void) | undefined)?.();
          // Newer occurrence arrives right after rollback while old entry waits to retry!
          enqueueProcessAutomationMessage(liveSession.name, 'new body', {
            commandId: newCmd,
            cronOrder: 400,
            onTyped: () => { newDelivered += 1; },
          }, supHost);
          throw new Error('pre-write fail before supersede');
        }
        (opts?.onBeforeDispatch as (() => void) | undefined)?.();
        (opts?.onTyped as (() => void) | undefined)?.();
        return true;
      },
    };
    await drainProcessAutomationQueue(liveSession.name, supHost);
    await new Promise((r) => setTimeout(r, 25));
    expect(oldRecoveredCalls).toBe(1);
    expect(oldCollectorCancelled).toBe(1);
    expect(oldCollectorDelivered).toBe(0);
    expect(supEvents).toContain(`superseded:${oldCmd}`);
    expect(newDelivered).toBe(1);
    expect(getTransportQueueStore().listProcessCron(liveSession.name)).toHaveLength(0);
  });

  it('P0-2 (R4): preserves early delivered fact arriving before broadcast commit so subsequent supersede reports A=delivered, B=superseded', () => {
    initializeCronRuntime(serverLink);
    serverSent.length = 0;
    const jobId = 'job-bc-r4-early-del';
    const executionId = 'exec-bc-r4-1';
    const cmdId = buildCronCommandId(jobId, executionId);

    // 1. Broadcast enters pendingSend while B is blocked.
    markCronSendPending(jobId, executionId);
    // 2. A finishes early and delivers BEFORE commitCronSendDeliveries runs!
    expect(notifyCronRecipientDelivered('deck_proj_a', cmdId)).toBe(true);
    // 3. Dispatch returns with both A and B initially marked queued; commit MUST merge A as delivered.
    const committed = commitCronSendDeliveries({
      jobId,
      executionId,
      dispatchId: 'disp-r4-1',
      deliveries: [
        { target: 'deck_proj_a', status: 'queued' },
        { target: 'deck_proj_b', status: 'queued' },
      ],
    });
    expect(committed.deliveries).toEqual([
      expect.objectContaining({ target: 'deck_proj_a', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_proj_b', status: 'queued' }),
    ]);
    // 4. Subsequent supersede of B reports partial with A=delivered, B=superseded (NEVER skipped_ok or A=queued).
    notifyCronRecipientSuperseded('deck_proj_b', cmdId);
    expect(serverSent.some((m) => m.jobId === jobId && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK)).toBe(false);
    const partial = serverSent.find((m) => m.jobId === jobId && m.status === 'partial');
    expect(partial).toBeTruthy();
    expect(JSON.parse(String(partial!.detail)).deliveries).toEqual([
      expect.objectContaining({ target: 'deck_proj_a', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_proj_b', status: 'superseded' }),
    ]);
  });
});
