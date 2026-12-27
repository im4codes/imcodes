/** @vitest-environment node */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type {
  ClusterPubSubBus,
  EnterpriseServerPlugin,
  PresenceRouteEntry,
  PresenceRouteStore,
} from '../src/enterprise-contract.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  getEphemeralTokenStore,
} from '../src/enterprise-host.js';
import { WsBridge } from '../src/ws/bridge.js';
import {
  CLAIM_STATE_NOTIFY_CHANNEL,
  CLI_CONTROL_POLICY_NOTIFY_CHANNEL,
  CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL,
  CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
  CROSS_SERVER_COLLAB_NOTIFY_CHANNEL,
  CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL,
  DAEMON_REBALANCE_NOTIFY_CHANNEL,
  DaemonPodRebalancer,
  MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
  MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
  SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
  SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
  SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
} from '../src/ws/daemon-pod-rebalance.js';
import {
  QUICK_COLLAB_NOTIFY_CHANNEL,
  QUICK_COLLAB_NOTIFY_KINDS,
} from '../../shared/quick-collab-agents.js';
import { broadcastSharedContextAclInvalidated } from '../src/util/memory-delete.js';
import { Hono } from 'hono';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { updateServerStatus } from '../src/db/queries.js';
import { bindRoutes } from '../src/routes/bind.js';
import { authRoutes } from '../src/routes/auth.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { healthCheckCron } from '../src/cron/health-check.js';
import { resolveEffectivePresenceState } from '../src/util/presence-route.js';
import { createPostgresRemoteDesktopEndpointEligibility } from '../src/services/remote-desktop-host-identity.js';
import {
  createPostgresUnattendedPasswordProofService,
  createVersionedDummyVerifier,
  createServerUnattendedPasswordPepperRing,
  requestAttendedDirectProof,
} from '../src/services/remote-desktop-unattended-password.js';
import { rateLimiter } from '../src/security/lockout.js';

class MockWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  closed = false;
  closeCode?: number;
  closeReason?: string;
  sent: Array<string | Buffer> = [];

  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    cb?.();
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    this.emit('close');
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeMemoryClusterBus(): ClusterPubSubBus & {
  published: Array<{ channel: string; payload: string }>;
  subscriptions: Map<string, Set<(payload: string) => void>>;
  startedPodIds: string[];
  stopCalls: number;
  unsubCalls: number;
  emitIncoming: (channel: string, payload: string) => void;
} {
  const subscriptions = new Map<string, Set<(payload: string) => void>>();
  const published: Array<{ channel: string; payload: string }> = [];
  const startedPodIds: string[] = [];
  const bus = {
    published,
    subscriptions,
    startedPodIds,
    stopCalls: 0,
    unsubCalls: 0,
    start(podId: string) {
      startedPodIds.push(podId);
    },
    stop() {
      bus.stopCalls += 1;
    },
    publish(channel: string, payload: string) {
      published.push({ channel, payload });
    },
    subscribe(channel: string, handler: (payload: string) => void) {
      let set = subscriptions.get(channel);
      if (!set) {
        set = new Set();
        subscriptions.set(channel, set);
      }
      set.add(handler);
      return () => {
        bus.unsubCalls += 1;
        set?.delete(handler);
      };
    },
    emitIncoming(channel: string, payload: string) {
      for (const handler of subscriptions.get(channel) ?? []) {
        handler(payload);
      }
    },
  };
  return bus;
}

