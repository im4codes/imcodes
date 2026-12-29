/**
 * @vitest-environment jsdom
 */
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PcAppLocalNodeStatus } from '../src/native-platform.js';
import {
  PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS,
  usePcLocalServerAutoSwitch,
  type PcLocalServerCandidate,
  type UsePcLocalServerAutoSwitchOptions,
} from '../src/hooks/usePcLocalServerAutoSwitch.js';

interface TestServer extends PcLocalServerCandidate {
  accountUserId?: string;
}

function makeServer(
  id: string,
  name: string,
  status: 'online' | 'offline' = 'online',
  accountUserId?: string,
): TestServer {
  return {
    id,
    name,
    status,
    lastHeartbeatAt: status === 'online' ? Date.now() : null,
    ...(accountUserId ? { accountUserId } : {}),
  };
}

function makeStatus(
  localBoundServerId: string | null,
  currentOrigin = 'https://app.im.codes',
  overrides: Partial<PcAppLocalNodeStatus> = {},
): PcAppLocalNodeStatus {
  return {
    currentOrigin,
    nodeId: null,
    identityServerOrigin: null,
    boundToDifferentServer: false,
    localBoundServerId,
    canInstallThisComputer: true,
    installing: false,
    ...overrides,
  };
}

interface MockBridgeHandle {
  getStatus: ReturnType<typeof vi.fn<() => Promise<PcAppLocalNodeStatus>>>;
  emitChanged: (status: PcAppLocalNodeStatus) => void;
  unsubscribe: ReturnType<typeof vi.fn>;
  onChanged: ReturnType<typeof vi.fn>;
}

