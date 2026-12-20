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
import { GLOBAL_TASK_MODE_MSG } from '../../shared/global-task-mode.js';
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
  pgClientEnd: vi.fn(),
  pgClientConnect: vi.fn(),
  pgClientQuery: vi.fn(),
  pgLastClient: null as (EventEmitter & { end: () => unknown; connect: () => Promise<void>; query: (sql: string) => Promise<void> }) | null,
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
vi.mock('pg', () => ({
  default: {
    Client: class FakePgClient extends EventEmitter {
      constructor() {
        super();
        globalTaskMocks.pgLastClient = this;
      }
      connect() {
        return globalTaskMocks.pgClientConnect();
      }
      query(sql: string) {
        return globalTaskMocks.pgClientQuery(sql);
      }
      end() {
        return globalTaskMocks.pgClientEnd();
      }
    },
  },
}));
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

  it('recovers capability snapshot via heartbeat after replay failure, preserves revision, and ignores stale generations', async () => {
    const { bridge, daemon, db } = await connectDaemon();
    const internal = bridge as unknown as {
      capabilitySyncInitialized: boolean;
      capabilitySyncRetryPending: boolean;
      lastCapabilityRevisionSent: number;
      lastCapabilityHeartbeatRefreshAt: number;
      daemonGeneration: number;
      daemonOwnerUserId: string | null;
      sendCapabilitySnapshot: (db: unknown, socket: unknown, gen: number) => Promise<void>;
      refreshCapabilitySyncOnHeartbeat: (db: unknown, socket: unknown, gen: number) => Promise<void>;
      expirePreActivationCapabilityOperations: () => Promise<void>;
      replayPendingCapabilityBlobUploads: () => Promise<void>;
      replayPendingCapabilityAuthorizations: () => Promise<void>;
      replayLocalCapabilityManageRequests: () => Promise<void>;
    };
    const gen1 = internal.daemonGeneration;
    internal.daemonOwnerUserId = 'owner-1';
    internal.capabilitySyncInitialized = false;
    internal.lastCapabilityRevisionSent = 0;

    let currentRevision = 1;
    vi.spyOn(internal, 'expirePreActivationCapabilityOperations').mockResolvedValue(undefined);
    const replaySpy = vi.spyOn(internal, 'replayPendingCapabilityBlobUploads').mockRejectedValue(
      new Error('timeout exceeded when trying to connect'),
    );
    vi.spyOn(internal, 'replayPendingCapabilityAuthorizations').mockResolvedValue(undefined);
    vi.spyOn(internal, 'replayLocalCapabilityManageRequests').mockResolvedValue(undefined);
    const capDb = await import('../src/db/capabilities.js');
    const snapshotSpy = vi.spyOn(capDb, 'getCapabilitySyncSnapshot').mockImplementation(async () => ({
      ownerId: 'owner-1',
      revision: currentRevision,
      items: [],
      versions: [],
      bindings: [],
      tombstones: [],
      digest: `rev-${currentRevision}`,
    } as never));
    vi.spyOn(capDb, 'getCapabilityAuthorityRecordSet').mockImplementation(async () => ({
      ownerId: 'owner-1',
      serverId,
      revision: currentRevision,
      records: [],
    } as never));

    // 1) Initial snapshot fails during replay: no partial init or revision commit.
    await expect(internal.sendCapabilitySnapshot(db, daemon, gen1)).rejects.toThrow(
      'timeout exceeded when trying to connect',
    );
    expect(internal.capabilitySyncInitialized).toBe(false);
    expect(internal.capabilitySyncRetryPending).toBe(true);
    expect(internal.lastCapabilityRevisionSent).toBe(0);

    // 2) Within backoff window, heartbeat does not storm DB.
    const callsBeforeBackoff = snapshotSpy.mock.calls.length;
    await internal.refreshCapabilitySyncOnHeartbeat(db, daemon, gen1);
    expect(snapshotSpy.mock.calls.length).toBe(callsBeforeBackoff);

    // 3) Once DB recovers and backoff elapses, heartbeat retries through capabilityInbound and commits revision 1.
    replaySpy.mockResolvedValueOnce(undefined);
    internal.lastCapabilityHeartbeatRefreshAt = 0;
    await internal.refreshCapabilitySyncOnHeartbeat(db, daemon, gen1);
    expect(internal.capabilitySyncInitialized).toBe(true);
    expect(internal.capabilitySyncRetryPending).toBe(false);
    expect(internal.lastCapabilityRevisionSent).toBe(1);

    // 4) After rev 1 succeeded, an explicit REQUEST for rev 2 fails during replay:
    // capabilitySyncInitialized drops back to false, lastCapabilityRevisionSent stays 1, and heartbeat recovers to rev 2.
    currentRevision = 2;
    replaySpy.mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'));
    daemon.emit('message', JSON.stringify({ type: CAPABILITY_SYNC_MSG.REQUEST, afterRevision: 1 }));
    await flushMicrotasks();
    expect(internal.capabilitySyncInitialized).toBe(false);
    expect(internal.capabilitySyncRetryPending).toBe(true);
    expect(internal.lastCapabilityRevisionSent).toBe(1);

    replaySpy.mockResolvedValueOnce(undefined);
    internal.lastCapabilityHeartbeatRefreshAt = 0;
    await internal.refreshCapabilitySyncOnHeartbeat(db, daemon, gen1);
    expect(internal.capabilitySyncInitialized).toBe(true);
    expect(internal.capabilitySyncRetryPending).toBe(false);
    expect(internal.lastCapabilityRevisionSent).toBe(2);

    // 5) Late failure from an abandoned generation must not clobber the replacement connection's state.
    let rejectStale!: (err: Error) => void;
    replaySpy.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectStale = reject;
    }));
    const stalePromise = internal.sendCapabilitySnapshot(db, daemon, gen1);
    await flushMicrotasks();

    const daemon2 = new MockWs();
    bridge.handleDaemonConnection(daemon2 as never, db as never, {} as never);
    daemon2.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushMicrotasks();
    internal.daemonOwnerUserId = 'owner-1';
    internal.capabilitySyncInitialized = true;
    internal.capabilitySyncRetryPending = false;
    internal.lastCapabilityRevisionSent = 9;

    rejectStale(new Error('stale generation timeout'));
    await expect(stalePromise).rejects.toThrow('stale generation timeout');
    expect(internal.capabilitySyncInitialized).toBe(true);
    expect(internal.capabilitySyncRetryPending).toBe(false);
    expect(internal.lastCapabilityRevisionSent).toBe(9);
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

  it('isolates later-user ACL rejections before awaiting, logs once even across multiple tabs/disconnect, and still syncs earlier user', async () => {
    const hub = new GlobalTaskHub();
    const db = makeDb();
    const wsA = new MockWs();
    const wsB1 = new MockWs();
    const wsB2 = new MockWs();

    let releaseUserA!: () => void;
    let blockUserA = false;
    globalTaskMocks.loadUserAccess.mockImplementation(async (_db: unknown, userId: string) => {
      if (userId === 'user-a' && blockUserA) {
        await new Promise<void>((resolve) => { releaseUserA = resolve; });
      }
      if (userId === 'user-b' && blockUserA) {
        throw new Error('timeout exceeded when trying to connect');
      }
      return {
        status: 'active',
        passwordMustChange: false,
        sessionsValidAfter: 0,
      };
    });

    await hub.handleConnection(wsA as never, 'user-a', db);
    await hub.handleConnection(wsB1 as never, 'user-b', db);
    await hub.handleConnection(wsB2 as never, 'user-b', db);

    const internalHub = hub as unknown as {
      clients: Map<unknown, { initialSnapshotSent: boolean }>;
    };
    internalHub.clients.get(wsA)!.initialSnapshotSent = false;
    wsA.sent.length = 0;
    wsB1.sent.length = 0;
    wsB2.sent.length = 0;
    loggerMock.warn.mockClear();

    // User A is FIRST and blocked on a deferred Promise; User B (2 tabs) is SECOND and rejects immediately.
    blockUserA = true;
    const syncPromise = hub.refreshLiveSubscriptions(db);
    // Let user-b reject AND disconnect while sync is still blocked waiting on user-a.
    await flushMicrotasks(4);
    wsB2.close();
    await flushMicrotasks(4);

    // User B's error is already logged ONCE (not per-tab, not skipped on disconnect) with zero unhandled rejections.
    expect(
      loggerMock.warn.mock.calls.filter(
        (call) => call[1] === 'Failed to resolve live user ACL during global task sync',
      ),
    ).toHaveLength(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-b' }),
      'Failed to resolve live user ACL during global task sync',
    );
    expect(wsB1.sentJson).toEqual([]);
    expect(wsB2.sentJson).toEqual([]);

    // Release user-a: user-a completes and receives its snapshot cleanly.
    releaseUserA();
    await syncPromise;
    await flushMicrotasks();

    expect(wsA.sentJson.length).toBeGreaterThan(0);
    expect(
      loggerMock.warn.mock.calls.filter(
        (call) => call[1] === 'Failed to resolve live user ACL during global task sync',
      ),
    ).toHaveLength(1);

    await hub.stop();
  });

  it('logs structured warnings for LISTEN client end() sync/async failures and unsubscribe delete failures', async () => {
    const hub = new GlobalTaskHub();
    const db = makeDb();

    // 1) Non-release DOC_UNSUBSCRIBE delete failure logs structured warning and continues cleanup.
    const ws = new MockWs();
    await hub.handleConnection(ws as never, 'user-doc', db);
    const cloudDocsDb = await import('../src/db/cloud-docs.js');
    const deleteSpy = vi.spyOn(cloudDocsDb, 'deleteCloudDocLiveSocket').mockRejectedValueOnce(
      new Error('db timeout on unsubscribe'),
    );
    loggerMock.warn.mockClear();
    ws.emit('message', JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE,
      docId: 'cdoc-1',
    }));
    await flushMicrotasks(6);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ docId: 'cdoc-1' }),
      'Failed deleting cloud document live socket on unsubscribe',
    );

    // 2) LISTEN client.end() async rejection and sync throw both log warnings and schedule reconnect.
    globalTaskMocks.pgClientConnect.mockResolvedValue(undefined);
    globalTaskMocks.pgClientQuery.mockResolvedValue(undefined);
    globalTaskMocks.pgClientEnd.mockRejectedValueOnce(new Error('async end failed'));
    loggerMock.warn.mockClear();
    await hub.start(db, 'postgres://user:secret@localhost/db');
    const client1 = globalTaskMocks.pgLastClient!;
    expect(client1).toBeTruthy();
    client1.emit('end');
    await flushMicrotasks(4);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ context: 'disconnect' }),
      'Failed closing global task LISTEN client',
    );

    // Sync throw case on onDisconnect.
    await hub.stop();
    globalTaskMocks.pgClientEnd.mockImplementationOnce(() => {
      throw new Error('sync end failed');
    });
    loggerMock.warn.mockClear();
    await hub.start(db, 'postgres://user:secret@localhost/db');
    const client2 = globalTaskMocks.pgLastClient!;
    client2.emit('end');
    await flushMicrotasks(4);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ context: 'disconnect' }),
      'Failed closing global task LISTEN client',
    );

    globalTaskMocks.pgClientEnd.mockResolvedValue(undefined);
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
