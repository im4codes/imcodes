import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class FakeWorker {
    readonly messages: unknown[] = [];
    private readonly listeners = new Map<string, ((value: any) => void)[]>();
    postMessage(value: unknown): void { this.messages.push(value); }
    on(name: string, listener: (value: any) => void): this {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      return this;
    }
    emit(name: string, value: Record<string, unknown>): void {
      for (const listener of this.listeners.get(name) ?? []) listener(value);
    }
    terminate(): Promise<void> { return Promise.resolve(); }
  }
  return {
    FakeWorker,
    workers: [] as InstanceType<typeof FakeWorker>[],
    disconnectSecurityCalls: 0,
  };
});

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  parentPort: null,
  Worker: class extends h.FakeWorker {
    constructor() { super(); h.workers.push(this); }
  },
}));

vi.mock('../../src/daemon/core-lane-socket.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/daemon/core-lane-socket.js')>(
    '../../src/daemon/core-lane-socket.js',
  );
  return {
    ...actual,
    coreLaneWorkerEnabled: () => true,
  };
});

vi.mock('../../src/util/daemon-status.js', () => ({
  recordDaemonServerLinkStatus: vi.fn(),
}));

vi.mock('../../src/daemon/upgrade-blocked-outbox.js', () => ({
  getDefaultUpgradeBlockedOutbox: () => ({
    flushOnReconnect: vi.fn(async () => false),
    acknowledge: vi.fn(async () => true),
  }),
}));

import { ServerLink, setServerLinkDisconnectSecurityHandler } from '../../src/daemon/server-link.js';

describe('ServerLink core-lane worker diagnostic vs disconnect isolation', () => {
  let link: ServerLink;

  beforeEach(() => {
    h.workers.length = 0;
    h.disconnectSecurityCalls = 0;
    setServerLinkDisconnectSecurityHandler(() => {
      h.disconnectSecurityCalls += 1;
    });
    link = new ServerLink({
      workerUrl: 'wss://test.workers.dev',
      serverId: 'srv-isolation',
      token: 'tok-isolation',
    });
  });

  afterEach(() => {
    setServerLinkDisconnectSecurityHandler(null);
    link.disconnect();
  });

  it('does not invoke disconnect security cleanup on worker_diagnostic while preserving parallel turn delivery, and cleans up on real socket error', async () => {
    const workerThreads = await import('node:worker_threads');
    expect(workerThreads.parentPort).toBeNull();
    const received: Array<Record<string, unknown>> = [];
    link.onMessage((msg) => received.push(msg as Record<string, unknown>));
    link.connect();

    const worker = h.workers[0]!;
    expect(worker).toBeDefined();
    worker.emit('message', { event: 'open' });
    expect(link.isConnected()).toBe(true);
    // Reset counter after initial connect_replacement cleanup on link.connect().
    h.disconnectSecurityCalls = 0;

    // Command A fails scrub/inbox in worker -> emits worker_diagnostic, NOT WebSocket error.
    worker.emit('message', {
      event: 'worker_diagnostic',
      code: 'inbound_scrub_rejected',
      detail: 'depth_exceeded',
    });
    expect(h.disconnectSecurityCalls).toBe(0);
    expect(link.isConnected()).toBe(true);

    // Parallel Command B delivers with live sharedMachineAuthority and triggers commitInbound.
    worker.emit('message', {
      event: 'message',
      inboundId: 'cmd-b:1',
      data: JSON.stringify({
        type: 'session.send',
        commandId: 'cmd-b',
        sessionName: 'deck_a',
        text: 'hello',
        sharedMachineAuthority: 'trg_parallel_b',
      }),
    });
    expect(received).toContainEqual(expect.objectContaining({
      commandId: 'cmd-b',
      sharedMachineAuthority: 'trg_parallel_b',
    }));
    expect(worker.messages).toContainEqual({ type: 'inbound_commit', inboundId: 'cmd-b:1' });
    expect(h.disconnectSecurityCalls).toBe(0);

    // Real WebSocket error still invokes disconnect security cleanup.
    worker.emit('message', { event: 'error', message: 'ECONNRESET' });
    expect(h.disconnectSecurityCalls).toBe(1);
  });
});
