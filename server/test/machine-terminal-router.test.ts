/**
 * Tests for server-side controlled-node interactive terminal routing (`MachineTerminalRouter`)
 * and `WsBridge` controlled-target/daemon integration.
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsBridge } from '../src/ws/bridge.js';
import { daemonPodRebalancer, DaemonPodRebalancer, MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL } from '../src/ws/daemon-pod-rebalance.js';
import { MachineTerminalRouter } from '../src/ws/machine-terminal-router.js';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
} from '../../shared/controlled-node-capabilities.js';
import {
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
  encodeMachineTerminalBytes,
} from '../../shared/machine-terminal.js';

vi.mock('../src/security/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/crypto.js')>();
  return {
    ...actual,
    sha256Hex: (_s: string) => 'valid-hash',
  };
});

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    if (this.closed) {
      callback?.(new Error('socket closed'));
      return;
    }
    this.sent.push(typeof data === 'string' ? data : data.toString('utf8'));
    callback?.();
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

interface MockAccessState {
  ownerId: string;
  execEnabled: boolean;
  shares: Record<string, { role: 'participant' | 'viewer'; execGranted: boolean; revoked?: boolean }>;
}

function makeControlledDb(serverId: string, state: MockAccessState) {
  const execAuditInserts: Array<unknown[]> = [];
  const tx = {
    queryOne: async () => null,
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('actor_id')) {
        const requested = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        return requested
          .filter((actorId) => {
            if (actorId === state.ownerId) return true;
            const share = state.shares[actorId];
            return Boolean(share && !share.revoked && share.role === 'participant');
          })
          .map((actorId) => ({ actor_id: actorId }));
      }
      return [];
    },
    execute: async () => ({ changes: 0 }),
  };
  const db = {
    queryOne: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('token_hash')) {
        return {
          token_hash: 'valid-hash',
          user_id: state.ownerId,
          name: 'Controlled Node',
          owner_status: 'active',
          node_role: 'controlled',
          revoked_at: null,
        };
      }
      if (sql.includes('FROM servers s')) {
        const actor = String(params[0] ?? '');
        const target = String(params[2] ?? '');
        if (target !== serverId) return null;
        if (actor === state.ownerId) {
          return {
            id: serverId,
            user_id: state.ownerId,
            node_id: 'node-term-1',
            ref_name: 'edge-1',
            display_name: 'Edge 1',
            remark: null,
            status: 'online',
            node_role: 'controlled',
            host_server_id: null,
            last_heartbeat_at: Date.now(),
            created_at: Date.now(),
            last_online_at: Date.now(),
            last_offline_at: null,
            exec_enabled: state.execEnabled,
            os: 'linux',
            arch: 'x86_64',
            abi_profile: 'x86_64-linux',
            daemon_version: '0.1.0',
            revoked_at: null,
            auto_unlock_configured: false,
            controlled_capabilities: [],
            team_ids: [],
            team_names: [],
            access_role: 'owner',
            access_source: 'owner',
            exec_granted: false,
            can_rename: true,
            access_expires_at: null,
          };
        }
        const share = state.shares[actor];
        if (!share || share.revoked) return null;
        return {
          id: serverId,
          user_id: state.ownerId,
          node_id: 'node-term-1',
          ref_name: 'edge-1',
          display_name: 'Edge 1',
          remark: null,
          status: 'online',
          node_role: 'controlled',
          host_server_id: null,
          last_heartbeat_at: Date.now(),
          created_at: Date.now(),
          last_online_at: Date.now(),
          last_offline_at: null,
          exec_enabled: state.execEnabled,
          os: 'linux',
          arch: 'x86_64',
          abi_profile: 'x86_64-linux',
          daemon_version: '0.1.0',
          revoked_at: null,
          auto_unlock_configured: false,
          controlled_capabilities: [],
          team_ids: [],
          team_names: [],
          access_role: share.role,
          access_source: 'share',
          exec_granted: share.execGranted,
          can_rename: false,
          access_expires_at: null,
        };
      }
      return null;
    },
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('actor_id')) {
        const requested = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        return requested
          .filter((actorId) => {
            if (actorId === state.ownerId) return true;
            const share = state.shares[actorId];
            return Boolean(share && !share.revoked && share.role === 'participant');
          })
          .map((actorId) => ({ actor_id: actorId }));
      }
      return [];
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('machine_exec_audit')) {
        execAuditInserts.push(params);
      }
      return { changes: 1 };
    },
    exec: async () => {},
    transaction: async <T>(fn: (arg: typeof tx) => Promise<T>) => fn(tx),
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;

  return { db, execAuditInserts };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

describe('MachineTerminalRouter', () => {
  const createHarness = (opts?: {
    serverId?: string;
    daemonAvailable?: boolean;
    daemonSupportsTerminal?: boolean;
    daemonGeneration?: number;
    dbState?: MockAccessState;
    browserBufferedBytes?: (socket: unknown) => number;
    daemonBufferedBytes?: () => number;
    browserBackpressureLimitBytes?: number;
    daemonBackpressureLimitBytes?: number;
  }) => {
    const serverId = opts?.serverId ?? `srv-term-${Math.random().toString(36).slice(2)}`;
    const accessState: MockAccessState = opts?.dbState ?? {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {
        'part-exec': { role: 'participant', execGranted: true },
        'viewer-1': { role: 'viewer', execGranted: false },
      },
    };
    const { db, execAuditInserts } = makeControlledDb(serverId, accessState);
    const daemonFrames: Array<{ msg: Record<string, unknown>; generation: number }> = [];
    const browserFrames = new Map<MockWs, Array<Record<string, unknown>>>();
    const auditEvents: Array<{ event: string; fields: Record<string, unknown> }> = [];
    let daemonAvailable = opts?.daemonAvailable ?? true;
    let daemonSupportsTerminal = opts?.daemonSupportsTerminal ?? true;
    let daemonGeneration = opts?.daemonGeneration ?? 1;

    const router = new MachineTerminalRouter({
      serverId: () => serverId,
      database: () => db,
      daemonAvailable: () => daemonAvailable,
      daemonSupportsTerminal: () => daemonSupportsTerminal,
      daemonGeneration: () => daemonGeneration,
      browserBufferedBytes: opts?.browserBufferedBytes as ((socket: unknown) => number) | undefined,
      daemonBufferedBytes: opts?.daemonBufferedBytes,
      browserBackpressureLimitBytes: opts?.browserBackpressureLimitBytes,
      daemonBackpressureLimitBytes: opts?.daemonBackpressureLimitBytes,
      sendDaemon: (msg, generation) => {
        if (!daemonAvailable) return false;
        daemonFrames.push({ msg, generation });
        return true;
      },
      sendBrowser: (socket, msg) => {
        const ws = socket as unknown as MockWs;
        const list = browserFrames.get(ws) ?? [];
        list.push(msg);
        browserFrames.set(ws, list);
      },
      audit: (event, fields) => {
        auditEvents.push({ event, fields: { ...fields } });
      },
    });
    router.setDaemonGeneration(daemonGeneration);

    return {
      router,
      accessState,
      daemonFrames,
      browserFrames,
      auditEvents,
      execAuditInserts,
      setDaemonAvailable: (v: boolean) => { daemonAvailable = v; },
      setDaemonSupportsTerminal: (v: boolean) => { daemonSupportsTerminal = v; },
      setDaemonGeneration: (gen: number) => {
        daemonGeneration = gen;
        router.setDaemonGeneration(gen);
      },
    };
  };

  it('rejects older controlled nodes without machine.terminal.v1 using structured unsupported error', async () => {
    const h = createHarness({ daemonSupportsTerminal: false });
    const tab = new MockWs();

    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-old',
      cols: 80,
      rows: 24,
      requestId: 'req-1',
    });

    expect(h.daemonFrames).toEqual([]);
    expect(h.browserFrames.get(tab)).toEqual([
      {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: 'term-old',
        code: MACHINE_TERMINAL_ERROR.UNSUPPORTED,
        message: 'controlled node does not support interactive terminals (machine.terminal.v1)',
        requestId: 'req-1',
      },
    ]);
  });

  it('enforces owner vs participant vs viewer vs unshared vs execEnabled via gateMachineAction', async () => {
    const h = createHarness();
    const tab = new MockWs();

    // Viewer denied
    await h.router.handleBrowser(tab as never, 'viewer-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-viewer',
      cols: 80,
      rows: 24,
    });
    // Unshared stranger denied
    await h.router.handleBrowser(tab as never, 'stranger-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-stranger',
      cols: 80,
      rows: 24,
    });
    // Effective participant allowed when execEnabled = true
    await h.router.handleBrowser(tab as never, 'part-exec', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-part-exec',
      cols: 100,
      rows: 30,
    });
    // Disable exec on machine -> owner denied with exec_disabled
    h.accessState.execEnabled = false;
    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-owner-disabled',
      cols: 80,
      rows: 24,
    });

    const responses = h.browserFrames.get(tab) ?? [];
    expect(responses[0]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-viewer',
      code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
    });
    expect(responses[1]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-stranger',
      code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN,
    });
    expect(responses[2]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-owner-disabled',
      code: MACHINE_TERMINAL_ERROR.EXEC_DISABLED,
    });

    expect(h.daemonFrames).toHaveLength(1);
    expect(h.daemonFrames[0]?.msg).toMatchObject({
      type: MACHINE_TERMINAL_MSG.OPEN,
      cols: 100,
      rows: 30,
    });
    expect(String(h.daemonFrames[0]?.msg.terminalId ?? '')).toMatch(/^trm_[a-f0-9]{24}$/);
  });

  it('single-casts daemon output only to owning socket, isolates other tabs/users, and never logs stdin/stdout', async () => {
    const h = createHarness();
    const ownerTab1 = new MockWs();
    const ownerTab2 = new MockWs();
    const secretStdin = 'SUPER_SECRET_PASSWORD_INPUT\n';
    const secretStdout = 'SUPER_SECRET_STDOUT_TOKEN\r\n';

    await h.router.handleBrowser(ownerTab1 as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-1',
      shell: 'bash',
      cols: 120,
      rows: 40,
    });
    const daemonTid = String(h.daemonFrames[0]?.msg.terminalId ?? '');
    expect(daemonTid).toMatch(/^trm_[a-f0-9]{24}$/);
    expect(daemonTid).not.toBe('term-1');

    h.router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonTid,
      shell: 'bash',
      cols: 120,
      rows: 40,
    }, 1);

    // Same user's second tab attempts input/resize/close -> denied, never forwarded to daemon
    await h.router.handleBrowser(ownerTab2 as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-1',
      data: encodeMachineTerminalBytes(new TextEncoder().encode(secretStdin)),
    });
    await h.router.handleBrowser(ownerTab2 as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'term-1',
    });

    // Owning tab sends input -> forwarded to daemon
    await h.router.handleBrowser(ownerTab1 as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-1',
      data: encodeMachineTerminalBytes(new TextEncoder().encode(secretStdin)),
    });
    h.router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: daemonTid,
      seq: 1,
      data: encodeMachineTerminalBytes(new TextEncoder().encode(secretStdout)),
    }, 1);

    expect(h.browserFrames.get(ownerTab1)).toHaveLength(2);
    expect(h.browserFrames.get(ownerTab1)?.[0]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: 'term-1',
    });
    expect(h.browserFrames.get(ownerTab1)?.[1]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: 'term-1',
      seq: 1,
    });
    // Tab 2 only got the 2 TARGET_FORBIDDEN rejections, never opened or output
    expect(h.browserFrames.get(ownerTab2)?.every((m) => m.type === MACHINE_TERMINAL_MSG.ERROR)).toBe(true);
    expect(h.daemonFrames.filter((f) => f.msg.type === MACHINE_TERMINAL_MSG.INPUT)).toHaveLength(1);

    // Ensure neither router audit nor machine_exec_audit contains terminal stdin/stdout data or encoded payload
    const auditSerialized = JSON.stringify(h.auditEvents) + JSON.stringify(h.execAuditInserts);
    expect(auditSerialized).not.toContain('SUPER_SECRET');
    expect(auditSerialized).not.toContain(encodeMachineTerminalBytes(new TextEncoder().encode(secretStdin)));
    expect(auditSerialized).not.toContain(encodeMachineTerminalBytes(new TextEncoder().encode(secretStdout)));
  });

  it('closes orphan daemon PTYs on browser disconnect, live permission revocation, daemon disconnect, and stopAll', async () => {
    const h = createHarness();
    const ownerTab = new MockWs();
    const partTab = new MockWs();

    await h.router.handleBrowser(ownerTab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-owner',
      cols: 80,
      rows: 24,
    });
    const ownerDaemonId = String(h.daemonFrames.at(-1)?.msg.terminalId ?? '');
    await h.router.handleBrowser(partTab as never, 'part-exec', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-part',
      cols: 80,
      rows: 24,
    });
    const partDaemonId = String(h.daemonFrames.at(-1)?.msg.terminalId ?? '');
    h.router.handleDaemon({ type: MACHINE_TERMINAL_MSG.OPENED, terminalId: ownerDaemonId, shell: 'sh', cols: 80, rows: 24 }, 1);
    h.router.handleDaemon({ type: MACHINE_TERMINAL_MSG.OPENED, terminalId: partDaemonId, shell: 'sh', cols: 80, rows: 24 }, 1);
    expect(h.router.activeSessionCount()).toBe(2);

    // 1. Live downgrade of participant -> viewer closes term-part cleanly
    h.accessState.shares['part-exec'] = { role: 'viewer', execGranted: false };
    await h.router.revalidateUser('part-exec');
    expect(h.router.activeSessionCount()).toBe(1);
    expect(h.daemonFrames.some((f) => (
      f.msg.type === MACHINE_TERMINAL_MSG.CLOSE
      && f.msg.terminalId === partDaemonId
      && f.msg.reason === MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED
    ))).toBe(true);
    expect(h.browserFrames.get(partTab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-part',
      code: MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED,
    });

    // 2. Owner tab disconnects -> dropSocket sends CLOSE to daemon
    h.router.dropSocket(ownerTab as never);
    expect(h.router.activeSessionCount()).toBe(0);
    expect(h.daemonFrames.some((f) => (
      f.msg.type === MACHINE_TERMINAL_MSG.CLOSE
      && f.msg.terminalId === ownerDaemonId
      && f.msg.reason === 'browser_disconnected'
    ))).toBe(true);

    // 3. Daemon suspend / reconnect cleans up active sessions and notifies browser with exit
    const ownerTab2 = new MockWs();
    await h.router.handleBrowser(ownerTab2 as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-suspend',
      cols: 80,
      rows: 24,
    });
    const suspendDaemonId = String(h.daemonFrames.at(-1)?.msg.terminalId ?? '');
    h.router.handleDaemon({ type: MACHINE_TERMINAL_MSG.OPENED, terminalId: suspendDaemonId, shell: 'sh', cols: 80, rows: 24 }, 1);
    h.router.suspendDaemonGeneration(1);
    expect(h.router.activeSessionCount()).toBe(0);
    expect(h.browserFrames.get(ownerTab2)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.EXIT,
      terminalId: 'term-suspend',
      exitCode: null,
      reason: MACHINE_TERMINAL_ERROR.DAEMON_DISCONNECTED,
    });
  });

  it('rejects duplicate terminalId, oversized/invalid frames, and enforces concurrent session limit', async () => {
    const h = createHarness();
    const tab = new MockWs();

    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-invalid-cols',
      cols: MACHINE_TERMINAL_LIMITS.MAX_COLS + 1,
      rows: 24,
      requestId: 'req-bad',
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      code: MACHINE_TERMINAL_ERROR.INVALID_REQUEST,
      requestId: 'req-bad',
    });

    for (let i = 0; i < MACHINE_TERMINAL_LIMITS.MAX_CONCURRENT_SESSIONS; i += 1) {
      await h.router.handleBrowser(tab as never, 'owner-1', {
        type: MACHINE_TERMINAL_MSG.OPEN,
        terminalId: `term-${i}`,
        cols: 80,
        rows: 24,
      });
    }
    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-0',
      cols: 80,
      rows: 24,
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-0',
      code: MACHINE_TERMINAL_ERROR.DUPLICATE_TERMINAL_ID,
    });

    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-overflow',
      cols: 80,
      rows: 24,
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-overflow',
      code: MACHINE_TERMINAL_ERROR.BUSY,
    });
  });

  it('enforces server-side browser & daemon bufferedAmount backpressure without silent unbounded queueing', async () => {
    let browserBuffered = 0;
    let daemonBuffered = 0;
    const h = createHarness({
      browserBufferedBytes: () => browserBuffered,
      daemonBufferedBytes: () => daemonBuffered,
      browserBackpressureLimitBytes: 1_024,
      daemonBackpressureLimitBytes: 1_024,
    });
    const tab = new MockWs();

    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'bp-srv-1',
      cols: 80,
      rows: 24,
    });
    const daemonId = String(h.daemonFrames[0]?.msg.terminalId);
    h.router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonId,
      shell: 'sh',
      cols: 80,
      rows: 24,
    }, 1);

    // 1. Daemon outbound congested -> browser input & resize rejected with BUSY without expanding queue,
    // while CLOSE still reaches the daemon cleanly
    daemonBuffered = 2_048;
    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'bp-srv-1',
      data: encodeMachineTerminalBytes(new TextEncoder().encode('ls\n')),
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'bp-srv-1',
      code: MACHINE_TERMINAL_ERROR.BUSY,
    });
    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.RESIZE,
      terminalId: 'bp-srv-1',
      cols: 120,
      rows: 40,
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'bp-srv-1',
      code: MACHINE_TERMINAL_ERROR.BUSY,
    });
    await h.router.handleBrowser(tab as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'bp-srv-2',
      cols: 80,
      rows: 24,
    });
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'bp-srv-2',
      code: MACHINE_TERMINAL_ERROR.BUSY,
    });
    expect(h.daemonFrames.filter((f) => f.msg.type === MACHINE_TERMINAL_MSG.INPUT)).toHaveLength(0);
    expect(h.daemonFrames.filter((f) => f.msg.type === MACHINE_TERMINAL_MSG.RESIZE)).toHaveLength(0);
    expect(h.daemonFrames.filter((f) => f.msg.type === MACHINE_TERMINAL_MSG.OPEN)).toHaveLength(1);
    expect(h.router.activeSessionCount()).toBe(1);

    // 2. Browser socket congested -> OUTPUT backpressure revokes session and closes daemon PTY cleanly (even with daemonBuffered high!)
    browserBuffered = 2_048;
    h.router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: daemonId,
      seq: 1,
      data: encodeMachineTerminalBytes(new TextEncoder().encode('flood-bytes')),
    }, 1);

    expect(h.router.activeSessionCount()).toBe(0);
    expect(h.browserFrames.get(tab)?.some((m) => m.type === MACHINE_TERMINAL_MSG.OUTPUT)).toBe(false);
    expect(h.browserFrames.get(tab)?.at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'bp-srv-1',
      code: MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE,
    });
    expect(h.daemonFrames.some((f) => (
      f.msg.type === MACHINE_TERMINAL_MSG.CLOSE
      && f.msg.terminalId === daemonId
      && f.msg.reason === MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE
    ))).toBe(true);
  });
});

describe('WsBridge controlled-node interactive terminal routing', () => {
  let serverId: string;

  beforeEach(() => {
    serverId = `srv-bridge-term-${Math.random().toString(36).slice(2)}`;
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    vi.clearAllMocks();
  });

  async function connectControlledDaemon(
    db: import('../src/db/client.js').Database,
    capabilities: string[],
  ) {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db as never, {} as never);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId,
      token: 'valid-token',
      nodeRole: 'controlled',
      capabilities,
    })));
    await flushAsync();
    expect(bridge.isAuthenticated).toBe(true);
    return { bridge, daemon };
  }

  it('routes machine.terminal.* on controlledTarget browser sockets and single-casts daemon responses', async () => {
    const { db } = makeControlledDb(serverId, {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {},
    });
    const { bridge, daemon } = await connectControlledDaemon(db, [MACHINE_TERMINAL_CAPABILITY]);

    const tab1 = new MockWs();
    const tab2 = new MockWs();
    bridge.handleBrowserConnection(tab1 as never, 'owner-1', db, false, true);
    bridge.handleBrowserConnection(tab2 as never, 'owner-1', db, false, true);
    await flushAsync();

    // Open interactive terminal from controlledTarget socket tab1 (must pass before controlledTarget drop!)
    tab1.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'bridge-term-1',
      shell: 'bash',
      cols: 90,
      rows: 30,
      requestId: 'req-open',
    })));
    await flushAsync();

    const daemonOpens = daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.OPEN);
    expect(daemonOpens).toHaveLength(1);
    const bridgeDaemonId = String(daemonOpens[0]?.terminalId ?? '');
    expect(bridgeDaemonId).toMatch(/^trm_[a-f0-9]{24}$/);
    expect(daemonOpens[0]).toMatchObject({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: bridgeDaemonId,
      shell: 'bash',
      cols: 90,
      rows: 30,
    });

    // Daemon emits OPENED + OUTPUT (must pass NODE_ROLE.CONTROLLED daemon allowlist!)
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: bridgeDaemonId,
      shell: 'bash',
      cols: 90,
      rows: 30,
    })));
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: bridgeDaemonId,
      seq: 1,
      data: encodeMachineTerminalBytes(new TextEncoder().encode('hello\r\n')),
    })));
    await flushAsync();

    expect(tab1.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.OPENED && m.terminalId === 'bridge-term-1')).toBe(true);
    expect(tab1.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.OUTPUT && m.terminalId === 'bridge-term-1')).toBe(true);
    // Tab 2 must never receive Tab 1's terminal output or opened notification
    expect(tab2.parsed().some((m) => String(m.type ?? '').startsWith('machine.terminal.'))).toBe(false);

    // Tab 1 closes -> bridge cleanupBrowserSocket tells daemon to close orphan PTY
    tab1.close();
    await flushAsync();

    expect(daemon.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.CLOSE
      && m.terminalId === bridgeDaemonId
      && m.reason === 'browser_disconnected'
    ))).toBe(true);
  });

  it('isolates per-session incarnations so delayed frames from a closed session cannot leak into a reused client terminalId', async () => {
    const { db } = makeControlledDb(serverId, {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {},
    });
    const { bridge, daemon } = await connectControlledDaemon(db, [MACHINE_TERMINAL_CAPABILITY]);
    const tab = new MockWs();
    bridge.handleBrowserConnection(tab as never, 'owner-1', db, false, true);
    await flushAsync();

    // Open incarnation 1 of client id 'reuse-1'
    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'reuse-1',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();
    const daemonId1 = String(daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.OPEN)[0]?.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonId1,
      shell: 'bash',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();

    // Close incarnation 1 and immediately reopen client id 'reuse-1' on the same daemon generation
    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'reuse-1',
    })));
    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'reuse-1',
      cols: 100,
      rows: 30,
    })));
    await flushAsync();
    const opens = daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.OPEN);
    expect(opens).toHaveLength(2);
    const daemonId2 = String(opens[1]?.terminalId);
    expect(daemonId2).not.toBe(daemonId1);

    // Delayed output & exit for incarnation 1 must be silently ignored and NOT corrupt/close incarnation 2
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: daemonId1,
      seq: 99,
      data: encodeMachineTerminalBytes(new TextEncoder().encode('STALE_OUTPUT_FROM_INCARNATION_1')),
    })));
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.EXIT,
      terminalId: daemonId1,
      exitCode: 0,
    })));
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonId2,
      shell: 'bash',
      cols: 100,
      rows: 30,
    })));
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: daemonId2,
      seq: 1,
      data: encodeMachineTerminalBytes(new TextEncoder().encode('FRESH_INCARNATION_2')),
    })));
    await flushAsync();

    const serialized = JSON.stringify(tab.parsed());
    expect(serialized).not.toContain(encodeMachineTerminalBytes(new TextEncoder().encode('STALE_OUTPUT_FROM_INCARNATION_1')));
    expect(serialized).toContain(encodeMachineTerminalBytes(new TextEncoder().encode('FRESH_INCARNATION_2')));
    expect(tab.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.EXIT)).toHaveLength(0);
  });

  it('terminates active terminals via daemonPodRebalancer.stopMachineExecution (local and cross-pod exec disable & revoke)', async () => {
    const state: MockAccessState = { ownerId: 'owner-1', execEnabled: true, shares: {} };
    const { db } = makeControlledDb(serverId, state);
    const { bridge, daemon } = await connectControlledDaemon(db, [MACHINE_TERMINAL_CAPABILITY]);
    const tab = new MockWs();
    bridge.handleBrowserConnection(tab as never, 'owner-1', db, false, true);
    await flushAsync();

    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'exec-stop-1',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();
    const daemonId = String(daemon.parsed().find((m) => m.type === MACHINE_TERMINAL_MSG.OPEN)?.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonId,
      shell: 'bash',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();

    // Simulate owner turning off exec_enabled -> stopMachineExecution terminates terminal immediately
    state.execEnabled = false;
    await daemonPodRebalancer.stopMachineExecution(db, [serverId]);
    await flushAsync();

    expect(daemon.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.CLOSE
      && m.terminalId === daemonId
      && m.reason === MACHINE_TERMINAL_ERROR.EXEC_DISABLED
    ))).toBe(true);
    expect(tab.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR
      && m.terminalId === 'exec-stop-1'
      && m.code === MACHINE_TERMINAL_ERROR.EXEC_DISABLED
    ))).toBe(true);

    // Subsequent input on stopped session is rejected cleanly
    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'exec-stop-1',
      data: encodeMachineTerminalBytes(new TextEncoder().encode('id\n')),
    })));
    await flushAsync();
    expect(tab.parsed().at(-1)).toMatchObject({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'exec-stop-1',
      code: MACHINE_TERMINAL_ERROR.NOT_FOUND,
    });
    expect(daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.INPUT)).toHaveLength(0);

    // Also verify cross-pod PG notification path stops terminals without kicking daemon on exec-disable
    state.execEnabled = true;
    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'exec-stop-2',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();
    const daemonId2 = String(daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.OPEN)[1]?.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonId2,
      shell: 'bash',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();

    state.execEnabled = false;
    const stopAllTerminalsSpy = vi.spyOn(bridge, 'stopAllMachineTerminals');
    const podRebalancer = new DaemonPodRebalancer({
      findBridge: (id) => (id === serverId ? bridge : undefined),
    });
    await podRebalancer.stopMachineExecution(db, [serverId]);
    expect(stopAllTerminalsSpy).toHaveBeenCalledWith(MACHINE_TERMINAL_ERROR.EXEC_DISABLED);
    expect(daemon.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.CLOSE
      && m.terminalId === daemonId2
      && m.reason === MACHINE_TERMINAL_ERROR.EXEC_DISABLED
    ))).toBe(true);
    expect(bridge.isAuthenticated).toBe(true);

    // Revoke stops terminals with AUTHORITY_REVOKED and kicks daemon
    await podRebalancer.stopMachineExecution(db, [serverId], true);
    expect(stopAllTerminalsSpy).toHaveBeenCalledWith(MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED);
    expect(bridge.isAuthenticated).toBe(false);
  });

  it('returns unsupported when controlled daemon lacks machine.terminal.v1 capability', async () => {
    const { db } = makeControlledDb(serverId, {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {},
    });
    const { bridge, daemon } = await connectControlledDaemon(db, ['machine.exec.v1']);

    const tab = new MockWs();
    bridge.handleBrowserConnection(tab as never, 'owner-1', db, false, true);
    await flushAsync();

    tab.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'bridge-term-old',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();

    expect(daemon.parsed().filter((m) => m.type === MACHINE_TERMINAL_MSG.OPEN)).toHaveLength(0);
    expect(tab.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR
      && m.terminalId === 'bridge-term-old'
      && m.code === MACHINE_TERMINAL_ERROR.UNSUPPORTED
    ))).toBe(true);
  });

  it('preserves resumable sessions across browser/daemon disconnects, bridge rebuilds, early browser recovery, stale socket close, and revokes on permission loss', async () => {
    const accessState: MockAccessState = {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {
        'part-1': { role: 'participant', execGranted: true },
      },
    };
    const { db } = makeControlledDb(serverId, accessState);
    const reattachCaps = [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY];
    const { bridge, daemon } = await connectControlledDaemon(db, reattachCaps);

    const tab1 = new MockWs();
    bridge.handleBrowserConnection(tab1 as never, 'owner-1', db, false, true);
    await flushAsync();

    // Owner opens a resumable terminal (explicitly negotiated)
    tab1.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_win1',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-open-1',
    })));
    await flushAsync();

    const openForwarded = daemon.parsed().find((m) => m.type === MACHINE_TERMINAL_MSG.OPEN)!;
    expect(openForwarded.resumable).toBe(true);
    expect(openForwarded.ownerId).toBe('owner-1');
    const daemonTid = String(openForwarded.terminalId);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonTid,
      shell: 'bash',
      cols: 80,
      rows: 24,
      pid: 9001,
      resumable: true,
      requestId: 'req-open-1',
    })));
    await flushAsync();

    const openedToBrowser = tab1.parsed().find((m) => m.type === MACHINE_TERMINAL_MSG.OPENED)!;
    expect(openedToBrowser.sessionId).toBe(daemonTid);

    // 1. Browser disconnects -> router sends DETACH (not CLOSE) and retains route
    tab1.close();
    await flushAsync();
    expect(daemon.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.CLOSE)).toBe(false);
    expect(daemon.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.DETACH && m.terminalId === daemonTid)).toBe(true);

    // 2. Daemon also disconnects (simulating double drop) -> bridge route retained, no CLOSE
    daemon.close();
    await flushAsync();

    // 3. Browser reconnects BEFORE daemon re-registers -> receives TARGET_OFFLINE while route stays retained
    const tab2 = new MockWs();
    bridge.handleBrowserConnection(tab2 as never, 'owner-1', db, false, true);
    await flushAsync();

    // Cross-user attach attempt must be forbidden
    const otherUserWs = new MockWs();
    bridge.handleBrowserConnection(otherUserWs as never, 'part-1', db, false, true);
    await flushAsync();
    otherUserWs.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_other',
      sessionId: daemonTid,
      cols: 80,
      rows: 24,
      afterSeq: 0,
      requestId: 'req-hijack',
    })));
    await flushAsync();
    expect(otherUserWs.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR && m.code === MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN
    ))).toBe(true);

    tab2.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_win1',
      sessionId: daemonTid,
      cols: 80,
      rows: 24,
      afterSeq: 1,
      requestId: 'req-early-att',
    })));
    await flushAsync();
    expect(tab2.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR
      && m.requestId === 'req-early-att'
      && m.code === MACHINE_TERMINAL_ERROR.TARGET_OFFLINE
    ))).toBe(true);

    // 4. Bridge is disposed & rebuilt while daemon reconnects (simulating bridge route reconstruction)
    tab2.close();
    bridge.dispose();
    const { bridge: bridge2, daemon: daemon2 } = await connectControlledDaemon(db, reattachCaps);
    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.SYNC,
      sessions: [{
        terminalId: daemonTid,
        ownerId: 'owner-1',
        shell: 'bash',
        cols: 80,
        rows: 24,
        pid: 9001,
      }],
    })));
    await flushAsync();

    const tab3 = new MockWs();
    bridge2.handleBrowserConnection(tab3 as never, 'owner-1', db, false, true);
    await flushAsync();

    // Old zombie socket tab2's close/disconnect or a newly replaced socket's late close cannot kill tab3
    const tabStale = new MockWs();
    bridge2.handleBrowserConnection(tabStale as never, 'owner-1', db, false, true);
    await flushAsync();
    tabStale.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_win1',
      sessionId: daemonTid,
      cols: 80,
      rows: 24,
      afterSeq: 1,
      requestId: 'req-att-stale',
    })));
    await flushAsync();

    // Newer socket tab3 supersedes tabStale immediately
    tab3.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_win1',
      sessionId: daemonTid,
      cols: 100,
      rows: 30,
      afterSeq: 1,
      requestId: 'req-att-3',
    })));
    await flushAsync();

    // Late close from tabStale must NOT detach/close tab3
    tabStale.close();
    await flushAsync();

    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonTid,
      shell: 'bash',
      cols: 100,
      rows: 30,
      pid: 9001,
      resumable: true,
      resumed: true,
      replayMode: 'snapshot',
      snapshotSeq: 12,
      requestId: 'req-att-3',
    })));
    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.SNAPSHOT,
      terminalId: daemonTid,
      data: encodeMachineTerminalBytes(new TextEncoder().encode('\x1b[Hrecovered')),
      seq: 12,
      chunkIndex: 0,
      totalChunks: 1,
    })));
    await flushAsync();

    expect(tab3.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.OPENED && m.requestId === 'req-att-3')).toBe(true);
    expect(tab3.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.SNAPSHOT && m.seq === 12)).toBe(true);

    // 5. Detached share revocation kills PTY immediately
    tab3.close();
    await flushAsync();
    accessState.execEnabled = false;
    await bridge2.revalidateMachineGroupAccess();
    expect(daemon2.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.CLOSE && m.terminalId === daemonTid)).toBe(true);

    bridge2.dispose();
  });

  it('negotiates legacy non-resumable lifecycle for old Web clients and fences offline closes and revocations across SYNC', async () => {
    const accessState: MockAccessState = {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {
        'part-1': { role: 'participant', execGranted: true },
      },
    };
    const { db } = makeControlledDb(serverId, accessState);
    const reattachCaps = [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY];
    const { bridge, daemon } = await connectControlledDaemon(db, reattachCaps);

    // 1. Old Web client sends OPEN without resumable=true -> server must NOT enable resumable and closes PTY on disconnect
    const legacyWeb = new MockWs();
    bridge.handleBrowserConnection(legacyWeb as never, 'owner-1', db, false, true);
    await flushAsync();
    legacyWeb.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_legacy_web',
      cols: 80,
      rows: 24,
      requestId: 'req-leg',
    })));
    await flushAsync();
    const legOpen = daemon.parsed().find((m) => m.requestId === 'req-leg')!;
    expect(legOpen.resumable).toBeUndefined();
    const legTid = String(legOpen.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: legTid,
      shell: 'bash',
      cols: 80,
      rows: 24,
    })));
    await flushAsync();
    const legOpened = legacyWeb.parsed().find((m) => m.type === MACHINE_TERMINAL_MSG.OPENED)!;
    expect(legOpened.resumable).toBe(false);
    legacyWeb.close();
    await flushAsync();
    expect(daemon.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.CLOSE && m.terminalId === legTid)).toBe(true);

    // 2. New Web opens resumable session; daemon drops offline; browser sends explicit CLOSE while daemon offline
    const newWeb = new MockWs();
    bridge.handleBrowserConnection(newWeb as never, 'owner-1', db, false, true);
    await flushAsync();
    newWeb.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_close_off',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-co',
    })));
    await flushAsync();
    const coOpen = daemon.parsed().find((m) => m.requestId === 'req-co')!;
    const coTid = String(coOpen.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: coTid,
      shell: 'bash',
      cols: 80,
      rows: 24,
      resumable: true,
    })));
    await flushAsync();

    // Also open a second session that will be revoked while daemon is offline
    newWeb.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_rev_off',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-ro',
    })));
    await flushAsync();
    const roOpen = daemon.parsed().find((m) => m.requestId === 'req-ro')!;
    const roTid = String(roOpen.terminalId);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: roTid,
      shell: 'bash',
      cols: 80,
      rows: 24,
      resumable: true,
    })));
    await flushAsync();

    // Daemon goes offline
    daemon.close();
    await flushAsync();

    // Browser closes mt_close_off while daemon offline
    newWeb.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'mt_close_off',
      reason: 'user_closed_offline',
    })));
    await flushAsync();

    // Browser disconnects from mt_rev_off, then bridge shuts down & exec_enabled is disabled while completely offline
    newWeb.close();
    await flushAsync();
    bridge.dispose();
    accessState.execEnabled = false;
    await daemonPodRebalancer.stopMachineExecution(db, [serverId]);

    // Daemon reconnects & sends SYNC claiming both PTYs are still alive -> server MUST send CLOSE for both and refuse attach!
    const { bridge: bridge2, daemon: daemon2 } = await connectControlledDaemon(db, reattachCaps);
    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.SYNC,
      sessions: [
        { terminalId: coTid, ownerId: 'owner-1', shell: 'bash', cols: 80, rows: 24, pid: 101 },
        { terminalId: roTid, ownerId: 'owner-1', shell: 'bash', cols: 80, rows: 24, pid: 102 },
      ],
    })));
    await flushAsync();

    expect(daemon2.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.CLOSE && m.terminalId === coTid)).toBe(true);
    expect(daemon2.parsed().some((m) => m.type === MACHINE_TERMINAL_MSG.CLOSE && m.terminalId === roTid)).toBe(true);

    // Attempting to attach to closed/revoked session MUST return NOT_FOUND (not re-adopt)
    const lateWeb = new MockWs();
    bridge2.handleBrowserConnection(lateWeb as never, 'owner-1', db, false, true);
    await flushAsync();
    lateWeb.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_close_off',
      sessionId: coTid,
      cols: 80,
      rows: 24,
      afterSeq: 0,
      requestId: 'att-closed',
    })));
    await flushAsync();
    expect(lateWeb.parsed().some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR && m.requestId === 'att-closed' && m.code === MACHINE_TERMINAL_ERROR.NOT_FOUND
    ))).toBe(true);

    bridge2.dispose();
  });

  it('gates SYNC-recovered routes until async revalidation settles (blocks INPUT/RESIZE/OUTPUT and revokes on denial)', async () => {
    const serverId = `srv-sync-gate-${Math.random().toString(36).slice(2)}`;
    const accessState: MockAccessState = {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {},
    };
    const { db } = makeControlledDb(serverId, accessState);

    let pendingRevalResolve: ((res: { allowed: true } | { allowed: false; code: 'target_forbidden' }) => void) | null = null;
    let delayNextReval = false;
    const daemonFrames: Array<{ msg: Record<string, unknown>; generation: number }> = [];
    const browserFrames = new Map<MockWs, Array<Record<string, unknown>>>();
    let daemonGeneration = 1;
    let daemonAvailable = true;

    const router = new MachineTerminalRouter({
      serverId: () => serverId,
      database: () => db,
      daemonAvailable: () => daemonAvailable,
      daemonSupportsTerminal: () => true,
      daemonSupportsTerminalReattach: () => true,
      daemonGeneration: () => daemonGeneration,
      checkTerminalAccess: async () => {
        if (delayNextReval) {
          return await new Promise((resolve) => {
            pendingRevalResolve = resolve;
          });
        }
        return accessState.execEnabled ? { allowed: true } : { allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN };
      },
      sendDaemon: (msg, generation) => {
        if (!daemonAvailable) return false;
        daemonFrames.push({ msg, generation });
        return true;
      },
      sendBrowser: (socket, msg) => {
        const ws = socket as unknown as MockWs;
        const list = browserFrames.get(ws) ?? [];
        list.push(msg);
        browserFrames.set(ws, list);
      },
    });
    router.setDaemonGeneration(1);

    const browser = new MockWs();
    await router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_gate_1',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-open-gate',
    });
    const openMsg = daemonFrames.find((f) => f.msg.type === MACHINE_TERMINAL_MSG.OPEN)!;
    const daemonTid = String(openMsg.msg.terminalId);
    router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonTid,
      shell: 'bash',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-open-gate',
    }, 1);

    // Daemon drops and reconnects while browser socket stays mapped; delay async revalidation on SYNC
    router.suspendDaemonGeneration(1);
    daemonFrames.length = 0;
    browserFrames.set(browser, []);
    daemonGeneration = 2;
    router.setDaemonGeneration(2);
    delayNextReval = true;

    router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.SYNC,
      sessions: [{
        terminalId: daemonTid,
        ownerId: 'owner-1',
        shell: 'bash',
        cols: 80,
        rows: 24,
        pid: 1234,
      }],
    }, 2);
    await flushAsync();

    // While revalidation is still pending: INPUT, RESIZE, and daemon OUTPUT/SNAPSHOT MUST NOT flow!
    await router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'mt_gate_1',
      data: encodeMachineTerminalBytes('whoami\n'),
    });
    await router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.RESIZE,
      terminalId: 'mt_gate_1',
      cols: 120,
      rows: 40,
    });
    router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: daemonTid,
      data: encodeMachineTerminalBytes('SECRET_BEFORE_REAUTH'),
      seq: 2,
    }, 2);

    expect(daemonFrames.some((f) => f.msg.type === MACHINE_TERMINAL_MSG.INPUT || f.msg.type === MACHINE_TERMINAL_MSG.RESIZE)).toBe(false);
    const pendingBrowserMsgs = browserFrames.get(browser) ?? [];
    expect(pendingBrowserMsgs.some((m) => m.type === MACHINE_TERMINAL_MSG.OUTPUT)).toBe(false);
    expect(pendingBrowserMsgs.some((m) => m.type === MACHINE_TERMINAL_MSG.ERROR && m.code === MACHINE_TERMINAL_ERROR.BUSY)).toBe(true);

    // Also verify ATTACH stalls behind checkTerminalAccess before forwarding to daemon
    const attachPromise = router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_gate_1',
      sessionId: daemonTid,
      cols: 120,
      rows: 40,
      afterSeq: 1,
      requestId: 'req-att-gated',
    });
    await flushAsync();
    expect(daemonFrames.some((f) => f.msg.type === MACHINE_TERMINAL_MSG.ATTACH)).toBe(false);

    // Now deny revalidation -> route is revoked, CLOSE sent to daemon, ATTACH denied, nothing leaks
    pendingRevalResolve!({ allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN });
    // Release any delayed ATTACH revalidation check too with denial
    pendingRevalResolve?.({ allowed: false, code: MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN });
    await attachPromise;
    await flushAsync();

    expect(daemonFrames.some((f) => f.msg.type === MACHINE_TERMINAL_MSG.CLOSE && f.msg.terminalId === daemonTid)).toBe(true);
    expect(daemonFrames.some((f) => f.msg.type === MACHINE_TERMINAL_MSG.ATTACH)).toBe(false);
    expect((browserFrames.get(browser) ?? []).some((m) => (
      m.type === MACHINE_TERMINAL_MSG.ERROR && m.code === MACHINE_TERMINAL_ERROR.TARGET_FORBIDDEN
    ))).toBe(true);

    // Now test positive path: second session unlocked ONLY after delayed revalidation allows
    delayNextReval = false;
    pendingRevalResolve = null;
    daemonFrames.length = 0;
    browserFrames.set(browser, []);

    await router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_gate_2',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-open-gate-2',
    });
    const openMsg2 = daemonFrames.find((f) => f.msg.type === MACHINE_TERMINAL_MSG.OPEN)!;
    const daemonTid2 = String(openMsg2.msg.terminalId);
    router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: daemonTid2,
      shell: 'bash',
      cols: 80,
      rows: 24,
      resumable: true,
      requestId: 'req-open-gate-2',
    }, 2);

    router.suspendDaemonGeneration(2);
    daemonFrames.length = 0;
    browserFrames.set(browser, []);
    daemonGeneration = 3;
    router.setDaemonGeneration(3);
    delayNextReval = true;
    router.handleDaemon({
      type: MACHINE_TERMINAL_MSG.SYNC,
      sessions: [{
        terminalId: daemonTid2,
        ownerId: 'owner-1',
        shell: 'bash',
        cols: 80,
        rows: 24,
        pid: 5678,
      }],
    }, 3);
    await flushAsync();

    // Allow SYNC revalidation
    pendingRevalResolve!({ allowed: true });
    delayNextReval = false;
    await flushAsync();

    await router.handleBrowser(browser as never, 'owner-1', {
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'mt_gate_2',
      data: encodeMachineTerminalBytes('echo ok\n'),
    });
    expect(daemonFrames.some((f) => f.msg.type === MACHINE_TERMINAL_MSG.INPUT && f.msg.terminalId === daemonTid2)).toBe(true);
  });
});
