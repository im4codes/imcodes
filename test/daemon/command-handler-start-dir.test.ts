import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_AVAILABILITY_MSG } from '../../shared/agent-availability.js';

const {
  startProjectMock,
  launchTransportSessionMock,
  detectInstalledAgentsMock,
  ensureProviderConnectedMock,
} = vi.hoisted(() => ({
  startProjectMock: vi.fn(),
  launchTransportSessionMock: vi.fn(),
  detectInstalledAgentsMock: vi.fn(async () => ({ 'agy-sdk': { installed: true }, codex: { installed: false } })),
  ensureProviderConnectedMock: vi.fn(async () => {
    throw Object.assign(new Error('TRAE auth failed'), { code: 'AUTH_FAILED' });
  }),
}));

vi.mock('../../src/agent/provider-registry.js', () => ({
  ensureProviderConnected: ensureProviderConnectedMock,
  getProvider: vi.fn(() => undefined),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => []),
  getSession: vi.fn(),
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: startProjectMock,
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: vi.fn(() => undefined),
  launchTransportSession: launchTransportSessionMock,
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: vi.fn(),
  stopTransportRuntimeSession: vi.fn(),
}));

vi.mock('../../src/agent/agent-availability.js', () => ({
  detectInstalledAgents: detectInstalledAgentsMock,
  detectInstalledAgentsWithMetadata: vi.fn(async (opts?: { forceRefresh?: boolean }) => ({
    agents: await detectInstalledAgentsMock(opts),
    epoch: 1,
    checkedAt: Date.now(),
  })),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: vi.fn(),
  sendRawInput: vi.fn(),
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
}));

vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: vi.fn(), stopSubSession: vi.fn(), rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));
vi.mock('../../src/daemon/git-remote-clone.js', () => ({
  maybeCloneGitRemoteToDirectory: vi.fn(async ({ targetDir }: { targetDir: string }) => targetDir),
}));

import { handleWebCommand } from '../../src/daemon/command-handler.js';

