import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
  type RemoteDesktopAccessMode,
  type RemoteDesktopStopOrigin,
} from '@shared/remote-desktop.js';
import {
  RemoteDesktopConnectionManager,
  remoteDesktopHostKey,
} from '../src/remote-desktop-connection-manager.js';
import * as api from '../src/api.js';
import {
  REMOTE_DESKTOP_CLIENT_ERROR,
  type RemoteDesktopClientHooks,
  type RemoteDesktopSnapshot,
} from '../src/remote-desktop-client.js';

function snapshot(
  patch: Partial<RemoteDesktopSnapshot> = {},
): RemoteDesktopSnapshot {
  return {
    state: REMOTE_DESKTOP_STATE.AUTHORIZING,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 0,
    inputEnabled: false,
    displays: [],
    layoutRevision: 1,
    stream: null,
    durationMs: 0,
    reconnectCount: 0,
    ...patch,
  };
}

class FakeConnectionClient {
  readonly startAttempts: number[] = [];
  readonly lifecycle: string[] = [];
  readonly input: string[] = [];
  readonly modes: RemoteDesktopAccessMode[] = [];
  readonly clipboardSyncCalls: boolean[] = [];
  readonly audioEnabledCalls: boolean[] = [];
  readonly stopOrigins: RemoteDesktopStopOrigin[] = [];
  private value = snapshot();

  constructor(private readonly hooks: RemoteDesktopClientHooks) {}

  current(): Readonly<RemoteDesktopSnapshot> { return this.value; }
  async start(reconnectAttempt = 0): Promise<void> { this.startAttempts.push(reconnectAttempt); }
  emit(patch: Partial<RemoteDesktopSnapshot>): void {
    this.value = snapshot({ ...this.value, ...patch });
    this.hooks.onSnapshot(this.value);
  }
  daemonReconnected(): void { this.hooks.onDaemonReconnected?.(); }
  setMode(mode: RemoteDesktopAccessMode): void { this.modes.push(mode); }
  selectDisplay(_displayId: string): boolean { return true; }
  setDisplayMode(_displayId: string, _width: number, _height: number): boolean { return true; }
  setDisplayScale(_displayId: string, _dpiScalePercent: number): boolean { return true; }
  requestUnlock(): boolean { return true; }
  async requestRemoteClipboard(): Promise<string | null> { return null; }
  acknowledgePresentedFrame(_frameWidth: number, _frameHeight: number): boolean { return true; }
  pointerMove(_x: number, _y: number): void { this.input.push('pointer_move'); }
  pointerButton(
    _button: 'left' | 'middle' | 'right' | 'back' | 'forward',
    _down: boolean,
    _x?: number,
    _y?: number,
  ): boolean { this.input.push('pointer_button'); return true; }
  pointerClick(
    _button: 'left' | 'middle' | 'right' | 'back' | 'forward',
    _x?: number,
    _y?: number,
  ): boolean { this.input.push('pointer_click'); return true; }
  wheel(_deltaX: number, _deltaY: number, _x?: number, _y?: number): boolean { this.input.push('wheel'); return true; }
  key(
    _code: string,
    _key: string,
    _down: boolean,
    _repeat: boolean,
    _modifiers: { control: boolean; alt: boolean },
  ): boolean { this.input.push('key'); return true; }
  tapChords(_chords: readonly (readonly { code: string; key: string }[])[]): boolean {
    this.input.push('tap_chords');
    return true;
  }
  text(_value: string): boolean { this.input.push('text'); return true; }
  setClipboardSync(enabled: boolean): boolean {
    this.clipboardSyncCalls.push(enabled);
    return true;
  }
  setAudioEnabled(enabled: boolean): boolean {
    this.audioEnabledCalls.push(enabled);
    this.value = snapshot({ ...this.value, audioEnabled: enabled });
    return true;
  }
  releaseAll(): void { this.lifecycle.push('release_all'); }
  releasePointerButtons(): void {}
  stop(origin: RemoteDesktopStopOrigin): void {
    this.stopOrigins.push(origin);
    this.lifecycle.push('release_all', 'stop');
  }
}

