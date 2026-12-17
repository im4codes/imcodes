import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { FakeWorker, workers } = vi.hoisted(() => {
  class FakeWorker {
    readonly messages: unknown[] = [];
    private readonly listeners = new Map<string, ((value: any) => void)[]>();
    postMessage(value: unknown): void { this.messages.push(value); }
    on(name: string, listener: (value: any) => void): this {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      return this;
    }
    emit(name: string, value: { event: string; bytes?: number; inboundId?: string }): void {
      for (const listener of this.listeners.get(name) ?? []) listener(value);
    }
    terminate(): Promise<void> { return Promise.resolve(); }
  }
  return { FakeWorker, workers: [] as InstanceType<typeof FakeWorker>[] };
});

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  parentPort: null,
  Worker: class extends FakeWorker {
    constructor() { super(); workers.push(this); }
  },
}));

import { CoreLaneSocket, coreLaneWorkerEnabled } from '../../src/daemon/core-lane-socket.js';

describe('CoreLaneSocket', () => {
  const oldSwitch = process.env.IMCODES_CORE_LINK_WORKER;
  beforeEach(() => { workers.length = 0; delete process.env.IMCODES_CORE_LINK_WORKER; });
  afterEach(() => {
    if (oldSwitch === undefined) delete process.env.IMCODES_CORE_LINK_WORKER;
    else process.env.IMCODES_CORE_LINK_WORKER = oldSwitch;
  });

  it('keeps bounded control messages in order while the worker reconnects', () => {
    const socket = new CoreLaneSocket('ws://test');
    socket.send('first');
    socket.send('second');
    expect(workers[0].messages).toEqual([]);
    workers[0].emit('message', { event: 'open' });
    expect(workers[0].messages).toEqual([
      { type: 'send', payload: 'first' },
      { type: 'send', payload: 'second' },
    ]);
  });

  it('rejects an unbounded producer and accounts for worker drain acknowledgements', () => {
    const socket = new CoreLaneSocket('ws://test');
    expect(() => socket.send('x'.repeat(8 * 1024 * 1024 + 1))).toThrow(/queue is full/);
    workers[0].emit('message', { event: 'open' });
    socket.send('small');
    expect(socket.bufferedAmount).toBeGreaterThan(0);
    workers[0].emit('message', { event: 'drained', bytes: 5 });
    expect(socket.bufferedAmount).toBe(0);
  });

  it('forwards main-thread lag to the worker and has a field kill switch', () => {
    const socket = new CoreLaneSocket('ws://test');
    socket.updateMainLag(37.9);
    expect(workers[0].messages).toContainEqual({ type: 'lag', lagMs: 37 });
    process.env.IMCODES_CORE_LINK_WORKER = '0';
    expect(coreLaneWorkerEnabled()).toBe(false);
  });

  it('reserves capacity for priority control traffic and respawns a crashed worker', () => {
    vi.useFakeTimers();
    const socket = new CoreLaneSocket('ws://test', { maxQueueBytes: 64 * 1024, priorityReserveBytes: 1024 });
    socket.send('n'.repeat(63 * 1024));
    expect(() => socket.send('n'.repeat(2 * 1024))).toThrow(/normal queue is full/);
    expect(() => socket.send('p'.repeat(1024), 'priority')).not.toThrow();
    const close = vi.fn();
    socket.addEventListener('close', close);
    workers[0].emit('error', { message: 'worker crashed' });
    expect(close).toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(workers).toHaveLength(2);
    socket.terminate();
    vi.useRealTimers();
  });

  it('keeps the priority reserve available after the socket is already open', () => {
    const socket = new CoreLaneSocket('ws://test', { maxQueueBytes: 64 * 1024, priorityReserveBytes: 1024 });
    workers[0].emit('message', { event: 'open' });
    socket.send('n'.repeat(63 * 1024));
    expect(() => socket.send('n'.repeat(2 * 1024))).toThrow(/normal queue is full/);
    expect(() => socket.send('p'.repeat(1024), 'priority')).not.toThrow();
    socket.terminate();
  });

  it('replays an unconfirmed inbound commit to a replacement worker', () => {
    vi.useFakeTimers();
    const socket = new CoreLaneSocket('ws://test');
    workers[0].emit('message', { event: 'open' });

    socket.commitInbound('inbound-1');
    expect(workers[0].messages).toContainEqual({ type: 'inbound_commit', inboundId: 'inbound-1' });

    workers[0].emit('error', { event: 'error' });
    vi.advanceTimersByTime(250);
    expect(workers).toHaveLength(2);
    expect(workers[1].messages).toContainEqual({ type: 'inbound_commit', inboundId: 'inbound-1' });

    // Once the replacement confirms the durable ack, a later worker restart
    // must not resend it, while a new inbound commit remains independent.
    workers[1].emit('message', { event: 'inbound_committed', inboundId: 'inbound-1' });
    workers[1].emit('error', { event: 'error' });
    vi.advanceTimersByTime(500);
    expect(workers).toHaveLength(3);
    expect(workers[2].messages).not.toContainEqual({ type: 'inbound_commit', inboundId: 'inbound-1' });

    socket.terminate();
    vi.useRealTimers();
  });

  it('routes worker_diagnostic without firing WebSocket error listeners or closing the socket', () => {
    const onDiagnostic = vi.fn();
    const onError = vi.fn();
    const onMessage = vi.fn();
    const socket = new CoreLaneSocket('ws://test', { onDiagnostic });
    socket.addEventListener('error', onError);
    socket.addEventListener('message', onMessage);
    workers[0].emit('message', { event: 'open' });

    (workers[0] as unknown as { emit: (n: string, v: unknown) => void }).emit('message', {
      event: 'worker_diagnostic',
      code: 'inbound_scrub_rejected',
      detail: 'depth_exceeded',
    });

    expect(onDiagnostic).toHaveBeenCalledWith({
      code: 'inbound_scrub_rejected',
      detail: 'depth_exceeded',
    });
    expect(onError).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(CoreLaneSocket.OPEN);

    // Parallel normal message still arrives; genuine error still fires 'error'.
    (workers[0] as unknown as { emit: (n: string, v: unknown) => void }).emit('message', {
      event: 'message',
      data: '{"ok":true}',
      inboundId: 'inb-2',
    });
    expect(onMessage).toHaveBeenCalledTimes(1);

    workers[0].emit('message', { event: 'error', message: 'ECONNRESET' } as unknown as { event: string });
    expect(onError).toHaveBeenCalledTimes(1);
    socket.terminate();
  });

  it('binds sendIfSameConnection to worker socketGen, rejects stale/closed sockets without offline queueing, and reclaims bufferedAmount on drain', () => {
    const socket = new CoreLaneSocket('ws://test');
    expect(socket.getConnectionToken()).toBeNull();

    (workers[0] as unknown as { emit: (n: string, v: unknown) => void }).emit('message', { event: 'open', socketGen: 1 });
    const token1 = socket.getConnectionToken();
    expect(token1).not.toBeNull();

    const agyPayload = JSON.stringify({ type: 'agy.banked_resets.list_response', requestId: 'r-1', ok: true });
    expect(socket.sendIfSameConnection(token1!, agyPayload, 'priority')).toBe(true);
    expect(socket.bufferedAmount).toBe(Buffer.byteLength(agyPayload));
    expect(workers[0].messages).toContainEqual({
      type: 'send',
      payload: agyPayload,
      expectedSocketGen: 1,
    });

    // Worker write-boundary drain (normal or stale-gen drop) returns bufferedAmount to 0.
    workers[0].emit('message', { event: 'drained', bytes: Buffer.byteLength(agyPayload) });
    expect(socket.bufferedAmount).toBe(0);

    // Close invalidates token1 without buffering bound replies into offline pending queues.
    workers[0].emit('message', { event: 'close', code: 1006, reason: 'reconnect' } as unknown as { event: string });
    expect(socket.getConnectionToken()).toBeNull();
    expect(socket.sendIfSameConnection(token1!, agyPayload, 'priority')).toBe(false);
    expect(socket.bufferedAmount).toBe(0);

    // Reopen on socketGen=2: old token1 MUST still be rejected while new token2 works.
    (workers[0] as unknown as { emit: (n: string, v: unknown) => void }).emit('message', { event: 'open', socketGen: 2 });
    const beforeReopenCount = workers[0].messages.length;
    expect(socket.sendIfSameConnection(token1!, agyPayload, 'priority')).toBe(false);
    expect(workers[0].messages).toHaveLength(beforeReopenCount);

    const token2 = socket.getConnectionToken();
    expect(token2?.socketGen).toBe(2);
    expect(socket.sendIfSameConnection(token2!, agyPayload, 'priority')).toBe(true);
    expect(workers[0].messages[workers[0].messages.length - 1]).toEqual({
      type: 'send',
      payload: agyPayload,
      expectedSocketGen: 2,
    });
    socket.terminate();
  });
});
