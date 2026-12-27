import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  startProjectMock,
  launchTransportSessionMock,
  maybeCloneGitRemoteToDirectoryMock,
} = vi.hoisted(() => ({
  startProjectMock: vi.fn(),
  launchTransportSessionMock: vi.fn(),
  maybeCloneGitRemoteToDirectoryMock: vi.fn(),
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
  maybeCloneGitRemoteToDirectory: maybeCloneGitRemoteToDirectoryMock,
}));

import { createMainSessionFromMcp, handleWebCommand } from '../../src/daemon/command-handler.js';
import { SESSION_CREATE_ERROR } from '../../shared/session-mcp-control.js';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('command-handler test-session guard', () => {
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    maybeCloneGitRemoteToDirectoryMock.mockImplementation(async ({ targetDir }: { targetDir: string }) => targetDir);
  });

  it('rejects known test main-session starts before launching a runtime', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'bootmainabc123',
      dir: '/tmp/bootmain-e2e',
      agentType: 'copilot-sdk',
    }, serverLink as any);
    await flushAsync();

    expect(startProjectMock).not.toHaveBeenCalled();
    expect(launchTransportSessionMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'bootmainabc123',
    }));
  });

  it('clones an optional git remote before starting a main session', async () => {
    maybeCloneGitRemoteToDirectoryMock.mockResolvedValueOnce('/work/remote-app');

    handleWebCommand({
      type: 'session.start',
      project: 'remote-app',
      dir: '/work/remote-app',
      agentType: 'claude-code',
      gitRemoteUrl: 'https://github.com/acme/remote-app.git',
    }, serverLink as any);
    await flushAsync();

    expect(maybeCloneGitRemoteToDirectoryMock).toHaveBeenCalledWith({
      gitRemoteUrl: 'https://github.com/acme/remote-app.git',
      targetDir: '/work/remote-app',
    });
    expect(startProjectMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'remote_app',
      label: 'remote-app',
      dir: '/work/remote-app',
    }));
  });

  it('still blocks temp e2e project dirs in production when all test-env markers are unset', async () => {
    const keys = ['VITEST', 'NODE_ENV', 'IMCODES_TEST_MODE', 'IMCODES_TEST_HOME'] as const;
    const saved = new Map<string, string | undefined>(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    try {
      handleWebCommand({
        type: 'session.start',
        project: 'my-prod-app',
        dir: '/tmp/imcodes-e2e-prod-leak',
        agentType: 'claude-code',
      }, serverLink as any);
      await flushAsync();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(startProjectMock).not.toHaveBeenCalled();
    expect(launchTransportSessionMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'my_prod_app',
    }));
  });

  it('allows normal project names with temp e2e dirs inside Vitest while still blocking test project names', async () => {
    const tempE2eDir = mkdtempSync(join(tmpdir(), 'imcodes-e2e-vitest-ok-'));
    try {
      handleWebCommand({
        type: 'session.start',
        project: 'normal-vitest-app',
        dir: tempE2eDir,
        agentType: 'claude-code',
      }, serverLink as any);
      await vi.waitFor(() => {
        expect(startProjectMock).toHaveBeenCalledWith(expect.objectContaining({
          name: 'normal_vitest_app',
          dir: tempE2eDir,
        }));
      });

      startProjectMock.mockClear();
      serverLink.send.mockClear();
      handleWebCommand({
        type: 'session.start',
        project: 'bootmainabc123',
        dir: tempE2eDir,
        agentType: 'claude-code',
      }, serverLink as any);
      await flushAsync();
      expect(startProjectMock).not.toHaveBeenCalled();
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'session.error',
        project: 'bootmainabc123',
      }));
    } finally {
      rmSync(tempE2eDir, { recursive: true, force: true });
    }
  });

  it('enforces the projectDir test-session guard on createMainSessionFromMcp even inside Vitest', async () => {
    const result = await createMainSessionFromMcp({
      bypassCallerAuth: true,
      project: 'my-mcp-app',
      dir: '/tmp/imcodes-e2e-guard',
    }, null);

    expect(result).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED });
    expect(startProjectMock).not.toHaveBeenCalled();
    expect(launchTransportSessionMock).not.toHaveBeenCalled();
  });
});
