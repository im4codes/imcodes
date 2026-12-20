/**
 * Regression tests for reconnect-storm crash-loop safeguards:
 * - WsBridge ws.on('message') / capability.* async error isolation & retryable init
 * - subsession.sync bounded DB resolution concurrency
 * - Pending daemon.upgrade npm-publication log deduplication
 * - GlobalTaskHub syncSubscriptionsBatch ACL rejection isolation
 * - Server entry registerUnhandledRejectionGuard (without swallowing uncaughtException)
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_SYNC_MSG } from '../../shared/capability-management.js';
import { DAEMON_UPGRADE_DELIVERY_STATUS } from '../../shared/daemon-upgrade.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import { SUBSESSION_SYNC_BATCH_MSG } from '../../shared/scale-limits.js';
import { mapWithConcurrency } from '../src/util/concurrency.js';

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: () => loggerMock,
}));

const dbQueriesMock = vi.hoisted(() => ({
  createSubSessionsBatch: vi.fn(),
  updateSubSession: vi.fn(),
  updateSubSessionsQuotaBatch: vi.fn(),
  getSubSessionById: vi.fn(),
}));

const globalTaskMocks = vi.hoisted(() => ({
  loadUserAccess: vi.fn(),
}));

vi.mock('../src/util/logger.js', () => ({ default: loggerMock }));
vi.mock('../src/security/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/crypto.js')>();
  return { ...actual, sha256Hex: () => 'valid-hash' };
});
vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));
vi.mock('../src/db/queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/queries.js')>();
  return {
    ...actual,
    createSubSessionsBatch: (...args: unknown[]) => dbQueriesMock.createSubSessionsBatch(...args),
    updateSubSession: (...args: unknown[]) => dbQueriesMock.updateSubSession(...args),
    updateSubSessionsQuotaBatch: (...args: unknown[]) => dbQueriesMock.updateSubSessionsQuotaBatch(...args),
    getSubSessionById: (...args: unknown[]) => dbQueriesMock.getSubSessionById(...args),
  };
});
vi.mock('../src/security/user-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/user-status.js')>();
  return {
    ...actual,
    loadUserAccess: (...args: unknown[]) => globalTaskMocks.loadUserAccess(...args),
  };
});

import { SUBSESSION_SYNC_RESOLVE_CONCURRENCY, WsBridge } from '../src/ws/bridge.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { registerUnhandledRejectionGuard } from '../src/index.js';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    this.sent.push(data);
    callback?.();
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  get sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s): s is string => typeof s === 'string')
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function makeDb() {
  return {
    queryOne: async () => ({
      token_hash: 'valid-hash',
      owner_status: 'active',
      user_id: 'owner-1',
      node_role: 'full',
      revoked_at: null,
    }),
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

describe('reconnect-storm crash-loop safeguards', () => {
  let serverId: string;
  let unhandledRejections: unknown[];
  const onUnhandled = (reason: unknown) => { unhandledRejections.push(reason); };

  beforeEach(() => {
    serverId = `storm-${Math.random().toString(36).slice(2)}`;
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandled);
    vi.clearAllMocks();
    dbQueriesMock.createSubSessionsBatch.mockImplementation(async (_db, rows: Array<{ id: string }>) => {
      return new Map(rows.map((row) => [row.id, { transportConfig: null, transportConfigVersion: 0 }]));
    });
    dbQueriesMock.updateSubSession.mockResolvedValue(undefined);
    dbQueriesMock.updateSubSessionsQuotaBatch.mockResolvedValue(undefined);
    dbQueriesMock.getSubSessionById.mockResolvedValue(null);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    WsBridge.getAll().clear();
    expect(unhandledRejections).toEqual([]);
  });

  async function connectDaemon() {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    const db = makeDb();
    bridge.handleDaemonConnection(daemon as never, db as never, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushMicrotasks();
    return { bridge, daemon, db };
  }

  it('bounds mapWithConcurrency, preserves order, handles empty/single items, and propagates errors', async () => {
    expect(await mapWithConcurrency([], 4, async (x: number) => x)).toEqual([]);
    expect(await mapWithConcurrency([42], 4, async (x) => x * 2)).toEqual([84]);

    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, (10 - item) * 2));
      active -= 1;
      return `item-${item}`;
    });
    expect(peak).toBe(4);
    expect(out).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `item-${i}`));

    await expect(mapWithConcurrency([1, 2, 3], 2, async (x) => {
      if (x === 2) throw new Error('boom');
      return x;
    })).rejects.toThrow('boom');
  });

  it('isolates capability.* DB rejections, preserves arrival order, and keeps capabilitySyncInitialized retryable', async () => {
    const { bridge, daemon } = await connectDaemon();
    const order: string[] = [];
    let attempt = 0;

    const internal = bridge as unknown as {
      capabilitySyncInitialized: boolean;
      handleCapabilityDaemonMessage: (msg: Record<string, unknown>, db: unknown, socket: unknown, gen: number) => Promise<boolean>;
    };
    internal.capabilitySyncInitialized = false;

    const spy = vi.spyOn(internal, 'handleCapabilityDaemonMessage').mockImplementation(async () => {
      attempt += 1;
      order.push(`start-${attempt}`);
      if (attempt === 1) {
        await new Promise((r) => setTimeout(r, 10));
        order.push('fail-1');
        throw new Error('timeout exceeded when trying to connect');
      }
      order.push(`ok-${attempt}`);
      internal.capabilitySyncInitialized = true;
      return true;
    });

    daemon.emit('message', JSON.stringify({ type: CAPABILITY_SYNC_MSG.REQUEST }));
    daemon.emit('message', JSON.stringify({ type: CAPABILITY_SYNC_MSG.REQUEST }));
    await new Promise((r) => setTimeout(r, 40));
    await flushMicrotasks();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['start-1', 'fail-1', 'start-2', 'ok-2']);
    expect(internal.capabilitySyncInitialized).toBe(true);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ serverId, msgType: CAPABILITY_SYNC_MSG.REQUEST }),
      'Capability daemon message handling failed',
    );
  });

  it('keeps capabilitySyncInitialized false when replay after snapshot frame throws', async () => {
    const { bridge, daemon, db } = await connectDaemon();
    const internal = bridge as unknown as {
      capabilitySyncInitialized: boolean;
      daemonGeneration: number;
      daemonOwnerUserId: string | null;
      sendCapabilitySnapshot: (db: unknown, socket: unknown, gen: number) => Promise<void>;
      expirePreActivationCapabilityOperations: () => Promise<void>;
      replayPendingCapabilityBlobUploads: () => Promise<void>;
      replayPendingCapabilityAuthorizations: () => Promise<void>;
      replayLocalCapabilityManageRequests: () => Promise<void>;
    };
    internal.daemonOwnerUserId = 'owner-1';
    internal.capabilitySyncInitialized = false;
    vi.spyOn(internal, 'expirePreActivationCapabilityOperations').mockResolvedValue(undefined);
    vi.spyOn(internal, 'replayPendingCapabilityBlobUploads').mockRejectedValue(
      new Error('timeout exceeded when trying to connect'),
    );
    vi.spyOn(internal, 'replayPendingCapabilityAuthorizations').mockResolvedValue(undefined);
    vi.spyOn(internal, 'replayLocalCapabilityManageRequests').mockResolvedValue(undefined);
    const capDb = await import('../src/db/capabilities.js');
    vi.spyOn(capDb, 'getCapabilitySyncSnapshot').mockResolvedValue({
      ownerId: 'owner-1',
      revision: 1,
      items: [],
      versions: [],
      bindings: [],
      tombstones: [],
      digest: 'abc',
    } as never);
    vi.spyOn(capDb, 'getCapabilityAuthorityRecordSet').mockResolvedValue({
      ownerId: 'owner-1',
      serverId,
      revision: 1,
      records: [],
    } as never);

    await expect(internal.sendCapabilitySnapshot(db, daemon, internal.daemonGeneration)).rejects.toThrow(
      'timeout exceeded when trying to connect',
    );
    expect(internal.capabilitySyncInitialized).toBe(false);
  });

  it('catches unexpected errors in ws.on(message) without unhandled rejections', async () => {
    const { bridge, daemon } = await connectDaemon();
    const internal = bridge as unknown as {
      handleDaemonP2pWorkflowHello: (msg: Record<string, unknown>) => void;
    };
    vi.spyOn(internal, 'handleDaemonP2pWorkflowHello').mockImplementation(() => {
      throw new Error('unexpected handler crash');
    });

    daemon.emit('message', JSON.stringify({ type: P2P_WORKFLOW_MSG.DAEMON_HELLO }));
    await flushMicrotasks();

    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ serverId, msgType: P2P_WORKFLOW_MSG.DAEMON_HELLO }),
      'Unhandled error in daemon WebSocket message handler',
    );
  });

  it('bounds subsession.sync_batch item resolution concurrency to 4 while syncing all items in order', async () => {
    const { bridge, daemon } = await connectDaemon();
    const internal = bridge as unknown as {
      resolveSubSessionSyncItem: (db: unknown, item: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    };

    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    vi.spyOn(internal, 'resolveSubSessionSyncItem').mockImplementation(async (_db, item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      active -= 1;
      const id = String(item.id);
      return {
        row: { id, type: 'claude-code' },
        explicitClearFields: {},
        frame: { type: 'subsession.created', id },
      };
    });

    const items = Array.from({ length: 10 }, (_, i) => ({
      id: `sub-${i}`,
      sessionType: 'claude-code',
      parentSession: 'deck_proj_brain',
    }));
    daemon.emit('message', JSON.stringify({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items,
    }));
    await flushMicrotasks();

    expect(SUBSESSION_SYNC_RESOLVE_CONCURRENCY).toBe(4);
    expect(peak).toBe(4);

    while (resolvers.length > 0 || active > 0) {
      const next = resolvers.splice(0, resolvers.length);
      for (const resolve of next) resolve();
      await flushMicrotasks();
    }

    expect(dbQueriesMock.createSubSessionsBatch).toHaveBeenCalledTimes(1);
    const savedRows = dbQueriesMock.createSubSessionsBatch.mock.calls[0]![1] as Array<{ id: string }>;
    expect(savedRows.map((r) => r.id)).toEqual(items.map((item) => item.id));
  });

  it('deduplicates Pending daemon.upgrade publication-wait logs until state changes', async () => {
    const { bridge, daemon } = await connectDaemon();
    const internal = bridge as unknown as {
      daemonUpgradeCoordinator: {
        flushPending: (...args: unknown[]) => unknown;
      };
      flushPendingDaemonUpgrade: (ws: unknown) => unknown;
    };

    const flushSpy = vi.spyOn(internal.daemonUpgradeCoordinator, 'flushPending');
    flushSpy.mockReturnValue({
      ok: true,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION,
      targetVersion: '0.2.0',
      nextAttemptAt: 1_000,
    });
    loggerMock.info.mockClear();

    internal.flushPendingDaemonUpgrade(daemon);
    internal.flushPendingDaemonUpgrade(daemon);
    expect(
      loggerMock.info.mock.calls.filter((call) => call[1] === 'Pending daemon.upgrade is waiting for npm publication'),
    ).toHaveLength(1);

    flushSpy.mockReturnValue({
      ok: true,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION,
      targetVersion: '0.2.0',
      nextAttemptAt: 2_000,
    });
    internal.flushPendingDaemonUpgrade(daemon);
    expect(
      loggerMock.info.mock.calls.filter((call) => call[1] === 'Pending daemon.upgrade is waiting for npm publication'),
    ).toHaveLength(2);

    flushSpy.mockReturnValue({
      ok: true,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION,
      targetVersion: '0.2.1',
      nextAttemptAt: 2_000,
    });
    internal.flushPendingDaemonUpgrade(daemon);
    expect(
      loggerMock.info.mock.calls.filter((call) => call[1] === 'Pending daemon.upgrade is waiting for npm publication'),
    ).toHaveLength(3);

    // Transition out of PENDING_PUBLICATION and back into the same target+nextAttemptAt logs again.
    flushSpy.mockReturnValue(null);
    internal.flushPendingDaemonUpgrade(daemon);
    flushSpy.mockReturnValue({
      ok: true,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION,
      targetVersion: '0.2.1',
      nextAttemptAt: 2_000,
    });
    internal.flushPendingDaemonUpgrade(daemon);
    expect(
      loggerMock.info.mock.calls.filter((call) => call[1] === 'Pending daemon.upgrade is waiting for npm publication'),
    ).toHaveLength(4);
  });

  it('isolates GlobalTaskHub ACL rejections per user without unhandled rejections', async () => {
    const hub = new GlobalTaskHub();
    const db = makeDb();
    const wsA = new MockWs();
    const wsB = new MockWs();

    globalTaskMocks.loadUserAccess.mockImplementation(async (_db: unknown, userId: string) => {
      if (userId === 'user-a') {
        throw new Error('timeout exceeded when trying to connect');
      }
      return {
        status: 'active',
        passwordMustChange: false,
        sessionsValidAfter: 0,
      };
    });

    await hub.handleConnection(wsA as never, 'user-a', db);
    await hub.handleConnection(wsB as never, 'user-b', db);
    // Mark user-b's initial snapshot dirty so refreshLiveSubscriptions must deliver a snapshot to user-b.
    const internalHub = hub as unknown as {
      clients: Map<unknown, { initialSnapshotSent: boolean }>;
    };
    const subB = internalHub.clients.get(wsB)!;
    subB.initialSnapshotSent = false;
    wsB.sent.length = 0;
    loggerMock.warn.mockClear();

    await hub.refreshLiveSubscriptions(db);
    await flushMicrotasks();

    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-a' }),
      'Failed to resolve live user ACL during global task sync',
    );
    expect(wsB.sentJson.length).toBeGreaterThan(0);

    await hub.stop();
  });

  it('registers unhandledRejection logging without installing an uncaughtException swallow handler', () => {
    const emitter = new EventEmitter();
    registerUnhandledRejectionGuard(emitter as unknown as Pick<NodeJS.Process, 'on'>);
    const err = new Error('transient pool timeout');
    emitter.emit('unhandledRejection', err, Promise.resolve());

    expect(loggerMock.error).toHaveBeenCalledWith({ err }, 'Unhandled promise rejection');
    expect(emitter.listenerCount('uncaughtException')).toBe(0);
  });
});
