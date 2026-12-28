import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClusterPubSubBus } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import logger from '../src/util/logger.js';
import {
  BOT_INBOUND_ROUTE_CLUSTER_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL,
  REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL,
  REMOTE_DESKTOP_ICE_UPDATE_CHANNEL,
  WsBridge,
} from '../src/ws/bridge.js';
import {
  PG_CLUSTER_PUBSUB_MAX_CHANNEL_BYTES,
  PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES,
  PostgresClusterPubSubBus,
  isPostgresConnectionString,
  quotePgIdentifier,
  resolveClusterPubSubBusForStartup,
  validatePgPubSubChannel,
  type PgPubSubListenerClient,
  type PgPubSubNotification,
} from '../src/ws/pg-cluster-pubsub-bus.js';
import {
  REMOTE_DESKTOP_PRIVACY_MSG,
  REMOTE_DESKTOP_PRIVACY_PHASE,
} from '../../shared/remote-desktop-access.js';

interface FakeClientHandle {
  client: PgPubSubListenerClient;
  emitter: EventEmitter;
  queries: string[];
  connectCalls: number;
  endCalls: number;
  listened: Set<string>;
  emitNotification: (channel: string, payload: string) => void;
  emitError: (err: unknown) => void;
  emitEnd: () => void;
}

function unquoteIdentifier(quoted: string): string {
  const inner = quoted.startsWith('"') && quoted.endsWith('"') ? quoted.slice(1, -1) : quoted;
  return inner.replace(/""/g, '"');
}

function createFakeClient(opts?: {
  onConnect?: (handle: FakeClientHandle) => Promise<void> | void;
  onQuery?: (sql: string, handle: FakeClientHandle) => Promise<void> | void;
  onEnd?: (handle: FakeClientHandle) => Promise<void> | void;
}): FakeClientHandle {
  const emitter = new EventEmitter();
  const listened = new Set<string>();
  const queries: string[] = [];
  const handle: FakeClientHandle = {
    emitter,
    queries,
    connectCalls: 0,
    endCalls: 0,
    listened,
    emitNotification: (channel, payload) => {
      emitter.emit('notification', { channel, payload } satisfies PgPubSubNotification);
    },
    emitError: (err) => {
      emitter.emit('error', err);
    },
    emitEnd: () => {
      emitter.emit('end');
    },
    client: {
      connect: async () => {
        handle.connectCalls += 1;
        await opts?.onConnect?.(handle);
      },
      query: async (sql: string) => {
        queries.push(sql);
        await opts?.onQuery?.(sql, handle);
        if (sql.startsWith('LISTEN ')) {
          listened.add(unquoteIdentifier(sql.slice('LISTEN '.length).trim()));
        } else if (sql.startsWith('UNLISTEN ')) {
          listened.delete(unquoteIdentifier(sql.slice('UNLISTEN '.length).trim()));
        }
      },
      end: async () => {
        handle.endCalls += 1;
        listened.clear();
        await opts?.onEnd?.(handle);
      },
      on: (event, listener) => {
        emitter.on(event, listener as (...args: unknown[]) => void);
        return handle.client;
      },
    },
  };
  return handle;
}

/**
 * In-memory PostgreSQL NOTIFY broker: delivers every `pg_notify(channel, payload)`
 * to ALL connected clients listening on `channel`, INCLUDING the originating client
 * (matching real PostgreSQL self-echo semantics).
 */
function createNotifyBroker() {
  const clients: FakeClientHandle[] = [];
  const notifyLog: Array<{ channel: string; payload: string }> = [];

  const db = {
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      expect(sql).toBe('SELECT pg_notify($1, $2)');
      const channel = String(params?.[0] ?? '');
      const payload = String(params?.[1] ?? '');
      notifyLog.push({ channel, payload });
      // Deliver asynchronously like a real socket notification.
      queueMicrotask(() => {
        for (const c of clients) {
          if (c.listened.has(channel) && c.endCalls === 0) {
            c.emitNotification(channel, payload);
          }
        }
      });
      return { changes: 0 };
    }),
  };

  const createClient = () => {
    const h = createFakeClient();
    clients.push(h);
    return h.client;
  };

  return { db, clients, notifyLog, createClient };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function getBridgeInstancesMap(): Map<string, unknown> {
  return (WsBridge as unknown as { instances: Map<string, unknown> }).instances;
}