function installMockPcAppBridge(initialStatus: PcAppLocalNodeStatus | Promise<PcAppLocalNodeStatus>): MockBridgeHandle {
  const listeners = new Set<(status: PcAppLocalNodeStatus) => void>();
  const unsubscribe = vi.fn(() => {
    listeners.clear();
  });
  const getStatus = vi.fn<() => Promise<PcAppLocalNodeStatus>>(() => (
    initialStatus instanceof Promise ? initialStatus : Promise.resolve(initialStatus)
  ));
  const onChanged = vi.fn((listener: (status: PcAppLocalNodeStatus) => void) => {
    listeners.add(listener);
    return unsubscribe;
  });
  (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__ = {
    isElectron: true,
    localNode: {
      getStatus,
      onChanged,
    },
  };
  return {
    getStatus,
    emitChanged: (status: PcAppLocalNodeStatus) => {
      for (const listener of [...listeners]) {
        listener(status);
      }
    },
    unsubscribe,
    onChanged,
  };
}

function clearMockPcAppBridge(): void {
  delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
}

function mountHook(initialProps: UsePcLocalServerAutoSwitchOptions<TestServer>) {
  let latestApi: { notifyManualServerSelect: () => void } = { notifyManualServerSelect: () => {} };
  function Harness(props: UsePcLocalServerAutoSwitchOptions<TestServer>) {
    latestApi = usePcLocalServerAutoSwitch(props);
    return null;
  }
  const rendered = render(<Harness {...initialProps} />);
  return {
    rerender: (nextProps: UsePcLocalServerAutoSwitchOptions<TestServer>) => rendered.rerender(<Harness {...nextProps} />),
    unmount: () => rendered.unmount(),
    getApi: () => latestApi,
  };
}

const ownAll = () => true;

describe('usePcLocalServerAutoSwitch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearMockPcAppBridge();
  });

  afterEach(() => {
    clearMockPcAppBridge();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const defaultAuth = { userId: 'u-1', baseUrl: 'https://app.im.codes' };

  it('is a pure zero-overhead no-op outside PC App', async () => {
    const refreshServers = vi.fn();
    const onAutoSwitchServer = vi.fn();
    const h = mountHook({
      auth: defaultAuth,
      servers: [makeServer('srv-old', 'old', 'offline')],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(20_000);
    });
    expect(refreshServers).not.toHaveBeenCalled();
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h.unmount();
  });

  it('Rule A: immediately switches when fresh bind localBoundServerId is already owned and synced', async () => {
    const bridge = installMockPcAppBridge(makeStatus(null));
    const refreshServers = vi.fn();
    const onAutoSwitchServer = vi.fn();
    const localSrv = makeServer('srv-local', 'my-pc', 'online');
    const oldSrv = makeServer('srv-old', 'old-pc', 'online');

    const h = mountHook({
      auth: defaultAuth,
      servers: [oldSrv, localSrv],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();

    await act(async () => {
      bridge.emitChanged(makeStatus('srv-local', 'https://app.im.codes', { changeReason: 'bind' }));
    });

    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(localSrv);
    expect(refreshServers).not.toHaveBeenCalled();
    h.unmount();
  });

  it('P0-1: rejects companion/shared/unsynced servers and switches only after primary account owns the ID', async () => {
    const bridge = installMockPcAppBridge(makeStatus(null));
    const refreshServers = vi.fn();
    const onAutoSwitchServer = vi.fn();
    const oldSrv = makeServer('srv-old', 'old-pc', 'offline');
    const companionLocal = makeServer('srv-local', 'companion-pc', 'online', 'other-account');
    let ownedSet = new Set<string>(['srv-old']);

    const h = mountHook({
      auth: defaultAuth,
      servers: [oldSrv, companionLocal],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => ownedSet.has(id),
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Fresh bind fires while srv-local only exists in companion/shared navigation list.
    await act(async () => {
      bridge.emitChanged(makeStatus('srv-local', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    expect(refreshServers).toHaveBeenCalledTimes(1);

    // Stale pre-sync list claiming ownership must NOT switch until serversSynced=true.
    ownedSet = new Set(['srv-old', 'srv-local']);
    h.rerender({
      auth: defaultAuth,
      servers: [oldSrv, makeServer('srv-local', 'my-pc', 'online')],
      serversLoaded: true,
      serversSynced: false,
      isOwnedServerId: (id) => ownedSet.has(id),
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();

    // Primary account GET /api/server confirms ownership (serversSynced=true) -> switches immediately.
    const primaryLocal = makeServer('srv-local', 'my-pc', 'online');
    h.rerender({
      auth: defaultAuth,
      servers: [oldSrv, primaryLocal],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => ownedSet.has(id),
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(primaryLocal);
    h.unmount();
  });

  it('P0-1: initial Rule B ignores companion/shared localBoundServerId and preserves online companion selection', async () => {
    installMockPcAppBridge(makeStatus('srv-local'));
    const companionOnline = makeServer('srv-comp', 'comp-pc', 'online', 'other-account');
    const localCompanion = makeServer('srv-local', 'local-comp', 'online', 'other-account');
    const localOwned = makeServer('srv-local', 'local-owned', 'online');
    const onAutoSwitchServer = vi.fn();

    // Companion entry matching localBoundServerId must never be auto-selected on startup.
    const h1 = mountHook({
      auth: defaultAuth,
      servers: [companionOnline, localCompanion],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: () => false,
      selectedServerId: null,
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h1.unmount();

    // Active online companion selection must NOT be displaced by owned localBoundServerId on startup.
    const h2 = mountHook({
      auth: defaultAuth,
      servers: [companionOnline, localOwned],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => id === 'srv-local',
      selectedServerId: 'srv-comp',
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h2.unmount();
  });

  it('Rule A: refreshes servers with bounded backoff on fresh bind and stops polling once owned server appears', async () => {
    const bridge = installMockPcAppBridge(makeStatus(null));
    const oldSrv = makeServer('srv-old', 'old-pc', 'offline');
    const newSrv = makeServer('srv-new', 'new-pc', 'online');
    const onAutoSwitchServer = vi.fn();
    let ownedSet = new Set<string>(['srv-old']);

    let h!: ReturnType<typeof mountHook>;
    const refreshServers = vi.fn(async () => {
      if (refreshServers.mock.calls.length === 2) {
        ownedSet = new Set(['srv-old', 'srv-new']);
        h.rerender({
          auth: defaultAuth,
          servers: [oldSrv, newSrv],
          serversLoaded: true,
          serversSynced: true,
          isOwnedServerId: (id) => ownedSet.has(id),
          selectedServerId: 'srv-old',
          refreshServers,
          onAutoSwitchServer,
        });
      }
    });

    h = mountHook({
      auth: defaultAuth,
      servers: [oldSrv],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => ownedSet.has(id),
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });

    await act(async () => {
      await Promise.resolve();
      bridge.emitChanged(makeStatus('srv-new', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    expect(refreshServers).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS[0]);
      await Promise.resolve();
    });

    expect(refreshServers).toHaveBeenCalledTimes(2);
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(newSrv);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(refreshServers).toHaveBeenCalledTimes(2);
    h.unmount();
  });

  it('P0-2: timed-out fresh bind marks ID handled so a late server arrival never re-triggers Rule B', async () => {
    const bridge = installMockPcAppBridge(makeStatus(null));
    const refreshServers = vi.fn();
    const onAutoSwitchServer = vi.fn();
    const oldSrv = makeServer('srv-old', 'old', 'offline');
    const foreignThenLate = makeServer('srv-late', 'late-pc', 'online');
    const h = mountHook({
      auth: defaultAuth,
      servers: [oldSrv],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => id === 'srv-old' || id === 'srv-late',
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });

    await act(async () => {
      await Promise.resolve();
      bridge.emitChanged(makeStatus('srv-late', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    expect(refreshServers).toHaveBeenCalledTimes(1);

    for (const delay of PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS) {
      await act(async () => {
        vi.advanceTimersByTime(delay);
        await Promise.resolve();
      });
    }
    expect(refreshServers).toHaveBeenCalledTimes(PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS.length);
    expect(onAutoSwitchServer).not.toHaveBeenCalled();

    // Late server list arrival after retry deadline must NOT re-trigger Rule B.
    h.rerender({
      auth: defaultAuth,
      servers: [oldSrv, foreignThenLate],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: (id) => id === 'srv-old' || id === 'srv-late',
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    expect(refreshServers).toHaveBeenCalledTimes(PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS.length);
    h.unmount();
  });

  it('P0-2: explicit bind event arriving before delayed/failed initial getStatus refreshes non-empty stale list and switches', async () => {
    // Case 1: delayed getStatus() with non-empty stale list [oldOffline]
    let resolveInitial!: (status: PcAppLocalNodeStatus) => void;
    const delayedInitial = new Promise<PcAppLocalNodeStatus>((resolve) => {
      resolveInitial = resolve;
    });
    const bridge1 = installMockPcAppBridge(delayedInitial);
    const oldOffline = makeServer('srv-old', 'old-pc', 'offline');
    const localOnline = makeServer('srv-local', 'my-pc', 'online');
    const refreshServers1 = vi.fn();
    const onAutoSwitchServer1 = vi.fn();

    const h1 = mountHook({
      auth: defaultAuth,
      servers: [oldOffline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers: refreshServers1,
      onAutoSwitchServer: onAutoSwitchServer1,
    });

    await act(async () => {
      bridge1.emitChanged(makeStatus('srv-local', 'https://app.im.codes', { changeReason: 'bind' }));
      resolveInitial(makeStatus(null));
      await Promise.resolve();
    });
    expect(refreshServers1).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer1).not.toHaveBeenCalled();

    h1.rerender({
      auth: defaultAuth,
      servers: [oldOffline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers: refreshServers1,
      onAutoSwitchServer: onAutoSwitchServer1,
    });
    expect(onAutoSwitchServer1).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer1).toHaveBeenCalledWith(localOnline);
    h1.unmount();

    // Case 2: rejected initial getStatus() followed by live bind event
    clearMockPcAppBridge();
    const bridge2 = installMockPcAppBridge(Promise.reject(new Error('ipc_unavailable')));
    const refreshServers2 = vi.fn();
    const onAutoSwitchServer2 = vi.fn();
    const h2 = mountHook({
      auth: defaultAuth,
      servers: [oldOffline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers: refreshServers2,
      onAutoSwitchServer: onAutoSwitchServer2,
    });
    await act(async () => {
      await Promise.resolve();
      bridge2.emitChanged(makeStatus('srv-local', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    expect(refreshServers2).toHaveBeenCalledTimes(1);
    h2.rerender({
      auth: defaultAuth,
      servers: [oldOffline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers: refreshServers2,
      onAutoSwitchServer: onAutoSwitchServer2,
    });
    expect(onAutoSwitchServer2).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer2).toHaveBeenCalledWith(localOnline);
    h2.unmount();

    // Case 3: ordinary live status without changeReason='bind' arriving first keeps user's online selection
    clearMockPcAppBridge();
    const bridge3 = installMockPcAppBridge(new Promise<PcAppLocalNodeStatus>(() => {}));
    const otherOnline = makeServer('srv-other', 'other-pc', 'online');
    const onAutoSwitchServer3 = vi.fn();
    const h3 = mountHook({
      auth: defaultAuth,
      servers: [otherOnline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-other',
      refreshServers: vi.fn(),
      onAutoSwitchServer: onAutoSwitchServer3,
    });
    await act(async () => {
      bridge3.emitChanged(makeStatus('srv-local'));
      await Promise.resolve();
    });
    expect(onAutoSwitchServer3).not.toHaveBeenCalled();
    h3.unmount();
  });

  it('Rule B: switches once on initial load when saved server is offline and local bound server is online', async () => {
    installMockPcAppBridge(makeStatus('srv-local'));
    const oldOffline = makeServer('srv-old', 'old-pc', 'offline');
    const localOnline = makeServer('srv-local', 'my-pc', 'online');
    const onAutoSwitchServer = vi.fn();
    const refreshServers = vi.fn();

    const h = mountHook({
      auth: defaultAuth,
      servers: [oldOffline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(localOnline);

    h.getApi().notifyManualServerSelect();
    h.rerender({
      auth: defaultAuth,
      servers: [oldOffline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-old',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    h.unmount();
  });

  it('Rule B: selects localBoundServerId when selectedServerId is null (unless manualDashboard) or missing from servers', async () => {
    installMockPcAppBridge(makeStatus('srv-local'));
    const localSrv = makeServer('srv-local', 'my-pc', 'online');
    const onAutoSwitchServer = vi.fn();

    const h1 = mountHook({
      auth: defaultAuth,
      servers: [localSrv],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: null,
      manualDashboard: true,
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h1.unmount();

    const h2 = mountHook({
      auth: defaultAuth,
      servers: [localSrv],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-deleted',
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(localSrv);
    h2.unmount();
  });

  it('Rule B: does not yank away from an active online server on initial startup (even when local server is online or offline)', async () => {
    installMockPcAppBridge(makeStatus('srv-local'));
    const otherOnline = makeServer('srv-other', 'other-pc', 'online');
    const localOnline = makeServer('srv-local', 'my-pc', 'online');
    const localOffline = makeServer('srv-local', 'my-pc', 'offline');
    const onAutoSwitchServer = vi.fn();

    const h1 = mountHook({
      auth: defaultAuth,
      servers: [otherOnline, localOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-other',
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h1.unmount();

    const h2 = mountHook({
      auth: defaultAuth,
      servers: [otherOnline, localOffline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-other',
      refreshServers: vi.fn(),
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h2.unmount();
  });

  it('Rule C: manual server selection cancels pending bind retries and ignores unchanged onChanged events', async () => {
    const bridge = installMockPcAppBridge(makeStatus(null));
    const otherOnline = makeServer('srv-other', 'other-pc', 'online');
    const newLocal = makeServer('srv-new', 'new-pc', 'online');
    const refreshServers = vi.fn();
    const onAutoSwitchServer = vi.fn();

    const h = mountHook({
      auth: defaultAuth,
      servers: [otherOnline],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-other',
      refreshServers,
      onAutoSwitchServer,
    });
    await act(async () => {
      await Promise.resolve();
      bridge.emitChanged(makeStatus('srv-new', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    expect(refreshServers).toHaveBeenCalledTimes(1);

    h.getApi().notifyManualServerSelect();
    h.rerender({
      auth: defaultAuth,
      servers: [otherOnline, newLocal],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: 'srv-other',
      refreshServers,
      onAutoSwitchServer,
    });

    await act(async () => {
      bridge.emitChanged(makeStatus('srv-new', 'https://app.im.codes', { nodeId: '1234567890' }));
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });

    expect(refreshServers).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).not.toHaveBeenCalled();
    h.unmount();
  });

  it('ignores mismatched origins, matches normalized origins, and cleans up on account switch/unmount', async () => {
    const bridge = installMockPcAppBridge(makeStatus('srv-other-origin', 'https://app.imcodes.cn'));
    const srvOtherOrigin = makeServer('srv-other-origin', 'cn-pc', 'online');
    const srvMatch = makeServer('srv-match', 'intl-pc', 'online');
    const onAutoSwitchServer = vi.fn();
    const refreshServers = vi.fn();

    const h = mountHook({
      auth: { userId: 'u-1', baseUrl: 'https://app.im.codes' },
      servers: [srvOtherOrigin, srvMatch],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: null,
      refreshServers,
      onAutoSwitchServer,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(onAutoSwitchServer).not.toHaveBeenCalled();

    // Legacy PC App shell without changeReason still triggers Rule A on null -> id transition.
    await act(async () => {
      bridge.emitChanged(makeStatus('srv-match', 'HTTPS://APP.IM.CODES:443/'));
    });
    expect(onAutoSwitchServer).toHaveBeenCalledTimes(1);
    expect(onAutoSwitchServer).toHaveBeenCalledWith(srvMatch);

    // Account switch unsubscribes and cancels any pending retry timer.
    h.rerender({
      auth: { userId: 'u-2', baseUrl: 'https://app.im.codes' },
      servers: [],
      serversLoaded: true,
      serversSynced: true,
      isOwnedServerId: ownAll,
      selectedServerId: null,
      refreshServers,
      onAutoSwitchServer,
    });
    expect(bridge.unsubscribe).toHaveBeenCalled();

    await act(async () => {
      bridge.emitChanged(makeStatus('srv-pending', 'https://app.im.codes', { changeReason: 'bind' }));
    });
    h.unmount();
    const callsAtUnmount = refreshServers.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(refreshServers.mock.calls.length).toBe(callsAtUnmount);
  });
});
