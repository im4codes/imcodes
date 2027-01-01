import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { handoffSessionConversation, clearTransportConversation } from '../../src/daemon/command-handler.js';

describe('command-handler /clear real transport queue store behavior', () => {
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

  it('clearTransportConversation preserves live queued/handoff rows, private material, and dedup tombstones while clearing failed rows, broadcasting post-relaunch snapshot, and keeping watchdog handoff intact', async () => {
    const { getTransportQueueStore, resetTransportQueueStoreForTests } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    const store = getTransportQueueStore();
    const db = (store as any).db;
    const sessionName = 'deck_clear_queue_brain';
    const now = Date.now();
    const rec = {
      name: sessionName,
      projectName: 'clear-queue',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      projectDir: '/tmp/clear-queue',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      sessionInstanceId: 'inst-clear-q-1',
      createdAt: now,
      updatedAt: now,
    } as any;
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(undefined);
    emitMock.mockClear();

    const insert = (id: string, status: string) => {
      store.enqueue({
        sessionName,
        clientMessageId: id,
        text: `msg-${id}`,
        now,
        privateMaterialJson: JSON.stringify({ attachments: [{ id, name: 'a.txt', size: 1, mimeType: 'text/plain', path: '/tmp/a.txt' }] }),
      });
      db.prepare('UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?')
        .run(status, now, sessionName, id);
    };
    insert('q-live', 'queued');
    insert('q-handoff', 'handoff_inflight');
    insert('q-failed-recent', 'failed');
    // Seed a delivery tombstone to prove /clear preserves dedup semantics and queue epoch.
    const epochBefore = String((db.prepare('SELECT queue_epoch AS e FROM queue_meta WHERE session_name = ?').get(sessionName) as { e: string }).e);
    db.prepare(`INSERT INTO queue_delivery_tombstones (session_name, queue_epoch, client_message_id, delivery_frame_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionName, epochBefore, 'delivered-once', 'frame-1', now);

    // Watchdog handoff with preservePendingMessages MUST keep recent terminal failed rows intact.
    await handoffSessionConversation(rec, serverLink as any, undefined, { preservePendingMessages: true });
    const afterHandoff = db.prepare('SELECT client_message_id AS id FROM queue_entries WHERE session_name = ? ORDER BY client_message_id')
      .all(sessionName)
      .map((r: { id: string }) => r.id);
    expect(afterHandoff).toEqual(['q-failed-recent', 'q-handoff', 'q-live']);

    // Explicit /clear MUST preserve durable `queued` (ordinary & collab) and `handoff_inflight`
    // rows across real TransportSessionRuntime teardown (passing preserveTransportQueue +
    // preserveLiveQueueAtTeardown), keep private material + epoch + tombstones, drop only
    // terminal failed rows, broadcast the authoritative post-relaunch snapshot as state='queued',
    // and NOT emit a trailing idle.
    const { launchTransportSession, stopTransportRuntimeSession } = await import('../../src/agent/session-manager.js');
    const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
    const { preserveTransportRuntimeQueuesToResend } = await import('../../src/daemon/transport-resend-preservation.js');
    const { getResendEntries, setCollabResendLifecycleHooks, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');

    const cancelledCollabIds: string[] = [];
    setCollabResendLifecycleHooks({
      onCollabCancelled: (collabMessageId) => { cancelledCollabIds.push(collabMessageId); },
      onCollabDelivered: () => {},
    });
    const hangingProvider = {
      id: 'test-clear-transport',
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
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn(() => new Promise<void>(() => {})),
      cancel: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('provider-session-clear-1'),
      endSession: vi.fn().mockResolvedValue(undefined),
      onDelta: () => () => undefined,
      onComplete: () => () => undefined,
      onError: () => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as any;
    const liveRuntime = new TransportSessionRuntime(hangingProvider, sessionName);
    try {
      await liveRuntime.initialize({ sessionName, sessionKey: sessionName });
      // Seed an active turn so queued messages stay in liveRuntime._pendingMessages during teardown.
      liveRuntime.send('active turn', 'owner-clear-1');
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Queue a collab message with an attachment inside the live runtime alongside durable q-live (already in SQLite).
      expect(liveRuntime.send(
        'msg-q-collab-live',
        'q-collab-live',
        [{ id: 'q-collab-live', name: 'c.txt', size: 1, mimeType: 'text/plain', path: '/tmp/c.txt' }] as any,
        undefined,
        {
          collabMessageId: 'collab-clear-1',
          sharedActor: {
            actorUserId: 'user-bob',
            displayName: 'Bob',
            effectiveActorRole: 'participant',
            actionId: 'collab-clear-1',
          },
          sharedMachineAuthority: 'trg_clear_1',
        },
      )).toBe('queued');
      // Also push an ordinary pending entry into the live runtime so teardown sees non-empty _pendingMessages.
      expect(liveRuntime.send('msg-q-live-rt', 'q-live-rt')).toBe('queued');
      db.prepare('UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?')
        .run('queued', now, sessionName, 'q-live-rt');
      // q-failed-recent (plus private material) is already in SQLite from before watchdog handoff.
      getTransportRuntimeMock.mockReturnValue(liveRuntime);

      // Forward stopTransportRuntimeSession options to the real preservation + kill path
      // (mirroring detachTransportRuntimeSession in src/agent/session-manager.ts).
      vi.mocked(stopTransportRuntimeSession).mockClear();
      vi.mocked(stopTransportRuntimeSession).mockImplementationOnce(async (name, options) => {
        let preserveTransportQueue = options?.preserveTransportQueue === true;
        if (options?.preserveLiveQueueAtTeardown) {
          const replayed = liveRuntime.requeueUnacknowledgedActiveAppendsFront?.() ?? [];
          const preservation = preserveTransportRuntimeQueuesToResend(name, liveRuntime, {
            includeActive: false,
            extraEntries: replayed,
            preserveExistingOnFull: true,
          });
          expect(preservation.rejectedCount).toBe(0);
          expect(preservation.evictedCount).toBe(0);
          preserveTransportQueue = true;
        }
        await liveRuntime.kill({
          ...(preserveTransportQueue ? { preserveTransportQueue: true } : {}),
          ...(options?.cancelOrigin ? { cancelOrigin: options.cancelOrigin } : {}),
        });
      });

      // Simulate a new message enqueued DURING fresh relaunch.
      vi.mocked(launchTransportSession).mockImplementationOnce(async () => {
        store.enqueue({ sessionName, clientMessageId: 'q-during-relaunch', text: 'msg-relaunch', now: now + 50 });
        getTransportRuntimeMock.mockReturnValue(undefined);
      });

      emitMock.mockClear();
      await clearTransportConversation(rec, serverLink as any);

      expect(stopTransportRuntimeSession).toHaveBeenCalledWith(sessionName, {
        preserveTransportQueue: true,
        preserveLiveQueueAtTeardown: true,
      });
      const afterClear = db.prepare('SELECT client_message_id AS id FROM queue_entries WHERE session_name = ? ORDER BY client_message_id')
        .all(sessionName)
        .map((r: { id: string }) => r.id);
      expect(afterClear).toEqual(['q-collab-live', 'q-during-relaunch', 'q-handoff', 'q-live', 'q-live-rt']);

      const privateIds = db.prepare('SELECT client_message_id AS id FROM queue_private_material WHERE session_name = ? ORDER BY client_message_id')
        .all(sessionName)
        .map((r: { id: string }) => r.id);
      expect(privateIds).toEqual(['q-collab-live', 'q-handoff', 'q-live', 'q-live-rt']);

      const epochAfter = String((db.prepare('SELECT queue_epoch AS e FROM queue_meta WHERE session_name = ?').get(sessionName) as { e: string }).e);
      expect(epochAfter).toBe(epochBefore);
      const tombstones = db.prepare('SELECT client_message_id AS id FROM queue_delivery_tombstones WHERE session_name = ? ORDER BY client_message_id')
        .all(sessionName)
        .map((r: { id: string }) => r.id);
      expect(tombstones).toEqual(['delivered-once', 'owner-clear-1']);
      expect(cancelledCollabIds).toEqual([]);
      expect(getResendEntries(sessionName).some((e) => e.collabMessageId === 'collab-clear-1')).toBe(true);
      expect(getResendEntries(sessionName).some((e) => e.clientMessageId === 'q-live-rt')).toBe(true);

      const stateEmits = emitMock.mock.calls.filter((c) => c[0] === sessionName && c[1] === 'session.state');
      expect(stateEmits.at(-1)?.[2]).toMatchObject({
        state: 'queued',
        failedMessageEntries: [],
        pendingMessageVersion: expect.any(Number),
        pendingMessageEntries: expect.arrayContaining([
          expect.objectContaining({ clientMessageId: 'q-live' }),
          expect.objectContaining({ clientMessageId: 'q-live-rt' }),
          expect.objectContaining({ clientMessageId: 'q-collab-live' }),
          expect.objectContaining({ clientMessageId: 'q-handoff' }),
          expect.objectContaining({ clientMessageId: 'q-during-relaunch' }),
        ]),
      });
      expect(stateEmits.some((c) => c[2]?.state === 'idle')).toBe(false);
    } finally {
      vi.mocked(launchTransportSession).mockReset();
      setCollabResendLifecycleHooks(null);
      clearAllResend();
      resetTransportQueueStoreForTests();
    }
  });

  it('clearTransportConversation emits live running state without trailing idle when relaunched runtime is already sending with empty queue (cleared=0 and cleared>0), and single idle when truly idle', async () => {
    const { getTransportQueueStore, resetTransportQueueStoreForTests } = await import('../../src/daemon/transport-queue-store.js');
    const { launchTransportSession } = await import('../../src/agent/session-manager.js');
    resetTransportQueueStoreForTests();
    const sessionName = 'deck_clear_sending_brain';
    const now = Date.now();
    const rec = {
      name: sessionName,
      projectName: 'clear-sending',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      projectDir: '/tmp/clear-sending',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      sessionInstanceId: 'inst-clear-send-1',
      createdAt: now,
      updatedAt: now,
    } as any;
    getSessionMock.mockReturnValue(rec);

    const runCase = async (opts: { seedFailed: boolean; sendingAfterRelaunch: boolean }) => {
      resetTransportQueueStoreForTests();
      const s = getTransportQueueStore();
      const d = (s as any).db;
      if (opts.seedFailed) {
        s.enqueue({ sessionName, clientMessageId: 'failed-1', text: 'boom', now });
        d.prepare('UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?')
          .run('failed', now, sessionName, 'failed-1');
      }
      getTransportRuntimeMock.mockReturnValue(undefined);
      vi.mocked(launchTransportSession).mockImplementationOnce(async () => {
        getTransportRuntimeMock.mockReturnValue(
          opts.sendingAfterRelaunch ? { sending: true, pendingCount: 0 } : { sending: false, pendingCount: 0 },
        );
      });
      emitMock.mockClear();
      await clearTransportConversation(rec, serverLink as any);
      return emitMock.mock.calls.filter((c) => c[0] === sessionName && c[1] === 'session.state').map((c) => c[2]);
    };

    try {
      // Sending with empty queue, preClearedCount > 0: single `running` snapshot, NO trailing `idle`.
      const sendWithCleared = await runCase({ seedFailed: true, sendingAfterRelaunch: true });
      expect(sendWithCleared).toHaveLength(1);
      expect(sendWithCleared[0]).toMatchObject({ state: 'running', failedMessageEntries: [], pendingMessageEntries: [] });

      // Sending with empty queue, preClearedCount === 0: single `running` snapshot, NO trailing `idle`.
      const sendNoCleared = await runCase({ seedFailed: false, sendingAfterRelaunch: true });
      expect(sendNoCleared).toHaveLength(1);
      expect(sendNoCleared[0]).toMatchObject({ state: 'running', failedMessageEntries: [], pendingMessageEntries: [] });

      // Truly idle, preClearedCount > 0: single `idle` snapshot carrying refreshed queue payload.
      const idleWithCleared = await runCase({ seedFailed: true, sendingAfterRelaunch: false });
      expect(idleWithCleared).toHaveLength(1);
      expect(idleWithCleared[0]).toMatchObject({ state: 'idle', failedMessageEntries: [], pendingMessageEntries: [] });

      // Truly idle, preClearedCount === 0: single `idle` from finalizeConversationReset.
      const idleNoCleared = await runCase({ seedFailed: false, sendingAfterRelaunch: false });
      expect(idleNoCleared).toHaveLength(1);
      expect(idleNoCleared[0]).toMatchObject({ state: 'idle' });
    } finally {
      resetTransportQueueStoreForTests();
    }
  });
});
