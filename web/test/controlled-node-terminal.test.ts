/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
  decodeMachineTerminalBytes,
  type MachineTerminalDaemonMessage,
} from '@shared/machine-terminal.js';
import {
  canOpenMachineTerminal,
  canReattachMachineTerminal,
  chunkMachineTerminalInput,
  clampMachineTerminalDims,
  clearMachineTerminalRecoveryClue,
  createMachineTerminalId,
  hasMachineTerminalCapability,
  isValidMachineTerminalShell,
  readMachineTerminalLastShell,
  readMachineTerminalRecoveryClue,
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
  resolveMachineTerminalDisabledReason,
  writeMachineTerminalLastShell,
  writeMachineTerminalRecoveryClue,
} from '../src/controlled-node-terminal.js';
import {
  clearPendingMachineTerminalCloseDeliverers,
  registerAppWsForPendingMachineTerminalCloses,
  type PendingCloseWsLike,
} from '../src/machine-terminal-close-deliverer.js';
import {
  buildMachineTerminalWindowUrl,
  readMachineTerminalWindowParams,
} from '../src/machine-terminal-window.js';
import { WsClient } from '../src/ws-client.js';
import { resetRefreshStateForTesting } from '../src/api.js';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  url: string;
  send = vi.fn();
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners[type] ??= [];
    this.listeners[type].push(fn);
  }

  close(code?: number, reason?: string) {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code, reason });
  }

  emit(type: string, data?: unknown) {
    if (type === 'open') this.readyState = MockWebSocket.OPEN;
    if (type === 'close') this.readyState = MockWebSocket.CLOSED;
    for (const fn of this.listeners[type] ?? []) fn(data);
  }
}

const flushAsync = () => new Promise<void>((r) => setTimeout(r, 0));

