import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveControlProviderConfig, LiveVisionSource } from '@shared/live-control.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import { VisionSourceRouter } from '../src/lib/live-control/vision-router.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';

class FakeWs extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWs.OPEN;
  sent: Array<Record<string, unknown>> = [];
  resetUpstream?: () => boolean;

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSED;
    const ev = Object.assign(new Event('close'), { code, reason });
    this.dispatchEvent(ev);
  }

  emitOpen() {
    this.dispatchEvent(new Event('open'));
  }

  emitMessage(msg: Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
  }
}

const dummyVision: LiveVisionSource = {
  id: 'dummy',
  listTargets: () => [],
  captureFrame: async () => null,
};

const baseConfig: LiveControlProviderConfig = {
  id: 'p1',
  name: 'MiniCPM-o Test',
  provider: 'minicpm-o',
  endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
  model: 'MiniCPM-o-5.5',
  voice: null,
  speed: 1,
  hasApiKey: false,
  maskedApiKey: null,
  extraConfig: null,
};

describe('MiniCPM-o AC2 auto-recovery and PC App local fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    liveControlFleetRegistry.resetAccountState();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
  });

  it('auto-recovers on non-fatal session.closed and unexpected WS close, emits reconnecting, and refuses fatal reasons', async () => {
    const sockets: FakeWs[] = [];
    const onStateChange = vi.fn();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    });

    const connectPromise = provider.connect({
      config: { ...baseConfig, extraConfig: { rollingBackoffMs: 100 } },
      visionSource: dummyVision,
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange },
    });
    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await connectPromise;

    // 1. Non-fatal session.closed (e.g. worker_restarted) triggers 250ms release delay + reconnecting state.
    onStateChange.mockClear();
    sockets[0]!.emitMessage({ type: 'session.closed', reason: 'worker_restarted' });
    expect(onStateChange).toHaveBeenCalledWith('connecting', 'reconnecting');
    expect(onStateChange.mock.calls.some(([s]) => s === 'disconnected')).toBe(false);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(1);
    expect(onStateChange).toHaveBeenCalledWith('connected', 'rolling_reconnected');

    // 2. Unexpected WS close (5G/Wi-Fi handoff) auto-reconnects instead of disconnecting.
    onStateChange.mockClear();
    sockets[1]!.close(1006, 'network_drop');
    expect(onStateChange).toHaveBeenCalledWith('connecting', 'reconnecting');
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(3);
    sockets[2]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(1);

    // 3. Fatal/non-recoverable session.closed (e.g. provider_busy / unauthorized) disconnects cleanly.
    onStateChange.mockClear();
    sockets[2]!.emitMessage({ type: 'session.closed', reason: 'provider_busy' });
    expect(onStateChange).toHaveBeenCalledWith('disconnected', 'provider_busy');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(3);

    await provider.disconnect();
  });

  it('uses in-place resetUpstream() on P2P sockets without opening a second socket', async () => {
    const sockets: FakeWs[] = [];
    const onStateChange = vi.fn();
    let resetCalls = 0;
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        const ws = new FakeWs();
        ws.resetUpstream = () => {
          resetCalls += 1;
          return true;
        };
        sockets.push(ws);
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    });

    const p = provider.connect({
      config: { ...baseConfig, transport: 'p2p', hostServerId: 'srv-1' },
      visionSource: dummyVision,
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange },
    });
    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await p;

    sockets[0]!.emitMessage({ type: 'session.closed', reason: 'context_full' });
    await vi.advanceTimersByTimeAsync(1);
    expect(resetCalls).toBe(1);
    expect(sockets).toHaveLength(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(1);
    expect(onStateChange).toHaveBeenCalledWith('connected', 'rolling_reconnected');

    await provider.disconnect();
  });

  it('clears stuck assistantSpeaking after 8s, triggers liveness reconnect after 25s silence, and resumes immediately on onResume()', async () => {
    const sockets: FakeWs[] = [];
    const onStateChange = vi.fn();
    const onTranscript = vi.fn();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    });

    const p = provider.connect({
      config: { ...baseConfig, extraConfig: { rollingBackoffMs: 5_000, rollingReleaseDelayMs: 0 } },
      visionSource: dummyVision,
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange, onTranscript },
    });
    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await p;

    // 8s stuck speaking clears automatically.
    sockets[0]!.emitMessage({ type: 'response.spoken.delta', delta: 'hello ' });
    onStateChange.mockClear();
    await vi.advanceTimersByTimeAsync(8_001);
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');

    // 25s silence triggers liveness reconnect.
    onStateChange.mockClear();
    await vi.advanceTimersByTimeAsync(25_001);
    expect(onStateChange).toHaveBeenCalledWith('connecting', 'reconnecting');
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    // Simulate failed rolling attempt -> enters backoff timer -> onResume() reconnects immediately!
    sockets[1]!.close(1006, 'offline');
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    provider.onResume();
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    await provider.disconnect();
  });

  it('defaults maxRollingRetries to 8', async () => {
    const sockets: FakeWs[] = [];
    const onStateChange = vi.fn();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    });

    const p = provider.connect({
      config: { ...baseConfig, extraConfig: { rollingBackoffMs: 10, rollingReleaseDelayMs: 0 } },
      visionSource: dummyVision,
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange },
    });
    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await p;

    // Trigger initial unexpected close and fail every subsequent reconnect before session.created.
    sockets[0]!.close(1006, 'drop');
    for (let i = 0; i < 12; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      const latest = sockets[sockets.length - 1];
      if (latest && latest.readyState === FakeWs.OPEN) {
        latest.close(1006, 'fail');
      }
    }
    expect(onStateChange).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');
    // 1 initial + 8 retries = 9 sockets total.
    expect(sockets).toHaveLength(9);

    await provider.disconnect();
  });

  it('suppresses display_media_denied noise in PC App local mode when local node is online', async () => {
    (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: { getStatus: async () => ({ canInstallThisComputer: false, installing: false, localBoundServerId: 'srv-local', nodeId: '1000000001' }) },
    };
    liveControlFleetRegistry.patchState({
      localNodeStatus: {
        canInstallThisComputer: false,
        installing: false,
        localBoundServerId: 'srv-local',
        nodeId: '1000000001',
      } as never,
    });
    const origNav = navigator.mediaDevices;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => {
          throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
        }),
      },
    });
    try {
      const router = new VisionSourceRouter({
        captureScreenshot: async () => ({
          targetId: 'srv-local',
          width: 100,
          height: 100,
          mimeType: 'image/jpeg',
          dataBase64: '/9j/4AAQ',
          capturedAt: Date.now(),
        }),
      });
      router.setViewMode('local');
      const frame = await router.captureFrame();
      expect(frame).not.toBeNull();
      expect(liveControlFleetRegistry.getState().localScreenDenied).toBe(false);
      expect(liveControlFleetRegistry.getState().lastFallbackReason).toBeNull();
      router.dispose();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origNav });
    }
  });
});
