import { createServer, type Server as HttpServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { WebSocket } from 'ws';

const mockPgClients: FakePgClient[] = [];
vi.mock('pg', () => ({
  default: {
    Client: class MockPgClient extends EventEmitter {
      connectCalls = 0;
      endCalls = 0;
      queries: string[] = [];
      constructor() {
        super();
        const self = this as unknown as FakePgClient;
        self.connect = async () => { self.connectCalls += 1; };
        self.query = async (sql: string) => { self.queries.push(sql); return { rows: [] }; };
        self.end = async () => { self.endCalls += 1; };
        mockPgClients.push(self);
      }
    },
  },
}));

import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import { healthCheckCron } from '../src/cron/health-check.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import {
  DAEMON_REBALANCE_NOTIFY_CHANNEL,
  DAEMON_REBALANCE_WS_CLOSE_CODE,
  DAEMON_REBALANCE_WS_CLOSE_REASON,
  MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
  DaemonPodRebalancer,
  daemonPodRebalancer,
  type PgListenerClient,
} from '../src/ws/daemon-pod-rebalance.js';
import { registerPendingExec, machineExecRegistryStats } from '../src/ws/machine-exec-registry.js';
import { registerPendingComputerUse, computerUseRegistryStats } from '../src/ws/computer-use-registry.js';
import { REMOTE_DESKTOP_TERMINAL_REASON } from '../../shared/remote-desktop.js';
import { authenticateDaemonServer } from '../src/security/daemon-auth.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SERVER_HEALTH_PATH } from '../../shared/daemon-upgrade.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import { markEnterpriseDrainRequested, resetEnterpriseDrainForTests } from '../src/enterprise-host.js';
import { environment as baseEnvironment, signingKey, token as daemonToken, key as apiKey, headers as daemonHeaders } from './helpers/daemon-token-env.js';
import { activeUserAnswer } from './helpers/user-status.js';

interface FakePgClient extends EventEmitter, PgListenerClient {
  connectCalls: number;
  endCalls: number;
  queries: string[];
}

class ControlledPgClient extends EventEmitter implements PgListenerClient {
  connectCalls = 0;
  endCalls = 0;
  queries: string[] = [];
  connectImpl: () => Promise<void> = async () => {};
  queryImpl: (sql: string) => Promise<unknown> = async () => ({ rows: [] });
  endImpl: () => Promise<unknown> = async () => {};

  async connect(): Promise<void> {
    this.connectCalls += 1;
    return this.connectImpl();
  }

  async query(sql: string): Promise<unknown> {
    this.queries.push(sql);
    return this.queryImpl(sql);
  }

  async end(): Promise<unknown> {
    this.endCalls += 1;
    return this.endImpl();
  }
}

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1; // WebSocket.OPEN
  closeCode: number | undefined;
  closeReason: string | undefined;

  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (cb) {
        cb(err);
        return;
      }
      throw err;
    }
    this.sent.push(data);
    cb?.();
  }

  close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3; // WebSocket.CLOSED
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close', code, Buffer.from(reason ?? ''));
  }
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => process.nextTick(r));
  }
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

function makeBridgeAuthDb(secret = 'daemon-secret'): Database {
  const tokenHash = sha256Hex(secret);
  const db = {
    queryOne: async (sql: string) => {
      if (sql.includes('token_hash')) {
        return {
          token_hash: tokenHash,
          owner_status: USER_STATUS.ACTIVE,
          node_role: 'full',
          revoked_at: null,
          user_id: 'user-1',
          name: 'srv-node',
        };
      }
      return null;
    },
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    close: async () => {},
  };
  return db as unknown as Database;
}

/**
 * Stateful in-memory DB implementing the conditional SQL on `servers`
 * (`last_heartbeat_at`, `status`, `connected_providers`) plus an optional hook
 * to pause Pod A's close writes so Pod B's concurrent auth/provider writes can commit first.
 */
