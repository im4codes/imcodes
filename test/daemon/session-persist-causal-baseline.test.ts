import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';

const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-persist-causal-'));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.IMCODES_HOME = join(isolatedHome, '.imcodes');

const mockState = vi.hoisted(() => ({
  reconnectResyncHandler: null as (() => void) | null,
}));

vi.mock('../../src/bind/bind-flow.js', () => ({
  loadCredentials: vi.fn(async () => ({
    workerUrl: 'https://worker.example.com',
    serverId: 'srv-causal',
    token: 'tok-causal',
  })),
}));

vi.mock('../../src/daemon/instance-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/instance-lock.js')>();
  return {
    ...actual,
    acquireInstanceLock: vi.fn(async () => ({
      socketPath: join(isolatedHome, 'lock.sock'),
      metadataPath: join(isolatedHome, 'lock.json'),
      identity: { pid: process.pid, startedAt: Date.now(), token: 'causal-lock' },
      metadata: { residualResources: [] },
      close: vi.fn(async () => {}),
    })),
    releaseInstanceLock: vi.fn(async () => {}),
    updateInstanceLockDiagnostics: vi.fn(),
  };
});

vi.mock('../../src/util/exec-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/exec-helper.js')>();
  return {
    ...actual,
    startExecHelper: vi.fn(),
    shutdownExecHelper: vi.fn(),
    execFileOffMain: vi.fn(),
    execFileOffMainIdempotent: vi.fn(),
  };
});

vi.mock('../../src/daemon/hook-server.js', () => ({
  startHookServer: vi.fn(async () => ({ close: vi.fn() })),
  closeHookServer: vi.fn(async () => {}),
  drainQueue: vi.fn(),
}));

vi.mock('../../src/daemon/server-link.js', () => {
  class FakeServerLink {
    daemonVersion = '0.0.0-test';
    onOpen = vi.fn();
    onMessage = vi.fn();
    onBinaryMessage = vi.fn();
    connect = vi.fn();
    disconnect = vi.fn();
    send = vi.fn();
    sendTimelineEvent = vi.fn();
    refreshDaemonCapabilities = vi.fn();
    cancelQueuedDataPlaneRequest = vi.fn();
  }
  return {
    ServerLink: FakeServerLink,
    setServerLinkDisconnectSecurityHandler: vi.fn(),
    setServerLinkReconnectResyncHandler: vi.fn((fn: () => void) => {
      mockState.reconnectResyncHandler = fn;
    }),
  };
});

vi.mock('../../src/agent/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/session-manager.js')>();
  return {
    ...actual,
    restoreFromStore: vi.fn(async () => {}),
    initOnStartup: vi.fn(async () => {}),
    rebuildProviderRoutes: vi.fn(),
  };
});

describe('causal startup session persist recovery against common lifecycle entrypoint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(isolatedHome, { recursive: true, force: true });
  });

  it('retries failed PUT registered by startup() across transient 502/ECONNRESET and flushes queued retries on reconnect', async () => {
    const putAttempts: Array<{ url: string; body: string }> = [];
    let failRemaining = 2;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/worker-sessions-snapshot') || url.includes('/sessions?')) {
        return new Response(JSON.stringify({
          version: 1,
          complete: true,
          serverId: 'srv-causal',
          generatedAt: Date.now(),
          snapshotId: 'srv-causal:1',
          counts: { sessions: 0, subSessions: 0 },
          sessions: [],
          subSessions: [],
        }), { status: 200 });
      }
      if (url.includes('/shared-context/runtime-config')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (url.includes('/sessions/deck_causal_brain') && init?.method === 'PUT') {
        putAttempts.push({ url, body: String(init.body ?? '') });
        if (failRemaining > 0) {
          failRemaining -= 1;
          if (failRemaining === 1) {
            return new Response('bad gateway', { status: 502 });
          }
          throw new Error('read ECONNRESET');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { startup } = await import('../../src/daemon/lifecycle.js');
    const { persistSessionRecord } = await import('../../src/agent/session-manager.js');

    await startup();
    expect(mockState.reconnectResyncHandler).toBeTypeOf('function');

    vi.useFakeTimers();
    const record: SessionRecord = {
      name: 'deck_causal_brain',
      projectName: 'causal-app',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/home/dev/causal-app',
      state: 'running',
      restarts: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    };

    // Attempt 1 hits 502; backoff schedules retry.
    persistSessionRecord(record, record.name);
    await vi.advanceTimersByTimeAsync(0);
    expect(putAttempts).toHaveLength(1);

    // Attempt 2 hits ECONNRESET after initial backoff (2s); reconnect resync flushes attempt 3 -> 200!
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putAttempts).toHaveLength(2);

    mockState.reconnectResyncHandler?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(putAttempts).toHaveLength(3);
  }, 30_000);
});