describe('PostgresClusterPubSubBus & validation helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __setLoadedEnterpriseServerPluginForTests(null);
    getBridgeInstancesMap().clear();
  });

  afterEach(async () => {
    await WsBridge.stopRemoteDesktopControlCluster();
    await WsBridge.stopRemoteDesktopIceUpdateCluster();
    __setLoadedEnterpriseServerPluginForTests(null);
    getBridgeInstancesMap().clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('detects PostgreSQL connection strings accurately', () => {
    expect(isPostgresConnectionString('postgres://user:pass@localhost:5432/db')).toBe(true);
    expect(isPostgresConnectionString('  POSTGRESQL://localhost/db  ')).toBe(true);
    expect(isPostgresConnectionString('sqlite://./local.db')).toBe(false);
    expect(isPostgresConnectionString('http://localhost:5432/db')).toBe(false);
    expect(isPostgresConnectionString('')).toBe(false);
    expect(isPostgresConnectionString(null)).toBe(false);
    expect(isPostgresConnectionString(undefined)).toBe(false);
  });

  it('validates and double-quotes PostgreSQL channel identifiers safely', () => {
    expect(validatePgPubSubChannel(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL)).toBe(
      REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL,
    );
    expect(quotePgIdentifier('remote_desktop.control_cluster')).toBe('"remote_desktop.control_cluster"');
    expect(quotePgIdentifier('bot.inbound_route')).toBe('"bot.inbound_route"');
    expect(quotePgIdentifier('a"b.c"d')).toBe('"a""b.c""d"');

    // Exact 63 UTF-8 bytes allowed (ASCII and multi-byte CJK: 21 * 3 = 63 bytes).
    const maxAscii = 'a'.repeat(PG_CLUSTER_PUBSUB_MAX_CHANNEL_BYTES);
    const maxCjk = '中'.repeat(21);
    expect(Buffer.byteLength(maxAscii, 'utf8')).toBe(63);
    expect(Buffer.byteLength(maxCjk, 'utf8')).toBe(63);
    expect(validatePgPubSubChannel(maxAscii)).toBe(maxAscii);
    expect(validatePgPubSubChannel(maxCjk)).toBe(maxCjk);

    // Invalid channels rejected.
    expect(() => validatePgPubSubChannel('')).toThrow(/non-empty/);
    expect(() => validatePgPubSubChannel('bad\0chan')).toThrow(/NUL/);
    expect(() => validatePgPubSubChannel('a'.repeat(64))).toThrow(/63 UTF-8 bytes/);
    expect(() => validatePgPubSubChannel('中'.repeat(22))).toThrow(/63 UTF-8 bytes/);
  });

  it('enforces payload type and UTF-8 byte limits on publish', async () => {
    const broker = createNotifyBroker();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const bus = new PostgresClusterPubSubBus(broker.db, 'postgres://localhost/test', {
      createClient: broker.createClient,
    });

    const exactPayload = 'x'.repeat(PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES);
    await bus.publish(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, exactPayload);
    expect(broker.db.execute).toHaveBeenCalledWith(
      'SELECT pg_notify($1, $2)',
      [REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, exactPayload],
    );

    await expect(
      bus.publish(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, 'x'.repeat(PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES + 1)),
    ).rejects.toThrow(/7900 UTF-8 bytes/);
    expect(warnSpy).toHaveBeenCalled();

    // Multi-byte UTF-8: 2634 * 3 = 7902 bytes even though JS string length is 2634.
    const multiByteOver = '测'.repeat(2634);
    expect(multiByteOver.length).toBeLessThan(PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES);
    expect(Buffer.byteLength(multiByteOver, 'utf8')).toBe(7902);
    await expect(
      bus.publish(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, multiByteOver),
    ).rejects.toThrow(/7900 UTF-8 bytes/);

    await expect(
      bus.publish(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, 123 as unknown as string),
    ).rejects.toThrow(/string/);

    expect(broker.db.execute).toHaveBeenCalledTimes(1);
  });

  it('fans out to multiple subscribers, isolates handler faults, and unsubscribes/UNLISTENs idempotently', async () => {
    const broker = createNotifyBroker();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const bus = new PostgresClusterPubSubBus(broker.db, 'postgres://localhost/test', {
      createClient: broker.createClient,
    });
    await bus.start('pod-1');

    const received: string[] = [];
    const unsub1 = await bus.subscribe('remote_desktop.control_cluster', () => {
      throw new Error('sync boom');
    });
    const unsub2 = await bus.subscribe('remote_desktop.control_cluster', () => {
      return Promise.reject(new Error('async boom')) as unknown as void;
    });
    const unsub3 = await bus.subscribe('remote_desktop.control_cluster', (payload) => {
      received.push(payload);
    });

    const client = broker.clients[0]!;
    expect(client.queries).toEqual(['LISTEN "remote_desktop.control_cluster"']);

    client.emitNotification('remote_desktop.control_cluster', 'hello');
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['hello']);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // Unsubscribing non-last subscribers must NOT issue UNLISTEN.
    await unsub1();
    await unsub1(); // idempotent
    await unsub2();
    expect(client.queries).toEqual(['LISTEN "remote_desktop.control_cluster"']);

    // Removing the last subscriber issues UNLISTEN exactly once.
    await unsub3();
    await unsub3(); // idempotent
    expect(client.queries).toEqual([
      'LISTEN "remote_desktop.control_cluster"',
      'UNLISTEN "remote_desktop.control_cluster"',
    ]);

    await bus.stop();
  });

  it('sends UNLISTEN if last subscriber unsubscribes during an in-flight LISTEN', async () => {
    const listenGate = createDeferred<void>();
    let firstListen = true;
    const handle = createFakeClient({
      onQuery: async (sql) => {
        if (sql.startsWith('LISTEN ') && firstListen) {
          firstListen = false;
          await listenGate.promise;
        }
      },
    });
    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      { createClient: () => handle.client },
    );
    await bus.start('pod-1');

    const subPromise = bus.subscribe('chan.race', () => {});
    // Wait a tick so LISTEN is in flight.
    await Promise.resolve();
    // Unsubscribe synchronously happens only after subscribe returns in normal callers,
    // so simulate unsubscribe arriving via pre-registered callback by releasing after check:
    // Actually trigger unsubscribe via re-subscribing before start completes (connect loop).
    listenGate.resolve();
    const unsub = await subPromise;
    await unsub();
    expect(handle.queries).toEqual(['LISTEN "chan.race"', 'UNLISTEN "chan.race"']);

    // Now test the true in-flight LISTEN race during reconnect/connect loop.
    const connectListenGate = createDeferred<void>();
    const handle2 = createFakeClient({
      onQuery: async (sql) => {
        if (sql === 'LISTEN "chan.inflight"') {
          await connectListenGate.promise;
        }
      },
    });
    const bus2 = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      { createClient: () => handle2.client },
    );
    const unsubEarly = await bus2.subscribe('chan.inflight', () => {});
    const startPromise = bus2.start('pod-1');
    await vi.waitFor(() => expect(handle2.queries).toContain('LISTEN "chan.inflight"'));
    await unsubEarly();
    connectListenGate.resolve();
    await startPromise;
    await vi.waitFor(() => expect(handle2.queries).toContain('UNLISTEN "chan.inflight"'));
    expect(handle2.listened.size).toBe(0);

    await bus.stop();
    await bus2.stop();
  });

  it('does not undo a resubscription when unsubscribe and resubscribe happen during in-flight LISTEN', async () => {
    const connectListenGate = createDeferred<void>();
    const handle = createFakeClient({
      onQuery: async (sql) => {
        if (sql === 'LISTEN "chan.resub"' && handle.queries.filter((q) => q === sql).length === 1) {
          await connectListenGate.promise;
        }
      },
    });
    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      { createClient: () => handle.client },
    );

    const unsub1 = await bus.subscribe('chan.resub', () => {});
    const startPromise = bus.start('pod-1');
    await vi.waitFor(() => expect(handle.queries).toEqual(['LISTEN "chan.resub"']));

    await unsub1();
    const received: string[] = [];
    await bus.subscribe('chan.resub', (p) => received.push(p));

    connectListenGate.resolve();
    await startPromise;

    expect(handle.queries.filter((q) => q.startsWith('UNLISTEN'))).toEqual([]);
    handle.emitNotification('chan.resub', 'alive');
    expect(received).toEqual(['alive']);

    await bus.stop();
  });

  it('reconnects with exponential backoff on initial failure and disconnect, re-LISTENing all channels with unref timers', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    // Verify reconnect timers call unref() using a real-timer spy before switching to fake timers.
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
      const t = realSetTimeout(fn, ms) as ReturnType<typeof setTimeout>;
      const origUnref = t.unref?.bind(t);
      t.unref = () => {
        unrefSpy();
        return origUnref ? origUnref() : t;
      };
      return t;
    }) as typeof setTimeout);
    const unrefBus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      {
        reconnectInitialMs: 60_000,
        createClient: () => createFakeClient({ onConnect: async () => { throw new Error('down'); } }).client,
      },
    );
    await unrefBus.start('pod-unref');
    expect(unrefSpy).toHaveBeenCalled();
    await unrefBus.stop();
    timeoutSpy.mockRestore();

    vi.useFakeTimers();

    const handles: FakeClientHandle[] = [];
    let attempt = 0;
    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      {
        reconnectInitialMs: 50,
        reconnectMaxMs: 200,
        createClient: () => {
          attempt += 1;
          const idx = attempt;
          const h = createFakeClient({
            onConnect: async () => {
              if (idx <= 2) throw new Error(`connect fail ${idx}`);
            },
          });
          handles.push(h);
          return h.client;
        },
      },
    );

    const got: string[] = [];
    await bus.subscribe('remote_desktop.control_cluster', (p) => got.push(`ctrl:${p}`));
    await bus.subscribe('remote_desktop.ice_servers_update', (p) => got.push(`ice:${p}`));

    // Initial connect fails without rejecting start().
    await bus.start('pod-r');
    expect(attempt).toBe(1);

    // First retry after 50ms also fails -> backoff doubles to 100ms.
    await vi.advanceTimersByTimeAsync(50);
    expect(attempt).toBe(2);
    await vi.advanceTimersByTimeAsync(99);
    expect(attempt).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(3);

    const third = handles[2]!;
    expect(third.listened).toEqual(new Set([
      'remote_desktop.control_cluster',
      'remote_desktop.ice_servers_update',
    ]));
    third.emitNotification('remote_desktop.control_cluster', 'ok-1');
    expect(got).toEqual(['ctrl:ok-1']);

    // Simulate abrupt connection drop -> reconnects and re-LISTENs.
    third.emitError(new Error('socket reset'));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);
    expect(attempt).toBe(4);
    const fourth = handles[3]!;
    expect(fourth.listened).toEqual(new Set([
      'remote_desktop.control_cluster',
      'remote_desktop.ice_servers_update',
    ]));
    fourth.emitNotification('remote_desktop.ice_servers_update', 'ok-2');
    expect(got).toEqual(['ctrl:ok-1', 'ice:ok-2']);

    await bus.stop();
  });

  it('retires in-flight client and cancels reconnect cleanly on stop()', async () => {
    vi.useFakeTimers();
    const connectGate = createDeferred<void>();
    const handles: FakeClientHandle[] = [];
    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      {
        reconnectInitialMs: 25,
        createClient: () => {
          const h = createFakeClient({
            onConnect: async () => {
              await connectGate.promise;
            },
          });
          handles.push(h);
          return h.client;
        },
      },
    );

    await bus.subscribe('chan.stop', () => {});
    const startPromise = bus.start('pod-s');
    expect(handles).toHaveLength(1);

    await bus.stop();
    connectGate.resolve();
    await startPromise;

    await vi.advanceTimersByTimeAsync(500);
    expect(handles).toHaveLength(1);
    expect(handles[0]!.endCalls).toBeGreaterThanOrEqual(1);
    expect(handles[0]!.listened.size).toBe(0);
  });

  it('does not leak a listener client when delayed disconnect cleanup resolves after stop() and start()', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const oldEndGate = createDeferred<void>();
    const handles: FakeClientHandle[] = [];

    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      {
        reconnectInitialMs: 20,
        reconnectMaxMs: 100,
        createClient: () => {
          const isFirst = handles.length === 0;
          const h = createFakeClient({
            onEnd: isFirst
              ? async () => {
                  await oldEndGate.promise;
                }
              : undefined,
          });
          handles.push(h);
          return h.client;
        },
      },
    );

    await bus.subscribe('chan.cross-gen', () => {});
    await bus.start('pod-gen');
    expect(handles).toHaveLength(1);

    // Trigger end with delayed client.end(), then stop() and restart before old end finishes.
    handles[0]!.emitEnd();
    await bus.stop();
    await bus.start('pod-gen');
    expect(handles).toHaveLength(2);

    // Releasing the stale disconnect must NOT schedule a reconnect or replace client #2.
    oldEndGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect(handles).toHaveLength(2);

    await bus.stop();
    expect(handles).toHaveLength(2);
    expect(handles[0]!.endCalls).toBe(1);
    expect(handles[1]!.endCalls).toBe(1);
  });

  it('keeps exponential backoff when connect succeeds but re-LISTEN fails repeatedly, resetting only after full LISTEN success', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const handles: FakeClientHandle[] = [];
    let attempt = 0;

    const bus = new PostgresClusterPubSubBus(
      { execute: vi.fn(async () => ({ changes: 0 })) },
      'postgres://localhost/test',
      {
        reconnectInitialMs: 50,
        reconnectMaxMs: 200,
        createClient: () => {
          attempt += 1;
          const idx = attempt;
          const h = createFakeClient({
            onQuery: async (sql) => {
              // Fail LISTEN on attempts 1, 2, 3 even though connect() succeeds.
              if (sql.startsWith('LISTEN ') && idx <= 3) {
                throw new Error(`listen fail ${idx}`);
              }
            },
          });
          handles.push(h);
          return h.client;
        },
      },
    );

    await bus.subscribe('chan.backoff.1', () => {});
    await bus.subscribe('chan.backoff.2', () => {});
    await bus.start('pod-backoff');
    expect(attempt).toBe(1);

    // Attempt 1 failed LISTEN -> wait 50ms for attempt 2.
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(49);
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(2);

    // Attempt 2 connected OK then failed LISTEN -> backoff MUST double to 100ms (not reset to 50ms!).
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(99);
    expect(attempt).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(3);

    // Attempt 3 connected OK then failed LISTEN -> backoff MUST double to 200ms (capped at reconnectMaxMs).
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(199);
    expect(attempt).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(4);

    // Attempt 4 succeeds all LISTENs -> next disconnect resets delay back to 50ms.
    await Promise.resolve();
    expect(handles[3]!.listened).toEqual(new Set(['chan.backoff.1', 'chan.backoff.2']));

    handles[3]!.emitError(new Error('drop after recovery'));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(49);
    expect(attempt).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(5);

    await bus.stop();
  });

  it('resolves startup ClusterPubSubBus with strict external-plugin precedence', () => {
    const db = { execute: vi.fn(async () => ({ changes: 0 })) };
    const externalBus: ClusterPubSubBus = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(async () => () => {}),
    };

    const withExternal = resolveClusterPubSubBusForStartup(
      db,
      'postgres://localhost:5432/imcodes',
      externalBus,
    );
    expect(withExternal.bus).toBe(externalBus);
    expect(withExternal.fallbackBus).toBeNull();

    const withPg = resolveClusterPubSubBusForStartup(
      db,
      'postgresql://localhost:5432/imcodes',
      null,
    );
    expect(withPg.fallbackBus).toBeInstanceOf(PostgresClusterPubSubBus);
    expect(withPg.bus).toBe(withPg.fallbackBus);

    const withNonPg = resolveClusterPubSubBusForStartup(db, 'sqlite://./db.sqlite', null);
    expect(withNonPg.bus).toBeNull();
    expect(withNonPg.fallbackBus).toBeNull();
  });
});

