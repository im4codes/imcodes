import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';

const {
  getSessionMock,
  upsertSessionMock,
  getTransportRuntimeMock,
  relaunchSessionWithSettingsMock,
  waitForPendingProcessHandoffInjectionMock,
  runWithDeferredProcessHandoffDeliveryMock,
  waitForPendingHandoffBuildMock,
  markProcessHandoffPackConsumedMock,
  sendKeysDelayedEnterMock,
  startSubSessionMock,
  stopSubSessionMock,
  emitMock,
  buildSessionListMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  upsertSessionMock: vi.fn(),
  getTransportRuntimeMock: vi.fn<() => any>(() => undefined),
  relaunchSessionWithSettingsMock: vi.fn().mockResolvedValue(undefined),
  waitForPendingProcessHandoffInjectionMock: vi.fn().mockResolvedValue(undefined),
  runWithDeferredProcessHandoffDeliveryMock: vi.fn(async (_sessionName: string, fn: () => Promise<unknown>) => fn()),
  waitForPendingHandoffBuildMock: vi.fn<() => Promise<{ tracked: boolean; pack?: any }>>(async () => ({ tracked: false })),
  markProcessHandoffPackConsumedMock: vi.fn(),
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
  startSubSessionMock: vi.fn().mockResolvedValue(undefined),
  stopSubSessionMock: vi.fn().mockResolvedValue(undefined),
  emitMock: vi.fn(),
  buildSessionListMock: vi.fn(async () => []),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => []),
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: getTransportRuntimeMock,
  launchTransportSession: vi.fn(),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: relaunchSessionWithSettingsMock,
  waitForPendingProcessHandoffInjection: waitForPendingProcessHandoffInjectionMock,
  runWithDeferredProcessHandoffDelivery: runWithDeferredProcessHandoffDeliveryMock,
  waitForPendingHandoffBuild: waitForPendingHandoffBuildMock,
  markProcessHandoffPackConsumed: markProcessHandoffPackConsumedMock,
  stopTransportRuntimeSession: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendRawInput: vi.fn(),
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
}));

vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: emitMock, on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: startSubSessionMock, stopSubSession: stopSubSessionMock, rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: buildSessionListMock }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), cancelForUserStop: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));

