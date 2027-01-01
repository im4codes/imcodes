import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import type { LiveControlProviderConfig } from '@shared/live-control.js';
import en from '../src/i18n/locales/en.json';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import {
  readPendingDeploy,
  resetLiveControlSetupTrackerForTest,
} from '../src/lib/live-control/setup-tracker.js';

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

const { p2pSockets, p2pOpts, MockP2pWs } = vi.hoisted(() => {
  const sockets: MockP2pWsClass[] = [];
  const optsList: Array<{ takeover?: boolean; hostServerId: string }> = [];

  class MockP2pWsClass extends EventTarget {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = 1;
    takeover: boolean;
    resetShouldReturn = true;
    resetCalls = 0;

    constructor(opts: { hostServerId: string; takeover?: boolean; onRouteKind?: (k: 'p2p' | 'relay') => void }) {
      super();
      this.takeover = opts.takeover === true;
      sockets.push(this);
      optsList.push({ hostServerId: opts.hostServerId, takeover: this.takeover });
      opts.onRouteKind?.('p2p');
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    send() {}

    resetUpstream() {
      this.resetCalls += 1;
      return this.resetShouldReturn;
    }

    emitError(code: string) {
      this.dispatchEvent(Object.assign(new Event('error'), { code }));
    }

    emitMessage(msg: Record<string, unknown>) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
    }

    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  }

  return { p2pSockets: sockets, p2pOpts: optsList, MockP2pWs: MockP2pWsClass };
});

vi.mock('../src/lib/live-control/p2p-realtime-socket.js', () => ({
  P2pRealtimeWebSocket: MockP2pWs,
}));

const mockListHosts = vi.fn();
const mockProbe = vi.fn();
const mockDeploy = vi.fn();
const mockSaveConfig = vi.fn();

vi.mock('../src/api/live-control.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api/live-control.js')>('../src/api/live-control.js');
  return {
    ...actual,
    listSharedLiveControlHosts: (...args: unknown[]) => mockListHosts(...args),
    probeLiveControlSetup: (...args: unknown[]) => mockProbe(...args),
    deployLiveControlSetup: (...args: unknown[]) => mockDeploy(...args),
    saveLiveControlConfig: (...args: unknown[]) => mockSaveConfig(...args),
  };
});

import { LiveControlSetupWizard } from '../src/components/LiveControlSetupWizard.js';
import { liveControlSessionHub } from '../src/lib/live-control/session-hub.js';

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
  extraConfig: { rollingBackoffMs: 200, rollingReleaseDelayMs: 0, handshakeTimeoutMs: 100, maxRollingRetries: 3 },
  transport: 'p2p',
  hostServerId: 'srv-m3',
  hostDisplayName: 'M3',
  localPort: 8066,
  wsPath: '/v1/realtime',
};

