import { describe, it, expect, vi, beforeEach } from 'vitest';
import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID } from '../../shared/ack-protocol.js';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';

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

import { handleWebCommand, handoffSessionConversation, clearTransportConversation, stopSessionNow } from '../../src/daemon/command-handler.js';
import { PROVIDER_CANCEL_ORIGINS } from '../../src/agent/transport-provider.js';
import { clearResend, enqueueResend, getResendEntries } from '../../src/daemon/transport-resend-queue.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('process session /clear handling', () => {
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

  it('restarts a Codex sub-session in its stored directory when changing models', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_child',
      projectName: 'proj',
      role: 'w1',
      agentType: 'codex',
      runtimeType: 'process',
      state: 'idle',
      projectDir: '/authoritative/project',
    });

    handleWebCommand({
      type: 'subsession.set_model',
      sessionName: 'deck_sub_child',
      model: 'gpt-5.4',
      cwd: '/untrusted/browser/path',
    }, serverLink as any);
    await flushAsync();

    expect(stopSubSessionMock).toHaveBeenCalledWith('deck_sub_child', serverLink);
    expect(startSubSessionMock).toHaveBeenCalledWith({
      id: 'child',
      type: 'codex',
      cwd: '/authoritative/project',
      codexModel: 'gpt-5.4',
    });
  });

  it('relaunches claude-code sessions fresh instead of forwarding /clear to tmux', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_proj_brain',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
      projectDir: '/proj',
      ccSessionId: 'cc-old',
    });

    handleWebCommand({ type: 'session.send', session: 'deck_proj_brain', text: '/clear', commandId: 'cmd-clear-process' }, serverLink as any);
    await flushAsync();

    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_proj_brain', agentType: 'claude-code' }), { fresh: true });
    expect(emitMock).toHaveBeenCalledWith(
      'deck_proj_brain',
      'user.message',
      { text: '/clear', allowDuplicate: true, commandId: 'cmd-clear-process' },
      { source: 'daemon', confidence: 'high', eventId: 'transport-user:cmd-clear-process' },
    );
    expect(emitMock).toHaveBeenCalledWith('deck_proj_brain', 'assistant.text', {
      text: 'Started a fresh conversation',
      noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_STARTED,
      noticeParams: {},
      streaming: false,
      memoryExcluded: true,
    }, expect.objectContaining({ source: 'daemon' }));
    expect(emitMock).toHaveBeenCalledWith('deck_proj_brain', 'command.ack', { commandId: 'cmd-clear-process', status: 'accepted' });
  });

  it('rejects a duplicate process-session commandId after it has been accepted', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_proj_brain',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
      projectDir: '/proj',
      ccSessionId: 'cc-old',
    });

    handleWebCommand({ type: 'session.send', session: 'deck_proj_brain', text: '/clear', commandId: 'cmd-clear-dup-process' }, serverLink as any);
    await flushAsync();
    handleWebCommand({ type: 'session.send', session: 'deck_proj_brain', text: '/clear', commandId: 'cmd-clear-dup-process' }, serverLink as any);
    await flushAsync();

    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith('deck_proj_brain', 'command.ack', {
      commandId: 'cmd-clear-dup-process',
      status: 'error',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-clear-dup-process',
      status: 'error',
      session: 'deck_proj_brain',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
  });

  it('relaunches claude-code sessions fresh with handoff on /handoff', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_proj_brain',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
      projectDir: '/proj',
      ccSessionId: 'cc-old',
    });

    handleWebCommand({ type: 'session.send', session: 'deck_proj_brain', text: '/handoff', commandId: 'cmd-handoff-process' }, serverLink as any);
    await flushAsync();

    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deck_proj_brain', agentType: 'claude-code' }),
      { fresh: true, handoff: true },
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_proj_brain',
      'user.message',
      { text: '/handoff', allowDuplicate: true, commandId: 'cmd-handoff-process' },
      { source: 'daemon', confidence: 'high', eventId: 'transport-user:cmd-handoff-process' },
    );
    expect(emitMock).toHaveBeenCalledWith('deck_proj_brain', 'assistant.text', {
      text: 'New conversation handed off.',
      noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED,
      noticeParams: {},
      streaming: false,
      memoryExcluded: true,
    }, expect.objectContaining({ source: 'daemon' }));
    expect(emitMock).toHaveBeenCalledWith('deck_proj_brain', 'command.ack', { commandId: 'cmd-handoff-process', status: 'accepted' });
    expect(emitMock).toHaveBeenCalledWith(
      'deck_proj_brain',
      'usage.update',
      expect.objectContaining({ inputTokens: 0, cacheTokens: 0, outputTokens: 0 }),
      expect.objectContaining({ source: 'daemon' }),
    );
  });

  it('emits immediate accepted ack and starting state before slow handoff completes, then resets usage to 0', async () => {
    let resolveRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveRelaunch = resolve; }),
    );
    getSessionMock.mockReturnValue({
      name: 'deck_proj_ag',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      activeModel: 'claude-sonnet-4-6',
      sessionInstanceId: 'inst-1',
    });

    handleWebCommand({ type: 'session.send', session: 'deck_proj_ag', text: '/handoff', commandId: 'cmd-handoff-immediate' }, serverLink as any);
    await flushAsync();

    // Immediate UX feedback is already emitted while relaunch is still blocked.
    expect(emitMock).toHaveBeenCalledWith('deck_proj_ag', 'command.ack', { commandId: 'cmd-handoff-immediate', status: 'accepted' });
    expect(emitMock).toHaveBeenCalledWith('deck_proj_ag', 'session.state', { state: 'starting' }, expect.objectContaining({ source: 'daemon' }));
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_proj_ag',
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.anything(),
    );

    resolveRelaunch();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      'deck_proj_ag',
      'usage.update',
      expect.objectContaining({ inputTokens: 0, cacheTokens: 0, outputTokens: 0, model: 'claude-sonnet-4-6' }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_proj_ag',
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith('deck_proj_ag', 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
  });

  it('surfaces error ack on handoff failure, allows clean retry, and serializes concurrent resets', async () => {
    const rec = {
      name: 'deck_proj_retry',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      sessionInstanceId: 'inst-retry',
    };
    getSessionMock.mockReturnValue(rec);
    relaunchSessionWithSettingsMock.mockRejectedValueOnce(new Error('provider down'));

    handleWebCommand({ type: 'session.send', session: 'deck_proj_retry', text: '/handoff', commandId: 'cmd-fail-1' }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith('deck_proj_retry', 'command.ack', { commandId: 'cmd-fail-1', status: 'error', error: 'provider down' });
    expect(emitMock).toHaveBeenCalledWith('deck_proj_retry', 'session.state', { state: 'idle', error: 'provider down' }, expect.objectContaining({ source: 'daemon' }));

    // Retry succeeds cleanly and concurrent handoffs execute sequentially (never overlapping).
    let active = 0;
    let maxActive = 0;
    relaunchSessionWithSettingsMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
    });
    await Promise.all([
      handoffSessionConversation(rec as any, serverLink as any),
      handoffSessionConversation(rec as any, serverLink as any),
    ]);
    expect(maxActive).toBe(1);
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(3);
  });

  it('isolates old vs new session owners when sessionInstanceId changes before/during handoff', async () => {
    const oldRec = {
      name: 'deck_proj_owner',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      sessionInstanceId: 'inst-old',
    };
    let releaseFirst!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((r) => { releaseFirst = r; }));
    getSessionMock.mockReturnValue(oldRec);

    const first = handoffSessionConversation(oldRec as any, serverLink as any);
    await flushAsync();

    // Simulate the session being replaced by a new owner while waiting.
    getSessionMock.mockReturnValue({ ...oldRec, sessionInstanceId: 'inst-new' });
    const staleSecond = handoffSessionConversation(oldRec as any, serverLink as any);
    releaseFirst();
    await first;
    await expect(staleSecond).rejects.toThrow(/ownership changed/i);
    // Only the first call ran; the stale second owner call aborted before relaunch.
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);
  });

  it('emits immediate receipt ack and starting state for /handoff and /clear even while a prior relaunch is pending or fails', async () => {
    const rec = {
      name: 'deck_proj_queued_ack',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      sessionInstanceId: 'inst-queued',
    };
    getSessionMock.mockReturnValue(rec);

    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    let rejectSecond!: (e: Error) => void;
    relaunchSessionWithSettingsMock
      .mockImplementationOnce(() => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<void>((resolve) => {
          releaseFirst = () => {
            active -= 1;
            resolve();
          };
        });
      })
      .mockImplementationOnce(() => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<void>((_, reject) => {
          rejectSecond = (e: Error) => {
            active -= 1;
            reject(e);
          };
        });
      });

    // 1) Start a slow prior restart; queued /handoff must still ack immediately without waiting.
    handleWebCommand({ type: 'session.restart', sessionName: rec.name }, serverLink as any);
    await flushAsync();
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/handoff', commandId: 'cmd-queued-handoff' }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(rec.name, 'command.ack', { commandId: 'cmd-queued-handoff', status: 'accepted' });
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'starting' }, expect.objectContaining({ source: 'daemon' }));
    // Only the initial restart has started running while blocked.
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);

    // Release prior restart -> queued handoff starts and can itself be queued behind by /clear.
    releaseFirst();
    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(2);

    handleWebCommand({ type: 'session.send', session: rec.name, text: '/clear', commandId: 'cmd-queued-clear' }, serverLink as any);
    await flushAsync();
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'command.ack', { commandId: 'cmd-queued-clear', status: 'accepted' });

    // Even when prior /handoff fails, cmd-queued-handoff still receives its error ack
    // without clobbering cmd-queued-clear's starting state, and cmd-queued-clear finishes cleanly.
    rejectSecond(new Error('prior failed'));
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(rec.name, 'command.ack', {
      commandId: 'cmd-queued-handoff',
      status: 'error',
      error: 'prior failed',
    });
    expect(emitMock).not.toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_CLEAR_FAILED }),
      expect.anything(),
    );
    expect(maxActive).toBe(1);
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'usage.update', expect.objectContaining({ inputTokens: 0 }), expect.anything());
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
  });

  it('never leaks old reset failure notice, late success finalization, or deleted-session emits onto replacement or missing owners', async () => {
    const rec = {
      name: 'deck_proj_reset_isolation',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      sessionInstanceId: 'inst-a',
    };
    getSessionMock.mockReturnValue(rec);

    // Case 1: Old owner rejects after replacement -> error ack to old commandId, zero timeline/state pollution on new owner.
    let rejectOld!: (e: Error) => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectOld = reject; }));
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/handoff', commandId: 'cmd-old-fail' }, serverLink as any);
    await flushAsync();
    getSessionMock.mockReturnValue({ ...rec, state: 'working', sessionInstanceId: 'inst-b' });
    emitMock.mockClear();
    rejectOld(new Error('Session ownership changed during relaunch'));
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(rec.name, 'command.ack', {
      commandId: 'cmd-old-fail',
      status: 'error',
      error: 'Session ownership changed during relaunch',
    });
    expect(emitMock.mock.calls.filter(([name, type]) =>
      name === rec.name && (type === 'assistant.text' || type === 'session.state' || type === 'usage.update'))).toEqual([]);

    // Case 2: Old owner resolves late after replacement -> zero finalization emitted on new owner.
    let resolveOld!: () => void;
    getSessionMock.mockReturnValue(rec);
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveOld = r; }));
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/handoff', commandId: 'cmd-old-late-win' }, serverLink as any);
    await flushAsync();
    getSessionMock.mockReturnValue({ ...rec, state: 'working', sessionInstanceId: 'inst-c' });
    emitMock.mockClear();
    resolveOld();
    await flushAsync();
    await flushAsync();

    expect(emitMock.mock.calls.filter(([name, type]) =>
      name === rec.name && (type === 'assistant.text' || type === 'session.state' || type === 'usage.update'))).toEqual([]);

    // Case 3: Session deleted mid-handoff (both reject and late resolve paths) -> no session-level emits.
    let rejectDeleted!: (e: Error) => void;
    getSessionMock.mockReturnValue(rec);
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectDeleted = reject; }));
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/handoff', commandId: 'cmd-deleted-fail' }, serverLink as any);
    await flushAsync();
    getSessionMock.mockReturnValue(undefined);
    emitMock.mockClear();
    rejectDeleted(new Error('deleted mid-flight'));
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(rec.name, 'command.ack', {
      commandId: 'cmd-deleted-fail',
      status: 'error',
      error: 'deleted mid-flight',
    });
    expect(emitMock.mock.calls.filter(([name, type]) =>
      name === rec.name && (type === 'assistant.text' || type === 'session.state' || type === 'usage.update'))).toEqual([]);

    let resolveDeleted!: () => void;
    getSessionMock.mockReturnValue(rec);
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveDeleted = r; }));
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/handoff', commandId: 'cmd-deleted-win' }, serverLink as any);
    await flushAsync();
    getSessionMock.mockReturnValue(undefined);
    emitMock.mockClear();
    resolveDeleted();
    await flushAsync();
    await flushAsync();

    expect(emitMock.mock.calls.filter(([name, type]) =>
      name === rec.name && (type === 'assistant.text' || type === 'session.state' || type === 'usage.update'))).toEqual([]);
  });

  it('rejected stale-owner reset admission does not supersede an in-flight valid owner reset or suppress its completion emits', async () => {
    const recA = {
      name: 'deck_proj_stale_admission',
      projectName: 'proj',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      sessionInstanceId: 'inst-A',
    };
    const recB = {
      ...recA,
      sessionInstanceId: 'inst-B',
    };
    getSessionMock.mockReturnValue(recB);

    let releaseB!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseB = resolve; }));

    handleWebCommand({ type: 'session.send', session: recB.name, text: '/handoff', commandId: 'cmd-b-valid' }, serverLink as any);
    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);

    // Stale A admission (handoff + clearTransportConversation) arrives while B's valid reset is in flight.
    const staleHandoff = handoffSessionConversation(recA as any, serverLink as any);
    const staleClear = clearTransportConversation(recA as any, serverLink as any);

    releaseB();
    await expect(staleHandoff).rejects.toThrow(/ownership changed/i);
    await expect(staleClear).rejects.toThrow(/ownership changed/i);
    await flushAsync();
    await flushAsync();

    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);
    expect(emitMock).toHaveBeenCalledWith(
      recB.name,
      'usage.update',
      expect.objectContaining({ inputTokens: 0, cacheTokens: 0, outputTokens: 0 }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      recB.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      recB.name,
      'session.state',
      { state: 'idle' },
      expect.objectContaining({ source: 'daemon' }),
    );
  });

  it('forwards ccPreset (including explicit null) on session.restart and subsession.restart to relaunchSessionWithSettings', async () => {
    getSessionMock.mockImplementation((name: string) => (
      name === 'deck_sub_sub1'
        ? {
            name: 'deck_sub_sub1',
            projectName: 'proj',
            role: 'w1',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            projectDir: '/proj',
          }
        : {
            name: 'deck_proj_brain',
            projectName: 'proj',
            role: 'brain',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            state: 'idle',
            projectDir: '/proj',
          }
    ));

    handleWebCommand({ type: 'session.restart', sessionName: 'deck_proj_brain', ccPreset: 'MiniMax' }, serverLink as any);
    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deck_proj_brain' }),
      expect.objectContaining({ ccPreset: 'MiniMax' }),
    );

    relaunchSessionWithSettingsMock.mockClear();
    handleWebCommand({ type: 'subsession.restart', sessionName: 'deck_sub_sub1', ccPreset: null }, serverLink as any);
    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deck_sub_sub1' }),
      expect.objectContaining({ ccPreset: null }),
    );
  });

  it('auto-continues interrupted work after /handoff on an active transport session and distinguishes /clear', async () => {
    const baseRecord = {
      name: 'deck_proj_handoff_active',
      projectName: 'proj',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      state: 'idle' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-active-1',
    };
    const oldRuntime = {
      sending: true,
      pendingCount: 0,
      backgroundWorkCount: 0,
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
    const freshRuntime = {
      sending: false,
      pendingCount: 0,
      backgroundWorkCount: 0,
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

    getSessionMock.mockReturnValue(baseRecord);
    getTransportRuntimeMock.mockReturnValue(oldRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshRuntime);
    });

    handleWebCommand({ type: 'session.send', session: baseRecord.name, text: '/handoff', commandId: 'cmd-handoff-busy-tx' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      baseRecord.name,
      'assistant.text',
      {
        text: 'New conversation handed off.',
        noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED,
        noticeParams: {},
        streaming: false,
        memoryExcluded: true,
      },
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).not.toHaveBeenCalledWith(
      baseRecord.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_STARTED }),
      expect.anything(),
    );
    expect(emitMock).not.toHaveBeenCalledWith(
      baseRecord.name,
      'session.state',
      { state: 'idle' },
      expect.anything(),
    );
    expect(oldRuntime.send).not.toHaveBeenCalled();
    expect(freshRuntime.send).toHaveBeenCalledTimes(1);
    expect(freshRuntime.send).toHaveBeenCalledWith(
      'Continue the interrupted work from the handoff context above.',
      expect.stringMatching(/^handoff-continue-/),
      undefined,
      undefined,
      {
        queuePlacement: 'front',
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      },
    );
    expect(emitMock).toHaveBeenCalledWith(
      baseRecord.name,
      'user.message',
      expect.objectContaining({
        text: 'Continue the interrupted work from the handoff context above.',
        allowDuplicate: true,
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );

    // /clear while actively executing STILL emits CONVERSATION_STARTED + idle and does NOT auto-continue.
    emitMock.mockClear();
    freshRuntime.send.mockClear();
    freshRuntime.sending = true;
    freshRuntime.getStatus.mockReturnValue('thinking');
    const postClearRuntime = { ...freshRuntime, send: vi.fn(() => 'sent') };
    getSessionMock.mockReturnValue({ ...baseRecord, state: 'running' });
    getTransportRuntimeMock.mockReturnValue(freshRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(postClearRuntime);
    });

    handleWebCommand({ type: 'session.send', session: baseRecord.name, text: '/clear', commandId: 'cmd-clear-busy-tx' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      baseRecord.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_STARTED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(baseRecord.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
    expect(postClearRuntime.send).not.toHaveBeenCalled();
  });

  it('does not auto-continue when /handoff runs on an idle transport session', async () => {
    const rec = {
      name: 'deck_proj_handoff_idle',
      projectName: 'proj',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      state: 'idle' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-idle-1',
    };
    const idleRuntime = {
      sending: false,
      pendingCount: 0,
      backgroundWorkCount: 0,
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
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(idleRuntime);

    await handoffSessionConversation(rec as any, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
    expect(idleRuntime.send).not.toHaveBeenCalled();
  });

  it('does not auto-continue when /handoff runs on an idle transport session that only has background tasks, but does when blockingWorkCount > 0', async () => {
    const rec = {
      name: 'deck_proj_handoff_bg_only',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-bg-only-1',
    };
    const bgOnlyRuntime = {
      sending: false,
      pendingCount: 0,
      backgroundWorkCount: 3,
      getStatus: vi.fn(() => 'idle'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: false,
        activeDispatchCount: 0,
        blockingWorkCount: 0,
        backgroundWorkCount: 3,
        status: 'idle',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(bgOnlyRuntime);

    await handoffSessionConversation(rec as any, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
    expect(bgOnlyRuntime.send).not.toHaveBeenCalled();

    // Foreground blockingWorkCount > 0 still auto-continues.
    emitMock.mockClear();
    const blockingRuntime = {
      sending: false,
      pendingCount: 0,
      backgroundWorkCount: 1,
      getStatus: vi.fn(() => 'idle'),
      getDiagnosticSnapshot: vi.fn(() => ({
        sending: false,
        activeDispatchCount: 0,
        blockingWorkCount: 1,
        backgroundWorkCount: 1,
        status: 'idle',
      })),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    const freshBlockingRuntime = {
      sending: false,
      pendingCount: 0,
      getStatus: vi.fn(() => 'idle'),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    getTransportRuntimeMock.mockReturnValue(blockingRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshBlockingRuntime);
    });

    await handoffSessionConversation(rec as any, serverLink as any);
    expect(freshBlockingRuntime.send).toHaveBeenCalledTimes(1);
  });

  it('awaits waitForPendingHandoffBuild before transport auto-continuation and aborts cleanly when pack is undefined', async () => {
    const rec = {
      name: 'deck_proj_handoff_build_gate',
      projectName: 'proj',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-build-gate-1',
    };
    const activeRuntime = {
      sending: true,
      pendingCount: 0,
      getStatus: vi.fn(() => 'thinking'),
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
    let resolvePack!: (value: { tracked: boolean; pack?: any }) => void;
    waitForPendingHandoffBuildMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePack = resolve; }),
    );
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(activeRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshRuntime);
    });

    const handoffPromise = handoffSessionConversation(rec as any, serverLink as any);
    await flushAsync();
    expect(freshRuntime.send).not.toHaveBeenCalled();

    resolvePack({
      tracked: true,
      pack: {
        text: 'PACK_BODY',
        sourceAgentType: 'codex-sdk',
        sourceRuntimeType: 'transport',
        cutoff: { epoch: 1, seq: 1, ts: 100 },
        createdAt: 100,
        tokenCount: 10,
      },
    });
    await handoffPromise;
    expect(freshRuntime.send).toHaveBeenCalledTimes(1);

    // When tracked handoff build produces no pack (timeout/error/empty), settle idle WITHOUT sending orphaned continuation.
    emitMock.mockClear();
    freshRuntime.send.mockClear();
    getTransportRuntimeMock.mockReturnValue(activeRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(freshRuntime);
    });
    waitForPendingHandoffBuildMock.mockResolvedValueOnce({ tracked: true, pack: undefined });

    await handoffSessionConversation(rec as any, serverLink as any);
    expect(freshRuntime.send).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalledWith(rec.name, 'user.message', expect.anything(), expect.anything());
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
  });

  it('auto-continues active process session /handoff in one merged turn and aborts safely when pack is missing', async () => {
    const pack = {
      text: 'PROCESS_HANDOFF_BODY',
      sourceAgentType: 'claude-code',
      sourceRuntimeType: 'process' as const,
      cutoff: { epoch: 1, seq: 3, ts: 12345 },
      createdAt: 12345,
      tokenCount: 25,
    };
    const procRec = {
      name: 'deck_proj_proc_busy',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-proc-busy',
    };
    const postRelaunchRec = {
      ...procRec,
      state: 'idle' as const,
      crossVendorHandoff: { pending: pack },
    };
    getSessionMock.mockReturnValue(procRec);
    const callOrder: string[] = [];
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getSessionMock.mockReturnValue(postRelaunchRec);
    });
    waitForPendingHandoffBuildMock.mockImplementation(async () => {
      callOrder.push('wait_handoff_build');
      return { tracked: true, pack };
    });
    waitForPendingProcessHandoffInjectionMock.mockImplementation(async () => {
      callOrder.push('wait_handoff_injection');
    });
    sendKeysDelayedEnterMock.mockImplementationOnce(async () => {
      callOrder.push('send_keys');
    });
    markProcessHandoffPackConsumedMock.mockImplementationOnce(() => {
      callOrder.push('mark_consumed');
    });

    handleWebCommand({ type: 'session.send', session: procRec.name, text: '/handoff', commandId: 'cmd-proc-busy' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(runWithDeferredProcessHandoffDeliveryMock).toHaveBeenCalledWith(procRec.name, expect.any(Function));
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: procRec.name }),
      { fresh: true, handoff: true },
    );
    expect(emitMock).toHaveBeenCalledWith(
      procRec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      procRec.name,
      'user.message',
      expect.objectContaining({
        text: 'Continue the interrupted work from the handoff context above.',
        allowDuplicate: true,
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
      }),
    );
    expect(sendKeysDelayedEnterMock).toHaveBeenCalledTimes(1);
    expect(sendKeysDelayedEnterMock).toHaveBeenCalledWith(
      procRec.name,
      '[claude-code handoff — 12345]\nPROCESS_HANDOFF_BODY\n\nContinue the interrupted work from the handoff context above.',
      expect.objectContaining({ verbatim: true }),
    );
    expect(markProcessHandoffPackConsumedMock).toHaveBeenCalledWith(
      procRec.name,
      pack.cutoff,
      'claude-code',
      'inst-proc-busy',
    );
    expect(callOrder).toEqual([
      'wait_handoff_build',
      'wait_handoff_injection',
      'wait_handoff_build',
      'wait_handoff_injection',
      'send_keys',
      'mark_consumed',
    ]);
    waitForPendingHandoffBuildMock.mockReset().mockResolvedValue({ tracked: false });
    waitForPendingProcessHandoffInjectionMock.mockReset().mockResolvedValue(undefined);

    // Missing pending pack on process continuation settles idle cleanly without uncontexted Continue prompt.
    emitMock.mockClear();
    sendKeysDelayedEnterMock.mockClear();
    markProcessHandoffPackConsumedMock.mockClear();
    getSessionMock.mockReturnValue(procRec);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getSessionMock.mockReturnValue({ ...procRec, state: 'idle' as const, crossVendorHandoff: undefined });
    });
    waitForPendingHandoffBuildMock.mockResolvedValueOnce({ tracked: true, pack });

    await handoffSessionConversation(procRec as any, serverLink as any);
    expect(sendKeysDelayedEnterMock).not.toHaveBeenCalled();
    expect(markProcessHandoffPackConsumedMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalledWith(procRec.name, 'user.message', expect.anything());
    expect(emitMock).toHaveBeenCalledWith(procRec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
  });

  it('settles idle without throwing when active /handoff auto-continuation dispatch fails, and skips notice/continuation on /stop or superseded owner', async () => {
    const rec = {
      name: 'deck_proj_handoff_fail_safe',
      projectName: 'proj',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      state: 'running' as const,
      projectDir: '/proj',
      sessionInstanceId: 'inst-fs-1',
    };

    // Case 1: New runtime missing or send throws -> warning logged + settles idle cleanly.
    const oldActiveRuntime = {
      sending: true,
      getStatus: vi.fn(() => 'streaming'),
      send: vi.fn(() => 'sent'),
      cancel: vi.fn(),
    };
    const brokenRuntime = {
      sending: false,
      getStatus: vi.fn(() => 'idle'),
      send: vi.fn(() => { throw new Error('transport disconnected'); }),
      cancel: vi.fn(),
    };
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(oldActiveRuntime);
    relaunchSessionWithSettingsMock.mockImplementationOnce(async () => {
      getTransportRuntimeMock.mockReturnValue(brokenRuntime);
    });

    await handoffSessionConversation(rec as any, serverLink as any);
    expect(emitMock).toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));

    // Case 2a: /stop via session.send ('/stop') during busy /handoff relaunch -> NO completion notice, NO continuation, settles idle.
    emitMock.mockClear();
    const freshAfterStop = { sending: false, getStatus: vi.fn(() => 'idle'), send: vi.fn(), cancel: vi.fn() };
    let resolveStopRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStopRelaunch = resolve; }),
    );
    getTransportRuntimeMock.mockReturnValue(oldActiveRuntime);
    const stopSendRace = handoffSessionConversation(rec as any, serverLink as any);
    await flushAsync();
    getTransportRuntimeMock.mockReturnValue(freshAfterStop);
    handleWebCommand({ type: 'session.send', session: rec.name, text: '/stop', commandId: 'cmd-stop-mid-handoff' }, serverLink as any);
    resolveStopRelaunch();
    await stopSendRace;

    expect(emitMock).not.toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.anything(),
    );
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'idle' }, expect.objectContaining({ source: 'daemon' }));
    expect(freshAfterStop.send).not.toHaveBeenCalled();

    // Case 2b: /stop via session.cancel during busy /handoff relaunch with stopped state -> NO completion notice, NO continuation, preserves stopped state.
    emitMock.mockClear();
    freshAfterStop.send.mockClear();
    let resolveCancelRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCancelRelaunch = resolve; }),
    );
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(oldActiveRuntime);
    const cancelRace = handoffSessionConversation(rec as any, serverLink as any);
    await flushAsync();
    getTransportRuntimeMock.mockReturnValue(freshAfterStop);
    handleWebCommand({ type: 'session.cancel', session: rec.name, commandId: 'cmd-cancel-mid-handoff' }, serverLink as any);
    getSessionMock.mockReturnValue({ ...rec, state: 'stopped' as const });
    resolveCancelRelaunch();
    await cancelRace;

    expect(emitMock).not.toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.anything(),
    );
    expect(emitMock).toHaveBeenCalledWith(rec.name, 'session.state', { state: 'stopped' }, expect.objectContaining({ source: 'daemon' }));
    expect(freshAfterStop.send).not.toHaveBeenCalled();

    // Case 2c: stopSessionNow during relaunch -> NO completion notice, NO continuation.
    emitMock.mockClear();
    freshAfterStop.send.mockClear();
    let resolveDirectStopRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveDirectStopRelaunch = resolve; }),
    );
    getSessionMock.mockReturnValue(rec);
    getTransportRuntimeMock.mockReturnValue(oldActiveRuntime);
    const directStopRace = handoffSessionConversation(rec as any, serverLink as any);
    await flushAsync();
    getTransportRuntimeMock.mockReturnValue(freshAfterStop);
    stopSessionNow(rec.name);
    resolveDirectStopRelaunch();
    await directStopRace;
    expect(emitMock).not.toHaveBeenCalledWith(
      rec.name,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED }),
      expect.anything(),
    );
    expect(freshAfterStop.send).not.toHaveBeenCalled();

    // Case 3: Ownership change during busy /handoff -> zero notice/idle/continuation on replacement owner.
    emitMock.mockClear();
    const recReplaced = { ...rec, sessionInstanceId: 'inst-fs-2' };
    let resolveOwnerRelaunch!: () => void;
    relaunchSessionWithSettingsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveOwnerRelaunch = resolve; }),
    );
    const ownerRace = handoffSessionConversation(rec as any, serverLink as any);
    await flushAsync();
    getSessionMock.mockReturnValue(recReplaced);
    resolveOwnerRelaunch();
    await ownerRace;
    expect(emitMock).not.toHaveBeenCalled();
    expect(freshAfterStop.send).not.toHaveBeenCalled();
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
