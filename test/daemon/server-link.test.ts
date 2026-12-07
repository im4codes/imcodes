import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfigCache, setDaemonAutoUpgrade } from '../../src/config.js';

const upgradeBlockedOutboxMock = vi.hoisted(() => ({
  flushOnReconnect: vi.fn(async () => false),
  acknowledge: vi.fn(async () => true),
}));

vi.mock('../../src/daemon/upgrade-blocked-outbox.js', () => ({
  getDefaultUpgradeBlockedOutbox: () => upgradeBlockedOutboxMock,
}));

// Mock WebSocket before importing ServerLink
const mockWsInstance = {
  send: vi.fn(),
  close: vi.fn(),
  addEventListener: vi.fn(),
  readyState: 1, // OPEN
};
const MockWebSocket = vi.fn(() => mockWsInstance);
MockWebSocket.OPEN = 1;
vi.stubGlobal('WebSocket', MockWebSocket);

vi.mock('../../src/util/daemon-status.js', () => ({
  recordDaemonServerLinkStatus: vi.fn(),
}));

import {
  ServerLink,
  __setServerLinkDataPlaneQueueConfigForTests,
  directFileTransferDaemonCapabilities,
  setServerLinkReconnectResyncHandler,
} from '../../src/daemon/server-link.js';
import { CoreLaneSocket } from '../../src/daemon/core-lane-socket.js';
import { TIMELINE_DELIVERY_METRICS } from '../../shared/timeline-delivery-telemetry.js';
import { getCounter, resetMetricsForTests } from '../../src/util/metrics.js';
import { recordDaemonServerLinkStatus } from '../../src/util/daemon-status.js';
import { TIMELINE_MESSAGES, TIMELINE_PROTOCOL_CAPABILITY } from '../../shared/timeline-protocol.js';
import { TRANSPORT_EVENT } from '../../shared/transport-events.js';
import { FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY } from '../../shared/transport/file-transfer.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { CLOCK_SYNC_FIELD } from '../../shared/clock-sync.js';
import {
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES,
} from '../../shared/direct-file-transfer.js';
import {
  DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION,
  DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL,
} from '../../shared/daemon-upgrade.js';

const recordDaemonServerLinkStatusMock = vi.mocked(recordDaemonServerLinkStatus);