describe('WsBridge cluster startup warnings & race-safe stop()', () => {
  afterEach(async () => {
    await WsBridge.stopRemoteDesktopControlCluster();
    await WsBridge.stopRemoteDesktopIceUpdateCluster();
    __setLoadedEnterpriseServerPluginForTests(null);
    getBridgeInstancesMap().clear();
    vi.restoreAllMocks();
  });

  it('warns only when bus option is omitted and getClusterPubSubBus() is null', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    __setLoadedEnterpriseServerPluginForTests(null);

    await WsBridge.startRemoteDesktopControlCluster({ podId: 'pod-w' });
    await WsBridge.startRemoteDesktopIceUpdateCluster({ podId: 'pod-w' });
    expect(warnSpy).toHaveBeenCalledTimes(2);

    warnSpy.mockClear();
    await WsBridge.startRemoteDesktopControlCluster({ bus: null, podId: 'pod-w' });
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus: null, podId: 'pod-w' });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('cleans up late subscriptions if stop() runs concurrently with start()', async () => {
    const gateCtrl = createDeferred<void>();
    const gateIce = createDeferred<void>();
    const unsubCtrl = vi.fn(async () => {});
    const unsubIce = vi.fn(async () => {});

    const bus: ClusterPubSubBus = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(async (channel) => {
        if (channel === REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL) {
          await gateCtrl.promise;
          return unsubCtrl;
        }
        if (channel === REMOTE_DESKTOP_ICE_UPDATE_CHANNEL) {
          await gateIce.promise;
          return unsubIce;
        }
        return async () => {};
      }),
    };

    const pCtrl = WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-race' });
    const pIce = WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-race' });
    await Promise.resolve();
    await WsBridge.stopRemoteDesktopControlCluster();
    await WsBridge.stopRemoteDesktopIceUpdateCluster();

    gateCtrl.resolve();
    gateIce.resolve();
    await Promise.all([pCtrl, pIce]);

    expect(unsubCtrl).toHaveBeenCalledTimes(1);
    expect(unsubIce).toHaveBeenCalledTimes(1);
  });

  it('cancels same-tick start() calls cleanly when stop() runs before the first await', async () => {
    let activeCount = 0;
    const makeCountingBus = (): ClusterPubSubBus => ({
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(async () => {
        activeCount += 1;
        let removed = false;
        return async () => {
          if (removed) return;
          removed = true;
          activeCount -= 1;
        };
      }),
    });
    const bus = makeCountingBus();

    await Promise.all([
      WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-tick' }),
      WsBridge.stopRemoteDesktopControlCluster(),
      WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-tick' }),
      WsBridge.stopRemoteDesktopIceUpdateCluster(),
    ]);
    expect(activeCount).toBe(0);
  });

  it('handles delayed old unsubscribe during superseding start() without leaving stale subscriptions', async () => {
    const oldCtrlUnsubGate = createDeferred<void>();
    const oldIceUnsubGate = createDeferred<void>();
    let activeOld = 0;
    let activeNew = 0;

    const oldBus: ClusterPubSubBus = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(async (channel) => {
        activeOld += 1;
        let removed = false;
        return async () => {
          if (channel === REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL) await oldCtrlUnsubGate.promise;
          if (channel === REMOTE_DESKTOP_ICE_UPDATE_CHANNEL) await oldIceUnsubGate.promise;
          if (removed) return;
          removed = true;
          activeOld -= 1;
        };
      }),
    };
    const newBus: ClusterPubSubBus = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(async () => {
        activeNew += 1;
        let removed = false;
        return async () => {
          if (removed) return;
          removed = true;
          activeNew -= 1;
        };
      }),
    };

    await WsBridge.startRemoteDesktopControlCluster({ bus: oldBus, podId: 'pod-old' });
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus: oldBus, podId: 'pod-old' });
    expect(activeOld).toBe(5);

    const pStaleCtrl = WsBridge.startRemoteDesktopControlCluster({ bus: oldBus, podId: 'pod-stale' });
    const pNewCtrl = WsBridge.startRemoteDesktopControlCluster({ bus: newBus, podId: 'pod-new' });
    const pStaleIce = WsBridge.startRemoteDesktopIceUpdateCluster({ bus: oldBus, podId: 'pod-stale' });
    const pNewIce = WsBridge.startRemoteDesktopIceUpdateCluster({ bus: newBus, podId: 'pod-new' });

    oldCtrlUnsubGate.resolve();
    oldIceUnsubGate.resolve();
    await Promise.all([pStaleCtrl, pNewCtrl, pStaleIce, pNewIce]);

    expect(activeOld).toBe(0);
    expect(activeNew).toBe(5);

    await WsBridge.stopRemoteDesktopControlCluster();
    await WsBridge.stopRemoteDesktopIceUpdateCluster();
    expect(activeNew).toBe(0);
  });
});