describe('command-handler session.start directory creation & session.detect_agents', () => {
  let tempRoot: string;

  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tempRoot = await mkdtemp(join(tmpdir(), 'imcodes-start-dir-'));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('creates missing nested working directory on session.start without gitRemoteUrl', async () => {
    const targetDir = join(tempRoot, '.imcodes', 'projects', 'my_app');

    handleWebCommand({
      type: 'session.start',
      project: 'my-app',
      dir: targetDir,
      agentType: 'claude-code',
    }, serverLink as any);

    await vi.waitFor(async () => {
      const dirInfo = await stat(targetDir);
      expect(dirInfo.isDirectory()).toBe(true);
      expect(startProjectMock).toHaveBeenCalledWith(expect.objectContaining({
        name: 'my_app',
        dir: targetDir,
      }));
    }, { timeout: 3_000, interval: 10 });
  });

  it('does not pre-create targetDir when gitRemoteUrl is present', async () => {
    const targetDir = join(tempRoot, 'cloned-app');

    handleWebCommand({
      type: 'session.start',
      project: 'cloned-app',
      dir: targetDir,
      agentType: 'claude-code',
      gitRemoteUrl: 'https://github.com/acme/cloned-app.git',
    }, serverLink as any);

    await vi.waitFor(() => {
      expect(startProjectMock).toHaveBeenCalledWith(expect.objectContaining({
        dir: targetDir,
      }));
    }, { timeout: 3_000, interval: 10 });

    await expect(stat(targetDir)).rejects.toThrow();
  });

  it('emits session.error cleanly when requested working directory points to a regular file', async () => {
    const filePath = join(tempRoot, 'regular-file');
    await writeFile(filePath, 'not a dir', 'utf8');

    handleWebCommand({
      type: 'session.start',
      project: 'file-proj',
      dir: filePath,
      agentType: 'claude-code',
    }, serverLink as any);

    await vi.waitFor(() => {
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'session.error',
        project: 'file_proj',
      }));
    }, { timeout: 3_000, interval: 10 });

    expect(startProjectMock).not.toHaveBeenCalled();
    expect(launchTransportSessionMock).not.toHaveBeenCalled();
  });

  it('handles session.detect_agents and emits session.agents_availability', async () => {
    handleWebCommand({
      type: AGENT_AVAILABILITY_MSG.DETECT,
      forceRefresh: true,
    }, serverLink as any);

    await vi.waitFor(() => {
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        agents: { 'agy-sdk': { installed: true, loggedIn: false }, codex: { installed: false } },
        checkedAt: expect.any(Number),
      }));
    }, { timeout: 3_000, interval: 10 });

    expect(detectInstalledAgentsMock).toHaveBeenCalledWith({ forceRefresh: true });
  });

  it('triggers providerAuthManager.maybeStartAutoAuth on interactive AUTH_FAILED start failures only', async () => {
    const { providerAuthManager } = await import('../../src/daemon/provider-auth-manager.js');
    const autoSpy = vi.spyOn(providerAuthManager, 'maybeStartAutoAuth').mockReturnValue(null);

    try {
      // 1. session.start with AUTH_FAILED -> triggers auto-auth
      launchTransportSessionMock.mockRejectedValueOnce(
        Object.assign(new Error('TRAE CLI auth required'), { code: 'AUTH_FAILED' }),
      );
      handleWebCommand({
        type: 'session.start',
        project: 'auth-start-proj',
        dir: tempRoot,
        agentType: 'trae-cli',
      }, serverLink as any);

      await vi.waitFor(() => {
        expect(autoSpy).toHaveBeenCalledWith('trae-cli', { code: 'AUTH_FAILED' }, 'deck_auth_start_proj_brain');
      }, { timeout: 3_000, interval: 10 });

      // 2. Ordinary non-AUTH_FAILED errors (rate limit, TLS, protocol) -> preserve original error and do NOT trigger auto-auth
      autoSpy.mockClear();
      for (const [errMsg, errorCode] of [
        ['Rate limited', 'RATE_LIMITED'],
        ['x509: certificate signed by unknown authority', undefined],
        ['Authenticated successfully\nUnsupported protocol version', undefined],
      ] as const) {
        serverLink.send.mockClear();
        launchTransportSessionMock.mockRejectedValueOnce(
          errorCode ? Object.assign(new Error(errMsg), { code: errorCode }) : new Error(errMsg),
        );
        handleWebCommand({
          type: 'session.start',
          project: 'rate-proj',
          dir: tempRoot,
          agentType: 'trae-cli',
        }, serverLink as any);

        await vi.waitFor(() => {
          expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'session.error',
            project: 'rate_proj',
            message: expect.stringContaining(errMsg),
          }));
        }, { timeout: 3_000, interval: 10 });
        expect(autoSpy).not.toHaveBeenCalled();
      }

      // 3. subsession.start with AUTH_FAILED -> triggers auto-auth
      autoSpy.mockClear();
      launchTransportSessionMock.mockRejectedValueOnce(
        Object.assign(new Error('CodeBuddy auth required'), { code: 'AUTH_FAILED' }),
      );
      handleWebCommand({
        type: 'subsession.start',
        id: 'subauth1',
        sessionType: 'codebuddy-cn',
        cwd: tempRoot,
      }, serverLink as any);

      await vi.waitFor(() => {
        expect(autoSpy).toHaveBeenCalledWith('codebuddy-cn', { code: 'AUTH_FAILED' }, 'deck_sub_subauth1');
      }, { timeout: 3_000, interval: 10 });

      // 4. Background transport.list_models probe hitting AUTH_FAILED must NOT trigger auto-auth
      autoSpy.mockClear();
      ensureProviderConnectedMock.mockClear();
      handleWebCommand({
        type: 'transport.list_models',
        agentType: 'trae-cli',
        force: true,
        requestId: 'req-bg-probe',
      }, serverLink as any);

      await vi.waitFor(() => {
        expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'transport.models_response',
          requestId: 'req-bg-probe',
        }));
      }, { timeout: 3_000, interval: 10 });
      expect(ensureProviderConnectedMock).toHaveBeenCalled();
      expect(autoSpy).not.toHaveBeenCalled();
    } finally {
      autoSpy.mockRestore();
    }
  });
});