describe('ServerLink', () => {
  let link: ServerLink;

  beforeEach(() => {
    vi.clearAllMocks();
    upgradeBlockedOutboxMock.flushOnReconnect.mockResolvedValue(false);
    link = new ServerLink({
      workerUrl: 'wss://test.workers.dev',
      serverId: 'srv-123',
      token: 'srv-token',
    });
  });

  afterEach(() => {
    link.disconnect();
    __setServerLinkDataPlaneQueueConfigForTests(null);
    mockWsInstance.readyState = 1;
    vi.useRealTimers();
  });

  it('constructs without connecting', () => {
    expect(MockWebSocket).not.toHaveBeenCalled();
  });

  it('connect() creates a WebSocket', () => {
    link.connect();
    expect(MockWebSocket).toHaveBeenCalledOnce();
    expect(MockWebSocket).toHaveBeenCalledWith(
      expect.stringContaining('wss://test.workers.dev'),
    );
  });

  it('replays one persisted terminal upgrade failure after the link opens', async () => {
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    expect(openHandler).toBeDefined();

    openHandler?.();

    expect(upgradeBlockedOutboxMock.flushOnReconnect).toHaveBeenCalledTimes(1);
    expect(upgradeBlockedOutboxMock.flushOnReconnect).toHaveBeenCalledWith(
      expect.any(Function),
      link.daemonVersion,
    );
  });

  it('advertises blocker-sync support and certifies the connection only after outbox replay settles', async () => {
    let resolveFlush!: (value: boolean) => void;
    upgradeBlockedOutboxMock.flushOnReconnect.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveFlush = resolve; }),
    );

    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    openHandler?.();

    const beforeFlush = mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    expect(beforeFlush[0]).toMatchObject({
      type: 'auth',
      [DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.AUTH_REVISION_FIELD]:
        DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION,
    });
    expect(beforeFlush.some((message) => message.type === DAEMON_MSG.UPGRADE_BLOCKED_SYNC)).toBe(false);

    resolveFlush(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)))).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.UPGRADE_BLOCKED_SYNC,
      revision: DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION,
    }));
  });

  it('records the server acknowledgement without exposing it to ordinary message handlers', async () => {
    link.connect();
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    const ordinaryHandler = vi.fn();
    link.onMessage(ordinaryHandler);

    messageHandler?.({
      data: JSON.stringify({
        type: DAEMON_MSG.UPGRADE_BLOCKED_ACK,
        failureId: 'failure-1',
        disposition: DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.ACCEPTED,
      }),
    } as MessageEvent);
    await Promise.resolve();

    expect(upgradeBlockedOutboxMock.acknowledge).toHaveBeenCalledWith(
      'failure-1',
      DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.ACCEPTED,
    );
    expect(ordinaryHandler).not.toHaveBeenCalled();
  });

  it('send() silently drops messages when not connected (fire-and-forget safe)', () => {
    // The daemon must never die from transient disconnects — ServerLink.send()
    // is best-effort and must not throw. Callers that need delivery
    // confirmation should check isConnected() first.
    expect(() => link.send({ type: 'test' })).not.toThrow();
    expect(mockWsInstance.send).not.toHaveBeenCalled();
    expect(link.isConnected()).toBe(false);
  });

  it('isConnected() reflects WebSocket readyState', () => {
    expect(link.isConnected()).toBe(false);
    link.connect();
    expect(link.isConnected()).toBe(true);
  });

  it('send() serializes message to JSON', () => {
    link.connect();
    link.send({ type: 'heartbeat' });
    expect(mockWsInstance.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"heartbeat"'),
    );
  });

  it('advertises the shared timeline protocol capability in daemon hello capabilities', () => {
    expect(link.getDaemonCapabilities()).toContain(TIMELINE_PROTOCOL_CAPABILITY);
  });

  it('advertises relay upload fetch capability for server-side compatibility gating', () => {
    expect(link.getDaemonCapabilities()).toContain(FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
  });

  it('advertises the complete direct-file v2 lease capability set only with an available runtime', () => {
    expect(directFileTransferDaemonCapabilities(false)).toEqual([]);
    expect(directFileTransferDaemonCapabilities(true)).toEqual([
      ...DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES,
      DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
    ]);
  });

  it('send() adds monotonic seq counter', () => {
    link.connect();
    link.send({ type: 'msg1' });
    link.send({ type: 'msg2' });
    const calls = mockWsInstance.send.mock.calls;
    const msg1 = JSON.parse(calls[0][0] as string);
    const msg2 = JSON.parse(calls[1][0] as string);
    expect(msg2.seq).toBeGreaterThan(msg1.seq);
  });

  it('prioritizes control-plane sends ahead of queued data-plane sends', async () => {
    link.connect();
    link.send({ type: 'chat.history', sessionId: 'deck_test_brain', events: [{ text: 'x'.repeat(4096) }] });
    link.send({ type: 'command.ack', commandId: 'cmd-priority' });

    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockWsInstance.send.mock.calls[0][0] as string).type).toBe('command.ack');

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockWsInstance.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockWsInstance.send.mock.calls[1][0] as string).type).toBe('chat.history');
  });

  it('turns a core-lane normal queue rejection into a priority preview error', async () => {
    const sends: Array<{ raw: string; priority?: string }> = [];
    const coreLane = Object.create(CoreLaneSocket.prototype) as CoreLaneSocket & {
      readyState: number;
      bufferedAmount: number;
      send(raw: string, priority?: string): void;
    };
    coreLane.readyState = CoreLaneSocket.OPEN;
    coreLane.bufferedAmount = 0;
    (coreLane as unknown as { worker: { postMessage: () => void; terminate: () => Promise<void> } }).worker = {
      postMessage: vi.fn(),
      terminate: vi.fn(async () => {}),
    };
    let first = true;
    coreLane.send = (raw, priority) => {
      if (first) {
        first = false;
        throw new Error('core lane normal queue is full');
      }
      sends.push({ raw, priority });
    };
    (link as unknown as { ws: CoreLaneSocket }).ws = coreLane;

    link.send({
      type: 'fs.read_response',
      requestId: 'preview-overloaded',
      path: '/repo/large.log',
      status: 'ok',
      content: 'x'.repeat(256),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sends).toHaveLength(1);
    expect(sends[0]?.priority).toBe('priority');
    expect(JSON.parse(sends[0]!.raw)).toMatchObject({
      type: 'fs.read_response',
      requestId: 'preview-overloaded',
      status: 'error',
      error: 'preview_worker_queue_full',
      recoverable: true,
    });
    expect(link.dataPlaneQueueStatsForTests().depth).toBe(0);
  });

  it('does not queue live timeline events behind bulk history sends', async () => {
    link.connect();
    link.send({
      type: 'chat.history',
      sessionId: 'deck_test_brain',
      events: [{ text: 'x'.repeat(4096) }],
    });
    link.sendTimelineEvent({
      eventId: 'evt-live',
      sessionId: 'deck_test_brain',
      ts: 1,
      seq: 1,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'streaming token', streaming: true },
    });

    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);
    const immediate = JSON.parse(mockWsInstance.send.mock.calls[0][0] as string);
    expect(immediate.type).toBe(TIMELINE_MESSAGES.EVENT);
    expect(immediate.event.payload.text).toBe('streaming token');

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockWsInstance.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockWsInstance.send.mock.calls[1][0] as string).type).toBe('chat.history');
  });

  it('does not queue live transport deltas behind bulk history sends', async () => {
    link.connect();
    link.send({
      type: 'chat.history',
      sessionId: 'deck_test_brain',
      events: [{ text: 'x'.repeat(4096) }],
    });
    link.send({
      type: TRANSPORT_EVENT.CHAT_DELTA,
      sessionId: 'deck_test_brain',
      content: 'streaming token',
    });

    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);
    const immediate = JSON.parse(mockWsInstance.send.mock.calls[0][0] as string);
    expect(immediate.type).toBe(TRANSPORT_EVENT.CHAT_DELTA);
    expect(immediate.content).toBe('streaming token');

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockWsInstance.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockWsInstance.send.mock.calls[1][0] as string).type).toBe('chat.history');
  });

  it('records heartbeat ack proof even when runtime status was just written', () => {
    link.connect();
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    expect(messageHandler).toBeDefined();

    const writesBeforeAck = recordDaemonServerLinkStatusMock.mock.calls.length;
    messageHandler?.({ data: JSON.stringify({ type: 'heartbeat_ack' }) } as MessageEvent);

    expect(recordDaemonServerLinkStatusMock).toHaveBeenCalledTimes(writesBeforeAck + 1);
    expect(recordDaemonServerLinkStatusMock.mock.calls.at(-1)?.[0]).toMatchObject({
      state: 'connected',
      lastHeartbeatAckAt: expect.any(Number),
      clearError: true,
    });
  });

  it('does not recycle an OPEN socket on one missed heartbeat proof window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    expect(openHandler).toBeDefined();
    openHandler?.();

    mockWsInstance.close.mockClear();
    recordDaemonServerLinkStatusMock.mockClear();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(mockWsInstance.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100_001);

    expect(mockWsInstance.close).toHaveBeenCalled();
    expect(recordDaemonServerLinkStatusMock).toHaveBeenCalledWith(expect.objectContaining({
      state: 'disconnected',
      lastError: 'heartbeat_silent_connection',
    }));
  });

  it('treats silence during a local event-loop stall as the daemon, not the server, but still recycles on genuine silence', () => {
    vi.useFakeTimers();
    // Capture the interval callbacks so we can drive them manually with full
    // control over Date.now(). advanceTimersByTime couples the timer clock to
    // Date.now() and so cannot model "wall clock advanced but timers did not
    // fire" — which is exactly an event-loop freeze.
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      intervals.push({ fn, ms: ms ?? 0 });
      return realSetInterval(fn, ms);
    }) as typeof setInterval);

    vi.setSystemTime(1_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    openHandler?.(); // lastPong = 1000, loop-probe baseline = 1000

    const LOOP_PROBE_MS = 1_000;
    const WATCHDOG_MS = 10_000;
    const SILENT_CONNECTION_RECYCLE_MS = 2 * 60_000;
    const probe = intervals.find((i) => i.ms === LOOP_PROBE_MS)?.fn;
    const watchdog = intervals.find((i) => i.ms === WATCHDOG_MS)?.fn;
    expect(probe).toBeDefined();
    expect(watchdog).toBeDefined();
    mockWsInstance.close.mockClear();

    // ── Freeze: wall clock jumps far past the recycle threshold, but no timer
    // fired during the freeze. The probe is overdue → silence is local → the
    // watchdog must NOT recycle a healthy socket.
    vi.setSystemTime(1_000 + 199_000);
    watchdog?.();
    expect(mockWsInstance.close).not.toHaveBeenCalled();

    // ── Recovery: probe runs late, detects the stall, resets the proof baseline.
    probe?.(); // lastPong := 200000

    // ── Genuine server silence: probe stays fresh (1s ticks, no drift) while no
    // inbound arrives for longer than the recycle threshold → real outage.
    let t = 200_000;
    while (t < 200_000 + SILENT_CONNECTION_RECYCLE_MS + 2_000) {
      t += LOOP_PROBE_MS;
      vi.setSystemTime(t);
      probe?.();
    }
    watchdog?.();
    expect(mockWsInstance.close).toHaveBeenCalled();
  });

  it('accepts Blob binary messages from Node WebSocket without throwing', async () => {
    link.connect();
    const binaryHandler = vi.fn();
    link.onBinaryMessage(binaryHandler);

    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    expect(messageHandler).toBeDefined();

    messageHandler?.({ data: new Blob([Uint8Array.from([1, 2, 3])]) } as MessageEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(binaryHandler).toHaveBeenCalledOnce();
    expect(binaryHandler.mock.calls[0][0]).toEqual(Buffer.from([1, 2, 3]));
  });

  it('drops stale queued data-plane sends without blocking later control-plane sends', async () => {
    __setServerLinkDataPlaneQueueConfigForTests({ softCap: 1, hardCap: 2, staleMs: 0 });
    link.connect();
    link.send({ type: 'chat.history', requestId: 'hist-stale', sessionId: 'deck_test_brain', events: [{ text: 'synthetic' }] });
    link.send({ type: 'command.ack', commandId: 'cmd-after-stale' });

    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockWsInstance.send.mock.calls[0][0] as string).type).toBe('command.ack');

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);
  });

  it('bounds retained data-plane payload bytes while the server link is unavailable', async () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      softCap: 1,
      hardCap: 100,
      maxBytes: 32 * 1024,
      staleMs: 60_000,
    });
    mockWsInstance.readyState = 3; // CLOSED

    for (let index = 0; index < 20; index += 1) {
      link.send({
        type: TIMELINE_MESSAGES.HISTORY,
        requestId: `hist-${index}`,
        sessionName: 'deck_test_brain',
        events: [{ text: `${index}:`.padEnd(16 * 1024, 'x') }],
      });
    }

    const stats = link.dataPlaneQueueStatsForTests();
    expect(stats.bytes).toBeLessThanOrEqual(32 * 1024);
    expect(stats.depth).toBeLessThanOrEqual(20);

    mockWsInstance.readyState = 1;
    link.connect();
    link.flushDataPlaneAfterReconnect();
    for (let index = 0; index < stats.depth + 1; index += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const sentHistory = mockWsInstance.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter((message) => message.type === TIMELINE_MESSAGES.HISTORY);
    expect(sentHistory).toHaveLength(stats.depth);
    expect(sentHistory.filter((message) => message.errorReason === 'queue_full').length).toBeGreaterThan(0);
  });

  it('returns a compact recoverable response instead of retaining a timeline payload beyond the byte cap', () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      softCap: 1,
      hardCap: 100,
      maxBytes: 20 * 1024,
      overloadReserveBytes: 1024,
      staleMs: 60_000,
    });
    link.connect();

    link.send({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-kept',
      sessionName: 'deck_test_brain',
      events: [{ text: 'x'.repeat(16 * 1024) }],
    });
    link.send({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-rejected',
      sessionName: 'deck_test_brain',
      events: [{ text: 'y'.repeat(16 * 1024) }],
    });

    expect(mockWsInstance.send).not.toHaveBeenCalled();
    expect(link.dataPlaneQueueStatsForTests()).toMatchObject({ depth: 2 });
  });

  it('never bypasses a stuck WebSocket watermark with queue-full data responses', async () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      softCap: 1,
      hardCap: 32,
      maxBytes: 32 * 1024,
      overloadReserveBytes: 8 * 1024,
      overloadReserveItems: 8,
      wsHighWaterBytes: 1024,
      wsLowWaterBytes: 256,
      staleMs: 60_000,
    });
    mockWsInstance.bufferedAmount = 2048;
    link.connect();

    for (let index = 0; index < 64; index += 1) {
      link.send({
        type: TIMELINE_MESSAGES.HISTORY,
        requestId: `hist-overload-${index}`,
        sessionName: 'deck_test_brain',
        events: [{ text: `${index}`.padEnd(16 * 1024, 'x') }],
      });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mockWsInstance.send).not.toHaveBeenCalled();
    expect(link.dataPlaneQueueStatsForTests().bytes).toBeLessThanOrEqual(32 * 1024);
    expect(mockWsInstance.close).toHaveBeenCalledTimes(1);
    expect(mockWsInstance.close).toHaveBeenCalledWith(1013, 'data_plane_backpressure');

    mockWsInstance.bufferedAmount = 0;
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    openHandler?.();
    for (let index = 0; index < 40; index += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const sent = mockWsInstance.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    expect(sent).toContainEqual(expect.objectContaining({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-overload-1',
      sessionName: 'deck_test_brain',
      status: 'error',
      source: 'error',
      errorReason: 'queue_full',
      events: [],
      recoverable: true,
    }));
  });

  it('holds bulk sends above WebSocket high-water, keeps ACKs live, then drains in order below low-water', async () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      maxBytes: 1024 * 1024,
      wsHighWaterBytes: 1024,
      wsLowWaterBytes: 256,
      staleMs: 60_000,
    });
    mockWsInstance.bufferedAmount = 2048;
    link.connect();
    link.send({ type: 'fs.ls_response', requestId: 'ls-1', path: '/a', status: 'ok', entries: [] });
    link.send({ type: 'fs.git_status_response', requestId: 'git-2', path: '/a', status: 'ok', files: [] });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockWsInstance.send).not.toHaveBeenCalled();
    expect(link.dataPlaneQueueStatsForTests()).toMatchObject({ depth: 2, socketBackpressured: true });

    link.send({ type: 'command.ack', commandId: 'ack-while-bulk-paused' });
    expect(JSON.parse(String(mockWsInstance.send.mock.calls[0][0]))).toMatchObject({
      type: 'command.ack',
      commandId: 'ack-while-bulk-paused',
    });

    mockWsInstance.bufferedAmount = 256;
    await new Promise<void>((resolve) => setTimeout(resolve, 35));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const sentData = mockWsInstance.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter((message) => message.type !== 'command.ack');
    expect(sentData.map((message) => message.requestId)).toEqual(['ls-1', 'git-2']);
    expect(link.dataPlaneQueueStatsForTests()).toMatchObject({ depth: 0, bytes: 0, socketBackpressured: false });
  });

  it('stamps heartbeats with a send time and limits bulk socket backlog while the uplink round trip is congested', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    openHandler?.();
    mockWsInstance.send.mockClear();

    await vi.advanceTimersByTimeAsync(5_000);
    const heartbeat = mockWsInstance.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .find((message) => message.type === 'heartbeat');
    expect(heartbeat?.[CLOCK_SYNC_FIELD.SENT_AT]).toEqual(expect.any(Number));
    expect(link.isUplinkCongested()).toBe(false);

    // A 100 KiB socket backlog is nothing for the default 8 MiB high-water...
    mockWsInstance.bufferedAmount = 100 * 1024;
    // ...but the server's ack shows the round trip took 4s: congested.
    messageHandler?.({
      data: JSON.stringify({ type: 'heartbeat_ack', [CLOCK_SYNC_FIELD.SENT_AT]: Date.now() - 4_000 }),
    } as MessageEvent);
    expect(link.isUplinkCongested()).toBe(true);

    mockWsInstance.send.mockClear();
    link.send({ type: 'fs.ls_response', requestId: 'bulk-while-congested', path: '/a', status: 'ok', entries: [] });
    await vi.advanceTimersByTimeAsync(50);
    expect(mockWsInstance.send).not.toHaveBeenCalled();
    expect(link.dataPlaneQueueStatsForTests()).toMatchObject({ depth: 1, socketBackpressured: true });

    // Control frames still go straight out.
    link.send({ type: 'command.ack', commandId: 'ack-while-congested' });
    expect(JSON.parse(String(mockWsInstance.send.mock.calls[0]![0]))).toMatchObject({ type: 'command.ack' });

    // A fast round trip clears congestion and the held bulk reply drains.
    messageHandler?.({
      data: JSON.stringify({ type: 'heartbeat_ack', [CLOCK_SYNC_FIELD.SENT_AT]: Date.now() - 200 }),
    } as MessageEvent);
    mockWsInstance.bufferedAmount = 16 * 1024;
    await vi.advanceTimersByTimeAsync(50);
    expect(link.isUplinkCongested()).toBe(false);
    const drained = mockWsInstance.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter((message) => message.type === 'fs.ls_response');
    expect(drained.map((message) => message.requestId)).toEqual(['bulk-while-congested']);
    mockWsInstance.bufferedAmount = 0;
  });

  it('counts an unacked heartbeat that has waited long enough as congestion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    openHandler?.();
    await vi.advanceTimersByTimeAsync(5_000); // heartbeat sent, never acked
    expect(link.isUplinkCongested()).toBe(false);
    vi.setSystemTime(Date.now() + 3_500);
    expect(link.isUplinkCongested()).toBe(true);
  });

  it('never force-reconnects on the ack watchdog when this connection has never received a heartbeat_ack (legacy server, silence/pong recycling only)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(300_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    openHandler?.();
    mockWsInstance.close.mockClear();
    recordDaemonServerLinkStatusMock.mockClear();

    // An older self-hosted server that only ever answers with a ws pong,
    // never an application-level heartbeat_ack. Unrelated frames keep
    // `lastPong` fresh so the connection is genuinely alive, not silent --
    // the ack-based watchdog must not fire for a connection that has never
    // proven it gets acks at all, well past what used to be one ack-timeout
    // window every heartbeat interval.
    for (let i = 0; i < 14; i += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      messageHandler?.({ data: JSON.stringify({ type: 'daemon.stats' }) } as MessageEvent);
    }

    expect(mockWsInstance.close).not.toHaveBeenCalled();
  });

  it('still reconnects within the bound once a connection that had acks stops getting them', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(350_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    openHandler?.();
    mockWsInstance.close.mockClear();
    recordDaemonServerLinkStatusMock.mockClear();

    // This server proves it sends heartbeat_ack once...
    await vi.advanceTimersByTimeAsync(5_000);
    messageHandler?.({ data: JSON.stringify({ type: 'heartbeat_ack' }) } as MessageEvent);
    expect(mockWsInstance.close).not.toHaveBeenCalled();

    // ...then stops, while unrelated frames keep `lastPong` fresh so silence
    // alone would not explain a reconnect -- only the ack watchdog does.
    for (let i = 0; i < 14; i += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      messageHandler?.({ data: JSON.stringify({ type: 'daemon.stats' }) } as MessageEvent);
    }

    expect(mockWsInstance.close).toHaveBeenCalled();
    expect(recordDaemonServerLinkStatusMock).toHaveBeenCalledWith(expect.objectContaining({
      state: 'disconnected',
      lastError: 'heartbeat_ack_timeout',
    }));
  });

  it('accepts legacy heartbeat acks without a clock echo across repeated timeout windows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(400_000);
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: MessageEvent) => void)
      | undefined;
    openHandler?.();
    mockWsInstance.close.mockClear();

    // An older server acknowledges every heartbeat but has no sentAt echo. The
    // FIFO fallback must retire each proof and keep the healthy link open.
    for (let i = 0; i < 30; i += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      messageHandler?.({ data: JSON.stringify({ type: 'heartbeat_ack' }) } as MessageEvent);
    }

    expect(mockWsInstance.close).not.toHaveBeenCalled();
  });

  it('drops only the cancelled request\'s queued reply and keeps fan-out replies for other requesters', async () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      maxBytes: 1024 * 1024,
      wsHighWaterBytes: 1024,
      wsLowWaterBytes: 256,
      staleMs: 60_000,
    });
    mockWsInstance.bufferedAmount = 2048;
    link.connect();
    link.send({ type: TIMELINE_MESSAGES.HISTORY, requestId: 'req-a', sessionName: 's', events: [] });
    link.send({ type: TIMELINE_MESSAGES.HISTORY, requestId: 'req-b', sessionName: 's', events: [] });
    link.send({ type: 'fs.read_response', requestId: 'req-a', requestIds: ['req-a', 'req-c'], status: 'ok' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(link.dataPlaneQueueStatsForTests().depth).toBe(3);

    expect(link.cancelQueuedDataPlaneRequest('req-a')).toBe(1);
    expect(link.cancelQueuedDataPlaneRequest('req-unknown')).toBe(0);

    mockWsInstance.bufferedAmount = 0;
    await new Promise<void>((resolve) => setTimeout(resolve, 35));
    for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    const sent = mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    expect(sent.map((message) => `${message.type}:${message.requestId}`)).toEqual([
      `${TIMELINE_MESSAGES.HISTORY}:req-b`,
      'fs.read_response:req-a',
    ]);
  });

  it('keeps a mixed one-megabyte flood under the configured retained-byte ceiling', () => {
    __setServerLinkDataPlaneQueueConfigForTests({
      maxBytes: 128 * 1024,
      wsHighWaterBytes: 64 * 1024,
      wsLowWaterBytes: 16 * 1024,
      staleMs: 60_000,
    });
    mockWsInstance.readyState = 3;
    const types = [TIMELINE_MESSAGES.HISTORY, 'fs.ls_response', 'fs.git_status_response', 'transport.models_response'];
    for (let index = 0; index < 256; index += 1) {
      const type = types[index % types.length];
      link.send({
        type,
        requestId: `mixed-${index}`,
        sessionName: 'deck_test_brain',
        path: '/repo',
        status: 'ok',
        events: [{ text: `${index}`.padEnd(4096, 'x') }],
        entries: [{ name: `${index}`.padEnd(4096, 'x') }],
        files: [{ path: `${index}`.padEnd(4096, 'x') }],
        models: [{ id: `${index}`.padEnd(4096, 'x') }],
      });
    }
    expect(link.dataPlaneQueueStatsForTests().bytes).toBeLessThanOrEqual(128 * 1024);
  });

  it('drain leaves the queued data-plane item intact when the socket is not OPEN and resends it after reconnect', async () => {
    // Section-10 (post-deploy audit fix for commit f25f72e7) anchor:
    // before the fix, the drain loop ran `shift()` and then `trySend()`
    // and ignored the trySend return value, so a brief WS-not-OPEN
    // window silently dropped the queue head. The peek-then-shift fix
    // requires that the item stay queued until trySend confirms send.
    link.connect();
    expect(mockWsInstance.readyState).toBe(1); // OPEN

    // Simulate WS leaving OPEN state right before the drain runs:
    // any data-plane message enqueued here must not be sent until OPEN
    // is restored.
    mockWsInstance.readyState = 2; // CLOSING

    const payload = { type: TIMELINE_MESSAGES.HISTORY, requestId: 'hist-1', sessionId: 'deck_test_brain', events: [{ text: 'x'.repeat(256) }] };
    link.send(payload);
    // Let the setImmediate drain tick run while the socket is not OPEN.
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Peek-then-shift: the item must NOT have been sent and (critically)
    // must NOT have been silently dropped — it stays in the queue.
    expect(mockWsInstance.send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"timeline.history"'),
    );

    // Reconnect: socket becomes OPEN again, the WS open handler calls
    // flushDataPlaneAfterReconnect() which restarts the drain.
    mockWsInstance.readyState = 1;
    link.flushDataPlaneAfterReconnect();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const sentTypes = mockWsInstance.send.mock.calls.map((c) => {
      try { return JSON.parse(c[0] as string).type as string; } catch { return ''; }
    });
    expect(sentTypes).toContain(TIMELINE_MESSAGES.HISTORY);
  });

  it('disconnect() closes the WebSocket', () => {
    link.connect();
    link.disconnect();
    expect(mockWsInstance.close).toHaveBeenCalled();
  });

  it('reconnect via connect() closes the previous WebSocket to prevent TCP/socket leak', () => {
    // Regression test: previously `connect()` overwrote `this.ws` without
    // closing the old instance. On error/close → scheduleReconnect → connect
    // loops, this accumulated ESTAB TCP connections + Node WebSocket internal
    // buffers (7 concurrent WS observed on a leaking production daemon before
    // OOM). Every reconnect MUST close the prior ws even though the stale
    // guards in the event handlers already prevent handler-level confusion.
    link.connect();
    expect(MockWebSocket).toHaveBeenCalledTimes(1);
    expect(mockWsInstance.close).not.toHaveBeenCalled();

    // Simulate a reconnect: call connect() again while a socket exists.
    link.connect();
    expect(MockWebSocket).toHaveBeenCalledTimes(2);
    // The previous WS instance must have been explicitly closed.
    expect(mockWsInstance.close).toHaveBeenCalledTimes(1);
  });

  it('counts content-bearing timeline events dropped while the link is down', () => {
    // This branch is where a chat message vanishes: live timeline events are
    // control-plane, so a non-OPEN socket drops them with no queue and no replay.
    // The browser now heals it via a no-lower-bound backfill, so without this
    // counter a rising drop rate would be masked by the recovery.
    resetMetricsForTests();
    mockWsInstance.readyState = 3; // CLOSED

    const before = getCounter(TIMELINE_DELIVERY_METRICS.DAEMON_LINK_DOWN_DROPPED, { eventType: 'assistant.text' });
    expect(link.send({
      type: TIMELINE_MESSAGES.EVENT,
      event: { type: 'assistant.text', eventId: 'e1', sessionId: 's', ts: 1, payload: { text: 'lost' } },
    })).toBeUndefined();
    expect(getCounter(TIMELINE_DELIVERY_METRICS.DAEMON_LINK_DOWN_DROPPED, { eventType: 'assistant.text' }))
      .toBe(before + 1);
    expect(link.timelineDropCountWhileLinkDown).toBe(1);
  });

  it('does not count high-frequency status chatter as a lost message', () => {
    // agent.status fires ~1/s during a turn; counting it would bury the signal.
    resetMetricsForTests();
    mockWsInstance.readyState = 3;

    link.send({
      type: TIMELINE_MESSAGES.EVENT,
      event: { type: 'agent.status', eventId: 'e2', sessionId: 's', ts: 2, payload: { status: 'thinking' } },
    });
    link.send({ type: 'heartbeat' });

    expect(getCounter(TIMELINE_DELIVERY_METRICS.DAEMON_LINK_DOWN_DROPPED, { eventType: 'agent.status' })).toBe(0);
    expect(link.timelineDropCountWhileLinkDown).toBe(0);
  });

  it('counts nothing while the link is OPEN', () => {
    resetMetricsForTests();
    mockWsInstance.readyState = 1; // OPEN
    link.connect();
    link.send({
      type: TIMELINE_MESSAGES.EVENT,
      event: { type: 'assistant.text', eventId: 'e3', sessionId: 's', ts: 3, payload: { text: 'delivered' } },
    });
    expect(link.timelineDropCountWhileLinkDown).toBe(0);
  });

  it('fires the reconnect state-resync handler on RE-connect only, not the first connect', async () => {
    // Regression for deck_sub_26624c1t: live timeline events (incl. the
    // authoritative session.state idle) are control-plane and silently dropped
    // while the socket is down — with no replay, a turn that settles during an
    // outage leaves every browser rendering "working" forever. The open handler
    // must invoke the registered resync hook after every reconnect so the
    // session layer can re-broadcast current authoritative states. The FIRST
    // connect must NOT fire it (daemon startup already runs a full session sync).
    const resync = vi.fn();
    setServerLinkReconnectResyncHandler(resync);
    vi.useFakeTimers();
    try {
      link.connect();
      const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
        | (() => void)
        | undefined;
      expect(openHandler).toBeDefined();

      // First successful open — startup path, no resync.
      openHandler?.();
      await vi.advanceTimersByTimeAsync(0); // flush the scheduled setImmediate
      expect(resync).not.toHaveBeenCalled();

      // Re-connect (same socket object in this harness; the handler's stale-ws
      // guard passes because this.ws is unchanged).
      openHandler?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      setServerLinkReconnectResyncHandler(null);
    }
  });

  it('survives a throwing resync handler without breaking the open handshake', async () => {
    setServerLinkReconnectResyncHandler(() => {
      throw new Error('resync boom');
    });
    vi.useFakeTimers();
    try {
      link.connect();
      const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
        | (() => void)
        | undefined;
      openHandler?.();
      openHandler?.();
      await vi.advanceTimersByTimeAsync(0);
      // No throw escaped to the test — the handler failure is contained.
      expect(link.isConnected()).toBe(true);
    } finally {
      setServerLinkReconnectResyncHandler(null);
    }
  });

  it('auth_failed loop: backoff doubles on each close when no server message is received', () => {
    // Regression for the win-201 bug: the daemon was retrying auth_failed at
    // ~500 ms indefinitely because backoffMs was reset on socket open, before
    // the server sent auth_failed (code 4001) and closed. With the fix, the
    // backoff only resets when the server has actually sent a message (auth ok).
    //
    // scheduleReconnect() fires the timer and doubles backoffMs INSIDE the callback.
    // So we advance fake timers after each close to observe the doubled value.
    vi.useFakeTimers();
    link.connect();

    const calls = mockWsInstance.addEventListener.mock.calls;
    const openHandler = calls.find(([type]) => type === 'open')?.[1] as (() => void) | undefined;
    const closeHandler = calls.find(([type]) => type === 'close')?.[1] as
      ((e: { code: number; reason: string }) => void) | undefined;
    expect(openHandler).toBeDefined();
    expect(closeHandler).toBeDefined();

    // A fresh link starts at INITIAL_BACKOFF_MS; read it instead of duplicating the literal.
    const INITIAL = link.__backoffMsForTests();
    expect(INITIAL).toBeGreaterThan(0);

    // Cycle 1: open (no message) → close (auth_failed) → timer fires → backoff doubles.
    openHandler!();
    expect(link.__backoffMsForTests()).toBe(INITIAL); // not yet confirmed

    closeHandler!({ code: 4001, reason: 'auth_failed' });
    vi.advanceTimersByTime(2_000); // fire the reconnect timer; doubling happens inside it
    expect(link.__backoffMsForTests()).toBe(INITIAL * 2); // backed off

    // Cycle 2: open again (still no server message) → close → timer → doubled again.
    // The handlers registered on the new connect() call share the same mock object;
    // the most-recently-added handlers are the live ones.
    const allCalls = mockWsInstance.addEventListener.mock.calls;
    const openHandler2 = [...allCalls].reverse().find(([type]) => type === 'open')?.[1] as (() => void) | undefined;
    const closeHandler2 = [...allCalls].reverse().find(([type]) => type === 'close')?.[1] as
      ((e: { code: number; reason: string }) => void) | undefined;

    openHandler2?.();
    expect(link.__backoffMsForTests()).toBe(INITIAL * 2); // NOT reset — no message received

    closeHandler2?.({ code: 4001, reason: 'auth_failed' });
    vi.advanceTimersByTime(10_000);
    expect(link.__backoffMsForTests()).toBe(INITIAL * 4); // doubled again — exponential back-off
  });

  it('normal reconnect: backoff resets to initial after server sends the first message', () => {
    // Complement: when the server accepts auth and sends a message, the next
    // reconnect (e.g. after a network drop) starts fresh at INITIAL_BACKOFF_MS.
    vi.useFakeTimers();
    link.connect();

    const calls = mockWsInstance.addEventListener.mock.calls;
    const openHandler = calls.find(([type]) => type === 'open')?.[1] as (() => void) | undefined;
    const messageHandler = calls.find(([type]) => type === 'message')?.[1] as
      ((e: { data: string }) => void) | undefined;
    const closeHandler = calls.find(([type]) => type === 'close')?.[1] as
      ((e: { code: number; reason: string }) => void) | undefined;
    expect(openHandler).toBeDefined();
    expect(messageHandler).toBeDefined();
    expect(closeHandler).toBeDefined();

    // A fresh link starts at INITIAL_BACKOFF_MS; read it instead of duplicating the literal.
    const INITIAL = link.__backoffMsForTests();
    expect(INITIAL).toBeGreaterThan(0);

    // Simulate: connect, server sends a message (auth confirmed), then network drops.
    openHandler!();
    messageHandler!({ data: JSON.stringify({ type: 'heartbeat_ack', ts: 1 }) });
    expect(link.__backoffMsForTests()).toBe(INITIAL); // reset on first message

    // After the drop, scheduleReconnect() uses INITIAL (fast reconnect — good).
    // The timer callback doubles it so the next attempt is INITIAL*2 if it also fails.
    closeHandler!({ code: 1001, reason: 'going away' });
    vi.advanceTimersByTime(2_000);
    expect(link.__backoffMsForTests()).toBe(INITIAL * 2); // doubled for next attempt
  });

  it('closes the open socket via forceReconnect when TURN_AUTHORITY_REVOKE fails to send (e.g. socket throws/queue full)', () => {
    vi.useFakeTimers();
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    openHandler?.();
    const initialGen = link.getConnectionGeneration();
    mockWsInstance.send.mockImplementationOnce(() => {
      throw new Error('core lane priority queue is full');
    });

    const ok = link.trySend({
      type: DAEMON_MSG.TURN_AUTHORITY_REVOKE,
      rootSessionName: 'deck_rev_brain',
      tokenHash: 'hash-123',
    });

    expect(ok).toBe(false);
    expect(mockWsInstance.close).toHaveBeenCalledTimes(1);
    expect(link.isConnected()).toBe(false);

    vi.advanceTimersByTime(2_000);
    expect(link.getConnectionGeneration()).toBeGreaterThan(initialGen);
  });

  it('cleans up leased staged temp files owned by this ServerLink on socket close and disconnect()', async () => {
    const fsPromises = await import('node:fs/promises');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const { registerStagedTempFileLease, __resetStagedTempFileLeasesForTests } = await import('../../src/daemon/file-transfer-handler.js');

    const tempDir = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'imcodes-sl-stage-'));
    try {
      const targetPath = nodePath.join(tempDir, 'keep.docx');
      const closeStagePath = nodePath.join(tempDir, '.oo-stage-close-keep.docx');
      const discStagePath = nodePath.join(tempDir, '.oo-stage-disc-keep.docx');
      await fsPromises.writeFile(targetPath, 'keep-bytes');
      await fsPromises.writeFile(closeStagePath, 'close-stage-bytes');
      await fsPromises.writeFile(discStagePath, 'disc-stage-bytes');

      link.connect();
      const closeSt = await fsPromises.lstat(closeStagePath);
      registerStagedTempFileLease({
        paths: [closeStagePath],
        owner: link,
        dev: closeSt.dev,
        ino: closeSt.ino,
        leaseMs: 60_000,
      });

      const closeHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'close')?.[1] as
        | ((e: { code: number; reason: string }) => void)
        | undefined;
      closeHandler?.({ code: 1006, reason: 'connection_dropped' });
      for (let i = 0; i < 10; i += 1) {
        const gone = await fsPromises.stat(closeStagePath).then(() => false, () => true);
        if (gone) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await expect(fsPromises.stat(closeStagePath)).rejects.toThrow(/ENOENT/);
      expect(await fsPromises.readFile(targetPath, 'utf-8')).toBe('keep-bytes');

      const discSt = await fsPromises.lstat(discStagePath);
      registerStagedTempFileLease({
        paths: [discStagePath],
        owner: link,
        dev: discSt.dev,
        ino: discSt.ino,
        leaseMs: 60_000,
      });
      link.disconnect();
      for (let i = 0; i < 10; i += 1) {
        const gone = await fsPromises.stat(discStagePath).then(() => false, () => true);
        if (gone) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await expect(fsPromises.stat(discStagePath)).rejects.toThrow(/ENOENT/);
      expect(await fsPromises.readFile(targetPath, 'utf-8')).toBe('keep-bytes');
    } finally {
      __resetStagedTempFileLeasesForTests();
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('sendIfSameConnection delivers on matching OPEN generation and drops stale-generation responses across close/reconnect', () => {
    mockWsInstance.readyState = 1;
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as (() => void) | undefined;
    const closeHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'close')?.[1] as
      | ((e: { code: number; reason: string }) => void)
      | undefined;
    openHandler?.();
    const gen1 = link.getConnectionGeneration();
    mockWsInstance.send.mockClear();

    expect(link.sendIfSameConnection(gen1, { type: 'agy.banked_resets.list_response', requestId: 'r-ok', ok: true })).toBe(true);
    expect(mockWsInstance.send).toHaveBeenCalledTimes(1);

    // Socket closes (e.g. reconnecting to another/older server): gen advances immediately and send is refused.
    mockWsInstance.send.mockClear();
    closeHandler?.({ code: 1006, reason: 'reconnect' });
    const genAfterClose = link.getConnectionGeneration();
    expect(genAfterClose).toBeGreaterThan(gen1);
    expect(link.sendIfSameConnection(gen1, { type: 'agy.banked_resets.list_response', requestId: 'r-stale-close', ok: true })).toBe(false);
    expect(mockWsInstance.send).not.toHaveBeenCalled();

    // New socket opens on gen2: old gen1 reply is STILL rejected instead of sent over the new connection.
    link.connect();
    const openHandler2 = mockWsInstance.addEventListener.mock.calls
      .filter(([type]) => type === 'open')
      .pop()?.[1] as (() => void) | undefined;
    mockWsInstance.readyState = 1;
    openHandler2?.();
    const gen2 = link.getConnectionGeneration();
    expect(gen2).toBeGreaterThan(gen1);
    mockWsInstance.send.mockClear();
    expect(link.sendIfSameConnection(gen1, { type: 'agy.banked_resets.consume_response', requestId: 'r-stale-reopen', ok: true })).toBe(false);
    expect(mockWsInstance.send).not.toHaveBeenCalled();
  });

  it('reports live autoUpgradeEnabled changes in heartbeat and daemon.stats frames without restarting', async () => {
    const prevImcodesHome = process.env.IMCODES_HOME;
    const prevDisableEnv = process.env.IMCODES_DISABLE_AUTO_UPGRADE;
    const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-server-link-autoupgrade-'));
    process.env.IMCODES_HOME = isolatedHome;
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
    resetConfigCache();
    vi.useFakeTimers();
    try {
      link.connect();
      const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
        | (() => void)
        | undefined;
      openHandler?.();
      mockWsInstance.send.mockClear();

      setDaemonAutoUpgrade(false);
      await vi.advanceTimersByTimeAsync(5_000);
      const sentOff = mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      const hbOff = sentOff.find((frame) => frame.type === 'heartbeat');
      const statsOff = sentOff.find((frame) => frame.type === 'daemon.stats');
      expect(hbOff?.autoUpgradeEnabled).toBe(false);
      expect(statsOff?.autoUpgradeEnabled).toBe(false);

      mockWsInstance.send.mockClear();
      setDaemonAutoUpgrade(true);
      await vi.advanceTimersByTimeAsync(5_000);
      const sentOn = mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      const hbOn = sentOn.find((frame) => frame.type === 'heartbeat');
      const statsOn = sentOn.find((frame) => frame.type === 'daemon.stats');
      expect(hbOn?.autoUpgradeEnabled).toBe(true);
      expect(statsOn?.autoUpgradeEnabled).toBe(true);

      mockWsInstance.send.mockClear();
      process.env.IMCODES_DISABLE_AUTO_UPGRADE = '1';
      await vi.advanceTimersByTimeAsync(5_000);
      const sentEnvOff = mockWsInstance.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      expect(sentEnvOff.find((frame) => frame.type === 'daemon.stats')?.autoUpgradeEnabled).toBe(false);
    } finally {
      vi.useRealTimers();
      if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevImcodesHome;
      if (prevDisableEnv === undefined) delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
      else process.env.IMCODES_DISABLE_AUTO_UPGRADE = prevDisableEnv;
      resetConfigCache();
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it('triggers CLI-control recovery refresh on heartbeat_ack when unconfirmed and skips once healthy', async () => {
    const { writeFileSync } = await import('node:fs');
    const cliControlState = await import('../../src/daemon/cli-control-state.js');
    const prevImcodesHome = process.env.IMCODES_HOME;
    const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-server-link-clictrl-'));
    writeFileSync(
      join(isolatedHome, 'server.json'),
      JSON.stringify({ serverId: 'srv-123', token: 'tok', workerUrl: 'https://test.workers.dev', serverName: 'h', boundAt: 1 }),
    );
    process.env.IMCODES_HOME = isolatedHome;
    const origFetch = globalThis.fetch;
    const cliControlFetch = vi.fn(async () => {
      if (cliControlFetch.mock.calls.length === 1) return new Response('bad gateway', { status: 502 });
      return new Response(JSON.stringify({ ok: true, serverId: 'srv-123', enabled: true, sharedHost: false }), { status: 200 });
    });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/cli-control/daemon')) return cliControlFetch(input, init);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout'] });

    try {
      cliControlState.resetDaemonCliControlState();
      link.connect();
      const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
        | (() => void)
        | undefined;
      const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
        | ((event: { data: string }) => void)
        | undefined;
      expect(openHandler).toBeDefined();
      expect(messageHandler).toBeDefined();

      // Reconnect open triggers initial refresh; 502 keeps policy disabled/needs-recovery
      openHandler?.();
      await vi.waitFor(() => expect(cliControlFetch).toHaveBeenCalledTimes(1));
      expect(cliControlState.isDaemonCliControlEnabled()).toBe(false);
      expect(cliControlState.isDaemonCliControlNeedsRecovery()).toBe(true);

      // Next heartbeat_ack retries refresh, recovers active + unshared host, and clears recovery flag
      messageHandler?.({ data: JSON.stringify({ type: 'heartbeat_ack', [CLOCK_SYNC_FIELD.SENT_AT]: Date.now() }) });
      await vi.waitFor(() => expect(cliControlFetch).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(cliControlState.isDaemonCliControlEnabled()).toBe(true));
      expect(cliControlState.isUnsharedHostCliBypassActive()).toBe(true);
      expect(cliControlState.isDaemonCliControlNeedsRecovery()).toBe(false);

      // Healthy heartbeat_ack no longer issues extra refreshes
      messageHandler?.({ data: JSON.stringify({ type: 'heartbeat_ack', [CLOCK_SYNC_FIELD.SENT_AT]: Date.now() }) });
      await Promise.resolve();
      expect(cliControlFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      globalThis.fetch = origFetch;
      cliControlState.resetDaemonCliControlState();
      if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevImcodesHome;
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it('handles requestOwnerTurnAuthorityRefresh ACK, legacy unavailable, disconnect cleanup, and timeout cleanup', async () => {
    link.connect();
    const openHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'open')?.[1] as
      | (() => void)
      | undefined;
    const messageHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'message')?.[1] as
      | ((event: { data: string }) => void)
      | undefined;
    const closeHandler = mockWsInstance.addEventListener.mock.calls.find(([type]) => type === 'close')?.[1] as
      | ((event: { code: number; reason: string }) => void)
      | undefined;
    expect(openHandler).toBeDefined();
    expect(messageHandler).toBeDefined();
    openHandler?.();

    // Authenticate link so send() transmits over open WS
    messageHandler?.({ data: JSON.stringify({ type: 'auth_ok' }) });
    mockWsInstance.send.mockClear();

    // 1. Live ACK resolves cleanly (absent_owner mode)
    const okPromise = link.requestOwnerTurnAuthorityRefresh({
      sessionName: 'deck_test_brain',
      rootSessionName: 'deck_test_brain',
      staleTokenHash: 'a'.repeat(64),
    });
    const sentReq = JSON.parse(String(mockWsInstance.send.mock.calls[0]?.[0])) as {
      type: string;
      requestId: string;
      sessionName: string;
    };
    expect(sentReq.type).toBe(DAEMON_MSG.TURN_AUTHORITY_REFRESH);
    messageHandler?.({
      data: JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: sentReq.requestId,
        ok: true,
        mode: 'absent_owner',
      }),
    });
    await expect(okPromise).resolves.toMatchObject({ ok: true, mode: 'absent_owner' });

    // 2. Legacy/refusal ACK resolves with server reason
    mockWsInstance.send.mockClear();
    const deniedPromise = link.requestOwnerTurnAuthorityRefresh({
      sessionName: 'deck_test_brain',
      rootSessionName: 'deck_test_brain',
      staleTokenHash: 'b'.repeat(64),
    });
    const sentDenied = JSON.parse(String(mockWsInstance.send.mock.calls[0]?.[0])) as { requestId: string };
    messageHandler?.({
      data: JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: sentDenied.requestId,
        ok: false,
        reason: 'unavailable',
      }),
    });
    await expect(deniedPromise).resolves.toMatchObject({ ok: false, reason: 'unavailable' });

    // 3. Timeout rejects/resolves pending waiter cleanly and drops map entry (late ACK ignored)
    mockWsInstance.send.mockClear();
    const timedOutPromise = link.requestOwnerTurnAuthorityRefresh({
      sessionName: 'deck_test_brain',
      rootSessionName: 'deck_test_brain',
      staleTokenHash: 'c'.repeat(64),
      timeoutMs: 25,
    });
    const sentTimedOut = JSON.parse(String(mockWsInstance.send.mock.calls[0]?.[0])) as { requestId: string };
    await expect(timedOutPromise).resolves.toMatchObject({ ok: false, reason: 'ws_timeout' });
    messageHandler?.({
      data: JSON.stringify({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: sentTimedOut.requestId,
        ok: true,
        mode: 'absent_owner',
      }),
    });

    // 4. Socket close rejects/resolves pending RPC immediately with ws_disconnected
    mockWsInstance.send.mockClear();
    const disconnectPromise = link.requestOwnerTurnAuthorityRefresh({
      sessionName: 'deck_test_brain',
      rootSessionName: 'deck_test_brain',
      staleTokenHash: 'd'.repeat(64),
      timeoutMs: 10_000,
    });
    closeHandler?.({ code: 1006, reason: 'network_drop' });
    await expect(disconnectPromise).resolves.toMatchObject({ ok: false, reason: 'ws_disconnected' });
  });
});
