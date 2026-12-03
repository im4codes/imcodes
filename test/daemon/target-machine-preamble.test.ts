import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  sendKeysMock,
  sendKeysDelayedEnterMock,
  sendRawInputMock,
  getSessionMock,
  listSessionsMock,
  getTransportRuntimeMock,
  timelineEmitMock,
} = vi.hoisted(() => ({
  sendKeysMock: vi.fn(),
  sendKeysDelayedEnterMock: vi.fn(),
  sendRawInputMock: vi.fn(),
  getSessionMock: vi.fn(),
  listSessionsMock: vi.fn(() => []),
  getTransportRuntimeMock: vi.fn(),
  timelineEmitMock: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: listSessionsMock,
  getSession: getSessionMock,
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: getTransportRuntimeMock,
  launchTransportSession: vi.fn().mockResolvedValue(undefined),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: vi.fn(),
  stopTransportRuntimeSession: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  sendKeys: sendKeysMock,
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendRawInput: sendRawInputMock,
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
  preparePrivateInputWriter: vi.fn(),
}));

vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn(), invalidateSize: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: timelineEmitMock, on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), readPreferred: vi.fn(async () => []), readByTypesPreferred: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: vi.fn(), stopSubSession: vi.fn(), rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/opencode-watcher.js', () => ({ startWatching: vi.fn(), stopWatching: vi.fn(), isWatching: vi.fn(() => false), scheduleCatchup: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/preview-relay.js', () => ({ handlePreviewCommand: vi.fn() }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));
vi.mock('../../src/daemon/git-remote-clone.js', () => ({ maybeCloneGitRemoteToDirectory: vi.fn(async ({ targetDir }: { targetDir: string }) => targetDir) }));

import { clearProcessAutomationQueuesForTest, handleWebCommand } from '../../src/daemon/command-handler.js';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('daemon targetMachine preamble injection', () => {
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
    supportsIncognitoSessions: () => true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearProcessAutomationQueuesForTest();
    listSessionsMock.mockReturnValue([]);
    getTransportRuntimeMock.mockReturnValue(undefined);
  });

  it('injects sanitized <imcodes-target-machine> preamble into transport send preamble arg while keeping timeline display clean', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_brain'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'prov-1',
      send: runtimeSend,
      isPending: false,
      getSendStatus: () => 'idle',
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'open notepad on my desktop',
      commandId: 'cmd-tm-1',
      targetMachine: { nodeId: '1234567890', displayName: 'Office <PC>"\nHost' },
    }, serverLink as any);
    await flushAsync();

    expect(runtimeSend).toHaveBeenCalledTimes(1);
    const [displayText, , , agentMessagePreamble] = runtimeSend.mock.calls[0]!;
    expect(displayText).toBe('open notepad on my desktop');
    expect(agentMessagePreamble).toContain('<imcodes-target-machine nodeId="1234567890" name="Office PCHost">');
    expect(agentMessagePreamble).toContain('machine="1234567890"');

    // Timeline user.message keeps clean user text without XML preamble.
    const userMsgCall = timelineEmitMock.mock.calls.find((c) => c[1] === 'user.message');
    expect(userMsgCall?.[2]).toMatchObject({ text: 'open notepad on my desktop' });
  });

  it('does not inject targetMachine preamble when targetMachine is absent or invalid', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_brain'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'prov-1',
      send: runtimeSend,
      isPending: false,
      getSendStatus: () => 'idle',
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'plain agent prompt',
      commandId: 'cmd-tm-default',
    }, serverLink as any);
    await flushAsync();

    expect(runtimeSend).toHaveBeenCalledTimes(1);
    expect(runtimeSend.mock.calls[0]![0]).toBe('plain agent prompt');
    expect(runtimeSend.mock.calls[0]![3]).toBeUndefined();
  });

  it('injects targetMachine preamble for non-shell process agents and omits it verbatim for shell/script sessions', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_cc_brain') {
        return { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      if (name === 'deck_sub_sh1') {
        return { name, projectName: 'proj', role: 'w1', agentType: 'shell', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      if (name === 'deck_sub_sc1') {
        return { name, projectName: 'proj', role: 'w1', agentType: 'script', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      return undefined;
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_cc_brain',
      text: 'check local desktop',
      commandId: 'cmd-tm-proc',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_cc_brain')).toBe(true);
    }, { timeout: 4000 });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_sub_sh1',
      text: 'uname -a',
      commandId: 'cmd-tm-shell',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_sub_sh1')).toBe(true);
    }, { timeout: 4000 });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_sub_sc1',
      text: 'ls -la',
      commandId: 'cmd-tm-script',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_sub_sc1')).toBe(true);
    }, { timeout: 4000 });

    const ccCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_cc_brain');
    const shCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_sub_sh1');
    const scCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_sub_sc1');
    expect(ccCall?.[1]).toContain('<imcodes-target-machine nodeId="1234567890" name="My Laptop">');
    expect(ccCall?.[1]).toContain('check local desktop');
    expect(shCall?.[1]).toBe('uname -a');
    expect(scCall?.[1]).toBe('ls -la');
  });
});