describe('Enterprise cluster extension contracts', () => {
  const tokenHash = sha256Hex('test-token');

  beforeEach(() => {
    WsBridge.disposeAll();
    rateLimiter.reset();
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.disposeAll();
    rateLimiter.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('1. ClusterPubSubBus delegation in DaemonPodRebalancer & ACL invalidation', () => {
    it('subscribes all 13 channels via ClusterPubSubBus without opening PG LISTEN, delivers rebalance events, and cleans up on stop()', async () => {
      const bus = makeMemoryClusterBus();
      const pgClientFactory = vi.fn();
      const pgQueries: string[] = [];
      const db = {
        query: async (sql: string) => {
          pgQueries.push(sql);
          return [];
        },
        execute: async () => ({ changes: 0 }),
      } as unknown as Database;

      const rebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-a',
        now: () => 5_000,
        pgClientFactory,
        clusterPubSubBus: bus,
      });

      await rebalancer.start('postgres://pod-a.local/imcodes', db);
      expect(pgClientFactory).not.toHaveBeenCalled();
      expect(bus.startedPodIds).toEqual(['pod-a']);
      expect(rebalancer.isPgListening()).toBe(true);
      expect(rebalancer.isClusterBusListening()).toBe(true);
      expect([...bus.subscriptions.keys()].sort()).toEqual([
        CLAIM_STATE_NOTIFY_CHANNEL,
        CLI_CONTROL_POLICY_NOTIFY_CHANNEL,
        CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL,
        CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
        CROSS_SERVER_COLLAB_NOTIFY_CHANNEL,
        CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL,
        DAEMON_REBALANCE_NOTIFY_CHANNEL,
        MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
        MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
        QUICK_COLLAB_NOTIFY_CHANNEL,
        SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
        SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
        SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
      ].sort());

      // Publishing across methods routes through ClusterPubSubBus with zero pg_notify writes
      rebalancer.requestDaemonRebalance('srv-1');
      await rebalancer.stopMachineExecution(db, ['srv-1'], false);
      await rebalancer.publishSharedContextRuntimeConfigPush(db, { userId: 'u1', serverIds: ['srv-1'] });
      await rebalancer.publishCliControlPolicyPush(db, { userId: 'u1', serverId: 'srv-1' });
      await rebalancer.publishClaimStatePush(db, { userId: 'u1', serverId: 'srv-1' });
      await rebalancer.publishSupervisionDefaultsPush(db, { userId: 'u1', serverIds: ['srv-1'] });
      await rebalancer.publishCloudDocAutoSummaryDispatch(db, {
        docId: 'doc-1',
        userId: 'u1',
        contentSha256: 'a'.repeat(64),
        targetServerIds: ['srv-1'],
      });
      await rebalancer.publishCloudDocAutoSummaryAck(db, {
        requestId: 'req-1',
        status: 'accepted',
        serverId: 'srv-1',
      });
      await rebalancer.publishCollabNotify(db, { messageId: 'msg-1', toServerId: 'srv-1' });
      await rebalancer.publishQuickCollabNotify(db, {
        kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
        messageId: 'qc-1',
        serverId: 'srv-1',
      });

      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-bus',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        clusterPubSubBus: bus,
        registerRoutes() {},
      });
      await broadcastSharedContextAclInvalidated(
        db,
        { type: 'shared_context.acl_invalidated', teamIds: ['t1'] },
        [],
        ['t1'],
        { preRecordedEventId: null },
      );

      expect(pgQueries.filter((q) => q.includes('pg_notify'))).toHaveLength(0);
      expect(bus.published.map((m) => m.channel)).toEqual([
        DAEMON_REBALANCE_NOTIFY_CHANNEL,
        MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
        SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
        CLI_CONTROL_POLICY_NOTIFY_CHANNEL,
        CLAIM_STATE_NOTIFY_CHANNEL,
        SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
        CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
        CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL,
        CROSS_SERVER_COLLAB_NOTIFY_CHANNEL,
        QUICK_COLLAB_NOTIFY_CHANNEL,
        SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
      ]);

      // Incoming rebalance message triggers local rebalance; self/stale/oversized/malformed payloads are ignored
      const bridgeRebalance = vi.fn(() => true);
      const rebalancerWithBridge = new DaemonPodRebalancer({
        podId: () => 'pod-a',
        now: () => 5_000,
        maxEventAgeMs: 1_000,
        findBridge: () => ({ rebalanceDaemonConnection: bridgeRebalance }),
        clusterPubSubBus: bus,
      });
      await rebalancerWithBridge.start(undefined, undefined);
      bus.emitIncoming(DAEMON_REBALANCE_NOTIFY_CHANNEL, '{bad-json');
      bus.emitIncoming(DAEMON_REBALANCE_NOTIFY_CHANNEL, 'x'.repeat(70_000));
      bus.emitIncoming(DAEMON_REBALANCE_NOTIFY_CHANNEL, JSON.stringify({
        serverId: 'srv-1',
        requesterPodId: 'pod-b',
        ts: 1_000, // stale: age 4_000 > maxEventAgeMs (1_000)
      }));
      bus.emitIncoming(DAEMON_REBALANCE_NOTIFY_CHANNEL, JSON.stringify({
        serverId: 'srv-1',
        requesterPodId: 'pod-a',
        ts: 5_000,
      }));
      expect(bridgeRebalance).not.toHaveBeenCalled();

      bus.emitIncoming(DAEMON_REBALANCE_NOTIFY_CHANNEL, JSON.stringify({
        serverId: 'srv-1',
        requesterPodId: 'pod-b',
        ts: 5_000,
      }));
      expect(bridgeRebalance).toHaveBeenCalledTimes(1);

      await rebalancer.stop();
      await rebalancerWithBridge.stop();
      expect(rebalancer.isPgListening()).toBe(false);
      expect(rebalancer.isClusterBusListening()).toBe(false);
      expect(bus.unsubCalls).toBe(26);
      expect(bus.stopCalls).toBe(2);
    });

    it('isolates delayed async start(), sync/async cleanup failures, and bounded retries across stop/restart on the same bus', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      let startCalls = 0;
      let stopCalls = 0;
      let unsubAttempt = 0;
      const activeSubs = new Set<number>();
      let subIdSeq = 0;
      let firstStartGate: (() => void) | null = null;
      let failNextSubscribe = false;

      const sharedBus: ClusterPubSubBus = {
        start: async () => {
          startCalls += 1;
          if (startCalls === 1) {
            await new Promise<void>((resolve) => {
              firstStartGate = resolve;
            });
          }
        },
        stop: async () => {
          stopCalls += 1;
        },
        publish: async () => {},
        subscribe: async () => {
          if (failNextSubscribe) {
            failNextSubscribe = false;
            throw new Error('transient subscribe blip');
          }
          const id = ++subIdSeq;
          activeSubs.add(id);
          return () => {
            activeSubs.delete(id);
            unsubAttempt += 1;
            if (unsubAttempt === 1) {
              throw new Error('sync unsubscribe failure');
            }
            if (unsubAttempt === 2) {
              return Promise.reject(new Error('async unsubscribe rejection'));
            }
          };
        },
      };

      const rebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-a',
        clusterPubSubBus: sharedBus,
      });

      // 1. Delayed gen-1 start(), superseded by stop() + gen-2 start() on the SAME bus instance
      const gen1Start = rebalancer.start(undefined, undefined);
      await flush();
      await rebalancer.stop();
      await rebalancer.start(undefined, undefined);
      expect(rebalancer.isClusterBusListening()).toBe(true);
      expect(activeSubs.size).toBe(13);
      const stopCallsBeforeGen1Unblocks = stopCalls;

      // Unblocking gen-1's delayed start must NOT call bus.stop() on gen-2's active bus or remove gen-2 subs
      firstStartGate!();
      await gen1Start;
      expect(stopCalls).toBe(stopCallsBeforeGen1Unblocks);
      expect(rebalancer.isClusterBusListening()).toBe(true);
      expect(activeSubs.size).toBe(13);

      // Cleanup on stop() runs every unsubscribe despite sync throw + async rejection, then calls bus.stop()
      await rebalancer.stop();
      expect(activeSubs.size).toBe(0);
      expect(stopCalls).toBe(stopCallsBeforeGen1Unblocks + 1);

      // 2. Transient subscribe error triggers bounded retry and recovers cleanly
      failNextSubscribe = true;
      await rebalancer.start(undefined, undefined);
      expect(rebalancer.isClusterBusListening()).toBe(false);
      // Cleanup of partial subs before retry must have removed all subs created before error
      expect(activeSubs.size).toBe(0);

      await vi.advanceTimersByTimeAsync(1_000);
      await flush();
      expect(rebalancer.isClusterBusListening()).toBe(true);
      expect(rebalancer.isPgListening()).toBe(true);
      expect(activeSubs.size).toBe(13);

      await rebalancer.stop();
      expect(activeSubs.size).toBe(0);

      // 3. In-flight async bus.stop() must complete BEFORE a concurrent start() on the same bus calls bus.start()
      let physicalClientRunning = false;
      let stopGate: (() => void) | null = null;
      let holdNextStop = false;
      const racingBus: ClusterPubSubBus = {
        start: async () => {
          physicalClientRunning = true;
        },
        stop: async () => {
          if (holdNextStop) {
            holdNextStop = false;
            await new Promise<void>((resolve) => {
              stopGate = resolve;
            });
          }
          physicalClientRunning = false;
        },
        publish: async () => {},
        subscribe: async () => () => {},
      };
      const racingRebalancer = new DaemonPodRebalancer({
        podId: () => 'pod-race',
        clusterPubSubBus: racingBus,
      });
      await racingRebalancer.start(undefined, undefined);
      expect(physicalClientRunning).toBe(true);

      holdNextStop = true;
      const pendingStop = racingRebalancer.stop();
      await flush();
      const restarted = racingRebalancer.start(undefined, undefined);
      await flush();
      // Restart must NOT have started or flipped listening while gen-1 stop() is still in flight
      expect(racingRebalancer.isClusterBusListening()).toBe(false);

      stopGate!();
      await pendingStop;
      await restarted;
      expect(physicalClientRunning).toBe(true);
      expect(racingRebalancer.isClusterBusListening()).toBe(true);

      await racingRebalancer.stop();
      expect(physicalClientRunning).toBe(false);
    });
  });

  describe('2. PresenceRouteStore integration in WsBridge', () => {
    function makePresenceDb() {
      const heartbeatWrites: Array<{ sql: string; params?: unknown[] }> = [];
      const offlineWrites: Array<{ sql: string; params?: unknown[] }> = [];
      const db = {
        queryOne: async (sql: string) => {
          if (sql.includes('FROM servers')) {
            return {
              token_hash: tokenHash,
              user_id: 'owner-1',
              owner_status: 'active',
              node_role: 'full',
              revoked_at: null,
              os: 'linux',
            };
          }
          return null;
        },
        query: async () => [],
        execute: async (sql: string, params?: unknown[]) => {
          if (/UPDATE\s+servers[\s\S]*last_heartbeat_at\s*=/i.test(sql)) {
            heartbeatWrites.push({ sql, params });
          }
          if (/UPDATE\s+servers\s+SET\s+status\s*=/i.test(sql) && params?.includes('offline')) {
            offlineWrites.push({ sql, params });
          }
          return { changes: 1 };
        },
        exec: async () => {},
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
        close: () => {},
      } as unknown as Database;
      return { db, heartbeatWrites, offlineWrites };
    }

    it('writes DB on connect/version-change/offline, skips steady-state 30s DB heartbeats via PresenceRouteStore, and falls back to DB on transient lease error', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

      const leases: PresenceRouteEntry[] = [];
      const cleared: Array<{ serverId: string; podId: string; generation: number }> = [];
      let failNextLease = false;

      const presenceStore: PresenceRouteStore = {
        recordLease: async (entry) => {
          if (failNextLease) {
            failNextLease = false;
            throw new Error('store transient write error');
          }
          leases.push(entry);
        },
        getRoute: async (serverId) => leases.findLast((l) => l.serverId === serverId) ?? null,
        clearLease: async (serverId, podId, generation) => {
          cleared.push({ serverId, podId, generation });
        },
      };

      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: presenceStore,
        registerRoutes() {},
      });

      const { db, heartbeatWrites, offlineWrites } = makePresenceDb();
      const serverId = 'srv-presence-1';
      const bridge = WsBridge.get(serverId);
      const ws = new MockWs();
      bridge.handleDaemonConnection(ws as never, db, {} as never);
      ws.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'test-token', daemonVersion: '1.0.0' }));
      await flush();

      // Connect writes DB once AND records lease
      expect(heartbeatWrites).toHaveLength(1);
      expect(leases.length).toBeGreaterThanOrEqual(1);
      expect(leases[leases.length - 1]).toMatchObject({
        serverId,
        status: 'online',
        ttlMs: 90_000,
      });

      // Crossing >= 30s steady-state heartbeat refreshes lease and SKIPS DB write
      await vi.advanceTimersByTimeAsync(35_000);
      const leaseCountBeforeHb = leases.length;
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: 100 }));
      await flush();
      expect(leases.length).toBe(leaseCountBeforeHb + 1);
      expect(heartbeatWrites).toHaveLength(1);

      // daemonVersion change immediately forces a DB write
      await vi.advanceTimersByTimeAsync(5_000);
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.1', sentAt: 200 }));
      await flush();
      expect(heartbeatWrites).toHaveLength(2);

      // Transient recordLease error >= 30s later must keep WS open and fall back to DB heartbeat write
      await vi.advanceTimersByTimeAsync(35_000);
      failNextLease = true;
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.1', sentAt: 300 }));
      await flush();
      expect(ws.closed).toBe(false);
      expect(heartbeatWrites).toHaveLength(3);

      // Normal close updates DB offline and clears the pod/generation lease
      ws.close();
      await flush();
      expect(offlineWrites).toHaveLength(1);
      expect(cleared).toHaveLength(1);
      expect(cleared[0]).toMatchObject({ serverId });
    });

    it('skips offline DB/lease fallback on rebalance close while safely invoking conditional clearLease', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

      const leases: PresenceRouteEntry[] = [];
      const cleared: Array<{ serverId: string; podId: string; generation: number }> = [];
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence-rebal',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: async (entry) => { leases.push(entry); },
          getRoute: async () => null,
          clearLease: async (serverId, podId, generation) => {
            cleared.push({ serverId, podId, generation });
          },
        },
        registerRoutes() {},
      });

      const { db, offlineWrites } = makePresenceDb();
      const bridge = WsBridge.get('srv-presence-rebal');
      const ws = new MockWs();
      bridge.handleDaemonConnection(ws as never, db, {} as never);
      ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-presence-rebal', token: 'test-token', daemonVersion: '1.0.0' }));
      await flush();

      await vi.advanceTimersByTimeAsync(10_000);
      expect(bridge.rebalanceDaemonConnection(5_000, 'pod-other', Date.now())).toBe(true);
      await flush();
      expect(offlineWrites).toHaveLength(0);
      expect(cleared).toHaveLength(1);
      expect(leases.every((l) => l.status === 'online')).toBe(true);
    });

    it('keeps machines online across 90s and 10m thresholds in readers and healthCheckCron, while honoring expiry and disconnect', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const startTime = 1_700_000_000_000;
      vi.setSystemTime(startTime);

      const serverId = 'srv-ctrl-lease';
      const nodeId = '1234567890';
      const jwtKey = 'test-signing-key-32chars-padding!!';
      const state = {
        id: serverId,
        node_id: nodeId,
        user_id: 'owner-1',
        name: 'Controlled Node',
        ref_name: 'win-box',
        display_name: 'Win Box',
        remark: null,
        status: 'offline' as 'online' | 'offline',
        node_role: 'controlled',
        host_server_id: null,
        last_heartbeat_at: null as number | null,
        created_at: startTime - 60_000,
        last_online_at: null as number | null,
        last_offline_at: null as number | null,
        exec_enabled: true,
        os: 'win32',
        arch: 'x64',
        abi_profile: null,
        daemon_version: '1.0.0',
        revoked_at: null,
        auto_unlock_configured: false,
        controlled_capabilities: [],
        controlled_upgrade_status: null,
        controlled_upgrade_target_version: null,
        controlled_upgrade_reason: null,
        controlled_worker_refresh_attempt_id: null,
        controlled_worker_refresh_phase: null,
        controlled_worker_refresh_installed_version: null,
        controlled_worker_refresh_target_version: null,
        controlled_worker_refresh_artifact_sha256: null,
        controlled_worker_refresh_reason: null,
        controlled_worker_refresh_recorded_at: null,
        controlled_transition_auth_generation: 'auth-gen-keep',
        remote_desktop_host_id: 'host-1',
        team_ids: [],
        team_names: [],
        access_role: 'owner',
        access_source: 'owner',
        exec_granted: true,
        can_rename: true,
        access_expires_at: null,
      };
      let heartbeatWrites = 0;

      const db = {
        queryOne: async (sql: string) => {
          if (sql.includes('FROM servers')) {
            return {
              ...state,
              token_hash: tokenHash,
              owner_status: 'active',
            };
          }
          if (sql.includes('FROM users')) {
            return { id: 'owner-1', role: 'user', status: 'active', sessions_valid_after: 0 };
          }
          return null;
        },
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes("FROM servers WHERE status = 'online'")) {
            const cutoff = params?.[0] as number;
            if (state.status === 'online' && (state.last_heartbeat_at === null || state.last_heartbeat_at < cutoff)) {
              return [{ id: state.id, name: state.name, user_id: state.user_id, last_heartbeat_at: state.last_heartbeat_at }];
            }
            return [];
          }
          if (sql.includes('FROM servers')) {
            return [{ ...state }];
          }
          return [];
        },
        execute: async (sql: string, params?: unknown[]) => {
          if (/UPDATE\s+servers[\s\S]*last_heartbeat_at\s*=/i.test(sql)) {
            heartbeatWrites += 1;
            // Verify PostgreSQL parameter parity: every $N referenced in SQL has matching params[N - 1]
            const refs = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
            expect(refs.size).toBe(params?.length ?? 0);
            for (let idx = 1; idx <= (params?.length ?? 0); idx += 1) {
              expect(refs.has(idx)).toBe(true);
            }
            const hbAt = params?.[0] as number;
            const staleCutoff = params?.[6] as number | null;
            if (
              state.status !== 'online'
              || state.last_online_at === null
              || (staleCutoff !== null && (state.last_heartbeat_at === null || state.last_heartbeat_at <= staleCutoff))
            ) {
              state.last_online_at = hbAt;
            }
            state.last_heartbeat_at = hbAt;
            state.status = 'online';
            return { changes: 1 };
          }
          if (/UPDATE\s+servers\s+SET\s+status\s*=\s*'offline'/i.test(sql) || (sql.includes("status = 'offline'") && sql.includes('UPDATE servers'))) {
            state.status = 'offline';
            state.controlled_transition_auth_generation = null;
            return { changes: 1 };
          }
          if (/UPDATE\s+servers\s+SET\s+status\s*=/i.test(sql) && params?.includes('offline')) {
            state.status = 'offline';
            return { changes: 1 };
          }
          return { changes: 1 };
        },
        exec: async () => {},
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
      } as unknown as Database;

      let activeLease: PresenceRouteEntry | null = null;
      let throwGetRoute = false;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence-readers',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: async (entry) => { activeLease = entry; },
          getRoute: async (id) => {
            if (throwGetRoute) throw new Error('store read failure');
            return activeLease && activeLease.serverId === id ? activeLease : null;
          },
          clearLease: async (id, _pod, gen) => {
            if (activeLease && activeLease.serverId === id && activeLease.generation === gen) {
              activeLease = null;
            }
          },
        },
        registerRoutes() {},
      });

      const bridge = WsBridge.get(serverId);
      const ws = new MockWs();
      bridge.handleDaemonConnection(ws as never, db, {} as never);
      ws.emit('message', JSON.stringify({
        type: 'auth',
        serverId,
        token: 'test-token',
        daemonVersion: '1.0.0',
        capabilities: [],
      }));
      await flush();
      expect(heartbeatWrites).toBe(1);

      const app = new Hono();
      app.use('*', async (c, next) => {
        (c as unknown as { env: { DB: Database; JWT_SIGNING_KEY: string } }).env = { DB: db, JWT_SIGNING_KEY: jwtKey };
        await next();
      });
      app.route('/api/machines', machinesRoutes);
      const bearer = `Bearer ${signJwt({ sub: 'owner-1', type: 'web' }, jwtKey, 7200)}`;

      // Drive steady-state heartbeats every 30s past 90s staleness (up to 4m30s: 9 heartbeats) — 0 extra DB writes
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(30_000);
        ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: Date.now() }));
        await flush();
      }
      expect(heartbeatWrites).toBe(1);
      expect(Date.now() - (state.last_heartbeat_at ?? 0)).toBeGreaterThan(90_000);

      // GET /api/machines, POST remote-desktop-permissions, and host eligibility all agree machine is ONLINE past 90s
      const listRes = await app.request('http://localhost/api/machines', {
        headers: { Authorization: bearer },
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json() as { machines: Array<{ id: string; online: boolean; lastSeenMs?: number }> };
      expect(listBody.machines).toHaveLength(1);
      expect(listBody.machines[0]?.online).toBe(true);
      expect(listBody.machines[0]?.lastSeenMs).toBe(activeLease!.updatedAt);

      const permRes = await app.request(`http://localhost/api/machines/${serverId}/remote-desktop-permissions`, {
        method: 'POST',
        headers: { Authorization: bearer },
      });
      expect(permRes.status).not.toBe(503);

      const eligible = await createPostgresRemoteDesktopEndpointEligibility({ db, now: () => Date.now() })(serverId);
      expect(eligible).toBe(true);

      // Advancing past the 5m compatibility ceiling performs a bounded compatibility DB write
      // and preserves last_online_at / onlineSinceMs for continuous leased connections (P1)
      await vi.advanceTimersByTimeAsync(30_000);
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: Date.now() }));
      await flush();
      expect(heartbeatWrites).toBe(2);
      expect(state.last_online_at).toBe(startTime);
      const listAfterCompatRes = await app.request('http://localhost/api/machines', {
        headers: { Authorization: bearer },
      });
      const listAfterCompatBody = await listAfterCompatRes.json() as { machines: Array<{ onlineSinceMs?: number }> };
      expect(listAfterCompatBody.machines[0]?.onlineSinceMs).toBe(startTime);

      // healthCheckCron resilience on an 11m-stale DB row (e.g., cross-pod scenario):
      // (a) With fresh lease -> stays online and keeps controlled_transition_auth_generation
      state.last_heartbeat_at = Date.now() - 11 * 60_000;
      activeLease = { ...activeLease!, updatedAt: Date.now() };
      await healthCheckCron({ DB: db } as never);
      expect(state.status).toBe('online');
      expect(state.controlled_transition_auth_generation).toBe('auth-gen-keep');

      // (b) Single transient getRoute error during healthCheckCron must NOT mark an active node offline!
      throwGetRoute = true;
      await healthCheckCron({ DB: db } as never);
      expect(state.status).toBe('online');
      expect(state.controlled_transition_auth_generation).toBe('auth-gen-keep');
      const fallbackCheck = await resolveEffectivePresenceState({
        serverId,
        dbStatus: state.status,
        dbLastHeartbeatAt: state.last_heartbeat_at,
        now: Date.now(),
      });
      expect(fallbackCheck.storeError).toBe(true);
      expect(fallbackCheck.online).toBe(false); // Readers fall back to PG when store errors
      throwGetRoute = false;

      // (c) Recovery after transient store error: once store recovers, readers & cron keep node online
      const recoveredCheck = await resolveEffectivePresenceState({
        serverId,
        dbStatus: state.status,
        dbLastHeartbeatAt: state.last_heartbeat_at,
        now: Date.now(),
      });
      expect(recoveredCheck.storeError).toBe(false);
      expect(recoveredCheck.online).toBe(true);

      // (d) Real cross-pod disconnect during healthCheckCron must stay offline with cleared transition generation
      // even if a stale online lease snapshot is later observed by getRoute (never resurrect offline via cron)
      const raceServerId = 'srv-ctrl-race-disconnect';
      const raceState = {
        ...state,
        id: raceServerId,
        status: 'online' as 'online' | 'offline',
        last_heartbeat_at: Date.now() - 11 * 60_000,
        last_offline_at: null as number | null,
        controlled_transition_auth_generation: 'auth-gen-prior' as string | null,
      };
      let raceGetRouteCalls = 0;
      const raceDb = {
        query: async (sql: string) => {
          if (sql.includes("FROM servers WHERE status = 'online'")) {
            return [{ id: raceServerId, name: 'Race Node', user_id: 'owner-1', last_heartbeat_at: raceState.last_heartbeat_at }];
          }
          return [];
        },
        execute: async (sql: string, params?: unknown[]) => {
          if (sql.includes("SET status = 'offline'")) {
            raceState.status = 'offline';
            raceState.last_offline_at = params?.[2] as number;
            raceState.controlled_transition_auth_generation = null;
            return { changes: 1 };
          }
          if (sql.includes('SET status = $1') && params?.[0] === 'offline') {
            if (raceState.status === 'online') {
              raceState.last_offline_at = params?.[2] as number;
            }
            raceState.status = 'offline';
            raceState.controlled_transition_auth_generation = null;
            return { changes: 1 };
          }
          return { changes: 0 };
        },
      } as unknown as Database;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence-cron-disconnect-race',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: async () => {},
          getRoute: async (id) => {
            if (id !== raceServerId) return null;
            raceGetRouteCalls += 1;
            if (raceGetRouteCalls === 1) return null;
            // Concurrent real disconnect happens before cron commits; cron must NEVER flip back online
            await updateServerStatus(raceDb, raceServerId, 'offline');
            return null;
          },
        },
        registerRoutes() {},
      });
      await healthCheckCron({ DB: raceDb } as never);
      expect(raceState.status).toBe('offline');
      expect(raceState.controlled_transition_auth_generation).toBeNull();

      // Restore main presence plugin; if DB drifted offline while live WsBridge stayed connected,
      // the next compat DB heartbeat restores durable online from the authoritative live socket.
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence-readers',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: async (entry) => { activeLease = entry; },
          getRoute: async (id) => {
            if (throwGetRoute) throw new Error('store read failure');
            return activeLease && activeLease.serverId === id ? activeLease : null;
          },
          clearLease: async (id, _pod, gen) => {
            if (activeLease && activeLease.serverId === id && activeLease.generation === gen) {
              activeLease = null;
            }
          },
        },
        registerRoutes() {},
      });
      state.status = 'offline';
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: Date.now() }));
      await flush();
      expect(state.status).toBe('online');

      // Mismatched serverId / non-positive generation / offline DB row never resolve online
      await expect(resolveEffectivePresenceState({
        serverId: 'other-srv',
        dbStatus: 'online',
        dbLastHeartbeatAt: 0,
        now: Date.now(),
      })).resolves.toMatchObject({ online: false });
      await expect(resolveEffectivePresenceState({
        serverId,
        dbStatus: 'offline',
        dbLastHeartbeatAt: Date.now(),
        now: Date.now(),
      })).resolves.toMatchObject({ online: false });

      // Close active socket so healthCheckCron isn't bypassed by local WsBridge connectedness,
      // then verify lease expiry (>90s) + stale DB (>10m) cleanly marks offline
      ws.close();
      await flush();
      state.status = 'online';
      state.controlled_transition_auth_generation = 'auth-gen-keep';
      activeLease = {
        serverId,
        nodeId,
        podId: 'pod-gone',
        generation: 1,
        status: 'online',
        ttlMs: 90_000,
        updatedAt: Date.now() - 100_000,
      };
      state.last_heartbeat_at = Date.now() - 11 * 60_000;
      const listAfterExpiry = await app.request('http://localhost/api/machines', {
        headers: { Authorization: bearer },
      });
      const expiredBody = await listAfterExpiry.json() as { machines: Array<{ online: boolean }> };
      expect(expiredBody.machines[0]?.online).toBe(false);

      await healthCheckCron({ DB: db } as never);
      expect(state.status).toBe('offline');
      expect(state.controlled_transition_auth_generation).toBeNull();
    });

    it('never resurrects closed connection DB online on late recordLease rejection and catches sync throws cleanly', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

      let rejectPendingLease: ((err: Error) => void) | null = null;
      let mode: 'normal' | 'defer' | 'sync_throw_record' = 'normal';
      let syncThrowClear = false;
      const events: string[] = [];

      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-presence-races',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: (entry) => {
            if (mode === 'sync_throw_record') {
              throw new Error('sync recordLease boom');
            }
            if (mode === 'defer') {
              return new Promise<void>((_resolve, reject) => {
                rejectPendingLease = reject;
              });
            }
            events.push(`record:gen${entry.generation}`);
            return Promise.resolve();
          },
          getRoute: async () => null,
          clearLease: (_id, _pod, gen) => {
            if (syncThrowClear) {
              throw new Error('sync clearLease boom');
            }
            events.push(`clear:gen${gen}`);
            return Promise.resolve();
          },
        },
        registerRoutes() {},
      });

      const { db, heartbeatWrites, offlineWrites } = makePresenceDb();
      const serverId = 'srv-presence-race';
      const bridge = WsBridge.get(serverId);
      const ws1 = new MockWs();
      bridge.handleDaemonConnection(ws1 as never, db, {} as never);
      ws1.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'test-token', daemonVersion: '1.0.0' }));
      await flush();
      expect(heartbeatWrites).toHaveLength(1);

      // 1. Sync throw inside recordLease does NOT break heartbeat_ack, and >=30s still falls back to DB
      await vi.advanceTimersByTimeAsync(35_000);
      mode = 'sync_throw_record';
      ws1.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: 10 }));
      await flush();
      expect(ws1.sent.some((s) => typeof s === 'string' && s.includes('heartbeat_ack'))).toBe(true);
      expect(heartbeatWrites).toHaveLength(2);

      // 2. Late recordLease rejection AFTER ws1.close() + offline update must NEVER write 'online' back to DB
      await vi.advanceTimersByTimeAsync(35_000);
      mode = 'defer';
      ws1.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: 20 }));
      await flush();

      ws1.close();
      await flush();
      expect(offlineWrites).toHaveLength(1);

      rejectPendingLease!(new Error('late store timeout after close'));
      await flush();
      await flush();
      // Critical: heartbeatWrites did NOT increment after ws1 closed!
      expect(heartbeatWrites).toHaveLength(2);

      // 3. Rapid reconnect ws2 while ws1 clearLease is queued + sync clearLease throw does not break ws2 or close cleanup
      mode = 'normal';
      const ws2 = new MockWs();
      bridge.handleDaemonConnection(ws2 as never, db, {} as never);
      ws2.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'test-token', daemonVersion: '1.0.0' }));
      await flush();
      expect(events.filter((e) => e.startsWith('clear:gen'))).toHaveLength(1);
      expect(events[events.length - 1]).toMatch(/^record:gen/);

      syncThrowClear = true;
      expect(() => ws2.close()).not.toThrow();
      await flush();
      expect(offlineWrites).toHaveLength(2);
    });

    it('never lets an older in-flight recordLease rejection on the same socket overwrite a newer daemonVersion already persisted to DB', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(1_700_000_000_000);

      let rejectDeferred: ((err: Error) => void) | null = null;
      let holdSteadyLease = false;
      const persistedVersions: Array<{ version: unknown; at: unknown }> = [];
      let lastDbHeartbeatAt = 0;

      const db = {
        queryOne: async (sql: string) => {
          if (sql.includes('FROM servers')) {
            return {
              token_hash: tokenHash,
              user_id: 'owner-1',
              owner_status: 'active',
              node_role: 'full',
              revoked_at: null,
              os: 'linux',
            };
          }
          return null;
        },
        query: async () => [],
        execute: async (sql: string, params?: unknown[]) => {
          if (/UPDATE\s+servers[\s\S]*last_heartbeat_at\s*=/i.test(sql)) {
            const hbAt = params?.[0] as number;
            if (hbAt < lastDbHeartbeatAt) {
              return { changes: 0 };
            }
            lastDbHeartbeatAt = hbAt;
            persistedVersions.push({ version: params?.[2], at: hbAt });
          }
          return { changes: 1 };
        },
        exec: async () => {},
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
        close: () => {},
      } as unknown as Database;

      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-same-socket-version-order',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        presenceRouteStore: {
          recordLease: async () => {
            if (holdSteadyLease) {
              holdSteadyLease = false;
              await new Promise<void>((_resolve, reject) => {
                rejectDeferred = reject;
              });
            }
          },
          getRoute: async () => null,
        },
        registerRoutes() {},
      });

      const serverId = 'srv-same-socket-version';
      const bridge = WsBridge.get(serverId);
      const ws = new MockWs();
      bridge.handleDaemonConnection(ws as never, db, {} as never);
      ws.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'test-token', daemonVersion: '1.0.0' }));
      await flush();

      // Advance >=30s and send steady-state 1.0.0 whose recordLease hangs
      await vi.advanceTimersByTimeAsync(35_000);
      holdSteadyLease = true;
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.0', sentAt: 1 }));
      await flush();

      // Same socket & generation immediately sends 1.0.1 -> writes 1.0.1 to DB
      await vi.advanceTimersByTimeAsync(5_000);
      ws.emit('message', JSON.stringify({ type: 'heartbeat', daemonVersion: '1.0.1', sentAt: 2 }));
      await flush();

      // Now reject the earlier 1.0.0 lease: must NOT overwrite DB 1.0.1 back to 1.0.0
      rejectDeferred!(new Error('stale 1.0.0 lease rejected'));
      await flush();
      await flush();

      expect(persistedVersions.map((v) => v.version)).toEqual(['1.0.0', '1.0.1']);
    });
  });

  describe('3. DistributedRateLimiter route wiring & EphemeralTokenStore contract', () => {
    it('routes /api/bind/confirm and /api/auth/register through DistributedRateLimiter.checkWindow', async () => {
      const seenKeys: string[] = [];
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-ratelimit',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        distributedRateLimiter: {
          checkWindow: async (key) => {
            seenKeys.push(key);
            return false;
          },
          consumeJtiOnce: async () => false,
        },
        registerRoutes() {},
      });

      const bindRes = await bindRoutes.request('http://localhost/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'ABC' }),
      }, { DB: {} as never } as never);
      expect(bindRes.status).toBe(429);

      const authRes = await authRoutes.request('http://localhost/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'u', password: 'p' }),
      }, { DB: {} as never } as never);
      expect(authRes.status).toBe(429);

      expect(seenKeys).toEqual(['bind-confirm:unknown', 'auth-register:unknown']);
    });

    it('exposes EphemeralTokenStore via getEphemeralTokenStore() with namespace, onlyIfAbsent, and consumeOnce semantics', async () => {
      const store = new Map<string, string>();
      const compositeKey = (ns: string, key: string) => `${ns}:${key}`;
      const plugin: EnterpriseServerPlugin = {
        name: 'ee-tokens',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        ephemeralTokenStore: {
          put: async (namespace, key, valueJson, _ttlMs, onlyIfAbsent) => {
            const k = compositeKey(namespace, key);
            if (onlyIfAbsent && store.has(k)) return false;
            store.set(k, valueJson);
            return true;
          },
          get: async (namespace, key) => store.get(compositeKey(namespace, key)) ?? null,
          consumeOnce: async (namespace, key) => {
            const k = compositeKey(namespace, key);
            const val = store.get(k) ?? null;
            store.delete(k);
            return val;
          },
          delete: async (namespace, key) => { store.delete(compositeKey(namespace, key)); },
        },
        registerRoutes() {},
      };
      __setLoadedEnterpriseServerPluginForTests(plugin);

      const tokenStore = getEphemeralTokenStore();
      expect(tokenStore).not.toBeNull();
      await expect(tokenStore!.put('qr', 'nonce:1', '{"userId":"u1"}', 60_000, true)).resolves.toBe(true);
      await expect(tokenStore!.put('qr', 'nonce:1', '{"userId":"u2"}', 60_000, true)).resolves.toBe(false);
      await expect(tokenStore!.get('qr', 'nonce:1')).resolves.toBe('{"userId":"u1"}');
      await expect(tokenStore!.consumeOnce('qr', 'nonce:1')).resolves.toBe('{"userId":"u1"}');
      await expect(tokenStore!.consumeOnce('qr', 'nonce:1')).resolves.toBeNull();
      await tokenStore!.put('qr', 'nonce:2', 'val', 60_000);
      await tokenStore!.delete('qr', 'nonce:2');
      await expect(tokenStore!.get('qr', 'nonce:2')).resolves.toBeNull();
    });

    it('delegates unattended-password proof service and attended-direct assembly via DistributedRateLimiter.consumeLayeredBudgets when registered, keeping PG fallback otherwise', async () => {
      const rateLimitTableQueries: string[] = [];
      const mockDb = {
        queryOne: async (sql: string) => {
          const norm = sql.toLowerCase();
          if (norm.includes('clock_timestamp')) {
            return { now: 1_700_000_000_000 };
          }
          if (norm.includes('remote_desktop_password_rate_limits')) {
            rateLimitTableQueries.push(sql);
            return null;
          }
          if (norm.includes('from servers')) {
            return { status: 'offline', last_heartbeat_at: null };
          }
          if (norm.includes('from remote_desktop_hosts')) {
            return null;
          }
          return null;
        },
        query: async (sql: string) => {
          if (sql.toLowerCase().includes('remote_desktop_password_rate_limits')) {
            rateLimitTableQueries.push(sql);
          }
          return [];
        },
        execute: async (sql: string) => {
          if (sql.toLowerCase().includes('remote_desktop_password_rate_limits')) {
            rateLimitTableQueries.push(sql);
          }
          return { changes: 0 };
        },
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(mockDb),
      } as unknown as Database;

      const serverSecret = 'a'.repeat(40);
      const peppers = createServerUnattendedPasswordPepperRing(serverSecret);
      const fastKdf = {
        hash: async (secret: string) => `${sha256Hex('salt')}:${sha256Hex(secret).repeat(2)}`,
        verify: async () => false,
      };
      const dummyVerifier = await createVersionedDummyVerifier({ peppers, kdf: fastKdf });
      void dummyVerifier;

      const observedStages: string[] = [];
      const fastTiming = {
        now: () => 1_700_000_000_000,
        sleep: async () => {},
        jitter: () => 0,
      };

      // 1. With DistributedRateLimiter.consumeLayeredBudgets registered: BOTH production paths delegate without PG rate_limits queries
      const consumeCalls: Array<{ scopes: string[]; dummyWorkKeyHash: string }> = [];
      let allowBudget = false;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'ee-layered-ratelimit',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        distributedRateLimiter: {
          checkWindow: async () => true,
          consumeJtiOnce: async () => true,
          consumeLayeredBudgets: async (input) => {
            consumeCalls.push({
              scopes: input.budgets.map((b) => b.scope),
              dummyWorkKeyHash: input.dummyWorkKeyHash,
            });
            return { allowed: allowBudget, dummyWorkAllowed: true, cooldownUntil: allowBudget ? null : 1_700_000_001_000 };
          },
        },
        registerRoutes() {},
      });

      const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = (keyPair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url');
      const thumbprint = createHash('sha256').update(Buffer.from(spki, 'base64url')).digest('base64url');

      const proofService = await createPostgresUnattendedPasswordProofService({
        db: mockDb,
        serverSecret,
        runtimeAuthorityAvailable: async () => false,
        kdf: fastKdf,
        timing: fastTiming,
      });
      const proofOut = await proofService.prove({
        publicNodeId: '5837462190',
        password: 'wrong-password-test',
        source: 'ip:1.2.3.4',
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumbprint,
        now: 1_700_000_000_000,
      });
      expect(proofOut).toEqual({ ok: false, rateLimited: true, body: { status: 'rate_limited' } });

      const attendedOut = await requestAttendedDirectProof(mockDb, {
        publicNodeId: '5837462190',
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumbprint,
        actorUserId: 'user-1',
        source: 'ip:1.2.3.4',
        serverSecret,
      });
      expect(attendedOut).toEqual({ ok: false, refusal: 'rate_limited' });

      expect(consumeCalls).toHaveLength(2);
      expect(consumeCalls[0]!.scopes).toEqual(['source', 'target', 'pair', 'host', 'global']);
      expect(consumeCalls[1]!.scopes).toEqual(['source', 'target', 'pair', 'host', 'global']);
      expect(consumeCalls[0]!.dummyWorkKeyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(rateLimitTableQueries).toHaveLength(0);

      // 2. Without plugin registered: production assembly uses PostgresUnattendedPasswordRateLimitStore
      __setLoadedEnterpriseServerPluginForTests(null);
      allowBudget = true;
      const fallbackProofService = await createPostgresUnattendedPasswordProofService({
        db: mockDb,
        serverSecret,
        runtimeAuthorityAvailable: async () => false,
        kdf: fastKdf,
        timing: fastTiming,
      });
      await fallbackProofService.prove({
        publicNodeId: '5837462190',
        password: 'wrong-password-test',
        source: 'ip:1.2.3.4',
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumbprint,
        now: 1_700_000_000_000,
      });
      expect(rateLimitTableQueries.length).toBeGreaterThan(0);

      rateLimitTableQueries.length = 0;
      await requestAttendedDirectProof(mockDb, {
        publicNodeId: '5837462190',
        browserPublicKeySpki: spki,
        browserKeyThumbprint: thumbprint,
        actorUserId: 'user-1',
        source: 'ip:1.2.3.4',
        serverSecret,
      });
      expect(rateLimitTableQueries.length).toBeGreaterThan(0);
      void observedStages;
    });
  });
});
