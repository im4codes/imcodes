import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn(),
  listSessions: vi.fn(() => []),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  sessionName: vi.fn((project: string, role: string) => `deck_${project}_${role}`),
  getTransportRuntime: vi.fn(),
  ensureTransportRuntimeAvailable: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatusAsync: vi.fn().mockResolvedValue('idle'),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
}));

vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({
  startP2pRun: vi.fn(),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { on: vi.fn(() => () => {}), emit: vi.fn() },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { __setCronProcessCommandSenderForTests, executeCronJob } from '../../src/daemon/cron-executor.js';
import { ServerLink } from '../../src/daemon/server-link.js';
import { getSession } from '../../src/store/session-store.js';
import { CRON_MSG, type CronDispatchMessage } from '../../shared/cron-types.js';
import logger from '../../src/util/logger.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

function makeMsg(executionId: string): CronDispatchMessage {
  return {
    type: CRON_MSG.DISPATCH,
    jobId: 'job-retry-1',
    executionId,
    jobName: 'offline-result-retry',
    serverId: 'srv-1',
    projectName: 'myapp',
    targetRole: 'brain',
    action: { type: 'command', command: 'echo ok' },
  };
}

describe('cron.command_result offline retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetTransportQueueStoreForTests();
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue({
      name: 'deck_myapp_brain',
      agentType: 'claude-code',
      state: 'running',
      projectName: 'myapp',
      projectDir: '/tmp/myapp',
    });
    __setCronProcessCommandSenderForTests(vi.fn().mockRejectedValue(new Error('process send down')));
  });

  afterEach(() => {
    vi.useRealTimers();
    __setCronProcessCommandSenderForTests(null);
  });

  it('retries via exponential backoff when real ServerLink.trySend returns false on disconnect, and succeeds after reconnect', async () => {
    const link = new ServerLink({ workerUrl: 'wss://test.invalid', serverId: 'srv-1', token: 'tok-1' });
    const trySendSpy = vi.spyOn(link, 'trySend');
    const unrefSpy = vi.spyOn(globalThis, 'setTimeout');

    await executeCronJob(makeMsg('exec-real-link-retry'), link);

    // Attempt 1 happened while disconnected: trySend returned false, NOT falsely logged as sent.
    expect(trySendSpy).toHaveBeenCalledTimes(1);
    expect(trySendSpy).toHaveLastReturnedWith(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-retry-1', executionId: 'exec-real-link-retry', attempt: 1 }),
      'Cron: command result send failed',
    );
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'Cron: command result sent');
    const scheduledTimer = unrefSpy.mock.results.at(-1)?.value as { unref?: () => void } | undefined;
    expect(typeof scheduledTimer?.unref).toBe('function');

    // Simulate reconnect with an OPEN WebSocket before attempt 2 fires (1000 ms)
    const sentPayloads: string[] = [];
    (link as unknown as { ws: { readyState: number; send: (data: string) => void } }).ws = {
      readyState: 1,
      send: (data: string) => sentPayloads.push(data),
    };

    await vi.advanceTimersByTimeAsync(1_000);

    expect(trySendSpy).toHaveBeenCalledTimes(2);
    expect(trySendSpy).toHaveLastReturnedWith(true);
    expect(sentPayloads.some((p) => p.includes('"executionId":"exec-real-link-retry"'))).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-retry-1', executionId: 'exec-real-link-retry', attempt: 2, status: 'error' }),
      'Cron: command result sent',
    );
  });

  it('falls back to isConnected() on mock links without trySend and caps retries at 12 attempts', async () => {
    const send = vi.fn();
    const isConnected = vi.fn(() => false);
    const mockLink = { send, isConnected } as unknown as ServerLink;

    await executeCronJob(makeMsg('exec-cap-12'), mockLink);

    expect(send).not.toHaveBeenCalled();
    expect(isConnected).toHaveBeenCalledTimes(1);

    // Advance enough time for all 11 retries (1+2+3+...+11 = 66 seconds)
    await vi.advanceTimersByTimeAsync(120_000);

    expect(isConnected).toHaveBeenCalledTimes(12);
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(12);
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'Cron: command result sent');
  });
});