describe('Live Control Round 3 counterexamples (Findings #1, #6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    p2pSockets.length = 0;
    p2pOpts.length = 0;
    resetLiveControlSetupTrackerForTest();
    liveControlFleetRegistry.resetAccountState();
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await liveControlSessionHub.disconnect();
  });

  it('#1 keeps call alive across transient first P2P in-place reset error+close and onResume reuses pending reset', async () => {
    vi.useFakeTimers();
    liveControlFleetRegistry.patchState({
      configLoaded: true,
      activeProfileId: baseProfile.id,
      profiles: [baseProfile],
    });

    const cp = liveControlSessionHub.takeoverConnect();
    await vi.advanceTimersByTimeAsync(2);
    p2pSockets[0]!.emitMessage({ type: 'session.created' });
    await cp;

    expect(p2pSockets).toHaveLength(1);
    expect(p2pOpts[0]!.takeover).toBe(true);

    // First context_full reuses initial socket (isRolling=false in listener closure!).
    // Simulate upstream_connect_failed error + close during in-place reset.
    p2pSockets[0]!.emitMessage({ type: 'session.closed', reason: 'context_full' });
    await vi.advanceTimersByTimeAsync(1);
    expect(p2pSockets[0]!.resetCalls).toBe(1);
    expect(liveControlFleetRegistry.getState().connectionState).toBe('connecting');
    expect(liveControlFleetRegistry.getState().connectionDetail).toBe('reconnecting');

    p2pSockets[0]!.emitError('upstream_connect_failed');
    p2pSockets[0]!.close(1006, 'upstream_connect_failed');
    await vi.advanceTimersByTimeAsync(10);

    // Must NOT enter error/disconnected! Must stay in reconnecting state.
    expect(liveControlFleetRegistry.getState().connectionState).toBe('connecting');
    expect(liveControlFleetRegistry.getState().connectionDetail).toBe('reconnecting');
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();

    // Advance backoff (200 * 2^1 = 400ms for retry attempt 1) -> retries with fresh P2P socket, takeover MUST be false!
    await vi.advanceTimersByTimeAsync(500);
    expect(p2pSockets).toHaveLength(2);
    expect(p2pOpts[1]!.takeover).toBe(false);
    p2pSockets[1]!.emitMessage({ type: 'session.created' });
    await vi.advanceTimersByTimeAsync(2);
    expect(liveControlFleetRegistry.getState().connectionState).toBe('connected');

    // Now test fatal error (provider_busy) during in-place reset -> must abort immediately & expose takeover.
    p2pSockets[1]!.emitMessage({ type: 'session.closed', reason: 'context_full' });
    await vi.advanceTimersByTimeAsync(1);
    p2pSockets[1]!.emitError('provider_busy');
    p2pSockets[1]!.close(1013, 'provider_busy');
    await vi.advanceTimersByTimeAsync(500);
    expect(p2pSockets).toHaveLength(2);
    expect(liveControlFleetRegistry.getState()).toMatchObject({
      connectionState: 'error',
      lastError: 'provider_busy',
      busyTakeoverPending: true,
      busyHostName: 'M3',
    });
  });

  it('#1 onResume reuses pending delayed in-place reset without leaking a duplicate socket', async () => {
    vi.useFakeTimers();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => new MockP2pWs({ hostServerId: 'srv-m3' }) as unknown as WebSocket,
    });
    const onStateChange = vi.fn();
    const cp = provider.connect({
      config: { ...baseProfile, extraConfig: { rollingBackoffMs: 5_000, rollingReleaseDelayMs: 0 } },
      visionSource: { id: 'v', listTargets: () => [], captureFrame: async () => null },
      executor: { executeTool: async () => ({ ok: true }), stopActions: async () => {} },
      tools: [],
      events: { onStateChange },
    });
    await vi.advanceTimersByTimeAsync(2);
    p2pSockets[0]!.emitMessage({ type: 'session.created' });
    await cp;

    // Force a delayed retry where socket 0 is still open with resetUpstream.
    p2pSockets[0]!.emitMessage({ type: 'session.closed', reason: 'context_full' });
    await vi.advanceTimersByTimeAsync(1);
    expect(p2pSockets[0]!.resetCalls).toBe(1);

    // Calling onResume() during an active reset / retry must NOT spawn a leaked duplicate socket when in-place reset succeeds.
    provider.onResume();
    await vi.advanceTimersByTimeAsync(2);
    expect(p2pSockets).toHaveLength(1);
    await provider.disconnect();
  });

  it('#6 invalidates stale probe when refresh removes host A, ignores lockBusy/missing setupState, and survives close-before-receipt', async () => {
    const hostA = { serverId: 'srv-a', displayName: 'Host A', os: 'linux', online: true, p2pSupported: true, execEnabled: true };
    const hostB = { serverId: 'srv-b', displayName: 'Host B', os: 'darwin', online: true, p2pSupported: true, execEnabled: true };

    mockListHosts.mockResolvedValueOnce([hostA, hostB]);
    mockProbe.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-a',
      probe: {
        ok: true,
        port: 8066,
        installDir: '~/.imcodes/minicpm-o',
        hardware: { os: 'Linux', arch: 'x64', cpu: 'Xeon', gpu: 'GPU-A', memoryBytes: 64 * 1024 ** 3, diskFreeBytes: 100 * 1024 ** 3, accelerator: 'cuda' },
        health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
        processes: [],
        setupState: null,
        logTail: [],
      },
    });
    liveControlFleetRegistry.patchState({ configLoaded: true, activeProfileId: baseProfile.id, profiles: [baseProfile] });

    const { unmount } = render(<LiveControlSetupWizard />);
    await screen.findByText('Host A (linux) ●');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_probe_btn }));
    });
    expect(screen.getByText('GPU-A')).toBeTruthy();

    // Refresh where Host A has disappeared -> auto-switches to B AND clears A's health card immediately.
    mockListHosts.mockResolvedValueOnce([hostB]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_refresh_hosts }));
    });
    expect(screen.queryByText('GPU-A')).toBeNull();
    expect(screen.queryByRole('button', { name: en.live_control.setup_bind_p2p_btn })).toBeNull();

    // Lock-busy deploy MUST NOT write pendingDeploy or auto-bind.
    mockDeploy.mockResolvedValueOnce({ ok: true, deploy: { ok: false, started: false, alreadyRunning: true, lockBusy: true, error: 'lock_busy' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_deploy_btn }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readPendingDeploy()).toBeNull();

    // Click deploy and UNMOUNT BEFORE receipt resolves -> tracker still records pendingDeploy!
    let resolveDeploy: (v: unknown) => void = () => {};
    mockDeploy.mockImplementationOnce(() => new Promise((r) => { resolveDeploy = r; }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_deploy_btn }));
    });
    unmount();
    expect(readPendingDeploy()).toBeNull();

    await act(async () => {
      resolveDeploy({ ok: true, deploy: { ok: true, started: true, pid: 5555, port: 8066 } });
    });
    expect(readPendingDeploy()).toMatchObject({ serverId: 'srv-b', port: 8066 });

    // Reopen modal: probe with health.ok=true BUT missing setupState MUST NOT auto-bind!
    mockListHosts.mockResolvedValueOnce([hostB]);
    mockProbe.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-b',
      probe: {
        ok: true,
        port: 8066,
        installDir: '~/.imcodes/minicpm-o',
        hardware: { os: 'Darwin', arch: 'arm64', cpu: 'M3', gpu: 'Metal-B', memoryBytes: 128 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, accelerator: 'metal' },
        health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
        processes: [],
        setupState: null,
        logTail: [],
      },
    });
    const r2 = render(<LiveControlSetupWizard />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockSaveConfig).not.toHaveBeenCalled();
    expect(readPendingDeploy()).not.toBeNull();
    r2.unmount();

    // Reopen modal with matching setupState.phase === 'ready' AND healthy worker -> auto-binds ONCE!
    mockListHosts.mockResolvedValueOnce([hostB]);
    mockProbe.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-b',
      probe: {
        ok: true,
        port: 8066,
        installDir: '~/.imcodes/minicpm-o',
        hardware: { os: 'Darwin', arch: 'arm64', cpu: 'M3', gpu: 'Metal-B', memoryBytes: 128 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, accelerator: 'metal' },
        health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
        processes: [],
        setupState: { phase: 'ready', percent: 100, message: 'Ready', updatedAt: new Date().toISOString() },
        logTail: [],
      },
    });
    mockSaveConfig.mockResolvedValue({ ok: true, activeProfileId: 'lc_p2p_srv-b', profiles: [] });
    render(<LiveControlSetupWizard />);
    await vi.waitFor(() => {
      expect(mockSaveConfig).toHaveBeenCalledTimes(1);
      expect(readPendingDeploy()).toBeNull();
    });
  });

  it('#6 restores in-flight target host and custom port on immediate reopen before deploy receipt arrives', async () => {
    const hostA = { serverId: 'srv-a', displayName: 'Host A', os: 'linux', online: true, p2pSupported: true, execEnabled: true };
    const hostB = { serverId: 'srv-b', displayName: 'Host B', os: 'darwin', online: true, p2pSupported: true, execEnabled: true };

    liveControlFleetRegistry.patchState({ configLoaded: true, activeProfileId: null, profiles: [] });
    mockListHosts.mockResolvedValueOnce([hostA, hostB]);

    const first = render(<LiveControlSetupWizard />);
    await screen.findByText('Host A (linux) ●');

    // Select Host B and custom port 9000.
    const hostSelect = screen.getAllByRole('combobox')[0] as HTMLSelectElement;
    await act(async () => {
      hostSelect.value = 'srv-b';
      hostSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const portInput = screen.getByDisplayValue('8066') as HTMLInputElement;
    await act(async () => {
      fireEvent.input(portInput, { target: { value: '9000' } });
    });

    // Click Deploy and unmount BEFORE the HTTP receipt arrives.
    let resolveDeploy: (v: unknown) => void = () => {};
    mockDeploy.mockImplementationOnce(() => new Promise((r) => { resolveDeploy = r; }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.live_control.setup_deploy_btn }));
    });
    first.unmount();
    expect(readPendingDeploy()).toBeNull();

    // Immediately reopen while deploy is STILL in flight.
    mockListHosts.mockResolvedValueOnce([hostA, hostB]);
    render(<LiveControlSetupWizard />);
    await screen.findByText('Host B (darwin) ●');
    expect((screen.getAllByRole('combobox')[0] as HTMLSelectElement).value).toBe('srv-b');
    expect((screen.getByDisplayValue('9000') as HTMLInputElement).value).toBe('9000');

    // Now resolve the receipt -> wizard automatically polls srv-b:9000 and auto-binds EXACTLY ONCE.
    mockProbe.mockResolvedValueOnce({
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
    mockSaveConfig.mockResolvedValueOnce({ ok: true, activeProfileId: 'lc_p2p_srv-b', profiles: [] });

    await act(async () => {
      resolveDeploy({ ok: true, deploy: { ok: true, started: true, pid: 7777, port: 9000 } });
    });

    await vi.waitFor(() => {
      expect(mockProbe).toHaveBeenCalledWith('srv-b', { port: 9000, installDir: '~/.imcodes/minicpm-o' });
      expect(mockSaveConfig).toHaveBeenCalledTimes(1);
      expect(mockSaveConfig.mock.calls[0]?.[0]?.profiles?.[0]).toMatchObject({
        hostServerId: 'srv-b',
        localPort: 9000,
        transport: 'p2p',
      });
      expect(readPendingDeploy()).toBeNull();
    });
  });
});
