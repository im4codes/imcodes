import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import {
  liveControlProfileToUpdate,
  type LiveControlProviderConfig,
  type LiveVisionSource,
} from '@shared/live-control.js';
import en from '../src/i18n/locales/en.json';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      const parts = key.split('.');
      let cur: unknown = en;
      for (const p of parts) {
        if (!cur || typeof cur !== 'object') return typeof params?.defaultValue === 'string' ? params.defaultValue : key;
        cur = (cur as Record<string, unknown>)[p];
      }
      if (typeof cur !== 'string') return typeof params?.defaultValue === 'string' ? params.defaultValue : key;
      return params ? cur.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(params[k] ?? '')) : cur;
    },
    i18n: { language: 'en' },
  }),
}));

const p2pConstructorCalls: Array<{ takeover?: boolean; hostServerId: string }> = [];
const mockProbe = vi.fn();
const mockDeploy = vi.fn();
const mockControl = vi.fn();
const mockListHosts = vi.fn();
const mockSaveConfig = vi.fn();

vi.mock('../src/lib/live-control/p2p-realtime-socket.js', () => ({
  P2pRealtimeWebSocket: class MockP2pWs extends EventTarget {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = 1;
    takeover: boolean;
    constructor(opts: { hostServerId: string; takeover?: boolean; onRouteKind?: (k: 'p2p' | 'relay') => void }) {
      super();
      this.takeover = opts.takeover === true;
      p2pConstructorCalls.push({ hostServerId: opts.hostServerId, takeover: this.takeover });
      opts.onRouteKind?.('p2p');
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send() {}
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: '' }));
    }
    emitMessage(msg: Record<string, unknown>) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
    }
    resetUpstream() { return false; }
  },
}));

vi.mock('../src/api/live-control.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api/live-control.js')>('../src/api/live-control.js');
  return {
    ...actual,
    listSharedLiveControlHosts: (...args: unknown[]) => mockListHosts(...args),
    probeLiveControlSetup: (...args: unknown[]) => mockProbe(...args),
    deployLiveControlSetup: (...args: unknown[]) => mockDeploy(...args),
    controlLiveControlSetup: (...args: unknown[]) => mockControl(...args),
    saveLiveControlConfig: (...args: unknown[]) => mockSaveConfig(...args),
  };
});

import { LiveControlSettingsModal } from '../src/components/LiveControlSettingsModal.js';
import { LiveControlSetupWizard } from '../src/components/LiveControlSetupWizard.js';
import { liveControlSessionHub } from '../src/lib/live-control/session-hub.js';

class FakeWs extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWs.OPEN;
  sent: Array<Record<string, unknown>> = [];

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSED;
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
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

const baseProfile: LiveControlProviderConfig = {
  id: 'lc_p2p_srv-m3',
  name: 'M3 (P2P)',
  provider: 'minicpm-o',
  endpointUrl: 'ws://127.0.0.1:8066/v1/realtime',
  model: 'MiniCPM-o-5.5',
  voice: null,
  speed: 1,
  hasApiKey: false,
  maskedApiKey: null,
  extraConfig: { rollingBackoffMs: 10, rollingReleaseDelayMs: 0, customFlag: 'keep-me' },
  transport: 'p2p',
  hostServerId: 'srv-m3',
  hostDisplayName: 'M3',
  localPort: 8066,
  wsPath: '/v1/realtime',
};

