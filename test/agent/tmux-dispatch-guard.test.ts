import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.fn();

vi.mock('../../src/util/exec-helper.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/util/exec-helper.js')>();
  return {
    ...orig,
    execFileOffMain: (...args: unknown[]) => execFileMock(...args),
    execFileOffMainIdempotent: (...args: unknown[]) => execFileMock(...args),
  };
});

process.env.IMCODES_MUX = 'tmux';
const { sendKeysDelayedEnter } = await import('../../src/agent/tmux.js');
import {
  clearProcessAutomationQueue,
  clearProcessAutomationQueuesForTest,
  drainProcessAutomationQueue,
  enqueueProcessAutomationMessage,
} from '../../src/daemon/process-automation-queue.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { buildCronCommandId } from '../../shared/cron-types.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_proj_tmux_retry',
    projectName: 'proj',
    role: 'brain',
    agentType: 'claude-code',
    projectDir: '/tmp/proj',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    sessionInstanceId: 'inst-1',
    runtimeEpoch: 'epoch-1',
    ...overrides,
  };
}

describe('tmux sendKeys retry window cancel/instance validation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-tmux-retry-'));
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    clearProcessAutomationQueuesForTest();
    execFileMock.mockReset();
  });

  afterEach(() => {
    clearProcessAutomationQueuesForTest();
    resetTransportQueueStoreForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('re-runs onBeforeDispatch on retry after no-server failure and blocks writing stale text to a replaced same-name session', async () => {
    let liveSession = makeSession();
    const sentCommands: string[][] = [];
    let sendKeysAttempts = 0;

    execFileMock.mockImplementation(async (bin: string, args: string[]) => {
      if (bin === 'tmux' && args[0] === 'list-sessions') {
        return { stdout: '', stderr: '' };
      }
      if (bin === 'tmux' && args[0] === 'send-keys') {
        sentCommands.push(args);
        sendKeysAttempts += 1;
        if (sendKeysAttempts === 1) {
          // Simulate queue clear + session replacement between attempt 1 failure and attempt 2 retry.
          clearProcessAutomationQueue(liveSession.name, 'stopped');
          liveSession = makeSession({ sessionInstanceId: 'inst-2', runtimeEpoch: 'epoch-2' });
          throw Object.assign(new Error('no server running on /tmp/tmux'), { stderr: 'no server running on /tmp/tmux' });
        }
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const host = {
      getSession: () => liveSession,
      sendMessage: async (name: string, text: string, opts?: Record<string, unknown>) => {
        await sendKeysDelayedEnter(name, text, {
          verbatim: true,
          onBeforeDispatch: opts?.onBeforeDispatch as (() => void) | undefined,
          onBeforeFirstByte: opts?.onBeforeFirstByte as (() => void) | undefined,
        });
        return true;
      },
    };

    const cmdId = buildCronCommandId('job-tmux-retry', 'exec-1');
    enqueueProcessAutomationMessage(liveSession.name, 'OLD STALE TEXT', { commandId: cmdId, cronOrder: 100 }, host);
    await drainProcessAutomationQueue(liveSession.name, host);

    // Attempt 1 failed with no server running; attempt 2 MUST be blocked by onBeforeDispatch BEFORE spawning tmux send-keys again!
    expect(sentCommands).toHaveLength(1);
    expect(sendKeysAttempts).toBe(1);
  });

  it('does not blindly retry a guarded write on ambiguous server exited unexpectedly error', async () => {
    const liveSession = makeSession();
    let sendKeysAttempts = 0;

    execFileMock.mockImplementation(async (bin: string, args: string[]) => {
      if (bin === 'tmux' && args[0] === 'list-sessions') {
        return { stdout: '', stderr: '' };
      }
      if (bin === 'tmux' && args[0] === 'send-keys') {
        sendKeysAttempts += 1;
        throw Object.assign(new Error('server exited unexpectedly'), { stderr: 'server exited unexpectedly' });
      }
      return { stdout: '', stderr: '' };
    });

    await expect(sendKeysDelayedEnter(liveSession.name, 'ONCE ONLY', {
      verbatim: true,
      onBeforeDispatch: () => {},
    })).rejects.toThrow('server exited unexpectedly');
    expect(sendKeysAttempts).toBe(1);
  });
});