function makeStatefulServersDb(options: {
  serverId: string;
  secret: string;
  sharedRow?: {
    id: string;
    token_hash: string;
    owner_status: string;
    node_role: string;
    revoked_at: number | null;
    user_id: string;
    name: string;
    status: string;
    last_heartbeat_at: number | null;
    last_online_at: number | null;
    last_offline_at: number | null;
    connected_providers: Record<string, boolean>;
    auditLogs: number;
  };
  onHeartbeatQuery?: () => Promise<void>;
  onCronOfflineExecute?: () => Promise<void>;
}) {
  const tokenHash = sha256Hex(options.secret);
  const row = options.sharedRow ?? {
    id: options.serverId,
    token_hash: tokenHash,
    owner_status: USER_STATUS.ACTIVE,
    node_role: 'full',
    revoked_at: null as number | null,
    user_id: 'user-1',
    name: 'srv-node',
    status: 'offline' as string,
    last_heartbeat_at: null as number | null,
    last_online_at: null as number | null,
    last_offline_at: null as number | null,
    connected_providers: {} as Record<string, boolean>,
    auditLogs: 0,
  };

  const db = {
    row,
    queryOne: async (sql: string) => {
      if (sql.includes('token_hash')) {
        return { ...row };
      }
      return null;
    },
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM servers WHERE status = 'online'")) {
        const cutoff = Number(params[0]);
        if (row.status === 'online' && (row.last_heartbeat_at === null || row.last_heartbeat_at < cutoff)) {
          return [{ id: row.id, name: row.name, user_id: row.user_id, last_heartbeat_at: row.last_heartbeat_at }];
        }
        return [];
      }
      return [];
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE servers SET') && sql.includes('last_heartbeat_at = $1')) {
        if (options.onHeartbeatQuery) {
          await options.onHeartbeatQuery();
        }
        const incomingHb = Number(params[0]);
        if (
          sql.includes('last_heartbeat_at IS NULL OR last_heartbeat_at <= $1')
          && row.last_heartbeat_at !== null
          && row.last_heartbeat_at > incomingHb
        ) {
          return { changes: 0 };
        }
        if (sql.includes('last_online_at = CASE') && (
          row.status !== 'online' || row.last_online_at === null
          || row.last_heartbeat_at === null || row.last_heartbeat_at <= Number(params[6])
        )) row.last_online_at = incomingHb;
        row.last_heartbeat_at = incomingHb;
        row.status = String(params[1]);
        return { changes: 1 };
      }
      if (sql.includes('UPDATE servers SET status = $1')) {
        if (params[0] === 'offline' && row.status === 'online' && sql.includes('last_offline_at = CASE')) {
          row.last_offline_at = Number(params[2]);
        }
        row.status = String(params[0]);
        return { changes: 1 };
      }
      if (sql.includes("UPDATE servers SET status = 'offline'")) {
        if (options.onCronOfflineExecute) {
          await options.onCronOfflineExecute();
        }
        if (sql.includes("AND status = 'online'")) {
          const cutoff = Number(params[1]);
          if (row.status !== 'online' || (row.last_heartbeat_at !== null && row.last_heartbeat_at >= cutoff)) {
            return { changes: 0 };
          }
        }
        if (sql.includes('last_offline_at = COALESCE')) row.last_offline_at = row.last_heartbeat_at ?? Number(params[2]);
        row.status = 'offline';
        return { changes: 1 };
      }
      if (sql.includes('INSERT INTO audit_log')) {
        if ('auditLogs' in row) {
          (row as { auditLogs: number }).auditLogs += 1;
        }
        return { changes: 1 };
      }
      if (sql.includes('UPDATE servers SET connected_providers') && sql.includes("'{}'::jsonb WHERE")) {
        row.connected_providers = {};
        return { changes: 1 };
      }
      if (sql.includes('UPDATE servers SET connected_providers = coalesce(connected_providers')) {
        if (sql.includes('|| $1::jsonb')) {
          const patch = JSON.parse(String(params[0])) as Record<string, boolean>;
          row.connected_providers = { ...row.connected_providers, ...patch };
        } else if (sql.includes('- $1')) {
          const next = { ...row.connected_providers };
          delete next[String(params[0])];
          row.connected_providers = next;
        }
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    exec: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    close: async () => {},
  };
  return db as unknown as Database & { row: typeof row };
}

async function connectAuthenticatedDaemon(
  serverId: string,
  secret = 'daemon-secret',
  db: Database = makeBridgeAuthDb(secret),
) {
  const bridge = WsBridge.get(serverId);
  const daemonWs = new MockWs();
  bridge.handleDaemonConnection(daemonWs as never, db, {
    JWT_SIGNING_KEY: signingKey,
  } as Env);
  daemonWs.emit('message', Buffer.from(JSON.stringify({
    type: 'auth',
    serverId,
    token: secret,
  })));
  await flushAsync();
  expect(bridge.isDaemonConnected()).toBe(true);
  return { bridge, daemonWs };
}

function makeRouteEnv(serverId = 'srv-1') {
  const base = baseEnvironment();
  const pgNotifies: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const baseQueryOne = base.DB.queryOne.bind(base.DB);
  const db = {
    queryOne: async (sql: string, params: unknown[] = []) => {
      const statusAns = activeUserAnswer(sql);
      if (statusAns !== undefined) {
        return statusAns;
      }
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.includes('from sessions where server_id = $1 and name = $2')) {
        return { exists: true, ok: 1 };
      }
      if (normalized.includes('from servers where id = $1')) {
        return {
          exists: true,
          owner_status: USER_STATUS.ACTIVE,
          actor_status: USER_STATUS.ACTIVE,
          id: serverId,
          token_hash: sha256Hex(daemonToken),
          user_id: 'user-1',
          team_id: null,
          node_role: 'full',
          revoked_at: null,
        };
      }
      if (normalized.includes('from shared_context_projections')) {
        return {
          id: 'proj-1',
          server_id: serverId,
          user_id: 'user-1',
          origin_server_id: serverId,
          project_id: 'proj-key',
          summary: '',
          content: '',
          tags: [],
          created_at: 1_000,
          updated_at: 1_000,
        };
      }
      if (normalized.includes('from server_users') || normalized.includes('from server_members')) {
        return { role: 'owner' };
      }
      return baseQueryOne(sql, params);
    },
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_notify')) {
        pgNotifies.push({
          channel: String(params[0]),
          payload: JSON.parse(String(params[1])) as Record<string, unknown>,
        });
      }
      return [];
    },
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;

  const env: Env = {
    ...base,
    DB: db,
    SERVER_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: 'http://localhost:3000',
    NODE_ENV: 'development',
    BIND_HOST: '127.0.0.1',
    PORT: '0',
  };
  return { env, pgNotifies };
}