describe('2-pod WsBridge cross-pod dispatch over PostgresClusterPubSubBus (including self-echo)', () => {
  it('delivers privacy, route-cancel, shell endpoint/launch, routeInbound, and ICE updates across isolated pods', async () => {
    const broker = createNotifyBroker();

    // Load two completely isolated WsBridge module graphs to model 2 OS processes.
    const loadIsolatedBridge = async () => {
      vi.resetModules();
      const [bridgeMod, privacyMod] = await Promise.all([
        import('../src/ws/bridge.js'),
        import('../src/services/remote-desktop-management-privacy.js'),
      ]);
      return {
        WsBridge: bridgeMod.WsBridge,
        setPrivacyDispatcher: privacyMod.setRemoteDesktopManagementPrivacyDispatcher,
      };
    };

    const pod1 = await loadIsolatedBridge();
    const pod2 = await loadIsolatedBridge();
    const bus1 = new PostgresClusterPubSubBus(broker.db, 'postgres://localhost/test', {
      createClient: broker.createClient,
    });
    const bus2 = new PostgresClusterPubSubBus(broker.db, 'postgres://localhost/test', {
      createClient: broker.createClient,
    });

    await bus1.start('pod-1');
    await bus2.start('pod-2');
    await pod1.WsBridge.startRemoteDesktopControlCluster({ bus: bus1, podId: 'pod-1' });
    await pod1.WsBridge.startRemoteDesktopIceUpdateCluster({ bus: bus1, podId: 'pod-1' });
    await pod2.WsBridge.startRemoteDesktopControlCluster({ bus: bus2, podId: 'pod-2' });
    await pod2.WsBridge.startRemoteDesktopIceUpdateCluster({ bus: bus2, podId: 'pod-2' });

    const trySendPrivacyPod1 = vi.fn(() => true);
    const trySendPrivacyPod2 = vi.fn(() => true);
    const pod1Privacy = vi.fn(() => true);
    const pod2Privacy = vi.fn(() => true);
    pod1.setPrivacyDispatcher(pod1Privacy);
    pod2.setPrivacyDispatcher(pod2Privacy);

    const cancelPendingRoutes = vi.fn();
    const trySendShellLaunch = vi.fn(async () => true);
    const currentShellEndpoint = vi.fn(async () => ({
      serverId: 'srv-1',
      endpointGeneration: 7,
      displayName: 'Host 1',
      platform: 'linux',
    }));
    const sendToDaemon = vi.fn();
    const updateRouteIceServers = vi.fn(() => 2);

    const pod1Instances = (pod1.WsBridge as unknown as { instances: Map<string, unknown> }).instances;
    const pod2Instances = (pod2.WsBridge as unknown as { instances: Map<string, unknown> }).instances;
    pod1Instances.set('srv-1', {
      serverId: 'srv-1',
      isDaemonConnected: () => true,
      sendToDaemon,
      trySendRemoteDesktopManagementPrivacy: trySendPrivacyPod1,
      currentRemoteDesktopShellEndpoint: currentShellEndpoint,
      trySendRemoteDesktopShellLaunchContext: trySendShellLaunch,
      remoteDesktopRouter: {
        cancelPendingRoutes,
        updateRouteIceServers,
      },
    });
    const pod2IceUpdate = vi.fn(() => 1);
    // Self-echo guard: if pod-2 processed its own privacy command, this spy would fire.
    pod2Instances.set('srv-2-echo-check', {
      serverId: 'srv-2-echo-check',
      trySendRemoteDesktopManagementPrivacy: trySendPrivacyPod2,
      currentRemoteDesktopShellEndpoint: async () => null,
      remoteDesktopRouter: { updateRouteIceServers: pod2IceUpdate },
    });

    // 1. privacy/end & privacy/begin from non-owning pod-2 -> pod-1 (no self-echo into pod-2).
    const endCmd = {
      executionServerId: 'srv-1',
      ownerUserId: 'user-1',
      hostId: 'host-1',
      phase: REMOTE_DESKTOP_PRIVACY_PHASE.ENDING,
      message: {
        type: REMOTE_DESKTOP_PRIVACY_MSG.END,
        hostId: 'host-1',
        epochId: 'ep-1',
        revision: 3,
        freshFrameWorkerGeneration: 1,
      },
    };
    const beginCmd = {
      ...endCmd,
      phase: REMOTE_DESKTOP_PRIVACY_PHASE.ACTIVE,
      message: {
        type: REMOTE_DESKTOP_PRIVACY_MSG.BEGIN,
        hostId: 'host-1',
        epochId: 'ep-2',
        revision: 4,
      },
    };
    expect(await pod2.WsBridge.dispatchRemoteDesktopManagementPrivacyCluster(endCmd)).toBe(true);
    expect(await pod2.WsBridge.dispatchRemoteDesktopManagementPrivacyCluster(beginCmd)).toBe(true);
    expect(trySendPrivacyPod1).toHaveBeenCalledTimes(2);
    expect(trySendPrivacyPod1).toHaveBeenNthCalledWith(1, endCmd.message, undefined);
    expect(trySendPrivacyPod1).toHaveBeenNthCalledWith(2, beginCmd.message, undefined);
    expect(trySendPrivacyPod2).not.toHaveBeenCalled();
    expect(pod2Privacy).not.toHaveBeenCalled();

    // 2. pending_route_cancel from pod-2 -> pod-1.
    expect(
      await pod2.WsBridge.dispatchRemoteDesktopPendingRouteCancellationCluster({
        executionServerId: 'srv-1',
        hostId: 'host-1',
        routes: [{ sessionId: 's-1', connectionId: 'c-1' }],
      }),
    ).toBe(true);
    expect(cancelPendingRoutes).toHaveBeenCalledWith('host-1', [{ sessionId: 's-1', connectionId: 'c-1' }]);

    // 3. shell_endpoint_query & shell_launch_dispatch from pod-2 -> pod-1.
    const shellDispatcher = pod2.WsBridge.remoteDesktopShellLaunchContextDispatcher();
    const endpoint = await shellDispatcher.currentControlledEndpoint({
      ownerUserId: 'user-1',
      hostId: 'host-1',
    });
    expect(endpoint).toMatchObject({ serverId: 'srv-1', endpointGeneration: 7 });

    const launched = await shellDispatcher.dispatch({
      executionServerId: 'srv-1',
      ownerUserId: 'user-1',
      hostId: 'host-1',
      endpointGeneration: 7,
      context: { launchId: 'l-1' } as never,
    });
    expect(launched).toBe(true);
    expect(trySendShellLaunch).toHaveBeenCalledTimes(1);

    // 4. routeInbound (bot.inbound_route) from pod-2 -> pod-1.
    expect(await pod2.WsBridge.dispatchInboundRouteCluster('srv-1', '{"type":"bot.in"}')).toBe(true);
    await vi.waitFor(() => expect(sendToDaemon).toHaveBeenCalledWith('{"type":"bot.in"}'));
    expect(sendToDaemon).toHaveBeenCalledTimes(1);

    // 5. updateActiveRemoteDesktopIceServers from pod-2 -> pod-1 (and self-echo check on pod-2).
    const iceUpdated = await pod2.WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-1',
      authority: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
      restartIce: true,
    });
    expect(iceUpdated).toBe(2);
    expect(updateRouteIceServers).toHaveBeenCalledTimes(1);
    expect(pod2IceUpdate).not.toHaveBeenCalled();

    const localIceUpdated = await pod2.WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-2-echo-check',
      authority: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
      restartIce: true,
    });
    expect(localIceUpdated).toBe(1);
    expect(pod2IceUpdate).toHaveBeenCalledTimes(1);

    // Verify all 5 expected channels were exercised over pg_notify.
    const usedChannels = new Set(broker.notifyLog.map((n) => n.channel));
    expect(usedChannels.has(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL)).toBe(true);
    expect(usedChannels.has(REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL)).toBe(true);
    expect(usedChannels.has(BOT_INBOUND_ROUTE_CLUSTER_CHANNEL)).toBe(true);
    expect(usedChannels.has(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL)).toBe(true);
    expect(usedChannels.has(REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL)).toBe(true);

    // Negative control: with no bus wired, non-owning pod cannot deliver.
    await pod2.WsBridge.stopRemoteDesktopControlCluster();
    await pod2.WsBridge.stopRemoteDesktopIceUpdateCluster();
    expect(await pod2.WsBridge.dispatchRemoteDesktopManagementPrivacyCluster(endCmd)).toBe(false);
    expect(
      await pod2.WsBridge.updateActiveRemoteDesktopIceServers({
        serverId: 'srv-1',
        authority: { iceServers: [] },
        restartIce: true,
      }),
    ).toBe(0);

    await pod1.WsBridge.stopRemoteDesktopControlCluster();
    await pod1.WsBridge.stopRemoteDesktopIceUpdateCluster();
    await bus1.stop();
    await bus2.stop();
    pod1Instances.clear();
    pod2Instances.clear();
  }, 15_000);
});