describe('controlled-node-terminal helpers', () => {
  it('checks eligibility by capability, online status, execEnabled, and accessRole', () => {
    const base = {
      online: true,
      execEnabled: true,
      accessRole: 'owner' as const,
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    };
    expect(hasMachineTerminalCapability(base.capabilities)).toBe(true);
    expect(hasMachineTerminalCapability(['remote_desktop'])).toBe(false);
    expect(canOpenMachineTerminal(base)).toBe(true);
    expect(canOpenMachineTerminal({ ...base, accessRole: 'participant' })).toBe(true);
    expect(canOpenMachineTerminal({ ...base, accessRole: 'viewer' })).toBe(false);
    expect(canOpenMachineTerminal({ ...base, online: false })).toBe(false);
    expect(canOpenMachineTerminal({ ...base, execEnabled: false })).toBe(false);
    expect(canOpenMachineTerminal({ ...base, capabilities: [] })).toBe(false);
  });

  it('resolves clear disabled reasons in priority order', () => {
    const t = (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key;
    expect(resolveMachineTerminalDisabledReason({
      online: false,
      execEnabled: true,
      workerRefresh: { phase: 'started', recordedAt: Date.now() },
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    }, t)).toBe('Updating / Restarting…');

    expect(resolveMachineTerminalDisabledReason({
      online: false,
      execEnabled: true,
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    }, t)).toBe('Offline');

    expect(resolveMachineTerminalDisabledReason({
      online: true,
      execEnabled: false,
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    }, t)).toBe('Exec disabled');

    expect(resolveMachineTerminalDisabledReason({
      online: true,
      execEnabled: true,
      accessRole: 'viewer',
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    }, t)).toBe('Viewers cannot open interactive terminals');

    expect(resolveMachineTerminalDisabledReason({
      online: true,
      execEnabled: true,
      accessRole: 'owner',
      capabilities: [],
    }, t)).toBe('Interactive terminal requires a newer edge daemon (machine.terminal.v1)');
  });

  it('clamps terminal dimensions and validates shells & ids', () => {
    expect(clampMachineTerminalDims(0, -10)).toEqual({
      cols: MACHINE_TERMINAL_LIMITS.MIN_COLS,
      rows: MACHINE_TERMINAL_LIMITS.MIN_ROWS,
    });
    expect(clampMachineTerminalDims(999, 999)).toEqual({
      cols: MACHINE_TERMINAL_LIMITS.MAX_COLS,
      rows: MACHINE_TERMINAL_LIMITS.MAX_ROWS,
    });
    expect(clampMachineTerminalDims(Number.NaN, 30.8)).toEqual({ cols: 80, rows: 30 });
    expect(isValidMachineTerminalShell('bash')).toBe(true);
    expect(isValidMachineTerminalShell('zsh')).toBe(true);
    expect(isValidMachineTerminalShell('fish')).toBe(false);
    expect(createMachineTerminalId()).toMatch(/^mt_/);
  });

  it('chunks large UTF-8 input cleanly without exceeding MAX_INPUT_BYTES', () => {
    expect(chunkMachineTerminalInput('')).toEqual([]);
    const payload = 'é'.repeat(MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES + 200);
    const chunks = chunkMachineTerminalInput(payload);
    expect(chunks.length).toBeGreaterThan(1);
    const reconstructed = new Uint8Array(
      chunks.flatMap((b64) => {
        const raw = decodeMachineTerminalBytes(b64);
        expect(raw.byteLength).toBeLessThanOrEqual(MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES);
        return Array.from(raw);
      }),
    );
    expect(new TextDecoder().decode(reconstructed)).toBe(payload);
  });

  it('builds and parses detached window URL query params', () => {
    const url = buildMachineTerminalWindowUrl('srv_node_1', { shell: 'zsh', accountUserId: 'usr_companion_2' }, 'https://app.im.codes/app?foo=1');
    expect(url).toBe('https://app.im.codes/app?machineTerminal=srv_node_1&machineTerminalShell=zsh&machineTerminalAccount=usr_companion_2');
    const parsed = readMachineTerminalWindowParams(new URL(url).search);
    expect(parsed).toEqual({ serverId: 'srv_node_1', shell: 'zsh', accountUserId: 'usr_companion_2' });

    const primaryUrl = buildMachineTerminalWindowUrl('srv_node_1', { shell: 'default', accountUserId: null }, 'https://app.im.codes/');
    expect(primaryUrl).toBe('https://app.im.codes/?machineTerminal=srv_node_1');

    const invalidShellParsed = readMachineTerminalWindowParams('?machineTerminal=srv_node_1&machineTerminalShell=invalid');
    expect(invalidShellParsed).toEqual({ serverId: 'srv_node_1' });

    expect(readMachineTerminalWindowParams('?machineTerminal=../bad')).toBeNull();
    expect(() => buildMachineTerminalWindowUrl('bad id', {}, 'https://app.im.codes/')).toThrow('invalid_machine_terminal_server_id');
  });
});

describe('WsClient machine terminal transport', () => {
  let lastWs: MockWebSocket | null = null;
  const cleanups: Array<() => void> = [];
  const trackClient = (client: WsClient): WsClient => {
    cleanups.push(() => client.disconnect());
    return client;
  };
  const trackUnsub = (unsub: () => void): (() => void) => {
    cleanups.push(unsub);
    return unsub;
  };

  beforeEach(() => {
    lastWs = null;
    vi.stubGlobal('WebSocket', class extends MockWebSocket {
      constructor(url: string) {
        super(url);
        lastWs = this;
      }
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: 'test-ticket' }),
    }));
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    resetRefreshStateForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens, chunks input, dedupes resize, closes, and routes daemon events', async () => {
    const client = trackClient(new WsClient('http://localhost:8787', 'srv-1'));
    expect(client.openMachineTerminal({ terminalId: 'mt_1', cols: 80, rows: 24 })).toBe(false);

    client.connect();
    await flushAsync();
    lastWs!.emit('open');

    const events: MachineTerminalDaemonMessage[] = [];
    const unsub = trackUnsub(client.onMachineTerminalEvent('mt_1', (msg) => events.push(msg)));

    expect(client.openMachineTerminal({
      terminalId: 'mt_1',
      cols: 600,
      rows: 300,
      shell: 'bash',
      requestId: 'req_1',
    })).toBe(true);

    expect(JSON.parse(lastWs!.send.mock.calls[0][0] as string)).toEqual({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_1',
      cols: MACHINE_TERMINAL_LIMITS.MAX_COLS,
      rows: MACHINE_TERMINAL_LIMITS.MAX_ROWS,
      shell: 'bash',
      requestId: 'req_1',
    });

    // Duplicate resize matching open dims is suppressed
    client.sendMachineTerminalResize('mt_1', MACHINE_TERMINAL_LIMITS.MAX_COLS, MACHINE_TERMINAL_LIMITS.MAX_ROWS);
    expect(lastWs!.send).toHaveBeenCalledTimes(1);

    // Changed resize is sent clamped
    client.sendMachineTerminalResize('mt_1', 120, 40);
    expect(lastWs!.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(lastWs!.send.mock.calls[1][0] as string)).toEqual({
      type: MACHINE_TERMINAL_MSG.RESIZE,
      terminalId: 'mt_1',
      cols: 120,
      rows: 40,
    });

    // Large input gets chunked cleanly
    const bigInput = 'a'.repeat(MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES + 10);
    expect(client.sendMachineTerminalInput('mt_1', bigInput)).toBe(true);
    expect(lastWs!.send).toHaveBeenCalledTimes(4);

    // Correlates requestId-only error back to mt_1 handler
    lastWs!.emit('message', {
      data: JSON.stringify({
        type: MACHINE_TERMINAL_MSG.ERROR,
        requestId: 'req_1',
        code: MACHINE_TERMINAL_ERROR.BUSY,
      }),
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      code: MACHINE_TERMINAL_ERROR.BUSY,
    });

    // Close works even if socket stays OPEN, and resets resize dedupe cache
    expect(client.closeMachineTerminal('mt_1', 'user_closed')).toBe(true);
    expect(JSON.parse(lastWs!.send.mock.calls[4][0] as string)).toEqual({
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'mt_1',
      reason: 'user_closed',
    });

    unsub();
    client.disconnect();
  });

  it('dispatches connect_error when ws-ticket fails with 401 or 403 so terminals do not hang in connecting', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(
      JSON.stringify({ error: 'unauthorized' }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    )));
    const client = trackClient(new WsClient('http://localhost:8787', 'srv-1'));
    const events: Array<{ type: string; event?: string; reason?: string }> = [];
    const unsub = trackUnsub(client.onSessionMessage('*', (msg) => {
      if (msg.type === 'session.event') events.push(msg);
    }));
    try {
      client.connect();
      for (let i = 0; i < 20; i++) {
        if (events.some((e) => e.event === 'connect_error' && e.reason === 'ws_auth_401')) break;
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(events.some((e) => e.event === 'connect_error' && e.reason === 'ws_auth_401')).toBe(true);
    } finally {
      unsub();
      client.disconnect();
      resetRefreshStateForTesting();
    }

    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(
      JSON.stringify({ error: 'forbidden' }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )));
    const client403 = trackClient(new WsClient('http://localhost:8787', 'srv-2'));
    const events403: Array<{ type: string; event?: string; reason?: string }> = [];
    const unsub403 = trackUnsub(client403.onSessionMessage('*', (msg) => {
      if (msg.type === 'session.event') events403.push(msg);
    }));
    try {
      client403.connect();
      await vi.advanceTimersByTimeAsync(10);
      expect(events403.some((e) => e.event === 'connect_error' && e.reason === 'ws_auth_403')).toBe(true);
    } finally {
      unsub403();
      client403.disconnect();
      resetRefreshStateForTesting();
    }
  });

  it('aborts and clears in-flight shared auth refresh on teardown so delayed refresh cannot leak across tests', async () => {
    vi.useFakeTimers();
    let refreshCalls = 0;
    const refreshSignals: Array<AbortSignal | undefined> = [];
    let resolveStaleRefresh!: (res: Response) => void;
    const staleRefreshPromise = new Promise<Response>((resolve) => {
      resolveStaleRefresh = resolve;
    });

    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        refreshSignals.push(init?.signal ?? undefined);
        if (refreshCalls === 1) {
          return staleRefreshPromise;
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const client1 = trackClient(new WsClient('http://localhost:8787', 'srv-leak-1'));
    client1.connect();
    await vi.advanceTimersByTimeAsync(10);
    expect(refreshCalls).toBe(1);
    expect(refreshSignals[0]?.aborted).toBe(false);

    // Disconnecting only aborts caller wait; resetRefreshStateForTesting aborts the shared HTTP refresh and rotates epoch.
    client1.disconnect();
    expect(refreshSignals[0]?.aborted).toBe(false);
    resetRefreshStateForTesting();
    expect(refreshSignals[0]?.aborted).toBe(true);

    // Even if the stale delayed refresh later settles OK, a new test client starts its own fresh refresh and fails cleanly.
    resolveStaleRefresh(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await Promise.resolve();

    const client2 = trackClient(new WsClient('http://localhost:8787', 'srv-leak-2'));
    const events2: Array<{ type: string; event?: string; reason?: string }> = [];
    const unsub2 = trackUnsub(client2.onSessionMessage('*', (msg) => {
      if (msg.type === 'session.event') events2.push(msg);
    }));
    try {
      client2.connect();
      for (let i = 0; i < 20; i++) {
        if (events2.some((e) => e.event === 'connect_error' && e.reason === 'ws_auth_401')) break;
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(refreshCalls).toBeGreaterThan(1);
      expect(events2.some((e) => e.event === 'connect_error' && e.reason === 'ws_auth_401')).toBe(true);
    } finally {
      unsub2();
      client2.disconnect();
      resetRefreshStateForTesting();
    }
  });

  it('queues offline closeMachineTerminal intents and flushes on WS open, and forwards resumable flag when requested', async () => {
    const client = trackClient(new WsClient('http://localhost:8787', 'srv-q'));
    // Offline close is queued (returns false) and flushed when WS connects
    expect(client.closeMachineTerminal('trm_off_1', 'panel_closed')).toBe(false);

    client.connect();
    await flushAsync();
    lastWs!.emit('open');

    expect(lastWs!.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(lastWs!.send.mock.calls[0][0] as string)).toEqual({
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'trm_off_1',
      reason: 'panel_closed',
    });

    expect(client.openMachineTerminal({
      terminalId: 'mt_res_1',
      cols: 80,
      rows: 24,
      resumable: true,
    })).toBe(true);
    expect(JSON.parse(lastWs!.send.mock.calls[1][0] as string)).toEqual({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_res_1',
      cols: 80,
      rows: 24,
      resumable: true,
    });

    client.disconnect();
  });

  it('restores saved primary cursor and active screen cleanly in real xterm.js after alternate-screen TUI exit', async () => {
    const writeTerm = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));

    const orig = new Terminal({ cols: 60, rows: 12, convertEol: true, allowProposedApi: true });
    await writeTerm(orig, 'primary-before\r\n\x1b[33;1m$ \x1b[4;10H');
    await writeTerm(orig, '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[1;1HTOP BAR\x1b[6;15HITEM');

    // Exact restore sequence emitted by TerminalScreen::serialize_restore_ansi_bounded:
    // primary rows -> saved_primary attrs+cursor -> ?1049h\x1b[2J\x1b[H -> alt rows -> final cursor
    const restored = new Terminal({ cols: 60, rows: 12, convertEol: true, allowProposedApi: true });
    const snapshotAnsi = [
      'primary-before\r\n\x1b[33;1m$ ',
      '\r\n'.repeat(10),
      '\x1b[33;1m\x1b[4;10H',
      '\x1b[?1049h\x1b[2J\x1b[H\x1b[0m',
      'TOP BAR\r\n\r\n\r\n\r\n\r\n              ITEM',
      '\x1b[?25l\x1b[6;19H',
    ].join('');
    await writeTerm(restored, snapshotAnsi);

    expect(restored.buffer.active.type).toBe('alternate');
    expect(restored.buffer.active.cursorY).toBe(orig.buffer.active.cursorY);
    expect(restored.buffer.active.cursorX).toBe(orig.buffer.active.cursorX);
    expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe('TOP BAR');

    // Exit alternate screen & continue typing on primary shell prompt
    await writeTerm(orig, '\x1b[?1049l\x1b[?25hls');
    await writeTerm(restored, '\x1b[?1049l\x1b[?25hls');

    expect(restored.buffer.active.type).toBe('normal');
    expect(restored.buffer.active.cursorY).toBe(orig.buffer.active.cursorY);
    expect(restored.buffer.active.cursorX).toBe(orig.buffer.active.cursorX);
    expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe('primary-before');
    expect(restored.buffer.active.getLine(3)?.translateToString(true)).toBe('         ls');

    orig.dispose();
    restored.dispose();
  });

  it('queues closeMachineTerminal on probing/unconnected WS, avoids duplicate CLOSE via WsClient flush, and drains cross-server pending closes on App WS within same account only', async () => {
    window.sessionStorage.clear();
    clearPendingMachineTerminalCloseDeliverers();

    // 1. Disconnected/dropped WS (CONNECTING before 'open') must queue offline and avoid duplicate CLOSE on open
    const client = trackClient(new WsClient('http://localhost:8787', 'srv-probe'));
    client.connect();
    await flushAsync();
    // WebSocket is now in CONNECTING/pre-open state (_connected === false)
    expect(client.connected).toBe(false);
    expect(client.closeMachineTerminal('trm_probe_1', 'panel_closed')).toBe(false);

    lastWs!.emit('open');
    const closeCalls = lastWs!.send.mock.calls.filter((c) => {
      const p = JSON.parse(String(c[0])) as { type?: string };
      return p.type === MACHINE_TERMINAL_MSG.CLOSE;
    });
    expect(closeCalls).toHaveLength(1);
    expect(client.consumeFlushedMachineTerminalCloseIds()).toEqual(['trm_probe_1']);
    expect(client.consumeFlushedMachineTerminalCloseIds()).toEqual([]);
    client.disconnect();

    // 2. App-level out-of-panel delivery: isolated per account, flushes same server directly
    // and uses bounded transient client for other servers of the same account
    const scopeA = resolveMachineTerminalAccountScope(null, 'usr-a');
    const scopeB = resolveMachineTerminalAccountScope(null, 'usr-b');
    recordPendingMachineTerminalClose({
      terminalId: 'trm_app_same',
      reason: 'panel_closed',
      serverId: 'srv-app-main',
      accountScope: scopeA,
      accountUserId: null,
    });
    recordPendingMachineTerminalClose({
      terminalId: 'trm_other_srv',
      reason: 'panel_closed',
      serverId: 'srv-app-other',
      accountScope: scopeA,
      accountUserId: null,
    });
    recordPendingMachineTerminalClose({
      terminalId: 'trm_acct_b',
      reason: 'panel_closed',
      serverId: 'srv-app-main',
      accountScope: scopeB,
      accountUserId: null,
    });

    const makeMockCloseWs = () => {
      let isConnected = false;
      const handlers = new Set<(msg: { type: string; event?: unknown; reason?: unknown }) => void>();
      const ws: PendingCloseWsLike & {
        emitConnected: () => void;
        closeCalls: Array<{ terminalId: string; reason?: string }>;
        disconnectCount: number;
      } = {
        closeCalls: [],
        disconnectCount: 0,
        get connected() {
          return isConnected;
        },
        connect: () => {
          isConnected = true;
          for (const h of handlers) h({ type: 'session.event', event: 'connected' });
        },
        disconnect: () => {
          isConnected = false;
          ws.disconnectCount += 1;
        },
        closeMachineTerminal: (terminalId: string, reason?: string) => {
          if (!isConnected) return false;
          ws.closeCalls.push({ terminalId, reason });
          return true;
        },
        onSessionMessage: (_s, fn) => {
          handlers.add(fn);
          return () => handlers.delete(fn);
        },
        emitConnected: () => {
          isConnected = true;
          for (const h of handlers) h({ type: 'session.event', event: 'connected' });
        },
      };
      return ws;
    };

    // Account B App WS connected to srv-app-other must NEVER flush Account A pending closes on srv-app-other
    // (nor Account A's close on srv-app-main), while still draining Account B's own cross-server close on srv-app-main.
    const appWsB = makeMockCloseWs();
    const transientBWs = makeMockCloseWs();
    appWsB.emitConnected();
    const unregisterB = registerAppWsForPendingMachineTerminalCloses({
      ws: appWsB,
      serverId: 'srv-app-other',
      authUserId: 'usr-b',
      baseUrl: 'http://localhost:8787',
      createWs: () => transientBWs,
    });
    expect(appWsB.closeCalls).toEqual([]);
    expect(transientBWs.closeCalls).toEqual([{ terminalId: 'trm_acct_b', reason: 'panel_closed' }]);
    expect(readPendingMachineTerminalCloses({ serverId: 'srv-app-other', accountScope: scopeA })).toHaveLength(1);
    expect(readPendingMachineTerminalCloses({ serverId: 'srv-app-main', accountScope: scopeA })).toHaveLength(1);
    unregisterB();

    // Record another Account B close on srv-app-main; Account A must NOT touch it!
    recordPendingMachineTerminalClose({
      terminalId: 'trm_acct_b_2',
      reason: 'panel_closed',
      serverId: 'srv-app-main',
      accountScope: scopeB,
      accountUserId: null,
    });

    // Account A App WS on srv-app-main drains BOTH srv-app-main directly AND srv-app-other via bounded transient client
    const appWsA = makeMockCloseWs();
    const transientOtherWs = makeMockCloseWs();
    const createWsMock = vi.fn(() => transientOtherWs);
    const unregisterA = registerAppWsForPendingMachineTerminalCloses({
      ws: appWsA,
      serverId: 'srv-app-main',
      authUserId: 'usr-a',
      baseUrl: 'http://localhost:8787',
      createWs: createWsMock,
    });
    appWsA.emitConnected();

    expect(appWsA.closeCalls).toEqual([{ terminalId: 'trm_app_same', reason: 'panel_closed' }]);
    expect(createWsMock).toHaveBeenCalledWith('srv-app-other', null);
    expect(transientOtherWs.closeCalls).toEqual([{ terminalId: 'trm_other_srv', reason: 'panel_closed' }]);
    expect(transientOtherWs.disconnectCount).toBe(1);
    expect(readPendingMachineTerminalCloses({ serverId: 'srv-app-main', accountScope: scopeA })).toEqual([]);
    expect(readPendingMachineTerminalCloses({ serverId: 'srv-app-other', accountScope: scopeA })).toEqual([]);
    // Account B's close on srv-app-main was NOT touched by Account A!
    expect(readPendingMachineTerminalCloses({ serverId: 'srv-app-main', accountScope: scopeB })).toHaveLength(1);

    unregisterA();
    clearPendingMachineTerminalCloseDeliverers();
  });

  it('persists recovery clues in localStorage by (accountScope, serverId, shell), survives window reloads, enforces 7-day expiry, and isolates accounts/nodes/shells', () => {
    window.localStorage.clear();
    window.sessionStorage.clear();

    const scopeA = resolveMachineTerminalAccountScope(null, 'usr-alpha');
    const scopeB = resolveMachineTerminalAccountScope(null, 'usr-beta');

    writeMachineTerminalRecoveryClue('mterm:srv-1:tab-a', {
      terminalId: 'mt_alpha_default',
      sessionId: 'trm_alpha_default',
      shell: 'default',
      serverId: 'srv-1',
      accountScope: scopeA,
    });
    writeMachineTerminalRecoveryClue('mterm:srv-1:tab-a', {
      terminalId: 'mt_alpha_zsh',
      sessionId: 'trm_alpha_zsh',
      shell: 'zsh',
      serverId: 'srv-1',
      accountScope: scopeA,
    });
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_beta_default',
      sessionId: 'trm_beta_default',
      shell: 'default',
      serverId: 'srv-1',
      accountScope: scopeB,
    });
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_alpha_srv2',
      sessionId: 'trm_alpha_srv2',
      shell: 'default',
      serverId: 'srv-2',
      accountScope: scopeA,
    });

    // Stored in localStorage, NOT sessionStorage
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(4);

    // Survives different recoveryKey / window.name / omitted recoveryKey
    window.name = 'imc_mterm_win_new_session';
    expect(readMachineTerminalRecoveryClue({
      recoveryKey: 'mterm:srv-1:completely-different',
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'default',
    })?.sessionId).toBe('trm_alpha_default');
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
    })?.sessionId).toBe('trm_alpha_zsh');

    // Account, node, and shell isolation
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeB,
      shell: 'default',
    })?.sessionId).toBe('trm_beta_default');
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-2',
      accountScope: scopeA,
      shell: 'default',
    })?.sessionId).toBe('trm_alpha_srv2');
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeB,
      shell: 'zsh',
    })).toBeNull();

    // Clearing a single shell keeps other shells & accounts untouched
    clearMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'default',
    });
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'default',
    })).toBeNull();
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
    })?.sessionId).toBe('trm_alpha_zsh');
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeB,
      shell: 'default',
    })?.sessionId).toBe('trm_beta_default');

    // Expiry > 7 days returns null; 6 days still valid
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_ttl',
      sessionId: 'trm_ttl',
      shell: 'bash',
      serverId: 'srv-1',
      accountScope: scopeA,
    });
    nowSpy.mockReturnValue(1_700_000_000_000 + 6 * 24 * 60 * 60 * 1000);
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'bash',
    })?.sessionId).toBe('trm_ttl');
    nowSpy.mockReturnValue(1_700_000_000_000 + 7 * 24 * 60 * 60 * 1000 + 1);
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'bash',
    })).toBeNull();
    nowSpy.mockRestore();

    expect(canReattachMachineTerminal({
      online: true,
      execEnabled: true,
      accessRole: 'admin' as unknown as 'owner',
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    })).toBe(false);

    // Compare-and-delete: an older session's stale expectedSessionId / expectedTerminalId must NOT delete a newer session S2
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_newer_s2',
      sessionId: 'trm_newer_s2',
      shell: 'zsh',
      serverId: 'srv-1',
      accountScope: scopeA,
    });
    clearMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
      expectedSessionId: 'trm_alpha_zsh',
      expectedTerminalId: 'mt_alpha_zsh',
    });
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
    })?.sessionId).toBe('trm_newer_s2');

    // Matching expectedSessionId & expectedTerminalId deletes S2 cleanly
    clearMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
      expectedSessionId: 'trm_newer_s2',
      expectedTerminalId: 'mt_newer_s2',
    });
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
    })).toBeNull();

    // Persistent last-selected shell per (accountScope, serverId) with unsupported fallback to 'default'
    expect(readMachineTerminalLastShell({ serverId: 'srv-1', accountScope: scopeA })).toBe('default');
    writeMachineTerminalLastShell({ serverId: 'srv-1', accountScope: scopeA, shell: 'zsh' });
    expect(readMachineTerminalLastShell({ serverId: 'srv-1', accountScope: scopeA })).toBe('zsh');
    expect(readMachineTerminalLastShell({ serverId: 'srv-1', accountScope: scopeB })).toBe('default');
    expect(readMachineTerminalLastShell({ serverId: 'srv-2', accountScope: scopeA })).toBe('default');
    expect(readMachineTerminalLastShell({
      serverId: 'srv-1',
      accountScope: scopeA,
      supportedShells: ['default', 'bash'],
    })).toBe('default');
    window.localStorage.setItem('imc.machine_terminal.last_shell.v1:user%3Ausr-alpha:srv-1', 'fish');
    expect(readMachineTerminalLastShell({ serverId: 'srv-1', accountScope: scopeA })).toBe('default');

    // Clear all shells when shell omitted
    clearMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
    });
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeA,
      shell: 'zsh',
    })).toBeNull();
    expect(readMachineTerminalRecoveryClue({
      serverId: 'srv-1',
      accountScope: scopeB,
      shell: 'default',
    })?.sessionId).toBe('trm_beta_default');
  });
});
