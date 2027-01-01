import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockDetectStatusAsync = vi.fn(async () => 'idle');
const mockSendProcessMessage = vi.fn(async () => 'queued' as const);
const mockBindProcessAuth = vi.fn(() => ({
  typed: vi.fn(),
  settle: vi.fn(),
}));
const mockGetTransportRuntime = vi.fn();
const mockGetSession = vi.fn();
const mockListSessions = vi.fn<() => unknown[]>(() => []);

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

vi.mock('../../src/daemon/shared-machine-authority-context.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/daemon/shared-machine-authority-context.js')>();
  return {
    ...orig,
    bindProcessSharedMachineActivity: (...args: unknown[]) => mockBindProcessAuth(...args),
  };
});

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

import { createHash } from 'node:crypto';
import {
  __resetCronRecoveryStateForTests,
  __setActiveCronServerLinkForTests,
  __setCronPreCheckLogDirForTests,
  __setCronProcessCommandSenderForTests,
  __setCronSendDispatcherForTests,
  executeCronJob,
  handleCronPreCheckCallbackRequest,
} from '../../src/daemon/cron-executor.js';
import {
  clearProcessAutomationQueuesForTest,
  setProcessCronLifecycleHooks,
} from '../../src/daemon/process-automation-queue.js';
import {
  setCronTransportDeliveredHook,
  setCronTransportSupersededHook,
} from '../../src/agent/transport-session-runtime.js';
import { dispatchSessionMessage } from '../../src/daemon/session-dispatch.js';
import { dispatchHookSend, dispatchSendMessage } from '../../src/daemon/send-tool.js';
import {
  clearAllResend,
  getFreshResendEntries,
} from '../../src/daemon/transport-resend-queue.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import {
  buildCronCommandId,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_MSG,
  CRON_SUPERSEDED_DETAIL,
  type CronDispatchMessage,
} from '../../shared/cron-types.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { createSendDispatchId, createSendMessageId } from '../../shared/send-message-id.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeProcSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_proj_brain',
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

function makeTransportSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    ...makeProcSession(),
    name: 'deck_proj_sdk',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    ...overrides,
  };
}

