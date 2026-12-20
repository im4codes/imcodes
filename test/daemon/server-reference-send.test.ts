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

  it('injects remote and self server guidance on transport send while keeping displayText untouched', async () => {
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
    expect(sentPreamble).toContain(`targetServer="srv_remote"`);
    expect(sentPreamble).toContain(COLLAB_MCP_TOOLS.SEND);
    expect(sentPreamble).toContain('serverId="srv_local" name="Self Box" scope="self" status="online"');
    expect(sentPreamble).toContain('send_im_message');

    // Timeline display text keeps the exact user-composed text without XML injection.
    const userEvent = timelineEmitMock.mock.calls
      .map((c) => c[1])
      .find((ev: any) => ev?.type === 'user.message' || ev?.payload?.text === text);
    if (userEvent) {
      expect(JSON.stringify(userEvent)).not.toContain('<imcodes-referenced-servers>');
    }
  });

  it('skips server preamble for shell sessions, verbatim sends, and slash control commands', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_shell') {
        return { name, projectName: 'proj', role: 'shell', agentType: 'shell', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      return { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' };
    });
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
    expect(String((runtimeSend.mock.calls[0] as unknown[] | undefined)?.[3] ?? '')).not.toContain('<imcodes-referenced-servers>');

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_shell',
      text: 'echo ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-shell',
      verbatim: true,
    } as any, serverLink as any);
    await flushAsync();
    const sentShellText = sendKeysMock.mock.calls[0]?.[1] ?? sendKeysDelayedEnterMock.mock.calls[0]?.[1] ?? '';
    expect(String(sentShellText)).not.toContain('<imcodes-referenced-servers>');
  });

  it('injects server preamble into process agent sends', async () => {
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_proc'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_proc',
      text: 'coordinate with ::(srv_remote)-(Mini)',
      commandId: 'cmd-srv-proc',
      [SERVER_SEND_FIELD]: {
        srv_remote: { name: 'Mini', online: false },
      },
    } as any, serverLink as any);

    await flushAsync();
    const sent = String(
      sendKeysDelayedEnterMock.mock.calls[0]?.[1]
      ?? sendKeysMock.mock.calls[0]?.[1]
      ?? '',
    );
    expect(sent).toContain('<imcodes-referenced-servers>');
    expect(sent).toContain('serverId="srv_remote" name="Mini" scope="remote" status="offline"');
    expect(sent).toContain('coordinate with ::(srv_remote)-(Mini)');
  });
});