function setupManager(): {
  manager: RemoteDesktopConnectionManager;
  clients: FakeConnectionClient[];
  peerAllocations: { current: number };
} {
  const clients: FakeConnectionClient[] = [];
  const peerAllocations = { current: 0 };
  const manager = new RemoteDesktopConnectionManager({
    createClient: (_serverId, hooks) => {
      // Each RemoteDesktopClient is the sole object that can allocate a peer.
      peerAllocations.current += 1;
      const client = new FakeConnectionClient(hooks);
      clients.push(client);
      return client;
    },
  });
  return { manager, clients, peerAllocations };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteDesktopConnectionManager', () => {
  it('reuses one owner, start, and peer allocation when the same host is reopened', async () => {
    const { manager, clients, peerAllocations } = setupManager();
    const first = manager.connection({ serverId: 'endpoint-a', remoteDesktopHostId: 'host-1' });
    const reopened = manager.connection({ serverId: 'endpoint-a', remoteDesktopHostId: 'host-1' });
    await first.start();
    await reopened.start();

    expect(reopened).toBe(first);
    expect(peerAllocations.current).toBe(1);
    expect(clients[0].startAttempts).toEqual([0]);
  });

  it('uses canonical host identity and replaces a changed execution endpoint without overlap', async () => {
    const { manager, clients, peerAllocations } = setupManager();
    const first = manager.connection({
      serverId: 'endpoint-a',
      remoteDesktopHostId: 'host-canonical',
    });
    await first.start();
    const linkedEndpoint = manager.connection({
      serverId: 'endpoint-b',
      remoteDesktopHostId: 'host-canonical',
    });

    expect(first).toBe(linkedEndpoint);
    expect(first.serverId).toBe('endpoint-b');
    await linkedEndpoint.start();

    expect(peerAllocations.current).toBe(2);
    expect(clients).toHaveLength(2);
    expect(clients[0].startAttempts).toEqual([0]);
    expect(clients[0].lifecycle).toEqual(['release_all', 'stop']);
    expect(clients[0].stopOrigins).toEqual([
      REMOTE_DESKTOP_STOP_ORIGIN.EXECUTION_ENDPOINT_CHANGE,
    ]);
    expect(clients[1].startAttempts).toEqual([0]);
    expect(clients[1].lifecycle).toEqual([]);
    expect(remoteDesktopHostKey({ serverId: 'fallback' })).toBe('fallback');
  });

  it('survives presentation unmount and remount without renegotiating', async () => {
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    const firstSnapshots: RemoteDesktopSnapshot[] = [];
    const firstPresentation = {};
    const detachFirst = connection.subscribe(
      firstPresentation,
      (value) => { firstSnapshots.push(value); },
      { controlsInput: true },
    );
    await connection.start();
    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    });

    detachFirst();
    const remountedSnapshots: RemoteDesktopSnapshot[] = [];
    const detachRemounted = connection.subscribe(
      {},
      (value) => { remountedSnapshots.push(value); },
      { controlsInput: true },
    );
    await connection.start();

    expect(clients).toHaveLength(1);
    expect(clients[0].startAttempts).toEqual([0]);
    expect(clients[0].lifecycle).toEqual(['release_all']);
    expect(firstSnapshots.at(-1)?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
    expect(remountedSnapshots[0]?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
    detachRemounted();
  });

  it('reconnects one host in place while leaving sibling hosts untouched', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const first = manager.connection({ serverId: 'server-a' });
    const sibling = manager.connection({ serverId: 'server-b' });
    const observed: RemoteDesktopSnapshot[] = [];
    first.subscribe({}, (value) => observed.push(value));
    await first.start();
    await sibling.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
    });
    expect(observed.at(-1)).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      reconnectCount: 1,
    });

    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);

    expect(clients).toHaveLength(3);
    expect(clients[0].lifecycle).toEqual(['release_all', 'stop']);
    expect(clients[0].stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.MANAGER_RECONNECT]);
    expect(clients[1].lifecycle).toEqual([]);
    expect(clients[1].startAttempts).toEqual([0]);
    expect(clients[2].startAttempts).toEqual([1]);
    clients[0].emit({ state: REMOTE_DESKTOP_STATE.DIRECT });
    expect(observed.at(-1)?.state).toBe(REMOTE_DESKTOP_STATE.RECONNECTING);
    clients[2].emit({ state: REMOTE_DESKTOP_STATE.RELAYED });
    expect(observed.at(-1)?.state).toBe(REMOTE_DESKTOP_STATE.RELAYED);
  });

  it('honors server retry guidance for transient capability publication without retrying a disabled feature', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const transient = manager.connection({ serverId: 'server-transient' });
    await transient.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: true,
    });
    expect(transient.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      reconnectCount: 1,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].startAttempts).toEqual([1]);

    const disabled = manager.connection({ serverId: 'server-disabled' });
    await disabled.start();
    clients[2].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: false,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(disabled.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      retryable: false,
    });
    expect(clients).toHaveLength(3);
  });

  it('recovers a transient worker capability terminal with the bounded reconnect budget', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
    });

    expect(connection.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      reconnectCount: 1,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].startAttempts).toEqual([1]);
  });

  it('replaces a failed generation once and keeps the presentation subscription', async () => {
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    const observed: RemoteDesktopSnapshot[] = [];
    connection.subscribe({}, (value) => observed.push(value));
    await connection.start();

    connection.retry();
    connection.retry();

    expect(clients).toHaveLength(3);
    expect(clients[0].lifecycle).toEqual(['release_all', 'stop']);
    expect(clients[1].lifecycle).toEqual(['release_all', 'stop']);
    expect(clients[0].stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.MANAGER_RECONNECT]);
    expect(clients[1].stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.MANAGER_RECONNECT]);
    expect(clients[2].startAttempts).toEqual([1]);
    clients[1].emit({ state: REMOTE_DESKTOP_STATE.DIRECT });
    expect(observed.at(-1)?.state).toBe(REMOTE_DESKTOP_STATE.RECONNECTING);
    clients[2].emit({ state: REMOTE_DESKTOP_STATE.DIRECT });
    expect(observed.at(-1)?.state).toBe(REMOTE_DESKTOP_STATE.DIRECT);
  });

  it('starts a fresh bounded budget once when the exact signaling bridge reports a replacement daemon', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();
    const failed = {
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
    } as const;

    for (let attempt = 0; attempt < REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS; attempt++) {
      clients.at(-1)!.emit(failed);
      await vi.advanceTimersByTimeAsync(
        REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS * (2 ** attempt),
      );
    }
    clients.at(-1)!.emit(failed);
    const exhaustedClient = clients.at(-1)!;
    expect(connection.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.FAILED,
      reconnectCount: REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS,
    });

    exhaustedClient.daemonReconnected();

    expect(clients).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 2);
    expect(exhaustedClient.stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.MANAGER_RECONNECT]);
    expect(clients.at(-1)!.startAttempts).toEqual([1]);
    expect(connection.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      reconnectCount: 0,
    });

    // A late duplicate from the replaced client is generation-stale. The
    // current client's duplicate lifecycle frame is also a no-op while its
    // fresh attempt is already running.
    exhaustedClient.daemonReconnected();
    clients.at(-1)!.daemonReconnected();
    expect(clients).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 2);
  });

  it('preserves a live recovered route while resetting its old outage budget', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();
    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    clients[1].emit({ state: REMOTE_DESKTOP_STATE.DIRECT, inputEnabled: true });
    expect(connection.current().reconnectCount).toBe(1);

    clients[1].daemonReconnected();

    expect(clients).toHaveLength(2);
    expect(clients[1].stopOrigins).toEqual([]);
    expect(connection.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      reconnectCount: 0,
    });
  });

  it('waits for a hidden page to be seen instead of spending the retry budget', async () => {
    // A hidden page never presents a frame, so the Server times every attempt
    // out: retrying there only burned the budget and left a background tab
    // "failed" by the time anyone came back to it.
    vi.useFakeTimers();
    let visible = false;
    const listeners = new Set<() => void>();
    const clients: FakeConnectionClient[] = [];
    const manager = new RemoteDesktopConnectionManager({
      createClient: (_serverId, hooks) => {
        const client = new FakeConnectionClient(hooks);
        clients.push(client);
        return client;
      },
      visibility: {
        isVisible: () => visible,
        onVisible: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS * 16);
    expect(clients).toHaveLength(1);
    expect(connection.current()).toMatchObject({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      reconnectCount: 0,
    });
    expect(listeners.size).toBe(1);

    visible = true;
    for (const listener of [...listeners]) listener();

    expect(clients).toHaveLength(2);
    expect(clients[0].stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.MANAGER_RECONNECT]);
    expect(clients[1].startAttempts).toEqual([1]);
    expect(connection.current()).toMatchObject({ reconnectCount: 0 });
    // Seen once is enough: nothing stays subscribed.
    expect(listeners.size).toBe(0);
  });

  it('stops waiting for the page when the connection is closed meanwhile', async () => {
    const listeners = new Set<() => void>();
    const clients: FakeConnectionClient[] = [];
    const manager = new RemoteDesktopConnectionManager({
      createClient: (_serverId, hooks) => {
        const client = new FakeConnectionClient(hooks);
        clients.push(client);
        return client;
      },
      visibility: {
        isVisible: () => false,
        onVisible: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();
    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    });
    expect(listeners.size).toBe(1);

    manager.stop('server-a', REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);

    expect(listeners.size).toBe(0);
    expect(clients).toHaveLength(1);
  });

  it('native resume revives only an exhausted reconnectable failure', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();
    for (let attempt = 0; attempt < REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS; attempt++) {
      clients.at(-1)!.emit({
        state: REMOTE_DESKTOP_STATE.FAILED,
        terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
      });
      await vi.advanceTimersByTimeAsync(
        REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS * (2 ** attempt),
      );
    }
    clients.at(-1)!.emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    });

    manager.resumeExhaustedConnections();
    manager.resumeExhaustedConnections();

    expect(clients).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 2);
    expect(clients.at(-1)!.startAttempts).toEqual([1]);

    clients.at(-1)!.emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
    });
    manager.resumeExhaustedConnections();
    expect(clients).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 2);
  });

  it('releases held input exactly before presentation ownership moves', () => {
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    const firstPresentation = {};
    const secondPresentation = {};
    const detachFirst = connection.subscribe(firstPresentation, () => {}, {
      controlsInput: true,
    });

    const detachSecond = connection.subscribe(secondPresentation, () => {}, {
      controlsInput: true,
    });
    expect(clients[0].lifecycle).toEqual(['release_all']);

    detachFirst();
    expect(clients[0].lifecycle).toEqual(['release_all']);
    detachSecond();
    expect(clients[0].lifecycle).toEqual(['release_all', 'release_all']);
  });

  it('rejects background-tab input through presentation-scoped handles', () => {
    const { manager, clients } = setupManager();
    const firstPresentation = {};
    const secondPresentation = {};
    const first = manager.presentation({ serverId: 'server-a' }, firstPresentation);
    const second = manager.presentation({ serverId: 'server-a' }, secondPresentation);
    const detachFirst = first.subscribe(firstPresentation, () => {}, { controlsInput: true });
    first.pointerMove(0.1, 0.2);
    const detachSecond = second.subscribe(secondPresentation, () => {}, { controlsInput: true });

    first.pointerMove(0.3, 0.4);
    expect(first.text('hidden')).toBe(false);
    expect(first.tapChords([[{ code: 'Home', key: 'Home' }]])).toBe(false);
    expect(second.text('active')).toBe(true);
    expect(second.tapChords([[{ code: 'Home', key: 'Home' }]])).toBe(true);
    expect(clients[0].input).toEqual(['pointer_move', 'text', 'tap_chords']);
    expect(clients[0].lifecycle).toEqual(['release_all']);

    detachFirst();
    detachSecond();
  });

  it('releases the active input ledger once before a workspace tab switch', () => {
    const { manager, clients } = setupManager();
    const presentation = {};
    const connection = manager.presentation({ serverId: 'server-a' }, presentation);
    const detach = connection.subscribe(presentation, () => {}, { controlsInput: true });

    manager.releaseInput('server-a');
    detach();

    expect(clients[0].lifecycle).toEqual(['release_all']);
    expect(connection.text('background')).toBe(false);
  });

  it('owns exact release_all and Stop cleanup for each host', async () => {
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();

    connection.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    connection.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    manager.stop({ serverId: 'server-a' }, REMOTE_DESKTOP_STOP_ORIGIN.WALL_CLOSE);

    expect(clients[0].lifecycle).toEqual(['release_all', 'stop']);
    expect(clients[0].stopOrigins).toEqual([REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE]);
    expect(manager.connection({ serverId: 'server-a' })).not.toBe(connection);
    expect(clients).toHaveLength(2);
  });

  it('publishes connection summaries and exposes idempotent pause/resume controls', () => {
    const { manager, clients } = setupManager();
    const updates: number[] = [];
    const unsubscribe = manager.subscribe((connections) => updates.push(connections.length));
    manager.connection({ serverId: 'server-a' });
    expect(manager.listConnections()).toHaveLength(1);
    manager.pause('server-a');
    manager.resume('server-a');
    expect(clients[0].modes).toEqual([REMOTE_DESKTOP_ACCESS_MODE.VIEW, REMOTE_DESKTOP_ACCESS_MODE.CONTROL]);
    manager.stop('server-a', REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    expect(manager.listConnections()).toHaveLength(0);
    expect(updates).toEqual([0, 1, 0]);
    unsubscribe();
  });

  it('treats webrtc_unavailable as terminal and never schedules auto-reconnect', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    const states: string[] = [];
    const detach = connection.subscribe({}, (snap) => states.push(snap.state));
    await connection.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE,
      retryable: false,
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(clients).toHaveLength(1);
    expect(states.at(-1)).toBe(REMOTE_DESKTOP_STATE.FAILED);
    expect(states).not.toContain(REMOTE_DESKTOP_STATE.RECONNECTING);
    detach();
    vi.useRealTimers();
  });

  it('scopes clipboard sync preferences and passive updates strictly to the controlling presentation and preserves monotonic IDs across client rebuilds', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const presA = {};
    const presB = {};
    const connA = manager.presentation({ serverId: 'server-a' }, presA);
    const connB = manager.presentation({ serverId: 'server-a' }, presB);
    const snapsA: RemoteDesktopSnapshot[] = [];
    const snapsB: RemoteDesktopSnapshot[] = [];

    const detachA = connA.subscribe(presA, (snap) => snapsA.push(snap), { controlsInput: true });
    const detachB = connB.subscribe(presB, (snap) => snapsB.push(snap), { controlsInput: false });
    await connA.start();

    expect(connA.setClipboardSync?.(true)).toBe(true);
    // Passive viewer B saving false must not overwrite controller A's live setting.
    expect(connB.setClipboardSync?.(false)).toBe(false);
    expect(clients[0].clipboardSyncCalls).toEqual([true]);

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      inputEnabled: true,
      remoteClipboardUpdate: { id: 1, text: 'from remote to A', inputEpoch: 1 },
    });
    expect(snapsA.at(-1)?.inputEnabled).toBe(true);
    expect(snapsA.at(-1)?.remoteClipboardUpdate).toEqual({
      id: 1,
      text: 'from remote to A',
      inputEpoch: 1,
      connectionGeneration: 1,
    });
    expect(snapsB.at(-1)?.inputEnabled).toBe(false);
    expect(snapsB.at(-1)?.remoteClipboardUpdate).toBeUndefined();

    // Switching control to B restores B's saved false preference and stops delivering to A.
    const detachBControl = connB.subscribe(presB, (snap) => snapsB.push(snap), { controlsInput: true });
    expect(clients[0].clipboardSyncCalls).toEqual([true, false]);
    expect(snapsA.at(-1)?.inputEnabled).toBe(false);
    expect(snapsA.at(-1)?.remoteClipboardUpdate).toBeUndefined();

    // Turning B back ON and rebuilding the client preserves preference and monotonically increments IDs even though new client starts at 1.
    expect(connB.setClipboardSync?.(true)).toBe(true);
    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED,
      inputEnabled: false,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].clipboardSyncCalls).toEqual([true]);

    clients[1].emit({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      inputEnabled: true,
      remoteClipboardUpdate: { id: 1, text: 'after reconnect', inputEpoch: 1 },
    });
    expect(snapsB.at(-1)?.remoteClipboardUpdate).toEqual({
      id: 2,
      text: 'after reconnect',
      inputEpoch: 1,
      connectionGeneration: 2,
    });
    expect(snapsA.at(-1)?.remoteClipboardUpdate).toBeUndefined();

    detachA();
    detachB();
    detachBControl();
    vi.useRealTimers();
  });

  it('forwards setAudioEnabled in view mode, preserves it across reconnect, and mutes when last listener detaches', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const presViewer = { id: 'viewer' };
    const presController = { id: 'controller' };
    const connViewer = manager.presentation({ serverId: 'server-1' }, presViewer);
    const connController = manager.presentation({ serverId: 'server-1' }, presController);

    const detachController = connController.subscribe(presController, () => {}, { controlsInput: true });
    const detachViewer = connViewer.subscribe(presViewer, () => {});
    await connController.start();

    // Viewer without controlsInput can still toggle audio on and off.
    expect(connViewer.setAudioEnabled?.(true)).toBe(true);
    expect(clients[0].audioEnabledCalls).toEqual([true]);

    // Reconnect re-applies active audio preference.
    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED,
      inputEnabled: false,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].audioEnabledCalls).toEqual([true]);

    // Unsubscribing non-audio presentation leaves audio active; unsubscribing listener mutes it.
    detachController();
    expect(clients[1].audioEnabledCalls).toEqual([true]);
    detachViewer();
    expect(clients[1].audioEnabledCalls).toEqual([true, false]);

    // Re-subscribing the same presentation on the same host (e.g. inputActive focus transition)
    // automatically restores its stored audio preference without user toggling again.
    const reattachViewer = connViewer.subscribe(presViewer, () => {});
    expect(clients[1].audioEnabledCalls).toEqual([true, false, true]);
    reattachViewer();

    vi.useRealTimers();
  });

  it('preserves 2-arg createClient arity when accountUserId is omitted and forwards explicit null or companion userId when set', () => {
    const createClientArgs: unknown[][] = [];
    const manager = new RemoteDesktopConnectionManager({
      createClient: (...args: unknown[]) => {
        createClientArgs.push(args);
        return new FakeConnectionClient(args[1] as ConstructorParameters<typeof FakeConnectionClient>[0]);
      },
    });

    manager.connection({ serverId: 'server-single' });
    manager.connection({ serverId: 'server-primary', accountUserId: null });
    manager.connection({ serverId: 'server-comp', accountUserId: 'usr-comp' });

    expect(createClientArgs[0]).toHaveLength(2);
    expect(createClientArgs[1]).toHaveLength(3);
    expect(createClientArgs[1]?.[2]).toEqual({ accountUserId: null });
    expect(createClientArgs[2]).toHaveLength(3);
    expect(createClientArgs[2]?.[2]).toEqual({ accountUserId: 'usr-comp' });
  });

  it('auto-reconnects on wire peer_failed (including media stall subReason) and halts on true media_unavailable', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();
    const connection = manager.connection({ serverId: 'server-a' });
    await connection.start();

    clients[0].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    });
    expect(connection.current().state).toBe(REMOTE_DESKTOP_STATE.RECONNECTING);
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS);
    expect(clients).toHaveLength(2);

    clients[1].emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.MEDIA_UNAVAILABLE,
    });
    expect(connection.current().state).toBe(REMOTE_DESKTOP_STATE.FAILED);
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_MAX_MS);
    expect(clients).toHaveLength(2);
    vi.useRealTimers();
  });

  it('isolates distinct companion accountUserId in hostKey, normalizes undefined vs null, and resets reconnectCount on endpoint change (RD-P1-5)', async () => {
    vi.useFakeTimers();
    const { manager, clients } = setupManager();

    // Cross-account isolation on the same serverId / remoteDesktopHostId.
    const keyPrimary = remoteDesktopHostKey({ serverId: 's1' });
    const keyNull = remoteDesktopHostKey({ serverId: 's1', accountUserId: null });
    const keyBlank = remoteDesktopHostKey({ serverId: 's1', accountUserId: '   ' });
    const keyA = remoteDesktopHostKey({ serverId: 's1', accountUserId: 'user-A' });
    const keyB = remoteDesktopHostKey({ serverId: 's1', accountUserId: 'user-B' });
    expect(keyPrimary).toBe('s1');
    expect(keyNull).toBe('s1');
    expect(keyBlank).toBe('s1');
    expect(keyA).not.toBe(keyPrimary);
    expect(keyB).not.toBe(keyPrimary);
    expect(keyA).not.toBe(keyB);

    const connA = manager.connection({ serverId: 's1', accountUserId: 'user-A' });
    const connB = manager.connection({ serverId: 's1', accountUserId: 'user-B' });
    expect(connA).not.toBe(connB);
    expect(clients).toHaveLength(2);
    expect(clients[0].stopOrigins).toEqual([]);

    // undefined vs null on primary host must NOT trigger a spurious endpoint replacement.
    const connUndef = manager.connection({ serverId: 's-norm' });
    const connNull = manager.connection({ serverId: 's-norm', accountUserId: null });
    expect(connUndef).toBe(connNull);
    expect(clients).toHaveLength(3);
    expect(clients[2].stopOrigins).toEqual([]);

    // replaceExecutionEndpoint must reset reconnectCount so the new endpoint gets a fresh retry budget.
    const connHost = manager.connection({ serverId: 'ep-1', remoteDesktopHostId: 'host-shared' });
    await connHost.start();
    const ep1Client = clients[3];
    ep1Client.emit({
      state: REMOTE_DESKTOP_STATE.FAILED,
      terminalReason: REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED,
    });
    expect(connHost.current().reconnectCount).toBe(1);

    const connHostMoved = manager.connection({ serverId: 'ep-2', remoteDesktopHostId: 'host-shared' });
    expect(connHostMoved).toBe(connHost);
    expect(connHostMoved.current().reconnectCount).toBe(0);
    vi.useRealTimers();
  });

  it('pins default-factory ticket fetches to normalized accountUserId even when dynamic owner map points elsewhere (RD-P1-5)', async () => {
    const seenAuth: Array<string | null> = [];
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenAuth.push(new Headers(init?.headers).get('Authorization'));
      return new Response(JSON.stringify({ ticket: `ticket-${seenAuth.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const prevWebSocket = globalThis.WebSocket;
    const prevRTCPeerConnection = globalThis.RTCPeerConnection;
    class StubWs {
      static OPEN = 1;
      readyState = 1;
      addEventListener(type: string, cb: () => void) {
        if (type === 'open') queueMicrotask(cb);
      }
      removeEventListener() {}
      send() {}
      close() {}
    }
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', StubWs);
    vi.stubGlobal('RTCPeerConnection', class {});
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');
    api.setCompanionTokenEntries([
      { userId: 'user-B', token: 'tok-B', expiresAt: Date.now() + 3_600_000 },
    ]);
    api.setCompanionControlledNodeOwners([['srv-dyn', 'user-B']]);

    const manager = new RemoteDesktopConnectionManager();
    try {
      // Primary omitted accountUserId must fetch with primary creds (null), NOT dynamic owner user-B.
      const primaryConn = manager.connection({ serverId: 'srv-dyn' });
      await primaryConn.start();
      expect(seenAuth).toEqual([null]);

      // Explicit null must reuse the exact same primary connection without switching to user-B.
      const primaryNullConn = manager.connection({ serverId: 'srv-dyn', accountUserId: null });
      expect(primaryNullConn).toBe(primaryConn);
      expect(seenAuth).toEqual([null]);

      // Companion with surrounding whitespace must isolate key and fetch with trimmed user-B token.
      const compConn = manager.connection({ serverId: 'srv-dyn', accountUserId: '  user-B  ' });
      expect(compConn).not.toBe(primaryConn);
      await compConn.start();
      expect(seenAuth).toEqual([null, 'Bearer tok-B']);

      // Retry / reconnect on companion keeps trimmed user-B token.
      compConn.retry();
      await vi.waitFor(() => expect(seenAuth).toHaveLength(3));
      expect(seenAuth[2]).toBe('Bearer tok-B');

      manager.stopAll(REMOTE_DESKTOP_STOP_ORIGIN.WORKSPACE_CLOSE);
    } finally {
      api.clearCompanionAccountState();
      vi.stubGlobal('WebSocket', prevWebSocket);
      vi.stubGlobal('RTCPeerConnection', prevRTCPeerConnection);
      vi.unstubAllGlobals();
    }
  });
});