describe('Live Control Round 2 counterexamples (Findings #1, #2, #3, #9, #10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    p2pConstructorCalls.length = 0;
    window.localStorage.clear();
    liveControlFleetRegistry.resetAccountState();
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await liveControlSessionHub.disconnect();
  });

  it('#1 consumes takeover ONLY on the first dial and surfaces busy takeover UI on post-connect provider_busy', async () => {
    vi.useFakeTimers();
    const createdSockets: Array<{ emitMessage: (m: Record<string, unknown>) => void; close: (c?: number, r?: string) => void }> = [];
    const origCreate = MiniCpmOLiveControlProvider.prototype.connect;
    const providerSockets: FakeWs[] = [];
    const hubSpy = vi.spyOn(MiniCpmOLiveControlProvider.prototype, 'connect').mockImplementation(function (this: MiniCpmOLiveControlProvider, opts) {
      const factory = opts.createWebSocket!;
      return origCreate.call(this, {
        ...opts,
        createWebSocket: (url, protos) => {
          const ws = factory(url, protos) as unknown as FakeWs;
          providerSockets.push(ws);
          createdSockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });
    });

    try {
      liveControlFleetRegistry.patchState({
        configLoaded: true,
        activeProfileId: baseProfile.id,
        profiles: [baseProfile],
      });

      // Explicit takeover connect.
      const connectPromise = liveControlSessionHub.takeoverConnect();
      await vi.advanceTimersByTimeAsync(2);
      createdSockets[0]!.emitMessage({ type: 'session.created' });
      await connectPromise;

      expect(p2pConstructorCalls).toHaveLength(1);
      expect(p2pConstructorCalls[0]!.takeover).toBe(true);

      // Simulate unexpected drop triggering auto-reconnect -> MUST NOT resend takeover: true.
      createdSockets[0]!.close(1006, 'network_drop');
      await vi.advanceTimersByTimeAsync(50);
      expect(p2pConstructorCalls).toHaveLength(2);
      expect(p2pConstructorCalls[1]!.takeover).toBe(false);
      createdSockets[1]!.emitMessage({ type: 'session.created' });
      await vi.advanceTimersByTimeAsync(2);

      // Post-connect provider_busy MUST stop retries and expose takeover UI state.
      createdSockets[1]!.emitMessage({ type: 'session.closed', reason: 'provider_busy' });
      await vi.advanceTimersByTimeAsync(500);
      expect(p2pConstructorCalls).toHaveLength(2);
      expect(liveControlFleetRegistry.getState()).toMatchObject({
        connectionState: 'error',
        lastError: 'provider_busy',
        busyTakeoverPending: true,
        busyHostName: 'M3',
      });
    } finally {
      hubSpy.mockRestore();
    }
  });

  it('#2 re-arms liveness watchdog across consecutive silences and does not reset retry budget on empty local ticks', async () => {
    vi.useFakeTimers();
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
      config: {
        ...baseProfile,
        transport: 'direct',
        extraConfig: {
          livenessTimeoutMs: 100,
          rollingReleaseDelayMs: 0,
          rollingBackoffMs: 1,
          maxRollingRetries: 2,
          unitIntervalMs: 20,
        },
      },
      visionSource: dummyVision,
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange },
    });
    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.emitMessage({ type: 'session.created' });
    await p;
    expect(sockets).toHaveLength(1);

    // First silence -> reconnects to socket 2.
    await vi.advanceTimersByTimeAsync(105);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(1);

    // Second silence (even with local unit ticks running, no server metrics) -> MUST reconnect to socket 3!
    await vi.advanceTimersByTimeAsync(105);
    expect(sockets).toHaveLength(3);
    sockets[2]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(1);

    // Third silence -> exhausts maxRollingRetries (2) despite local empty unit ticks!
    await vi.advanceTimersByTimeAsync(105);
    expect(sockets).toHaveLength(3);
    expect(onStateChange).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');

    await provider.disconnect();
  });

  it('#3 sends session.close before direct WS roll, aborts fatal errors without retry, and surfaces rolling_reconnect_exhausted in Hub', async () => {
    vi.useFakeTimers();
    const fatalReasons = ['protocol_error', 'input_mode_error', 'client_closed', 'unauthorized', 'provider_busy', 'host_upgrade_required'];
    for (const reason of fatalReasons) {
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
        config: { ...baseProfile, transport: 'direct', extraConfig: { rollingReleaseDelayMs: 0, rollingBackoffMs: 1 } },
        visionSource: dummyVision,
        executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
        tools: [],
        events: { onStateChange },
      });
      await vi.advanceTimersByTimeAsync(1);
      sockets[0]!.emitMessage({ type: 'session.created' });
      await p;

      sockets[0]!.emitMessage({ type: 'session.closed', reason });
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(1);
      expect(onStateChange).toHaveBeenCalledWith('disconnected', reason);
      await provider.disconnect();
    }

    // Fatal error during rolling handshake (and onResume) must abort immediately without retry.
    {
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
        config: { ...baseProfile, transport: 'direct', extraConfig: { rollingReleaseDelayMs: 0, rollingBackoffMs: 500 } },
        visionSource: dummyVision,
        executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
        tools: [],
        events: { onStateChange },
      });
      await vi.advanceTimersByTimeAsync(1);
      sockets[0]!.emitMessage({ type: 'session.created' });
      await p;

      // Direct roll must send session.close on oldWs before opening socket 2.
      sockets[0]!.emitMessage({ type: 'session.closed', reason: 'worker_restarted' });
      expect(sockets[0]!.sent.some((m) => m.type === 'session.close')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);

      // Fatal reason during rolling handshake aborts cleanly.
      sockets[1]!.emitMessage({ type: 'session.closed', reason: 'protocol_error' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);
      expect(onStateChange).toHaveBeenCalledWith('error', 'protocol_error');
      await provider.disconnect();
    }

    // Hub must surface lastError='rolling_reconnect_exhausted'.
    const hubSockets: FakeWs[] = [];
    const origConnect = MiniCpmOLiveControlProvider.prototype.connect;
    const spy = vi.spyOn(MiniCpmOLiveControlProvider.prototype, 'connect').mockImplementation(function (this: MiniCpmOLiveControlProvider, opts) {
      return origConnect.call(this, {
        ...opts,
        createWebSocket: () => {
          const ws = new FakeWs();
          hubSockets.push(ws);
          queueMicrotask(() => ws.emitOpen());
          return ws as unknown as WebSocket;
        },
      });
    });
    try {
      liveControlFleetRegistry.patchState({
        configLoaded: true,
        activeProfileId: baseProfile.id,
        profiles: [{ ...baseProfile, transport: 'direct', extraConfig: { maxRollingRetries: 1, rollingReleaseDelayMs: 0, rollingBackoffMs: 5 } }],
      });
      const cp = liveControlSessionHub.connect(baseProfile.id);
      await vi.advanceTimersByTimeAsync(1);
      hubSockets[0]!.emitMessage({ type: 'session.created' });
      await cp;

      hubSockets[0]!.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(20);
      hubSockets[1]!.close(1006, 'fail');
      await vi.advanceTimersByTimeAsync(100);
      expect(liveControlFleetRegistry.getState()).toMatchObject({
        connectionState: 'error',
        lastError: 'rolling_reconnect_exhausted',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('#10 preserves P2P metadata and extraConfig in liveControlProfileToUpdate and LiveControlSettingsModal, and disables save before configLoaded', async () => {
    const updatePayload = liveControlProfileToUpdate(baseProfile);
    expect(updatePayload).toMatchObject({
      transport: 'p2p',
      hostServerId: 'srv-m3',
      hostDisplayName: 'M3',
      localPort: 8066,
      wsPath: '/v1/realtime',
      extraConfig: baseProfile.extraConfig,
    });

    mockListHosts.mockResolvedValue([]);
    liveControlFleetRegistry.patchState({
      settingsOpen: true,
      configLoaded: false,
      activeProfileId: baseProfile.id,
      profiles: [],
    });
    const { rerender } = render(<LiveControlSettingsModal />);
    const saveBtn = screen.getByRole('button', { name: en.common.save });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);

    // Load config with P2P profile and save -> must preserve transport/host/port/wsPath/extraConfig.
    mockSaveConfig.mockResolvedValue({ activeProfileId: baseProfile.id, profiles: [baseProfile] });
    await act(async () => {
      liveControlFleetRegistry.patchState({
        configLoaded: true,
        activeProfileId: baseProfile.id,
        profiles: [baseProfile],
      });
    });
    rerender(<LiveControlSettingsModal />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.common.save }));
    });
    expect(mockSaveConfig).toHaveBeenCalledTimes(1);
    const saved = mockSaveConfig.mock.calls[0]![0] as { profiles: Array<Record<string, unknown>> };
    expect(saved.profiles[0]).toMatchObject({
      transport: 'p2p',
      hostServerId: 'srv-m3',
      hostDisplayName: 'M3',
      localPort: 8066,
      wsPath: '/v1/realtime',
      extraConfig: { rollingBackoffMs: 10, rollingReleaseDelayMs: 0, customFlag: 'keep-me' },
    });
  });

  it('#9 discards out-of-order probe responses, invalidates on port change, retries transient poll failures, and auto-binds once when ready', async () => {
    const hosts = [
      { serverId: 'srv-a', displayName: 'Host A', os: 'linux', online: true, p2pSupported: true, execEnabled: true },
      { serverId: 'srv-b', displayName: 'Host B', os: 'darwin', online: true, p2pSupported: true, execEnabled: true },
    ];
    mockListHosts.mockResolvedValue(hosts);
    liveControlFleetRegistry.patchState({
      configLoaded: true,
      activeProfileId: baseProfile.id,
      profiles: [baseProfile],
    });

    let resolveProbeA: (v: unknown) => void = () => {};
    mockProbe.mockImplementationOnce(() => new Promise((r) => { resolveProbeA = r; }));
    mockProbe.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-b',
      probe: {
        ok: true,
        port: 8066,
        installDir: '~/.imcodes/minicpm-o',
        hardware: { os: 'Darwin', arch: 'arm64', cpu: 'M3', gpu: 'Metal-B', memoryBytes: 128 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, accelerator: 'metal' },
        health: { ok: false, status: null, workers: null, availableWorkers: null },
        processes: [],
        setupState: null,
        logTail: [],
      },
    });

    render(<LiveControlSetupWizard />);
    await screen.findByText('Host A (linux) ●');

    // Start slow probe on A.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_probe_btn }));
    });
    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(mockProbe).toHaveBeenLastCalledWith('srv-a', { port: 8066, installDir: '~/.imcodes/minicpm-o' });
    // Switch to B and run fast probe on B.
    const select = screen.getByLabelText(en.live_control.setup_select_host) as HTMLSelectElement;
    await act(async () => {
      select.value = 'srv-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(select.value).toBe('srv-b');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_probe_btn }));
    });
    expect(screen.getByText('Metal-B')).toBeTruthy();

    // Now resolve stale probe A -> MUST be ignored!
    await act(async () => {
      resolveProbeA({
        ok: true,
        serverId: 'srv-a',
        probe: {
          ok: true,
          port: 8066,
          installDir: '~/.imcodes/minicpm-o',
          hardware: { os: 'Linux', arch: 'x64', cpu: 'Intel', gpu: 'Stale-GPU-A', memoryBytes: 64 * 1024 ** 3, diskFreeBytes: 100 * 1024 ** 3, accelerator: 'cuda' },
          health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
          processes: [],
          setupState: null,
          logTail: [],
        },
      });
    });
    expect(screen.getByText('Metal-B')).toBeTruthy();
    expect(screen.queryByText('Stale-GPU-A')).toBeNull();

    // Changing port invalidates the current probe card immediately.
    const portInput = screen.getByLabelText(en.live_control.setup_port) as HTMLInputElement;
    await act(async () => {
      fireEvent.input(portInput, { target: { value: '9000' } });
    });
    expect(screen.queryByText('Metal-B')).toBeNull();

    // Pending deploy retries transient poll failure and auto-binds EXACTLY ONCE when ready.
    vi.useFakeTimers();
    mockDeploy.mockResolvedValueOnce({ ok: true, deploy: { ok: true, started: true, pid: 1234, port: 9000 } });
    mockProbe
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({
        ok: true,
        serverId: 'srv-b',
        probe: {
          ok: true,
          port: 9000,
          installDir: '~/.imcodes/minicpm-o',
          hardware: { os: 'Darwin', arch: 'arm64', cpu: 'M3', gpu: 'Metal-B', memoryBytes: 128 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, accelerator: 'metal' },
          health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
          processes: [],
          setupState: { phase: 'ready', percent: 100, message: 'Ready', updatedAt: new Date().toISOString() },
          logTail: [],
        },
      });
    mockSaveConfig.mockResolvedValue({ activeProfileId: 'lc_p2p_srv-b', profiles: [] });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_deploy_btn }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText(en.live_control.setup_poll_retrying)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_100);
    });
    expect(mockSaveConfig).toHaveBeenCalledTimes(1);
    const boundPayload = mockSaveConfig.mock.calls[0]![0] as { activeProfileId: string; profiles: Array<Record<string, unknown>> };
    expect(boundPayload.activeProfileId).toBe('lc_p2p_srv-b');
    expect(boundPayload.profiles[0]).toMatchObject({
      transport: 'p2p',
      hostServerId: 'srv-b',
      localPort: 9000,
    });
  });
});