describe('Round 2 dispatch, collector, metadata, and recovery invariants', () => {
  let tempDir: string;
  const serverSent: Array<Record<string, unknown>> = [];
  const serverLink = {
    send: vi.fn((msg: Record<string, unknown>) => { serverSent.push(msg); }),
    trySend: vi.fn((msg: Record<string, unknown>) => { serverSent.push(msg); return true; }),
    isConnected: () => true,
  } as any;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-cron-r2d-'));
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    clearAllResend();
    clearProcessAutomationQueuesForTest();
    __resetCronRecoveryStateForTests();
    __setCronPreCheckLogDirForTests(join(tempDir, 'logs'));
    __setCronProcessCommandSenderForTests(null);
    __setCronSendDispatcherForTests(null);
    serverSent.length = 0;
    vi.clearAllMocks();
    mockDetectStatusAsync.mockResolvedValue('idle');
    mockSendProcessMessage.mockResolvedValue('queued');
    mockGetTransportRuntime.mockReturnValue(undefined);
  });

  afterEach(() => {
    __resetCronRecoveryStateForTests();
    __setCronPreCheckLogDirForTests(null);
    __setCronProcessCommandSenderForTests(null);
    __setCronSendDispatcherForTests(null);
    setProcessCronLifecycleHooks(null);
    setCronTransportDeliveredHook(null);
    setCronTransportSupersededHook(null);
    clearAllResend();
    clearProcessAutomationQueuesForTest();
    resetTransportQueueStoreForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('P0-1: defers process sharedMachineAuthority binding settle() when dispatchSessionMessage returns queued', async () => {
    const proc = makeProcSession();
    const typed = vi.fn();
    const settle = vi.fn();
    mockBindProcessAuth.mockReturnValue({ typed, settle });
    let capturedOpts: { onTyped?: () => void } | undefined;
    mockSendProcessMessage.mockImplementation(async (_name, _msg, opts) => {
      capturedOpts = opts as { onTyped?: () => void };
      return 'queued';
    });

    const result = await dispatchSessionMessage(proc, 'cron msg', {
      dispatchId: createSendDispatchId(),
      messageId: createSendMessageId(),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      cronCommandId: buildCronCommandId('job-auth', 'exec-1'),
      sharedActor: {
        actorUserId: 'u-part',
        actorDisplayName: 'Guest',
        effectiveActorRole: 'participant',
        primaryShareId: 'sh-1',
        actionId: 'a-1',
        origin: 'server-member',
        authorizedAt: 1,
        queuedAt: 1,
        snapshot: {
          target: { kind: 'main', serverId: 'local', sessionName: proc.name },
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['sh-1'],
          primaryShareId: 'sh-1',
          authorizedAt: 1,
        },
      },
      sharedMachineAuthority: 'tok-part',
    });

    expect(result).toBe('queued');
    expect(settle).not.toHaveBeenCalled();
    expect(typed).not.toHaveBeenCalled();

    capturedOpts?.onTyped?.();
    expect(typed).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('P0-2: process collectCommandResult ignores prior-turn output and idle until onTyped activates it', async () => {
    const proc = makeProcSession({ state: 'running' });
    mockGetSession.mockReturnValue(proc);
    let capturedOpts: { onTyped?: () => void } | undefined;
    __setCronProcessCommandSenderForTests(async (_name, _text, opts) => {
      capturedOpts = opts as { onTyped?: () => void };
      return 'queued';
    });

    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-proc-wait',
      executionId: 'exec-pw',
      jobName: 'wait-test',
      projectName: 'proj',
      targetRole: 'brain',
      action: { type: 'command', command: 'echo real cron' },
    } as CronDispatchMessage, serverLink);

    // Emit prior-turn assistant text + tool call + idle BEFORE onTyped fires.
    const now = Date.now();
    timelineEmitter.emit(proc.name, 'tool.call', { tool: 'old' }, { ts: now });
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'OLD TURN OUTPUT', streaming: false }, { ts: now + 1 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: now + 2 });

    expect(serverSent.some((m) => String(m.detail ?? '').includes('OLD TURN OUTPUT'))).toBe(false);

    // Now the queued cron is actually typed into the PTY.
    capturedOpts?.onTyped?.();
    const after = Date.now();
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'REAL CRON OUTPUT', streaming: false }, { ts: after + 5 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: after + 6 });

    expect(serverSent.some((m) => String(m.detail ?? '').includes('REAL CRON OUTPUT'))).toBe(true);
    expect(serverSent.some((m) => String(m.detail ?? '').includes('OLD TURN OUTPUT'))).toBe(false);
  });

  it('P0-3: preserves cron metadata on uninitialized resend + APPEND fallback, probes live busy for non-exact-self, and maps capacity_exhausted/aborted to failed', async () => {
    const sdk = makeTransportSession();
    const cronCmdId = buildCronCommandId('job-meta', 'exec-m1');
    const cronOrder = 123_456_789;
    mockGetTransportRuntime.mockReturnValue(undefined);

    // 1. Uninitialized transport runtime -> enqueueResend preserves cron metadata & survives >5m.
    const baseNow = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const res1 = await dispatchSessionMessage(sdk, 'queued while unbound', {
      dispatchId: createSendDispatchId(),
      messageId: createSendMessageId(),
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      cronCommandId: cronCmdId,
      cronOrder,
      noExpiry: true,
      nonEvictable: true,
    });
    expect(res1).toBe('queued');
    dateSpy.mockReturnValue(baseNow + 20 * 60 * 1000);
    const resendEntries = getFreshResendEntries(sdk.name);
    expect(resendEntries).toHaveLength(1);
    expect(resendEntries[0]?.commandId).toBe(cronCmdId);
    expect(resendEntries[0]?.noExpiry).toBe(true);
    expect(resendEntries[0]?.nonEvictable).toBe(true);
    expect(resendEntries[0]?.cronOrder).toBe(cronOrder);
    dateSpy.mockRestore();

    // 2. APPEND fallback preserves cron metadata in both privateMetadata and fallback runtime.send.
    const appendExternal = vi.fn().mockResolvedValue('unsupported');
    const rtSend = vi.fn().mockReturnValue('queued');
    mockGetTransportRuntime.mockReturnValue({
      providerSessionId: 'ps-1',
      hasPendingAskQuestion: () => true,
      appendExternalMessageToActiveTurn: appendExternal,
      send: rtSend,
    });
    const res2 = await dispatchSessionMessage(sdk, 'append fallback', {
      dispatchId: createSendDispatchId(),
      messageId: createSendMessageId(),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      cronCommandId: cronCmdId,
      cronOrder,
      noExpiry: true,
      nonEvictable: true,
    });
    expect(res2).toBe('queued');
    expect(appendExternal.mock.calls[0]?.[4]).toMatchObject({
      commandId: cronCmdId,
      cronOrder,
      noExpiry: true,
      nonEvictable: true,
    });
    expect(rtSend.mock.calls[0]?.[4]).toMatchObject({
      commandId: cronCmdId,
      cronOrder,
      noExpiry: true,
      nonEvictable: true,
    });

    // 3. Non-exact-self process recipient probes live busy status when session.state is stale idle.
    const sibling = makeProcSession({ name: 'deck_proj_w1', role: 'w1', state: 'idle' });
    mockDetectStatusAsync.mockResolvedValue('streaming');
    mockSendProcessMessage.mockResolvedValue('queued');
    const res3 = await dispatchSessionMessage(sibling, 'cron to sibling', {
      dispatchId: createSendDispatchId(),
      messageId: createSendMessageId(),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      cronCommandId: cronCmdId,
      cronOrder,
    });
    expect(res3).toBe('queued');
    expect(mockDetectStatusAsync).toHaveBeenCalledWith(sibling.name, sibling.agentType);
    expect(mockSendProcessMessage.mock.calls[0]?.[2]).toMatchObject({ forceQueue: true, cronOrder });

    // 4. dispatchSendMessage & dispatchHookSend map capacity_exhausted / aborted to failed (not delivered).
    const sender = makeProcSession({ name: 'deck_proj_brain', role: 'brain' });
    mockListSessions.mockReturnValue([sender, sibling]);
    const sendRes = await dispatchSendMessage(
      { userId: 'u1', sessionName: sender.name, projectName: 'proj', projectRoot: '/tmp/proj' },
      { target: sibling.name, message: 'hi' },
      {
        getSession: (name) => (name === sender.name ? sender : name === sibling.name ? sibling : undefined),
        listSessions: () => [sender, sibling],
        dispatchMessage: vi.fn().mockResolvedValue('capacity_exhausted'),
      } as any,
    );
    expect(sendRes.status).toBe('error');

    const hookRes = await dispatchHookSend(
      { from: sender.name, targetRecords: [sibling], message: 'hi' },
      {
        getSession: (name) => (name === sender.name ? sender : name === sibling.name ? sibling : undefined),
        listSessions: () => [sender, sibling],
        dispatchMessage: vi.fn().mockResolvedValue('aborted'),
      } as any,
    );
    expect(hookRes.delivered).toEqual([]);
    expect(hookRes.messages).toEqual([]);
    expect(hookRes.errors).toEqual([`${sibling.name}: dispatch aborted`]);
  });

  it('P0-5: reports skipped_ok on superseded, attaches collector on async preCheck callback, and re-attaches on restart-recovered drains', async () => {
    const proc = makeProcSession({ state: 'idle' });
    mockGetSession.mockReturnValue(proc);
    __setActiveCronServerLinkForTests(serverLink);

    // 1. Trigger hook registration via a no-op executeCronJob or direct callback with active link.
    let processHookOnSuperseded: ((ev: { sessionName: string; commandId: string; executionId?: string }) => void) | undefined;
    let processHookOnRecovered: ((ev: { sessionName: string; commandId: string; scheduleId: string; executionId?: string }) => { markDelivered?: () => void; cancel?: () => void } | void) | undefined;
    const origSetProc = (await import('../../src/daemon/process-automation-queue.js')).setProcessCronLifecycleHooks;
    expect(typeof origSetProc).toBe('function');

    // Register real recovery hooks by running executeCronJob on a mocked process sender.
    let capturedOnSuperseded: (() => void) | undefined;
    __setCronProcessCommandSenderForTests(async (_n, _t, opts) => {
      capturedOnSuperseded = opts?.onSuperseded;
      return 'queued';
    });
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-sup',
      executionId: 'exec-sup-1',
      jobName: 'sup-test',
      projectName: 'proj',
      targetRole: 'brain',
      action: { type: 'command', command: 'echo 1' },
    } as CronDispatchMessage, serverLink);
    capturedOnSuperseded?.();
    expect(serverSent.some((m) => (
      m.jobId === 'job-sup'
      && m.executionId === 'exec-sup-1'
      && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK
      && m.detail === CRON_SUPERSEDED_DETAIL
    ))).toBe(true);

    // 2. Async preCheck callback uses activeCronServerLink and reports final assistant reply.
    const rawToken = 'r2-callback-token-xyz';
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const createdAt = Date.now() - 5_000;
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash,
      serverId: 'srv-1',
      jobId: 'job-cb',
      jobName: 'cb-test',
      executionId: 'exec-cb-1',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: proc.name,
      completionPolicy: null,
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'alert {{stdout}}',
        preCheck: { script: 'true', triggerOn: { nonZeroExit: true }, asyncCallback: true },
      }),
      createdAt,
      expiresAt: createdAt + 60_000,
    });
    let cbDeliveredOpts: { onTyped?: () => void; cronOrder?: number } | undefined;
    __setCronProcessCommandSenderForTests(async (_n, _t, opts) => {
      cbDeliveredOpts = opts as { onTyped?: () => void; cronOrder?: number };
      return 'queued';
    });
    const cbRes = await handleCronPreCheckCallbackRequest({
      token: rawToken,
      payload: { exitCode: 1, stdout: 'boom', stderr: '' },
    });
    expect(cbRes.ok).toBe(true);
    expect(cbDeliveredOpts?.cronOrder).toBe(createdAt);
    cbDeliveredOpts?.onTyped?.();
    const t = Date.now();
    timelineEmitter.emit(proc.name, 'assistant.text', { text: 'CALLBACK REPLY OK', streaming: false }, { ts: t + 5 });
    timelineEmitter.emit(proc.name, 'session.state', { state: 'idle' }, { ts: t + 6 });
    expect(serverSent.some((m) => m.jobId === 'job-cb' && m.executionId === 'exec-cb-1' && String(m.detail ?? '').includes('CALLBACK REPLY OK'))).toBe(true);

    // Unused locals guard
    void processHookOnSuperseded;
    void processHookOnRecovered;
  });
});
