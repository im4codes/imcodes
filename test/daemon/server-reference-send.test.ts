import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COLLAB_MCP_TOOLS } from '../../shared/cross-server-collab.js';
import { SERVER_SEND_FIELD } from '../../shared/server-reference.js';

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

function getProcessSentText(): string {
  const delayed = sendKeysDelayedEnterMock.mock.calls;
  const direct = sendKeysMock.mock.calls;
  expect(delayed.length + direct.length).toBeGreaterThan(0);
  const entry = delayed[0] ?? direct[0];
  return String(entry![1]);
}

describe('daemon referencedServers preamble injection', () => {
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
    getServerId: () => 'srv_local',
    supportsIncognitoSessions: () => true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearProcessAutomationQueuesForTest();
    listSessionsMock.mockReturnValue([]);
    getTransportRuntimeMock.mockReturnValue(undefined);
  });

  it('injects remote (targetServer vs server params) and self guidance on transport send while emitting clean user.message', async () => {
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

    const text = 'ask ::(srv_remote)-(Mini) and check ::(srv_local)-(Self)';
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text,
      commandId: 'cmd-srv-1',
      [SERVER_SEND_FIELD]: {
        srv_remote: { name: 'Mini', online: true, remark: 'macOS host' },
        srv_local: { name: 'Self Box', online: true },
      },
    } as any, serverLink as any);

    await flushAsync();
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    const [sentText, , , rawPreamble] = runtimeSend.mock.calls[0] as unknown[];
    const sentPreamble = String(rawPreamble ?? '');
    expect(sentText).toBe(text);
    expect(sentPreamble).toContain('<imcodes-referenced-servers>');
    expect(sentPreamble).toContain('serverId="srv_remote" name="Mini" scope="remote" status="online" remark="macOS host"');
    expect(sentPreamble).toContain(`${COLLAB_MCP_TOOLS.SEND}/${COLLAB_MCP_TOOLS.SESSION_HISTORY} with targetServer="srv_remote"`);
    expect(sentPreamble).toContain(`${COLLAB_MCP_TOOLS.LIST_TARGETS}/${COLLAB_MCP_TOOLS.LIST_TASKS}/${COLLAB_MCP_TOOLS.GET_TASK} with server="srv_remote"`);
    expect(sentPreamble).toContain('serverId="srv_local" name="Self Box" scope="self" status="online"');
    expect(sentPreamble).toContain('send_im_message');

    // Timeline user.message must exist and carry exact unmodified display text.
    const userEvent = timelineEmitMock.mock.calls.find(
      (c) => c[0] === 'deck_proj_brain' && c[1] === 'user.message',
    );
    expect(userEvent).toBeDefined();
    expect(userEvent![2]).toMatchObject({ text });
    expect(JSON.stringify(userEvent![2])).not.toContain('<imcodes-referenced-servers>');
  });

  it('leaves plain daemon transport sends unchanged with no server preamble', async () => {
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
      text: 'ordinary message without markers',
      commandId: 'cmd-srv-plain',
    } as any, serverLink as any);

    await flushAsync();
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    const [sentText, , , rawPreamble] = runtimeSend.mock.calls[0] as unknown[];
    expect(sentText).toBe('ordinary message without markers');
    expect(String(rawPreamble ?? '')).not.toContain('<imcodes-referenced-servers>');
  });

  it('suppresses server preamble for slash control commands on transport', async () => {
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
      text: '/status ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-ctrl',
    } as any, serverLink as any);
    await flushAsync();
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    const [, , , rawPreamble] = runtimeSend.mock.calls[0] as unknown[];
    expect(String(rawPreamble ?? '')).not.toContain('<imcodes-referenced-servers>');
  });

  it('suppresses server preamble for shell sessions independently of verbatim', async () => {
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_shell'
        ? { name, projectName: 'proj', role: 'shell', agentType: 'shell', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_shell',
      text: 'echo ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-shell',
    } as any, serverLink as any);
    await flushAsync();
    const sent = getProcessSentText();
    expect(sent).toContain('echo ::(srv_remote)-(Mini)');
    expect(sent).not.toContain('<imcodes-referenced-servers>');
  });

  it('suppresses server preamble for script sessions independently of verbatim', async () => {
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_script'
        ? { name, projectName: 'proj', role: 'script', agentType: 'script', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_script',
      text: 'run ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-script',
    } as any, serverLink as any);
    await flushAsync();
    const sent = getProcessSentText();
    expect(sent).toContain('run ::(srv_remote)-(Mini)');
    expect(sent).not.toContain('<imcodes-referenced-servers>');
  });

  it('suppresses server preamble when verbatim is true on a non-shell agent', async () => {
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_proc'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_proc',
      text: 'raw ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-verbatim',
      verbatim: true,
    } as any, serverLink as any);
    await flushAsync();
    const sent = getProcessSentText();
    expect(sent).toContain('raw ::(srv_remote)-(Mini)');
    expect(sent).not.toContain('<imcodes-referenced-servers>');
  });

  it('injects server preamble into process agent sends and emits clean user.message', async () => {
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_proc'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );

    const text = 'coordinate with ::(srv_remote)-(Mini)';
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_proc',
      text,
      commandId: 'cmd-srv-proc',
      [SERVER_SEND_FIELD]: {
        srv_remote: { name: 'Mini', online: false },
      },
    } as any, serverLink as any);

    await flushAsync();
    const sent = getProcessSentText();
    expect(sent).toContain('<imcodes-referenced-servers>');
    expect(sent).toContain('serverId="srv_remote" name="Mini" scope="remote" status="offline"');
    expect(sent).toContain(`${COLLAB_MCP_TOOLS.SEND}/${COLLAB_MCP_TOOLS.SESSION_HISTORY} with targetServer="srv_remote"`);
    expect(sent).toContain(`${COLLAB_MCP_TOOLS.LIST_TARGETS}/${COLLAB_MCP_TOOLS.LIST_TASKS}/${COLLAB_MCP_TOOLS.GET_TASK} with server="srv_remote"`);
    expect(sent).toContain(text);

    const userEvent = timelineEmitMock.mock.calls.find(
      (c) => c[0] === 'deck_proj_proc' && c[1] === 'user.message',
    );
    expect(userEvent).toBeDefined();
    expect(userEvent![2]).toMatchObject({ text });
    expect(JSON.stringify(userEvent![2])).not.toContain('<imcodes-referenced-servers>');
  });
});