import { handoffSessionConversation, stopSessionNow } from '../../src/daemon/command-handler.js';
import { PROVIDER_CANCEL_ORIGINS } from '../../src/agent/transport-provider.js';
import { clearResend, enqueueResend, getResendEntries } from '../../src/daemon/transport-resend-queue.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('watchdog handoff resend queue preservation', () => {
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getTransportRuntimeMock.mockReset().mockReturnValue(undefined);
    relaunchSessionWithSettingsMock.mockReset().mockResolvedValue(undefined);
    waitForPendingProcessHandoffInjectionMock.mockReset().mockResolvedValue(undefined);
    runWithDeferredProcessHandoffDeliveryMock.mockReset().mockImplementation(async (_sessionName: string, fn: () => Promise<unknown>) => fn());
    waitForPendingHandoffBuildMock.mockReset().mockResolvedValue({ tracked: false });
    markProcessHandoffPackConsumedMock.mockReset();
    sendKeysDelayedEnterMock.mockReset().mockResolvedValue(undefined);
    buildSessionListMock.mockResolvedValue([]);
  });

  it('watchdog handoff forces auto-continuation even when session was idle or handoff pack build is empty/fails', async () => {
    resetTransportQueueStoreForTests();
    const rec = {
      name: 'deck_proj_agy_watchdog_force',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      state: 'idle' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-wd-force-1',
    };
    const idleOldRuntime = {
      sending: false,
      pendingCount: 0,
      getStatus: vi.fn(() => 'idle'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: false,
        activeDispatchCount: 0,
        blockingWorkCount: 0,
        status: 'idle',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    const freshRuntime = {
      sending: false,
      pendingCount: 0,
      getStatus: vi.fn(() => 'idle'),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(idleOldRuntime);
    waitForPendingHandoffBuildMock.mockResolvedValueOnce({ tracked: true, pack: undefined });
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshRuntime);
    });

    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      noticeParams: { minutes: 12 },
      noticeFallbackText: '⚠️ Antigravity watchdog handed off after 12 minute(s).',
    });

    expect(relaunchSessionWithSettingsMock).toHaveBeenLastCalledWith(
      rec,
      { fresh: true, handoff: true },
      expect.objectContaining({
        cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
        preserveTransportQueue: true,
        preserveLiveQueueAtTeardown: true,
        preserveQueueTracker: expect.any(Object),
      }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
        noticeParams: { minutes: 12 },
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(freshRuntime.send).toHaveBeenCalledTimes(1);
    expect(freshRuntime.send).toHaveBeenCalledWith(
      'Continue the interrupted work.',
      expect.stringMatching(/^handoff-continue-/),
      undefined,
      undefined,
      expect.objectContaining({
        queuePlacement: 'front',
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      }),
    );

    // Pack build rejection/timeout still forces fallback auto-continuation.
    freshRuntime.send.mockClear();
    emitMock.mockClear();
    getTransportRuntimeMock.mockReturnValue(idleOldRuntime);
    waitForPendingHandoffBuildMock.mockRejectedValueOnce(new Error('handoff build timeout'));
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshRuntime);
    });

    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    expect(freshRuntime.send).toHaveBeenCalledTimes(1);
    expect(freshRuntime.send).toHaveBeenCalledWith(
      'Continue the interrupted work.',
      expect.stringMatching(/^handoff-continue-/),
      undefined,
      undefined,
      expect.objectContaining({ messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM }),
    );
  });

  it('watchdog handoff preserves replayed unacked appends, pending queue, and existing resend entries in order without active stall prompt or duplicate continue', async () => {
    resetTransportQueueStoreForTests();
    const rec = {
      name: 'deck_proj_agy_watchdog_preserve',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-wd-pres-1',
      runtimeEpoch: 'epoch-wd-1',
    };
    clearResend(rec.name);
    enqueueResend(rec.name, {
      recipient: { sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch },
      text: 'existing resend msg',
      commandId: 'resend-0',
      clientMessageId: 'resend-0',
      queuedAt: Date.now(),
    });

    const replayedEntry = {
      text: 'unacked steer 1',
      clientMessageId: 'steer-1',
      timelineCommitted: true,
      historyCommitted: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
      attachments: [{ path: '/tmp/a.png', name: 'a.png', mimeType: 'image/png', size: 12 }],
    };
    const pendingEntry = {
      text: 'queued user 2',
      clientMessageId: 'queued-2',
      messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
      attachments: [{ path: '/tmp/b.png', name: 'b.png', mimeType: 'image/png', size: 24 }],
    };
    const stalledActiveEntry = {
      text: 'original stalled prompt MUST NOT replay',
      clientMessageId: 'active-stall-0',
    };

    const oldRuntime = {
      sending: true,
      pendingCount: 1,
      recipientIdentity: { sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch },
      activeDispatchEntriesForResend: [stalledActiveEntry],
      pendingEntriesForResend: [replayedEntry, pendingEntry],
      requeueUnacknowledgedActiveAppendsFront: vi.fn(() => [replayedEntry]),
      getStatus: vi.fn(() => 'streaming'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: true,
        activeDispatchCount: 1,
        blockingWorkCount: 0,
        status: 'streaming',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    const newActiveRuntime = {
      sending: true,
      pendingCount: 1,
      getStatus: vi.fn(() => 'streaming'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: true,
        activeDispatchCount: 1,
        blockingWorkCount: 0,
        status: 'streaming',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };

    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(oldRuntime);
    let capturedResendOrder: ReturnType<typeof getResendEntries> = [];
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      capturedResendOrder = getResendEntries(rec.name);
      getTransportRuntimeMock.mockReturnValue(newActiveRuntime);
    });

    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      noticeParams: { minutes: 12 },
    });

    expect(oldRuntime.requeueUnacknowledgedActiveAppendsFront).toHaveBeenCalledTimes(1);
    expect(relaunchSessionWithSettingsMock).toHaveBeenLastCalledWith(
      rec,
      { fresh: true, handoff: true },
      expect.objectContaining({
        preserveTransportQueue: true,
        preserveLiveQueueAtTeardown: true,
        preserveQueueTracker: expect.any(Object),
        cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      }),
    );
    expect(capturedResendOrder.map((e) => e.clientMessageId)).toEqual(['resend-0', 'steer-1', 'queued-2']);
    expect(capturedResendOrder.some((e) => e.clientMessageId === 'active-stall-0')).toBe(false);
    expect(capturedResendOrder.find((e) => e.clientMessageId === 'steer-1')).toMatchObject({
      timelineCommitted: true,
      historyCommitted: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
      attachments: replayedEntry.attachments,
    });
    expect(capturedResendOrder.find((e) => e.clientMessageId === 'queued-2')).toMatchObject({
      messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
      attachments: pendingEntry.attachments,
    });
    // New runtime already has preserved work in flight -> NO duplicate HANDOFF_AUTO_CONTINUE_PROMPT sent, no idle emitted.
    expect(newActiveRuntime.send).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.anything());
    clearResend(rec.name);

    // If preserved messages failed to resume work on the new runtime (all dropped/expired, resend empty & new runtime idle),
    // forceAutoContinue still sends fallback continuation so session never stays silently idle.
    emitMock.mockClear();
    const idleNewRuntime = {
      sending: false,
      pendingCount: 0,
      getStatus: vi.fn(() => 'idle'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: false,
        activeDispatchCount: 0,
        blockingWorkCount: 0,
        status: 'idle',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    getTransportRuntimeMock.mockReturnValue(oldRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      clearResend(rec.name);
      getTransportRuntimeMock.mockReturnValue(idleNewRuntime);
    });
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    expect(idleNewRuntime.send).toHaveBeenCalledTimes(1);

    // User /stop during watchdog handoff relaunch still suppresses forced auto-continuation.
    emitMock.mockClear();
    idleNewRuntime.send.mockClear();
    let resolveStoppedRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStoppedRelaunch = resolve; }),
    );
    getTransportRuntimeMock.mockReturnValue(oldRuntime);
    const stoppedRace = handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    await flushAsync();
    getTransportRuntimeMock.mockReturnValue(idleNewRuntime);
    stopSessionNow(rec.name);
    resolveStoppedRelaunch();
    await stoppedRace;
    expect(idleNewRuntime.send).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
    clearResend(rec.name);
  });

  it('watchdog handoff handles late messages arriving during pack build or drained during launch, rejects incomplete preservation before teardown, and reports structured outcomes on stop/reject/failure', async () => {
    resetTransportQueueStoreForTests();
    const rec = {
      name: 'deck_proj_agy_watchdog_late',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-wd-late-1',
      runtimeEpoch: 'epoch-wd-late-1',
    };
    const emptyOldRuntime = {
      sending: true,
      pendingCount: 0,
      recipientIdentity: { sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch },
      activeDispatchEntriesForResend: [],
      pendingEntriesForResend: [],
      requeueUnacknowledgedActiveAppendsFront: vi.fn(() => []),
      getStatus: vi.fn(() => 'streaming'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: true,
        activeDispatchCount: 1,
        blockingWorkCount: 0,
        status: 'streaming',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    const lateActiveNewRuntime = {
      sending: false,
      pendingCount: 0,
      getStatus: vi.fn(() => 'idle'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: false,
        activeDispatchCount: 0,
        blockingWorkCount: 0,
        status: 'idle',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };

    // 1) Initial snapshot EMPTY; late message arrives while awaiting pack build -> NO duplicate continue!
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(lateActiveNewRuntime);
    });
    waitForPendingHandoffBuildMock.mockImplementationOnce(async () => {
      lateActiveNewRuntime.sending = true;
      return { tracked: true, pack: { summary: 'ctx' } };
    });
    const outcomes1: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes1.push(o),
    });
    expect(outcomes1).toEqual([{ status: 'completed' }]);
    expect(lateActiveNewRuntime.send).not.toHaveBeenCalled();

    // 2) Initial snapshot EMPTY; late message drained during launch (tracker.drainedCount = 1) even though new runtime is now idle -> NO duplicate continue!
    lateActiveNewRuntime.sending = false;
    lateActiveNewRuntime.send.mockClear();
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async (_r: any, _ov: any, opts: any) => {
      if (opts?.preserveQueueTracker) opts.preserveQueueTracker.drainedCount = 1;
      getTransportRuntimeMock.mockReturnValue(lateActiveNewRuntime);
    });
    const outcomes2: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes2.push(o),
    });
    expect(outcomes2).toEqual([{ status: 'completed' }]);
    expect(lateActiveNewRuntime.send).not.toHaveBeenCalled();

    // 3) Pre-check rejectedCount > 0 (idempotency conflict) -> aborts BEFORE relaunch with failed_pre_teardown.
    clearResend(rec.name);
    enqueueResend(rec.name, {
      recipient: { sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch },
      text: 'existing different payload',
      commandId: 'conflict-1',
      clientMessageId: 'conflict-1',
      queuedAt: Date.now(),
    });
    const conflictOldRuntime = {
      ...emptyOldRuntime,
      pendingCount: 1,
      pendingEntriesForResend: [{
        text: 'conflicting new payload',
        clientMessageId: 'conflict-1',
        targetMachineNodeId: '1234567890',
      }],
    };
    relaunchSessionWithSettingsMock.mockClear();
    getTransportRuntimeMock.mockReturnValue(conflictOldRuntime);
    const outcomes3: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes3.push(o),
    });
    expect(relaunchSessionWithSettingsMock).not.toHaveBeenCalled();
    expect(outcomes3).toEqual([expect.objectContaining({ status: 'failed_pre_teardown' })]);
    clearResend(rec.name);

    // 4) Relaunch rejects after /stop -> reports aborted (never failed_pre_teardown/failed_post_teardown!).
    let rejectStopped!: (err: Error) => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { rejectStopped = reject; }),
    );
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    const outcomes4: unknown[] = [];
    const stopRejectPromise = handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes4.push(o),
    });
    await flushAsync();
    stopSessionNow(rec.name);
    rejectStopped(new Error('launch cancelled by stop'));
    await stopRejectPromise;
    expect(outcomes4).toEqual([{ status: 'aborted' }]);

    // 5) Relaunch rejects after tornDown = true -> reports failed_post_teardown.
    relaunchSessionWithSettingsMock.mockImplementationOnce(async (_r: any, _ov: any, opts: any) => {
      if (opts?.preserveQueueTracker) opts.preserveQueueTracker.tornDown = true;
      throw new Error('provider init failed');
    });
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    const outcomes5: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes5.push(o),
    });
    expect(outcomes5).toEqual([expect.objectContaining({ status: 'failed_post_teardown' })]);

    // 6) New runtime.send throws -> reports continuation_failed WITH resetToken, targetRuntimeEpoch, and targetRuntime.
    const throwingNewRuntime = {
      ...lateActiveNewRuntime,
      send: vi.fn(() => { throw new Error('send boom'); }),
    };
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(throwingNewRuntime);
    });
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    const outcomes6: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes6.push(o),
    });
    expect(outcomes6).toEqual([expect.objectContaining({
      status: 'continuation_failed',
      resetToken: expect.any(Number),
      targetRuntimeEpoch: rec.runtimeEpoch,
      targetRuntime: throwingNewRuntime,
    })]);

    // 7) New transport runtime missing when dispatching continuation -> reports failed_post_teardown WITH resetToken (not continuation_failed).
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(undefined);
    });
    getTransportRuntimeMock.mockReturnValue(emptyOldRuntime);
    const outcomes7: unknown[] = [];
    await handoffSessionConversation(rec as any, serverLink as any, undefined, {
      forceAutoContinue: true,
      preservePendingMessages: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      onOutcome: (o) => outcomes7.push(o),
    });
    expect(outcomes7).toEqual([expect.objectContaining({
      status: 'failed_post_teardown',
      resetToken: expect.any(Number),
    })]);
  });
});