describe('DaemonPodRebalancer & cross-pod WS rebalance', () => {
  beforeEach(async () => {
    mockPgClients.length = 0;
    WsBridge.getAll().clear();
    await daemonPodRebalancer.stop();
  });

  afterEach(async () => {
    resetEnterpriseDrainForTests();
    WsBridge.getAll().clear();
    await daemonPodRebalancer.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('closes aged daemon WS with 1012/pod_rebalance on cross-pod notify and leaves browser WS untouched', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const serverId = 'srv-rebalance-cross-pod';
    const { bridge, daemonWs } = await connectAuthenticatedDaemon(serverId);
    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'user-1', makeBridgeAuthDb());

    // Advance past minConnectionAgeMs (5s) on Pod A.
    nowMs += 6_000;

    const notifies: Array<{ sql: string; params: unknown[] }> = [];
    const pgClient = new ControlledPgClient();
    const podB = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      now: () => nowMs,
      pgClientFactory: () => pgClient,
    });
    const podA = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      now: () => nowMs,
      pgClientFactory: () => new ControlledPgClient(),
    });

    await podB.start('postgres://pod-b.local/imcodes', {
      query: async (sql: string, params: unknown[] = []) => {
        notifies.push({ sql, params });
        return [];
      },
    } as unknown as Database);
    await podA.start('postgres://pod-a.local/imcodes');

    // Even if Pod B's LISTEN drops temporarily, publishing via pool still succeeds while started.
    pgClient.emit('error', new Error('listener hiccup'));
    expect(podB.isPgListening()).toBe(false);

    podB.requestDaemonRebalance(serverId);
    await flushAsync();

    expect(notifies).toHaveLength(1);
    expect(notifies[0]!.sql).toContain('pg_notify');
    expect(notifies[0]!.params[0]).toBe(DAEMON_REBALANCE_NOTIFY_CHANNEL);

    const handled = podA.handleNotificationPayload(String(notifies[0]!.params[1]));
    expect(handled).toBe(true);
    expect(daemonWs.closed).toBe(true);
    expect(daemonWs.closeCode).toBe(DAEMON_REBALANCE_WS_CLOSE_CODE);
    expect(daemonWs.closeReason).toBe(DAEMON_REBALANCE_WS_CLOSE_REASON);
    expect(browserWs.closed).toBe(false);

    await podA.stop();
    await podB.stop();
  });

  it('ignores self-notifications where requesterPodId matches local pod', async () => {
    let nowMs = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const serverId = 'srv-self-ignore';
    const { daemonWs } = await connectAuthenticatedDaemon(serverId);
    nowMs += 10_000;

    const rebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      now: () => nowMs,
    });
    const handled = rebalancer.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-a',
      ts: nowMs,
    }));

    expect(handled).toBe(false);
    expect(daemonWs.closed).toBe(false);
  });

  it('enforces min connection age, publish cooldown, kick cooldown, staleness cutoff, malformed input safety, and bounded maps', async () => {
    let nowMs = 3_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const serverId = 'srv-anti-flap';
    const { daemonWs } = await connectAuthenticatedDaemon(serverId);

    const podA = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      now: () => nowMs,
      minConnectionAgeMs: 5_000,
      kickCooldownMs: 15_000,
      maxEventAgeMs: 30_000,
      maxTrackedEntries: 4,
    });

    // Fresh connection (< 5s): must NOT kick.
    nowMs += 2_000;
    expect(podA.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-b',
      ts: nowMs,
    }))).toBe(false);
    expect(daemonWs.closed).toBe(false);

    // Stale notification (> 30s): must ignore even once connection is aged.
    nowMs += 40_000;
    expect(podA.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-b',
      ts: nowMs - 31_000,
    }))).toBe(false);
    expect(daemonWs.closed).toBe(false);

    // Malformed payloads & unknown serverId: must ignore without creating bridges.
    expect(podA.handleNotificationPayload('not-json')).toBe(false);
    expect(podA.handleNotificationPayload(JSON.stringify({ serverId: '', requesterPodId: 'pod-b', ts: nowMs }))).toBe(false);
    expect(podA.handleNotificationPayload(JSON.stringify({ serverId: 'missing-srv', requesterPodId: 'pod-b', ts: nowMs }))).toBe(false);
    expect(WsBridge.find('missing-srv')).toBeUndefined();

    // Valid notification once connection >= 5s: kicks once.
    expect(podA.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-b',
      ts: nowMs,
    }))).toBe(true);
    expect(daemonWs.closed).toBe(true);

    // Reconnect daemon and confirm kick cooldown (15s) prevents immediate re-kick from Pod C.
    const { daemonWs: daemonWs2 } = await connectAuthenticatedDaemon(serverId);
    nowMs += 6_000;
    expect(podA.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-c',
      ts: nowMs,
    }))).toBe(false);
    expect(daemonWs2.closed).toBe(false);

    // Past 15s kick cooldown: next rebalance succeeds.
    nowMs += 10_000;
    expect(podA.handleNotificationPayload(JSON.stringify({
      serverId,
      requesterPodId: 'pod-c',
      ts: nowMs,
    }))).toBe(true);
    expect(daemonWs2.closed).toBe(true);

    // Publish cooldown + bounded map eviction.
    const emitted: string[] = [];
    const podB = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      now: () => nowMs,
      publishCooldownMs: 15_000,
      maxTrackedEntries: 3,
      pgClientFactory: () => new ControlledPgClient(),
    });
    const fakeDb = {
      query: async (_sql: string, params: unknown[] = []) => {
        emitted.push(String(params[1]));
        return [];
      },
    } as unknown as Database;
    await podB.start('postgres://pod-b.local/imcodes', fakeDb);
    podB.requestDaemonRebalance('s-1', fakeDb);
    podB.requestDaemonRebalance('s-1', fakeDb); // suppressed within 15s
    expect(emitted).toHaveLength(1);
    nowMs += 15_000;
    podB.requestDaemonRebalance('s-1', fakeDb);
    expect(emitted).toHaveLength(2);

    podB.requestDaemonRebalance('s-2', fakeDb);
    podB.requestDaemonRebalance('s-3', fakeDb);
    podB.requestDaemonRebalance('s-4', fakeDb);
    expect(podB.getPublishCooldownSize()).toBe(3);
    await podB.stop();
  });

  it('never emits pg_notify when unstarted, PGlite/embedded, or after stop()', async () => {
    const querySpy = vi.fn(async () => []);
    const spyDb = { query: querySpy } as unknown as Database;
    const rebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      pgClientFactory: () => new ControlledPgClient(),
    });

    // 1. Unstarted: even with querySpy dbOverride, zero pg_notify queries.
    rebalancer.requestDaemonRebalance('srv-unstarted', spyDb);
    expect(querySpy).not.toHaveBeenCalled();

    // 2. Absent / PGlite URL: zero pg_notify queries and no listener.
    await expect(rebalancer.start(undefined, spyDb)).resolves.toBeUndefined();
    expect(rebalancer.isPgListening()).toBe(false);
    rebalancer.requestDaemonRebalance('srv-no-url', spyDb);
    expect(querySpy).not.toHaveBeenCalled();

    await expect(rebalancer.start('pglite://embedded', spyDb)).resolves.toBeUndefined();
    expect(rebalancer.isPgListening()).toBe(false);
    rebalancer.requestDaemonRebalance('srv-pglite', spyDb);
    expect(querySpy).not.toHaveBeenCalled();

    // 3. Started with PG -> publishes once, then after stop() -> zero queries again.
    await rebalancer.start('postgres://pod-a.local/imcodes', spyDb);
    rebalancer.requestDaemonRebalance('srv-pg', spyDb);
    expect(querySpy).toHaveBeenCalledTimes(1);

    await rebalancer.stop();
    rebalancer.requestDaemonRebalance('srv-after-stop', spyDb);
    expect(querySpy).toHaveBeenCalledTimes(1);

    // 4. Failing pg_notify query inside running PG mode does not throw.
    const failingDb = {
      query: async () => {
        throw new Error('pg_notify temporary error');
      },
    } as unknown as Database;
    await rebalancer.start('postgres://pod-a.local/imcodes', failingDb);
    expect(() => rebalancer.requestDaemonRebalance('srv-fail', failingDb)).not.toThrow();
    await flushAsync();
    await rebalancer.stop();
  });

  it('stops local execution without publishing when PG is unavailable', async () => {
    const query = vi.fn(async () => []);
    const stopAllRemoteDesktop = vi.fn();
    const rebalancer = new DaemonPodRebalancer({
      findBridge: () => ({ rebalanceDaemonConnection: () => false, stopAllRemoteDesktop }),
    });
    await rebalancer.stopMachineExecution({ query }, ['local-machine']);
    expect(stopAllRemoteDesktop).toHaveBeenCalledExactlyOnceWith(REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED);
    expect(query).not.toHaveBeenCalled();
  });

  it('abandons exec and computer-use requests on the receiving Pod only for devices still disabled', async () => {
    const client = new ControlledPgClient();
    const serverId = 'machine-disabled-on-other-pod';
    const stopAllRemoteDesktop = vi.fn();
    const query = vi.fn();
    const pod = new DaemonPodRebalancer({
      podId: () => 'receiving-pod',
      pgClientFactory: () => client,
      findBridge: () => ({ rebalanceDaemonConnection: () => false, stopAllRemoteDesktop }),
    });
    const event = {
      channel: MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
      payload: JSON.stringify({ originPodId: 'origin-pod', serverIds: [serverId], revoke: false }),
    };
    try {
      await pod.start('postgres://receiving.local/imcodes', { query } as unknown as Database);
      const exec = registerPendingExec(serverId, 'other-pod-exec', 1, 60_000);
      const computer = registerPendingComputerUse(serverId, 'other-pod-computer', 1, 60_000);

      // A late stop after the device was re-enabled must be ignored.
      query.mockResolvedValueOnce([]);
      client.emit('notification', event);
      await flushAsync();
      expect(query).toHaveBeenCalledTimes(1);
      expect(stopAllRemoteDesktop).not.toHaveBeenCalled();
      expect(machineExecRegistryStats().inFlight).toBe(1);
      expect(computerUseRegistryStats().inFlight).toBe(1);

      query.mockResolvedValueOnce([{ id: serverId }]);
      client.emit('notification', event);
      await flushAsync();
      expect(stopAllRemoteDesktop).toHaveBeenCalledExactlyOnceWith(REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED);
      expect(machineExecRegistryStats().inFlight).toBe(0);
      expect(computerUseRegistryStats().inFlight).toBe(0);
      await expect(Promise.all([exec, computer])).resolves.toEqual([null, null]);
    } finally {
      await pod.stop();
    }
  });

  it('retires PG listener cleanly on LISTEN failure, async end rejection, timeout, in-flight stop(), and reconnects', async () => {
    vi.useFakeTimers();

    // 1. connect succeeds, LISTEN rejects -> end() called once and reconnect scheduled.
    const clients: ControlledPgClient[] = [];
    const rebalancer1 = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      pgClientFactory: () => {
        const c = new ControlledPgClient();
        if (clients.length === 0) {
          c.queryImpl = async () => {
            throw new Error('LISTEN failed');
          };
          c.endImpl = async () => {
            throw new Error('end() async reject should be absorbed');
          };
        }
        clients.push(c);
        return c;
      },
    });
    await rebalancer1.start('postgres://pod-a.local/imcodes');
    expect(rebalancer1.isPgListening()).toBe(false);
    expect(clients[0]!.endCalls).toBe(1);

    // Reconnect fires cleanly after initial 1000ms backoff and establishes LISTEN.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clients).toHaveLength(2);
    expect(rebalancer1.isPgListening()).toBe(true);

    // Listener error/end retires client idempotently (even if end/error both fire) and reconnects.
    clients[1]!.emit('error', new Error('connection reset'));
    clients[1]!.emit('end');
    expect(clients[1]!.endCalls).toBe(1);
    expect(rebalancer1.isPgListening()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clients).toHaveLength(3);
    expect(rebalancer1.isPgListening()).toBe(true);
    await rebalancer1.stop();
    expect(clients[2]!.endCalls).toBe(1);

    // 2. stop() racing an in-flight LISTEN -> when LISTEN later resolves, client retires and isPgListening stays false.
    const listenDeferred = createDeferred<void>();
    const raceClient = new ControlledPgClient();
    raceClient.queryImpl = () => listenDeferred.promise;
    const rebalancer2 = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      pgClientFactory: () => raceClient,
    });
    const startPromise = rebalancer2.start('postgres://pod-a.local/imcodes');
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(raceClient.connectCalls).toBe(1);
    expect(raceClient.queries).toHaveLength(1);

    await rebalancer2.stop();
    expect(raceClient.endCalls).toBe(1);
    listenDeferred.resolve();
    await startPromise;
    expect(rebalancer2.isPgListening()).toBe(false);
    expect(raceClient.endCalls).toBe(1);

    // 3. connect() hang hits bounded connectTimeoutMs, retires client, and retries.
    const timeoutClients: ControlledPgClient[] = [];
    const rebalancer3 = new DaemonPodRebalancer({
      podId: () => 'pod-a',
      connectTimeoutMs: 500,
      pgClientFactory: () => {
        const c = new ControlledPgClient();
        if (timeoutClients.length === 0) {
          c.connectImpl = () => new Promise<void>(() => {});
        }
        timeoutClients.push(c);
        return c;
      },
    });
    const timedStart = rebalancer3.start('postgres://pod-a.local/imcodes');
    await vi.advanceTimersByTimeAsync(500);
    await timedStart;
    expect(timeoutClients[0]!.endCalls).toBe(1);
    expect(rebalancer3.isPgListening()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(timeoutClients).toHaveLength(2);
    expect(rebalancer3.isPgListening()).toBe(true);
    await rebalancer3.stop();
  });

  it('triggers PG notify ONLY on authenticated /api/server/:serverId/... routes when PG started and never on flat or unauthenticated routes', async () => {
    const serverId = 'srv-route-1';
    const { env, pgNotifies } = makeRouteEnv(serverId);
    await daemonPodRebalancer.start('postgres://pod-b.local/imcodes', env.DB);

    // 1. Unauthenticated HTTP request must NOT emit rebalance.
    const unauthRes = await buildApp(env).request(`/api/server/${serverId}/timeline/history?sessionName=deck_proj_brain`);
    expect(unauthRes.status).toBe(401);
    expect(pgNotifies).toHaveLength(0);

    // 2. Non-path daemon auth (e.g., outbound.ts passing serverId = null) must NOT emit rebalance.
    const nonPathApp = new Hono<{ Bindings: Env }>();
    nonPathApp.post('/api/outbound', async (c) => {
      const authed = await authenticateDaemonServer(c, null);
      return c.json({ ok: authed.ok });
    });
    const outboundRes = await nonPathApp.request('/api/outbound', {
      method: 'POST',
      headers: { Authorization: daemonHeaders.Authorization },
    }, env);
    expect(outboundRes.status).toBe(200);
    expect(pgNotifies).toHaveLength(0);

    // 3. Flat routes outside /api/server/:serverId/... (session-identities, memory/sources) must NOT emit rebalance.
    const identityRes = await buildApp(env).request(`/api/session-identities?scope=project&scopeKey=proj-1&serverId=${serverId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(identityRes.status).toBe(409);
    expect(pgNotifies).toHaveLength(0);

    const memoryRes = await buildApp(env).request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-1&projectId=proj-key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(memoryRes.status).toBe(409);
    expect(pgNotifies).toHaveLength(0);

    // 4. Path-bound daemon auth on /api/server/:id/... when local daemon WS is absent emits rebalance.
    const daemonRouteApp = new Hono<{ Bindings: Env }>();
    daemonRouteApp.get('/api/server/:id/sessions', async (c) => {
      const authed = await authenticateDaemonServer(c, c.req.param('id'));
      return c.json({ ok: authed.ok });
    });
    const daemonRes = await daemonRouteApp.request(`/api/server/${serverId}/sessions`, {
      headers: { Authorization: daemonHeaders.Authorization, [SERVER_ID_HEADER]: serverId },
    }, env);
    expect(daemonRes.status).toBe(200);
    expect(pgNotifies).toHaveLength(1);
    expect(pgNotifies[0]!.payload.serverId).toBe(serverId);

    // 5. Authenticated Watch daemon_offline route on /api/server/:id/... emits rebalance.
    await daemonPodRebalancer.stop();
    await daemonPodRebalancer.start('postgres://pod-b.local/imcodes', env.DB);
    const watchRes = await buildApp(env).request(
      `/api/server/${serverId}/timeline/history?sessionName=deck_proj_brain`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    );
    expect(watchRes.status).toBe(503);
    expect(await watchRes.json()).toEqual({ error: 'daemon_offline' });
    expect(pgNotifies).toHaveLength(2);
    expect(pgNotifies[1]!.payload.serverId).toBe(serverId);

    // 6. Authenticated /api/server/:id/session/send when !isDaemonConnected emits rebalance.
    await daemonPodRebalancer.stop();
    await daemonPodRebalancer.start('postgres://pod-b.local/imcodes', env.DB);
    const sendRes = await buildApp(env).request(`/api/server/${serverId}/session/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ session: 'deck_proj_brain', message: 'hi' }),
    });
    expect(sendRes.status).toBe(200);
    expect(pgNotifies).toHaveLength(3);
    expect(pgNotifies[2]!.payload.serverId).toBe(serverId);

    // 7. When daemon IS connected locally on this pod, authenticateDaemonServer must NOT emit rebalance.
    await daemonPodRebalancer.stop();
    await daemonPodRebalancer.start('postgres://pod-b.local/imcodes', env.DB);
    await connectAuthenticatedDaemon(serverId, daemonToken);
    await daemonRouteApp.request(`/api/server/${serverId}/sessions`, {
      headers: { Authorization: daemonHeaders.Authorization, [SERVER_ID_HEADER]: serverId },
    }, env);
    expect(pgNotifies).toHaveLength(3);
  });

  it('triggers PG notify on authenticated browser WS upgrade when local daemon is disconnected', async () => {
    const serverId = 'srv-ws-upgrade-1';
    const { env, pgNotifies } = makeRouteEnv(serverId);
    await daemonPodRebalancer.start('postgres://pod-b.local/imcodes', env.DB);
    const httpServer: HttpServer = createServer();
    setupWebSocketUpgrade(httpServer, env);

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Unauthenticated WS ticket must reject and NOT emit rebalance.
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/api/server/${serverId}/ws?ticket=invalid`,
          { origin: 'http://localhost:3000' },
        );
        ws.once('unexpected-response', () => resolve());
        ws.once('error', () => resolve());
      });
      expect(pgNotifies).toHaveLength(0);

      // Authenticated member browser WS upgrade when daemon is NOT on this pod triggers rebalance.
      const memberTicket = await signJwt(
        { sub: 'user-1', sid: serverId, jti: 'jti-rebalance-1', type: 'ws-ticket' },
        signingKey,
        60,
      );
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/api/server/${serverId}/ws?ticket=${encodeURIComponent(memberTicket)}`,
          { origin: 'http://localhost:3000' },
        );
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('unexpected-response', (_req, res) => reject(new Error(`Unexpected status ${res.statusCode}`)));
        ws.once('error', reject);
      });
      await flushAsync();
      expect(pgNotifies).toHaveLength(1);
      expect(pgNotifies[0]!.payload.serverId).toBe(serverId);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('keeps shared online/provider state intact on 1012 rebalance close under heartbeat interleaving, preserves normal close offline marking, and expires un-reconnected servers via healthCheckCron', async () => {
    const serverId = 'srv-handoff-race';
    const hbGateA = createDeferred<void>();
    let gateHbA = true;

    const dbA = makeStatefulServersDb({
      serverId,
      secret: 'secret',
      onHeartbeatQuery: async () => {
        if (gateHbA) {
          gateHbA = false;
          await hbGateA.promise;
        }
      },
    });
    const dbB = makeStatefulServersDb({
      serverId,
      secret: 'secret',
      sharedRow: dbA.row,
    });

    const notifySpy = vi.spyOn(globalTaskHub, 'notifyServerState').mockResolvedValue();

    // 1. Pod A authenticates while its DB heartbeat write is still in-flight, and receives provider status.
    let nowMs = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const bridgeA = WsBridge.get(serverId);
    const wsA = new MockWs();
    bridgeA.handleDaemonConnection(wsA as never, dbA, { JWT_SIGNING_KEY: signingKey } as Env);
    wsA.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId, token: 'secret' })));
    await flushAsync();
    expect(bridgeA.isDaemonConnected()).toBe(true);

    // 2. Advance past minConnectionAgeMs (5s) and close Pod A via 1012 rebalance.
    nowMs = 7_000;
    expect(bridgeA.rebalanceDaemonConnection(5_000, 'pod-b', nowMs)).toBe(true);
    expect(wsA.closeCode).toBe(DAEMON_REBALANCE_WS_CLOSE_CODE);
    expect(bridgeA.isDaemonConnected()).toBe(false);

    // Move WsBridge singleton to model separate Pod B process.
    WsBridge.getAll().delete(serverId);

    // 3. Pod B authenticates and sets provider status BEFORE Pod A's delayed heartbeat promise settles.
    nowMs = 7_050;
    const bridgeB = WsBridge.get(serverId);
    const wsB = new MockWs();
    bridgeB.handleDaemonConnection(wsB as never, dbB, { JWT_SIGNING_KEY: signingKey } as Env);
    wsB.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId, token: 'secret' })));
    await flushAsync();
    wsB.emit('message', Buffer.from(JSON.stringify({
      type: TRANSPORT_MSG.PROVIDER_STATUS,
      providerId: 'claude-code',
      connected: true,
    })));
    await flushAsync();

    // Release Pod A's stalled heartbeat task and flush everything.
    hbGateA.resolve();
    await flushAsync();

    // Pod A's 1012 rebalance close & delayed heartbeat must NOT overwrite Pod B's online status, fresher heartbeat, or providers.
    expect(dbA.row.status).toBe('online');
    expect(dbA.row.last_heartbeat_at).toBe(7_050);
    expect(dbA.row.last_online_at).toBe(7_050);
    expect(dbA.row.last_offline_at).toBeNull();
    expect(dbA.row.connected_providers).toEqual({ 'claude-code': true });
    expect(notifySpy.mock.calls.some(([, sid, online]) => sid === serverId && online === false)).toBe(false);

    // 4. healthCheckCron race: cron reads stale row (7_050 < cutoff), Pod B reconnects & updates heartbeat to 620_000
    // before cron's UPDATE executes; cron UPDATE must match 0 rows and emit 0 audit events.
    nowMs = 620_000;
    const cronEntered = createDeferred<void>();
    const cronGate = createDeferred<void>();
    const dbCron = makeStatefulServersDb({
      serverId,
      secret: 'secret',
      sharedRow: dbA.row,
      onCronOfflineExecute: async () => {
        cronEntered.resolve();
        await cronGate.promise;
      },
    });
    const cronRacePromise = healthCheckCron({ DB: dbCron } as unknown as Env);
    await cronEntered.promise;

    // Pod B receives reconnect & writes fresh heartbeat 620_000 + provider status while cron UPDATE is in-flight.
    WsBridge.getAll().delete(serverId);
    const { bridge: bridgeCronB } = await connectAuthenticatedDaemon(serverId, 'secret', dbB);
    expect(dbA.row.last_heartbeat_at).toBe(620_000);
    expect(dbA.row.status).toBe('online');
    cronGate.resolve();
    await cronRacePromise;

    expect(dbA.row.status).toBe('online');
    expect(dbA.row.last_heartbeat_at).toBe(620_000);
    expect(dbA.row.connected_providers).toEqual({ 'claude-code': true });
    expect(dbA.row.auditLogs).toBe(0);
    expect(dbA.row.last_online_at).toBe(620_000);
    expect(dbA.row.last_offline_at).toBeNull();

    // 5. Un-reconnected 1012 close: if a server closed via 1012 never reconnects anywhere,
    // healthCheckCron marks it offline once its heartbeat expires (> 10 minutes) and writes 1 audit record.
    nowMs += 10_000;
    expect(bridgeCronB.rebalanceDaemonConnection(5_000, 'pod-c', nowMs)).toBe(true);
    await flushAsync();
    expect(dbA.row.status).toBe('online'); // not prematurely marked offline by rebalance close
    expect(dbA.row.last_online_at).toBe(620_000);
    expect(dbA.row.last_offline_at).toBeNull();

    nowMs += 10 * 60 * 1000 + 1; // past HEARTBEAT_TIMEOUT_MS (10 minutes)
    await healthCheckCron({ DB: dbB } as unknown as Env);
    expect(dbA.row.status).toBe('offline');
    expect(dbA.row.auditLogs).toBe(1);
    expect(dbA.row.last_offline_at).toBe(620_000);

    // 5. Normal non-rebalance socket close still marks status offline, clears providers, and emits global offline notify immediately.
    WsBridge.getAll().delete(serverId);
    const { bridge: bridgeC, daemonWs: wsC } = await connectAuthenticatedDaemon(serverId, 'secret', dbB);
    wsC.emit('message', Buffer.from(JSON.stringify({
      type: TRANSPORT_MSG.PROVIDER_STATUS,
      providerId: 'codex',
      connected: true,
    })));
    await flushAsync();
    expect(dbA.row.status).toBe('online');
    expect(dbA.row.connected_providers['codex']).toBe(true);

    notifySpy.mockClear();
    wsC.close(1006, 'network drop');
    await flushAsync();
    expect(bridgeC.isDaemonConnected()).toBe(false);
    expect(dbA.row.status).toBe('offline');
    expect(dbA.row.last_offline_at).toBe(nowMs);
    expect(dbA.row.connected_providers).toEqual({});
    expect(notifySpy.mock.calls.some(([, sid, online]) => sid === serverId && online === false)).toBe(true);
  });

  it('serves /api/server/:id/health/daemon for full and controlled daemons, triggers rebalance when disconnected, and reports local WS status', async () => {
    const { env, pgNotifies } = makeRouteEnv('srv-health-1');
    await daemonPodRebalancer.start('postgres://pod-a.local/imcodes', env.DB);
    const app = buildApp(env);

    // 1. Unauthenticated request is rejected with 401.
    const unauth = await app.request('/api/server/srv-health-1/health/daemon');
    expect(unauth.status).toBe(401);

    // 2. Authenticated FULL daemon when not locally connected -> 200 daemonConnected: false + pg_notify rebalance.
    const disconnectedRes = await app.request('/api/server/srv-health-1/health/daemon', {
      headers: daemonHeaders,
    });
    expect(disconnectedRes.status).toBe(200);
    expect(await disconnectedRes.json()).toMatchObject({
      ok: true,
      serverId: 'srv-health-1',
      daemonConnected: false,
    });
    await flushAsync();
    expect(pgNotifies.some((n) => n.channel === DAEMON_REBALANCE_NOTIFY_CHANNEL && n.payload.serverId === 'srv-health-1')).toBe(true);

    // 3. Controlled node credential is also permitted on /health/daemon.
    const controlledEnv = baseEnvironment(NODE_ROLE.CONTROLLED);
    const controlledRes = await buildApp(controlledEnv).request('/api/server/srv-1/health/daemon', {
      headers: daemonHeaders,
    });
    expect(controlledRes.status).toBe(200);
    expect(await controlledRes.json()).toMatchObject({
      ok: true,
      serverId: 'srv-1',
      daemonConnected: false,
    });

    // 4. Connected local bridge -> 200 daemonConnected: true and does not emit extra rebalance notify.
    pgNotifies.length = 0;
    await connectAuthenticatedDaemon('srv-health-1', 'daemon-secret', makeBridgeAuthDb('daemon-secret'));
    const connectedRes = await app.request('/api/server/srv-health-1/health/daemon', {
      headers: daemonHeaders,
    });
    expect(connectedRes.status).toBe(200);
    expect(await connectedRes.json()).toMatchObject({
      ok: true,
      serverId: 'srv-health-1',
      daemonConnected: true,
    });
    await flushAsync();
    expect(pgNotifies).toHaveLength(0);
  });

  it('requests cross-pod rebalance when WsBridge sends or fails fast while locally disconnected', async () => {
    const serverId = 'srv-bridge-offline';
    const { env, pgNotifies } = makeRouteEnv(serverId);
    await daemonPodRebalancer.start('postgres://pod-a.local/imcodes', env.DB);
    const rebalanceSpy = vi.spyOn(daemonPodRebalancer, 'requestDaemonRebalance');

    // Attach DB to bridge via handleBrowserConnection while daemon is offline.
    const bridge = WsBridge.get(serverId);
    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'user-1', env.DB);

    // 1. sendToDaemon while offline queues and triggers rebalance.
    expect(bridge.sendToDaemon(JSON.stringify({ type: 'ping' }))).toBe(false);
    expect(rebalanceSpy).toHaveBeenCalledWith(serverId, env.DB);
    await flushAsync();
    expect(pgNotifies.some((n) => n.channel === DAEMON_REBALANCE_NOTIFY_CHANNEL && n.payload.serverId === serverId)).toBe(true);

    // 2. dispatchAutoBootstrapSubSessionStart while offline triggers rebalance.
    rebalanceSpy.mockClear();
    const outcome = bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'sub-auto-1',
      type: 'claude-code',
    });
    expect(outcome).toBe('queued');
    expect(rebalanceSpy).toHaveBeenCalledWith(serverId, env.DB);

    // 3. Browser session.send offline fail-fast triggers rebalance + sends daemon_offline ack.
    rebalanceSpy.mockClear();
    browserWs.emit('message', Buffer.from(JSON.stringify({
      type: 'session.send',
      session: 'deck_test_brain',
      text: 'hello',
      commandId: 'cmd-offline-1',
    })));
    await flushAsync();
    expect(rebalanceSpy).toHaveBeenCalledWith(serverId, env.DB);
    const sentMsgs = browserWs.sent.map((m) => JSON.parse(String(m)) as Record<string, unknown>);
    expect(sentMsgs.some((m) => m.type === 'command.failed' && m.commandId === 'cmd-offline-1' && m.reason === 'daemon_offline')).toBe(true);
  });

  it('supports shallow and deep DB health checks on /health and drain + DB readiness checks on /readyz', async () => {
    const prevVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '9.9.9-test';
    let dbFails = false;
    const queryOne = vi.fn(async () => {
      if (dbFails) throw new Error('db down');
      return { ok: 1 };
    });
    const env = {
      ...makeRouteEnv('srv-probes').env,
      DB: {
        ...makeRouteEnv('srv-probes').env.DB,
        queryOne,
      } as unknown as Database,
    };
    const app = buildApp(env);

    try {
      // Shallow /health preserves appVersion + Cache-Control: no-store without touching DB.
      const shallow = await app.request(SERVER_HEALTH_PATH);
      expect(shallow.status).toBe(200);
      expect(shallow.headers.get('cache-control')).toBe('no-store');
      expect(await shallow.json()).toMatchObject({ ok: true, appVersion: '9.9.9-test' });
      expect(queryOne).not.toHaveBeenCalled();

      // Deep /health?deep=1 and ?db=1 succeed when DB responds 200 and fail 503 with appVersion + no-store when DB throws.
      const deepOk = await app.request(`${SERVER_HEALTH_PATH}?deep=1`);
      expect(deepOk.status).toBe(200);
      expect(deepOk.headers.get('cache-control')).toBe('no-store');
      expect(await deepOk.json()).toMatchObject({ ok: true, appVersion: '9.9.9-test' });
      expect(queryOne).toHaveBeenCalledWith('SELECT 1');

      dbFails = true;
      const deepFail = await app.request(`${SERVER_HEALTH_PATH}?db=1`);
      expect(deepFail.status).toBe(503);
      expect(deepFail.headers.get('cache-control')).toBe('no-store');
      expect(await deepFail.json()).toMatchObject({ ok: false, appVersion: '9.9.9-test' });

      // /readyz reports db_unavailable (503), draining (503), and ready (200).
      const readyDbDown = await app.request('/readyz');
      expect(readyDbDown.status).toBe(503);
      expect(await readyDbDown.json()).toMatchObject({ ok: false, status: 'db_unavailable' });

      dbFails = false;
      const readyOk = await app.request('/readyz');
      expect(readyOk.status).toBe(200);
      expect(await readyOk.json()).toMatchObject({ ok: true, status: 'ready' });

      markEnterpriseDrainRequested();
      const readyDraining = await app.request('/readyz');
      expect(readyDraining.status).toBe(503);
      expect(await readyDraining.json()).toMatchObject({ ok: false, status: 'draining' });
    } finally {
      resetEnterpriseDrainForTests();
      if (prevVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = prevVersion;
    }
  });
});
