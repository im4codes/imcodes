import { appendFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  sendKeyMock,
  sendKeysDelayedEnterMock,
  capturePaneMock,
  getSessionMock,
  detectStatusMock,
  detectStatusAsyncMock,
  processSessionSendMock,
  transportRuntimes,
} = vi.hoisted(() => ({
  sendKeyMock: vi.fn().mockResolvedValue(undefined),
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
  capturePaneMock: vi.fn().mockResolvedValue(['$']),
  getSessionMock: vi.fn(),
  detectStatusMock: vi.fn().mockReturnValue('idle'),
  detectStatusAsyncMock: vi.fn().mockResolvedValue('idle'),
  processSessionSendMock: vi.fn(),
  transportRuntimes: new Map<string, {
    send: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    getDiagnosticSnapshot: ReturnType<typeof vi.fn>;
    pendingCount: number;
    pendingVersion: number;
    pendingMessages: string[];
    pendingEntries: unknown[];
    drainPendingIfIdle: ReturnType<typeof vi.fn>;
    cancelStaleActiveTurnWithPending: ReturnType<typeof vi.fn>;
  }>(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKey: sendKeyMock,
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendKeys: sendKeysDelayedEnterMock,
  capturePane: capturePaneMock,
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatus: detectStatusMock,
  detectStatusAsync: detectStatusAsyncMock,
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: vi.fn((session: string) => transportRuntimes.get(session)),
  launchTransportSession: vi.fn().mockResolvedValue(undefined),
  stopTransportRuntimeSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: processSessionSendMock,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  startP2pRun,
  cancelP2pRun,
  listP2pRuns,
  notifySessionIdle,
  __resetRecentTerminalP2pRunsForTests,
  _setMinProcessingMs,
  _setIdlePollMs,
  _setFileSettleCycles,
  _setQueueStuckStopAfterMs,
  _setQueuedPromptStopAfterMs,
  _setRoundHopCleanupDelayMs,
} from '../../src/daemon/p2p-orchestrator.js';

function makeRuntime(overrides: { cancel?: ReturnType<typeof vi.fn> } = {}) {
  let busy = false;
  return {
    providerSessionId: 'prov-p2p-1',
    send: vi.fn(() => {
      busy = true;
      return 'sent';
    }),
    cancel: overrides.cancel ?? vi.fn().mockResolvedValue(undefined),
    getDiagnosticSnapshot: vi.fn(() => ({
      status: busy ? 'thinking' : 'idle',
      sending: busy,
      pendingCount: 0,
      pendingVersion: 1,
      activeDispatchCount: busy ? 1 : 0,
      stalePendingRecoveryActive: false,
      providerSessionBound: true,
      lastActivityAt: Date.now(),
      lastActivityAgeMs: 0,
    })),
    pendingCount: 0,
    pendingVersion: 1,
    pendingMessages: [],
    pendingEntries: [],
    drainPendingIfIdle: vi.fn().mockReturnValue(false),
    cancelStaleActiveTurnWithPending: vi.fn().mockReturnValue(false),
  };
}

describe('cancelP2pRun transport cancellation', () => {
  const serverLinkMock = { send: vi.fn() } as never;
  let tempProjectDir = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    transportRuntimes.clear();
    __resetRecentTerminalP2pRunsForTests();
    _setMinProcessingMs(0);
    _setIdlePollMs(20);
    _setFileSettleCycles(1);
    _setQueueStuckStopAfterMs(10_000);
    _setQueuedPromptStopAfterMs(10_000);
    _setRoundHopCleanupDelayMs(0);
    processSessionSendMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = prompt.match(/\/\S+?\.md/)?.[0];
      if (filePath) await appendFile(filePath, `\n## Hop\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 15);
    });
    tempProjectDir = join(tmpdir(), `p2p-cancel-tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mkdir(tempProjectDir, { recursive: true });
  });

  afterEach(async () => {
    await Promise.allSettled(listP2pRuns().map((r) => cancelP2pRun(r.id, serverLinkMock)));
    transportRuntimes.clear();
    if (tempProjectDir) await rm(tempProjectDir, { recursive: true, force: true }).catch(() => {});
  });

  it('calls runtime.cancel() for active transport-backed P2P targets', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const runtime = makeRuntime({ cancel: cancelSpy });
    transportRuntimes.set('deck_p2p_codex', runtime);
    getSessionMock.mockImplementation((name: string) => ({
      name,
      runtimeType: name === 'deck_p2p_codex' ? 'transport' : 'process',
      agentType: name === 'deck_p2p_codex' ? 'codex-sdk' : 'claude-code',
      projectDir: tempProjectDir,
      state: 'idle',
    }));

    const run = await startP2pRun(
      'deck_p2p_brain',
      [{ session: 'deck_p2p_codex', mode: 'audit' }],
      'cancel transport hop',
      [],
      serverLinkMock,
    );
    await vi.waitFor(() => {
      expect(runtime.send).toHaveBeenCalled();
    }, { timeout: 3_000 });

    const ok = await cancelP2pRun(run.id, serverLinkMock, { source: 'test', reason: 'user_cancel' });
    expect(ok).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(sendKeyMock).not.toHaveBeenCalledWith('deck_p2p_codex', 'C-c');
    expect(run.status).toBe('cancelled');
  });

  it('cancels mixed transport and process active targets independently even if one cancel rejects', async () => {
    const cancelSpy1 = vi.fn().mockRejectedValueOnce(new Error('provider cancel error'));
    const cancelSpy2 = vi.fn().mockResolvedValue(undefined);
    transportRuntimes.set('deck_mix_t1', makeRuntime({ cancel: cancelSpy1 }));
    transportRuntimes.set('deck_mix_t2', makeRuntime({ cancel: cancelSpy2 }));
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_mix_proc') {
        return { name, runtimeType: 'process', agentType: 'claude-code', projectDir: tempProjectDir, state: 'running' };
      }
      return { name, runtimeType: 'transport', agentType: 'codex-sdk', projectDir: tempProjectDir, state: 'running' };
    });

    const run = await startP2pRun(
      'deck_mix_brain',
      [{ session: 'deck_mix_t1', mode: 'audit' }],
      'mixed targets',
      [],
      serverLinkMock,
    );
    run.activeTargetSessions = ['deck_mix_t1', 'deck_mix_proc', 'deck_mix_t2'];
    run.currentTargetSession = 'deck_mix_t1';

    const ok = await cancelP2pRun(run.id, serverLinkMock, { source: 'test', reason: 'user_cancel' });
    expect(ok).toBe(true);
    expect(cancelSpy1).toHaveBeenCalledTimes(1);
    expect(sendKeyMock).toHaveBeenCalledWith('deck_mix_proc', 'C-c');
    expect(cancelSpy2).toHaveBeenCalledTimes(1);
    expect(run.status).toBe('cancelled');
  });
});
