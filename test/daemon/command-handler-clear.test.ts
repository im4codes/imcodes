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

    // /clear while actively executing STILL emits CONVERSATION_STARTED + idle and does NOT auto-continue
    // once the fresh transport runtime launches idle.
    emitMock.mockClear();
    freshRuntime.send.mockClear();
    freshRuntime.sending = true;
    freshRuntime.getStatus.mockReturnValue('thinking');
    const postClearRuntime = { ...freshRuntime, sending: false, pendingCount: 0, getStatus: vi.fn(() => 'idle'), send: vi.fn(() => 'sent') };
    getSessionMock.mockReturnValue({ ...baseRecord, state: 'running' });
    getTransportRuntimeMock.mockReturnValue(freshRuntime);
    const { launchTransportSession } = await import('../../src/agent/session-manager.js');
    vi.mocked(launchTransportSession).mockImplementationOnce(async () => {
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

  it('delivers external automation webhook session.send verbatim without parsing inline P2P, @file, or skill markers and rejects raw shell targets', async () => {
    const rec = {
      name: 'deck_wh_brain',
      projectName: 'wh',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process' as const,
      state: 'idle' as const,
      projectDir: '/tmp/wh',
    };
    getSessionMock.mockReturnValue(rec);

    const benignWebhookText = '<imcodes-webhook-trigger id="awh_1" provider="github" event="issues">\nDocs note: @@discuss(deck_nonexistent, audit) @@all(review) @@p2p-config(rounds=3) $$(review) ;;(secret) @README.md\n</imcodes-webhook-trigger>';

    // Negative control: without skipInlineRouting, legacy @@discuss triggers no_valid_targets error ack.
    handleWebCommand({
      type: 'session.send',
      session: rec.name,
      sessionName: rec.name,
      text: benignWebhookText,
      commandId: 'auto_wh_inline_control_1',
    }, serverLink as any);
    await flushAsync();
    expect(emitMock).toHaveBeenCalledWith(
      rec.name,
      'command.ack',
      expect.objectContaining({ status: 'error' }),
    );
    expect(sendKeysDelayedEnterMock).not.toHaveBeenCalled();

    // With skipInlineRouting + externalEventSource, message is delivered verbatim without P2P/skill/alias expansion.
    emitMock.mockClear();
    sendKeysDelayedEnterMock.mockClear();
    handleWebCommand({
      type: 'session.send',
      session: rec.name,
      sessionName: rec.name,
      text: benignWebhookText,
      commandId: 'auto_wh_inline_bypass_1',
      skipInlineRouting: true,
      externalEventSource: 'automation_webhook',
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock).toHaveBeenCalledTimes(1);
    }, { timeout: 2000 });

    expect(emitMock).not.toHaveBeenCalledWith(
      rec.name,
      'command.ack',
      expect.objectContaining({ status: 'error' }),
    );
    expect(sendKeysDelayedEnterMock.mock.calls[0]?.[0]).toBe(rec.name);
    expect(sendKeysDelayedEnterMock.mock.calls[0]?.[1]).toBe(benignWebhookText);

    // Raw shell target is rejected before typing into PTY.
    emitMock.mockClear();
    sendKeysDelayedEnterMock.mockClear();
    getSessionMock.mockReturnValue({ ...rec, name: 'deck_wh_shell', agentType: 'shell' });
    handleWebCommand({
      type: 'session.send',
      session: 'deck_wh_shell',
      sessionName: 'deck_wh_shell',
      text: benignWebhookText,
      commandId: 'auto_wh_shell_reject_1',
      skipInlineRouting: true,
      externalEventSource: 'automation_webhook',
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(emitMock).toHaveBeenCalledWith(
        'deck_wh_shell',
        'command.ack',
        expect.objectContaining({ status: 'error', error: 'unsupported_target_session' }),
      );
    }, { timeout: 2000 });
    expect(sendKeysDelayedEnterMock).not.toHaveBeenCalled();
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
